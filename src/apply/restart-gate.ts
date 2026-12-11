// The busy gate (config tailscaleBusyCheck) every restart of a Tailscale daemon passes, right before the command that restarts it runs: the run's restart of
// upgraded daemons (kickstart, root helper, owner command, or the deferred script), the stale-keg step's restart, and the owner waiter's restart (inline for a
// release check, or the waiter process working its queue). Keyed by what is restarted: a Tailscale daemon label, or a job off a Tailscale keg; never by the
// package a holder happens to map. Exit 0 of the check is "not busy"; anything else, a timeout, or a check that cannot run is busy: no restart, and whoever
// asks again (the release check's owner restart, the next run) decides later. The rollback's restart passes ungated: a busy host is never kept on a failed keg.

import { basename, dirname } from "node:path";
import type { Exec } from "./exec.ts";
import { busyCheck } from "./tailscale-sweep.ts";

/** The launchd labels of a Tailscale daemon (Homebrew's two and the vendor's). */
export const TAILSCALE_LABELS: readonly string[] = ["sh.brew.tailscale", "homebrew.mxcl.tailscale", "com.tailscale.tailscaled"];

/** Whether restarting this target restarts Tailscale: a Tailscale daemon label, or a job whose stale keg is one of the tailscale rack. */
export const tailscaleOwned = (label: string, keg?: string) => TAILSCALE_LABELS.includes(label) || (keg !== undefined && basename(dirname(keg)) === "tailscale");

/** "" when the restart may go now; else why the host counts as busy. Asks only for a Tailscale-owned target, and only with a gate set. */
export async function restartGate(exec: Exec, gate: readonly string[] | undefined, label: string, keg?: string): Promise<string> {
  if (!gate?.length || !tailscaleOwned(label, keg)) return "";
  return busyCheck(exec, gate);
}

/** After TERM at the bound, how long a check has before KILL. */
const GRACE_SEC = 5;

/**
 * The deferred restart's script, gated: after the delay it runs the check (its argv after the package, positional, never spliced) under a watchdog, and
 * execs the helper only when the check exited 0 within the bound. The bound is kept on its own clock: a check that ignores TERM and exits 0 late is still busy.
 * The watchdog is stopped and its sleep killed as soon as the check answers. Busy is exit 75 with a line on stderr (the detached log). Positional: $0 the
 * helper, $1 the package, then the check's argv.
 */
export function gatedDeferredScript(delaySec: number, boundSec: number): string {
  return [
    `sleep ${delaySec}`,
    `p="$1"`,
    "shift",
    "s=$(date +%s)",
    '"$@" </dev/null & c=$!',
    `(sleep ${boundSec}; kill -TERM $c; sleep ${GRACE_SEC}; kill -KILL $c) 2>/dev/null & w=$!`,
    "wait $c",
    "r=$?",
    "kill -STOP $w 2>/dev/null",
    "pkill -KILL -P $w 2>/dev/null",
    "kill -KILL $w 2>/dev/null",
    "e=$(date +%s)",
    `if [ "$r" -ne 0 ] || [ $((e - s)) -ge ${boundSec} ]; then echo "$p: busy, deferred restart not made" >&2; exit 75; fi`,
    'exec sudo -n "$0" "$p"',
  ].join("; ");
}
