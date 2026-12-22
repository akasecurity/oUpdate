// The busy gate (config tailscaleBusyCheck) every restart of a Tailscale daemon passes, right before the command that restarts it runs: the run's restart of
// upgraded daemons (kickstart, root helper, owner command, or the deferred script), the stale-keg step's restart, and the owner waiter's restart (inline for a
// release check, or the waiter process working its queue). Keyed by what is restarted: a Tailscale daemon label, or a job off a Tailscale keg; never by the
// package a single holder row names: the label, or anything the restarted pid maps (its executable or a library) in the tailscale rack. Exit 0 of the check is
// "not busy"; anything else, a timeout, or a check that cannot run is busy: no restart, and whoever asks again (the release check's owner restart, the next
// run) decides later. The rollback's own restarts pass ungated, and so do the owners a rollback hands to the owner waiter (queued marked `rollback`, by a
// rolled-back record of a removed check) while their formula is still linked to the restored keg; a newer keg linked meanwhile is gated. Residual: a
// rollback whose restored restart failed ends its record, and a later run's stale-keg scan queues the owner unmarked (it has no record to tell it a
// rollback), so on a busy host that owner waits, and the host can stay on the failed keg's daemon.

import type { Exec } from "./exec.ts";
import { busyCheck } from "./tailscale-sweep.ts";

/** The launchd labels of a Tailscale daemon (Homebrew's two and the vendor's). */
export const TAILSCALE_LABELS: readonly string[] = ["sh.brew.tailscale", "homebrew.mxcl.tailscale", "com.tailscale.tailscaled"];

/** The label names as a "no daemon" note prints them: "a, b or c". */
export const tailscaleLabelsOr = (): string => `${TAILSCALE_LABELS.slice(0, -1).join(", ")} or ${TAILSCALE_LABELS.at(-1)}`;

/**
 * Where launchd holds `label` by its plist: `system/<label>` when /Library/LaunchDaemons/<label>.plist exists, else `gui/<uid>/<label>` when ~/Library/LaunchAgents/<label>.plist does, else
 * undefined. The system daemon wins over the user agent. One copy of the lookup for the callers that all read it this way; a caller that needs a default or only the domain derives it.
 */
export async function plistTarget(env: { exists: (path: string) => Promise<boolean>; home: string; uid: number }, label: string): Promise<string | undefined> {
  if (await env.exists(`/Library/LaunchDaemons/${label}.plist`)) return `system/${label}`;
  if (await env.exists(`${env.home}/Library/LaunchAgents/${label}.plist`)) return `gui/${env.uid}/${label}`;
  return undefined;
}

/** Whether a path (a keg, or a file in one) is in the tailscale rack of `cellar`. */
export const inTailscaleRack = (cellar: string, path: string) => `${path}/`.startsWith(`${cellar}/tailscale/`);

/** Whether restarting this label restarts Tailscale by its name alone. */
export const tailscaleOwned = (label: string) => TAILSCALE_LABELS.includes(label);

/**
 * Why the host counts as busy; "" when it was asked and the restart may go now; undefined when it was not asked (no gate, or not a Tailscale target). Asks
 * only with a gate set, for a Tailscale daemon label or a target `alsoOwned` says runs Tailscale (read only when the label does not already say so).
 */
export async function restartGate(exec: Exec, gate: readonly string[] | undefined, label: string, alsoOwned: () => boolean | Promise<boolean> = () => false): Promise<string | undefined> {
  if (!gate?.length) return undefined;
  if (!tailscaleOwned(label) && !(await alsoOwned())) return undefined;
  return busyCheck(exec, gate);
}

/** After TERM at the bound, how long a check has before KILL. */
const GRACE_SEC = 5;

/**
 * The deferred restart's script, gated: after the delay it runs the check (its argv after the package, positional, never spliced) under a watchdog, and
 * execs the helper only when the check exited 0 within the bound. The bound is kept on its own clock: a check that ignores TERM and exits 0 late is still busy.
 * The check runs in its own process group, and the watchdog signals the group: nothing the check started outlives a timeout (as exec.ts does inline),
 * where the shell has job control; without it only the check's own pid is signalled.
 * The watchdog is stopped and its sleep killed as soon as the check answers. Busy is exit 75 with a line on stderr (the detached log). Positional: $0 the
 * helper, $1 the package, then the check's argv.
 */
export function gatedDeferredScript(delaySec: number, boundSec: number): string {
  return [
    `sleep ${delaySec}`,
    `p="$1"`,
    "shift",
    "s=$(date +%s)",
    // The check in its own process group (job control on for its launch only), so the watchdog stops it with everything it started. A shell without job
    // control here (dash without a tty) leaves it in the script's group: the group kill fails and the check's own pid is signalled, so the bound holds.
    'set -m 2>/dev/null; "$@" </dev/null & c=$!; set +m 2>/dev/null',
    `(sleep ${boundSec}; kill -TERM -$c || kill -TERM $c; sleep ${GRACE_SEC}; kill -KILL -$c || kill -KILL $c) 2>/dev/null & w=$!`,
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
