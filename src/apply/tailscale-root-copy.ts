// A host whose Tailscale daemon runs from a root-owned copy under its own launchd label (apply.tailscaleRootCopy), not from the Homebrew folder the agent user can write.
// This is the check before anything is installed: every part must be right, or tailscale is held with the one reason that failed. Everything here only reads, through the run's
// own exec and file system, so a test needs no root: an owner, mode or ACL that cannot be read is a hold, never a pass.

import { basename, dirname } from "node:path";
import { parsePrintCommand, printedRunning } from "./owner-waiter.ts";
import { TAILSCALE_LABELS, plistTarget } from "./restart-gate.ts";
import { baseVersion, sameVersion } from "./tailscale-sweep.ts";
import { versionBehind } from "./pinned-daemon.ts";

export interface RootCopyEnv {
  /** One read of the host: launchctl print, stat, ls, the tailscale CLI. Soft: a timeout or a failure is an answer, never a throw. */
  ask(argv: string[]): Promise<{ rc: number; out: string }>;
  exists(path: string): Promise<boolean>;
  home: string;
  uid: number;
  /** The tailscale command line tool (read-only: `status --json`). */
  tailscale: string;
}

export interface RootCopyConfig {
  label: string;
  program: string;
}

/** What a host with the setting is held with once every check passes: the waiting for the root step and the rollback are not built into this version. */
export const ROOT_COPY_UNFINISHED = "this version of oUpdate cannot finish an upgrade on a root-copy host yet";

/**
 * THE rule of a root-copy host: this run leaves tailscale alone. Asked in two places (run.ts, when the pending records are loaded, and run-steps.ts, for the stale-keg step's leftAlonePkgs);
 * the release check section reads the map the first one sets aside, and the sweep gate reads the key itself (run-brew.ts). True for the package named (a name or a tap-qualified name) when the setting is on.
 * What it covers: an open check from before the root copy (its record is set aside untouched), and an old job on a keg that is gone (reported, never restarted or queued).
 */
export const leavesTailscaleAlone = (cfg: { tailscaleRootCopy?: unknown }, name: string): boolean => cfg.tailscaleRootCopy !== undefined && name.split("/").at(-1) === "tailscale";

/**
 * The same rule for a queued owner restart (the owner waiter's queue): an entry for a known Tailscale label, or for a keg of the tailscale rack, is left alone on a root-copy host. A restart
 * queued before the setting existed must not run after it, by the waiter or by a run: asked right before the waiter acts and where the queue is read (owner-waiter.ts, run-release.ts).
 */
export const leavesQueuedTailscaleAlone = (cfg: { tailscaleRootCopy?: unknown }, q: { label: string; target: string; keg: string }): boolean =>
  cfg.tailscaleRootCopy !== undefined && (TAILSCALE_LABELS.some((l) => q.label === l || q.target.endsWith(`/${l}`)) || basename(dirname(q.keg)) === "tailscale");

/** What the waiter or a run logs for a queued entry it drops under the rule. */
export const queuedLeftAloneText = (label: string): string => `${label}: this host runs its tailscale daemon from a root copy (apply.tailscaleRootCopy), so the restart queued before it is dropped, never run`;

/** What a run says about a tailscale check that was open when the setting was turned on (a dry run says what a live run does not do). */
export const openCheckText = (version: string | undefined, dry: boolean): string =>
  `a check of ${version ?? "an unread version"} from before the root copy is open: ${dry ? "a live run keeps it" : "it is kept"} as it is, nothing is restarted, verified, uninstalled or recorded for it`;

/** `program` and every folder above it, nearest first, ending at "/". */
export function pathChain(program: string): string[] {
  const out = [program];
  let p = program;
  while (p !== "/") {
    p = p.slice(0, p.lastIndexOf("/")) || "/";
    out.push(p);
  }
  return out;
}

/** Why a path cannot be trusted as part of a root-owned copy, or "" when it can: owned by root, no link, no group or other write, no ACL. Unreadable is a reason. */
async function pathProblem(env: RootCopyEnv, path: string, isProgram: boolean): Promise<string> {
  const st = await env.ask(["/usr/bin/stat", "-f", "%u:%g:%Lp:%HT", path]);
  const m = st.rc === 0 ? /^(\d+):(\d+):(\d+):(.+)$/.exec(st.out.trim()) : null;
  if (!m) return `${path}: its owner and mode could not be read`;
  const kind = m[4]!;
  if (/link/i.test(kind)) return `${path} is a link`;
  if (isProgram && !/regular file/i.test(kind)) return `${path} is not a regular file`;
  if (!isProgram && !/directory/i.test(kind)) return `${path} is not a directory`;
  if (Number(m[1]) !== 0) return `${path} is not owned by root (owner ${m[1]})`;
  const mode = parseInt(m[3]!, 8);
  if (Number.isNaN(mode)) return `${path}: its mode could not be read`;
  if (mode & 0o022) return `${path} is writable by group or others (mode ${m[3]})`;
  // Decided by the lines, not by the character after the mode: with both an extended attribute and an ACL ls prints "@" there and the ACL entries only on the lines after the first (with an
  // ACL alone it prints "+"). Any non-empty line after the first is an ACL entry; the character may be none or "@"; "+" is an ACL; anything else could not be read.
  const acl = await env.ask(["/bin/ls", "-lde", path]);
  const lines = acl.rc === 0 ? acl.out.split("\n") : [];
  const head = /^(\S{10})(\S?)\s/.exec(lines[0] ?? "");
  if (!head) return `${path}: its ACL could not be read`;
  if (lines.slice(1).some((l) => l.trim() !== "") || head[2] === "+") return `${path} has an ACL`;
  if (head[2] !== "" && head[2] !== "@") return `${path}: its ACL could not be read`;
  return "";
}

/**
 * Why this host's root-copy daemon is not ready for an upgrade, or "" when it is. In order: the label's plist exists (a system daemon) and the job runs from `program`; none of the
 * three known Tailscale labels has a plist (both daemons would load at boot); `program` and every folder above it are root's, no links, no group or other write, no ACL; the
 * daemon's version is read, and is the keg's. A daemon older than the keg says the root step is due (never a stale copy).
 */
export async function rootCopyNotReady(env: RootCopyEnv, rc: RootCopyConfig, current: string | undefined): Promise<string> {
  const plist = `/Library/LaunchDaemons/${rc.label}.plist`;
  if (!(await env.exists(plist))) {
    return (await env.exists(`${env.home}/Library/LaunchAgents/${rc.label}.plist`))
      ? `the root copy's plist for ${rc.label} is a user LaunchAgent, not a system daemon in /Library/LaunchDaemons`
      : `no plist for the root copy's label ${rc.label} in /Library/LaunchDaemons`;
  }
  const target = `system/${rc.label}`;
  const printed = await env.ask(["launchctl", "print", target]);
  if (printed.rc !== 0 || !printedRunning(printed.out)) return `${target} is not running`;
  const runs = parsePrintCommand(printed.out)[0];
  if (runs !== rc.program) return `${target} runs ${runs === undefined ? "a program that could not be read" : runs}, not the root copy ${rc.program}`;
  const known: string[] = [];
  for (const label of TAILSCALE_LABELS) if (await plistTarget(env, label)) known.push(label);
  if (known.length) return `a plist of a known Tailscale label exists beside the root copy (${known.join(", ")}): both daemons would load at boot`;
  for (const [i, p] of pathChain(rc.program).entries()) {
    const why = await pathProblem(env, p, i === 0);
    if (why) return `the root copy is not safe: ${why}`;
  }
  const st = await env.ask([env.tailscale, "status", "--json"]);
  if (st.rc !== 0) return `tailscale status exited ${st.rc}, the root copy's version could not be read`;
  let daemon: unknown;
  try {
    daemon = (JSON.parse(st.out) as { Version?: unknown } | null)?.Version;
  } catch {
    daemon = undefined;
  }
  if (typeof daemon !== "string" || baseVersion(daemon) === "") return "the root copy's version could not be read";
  if (!current || baseVersion(current) === "") return "the keg's version in use could not be read";
  if (versionBehind(daemon, current)) return `root copy is on ${baseVersion(daemon)}, the keg is on ${baseVersion(current)}: the root step is due`;
  if (!sameVersion(daemon, current)) return `the root copy runs ${baseVersion(daemon)}, not the ${baseVersion(current)} in use`;
  // The same release, but a revision (_N) is a new bottle of it, which the daemon's own version string never shows: what is known is said, not "equal".
  if (/_\d+$/.test(current.trim())) return `the root copy is on ${baseVersion(daemon)}, the same release as the keg ${current.trim()}, a revision of the keg is not shown in the daemon's version, so whether the root step is due is not known`;
  return "";
}
