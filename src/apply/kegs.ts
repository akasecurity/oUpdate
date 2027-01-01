// After the brew upgrades: kegs left unlinked, broken linkage, and processes still running from a
// keg brew deleted. Ported from the previous updater's relink, linkage, lsof map,
// keg holder and stale-keg checks.
//
// Stale kegs: one lsof pass finds every process mapping a file under the Cellar whose keg
// directory is gone. A deferred service (config; its restart waits for an idle window) is handed
// to its handoff. This oupdate run and its ancestors are never restarted. Every other stale pid
// that launchd started (ppid 1) is looked up in launchd itself (`launchctl print system`, then
// `launchctl print gui/<uid>`) and restarted by that label. Only when launchd has no row for it is
// the label found by a plist name that is exactly the package or process name (or ends in "." and
// it), once per package, and restarted only when launchd runs that pid under it and the pid's
// executable is in the keg. A ppid-1 process with neither (an orphan) is queued for the owner waiter when a staleOwners
// `command` glob matches its command line (once per entry per run, restarted by that entry's argv); any other is reported. An unmatched, unconfirmed or ambiguous label is never guessed at. With staleKegUnlisted "report" only
// a label in labelRestart is restarted; any other is named in the note. A re-scan then reports what
// is still stale. lsof failing is a reported failure, never "nothing stale".

import { basename, dirname } from "node:path";
import { groupAlive, helperTimeoutLine, liveHelperFor, isStopping, LOG_ONLY, LSOF_STREAM_BYTES, stillRunningAfterTimeout, type Exec } from "./exec.ts";
import { kegHolders, lsofIncomplete, type Holder } from "./holders.ts";
import { HELD_STATE_WORDS, type HeldState } from "./stuck.ts";
import type { HandoffResult } from "./waiter.ts";
import { labelIsServiceName, matchCommand, matchOwner, parsePrint, parsePrintCommand, type QueuedOwner, type StaleOwner } from "./owner-waiter.ts";
import { inTailscaleRack, restartGate } from "./restart-gate.ts";

export { kegHolders, type Holder };

export interface KegEnv {
  exec: Exec;
  isDir(path: string): Promise<boolean>;
  exists(path: string): Promise<boolean>;
  /** File names in a directory; [] when it cannot be read. */
  listDir(path: string): Promise<string[]>;
  home: string;
  uid: number;
  /**
   * Runs the read-only launchctl queries. Their timeout is an answer (fall back to the plist name),
   * not a stop of the step, so the run passes an exec that does not stop the step; env.exec otherwise.
   */
  query?: Exec;
  /** This run's pid (process.pid by default): it and its ancestors are never restarted. */
  selfPid?: number;
  /** Starts a command detached (the labelRestart owner commands); its stderr goes to the file. */
  spawnDetached?(argv: string[], stderrFile: string): Promise<number>;
  /**
   * Runs the restart helper: returns its timeout (timedOut) instead of stopping the phase, as the run's `exec` does. Defaults to `exec`.
   * Without it the helper call would end the brew phase at its bound.
   */
  restartExec?: Exec;
  /** Waits (the grace after a timed-out helper's kill); a real timer by default. */
  sleep?(ms: number): Promise<void>;
}

/**
 * Per launchd label: "skip" (never restarted here), "kickstart" (restarted as usual, listed so it is
 * restarted under staleKegUnlisted "report"), or an owner command run detached with the label appended.
 */
export type LabelRestart = Record<string, "skip" | "kickstart" | string[]>;

/** How every package on one restarted target is accounted for; `said` names it in the log. */
interface Outcome {
  said: string;
  record: (pkg: string) => void;
}

/**
 * The pids with a mapped file under <caskroom>/<cask>/ or under one of the cask's app bundles
 * (a cask upgrade removes both, and the bin links with them), distinct, in numeric order.
 */
export function caskRunning(lsofOut: string, caskroom: string, cask: string, apps: string[]): string[] {
  const roots = [`${caskroom}/${cask}/`, ...apps.map((a) => `${a.replace(/\/$/, "")}/`)];
  const pids = new Set<string>();
  for (const line of lsofOut.split("\n")) {
    const f = line.trim().split(/\s+/);
    // NAME is lsof's ninth field on, kept exactly as printed: a path with spaces (/Applications/My App.app/...) spans
    // several words, and its spacing is its own (lsof prints a space inside COMMAND as \x20, so the eight fields before
    // it are single words). A row with fewer than nine fields keeps its last word.
    const name = line.match(/^\s*(?:\S+\s+){8}(.*)$/)?.[1]?.trimEnd() ?? f.at(-1) ?? "";
    if (f[1] && roots.some((r) => name.startsWith(r))) pids.add(f[1]);
  }
  return [...pids].sort((a, b) => Number(a) - Number(b));
}

/** The pids with a mapped file (program or library, what the scan lists) under one of `apps` (a helper, a server in Contents/Resources, a login item), distinct, in numeric order. */
export function caskAppAnyRunning(lsofOut: string, apps: string[]): string[] {
  const roots = apps.map((a) => `${a.replace(/\/$/, "")}/`);
  const pids = new Set<string>();
  for (const line of lsofOut.split("\n")) {
    const f = line.trim().split(/\s+/);
    const name = line.match(/^\s*(?:\S+\s+){8}(.*)$/)?.[1]?.trimEnd() ?? f.at(-1) ?? "";
    if (f[1] && roots.some((r) => name.startsWith(r))) pids.add(f[1]);
  }
  return [...pids].sort((a, b) => Number(a) - Number(b));
}

/**
 * The pids running from an app bundle's own executable directory (`<bundle>/Contents/MacOS/`) for one of `apps`: the app itself, not a helper app nested
 * elsewhere in the bundle (Contents/Library, Contents/Frameworks) and not a command-line binary from the caskroom. The NAME field is read as in caskRunning.
 */
export function caskAppRunning(lsofOut: string, apps: string[]): string[] {
  const mains = apps.map((a) => `${a.replace(/\/$/, "")}/Contents/MacOS/`);
  const pids = new Set<string>();
  for (const line of lsofOut.split("\n")) {
    const f = line.trim().split(/\s+/);
    const name = line.match(/^\s*(?:\S+\s+){8}(.*)$/)?.[1]?.trimEnd() ?? f.at(-1) ?? "";
    if (f[1] && mains.some((m) => name.startsWith(m))) pids.add(f[1]);
  }
  return [...pids].sort((a, b) => Number(a) - Number(b));
}

/**
 * lsof's txt and mem maps, or undefined when lsof cannot run, fails or prints nothing. `strict` (a
 * scan a release check relies on): output without lsof's COMMAND header is unusable too, never "no
 * process on the keg".
 */
export async function lsofMaps(env: KegEnv, bin: string, log: string[], strict = false, scan?: { clean?: boolean; why?: string; dirty?: string }, fds = "txt,mem"): Promise<string | undefined> {
  const r = await env.exec([bin, "-nP", "-w", "-d", fds], { maxBytes: LSOF_STREAM_BYTES });
  // A complete answer: exit 0, nothing on stderr, the COMMAND header, at least one row past it, every row with lsof's
  // nine fields and a numeric pid, and the last line ended (a cut-off answer is not a scan). dirty: what is not.
  if (scan) {
    scan.dirty = lsofIncomplete(r);
    scan.clean = scan.dirty === undefined;
  }
  const why = r.rc === 127 ? "is not executable" : r.rc !== 0 ? "exited non-zero" : !r.out.trim() ? "returned nothing" : strict && !r.out.split("\n").some((l) => l.startsWith("COMMAND")) ? "printed no COMMAND header" : "";
  if (!why) return r.out;
  log.push(`  stale-keg: ${bin} ${why}`);
  if (scan) scan.why = why;
  return undefined;
}

/** A shared library or loadable module by its file name: lsof marks these txt too, and one can be listed before the executable. */
const SHARED_LIB = /\.(dylib|so|node|dll)(\.[\w.]+)?$/i;
/** The pid's executable: its first txt map that is not a shared library, or undefined. */
export function exePath(lsofOut: string, pid: string): string | undefined {
  for (const line of lsofOut.split("\n")) {
    const f = line.trim().split(/\s+/);
    const name = f.at(-1) ?? "";
    if (f[1] === pid && f[3] === "txt" && !SHARED_LIB.test(name)) return name;
  }
  return undefined;
}

const isPid = (s: string) => s !== "" && [...s].every((ch) => ch >= "0" && ch <= "9");

/**
 * The labels of exactly this pid in the `services = {` block of `launchctl print system` or
 * `launchctl print gui/<uid>`, whose rows are "<pid> <flags or -> <tab><label>". Other blocks are
 * never read.
 */
export function serviceLabels(out: string, pid: string): string[] {
  const labels: string[] = [];
  let inside = false;
  for (const line of out.split("\n")) {
    const t = line.trim();
    if (!inside) {
      inside = t === "services = {";
      continue;
    }
    if (t === "}") break;
    const tab = line.lastIndexOf("\t");
    if (tab < 0) continue;
    const head = line.slice(0, tab).trim().split(/\s+/);
    const label = line.slice(tab + 1).trim();
    if (head.length === 2 && isPid(head[0]!) && head[0] === pid && label) labels.push(label);
  }
  return labels;
}

export interface KegOptions {
  brew: string;
  lsof: string;
  dryRun: boolean;
  host: string;
  logFile?: string;
  notify: (text: string) => void | boolean | Promise<void | boolean>;
  /** Packages (or process names containing them) whose restart is handed off instead of kickstarted. */
  deferred: string[];
  /** The exact launchd labels of a deferred service's job (apply.deferred[].label), by service name: a pid under one is that service's, whatever its name or kegs. */
  deferredLabels?: Readonly<Record<string, readonly string[]>>;
  /** Hands a deferred service's stale keg over; returns the note for the summary, if any, with the state of the handoff when it has one (a bare string has none). Called in a dry run too: it must honour dryRun itself. */
  handoff: (keg: string, service: string) => Promise<string | HandoffResult | undefined>;
  /** A narrow root helper that restarts a daemon by package name, for the packages it allows. */
  restartHelper?: { path: string; packages: string[]; detached?: string[]; timeoutSec?: number };
  /** Labels whose restart belongs to their owner, matched literally; checked before the helper and kickstart. */
  labelRestart?: LabelRestart;
  /** A label not in labelRestart: "kickstart" (absent too) restarts it, "report" only names it in the note. */
  staleKegUnlisted?: "kickstart" | "report";
  /** Job runner commands whose detached jobs are named, never restarted (config.ts jobRunners). */
  jobRunners?: readonly string[];
  /** stderr of a detached owner command. */
  detachedLog?: string;
  /** Labels the restart step already handed to their owner command this run (label → command name). */
  ownerHanded?: ReadonlyMap<string, string>;
  /** Packages whose restart helper was still running (as root) after its bound earlier this run (last path segment of the package → pid): never restarted again here. */
  helperRunning?: Map<string, number>;
  /** Counts the still-stale packages in the stale-keg lane; returns the stuck entries. */
  trackStuck: (still: string[]) => string[];
  /** The caller's log: lines land there as they are made, so a check stopped part-way keeps them. */
  log?: string[];
  /** Labels (globs) restarted only at an idle moment by the owner waiter; before labelRestart and staleKegUnlisted. */
  staleOwners?: StaleOwner[];
  /** Queues the matched jobs and starts the waiter; returns its note. Not called in a dry run. */
  queueOwners?: (items: QueuedOwner[]) => Promise<string>;
  /** Labels whose waiter restart failed: never queued again until the operator clears them. */
  ownerFailed?: ReadonlySet<string>;
  /** Labels (a command job's: its glob) the last waiter held as busy: queued again, counted as held busy. Per glob, not per pid: every pid of a busy glob counts busy. */
  ownerBusy?: ReadonlySet<string>;
  /** The busy gate (restart-gate.ts): a Tailscale daemon (by its label) is not restarted while it says busy (held busy, left to its release check's owner restart). */
  busyGate?: readonly string[];
  /**
   * A release check's formula racks, each with the one keg its owners must run (the candidate, or the
   * restored version after a rollback): every other keg of the rack counts as stale though it is on
   * disk (the previous keg the check keeps, and any older retained one).
   */
  releaseRacks?: ReadonlyMap<string, string>;
  /** The racks of packages whose old keg was kept through the run's cleanup (rack dir -> the current keg): a process on another keg of the rack is stale though the keg is on disk. */
  keptRacks?: ReadonlyMap<string, string>;
  /**
   * Packages upgraded this run with no release check (its owner unloaded on purpose): a process on one of their
   * deleted kegs is reported, never restarted (no kickstart, handoff, helper, owner command or waiter job).
   */
  leavePkgs?: ReadonlySet<string>;
  /**
   * Packages whose release check belongs to another run of this host (this run did not get the sweep lock): a process on a stale keg of theirs is reported, never restarted
   * (the run that holds the lock restarts and rolls back; a restart from here would race it).
   */
  lockedPkgs?: ReadonlySet<string>;
  /** Packages this run leaves alone by rule (a root-copy host's tailscale, tailscale-root-copy.ts): a process on a stale keg of theirs is reported, never restarted, handed off or queued. */
  leftAlonePkgs?: ReadonlySet<string>;
  /**
   * Racks of records found changed at the early take of the sweep lock (latched for the run): a process that maps any keg of one of them is reported and never restarted, handed off or
   * queued, whichever other stale package's keg it also maps (the row of that other package would otherwise act on the process).
   */
  protectedRacks?: ReadonlySet<string>;
  /** Receives lsof's completeness for the caller (its `clean` is set by the scan). */
  scanOut?: { clean?: boolean };
  /**
   * The launchd targets this run restarted (system/<label>, gui/<uid>/<label>: the form restarts.ts records): a restart that answered 0 is added, never a failed or timed-out one or a dry run's.
   * A release check does not restart a named owner again that is in it; it still verifies it. Recorded only when the restart is certain to be the last one this service needs for the
   * upgrade: not for a package whose helper restart is detached (its own delayed restart is still to come), and through the helper only for the package's own service label.
   */
  restartedTargets?: Set<string>;
  /** The pid each recorded target ran before its restart (the old process): the check's "a new pid" test needs it, a named owner has none of its own. */
  restartedPids?: Map<string, string>;
  /** The targets whose restart this run scheduled for later (restarts.ts): never recorded, whichever package's keg the process was met on. */
  deferredTargets?: Set<string>;
}

/**
 * How a package's stale holders were handled, in the order the STALE KEG note names them. Counted
 * per launchd target, or per pid for job runner jobs and orphans.
 */
export const CATEGORIES = ["restarted", "waiting", "busy", "failed", "jobs", "orphans", "left", "reported", "rootcopy", "unreadlists"] as const;
export type Category = (typeof CATEGORIES)[number];

/** `--job <id>` of a `<runner> run` command line for one of `runners` ("?" without one), or undefined when it is not one. */
export function runnerJob(command: string, runners: readonly string[]): string | undefined {
  const named = runners.some((r) => new RegExp(`(^|[\\s/])${r.replace(/[.]/g, "\\.")}(\\s|\\/)`).test(command));
  if (!named || !/\srun(\s|$)/.test(command)) return undefined;
  return command.match(/\s--job\s+(\S+)/)?.[1] ?? "?";
}

/** A root-copy host's old tailscale job on a gone keg: the way out is the job's, never a restart (the digest reads "unload the old job by hand", digest.ts). */
const ROOT_COPY_ADVICE = "this host runs its daemon from a root copy and leaves tailscale alone, unload the old job by hand";

/** A pid that may be a deferred service, its label unknown because launchd's lists could not be read: neither restarted nor "to restart by hand" (the digest reads this wording and says that launchd's lists were unreadable, so one of its processes may be a deferred service: read the run log for each process before any restart by hand). */
const UNREAD_LISTS_ADVICE = "launchd's lists unreadable, may be deferred";

/** One category of a package's outcomes, as the STALE KEG note names it. */
function describeOutcome(c: Category, ids: string[]): string {
  const n = ids.length;
  switch (c) {
    case "restarted": return `restarted ${n}`;
    case "waiting": return `waiting for idle restart ${n}`;
    case "busy": return `held busy ${n}`;
    case "failed": return `FAILED ${n}`;
    case "jobs": return `runner jobs on old keg ${n}: ${ids.join(" ")}`;
    case "orphans": return `orphans ${n}: pid ${ids.join(" ")}, add a staleOwners command entry`;
    case "left": return `restart left to its owner${n > 1 ? ` ${n}` : ""}`;
    case "reported": return `reported only, not on the restart list${n > 1 ? ` ${n}` : ""}`;
    // A root-copy host's old daemon on a gone keg: the way out is the job's, not a restart (the digest reads this wording, digest.ts).
    case "rootcopy": return `${ROOT_COPY_ADVICE}${n > 1 ? ` ${n}` : ""}`;
    // A pid that may be a deferred service whose label could not be asked: restarting it by hand would cut the service off. The digest reads this wording (digest.ts).
    case "unreadlists": return `${UNREAD_LISTS_ADVICE}${n > 1 ? ` ${n}` : ""}`;
  }
}

/** One package's item of the STALE KEG note: its name, and its outcomes in brackets when it has any ("pkg(outcome, outcome)"). Exported so the digest's tests build their lines from the real writer. */
export function staleItem(p: string, m: ReadonlyMap<Category, ReadonlySet<string>> | undefined): string {
  const parts = m ? CATEGORIES.filter((c) => m.has(c)).map((c) => describeOutcome(c, [...m.get(c)!])) : [];
  return parts.length ? `${p}(${parts.join(", ")})` : p;
}

const words = (s: string) => s.split(/\s+/).filter(Boolean);

/** Where an orphan (ppid 1, no launchd label or plist) is reported: the config entry that gives it a restart route. */
const ORPHAN_CLEAR = '    to restart it at an idle moment: an apply.staleOwners entry {"command": "<glob of its command line>", "restart": ["/abs/argv", ...]}';

async function send(o: KegOptions, log: string[], text: string) {
  try {
    await o.notify(text);
  } catch {
    log.push("  the notice could not be sent");
  }
}

/**
 * `scanned: false`: the cellar or lsof could not be read, so no process was looked at.
 * `unresolved`: the keg directories with a stale process whose owner was not found (no label, an
 * ambiguous one, a label launchd does not show running it, a job not restarted) or whose owner could
 * not be queued: a release check on one of them cannot know its owner was restarted.
 */
export interface StaleKegResult {
  note: string;
  log: string[];
  scanned?: false;
  unresolved: Set<string>;
  /** The kegs whose stale process was only reported because the package's release check belongs to another run (lockedPkgs): nothing was queued or restarted for it. */
  reported?: Set<string>;
  /** The packages with a process running from a stale keg (retired, deleted or kept): every one the walk handled, whatever became of it. */
  holders?: Set<string>;
  /** Another user's processes could not be read (ps failed on a non-root run): a scan with no holder is no proof that nothing runs from a kept keg. */
  blind?: true;
}

/**
 * Processes of other users running from a deleted keg: lsof run as one user lists no other user's maps (a GUI app's
 * child started in another login, say), so `ps` names them by the keg path in their command line. Read-only: they are
 * reported, never restarted. Run as root lsof already sees every process, so nothing is asked. A ps that fails is a log line.
 */
async function otherUsersStale(env: KegEnv, cellar: string, log: string[], isKept: (keg: string) => boolean = () => false, keptPkgs: ReadonlySet<string> = new Set(), leftAlone: ReadonlySet<string> = new Set()): Promise<{ found: Map<string, string[]>; blind: boolean; optHolders: Set<string> }> {
  const found = new Map<string, string[]>();
  const optHolders = new Set<string>();
  if (env.uid === 0) return { found, blind: false, optHolders };
  const r = await env.exec(["ps", "-axww", "-o", "pid=,uid=,command="]);
  if (r.rc !== 0) {
    log.push(`  stale-keg: other users' processes not read (ps rc ${r.rc})`);
    return { found, blind: true, optHolders };
  }
  const prefix = `${cellar}/`;
  // A launchd daemon starts from <prefix>/opt/<package>/..., which after an upgrade points at the new keg: its command names no keg, so it cannot be tied to the kept one. It counts as a holder (the old keg is kept, never deleted under it).
  const opt = `${dirname(cellar)}/opt/`;
  for (const line of r.out.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (!m || Number(m[2]) === env.uid) continue;
    const cmd = m[3]!;
    for (let i = cmd.indexOf(opt); i >= 0 && keptPkgs.size; i = cmd.indexOf(opt, i + 1)) {
      const pkg = cmd.slice(i + opt.length).split(/[\s/]/)[0];
      if (pkg && keptPkgs.has(pkg) && !optHolders.has(pkg)) {
        optHolders.add(pkg);
        log.push(`  kept keg: ${pkg} — pid ${m[1]} (uid ${m[2]}) runs from ${opt}${pkg}, which may be the old keg kept because its restart was not made cleanly; it stays until nothing runs from the package`);
      }
    }
    for (let i = cmd.indexOf(prefix); i >= 0; i = cmd.indexOf(prefix, i + 1)) {
      const [pkg, ver] = cmd.slice(i + prefix.length).split(/[\s/]/);
      if (!pkg || !ver) continue;
      const keg = `${prefix}${pkg}/${ver}`;
      const kept = isKept(keg);
      if (!kept && (await env.isDir(keg))) continue;
      log.push(`  STALE KEG: ${pkg} — pid ${m[1]} (uid ${m[2]}) still running from ${ver}, ${kept ? "the old keg kept because its restart was not made cleanly" : "which no longer exists"}; another user's process: not restarted here, ${leftAlone.has(pkg) ? "this host leaves tailscale alone (root copy): unload that old job by hand" : "restart it as that user"}`);
      found.set(pkg, [...(found.get(pkg) ?? []), m[1]!]);
      break;
    }
  }
  return { found, blind: false, optHolders };
}

export async function staleKegCheck(env: KegEnv, o: KegOptions): Promise<StaleKegResult> {
  const log: string[] = o.log ?? [];
  const c = await env.exec([o.brew, "--cellar"]);
  const cellar = c.rc === 0 ? c.out.trim() : "";
  /** Kegs whose stale process was not resolved to an owner (see StaleKegResult). */
  const unresolvedKegs = new Set<string>();
  const reportedKegs = new Set<string>();
  const stalePkgs = new Set<string>();
  /** A keg of a release check's rack other than the one its owners must run: stale though on disk. */
  const isRetired = (keg: string) => {
    const expect = o.releaseRacks?.get(dirname(keg));
    return expect !== undefined && keg !== expect;
  };
  /** A keg of a rack whose package kept its old keg through the cleanup (its restart was not made cleanly): a process on it is stale though the keg is on disk. Not a retired keg: no owner is restarted for it. */
  const isKept = (keg: string) => {
    const expect = o.keptRacks?.get(dirname(keg));
    return expect !== undefined && keg !== expect;
  };
  if (!cellar || !(await env.isDir(cellar))) return { note: "", log, scanned: false, unresolved: unresolvedKegs, reported: reportedKegs, holders: stalePkgs };
  // A release check's keg among them: an lsof answer that is not lsof's is no scan.
  const strict = !!o.releaseRacks?.size || !!o.protectedRacks?.size;
  const scan: { clean?: boolean; dirty?: string } = o.scanOut ?? {};
  const maps = await lsofMaps(env, o.lsof, log, strict, scan);
  if (maps === undefined) {
    const note = `STALE-KEG CHECK FAILED: lsof unusable (${o.lsof})`;
    log.push(`  ${note}`);
    return { note, log, scanned: false, unresolved: unresolvedKegs, reported: reportedKegs, holders: stalePkgs };
  }
  const held = kegHolders(maps, cellar);
  const keptPkgs = new Set([...(o.keptRacks?.keys() ?? [])].map((r) => basename(r)));
  const { found: others, blind, optHolders } = await otherUsersStale(env, cellar, log, isKept, keptPkgs, o.leftAlonePkgs);
  for (const p of [...others.keys(), ...optHolders]) stalePkgs.add(p);
  const othersNote = others.size ? `STALE KEG: ${[...others].map(([p, pids]) => `${p}(another user's pid ${pids.join(" ")}${o.leftAlonePkgs?.has(p) ? `, ${ROOT_COPY_ADVICE}` : ""})`).join(" ")} still running from a deleted keg` : "";
  /** Another user's stale process leads the note: the stuck tail (" [ ... ]") stays last. */
  const fin = (r: StaleKegResult): StaleKegResult => (othersNote ? { ...r, note: r.note ? `${othersNote}; ${r.note}` : othersNote } : r);
  // A row from an earlier run clears only when this run saw everything: lsof answered completely and every keg a process
  // maps is still on disk (checked again here, just before the clear). A run that skipped, could not read or left alone
  // any holder keeps the lane as it was.
  const clearLane = async () => {
    if (o.dryRun || !scan.clean) return;
    for (const keg of new Set(held.map((h) => h.keg))) if (!(await env.isDir(keg))) return;
    o.trackStuck([]);
  };
  if (!held.length) {
    await clearLane();
    return fin({ note: "", log, unresolved: unresolvedKegs, reported: reportedKegs, holders: stalePkgs, ...(blind ? { blind } : {}) });
  }

  const stale: string[] = [];
  const handed: string[] = [];
  const unresolved: string[] = [];
  /** Handoff notes in order; an owner's carries its package, dropped once the re-scan finds the package gone. */
  const handoffNotes: { pkg?: string; text: string }[] = [];
  const addNote = (text: string, pkg?: string) => void (handoffNotes.some((n) => n.text === text) || handoffNotes.push({ pkg, text }));
  const deferredHanded = new Set<string>();
  // What each service's handoff said this run, and which services hold each stale package (its own keg, or a dependency keg a service maps): the stuck tail names them.
  const svcState = new Map<string, HeldState | undefined>();
  const heldByServices = new Map<string, Set<string>>();
  const heldBy = (pkg: string, svc: string) => void (heldByServices.get(pkg) ?? heldByServices.set(pkg, new Set()).get(pkg)!).add(svc);
  /** The service and state to name for a package: the worst of its services (quarantined, hold, failed, waiting); none when no service of it has a state. */
  const heldState = (pkg: string): { svc: string; state: HeldState } | undefined => {
    const rank: HeldState[] = ["quarantined", "hold", "failed", "waiting"];
    const all = [...(heldByServices.get(pkg) ?? [])].flatMap((svc) => (svcState.get(svc) ? [{ svc, state: svcState.get(svc)! }] : []));
    return all.sort((a, b) => rank.indexOf(a.state) - rank.indexOf(b.state))[0];
  };
  /** pid+package pairs left alone on purpose (this run, a user process): the re-scan does not count them. */
  const leftAlone = new Set<string>();
  const pair = (pid: string, pkg: string) => `${pid}\t${pkg}`;
  /**
   * One restart per launchd target per run. Its outcome (restarted, handed to the owner, left to
   * the owner, unresolved) is recorded for the package that made it, and again for every later
   * package on the same target, so each of them is accounted for the same way.
   */
  const restarted = new Map<string, Outcome>();
  /** Per package, per category, the targets (or pids) handled that way: every one is named in the note. */
  const marks = new Map<string, Map<Category, Set<string>>>();
  const mark = (pkg: string, c: Category, id: string) => {
    if (c === "orphans") misses++;
    let m = marks.get(pkg);
    if (!m) marks.set(pkg, (m = new Map()));
    let ids = m.get(c);
    if (!ids) m.set(c, (ids = new Set()));
    ids.add(id);
  };
  /** Jobs for the owner waiter, queued once after the walk. */
  const ownerQueue: QueuedOwner[] = [];
  /** Counts every unresolved entry and orphan as it is recorded (deduplicated or not): a holder that added one is unresolved. */
  let misses = 0;
  const add = (list: string[], v: string) => {
    if (list === unresolved) misses++;
    if (!list.includes(v)) list.push(v);
  };
  /** One ps field of a pid; "" when ps failed (a pid that ended, or no answer): an unread field is never taken as a value. */
  const ps = async (field: string, pid: string) => {
    const r = await env.exec(["ps", "-o", `${field}=`, "-p", pid]);
    return r.rc === 0 ? (r.out.split("\n")[0]?.trim() ?? "") : "";
  };
  /** pid, then its parents up to (not including) launchd; read-only, bounded, stops on a loop. */
  const ancestry = async (pid: string) => {
    const chain: string[] = [];
    for (let p = pid; isPid(p) && p !== "0" && p !== "1" && !chain.includes(p) && chain.length < 64; p = await ps("ppid", p)) chain.push(p);
    return chain;
  };
  let selfChain: Promise<string[]> | undefined;
  const isSelf = async (pid: string) => (await (selfChain ??= ancestry(String(env.selfPid ?? process.pid)))).includes(pid);
  // launchd's own answer, asked once per check and only when a holder needs a label. A query that
  // fails, times out or throws is a note; the plist name match then decides.
  const queries = new Map<string, Promise<string | undefined>>();
  const ask = (argv: string[], then = "falling back to the plist name") => {
    const key = argv.join(" ");
    let q = queries.get(key);
    if (!q) {
      q = (async () => {
        try {
          const r = await (env.query ?? env.exec)(argv);
          if (r.timedOut) log.push(`    ${key} timed out — ${then}`);
          else if (r.rc !== 0) log.push(`    ${key} failed (rc ${r.rc}) — ${then}`);
          else return r.out;
        } catch (e) {
          log.push(`    ${key} failed (${e instanceof Error ? e.message : String(e)}) — ${then}`);
        }
        return undefined;
      })();
      queries.set(key, q);
    }
    return q;
  };
  /**
   * The pid's job: system services first, then the user's gui domain (a label found there is truly
   * in gui/<uid>). More than one label for the pid is "ambiguous": nothing further is tried.
   */
  const launchdLabelOf = async (pid: string): Promise<{ label: string; system: boolean } | "ambiguous" | undefined> => {
    for (const system of [true, false]) {
      const argv = ["launchctl", "print", system ? "system" : `gui/${env.uid}`];
      const out = await ask(argv);
      if (out === undefined) continue;
      const labels = [...new Set(serviceLabels(out, pid))];
      if (labels.length === 1) return { label: labels[0]!, system };
      if (labels.length > 1) {
        log.push(`    ${argv.join(" ")}: pid ${pid} runs under ${labels.join(" ")} — not guessing`);
        return "ambiguous";
      }
    }
    return undefined;
  };
  // One answer per pid: the same pid is asked about by the deferred decision and by the restart, and an ambiguous one is logged once.
  const labelMemo = new Map<string, Awaited<ReturnType<typeof launchdLabelOf>>>();
  const launchdLabel = async (pid: string) => {
    if (!labelMemo.has(pid)) labelMemo.set(pid, await launchdLabelOf(pid));
    return labelMemo.get(pid);
  };
  /** The service whose entry LISTS this launchd label (`label`, exact), over all entries. */
  const deferredByListedLabel = (label: string): string | undefined => o.deferred.filter((d) => d !== "").find((d) => o.deferredLabels?.[d]?.includes(label));
  /**
   * The deferred service a launchd label is the job of: a label an entry lists first, then (unless a staleOwners entry names this exact label: that entry restarts it) a label that is a service name or
   * ends in ".<name>" (the config name is a package name and brew's labels end in it; a vendor label that ends the same way is taken for the service, which hands over instead of restarting: the safe side).
   */
  const deferredByLabel = (label: string): string | undefined => {
    const listed = deferredByListedLabel(label);
    if (listed !== undefined || o.staleOwners?.some((s) => s.match === label)) return listed;
    return o.deferred.filter((d) => d !== "").find((d) => labelIsServiceName(label, d));
  };
  const labeled = Object.values(o.deferredLabels ?? {}).some((l) => l.length > 0);
  /** The version `<prefix>/opt/<pkg>` points at now, read once per package; undefined when the link cannot be read (then every keg of the package counts as old: the safe side is the handoff). A read that times out or throws is such an answer, never a stop of the step. */
  const optVersions = new Map<string, string | undefined>();
  const inUse = async (pkg: string) => {
    if (!optVersions.has(pkg)) {
      let v: string | undefined;
      try {
        const r = await (env.query ?? env.exec)(["/usr/bin/readlink", `${dirname(cellar)}/opt/${pkg}`], { timeoutMs: 5000, soft: true });
        v = r.rc === 0 && !r.timedOut && r.out.trim() !== "" ? basename(r.out.trim()) : undefined;
      } catch {
        v = undefined;
      }
      optVersions.set(pkg, v);
    }
    return optVersions.get(pkg);
  };
  /** An old keg of a package: any keg but the one its opt link names now: deleted, kept, a release check's retired keg, or the previous one on disk in a later run with nothing to upgrade. */
  const oldKeg = async (keg: string, pkg: string) => isRetired(keg) || isKept(keg) || !(await env.isDir(keg)) || (await inUse(pkg)) !== basename(keg);
  /**
   * Which `deferred` service a pid belongs to, decided from everything known about the pid before any row acts (a service must never be kickstarted: its waiter restarts it at an idle
   * moment). What the process says it is comes before what it maps, in this order and nothing else: (a) its launchd label is LISTED by an entry (`label`): that entry, over everything; (b) its
   * label is a service name or ends in ".<name>" (not when a staleOwners entry names that exact label); (c) its process name contains a service name; (d) it maps an old keg of a deferred package
   * (any keg but the one its opt link names; an unreadable link counts every keg as old): that service, whichever row is met first and whatever other label it has (an unlisted label can be the
   * service itself); (e) its parent is one (a worker of the same job: no second handoff). A CURRENT keg alone never makes a pid the service.
   */
  const deferredMemo = new Map<string, string | undefined>();
  const deferredOf = async (pid: string, comm: string, depth = 0): Promise<string | undefined> => {
    if (deferredMemo.has(pid)) return deferredMemo.get(pid);
    deferredMemo.set(pid, undefined);
    const names = o.deferred.filter((d) => d !== "");
    if (!names.length) return undefined;
    let svc: string | undefined;
    const readableLabel = async () => {
      const ld = await launchdLabel(pid);
      return ld !== undefined && ld !== "ambiguous" ? ld.label : undefined;
    };
    const byName = () => names.find((d) => comm !== "" && comm.includes(d));
    const byOldKeg = async () => {
      for (const d of names) for (const q of held) if (q.pid === pid && q.pkg === d && (await oldKeg(q.keg, d))) return d;
      return undefined;
    };
    const byLabel = async () => {
      const l = await readableLabel();
      return l === undefined ? undefined : deferredByLabel(l);
    };
    if (labeled) {
      const l = await readableLabel();
      if (l !== undefined) svc = deferredByListedLabel(l);
    }
    // With ONE entry and no `label` the three ways name the same service, so their order cannot matter: the ones that need no launchctl query go first (a stale keg of the package is handed over before any query, as always).
    if (names.length === 1 && !labeled) svc = svc ?? byName() ?? (await byOldKeg()) ?? (await byLabel());
    else svc = svc ?? (await byLabel()) ?? byName() ?? (await byOldKeg());
    if (svc === undefined && depth < 8) {
      const parent = (await ps("ppid", pid)).trim();
      if (isPid(parent) && parent !== "0" && parent !== "1" && held.some((q) => q.pid === parent)) svc = await deferredOf(parent, basename(await ps("comm", parent)), depth + 1);
    }
    deferredMemo.set(pid, svc);
    return svc;
  };
  /** Whether a launchd services query (system or the user's gui domain) failed this check, or printed no services block. */
  const launchdUnread = async () => {
    for (const d of ["system", `gui/${env.uid}`]) {
      const out = await ask(["launchctl", "print", d]);
      if (out === undefined || !out.split("\n").some((l) => l.trim() === "services = {")) return true;
    }
    return false;
  };
  /**
   * The plist-name candidates of a package: a label that is the package or process name, or ends in
   * "." and it (sh.brew.<pkg>, homebrew.mxcl.<pkg>). Never a name that merely contains it: that
   * could be an unrelated service.
   */
  const byName = async (pkg: string, comm: string) => {
    const names = [pkg, comm].filter(Boolean);
    const candidates: string[] = [];
    for (const dir of ["/Library/LaunchDaemons", `${env.home}/Library/LaunchAgents`]) {
      for (const f of await env.listDir(dir)) {
        const label = basename(f, ".plist");
        if (f.endsWith(".plist") && names.some((n) => label === n || label.endsWith(`.${n}`))) candidates.push(`${dir}/${f}`);
      }
    }
    return candidates;
  };
  /**
   * Why a label found by its plist name is not proven to own this pid ("" when it is): launchd must
   * run exactly this pid under it, and the pid's executable (its first txt map) must be a file of the keg.
   */
  const unproven = async (label: string, target: string, pid: string, keg: string) => {
    const shown = await ask(["launchctl", "print", target]);
    if (shown === undefined || parsePrint(shown).pid !== pid) return `launchd does not run pid ${pid} under it`;
    const exe = exePath(maps, pid);
    if (!exe?.startsWith(`${keg}/`)) return `pid ${pid} runs ${exe ?? "an unknown executable"}, not a file of ${basename(keg)}`;
    return "";
  };
  /** The restart of one label; the restart helper (it takes a package) only for a name-matched label. */
  const restart = async (pkg: string, label: string, system: boolean, helper: boolean, pid: string, keg: string) => {
    // A deferred service's own job is never kickstarted, whatever route found it (the service list may have been unreadable when deferredOf asked): handed to its waiter.
    const dsvc = deferredByLabel(label);
    if (dsvc !== undefined) {
      add(handed, pkg);
      log.push(`    ${label} is the job of deferred service ${dsvc} — handed to its waiter, never restarted here`);
      if (deferredHanded.has(dsvc)) log.push("    already handed to the waiter this run");
      else {
        const n = await o.handoff(keg, dsvc);
        if (n) addNote(typeof n === "string" ? n : n.note);
        deferredHanded.add(dsvc);
        svcState.set(dsvc, typeof n === "string" ? undefined : n?.state);
      }
      heldBy(pkg, dsvc);
      return;
    }
    const target = system ? `system/${label}` : `gui/${env.uid}/${label}`;
    const done = restarted.get(target);
    if (done) {
      // Every keg the target maps keeps its association: a release check's keg needs the owner
      // queued for it (restarted inline), whatever the first keg on this target made of it.
      const own = await retiredOwner(pkg, label, target, helper, pid, keg);
      if (own) {
        own.record(pkg);
        return;
      }
      log.push(`    ${target} already ${done.said} this run`);
      done.record(pkg);
      return;
    }
    const out = await restartOnce(pkg, label, target, system, helper, pid, keg);
    restarted.set(target, out);
    out.record(pkg);
  };
  const ownerHanded = (by: string, label: string): Outcome => ({
    said: `handed to ${by}`,
    record: (p) => {
      addNote(`STALE KEG: ${p} handed to ${by} (${label})`, p);
      add(handed, p);
    },
  });
  const nothing = (said: string): Outcome => ({ said, record: () => {} });
  // Called only after a restart that answered 0 (a dry run and a failed restart never reach it). The target is recorded for the run unless that restart is not the last one the service
  // needs: a package whose helper restart is detached still has its delayed restart to come, and the helper restarts the package's own service, so any other label it was reached by is
  // not known to have been restarted. When in doubt it is not recorded: one restart too many is acceptable, one too few is not.
  const restartedOutcome = (target: string, pkg: string, label: string, pid: string, viaHelper: boolean): Outcome => {
    const short = pkg.split("/").at(-1)!;
    // Decided by the service, not only by the package of the keg the process was met on (a process that maps a library's old keg first): the target the restart step scheduled this run,
    // a label that is the own service of any detached package (a delayed restart an earlier run scheduled), and the package itself.
    const detached =
      o.deferredTargets?.has(target) === true ||
      (o.restartHelper?.detached ?? []).some((d) => {
        const n = d.split("/").at(-1)!;
        return n === short || label === `sh.brew.${n}` || label === `homebrew.mxcl.${n}`;
      });
    const ownService = label === `sh.brew.${short}` || label === `homebrew.mxcl.${short}`;
    if (!detached && (!viaHelper || ownService)) {
      o.restartedTargets?.add(target);
      if (/^\d+$/.test(pid)) o.restartedPids?.set(target, pid);
    }
    return { said: "restarted", record: (p) => mark(p, "restarted", target) };
  };
  /**
   * A target already handled this run, met again on a keg a release check keeps: its owner is queued
   * for this keg too (once per target and keg). Undefined when the label is no owner or the keg is not one.
   */
  const retiredOwner = async (pkg: string, label: string, target: string, helper: boolean, pid: string, keg: string): Promise<Outcome | undefined> => {
    if (!isRetired(keg) || !matchOwner(o.staleOwners, label)) return undefined;
    if (ownerQueue.some((q) => q.target === target && q.keg === keg)) return undefined;
    return queueOwner(pkg, label, target, helper, pid, keg);
  };
  /** An owner restarted at an idle moment: queued for the waiter (a release check's, inline); undefined when the label is no owner. */
  const queueOwner = async (pkg: string, label: string, target: string, helper: boolean, pid: string, keg: string): Promise<Outcome | undefined> => {
    const owner = matchOwner(o.staleOwners, label);
    if (owner) {
      // A release check's owner (on a retired keg) is restarted inline whatever an earlier run's restart did.
      if (o.ownerFailed?.has(label) && !isRetired(keg)) {
        log.push(`    ${pkg}: ${label} restart FAILED earlier — not retried`);
        return { said: "failed earlier", record: (p) => mark(p, "failed", target) };
      }
      // A label found by the plist name (helper) is not proven to own this pid: queue it only when
      // launchd shows the label running exactly this pid, else it may be an unrelated service.
      if (helper) {
        const shown = await ask(["launchctl", "print", target]);
        if (shown === undefined || parsePrint(shown).pid !== pid) {
          log.push(`    ${label} matched by plist name, but launchd does not run pid ${pid} under it — reported as an orphan`);
          return { said: "reported as an orphan", record: (p) => mark(p, "orphans", pid) };
        }
      }
      if (o.dryRun) {
        log.push(`    dry-run: would queue ${target} for an idle restart`);
        return nothing("said it would queue");
      }
      ownerQueue.push({ label, target, pid, keg, ...(owner.probe ? { probe: owner.probe } : {}), ...(owner.health ? { health: owner.health } : {}),
        ...(owner.restart ? { restart: owner.restart } : {}), ...(owner.healthWithinSec ? { healthWithinSec: owner.healthWithinSec } : {}) });
      log.push(`    ${pkg}: ${label} queued for an idle restart`);
      const c: Category = o.ownerBusy?.has(label) ? "busy" : "waiting";
      return { said: "queued for an idle restart", record: (p) => mark(p, c, target) };
    }
    return undefined;
  };
  /** Per command job (one per matched pid): how it is accounted for this run, for a later keg the same pid holds. */
  const commandQueued = new Map<string, Outcome>();
  /**
   * An orphan (ppid 1, no launchd label or proven plist) whose command line a staleOwners `command` glob matches: queued for
   * the owner waiter, which waits for idle on its pid and runs the entry's restart argv. One job per pid: each instance is
   * health-checked on its own, and one already off the deleted keg is never restarted again. Only a pid that runs as this
   * run's user and whose executable is a file of the deleted keg is queued: a command line is the process's own to set
   * (exec -a), so it alone never runs the argv. False when no entry matches or a check fails (reported as an orphan).
   */
  const queueOrphan = async (h: Holder, cmd: string): Promise<boolean> => {
    const owner = matchCommand(o.staleOwners, cmd);
    if (owner?.command === undefined || !Array.isArray(owner.restart)) return false;
    const glob = owner.command;
    const target = `command/${h.pid}/${glob}`;
    const earlier = commandQueued.get(target);
    if (earlier) {
      log.push(`    pid ${h.pid} matches staleOwners command ${glob}: its job was already ${earlier.said} this run`);
      earlier.record(h.pkg);
      return true;
    }
    const uid = await ps("uid", h.pid);
    if (uid !== String(env.uid)) {
      log.push(`    pid ${h.pid} matches staleOwners command ${glob}, but runs as uid ${uid || "?"}, not this run's uid ${env.uid} — not queued`);
      return false;
    }
    // Its executable a file of a deleted keg (this holder's, or the keg of the package it runs, when this one is a library it maps).
    const exe = exePath(maps, h.pid);
    const parts = cellar && exe?.startsWith(`${cellar}/`) ? exe.slice(cellar.length + 1).split("/") : [];
    const kegOfExe = parts.length >= 3 && parts.every((x) => x !== "" && x !== "." && x !== "..") ? `${cellar}/${parts[0]}/${parts[1]}` : undefined;
    if (!kegOfExe || (kegOfExe !== h.keg && !isRetired(kegOfExe) && !isKept(kegOfExe) && (await env.isDir(kegOfExe)))) {
      log.push(`    pid ${h.pid} matches staleOwners command ${glob}, but its executable ${exe ?? "?"} is not a file of a deleted keg — not queued`);
      return false;
    }
    let out: Outcome;
    if (o.ownerFailed?.has(glob)) {
      log.push(`    ${h.pkg}: staleOwners command ${glob} restart FAILED earlier — not retried`);
      out = { said: "failed earlier", record: (p) => mark(p, "failed", target) };
    } else if (o.dryRun) {
      log.push(`    dry-run: would queue pid ${h.pid} (staleOwners command ${glob}) for an idle restart`);
      out = nothing("said it would queue");
    } else {
      ownerQueue.push({ label: glob, target, command: glob, pid: h.pid, keg: h.keg, restart: owner.restart, ...(owner.probe ? { probe: owner.probe } : {}),
        ...(owner.health ? { health: owner.health } : {}), ...(owner.healthWithinSec ? { healthWithinSec: owner.healthWithinSec } : {}) });
      log.push(`    ${h.pkg}: pid ${h.pid} matches staleOwners command ${glob} — queued for an idle restart`);
      const c: Category = o.ownerBusy?.has(glob) ? "busy" : "waiting";
      out = { said: "queued for an idle restart", record: (p) => mark(p, c, target) };
    }
    commandQueued.set(target, out);
    out.record(h.pkg);
    return true;
  };
  /** Makes the restart; returns how a package on this target is accounted for. */
  /** Whether this pid runs Tailscale: the keg it was met on, or any file it maps (its executable included), is in the tailscale rack. An incomplete scan counts as yes (fail closed). */
  const runsTailscale = (pid: string, keg: string) =>
    inTailscaleRack(cellar, keg) || !scan.clean || maps.split("\n").some((line) => { const f = line.trim().split(/\s+/); return f[1] === pid && inTailscaleRack(cellar, f.at(-1) ?? ""); });
  const restartOnce = async (pkg: string, label: string, target: string, system: boolean, helper: boolean, pid: string, keg: string): Promise<Outcome> => {
    // A helper from step 2 still running as root: no second helper, kickstart or owner restart races it.
    // Held by the daemon's own package (and the package its brew service label names, below) when its executable is a keg file in the cellar: a dependency keg sorting before the helper's keg must not
    // restart the label under it, and a helper of a package the daemon only maps as a library holds nothing of it. An executable that cannot be placed
    // there (a link path, no row) may belong to any package the pid maps: each of them holds it (when unsure, hold).
    const exe = exePath(maps, pid);
    const own = exe?.startsWith(`${cellar}/`) ? exe.slice(cellar.length + 1).split("/")[0] : undefined;
    const owner = own ? [own] : [...new Set([pkg, ...held.filter((q) => q.pid === pid).map((q) => q.pkg)])];
    // An interpreter or launcher daemon (node, bun, python@3.12) runs a package's service whose helper is recorded under that package: the label of a
    // brew service names it (`homebrew.mxcl.foo`, `sh.brew.foo`), so that package holds the label too.
    const named = label.replace(/^(?:sh\.brew|homebrew\.mxcl)\./, "").split("/").at(-1)!;
    if (!owner.includes(named)) owner.push(named);
    // A custom label names no package: launchd's own answer for it (its program and arguments) names the packages whose files it runs, and each of them holds the label too.
    // A file is a keg file (`<cellar>/<pkg>/...`) or a link into one (`<prefix>/opt/<pkg>/...`), alone or after an `=` (`--script=<path>`). Asked only while a restart helper is running:
    // with none, nothing can hold the label. An answer that cannot be read leaves the packages unknown: any running helper holds (when unsure, hold).
    let unsure = false;
    if (cellar && o.helperRunning?.size && named === label.split("/").at(-1)) {
      const shown = await ask(["launchctl", "print", target], "the packages it runs are unknown, a running helper holds it");
      if (shown === undefined) unsure = true;
      else {
        const opt = `${dirname(cellar)}/opt/`;
        for (const a of parsePrintCommand(shown)) {
          for (const path of [a, a.slice(a.indexOf("=") + 1)]) {
            const rest = path.startsWith(`${cellar}/`) ? path.slice(cellar.length + 1) : path.startsWith(opt) ? path.slice(opt.length) : undefined;
            const q = rest?.split("/")[0];
            if (q && !owner.includes(q)) owner.push(q);
          }
        }
      }
    }
    let running: number | undefined;
    let heldBy = pkg;
    for (const p of owner) {
      // Rechecked: a helper that has exited since step 2 no longer blocks the restart. A versioned and an unversioned name of one service hold each other.
      const live = liveHelperFor(o.helperRunning, p);
      if (live) {
        running = live.pid;
        heldBy = live.key;
        break;
      }
    }
    if (running === undefined && unsure) {
      for (const [key, pid] of o.helperRunning ?? []) {
        if (groupAlive(pid)) { running = pid; heldBy = key; break; }
      }
    }
    if (running !== undefined) {
      log.push(`    ${heldBy}: its restart helper (pid ${running}) is still running from the restart step — ${target} is not restarted again; once \`ps -g ${running}\` shows it gone, check ${target}`);
      return { said: "restart helper still running", record: (p) => add(unresolved, `${p}(restart helper pid ${running} still running)`) };
    }
    // An owner restarted at an idle moment: queued for the waiter, before any other policy.
    const owned = await queueOwner(pkg, label, target, helper, pid, keg);
    if (owned) return owned;
    const policy = Object.hasOwn(o.labelRestart ?? {}, label) ? o.labelRestart![label] : undefined;
    if (policy === "skip") {
      log.push(o.dryRun ? `    dry-run: would leave ${target} to its owner` : `    ${pkg}: ${label} restart left to its owner`);
      return { said: "left to its owner", record: (p) => mark(p, "left", target) };
    }
    if (policy === undefined && o.staleKegUnlisted === "report") {
      log.push(o.dryRun ? `    dry-run: would report ${target} only (not on the restart list)` : `    ${pkg}: ${label} not on the restart list — reported only`);
      return { said: "reported only", record: (p) => mark(p, "reported", target) };
    }
    // The busy gate, right before anything below restarts the job now (an owner command, the helper, a kickstart), keyed by what is restarted (its label, or
    // anything its pid maps in the tailscale rack) whatever package this holder was met under. An owner queued above is not restarted here: its restart asks.
    if (!o.dryRun) {
      const why = await restartGate(env.exec, o.busyGate, label, () => runsTailscale(pid, keg));
      if (why) {
        log.push(`    ${pkg}: host busy (${why}) — ${target} not restarted, left to its release check's owner restart`);
        return { said: "held busy", record: (p) => mark(p, "busy", target) };
      }
    }
    if (policy !== undefined && policy !== "kickstart") {
      const by = basename(policy[0] ?? "");
      // Step 2 already handed this label to its owner this run: never a second spawn.
      const earlier = o.ownerHanded?.get(label);
      if (earlier !== undefined) {
        log.push(`    ${label} was handed to ${earlier} by the restart step this run`);
        return ownerHanded(earlier, label);
      }
      if (o.dryRun) {
        log.push(`    dry-run: would hand ${label} to ${by}`);
        return nothing(`said it would hand to ${by}`);
      }
      if (isStopping()) {
        log.push(`    ${label} not handed to ${by}: oupdate is stopping`);
        return { said: `not handed to ${by}`, record: (p) => addNote(`STALE KEG: ${p} not handed to ${by} (${label}): oupdate is stopping`) };
      }
      try {
        if (!env.spawnDetached || !o.detachedLog) throw new Error("no detached spawn here");
        // Not waited for: the next run's stale-keg check shows whether it worked. Until a run finds
        // the package gone, its note keeps the word a status reader counts.
        await env.spawnDetached([...policy, label], o.detachedLog);
        log.push(`    handed ${label} to ${by}`);
        return ownerHanded(by, label);
      } catch (e) {
        log.push(`    ${label} could not be handed to ${by} (${e instanceof Error ? e.message : String(e)})`);
        return { said: `failed to hand to ${by}`, record: (p) => add(unresolved, `${p}(${label} handoff to ${by} failed)`) };
      }
    }
    if (system) {
      let kicked = false;
      let helperRunning = false;
      let helperPid = 0;
      let helperTried = false;
      let viaHelper = false;
      if (o.dryRun) {
        log.push(`    dry-run: would kickstart ${target}`);
        kicked = true;
      } else {
        if (helper && o.restartHelper?.packages.includes(pkg) && (await env.exists(o.restartHelper.path))) {
          helperTried = true;
          const argv = ["sudo", "-n", o.restartHelper.path, pkg];
          const hr = await (env.restartExec ?? env.exec)(argv, { ...(o.restartHelper.timeoutSec !== undefined ? { timeoutMs: o.restartHelper.timeoutSec * 1000 } : {}), ...LOG_ONLY });
          if (hr.timedOut || hr.truncated) log.push(helperTimeoutLine(argv, o.restartHelper.timeoutSec));
          if (hr.rc === 0 && !hr.timedOut && !hr.truncated) {
            log.push(`    restarted ${target} (via ${basename(o.restartHelper.path)})`);
            kicked = true;
            viaHelper = true;
          } else {
            // A helper under sudo runs as root: oupdate cannot kill it. While it runs, no second restart (kickstart) races it.
            const alive = await stillRunningAfterTimeout(hr, env.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))));
            if (alive !== undefined) {
              helperRunning = true;
              helperPid = alive;
              // Recorded for the rest of the run: a release check and the owner waiter's start see it too.
              o.helperRunning?.set(pkg, alive);
              log.push(`    ${basename(o.restartHelper.path)} still running after its time bound (pid ${alive}) — oupdate cannot signal a root process, so ${target} is not restarted again; once \`ps -g ${alive}\` shows it gone, check ${target}`);
            }
          }
        }
        // The helper ran and failed: the busy gate is asked again right before the fallback kickstart (the helper took time).
        if (!kicked && !helperRunning && helperTried) {
          const why = await restartGate(env.exec, o.busyGate, label, () => runsTailscale(pid, keg));
          if (why) {
            log.push(`    ${pkg}: host busy (${why}) — ${target} not restarted after the failed helper, left to its release check's owner restart`);
            return { said: "held busy", record: (p) => mark(p, "busy", target) };
          }
        }
        if (!kicked && !helperRunning && (await env.exec(["sudo", "-n", "launchctl", "kickstart", "-k", target])).rc === 0) {
          log.push(`    restarted ${target}`);
          kicked = true;
        }
      }
      if (kicked) return o.dryRun ? nothing("said it would kickstart") : restartedOutcome(target, pkg, label, pid, viaHelper);
      // The manual line, and the config that restarts it unattended from the next run: a staleOwners argv through the host's root helper.
      if (!helperRunning) log.push(`    cannot restart unattended — run: sudo launchctl kickstart -k ${target}`, `    to restart it unattended: an apply.staleOwners entry {"match": "${label}", "restart": ["/usr/bin/sudo", "-n", "<root restart helper>", ...]} (a helper sudo lets this user run without a password)`);
      return { said: "failed to restart", record: (p) => add(unresolved, helperRunning ? `${p}(restart helper pid ${helperPid} still running)` : `${p}(${target})`) };
    }
    if (o.dryRun) {
      log.push(`    dry-run: would kickstart ${target}`);
      return nothing("said it would kickstart");
    }
    if ((await env.exec(["launchctl", "kickstart", "-k", target])).rc === 0) {
      log.push(`    restarted ${target}`);
      return restartedOutcome(target, pkg, label, pid, false);
    }
    log.push(`    cannot restart — run: launchctl kickstart -k ${target}`);
    return { said: "failed to restart", record: (p) => add(unresolved, `${p}(gui/${label})`) };
  };

  // The plist-name fallback and its operator notes are once per package; launchd lookups per pid.
  const nameDone = new Set<string>();
  /** One stale holder handled; returns early once it is accounted for. */
  const handle = async (h: Holder) => {
    const retired = isRetired(h.keg);
    if (!retired && !isKept(h.keg) && (await env.isDir(h.keg))) return; // keg still on disk: not stale
    stalePkgs.add(h.pkg);
    if (protectedPids.has(h.pid) || unreadProtected) {
      log.push(`  STALE KEG: ${h.pkg} — pid ${h.pid} still running from ${basename(h.keg)}`, unreadProtected && !protectedPids.has(h.pid) ? `    lsof's answer was incomplete (${scan.dirty ?? "unclean"}) and a record changed this run — pid ${h.pid} is reported, never restarted here` : `    pid ${h.pid} also maps a keg of a record that changed this run — reported, never restarted here`);
      add(stale, h.pkg);
      mark(h.pkg, "reported", h.pid);
      reportedKegs.add(h.keg);
      return;
    }
    const comm = basename(await ps("comm", h.pid));
    const cmd = await ps("command", h.pid);
    const staleLine = `  STALE KEG: ${h.pkg} — pid ${h.pid} (${cmd || "?"}) still running from ${basename(h.keg)}, ${retired ? "a keg a release check retires (its owners must leave it)" : isKept(h.keg) ? "the old keg kept because its restart was not made cleanly (restart it)" : "which no longer exists"}`;
    if (o.leavePkgs?.has(h.pkg)) {
      log.push(staleLine, `    ${h.pkg}: upgraded with no release check (its owner is not loaded) — pid ${h.pid} is reported, never restarted here`);
      add(stale, h.pkg);
      mark(h.pkg, "orphans", h.pid);
      add(unresolved, `${h.pkg}(upgraded unchecked, not restarted)`);
      return;
    }
    if (o.leftAlonePkgs?.has(h.pkg)) {
      log.push(staleLine, `    ${h.pkg}: this host runs its daemon from a root copy (apply.tailscaleRootCopy) — pid ${h.pid} is reported, never restarted or queued here`);
      add(stale, h.pkg);
      mark(h.pkg, "rootcopy", h.pid);
      reportedKegs.add(h.keg);
      return;
    }
    if (o.lockedPkgs?.has(h.pkg)) {
      log.push(staleLine, `    ${h.pkg}: its release check belongs to another run of this host (the sweep lock) — pid ${h.pid} is reported, never restarted here`);
      add(stale, h.pkg);
      mark(h.pkg, "reported", h.pid);
      reportedKegs.add(h.keg);
      return;
    }
    if (await isSelf(h.pid)) {
      // Restarting it would stop this run part-way; the next run starts on the new keg.
      log.push(staleLine, `    ${h.pkg}: pid ${h.pid} is this oupdate run — restarts with its next run`);
      leftAlone.add(pair(h.pid, h.pkg));
      return;
    }
    // A deferred service goes to its handoff whichever stale keg pins it: its own, or a dependency keg it maps, and whichever row of the pid is met first (deferredOf looks at the
    // whole pid). The handoff is told which service matched. One handoff per service per run, its workers included; a process of another job on the same dependency keg is handled below.
    // The order is deferredOf's: a listed label, then the label's name or suffix, then the process name, then an old keg of a deferred package, then the parent.
    const svc = await deferredOf(h.pid, comm);
    if (svc !== undefined) {
      add(stale, h.pkg);
      add(handed, h.pkg);
      log.push(staleLine);
      if (deferredHanded.has(svc)) log.push("    already handed to the waiter this run");
      else {
        const n = await o.handoff(h.keg, svc);
        if (n) addNote(typeof n === "string" ? n : n.note);
        deferredHanded.add(svc);
        svcState.set(svc, typeof n === "string" ? undefined : n?.state);
      }
      heldBy(h.pkg, svc);
      return;
    }
    // Entries have labels but launchd's lists could not be read: a pid that maps any keg of a deferred package may be the service under a label no one could ask for, so it is reported, never restarted.
    // Per pid: only a pid whose OWN label could not be found because a list could not be read, and that launchd started (a client in a terminal is left alone as before). A job whose label was read is restarted as usual.
    if (labeled && held.some((q) => q.pid === h.pid && o.deferred.includes(q.pkg)) && (await launchdLabel(h.pid)) === undefined && (await ps("ppid", h.pid)).trim() === "1" && (await launchdUnread())) {
      log.push(staleLine, `    launchd's services could not be read, so pid ${h.pid}'s label is unknown, and a deferred service has a label (apply.deferred[].label): pid ${h.pid} maps a keg of a deferred package, so it is reported, never restarted here`);
      add(stale, h.pkg);
      mark(h.pkg, "unreadlists", h.pid);
      reportedKegs.add(h.keg);
      return;
    }
    const ppid = (await ps("ppid", h.pid)).trim();
    log.push(staleLine);
    // An unread parent is no answer (the process may be its owner's child): unresolved, never left alone.
    // A holder on a keg that is not a release check's may simply have exited since the scan. It counts as gone only when ps
    // itself says so (exit 1, nothing printed on either stream); a timeout, a spawn failure or any other answer is no answer: unresolved below.
    if (!isPid(ppid) && !retired) {
      const c = await env.exec(["ps", "-o", "comm=", "-p", h.pid]);
      if (c.rc === 1 && !c.timedOut && c.out.trim() === "" && c.err.trim() === "") {
        log.push(`    pid ${h.pid} ended before its parent was read`);
        return;
      }
    }
    if (!isPid(ppid)) {
      log.push(`    parent of pid ${h.pid} could not be read — not resolved`);
      add(stale, h.pkg);
      add(unresolved, `${h.pkg}(parent unreadable)`);
      return;
    }

    // A job's main pid has launchd as its parent: only then can its pid name the job (any other
    // match would be pid reuse).
    if (ppid === "1") {
      const ld = await launchdLabel(h.pid);
      if (ld === "ambiguous") {
        add(stale, h.pkg);
        add(unresolved, `${h.pkg}(ambiguous label)`);
        return;
      }
      if (ld) {
        log.push(`    label ${ld.label} (from launchctl, pid ${h.pid})`);
        add(stale, h.pkg);
        await restart(h.pkg, ld.label, ld.system, false, h.pid, h.keg);
        return;
      }
      // No launchd job of its own: a job runner's detached job (live work, it ends on its own)
      // is named, never restarted, not by a plist name either.
      const job = runnerJob(cmd, o.jobRunners ?? []);
      if (job !== undefined) {
        log.push(`    runner job ${job} (pid ${h.pid}) — not restarted, it ends on its own`);
        add(stale, h.pkg);
        mark(h.pkg, "jobs", `${job} (pid ${h.pid})`);
        return;
      }
    }

    if (ppid !== "1") {
      // A process launchd did not start (a shell's bun, say) is never restarted, not by a plist
      // name either: that would bounce an unrelated job. It resolves itself. A launchd job among
      // its parents is named for a look, never restarted through the chain (it may be a terminal
      // or ssh session).
      // Only a DIRECT child of a job's own pid counts (the wrapper case: a plist runs a shell that
      // runs the binary). A deeper chain (a shell in a session under some daemon) is logged only.
      let parent: { label: string; system: boolean } | undefined;
      for (const a of (await ancestry(ppid)).slice(0, 16)) {
        if (await isSelf(a)) break;
        const ld = await launchdLabel(a);
        if (ld === "ambiguous") break;
        if (ld) {
          if (a === ppid) {
            log.push(`    child of ${ld.label} (pid ${a}) — needs a look`);
            parent = ld;
          } else log.push(`    child of ${ld.label} via pid ${a} — not counted`);
          break;
        }
      }
      // On a release check's keg, launchd unread is no answer (the parent may be its owner's job):
      // unresolved, never left alone.
      if (parent === undefined && retired && (await launchdUnread())) {
        log.push(`    launchd's services could not be read for pid ${h.pid}'s parents — not resolved`);
        add(stale, h.pkg);
        add(unresolved, `${h.pkg}(launchd unreadable)`);
        return;
      }
      if (parent === undefined) {
        leftAlone.add(pair(h.pid, h.pkg)); // an interactive process, or deeper under a job
        return;
      }
      add(stale, h.pkg);
      // The job's restart this run (step 2's owner handoff, or this step's own outcome) covers its child.
      const target = parent.system ? `system/${parent.label}` : `gui/${env.uid}/${parent.label}`;
      const byOwner = o.ownerHanded?.get(parent.label);
      const done = byOwner !== undefined ? ownerHanded(byOwner, parent.label) : restarted.get(target);
      // Its job handled for another keg: a release check's keg still needs the job queued for it.
      const own = done && byOwner === undefined ? await retiredOwner(h.pkg, parent.label, target, false, ppid, h.keg) : undefined;
      if (own) {
        log.push(`    its job ${target} is queued for this keg too`);
        own.record(h.pkg);
        return;
      }
      if (done) {
        log.push(`    its job ${target} was already ${done.said} this run`);
        done.record(h.pkg);
        return;
      }
      // Never restarted through the chain: named, noticed and counted toward stuck.
      add(unresolved, `${h.pkg}(child of ${parent.label})`);
      return;
    }
    const candidates = await byName(h.pkg, comm);
    add(stale, h.pkg);
    if (candidates.length === 0) {
      // An orphan: no job, no plist. Queued when a staleOwners command glob matches it, else named with its pid, never restarted.
      if (await queueOrphan(h, cmd)) return;
      mark(h.pkg, "orphans", h.pid);
      if (nameDone.has(h.pkg)) return;
      nameDone.add(h.pkg);
      log.push("    launchd-owned (ppid 1) but no matching plist — label needs a look", ORPHAN_CLEAR);
      add(unresolved, `${h.pkg}(no label found)`);
      return;
    }
    if (nameDone.has(h.pkg)) {
      log.push("    already handled by the plist name this run");
      return;
    }
    nameDone.add(h.pkg);
    if (candidates.length > 1) {
      log.push(`    ambiguous — ${candidates.map((p) => basename(p)).join(" ")} all match; not guessing`);
      add(unresolved, `${h.pkg}(ambiguous label)`);
      return;
    }
    const plist = candidates[0]!;
    const label = basename(plist, ".plist");
    const system = plist.startsWith("/Library/LaunchDaemons/");
    const why = await unproven(label, system ? `system/${label}` : `gui/${env.uid}/${label}`, h.pid, h.keg);
    if (why) {
      if (await queueOrphan(h, cmd)) return;
      log.push(`    ${label} matched by plist name, but ${why} — reported as an orphan`, ORPHAN_CLEAR);
      mark(h.pkg, "orphans", h.pid);
      return;
    }
    log.push(`    label ${label} (from the plist name)`);
    await restart(h.pkg, label, system, true, h.pid, h.keg);
  };
  // Every process that maps a keg of a latched rack, found before any row is handled.
  // An incomplete lsof answer may miss the row that ties a pid to a latched rack: with one latched, no holder is acted on.
  const unreadProtected = !!o.protectedRacks?.size && !scan.clean;
  const protectedPids = new Set(o.protectedRacks?.size ? held.filter((h) => o.protectedRacks!.has(dirname(h.keg))).map((h) => h.pid) : []);
  for (const h of held) {
    const before = misses;
    await handle(h);
    if (misses > before) unresolvedKegs.add(h.keg);
  }

  if (ownerQueue.length && !o.dryRun) {
    let n: string;
    try {
      if (!o.queueOwners) {
        n = `owner restart waiter FAILED: not wired here, ${ownerQueue.map((q) => q.label).join(" ")} not queued`;
        for (const q of ownerQueue) unresolvedKegs.add(q.keg);
      } else n = await o.queueOwners(ownerQueue);
    } catch (e) {
      n = `owner restart waiter FAILED (${e instanceof Error ? e.message : String(e)})`;
      // Not known to be queued: no owner of these kegs is known to restart.
      for (const q of ownerQueue) unresolvedKegs.add(q.keg);
    }
    if (n) addNote(n);
  }

  if (!stale.length) {
    await clearLane();
    return fin({ note: "", log, unresolved: unresolvedKegs, reported: reportedKegs, holders: stalePkgs, ...(blind ? { blind } : {}) });
  }
  const handoffNote = handoffNotes.map((n) => n.text).join("; ");
  if (o.dryRun) return fin({ note: handoffNote, log, unresolved: unresolvedKegs, reported: reportedKegs, holders: stalePkgs, ...(blind ? { blind } : {}) });

  // Verify rather than assume: a kickstart of the wrong label is a silent no-op.
  const again = await lsofMaps(env, o.lsof, log, strict);
  if (again === undefined) {
    const failed = `STALE-KEG CHECK FAILED: lsof unusable on re-scan (${o.lsof})`;
    log.push(`  ${failed}`);
    // The handoff already happened: it stays in the note.
    return fin({ note: handoffNote ? `${failed}; ${handoffNote}` : failed, log, unresolved: unresolvedKegs, reported: reportedKegs, holders: stalePkgs, ...(blind ? { blind } : {}) });
  }
  const still: string[] = [];
  /** The re-scan's pids per stale package: who still maps the keg after the restarts (the note item's service form reads it, OUP-718 review). */
  const stillHolders = new Map<string, string[]>();
  for (const h of kegHolders(again, cellar)) {
    if (leftAlone.has(pair(h.pid, h.pkg)) || (!isRetired(h.keg) && !isKept(h.keg) && (await env.isDir(h.keg)))) continue;
    // A service that forked a fresh worker between the scans was never asked at the first pass: ask it here too, so the note item's service form reads a decision, not a miss (OUP-925).
    if (!deferredMemo.has(h.pid)) await deferredOf(h.pid, basename(await ps("comm", h.pid)));
    stillHolders.set(h.pkg, [...(stillHolders.get(h.pkg) ?? []), h.pid]);
    if (stale.includes(h.pkg)) add(still, h.pkg);
  }
  // A handed-off package is expected to still be stale (its handoff owns it), so it is not an
  // alarm, unless another process on it was unresolved, left to its owner or reported only. It still
  // counts toward stuck.
  const unhanded = still.filter((p) => !handed.includes(p) || marks.has(p) || unresolved.some((u) => u.startsWith(`${p}(`)));
  const resolved = stale.filter((p) => !still.includes(p));
  const stuck = o.trackStuck(still);
  let note = "";
  if (unhanded.length) {
    // Every outcome of the package, counted: none masks another. No ";" inside, the summary parser splits there.
    // A deferred service still holds it: the item says that too, beside its outcomes (OUP-718) — but the form is a claim the run must have earned: no outcome of the package may be unresolved
    // (a failed kickstart leaves no mark, only an unresolved entry — that job's pid still holds the keg, an operator is needed), and every pid the re-scan still finds on the keg must be the
    // service's own (a kickstart that answered 0 can be a silent no-op; that is why the step re-scans). A pid the launchd lookups never decided counts as not the service's. Else the item stays bare.
    const heldPart = (p: string): string => {
      const held = heldState(p);
      if (!held || unresolved.some((u) => u.startsWith(`${p}(`))) return "";
      return (stillHolders.get(p) ?? []).every((pid) => deferredMemo.get(pid) !== undefined) ? `${held.svc} ${HELD_STATE_WORDS[held.state]}` : "";
    };
    const named = unhanded.map((p) => {
      const item = staleItem(p, marks.get(p));
      const part = heldPart(p);
      return part === "" ? item : item.includes("(") ? `${item.slice(0, -1)}, ${part})` : `${item}(${part})`;
    });
    note = `STALE KEG: ${named.join(" ")} still running from a deleted keg`;
    await send(o, log, `⚠️ <b>${o.host} stale keg</b>\n${unhanded.join(" ")} is serving from a Cellar path brew deleted.\n${unresolved.length ? `Needs an operator: ${unresolved.join(" ")} ` : ""}`);
  }
  if (resolved.length) {
    log.push(`  stale-keg: resolved by restart: ${resolved.join(" ")}`);
    note = `${note ? `${note}; ` : ""}restarted onto new keg: ${resolved.join(" ")}`;
  }
  // An owner's handoff for a package the re-scan found gone is done: "restarted onto new keg" says so.
  const kept = handoffNotes.filter((n) => n.pkg === undefined || !resolved.includes(n.pkg)).map((n) => n.text).join("; ");
  if (kept) note = `${note ? `${note}; ` : ""}${kept}`;
  // Each stuck package a deferred service holds says which service and in what state, inside its bracket: "pkg(3 runs, since D, redis waits for idle)" (the digest translates the words; the run knows, the digest does not guess).
  const tail = stuck.map((e) => {
    const p = still.filter((q) => e.startsWith(`${q}(`)).sort((a, b) => b.length - a.length)[0];
    const held = p === undefined ? undefined : heldState(p);
    return held ? `${e.slice(0, -1)}, ${held.svc} ${HELD_STATE_WORDS[held.state]})` : e;
  });
  if (stuck.length) note = `${note} [${tail.join(" ")} ]`;
  return fin({ note, log, unresolved: unresolvedKegs, reported: reportedKegs, holders: stalePkgs, ...(blind ? { blind } : {}) });
}

/**
 * What a `brew linkage --test` output names, per formula: `broken` (Missing libraries or Broken dependencies: a reinstall
 * relinks them) and `undeclared` (Undeclared dependencies with linkage: the formula links a library its formula does not
 * declare, which a reinstall does not change) and `other` (any other section with items: brew failed the test for it). brew prints "==> Checking <formula> linkage" before each formula only when it
 * tests more than one; `only` is the formula of a test of one. Each section is its label line and then one "  <item>" per line.
 * `unparsed`: the non-blank lines that are none of those (an Error or Warning line, an item under no section): brew said
 * something this reader cannot place, so the output is never read as undeclared-only.
 */
export function linkageFindings(out: string, only = ""): { broken: string[]; undeclared: Map<string, string[]>; other: string[]; unparsed: string[] } {
  const broken = new Set<string>();
  const other = new Set<string>();
  const undeclared = new Map<string, string[]>();
  const unparsed: string[] = [];
  let f = only;
  let section = "";
  for (const raw of out.split("\n")) {
    const line = raw.trimEnd();
    const m = line.match(/^==> Checking (\S+).* linkage/);
    if (m) {
      f = m[1]!;
      section = "";
      continue;
    }
    const head = line.match(/^(\S[^:]*):$/)?.[1];
    if (head !== undefined) {
      // A section before any "==> Checking" line in a test of several formulae names no formula: never read as clean.
      if (!f) unparsed.push(line);
      section = head;
      if ((head === "Missing libraries" || head === "Broken dependencies") && f) broken.add(f);
      continue;
    }
    const item = line.match(/^ {2}(\S.*)$/)?.[1]?.trim();
    if (!item) {
      if (line.trim() !== "") unparsed.push(line);
      section = "";
    } else if (!section) unparsed.push(line);
    else if (section === "Undeclared dependencies with linkage" && f) {
      const libs = undeclared.get(f) ?? [];
      if (!libs.includes(item)) libs.push(item);
      undeclared.set(f, libs);
    } else if (section && section !== "Missing libraries" && section !== "Broken dependencies") other.add(section);
  }
  return { broken: [...broken].sort(), undeclared: new Map([...undeclared].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))), other: [...other].sort(), unparsed };
}

/**
 * Only undeclared dependencies: a `brew linkage --test` that exited 1 (not a timeout, a signal or a cut output) and named undeclared
 * dependencies and nothing else (no broken or other section, no line it cannot place). Anything else is a failure.
 */
export function undeclaredOnly(found: ReturnType<typeof linkageFindings>, r: { rc: number; timedOut?: boolean; truncated?: boolean }): boolean {
  return r.rc === 1 && !r.timedOut && !r.truncated && found.undeclared.size > 0 && !found.broken.length && !found.other.length && !found.unparsed.length;
}

/** The formulae a `brew linkage --test` output names as having missing libraries or broken dependencies. */
export function linkageBroken(out: string, only = ""): string[] {
  return linkageFindings(out, only).broken;
}

/**
 * The note for formulae that link a library they do not declare: named, not a failure (brew linkage --test exits 1 for them,
 * but nothing is broken and a reinstall does not change it; the formula's own dependency list does). "" for none.
 */
export function undeclaredNote(undeclared: Map<string, string[]>): string {
  if (!undeclared.size) return "";
  const named = [...undeclared].map(([f, libs]) => `${f} links ${libs.join(" ")}`).join(", ");
  return `linkage: undeclared dependencies, not broken (formula metadata, a reinstall does not change it): ${named}`;
}

/**
 * `brew linkage --test` over every installed formula: a dependent left linking a removed dylib is named and alerted (`note`,
 * `bad`). A formula that only links a library it does not declare is named in `undeclared`, never a failure: no notice, no reinstall.
 */
export async function linkageCheck(env: KegEnv, o: Pick<KegOptions, "brew" | "host" | "logFile" | "notify" | "log">): Promise<{ note: string; log: string[]; bad: string[]; undeclared: string }> {
  const log: string[] = o.log ?? [];
  const list = await env.exec([o.brew, "list", "--formula"]);
  if (list.rc === 127) return { note: "", log, bad: [], undeclared: "" }; // no brew on this host: nothing to check
  if (list.rc !== 0) {
    const note = "LINKAGE CHECK FAILED: brew list --formula failed, linkage not checked";
    log.push(`  ${note}`);
    return { note, log, bad: [], undeclared: "" };
  }
  const formulae = words(list.out);
  if (!formulae.length) return { note: "", log, bad: [], undeclared: "" };
  // `linkage` is a Homebrew developer command: run as is, brew turns its developer mode on for good (homebrew.devcmdrun
  // in its git config) and `brew update` then follows its main branch, not stable releases. HOMEBREW_DEV_CMD_RUN for this
  // call only is the flag brew itself sets once that mode is on: brew writes nothing, and none of HOMEBREW_DEVELOPER's
  // stricter behavior (a Mach-O it cannot parse, a deprecation, raising instead of warning) applies.
  const r = await env.exec([o.brew, "linkage", "--test", ...formulae], { env: { HOMEBREW_DEV_CMD_RUN: "1" } });
  if (r.rc === 0) return { note: "", log, bad: [], undeclared: "" };
  const out = `${r.out}${r.err}`;
  const found = linkageFindings(out, formulae.length === 1 ? formulae[0] : "");
  const bad = found.broken;
  const undeclared = undeclaredNote(found.undeclared);
  const lines = out.split("\n");
  const excerpt: string[] = [];
  lines.forEach((l, i) => {
    if (/^(==> Checking|Missing libraries|Broken dependencies|Undeclared dependencies with linkage)/.test(l)) for (const x of lines.slice(i, i + 5)) if (!/^==> Checking .* linkage$/.test(x)) excerpt.push(`    ${x}`);
  });
  for (const l of found.unparsed.slice(0, 10)) excerpt.push(`    ${l}`);
  if (undeclared) log.push(`  ${undeclared}`);
  // Only undeclared dependencies: brew's exit 1 is about formula metadata, nothing is broken and nothing is reinstalled.
  if (undeclaredOnly(found, r)) {
    log.push(...excerpt.slice(0, 40));
    return { note: "", log, bad: [], undeclared };
  }
  const names = bad.join(" ");
  const note = `LINKAGE FAILED: ${names || "brew linkage --test (unparsed, see log)"}; fix: brew reinstall --build-from-source <formula>`;
  log.push(`  ${note}`);
  log.push(...excerpt.slice(0, 40));
  try {
    await o.notify(`⚠️ <b>${o.host} brew: broken linkage</b>\n${names || "see log"}: a library they link was upgraded away. Fix: brew reinstall --build-from-source <formula>\nLog: ${o.logFile ?? ""}`);
  } catch {
    log.push("  the notice could not be sent");
  }
  return { note, log, bad, undeclared };
}

/**
 * Formulae this run upgraded that brew left unlinked (an interrupted upgrade): relinked before any
 * restart, so a daemon is not restarted onto a missing symlink. Only this run's upgrades, never a
 * keg a host keeps unlinked on purpose; keg-only formulae are skipped.
 */
export async function relinkUpgraded(env: KegEnv, pkgs: string[], o: Pick<KegOptions, "brew" | "log">): Promise<{ note: string; log: string[] }> {
  const log: string[] = o.log ?? [];
  if (!pkgs.length) return { note: "", log };
  const p = await env.exec([o.brew, "--prefix"]);
  if (p.rc !== 0) return { note: "", log };
  const linkdir = `${p.out.trim()}/var/homebrew/linked`;
  if (!(await env.isDir(linkdir))) return { note: "", log };
  let kegOnly = new Set<string>();
  const info = await env.exec([o.brew, "info", "--json=v2", ...pkgs]);
  let infoRead = info.rc === 0;
  if (infoRead) try {
    const d = JSON.parse(info.out) as { formulae?: { name?: string; keg_only?: boolean }[] };
    kegOnly = new Set((d.formulae ?? []).filter((f) => f?.keg_only).map((f) => f.name ?? ""));
  } catch {
    infoRead = false;
  }
  if (!infoRead) {
    // Which formulae are keg-only is unknown: none is linked on a guess (a keg-only one must stay unlinked).
    const note = `UNLINKED KEG: brew info could not be read, so ${pkgs.join(" ")} were not checked for a link`;
    log.push(`  ${note}`);
    return { note, log };
  }
  const relinked: string[] = [];
  const failed: string[] = [];
  for (const pkg of pkgs) {
    if (kegOnly.has(pkg)) continue;
    if (await env.exists(`${linkdir}/${pkg}`)) continue;
    log.push(`  ${pkg}: upgraded but NOT linked — relinking before restart`);
    if ((await env.exec([o.brew, "link", pkg])).rc === 0 && (await env.exists(`${linkdir}/${pkg}`))) {
      relinked.push(pkg);
      continue;
    }
    // The prefix symlink can survive while brew's linked/ record is gone; brew link then refuses.
    // unlink only touches this formula's own symlinks. Never --overwrite: it clobbers other formulae.
    if ((await env.exec([o.brew, "unlink", pkg])).rc === 0 && (await env.exec([o.brew, "link", pkg])).rc === 0 && (await env.exists(`${linkdir}/${pkg}`))) {
      log.push("    (cleared a stale prefix symlink first)");
      relinked.push(pkg);
    } else failed.push(pkg);
  }
  const note = failed.length ? `UNLINKED KEG: brew link failed for ${failed.join(" ")}` : relinked.length ? `relinked after upgrade: ${relinked.join(" ")}` : "";
  if (note) log.push(`  ${note}`);
  return { note, log };
}
