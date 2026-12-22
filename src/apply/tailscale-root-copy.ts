// A host whose Tailscale daemon runs from a root-owned copy under its own launchd label (apply.tailscaleRootCopy), not from the Homebrew folder the agent user can write.
// This is the check before anything is installed: every part must be right, or tailscale is held with the one reason that failed. Everything here only reads, through the run's
// own exec and file system, so a test needs no root: an owner, mode or ACL that cannot be read is a hold, never a pass.

import { basename, dirname } from "node:path";
import { parsePrint, parsePrintCommand, printedRunning } from "./owner-waiter.ts";
import { TAILSCALE_LABELS, plistTarget } from "./restart-gate.ts";
import { baseVersion, sameVersion } from "./tailscale-sweep.ts";
import { versionBehind } from "./pinned-daemon.ts";

export interface RootCopyEnv {
  /** The text of a file, or undefined when there is none (the root step's result file). Optional: without it the result file says nothing. */
  readFile?(path: string): Promise<string | undefined>;
  /** One read of the host: launchctl print, stat, ls, the tailscale CLI. Soft: a timeout or a failure is an answer, never a throw. */
  ask(argv: string[]): Promise<{ rc: number; out: string; err?: string }>;
  exists(path: string): Promise<boolean>;
  home: string;
  uid: number;
  /** The tailscale command line tool (read-only: `status --json`). */
  tailscale: string;
}

export interface RootCopyConfig {
  label: string;
  program: string;
  /** The root step's public result file (one line, see readRootResult). */
  result?: string;
}

/**
 * The mark of a record made by the root-copy flow: written with the first save of the attempt, before brew upgrade. A record with the mark is worked by this flow (waiting for the root step,
 * superseded, rolled back); one without it (an open check from before the setting) is set aside untouched (leavesTailscaleAlone). `startedAt` is an ISO time: a result file counts for this
 * attempt only when it is stamped at or after that second. `superseding` is set (and saved) before the keg is put back, so a crash resumes the supersede.
 */
export interface RootCopyMark {
  label: string;
  program: string;
  result?: string;
  startedAt: string;
  superseding?: true;
}

/** The mark of a pending record, or undefined when it has none or its shape is wrong (a record that cannot be read as marked is set aside, never worked). */
export const rootCopyMarkOf = (p: { rootCopy?: unknown }): RootCopyMark | undefined => {
  const m = p.rootCopy as Partial<RootCopyMark> | null | undefined;
  if (!m || typeof m !== "object") return undefined;
  if (typeof m.label !== "string" || !m.label || typeof m.program !== "string" || !m.program.startsWith("/") || typeof m.startedAt !== "string" || Number.isNaN(Date.parse(m.startedAt))) return undefined;
  if (m.result !== undefined && typeof m.result !== "string") return undefined;
  return { label: m.label, program: m.program, startedAt: m.startedAt, ...(m.result !== undefined ? { result: m.result } : {}), ...(m.superseding === true ? { superseding: true as const } : {}) };
};

/** The mark for an attempt that starts now. */
export const markFor = (rc: RootCopyConfig, now: Date): RootCopyMark => ({ label: rc.label, program: rc.program, ...(rc.result !== undefined ? { result: rc.result } : {}), startedAt: now.toISOString() });

/**
 * THE rule of a root-copy host: this run leaves tailscale alone. Asked in two places (run.ts, when the pending records are loaded, and run-steps.ts, for the stale-keg step's leftAlonePkgs);
 * the release check section reads the map the first one sets aside, and the sweep gate reads the key itself (run-brew.ts). True for the package named (a name or a tap-qualified name) when the setting is on.
 * What it covers: an open check from before the root copy (its record is set aside untouched), and an old job on a keg that is gone (reported, never restarted or queued).
 */
export const leavesTailscaleAlone = (cfg: { tailscaleRootCopy?: unknown }, name: string): boolean => cfg.tailscaleRootCopy !== undefined && name.split("/").at(-1) === "tailscale";

/**
 * Which open record is set aside at load: on a root-copy host an UNMARKED open tailscale record (one from before the setting). A record the root-copy flow made carries the mark and is worked;
 * it is never set aside, whether or not the setting is still on.
 */
export const setsAsideOpenRecord = (cfg: { tailscaleRootCopy?: unknown }, p: { formula: string; ended?: boolean; rootCopy?: unknown }): boolean => leavesTailscaleAlone(cfg, p.formula) && !p.ended && rootCopyMarkOf(p) === undefined;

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
export async function rootCopyNotReady(env: RootCopyEnv, rc: RootCopyConfig, current: string | undefined, candidate?: string): Promise<string> {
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
  if (versionBehind(daemon, current)) {
    // A restored host runs the older copy on purpose (the root step put it back, and said so in its result): never "the root step is due".
    const restored = await restoredFrom(env, rc, daemon);
    if (restored) return `root copy was restored to ${restored} and runs it on purpose, the keg is on ${baseVersion(current)}`;
    return `root copy is on ${baseVersion(daemon)}, the keg is on ${baseVersion(current)}: the root step is due`;
  }
  if (!sameVersion(daemon, current)) return `the root copy runs ${baseVersion(daemon)}, not the ${baseVersion(current)} in use`;
  // An upgrade that changes only the revision (_N) of the release in use is held: the running daemon cannot show a revision, so a root step for it could not be told from none. A keg that already
  // carries a revision is ready when the daemon runs its release (the root step cannot do more for it); the next release goes on.
  if (candidate !== undefined && candidate.trim() !== current.trim() && sameVersion(candidate, current)) return `${current.trim()} to ${candidate.trim()} differs only by a revision (_N) of the same release, which the running daemon cannot show, so the root step could not be read: held until the next release`;
  return "";
}

// ---- The root step's result file, and what the daemon says: the reads the waiting, superseded and rollback paths decide from. Every read is soft; what cannot be read is no information. ----

export type RootOutcome = "APPLIED" | "REFRESHED" | "RESTORED" | "UNDONE" | "ROLLED-BACK" | "FAILED";
export interface RootResult {
  outcome: RootOutcome;
  /** Whole seconds since the epoch. */
  at: number;
  label: string;
  version: string;
  text: string;
}
const RESULT_LINE = /^(APPLIED|REFRESHED|RESTORED|UNDONE|ROLLED-BACK|FAILED) (\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)([+-])(\d\d)(\d\d) label=(\S+) version=(\S+) bottle=(\S+) sha256=(\S+)(?: (.*))?$/;
const RESULT_MAX = 4096;

/**
 * The root step's result file: ONE line, `<OUTCOME> <time> label=<l> version=<v> bottle=<b> sha256=<s> <free text>`, the time like 2026-12-22T04:33:13-0800 (offset without a colon, whole seconds).
 * Only a file root owns counts: a regular file (no link), owned by root, not writable by group or others. A file that is missing, unreadable, any other shape, or one an agent could have written is
 * no information (undefined): never a failure, never a pass.
 */
export async function readRootResult(env: RootCopyEnv, path: string | undefined): Promise<RootResult | undefined> {
  if (!path || !env.readFile) return undefined;
  const st = await env.ask(["/usr/bin/stat", "-f", "%u:%g:%Lp:%HT", path]);
  const m = st.rc === 0 ? /^(\d+):(\d+):(\d+):(.+)$/.exec(st.out.trim()) : null;
  if (!m || !/regular file/i.test(m[4]!) || Number(m[1]) !== 0) return undefined;
  const mode = parseInt(m[3]!, 8);
  if (Number.isNaN(mode) || mode & 0o022) return undefined;
  let text: string | undefined;
  try {
    text = await env.readFile(path);
  } catch {
    return undefined;
  }
  if (text === undefined || text.length > RESULT_MAX) return undefined;
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length !== 1) return undefined;
  const r = RESULT_LINE.exec(lines[0]!);
  if (!r) return undefined;
  const at = Date.parse(`${r[2]}-${r[3]}-${r[4]}T${r[5]}:${r[6]}:${r[7]}${r[8]}${r[9]}:${r[10]}`);
  if (Number.isNaN(at)) return undefined;
  return { outcome: r[1] as RootOutcome, at: Math.floor(at / 1000), label: r[11]!, version: r[12]!, text: r[15] ?? "" };
}

/** The version a RESTORED result says the copy was restored from, when the running daemon is on it: the host runs it on purpose. */
async function restoredFrom(env: RootCopyEnv, rc: RootCopyConfig, daemon: string): Promise<string | undefined> {
  const r = await readRootResult(env, rc.result);
  return r && r.outcome === "RESTORED" && sameVersion(daemon, r.version) ? baseVersion(r.version) : undefined;
}

/** What `launchctl print` and `tailscale status` say of the root-copy daemon now. `version` is undefined when it could not be read. */
export interface DaemonRead {
  /**
   * What `launchctl print` said of the job, four separate answers: running the program of the mark; not running (the print answered: state not running, or no such service); running another
   * program (`program`); unread (the print timed out or failed some other way, or had no state line, or a running job had no program line). Never one answer for all four.
   */
  job: "running" | "not-running" | "other" | "unread";
  runsProgram: boolean;
  /** The program the job runs when it is another one. */
  program?: string;
  version?: string;
}
export async function readDaemon(env: RootCopyEnv, mark: { label: string; program: string }): Promise<DaemonRead> {
  const printed = await env.ask(["launchctl", "print", `system/${mark.label}`]);
  let job: DaemonRead["job"];
  let program: string | undefined;
  // A print that timed out answers rc 124 (never 0 or 113), so it lands in the unread branch with every other failure.
  if (printed.rc === 0) {
    // A print with no state line is unread, not "not running". The program is the job's own `program =` line, never the first word of the arguments block (that is the program's argv, not the job's).
    const state = parsePrint(printed.out).state;
    program = /^\tprogram = (.+)$/m.exec(printed.out)?.[1]?.trim();
    job = state === undefined ? "unread" : state !== "running" ? "not-running" : program === undefined || program === "" ? "unread" : program === mark.program ? "running" : "other";
  } else job = printed.rc === 113 || /Could not find service/.test(`${printed.out}\n${printed.err ?? ""}`) ? "not-running" : "unread";
  const runsProgram = job === "running";
  const st = await env.ask([env.tailscale, "status", "--json"]);
  let version: string | undefined;
  try {
    const v = st.rc === 0 ? (JSON.parse(st.out) as { Version?: unknown } | null)?.Version : undefined;
    version = typeof v === "string" && baseVersion(v) !== "" ? v : undefined;
  } catch {
    version = undefined;
  }
  return { job, runsProgram, ...(job === "other" ? { program } : {}), ...(version !== undefined ? { version } : {}) };
}

export interface RootStepAnswer {
  kind: "ok" | "busy" | "failed";
  note: string;
  /** Said in the result and flagged (the setting is gone). */
  flag?: string;
  /** The restore is the root step's: the daemon is not on the version the keg was put back to. */
  rootRestore?: true;
  /** A wait whose cause is that launchctl could not be read: no failure notice for that alone, and no pointer to the root step's restore. */
  jobUnread?: true;
  /** A wait whose cause is another program on the job with the version unread: the notice says to check the job and names no restore. */
  otherJob?: true;
  /** A wait whose cause is that the daemon's version could not be read (the job runs the copy): no failure notice is sent for it, and the digest says to read it again, naming no restore. */
  versionUnread?: true;
}

/** The line a waiting marked record puts in the run summary (the digest reads it): the formula's name, then the answer's note. */
export const waitingLine = (f: string, note: string) => `${f}: ${note}`;

/** The note of a failed release whose restored copy was answered as `rs` (a wait adds "waiting for it"): the one text the run summary and the digest share. */
export const restoredLine = (f: string, p: { to?: string; from: string }, rs: { kind: string; note: string }) =>
  `${f} ${p.to} FAIL, keg rolled back to ${p.from} (held), ${rs.note}${rs.kind === "busy" ? ", waiting for it" : ""}`;

/** Free text of the root step as one piece of a note: the digest splits a note at ", " and "; ", and an unclosed bracket would join the next note to it. */
const oneNote = (t: string) => t.split(/\s*[;,]\s*/).map((x) => x.replace(/[()]/g, "").trim()).filter(Boolean).join(" / ");

/**
 * The answer of restartOwner("new") on a marked record: nothing is restarted, the answer is read. The daemon decides success: the job runs `program` and its version is `to` -> ok. The result file
 * only explains a failure: ROLLED-BACK for `to`, stamped at or after the attempt began (whole seconds) -> failed (the keg is rolled back and the failure recorded as for any failed verify). Anything
 * else -> busy: waiting for the root step, with no time limit; a daemon on a third version is named.
 */
export async function rootStepForNew(env: RootCopyEnv, mark: RootCopyMark, p: { from: string; to: string }): Promise<RootStepAnswer> {
  const d = await readDaemon(env, mark);
  if (d.runsProgram && d.version !== undefined && sameVersion(d.version, p.to)) return { kind: "ok", note: `the daemon runs ${baseVersion(p.to)} from the root copy` };
  const r = await readRootResult(env, mark.result);
  if (r && r.outcome === "ROLLED-BACK" && sameVersion(r.version, p.to) && r.at >= Math.floor(Date.parse(mark.startedAt) / 1000)) {
    return { kind: "failed", note: `the root step rolled back ${p.to}${r.text ? ` (${r.text.replaceAll(";", ",")})` : ""}` };
  }
  // FAILED (a swap that failed, or no older copy to go back to) for this label, at or after the attempt began, and for this version or none ("-"): the daemon still decides (the check keeps
  // waiting), but the wait says so and is flagged. Never a rollback and never a failed release by itself; the step's own words say what happened.
  const failedNow = r && r.outcome === "FAILED" && r.label === mark.label && r.at >= Math.floor(Date.parse(mark.startedAt) / 1000) && (r.version === "-" || sameVersion(r.version, p.to));
  const third = d.version !== undefined && !sameVersion(d.version, p.to) && !sameVersion(d.version, p.from) ? ` (the daemon is on a third version ${baseVersion(d.version)})` : "";
  // What was read of the job is said, whatever the version: a daemon already on `to` with a job that cannot be read (or is not running it) must not read as "the root step has to run it".
  // The rule: a text names the root step as the thing to do only when the reads support it (the job runs the copy and the daemon was read on another version). A read that failed says which read failed.
  const jobWhy = d.job === "running" ? "" : d.job === "unread" ? "the root copy job could not be read" : d.job === "not-running" ? "the root copy job is not running" : `the root copy job runs ${oneNote(d.program ?? "")}, not ${oneNote(mark.program)}`;
  const onTo = d.version !== undefined && sameVersion(d.version, p.to);
  const noVersion = d.version === undefined ? "the daemon's version could not be read" : "";
  const jobSuffix = onTo && jobWhy !== "" ? ` (the daemon answering runs ${baseVersion(p.to)}, but ${jobWhy})` : jobWhy !== "" || noVersion !== "" ? ` (${[jobWhy, noVersion].filter(Boolean).join(" and ")})` : "";
  return { kind: "busy", note: `waiting for the root step to ${p.to}${third}${jobSuffix}`, ...(failedNow ? { flag: `tailscale: the root step failed${r!.text ? `: ${oneNote(r!.text)}` : ""}` } : {}) };
}

/**
 * The answer of restartOwner("restored") on a marked record (the keg is back on `from`): nothing is restarted. The daemon on `from` running the root copy is ok (the restored check runs as for any
 * rollback, the root step having undone itself). A daemon read on another version, or a job running another program with the version read, is failed ("root restore needed", or "check the job" when the daemon is on `from`):
 * oUpdate cannot restore the copy, and the restored version is never passed. A job that is not running, a launchctl or a version that could not be read, or another program with the version unread, is a wait that says which, flagged every run.
 */
export async function rootStepForRestored(env: RootCopyEnv, mark: RootCopyMark, p: { from: string }): Promise<RootStepAnswer> {
  const d = await readDaemon(env, mark);
  if (d.runsProgram && d.version !== undefined && sameVersion(d.version, p.from)) return { kind: "ok", note: `the daemon runs ${baseVersion(p.from)} from the root copy` };
  // Five answers, never one: a job that is not running, a job running another program (with the daemon's version read), a job running another program with the version unread, a job launchctl could not be read for, and a job running the copy whose version is unread. A version that was read
  // is always said. A wait is never quiet: the caller says so every run and the digest files it under "Waiting on you"; the failure notice is sent once for a job not running, another program or a damaged mark, and not for a failed read alone (launchctl, the version).
  const ver = d.version !== undefined ? baseVersion(d.version) : undefined;
  // A failed read says which read failed: with the version unread too, both are said.
  const answering = ver !== undefined ? ` (the daemon answering runs ${ver})` : " and the daemon's version could not be read";
  if (d.job === "other" && d.version !== undefined && sameVersion(d.version, p.from)) return { kind: "failed", note: `the daemon is on ${ver} but not from the root copy (the job runs ${oneNote(d.program ?? "")}, not ${oneNote(mark.program)}): check the job`, rootRestore: true };
  // Another program and the version unread: nothing says the daemon is off the old version, so no restore is named: a wait that says to check the job.
  if (d.job === "other" && ver === undefined) return { kind: "busy", note: `the root copy job runs ${oneNote(d.program ?? "")}, not ${oneNote(mark.program)} and the daemon's version could not be read`, otherJob: true };
  if (d.job === "other") return { kind: "failed", note: `the root copy job runs ${oneNote(d.program ?? "")}, not ${oneNote(mark.program)}${ver !== undefined ? `, its version ${ver}` : ""}: root restore needed`, rootRestore: true };
  if (d.job === "unread") return { kind: "busy", note: `the root copy job could not be read${answering}`, jobUnread: true };
  if (d.job === "not-running") return { kind: "busy", note: `the root copy job is not running${answering}` };
  if (ver === undefined) return { kind: "busy", note: "the daemon's version could not be read", versionUnread: true };
  return { kind: "failed", note: `daemon still on ${ver}: root restore needed`, rootRestore: true };
}

/**
 * Whether a waiting marked record is superseded: the daemon still on `from` (the job running `program`), and brew now offers a release other than `to`. The root step can fetch only the current
 * release, so a check waiting for `to` would wait for ever. Anything unread (the daemon, the offer) keeps waiting.
 */
export async function supersededNow(env: RootCopyEnv, mark: RootCopyMark, p: { from: string; to: string }, offered: string | undefined): Promise<boolean> {
  if (offered === undefined || offered === p.to) return false;
  const d = await readDaemon(env, mark);
  return d.runsProgram && d.version !== undefined && sameVersion(d.version, p.from);
}
