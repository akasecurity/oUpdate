// The tail of the host apply run (run.ts drives it): the stale-keg check, the npm phase, the Claude Code native
// update, the post-upgrade checks and the closing summary and notice.

import { basename, dirname, join, resolve } from "node:path";
import { userInfo } from "node:os";
import { groupAlive, isStopping as execStopping, LOG_ONLY } from "./exec.ts";
import { containersLane } from "./containers.ts";
import { loadKept, saveKept } from "./kept-kegs.ts";
import { composeChecksStore, composeStep, keptFailureParts } from "./compose-local.ts";
import { claudePluginsLane, type PluginLaneResult } from "./claude-plugins.ts";
import { piPackagesLane } from "./extensions/pi.ts";
import { modelNotices } from "./model-notices.ts";
import { readApiKey } from "../adapters/reviewer/key.ts";
import { piPinLane } from "./extensions/pin.ts";
import { chunkedReview } from "./chunked.ts";
import type { TreeLimits, TreeSide } from "./tree.ts";
import { staleKegCheck } from "./kegs.ts";
import { MAS_NOT_CHECKED } from "./summary-text.ts";
import { DEFAULT_FRESHNESS, behindList, daysBetween, freshnessRows, isDay, oneLine, recordFreshness, type Behind, type FreshKind } from "./freshness.ts";
import { isoZone, lastOkOf, lastRunPath, okToday, writeLastRun } from "./last-run.ts";
import { reportNewVersions } from "./new-versions.ts";
import type { FailNote } from "./fail-text.ts";
import { heldItems, wayBackOf, writeStatus } from "./status.ts";
import { diskOf, nextRun } from "./status-machine.ts";
import { modelsStatus } from "./status-models.ts";
import { npmSection, type NpmRun } from "./npm.ts";
import { readNewDependency } from "./npm-newdep.ts";
import { bunGlobalSection } from "./bun-global.ts";
import { npmRegistry } from "../adapters/ecosystem/npm.ts";
import { ownerDir, queueOwners } from "./owner-waiter.ts";
import { findCheck, loadPending, ownerPendingOf, pendingText, savePending } from "./release-checks.ts";
import { handoffResult } from "./waiter.ts";
import { assembleBrew, gkEnv } from "./run-brew.ts";
import { PhaseTimeout, last, uniq, type ApplyResult, type RunCtx, orderedFormulas } from "./run-ctx.ts";
import { dropKept, markFailedCheck, markRolledBack, putCaskBack, readRecord, recordedCasks, settleCask, type Settled } from "./cask-back.ts";
import { leavesTailscaleAlone } from "./tailscale-root-copy.ts";
import { gkPending, gkState } from "./gatekeeper.ts";

/** The failed token of a compose failed-check state that could not be read or written; a service token is compose:<name>. */
const STATE_TOKEN = "compose-state";

/** An owner restart still ahead of a record: the one predicate of the early take, the removed-record lock term and the held owners. */
const aheadOf = (p: Parameters<typeof ownerPendingOf>[0]) => ownerPendingOf(p) && !p.restoredOwnerRestarted;

export async function staleKegStep(rt: RunCtx): Promise<void> {
  const { opts, dryRun, host, log, b, notify, cfg, fs, rcEnv, rcPending, rcJobs, rcRemovedJobs, mergeOwners, kegEnv, recoverTo, releaseRacks, ownerHanded, helperRunning, waiterEnv, track, st } = rt;
  if (b.noBrew) return;
  // This run's upgrades whose installed version was not read right after them.
  if (!dryRun) for (const p of rcPending.values()) await recoverTo(p, "the upgrade installed");
  // A config that no longer lists tailscale takes no sweep lock at the start: a tailscale record of a check it dropped with an owner restart ahead is decided under the lock all the same, so the lock is taken here, before the scan
  // (not for an ended, unchanged or no-from record, or one whose owners were restarted, and not when brew did not run: this step returns first). Released with the one taken at the start, in applyHost's finally.
  // Taken: the scan restarts its owners and the record is dropped under the lock; not taken: the scan only reports and the record is kept, flagged.
  if (!dryRun && rt.sweepLock.held === undefined && [...rcPending.values()].some((p) => !findCheck(cfg.releaseChecks, p.formula) && p.rack && basename(p.rack) === "tailscale" && aheadOf(p))) {
    let took = false;
    try {
      rt.sweepLock.held = await rt.ownerLock.take(rt.sweepLock.path);
      took = rt.sweepLock.held;
      if (!rt.sweepLock.held) rt.sweepLock.why = "another run of this host holds the sweep lock";
      else {
        // The records were read before this take: a run of the old config that finished a rollback and released the lock in between left the record changed, and a scan
        // on the version this run recovered would treat a restored keg as retired. Each is read again (the same `only` load as the release phase); any change, or a
        // record that cannot be read now, makes this run report only (the lock is let go, the scan restarts and hands off nothing, and the release phase compares
        // against the record this run read, so it keeps the changed one, flagged).
        let changed = false;
        for (const [f, p] of [...rcPending]) {
          if (findCheck(cfg.releaseChecks, p.formula) || !p.rack || basename(p.rack) !== "tailscale" || !aheadOf(p)) continue;
          const broken: string[] = [];
          const now = (await loadPending(rcEnv, [], broken, [f], p.formula)).find((q) => q.formula === p.formula);
          // The record this run read stays the one the release phase compares against under the lock, so a changed one is kept there and flagged.
          if (broken.includes(f) || !now || pendingText(now) !== pendingText(p)) {
            changed = true;
            // for the whole run, even if the original bytes are visible again; the reason is the one the release phase gives
            rt.st.rcLatched.set(f, broken.includes(f) ? "its record cannot be read now" : !now ? "its record is gone" : "its record changed since this run read it");
          }
        }
        if (changed) {
          await rt.ownerLock.release(rt.sweepLock.path).catch(() => undefined);
          rt.sweepLock.held = false;
          rt.sweepLock.why = "a record changed between this run's read and the take of the sweep lock";
        }
      }
    } catch (e) {
      // A throw after the take returned true (the reread): the lock is let go before `held` is cleared.
      if (took) await rt.ownerLock.release(rt.sweepLock.path).catch(() => undefined);
      rt.sweepLock.held = false;
      rt.sweepLock.why = `the sweep lock could not be taken (${e instanceof Error ? e.message : String(e)})`;
    }
  }
  const racks = releaseRacks();
  const retired = (keg: string) => racks.has(dirname(keg)) && racks.get(dirname(keg)) !== keg;
  const scanOut: { clean?: boolean } = {};
  const s = await staleKegCheck(kegEnv, {
    scanOut,
    brew: cfg.brew, lsof: cfg.lsof, dryRun, host, logFile: cfg.logFile, notify,
    deferred: cfg.deferred.map((d) => d.name),
    deferredLabels: Object.fromEntries(cfg.deferred.filter((d) => d.label?.length).map((d) => [d.name, d.label!])),
    // Handed to the service that matched, never to another one.
    // Recorded as made: kept if the re-scan after it stops the step.
    handoff: async (keg, name) => {
      const d = cfg.deferred.find((s) => s.name === name);
      const n = d ? await handoffResult(waiterEnv, d, keg, dryRun) : { note: `${name} stale — no deferred service of that name, not handed off` };
      b.handoffNotes.push(n.note);
      return n;
    },
    restartHelper: cfg.restartHelper,
    labelRestart: cfg.labelRestart,
    staleKegUnlisted: cfg.staleKegUnlisted,
    jobRunners: cfg.jobRunners ?? opts.jobRunners ?? [],
    ownerHanded,
    helperRunning,
    detachedLog: join(cfg.stateDir, "restart.log"),
    staleOwners: cfg.staleOwners,
    // The targets restarted here are not restarted again by a release check's owner restart (it verifies them).
    restartedTargets: rt.restartOpts.restartedTargets,
    restartedPids: rt.restartOpts.restartedPids,
    deferredTargets: rt.restartOpts.deferredTargets,
    ownerFailed: st.owners.failed,
    ownerBusy: st.owners.busy,
    // The tailscale sweep's busy check: the old daemon is not restarted off its keg while the host is busy.
    ...(cfg.tailscaleBusyCheck ? { busyGate: cfg.tailscaleBusyCheck } : {}),
    // A release check's owner restarts inline (its check runs after it), never through the waiter.
    queueOwners: async (items) => {
      // A check no longer configured is never checked: its holders go as main sends them (a retired keg inline, where nothing checks it; any other to the waiter), except those held below.
      const gone = (q: { keg: string }) => { const f = basename(dirname(q.keg)); return rcPending.has(f) && !findCheck(cfg.releaseChecks, f); };
      // Held, not queued: an owner of a removed check whose record still has an owner restart ahead. A removed check's record with nothing ahead (ended, unchanged, restart done) is
      // dropped with no queue, so its holders go the way main sends them: inline when retired of a configured check, else to the waiter.
      const removed = (q: { keg: string }) => { if (!gone(q)) return false; const p = rcPending.get(basename(dirname(q.keg)))!; return aheadOf(p); };
      const mine = items.filter((q) => retired(q.keg) && !removed(q));
      // Every owner of a removed check is held, not queued, whatever the scan made of its keg (a rack not retired, a keg already gone): they are queued by the release phase only once the record is removed under the sweep lock (a run that did not keep the lock must not restart what an old-config run still owns).
      for (const q of items.filter(removed)) {
        const f = basename(dirname(q.keg));
        rcRemovedJobs.set(f, mergeOwners(rcRemovedJobs.get(f) ?? [], [q]));
      }
      for (const q of mine) {
        const f = basename(dirname(q.keg));
        rcJobs.set(f, [...(rcJobs.get(f) ?? []), q]);
        // On the record as found: a run that resumes it restarts the job though its scan no longer finds it.
        const p = rcPending.get(f);
        // Not for a check no longer configured: its record is dropped under the sweep lock, and a save of this run's snapshot before that lock could cover a newer record of a run of the old config.
        if (p && !dryRun && findCheck(cfg.releaseChecks, f)) {
          p.owners = mergeOwners(p.owners ?? [], [q]);
          await savePending(rcEnv, p);
        }
      }
      // A target a release check restarts inline is never also the waiter's, whatever other kegs it maps.
      const inline = new Set(mine.map((q) => q.target));
      const heldTargets = new Set(items.filter(removed).map((q) => q.target));
      const rest = items.filter((q) => !retired(q.keg) && !removed(q) && !inline.has(q.target) && !heldTargets.has(q.target));
      // A waiter started now would hold its lock through the release checks' inline restarts.
      // Nor beside a restart process still running as root (a helper past its bound): its start waits for the end of the release checks section, which checks again.
      const rootRunning = [...(helperRunning?.values() ?? [])].some((pid) => groupAlive(pid));
      const later = rest.length && ([...rcPending.values()].some((p) => !p.ended) || rootRunning);
      let n = await queueOwners(fs, ownerDir(cfg.stateDir), rest, later ? undefined : opts.ownerWaiterArgv, join(cfg.stateDir, "restart.log"));
      if (n.startsWith("owner restart waiter started")) st.waiterStarted = true;
      if (later && !n.includes("could not queue")) {
        st.waiterDeferred = rest.map((q) => q.label).join(" ");
        n = `owner restart waiter deferred to the end of the release checks for ${st.waiterDeferred} (started there unless a restart process is still running as root)`;
      }
      return [n, mine.length ? `owner restart for the release check: ${mine.map((q) => q.label).join(" ")}` : ""].filter(Boolean).join(", ");
    },
    releaseRacks: racks,
    keptRacks: b.keptRacks,
    // Only what brew upgraded unchecked this run, whatever came after (a planned one held or failed is an ordinary package).
    leavePkgs: new Set([...rt.rcUnchecked].filter(([, u]) => u.ran).map(([f]) => f)),
    // A run without the sweep lock leaves the risky packages to the run that has it (their owners are its to restart or roll back).
    // The sweep lock guards tailscale's records: a record of it whose check the config dropped is another run's to decide when this run does not hold the lock (a run with no lock listed for it never has it).
    protectedRacks: new Set([...rt.st.rcLatched.keys()].map((f) => rcPending.get(f)?.rack).filter((r): r is string => !!r)),
    lockedPkgs: new Set([...(rt.sweepLock.held === false ? [...cfg.riskyKeepPrevious.map(last), ...orderedFormulas(cfg)] : []), ...(rt.sweepLock.held !== true ? [...rcPending.values()].filter((p) => !findCheck(cfg.releaseChecks, p.formula) && p.rack && basename(p.rack) === "tailscale" && aheadOf(p)).map((p) => basename(p.rack)) : [])]),
    // A root-copy host leaves tailscale alone (leavesTailscaleAlone): a process on a keg of it is reported, never restarted or queued.
    leftAlonePkgs: new Set(leavesTailscaleAlone(cfg, "tailscale") ? ["tailscale"] : []),
    trackStuck: (still) => track("stale-keg", still) ?? [],
    log,
  });
  b.staleNote = s.note;
  // A scan that was not complete while a rack is latched is no scan: the release phase decides nothing from it (a second record or a configured check would queue owners it could not see).
  st.rcScanned = s.scanned !== false && !(rt.st.rcLatched.size && scanOut.clean === false);
  if (st.rcScanned) st.rcScannedRacks = racks;
  st.rcUnresolved = s.unresolved;
  st.rcReported = s.reported ?? new Set();
  // A kept old keg stays only while a process still runs from it: a complete scan that finds none on any other keg of the package's rack lets the next run's cleanup have it.
  // Only a package whose rack was recorded this run can be judged (without the rack a process on its kept keg reads as healthy), and only by a scan that saw every user's processes.
  if (!dryRun && s.scanned !== false && scanOut.clean === true && !s.blind) {
    const kept = await loadKept(fs, cfg.stateDir);
    if (kept?.length) {
      const judged = (k: string) => [...b.keptRacks.keys()].some((r) => basename(r) === k);
      const held = (k: string) => !judged(k) || !!s.holders?.has(k);
      const still = kept.filter(held);
      if (still.length !== kept.length) {
        log.push(`  kept old kegs no process runs from now: ${kept.filter((k) => !held(k)).join(" ")} — the next run's cleanup takes them`);
        await saveKept(fs, cfg.stateDir, still, log);
      }
    }
  }
}

/** The npm phase; its status text, "" when the step stopped before it could say. */
export async function npmStep(rt: RunCtx, npmRun: NpmRun): Promise<string> {
  const { cfg, host, dryRun, notify, step, x, r, track } = rt;
  let npmStatus = "";
  if (cfg.npm === null) return "not managed here (apply.npm is null)";
  else {
    const npm = cfg.npm;
    await step("npm", "npm", async () => {
      const n = await npmSection(x, r, {
        npm, host, registry: cfg.npmRegistry, dryRun, logFile: cfg.logFile, notify, reviewBudgetMs: cfg.reviewBudgetMs,
        trackStuck: (pending) => track("npm", pending),
        into: npmRun,
        newDep: (name, version) => readNewDependency(x, name, version, { npm, registry: cfg.npmRegistry }),
        newDepDays: cfg.npmNewDependencyDays, newDepDaysNote: cfg.npmNewDependencyDaysNote,
        record: (e) => (rt.fresh.note(["npm"], e.map((x) => ({ kind: "npm" as const, name: x.name, from: x.from, to: x.to }))), rt.record.add(e)),
      });
      npmStatus = n.status;
    });
  }
  return npmStatus;
}

/**
 * The bun globals lane (bun-global.ts); its status, or undefined when the lane is off or bun is not on this host (no row).
 * The review reads the npm registry with npm, so a host with apply.npm null skips it too.
 */
export async function bunStep(rt: RunCtx, bunRun: NpmRun): Promise<string | undefined> {
  const { cfg, host, dryRun, notify, step, x, r, track, fs } = rt;
  if (cfg.bun === null || cfg.npm === null) return undefined;
  const bun = cfg.bun;
  const npm = cfg.npm;
  let status: string | undefined = "not completed";
  await step("npm", "bun", async () => {
    const reg = npmRegistry({ base: cfg.npmRegistry.replace(/\/+$/, "") });
    const n = await bunGlobalSection(x, r, {
      bun, npm, host, registry: cfg.npmRegistry, dryRun, logFile: cfg.logFile, notify, reviewBudgetMs: cfg.reviewBudgetMs,
      newDepDays: cfg.npmNewDependencyDays, newDepDaysNote: cfg.npmNewDependencyDaysNote,
      readText: (p) => fs.readFile(p),
      latest: (name) => reg.latest(name),
      trackStuck: (pending) => track("bun", pending),
      into: bunRun,
      record: (e) => (rt.fresh.note(["bun"], e.map((x) => ({ kind: "bun" as const, name: x.name, from: x.from, to: x.to }))), rt.record.add(e.map((x) => ({ ...x, manager: "bun" as const })))),
    });
    status = n.status.startsWith("not managed here (") ? undefined : n.status;
  });
  return status;
}

/**
 * The native Claude Code's link and version before an update whose check has not been run yet, on disk so that a run that ends before the check leaves
 * it to the next one. Set with a value, removed with undefined; returns what is there when called with nothing to write.
 */
const claudePendingPath = (rt: RunCtx) => `${rt.cfg.stateDir}/claude-check-pending.json`;
async function claudePending(rt: RunCtx, value: { link: string; version: string } | undefined): Promise<void> {
  try {
    if (value) await rt.fs.writeFile(claudePendingPath(rt), `${JSON.stringify(value)}\n`);
    else await rt.fs.remove(claudePendingPath(rt));
  } catch (e) {
    rt.log.push(`  WARNING: could not write ${claudePendingPath(rt)} (${e instanceof Error ? e.message : String(e)})`);
  }
}
async function claudeUnchecked(rt: RunCtx): Promise<{ link: string; version: string } | undefined> {
  try {
    const p = JSON.parse((await rt.fs.readFile(claudePendingPath(rt))) ?? "null") as { link?: unknown; version?: unknown } | null;
    return typeof p?.link === "string" && typeof p.version === "string" ? { link: p.link, version: p.version } : undefined;
  } catch {
    return undefined;
  }
}

/** The first word of `<claude> --version`, "unknown" when it does not answer. */
async function claudeVersionOf(x: RunCtx["x"], bin: string): Promise<string> {
  try {
    const v = await x([bin, "--version"]);
    // A failed --version is "unknown" even when it printed something (the bash took its first field).
    if (v.rc === 0) return v.out.trim().split(/\s+/)[0] || "unknown";
  } catch (e) {
    if (!(e instanceof PhaseTimeout)) throw e;
  }
  return "unknown";
}

/**
 * The native build updates itself in place; with its background updater off, this
 * explicit call is the only update path. Not executable: skipped with no word, as the bash did.
 * Returns the claude-code part of the npm line.
 */
export async function claudeCodeStep(rt: RunCtx): Promise<string | undefined> {
  const { opts, dryRun, log, x, step, cfg, fs } = rt;
  let ccPart: string | undefined = "claude-code: not configured";
  if (cfg.claudeCode) {
    const ccBin = cfg.claudeCode;
    ccPart = (await fs.isExecutable(ccBin)) ? "claude-code: not completed" : undefined;
    if (ccPart) {
      const stopping = () => !!opts.isStopping?.() || execStopping();
      log.push("", "--- claude code (native) ---");
      if (dryRun) {
        log.push("  DRY RUN - would run: claude update");
        ccPart = "claude-code: dry-run";
      } else if (stopping()) {
        log.push("  not run: oupdate is stopping");
        ccPart = "claude-code: not run (oupdate is stopping)";
      } else {
        await step("npm", "claude code", async () => {
          const version = () => claudeVersionOf(x, ccBin);
          const checked = cfg.postUpgradeCheck?.["claude-code"] !== undefined;
          const unchecked = checked ? await claudeUnchecked(rt) : undefined;
          const before = checked ? (unchecked?.version ?? (await version())) : undefined;
          const link = before === undefined ? undefined : (unchecked?.link ?? (await fs.readLink?.(ccBin)));
          if (!unchecked && link !== undefined && before !== undefined && before !== "unknown") await claudePending(rt, { link, version: before });
          let rc: number | "timeout";
          try {
            const u = await x([ccBin, "update"], { ...LOG_ONLY });
            rc = u.rc;
            for (const l of `${u.out}${u.err}`.split("\n")) if (l !== "") log.push(`  ${l}`);
          } catch (e) {
            if (!(e instanceof PhaseTimeout)) throw e;
            rc = "timeout";
          }
          // Read after the attempt: on success what now runs, on failure what it is stuck on.
          let ver = "unknown";
          if (!stopping()) {
            ver = await version();
            rt.claudeChanged = before !== undefined && ver !== before;
            if (rt.claudeChanged) rt.claudeBefore = { link, version: before!, after: ver };
            else if (checked) await claudePending(rt, undefined);
          }
          if (rc === 0 && ver !== "unknown") rt.claudeVersion = ver;
          ccPart = rc === 0 ? `claude-code: ${ver}` : `claude-code: FAILED (${rc === "timeout" ? "timeout" : `rc=${rc}`}, on ${ver})`;
        });
      }
    }
  }
  return ccPart;
}

/** The login name of the user running oupdate, for the per-user managed preferences path; "" when it cannot be read. */
const osUser = () => {
  try {
    return userInfo().username;
  } catch {
    return "";
  }
};

/**
 * The Claude Code plugins lane (claude-plugins.ts), after the native update so a freshly updated claude does the work.
 * undefined when apply.claudePlugins is not set. A claude that is not executable is one FAILED row, never an abort.
 */
export async function pluginsStep(rt: RunCtx): Promise<PluginLaneResult | undefined> {
  const { cfg, opts, dryRun, log, x, step, fs, host, notify, r } = rt;
  const pc = cfg.claudePlugins;
  if (!pc) return undefined;
  const claude = (pc.claude ?? cfg.claudeCode)!;
  const empty: PluginLaneResult = { rows: [], failed: [], held: [], updated: [], seen: [], complete: false };
  if (!(await fs.isExecutable(claude))) {
    log.push("", "--- claude code plugins ---", `  not run: ${claude} is not executable`);
    return { ...empty, rows: ["FAILED (the claude binary is not executable)"], failed: ["plugin:claude"] };
  }
  let out: PluginLaneResult | undefined;
  await step("npm", "claude plugins", async () => {
    out = await claudePluginsLane(pc, {
      x, claude, home: fs.home, stateDir: cfg.stateDir, dryRun, host, log, notify,
      managedSettings: process.platform === "darwin" ? "/Library/Application Support/ClaudeCode/managed-settings.json" : process.platform === "linux" ? "/etc/claude-code/managed-settings.json" : undefined,
      managedDropIn: process.platform === "darwin" ? "/Library/Application Support/ClaudeCode/managed-settings.d" : process.platform === "linux" ? "/etc/claude-code/managed-settings.d" : undefined,
      ...(process.platform === "darwin" ? { managedProfiles: ["/Library/Managed Preferences/com.anthropic.claudecode.plist", ...(osUser() ? [`/Library/Managed Preferences/${osUser()}/com.anthropic.claudecode.plist`] : [])] } : {}),
      ...(fs.plistJson ? { plistJson: (p: string) => fs.plistJson!(p) } : {}),
      ...(fs.listDirStrict ? { listDirStrict: (p: string) => fs.listDirStrict!(p) } : {}),
      stopping: () => !!opts.isStopping?.() || execStopping(),
      readText: (p) => fs.readFile(p),
      ...(fs.readState ? { readState: (p: string) => fs.readState!(p) } : {}),
      writeText: (p, t) => fs.writeFile(p, t),
      readTree: (d, side) => (fs.readTree ? fs.readTree(d, side) : Promise.resolve({ ok: false as const, why: "no tree reader" })),
      realpath: (p) => (fs.realPath ? fs.realPath(p) : Promise.resolve(undefined)),
      review: async (a) => {
        const res = await chunkedReview(r, { title: "Claude Code plugin review", label: `${a.id} (claude plugin)`, upgrade: a.upgrade, head: a.head, tail: a.tail, diff: a.diff, diffLabel: "Plugin file diff (installed -> candidate):", caps: cfg.caps, budgetMs: cfg.reviewBudgetMs, host, logFile: cfg.logFile, notify });
        log.push(...res.log.map((l) => `  ${l}`));
        return res;
      },
    });
    rt.fresh.note(out.complete ? ["plugin"] : [], out.seen);
    if (out.updated.length && !dryRun) await rt.record.add(out.updated.map((u) => ({ manager: "claude-plugin" as const, ...u })));
  });
  // A step that threw is FAILED in the npm line (error:claude-plugins); the row says it did not complete.
  return out ?? { ...empty, rows: ["not completed"] };
}

/**
 * The model notices (model-notices.ts): read only, no download; undefined when apply.models names no folder (no network call then).
 * A failure to read the folders or the hub is a row, never a failure of the run.
 */
export async function modelsStep(rt: RunCtx): Promise<string[] | undefined> {
  const { cfg, fs, log, opts } = rt;
  const mc = cfg.models;
  if (!mc?.dirs.length || !fs.hubGet) return undefined;
  const stopping = () => !!opts?.isStopping?.() || execStopping();
  // A run that is stopping asks nothing; the lane is a notice, never a reason to delay the stop.
  if (stopping()) return undefined;
  const { kind, readHead } = fs;
  if (!kind || !readHead) return ["not completed (no link-safe reader here)"];
  const hubGet = fs.hubGet.bind(fs);
  const key = mc.apiKeyEnv || mc.apiKeyKeychain || mc.apiKeyFile ? readApiKey(mc) : undefined;
  const home = (p: string) => (p.startsWith("~/") ? `${fs.home}${p.slice(1)}` : p);
  const dirs = mc.dirs.map(home);
  const sources = Object.fromEntries(Object.entries(mc.sources).map(([folder, repo]) => [home(folder), repo]));
  let rows: string[];
  try {
    rows = await modelNotices({ dirs, sources }, { fs: { isDir: fs.isDir.bind(fs), listDir: fs.listDir.bind(fs), kind: kind.bind(fs), readHead: readHead.bind(fs) }, hubGet, stopping, ...(key?.key ? { token: key.key } : {}) });
  } catch (e) {
    rows = [`not completed (${e instanceof Error ? e.message : "error"})`];
  }
  if (key?.problem) rows.push(`hub token not used: ${key.problem}`);
  log.push("", "--- models ---", ...rows.map((r) => `  ${r}`));
  return rows;
}

/**
 * The Pi packages lane (extensions/pi.ts), a declarative spec over the generic extension lane. undefined when
 * apply.extensions["pi-package"] is not set. A pi that is named by an absolute path and is not executable is one FAILED row.
 */
export async function piPackagesStep(rt: RunCtx): Promise<PluginLaneResult | undefined> {
  const a = await piSettingsStep(rt);
  const b = await piPinStep(rt);
  noteFreshness(rt.fresh, [a, b].filter((x): x is PluginLaneResult => !!x));
  if (!a || !b) return a ?? b;
  return mergeLanes(a, b);
}

/** The two Pi lanes' results as one. */
export function mergeLanes(a: PluginLaneResult, b: PluginLaneResult): PluginLaneResult {
  return { rows: [...a.rows, ...b.rows], failed: [...a.failed, ...b.failed], held: [...a.held, ...b.held], why: new Map([...(a.why ?? []), ...(b.why ?? [])]), findings: new Map([...(a.findings ?? []), ...(b.findings ?? [])]), canAllow: new Map([...(a.canAllow ?? []), ...(b.canAllow ?? [])]), failText: new Map([...(a.failText ?? []), ...(b.failText ?? [])]), updated: [...a.updated, ...b.updated], seen: [...a.seen, ...b.seen], complete: a.complete && b.complete };
}

/** One freshness note for every Pi lane that ran: a lane noting alone would replace the other's entries, and a lane that did not finish keeps the last known days. */
export function noteFreshness(fresh: RunCtx["fresh"], lanes: { complete: boolean; seen: PluginLaneResult["seen"] }[]): void {
  if (!lanes.length) return;
  fresh.note(lanes.every((l) => l.complete) ? ["pi-package"] : [], lanes.flatMap((l) => l.seen));
}

/** What the generic extension lane needs from a run: the fs, exec, review and notify of this host. */
export function extLaneEnv(rt: RunCtx, what: string) {
  const { cfg, opts, dryRun, log, x, fs, host, notify, r } = rt;
  return {
    x, home: fs.home, stateDir: cfg.stateDir, dryRun, host, log, notify,
    stopping: () => !!opts.isStopping?.() || execStopping(),
    readText: (p: string) => fs.readFile(p),
    ...(fs.readState ? { readState: (p: string) => fs.readState!(p) } : {}),
    writeText: (p: string, t: string) => fs.writeFile(p, t),
    listDir: (p: string) => fs.listDirStrict?.(p) ?? fs.listDir(p),
    readTree: (d: string, side?: TreeSide, limits?: TreeLimits) => (fs.readTree ? fs.readTree(d, side, limits) : Promise.resolve({ ok: false as const, why: "no tree reader" })),
    realpath: (p: string) => (fs.realPath ? fs.realPath(p) : Promise.resolve(undefined)),
    review: async (a: { id: string; upgrade: string; head: string; tail: string; diff: string }) => {
      const res = await chunkedReview(r, { title: `${what} review`, label: `${a.id} (${what.toLowerCase()})`, upgrade: a.upgrade, head: a.head, tail: a.tail, diff: a.diff, diffLabel: "Package file diff (installed -> candidate):", caps: cfg.caps, budgetMs: cfg.reviewBudgetMs, host, logFile: cfg.logFile, notify });
      log.push(...res.log.map((l) => `  ${l}`));
      return res;
    },
  };
}

async function piSettingsStep(rt: RunCtx): Promise<PluginLaneResult | undefined> {
  const { cfg, dryRun, log, step, fs } = rt;
  const pc = cfg.extensions?.["pi-package"];
  if (!pc) return undefined;
  const pi = pc.bin ?? "pi";
  const empty: PluginLaneResult = { rows: [], failed: [], held: [], updated: [], seen: [], complete: false };
  if (pi.startsWith("/") && !(await fs.isExecutable(pi))) {
    log.push("", "--- pi packages ---", `  not run: ${pi} is not executable`);
    return { ...empty, rows: ["FAILED (the pi binary is not executable)"], failed: ["pi-package:pi"] };
  }
  let out: PluginLaneResult | undefined;
  await step("npm", "pi packages", async () => {
    out = await piPackagesLane(pc, { ...extLaneEnv(rt, "Pi package"), pi, npm: cfg.npm ?? "npm", registry: cfg.npmRegistry });
    if (out.updated.length && !dryRun) await rt.record.add(out.updated.map((u) => ({ manager: "pi-package" as const, ...u })));
  });
  return out ?? { ...empty, rows: ["not completed"] };
}

/** The pin-file lane (extensions/pin.ts): reviewed bundles and pin bumps. undefined when apply.extensions["pi-pin"] is not set. */
async function piPinStep(rt: RunCtx): Promise<PluginLaneResult | undefined> {
  const { cfg, dryRun, step } = rt;
  const pc = cfg.extensions?.["pi-pin"];
  if (!pc) return undefined;
  const empty: PluginLaneResult = { rows: [], failed: [], held: [], updated: [], seen: [], complete: false };
  let out: PluginLaneResult | undefined;
  await step("npm", "pi pins", async () => {
    out = await piPinLane(pc, { ...extLaneEnv(rt, "Pi pin"), npm: cfg.npm ?? "npm", registry: cfg.npmRegistry });
    if (out.updated.length && !dryRun) await rt.record.add(out.updated.map((u) => ({ manager: "pi-package" as const, ...u })));
  });
  return out ?? { ...empty, rows: ["not completed"] };
}

/** A post-upgrade check only asks whether the program answers, so it gets a short limit of its own, not the run's. */
const POST_CHECK_MS = 60_000;

/**
 * Why an upgraded cask's check must not start, or undefined. The program named may be a wrapper script that starts the marked binary, so the whole cask folder is looked at.
 */
async function caskHeld(rt: RunCtx, cask: string | undefined): Promise<string | undefined> {
  if (!cask) return undefined;
  const env = await gkEnv(rt.cfg, rt.x);
  const pending = env && (await gkPending(env, `${env.caskroom}/${cask}`));
  if (!pending) return `the first-start marks of cask ${cask} could not be read`;
  return pending.length ? `${pending[0]} still carries the first-start mark` : undefined;
}

/**
 * One post-upgrade check: "" when it passes, "not started: ..." when it was never run, else how it failed. `own` are the paths the checked package
 * itself puts down: a check program that is missing and is none of them says nothing about the package.
 */
async function runCheck(rt: RunCtx, argv: string[], cask: string | undefined, own: string[]): Promise<string> {
  const { x, fs } = rt;
  try {
    // Starting a program that still carries the first-start mark leaves macOS holding its path on a question nobody answers.
    const program = argv[0]!;
    const marked = program.startsWith("/") && (await gkState({ exec: x }, program)) === "pending";
    const held = marked ? `${program} still carries the first-start mark` : await caskHeld(rt, cask);
    if (held) return `not started: ${held}`;
    const c = await x(argv, { ...LOG_ONLY, timeoutMs: POST_CHECK_MS });
    if (c.rc === 127 && !own.some((p) => p === program || basename(p) === program) && !(await fs.exists(program))) return `not started: ${program} is not there`;
    return c.rc !== 0 ? `rc=${c.rc}` : "";
  } catch (e) {
    if (!(e instanceof PhaseTimeout)) throw e;
    return "timeout";
  }
}
const notStarted = (why: string) => why.startsWith("not started");

/** What the next run does with each record an earlier run left (cask-back.ts): stopped, killed, a put-back that failed, a check that never ran. */
export async function recoverCasks(rt: RunCtx): Promise<void> {
  const { opts, dryRun, host, log, b, notify, cfg } = rt;
  if (dryRun || !rt.caskLock) return;
  const stopping = () => !!opts.isStopping?.() || execStopping();
  const failed = (cask: string) => {
    b.failed.push(`cask-restore:${cask}`);
    b.flagged = true;
  };
  for (const cask of await recordedCasks(rt)) {
    if (stopping()) return;
    const at = `cask ${cask}: left unsettled by an earlier run`;
    try {
      const k = await readRecord(rt, cask);
      if (!k) {
        log.push(`${at}; its record cannot be read, so it is not upgraded until ${cfg.stateDir}/cask-keep/${cask} is removed`);
        failed(cask);
        continue;
      }
      const argv = Object.entries(cfg.postUpgradeCheck ?? {}).find(([n]) => n === k.cask || last(n) === k.cask)?.[1];
      const own = k.links.map(([p]) => p);
      const r: Settled = await settleCask(rt, k, async () => (argv ? runCheck(rt, argv, k.cask, own) : ""), stopping);
      if ("waiting" in r) log.push(`${at}; ${r.waiting}, so it stays as it is and ${k.old} stays kept`);
      else if ("stuck" in r) {
        log.push(`${at} and not put back: ${r.stuck}`);
        failed(cask);
        await notify(`⚠️ <b>${host} ${cask} not put back</b>\n${r.stuck}\nLog: ${cfg.logFile ?? "-"}`);
      } else if ("back" in r) {
        const said = `${at}; ${k.old} is put back${!r.why ? "" : notStarted(r.why) ? `, check ${r.why}` : `, check FAILED (${r.why})`}`;
        log.push(said);
        if (r.why && !notStarted(r.why)) b.failed.push(`check:${cask}`);
        if (r.failedCheck) {
          b.casksBack.push(k.name ?? cask);
          if (argv && !r.why && k.to !== undefined && k.to !== "latest") await markRolledBack(rt, k.name ?? cask, k.to);
        }
        await notify(`⚠️ <b>${host} ${said}</b>\nLog: ${cfg.logFile ?? "-"}`);
      } else if (r.done === "kept") log.push(`${at}; the installed version is kept${argv ? ", it passes its check" : ""}`);
      else if (r.done !== "intact") log.push(`${at}; it was uninstalled or changed since, so the kept copy is dropped`);
    } catch (e) {
      log.push(`${at}, and that failed: ${e instanceof Error ? e.message : String(e)}`);
      failed(cask);
    }
  }
}

/**
 * Each package upgraded this run that has a configured argv is run once; a failure is logged,
 * notified and counted (check:<name> in the brew line's FAILED list, so rc 1), never an abort.
 */
export async function postUpgradeChecks(rt: RunCtx, npmRun: NpmRun): Promise<void> {
  const { opts, dryRun, host, log, b, x, notify, step, cfg } = rt;
  if (cfg.postUpgradeCheck && !dryRun) {
    const checks = Object.entries(cfg.postUpgradeCheck);
    const ups = [...b.upgraded, ...b.casksUp, ...npmRun.upgraded, ...(rt.claudeChanged ? ["claude-code"] : [])];
    const todo = checks.filter(([name]) => ups.some((u) => u === name || u.split("/").at(-1) === name));
    if (todo.length) {
      log.push("", "--- post-upgrade checks ---");
      await step("brew", "post-upgrade checks", async () => {
        for (const [name, argv] of todo) {
          if (opts.isStopping?.() || execStopping()) {
            log.push("  not run: oupdate is stopping");
            return;
          }
          const cask = b.casksUp.find((u) => u === name || u.split("/").at(-1) === name);
          const kept = cask === undefined ? undefined : b.caskKept.get(cask)?.kept;
          const own = typeof kept === "object" ? kept.links.map(([p]) => p) : name === "claude-code" && cfg.claudeCode ? [cfg.claudeCode] : [];
          const check = () => runCheck(rt, argv, cask?.split("/").at(-1), own);
          const why = await check();
          // Claude Code's check stays owed until it has passed or going back has ended.
          let owed = false;
          if (!why) {
            log.push(`post-upgrade check: ${name} ok`);
            if (typeof kept === "object") await dropKept(rt, kept);
          } else {
            log.push(`post-upgrade check: ${name} FAILED (${why}): ${argv.join(" ")}`);
            let back = "";
            let passes = false;
            const native = name === "claude-code" && rt.claudeBefore !== undefined;
            if (notStarted(why)) {
              // A check that never ran says nothing about the version: nothing goes back and nothing is held.
              log.push(`post-upgrade check: ${name} not rolled back and not held: the check never started`);
            } else if ((native || kept !== undefined) && !opts.isStopping?.() && !execStopping()) {
              let went: string | { old: string; ok: boolean; unchecked?: boolean };
              if (native) {
                const r = await goBack(rt, check);
                owed = typeof r === "object";
                went = typeof r === "object" ? r.open : (r ?? { old: rt.claudeBack!.to, ok: rt.claudeBack!.ok });
              } else went = await goBackCask(rt, cask!, check);
              if (typeof went === "string") log.push(`post-upgrade check: ${name} no way back: ${went}`);
              passes = typeof went !== "string" && (went.ok || went.unchecked === true);
              back = typeof went === "string" ? `\nNo way back: ${went}` : `\nIt is rolled back to ${went.old}${went.ok ? ", which passes the check" : went.unchecked ? ", whose check did not start" : ", which fails the check too"}`;
            }
            if (!passes) {
              b.failed.push(`check:${name}`);
              b.failText.set(`check:${name}`, { fixed: `its post-upgrade check failed (${back.startsWith("\nIt is rolled back") ? "rolled back" : "not rolled back"})` });
            }
            await notify(`⚠️ <b>${host} post-upgrade check FAILED: ${name}</b>\n${argv.join(" ")} (${why})${back}\nLog: ${cfg.logFile ?? "-"}`);
          }
          if (name === "claude-code" && !owed && !notStarted(why) && !opts.isStopping?.() && !execStopping()) await claudePending(rt, undefined);
        }
      });
    }
  }
}

/**
 * The native Claude Code after a failed check: its link is pointed back at what it named before the update, and the old version has to answer again.
 * Returns why there is no way back, or undefined with rt.claudeBack set (ok: `check` passes on the old version). `open`: the link is on the old version,
 * which a stop or a timeout kept from answering, so the next run has to look again.
 */
async function goBack(rt: RunCtx, check: () => Promise<string>): Promise<string | { open: string } | undefined> {
  const { cfg, fs, x, log } = rt;
  const bin = cfg.claudeCode!;
  const { link, version, after } = rt.claudeBefore!;
  if (version === "unknown") return "the old version did not answer --version";
  if (link === undefined || !fs.relink) return `${bin} is not a link`;
  if (!(await fs.isExecutable(resolve(dirname(bin), link)))) return `the old version is gone (${link})`;
  const newer = await fs.readLink?.(bin);
  try {
    await fs.relink(bin, link);
  } catch (e) {
    return `the link could not be put back (${e instanceof Error ? e.message : String(e)})`;
  }
  let now: string | undefined;
  try {
    const v = await x([bin, "--version"]);
    now = v.rc === 0 ? v.out.trim().split(/\s+/)[0] || "unknown" : "unknown";
  } catch (e) {
    if (!(e instanceof PhaseTimeout)) throw e;
  }
  if (now !== version && (now === undefined || rt.opts.isStopping?.() || execStopping())) {
    rt.claudeBack = { to: version, from: after, ok: false };
    rt.claudeVersion = version;
    return { open: `the old version was not heard from (${now === undefined ? "timeout" : "oupdate is stopping"}), so the link stays on ${version} and the next run checks again` };
  }
  if (now !== version) {
    // The new version did answer --version: the link goes back to it.
    if (newer !== undefined) await fs.relink(bin, newer).catch(() => {});
    return `the old version answers ${now}, so the link is on ${after} again`;
  }
  const why = await check();
  rt.claudeBack = { to: version, from: after, ok: !why || notStarted(why) };
  rt.claudeVersion = version;
  log.push(`post-upgrade check: claude-code rolled back to ${version}, check ${why ? `still FAILED (${why})` : "ok"}`);
  return undefined;
}

/**
 * A cask after a failed check: the kept version is put back and checked. Returns why there is no way back, or the two versions and whether the old one passes.
 */
async function goBackCask(rt: RunCtx, cask: string, check: () => Promise<string>): Promise<string | { old: string; ok: boolean; unchecked: boolean }> {
  const { b, log } = rt;
  const { kept, to } = b.caskKept.get(cask)!;
  if (typeof kept === "string") return kept;
  const r = await putCaskBack(rt, await markFailedCheck(rt, kept));
  if (typeof r === "string") return r;
  const why = await check();
  // A check that was cut by the stop says nothing: the record stays and the next run checks what is in place.
  const cut = why !== "" && (!!rt.opts.isStopping?.() || execStopping());
  if (cut) {
    log.push(`post-upgrade check: ${cask} rolled back from ${r.from} to ${kept.old}, not checked: oupdate is stopping`);
    b.casksUp.splice(b.casksUp.indexOf(cask), 1);
    b.casksBack.push(cask);
    return { old: kept.old, ok: false, unchecked: true };
  }
  log.push(`post-upgrade check: ${cask} rolled back from ${r.from} to ${kept.old}, check ${!why ? "ok" : notStarted(why) ? why : `still FAILED (${why})`}${kept.completions ? `; its shell completion files stay from ${r.from}` : ""}`);
  b.casksUp.splice(b.casksUp.indexOf(cask), 1);
  b.casksBack.push(cask);
  // Held only when the old version passes: a check that fails on both says nothing about the new one. "latest" names every release: marked, it would never be taken again.
  if (!why && to !== undefined && to !== "latest") await markRolledBack(rt, cask, to);
  await dropKept(rt, kept);
  return { old: kept.old, ok: !why, unchecked: notStarted(why) };
}

/** The claude-code part of the npm line once the old version is back; a failed update stays said as one. */
function partAfterBack(part: string | undefined, back: NonNullable<RunCtx["claudeBack"]>): string {
  if (part?.startsWith("claude-code: FAILED")) return part.replace(/on \S+\)$/, () => `on ${back.to})`);
  return back.ok ? `claude-code: ROLLED BACK to ${back.to} (check failed on ${back.from})` : `claude-code: FAILED (check, on ${back.to})`;
}

/**
 * The summary block's lines. A status can carry free text (a reviewer's reason) with line breaks;
 * each lane stays one line, so a reader never meets a continuation line of its own.
 */
export function summaryLines(host: string, dryRun: boolean, brewStatus: string, npmLine: string, mas: string, containers?: string, reviewer?: string, freshness?: { behind: string[]; loud: string[] }, plugins?: string[], bun?: string, pi?: string[], models?: string[], installers?: string[]): string[] {
  const flat = (t: string) => t.replace(/\s*[\r\n\u2028\u2029]+\s*/g, " ");
  return [
    "",
    dryRun ? `=== ${host} dry-run summary (nothing applied) ===` : `=== ${host} summary ===`,
    `  brew: ${flat(brewStatus)}`,
    `  npm:  ${flat(npmLine)}`,
    `  mas:  ${flat(mas)}`,
    ...(containers === undefined ? [] : [`  containers: ${flat(containers)}`]),
    ...(plugins ?? []).map((t) => `  plugins: ${flat(t)}`),
    ...(pi ?? []).map((t) => `  pi-packages: ${flat(t)}`),
    ...(models ?? []).map((t) => `  models: ${flat(t)}`),
    ...(installers ?? []).map((t) => `  installers: ${flat(t)}`),
    ...(bun === undefined ? [] : [`  bun:  ${flat(bun)}`]),
    ...(reviewer === undefined ? [] : [`  reviewer: ${flat(reviewer)}`]),
    ...(freshness?.loud ?? []).map((t) => `  ${flat(t)}`),
    ...(freshness?.behind ?? []).map((t) => `  behind: ${flat(t)}`),
  ];
}

const dayOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Merges this run's findings into the freshness record, less what this run upgraded; what is behind now and the days since the last successful run (undefined: none is known, or its day is not a real day up to today). */
async function freshnessOf(rt: RunCtx, today: string, upgraded: { kind: FreshKind; name: string }[], failed: boolean): Promise<{ behind: Behind[]; sinceRun: number | undefined } | undefined> {
  const entries = await recordFreshness({ fs: rt.fs, stateDir: rt.cfg.stateDir, c: { seen: rt.fresh.seen.filter((x) => !upgraded.some((u) => u.kind === x.kind && u.name === x.name)), queried: rt.fresh.queried, kept: rt.fresh.kept, upgraded }, today, log: rt.log });
  if (!entries) return undefined;
  let sinceRun: number | undefined;
  try {
    const lastOk = lastOkOf(JSON.parse((await rt.fs.readFile(lastRunPath(rt.cfg.stateDir))) ?? "null"));
    const day = lastOk?.slice(0, 10);
    if (day && isDay(day) && day <= today) sinceRun = daysBetween(day, today);
  } catch {
    // an unreadable last-run file: no stale-run line, never a failure
  }
  // A failed run with no ok run to count from says so, rather than a silent stale-run check.
  if (sinceRun === undefined && failed) rt.log.push("  freshness: no successful run known, so no stale-run count");
  return { behind: behindList(entries, today, rt.fresh.queried, rt.fresh.kept), sinceRun };
}

/** The summary block, the done notice and the result. */
export async function finishRun(rt: RunCtx, a: { npmRun: NpmRun; npmStatus: string; ccPart: string | undefined; prevName: string; plugins?: PluginLaneResult; pi?: PluginLaneResult; models?: string[]; installers?: string[]; bun?: { run: NpmRun; status: string | undefined } }): Promise<ApplyResult> {
  const { opts, dryRun, host, log, b, notify, npmFailed, cfg, now } = rt;
  const { npmRun, npmStatus, prevName, plugins, pi, models, installers } = a;
  const ccPart = rt.claudeBack ? partAfterBack(a.ccPart, rt.claudeBack) : a.ccPart;
  const bunRun = a.bun?.run;
  const bunStatus = a.bun?.status;
  const sink = opts.onLine;
  const brewStatus = assembleBrew(rt);
  // A failure is "FAILED — <name>", the form the shadow parser reads; a step that never finished
  // says so instead of "nothing to update".
  // Stopped part-way: what was already updated, then "not completed" (never "nothing to update").
  const left = npmRun.pending.filter((p) => !npmRun.upgraded.includes(p));
  const npmPartial = [
    ...(npmRun.upgraded.length ? [`upgraded: ${npmRun.upgraded.join(" ")}`] : []),
    left.length ? `not completed — still pending: ${left.join(" ")}` : "not completed",
  ];
  const npmParts = [...uniq(npmFailed).map((t) => `FAILED — ${t}`), ...(npmStatus ? [npmStatus] : npmFailed.length ? npmPartial : ["nothing to update"])];
  const npmLine = [...npmParts, ...(ccPart ? [ccPart] : [])].join("; ");
  const mas = MAS_NOT_CHECKED;
  // From the structured failures, never from the status text: a hold reason quoted there may contain the word FAILED or ERROR.
  const ccFailed = !!ccPart?.startsWith("claude-code: FAILED");
  // The compose step (compose-local.ts), before the age lane so the lane reads the images it left: a FAILED part (a failed or
  // unchecked update, a failed check, the failed-check state) changes rc; a stop leaves it out.
  // A real run holds <stateDir>/compose.lock around it: two runs of one host would each rewrite compose-checks.json from what they read, and the last write
  // would win. A run that cannot take the lock skips the step (the other run does it); a dry run writes nothing and takes none.
  const composeLock = `${rt.cfg.stateDir}/compose.lock`;
  let composeSkip: string | undefined;
  let composeFault = false;
  let composeHeld = false;
  if (cfg.containers && !opts.isStopping?.() && !dryRun) {
    try {
      composeHeld = await rt.ownerLock.take(composeLock);
      if (!composeHeld) composeSkip = "another run of this host holds the compose lock";
    } catch (e) {
      // A take that throws is a failure, not a quiet skip: a persistent lock fault would otherwise skip the compose step every run at rc 0.
      composeSkip = `the compose lock could not be taken (${e instanceof Error ? e.message : String(e)})`;
      composeFault = true;
    }
  }
  // A skipped run still names the failures already kept (read only), so its summary, notice, rc and last-run.json do not lose them.
  const skippedCompose = async (why: string): Promise<NonNullable<Awaited<ReturnType<typeof composeStep>>>> => {
    const kept = await keptFailureParts(composeChecksStore(rt.fs, rt.cfg.stateDir), why);
    return { parts: [...kept.parts, `${composeFault ? "FAILED" : "flag"}: compose step skipped, ${why}`], failed: composeFault ? [...kept.failed, "lock"] : kept.failed, lines: [], checks: [], ...(kept.stateFailed ? { stateFailed: true as const } : {}) };
  };
  let compose: Awaited<ReturnType<typeof composeStep>>;
  try {
    compose = !cfg.containers || opts.isStopping?.() ? undefined : composeSkip ? await skippedCompose(composeSkip) : await composeStep(cfg.containers, rt.x, rt.r, { dryRun, now, reviewBudgetMs: cfg.reviewBudgetMs, isStopping: () => !!opts.isStopping?.() || execStopping(), failedChecks: composeChecksStore(rt.fs, rt.cfg.stateDir) });
  } finally {
    if (composeHeld) await rt.ownerLock.release(composeLock).catch(() => undefined);
  }
  if (compose) log.push(...compose.lines.map((l) => `  ${l}`));
  // A failed-check state that could not be read or written fails the step too (compose-state).
  const composeFailed = [...(compose?.failed ?? []), ...(compose?.stateFailed ? [STATE_TOKEN] : [])];
  const rc: 0 | 1 = b.failed.length || npmFailed.length || npmRun.failed.length || npmRun.errored || bunRun?.failed.length || bunRun?.errored || ccFailed || composeFailed.length || plugins?.failed.length || pi?.failed.length ? 1 : 0;
  // The age lane is read-only and report-only: it never changes rc, and a stop leaves it out.
  const age = cfg.containers && !opts.isStopping?.() ? await containersLane(cfg.containers, rt.x, now) : undefined;
  const containerParts = [...(compose?.parts ?? []), ...(age === undefined ? [] : [age])];
  const containers = containerParts.length ? containerParts.join("; ") : undefined;
  // The freshness record (freshness.ts): read-only evidence, never a change of rc; a stop leaves it out.
  const today = dayOf(now);
  const fresh = opts.isStopping?.() ? undefined : await freshnessOf(rt, today, [...b.upgraded.map((n) => ({ kind: "formula" as const, name: last(n) })), ...b.casksUp.map((n) => ({ kind: "cask" as const, name: last(n) })), ...npmRun.upgraded.map((n) => ({ kind: "npm" as const, name: n })), ...(bunRun?.upgraded ?? []).map((n) => ({ kind: "bun" as const, name: n })), ...(plugins?.updated ?? []).map((u) => ({ kind: "plugin" as const, name: u.name })), ...(pi?.updated ?? []).map((u) => ({ kind: "pi-package" as const, name: u.name }))], rc !== 0);
  const summary = summaryLines(host, dryRun, brewStatus, npmLine, mas, containers, rt.reviewerLine, fresh && freshnessRows(fresh.behind, fresh.sinceRun, cfg.freshness ?? DEFAULT_FRESHNESS), plugins?.rows, bunStatus, pi?.rows, models, installers);
  for (const l of summary) sink?.(l);
  // A run being stopped by a signal sends no done notice: its ABORTED line is the last word.
  // A notice that cannot be sent never ends the run: a warning, and the result file is still written.
  if (!dryRun && !opts.isStopping?.()) {
    try {
      await notify(`📋 <b>${host} ${prevName} done (oupdate)</b>\nbrew: ${brewStatus}\nnpm:  ${npmLine}\nmas:  ${mas}${containers === undefined ? "" : `\ncontainers: ${containers}`}${(plugins?.rows ?? []).map((t) => `\nplugins: ${t}`).join("")}${(pi?.rows ?? []).map((t) => `\npi-packages: ${t}`).join("")}${bunStatus === undefined ? "" : `\nbun:  ${bunStatus}`}${rt.reviewerLine ? `\nreviewer: ${rt.reviewerLine}` : ""}`);
    } catch (e) {
      log.push(`  WARNING: the done notice failed (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  // The result file, after the notice so it carries what the CLI will exit with: a broken log is exit 1, a stop by a signal is not ok.
  // A warning about the file goes to the log, never to the summary or the rc.
  const stoppedRun = !!opts.isStopping?.();
  // failed[]: the brew tokens, one "npm:<package>" per package whose install failed, the npm lane's own timeout or step tokens
  // (every timeout token as the program only: a configured argument is never written), "npm" when the npm lane errored, and claude-code.
  const npmTokens = [...npmFailed.map((t, i) => b.timeoutAt.npm.get(i) ?? `npm:${t}`), ...npmRun.failed.map((n) => `npm:${n}`), ...(npmRun.errored ? ["npm"] : []), ...(bunRun?.failed ?? []).map((n) => `bun:${n}`), ...(bunRun?.errored ? ["bun"] : [])];
  // Brew names are bare (a tap prefix stripped); an npm name stays whole (@a/tool and @b/tool are two packages).
  const heldNames = [...[...b.pinned.map((p) => p.replace(/\([\s\S]*$/, "")), ...[...b.plan.typeAHeld].map((k) => k.slice(k.indexOf(":") + 1)), ...b.selfBun, ...b.rcHeldNames, ...b.casksRunning, ...b.casksIdleWait, ...b.casksBack, ...b.casksMarked, ...b.casksUnfinished, ...b.unreadable].map(last), ...b.appHeld, ...npmRun.held, ...(bunRun?.held ?? [])];
  const failed = uniq([...b.failed.map((t, i) => b.timeoutAt.brew.get(i) ?? t), ...npmTokens, ...(ccFailed ? ["claude-code"] : []), ...composeFailed.map((n) => (n === STATE_TOKEN ? n : `compose:${n}`)), ...(plugins?.failed ?? []), ...(pi?.failed ?? [])]);
  const outage = rt.outage.seen || !!npmRun.unread || !!bunRun?.unread || !!compose?.unread;
  const upgraded = [...b.upgraded, ...b.casksUp, ...b.appUpgraded, ...npmRun.upgraded, ...(bunRun?.upgraded ?? []), ...(plugins?.updated ?? []).map((u) => u.name), ...(pi?.updated ?? []).map((u) => u.name)];
  const endRc = opts.cliRc?.() ?? rc;
  const ended = isoZone(new Date());
  let amendLastRun = await writeLastRun({
    fs: rt.fs, stateDir: rt.cfg.stateDir, dryRun, log,
    run: {
      host, pid: process.pid, started: isoZone(rt.now), ended, rc: endRc, stopped: stoppedRun,
      failed,
      outage,
      upgraded,
      held: uniq([...heldNames, ...(plugins?.held ?? []), ...(pi?.held ?? [])]),
      linkage: b.linkageNote, log: rt.cfg.logFile ?? "",
      ...(compose?.checks.length ? { compose: compose.checks } : {}),
      ...(fresh ? { freshness: { behind: fresh.behind.map((x) => ({ name: x.name, days: x.days, ...(x.unchecked ? { unchecked: true as const } : {}), ...(x.unread ? { unread: true as const } : {}) })), daysSinceRun: fresh.sinceRun ?? null } } : {}),
    },
  });
  // The status file (status.ts): a real run only, and again when a late failure amends last-run.json. It stays "running" until applyHost ends (the OS-update step is still to come).
  const statusDir = opts.statusDir;
  if (statusDir && !dryRun) {
    // Nothing of the status file may fail or change a run.
    try {
      const held = heldItems(b, { npm: npmRun, bun: bunRun, plugins, pi, releaseBinaries: cfg.releaseBinaries.map((x) => x.name) });
      // The line of each failure the run has one for, by the failed token.
      const failText = new Map<string, FailNote>(b.failText);
      for (const [n, t] of npmRun.failText ?? []) failText.set(`npm:${n}`, t);
      for (const [n, t] of bunRun?.failText ?? []) failText.set(`bun:${n}`, t);
      for (const [n, t] of [...(plugins?.failText ?? []), ...(pi?.failText ?? [])]) failText.set(n, t);
      for (const n of failed) {
        const note = n.startsWith("release-check:") ? b.rcNotes.findLast((x) => x.startsWith(n.slice("release-check:".length))) : undefined;
        if (note) failText.set(n, note);
      }
      const disk = await diskOf(cfg.models?.dirs ?? [], rt.fs.home);
      // Whether today's later start is skipped is asked as that start asks it (okToday, after last-run.json is written). With the OS-update step
      // still to come, which can leave a follow-up owed and so undo the skip, a start is named only when it is the same either way.
      const nextStart = async () => {
        const at = (settled: boolean) => nextRun({ label: cfg.schedule?.label, fs: rt.fs, exec: rt.exec, now: new Date(), settled });
        const settled = await okToday(rt.fs, cfg.stateDir, new Date());
        const named = await at(settled);
        return settled && cfg.osUpdate.enabled && (await at(false)) !== named ? null : named;
      };
      let next = await nextStart();
      // Read once, after last-run.json: it never throws, is bounded in time and stops with the run.
      const listed = await modelsStatus(cfg.models, { home: rt.fs.home, stopping: () => !!opts.isStopping?.() || execStopping() });
      const status = (endedRc: number, endedFailed: string[], settled: boolean, into: string[]) =>
        writeStatus(statusDir, () => ({ computer: host, generatedAt: isoZone(new Date()), now: opts.isStopping?.() ? "idle" : "running", run: { started: isoZone(rt.now), ended, rc: endedRc, stopped: stoppedRun, settled, upgraded, failed: endedFailed }, held, behind: fresh?.behind, models: listed, disk, nextRun: next, failText, wayBack: wayBackOf(cfg) }), into);
      status(endRc, failed, endRc === 0 && !stoppedRun && !outage, log);
      const amend = amendLastRun;
      amendLastRun = async (lateRc, lateFailed) => {
        await amend?.(lateRc, lateFailed);
        next = await nextStart();
        // The first write already said why there is no file.
        status(lateRc, lateFailed, false, []);
      };
    } catch (e) {
      log.push(`  note: status file not written: ${oneLine(e)}`);
    }
  }
  // The new-versions command: after the run's records are written (so it sees a finished run), before the optional OS update. A dry run and a run being stopped make no call; a failure is one log line (new-versions.ts).
  if (cfg.newVersionsCommand && !dryRun && !opts.isStopping?.()) {
    await reportNewVersions({ fs: rt.fs, stateDir: cfg.stateDir, exec: rt.exec, argv: cfg.newVersionsCommand, seen: rt.fresh.seen, claudeVersion: rt.claudeVersion, log });
  }
  return { log, summary, rc, failed, ...(amendLastRun ? { amendLastRun } : {}), plan: { holds: Object.fromEntries(rt.b.plan.holds), typeAHeld: [...rt.b.plan.typeAHeld], typeAUp: [...rt.b.plan.typeAUp], typeAIf: Object.fromEntries(rt.b.plan.typeAIf) }, ...(rt.b.dryUpdateFailed ? { dryUpdateFailed: rt.b.dryUpdateFailed } : {}), ...(rt.b.dryUpdateSkipped ? { dryUpdateSkipped: true } : {}) };
}
