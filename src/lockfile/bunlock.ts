// bun.lock (text lockfile, JSON with trailing commas) -> registry packages.
// Workspace entries are skipped (the repo's own packages). Git, github, file,
// link and tarball URL entries are read as direct dependencies, the spec as
// their source: they have no registry version to check. A registry entry's second field names its registry (empty is
// the default); a tarball there that is not that registry's tarball of name@version is a url dependency, as in
// package-lock.json. Every hash of the integrity is checked on the download; one the gate cannot check throws.

import { sriHashes } from "../targets/pins/npm.ts";
import { directKind, npmCanonicalTarball, npmPrivateRegistry, descriptorOf, type LockedPackage } from "./types.ts";

/**
 * Whether a bun.lock registry field is a registry the review reads name@version from: the registry's own tarball of
 * it, a private registry's base (a directory URL), or the public registry's root. A tarball, including one whose
 * path does not end in `.tgz`, or any other path is a url dependency.
 */
function registryField(url: string, name: string, version: string): boolean {
  if (npmCanonicalTarball(url, name, version)) return true;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (!/^https?:$/.test(u.protocol) || u.search || u.hash || u.username || u.password) return false;
  // A base ends with `/`. A file URL (a .tar.bz2, a codeload `/tar.gz/<rev>`, anything else) does not.
  const path = u.pathname;
  if (path !== "/" && !path.endsWith("/")) return false;
  const last = path.slice(0, -1).split("/").pop() ?? "";
  if (/\.(?:tgz|tar(?:\.(?:gz|bz2|xz|zst))?|tbz2?|txz|taz|zip)$/i.test(last)) return false;
  return npmPrivateRegistry(url) !== undefined || path === "/";
}

export function stripTrailingCommas(text: string): string {
  // Commas before a closing bracket, outside strings.
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inStr) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += c;
  }
  return out;
}

/** The packages key a dependency of the entry at `key` resolves to: nested under it, then under each parent, up to the top. */
function resolveDep(packages: Record<string, unknown[]>, key: string, dep: string): string | undefined {
  const parts = key.split("/");
  // A package name is one segment, or two when scoped; the path to a parent is a run of whole names.
  const bases: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i]!.startsWith("@")) i++;
    bases.push(parts.slice(0, i + 1).join("/"));
  }
  for (const base of [...bases.reverse(), ""]) {
    const cand = base ? `${base}/${dep}` : dep;
    if (Object.hasOwn(packages, cand)) return cand;
  }
  return undefined;
}

const DEP_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"];

/** Every `name@range` a dependent (a package or a workspace) asks for lands on the entry it resolves to, once each. */
function addDescriptors(lock: { packages?: Record<string, unknown[]>; workspaces?: Record<string, unknown> }, byKey: Map<string, LockedPackage>): void {
  const packages = lock.packages ?? {};
  const sets = new Map<LockedPackage, Set<string>>();
  const record = (from: string, info: unknown, fields: string[], nests: string[] = [], scope = "") => {
    if (!info || typeof info !== "object") return;
    for (const f of fields) {
      const deps = (info as Record<string, unknown>)[f];
      if (!deps || typeof deps !== "object") continue;
      for (const [name, range] of Object.entries(deps as Record<string, unknown>)) {
        if (typeof range !== "string") continue;
        // A workspace's own nested copy (under its name) wins over the root-hoisted one.
        const nested = nests.map((n) => `${n}/${name}`).find((k) => Object.hasOwn(packages, k));
        const target = byKey.get(nested ?? resolveDep(packages, from, name) ?? "");
        if (!target) continue;
        const set = sets.get(target) ?? new Set<string>();
        set.add(descriptorOf(name, range, scope));
        sets.set(target, set);
      }
    }
  };
  for (const [key, entry] of Object.entries(packages)) record(key, entry[2], DEP_FIELDS);
  for (const [path, ws] of Object.entries(lock.workspaces ?? {})) {
    const wsName = ws && typeof ws === "object" ? (ws as Record<string, unknown>).name : undefined;
    // The root's dependencies are top-level; a workspace's nest under its package name, never its folder path.
    const nests = path && typeof wsName === "string" && wsName ? [wsName] : [];
    // A workspace's ranges carry its folder, so two workspaces asking the same range stay separate descriptors.
    record("", ws, [...DEP_FIELDS, "devDependencies"], nests, path);
  }
  for (const [p, set] of sets) p.descriptors = [...set].sort();
}

/**
 * `descriptors: false` skips the dependency ranges each entry carries: a caller that only needs name and version (the host sweep) does not pay
 * for resolving every dependency up its key path, which grows with the square of a key's depth.
 */
export function parseBunLock(text: string, opts: { descriptors?: boolean } = {}): LockedPackage[] {
  const parsed: unknown = JSON.parse(stripTrailingCommas(text));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw Object.assign(new Error("bun.lock is not a JSON object"), { code: "NOT_AN_OBJECT" });
  const lock = parsed as { packages?: Record<string, unknown[]>; workspaces?: Record<string, unknown> };
  const pk = (lock as { packages?: unknown }).packages;
  if (pk !== undefined && (!pk || typeof pk !== "object" || Array.isArray(pk))) throw Object.assign(new Error("bun.lock packages is not an object"), { code: "NOT_AN_OBJECT" });
  const out: LockedPackage[] = [];
  const byKey = new Map<string, LockedPackage>();
  const byDedup = new Map<string, LockedPackage>();
  const add = (key: string, dedup: string, p: LockedPackage) => {
    if (!byDedup.has(dedup)) {
      byDedup.set(dedup, p);
      out.push(p);
    }
    byKey.set(key, byDedup.get(dedup)!);
  };
  for (const [pkey, entry] of Object.entries(lock.packages ?? {})) {
    const spec = entry[0];
    if (typeof spec !== "string") continue;
    const at = spec.lastIndexOf("@");
    if (at <= 0) continue;
    const name = spec.slice(0, at);
    const version = spec.slice(at + 1);
    if (!/^\d+\.\d+\.\d+/.test(version)) {
      // workspace:, github:, git+..., file:, link:, a tarball URL. The name ends at the first @ past a scope.
      const cut = spec.indexOf("@", 1);
      const source = spec.slice(cut + 1);
      if (cut <= 0 || source.startsWith("workspace:")) continue;
      add(pkey, `${spec.slice(0, cut)}@${source}`, { name: spec.slice(0, cut), version: source, source, direct: directKind(source.replace(/^link:/, "file:")) });
      continue;
    }
    // A registry entry is [spec, registry, info, integrity].
    const p: LockedPackage = { name, version };
    if (entry[3] !== undefined && entry[3] !== "") {
      try {
        if (typeof entry[3] !== "string") throw new Error("integrity is not text");
        p.integrity = sriHashes(entry[3]).map((h) => h.sri).join(" ");
      } catch (err) {
        throw new Error(`cannot read ${spec}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (typeof entry[1] === "string" && entry[1] && !registryField(entry[1], name, version)) p.direct = "url";
    const registry = p.direct ? undefined : npmPrivateRegistry(entry[1]);
    if (registry) p.registry = registry;
    if (typeof entry[1] === "string" && entry[1]) p.source = entry[1];
    if (typeof entry[3] === "string") p.digest = entry[3];
    const key = `${name}@${version} ${p.source ?? ""} ${p.digest ?? ""}`;
    add(pkey, key, p);
  }
  if (opts.descriptors !== false) addDescriptors(lock, byKey);
  return out;
}
