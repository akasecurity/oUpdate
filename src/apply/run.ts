// The host apply run, ported from the previous updater's host script: the brew phase, then the npm phase,
// then one summary block in that updater's own format ("=== <host> summary ===", "  brew: ...",
// "  npm:  ..."), so the host shadow parser (src/host/prev-log.ts) and any log reader read it
// unchanged, then the end-of-run notice.
//
// Order: waiter report → brew (update → outdated → excludes and pins → tap tiers → Type A review
// → Type A upgrades → Type B) → relink and restarts → cleanup → deferred casks with Gatekeeper
// (snapshot before each upgrade; release, then check after it) → stale keg → release checks →
// linkage → stuck → npm. A formula with a release check (release-checks.ts) keeps its previous
// keg through the upgrade, its owner is restarted inline after the stale-keg check (which retires
// every keg of the formula but the one the check expects), then its check decides; the pre-check
// gate (release-checks.ts) scans the formula's kegs right before every check.
//
// Fail closed: a failed query is a FAILED entry, an unusable state file is reported, an
// unavailable reviewer holds what it was asked about. A command that times out is a FAILED entry
// ("timeout:<command>", or the package for an upgrade), that step stops, and the run goes on to
// the next. Progress is recorded as it happens, so what a stopped step already upgraded is still
// reported, relinked, restarted and cleaned up. Every log line goes to opts.onLine as it is made.
//
// A dry run runs every check and upgrades nothing: no HEAD fetch, no upgrade, restart, cleanup, waiter start or other state write, and every notice is
// logged, never sent. It runs brew update, which refreshes Homebrew's own tap metadata (OUP-694), unless a live apply on this host holds the brew marker (then it is skipped,
// OUP-700); oUpdate itself writes only the dry-run log and the
// freshness record (finishRun).
// Its header and summary block are named so neither parser takes it for a run.
//
// Not ported here (each held or reported, never silently skipped): the HEAD-install review
// (typeb.ts holds a HEAD install), the source-diff review (typeb.ts holds a source-built package),
// the deferred service's build-toolchain preflight, the pip CA bridge around brew install, the
// browser-specific dequarantine (the Gatekeeper release covers casks generally), the tap revision
// log lines and the App Store phase ("not checked" in the summary).
//
// The Claude Code native update (the previous updater's Claude step) runs in the npm phase after npm,
// when apply.claudeCode names an executable binary.

import { caskLockPath } from "./cask-back.ts";
import { DEFAULT_COMPAT } from "../targets/compat.ts";
import { basename, dirname, join } from "node:path";
import { isStopping as execStopping, onStop } from "./exec.ts";
import type { Reviewer } from "../review.ts";
import { makeReviewer } from "../adapters/reviewer/spec.ts";
import { makeFreshCollector } from "./freshness.ts";
import { markStatus } from "./status.ts";
import { errorLines } from "./fail-text.ts";
import { reviewerChain, reviewerHealthLine } from "./reviewer-health.ts";
import type { ApplyConfig } from "./config.ts";
import type { Exec, ExecResult } from "./exec.ts";
import { gitVia } from "./surface.ts";
import type { BrewFormulaInfo } from "./formula.ts";
import type { ApplyFs } from "./fs.ts";
import { portableRuby } from "./formula-gates.ts";
import { appEnv, caskApps, gkAppRelease, gkCheck, gkRelease, gkRevert, realGates, verDir, type GkOptions } from "./gatekeeper.ts";
import { linkageCheck, relinkUpgraded, type KegEnv } from "./kegs.ts";
import { linkageRepair } from "./reinstall.ts";
import { type NpmRun } from "./npm.ts";
import { ownerDir, ownerWaiterReport, psStartTimeUtc, realHttpStatus, realOwnerLock, realReleaseLock, realTakeLock, type QueuedOwner } from "./owner-waiter.ts";
import { adoptInstalled, brewView, kegDirFor, findCheck, pendingPath, shortName, loadPending, runHook, savePending, type PendingCheck, type ReleaseEnv } from "./release-checks.ts";
import { heldFromPinned } from "./pins.ts";
import { preflight } from "./preflight.ts";
import { makeRunRecord } from "./run-record.ts";
import { PINNED_READ_TIMEOUT_MS, pinnedDaemonNote } from "./pinned-daemon.ts";
import { TAILSCALE } from "./tailscale-verify.ts";
import { setsAsideOpenRecord } from "./tailscale-root-copy.ts";
import { restartUpgraded } from "./restarts.ts";
import { firewallAllow } from "./firewall.ts";
import { hostname } from "node:os";
import { osUpdateStep, shown } from "./osupdate.ts";
import { pendingFromOutdated, trackStuck } from "./stuck.ts";
import { awaitingTapApproval, typeBUpgrades, type TypeBEnv, type TypeBOptions } from "./typeb.ts";
import { handoff, waiterArmed, waiterReport, type DeferredService, type WaiterEnv } from "./waiter.ts";
import { appListCheck, brewSection, casksSection, appBundlesSection, releaseBinariesSection, cleanup, gkEnv, runtimeRestartStep } from "./run-brew.ts";
import { recordOrderedInUse, recordVersionInUse, releaseChecksSection } from "./run-release.ts";
import { sweepLockPath } from "./tailscale-sweep.ts";
import { installersStep } from "./installers.ts";
import { bunStep, claudeCodeStep, finishRun, npmStep, piPackagesStep, modelsStep, pluginsStep, postUpgradeChecks, recoverCasks, staleKegStep } from "./run-steps.ts";
import { isOwnerArgvKey, loadHelperSeeds, saveHelperSeeds, type SeedWithheld } from "./helper-seeds.ts";
import { PhaseTimeout, last, liveRestartPid, makeNotify, ownerArgvs, newBrewState, brewMarkerPath, BREW_MARKER_TRIES, BREW_MARKER_WAIT_MS, PKG_NAME, helperStartTime, seedHelpers, type ApplyOptions, type ApplyResult, type RunCtx, type RunState } from "./run-ctx.ts";
export { runsUnderBrewBun, holdRunningBun, named, makeNotify } from "./run-ctx.ts";
export type { GkOps, ApplyOptions, ApplyResult } from "./run-ctx.ts";

const p2 = (n: number) => String(n).padStart(2, "0");
const day = (d: Date) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;

/**
 * The FAILED entry for a command that timed out: the package for an upgrade (a brew name by its
 * last segment, an npm name whole), else "timeout:<program>[-<subcommand>]", looking through
 * `sudo -n` and `git -C <dir>`.
 */
/** The argv with a leading `sudo -n` removed: the command whose program a timeout names. */
function timeoutArgv(argv: string[]): string[] {
  let a = [...argv];
  if (basename(a[0] ?? "") === "sudo") {
    a = a.slice(1);
    while (a[0]?.startsWith("-")) a = a.slice(1);
  }
  return a;
}

export function timeoutToken(argv: string[]): string {
  const a = timeoutArgv(argv);
  const prog = basename(a[0] ?? "?");
  let rest = a.slice(1);
  if (prog === "git" && rest[0] === "-C") rest = rest.slice(2);
  if (prog === "brew" && rest[0] === "upgrade") return last(rest.at(-1) ?? "?");
  if (prog === "npm" && rest[0] === "update") return rest.at(-1) ?? "?";
  // install -g <name>@<version>: the name without its version (a scope's leading @ kept).
  if (prog === "npm" && rest[0] === "install") return (rest.at(-1) ?? "?").replace(/(?<=.)@[^@/]*$/, "");
  const sub = ["brew", "git", "npm", "launchctl", "claude"].includes(prog) ? rest.find((x) => !x.startsWith("-")) : undefined;
  return `timeout:${prog}${sub ? `-${sub}` : ""}`;
}

const unavailable: Reviewer = {
  name: "none",
  review: async () => {
    throw new Error("no reviewer configured");
  },
};

/** The reviewer, with every call that got no answer noted: such a run does not settle its day (last-run.ts). */
function watchReviewer(r: Reviewer, outage: { seen: boolean }): Reviewer {
  return {
    get name() {
      return r.name;
    },
    async review(prompt, o) {
      try {
        const text = await r.review(prompt, o);
        // An answer from a base that failed the header check is no verdict (review.ts).
        if (typeof text !== "string" || !text.trim() || r.lastUnverified?.()) outage.seen = true;
        return text;
      } catch (e) {
        outage.seen = true;
        throw e;
      }
    },
    noVerdict() {
      outage.seen = true;
    },
    ...(r.ready ? { ready: () => r.ready!() } : {}),
    ...(r.health ? { health: () => r.health!() } : {}),
    ...(r.degraded ? { degraded: () => r.degraded!() } : {}),
    ...(r.answeredBy ? { answeredBy: () => r.answeredBy!() } : {}),
    ...(r.lastServedBy ? { lastServedBy: () => r.lastServedBy!() } : {}),
    ...(r.lastUnverified ? { lastUnverified: () => r.lastUnverified!() } : {}),
  };
}

/**
 * The operator's one-offs: release a cask nobody ever approved, or put back what a release
 * removed. rc 1 when nothing was released or restored.
 */
export async function gatekeeperAction(cfg: ApplyConfig, exec: Exec, action: "approve" | "revert", cask: string): Promise<{ lines: string[]; rc: 0 | 1 }> {
  const count = (lines: string[], re: RegExp) => lines.reduce((n, l) => n + Number(l.match(re)?.[1] ?? 0), 0);
  if (action === "revert") {
    const lines = await gkRevert({ exec, caskroom: "", prefix: "", stateDir: cfg.stateDir, ...realGates(exec) }, cask);
    return { lines, rc: count(lines, /restored quarantine on (\d+) file/) > 0 ? 0 : 1 };
  }
  const env = await gkEnv(cfg, exec);
  if (!env) return { lines: [`  ${cask}: cannot resolve brew --caskroom / --prefix — nothing released`], rc: 1 };
  const lines: string[] = [];
  const o: GkOptions = { dryRun: false, host: cfg.host, logFile: cfg.logFile, notify: makeNotify(cfg, exec, false, lines) };
  const released = await gkRelease(env, cask, o, "approve");
  lines.push(...released);
  // The cask's app bundles, under the same gates but for the one about the earlier version being approved (there is no earlier version to compare with here).
  const aenv = appEnv(env);
  const apps = await caskApps(aenv, cask);
  if (apps === undefined) lines.push(`  ${cask}: app bundle: brew info could not be read; the app bundle was not looked at`);
  // A cask brew has not installed has no version folder: a bundle of that name is not brew's, and approve leaves it alone.
  const installed = verDir(env, cask) !== undefined;
  if (apps?.length && !installed) lines.push(`  ${cask}: not installed by brew (no version folder); its app bundle ${apps.length === 1 ? "is" : "are"} left alone`);
  const bundles = apps?.length && installed ? await gkAppRelease(aenv, cask, apps, o, "approve") : undefined;
  if (bundles) lines.push(...bundles.log);
  if (!released.length && !bundles?.log.length && !(apps?.length && !installed) && apps !== undefined) lines.push(`  ${cask}: nothing quarantined to approve`);
  const c = await gkCheck(env, cask, o);
  lines.push(...c.log);
  return { lines, rc: count(released, /Gatekeeper — released (\d+) file/) > 0 || (bundles?.released ?? 0) > 0 ? 0 : 1 };
}

/**
 * Tailscale: a real run holds this host's sweep lock from before any pending check is read to the end of the run, released in a finally (two runs of one host never
 * decide the sweep at once). A run that cannot take it leaves tailscale alone: no turn check, no upgrade, no recovery, no write of its pending record; it only protects
 * the previous keg from cleanup.
 */
export async function applyHost(cfg: ApplyConfig, exec: Exec, fs: ApplyFs, opts: ApplyOptions): Promise<ApplyResult> {
  const ownerLock = opts.ownerLock ?? realOwnerLock;
  const brewMarker = { path: brewMarkerPath(cfg.stateDir), held: false };
  const sweepLock: { path: string; held: boolean | undefined; why: string } = { path: sweepLockPath(cfg.stateDir), held: undefined, why: "" };
  if (!opts.dryRun && (cfg.riskyKeepPrevious.some((q) => q.split("/").at(-1) === "tailscale") || cfg.releaseChecks?.some((c) => c.canaryOrder))) {
    try {
      sweepLock.held = await ownerLock.take(sweepLock.path);
      if (!sweepLock.held) sweepLock.why = "another run of this host holds the sweep lock";
    } catch (e) {
      sweepLock.held = false;
      sweepLock.why = `the sweep lock could not be taken (${e instanceof Error ? e.message : String(e)})`;
    }
  }
  const caskLock = { path: caskLockPath(cfg.stateDir), held: false };
  // The status file says "running" from the start of a real run, and "idle" however it ends: returned, thrown, or stopped by a signal (the stop task).
  const statusDir = opts.dryRun ? undefined : opts.statusDir;
  const statusStopOff = statusDir ? onStop(async () => markStatus(statusDir, "idle", cfg.host)) : undefined;
  try {
    if (statusDir) markStatus(statusDir, "running", cfg.host);
    return await osUpdateAfter(cfg, exec, fs, opts, await runApply(cfg, exec, fs, opts, sweepLock, brewMarker, caskLock));
  } finally {
    statusStopOff?.();
    if (statusDir) markStatus(statusDir, "idle", cfg.host);
    if (caskLock.held) await ownerLock.release(caskLock.path).catch(() => undefined);
    if (brewMarker.held) await ownerLock.release(brewMarker.path).catch(() => undefined);
    if (sweepLock.held) await ownerLock.release(sweepLock.path).catch(() => undefined);
  }
}

/**
 * The OS-update step (osupdate.ts) runs last, after the summary and last-run.json are written: a drain can wait for minutes and a restart ends the run.
 * Its lines follow the summary block, as the policy notes do; a failed token makes the rc 1. Cost of the order: its outcome is in the log and the rc,
 * not in the summary block, the brew line or last-run.json. Off unless apply.osUpdate.enabled.
 */
async function osUpdateAfter(cfg: ApplyConfig, exec: Exec, fs: ApplyFs, opts: ApplyOptions, res: ApplyResult): Promise<ApplyResult> {
  // A stop after last-run.json was written ends the run without this step: the file takes the run's real end.
  const late = async (failed: string[]) => {
    const rc = opts.cliRc?.() ?? (opts.isStopping?.() || execStopping() ? 1 : undefined);
    if (rc !== undefined || failed.length) await res.amendLastRun?.(rc ?? 1, [...res.failed, ...failed]);
  };
  if (!cfg.osUpdate.enabled || opts.isStopping?.() || execStopping()) {
    await late([]);
    return res;
  }
  // A finished run never becomes an abort for this step: a throw is its failure line and rc 1.
  let os: Awaited<ReturnType<typeof osUpdateStep>>;
  try {
    os = await osUpdateStep(exec, cfg.host, cfg.osUpdate, {
      dryRun: opts.dryRun,
      platform: opts.platform ?? process.platform,
      localHost: opts.localHost ?? hostname().split(".")[0]!,
      stateDir: cfg.stateDir,
      ...(opts.reloadOsUpdate ? { reload: opts.reloadOsUpdate } : {}),
      lock: opts.ownerLock ?? realOwnerLock,
      io: { read: async (p) => (fs.readState ? fs.readState(p) : Promise.reject(new Error("the fs has no readState"))), write: (p, t) => fs.writeFile(p, t), remove: (p) => fs.remove(p) },
    });
  } catch (e) {
    os = { line: `failed: ${shown(e instanceof Error ? e.message : String(e), 200)}`, log: [], failed: ["os:error"], flagged: false };
  }
  await late(os?.failed ?? []);
  if (!os) return res;
  const lines = ["", "--- os update ---", ...os.log, `  os: ${os.line}`];
  for (const l of lines) opts.onLine?.(l);
  const failed = [...res.failed, ...os.failed];
  return { ...res, log: [...res.log, ...lines], rc: os.failed.length ? 1 : res.rc, failed };
}

async function runApply(cfg: ApplyConfig, exec: Exec, fs: ApplyFs, opts: ApplyOptions, sweepLock: { path: string; held: boolean | undefined; why: string }, brewMarker: { path: string; held: boolean }, caskLock: { path: string; held: boolean }): Promise<ApplyResult> {
  const { dryRun } = opts;
  const now = opts.now ?? new Date();
  const today = day(now);
  const host = cfg.host;
  const specs = cfg.reviewers ?? (cfg.reviewer ? [cfg.reviewer] : []);
  const outage = { seen: false };
  const r = watchReviewer(opts.reviewer ?? (specs.length ? reviewerChain(specs.map(makeReviewer)) : unavailable), outage);
  const tb = opts.typeB ?? { upgrades: typeBUpgrades, awaiting: awaitingTapApproval };

  // Streamed: every line reaches the sink as it is pushed, so a run that hangs or is killed still
  // leaves its log behind.
  const log: string[] = [];
  // A command stopped for output over its bound (rc 125) fails like any other nonzero rc, and most callers print only the rc: this line says why.
  const cutNote = (argv: string[], res: ExecResult) => {
    if (res.truncated) log.push(`  ${argv.join(" ")}: ${res.err}`);
    return res;
  };
  const sink = opts.onLine;
  if (sink) {
    const push = log.push.bind(log);
    log.push = (...xs: string[]) => {
      for (const l of xs) sink(l);
      return push(...xs);
    };
  }
  const stamp = `${today} ${p2(now.getHours())}:${p2(now.getMinutes())}`;
  // A dry run's header does not carry the updater name, so the shadow parser never takes it for a run.
  const prevName = opts.previousUpdater ?? DEFAULT_COMPAT.previousUpdater;
  log.push(dryRun ? `=== oupdate dry run ${host} ${stamp} ===` : `=== oupdate-${prevName} ${host} ${stamp} ===`);
  if (dryRun) log.push("dry run: every check runs, and brew update too unless a live apply on this host is running its brew work (it refreshes Homebrew's own taps and changes no package); nothing is upgraded, restarted or cleaned, oUpdate writes only this log and the freshness record, and notices are logged only");
  else if (cfg.notify === undefined) log.push("notify: not configured (apply.notify) — notices are logged here, never sent");

  // The brew phase's bookkeeping, kept outside each step so a step that stops part-way still reports.
  const b = newBrewState(dryRun);
  const brewHeldBase = () => [...heldFromPinned(b.pinned), ...b.selfBun.flatMap((n) => [n, last(n)]), ...b.rcHeldNames];
  const brewHeld = () => [...cfg.caskExclude, ...brewHeldBase()];
  const npmFailed: string[] = [];

  // Every command goes through here: brew never auto-updates, and a timeout is a FAILED entry of
  // the current phase (the package, for an upgrade) that stops the current step. A soft command (a package's brew upgrade) is
  // the exception: its timeout is returned, the caller records it, and the run goes on to the next package.
  // Labels the restart step handed to their owner command: the stale-keg check never hands them again.
  const ownerHanded = new Map<string, string>();
  // Packages whose restart helper was still running as root after its bound (package → pid): no later step restarts them again this run.
  const helperRunning = new Map<string, number>();
  const helperWithheld: SeedWithheld = new Map();
  let phase: "brew" | "npm" = "brew";
  const x: Exec = async (argv, o = {}) => {
    const env = argv[0] === cfg.brew ? { HOMEBREW_NO_AUTO_UPDATE: "1", ...o.env } : o.env;
    const t0 = Date.now();
    const res = cutNote(argv, await exec(argv, { ...o, ...(env ? { env } : {}), timeoutMs: o.timeoutMs ?? cfg.timeoutMs }));
    // For the status file: what a failed brew update or upgrade said, by the token or the name the run fails it under.
    if (argv[0] === cfg.brew && (res.rc !== 0 || res.timedOut) && ["update", "upgrade", "reinstall"].includes(argv[1] ?? "")) {
      const said = res.timedOut ? { timedOutMs: o.timeoutMs ?? cfg.timeoutMs } : errorLines(res);
      if (said) for (const n of argv[1] === "update" ? ["update"] : argv.slice(2).filter((a) => !a.startsWith("-")).map((a) => a.split("/").at(-1)!)) b.failText.set(n, said);
    }
    // How long each upgrade took, so the limit can be set from measured runs.
    // A prefixed cask's reinstall (brew upgrade refuses it) is an upgrade for these purposes.
    const upgrading = argv[0] === cfg.brew && (argv[1] === "upgrade" || (argv[1] === "reinstall" && argv[2] === "--cask"));
    if (upgrading && !res.timedOut) {
      log.push(`  ${argv.slice(1).join(" ")}: ${Math.round((Date.now() - t0) / 1000)} s`);
      // An upgrade that ran to its end, whatever its rc, ends the run of consecutive time-box hits. One that never started (a release check that stopped before it) does not.
      b.capHits = 0;
    }
    if (res.timedOut && o.soft) {
      // Only a brew upgrade counts toward the breaker: a slow read (brew deps, launchctl, tailscale status) is not an upgrade that hit the time box.
      if (upgrading) b.capHits++;
      log.push(`  TIMEOUT after ${o.timeoutMs ?? cfg.timeoutMs} ms: ${argv.join(" ")} — killed with the processes seen under it; skipped, the run goes on`);
      return res;
    }
    if (res.timedOut) {
      const token = timeoutToken(argv[0] === cfg.brew ? ["brew", ...argv.slice(1)] : argv[0] === cfg.npm ? ["npm", ...argv.slice(1)] : argv);
      const lane = phase === "brew" ? b.failed : npmFailed;
      b.timeoutAt[phase].set(lane.length, `timeout:${basename(argv[0] ?? "?")}`);
      lane.push(token);
      // The brew lane fails it under the first name, the npm lane under the token.
      for (const k of [`timeout:${basename(argv[0] ?? "?")}`, token]) b.failText.set(k, { timedOutMs: o.timeoutMs ?? cfg.timeoutMs });
      log.push(`  TIMEOUT after ${o.timeoutMs ?? cfg.timeoutMs} ms: ${argv.join(" ")} — killed; ${phase} phase FAILED (${token})`);
      throw new PhaseTimeout();
    }
    return res;
  };
  const notify = makeNotify(cfg, exec, dryRun, log);
  const step = async (name: "brew" | "npm", label: string, f: () => Promise<void>) => {
    phase = name;
    try {
      await f();
    } catch (e) {
      if (!(e instanceof PhaseTimeout)) {
        const token = `error:${label.replaceAll(" ", "-")}`;
        (name === "brew" ? b.failed : npmFailed).push(token);
        log.push(`  ${label}: aborted (${e instanceof Error ? e.message : String(e)}) — ${name} phase FAILED (${token})`);
      }
      log.push(`phase ${name}: ${label} did not complete — continuing`);
    }
    await keepHelpers();
  };
  // A restart helper still running as root for a package with no pending record is written down as each step ends, so the next run
  // holds that package too (a package with a pending record carries its helper on the record). Never in a dry run.
  const helperSeedFile = join(cfg.stateDir, "helper-seeds.json");
  const keepHelpers = async () => {
    if (dryRun) return;
    try {
      // A key is carried by its record only while the record is still on disk: another run may have deleted it since this run loaded it, and then the file keeps the helper.
      const recorded = new Set<string>();
      for (const f of rcPending.keys()) if (await fs.exists(pendingPath(cfg.stateDir, f)).catch(() => false)) recorded.add(last(f));
      await saveHelperSeeds(fs, helperSeedFile, helperRunning, psStartTimeUtc, (key) => (!PKG_NAME.test(key) && !isOwnerArgvKey(key)) || recorded.has(key), helperWithheld, { take: realTakeLock, release: realReleaseLock });
    } catch (e) {
      log.push(`  WARNING: could not write ${helperSeedFile} (${e instanceof Error ? e.message : "error"})`);
    }
  };

  // Stuck state: read once, carried in memory, written once at the end (never in a dry run).
  const stuckFile = join(cfg.stateDir, "pending-state.tsv");
  let stuckState: string | undefined = "";
  if (!dryRun && (await fs.exists(stuckFile))) {
    stuckState = await fs.readFile(stuckFile);
    if (stuckState === undefined) log.push(`  WARNING: ${stuckFile} unreadable — stuck tracking off this run, the file is kept`);
  }
  let stuckDirty = false;
  let stuckBroken = false;
  // A cask exclusion applies to casks only: the brew lane filters casks itself (pendingFromOutdated holds them), and no other lane carries cask names.
  const track = (lane: string, pending: string[]): string[] | undefined => {
    if (dryRun) return [];
    if (stuckState === undefined) {
      stuckBroken = true;
      return undefined;
    }
    const t = trackStuck(stuckState, lane, pending, { today, after: cfg.stuckAfter });
    stuckState = t.state;
    stuckDirty = true;
    if (t.stuck.length) log.push(`  STUCK [${lane}]: ${t.stuck.join(" ")} — pending ${cfg.stuckAfter}+ consecutive runs`);
    return t.stuck;
  };

  const waiterEnv: WaiterEnv = {
    // Not `x`: a timed-out --holder probe is an answer the handoff acts on (it hands off, as
    // the previous updater did), not a stop of the stale-keg step.
    exec: async (argv, o = {}) => cutNote(argv, await exec(argv, { ...o, timeoutMs: o.timeoutMs ?? cfg.timeoutMs })),
    exists: fs.exists,
    readFile: async (p) => {
      const t = await fs.readFile(p);
      if (t === undefined) throw new Error(`cannot read ${p}`);
      return t;
    },
    remove: fs.remove,
    mtimeDay: fs.mtimeDay,
    spawnDetached: fs.spawnDetached,
  };
  // The launchctl label queries: not `x` either, a timed-out query falls back to the plist name.
  const kegEnv: KegEnv = { exec: x, query: waiterEnv.exec, restartExec: waiterEnv.exec, spawnDetached: fs.spawnDetached, isDir: fs.isDir, exists: fs.exists, listDir: fs.listDir, home: fs.home, uid: fs.uid };
  const tbEnv: TypeBEnv = {
    brew: async (args) => {
      const res = await x([cfg.brew, ...args]);
      return { rc: res.rc, out: res.out };
    },
    brewInfo: async (name) => {
      const res = await x([cfg.brew, "info", "--json=v2", name]);
      if (res.rc !== 0) return undefined;
      try {
        return (JSON.parse(res.out) as { formulae?: unknown[] }).formulae?.[0] as BrewFormulaInfo | undefined;
      } catch {
        return undefined;
      }
    },
    cellar: async (name) => {
      const res = await x([cfg.brew, "--cellar", name]);
      return res.rc === 0 ? res.out.trim() : "";
    },
    readFile: fs.readFile,
    git: gitVia(x),
    ruby: portableRuby(x, cfg.brew, (p) => fs.isExecutable(p)),
  };
  const tbOpts: TypeBOptions = { officialTaps: cfg.officialTaps, host, logFile: cfg.logFile, notify, caps: cfg.caps, reviewBudgetMs: cfg.reviewBudgetMs, upstreamTaps: cfg.upstreamTaps, allowPrerelease: cfg.allowPrerelease };

  // `said` (a restart step's last line, already cleaned) goes into the notice only: b.failed and the log line keep the bare name, other code compares it.
  const brewFailed = async (name: string, said?: string) => {
    b.failed.push(name);
    b.flagged = true;
    log.push(`  ${name}: FAILED — continuing`);
    await notify(`${host} brew FAILED: ${name}${said ? `: ${said}` : ""}; log: ${cfg.logFile ?? "-"}`);
  };
  let quarantined: DeferredService | undefined;
  for (const s of cfg.deferred) if (!quarantined && (await fs.exists(s.quarantineFile))) quarantined = s;
  // The previous version of each risky package (tailscale) is kept for good: no install cleanup at all on a host that has a risky list (brew's periodic cleanup after any upgrade would remove it), and
  // the run's own cleanup always leaves those packages out. A release check keeps its formula's previous keg the same way: no install cleanup at all then (brew's periodic
  // cleanup after any upgrade would remove it too); the run's own cleanup step skips that formula.
  // Brew's own cleanup after an install is off for every upgrade: the old keg stays so running processes keep their binary until the restarts are done, and the run's closing cleanup removes it.
  const installEnv = { HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK: "1", HOMEBREW_NO_INSTALL_CLEANUP: "1" };

  // Release checks: the upgrades whose check has not decided (this run's and any a stopped run left),
  // and the staleOwners jobs of their previous kegs, restarted inline before the check.
  const rcEnv: ReleaseEnv = {
    // A rollback changes a keg: every restart recorded so far is out of date (release-checks.ts rollback).
    kegsChanged: (formula) => {
      if (restartOpts.restartedTargets.size) log.push(`  release check ${formula}: a rollback changes a keg, so the restarts recorded earlier this run are void and the next check restarts its owners itself`);
      restartOpts.restartedTargets.clear();
      restartOpts.restartedPids.clear();
    },
    exec: async (argv, o = {}) => cutNote(argv, await exec(argv, { ...o, ...(argv[0] === cfg.brew ? { env: { HOMEBREW_NO_AUTO_UPDATE: "1", ...o.env } } : {}), timeoutMs: o.timeoutMs ?? cfg.timeoutMs })),
    brew: cfg.brew, stateDir: cfg.stateDir, host, logFile: cfg.logFile,
    // Missing is the only "none": a state file or directory that is there but unread throws.
    readFile: fs.readState ?? (async (p) => {
      const t = await fs.readFile(p);
      if (t === undefined && (await fs.exists(p))) throw new Error(`cannot read ${p}`);
      return t;
    }),
    writeFile: fs.writeFile, remove: fs.remove, isDir: fs.isDir, listDir: fs.listState ?? fs.listDir,
    ...(fs.realPath ? { realPath: fs.realPath } : {}), ...(fs.isSymlink ? { isSymlink: fs.isSymlink } : {}), ...(fs.kind ? { kind: fs.kind } : {}), riskyKeep: cfg.riskyKeepPrevious.map((q) => q.split("/").at(-1)!),
    notify, log, stamp,
  };
  const ownerLock = opts.ownerLock ?? realOwnerLock;
  const rcPending = new Map<string, PendingCheck>();
  // A stop part-way through a step writes the seeds too (the step's own save would not be reached); registered once rcPending exists, which the covered check reads.
  const seedStopOff = dryRun ? undefined : onStop(async () => keepHelpers());
  /** Formulae whose pending record is unreadable: held from upgrades, their kegs kept from cleanup. */
  const rcBroken: string[] = [];
  // A root-copy host leaves tailscale alone (leavesTailscaleAlone): an open tailscale check is set aside untouched, so no step below recovers, restarts, queues, verifies or records for it.
  const rcOpenLeft = new Map<string, PendingCheck>();
  for (const p of await loadPending(rcEnv, log, rcBroken, (cfg.releaseChecks ?? []).map((c) => shortName(c.formula)))) (setsAsideOpenRecord(cfg, p) ? rcOpenLeft : rcPending).set(p.formula, p);
  // A run without the sweep lock does not touch the tailscale check at all (no recovery, no write of its record, nothing from the stale-keg step): it is left out of
  // this run's pending set, and the cleanup protection below is all it does.
  if (sweepLock.held === false) for (const k of [...rcPending.keys()]) { const c = findCheck(cfg.releaseChecks, k); if (c?.builtin || c?.canaryOrder) rcPending.delete(k); }
  // A restart helper an earlier run left running as root (its record names the pid and start time): held for this run too.
  // The set-aside tailscale record's helper counts too: a root restart still running from before the setting holds the waiter for other owners, as it did (the record itself is never written).
  seedHelpers([...rcPending.values(), ...rcOpenLeft.values()], helperRunning, helperStartTime);
  await loadHelperSeeds(fs, helperSeedFile, helperRunning, psStartTimeUtc, helperWithheld, log).catch((e) => log.push(`  WARNING: ${helperSeedFile} not read (${e instanceof Error ? e.message : "error"})`));
  const rcThisRun = new Set<string>();
  const rcUnchecked = new Map<string, { owners: string[]; name: string; ran?: boolean }>();
  const rcJobs = new Map<string, QueuedOwner[]>();
  const rcRemovedJobs = new Map<string, QueuedOwner[]>();
  const rcReadFailed = new Set<string>();
  const st: RunState = { rcScanned: false, rcUnresolved: new Set(), rcReported: new Set(), rcLatched: new Map(), rcScannedRacks: new Map(), waiterDeferred: "", waiterStarted: false, owners: { note: "", busy: new Set(), failed: new Set() } };
  /** Owner jobs by target, the later ones added. */
  const mergeOwners = (a: readonly QueuedOwner[], add: readonly QueuedOwner[]) => [...a, ...add.filter((q) => !a.some((o) => o.target === q.target))];
  /** Removes a formula's registered stop task (its owed after). */
  const rcStopOff = new Map<string, () => void>();
  const stoppingNow = () => !!opts.isStopping?.() || execStopping();
  /**
   * after is owed: not run yet, and either the verdict says run (whether or not a before is
   * configured) or, with no verdict yet, before ran or the upgrade started (with no before: a run
   * that dies before its verdict still runs after). A "skip" verdict owes none.
   */
  const afterOwed = (p: PendingCheck) => !p.afterRan && p.after !== "skip" && (p.beforeRan || !!p.upgradeStarted || p.after === "run");
  /**
   * A signal after before ran (or the upgrade started) must not leave the host off: the stop path
   * runs after (past the stop, forced) before oupdate exits, unless the record's verdict says
   * "skip". It only records that after ran: the record stays, and the next run resumes it from its
   * last step.
   */
  const oweAfter = (p: PendingCheck) => {
    const rc = findCheck(cfg.releaseChecks, p.formula);
    if (!rc?.after || dryRun || rcStopOff.has(p.formula)) return;
    rcStopOff.set(p.formula, onStop(async (lg) => {
      if (p.after === "skip") {
        lg(`  release check ${p.formula}: stopped — after not run (the verdict leaves the host as before left it)`);
        return;
      }
      if (!afterOwed(p)) return;
      // A root restart process still running (oupdate cannot signal it): the host is not put back in rotation; after stays owed on the record.
      const rootRestart = liveRestartPid(helperRunning, p.formula, ownerArgvs(cfg.staleOwners, [...(rc.owners ?? []), ...(p.owners ?? []).map((q) => q.label)]));
      if (rootRestart !== undefined) {
        lg(`  release check ${p.formula}: stopped — after not run: a restart process (pid ${rootRestart}) is still running as root, after stays owed to the next run (log only: the withheld count does not move on the stop path)`);
        return;
      }
      const lines: string[] = [];
      const ok = await runHook({ ...rcEnv, exec: (a, o = {}) => rcEnv.exec(a, { ...o, force: true }), log: lines, notify: async () => {} }, rc, "after", p);
      for (const l of lines) lg(l);
      lg(`  release check ${p.formula}: stopped — after ${ok ? "ran" : "FAILED, owed by the next run"}`);
      if (ok) {
        p.afterRan = true;
        await savePending(rcEnv, p);
      }
    }));
  };
  /**
   * A record without its installed version (a killed run, a brew upgrade that exited nonzero after
   * installing, a version query that failed): read it again, so the stale-keg scan retires the
   * previous keg and the owner still on it is restarted before the check.
   */
  const recoverTo = async (p: PendingCheck, said: string) => {
    // A check no longer configured is dropped by the release phase under the sweep lock: a save of this run's snapshot here, before that lock, could cover a newer record of a run of the old config.
    // Its installed version is still read, in memory only, so the stale-keg scan sees the previous keg and an owner still on it is restarted before the record is dropped.
    const removed = !findCheck(cfg.releaseChecks, p.formula);
    try {
      // An upgrade that changed nothing is never taken for one by a later version change.
      if (!p.to && !p.ended && p.from && !p.unchanged) {
        const v = await brewView(rcEnv.exec, cfg.brew, p.full, kegDirFor(rcEnv));
        if (removed) {
          // The opt link alone, as the live built-in check reads it: brew's `current` falls back to linked_keg or the one installed keg when the link cannot be read, and a version
          // inferred from that would retire a keg still wanted and drop the record. An unread (or bad) link keeps the record, flagged.
          if (v?.optState === "ok" && v.opt) {
            if (v.opt !== p.from) p.to = v.opt;
          } else rcReadFailed.add(p.formula);
          return;
        }
        // The tailscale check reads the version from the opt link alone: brew's fallback links never name it (adoptInstalled).
        if (findCheck(cfg.releaseChecks, p.full)?.builtin) await adoptInstalled(rcEnv, p, v, () => savePending(rcEnv, p));
        else if (v?.current && v.current !== p.from) p.to = v.current;
        if (p.to && p.to !== p.from) {
          p.upgraded = true;
          await savePending(rcEnv, p);
          log.push(`  release check ${p.formula}: ${said} ${p.from} → ${p.to} — checked this run`);
        }
      }
    } catch (e) {
      rcReadFailed.add(p.formula);
      log.push(`  WARNING: release check ${p.formula}: its record could not be updated (${e instanceof Error ? e.message : String(e)})`);
    }
  };
  if (!dryRun) {
    for (const p of rcPending.values()) {
      await recoverTo(p, "a stopped run upgraded");
      oweAfter(p);
    }
  }
  // The keg an unfinished check's owners must run: the candidate, or after a rollback the restored
  // version. Every other keg of its rack is one they must leave (the previous one, any older retained
  // one, the removed candidate).
  const expectedKeg = (p: PendingCheck) => join(p.rack, p.rolledBack ? p.from : p.to!);
  const releaseRacks = () => new Map([...rcPending].filter(([key, p]) => p.to && p.from && p.rack && !p.ended && !st.rcLatched.has(key)).map(([, p]) => [p.rack, expectedKeg(p)] as const));
  /** A keg of the record's rack other than the one its owners must run. */
  const retiredFor = (p: PendingCheck, keg: string) => dirname(keg) === p.rack && keg !== expectedKeg(p);
  /** Gated formulae outdated (held ones too) or not installed this run: an upgrade that depends on one waits. */
  const gatedOutdated: string[] = [];
  const sweepGated = new Map<string, string>();
  const clock = opts.ownerClock ?? { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), httpStatus: realHttpStatus };
  const restartOpts = {
    deferred: cfg.deferred, helper: cfg.restartHelper, labelRestart: cfg.labelRestart, staleKegUnlisted: cfg.staleKegUnlisted, detachedLog: join(cfg.stateDir, "restart.log"), ownerHanded, helperRunning,
    staleOwners: cfg.staleOwners, log,
    // The services this run restarted onto the new keg (the restart step's daemons, and the stale-keg step's restarts that answered 0, never one with a delayed restart still to come):
    // the release check's owner restart onto the new version does not restart them again, it verifies them. A rollback empties both (rcEnv.kegsChanged).
    restartedTargets: new Set<string>(),
    restartedPids: new Map<string, string>(),
    deferredTargets: new Set<string>(),
    // The busy gate (restart-gate.ts): every restart of a Tailscale daemon made through these options asks it; the rollback passes ungated.
    ...(cfg.tailscaleBusyCheck ? { busyGate: cfg.tailscaleBusyCheck } : {}),
    // A root-copy host never restarts tailscale through these options (the restart step, the rollback's restored phase): restarts.ts skips it.
    ...(cfg.tailscaleRootCopy ? { rootCopy: true } : {}),
  };

  const record = makeRunRecord({ fs, stateDir: cfg.stateDir, host, now, stamp, dryRun, log });
  const rt: RunCtx = {
    opts, cfg, fs, exec, dryRun, now, host, r, outage, tb, log, stamp, b, brewHeld, brewHeldBase, record, x, notify, step, tbEnv, tbOpts, brewFailed, quarantined, installEnv,
    rcEnv, rcPending, rcOpenLeft, rcBroken, rcThisRun, rcUnchecked, rcJobs, rcRemovedJobs, rcReadFailed, mergeOwners, rcStopOff, stoppingNow, afterOwed, oweAfter, expectedKeg, retiredFor, gatedOutdated, sweepGated, sweepLock,
    fresh: makeFreshCollector(), ownerLock, brewMarker, clock, restartOpts, waiterEnv, kegEnv, ownerHanded, helperRunning, helperWithheld, track, recoverTo, releaseRacks, npmFailed, st,
  };

  // One tiny request to the reviewer before any review (reviewer-health.ts): said in the log and the notice, never a gate.
  rt.reviewerLine = await reviewerHealthLine(r);
  if (rt.reviewerLine) {
    log.push(`reviewer: ${rt.reviewerLine}`);
    try {
      await notify(`${host}: reviewer: ${rt.reviewerLine}`);
    } catch (e) {
      log.push(`  warning: the reviewer notice could not be sent (${e instanceof Error ? e.message : String(e)})`);
    }
  }

  // ── pre-flight, report only and only in a dry run (preflight.ts): a real run never probes or refuses ──
  if (dryRun && !opts.skipPreflight) {
    const pf = await preflight(cfg, exec);
    log.push(...pf.lines.map((l) => `dry-run: ${l}`));
    log.push(`dry-run: preflight (report only, nothing is refused): ${pf.wouldRefuse.length ? `would refuse — ${pf.wouldRefuse.join("; ")}` : "would not refuse"}`);
  }

  // ── waiter report: a drain a dead waiter left behind is recovered before any long brew build ──
  await step("brew", "waiter report", async () => {
    const notes: string[] = [];
    // The armed waiters are said first, in a dry run too (waiterReport below says nothing in one).
    for (const s of cfg.deferred) log.push(`${dryRun ? "dry-run: " : ""}${await waiterArmed(waiterEnv, s)}`);
    for (const s of cfg.deferred) {
      const n = await waiterReport(waiterEnv, s, dryRun);
      if (n) notes.push(n);
    }
    // The owner restart waiter's last outcome, and the labels it failed (not queued again).
    if (cfg.staleOwners?.length) {
      st.owners = await ownerWaiterReport(fs, ownerDir(cfg.stateDir), dryRun);
      if (st.owners.note) notes.push(st.owners.note);
    }
    b.waiterNote = notes.join("; ");
  });

  // ── brew ──
  // A live run records that its brew work is under way (a dry run that sees it skips its own brew update). Never a failure: a marker that cannot be taken or written is logged and the run goes on
  // without one. The take waits a little (below, 160 ms at most) when a dry run's probe holds the lock for an instant.
  if (!dryRun) {
    try {
      // A dry run's probe holds a shared lock for an instant, which refuses this take: a few more tries, a very short wait apart (the one wait a live run makes for it, 160 ms at most).
      for (let n = 1; ; n++) {
        brewMarker.held = await ownerLock.take(brewMarker.path);
        if (brewMarker.held || n >= BREW_MARKER_TRIES) break;
        await clock.sleep(BREW_MARKER_WAIT_MS);
      }
      if (!brewMarker.held) log.push("brew marker: not recorded (another process holds it, perhaps another live run); a dry run beside this run may run its own brew update");
    } catch (e) {
      log.push(`brew marker: not recorded (${e instanceof Error ? e.message : String(e)}); a dry run beside this run may run its own brew update`);
    }
  }
  // Before anything upgrades: a cask an earlier run left half way gets a working copy again, even in a run whose brew update fails.
  await step("brew", "cask recovery", async () => {
    // Only where there is something to keep or to finish.
    if (dryRun || !(cfg.postUpgradeCheck || (await fs.listDir(`${cfg.stateDir}/cask-keep`)).length)) return;
    try {
      rt.caskLock = caskLock.held = await ownerLock.take(caskLock.path);
      if (!caskLock.held) log.push("kept cask copies: another run holds them, so nothing is kept or put back in this one");
    } catch (e) {
      log.push(`kept cask copies: their lock could not be taken (${e instanceof Error ? e.message : String(e)}), so nothing is kept or put back in this run`);
    }
    await recoverCasks(rt);
  });
  await step("brew", "brew", async () => {
    try {
      await brewSection(rt);
    } finally {
      b.sectionDone = true;
      b.flaggedAtSection = b.flagged;
    }
  });
  // Run for whatever was upgraded, even when the brew step stopped part-way.
  await step("brew", "relink and restart", async () => {
    if (dryRun || !b.upgraded.length) return;
    // Counted upgraded (a Type A version mismatch is not): its summary note, before anything here can fail.
    for (const n of b.upgraded) {
      if (!rcUnchecked.has(last(n))) continue;
      log.push(`restart: ${last(n)} not restarted — upgraded unchecked, its owner is not loaded`);
      b.rcNotes.push(`${last(n)} upgraded unchecked, owner not loaded`);
    }
    // The built-in tailscale check's formula whose opt link is bad or unread is neither relinked nor restarted here: `brew link` links the newest keg left, not the authorized one, and a
    // daemon restarted onto a bad link stays down if the rollback is then refused. Both are left to its release check (its rollback and its owner restart). Residual: brew's own link step
    // failing while the opt link cannot be read at once leaves the prefix links missing until the check decides (docs/tailscale-upgrades.md).
    const relinkable: string[] = [];
    const skipped = new Set<string>();

    for (const n of b.upgraded) {
      if (findCheck(cfg.releaseChecks, n)?.builtin && (await brewView(rcEnv.exec, cfg.brew, n, kegDirFor(rcEnv)))?.optState !== "ok") {
        log.push(`  ${last(n)}: the opt link is not read as on a keg — not relinked or restarted here, left to its release check`);
        b.rcNotes.push(`${last(n)} not relinked or restarted, opt link not on a keg (left to its release check)`);
        b.flagged = true;
        skipped.add(n);
        continue;
      }
      // A release other than the one the sweep authorized (brew moved on between the decision and the install): the rollback is the only step that may touch its links, and its owner restart the only restart.
      // Only while its release check is configured: with the check removed from the config the release phase drops the record with no rollback (once its sweep record is removed; until then it is kept and flagged), so nothing else would ever relink it.
      if (findCheck(cfg.releaseChecks, n) && rcPending.get(last(n))?.unauthorized) {
        log.push(`  ${last(n)}: installed a release that is not the one decided on — not relinked or restarted here, left to its release check`);
        b.rcNotes.push(`${last(n)} not relinked or restarted, not the release decided on (left to its release check)`);
        b.flagged = true;
        skipped.add(n);
        continue;
      }
      relinkable.push(n);
    }
    const rl = await relinkUpgraded(kegEnv, relinkable, { brew: cfg.brew, log });
    b.relinkNote = rl.note;
    // A formula upgraded unchecked (its owner unloaded on purpose) is never restarted: no kickstart, helper or owner command.
    await restartUpgraded({ exec: x, restartExec: waiterEnv.exec, exists: fs.exists, spawnDetached: fs.spawnDetached, home: fs.home, uid: fs.uid }, b.upgraded.filter((n) => !rcUnchecked.has(last(n)) && !skipped.has(n)), {
      ...restartOpts,
      into: b.restarted,
    });
    if (b.restarted.length) log.push(`restarted: ${b.restarted.join(" ")}`);
    // A package whose restart was not made cleanly keeps its old keg through the run's cleanup: a process may still run from it.
    for (const n of b.upgraded) {
      const k = last(n);
      const entry = b.restarted.find((e) => e.startsWith(`${n}(`));
      if (rcUnchecked.has(k) || skipped.has(n) || (entry !== undefined && entry !== `${n}(sys)` && entry !== `${n}(user)`)) b.keepKegs.add(k);
      else b.keptClean.add(k);
    }
    b.restartStepDone = true;
  });
  await step("brew", "cleanup", async () => {
    if (!dryRun && b.started && !b.noBrew) await cleanup(rt);
  });
  await step("brew", "deferred casks", async () => {
    await appListCheck(rt);
    await casksSection(rt);
  });
  await step("brew", "app bundles", () => appBundlesSection(rt));
  await step("brew", "release binaries", () => releaseBinariesSection(rt));
  await step("brew", "stale-keg check", () => staleKegStep(rt));
  await step("brew", "release checks", () => releaseChecksSection(rt));
  await step("brew", "tailscale record", () => recordVersionInUse(rt));
  await step("brew", "ordered check records", () => recordOrderedInUse(rt));
  // The keg moved, but the daemon launchd runs may be a pinned copy outside it: report it, never touch it (pinned-daemon.ts).
  await step("brew", "pinned daemon", async () => {
    // A root-copy host is reported whether or not the keg moved this run (a run that holds the upgrade does not move it).
    const pkg = b.upgraded.find((n) => n.split("/").at(-1) === "tailscale") ?? (cfg.tailscaleRootCopy ? "tailscale" : undefined);
    if (!pkg) return;
    // Every read here is soft and short: a hung one is a missing answer, never a failed brew phase.
    const ask: Exec = (argv, opts) => x(argv, { ...opts, soft: true, timeoutMs: PINNED_READ_TIMEOUT_MS });
    const keg = (await brewView(ask, cfg.brew, pkg))?.current;
    b.pinnedDaemonNote = await pinnedDaemonNote({ ask, exists: fs.exists, readFile: fs.readFile, ...(fs.realPath ? { realPath: fs.realPath } : {}), home: fs.home, uid: fs.uid, tailscale: TAILSCALE }, { brew: cfg.brew, keg, ...(cfg.tailscaleRootCopy ? { rootCopy: cfg.tailscaleRootCopy } : {}) });
    if (b.pinnedDaemonNote) log.push(`  ${pkg}: ${b.pinnedDaemonNote}`);
  });
  await step("brew", "linkage check", async () => {
    if (b.noBrew) return;
    const l = await linkageCheck(kegEnv, { brew: cfg.brew, host, logFile: cfg.logFile, notify, log });
    // Reinstall what the check names (never a pinned or held formula), then test those names again; the note says what is left.
    // A formula that only links a library it does not declare is named after it: a note, never a failure or a reinstall.
    b.linkageNote = [await linkageRepair(rt, l.bad, l.note), l.undeclared].filter(Boolean).join("; ");
  });
  // The last step that can run a brew install, upgrade, reinstall or relink is done (the linkage repair's reinstall is the last one: brewSection, relink and restart, deferred
  // casks, the release checks' upgrade and rollback, then this): the marker goes. The steps below do not install, upgrade or relink; a named cleanup of old kegs (`brew cleanup <formula>`, after the restarts) runs after the marker goes, and removes only what an install left behind.
  if (brewMarker.held) {
    brewMarker.held = false;
    await ownerLock.release(brewMarker.path).catch(() => undefined);
  }
  await step("brew", "runtime restarts", () => runtimeRestartStep(rt));
  await step("brew", "firewall allow", async () => {
    if (b.noBrew || !cfg.firewallAllow.length || process.platform !== "darwin") return;
    log.push("", "--- firewall allow ---");
    b.firewall = await firewallAllow({ exec: x, exists: fs.exists, platform: process.platform }, cfg.firewallAllow, { dryRun, log });
  });
  await step("brew", "stuck tracking", async () => {
    if (dryRun || b.noBrew) return;
    // A failed brew update (a non-zero exit or a timeout) ended the brew phase before the holds were read (pins, self-bun, release
    // checks, running casks): the brew lane's stuck tracking is skipped, so this run counts toward no streak. Other lanes keep their own rows.
    if (b.updateFailed || b.holdsUnread) {
      log.push(`stuck tracking skipped: ${b.updateFailed ? "brew update failed" : "a brew call timed out before the holds were read"}, nothing was checked this run`);
      return;
    }
    const q = await x([cfg.brew, "outdated", "--json=v2", "--greedy-auto-updates", ...(b.fetchHead ? ["--fetch-HEAD"] : [])]);
    const formulae = q.rc === 0 ? pendingFromOutdated(q.out, brewHeldBase(), "formulae") : undefined;
    // A prefixed cask (cask-prefix.ts) is never in brew's pending answer: it is added while it is still behind.
    const prefixedLeft = [...b.prefixed.values()].filter((p) => !b.casksUp.includes(p.name) && !brewHeld().some((h) => h === p.name || h.split("/").at(-1) === p.name)).map((p) => `${p.name}=${p.version}`);
    const casks = q.rc === 0 ? pendingFromOutdated(q.out, brewHeld(), "casks")?.concat(prefixedLeft) : undefined;
    if (formulae === undefined || casks === undefined) {
      await brewFailed("pending-query");
      return;
    }
    // Held on purpose (apply.heldByDesign): reported here, never tracked, so never counted as stuck. An exact match on the whole name
    // brew prints: a tap-qualified entry matches only that tap's package, a bare entry only a bare (core) name.
    const nameOf = (item: string) => item.slice(0, item.indexOf("="));
    const byDesign = (item: string) => cfg.heldByDesign.includes(nameOf(item));
    const design = [...formulae, ...casks].filter(byDesign);
    if (design.length) log.push(`  held by design (not counted as stuck): ${design.join(" ")}`);
    // Waiting on something outside the update, not failing: a cask with a process running from it (it goes when the process
    // ends), a formula the review cannot read. Reported in the summary and logged here; never counted as stuck. An exact match
    // on the name brew prints, and a cask only against the running casks, a formula only against the unreadable formulas.
    const waitingFormula = (item: string) => b.unreadable.includes(nameOf(item));
    const waitingCask = (item: string) => [...b.casksRunning, ...b.casksIdleWait, ...b.casksMarked, ...b.casksBack].includes(nameOf(item));
    const waiting = [...formulae.filter((i) => !byDesign(i) && waitingFormula(i)), ...casks.filter((i) => !byDesign(i) && waitingCask(i))];
    if (waiting.length) log.push(`  waiting, not stuck (a process is running from it, or the reviewer cannot read the formula): ${waiting.join(" ")}`);
    // Held because the host is busy (config tailscaleBusyCheck): waiting on the host, not failing.
    const busyHeld = (item: string) => b.busyHeld.includes(nameOf(item));
    const busyWaiting = formulae.filter((i) => !byDesign(i) && !waitingFormula(i) && busyHeld(i));
    if (busyWaiting.length) log.push(`  waiting, not stuck (this host is busy): ${busyWaiting.join(" ")}`);
    // Held because its before said not now (release check): waiting on the host too, with a line of its own.
    const notNowHeld = (item: string) => b.notNowHeld.includes(nameOf(item));
    const notNowWaiting = formulae.filter((i) => !byDesign(i) && !waitingFormula(i) && notNowHeld(i));
    if (notNowWaiting.length) log.push(`  waiting, not stuck (its before said not now): ${notNowWaiting.join(" ")}`);
    const s = track("brew", [...formulae.filter((i) => !byDesign(i) && !waitingFormula(i) && !busyHeld(i) && !notNowHeld(i)), ...casks.filter((i) => !byDesign(i) && !waitingCask(i))]);
    if (s !== undefined) b.stuck = s;
  });

  // ── npm ──
  // The phase's record is ours and its lines are the run's: a stop part-way keeps both.
  const npmRun: NpmRun = { log, pending: [], upgraded: [], failed: [], held: [], errored: false };
  const npmStatus = await npmStep(rt, npmRun);
  const bunRun: NpmRun = { log, pending: [], upgraded: [], failed: [], held: [], errored: false };
  const bunStatus = await bunStep(rt, bunRun);
  const ccPart = await claudeCodeStep(rt);
  const plugins = await pluginsStep(rt);
  const pi = await piPackagesStep(rt);
  const installers = await installersStep(rt);
  const models = await modelsStep(rt);
  await postUpgradeChecks(rt, npmRun);

  if (stuckDirty && stuckState !== undefined) {
    try {
      await fs.writeFile(stuckFile, stuckState);
    } catch (e) {
      log.push(`  WARNING: could not write ${stuckFile} (${e instanceof Error ? e.message : "error"})`);
      b.failed.push("stuck-state-not-saved");
    }
  }
  if (stuckBroken) b.failed.push("stuck-state-unreadable");

  await keepHelpers();
  seedStopOff?.();
  return finishRun(rt, { npmRun, npmStatus, ccPart, prevName, plugins, pi, models, installers, bun: { run: bunRun, status: bunStatus } });
}
