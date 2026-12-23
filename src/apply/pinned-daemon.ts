// The brew lane upgraded the tailscale keg, but the daemon launchd runs is a pinned copy outside brew (its program path is not in the keg): the keg
// moved and the daemon did not. This reads it and says so, and says when the pin is behind the keg. It only reads (`launchctl print`, `<program> --version`);
// the pinned daemon is never touched.

import { parsePrintCommand, readPrintedJob } from "./owner-waiter.ts";
import { TAILSCALE_LABELS, inTailscaleRack, plistTarget } from "./restart-gate.ts";
import { baseVersion } from "./tailscale-sweep.ts";
import { readRootResult } from "./tailscale-root-copy.ts";

export interface PinnedDaemonEnv {
  ask(argv: string[]): Promise<{ rc: number; out: string }>;
  exists(path: string): Promise<boolean>;
  realPath?(path: string): Promise<string | undefined>;
  home: string;
  uid: number;
  /** The tailscale command line tool: with a root copy, its `status --json` gives the daemon's version (a root-owned copy is not run from here). */
  tailscale?: string;
  /** The text of a file (the root step's result file); without it the result says nothing. */
  readFile?(path: string): Promise<string | undefined>;
}

/** How long one read (brew, launchctl, the pinned program's --version) may take: a hung pinned binary must not stall the run. */
export const PINNED_READ_TIMEOUT_MS = 10_000;

/** Whether version `a` is older than `b`, compared number by number (1.99.0 is behind 1.100.0); an unreadable part never says behind. */
export function versionBehind(a: string, b: string): boolean {
  const n = (v: string) => baseVersion(v).split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
  const x = n(a), y = n(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = x[i] ?? 0, q = y[i] ?? 0;
    // An unreadable part is NaN: it differs from anything and compares false both ways, so it never says behind.
    if (p !== q) return p < q;
  }
  return false;
}

/**
 * What to say about the tailscale daemon after the keg was upgraded: "" when the daemon runs from the keg (or none is found), else
 * "keg moved, daemon on pinned copy <version>", with " BEHIND the keg <keg>" when the pin is older. `keg` is the keg version, when known.
 */
export async function pinnedDaemonNote(env: PinnedDaemonEnv, o: { brew: string; keg: string | undefined; rootCopy?: { label: string; program: string; result?: string } }): Promise<string> {
  // A deliberate root copy (apply.tailscaleRootCopy): never read as a stale pin, never "keg moved". What is known is said, and "(intended)" only when the job runs the configured program and
  // its version was read and is not newer than the keg: a job that is not loaded or runs another program, a version that was not read or not compared, and a daemon newer than the keg
  // (the state after a keg rollback) are each their own text, which the digest files under "Waiting on you".
  if (o.rootCopy) {
    const target = `system/${o.rootCopy.label}`;
    const printed = await env.ask(["launchctl", "print", target]);
    const job = readPrintedJob(printed, o.rootCopy.program);
    // A print that could not be read (it failed, timed out, or showed no state or no program) is said so; only a job the print shows stopped, or on another program, is "not running from".
    if (job.job === "unread") return `root copy job ${target} could not be read`;
    if (job.job !== "running") return `root copy job ${target} is not running from ${o.rootCopy.program}`;
    const st = env.tailscale ? await env.ask([env.tailscale, "status", "--json"]) : undefined;
    let ver: string | undefined;
    try {
      const v = st?.rc === 0 ? (JSON.parse(st.out) as { Version?: unknown } | null)?.Version : undefined;
      ver = typeof v === "string" ? baseVersion(v).match(/^\d+(?:\.\d+)+/)?.[0] : undefined;
    } catch {
      ver = undefined;
    }
    if (!ver) return "root copy (version not read), not compared with the keg";
    const kegBase = o.keg ? baseVersion(o.keg).match(/^\d+(?:\.\d+)+$/)?.[0] : undefined;
    if (!kegBase) return `root copy ${ver}, keg version not read, not compared`;
    if (versionBehind(ver, kegBase)) {
      // The root step restored this copy and said so: it runs that version on purpose, so the root step is not due.
      const res = await readRootResult({ ask: env.ask as never, exists: env.exists, home: env.home, uid: env.uid, tailscale: env.tailscale ?? "tailscale", ...(env.readFile ? { readFile: env.readFile } : {}) }, o.rootCopy.result);
      if (res && res.outcome === "RESTORED" && !versionBehind(ver, baseVersion(res.version)) && !versionBehind(baseVersion(res.version), ver)) return `root copy ${ver} (intended), restored to ${baseVersion(res.version)}, the keg is ${kegBase}`;
    }
    if (versionBehind(ver, kegBase)) return `root copy ${ver} (intended), BEHIND the keg ${kegBase}: root step due`;
    if (versionBehind(kegBase, ver)) return `root copy ${ver}, NEWER than the keg ${kegBase}`;
    // The same release: a revision (_N) of the keg is a new bottle of it, which the daemon's own version string does not show.
    const rev = o.keg ? /_(\d+)$/.exec(o.keg.trim())?.[1] : undefined;
    return `root copy ${ver} (intended)${rev ? `, keg revision _${rev} not compared` : ""}`;
  }
  const c = await env.ask([o.brew, "--cellar"]);
  const cellar = c.rc === 0 ? c.out.trim() : "";
  if (!cellar.startsWith("/")) return "";
  const resolve = async (path: string): Promise<string> => {
    if (!env.realPath) return path;
    try {
      return (await env.realPath(path)) ?? path;
    } catch {
      return path;
    }
  };
  // The Cellar may itself be a link: both sides are compared resolved.
  const root = await resolve(cellar);
  for (const label of TAILSCALE_LABELS) {
    const target = await plistTarget(env, label);
    if (!target) continue;
    const printed = await env.ask(["launchctl", "print", target]);
    if (printed.rc !== 0) continue;
    const program = parsePrintCommand(printed.out)[0];
    if (!program?.startsWith("/")) continue;
    if (inTailscaleRack(root, program) || inTailscaleRack(root, await resolve(program))) return "";
    const v = await env.ask([program, "--version"]);
    const ver = v.rc === 0 ? v.out.split("\n")[0]!.trim().match(/^v?(\d+(?:\.\d+)+)/)?.[1] : undefined;
    if (!ver) return "keg moved, daemon on pinned copy (version not read)";
    return `keg moved, daemon on pinned copy ${ver}${o.keg && versionBehind(ver, o.keg) ? ` BEHIND the keg ${baseVersion(o.keg)}` : ""}`;
  }
  return "";
}
