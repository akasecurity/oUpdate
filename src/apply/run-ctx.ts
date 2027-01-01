// What the host apply run's steps share (run.ts drives them; run-brew.ts and run-release.ts hold the steps): the
// option and result types, the run's context and brew bookkeeping, and the small name helpers.

import type { FailNote } from "./fail-text.ts";
import type { RunRecord } from "./run-record.ts";
import type { CaskKept } from "./cask-back.ts";
import type { FreshCollector } from "./freshness.ts";
import type { KegOpened } from "./keg-modes.ts";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { AppNet } from "./appbundle.ts";
import type { BinEnv } from "./releasebin.ts";
import type { Reviewer } from "../review.ts";
import type { ApplyConfig } from "./config.ts";
import { groupAlive, liveHelperFor, type Exec } from "./exec.ts";
import { OWNER_ARGV_PREFIX, seedWithheld, type SeedWithheld } from "./helper-seeds.ts";
import type { ApplyFs } from "./fs.ts";
import type { KegEnv } from "./kegs.ts";
import type { AppPrior, AppRelease, GkPrior } from "./gatekeeper.ts";
import { matchOwner, psStartTimeUtc, type OwnerReport, type QueuedOwner, type StaleOwner } from "./owner-waiter.ts";
import type { PendingCheck, ReleaseEnv } from "./release-checks.ts";
import { restartUpgraded } from "./restarts.ts";
import { awaitingTapApproval, typeBUpgrades, type TypeBEnv, type TypeBOptions } from "./typeb.ts";
import type { DeferredService, WaiterEnv } from "./waiter.ts";
import type { PrefixedCask } from "./cask-prefix.ts";

/** The Gatekeeper steps of the cask phase; the real ones read the Caskroom. */
export interface GkOps {
  snapshot(cask: string): Promise<GkPrior>;
  release(cask: string, prior: GkPrior): Promise<string[]>;
  check(cask: string): Promise<{ note: string; log: string[] }>;
  /** The app bundles (apply.releaseAppQuarantine): the installed bundles' state before the upgrade, and the release after it. Absent: not available (a test seam that does not fake them). */
  appSnapshot?(cask: string): Promise<AppPrior[] | undefined>;
  appRelease?(cask: string, prior: AppPrior[] | undefined, upgraded: boolean): Promise<AppRelease>;
  /** Right before a restart rule starts an app: is one of the bundles it ran from waiting for approval (read now, forced)? true: yes. false: no. undefined: a flag could not be read. Absent: start as before. */
  appWaiting?(apps: string[]): Promise<boolean | undefined>;
}

export interface ApplyOptions {
  dryRun: boolean;
  /** True: a dry run leaves out the report-only pre-flight (host --readiness makes the same df and curl reads itself). */
  skipPreflight?: boolean;
  /** Default: the config's reviewer; none configured is an unavailable reviewer (everything it would judge is held). */
  reviewer?: Reviewer;
  now?: Date;
  /** True once a signal is stopping oupdate: the done notice is not sent. */
  isStopping?: () => boolean;
  /** Reads the host's apply config from disk again, for the OS-update step's go-ahead check after the drain. */
  reloadOsUpdate?: () => Promise<ApplyConfig["osUpdate"]>;
  /** This machine's short host name, for the OS-update step's host check; default os.hostname(). A test seam. */
  localHost?: string;
  /** Default: process.platform (the OS-update step runs on darwin only). */
  platform?: string;
  /** The folder the status file is written to (status.ts); absent: none is written. The CLI names it. */
  statusDir?: string;
  /** What the CLI will exit with when it is not the apply result: the signal's code after a stop, 1 once the log file could not be written. */
  cliRc?: () => number | undefined;
  /** Every line of the run, the summary block included, as it is produced. */
  onLine?: (line: string) => void;
  /** Test seams, as the previous updater's tests mocked these functions. */
  gk?: GkOps;
  typeB?: { upgrades: typeof typeBUpgrades; awaiting: typeof awaitingTapApproval };
  /** The app-bundle phase's network and file operations. */
  appNet?: AppNet;
  /** The release-binary phase's release list, downloads and file operations (default: real). */
  binEnv?: BinEnv;
  /** Starts the owner restart waiter (`oupdate host --stale-owners-waiter`), set by the CLI; absent: staleOwners jobs are queued, not started. */
  ownerWaiterArgv?: string[];
  /** The clock and health fetch of a release check's inline owner restart (default: real). */
  ownerClock?: { now(): number; sleep(ms: number): Promise<void>; httpStatus(url: string): Promise<number> };
  /** The owner waiter's lock, taken around a release check's inline restarts and checks (default: the real flock). */
  ownerLock?: { take(path: string): Promise<boolean>; release(path: string): Promise<void>; /** Is it held by anyone, without taking it or creating it (a dry run asks this of the brew marker). Absent: never held. */ held?(path: string): Promise<boolean> };
  /** This run's bun binary (default: process.execPath). Homebrew's bun formula is held out of the upgrade set. */
  bunExec?: string;
  /** The previous updater's name the run header and done notice keep (compat.ts; default host-update). */
  previousUpdater?: string;
  /** Job runner commands when the config names none (compat.ts). */
  jobRunners?: readonly string[];
}

export interface ApplyResult {
  /** Set once last-run.json is written: rewrites it for a failure after that (the OS-update step). */
  amendLastRun?: import("./last-run.ts").AmendLastRun;
  /** The run body, as the previous updater logged it, and the end-of-run notice after the summary. */
  log: string[];
  /** The summary block. */
  summary: string[];
  rc: 0 | 1;
  /** The tokens of what failed, as the result file lists them. */
  failed: string[];
  /** What the brew phase decided per name, as data (readiness.ts reads it; never parsed back out of the log text). */
  plan: ApplyPlan;
  /** A dry run's `brew update` failed: its rc, or "timeout" (the run went on against the index as it is). Absent otherwise. */
  dryUpdateFailed?: string;
  /** A dry run skipped its `brew update` because a live apply on this host had its brew marker (the run went on against the index as it is). */
  dryUpdateSkipped?: boolean;
}

/** A live run takes the brew marker up to this many times, this many ms apart, when a take is refused (a dry run's probe holds a shared lock for an instant). */
export const BREW_MARKER_TRIES = 5;
export const BREW_MARKER_WAIT_MS = 40;

/**
 * The brew marker: a live run holds this kernel flock (owner-waiter.ts, makeFlockLock) from before its brew update until after its last brew install (the deferred casks and
 * the release checks included); a dry run that finds it held skips its own brew update, so it never moves a tap under a running upgrade. It is per state dir: a dry run with
 * another state dir (or another user's) cannot see it.
 */
export const brewMarkerPath = (stateDir: string) => join(stateDir, "brew-live.lock");

/** The key of a name in an ApplyPlan: its kind and the name as brew prints it (the core and cask prefixes dropped). */
export const planKey = (kind: "formula" | "cask", name: string) => `${kind}:${name.replace(/^homebrew\/(?:core|cask)\//, "")}`;

/** The brew phase's decisions by planKey (kind + full name): why a name is held, what the Type A policy held, what a dry run would upgrade. */
export interface ApplyPlan {
  holds: Record<string, string>;
  typeAHeld: string[];
  typeAUp: string[];
  /** A Type A name's would-upgrade is conditional: key to the condition (a cask whose update goes through a restart rule). */
  typeAIf: Record<string, string>;
}

export class PhaseTimeout extends Error {}

export const words = (s: string) => s.split(/\s+/).filter(Boolean);
/**
 * `brew deps` flags for what an upgrade may install: the candidate's declared dependencies (any flag
 * here turns off the installed keg's runtime list), recursive, with build (a source build) and
 * optional (an install's --with options) ones.
 */
export const DECLARED_DEPS = ["--include-build", "--include-optional"];
/** A formula or cask name, bare or tap-qualified, as `brew deps` lists it. */
export const PKG_NAME = /^[\w@.+-]+(\/[\w@.+-]+){0,2}$/;
export const uniq = (xs: string[]) => [...new Set(xs)];
/** The formulae whose release check has an order of its own: a run without the sweep lock leaves them, and their kegs, to the run that has it. */
export const orderedFormulas = (cfg: ApplyConfig) => (cfg.releaseChecks ?? []).filter((c) => c.canaryOrder).map((c) => c.formula.split("/").at(-1)!);
export const last = (n: string) => n.split("/").at(-1)!;
/** The key an owner argv restart still running is recorded under in the run's helperRunning map (the key is no package name). */
export const ownerArgvKey = (argv: readonly string[]) => `${OWNER_ARGV_PREFIX}${JSON.stringify(argv)}`;
/** The restart argvs the staleOwners entries give these owner labels (a glob entry gives the same argv to every label it matches). */
export const ownerArgvs = (staleOwners: readonly StaleOwner[] | undefined, labels: readonly string[]): string[][] => {
  const seen = new Map<string, string[]>();
  for (const label of labels) {
    const r = matchOwner(staleOwners, label)?.restart;
    if (Array.isArray(r)) seen.set(JSON.stringify(r), r);
  }
  return [...seen.values()];
};
/** A recorded helper start time ends with this when it was read in UTC: the same text whatever zone a later run has. A record without it holds the local `ps` text of an older run, which a zone change makes unreadable. */
export const HELPER_UTC = " UTC";
/** The start time a helper record keeps: `ps -o lstart=` read in UTC (owner-waiter psStartTimeUtc) with the HELPER_UTC mark. */
export const helperStartTime = (pid: number): string | undefined => {
  const t = psStartTimeUtc(pid);
  return t === undefined ? undefined : t + HELPER_UTC;
};
/**
 * Puts the helpers that records say are still running into the run's map (formula name → pid): the same process only, so a pid
 * the system has reused for another one (a different start time, or none readable) holds nothing.
 * A record in the older local form cannot be compared under another zone: it holds while the group lives (under-inclusion is the danger, so it errs toward holding) and is rewritten in UTC at the next note.
 */
export const seedHelpers = (records: Iterable<PendingCheck>, running: Map<string, number>, startOf: (pid: number) => string | undefined): void => {
  for (const p of records) {
    const key = last(p.formula);
    if (p.helperPid === undefined || p.helperStarted === undefined || running.has(key)) continue;
    // A pid cannot be reused while its process group lives: an unreadable start time (the leader exited) still holds; another readable one is a reused pid.
    const now = groupAlive(p.helperPid) ? startOf(p.helperPid) : null;
    if (now === undefined || now === p.helperStarted || (now !== null && !p.helperStarted.endsWith(HELPER_UTC))) running.set(key, p.helperPid);
  }
};
/** Runs a helper recorded across runs may hold the owner restart waiter before the waiter starts anyway (a helper stuck for ever as root must not hold other owners for ever). */
export const WAITER_WITHHELD_RUNS = 3;
/**
 * The root restart helpers still running that hold the owner restart waiter this run, each with the record that counts its runs (undefined for a helper no record
 * keeps: one that hung in this run, held for this run only). A helper whose record has held the waiter WAITER_WITHHELD_RUNS runs holds it no more.
 * Under-inclusion is the danger: a helper that really runs holds the waiter until the count is reached.
 */
export const waiterHolders = (running: ReadonlyMap<string, number> | undefined, records: Iterable<PendingCheck>, seedCounts?: SeedWithheld): { key: string; pid: number; record?: PendingCheck }[] => {
  const all = [...records];
  const out: { key: string; pid: number; record?: PendingCheck }[] = [];
  for (const [key, pid] of running ?? []) {
    if (!groupAlive(pid)) continue;
    const record = all.find((p) => last(p.formula) === key && p.helperPid === pid);
    if (record && (record.waiterWithheld ?? 0) >= WAITER_WITHHELD_RUNS) continue;
    // A helper only the seed file keeps is counted there, the same way.
    if (!record && seedWithheld(seedCounts, key, pid) >= WAITER_WITHHELD_RUNS) continue;
    out.push({ key, pid, ...(record ? { record } : {}) });
  }
  return out;
};
/** Brings a record's helper pid and start time in line with the run's map; true when the record changed. */
export const noteHelper = (p: PendingCheck, running: ReadonlyMap<string, number>, startOf: (pid: number) => string | undefined): boolean => {
  // A helper recorded under the other name of the formula (`postgresql` for `postgresql@16`) is its helper too.
  const pid = liveHelperFor(running, last(p.formula))?.pid;
  const alive = pid !== undefined;
  const started = alive ? startOf(pid) : undefined;
  // Alive with no readable start (the leader exited, its group lives): the record stays as it is.
  if (alive && started === undefined && p.helperPid === pid) return false;
  if (pid !== undefined && started !== undefined) {
    if (p.helperPid === pid && p.helperStarted === started) return false;
    delete p.waiterWithheld;
    p.helperPid = pid;
    p.helperStarted = started;
    return true;
  }
  if (p.helperPid === undefined && p.helperStarted === undefined) return false;
  delete p.helperPid;
  delete p.helperStarted;
  delete p.waiterWithheld;
  return true;
};
/**
 * The pid of a root restart process still running after its bound that holds this formula, else undefined: the formula's
 * own helper (by package), or a running owner argv restart that is the argv of one of this check's owners (`argvs`: a
 * glob staleOwners entry shared between checks runs the same root argv for each, and the host is shared). A restart of an
 * unrelated owner holds nothing.
 */
export const liveRestartPid = (running: ReadonlyMap<string, number> | undefined, formula: string, argvs: readonly (readonly string[])[] = []): number | undefined => {
  for (const key of [last(formula), ...argvs.map(ownerArgvKey)]) {
    const live = liveHelperFor(running, key);
    if (live) return live.pid;
  }
  return undefined;
};

/**
 * True when `execPath` is Homebrew's bun formula: a Cellar keg, or the stable bin link that
 * resolves into one. A host run that upgrades that formula replaces the binary it is running.
 */
export function runsUnderBrewBun(execPath: string): boolean {
  let path = execPath;
  try {
    path = realpathSync(execPath);
  } catch {
    // Not on disk (a test path, or a keg already removed): judge the path as given.
  }
  const segs = path.split("/");
  const i = segs.lastIndexOf("Cellar");
  return i >= 0 && segs[i + 1] === "bun";
}

/** Drops formulae named bun when this process is that Homebrew formula. */
export function holdRunningBun(names: string[], execPath: string): { kept: string[]; held: string[] } {
  if (!runsUnderBrewBun(execPath)) return { kept: names, held: [] };
  const held: string[] = [];
  const kept: string[] = [];
  for (const n of names) (last(n) === "bun" ? held : kept).push(n);
  return { kept, held };
}

/** A name is listed when an entry equals it or their last path segments are equal (bare or tap-qualified, literal). */
export const named = (entries: Iterable<string>, name: string) => {
  for (const e of entries) if (e === name || last(e) === last(name)) return true;
  return false;
};

/** Logs a notice's first line and sends it through the config's notify command; a dry run only logs. */
export function makeNotify(cfg: ApplyConfig, exec: Exec, dryRun: boolean, log: string[]) {
  /** Resolves false when the notify command failed (a caller that must know whether the notice went out reads it); anything else is "sent", and no notify command counts as sent. */
  return async (text: string): Promise<boolean | void> => {
    const plain = text.replace(/<\/?b>/g, "");
    const first = plain.split("\n")[0]!;
    if (dryRun) {
      log.push(`[dry-run — not notified] ${first}`);
      return;
    }
    log.push(`[notify] ${first}`);
    if (!cfg.notify?.length) return;
    const r = await exec([...cfg.notify, plain], { timeoutMs: 60_000 });
    if (r.rc !== 0) {
      log.push("  the notice could not be sent");
      return false;
    }
  };
}

export function newBrewState(dryRun: boolean) {
  return {
    nothing: false,
    noBrew: false,
    started: false,
    /** `brew update` failed (a non-zero exit or a timeout): the holds were never read, so the brew lane's stuck tracking is skipped. */
    updateFailed: false,
    /** A dry run's `brew update` failed (its rc, or "timeout"): the run went on against the index as it is, and the summary says so. */
    dryUpdateFailed: "",
    dryUpdateSkipped: false,
    /** A dry run's Type A formulas and casks the live run would upgrade, "<name> <from> -> <to>" each. */
    wouldUpgrade: [] as string[],
    /** A dry run's Type A casks the live run would hold (needs sudo, brew info unreadable, running, processes unreadable, check timed out): "<name> (<reason>)" each. */
    wouldHold: [] as string[],
    /** Set when the brew section starts, cleared once the pins are read: a call that times out before then leaves the holds unread, so the brew lane's stuck tracking is skipped. */
    holdsUnread: false,
    sectionDone: false,
    flaggedAtSection: false,
    flagged: false,
    upgraded: [] as string[],
    /** App bundles upgraded and held this run, by name. */
    appUpgraded: [] as string[],
    appHeld: [] as string[],
    /** Why a package was held, by "<kind>:<name>", for the status file only (status.ts); plan.holds has the others. */
    reasons: new Map<string, { code: string; text: string }>(),
    /** For the status file, by "<kind>:<name>": a reviewer's own risk lines, and whether a waiver releases the hold. */
    findings: new Map<string, string>(),
    canAllow: new Map<string, boolean>(),
    /** Type B formulas their review or its gates held, by full name (not in last-run.json's held). */
    typeBHeld: [] as { name: string; why: string; findings?: string }[],
    /** For the status file: what the run saw of a failure, by the failed token or the package name. */
    failText: new Map<string, FailNote>(),
    /** By position in the lane's failed list (b.failed, or the npm lane's): what the result file writes for an entry a timeout made, the program only, never an argument. */
    timeoutAt: { brew: new Map<number, string>(), npm: new Map<number, string>() },
    failed: [] as string[],
    pinned: [] as string[],
    pinWarn: "",
    deferredCasks: [] as string[],
    /** Auto-updating casks behind the cask version that brew calls current (a prefixed bundle version, cask-prefix.ts): reinstalled, not upgraded. */
    prefixed: new Map<string, PrefixedCask>(),
    caskTried: new Set<string>(),
    casksUp: [] as string[],
    /** What was kept of each cask with a check before its upgrade (cask-back.ts), and the version offered; a string: why there is no way back. */
    caskKept: new Map<string, { kept: CaskKept | string; to: string | undefined }>(),
    /** Put back after a failed check this run; not upgraded because that version failed here before. */
    casksBack: [] as string[],
    casksMarked: [] as string[],
    casksUnfinished: [] as string[],
    casksFailed: [] as string[],
    casksSudo: [] as string[],
    casksRunning: [] as string[],
    casksIdleWait: [] as string[],
    /** Consecutive per-package upgrade time-box hits (see apply.upgradeTimeoutMs). */
    capHits: 0,
    breakerOpened: false,
    /** Packages not tried because the time-box breaker was open: waiting, not failed. */
    breakerSkipped: [] as string[],
    /** Type B formulas held because the review cannot read the installed formula. */
    unreadable: [] as string[],
    gkNotes: [] as string[],
    /** Casks whose app bundle's quarantine this run released (apply.releaseAppQuarantine), for the summary part. */
    appReleased: [] as string[],
    /** `brew outdated --verbose`, as reviewed: the versions Type A approved. */
    verbose: "",
    restarted: [] as string[],
    /** The firewall-allow step's summary parts (changes and problems only). */
    firewall: [] as string[],
    fetchHead: !dryRun,
    unknownNote: "",
    headNote: "",
    relinkNote: "",
    waiterNote: "",
    staleNote: "",
    linkageNote: "",
    /** The tailscale keg was upgraded but the daemon runs a pinned copy outside it (pinned-daemon.ts); "" when not. */
    pinnedDaemonNote: "",
    handoffNotes: [] as string[],
    stuck: [] as string[],
    appNotes: [] as string[],
    /** Release checks: one note per formula decided, and the held releases ("<formula> <version>") with their names as listed. */
    rcNotes: [] as string[],
    /** Every keg the keg-modes step opened this run, over all brew upgrade calls (keg-modes.ts): the one summary note is made from them at the end. */
    modeKegs: [] as KegOpened[],
    /** Tailscale sweep holds that are not faults (a busy host), one summary line each. */
    sweepNotes: [] as string[],
    /** Formulae held because the host is busy (both the name as listed and its last segment): waiting, never counted as stuck. */
    busyHeld: [] as string[],
    /** Formulae whose before said not now (both names): waiting on the host, never counted as stuck, with a line of their own. */
    notNowHeld: [] as string[],
    rcHeld: [] as string[],
    rcHeldNames: [] as string[],
    /** Formulae named bun held because this process is that Homebrew binary. */
    selfBun: [] as string[],
    /** With config `restart`: the formulae the updater runs under that this run may upgrade (not held), and those whose restarts are still pending ("<formula> (<why>)", read by the summary). */
    /**
     * Upgraded packages whose old keg the end-of-run cleanup leaves: brew's own cleanup is off for every upgrade (HOMEBREW_NO_INSTALL_CLEANUP), so the old keg
     * stays until the restarts are done, and a package whose restart was not made cleanly (failed, handed to its owner, deferred, held, skipped or not reached) keeps it.
     */
    keepKegs: new Set<string>(),
    /** Upgraded packages whose restart this run was made cleanly: they leave the kept-kegs record. */
    keptClean: new Set<string>(),
    /** The restart step ran to its end: only then is a package's restart outcome known (an upgraded package is otherwise kept). */
    restartStepDone: false,
    /** The kept kegs' racks (Cellar/<package>) with the keg that is current: a process on any other keg of the rack is stale though the keg is on disk. */
    keptRacks: new Map<string, string>(),
    runtimeSelf: [] as string[],
    runtimeNotes: [] as string[],
    runtimePending: new Set<string>(),
    /** Files in the pending-restarts directory that are not formula names: listed in the summary, never acted on. */
    runtimeIgnored: [] as string[],
    /** The formulae already reported as restart-stuck this run: a record settled twice in one run (the retry, then the upgrade's own restarts) is one failure. */
    runtimeStuck: new Set<string>(),
    /** The formulae whose restarts all exited 0 this run: their old keg is cleaned at the end of the brew phase. */
    runtimeClean: [] as string[],
    /** The decisions as data (ApplyPlan); the first hold of a name stays. */
    plan: { holds: new Map<string, string>(), typeAHeld: new Set<string>(), typeAUp: new Set<string>(), typeAIf: new Map<string, string>() },
  };
}

/** Mutable state the stale-keg step writes and the release checks read, shared across the run's steps. */
export interface RunState {
  /** The stale-keg scan read the processes this run: without it an owner on the previous keg goes unseen. */
  rcScanned: boolean;
  /** Kegs with a stale process the scan could not resolve to an owner: a check on one waits as if unscanned. */
  rcUnresolved: ReadonlySet<string>;
  /** The kegs whose stale process the scan only reported (the package's sweep lock was another run's or unknown). */
  rcReported: ReadonlySet<string>;
  /** Records (by key, with the reason) found changed at the early take of the sweep lock: for the rest of the run they are report-only, never retired by the scan and never touched by the release phase. */
  rcLatched: Map<string, string>;
  /** The racks the stale-keg scan retired, with the keg each expected: a record not among them as it is now was not scanned for. */
  rcScannedRacks: ReadonlyMap<string, string>;
  /** Set when the stale-keg check queued other owners while a release check was unfinished: their waiter starts after the release checks. */
  waiterDeferred: string;
  /** The owner restart waiter was started this run: a queue file left over from an earlier run is its to take, so none is started again for it. */
  waiterStarted: boolean;
  /** The owner restart waiter's last outcome, and the labels it failed (not queued again). */
  owners: OwnerReport;
}

export type BrewState = ReturnType<typeof newBrewState>;

/** What the run's steps share: the config, the effects, the brew bookkeeping and the release-check state. */
export interface RunCtx {
  opts: ApplyOptions;
  cfg: ApplyConfig;
  fs: ApplyFs;
  exec: Exec;
  dryRun: boolean;
  now: Date;
  host: string;
  r: Reviewer;
  /** Set once a review got no answer (run.ts). */
  outage: { seen: boolean };
  /** The reviewer health check's loud text (reviewer-health.ts), set at the start of the run; undefined when it answered. */
  reviewerLine?: string;
  /** The Cellar path read once before the first brew upgrade of the run (keg-modes.ts); the promise, "" when unreadable. */
  cellarRead?: Promise<string>;
  /** What the package queries found outdated this run, for the freshness record (freshness.ts). */
  fresh: FreshCollector;
  /** The native Claude Code version after a successful update this run (claudeCodeStep); unset when it was not run, failed, or could not be read. */
  claudeVersion?: string;
  /** The native update changed what `claude --version` says, a version that stopped answering included; read only when a "claude-code" post-upgrade check is configured. */
  claudeChanged?: boolean;
  /** What a failed "claude-code" check goes back to: the link as it was before `claude update`, the version it answered then and the one after. */
  claudeBefore?: { link: string | undefined; version: string; after: string };
  /** This live run holds the lock over the kept cask copies (cask-back.ts). */
  caskLock?: boolean;
  /** Set when the link was put back and the old version answers again; `ok` when the check then passed. */
  claudeBack?: { to: string; from: string; ok: boolean };
  tb: NonNullable<ApplyOptions["typeB"]>;
  log: string[];
  stamp: string;
  b: BrewState;
  brewHeld: () => string[];
  /** brewHeld without the cask exclusions: what holds a formula row as well as a cask row. */
  brewHeldBase: () => string[];
  /** The per-run from-version record (run-record.ts); a dry run writes nothing. */
  record: RunRecord;
  x: Exec;
  notify: (text: string) => Promise<void | boolean>;
  step: (name: "brew" | "npm", label: string, f: () => Promise<void>) => Promise<void>;
  tbEnv: TypeBEnv;
  tbOpts: TypeBOptions;
  brewFailed: (name: string, said?: string) => Promise<void>;
  quarantined: DeferredService | undefined;
  installEnv: Record<string, string>;
  rcEnv: ReleaseEnv;
  rcPending: Map<string, PendingCheck>;
  /** The open tailscale checks of a root-copy host (leavesTailscaleAlone): set aside at load, never in rcPending, so nothing recovers, restarts, verifies or records for them. */
  rcOpenLeft: Map<string, PendingCheck>;
  rcBroken: string[];
  rcThisRun: Set<string>;
  /** Gated formulae upgraded this run with no check (every owner unloaded on purpose, ownerUnloaded: upgrade), with those owners; never restarted. */
  rcUnchecked: Map<string, { owners: string[]; name: string; ran?: boolean }>;
  rcJobs: Map<string, QueuedOwner[]>;
  /** Records whose installed version this run tried to read and could not (in memory only). */
  rcReadFailed: Set<string>;
  /** The owner jobs of a retired holder of a check no longer configured: queued only once its record is removed under the sweep lock. */
  rcRemovedJobs: Map<string, QueuedOwner[]>;
  mergeOwners: (a: readonly QueuedOwner[], add: readonly QueuedOwner[]) => QueuedOwner[];
  rcStopOff: Map<string, () => void>;
  stoppingNow: () => boolean;
  afterOwed: (p: PendingCheck) => boolean;
  oweAfter: (p: PendingCheck) => void;
  expectedKeg: (p: PendingCheck) => string;
  retiredFor: (p: PendingCheck, keg: string) => boolean;
  gatedOutdated: string[];
  /** Tailscale: the version the sweep's turn was decided on, by short name; the upgrade runs only while brew still offers it. */
  sweepGated: Map<string, string>;
  /** This host's tailscale sweep lock (a real run with tailscale risky): `held` false means this run leaves tailscale alone, `why` says why. */
  sweepLock: { path: string; held: boolean | undefined; why: string };
  ownerLock: NonNullable<ApplyOptions["ownerLock"]>;
  /** The live run's brew marker (brewMarkerPath): `held` is whether this run took it. */
  brewMarker: { path: string; held: boolean };
  clock: NonNullable<ApplyOptions["ownerClock"]>;
  restartOpts: Omit<NonNullable<Parameters<typeof restartUpgraded>[2]>, "into">;
  waiterEnv: WaiterEnv;
  kegEnv: KegEnv;
  /** Labels the restart step handed to their owner command: the stale-keg check never hands them again. */
  ownerHanded: Map<string, string>;
  /** Packages whose restart helper still ran after its bound (last path segment of the package → pid). */
  helperRunning: Map<string, number>;
  /** Runs each helper that only the seed file keeps has held the owner restart waiter (counted in startDeferredWaiter, saved with the seed). */
  helperWithheld: SeedWithheld;
  /** Stuck tracking for a lane: the packages pending for the configured number of runs, undefined when the state is unreadable. */
  track: (lane: string, pending: string[]) => string[] | undefined;
  recoverTo: (p: PendingCheck, said: string) => Promise<void>;
  releaseRacks: () => Map<string, string>;
  npmFailed: string[];
  st: RunState;
}
