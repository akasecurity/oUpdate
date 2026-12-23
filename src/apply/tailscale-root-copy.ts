// A host whose Tailscale daemon runs from a root-owned copy under its own launchd label (apply.tailscaleRootCopy), not from the Homebrew folder the agent user can write.
// This is the check before anything is installed: every part must be right, or tailscale is held with the one reason that failed. Everything here only reads, through the run's
// own exec and file system, so a test needs no root: an owner, mode or ACL that cannot be read is a hold, never a pass.

import { basename, dirname } from "node:path";
import { readPrintedJob } from "./owner-waiter.ts";
import { TAILSCALE_LABELS, plistTarget } from "./restart-gate.ts";
import { baseVersion, sameVersion } from "./tailscale-sweep.ts";
import { versionBehind } from "./pinned-daemon.ts";
import { failureTail, oneNote } from "./failure-tail.ts";
import { STOPPING_NOT_STARTED } from "./exec.ts";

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
  /** The command that asks for the root step: run as the agent user, at most once per attempt, with the version waited for as its one appended word (rootRequestStep). */
  request?: string[];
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
export async function rootCopyNotReady(env: RootCopyEnv, rc: RootCopyConfig, current: string | undefined, candidate?: string, held?: string): Promise<string> {
  const plist = `/Library/LaunchDaemons/${rc.label}.plist`;
  if (!(await env.exists(plist))) {
    return (await env.exists(`${env.home}/Library/LaunchAgents/${rc.label}.plist`))
      ? `the root copy's plist for ${rc.label} is a user LaunchAgent, not a system daemon in /Library/LaunchDaemons`
      : `no plist for the root copy's label ${rc.label} in /Library/LaunchDaemons`;
  }
  const target = `system/${rc.label}`;
  const printed = await env.ask(["launchctl", "print", target]);
  // The same reader as the waits: a print that could not be read, or a running job whose program could not be read, holds the upgrade as "could not be read" (never "not running", never a pass).
  const job = readPrintedJob(printed, rc.program);
  if (job.job === "unread") return `${target} could not be read (launchctl print failed, timed out or showed no state or program)`;
  if (job.job === "not-running") return `${target} is not running`;
  if (job.job === "other") return `${target} runs ${job.program}, not the root copy ${rc.program}`;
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
  if (!sameVersion(daemon, current)) {
    // A copy already on the release Homebrew offers (the root step ran by hand before the keg was upgraded) is not held: the run upgrades the keg, finds the daemon on that release and the usual check
    // runs. Only when the offer has no revision (_N): the daemon cannot show a revision, so a copy on that release could be on an older bottle of it, and no root step would run for the new one. Every
    // other daemon that is newer than the keg stays held, and so does an offer that is the held version of a failed release (`held`, compared exactly as the release-check hold is: after a failed check the
    // keg is back and the copy is still on that release, which a restore of the copy has to undo first). (This is reached only on this host's turn: the sweep turn is decided before it.)
    if (versionBehind(current, daemon) && candidate !== undefined && candidate !== held && !/_\d+$/.test(candidate.trim()) && sameVersion(candidate, daemon)) return "";
    return `the root copy runs ${baseVersion(daemon)}, not the ${baseVersion(current)} in use`;
  }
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
  const { job, program } = readPrintedJob(printed, mark.program);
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
  /**
   * The reads support asking for the root step: the job runs the copy, the daemon's version was read and is still the old one, and the root step has not failed for this attempt. Set on a wait only;
   * it is the one place the decision to ask is made (rootRequestStep).
   */
  askable?: true;
  /** The root step's RESTORED or UNDONE result for this attempt: somebody took the root step back on purpose, so nothing asks for it. */
  takenBack?: "RESTORED" | "UNDONE";
}

/** The line a waiting marked record puts in the run summary (the digest reads it): the formula's name, then the answer's note. */
export const waitingLine = (f: string, note: string) => `${f}: ${note}`;

/** The note of a failed release whose restored copy was answered as `rs` (a wait adds "waiting for it"): the one text the run summary and the digest share. */
export const restoredLine = (f: string, p: { to?: string; from: string }, rs: { kind: string; note: string }) =>
  `${f} ${p.to} FAIL, keg rolled back to ${p.from} (held), ${rs.note}${rs.kind === "busy" ? ", waiting for it" : ""}`;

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
  // The job runs the copy and the daemon answers on the old version, with no FAILED result for this attempt: the one state in which the root step may be asked for.
  // A RESTORED or UNDONE result of this attempt (this label, at or after the attempt began) says the root step was taken back on purpose: it stops the request like a FAILED one.
  const takenBack = r && (r.outcome === "RESTORED" || r.outcome === "UNDONE") && r.label === mark.label && r.at >= Math.floor(Date.parse(mark.startedAt) / 1000) ? r.outcome : undefined;
  const askable = d.runsProgram && d.version !== undefined && sameVersion(d.version, p.from) && !failedNow && takenBack === undefined;
  return { kind: "busy", note: `waiting for the root step to ${p.to}${third}${jobSuffix}`, ...(failedNow ? { flag: `tailscale: the root step failed${r!.text ? `: ${oneNote(r!.text)}` : ""}` } : {}), ...(askable ? { askable: true as const } : {}), ...(takenBack ? { takenBack } : {}) };
}

// ---- Asking for the root step (apply.tailscaleRootCopy.request): once per attempt, never repeated, never decides the check. ----

/** What the pending record keeps of the request: the time it was saved (BEFORE the command starts) and, once the command ended, how it ended. No `done` is a crash between the save and the end. */
export interface RootRequestState {
  at: string;
  done?: { how: "exit" | "timeout" | "cannot-start"; rc?: number; line?: string };
}
/** The most a request may run. */
export const REQUEST_TIMEOUT_MS = 120_000;
const REQUEST_MAX_BYTES = 16 * 1024;
const REQUEST_LINE_MAX = 200;

/** The time a damaged request state is said to have: none is known. */
const UNKNOWN_AT = "";
/**
 * The request state of a pending record, or undefined when it has none. A state that is there but damaged (no readable time, not an object) is a request that may have gone out: it comes back with
 * no time and no end, so the wait says "may not have gone out" and it is never asked again.
 */
export const rootRequestOf = (p: { rootRequest?: unknown }): RootRequestState | undefined => {
  if (p.rootRequest === undefined) return undefined;
  const s = p.rootRequest as Partial<RootRequestState> | null;
  if (!s || typeof s !== "object" || typeof s.at !== "string" || Number.isNaN(Date.parse(s.at))) return { at: UNKNOWN_AT };
  const d = s.done as Partial<NonNullable<RootRequestState["done"]>> | undefined;
  if (d === undefined) return { at: s.at };
  if (!d || typeof d !== "object" || !["exit", "timeout", "cannot-start"].includes(d.how as string)) return { at: s.at };
  // An exit with no number is a damaged end: the command is not known to have ended.
  if (d.how === "exit" && typeof d.rc !== "number") return { at: s.at };
  return { at: s.at, done: { how: d.how!, ...(typeof d.rc === "number" ? { rc: d.rc } : {}), ...(typeof d.line === "string" ? { line: d.line } : {}) } };
};

/** A time as the wait says it: UTC to the minute (no ";" or ", " in it, and no zone to guess). */
const atText = (iso: string) => (iso === UNKNOWN_AT ? "an unknown time" : `${new Date(iso).toISOString().slice(0, 16)}Z`);

/**
 * The words of the wait for a request state, as one bracket (no ";" and no ", ": the digest splits a note there) and whether the run is flagged. Exit 0 is "asked"; any other end is "the request failed"
 * with how and the last line; no end at all (a crash between the save and the end) is "may not have gone out". None of them repeats the command.
 */
export function requestWords(s: RootRequestState, to: string, advice: "by hand" | "log first" | "none", takenBack?: "RESTORED" | "UNDONE"): { text: string; failed: boolean } {
  const v = baseVersion(to);
  const d = s.done;
  // The fact first, then (only when the reads still support the root step as the thing to do) the advice, then what the command said: the digest cuts a note at 200 characters, so the advice comes before the free text.
  // "log first" is for the run that made the request: its reads are older than the command, and "still the old version" also holds after a root step that failed or rolled back or one that still runs, so it names no root action: the log and the daemon come first.
  const taken = takenBack ? `: its ${takenBack} result for this attempt says it was taken back on purpose` : "";
  const hand = taken + (advice === "by hand" ? ": run the root step by hand" : advice === "log first" ? ": read the root step's log and the daemon's version first" : "");
  if (d === undefined) return { text: `the request for the root step to ${v} may not have gone out: started at ${atText(s.at)} with no end: it is not repeated${hand}`, failed: false };
  if (d.how === "exit" && d.rc === 0) return { text: `asked for the root step to ${v} at ${atText(s.at)}${taken}`, failed: false };
  const how = d.how === "timeout" ? `timed out after ${REQUEST_TIMEOUT_MS / 1000} s` : d.how === "cannot-start" ? `could not start${d.line ? ` and said ${d.line}` : ""}` : `exited ${d.rc}${d.line ? ` and said ${d.line}` : ""}`;
  return { text: `the request for the root step to ${v} failed at ${atText(s.at)}: it is not repeated${hand}: it ${how}`, failed: true };
}

/** Text a command printed (or an error's words) as one piece of a note: terminal escapes and control characters dropped, a redrawn line cut to its last frame, secrets masked (failureTail), then oneNote and the cut. */
const cleaned = (t: string): string => oneNote(failureTail(t).at(-1) ?? "").slice(0, REQUEST_LINE_MAX);
/** The last line of what a command printed, cleaned. */
const lastLine = (r: { out: string; err: string }) => cleaned(r.err.trim() || r.out.trim());

export interface RequestEnv {
  /** The command's argv without the version. */
  argv: readonly string[];
  /** The busy check's argv, when the config has one. */
  busy?: readonly string[];
  /** Runs the busy check: "" when the host is not busy, else why it counts as busy (tailscale-sweep.ts busyCheck). */
  busyCheck(argv: readonly string[]): Promise<string>;
  /** Runs the command (no shell): the exec of the run. */
  run(argv: string[], opts: { timeoutMs: number; maxBytes: number; tail: true; soft: true }): Promise<{ rc: number; out: string; err: string; timedOut?: boolean; spawnFailed?: true }>;
  now(): Date;
  /** Writes the record. False (or a throw) when it could not be written. */
  save(): Promise<boolean>;
  /** The run is stopping: nothing is started. */
  stopping(): boolean;
  /** The release brew offers now (undefined when it could not be read): the request is made only when it is the version waited for. */
  offer(): Promise<string | undefined>;
}

/** "run the root step by hand" is said for a kept request only while the reads support it and brew's offer is not known to be another release (an offer that was not read, or the release waited for, keeps it). */
export const byHandAdvice = (ans: { askable?: true }, to: string, offered: string | undefined): "by hand" | "none" => (ans.askable === true && (offered === undefined || offered === to) ? "by hand" : "none");

/**
 * The one place the request command is started. `ans` is the answer of rootStepForNew (a wait), `p` the pending record (its `to`, and its `rootRequest` the request state). Decided here, in this order:
 * a state already on the record is only SAID (never repeated, flagged when it failed); no `askable` read, or a run that is stopping, asks nothing; a busy host asks nothing and does not use up the one
 * time (the next run asks again); the record is saved with the time BEFORE the command starts, and a save that fails starts nothing. The command's exit never decides the check: the daemon does.
 */
export async function rootRequestStep(env: RequestEnv, p: { to: string; rootRequest?: RootRequestState }, ans: RootStepAnswer): Promise<RootStepAnswer> {
  if (ans.kind !== "busy") return ans;
  // One flag: the root step's own failure (a FAILED result) comes first; the request's failure is in the wait's words either way.
  const say = (text: string, flag?: string): RootStepAnswer => ({ ...ans, note: `${ans.note} (${text})`, ...(flag !== undefined && ans.flag === undefined ? { flag } : {}) });
  const kept = rootRequestOf(p);
  if (kept) {
    // The fact is always said; "run the root step by hand" only while the reads support the root step as the thing to do (askable).
    const w = requestWords(kept, p.to, ans.askable === true ? byHandAdvice(ans, p.to, await env.offer()) : "none", ans.takenBack);
    return say(w.text, w.failed ? `tailscale: ${w.text}` : undefined);
  }
  if (ans.takenBack) return say(`not asked for the root step to ${baseVersion(p.to)}: its ${ans.takenBack} result for this attempt says it was taken back on purpose`);
  if (!ans.askable || env.stopping()) return ans;
  // Asked only for the release brew offers now: an offer that could not be read, or another one (the supersede did not end the wait, or was skipped), is not the root step's to fetch.
  const offered = await env.offer();
  if (offered === undefined) return say(`not asked for the root step to ${baseVersion(p.to)} in this run: the release brew offers could not be read: the next run tries again`);
  if (offered !== p.to) return say(`not asked for the root step to ${baseVersion(p.to)}: brew now offers ${baseVersion(offered)}`);
  if (env.busy) {
    const busy = await env.busyCheck(env.busy);
    if (busy) return say(`not asked for the root step to ${baseVersion(p.to)} yet: the host is busy: ${oneNote(busy)}: the next run asks again`);
  }
  // A stop that came during the offer read or the busy check: nothing is started and nothing is kept.
  if (env.stopping()) return ans;
  const state: RootRequestState = { at: env.now().toISOString() };
  p.rootRequest = state;
  let saved = false;
  try {
    saved = await env.save();
  } catch {
    saved = false;
  }
  if (!saved) {
    delete p.rootRequest;
    return say(`not asked for the root step to ${baseVersion(p.to)}: the record could not be saved first: the next run tries again`);
  }
  let r: Awaited<ReturnType<RequestEnv["run"]>> | undefined;
  try {
    r = await env.run([...env.argv, baseVersion(p.to)], { timeoutMs: REQUEST_TIMEOUT_MS, maxBytes: REQUEST_MAX_BYTES, tail: true, soft: true });
  } catch (e) {
    state.done = { how: "cannot-start", line: cleaned(e instanceof Error ? e.message : String(e)) };
  }
  // The exec refused to start it because the run is stopping (a stop between the check above and the start): not a request at all. The state comes off the record, and the one time is not used up.
  if (r && r.rc === 143 && !r.timedOut && r.err === STOPPING_NOT_STARTED) {
    delete p.rootRequest;
    try {
      await env.save();
    } catch {
      /* the next run reads "may not have gone out" at worst: never asked again, never asked twice */
    }
    return ans;
  }
  if (r) state.done = r.timedOut ? { how: "timeout" } : r.spawnFailed ? { how: "cannot-start", ...(lastLine(r) ? { line: lastLine(r) } : {}) } : { how: "exit", rc: r.rc, ...(r.rc !== 0 && lastLine(r) ? { line: lastLine(r) } : {}) };
  // The end is saved too; when that save fails the next run reads "may not have gone out", and this run still says what happened.
  try {
    await env.save();
  } catch {
    /* said from the state in hand */
  }
  const w = requestWords(state, p.to, "log first");
  return say(w.text, w.failed ? `tailscale: ${w.text}` : undefined);
}

/**
 * The answer of restartOwner("restored") on a marked record (the keg is back on `from`): nothing is restarted. The daemon on `from` running the root copy is ok (the restored check runs as for any
 * rollback, the root step having undone itself). A daemon read on another version, or a job running another program with the version read, is failed ("root restore needed", or "check the job" when the daemon is on `from`):
 * oUpdate cannot restore the copy, and the restored version is never passed. A job that is not running, a launchctl or a version that could not be read, or another program with the version unread, is a wait that says which, flagged every run.
 */
export async function rootStepForRestored(env: RootCopyEnv, mark: RootCopyMark, p: { from: string }): Promise<RootStepAnswer> {
  return restoredAnswer(await readDaemon(env, mark), mark, p);
}

/** The answer of rootStepForRestored for a daemon read already in hand (the end of a supersede asks the same question of its own read). */
export function restoredAnswer(d: DaemonRead, mark: RootCopyMark, p: { from: string }): RootStepAnswer {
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
