// The brew lane upgraded the tailscale keg, but the daemon launchd runs is a pinned copy outside brew (its program path is not in the keg): the keg
// moved and the daemon did not. This reads it and says so, and says when the pin is behind the keg. It only reads (`launchctl print`, `<program> --version`);
// the pinned daemon is never touched.

import { parsePrintCommand } from "./owner-waiter.ts";
import { TAILSCALE_LABELS, inTailscaleRack } from "./restart-gate.ts";
import { baseVersion } from "./tailscale-sweep.ts";

export interface PinnedDaemonEnv {
  ask(argv: string[]): Promise<{ rc: number; out: string }>;
  exists(path: string): Promise<boolean>;
  realPath?(path: string): Promise<string | undefined>;
  home: string;
  uid: number;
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
export async function pinnedDaemonNote(env: PinnedDaemonEnv, o: { brew: string; keg: string | undefined }): Promise<string> {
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
    let target: string;
    if (await env.exists(`/Library/LaunchDaemons/${label}.plist`)) target = `system/${label}`;
    else if (await env.exists(`${env.home}/Library/LaunchAgents/${label}.plist`)) target = `gui/${env.uid}/${label}`;
    else continue;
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
