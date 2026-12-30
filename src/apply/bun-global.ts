// The bun globals lane (OUP-479): packages installed with `bun add -g` live in bun's global directory, outside npm's
// globals, so the npm lane never sees them. `bun pm ls -g` names that directory (its first line) and the installed versions;
// the names come from the directory's package.json (registry versions only: an alias or a git, file or URL source is not
// managed here), the latest from the npm registry. What is outdated then goes through the npm
// lane's own review and verify path (npmSection with a globals backend): the registry reads, the structural pre-gate and the
// model review are npm's; only the install (`bun add -g --registry=<registry> <name>@<version>`, exactly the reviewed version
// from the reviewed registry) and the installed read are bun's. The installed read checks the bytes too: bun.lock's integrity
// for the package must be the registry's for that version, so a scoped registry that served other bytes is FLAGGED. The dependencies the review read are read back from bun.lock (the copy nested under the parent, else the hoisted one) and compared like npm's `npm ls` read-back, their integrity with the registry's as well (OUP-609).
// Fail-closed: a package named in package.json that the tree does not list, one the registry gives no latest for, or a tree
// that lists packages with no package.json beside it fails the query, as does a header that counts packages above no tree line. A
// package at the latest version whose bun.lock integrity differs from the registry's (both read) is FLAGGED every run and never
// reinstalled by the lane (a reinstall would overwrite the evidence; a person clears it). A host with no bun is not managed here; an empty global tree has
// nothing to update.

import { join } from "node:path";
import type { Reviewer } from "../review.ts";
import { LOG_ONLY, type Exec } from "./exec.ts";
import { verText } from "./extensions/lane.ts";
import { npmSection, type NpmRun, type Outdated } from "./npm.ts";
import { npmSaidNo, readNewDependency } from "./npm-newdep.ts";

export interface BunGlobalOptions {
  bun: string;
  /** npm, for the registry reads of the review. */
  npm: string;
  host: string;
  registry: string;
  dryRun: boolean;
  readText: (path: string) => Promise<string | undefined>;
  /** The registry's latest version of a package; undefined when it cannot be read. */
  latest: (name: string) => Promise<string | undefined>;
  notify: (text: string) => void | boolean | Promise<void | boolean>;
  trackStuck: (pending: string[]) => string[] | undefined;
  record?: (entries: { manager: "npm" | "bun"; name: string; from: string; to: string }[]) => Promise<void>;
  logFile?: string;
  /** The config's reviewBudgetMs: the review call's time, as in the npm lane. */
  reviewBudgetMs?: number;
  /** The reader of an added dependency (default: the registry read, as in the npm lane); a test seam. */
  newDep?: (name: string, version: string) => ReturnType<typeof readNewDependency>;
  /** The config's npmNewDependencyDays and its note, as in the npm lane. */
  newDepDays?: number;
  newDepDaysNote?: string;
  into?: NpmRun;
}

/** The integrity bun.lock records for a top-level package at a version: `"name": ["name@version", "<registry>", {...}, "sha512-..."]`. */
export function lockIntegrity(lock: string, name: string, version: string): string | undefined {
  const head = `${JSON.stringify(name)}: [${JSON.stringify(`${name}@${version}`)},`;
  for (const line of lock.split("\n")) {
    if (!line.trim().startsWith(head)) continue;
    return line.match(/"(sha\d+-[^"]+)"\],?\s*$/)?.[1];
  }
  return undefined;
}

/**
 * The entry bun.lock records for a package key: `"<key>": ["<name>@<version>", "<registry>", {...}, "sha512-..."]`. A key is the package's own name for a
 * top-level (hoisted) copy, or `<parent>/<name>` for the copy nested under its parent. Undefined when the key is not there; "unrecognised" when it is, but its
 * first element is not `<name>@<version>` for that name (an alias to another package, or a shape this reader does not know). The integrity is undefined when
 * the entry has none.
 */
export function lockEntry(lock: string, key: string, name: string): { version: string; integrity?: string } | "unrecognised" | undefined {
  const head = `${JSON.stringify(key)}: [`;
  const pre = `"${name}@`;
  for (const line of lock.split("\n")) {
    const l = line.trim();
    if (!l.startsWith(head)) continue;
    const rest = l.slice(head.length);
    const version = rest.startsWith(pre) ? rest.slice(pre.length).match(/^([^"]+)"/)?.[1] : undefined;
    if (!version) return "unrecognised";
    const integrity = l.match(/"(sha\d+-[^"]+)"\],?\s*$/)?.[1];
    return integrity ? { version, integrity } : { version };
  }
  return undefined;
}

/** The version of a lock entry (lockEntry), undefined when the key is not there or its entry is unrecognised. */
export function lockVersion(lock: string, key: string, name: string): string | undefined {
  const e = lockEntry(lock, key, name);
  return e && e !== "unrecognised" ? e.version : undefined;
}

/** A package.json dependency spec the registry serves: a version, range or tag, never an alias, git, file or URL source. */
const registrySpec = (spec: unknown) => typeof spec === "string" && !/[:/]/.test(spec);

/** Name → version from `bun pm ls -g`: one top-level "├── name@version" or "└── name@version" line per package. */
export function parseBunLs(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split("\n")) {
    const m = line.match(/^[├└]── (\S+)$/);
    if (!m) continue;
    const at = m[1]!.lastIndexOf("@");
    if (at > 0) out.set(m[1]!.slice(0, at), m[1]!.slice(at + 1));
  }
  return out;
}

export async function bunGlobalSection(exec: Exec, r: Reviewer, o: BunGlobalOptions): Promise<{ status: string; log: string[]; errored: boolean }> {
  const tree = async (): Promise<{ dir?: string; count?: number; pkgs: Map<string, string> } | "missing" | undefined> => {
    let q;
    try {
      q = await exec([o.bun, "pm", "ls", "-g"]);
    } catch {
      return "missing";
    }
    if (q.rc === 127) return "missing";
    // The first line names bun's own global directory: "<dir> node_modules (N installed)".
    const count = q.out.match(/^\/.*? node_modules \((\d+) installed\)/)?.[1];
    return q.rc === 0 ? { dir: q.out.match(/^(\/.*?) node_modules \(/)?.[1], ...(count === undefined ? {} : { count: Number(count) }), pkgs: parseBunLs(q.out) } : undefined;
  };
  const readLock = (dir: string | undefined) => (dir ? o.readText(join(dir, "bun.lock")).catch(() => undefined) : Promise.resolve(undefined));
  // The registry's integrity for a version, read from the reviewed registry; a failed read is said once, so an outage does not switch the check off silently.
  // The versions the registry said no to: its answer, so the lane is not unread for them.
  const refused = new Set<string>();
  const registryIntegrity = async (pkg: string, v: string) => {
    const q = await exec([o.npm, "view", `${pkg}@${v}`, "dist.integrity", `--registry=${o.registry}`]);
    if (q.rc !== 0 && npmSaidNo(q)) refused.add(`${pkg}@${v}`);
    if (q.rc !== 0) run.log.push(`  bun: npm view ${pkg}@${v} dist.integrity failed (rc ${q.rc}) — integrity not checked`);
    const got = q.rc === 0 ? q.out.trim().split("\n")[0] || undefined : undefined;
    // An rc-0 answer with nothing in it is as unread as a failed one: said, so it is not a silent off (a current package's read is made once per run).
    if (q.rc === 0 && !got) run.log.push(`  bun: npm view ${pkg}@${v} dist.integrity returned no integrity — integrity not checked`);
    return got;
  };
  // A package at its latest version is checked once per run, though the lane asks for the outdated list again after the installs.
  const currentChecks = new Map<string, Promise<string | undefined>>();
  const run: NpmRun = o.into ?? { log: [], pending: [], upgraded: [], failed: [], held: [], errored: false };
  // The not-managed lines are logged once, though the lane asks for the outdated list again after the installs.
  const said = new Set<string>();
  // What switches the integrity check off for the whole lane (not one package): said in the lane's status as `flag:` parts, like containers.ts, so a quiet
  // "nothing to update" is not read as checked. Never a notice, never a failed run.
  const flagParts = new Set<string>();
  const regFailed = new Set<string>();
  const res = await npmSection(exec, r, {
    npm: o.npm, host: o.host, registry: o.registry, dryRun: o.dryRun, logFile: o.logFile, notify: o.notify, trackStuck: o.trackStuck, record: o.record, reviewBudgetMs: o.reviewBudgetMs, into: run,
    newDep: o.newDep ?? ((name, version) => readNewDependency(exec, name, version, { npm: o.npm, registry: o.registry })),
    newDepDays: o.newDepDays, newDepDaysNote: o.newDepDaysNote,
    globals: {
      label: "bun",
      async outdated() {
        const t = await tree();
        if (t === "missing") return { missing: true };
        if (!t) return { why: "bun pm ls -g failed" };
        // A header that counts packages and tree lines that name none: the format changed, or the read was cut.
        if (!t.pkgs.size && t.count) return { why: `bun pm ls -g reports ${t.count} installed but lists no package line` };
        // An empty tree has nothing to update, unless the global package.json names a package it does not list (checked below).
        if (!t.pkgs.size && !t.dir) return { why: "bun pm ls -g printed no global directory and no package line" };
        if (!t.dir) return { why: "bun pm ls -g named no global directory" };
        const file = join(t.dir, "package.json");
        const text = await o.readText(file).catch(() => undefined);
        if (text === undefined && !t.pkgs.size) return { map: new Map() };
        if (text === undefined) return { why: `${file} is missing, while bun pm ls -g lists ${t.pkgs.size} packages` };
        let names: string[];
        try {
          const deps = (JSON.parse(text) as { dependencies?: unknown }).dependencies;
          const all = deps && typeof deps === "object" && !Array.isArray(deps) ? Object.entries(deps) : [];
          for (const [n, spec] of all) {
            if (registrySpec(spec) || said.has(n)) continue;
            said.add(n);
            run.log.push(`  bun: ${n} is not managed here (${String(spec)} is not a registry version)`);
          }
          names = all.filter(([, spec]) => registrySpec(spec)).map(([n]) => n);
        } catch {
          return { why: "the global package.json is not readable" };
        }
        const map = new Map<string, Outdated>();
        const flagged: string[] = [];
        // A version, ^ or ~ range stays where bun.lock put it; a tag ("latest") moves when any package is added.
        const specs = (JSON.parse(text) as { dependencies?: Record<string, unknown> }).dependencies ?? {};
        const loose = new Set(names.filter((n) => !/^[\^~=v]*\d+(\.[\dx*]+){0,2}([-+][\w.+-]*)?$/.test(String(specs[n]))));
        const lock = await readLock(t.dir);
        // A failed read for one package does not end the pass: the packages after it are still checked, so a held mismatch there is not lost while the cause persists.
        let why: string | undefined;
        const examined: string[] = [];
        for (const n of names) {
          const current = t.pkgs.get(n);
          if (!current) {
            why ??= `${n} not in bun pm ls -g`;
            continue;
          }
          const latest = await o.latest(n).catch(() => undefined);
          if (!latest) {
            why ??= `${n}: no latest version from the registry`;
            continue;
          }
          // A version Bun cannot order (an installed one is whatever a package.json says, a registry one whatever the registry answers) is a failed read for
          // this package, said once: never a throw that ends the lane. The packages after it are still checked.
          let order: number;
          try {
            order = Bun.semver.order(latest, current);
          } catch {
            const bad = (() => { try { Bun.semver.order(latest, "0.0.0"); return `installed version ${verText(current)}`; } catch { return `registry version ${verText(latest)}`; } })();
            why ??= `${n}: ${bad} is not a semantic version`;
            continue;
          }
          if (order > 0) map.set(n, { current, next: latest });
          else {
            // A package at the latest version whose bun.lock integrity differs from the registry's (both read) is FLAGGED every run, never
            // reinstalled here: a reinstall would overwrite the evidence, and any hook in the bytes has already run. A person clears it with a
            // manual reinstall. An unread side is no evidence, and with no lock entry there is nothing to compare, so no registry read.
            // Said once each, though the lane asks again after the installs: a check that is off must not be off silently.
            const off = (key: string, text: string) => {
              if (said.has(key)) return;
              said.add(key);
              run.log.push(`  bun: ${text} — integrity not checked`);
            };
            examined.push(n);
            if (lock === undefined) off("lock:*", "bun.lock could not be read");
            const got = lock === undefined ? undefined : lockIntegrity(lock, n, current);
            if (lock !== undefined && !got) off(`lock:${n}@${current}`, `${n}@${current} has no integrity in bun.lock`);
            if (!got) continue;
            const key = `${n}@${current}`;
            if (!currentChecks.has(key)) currentChecks.set(key, registryIntegrity(n, current));
            const want = await currentChecks.get(key)!;
            if (want === undefined) {
              regFailed.add(n);
              if (!refused.has(key)) run.unread = true;
            }
            if (want && got !== want) flagged.push(`${n} installed ${current} (bun.lock integrity ${got}, the registry's ${want})`);
          }
        }
        if (examined.length > 0) {
          if (lock === undefined) flagParts.add("flag: bun.lock could not be read, integrity of current packages not checked");
          else if (!examined.some((n) => lockIntegrity(lock, n, t.pkgs.get(n)!) !== undefined)) flagParts.add("flag: bun.lock has no integrity for any listed package, integrity of current packages not checked");
        }
        return why === undefined ? { map, flagged, loose } : { why, flagged };
      },
      // The dependencies the review read are the ones that landed: bun's own resolver picked them, and bun.lock says which. The copy nested under the parent wins
      // whenever its key is there, else the hoisted one at the top; a dependency the lock does not list, a nested entry of a shape this reader does not know (never
      // the hoisted copy in its place), or a lock that cannot be read, is "unknown", as in the npm lane. A version that matches has its bytes checked too, like the
      // parent's: bun.lock's integrity must be the registry's for the version read, and an integrity unread on either side is no match.
      async nested(pkg, read) {
        if (!read.length) return [];
        const t = await tree();
        const lock = t && t !== "missing" ? await readLock(t.dir) : undefined;
        const off: string[] = [];
        for (const [n, v] of read) {
          const e = lock === undefined ? undefined : lockEntry(lock, `${pkg}/${n}`, n) ?? lockEntry(lock, n, n);
          if (!e || e === "unrecognised") off.push(`${n} unknown, read ${v}`);
          else if (e.version !== v) off.push(`${n} ${e.version}, read ${v}`);
          else {
            const want = await registryIntegrity(n, v);
            if (!e.integrity || e.integrity !== want) off.push(`${n} ${v} (bun.lock integrity ${e.integrity ?? "unread"}, the registry's ${want ?? "unread"}), read ${v}`);
          }
        }
        return off;
      },
      install: (pkg, version) => exec([o.bun, "add", "-g", `--registry=${o.registry}`, `${pkg}@${version}`], { ...LOG_ONLY }),
      async installed(pkg) {
        const t = await tree();
        const v = t && t !== "missing" ? t.pkgs.get(pkg) : undefined;
        if (!v || !t || t === "missing") return v;
        // The bytes, not only the version: bun.lock's integrity must be the registry's for that version.
        const lock = await readLock(t.dir);
        const got = lock === undefined ? undefined : lockIntegrity(lock, pkg, v);
        const want = await registryIntegrity(pkg, v);
        return got && got === want ? v : `${v} (bun.lock integrity ${got ?? "unread"}, the registry's ${want ?? "unread"})`;
      },
    },
  });
  if (regFailed.size) flagParts.add(`flag: registry integrity read failed for ${[...regFailed].join(", ")}, integrity not checked`);
  return { ...res, status: [res.status, ...flagParts].join("; "), errored: run.errored };
}
