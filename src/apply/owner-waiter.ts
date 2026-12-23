// Stale-keg owners restarted at an idle moment (config staleOwners). A kickstart cuts off live work,
// so a launchd job matching a staleOwners glob is not restarted by the stale-keg check: it is queued
// and a detached waiter (oupdate itself, `host --stale-owners-waiter`) restarts the queued jobs one
// at a time, as the Example waiter does: an exclusive lock, outcome files the next run reports and
// removes, and launchd never killing it with the run's process group.
//
// Per job: wait for idle (the owner's probe argv exits 0, else no ESTABLISHED TCP on its pid for
// 60 s straight), busy past a bound is "held: busy" and the next job goes. Right before the restart
// the job's pid is read again: a process launchd replaced meanwhile is checked again (dropped when it
// is on the new keg, else idle is waited for on it). Then `launchctl kickstart -k`, then health (a
// new pid running within 60 s, the health URL 200 when set, and no deleted keg mapped by that pid).
// An unhealthy job stops the queue, names the bootout/bootstrap rollback (the old keg is gone, so no
// version rollback), and is written to the failed file: the run never queues it again until that
// file is removed.
//
// An owner with an argv restart (argv[0] absolute) is restarted by running that argv instead of launchctl
// (a host where only a narrow root helper may restart it); its FAILED note names the same argv.
// An owner with a command glob (no launchd label: a process launchd adopted, ppid 1, with no plist) is matched by its command line and
// restarted by its argv only. Its job is named by the glob, one per stale pid (target command/<pid>/<glob>): idle is waited for on the
// pid, that pid is read again (ended, changed or off the deleted keg: nothing to restart; ps unreadable: held, never restarted), and
// health is the pid gone from the deleted keg (ended, or no longer mapping it) and the health URL 200 when set.
// An owner with restart {bootstrap: plist} is restarted by `launchctl bootout` then `launchctl
// bootstrap <domain> <plist>` instead (its FAILED note says "bootstrap again"); healthWithinSec
// replaces the 60 s health window.
//
// Crash safety: the job being worked is recorded in inprogress.json before its queue entry is
// removed. A waiter that finds the record "restarting" treats that restart as failed (never retried);
// "waiting" (nothing was done yet) goes back to the queue.
//
// Files under <stateDir>/owner-restarts (a name without a status reader's trouble word "stale", which a
// clean outcome must not carry): queue/<target>.json (one per job, so the run adding and the waiter
// taking never rewrite one file), outcomes/<time>-<pid>-<n>.txt (one per result, read and removed one
// by one), failed (one label per line), inprogress.json, lock (flocked, never deleted) and lock.info.

import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dlopen, FFIType, read } from "bun:ffi";
import { basename, dirname, join, resolve } from "node:path";
import { LOG_ONLY, stillRunningAfterTimeout, type Exec } from "./exec.ts";
import { inTailscaleRack, restartGate } from "./restart-gate.ts";
import { kegHolders, lsofIncomplete } from "./holders.ts";
import { STATUS_TIMEOUT_MS, TAILSCALE } from "./tailscale-verify.ts";
import { sameVersion } from "./tailscale-sweep.ts";

export interface StaleOwner {
  /** A launchd label glob: `*` any run of characters, `?` one. An entry has this or `command`. */
  match?: string;
  /**
   * A glob of a whole command line (`ps -o command=`), for a process launchd adopted (ppid 1) that has no label or plist:
   * restarted only by its `restart` argv. An entry has this or `match`.
   */
  command?: string;
  /** Exits 0 when the job is idle; argv[0] absolute. */
  probe?: string[];
  /** Must answer 200 after the restart. */
  health?: string;
  /**
   * "kickstart" (default): `launchctl kickstart -k`. {bootstrap: plist}: `launchctl bootout` then
   * `launchctl bootstrap <domain> <plist>` (for a daemon kickstart -k once left stuck in a spawn failure).
   * An argv (argv[0] absolute): run as given in their place (for a host where only a narrow root helper,
   * not launchctl, may restart the job: ["/usr/bin/sudo", "-n", "<helper>", "<name>"]).
   */
  restart?: OwnerRestart;
  /** How long the restarted job has to be healthy (default 60). */
  healthWithinSec?: number;
  /** How long an argv restart may run (default 120). */
  restartTimeoutSec?: number;
}

export type OwnerRestart = "kickstart" | { bootstrap: string } | string[];

/** The most entries a restart argv in the config may hold (a helper command line; refused at load). A queue file's recorded argv is not capped: the job runs the config's argv, never the recorded one. */
export const RESTART_ARGV_MAX = 64;

/** A restart argv: non-empty, every entry a string, the first an absolute path. */
export const isRestartArgv = (r: unknown): r is string[] =>
  Array.isArray(r) && r.length > 0 && r.every((a) => typeof a === "string" && a !== "") && (r[0] as string).startsWith("/");

/** A queued job's restart as written: absent, "kickstart", {bootstrap: absolute path} or a restart argv. */
const restartReadable = (r: unknown) =>
  r === undefined || r === "kickstart" || isRestartArgv(r) ||
  (typeof r === "object" && r !== null && !Array.isArray(r) && Object.keys(r).length === 1 && typeof (r as { bootstrap?: unknown }).bootstrap === "string" && (r as { bootstrap: string }).bootstrap.startsWith("/"));

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v !== "";
const optPositive = (v: unknown) => v === undefined || (typeof v === "number" && Number.isFinite(v) && v > 0);
const optBool = (v: unknown) => v === undefined || typeof v === "boolean";
const optString = (v: unknown) => v === undefined || typeof v === "string";

/**
 * A queued job as the waiter may use it: every field the steps touch has its type (a damaged file holding {toString:0} as a label or 1 as a keg
 * would throw mid-job and leave its record), and the target is the label's own (domain/label, domain system or gui/<uid>): the policy is picked by
 * the label and the job is queried and restarted by the target, so the two never name different jobs.
 */
export const queuedReadable = (q: unknown): q is QueuedOwner => {
  if (typeof q !== "object" || q === null || Array.isArray(q)) return false;
  const o = q as Record<string, unknown>;
  if (!nonEmpty(o.label) || !nonEmpty(o.target) || !nonEmpty(o.pid) || !nonEmpty(o.keg)) return false;
  // A command job (an orphan's, by its staleOwners command glob): named by the glob, restarted by an argv only.
  if (o.command !== undefined) {
    if (!nonEmpty(o.command) || o.label !== o.command || o.target !== `command/${o.pid}/${o.command}` || !(o.restart === undefined || isRestartArgv(o.restart))) return false;
  } else {
    const domain = o.target.match(/^(system|gui\/\d+)\//)?.[1];
    if (domain === undefined || o.target !== `${domain}/${o.label}`) return false;
  }
  if (o.probe !== undefined && !(Array.isArray(o.probe) && o.probe.length > 0 && o.probe.every(nonEmpty))) return false;
  return optString(o.health) && optString(o.expect) && restartReadable(o.restart) && optPositive(o.restartTimeoutSec) && optPositive(o.healthWithinSec) && optBool(o.named) && optBool(o.required) && optBool(o.rollback);
};

export interface QueuedOwner {
  /** The launchd label; a command job's: its glob. */
  label: string;
  /** system/<label> or gui/<uid>/<label>; a command job's: command/<pid>/<glob>. */
  target: string;
  /** A command job: the staleOwners command glob its stale pid matched (no launchd label). */
  command?: string;
  /** The stale pid seen by the run. */
  pid: string;
  /** The deleted keg directory it ran from. */
  keg: string;
  probe?: string[];
  health?: string;
  restart?: OwnerRestart;
  /** How long an argv restart may run (default 120). */
  restartTimeoutSec?: number;
  /** A release check's named owner (releaseChecks.owners, as the config says now): kickstarted when no staleOwners entry matches it. */
  named?: boolean;
  healthWithinSec?: number;
  /**
   * Always restarted and health-checked (a release check's named owner): never "already on the new
   * keg" from its own pid's maps, as a shell or supervisor maps no keg while its child runs the old one.
   */
  required?: boolean;
  /**
   * The keg the job must run after its restart (a release check's: the candidate, or the restored
   * version after a rollback): any other keg of the formula mapped is stale too, an older retained
   * keg as much as `keg`, so "off the previous keg" is never taken for "on the expected version".
   */
  expect?: string;
  /**
   * A release check's rollback hands this job over (its record rolled back, the restart onto the restored version still ahead): restarted without the busy
   * gate, as the rollback's own restarts are, so a busy host never stays on the failed keg; only while its formula is still linked to `expect` (the restored
   * keg): a newer keg linked meanwhile is restarted gated, as any other job.
   */
  rollback?: boolean;
}

const globRe = (g: string) => new RegExp(`^${[...g].map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[\\^$.|+()[\]{}]/g, "\\$&"))).join("")}$`);

/** Whether a launchd label is the job of a deferred service by name: equal to the name, or ending in ".<name>" (brew's labels end in the package). The stale-keg step and the config's root-copy refusal share this one test. */
export const labelIsServiceName = (label: string, name: string) => name !== "" && (label === name || label.endsWith(`.${name}`));

/** The first owner whose label glob matches the whole label. */
export function matchOwner(owners: readonly StaleOwner[] | undefined, label: string): StaleOwner | undefined {
  return owners?.find((o) => o.match !== undefined && globRe(o.match).test(label));
}

/** The first owner whose command glob matches the whole command line. */
export function matchCommand(owners: readonly StaleOwner[] | undefined, command: string): StaleOwner | undefined {
  return command === "" ? undefined : owners?.find((o) => o.command !== undefined && globRe(o.command).test(command));
}

export const ownerDir = (stateDir: string) => join(stateDir, "owner-restarts");
export const ownerFiles = (dir: string) => ({
  queue: join(dir, "queue"), outcomes: join(dir, "outcomes"), failed: join(dir, "failed"), lock: join(dir, "lock"), inprogress: join(dir, "inprogress.json"),
});
const queueName = (target: string) => `${encodeURIComponent(target)}.json`;

/**
 * The labels in the failed file, one per line. A plain label is the line; a label a line cannot hold as it is (a control character or a newline in it,
 * an edge space the reader trims, a leading quote) is written as a JSON string (see failedLine). A line is the label as written, as in older files, and
 * a line that is a JSON string is also the label it quotes: never fewer labels than before. The cost is the one extra label of a quoted line (a raw
 * `"org.x"` also fails `org.x`: a restart skipped, never one more run).
 */
const failedLabels = (text: string | undefined) => {
  const out = new Set<string>();
  const all = (text ?? "").split("\n", FAILED_LINES_MAX + 1);
  // Past the cap the file is not read whole: every label counts as failed (a restart held, never one repeated), see failedHas.
  // A newline-ended file of exactly the cap splits into one empty part more: not a line.
  if (all.length > FAILED_LINES_MAX && all.length === FAILED_LINES_MAX + 1 && !all[FAILED_LINES_MAX]!.trim()) all.pop();
  if (all.length > FAILED_LINES_MAX) {
    out.add(FAILED_OVER);
    all.length = FAILED_LINES_MAX;
  }
  for (const l of all.map((x) => x.trim()).filter(Boolean)) {
    if (l === FAILED_OVER) continue; // only the cap itself may add the marker
    out.add(l);
    try {
      const v: unknown = JSON.parse(l);
      if (typeof v === "string") out.add(v);
    } catch {
      // not a quoted label: the line only
    }
  }
  return out;
};
/** The most lines of the failed file read; past it every label is held as failed. */
export const FAILED_LINES_MAX = 20_000;
/** The most outcome files one report reads (the rest wait for the next), lines kept per report, and characters of one file parsed per report (the rest of a file is kept for the next). */
export const OUTCOME_FILES_MAX = 500;
export const OUTCOME_LINES_MAX = 200;
export const OUTCOME_BYTES_MAX = 64 * 1024;
/** In the set failedLabels returns when the file is over its cap (a control character: never a real label's line). */
const FAILED_OVER = "\u0000failed-over";
const failedHas = (set: ReadonlySet<string>, label: string) => set.has(label) || set.has(FAILED_OVER);
/** A line of an outcome file as a report shows it: control characters, DEL, C1 and U+2028/9 escaped (legacy lines were raw). */
const safeLine = (l: string) => l.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
/** JSON text with the characters JSON.stringify leaves raw escaped too: DEL, C1 controls (OSC, CSI reach a terminal) and U+2028/9 (a line break to a reader). */
const escapeRaw = (t: string) => t.replace(/[\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
/**
 * A label as one line of the failed file: as it is, unless a line would not read back to it (empty, a control character, DEL, C1, U+2028/9, a lone
 * surrogate that UTF-8 would turn into U+FFFD, an edge space the reader trims, a leading quote): then a JSON string.
 */
const failedLine = (t: string) => {
  return t === "" || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]|\p{Surrogate}/u.test(t) || t !== t.trim() || t.startsWith('"') ? escapeRaw(JSON.stringify(t)) : t;
};

export interface OwnerQueueEnv {
  readFile(path: string): Promise<string | undefined>;
  writeFile(path: string, text: string): Promise<void>;
  spawnDetached(argv: string[], stderrFile: string): Promise<number>;
}

/**
 * Adds the jobs to the queue and starts the waiter (a live one holds the lock and the new one
 * exits, so a second start is safe). Returns the note; never throws.
 */
/** Writes the queue files of the jobs; the error text when one cannot be written, else undefined. */
export async function writeQueue(env: Pick<OwnerQueueEnv, "writeFile">, dir: string, items: QueuedOwner[]): Promise<string | undefined> {
  const f = ownerFiles(dir);
  try {
    for (const i of items) await env.writeFile(join(f.queue, queueName(i.target)), `${JSON.stringify(i)}\n`);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  return undefined;
}

export async function queueOwners(env: OwnerQueueEnv, dir: string, items: QueuedOwner[], waiterArgv: string[] | undefined, stderrFile: string): Promise<string> {
  if (!items.length) return "";
  const labels = items.map((i) => i.label).join(" ");
  const failed = await writeQueue(env, dir, items);
  if (failed !== undefined) return `owner restart waiter FAILED: could not queue ${labels} (${failed})`;
  if (!waiterArgv?.length) return `owner restart waiter FAILED: no waiter command here, ${labels} queued but not started`;
  try {
    const pid = await env.spawnDetached(waiterArgv, stderrFile);
    return `owner restart waiter started (pid ${pid}) for ${labels}`;
  } catch (e) {
    return `owner restart waiter FAILED to start (${e instanceof Error ? e.message : String(e)}), ${labels} queued`;
  }
}

export interface OwnerReport {
  note: string;
  /** Labels the last waiter held as busy. */
  busy: Set<string>;
  /** Labels whose restart failed: never queued again until the failed file is removed. */
  failed: Set<string>;
}

/**
 * Before the brew phase: the waiter's results since the last report (each file read, then removed,
 * so one written meanwhile is kept for the next report) and the failed labels (every run).
 */
export async function ownerWaiterReport(
  env: { readFile(path: string): Promise<string | undefined>; remove(path: string): Promise<void>; listDir(path: string): Promise<string[]>; writeFile?(path: string, text: string): Promise<void> },
  dir: string,
  dryRun: boolean,
): Promise<OwnerReport> {
  const f = ownerFiles(dir);
  const failed = failedLabels(await env.readFile(f.failed));
  const busy = new Set<string>();
  const notes: string[] = [];
  const lines: string[] = [];
  let cut = false;
  for (const name of (await env.listDir(f.outcomes)).filter((n) => n.endsWith(".txt")).sort().slice(0, OUTCOME_FILES_MAX)) {
    const path = join(f.outcomes, name);
    const room = OUTCOME_LINES_MAX - lines.length;
    // No room left: the file is not read, and is kept (its lines may be a FAILED with its rollback command).
    if (room <= 0) {
      cut = true;
      continue;
    }
    const text = await env.readFile(path);
    if (text === undefined) continue;
    // Whole lines up to the room and the parse cap; the unread rest of the file is kept for the next report.
    let pos = 0;
    while (pos < text.length && lines.length < OUTCOME_LINES_MAX) {
      const nl = text.indexOf("\n", pos);
      let end = nl < 0 ? text.length : nl;
      let next = end + 1;
      if (end > OUTCOME_BYTES_MAX) {
        if (pos > 0) break;
        end = next = OUTCOME_BYTES_MAX;
      }
      const l = text.slice(pos, end).trim();
      if (l) lines.push(l);
      pos = next;
    }
    const rest = text.slice(pos);
    if (rest.trim()) cut = true;
    if (!dryRun) {
      try {
        if (!rest.trim()) await env.remove(path);
        else if (env.writeFile) await env.writeFile(path, rest);
      } catch {
        // left for the next run
      }
    }
  }
  // A busy label as the line shows it: whole (it may hold a space), and its first word as before; each as written and as shown (older lines were raw).
  for (const l of lines) {
    const whole = l.match(/^held: busy (.*) \(busy past \d+ min\)$/);
    // An empty label has no first word: "(busy" is not one.
    for (const m of whole && whole[1] === "" ? [] : [whole, l.match(/^held: busy (\S+)/)]) {
      if (m) {
        busy.add(m[1]!);
        busy.add(unshown(m[1]!));
      }
    }
  }
  if (lines.length > OUTCOME_LINES_MAX) cut = true;
  // Joined with commas: a part of the brew line starting "FAILED:" would read as failed packages.
  if (lines.length) notes.push(`owner restart waiter: ${lines.slice(0, OUTCOME_LINES_MAX).map(safeLine).join(", ")}${cut ? ", (more not shown)" : ""}`);
  if (failed.has(FAILED_OVER)) notes.push(`owner restart failed file is over ${FAILED_LINES_MAX} lines: every restart is held, retry: rm ${f.failed}`);
  failed.delete(FAILED_OVER);
  if (failed.size) notes.push(`owner restart FAILED earlier for ${[...failed].map(shown).join(" ")} — not retried, retry: rm ${f.failed}`);
  return { note: notes.join("; "), busy, failed };
}

export interface OwnerWaiterEnv {
  exec: Exec;
  readFile(path: string): Promise<string | undefined>;
  writeFile(path: string, text: string): Promise<void>;
  remove(path: string): Promise<void>;
  /**
   * Appends in one write. The failed file is shared by this waiter and a run's inline release-check
   * restarts, which do not hold the lock: an append never loses the other's line. Absent (tests):
   * read, then rewrite.
   */
  appendFile?(path: string, text: string): Promise<void>;
  listDir(path: string): Promise<string[]>;
  isDir(path: string): Promise<boolean>;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** An exclusive lock for this process's life; false when a live process holds it. */
  takeLock(path: string): Promise<boolean>;
  releaseLock(path: string): Promise<void>;
  /** The URL's HTTP status, 0 when it cannot be fetched. */
  httpStatus(url: string): Promise<number>;
  log(line: string): void;
  /** Whether a path exists (the restart helper's file). Absent (tests): the helper is taken as there. */
  exists?(path: string): Promise<boolean>;
  /** Starts a command detached, its stderr in the file (a restart helper of a package listed in restartHelper.detached). Absent: run in the foreground. */
  spawnDetached?(argv: string[], stderrFile: string): Promise<number>;
}

export interface OwnerWaiterOptions {
  dir: string;
  lsof: string;
  /** Names this waiter's outcome files (default process.pid). */
  id?: number;
  idleMs?: number;
  sampleMs?: number;
  busyBoundMs?: number;
  healthMs?: number;
  healthPollMs?: number;
  probeTimeoutMs?: number;
  /** An argv restart's bound (default 120 s): a helper that never exits is a restart failure, never a stuck queue. */
  restartTimeoutMs?: number;
  /**
   * The config's staleOwners: when given, a job's restart is taken from the entry matching its label now (none:
   * kickstart), never from the queue file. Absent (tests): the queued restart.
   */
  staleOwners?: readonly StaleOwner[];
  /** A queued entry the run leaves alone by rule (a root-copy host's tailscale, tailscale-root-copy.ts): dropped with an outcome line, never worked. */
  leaveAlone?: (q: QueuedOwner) => string | undefined;
  /** A release check's inline restart: an owner no entry matches, not named, keeps the job as recorded (never dropped mid-check). */
  keepUnmatched?: boolean;
  /**
   * apply.restartHelper (a release check only): a job of a package the helper lists is restarted by `sudo -n <helper> <package>` unless a staleOwners entry says
   * otherwise (OUP-645): the plain `sudo -n launchctl kickstart` is not the fallback for a package the helper covers (the user running oupdate has no grant for it).
   */
  restartHelper?: { path: string; packages: string[]; detached?: string[]; timeoutSec?: number };
  /** Where a detached helper's stderr goes (restartHelper.detached). */
  detachedLog?: string;
  /** The busy gate (restart-gate.ts), asked right before a Tailscale-owned job's restart (after the idle wait). Absent, or ungated (the rollback): not asked. */
  busyGate?: readonly string[];
  /** The uid a command job's pid must still run as right before its restart (default this process's: the run that queued it runs as the same user). */
  uid?: number;
}

/** The config's apply.restartHelper as the owner restart takes it (the fields it uses, none undefined). */
export function helperOption(h: { path: string; packages: string[]; detached?: string[]; timeoutSec?: number }): NonNullable<OwnerWaiterOptions["restartHelper"]> {
  return { path: h.path, packages: h.packages, ...(h.detached ? { detached: h.detached } : {}), ...(h.timeoutSec !== undefined ? { timeoutSec: h.timeoutSec } : {}) };
}

const BUSY_BOUND_MS = 2 * 60 * 60_000;
/** How often a job launchd keeps replacing during the wait is checked again before it is held. */
const REPLACED_MAX = 5;
/** How long the lsof that reads whether a job's pid runs Tailscale may take (past it: counts as Tailscale). */
export const TAILSCALE_MAPS_TIMEOUT_MS = 30_000;
/** The bound on reading a rollback job's opt link (restoredLinked): a read that does not answer in it is gated as usual. */
export const LINK_READ_TIMEOUT_MS = 10_000;

/** `launchctl print <target>`: its pid, state and plist path. */
export function parsePrint(out: string): { pid?: string; state?: string; path?: string } {
  const r: { pid?: string; state?: string; path?: string } = {};
  // The job's own keys sit one tab in; nested blocks (endpoints, environment) are deeper.
  for (const line of out.split("\n")) {
    const m = line.match(/^\t(pid|state|path) = (.+)$/);
    if (m && r[m[1] as "pid"] === undefined) r[m[1] as "pid"] = m[2]!.trim();
  }
  return r;
}

/**
 * Whether `launchctl print` says the job itself is running: its own "state = running" line, one tab in. A test of the whole output would take a nested block's state line (a coalition,
 * an endpoint, a spawned process) for the job's, and read a stopped job as running. Every reader of a print's state uses this or parsePrint.
 */
export const printedRunning = (out: string): boolean => parsePrint(out).state === "running";

/** The job's own `program =` line of a `launchctl print` (one tab in), or undefined when it has none or it is empty: never the first word of the arguments block (that is the program's argv, not the job's). */
export const printedProgram = (out: string): string | undefined => /^\tprogram = (.+)$/m.exec(out)?.[1]?.trim() || undefined;

/**
 * What `launchctl print` says of a job that should run `program`, four separate answers: running it; not running (the print answered: state not running, or no such service); running another program
 * (`program`); unread (the print timed out or failed some other way, or had no state line, or a running job had no program line). A timeout answers rc 124, so it lands in unread. The one reader of
 * the job for the pre-check, the waits and the digest notes: a program that cannot be read is never taken for the right one, and a print that could not be read is never "not running".
 */
export function readPrintedJob(printed: { rc: number; out: string; err?: string }, program: string): { job: "running" | "not-running" | "other" | "unread"; program?: string } {
  if (printed.rc !== 0) return { job: printed.rc === 113 || /Could not find service/.test(`${printed.out}\n${printed.err ?? ""}`) ? "not-running" : "unread" };
  const state = parsePrint(printed.out).state;
  const prog = printedProgram(printed.out);
  if (state === undefined) return { job: "unread" };
  if (state !== "running") return { job: "not-running" };
  if (prog === undefined) return { job: "unread" };
  return prog === program ? { job: "running" } : { job: "other", program: prog };
}

/** The program and the arguments `launchctl print` shows for a job (what launchd runs, not a guess from the label). */
export function parsePrintCommand(out: string): string[] {
  const r: string[] = [];
  let inArgs = false;
  for (const line of out.split("\n")) {
    if (inArgs) {
      if (/^\t\t\S/.test(line)) r.push(line.trim());
      else if (/^\t\}/.test(line)) inArgs = false;
      continue;
    }
    const m = line.match(/^\t(program) = (.+)$/);
    if (m) r.push(m[2]!.trim());
    else if (/^\targuments = \{/.test(line)) inArgs = true;
  }
  return r;
}

/** A label as an outcome line shows it: control characters (newline, ESC) JSON-escaped, a ";" too (the summary parser splits there). */
const shown = (label: string) => escapeRaw(JSON.stringify(String(label)).slice(1, -1)).replace(/;/g, "\\u003b");
/** An argv as a log line shows it: a JSON array (its parts can be told apart), control characters escaped, a ";" too. */
export const shownArgv = (argv: readonly string[]) => escapeRaw(JSON.stringify(argv)).replace(/;/g, "\\u003b");
/** A label or target as a log line shows it (shown, exported). */
export const shownLabel = shown;
/** The label a shown one was made from (the report compares raw labels); text that is not a shown label is kept as it is. */
const unshown = (text: string): string => {
  try {
    const v: unknown = JSON.parse(`"${text}"`);
    return typeof v === "string" ? v : text;
  } catch {
    return text;
  }
};

/** system or gui/<uid>: the target without its label. */
const domainOf = (q: QueuedOwner) => q.target.slice(0, q.target.length - q.label.length - 1);

/** The operator's way back, named in a FAILED outcome. */
const rollback = (q: QueuedOwner, plist: string | undefined) => {
  const sudo = q.target.startsWith("system/") ? "sudo " : "";
  // No ";" anywhere in an outcome: the summary parser splits the brew line there.
  // An argv restart: the same argv as JSON, every argument boundary kept (display only; a ";" escaped, as above).
  if (Array.isArray(q.restart)) return `rollback: ${escapeRaw(JSON.stringify(q.restart)).replace(/;/g, "\\u003b")}`;
  if (typeof q.restart === "object") return `bootstrap again: ${sudo}launchctl bootstrap ${shown(domainOf(q))} ${shown(q.restart.bootstrap)}`;
  return `rollback: ${sudo}launchctl bootout ${shown(q.target)} && ${sudo}launchctl bootstrap ${shown(domainOf(q))} ${shown(plist ?? `<${q.label}.plist>`)}`;
};

interface InProgress {
  phase: "waiting" | "restarting";
  item: QueuedOwner;
  /** The plist path launchd named, for the rollback note. */
  path?: string;
}

/**
 * The waiter: takes the lock, works the queue one job at a time, writes the outcomes. After it lets
 * the lock go it looks at the queue once more: a job queued while it was finishing (its own waiter
 * exited on the lock) is never left without one. Returns the rc.
 */
export async function runOwnerWaiter(env: OwnerWaiterEnv, o: OwnerWaiterOptions): Promise<number> {
  const f = ownerFiles(o.dir);
  const queued = async () => (await env.listDir(f.queue)).filter((n) => n.endsWith(".json")).sort();
  for (;;) {
    if (!(await env.takeLock(f.lock))) {
      env.log("another owner restart waiter holds the lock — exiting");
      return 0;
    }
    let rc: number;
    try {
      rc = await workQueue(env, o);
    } finally {
      await env.releaseLock(f.lock);
    }
    // A failure stopped the queue on purpose; otherwise go again when work arrived meanwhile.
    if (rc !== 0 || !(await queued()).length) return rc;
  }
}

/** How one job ended: restarted, already on the new keg, not running, held busy, failed, or skipped (its label already failed). */
const RUNNING = "restart process still running: ";
export type OwnerJobKind = "restarted" | "already" | "not-running" | "busy" | "failed" | "skipped";

export interface OwnerJobResult {
  kind: OwnerJobKind;
  /** The outcome line; none for a skipped job. */
  line?: string;
  /** The restart process (a root helper under sudo) was still running after its bound: its pid. Nothing else restarts after it. */
  running?: number;
  /** With running: the argv of the restart process (the staleOwners entry's), for the run's hold on every check it covers. */
  argv?: string[];
}

/** How an owner restart is made (ownerOps' restartPlan): the rule that chose it, the argv arrays it runs in order, and whether the helper is started detached. */
export interface RestartPlan {
  how: "helper" | "helper-missing" | "entry" | "bootstrap" | "kickstart" | "none";
  steps: string[][];
  detached: boolean;
  /** helper-missing: the helper file that is not there. */
  helper?: string;
  /** detached: where the helper's output goes. */
  log?: string;
  /** none: why no restart can run. */
  why?: string;
}

/**
 * The per-job steps of the waiter, shared by the waiter's queue and by the run's release checks
 * (which restart their formula's owner inline, so their check runs after it).
 */
export function ownerOps(env: OwnerWaiterEnv, o: OwnerWaiterOptions) {
  const uid = o.uid ?? process.getuid?.() ?? -1;
  /**
   * The job as the config names it now: with o.staleOwners, every owner field (probe, health, restart, healthWithinSec,
   * restartTimeoutSec) comes from the entry matching the label, never from a queue file or an older record; label,
   * target, pid, keg, expect, required and named stay. No entry matches: a release check's named owner keeps the
   * kickstart default; another release-check owner (keepUnmatched) keeps a recorded launchctl restart (kickstart or
   * bootstrap, as on main), never a recorded argv or restartTimeoutSec (an argv runs only from the config now: none is
   * kickstart); a queued stale job is undefined (the operator removed or narrowed its entry: not tried).
   * Without o.staleOwners (tests): the job as given.
   */
  const derive = (q: QueuedOwner): QueuedOwner | undefined => {
    if (!o.staleOwners) return q;
    const { probe: _p, health: _h, restart: _r, healthWithinSec: _w, restartTimeoutSec: _t, ...base } = q;
    // The helper covers the package of this job's keg (Cellar/<package>/<version>): its argv, with the helper's own bound.
    // Only the formula's own service label, in the system domain (as the run's own restart does): another owner keeps its method.
    const helperRestart = (): Partial<QueuedOwner> | undefined => {
      const pkg = basename(dirname(q.keg));
      if (!o.restartHelper?.packages.includes(pkg) || !q.target.startsWith("system/") || !(q.label === `sh.brew.${pkg}` || q.label === `homebrew.mxcl.${pkg}`)) return undefined;
      return { restart: ["/usr/bin/sudo", "-n", o.restartHelper.path, pkg], ...(o.restartHelper.timeoutSec !== undefined ? { restartTimeoutSec: o.restartHelper.timeoutSec } : {}) };
    };
    // A command job: the entry with the same glob now, else not tried (never a recorded argv).
    const owner = q.command !== undefined ? o.staleOwners.find((e) => e.command === q.command) : matchOwner(o.staleOwners, q.label);
    // No entry: a named owner is kickstarted; another owner of a release check keeps its recorded launchctl method (as on
    // main), an argv never taken from a record; a queued stale job is not tried.
    if (!owner) {
      const viaHelper = o.keepUnmatched ? helperRestart() : undefined;
      if (viaHelper) return { ...base, ...viaHelper };
      if (q.named) return base;
      if (!o.keepUnmatched) return undefined;
      const { restartTimeoutSec: _rt, probe: _pr, restart, ...kept } = q;
      return Array.isArray(restart) || restart === undefined ? kept : { ...kept, restart };
    }
    // An entry that names no restart of its own (a probe or health only) leaves the restart to the helper when it covers the package (OUP-685), else the kickstart.
    const viaHelper = owner.restart ? undefined : helperRestart();
    return {
      ...base, ...(owner.probe ? { probe: owner.probe } : {}), ...(owner.health ? { health: owner.health } : {}), ...(owner.restart ? { restart: owner.restart } : {}), ...viaHelper,
      ...(owner.healthWithinSec ? { healthWithinSec: owner.healthWithinSec } : {}), ...(owner.restartTimeoutSec ? { restartTimeoutSec: owner.restartTimeoutSec } : {}),
    };
  };
  const f = ownerFiles(o.dir);
  const idleMs = o.idleMs ?? 60_000;
  const sampleMs = o.sampleMs ?? 3_000;
  const bound = o.busyBoundMs ?? BUSY_BOUND_MS;
  const healthMs = o.healthMs ?? 60_000;
  const pollMs = o.healthPollMs ?? 2_000;
  const markFailed = async (name: string) => {
    const label = String(name); // a damaged record may hold any JSON value
    const had = (await env.readFile(f.failed)) ?? "";
    if (failedHas(failedLabels(had), label)) return;
    // A file whose last line has no newline (edited by hand) would fuse this label to it.
    const line = `${had !== "" && !had.endsWith("\n") ? "\n" : ""}${failedLine(label)}\n`;
    if (env.appendFile) await env.appendFile(f.failed, line);
    else await env.writeFile(f.failed, `${had}${line}`);
  };
  const print = async (target: string) => {
    const r = await env.exec(["launchctl", "print", target]);
    return r.rc === 0 ? parsePrint(r.out) : undefined;
  };
  /**
   * Whether this pid still maps a file of the job's stale keg (which may still be on disk: a
   * release check keeps the previous keg), of any keg of the same formula but `expect` (when set),
   * or of any keg directory that no longer exists (-a: only this pid's maps). `strict` (a release check's owner, whose check relies on it): output
   * without lsof's COMMAND header is a failed scan, never "no keg mapped" (as lsofMaps).
   */
  /** Whether the job runs Tailscale beyond its label: its keg, or any file its pid maps, in the tailscale rack (a map that cannot be read, or an incomplete answer, counts as yes). */
  const runsTailscale = async (q: QueuedOwner, pid: string) => {
    const cellar = dirname(dirname(q.keg));
    if (inTailscaleRack(cellar, q.keg)) return true;
    const r = await env.exec([o.lsof, "-nP", "-w", "-a", "-p", pid, "-d", "txt,mem"], { timeoutMs: TAILSCALE_MAPS_TIMEOUT_MS });
    if (lsofIncomplete(r) !== undefined) return true;
    return r.out.split("\n").some((line) => { const f = line.trim().split(/\s+/); return f[1] === pid && inTailscaleRack(cellar, f.at(-1) ?? ""); });
  };
  /**
   * The busy gate for this job's pid (restart-gate.ts): why it is busy ("" to go, undefined when not asked), and `slow` when it ran anything that takes a
   * while (the check, or the ownership lookup alone when the job turned out not to run Tailscale): then the job's last idle sample and pid read follow it.
   */
  /**
   * Whether a rollback's job would still restart onto the restored keg: the formula's opt link (`<prefix>/opt/<formula>`, what its service runs) resolves to
   * `expect`. A newer keg linked while the entry stayed queued, no `expect`, or a link that cannot be read: no (the job is gated as usual).
   */
  const restoredLinked = async (q: QueuedOwner) => {
    if (!q.expect) return false;
    const cellar = dirname(dirname(q.expect));
    const opt = join(dirname(cellar), "opt");
    const r = await env.exec(["/usr/bin/readlink", join(opt, basename(dirname(q.expect)))], { timeoutMs: LINK_READ_TIMEOUT_MS });
    const target = r.out.trim();
    return r.rc === 0 && !r.timedOut && target !== "" && resolve(opt, target) === q.expect;
  };
  const gate = async (q: QueuedOwner, pid: string) => {
    // The rollback's jobs pass ungated (restart-gate.ts) while the formula is still linked to the restored keg the entry expects: not asked, nothing slow ran.
    if (q.rollback && (await restoredLinked(q))) return { why: undefined, slow: false };
    let looked = false;
    const why = await restartGate(env.exec, o.busyGate, q.label, () => ((looked = true), runsTailscale(q, pid)));
    return { why, slow: why !== undefined || looked };
  };
  const onDeletedKeg = async (pid: string, keg: string, strict = false, expect?: string) => {
    const r = await env.exec([o.lsof, "-nP", "-w", "-a", "-p", pid, "-d", "txt,mem"]);
    if (r.rc !== 0) return undefined;
    if (strict && !r.out.split("\n").some((l) => l.startsWith("COMMAND"))) return undefined;
    const cellar = dirname(dirname(keg));
    const other = (k: string) => expect !== undefined && dirname(k) === dirname(expect) && k !== expect;
    for (const h of kegHolders(r.out, cellar)) if (h.pid === pid && (h.keg === keg || other(h.keg) || !(await env.isDir(h.keg)))) return true;
    return false;
  };
  /** One idle sample: the probe exits 0, else no ESTABLISHED TCP on the pid (lsof exits 1 with nothing to list; anything else counts as busy). */
  const idleNow = async (q: QueuedOwner, pid: string) => {
    if (q.probe) {
      const r = await env.exec(q.probe, { timeoutMs: o.probeTimeoutMs ?? 30_000, ...LOG_ONLY });
      return r.rc === 0 && !r.timedOut;
    }
    const r = await env.exec([o.lsof, "-nP", "-w", "-a", "-p", pid, "-iTCP", "-sTCP:ESTABLISHED"]);
    return r.rc === 1 && !r.out.trim();
  };
  /** Idle: the probe exits 0, else no ESTABLISHED TCP on the pid for idleMs straight. False once busy past the bound. */
  const waitIdle = async (q: QueuedOwner, pid: string) => {
    const start = env.now();
    let since: number | undefined;
    for (;;) {
      if (q.probe) {
        if (await idleNow(q, pid)) return true;
      } else {
        const idle = await idleNow(q, pid);
        if (!idle) since = undefined;
        else {
          since ??= env.now();
          if (env.now() - since >= idleMs) return true;
        }
      }
      if (env.now() - start >= bound) return false;
      await env.sleep(sampleMs);
    }
  };
  /**
   * How the job is restarted, decided and nothing run: restartJob runs exactly this, and a dry run names it (OUP-695), so there is one copy of the rule. `steps` are the argv arrays
   * in order (a bootout then a bootstrap are two); `how` says which rule chose them; `detached` is whether the helper is started in the background; `none` has `why`.
   */
  const restartPlan = async (q: QueuedOwner): Promise<RestartPlan> => {
    // A command job has no launchd job to kickstart: only its argv restarts it.
    if (q.command !== undefined && !Array.isArray(q.restart)) return { how: "none", steps: [], detached: false, why: "no restart argv" };
    // An argv restart runs as given (its own sudo, if any), in place of launchctl.
    // The helper's argv (derive) runs only when the helper file is there, else the kickstart stays the fallback (OUP-685); detached for a package listed so.
    const h = o.restartHelper;
    const argv = Array.isArray(q.restart) ? q.restart : undefined;
    const viaHelper = h !== undefined && argv !== undefined && q.command === undefined && argv.length === 4 && argv[0] === "/usr/bin/sudo" && argv[1] === "-n" && argv[2] === h.path && h.packages.includes(argv[3]!);
    if (viaHelper && env.exists && !(await env.exists(h.path))) return { how: "helper-missing", steps: [["sudo", "-n", "launchctl", "kickstart", "-k", q.target]], detached: false, helper: h.path };
    if (viaHelper && argv && h.detached?.includes(argv[3]!) && env.spawnDetached && o.detachedLog) return { how: "helper", steps: [argv], detached: true, ...(o.detachedLog ? { log: o.detachedLog } : {}) };
    if (Array.isArray(q.restart)) return { how: viaHelper ? "helper" : "entry", steps: [q.restart], detached: false };
    const sudo = q.target.startsWith("system/") ? ["sudo", "-n"] : [];
    if (typeof q.restart === "object") return { how: "bootstrap", steps: [[...sudo, "launchctl", "bootout", q.target], [...sudo, "launchctl", "bootstrap", domainOf(q), q.restart.bootstrap]], detached: false };
    return { how: "kickstart", steps: [[...sudo, "launchctl", "kickstart", "-k", q.target]], detached: false };
  };
  /** The restart itself, argv arrays only (sudo -n in the system domain). Returns the reason when it failed. */
  const restartJob = async (q: QueuedOwner): Promise<string | undefined> => {
    const plan = await restartPlan(q);
    if (plan.how === "none") return plan.why;
    if (plan.how === "helper-missing") {
      const kick = await env.exec(plan.steps[0]!);
      return kick.rc !== 0 ? `kickstart rc ${kick.rc}` : undefined;
    }
    if (plan.detached) {
      try {
        await env.spawnDetached!(plan.steps[0]!, o.detachedLog!);
        return undefined;
      } catch {
        return "restart could not be started";
      }
    }
    if (plan.how === "helper" || plan.how === "entry") {
      const r = await env.exec(plan.steps[0]!, { timeoutMs: q.restartTimeoutSec !== undefined ? q.restartTimeoutSec * 1000 : (o.restartTimeoutMs ?? 120_000), ...LOG_ONLY });
      if (r.timedOut || r.truncated) {
        const alive = await stillRunningAfterTimeout(r, env.sleep);
        return alive !== undefined ? `${RUNNING}${alive}` : "restart timed out";
      }
      return r.rc !== 0 ? `restart rc ${r.rc}` : undefined;
    }
    if (plan.how === "bootstrap") {
      const out = await env.exec(plan.steps[0]!);
      if (out.rc !== 0) return `bootout rc ${out.rc}`;
      const boot = await env.exec(plan.steps[1]!);
      return boot.rc !== 0 ? `bootstrap rc ${boot.rc}` : undefined;
    }
    const kick = await env.exec(plan.steps[0]!);
    return kick.rc !== 0 ? `kickstart rc ${kick.rc}` : undefined;
  };
  /**
   * `tailscale status --json` exits 0 and says BackendState Running (a status that cannot be run, read or parsed: no). `want`, the version of the keg a queued restart expects:
   * the daemon's own Version must be that release too (a missing, unparseable or other Version: no), so a daemon left on the old keg is not read as restarted.
   * `leftMs` bounds the call by the time the health wait has left (past it: no call, no). The binary is TAILSCALE: TAILSCALE_BIN when it is an absolute path, else the bare
   * name found on PATH, so a vendor CLI earlier on PATH answers for the vendor's daemon, not the brew one.
   */
  const tailscaleRunning = async (leftMs: number, want?: string) => {
    if (leftMs <= 0) return false;
    const r = await env.exec([TAILSCALE, "status", "--json"], { timeoutMs: Math.min(STATUS_TIMEOUT_MS, leftMs) });
    if (r.rc !== 0 || r.timedOut) return false;
    try {
      const j = JSON.parse(r.out) as { BackendState?: unknown; Version?: unknown } | null;
      if (j?.BackendState !== "Running") return false;
      return want === undefined || (typeof j.Version === "string" && sameVersion(j.Version, want));
    } catch {
      return false;
    }
  };
  /** Healthy: a new pid running, the health URL 200, no deleted keg mapped (nor any keg of the formula but q.expect). Returns the reason when not. */
  const health = async (q: QueuedOwner, oldPid: string): Promise<string | undefined> => {
    const start = env.now();
    let why = "no new pid";
    for (;;) {
      const p = await print(q.target);
      if (!p) why = "not loaded";
      else if (p.state !== "running" || !p.pid || p.pid === oldPid) why = `state ${p.state === undefined ? "unknown" : shown(p.state)}, pid ${p.pid ?? "none"}`;
      else {
        const url = q.health ? await env.httpStatus(q.health) : 200;
        if (url !== 200) why = `health ${shown(q.health ?? "")} answered ${url || "nothing"}`;
        else {
          const stale = await onDeletedKeg(p.pid, q.keg, q.required, q.expect);
          if (stale === false) return undefined;
          // A root daemon's maps cannot be read by the update user (lsof exits 1): Tailscale's own status is the probe, as the verify reads it (OUP-655). The new pid is already
          // known to be running and not the old one (above); the daemon's version is the verify's check.
          // A queued restart (not a release check, whose verify reads the version) also needs the daemon on the keg it expects: its Version is q.expect's.
          const left = (q.healthWithinSec ? q.healthWithinSec * 1000 : healthMs) - (env.now() - start);
          if (stale === undefined && inTailscaleRack(dirname(dirname(q.keg)), q.keg) && (await tailscaleRunning(left, !q.required && q.expect ? basename(q.expect) : undefined))) return undefined;
          why = stale ? `pid ${p.pid} still maps ${q.expect ? `a keg other than ${shown(q.expect)}` : "a deleted keg"}` : `lsof failed on pid ${p.pid}`;
        }
      }
      if (env.now() - start >= (q.healthWithinSec ? q.healthWithinSec * 1000 : healthMs)) return why;
      await env.sleep(pollMs);
    }
  };
  /**
   * One job: wait for idle on the pid that will be restarted (read again right before the restart;
   * a process launchd replaced meanwhile is checked again, as kickstart -k would kill the
   * replacement), restart, health. A failed job's label is marked failed (a label already marked is
   * skipped, unless ignoreFailed). `restarting` is called
   * right before the restart with the plist path launchd named.
   */
  const job = async (queued: QueuedOwner, hooks: { restarting?: (plist: string | undefined) => Promise<void>; ignoreFailed?: boolean } = {}): Promise<OwnerJobResult> => {
    // The job as the config names it now (see derive); a queued job no entry matches is not tried.
    const q = derive(queued);
    if (!q) return { kind: "skipped", line: `not tried: ${shown(queued.label)} (no longer in staleOwners)` };
    // ignoreFailed: a release check restarts its owner even when an earlier restart of it failed.
    if (!hooks.ignoreFailed && failedHas(failedLabels(await env.readFile(f.failed)), q.label)) return { kind: "skipped", line: `not tried: ${shown(q.label)} (an earlier restart of it failed)` };
    if (q.command !== undefined) return commandJob(q, hooks);
    const first = await print(q.target);
    if (!first?.pid) return { kind: "not-running", line: `held: ${shown(q.label)} not running` };
    if (!q.required && first.pid !== q.pid && (await onDeletedKeg(first.pid, q.keg, false, q.expect)) === false) return { kind: "already", line: `already on the new keg: ${shown(q.label)}` };
    let pid = first.pid;
    let plist = first.path;
    for (let tries = 0; ; tries++) {
      env.log(`${shown(q.label)}: waiting for idle (pid ${pid})`);
      if (!(await waitIdle(q, pid))) return { kind: "busy", line: `held: busy ${shown(q.label)} (busy past ${Math.round(bound / 60_000)} min)` };
      // Right before the restart, in one order: the busy gate, then (when it ran anything slow: the check, or the ownership lookup) one more idle sample,
      // then the pid read last. A connection taken meanwhile, or a pid launchd replaced meanwhile, is waited on again; nothing slow runs after the last pid read.
      const { why: busy, slow } = await gate(q, pid);
      if (busy) return { kind: "busy", line: `held: busy ${shown(q.label)} (host busy: ${busy})` };
      if (slow && !(await idleNow(q, pid))) {
        if (tries >= REPLACED_MAX) return { kind: "busy", line: `held: busy ${shown(q.label)} (went busy again during the busy check ${REPLACED_MAX + 1} times)` };
        env.log(`${shown(q.label)}: busy again after the busy check (pid ${pid})`);
        continue;
      }
      const again = await print(q.target);
      if (!again?.pid) return { kind: "not-running", line: `held: ${shown(q.label)} not running` };
      plist = again.path ?? plist;
      if (again.pid === pid) break;
      if (!q.required && (await onDeletedKeg(again.pid, q.keg, false, q.expect)) === false) return { kind: "already", line: `already on the new keg: ${shown(q.label)}` };
      if (tries >= REPLACED_MAX) return { kind: "busy", line: `held: ${shown(q.label)} keeps being replaced (pid ${again.pid})` };
      pid = again.pid;
    }
    await hooks.restarting?.(plist);
    const restartWhy = await restartJob(q);
    return finish(q, restartWhy ?? (await health(q, pid)), plist, restartWhy !== undefined);
  };
  /**
   * The stale pid read again: "matches" (its command line still matches the job's glob), "gone" (it ended: ps exits 1 with
   * nothing, or it now runs something else) or "unknown" (ps failed, timed out or printed nothing on success: never read as gone).
   */
  const stillMatches = async (q: QueuedOwner, pid: string): Promise<"matches" | "gone" | "unknown"> => {
    const r = await env.exec(["ps", "-o", "command=", "-p", pid]);
    if (r.timedOut || r.truncated) return "unknown";
    if (r.rc === 1 && r.out.trim() === "") return "gone";
    const cmd = r.rc === 0 ? (r.out.split("\n")[0] ?? "").trim() : "";
    if (cmd === "") return "unknown";
    return matchCommand([{ command: q.command! }], cmd) ? "matches" : "gone";
  };
  /** A command job's health: the stale pid off the deleted keg (ended, or no longer mapping it) and the health URL 200 when set. */
  const commandHealth = async (q: QueuedOwner, pid: string): Promise<string | undefined> => {
    const start = env.now();
    let why = `pid ${pid} still maps a deleted keg`;
    for (;;) {
      const seen = await stillMatches(q, pid);
      const off = seen === "gone" || (seen === "matches" && (await onDeletedKeg(pid, q.keg)) === false);
      if (off) {
        const url = q.health ? await env.httpStatus(q.health) : 200;
        if (url === 200) return undefined;
        why = `health ${shown(q.health ?? "")} answered ${url || "nothing"}`;
      } else if (seen === "unknown") why = `ps could not read pid ${pid}`;
      if (env.now() - start >= (q.healthWithinSec ? q.healthWithinSec * 1000 : healthMs)) return why;
      await env.sleep(pollMs);
    }
  };
  /** A command job: its stale pid (no launchd job) waited on until idle, then its argv run, then health (see commandHealth). */
  const commandJob = async (q: QueuedOwner, hooks: { restarting?: (plist: string | undefined) => Promise<void> }): Promise<OwnerJobResult> => {
    const gone = { kind: "not-running" as const, line: `no longer running: ${shown(q.label)} (pid ${q.pid})` };
    const already = { kind: "already" as const, line: `already on the new keg: ${shown(q.label)} (pid ${q.pid})` };
    const unread = { kind: "busy" as const, line: `held: ${shown(q.label)} pid ${q.pid} could not be read (ps failed) — not restarted` };
    const unmapped = { kind: "busy" as const, line: `held: ${shown(q.label)} pid ${q.pid} maps could not be read (lsof failed) — not restarted` };
    const otherUser = { kind: "not-running" as const, line: `no longer this user's: ${shown(q.label)} (pid ${q.pid} runs as another uid) — not restarted` };
    // Read again right before the restart: ended, changed, unreadable, another user's or already off the deleted keg is never restarted.
    const check = async () => {
      const seen = await stillMatches(q, q.pid);
      if (seen !== "matches") return seen === "gone" ? gone : unread;
      const u = await env.exec(["ps", "-o", "uid=", "-p", q.pid]);
      if (u.rc !== 0 || u.timedOut || u.truncated || u.out.trim() === "") return unread;
      if (u.out.trim() !== String(uid)) return otherUser;
      const on = await onDeletedKeg(q.pid, q.keg);
      if (on === undefined) return unmapped;
      return on === false ? already : undefined;
    };
    const before = await check();
    if (before) return before;
    for (let tries = 0; ; tries++) {
      env.log(`${shown(q.label)}: waiting for idle (pid ${q.pid})`);
      if (!(await waitIdle(q, q.pid))) return { kind: "busy", line: `held: busy ${shown(q.label)} (busy past ${Math.round(bound / 60_000)} min)` };
      const after = await check();
      if (after) return after;
      const { why: busy, slow } = await gate(q, q.pid);
      if (busy) return { kind: "busy", line: `held: busy ${shown(q.label)} (host busy: ${busy})` };
      // After a gate that ran anything slow (the check, or the ownership lookup), in one order: one more idle sample (a connection taken meanwhile is waited
      // on again), then the pid read last (ended, changed or already off the keg is not restarted); nothing slow runs after it.
      if (slow && !(await idleNow(q, q.pid))) {
        if (tries >= REPLACED_MAX) return { kind: "busy", line: `held: busy ${shown(q.label)} (went busy again during the busy check ${REPLACED_MAX + 1} times)` };
        env.log(`${shown(q.label)}: busy again after the busy check (pid ${q.pid})`);
        continue;
      }
      if (!slow) break;
      const last = await check();
      if (last) return last;
      break;
    }
    await hooks.restarting?.(undefined);
    const restartWhy = await restartJob(q);
    return finish(q, restartWhy ?? (await commandHealth(q, q.pid)), undefined, restartWhy !== undefined);
  };
  /** The job's result from why its restart or health failed (undefined: restarted). A failed job's label is marked failed. */
  const finish = async (q: QueuedOwner, why: string | undefined, plist: string | undefined, restartFailed = false): Promise<OwnerJobResult> => {
    if (why === undefined) return { kind: "restarted", line: `restarted ${shown(q.label)}` };
    await markFailed(q.label);
    // A restart that outlived its bound (a root helper that ignored SIGTERM, which oupdate cannot signal) may still finish: held, not a plain failure.
    if (why.startsWith(RUNNING)) {
      const left = why.slice(RUNNING.length);
      return { kind: "failed", running: Number(left), ...(Array.isArray(q.restart) ? { argv: q.restart } : {}), line: `held: ${shown(q.label)} restart still running after its time bound (pid ${left}) — oupdate cannot signal a root process, FAILED and not retried: once \`ps -g ${left}\` shows it gone, check the job: ${rollback(q, plist)}` };
    }
    return { kind: "failed", line: `FAILED: ${shown(q.label)} ${restartFailed ? "restart failed" : "not healthy after restart"} (${why}) — ${rollback(q, plist)}` };
  };
  /**
   * A job another step restarted this run (the restart step's or the stale-keg step's restart onto the upgraded keg): not restarted again, but held to the same check as after
   * the waiter's own restart (health: a pid other than the job's queued one, running, the health URL, no keg but `expect` mapped). Not healthy is a
   * failed job, marked failed, as after its own restart.
   */
  const restarted = async (queued: QueuedOwner): Promise<OwnerJobResult> => {
    const q = derive(queued);
    if (!q) return { kind: "skipped", line: `not tried: ${shown(queued.label)} (no longer in staleOwners)` };
    const r = await finish(q, await health(q, q.pid), (await print(q.target))?.path);
    return r.kind === "restarted" ? { ...r, line: `${shown(q.label)} restarted this run after the upgrade, healthy — not restarted again` } : r;
  };
  return { job, markFailed, derive, restarted, restartPlan };
}

async function workQueue(env: OwnerWaiterEnv, o: OwnerWaiterOptions): Promise<number> {
  const f = ownerFiles(o.dir);
  const id = o.id ?? process.pid;
  const ops = ownerOps(env, o);
  let seq = 0;
  /** One file per result, never appended to: the report reads and removes each whole. */
  const outcome = async (line: string) => {
    env.log(line);
    await env.writeFile(join(f.outcomes, `${String(env.now()).padStart(15, "0")}-${id}-${++seq}.txt`), `${line}\n`);
  };
  const setProgress = (p: InProgress) => env.writeFile(f.inprogress, `${JSON.stringify(p)}\n`);
  const stopQueue = async (after: string) => {
    for (const n of (await env.listDir(f.queue)).filter((x) => x.endsWith(".json"))) {
      const t = await env.readFile(join(f.queue, n));
      await env.remove(join(f.queue, n));
      let label = n;
      try {
        const l = (JSON.parse(t ?? "") as { label?: unknown }).label;
        if (nonEmpty(l)) label = l;
      } catch {
        // named by its file
      }
      await outcome(`not tried: ${shown(label)} (queue stopped after ${shown(after)} failed)`);
    }
  };

  // A record left by a waiter that stopped part-way.
  const left = await env.readFile(f.inprogress);
  if (left !== undefined) {
    let p: InProgress | undefined;
    try {
      const parsed = JSON.parse(left) as Partial<InProgress> | null;
      p = parsed && (parsed.phase === "waiting" || parsed.phase === "restarting") && queuedReadable(parsed.item) && optString(parsed.path) ? (parsed as InProgress) : undefined;
    } catch {
      p = undefined;
    }
    if (!p) {
      // A restart record with a label but a damaged field: the restart may have half happened, so it stops the queue as a readable one does (no rollback line: its argv is not trusted).
      const rec = (() => {
        try {
          return JSON.parse(left) as { phase?: unknown; item?: { label?: unknown } } | null;
        } catch {
          return null;
        }
      })();
      const label = rec?.item?.label;
      if (rec?.phase === "restarting" && nonEmpty(label)) {
        await ops.markFailed(label);
        await outcome(`FAILED: ${shown(label)} restart interrupted (the waiter stopped mid-restart), its in-progress record is unreadable — check it by hand`);
        await env.remove(f.inprogress);
        return 1;
      }
      await outcome("FAILED: unreadable in-progress record of a stopped owner restart waiter");
    } else if (p.phase === "restarting" && o.leaveAlone?.(p.item) !== undefined) {
      // A restart of a job this host now leaves alone (the root-copy setting came after it): never retried and no rollback command, but it had BEGUN (the record is written right before the command runs): said so, with the
      // way to look, and the digest files it under "Waiting on you". The queue goes on. (An entry that never began is dropped as "not tried" where the queue is read.)
      await outcome(`${shown(p.item.label)} restart interrupted before this host moved to a root copy (the waiter stopped mid-restart), not retried: the job may be unloaded, check whether it is loaded`);
    } else if (p.phase === "restarting") {
      // The restart may have half happened: never retried, the operator decides. As any failure, it
      // stops the queue for this run; the rest stay queued for a later run.
      await ops.markFailed(p.item.label);
      await outcome(`FAILED: ${shown(p.item.label)} restart interrupted (the waiter stopped mid-restart) — ${rollback(p.item, p.path)}`);
      await env.remove(f.inprogress);
      return 1;
    } else {
      // Nothing was done yet: back to the queue (the run may have queued it again already).
      await env.writeFile(join(f.queue, queueName(p.item.target)), `${JSON.stringify(p.item)}\n`);
    }
    await env.remove(f.inprogress);
  }

  for (;;) {
    const names = (await env.listDir(f.queue)).filter((n) => n.endsWith(".json")).sort();
    if (!names.length) return 0;
    const file = join(f.queue, names[0]!);
    const text = await env.readFile(file);
    let q: QueuedOwner;
    try {
      const parsed: unknown = JSON.parse(text ?? "");
      if (!queuedReadable(parsed)) throw new Error("incomplete");
      q = parsed;
    } catch {
      await env.remove(file);
      await outcome(`FAILED: unreadable queue entry ${shown(names[0]!)}`);
      continue;
    }
    // A queue entry never says it is a release check's (named, required): those are set only inline, from the config.
    delete q.named;
    delete q.required;
    // A restart queued before the root-copy setting existed must not run after it: dropped here, right before anything acts on it.
    const alone = o.leaveAlone?.(q);
    if (alone !== undefined) {
      await env.remove(file);
      await outcome(`not tried: ${shown(alone)}`);
      continue;
    }
    // The job as the config names it now: what runs, and what a stopped waiter's record names, is that.
    const d = ops.derive(q);
    if (!d) {
      // Its entry was removed or narrowed: dropped, no failed marker, the queue goes on.
      await env.remove(file);
      await outcome(`not tried: ${shown(q.label)} (no longer in staleOwners)`);
      continue;
    }
    q = d;
    // Recorded before the entry goes, so a stop from here on never loses the job.
    await setProgress({ phase: "waiting", item: q });
    await env.remove(file);
    const r = await ops.job(q, { restarting: (path) => setProgress({ phase: "restarting", item: q, path }) });
    if (r.line) await outcome(r.line);
    await env.remove(f.inprogress);
    // Stop the queue: the failed job is marked, the rest are named and left for a later run.
    if (r.kind === "failed") {
      await stopQueue(q.label);
      return 1;
    }
  }
}

/** `ps -o lstart=`: the start time of a running pid, for the lock's info file. */
export function psStartTime(pid: number): string | undefined {
  try {
    const p = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
    const t = p.stdout.toString().trim();
    return p.exitCode === 0 && t ? t : undefined;
  } catch {
    return undefined;
  }
}

/** `ps -o lstart=` read in UTC: the same text for a process whatever zone the reading run has (the helper seed file compares it). */
export function psStartTimeUtc(pid: number): string | undefined {
  try {
    const p = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore", env: { ...process.env, TZ: "UTC" } });
    const t = p.stdout.toString().trim();
    return p.exitCode === 0 && t ? t : undefined;
  } catch {
    return undefined;
  }
}

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_SH = 1;
const LOCK_UN = 8;

/** errno EWOULDBLOCK (EAGAIN): the one flock error that means "another open file description holds the lock". */
export const EWOULDBLOCK = process.platform === "darwin" ? 35 : 11;

let libcFlock: ((fd: number, op: number) => number) | undefined;
/**
 * flock(2) from libc through bun:ffi, loaded on first use. 0 when it was granted; otherwise the errno it failed with (EWOULDBLOCK when another holder has the lock),
 * or -1 when the errno cannot be read. Callers that only take the lock treat any non-zero as "not taken"; held() separates the two.
 */
export function realFlock(fd: number, op: number): number {
  if (!libcFlock) {
    const sym = process.platform === "darwin" ? "__error" : "__errno_location";
    const path = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
    try {
      const lib = dlopen(path, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 }, [sym]: { args: [], returns: FFIType.ptr } });
      libcFlock = (f, o) => {
        const rc = lib.symbols.flock(f, o) as number;
        if (rc === 0) return 0;
        // Read straight after the call: nothing else runs on this thread in between.
        const p = (lib.symbols as unknown as Record<string, () => number>)[sym]!();
        return p ? read.i32(p as never) || -1 : -1;
      };
    } catch {
      const lib = dlopen(path, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
      libcFlock = (f, o) => ((lib.symbols.flock(f, o) as number) === 0 ? 0 : -1);
    }
  }
  return libcFlock(fd, op);
}

export interface FlockDeps {
  flock(fd: number, op: number): number;
  pid: number;
  startTime(pid: number): string | undefined;
}

/**
 * The waiter's lock: a kernel advisory lock (flock LOCK_EX|LOCK_NB) on <dir>/lock, a file created
 * once and never deleted. The kernel drops it when the holder dies, so there is no dead lock to
 * reclaim and no pid reuse to guard. The fd stays open for the waiter's life; closing it releases.
 * Who holds it (pid and start time) is written to <lock>.info for reporting only.
 */
export function makeFlockLock(deps: FlockDeps) {
  const held = new Map<string, number>();
  return {
    take: async (path: string): Promise<boolean> => {
      if (held.has(path)) return false;
      mkdirSync(dirname(path), { recursive: true });
      const fd = openSync(path, "a");
      if (deps.flock(fd, LOCK_EX | LOCK_NB) !== 0) {
        closeSync(fd);
        return false;
      }
      held.set(path, fd);
      try {
        writeFileSync(`${path}.info`, `${deps.pid} ${deps.startTime(deps.pid) ?? "?"}\n`);
      } catch {
        // reporting only
      }
      return true;
    },
    release: async (path: string): Promise<void> => {
      const fd = held.get(path);
      if (fd === undefined) return;
      held.delete(path);
      closeSync(fd);
    },
    /**
     * Is the lock held, by this process or another? True only for a would-block; any other error throws (unknown). A read that never creates the file and keeps nothing: a shared non-blocking flock is tried and, if granted,
     * unlocked at once. The kernel decides, so a holder that died (crash, kill, reboot) holds nothing, and the pid and start time in <path>.info are never consulted:
     * a reused pid cannot make a dead run's file look held. Cost: for that instant a taker's LOCK_EX|LOCK_NB is refused too.
     */
    held: async (path: string): Promise<boolean> => {
      if (held.has(path)) return true;
      // Only EWOULDBLOCK says another process holds it. Anything else (a file that cannot be opened, EBADF, EINVAL, ENOLCK, an errno that could not be read) is unknown:
      // it throws, and the caller decides (a dry run runs its update and says the marker could not be read).
      let fd: number;
      try {
        fd = openSync(path, "r");
      } catch (e) {
        // No such file: nobody has ever taken it, so it is not held (and is not created). Any other failure (a folder that cannot be searched, not a directory) says nothing either way.
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw new Error(`open failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      try {
        const rc = deps.flock(fd, LOCK_SH | LOCK_NB);
        if (rc === 0) {
          deps.flock(fd, LOCK_UN);
          return false;
        }
        if (rc === EWOULDBLOCK) return true;
        throw new Error(`flock error ${rc}`);
      } finally {
        closeSync(fd);
      }
    },
  };
}

const realLock = makeFlockLock({ flock: realFlock, pid: process.pid, startTime: psStartTime });
export const realTakeLock = realLock.take;
export const realReleaseLock = realLock.release;
export const realHeldLock = realLock.held;
/** The default owner lock: the kernel flock above. */
export const realOwnerLock = { take: realTakeLock, release: realReleaseLock, held: realHeldLock };

export async function realHttpStatus(url: string): Promise<number> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(5_000) })).status;
  } catch {
    return 0;
  }
}
