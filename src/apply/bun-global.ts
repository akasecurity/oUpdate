// The bun globals lane (OUP-479): packages installed with `bun add -g` live in bun's global directory, outside npm's
// globals, so the npm lane never sees them. `bun pm ls -g` names that directory (its first line) and the installed versions;
// the names come from the directory's package.json (registry versions only: an alias or a git, file or URL source is not
// managed here), the latest from the npm registry. What is outdated then goes through the npm
// lane's own review and verify path (npmSection with a globals backend): the registry reads, the structural pre-gate and the
// model review are npm's; only the install (`bun add -g --registry=<registry> <name>@<version>`, exactly the reviewed version
// from the reviewed registry) and the installed read are bun's. The installed read checks the bytes too: bun.lock's integrity
// for the package must be the registry's for that version, so a scoped registry that served other bytes is FLAGGED.
// Fail-closed: a package named in package.json that the tree does not list, one the registry gives no latest for, or a tree
// that lists packages with no package.json beside it fails the query. A host with no bun is not managed here; an empty
// global tree has nothing to update.

import { join } from "node:path";
import type { Reviewer } from "../review.ts";
import { LOG_ONLY, type Exec } from "./exec.ts";
import { npmSection, type NpmRun, type Outdated } from "./npm.ts";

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
  notify: (text: string) => void | Promise<void>;
  trackStuck: (pending: string[]) => string[] | undefined;
  record?: (entries: { manager: "npm" | "bun"; name: string; from: string; to: string }[]) => Promise<void>;
  logFile?: string;
  /** The config's reviewBudgetMs: the review call's time, as in the npm lane. */
  reviewBudgetMs?: number;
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
  const tree = async (): Promise<{ dir?: string; pkgs: Map<string, string> } | "missing" | undefined> => {
    let q;
    try {
      q = await exec([o.bun, "pm", "ls", "-g"]);
    } catch {
      return "missing";
    }
    if (q.rc === 127) return "missing";
    // The first line names bun's own global directory: "<dir> node_modules (N installed)".
    return q.rc === 0 ? { dir: q.out.match(/^(\/.*?) node_modules \(/)?.[1], pkgs: parseBunLs(q.out) } : undefined;
  };
  const run: NpmRun = o.into ?? { log: [], pending: [], upgraded: [], failed: [], held: [], errored: false };
  const res = await npmSection(exec, r, {
    npm: o.npm, host: o.host, registry: o.registry, dryRun: o.dryRun, logFile: o.logFile, notify: o.notify, trackStuck: o.trackStuck, record: o.record, reviewBudgetMs: o.reviewBudgetMs, into: run,
    globals: {
      label: "bun",
      async outdated() {
        const t = await tree();
        if (t === "missing") return { missing: true };
        if (!t) return { why: "bun pm ls -g failed" };
        if (!t.pkgs.size) return { map: new Map() };
        if (!t.dir) return { why: "bun pm ls -g named no global directory" };
        const file = join(t.dir, "package.json");
        const text = await o.readText(file).catch(() => undefined);
        if (text === undefined) return { why: `${file} is missing, while bun pm ls -g lists ${t.pkgs.size} packages` };
        let names: string[];
        try {
          const deps = (JSON.parse(text) as { dependencies?: unknown }).dependencies;
          const all = deps && typeof deps === "object" && !Array.isArray(deps) ? Object.entries(deps) : [];
          for (const [n, spec] of all) if (!registrySpec(spec)) run.log.push(`  bun: ${n} is not managed here (${String(spec)} is not a registry version)`);
          names = all.filter(([, spec]) => registrySpec(spec)).map(([n]) => n);
        } catch {
          return { why: "the global package.json is not readable" };
        }
        const map = new Map<string, Outdated>();
        for (const n of names) {
          const current = t.pkgs.get(n);
          if (!current) return { why: `${n} not in bun pm ls -g` };
          const latest = await o.latest(n).catch(() => undefined);
          if (!latest) return { why: `${n}: no latest version from the registry` };
          if (Bun.semver.order(latest, current) > 0) map.set(n, { current, next: latest });
        }
        return { map };
      },
      install: (pkg, version) => exec([o.bun, "add", "-g", `--registry=${o.registry}`, `${pkg}@${version}`], { ...LOG_ONLY }),
      async installed(pkg) {
        const t = await tree();
        const v = t && t !== "missing" ? t.pkgs.get(pkg) : undefined;
        if (!v || !t || t === "missing") return v;
        // The bytes, not only the version: bun.lock's integrity must be the registry's for that version.
        const lock = t.dir ? await o.readText(join(t.dir, "bun.lock")).catch(() => undefined) : undefined;
        const got = lock === undefined ? undefined : lockIntegrity(lock, pkg, v);
        const q = await exec([o.npm, "view", `${pkg}@${v}`, "dist.integrity"]);
        const want = q.rc === 0 ? q.out.trim().split("\n")[0] || undefined : undefined;
        return got && got === want ? v : `${v} (bun.lock integrity ${got ?? "unread"}, the registry's ${want ?? "unread"})`;
      },
    },
  });
  return { ...res, errored: run.errored };
}
