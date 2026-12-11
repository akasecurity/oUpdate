// The bun globals lane (OUP-479): packages installed with `bun add -g` live in <BUN_INSTALL>/install/global, outside
// npm's globals, so the npm lane never sees them. The names come from that directory's package.json, the installed versions
// from `bun pm ls -g`, the latest from the npm registry (bun installs from it). What is outdated then goes through the npm
// lane's own review and verify path (npmSection with a globals backend): the registry reads, the structural pre-gate and the
// model review are npm's; only the install (`bun add -g <name>@<version>`, exactly the reviewed version) and the installed
// read are bun's. Fail-closed: a package named in package.json that the tree does not list, or one the registry gives no
// latest for, fails the query. A host with no bun is not managed here; one with no global package.json has nothing to update.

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
  /** <BUN_INSTALL>/install/global. */
  globalDir: string;
  readText: (path: string) => Promise<string | undefined>;
  /** The registry's latest version of a package; undefined when it cannot be read. */
  latest: (name: string) => Promise<string | undefined>;
  notify: (text: string) => void | Promise<void>;
  trackStuck: (pending: string[]) => string[] | undefined;
  record?: (entries: { manager: "npm" | "bun"; name: string; from: string; to: string }[]) => Promise<void>;
  logFile?: string;
  into?: NpmRun;
}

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
  const tree = async (): Promise<Map<string, string> | "missing" | undefined> => {
    let q;
    try {
      q = await exec([o.bun, "pm", "ls", "-g"]);
    } catch {
      return "missing";
    }
    if (q.rc === 127) return "missing";
    return q.rc === 0 ? parseBunLs(q.out) : undefined;
  };
  const run: NpmRun = o.into ?? { log: [], pending: [], upgraded: [], failed: [], held: [], errored: false };
  const res = await npmSection(exec, r, {
    npm: o.npm, host: o.host, registry: o.registry, dryRun: o.dryRun, logFile: o.logFile, notify: o.notify, trackStuck: o.trackStuck, record: o.record, into: run,
    globals: {
      label: "bun",
      async outdated() {
        const t = await tree();
        if (t === "missing") return { missing: true };
        const text = await o.readText(join(o.globalDir, "package.json")).catch(() => undefined);
        if (text === undefined) return { map: new Map() };
        let names: string[];
        try {
          const deps = (JSON.parse(text) as { dependencies?: unknown }).dependencies;
          names = deps && typeof deps === "object" && !Array.isArray(deps) ? Object.keys(deps) : [];
        } catch {
          return { why: "the global package.json is not readable" };
        }
        if (!t) return { why: "bun pm ls -g failed" };
        const map = new Map<string, Outdated>();
        for (const n of names) {
          const current = t.get(n);
          if (!current) return { why: `${n} not in bun pm ls -g` };
          const latest = await o.latest(n).catch(() => undefined);
          if (!latest) return { why: `${n}: no latest version from the registry` };
          if (Bun.semver.order(latest, current) > 0) map.set(n, { current, next: latest });
        }
        return { map };
      },
      install: (pkg, version) => exec([o.bun, "add", "-g", `${pkg}@${version}`], { ...LOG_ONLY }),
      async installed(pkg) {
        const t = await tree();
        return t instanceof Map ? t.get(pkg) : undefined;
      },
    },
  });
  return { ...res, errored: run.errored };
}
