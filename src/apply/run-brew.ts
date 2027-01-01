// The brew phase's steps of the host apply run (run.ts drives them): the section itself, cleanup, the cask and
// app-bundle steps, and the brew status line.

import { markFor, rootCopyNotReady } from "./tailscale-root-copy.ts";
import { keptPath, loadKept, saveKept } from "./kept-kegs.ts";
import { atCaskVersion, BUNDLE_MARK, prefixedCasks, prefixedCompare } from "./cask-prefix.ts";
import { applyCaskRule, CASK_APPROVED_FILE, readApproved } from "./cask-strength.ts";
import { checkRecordedRemoved, checkRemovedAfterReinstall } from "./removed-casks.ts";
import { busyCheck, isTailscaleCask, recordPath, sameVersion, sweepTurn, type Turn } from "./tailscale-sweep.ts";
import { TAILSCALE } from "./tailscale-verify.ts";
import { join } from "node:path";
import { appBundleUpgrade, appVersionOf, loadAppWaivers, realAppNet, type AppResult } from "./appbundle.ts";
import { orphanRecords } from "./appbundle-release.ts";
import { realBinEnv, releaseBinaryUpgrade, type ReleaseResult } from "./releasebin.ts";
import { upgradeUnits } from "./dependents.ts";
import { nodeModeFs, openedNote, upgradeAndOpen } from "./keg-modes.ts";
import { STUCK_AFTER_RUNS, clearPendingRestart, pendingRestarts, recordPendingRestart, runRestarts, type RestartResult } from "./runtime-restart.ts";
import type { ApplyConfig, ReleaseCheck } from "./config.ts";
import { isStopping, LOG_ONLY, STOPPING_NOT_STARTED, onStop, type Exec } from "./exec.ts";
import { APP_STEP_MS, appEnv, appNotChecked, appReleaseOf, appWaitingOf, appSnapshotOf, gkCheck, gkRelease, gkSnapshot, realGates, type AppPrior, type AppRelease, type GkEnv, type GkOptions } from "./gatekeeper.ts";
import { caskAppAnyRunning, caskAppRunning, caskRunning, lsofMaps, type KegEnv } from "./kegs.ts";
import { appPolicy, appsNamed, caskAppPaths, howArgv } from "./running-app.ts";
import { readUnjudged, UNJUDGED_WAIT_MS, adoptInstalled, candidateRecordHold, staleSweepRecords, asUser, HOOK_VARS, brewView, kegDirFor, failUnauthorized, findCheck, holdPath, holdState, pendingPath, runHook, runHookEnd, savePending, trustState, type PendingCheck } from "./release-checks.ts";
import { pinFilter } from "./pins.ts";
import { loadApprovedTaps, outdatedVersions, tapIn } from "./taps.ts";
import { reviewedVersion, typeAReview, versionMismatch } from "./typea.ts";
import { afterFailedUpgrade, hasRecord, keepCask, markRolledBack, rolledBack } from "./cask-back.ts";
import type { TypeBRun } from "./typeb.ts";
import { handoff } from "./waiter.ts";
import { parsePrint } from "./owner-waiter.ts";
import { describeOwnerRestarts, formulaPids, ownersNotRunning, daemonNotReady } from "./run-release.ts";
import { planKey, type BrewState, type GkOps, type RunCtx, words, uniq, last, named, orderedFormulas, holdRunningBun, PKG_NAME, DECLARED_DEPS } from "./run-ctx.ts";

/** A command the exec refused because oupdate is already stopping (143, not started): it never ran, so it answered nothing. */
const refusedStopping = (r: { rc: number; timedOut?: boolean; err: string }) => r.rc === 143 && !r.timedOut && r.err === STOPPING_NOT_STARTED;

import { failureTail } from "./failure-tail.ts";

/** The real Gatekeeper env, or undefined when brew cannot say where the Caskroom and prefix are. */
export async function gkEnv(cfg: ApplyConfig, exec: Exec): Promise<GkEnv | undefined> {
  const q = async (arg: string) => {
    const r = await exec([cfg.brew, arg]);
    return r.rc === 0 ? r.out.trim() : "";
  };
  const caskroom = await q("--caskroom");
  const prefix = await q("--prefix");
  if (!caskroom.startsWith("/") || !prefix.startsWith("/")) return undefined;
  return { exec, caskroom, prefix, stateDir: cfg.stateDir, brew: cfg.brew, ...realGates(exec) };
}

/** Gatekeeper steps that say they could not run: the cask still upgrades, its note says unchecked. */
export const gkUnchecked: GkOps = {
  snapshot: async () => ({ prior: "unknown", team: "" }),
  release: async (cask) => [`  ${cask}: Gatekeeper not checked — brew --caskroom / --prefix unreadable; quarantine kept`],
  check: async (cask) => ({ note: `${cask}: not checked`, log: [] }),
  appSnapshot: async () => [],
  appRelease: async (cask, _prior, upgraded) => appNotChecked(cask, "brew --caskroom / --prefix unreadable", upgraded),
};

/** Two upgrades in a row hit the per-package time box: the rest of the run's brew upgrades wait for the next run. */
const BREAKER_AFTER = 2;
function breakerOpen(rt: RunCtx): boolean {
  if (rt.b.capHits < BREAKER_AFTER) return false;
  if (!rt.b.breakerOpened) {
    rt.b.breakerOpened = true;
    rt.log.push(`  ${rt.b.capHits} brew upgrades in a row hit the ${rt.cfg.upgradeTimeoutMs} ms time box — no more upgrades this run; the rest wait for the next run`);
  }
  return true;
}

/** How many times, and how long apart, a live run retries a brew update that found Homebrew's update lock held. */
export const UPDATE_LOCK_RETRIES = 4;
export const UPDATE_LOCK_WAIT_MS = 30_000;
/** What `brew update` prints when its lock is held: "Another `brew update` process is already running." (Homebrew Library/Homebrew/utils/lock.sh, lock(), called as `lock update` in cmd/update.sh). */
const updateLockHeld = (text: string) => /Another `brew update` process is already running/.test(text);

/** A running cask whose update goes through its restart rule: the rule's idle check decides in a live run, so a dry run says so. */
const RULE_IDLE = "if its restart rule's idle check passes";
const RULE_QUITS = "its restart rule quits and restarts the app";

export function assembleBrew(rt: RunCtx): string {
  const { dryRun, b, notify, step, quarantined, cfg } = rt;
  // Casks deferred but never tried (a step stopped first) are still listed as deferred.
  const pendingCasks = b.deferredCasks.filter((k) => !b.caskTried.has(k));
  let core: string;
  if (b.noBrew) core = "not run";
  else if (b.nothing) core = "nothing to update";
  else if (!b.sectionDone) core = "not run";
  else if (b.upgraded.length && !dryRun) {
    core = `upgraded: ${b.upgraded.join(" ")}`;
    if (pendingCasks.length) core += `; casks deferred: ${pendingCasks.join(" ")}`;
    if (b.restarted.length) core += `; restarted: ${b.restarted.join(" ")}`;
    if (b.relinkNote) core += `; ${b.relinkNote}`;
  } else if (b.flaggedAtSection) core = "FLAGGED (see notifications)";
  else if (dryRun) core = "dry-run OK";
  else if (pendingCasks.length) core = `casks deferred: ${pendingCasks.join(" ")}`;
  // A failed query or step says FAILED in front; it is never "nothing approved".
  else core = b.deferredCasks.length || b.failed.length ? "" : "nothing approved for upgrade";
  // Before any prefix is put on the core: a dry run whose brew update failed or was skipped found nothing to upgrade in the index as it is, which is not "nothing to update".
  if ((b.dryUpdateFailed || b.dryUpdateSkipped) && core === "nothing to update") core = "nothing to upgrade in the index as it is";
  if (b.unknownNote) core = `${b.unknownNote}; ${core}`;
  if (b.headNote) core = `${b.headNote}; ${core}`;
  if (quarantined) core = `${quarantined.name} QUARANTINED — unreviewed install, not restarting (${quarantined.quarantineFile}); ${core}`;
  const parts: string[] = [];
  if (dryRun && b.wouldUpgrade.length) parts.push(`would upgrade: ${b.wouldUpgrade.join(", ")}`);
  if (dryRun && b.wouldHold.length) parts.push(`would hold: ${b.wouldHold.join(", ")}`);
  // A dry run's brew update that failed or was skipped: the list is the index as it is, and nothing outdated in it is not "nothing to update" (the core says so above).
  if (b.dryUpdateSkipped) parts.push("brew update skipped (a live apply is running on this host): the list is against the index as it is");
  if (b.dryUpdateFailed) parts.push(`brew update failed (rc ${b.dryUpdateFailed}): the list is against the index as it is`);
  parts.push(...b.firewall);
  if (b.casksUp.length) parts.push(`casks upgraded: ${b.casksUp.join(" ")}`);
  if (b.casksBack.length) parts.push(`casks ROLLED BACK: ${b.casksBack.join(" ")}`);
  if (b.casksMarked.length) parts.push(`casks held (failed its check): ${b.casksMarked.join(" ")}`);
  if (b.casksUnfinished.length) parts.push(`casks held (rollback not finished): ${b.casksUnfinished.join(" ")}`);
  if (b.casksSudo.length) parts.push(`casks need sudo: ${b.casksSudo.join(" ")}`);
  if (b.casksRunning.length) parts.push(`casks held (running): ${b.casksRunning.join(" ")}`);
  if (b.casksIdleWait.length) parts.push(`casks waiting for idle: ${b.casksIdleWait.join(" ")}`);
  if (b.casksFailed.length) parts.push(`casks FAILED: ${b.casksFailed.join(" ")}`);
  if (b.breakerSkipped.length) parts.push(`upgrades stopped by the time box, waiting for the next run: ${uniq(b.breakerSkipped).join(" ")}`);
  if (b.unreadable.length) parts.push(`held, reviewer cannot read the formula: ${uniq(b.unreadable).join(" ")}`);
  if (b.gkNotes.length) parts.push(`GATEKEEPER pending: ${b.gkNotes.join("; ")}`);
  if (b.appReleased.length) parts.push(`app bundles released: ${b.appReleased.join(", ")}`);
  if (parts.length) core = core ? `${core}; ${parts.join("; ")}` : parts.join("; ");
  const failed = uniq(b.failed);
  // The check's note, plus any handoff it does not already carry (a stop or a failed re-scan).
  const stale = [b.staleNote, ...b.handoffNotes.filter((n) => !b.staleNote.includes(n))].filter(Boolean).join("; ");
  const notifyNote = !dryRun && cfg.notify === undefined ? "notify: not configured — notices were logged only" : "";
  // Empty parts are skipped, so no "; ;" when the core is empty.
  return [
    failed.length ? `FAILED: ${failed.join(" ")}` : "",
    core.replace(/; $/, ""),
    b.appNotes.join("; "),
    b.stuck.length ? `STUCK: ${b.stuck.join(" ")}` : "",
    b.pinned.length ? `PINNED: ${b.pinned.join(" ")}` : "",
    b.selfBun.length ? `HELD: ${b.selfBun.map((n) => `${n} (runs under it)`).join(", ")}` : "",
    b.runtimeIgnored.length ? `RESTART RECORDS IGNORED: ${b.runtimeIgnored.map((f) => JSON.stringify(f).replace(/;/g, "\\u003b")).join(", ")}` : "",
    b.runtimeNotes.length ? `RESTART PENDING: ${b.runtimeNotes.join(", ")}` : "",
    b.rcHeld.length ? `HELD by release check: ${b.rcHeld.join(" ")}` : "",
    b.rcNotes.length ? `release check: ${b.rcNotes.join(", ")}` : "",
    openedNote(b.modeKegs),
    ...b.sweepNotes,
    b.pinnedDaemonNote,
    b.pinWarn, stale, b.linkageNote, b.waiterNote, notifyNote,
  ].filter(Boolean).join("; ");
}

export async function brewSection(rt: RunCtx) {
  const { opts, dryRun, host, r, tb, log, b, brewHeldBase, x, notify, step, tbEnv, tbOpts, brewFailed, rcEnv, rcPending, rcBroken, rcUnchecked, gatedOutdated, cfg, fs } = rt;
  log.push("", "--- brew ---");
  b.holdsUnread = true;
  const v = await x([cfg.brew, "--version"]);
  if (v.rc === 127) {
    log.push(`${cfg.brew} not found — skipping the brew phase`);
    b.failed.push("brew-not-found");
    b.noBrew = true;
    return;
  }
  b.started = true;
  await retryPendingRestarts(rt);
  // A cask an earlier failed reinstall left uninstalled fails until it is back, even in a run whose brew update fails.
  await checkRecordedRemoved(rt);

  // 1. Sync the formula repo. A failed update ends the brew phase: the outdated list and any upgrade
  // would run against a stale tap.
  if (dryRun) {
    // The same call as the live run (it refreshes Homebrew's own tap metadata, and may migrate a renamed formula or cask, but upgrades no package), so the list below is what a live run
    // would see. A dry run has nothing to protect from a stale tap: it goes on against the index as it is and says so in the log and the summary.
    // A live apply on this host that is inside its brew work holds the brew marker (run-ctx.ts, brewMarkerPath): a brew update here would move a tap under its upgrades, so it is
    // skipped, not failed. A probe that cannot be read (anything but would-block) is unknown, not held: the update runs as it did before the marker, and the log says so (a dead run's marker is never held: the kernel drops the lock with the process).
    let live = false;
    try {
      live = (await rt.ownerLock.held?.(rt.brewMarker.path)) === true;
    } catch (e) {
      log.push(`  brew marker: could not be read (${e instanceof Error ? e.message : String(e)}); this dry run runs its brew update as it would with no live apply`);
    }
    const u = live ? undefined : await x([cfg.brew, "update"], { ...LOG_ONLY, soft: true });
    if (!u) {
      b.dryUpdateSkipped = true;
      log.push("  brew update skipped: a live apply is running its brew work on this host; this dry run goes on against the index as it is, so a release newer than it is not listed");
    }
    const out = u ? `${u.out}\n${u.err}` : "";
    if (u && (u.rc !== 0 || u.timedOut)) {
      b.dryUpdateFailed = u.timedOut ? "timeout" : String(u.rc);
      log.push(`  brew update ${u.timedOut ? "timed out" : `exited ${u.rc}`} — a tap fetch likely failed; this dry run goes on against the index as it is, so a release newer than it is not listed:`);
      log.push(...out.split("\n").filter((l) => /error|fatal|failed/i.test(l)).slice(-5).map((l) => `    ${l}`));
      if (u.rc !== 0 && updateLockHeld(out)) log.push("  brew update: Homebrew's update lock is held by another brew update (a dry run or a live run); this dry run does not wait for it");
    } else if (u) log.push(...out.trimEnd().split("\n").slice(-3));
  } else {
    // Set before the call, so a timeout (which throws) leaves it set; cleared when the update succeeds.
    b.updateFailed = true;
    let u = await x([cfg.brew, "update"], { ...LOG_ONLY });
    // brew update takes a non-blocking lock, so one that starts beside another (a dry run's, say) exits non-zero at once with the lock message. That is waited out, a few
    // times; any other failure, and a timeout (which throws above), is not retried.
    for (let n = 1; u.rc !== 0 && updateLockHeld(`${u.out}\n${u.err}`) && n <= UPDATE_LOCK_RETRIES; n++) {
      log.push(`  brew update: Homebrew's update lock is held by another brew update; retry ${n} of ${UPDATE_LOCK_RETRIES} in ${UPDATE_LOCK_WAIT_MS / 1000} s`);
      await rt.clock.sleep(UPDATE_LOCK_WAIT_MS);
      u = await x([cfg.brew, "update"], { ...LOG_ONLY });
    }
    const out = `${u.out}\n${u.err}`;
    if (u.rc !== 0) {
      log.push(`  brew update exited ${u.rc} — a tap fetch likely failed; no formula or cask is upgraded against a stale tap:`);
      log.push(...out.split("\n").filter((l) => /error|fatal|failed/i.test(l)).slice(-5).map((l) => `    ${l}`));
      await brewFailed("update");
      return;
    }
    b.updateFailed = false;
    log.push(...out.trimEnd().split("\n").slice(-3));
  }

  // 2. Outdated formulae (with --fetch-HEAD, so a HEAD install shows) and casks (greedy, so an
  // auto_updates cask shows). A query that fails is a FAILED entry, never "nothing to update".
  let f = await x([cfg.brew, "outdated", ...(b.fetchHead ? ["--fetch-HEAD"] : []), "--formula"]);
  if (f.rc !== 0 && b.fetchHead) {
    b.headNote = `outdated --fetch-HEAD FAILED (rc ${f.rc}) — HEAD installs not checked this run`;
    b.fetchHead = false;
    log.push(`  WARNING: brew ${b.headNote}; falling back to the plain query`);
    f = await x([cfg.brew, "outdated", "--formula"]);
  }
  if (dryRun) log.push("dry-run: HEAD installs are not fetched");
  let formulas: string[] = [];
  if (f.rc !== 0) await brewFailed("outdated-query");
  else formulas = words(f.out);
  // Every outdated formula, before any hold takes one out of the list: a dependent's upgrade is widened only by one that stays in it.
  const outdatedAll = [...formulas];
  const c =await x([cfg.brew, "outdated", "--cask", "--greedy-auto-updates"]);
  let casks: string[] = [];
  if (c.rc !== 0) await brewFailed("cask-outdated-query");
  else casks = words(c.out);
  const caskAll = [...casks]; // before the exclusions: a package that is only held or excluded is still behind
  // An auto-updating cask whose bundle version carries a prefix ahead of the cask version (cask-prefix.ts): brew calls it
  // current and `brew upgrade` refuses it. One that is behind joins the cask list with a brew-shaped row (so exclusions, holds,
  // the review, freshness and stuck tracking treat it like any outdated cask) and is reinstalled, not upgraded (casksSection).
  // A failed read keeps the entries only it finds.
  let prefixedRows = "";
  // The installed casks as `brew info --installed` prints them, for the cask change rule's seed (cask-strength.ts): name -> tap and definition.
  const installedDefs = new Map<string, { tap: string; sha256?: unknown; url?: unknown }>();
  if (c.rc === 0) {
    const pi = await x([cfg.brew, "info", "--installed", "--cask", "--json=v2"]);
    if (pi.rc === 0) try {
      for (const e of (JSON.parse(pi.out) as { casks?: { token?: unknown; tap?: unknown; sha256?: unknown; url?: unknown }[] }).casks ?? []) {
        if (typeof e?.token === "string" && e.token && typeof e.tap === "string") installedDefs.set(e.token, { tap: e.tap, sha256: e.sha256, url: e.url });
      }
    } catch {
      // nothing to seed from
    }
    const pc = pi.rc === 0 ? prefixedCasks(pi.out) : undefined;
    if (!pc) {
      log.push(`  WARNING: brew info --installed --cask failed (rc ${pi.rc}) or printed no readable data — prefixed cask versions not checked`);
      // Only this read finds a prefixed cask: its entry keeps its first-seen day though the cask list marks casks checked.
      rt.fresh.kept.push((e) => e.kind === "cask" && e.from.startsWith(BUNDLE_MARK) && prefixedCompare(e.from.slice(BUNDLE_MARK.length), e.to) !== undefined);
    }
    else {
      for (const p of pc.behind) log.push(`  ${p.name}: bundle ${p.bundle} is behind the cask's ${p.version} (a version prefix hides it from brew outdated, and brew will not upgrade it)`);
      for (const p of pc.current) log.push(`  ${p.name}: bundle ${p.bundle} is at the cask's ${p.version} (prefixed version read past brew)`);
      for (const p of pc.behind) {
        b.prefixed.set(p.name, p);
        if (!casks.includes(p.name)) casks.push(p.name);
        if (!caskAll.includes(p.name)) caskAll.push(p.name);
      }
      prefixedRows = pc.behind.map((p) => `${p.name} (${BUNDLE_MARK}${p.bundle}) != ${p.version}`).join("\n");
    }
  }

  // Casks never auto-managed here.
  casks = casks.filter((k) => {
    if (!named(cfg.caskExclude, k)) return true;
    const own = cfg.policyEntries?.caskExclude.find((e) => named([e.value], k));
    log.push(`  excluding ${k} (CASK_EXCLUDE — self-updates / too heavy to reinstall${own ? `; policy owner ${JSON.stringify(own.owner)}, reason ${JSON.stringify(own.reason)}` : ""})`);
    return false;
  });

  // Gated formulae outdated, read before pins hold any: a pinned one is still pulled in by a
  // dependent's upgrade. A failed outdated query: every gated formula counts (fail closed).
  if (cfg.releaseChecks?.length) {
    const gated = f.rc !== 0 ? cfg.releaseChecks.map((c) => c.formula) : formulas.filter((n) => findCheck(cfg.releaseChecks, n));
    for (const n of gated) if (!gatedOutdated.includes(last(n))) gatedOutdated.push(last(n));
    // A gated formula not installed counts too: a dependent's upgrade would install it fresh (a held
    // release included) with no before, check or rollback. A failed list: every gated formula counts.
    const inst = await x([cfg.brew, "list", "--formula", "--full-name"]);
    const have = inst.rc === 0 ? words(inst.out).map(last) : [];
    // The tailscale app (a cask) is gated like the formula while tailscale is risky: a cask or formula that would pull it in waits.
    if (cfg.riskyKeepPrevious.some((q) => last(q) === "tailscale") && !gatedOutdated.includes("tailscale-app")) gatedOutdated.push("tailscale-app");
    for (const c of cfg.releaseChecks) {
      const n = last(c.formula);
      if (!have.includes(n) && !gatedOutdated.includes(n)) gatedOutdated.push(n);
    }
  }

  // The bun this run is executing. Upgrading Homebrew's bun replaces that binary mid-run
  // (brew cleanup then deletes the keg). It is held; a deliberate step updates it later.
  const self = holdRunningBun(formulas, opts.bunExec ?? process.execPath);
  // With config `restart` it is upgraded instead, its old keg kept until the restarts are done (runtimeRestartStep), so no hold stays open past the run.
  if (cfg.restart && self.held.length) {
    // The record goes down BEFORE the upgrade: a run killed after brew installed and before the restarts, a brew that exits non-zero after installing, or a restart step that never
    // runs all leave it, and the next run restarts the services. A record that cannot be written stops the upgrade (it is held, as without the config).
    const go: string[] = [];
    const stop: string[] = [];
    for (const n of self.held) {
      try {
        if (!dryRun) await recordPendingRestart({ fs, stateDir: cfg.stateDir }, last(n), "upgrade started");
        go.push(n);
        log.push(`  ${dryRun ? "dry-run: would upgrade" : "upgrading"} ${n} under the run (restart.services: its old keg is kept until the restarts are done)`);
      } catch (e) {
        log.push(`  FAILED: could not record the pending restart of ${n} before its upgrade: ${e instanceof Error ? e.message : String(e)} — ${n} is not upgraded`);
        b.failed.push(`pending-restart-record:${n}`);
        stop.push(n);
      }
    }
    if (go.length) b.runtimeSelf.push(...go);
    self.kept = [...formulas].filter((f) => !stop.includes(f));
    self.held = stop;
  }
  for (const n of self.held) {
    log.push(`  holding ${n} (runs under it)`);
    holdOf(b, "formula", n, "runs under it");
  }
  b.selfBun.push(...self.held);
  formulas = self.kept;

  // Pinned tools (brew pin, or a repo's pins.json) are held, never upgraded.
  const pinnedQ = await x([cfg.brew, "list", "--pinned"]);
  if (pinnedQ.rc !== 0) {
    b.pinWarn = `WARNING: brew list --pinned failed (rc ${pinnedQ.rc}) — brew pins not read, repo pins still held`;
    log.push(`  ${b.pinWarn}`);
  }
  b.holdsUnread = false;
  for (const e of cfg.policyEntries?.pinRoots ?? []) log.push(`  pin root ${JSON.stringify(e.value)} from the policy: owner ${JSON.stringify(e.owner)}, reason ${JSON.stringify(e.reason)}`);
  const files = fs.pinFiles(cfg.pinRoots);
  for (const [kind, names] of [["brew", formulas], ["cask", casks]] as const) {
    const p = pinFilter(kind, names, { brewPinned: pinnedQ.rc === 0 ? words(pinnedQ.out) : [], files });
    if (kind === "brew") log.push(...p.warnings.map((w) => `  ${w}`));
    for (const n of p.pinned) {
      log.push(`  holding ${n.replace(/\(.*$/, "")} (pinned: ${n.replace(/^[^(]*\(|\)$/g, "")})`);
      holdOf(b, kind === "brew" ? "formula" : "cask", n.replace(/\(.*$/, ""), `pinned: ${n.replace(/^[^(]*\(|\)$/g, "")}`);
    }
    b.pinned.push(...p.pinned);
    if (kind === "brew") formulas = p.kept;
    else casks = p.kept;
  }

  // Tailscale goes one host at a time: this host waits for its turn in the canary order (tailscale-sweep.ts).
  ({ formulas, casks } = await sweepGate(rt, formulas, casks));

  // Release checks: a held release is not upgraded to (a newer one is); a dry run says what it would do.
  if (cfg.releaseChecks?.length) {
    const keep: string[] = [];
    for (const n of formulas) {
      const rc = findCheck(cfg.releaseChecks, n);
      if (!rc) {
        keep.push(n);
        continue;
      }
      const f = last(n);
      const open = rcPending.get(f) ?? rt.rcOpenLeft.get(f);
      if (open) {
        // Never a second upgrade over an unfinished one: its from stays the rollback baseline.
        log.push(`  holding ${f} (its release check of ${open.from || "?"} → ${open.to ?? "?"} is not finished — finished first)`);
        holdOf(b, "formula", n, open.invalidate?.length ? `its sweep record of ${open.invalidate.join(", ")} is still to be removed` : "its release check is not finished");
        b.rcHeldNames.push(n);
        continue;
      }
      if (rcBroken.includes(f)) {
        log.push(`  holding ${f} (its release check record ${pendingPath(cfg.stateDir, f)} is unreadable — fix or remove it)`);
        holdOf(b, "formula", n, "its release check record is unreadable");
        b.rcHeld.push(`${f} (record unreadable)`);
        b.rcHeldNames.push(n);
        continue;
      }
      const view = await brewView(rcEnv.exec, cfg.brew, n, kegDirFor(rcEnv));
      const hs = await holdState(rcEnv, f);
      if (hs.unreadable) {
        log.push(`  holding ${f} (its release check hold ${holdPath(cfg.stateDir, f)} is unreadable — fix or remove it)`);
        holdOf(b, "formula", n, "its release check hold is unreadable");
        b.rcHeld.push(`${f} (hold unreadable)`);
        b.rcHeldNames.push(n);
        continue;
      }
      // A hold is only ever compared with a version read: no candidate, no upgrade this run.
      if (!view?.candidate) {
        log.push(`  holding ${f} (release check: its candidate version could not be read — not upgraded this run)`);
        holdOf(b, "formula", n, "release check: its candidate version could not be read");
        b.rcNotes.push(`${f} not upgraded, candidate unreadable`);
        b.rcHeldNames.push(n);
        continue;
      }
      const hold = hs.hold;
      if (hold && view.candidate === hold.version) {
        log.push(`  holding ${f} ${hold.version} (HELD by release check — ${hold.kind === "unjudged" ? "never judged" : "failed"} ${hold.at}, rolled back to ${hold.from}; a newer release is tried)`);
        holdOf(b, "formula", n, `held by release check: ${hold.version}`);
        b.rcHeld.push(hold.kind === "unjudged" ? `${f} (never judged ${hold.version})` : `${f} ${hold.version}`);
        b.rcHeldNames.push(n);
        continue;
      }
      // A version the check could not judge waits its 20 hours before it is asked again (the count is kept beside the holds).
      const uj = await readUnjudged(rcEnv, f, view.candidate);
      if (uj && Date.now() - uj.last < UNJUDGED_WAIT_MS) {
        log.push(`  holding ${f} ${uj.version} (not judged ${uj.tries} time${uj.tries === 1 ? "" : "s"}; asked again after 20 hours)`);
        holdOf(b, "formula", n, `not judged: ${uj.version}`);
        b.rcNotes.push(`${f}: ${uj.version} not judged, tried again later`);
        b.rcHeldNames.push(n);
        continue;
      }
      // The check needs its owner restarted onto the new version: one not running means the check can
      // never run, so nothing is upgraded (and the keg is left alone).
      const why = await uncheckedBlock(rt, f, rc);
      if (why === "") {
        log.push(dryRun
          ? `  dry-run: release check ${f}: its owner ${rc.owners!.join(" ")} is not loaded and nothing runs from it (ownerUnloaded: upgrade) — would upgrade with no before, check or after`
          : `  release check ${f}: its owner ${rc.owners!.join(" ")} is not loaded and nothing runs from it (ownerUnloaded: upgrade) — no check this run, asked again right before the upgrade`);
        rcUnchecked.set(f, { owners: [...rc.owners!], name: n });
        keep.push(n);
        continue;
      }
      if (why) {
        await ownerHold(rt, n, f, why);
        continue;
      }
      keep.push(n);
      if (dryRun && rc.builtin && cfg.tailscaleRootCopy) {
        // A root-copy host: the keg only, nothing is restarted, then the wait for the root step (a live run reads the daemon and the root step's result each run).
        log.push(`  dry-run: release check ${f}: would upgrade the keg only to ${view?.candidate ?? "?"} keeping the previous keg ${view?.current ?? "?"}, restart nothing, then wait for the root step (or check at once when the daemon already runs ${view?.candidate ?? "?"})${cfg.tailscaleRootCopy.request ? ", and ask for it once with the version appended (apply.tailscaleRootCopy.request) when the daemon still runs the old version" : ""}`);
      } else if (dryRun) {
        const to = view?.candidate ?? "?";
        log.push(`  dry-run: release check ${f}: would run ${rc.before ? `before [${asUser(rc, rc.before, HOOK_VARS).join(" ")}], ` : ""}the upgrade to ${to} keeping the previous keg ${view?.current ?? "?"}, the owner restart, the check [${asUser(rc, rc.command).join(" ")}] with GATE_VERSION=${to}${rc.after ? `, then after [${asUser(rc, rc.after, HOOK_VARS).join(" ")}]` : ""}`);
        // The owner restart named: each owner and the argv a live run would use (read only; run-release.ts).
        // Soft: a read that times out is "not named", never a throw that would end the brew section before the later formulas and casks are named. (The other reads on this path,
        // brewView above and requiredJobs' file checks, already do not throw or never run a command.)
        // A built-in check whose opt link is not "ok" is held by a live run (upgradeFormula: "the version in use could not be read"): no restart is named for an upgrade that does not run.
        const optHeld = rc.builtin && view?.optState !== "ok";
        const cel = optHeld ? undefined : await x([cfg.brew, "--cellar", f], { soft: true });
        const rackDir = cel && cel.rc === 0 && !cel.timedOut ? cel.out.trim() : "";
        if (optHeld) log.push(`  dry-run: release check ${f}: owner restart: not named (the opt link does not give a version in use, so a live run holds this upgrade)`);
        else if (view?.current && rackDir.startsWith("/")) log.push(...(await describeOwnerRestarts(rt, f, join(rackDir, view.current))));
        else log.push(`  dry-run: release check ${f}: owner restart: not named (the cellar or the version in use could not be read)`);
      }
    }
    formulas = keep;
  }

  // A dry run asks the config's busy check too (it only reads) where a live run does: for a formula the sweep decided on that no release-check hold has stopped (a version held by a release check shows
  // that hold, never "busy"). It says what a live run would do with the answer: busy, failed and timed out all hold it, as the live attempt does (upgradeFormula, right before the install).
  if (rt.dryRun && cfg.tailscaleBusyCheck) {
    const keepAfterBusy: string[] = [];
    for (const n of formulas) {
      if (last(n) !== "tailscale" || !rt.sweepGated.has(last(n))) {
        keepAfterBusy.push(n);
        continue;
      }
      const busy = await busyCheck(x, cfg.tailscaleBusyCheck);
      if (busy) {
        log.push(`  dry-run: a live run would hold ${last(n)} (tailscale sweep: ${cfg.host} busy (${busy}), held; retry next run)`);
        holdOf(b, "formula", n, `tailscale sweep: ${cfg.host} busy (${busy})`);
        continue;
      }
      log.push(`  dry-run: the busy check says ${cfg.host} is idle; a live run asks it again right before the install`);
      keepAfterBusy.push(n);
    }
    formulas = keepAfterBusy;
  }

  const brewOk = f.rc === 0 && c.rc === 0;
  // Every outdated row for the freshness record, held, pinned and excluded ones too: a hold is what must show as behind.
  const noteRows = (out: string) =>
    rt.fresh.note(["formula", "cask"], out.split("\n").flatMap((l) => {
      const m = l.trim().match(/^(\S+) \([^)]*\)(?:, \S+ \([^)]*\))* (<|!=) /);
      if (!m) return [];
      const name = last(m[1]!);
      const [from = "?", to = "?"] = outdatedVersions(name, l).split("→");
      return [{ kind: m[2] === "<" ? "formula" : "cask", name, from, to } as const];
    }));
  const seeds = new Map([...installedDefs].filter(([, d]) => tapIn(d.tap, cfg.officialTaps)).map(([k, d]) => [k, d] as const));
  if (!formulas.length && !casks.length) {
    // Nothing is pending, but the installed casks are still recorded at their current strength (cask-strength.ts): the first update of one is compared with it.
    if (seeds.size) {
      const seed = applyCaskRule([], new Map(), await readApproved(fs, cfg.stateDir), { seeds, dryRun });
      log.push(...seed.log);
      if (seed.next && !dryRun) await fs.writeFile(join(cfg.stateDir, CASK_APPROVED_FILE), JSON.stringify(seed.next));
    }
    if (brewOk && !outdatedAll.length && !caskAll.length) rt.fresh.note(["formula", "cask"], []);
    else if (brewOk) {
      // Everything outdated is held or excluded: read the rows for their versions; a failed read notes nothing, so no entry is pruned.
      const hq = await x([cfg.brew, "outdated", "--verbose", "--greedy-auto-updates", ...(b.fetchHead ? ["--fetch-HEAD"] : [])]);
      if (hq.rc === 0) noteRows(`${hq.out}${hq.err}\n${prefixedRows}`);
    }
    log.push(b.dryUpdateSkipped ? "brew: nothing to upgrade in the index as it is (this dry run's brew update was skipped)" : b.dryUpdateFailed ? "brew: nothing to upgrade in the index as it is (this dry run's brew update failed)" : "brew: nothing to update");
    if (!b.failed.length) b.nothing = true;
    return;
  }

  // Never review a list brew failed to produce.
  const vq = await x([cfg.brew, "outdated", "--verbose", "--greedy-auto-updates", ...(b.fetchHead ? ["--fetch-HEAD"] : [])]);
  if (vq.rc !== 0) {
    await brewFailed("outdated-query");
    return;
  }
  if (brewOk) noteRows(`${vq.out}${vq.err}\n${prefixedRows}`);
  // Excluded and held names stay out of the review table too (literal, by last segment). A cask exclusion hides a cask row only:
  // a formula that shares the name stays in the table (and so in the version record) unless a pin or hold names it.
  const hold = brewHeldBase();
  const verbose = `${vq.out}${vq.err}${prefixedRows ? `\n${prefixedRows}` : ""}`.split("\n").filter((l) => {
    const n = l.trim().split(/\s+/)[0] ?? "";
    return !(named(hold, n) || (named(cfg.caskExclude, n) && !outdatedAll.some((f) => last(f) === last(n))));
  }).join("\n");
  log.push(verbose.trimEnd(), "");
  b.verbose = verbose;
  // The versions this run moves from, on disk before the first upgrade (run-record.ts).
  // brew prints a formula row as "<name> (<installed>) < <new>" and a cask row as "<token> (<installed>) != <new>"
  // (Homebrew cmd/outdated.rb and cask/cask.rb; a formula with kegs from two full names lists its groups joined by ", "), so a formula and a cask that share a name are told apart by their own
  // row, never by order. A row whose kind has no entry left in the list (an excluded cask) is not recorded.
  await rt.record.add(
    verbose.split("\n").flatMap((l) => {
      const m = l.trim().match(/^(\S+) \([^)]*\)(?:, \S+ \([^)]*\))* (<|!=) /);
      if (!m) return [];
      const name = last(m[1]!);
      const manager = m[2] === "<" ? (formulas.some((f) => last(f) === name) ? "brew-formula" : undefined) : casks.some((k) => last(k) === name) ? "brew-cask" : undefined;
      const [from = "?", to = "?"] = outdatedVersions(name, l).split("→");
      return manager ? [{ manager, name, from, to } as const] : [];
    }),
  );

  // 3. Tap tiers. Type B is the config's list plus this host's approved taps.
  let typeBTaps = cfg.typeBTaps;
  if (cfg.approvedTapsFile) {
    const t = await fs.readFile(cfg.approvedTapsFile);
    if (t !== undefined) {
      const l = loadApprovedTaps(t, host, typeBTaps, { hostPrefixes: cfg.hostPrefixes });
      typeBTaps = l.taps;
      log.push(...l.warnings.map((w) => `  ${w}`));
    } else if (await fs.exists(cfg.approvedTapsFile)) log.push(`  WARNING: ${cfg.approvedTapsFile} unreadable — no tap approvals this run`);
  }
  let typeA: string[] = [];
  const typeBPairs: { pkg: string; tap: string }[] = [];
  const unknownF: { pkg: string; tap: string }[] = [];
  const unresolvedF: string[] = [];
  // A pending formula whose own tap is no longer tapped (an orphan keg): pkg -> that tap.
  const untappedF = new Map<string, string>();
  if (formulas.length) {
    const tapOf = new Map<string, string>();
    /** One brew info call; false when brew failed or printed nothing readable (the map is left as it was). */
    const readTaps = async (names: string[]): Promise<boolean> => {
      const info = await x([cfg.brew, "info", "--json=v2", ...names]);
      if (info.rc !== 0) return false;
      let es: { name?: unknown; full_name?: unknown; tap?: unknown }[];
      try {
        es = (JSON.parse(info.out) as { formulae?: { name?: unknown; full_name?: unknown; tap?: unknown }[] }).formulae ?? [];
        if (!Array.isArray(es)) return false;
      } catch {
        return false;
      }
      for (const e of es) {
        const tap = typeof e?.tap === "string" && e.tap ? e.tap : "unknown";
        for (const n of [e?.name, e?.full_name]) if (typeof n === "string" && n) tapOf.set(n, tap);
      }
      return true;
    };
    // brew fails the whole batch when one name cannot be loaded (an installed formula whose tap was
    // removed): ask per name then, so only the names that fail on their own stay unresolved.
    if (!(await readTaps(formulas))) {
      log.push("  WARNING: brew info failed for the pending formulae as a batch — asking per formula");
      const failed: string[] = [];
      for (const pkg of formulas) if (!(await readTaps([pkg]))) failed.push(pkg);
      if (failed.length) log.push(`  WARNING: could not read formula tap data from brew for: ${failed.join(" ")} — treating them as unverified`);
      const owner = (pkg: string) => pkg.split("/").length === 3 ? pkg.split("/").slice(0, 2).join("/") : undefined;
      if (failed.some((pkg) => owner(pkg))) {
        const t = await x([cfg.brew, "tap"]);
        if (t.rc === 0) {
          const tapped = new Set(words(t.out).map((w) => w.toLowerCase()));
          for (const pkg of failed) {
            const tap = owner(pkg);
            if (tap && !tapped.has(tap.toLowerCase())) untappedF.set(pkg, tap);
          }
        }
      }
    }
    for (const pkg of formulas) {
      const tap = tapOf.get(pkg);
      if (tap === undefined) unresolvedF.push(pkg);
      else if (tapIn(tap, cfg.officialTaps)) typeA.push(pkg);
      else if (tapIn(tap, typeBTaps)) typeBPairs.push({ pkg: last(pkg), tap });
      else unknownF.push({ pkg: last(pkg), tap });
    }
  }
  // Casks by tap too, keyed on the name brew outdated gave (never the token echoed back), and
  // queried with --cask so a name that is also a formula is not answered about the formula.
  let keptCasks: string[] = [];
  const typeBCasks: string[] = [];
  const caskDefs = new Map<string, { sha256?: unknown; url?: unknown }>();
  const unknownC: { pkg: string; tap: string }[] = [];
  // A dry run whose batched cask lookup timed out: every cask is held as "check timed out" below, none is classified (an unreadable answer is not an unknown tap).
  const infoTimedOut: string[] = [];
  if (casks.length) {
    // A dry run does not end the section on a timeout, so its formulas are still named: every cask is then held as "check timed out" (below), none is classified; the live run throws as before.
    const info = await x([cfg.brew, "info", "--json=v2", "--cask", ...casks], dryRun ? { soft: true } : undefined);
    const tapOf = new Map<string, string>();
    if (info.rc === 0) try {
      for (const e of (JSON.parse(info.out) as { casks?: { token?: unknown; tap?: unknown; sha256?: unknown; url?: unknown }[] }).casks ?? []) {
        if (typeof e?.token === "string" && e.token) {
          tapOf.set(e.token, typeof e.tap === "string" && e.tap ? e.tap : "unknown");
          caskDefs.set(e.token, { sha256: e.sha256, url: e.url });
        }
      }
    } catch {
      // an empty map: every cask below is unresolved
    }
    if (dryRun && info.timedOut) log.push("  WARNING: the batched lookup of the casks' taps timed out — this dry run holds every pending cask as \"check timed out\"");
    else if (!tapOf.size) log.push("  WARNING: could not read cask tap data from brew — treating all pending casks as unverified");
    if (dryRun && info.timedOut) infoTimedOut.push(...casks);
    else for (const k of casks) {
      const tap = tapOf.get(k);
      if (tap === undefined) unknownC.push({ pkg: k, tap: "tap-unresolved" });
      else if (tapIn(tap, cfg.officialTaps)) keptCasks.push(k);
      else if (tapIn(tap, typeBTaps)) typeBCasks.push(`${k}(${tap})`);
      else unknownC.push({ pkg: k, tap });
    }
  }
  const show = (xs: string[]) => (xs.length ? xs.join(" ") : "(none)");
  const unknownShown = [...unknownF.map((u) => `${u.pkg}(${u.tap})`), ...unresolvedF.map((u) => `${u}(${untappedF.has(u) ? `untapped:${untappedF.get(u)}` : "tap-unresolved"})`), ...unknownC.map((u) => `${u.pkg}(${u.tap})`)];
  log.push("Tier split:", `  Type A (first-party): ${show([...typeA, ...keptCasks])}`, `  Type B (third-party trusted): ${show(typeBPairs.map((p) => p.pkg))}`);
  log.push(`  Unknown tap: ${show(unknownShown)}`);
  if (typeBCasks.length) log.push(`  Trusted tap, no cask review path (skipped): ${typeBCasks.join(" ")}`);
  log.push("");

  // 4. Unknown taps: isolated, never block the host. Each pending formula gets an advisory
  // review (never installed, its notices logged only); one notice asks for the tap's approval.
  if (unknownShown.length || typeBCasks.length) {
    b.flagged = true;
    const tbNote = typeBCasks.length ? `; trusted-tap cask(s) skipped (no cask review path): ${typeBCasks.join(" ")}` : "";
    const items: string[] = [];
    if (unknownF.length || unknownC.length) {
      const a = await tb.awaiting(tbEnv, r, unknownF, unknownC, verbose, tbOpts);
      log.push(...a.log);
      if (a.items) items.push(a.items);
    }
    for (const pkg of unresolvedF) items.push(`${untappedF.has(pkg) ? `(untapped ${untappedF.get(pkg)})` : "(unresolved tap)"} (${pkg} ${outdatedVersions(pkg, verbose, "<")}, review: n/a)`);
    const where = cfg.approvedTapsFile ?? "the approved-taps file (apply.approvedTapsFile)";
    if (items.length) {
      const list = items.join("; ");
      b.unknownNote = `FLAGGED — awaiting tap approval: ${list} — approve a tap by adding it to ${where}${tbNote}`;
      await notify(`⚠️ <b>${host} brew FLAGGED — awaiting tap approval</b>\n${list}${tbNote}\nHeld until the tap is approved; official Homebrew upgrades still proceed.\nApprove a tap once by adding a row to ${where} (tap, host or *, date, note); its updates then take the normal Type B review.\nLog: ${cfg.logFile ?? "-"}`);
    } else {
      b.unknownNote = `FLAGGED — ${tbNote.slice(2)}`;
      await notify(`⚠️ <b>${host} brew FLAGGED — trusted-tap cask skipped</b>\n${tbNote.slice(2)}\nLog: ${cfg.logFile ?? "-"}`);
    }
    log.push(`brew: awaiting tap approval — skipping [${unknownShown.join(" ")}${tbNote}], continuing with the rest`);
  }

  // 4b. The cask change rule: an official-tap cask whose new definition checks less than the last approved one is held (cask-strength.ts).
  if (keptCasks.length || seeds.size) {
    const rule = applyCaskRule(keptCasks, caskDefs, await readApproved(fs, cfg.stateDir), { seeds, dryRun });
    log.push(...rule.log);
    if (rule.held.length) {
      b.flagged = true;
      const shownHeld = rule.held.map((h) => `${h.name} (${h.why})`);
      for (const h of rule.held) {
        log.push(`  cask ${h.name}: ${h.why}: held, not upgraded`);
        b.plan.typeAHeld.add(planKey("cask", h.name));
        b.reasons.set(`cask:${last(h.name)}`, { code: "cask-definition", text: h.why });
      }
      keptCasks = rule.kept;
      b.unknownNote = [b.unknownNote, `FLAGGED — cask definition weaker than the last approved: ${shownHeld.join("; ")}`].filter(Boolean).join("; ");
      await notify(`⚠️ <b>${host} cask FLAGGED — definition weaker than the last approved</b>\n${shownHeld.join("\n")}\nHeld; the other casks go on.\nLog: ${cfg.logFile ?? "-"}`);
    }
    if (rule.next && !dryRun) await fs.writeFile(join(cfg.stateDir, CASK_APPROVED_FILE), JSON.stringify(rule.next));
  }

  // 5. Type A: the deterministic version policy holds only what it names; the rest upgrades.
  if (typeA.length || keptCasks.length || infoTimedOut.length) {
    const all = [...typeA, ...keptCasks];
    if (all.length) log.push(`--- Type A review (${all.length} packages) ---`);
    // Each kind reads only its own rows: an excluded cask row that shares a formula's name is not a second row for the formula.
    const af = typeAReview(typeA, verbose, cfg.sensitive, "<");
    const ac = typeAReview(keptCasks, verbose, cfg.sensitive, "!=");
    const heldAll = [...af.held, ...ac.held.filter((n) => !af.held.includes(n))];
    const a = { held: heldAll, text: heldAll.length ? `FLAG\nHOLD: ${heldAll.join(" ")}\n${TYPE_A_WHY}` : "APPROVE" };
    if (all.length) log.push("┌─ Type A review", ...a.text.split("\n").map((l) => `│ ${l}`), "└─");
    if (a.held.length) {
      b.flagged = true;
      // The held set is kept per kind: a same-name formula and cask are held only by their own review.
      const heldF = new Set(af.held);
      const heldC = new Set(ac.held);
      const wasFormula = new Set(typeA);
      const wasCask = new Set(keptCasks);
      typeA = typeA.filter((p) => !heldF.has(p));
      keptCasks = keptCasks.filter((p) => !heldC.has(p));
      await notify(`⚠️ <b>${host} Type A — holding ${a.held.length} pkg(s), upgrading rest</b>\nheld: ${a.held.join(" ")}\nSensitive major increase or unverifiable version baseline.\nLog: ${cfg.logFile ?? "-"}`);
      log.push(`Type A: holding [${a.held.join(" ")}] — upgrading [${[...typeA, ...keptCasks].join(" ")}]`);
      for (const n of a.held) {
        if (heldF.has(n) && wasFormula.has(n)) {
          b.plan.typeAHeld.add(planKey("formula", n));
          b.reasons.set(`formula:${last(n)}`, { code: "type-a", text: TYPE_A_WHY });
        }
        if (heldC.has(n) && wasCask.has(n)) {
          b.plan.typeAHeld.add(planKey("cask", n));
          b.reasons.set(`cask:${last(n)}`, { code: "type-a", text: TYPE_A_WHY });
        }
      }
    }
    typeA = await notWaiting(rt, typeA);
    keptCasks = await notWaiting(rt, keptCasks, true);
    if (!typeA.length && !keptCasks.length && !infoTimedOut.length) log.push("Type A: nothing left to upgrade after holds");
    else if (dryRun) {
      const row = (n: string, kind: "<" | "!=") => {
        const [from, to] = outdatedVersions(n, verbose, kind).split("→");
        return `${n} ${(from || "?").replace(/,\s*/g, ",")} -> ${to || "?"}`;
      };
      // The formulas first, before any cask check: what a cask check does (even a timeout) never costs the formulas their lines, summary entries or plan.
      for (const n of typeA) {
        b.wouldUpgrade.push(row(n, "<"));
        log.push(`dry-run: would upgrade ${row(n, "<")}`);
        b.plan.typeAUp.add(planKey("formula", n));
      }
      // The checks the live run makes on each cask before it upgrades it (readCask, shared with casksSection): a cask it would hold is named as held, with the
      // reason. A check that times out holds that cask, and when it is one every cask shares (--caskroom, the process scan) the rest too. A cask with a restart rule and a running app depends on the rule's own idle check, which a dry run does not run.
      const caskHeld = new Map<string, { short: string; log: string }>();
      const conditional = new Map<string, string>();
      for (const k of infoTimedOut) caskHeld.set(k, { short: "check timed out", log: "the batched lookup of the casks' taps timed out, so nothing is known of it" });
      // --caskroom and the process scan are the same for every cask: once one of them timed out, the rest are held as timed out without asking again (each ask costs a full timeout).
      let sharedTimedOut = false;
      for (const k of keptCasks) {
        if (sharedTimedOut) {
          caskHeld.set(k, { short: "check timed out", log: "a check shared by every cask (brew --caskroom or the process scan) timed out earlier in this dry run and was not asked again" });
          continue;
        }
        const marked = hasCheck(rt, k) ? (await rolledBack(rt))[k] : undefined;
        if (marked !== undefined && marked === reviewedVersion(k, b.verbose, "!=")) {
          caskHeld.set(k, { short: "failed its check", log: `${marked} failed its check here and was rolled back` });
          continue;
        }
        const c = await readCask(rt, k, true);
        if (c.timedOut === "shared") sharedTimedOut = true;
        if (c.timedOut) caskHeld.set(k, { short: "check timed out", log: "a check of it (brew info, brew --caskroom or the process scan) timed out" });
        else if (c.infoWhy) caskHeld.set(k, { short: "brew info unreadable", log: `${c.infoWhy}, so whether it needs sudo is unknown` });
        else if (c.needsSudo) caskHeld.set(k, { short: "needs sudo", log: "it needs sudo (pkg/kext); a live run flags it for manual upgrade" });
        else if (c.unread && !c.listed) caskHeld.set(k, { short: "processes unreadable", log: `the processes running from it could not be read (${c.unread})` });
        else if (c.pids.length && !c.inPlace && !c.rule) caskHeld.set(k, { short: "running", log: `a process is running from it (pid ${c.pids.join(" ")}); a live run defers it` });
        else if (c.pids.length && !c.inPlace && c.rule) conditional.set(k, c.rule.probe?.length ? RULE_IDLE : RULE_QUITS);
      }
      const goCasks = keptCasks.filter((k) => !caskHeld.has(k));
      log.push(`dry-run: would upgrade Type A formulas=[${typeA.join(" ")}] casks=[${goCasks.join(" ")}]`);
      for (const n of goCasks) {
        const cond = conditional.get(n);
        const text = `${row(n, "!=")}${cond ? ` (${cond})` : ""}`;
        if (cond) b.plan.typeAIf.set(planKey("cask", n), cond);
        b.wouldUpgrade.push(text);
        log.push(`dry-run: would upgrade ${text}`);
        b.plan.typeAUp.add(planKey("cask", n));
      }
      for (const [k, why] of caskHeld) {
        b.wouldHold.push(`${k} (${why.short})`);
        // A check that timed out says nothing of what a live run would do: its checks may answer.
        if (!b.plan.holds.has(planKey("cask", k))) b.plan.holds.set(planKey("cask", k), why.short === "check timed out" ? "not known whether a live run would upgrade it: check timed out" : `a live run would hold it: ${why.short}`);
        log.push(`dry-run: would hold ${row(k, "!=")}: ${why.log}`);
      }
      // A listed cask's app bundle: the new bundle is not there yet, so its gates cannot be checked now (a live run checks them after brew returns).
      for (const k of goCasks) if (named(cfg.releaseAppQuarantine, k)) log.push(`dry-run: ${k}: its app bundle's quarantine would be released after the upgrade if the gates hold (the new bundle is not there yet, so they cannot be checked now)`);
      for (const k of goCasks) {
        const p = b.prefixed.get(k);
        if (p) log.push(`dry-run: would reinstall ${k} (bundle ${p.bundle} behind the cask's ${p.version}; brew upgrade will not take it)`);
      }
      for (const unit of (await upgradeUnits(rt, typeA, outdatedAll)).filter((u) => u.length > 1)) log.push(`dry-run: would upgrade as one unit: ${unit.join(" ")}`);
    }
    else {
      // Recorded before the formula upgrades, so a stop part-way still leaves the casks to their phase.
      if (keptCasks.length) {
        b.deferredCasks = keptCasks;
        log.push(`Type A casks deferred until end of run: ${keptCasks.join(" ")}`);
      }
      await readCellar(rt);
      const units = await upgradeUnits(rt, typeA, outdatedAll);
      for (const [i, unit] of units.entries()) {
        if (breakerOpen(rt)) {
          b.breakerSkipped.push(...units.slice(i).flat());
          break;
        }
        let code: number | "held";
        if (unit.length === 1) code = await upgradeFormula(rt, unit[0]!);
        else {
          // Formulae that use each other, in one upgrade, bounded as one package is.
          log.push(`  upgrading as one unit: ${unit.join(" ")}`);
          code = await brewUpgrade(rt, unit);
        }
        if (code === "held") continue;
        const reached: string[] = [];
        for (const pkg of unit) {
          if (code !== 0 && unit.length > 1) {
            // A set that failed may still have upgraded some members: one now on the reviewed version counts upgraded (so its
            // relink and restart run), the rest FAILED. The run is never clean after a non-zero exit (see below).
            const now = (await brewView(rt.rcEnv.exec, cfg.brew, pkg))?.current;
            if (now !== undefined && !versionMismatch(pkg, reviewedVersion(pkg, verbose, "<"), now)) {
              log.push(`  ${pkg}: the unit's brew upgrade failed, but ${pkg} is on ${now} — counted upgraded`);
              b.upgraded.push(pkg);
              reached.push(pkg);
            } else await brewFailed(pkg);
          } else if (code !== 0) await brewFailed(pkg);
          else if (await versionHeld(rt, pkg, reviewedVersion(pkg, verbose, "<"), (await brewView(rt.rcEnv.exec, cfg.brew, pkg))?.current)) b.upgraded.push(pkg);
        }
        // Every member reached the reviewed version but brew exited non-zero: still a failure, recorded under each member name.
        if (code !== 0 && unit.length > 1 && reached.length === unit.length) for (const pkg of unit) await brewFailed(pkg);
      }
    }
  }

  // 6. Type B: per-package review, then a guarded install. Its record is ours, filled as it goes.
  if (typeBPairs.length) {
    const go = new Set(await notWaiting(rt, typeBPairs.map((p) => `${p.tap}/${p.pkg}`)));
    typeBPairs.splice(0, typeBPairs.length, ...typeBPairs.filter((p) => go.has(`${p.tap}/${p.pkg}`)));
  }
  if (typeBPairs.length) {
    await readCellar(rt);
    const into: TypeBRun = { upgraded: b.upgraded, upgradedFull: [], failed: b.failed, flagged: false, log, unreadable: b.unreadable, holds: b.typeBHeld };
    try {
      await tb.upgrades(tbEnv, r, typeBPairs, {
        ...tbOpts,
        dryRun,
        into,
        upgrade: (full) => upgradeFormula(rt, full),
        skip: (full) => {
          if (!breakerOpen(rt)) return false;
          b.breakerSkipped.push(last(full));
          return true;
        },
      });
    } finally {
      if (into.flagged) b.flagged = true;
    }
  }
}

/** A record left by an earlier run: its restarts are retried before anything else, and its old keg is kept (no install cleanup) while it is pending. */
async function retryPendingRestarts(rt: RunCtx) {
  const { cfg, log, b, fs, dryRun, x } = rt;
  if (!cfg.restart || dryRun) return;
  let names: string[];
  try {
    names = await pendingRestarts({ fs, stateDir: cfg.stateDir, log, ignored: b.runtimeIgnored });
  } catch (e) {
    log.push(`  FAILED: the pending restart records cannot be read (${e instanceof Error ? e.message : String(e)}) — no install cleanup this run`);
    b.failed.push("pending-restarts-unread");
    return;
  }
  for (const n of names) {
    log.push(`--- pending restarts of ${n} ---`);
    await settleRestart(rt, n, await runRestarts({ exec: x, fs, stateDir: cfg.stateDir, log }, cfg.restart, n, true));
  }
}

/** A restart that all exited 0 clears the formula for cleanup. A busy guard stays pending (a note); a failed service restart is also a failure of the run (FAILED, flagged, notified). */
async function settleRestart(rt: RunCtx, n: string, o: RestartResult) {
  const { b } = rt;
  if (o.state === "done") return void b.runtimeClean.push(n);
  b.runtimePending.add(n);
  // What the step printed (its last line, cleaned by oneNote: no ";", ", " or bracket in it) rides in the note and the notices; it decides nothing.
  const said = o.said ? `: ${o.said}` : "";
  b.runtimeNotes.push(`${n} (${o.state === "busy" ? "guard says busy" : `restart of ${o.service} failed`}${said})`);
  if (o.state === "failed") await rt.brewFailed(`restart:${o.service}`, o.said);
  // A record that stays pending run after run is a failure a person sees (a guard that is never idle shows nothing else).
  if ((o.runs ?? 0) >= STUCK_AFTER_RUNS && !b.runtimeStuck.has(n)) (b.runtimeStuck.add(n), await rt.brewFailed(`restart-stuck:${n}`, o.said));
}

/** After the run's other upgrades: the restarts for a runtime formula this run upgraded, then the cleanup of its old keg and of those a retry cleared. Only here does the old keg go, so nothing the run starts later loses its binary. */
export async function runtimeRestartStep(rt: RunCtx) {
  const { cfg, log, b, fs, x } = rt;
  if (!cfg.restart || rt.dryRun) return;
  const upgraded = new Set(b.upgraded.map(last));
  const failed = new Set(b.failed.map((f) => last(f.replace(/^version:/, ""))));
  for (const n of b.runtimeSelf.map(last)) {
    if (upgraded.has(n)) {
      log.push("", `--- restarts after ${n} ---`);
      await settleRestart(rt, n, await runRestarts({ exec: x, fs, stateDir: cfg.stateDir, log }, cfg.restart, n));
    } else if (failed.has(n)) {
      // brew failed or timed out (it may have installed), or the installed version is not the reviewed one: the services are restarted by the next run, and the old keg stays until then.
      b.runtimePending.add(n);
      b.runtimeNotes.push(`${n} (upgrade did not finish cleanly)`);
    } else if (!b.runtimePending.has(n)) await clearPendingRestart({ fs, stateDir: cfg.stateDir, log }, n); // not attempted (held by a gate): nothing was installed, nothing to restart
  }
  // A formula that is pending again (this run's upgrade met a busy guard or a failed restart after an old record was cleared) keeps its old keg: the services run from it.
  for (const n of new Set(b.runtimeClean)) if (!b.runtimePending.has(n)) log.push(`  cleanup ${n}:`, ...(await x([cfg.brew, "cleanup", n], { ...LOG_ONLY })).out.trimEnd().split("\n").slice(-5));
}

/** For each kept package, its rack in the Cellar and the keg that is current: the stale-keg check reads a process on another keg of the rack as stale though the keg is on disk. */
async function recordKeptRacks(rt: RunCtx, kept: string[]) {
  if (!kept.length) return;
  const { cfg, x, b, log } = rt;
  try {
    const c = await x([cfg.brew, "--cellar"]);
    const cellar = c.rc === 0 ? c.out.trim() : "";
    if (!cellar.startsWith("/")) return void log.push("  WARNING: brew --cellar is unreadable — the kept kegs are not recorded for the stale-keg check");
    for (const k of kept) {
      const v = (await brewView(x, cfg.brew, k))?.current;
      if (v) b.keptRacks.set(`${cellar}/${k}`, `${cellar}/${k}/${v}`);
      else log.push(`  WARNING: ${k}: its current keg is unreadable — a process on its kept old keg is not reported as stale`);
    }
  } catch (e) {
    log.push(`  WARNING: the kept kegs are not recorded for the stale-keg check (${e instanceof Error ? e.message : String(e)})`);
  }
}

export async function cleanup(rt: RunCtx) {
  const { log, x, quarantined, rcPending, rcBroken, cfg, fs, dryRun, b } = rt;
  log.push("--- brew cleanup ---");
  // A quarantined service's reviewed keg, and a formula whose release check has not decided (its
  // previous keg is the rollback): clean everything else by name.
  // A risky package (tailscale) is never cleaned: its previous keg stays after a pass until the next verified upgrade replaces it with the then-previous one.
  // A runtime formula the updater runs under is cleaned by runtimeRestartStep once its restarts are done, and never before.
  // A package whose restart was not made cleanly keeps its old keg (a process may still run from it); when the restart step did not finish, every upgraded package does.
  // That holds across runs: the kept set is a record in the state dir, so a later run with nothing to upgrade does not clean it away either.
  const earlier = await loadKept(fs, cfg.stateDir);
  if (earlier === undefined) {
    log.push(`  FAILED: the kept-kegs record ${keptPath(cfg.stateDir)} cannot be read — no cleanup this run (an old keg a process runs from would be lost); fix its permissions or delete it`);
    b.failed.push("kept-kegs-unread");
    return;
  }
  const now = b.restartStepDone ? [...b.keepKegs] : b.upgraded.map(last);
  let kept = [...new Set([...earlier.filter((n) => !b.keptClean.has(n)), ...now])];
  const skip = [...new Set([...kept, ...rt.b.runtimeSelf.map(last), ...rt.b.runtimePending, ...(quarantined ? [quarantined.name] : []), ...rcPending.keys(), ...rcBroken, ...cfg.riskyKeepPrevious.map(last), ...(rt.sweepLock.held === false ? orderedFormulas(cfg) : [])])];
  if (skip.length) {
    const fl = await x([cfg.brew, "list", "--formula", "--full-name"]);
    const cl = await x([cfg.brew, "list", "--cask"]);
    // A package brew no longer lists has no keg left to keep: it leaves the record (the lists are trusted only when both were read).
    if (fl.rc === 0 && cl.rc === 0) {
      const installed = new Set([...words(fl.out), ...words(cl.out)].map(last));
      const gone = kept.filter((n) => !installed.has(n) && !now.includes(n));
      if (gone.length) log.push(`  kept old kegs of packages brew no longer lists: ${gone.join(" ")} — dropped from the record`);
      kept = kept.filter((n) => !gone.includes(n));
    }
    if (!dryRun && (kept.length || earlier.length)) await saveKept(fs, cfg.stateDir, kept, log);
    await recordKeptRacks(rt, kept);
    const keep = [...words(fl.out), ...words(cl.out)].filter((n) => !skip.includes(last(n)));
    for (const k of kept) log.push(`  ${k}: ${now.includes(k) ? "its restart was not made cleanly" : "kept by an earlier run"} — cleanup skips ${k} (its old keg stays; a process may still run from it)`);
    if (quarantined) log.push(`  ${quarantined.name} quarantined — cleanup skips ${quarantined.name}`);
    for (const f of rcPending.keys()) log.push(`  ${f}: release check pending — cleanup skips ${f} (its previous keg is the rollback)`);
    for (const f of rcBroken) log.push(`  ${f}: release check record unreadable — cleanup skips ${f}`);
    if (keep.length) log.push(...(await x([cfg.brew, "cleanup", ...keep], { ...LOG_ONLY })).out.trimEnd().split("\n").slice(-5));
    return;
  }
  if (!dryRun && earlier.length) await saveKept(fs, cfg.stateDir, [], log);
  log.push(...(await x([cfg.brew, "cleanup"], { ...LOG_ONLY })).out.trimEnd().split("\n").slice(-5));
}

/**
 * The planned upgrades that do not depend on an outdated or uninstalled gated formula. brew upgrade
 * installs the dependencies a new version needs, so such an upgrade would pull the gated (or held)
 * release in with no before, check or rollback: it waits for a run where the gated formula is
 * installed and current.
 * The query is the candidate's declared dependencies, recursive, build and optional ones too: a
 * plain `brew deps` of an installed formula reads its installed keg's runtime dependencies (not
 * the new release's) and leaves out build dependencies, which a source build installs.
 * Unreadable dependencies wait too (fail closed). Every gated formula installed and current: nothing is queried.
 */
async function notWaiting(rt: RunCtx, names: string[], cask = false): Promise<string[]> {
  const { log, b, x, gatedOutdated, cfg } = rt;
  if (!gatedOutdated.length) return names;
  const keep: string[] = [];
  for (const n of names) {
    // Every planned upgrade, a gated formula (on another gated one) and a cask (its formula dependencies) too.
    // Only a formula is exempt from its own name: a cask named like a gated formula is another package.
    // soft: a read that fails or times out holds only this package (logged below), never the whole brew phase.
    const d = await x([cfg.brew, "deps", ...DECLARED_DEPS, ...(cask ? ["--cask"] : []), n], { soft: true });
    // Every line a package name, or the list is unreadable.
    const deps = d.rc === 0 ? words(d.out) : [];
    const read = d.rc === 0 && deps.every((dep) => PKG_NAME.test(dep));
    // The tailscale app, by either token, is always a gated dependency of a cask (its formula is gated by the outdated and installed lists).
    const appTokens = cask && cfg.riskyKeepPrevious.some((q) => last(q) === "tailscale") ? ["tailscale", "tailscale-app"] : [];
    const hit = read ? deps.find((dep) => (gatedOutdated.includes(last(dep)) && (cask || last(dep) !== last(n))) || appTokens.includes(last(dep))) : undefined;
    if (!read) log.push(`  ${last(n)}: not upgraded this run — its dependencies could not be read while ${gatedOutdated.join(" ")} is gated by a release check`);
    else if (hit) log.push(`  ${last(n)}: not upgraded this run — it depends on ${last(hit)}, which a release check gates; retried next run`);
    else {
      keep.push(n);
      continue;
    }
    b.rcNotes.push(`${last(n)} waits for ${hit ? last(hit) : "its dependencies"}`);
  }
  return keep;
}

/** After a Type A upgrade: true when the installed version is the reviewed one; otherwise flagged, notified and counted failed. */
async function versionHeld(rt: RunCtx, pkg: string, reviewed: string | undefined, installed: string | undefined): Promise<boolean> {
  const why = versionMismatch(pkg, reviewed, installed);
  if (!why) return true;
  const { log, b, notify, host, cfg } = rt;
  b.failed.push(`version:${pkg}`);
  b.flagged = true;
  log.push(`  Type A: ${why} — FLAGGED`);
  await notify(`⚠️ <b>${host} Type A FLAGGED</b>\n${why}\nLog: ${cfg.logFile ?? "-"}`);
  return false;
}

/**
 * Why a gated formula may not be upgraded with no check now: "" when every owner is positively unloaded
 * (ownerUnloaded: upgrade) and a complete lsof shows nothing on any keg of the formula; undefined when
 * every owner runs (the check runs as usual); otherwise the hold's reason.
 */
async function uncheckedBlock(rt: RunCtx, f: string, rc: ReleaseCheck): Promise<string | undefined> {
  if (!rc.owners?.length) return undefined;
  if (rc.ownerUnloaded !== "upgrade") {
    const downs = await ownersNotRunning(rt, rc.owners);
    return downs.length ? `its owner ${downs.map((d) => d.label).join(" ")} is not running` : undefined;
  }
  // The process scan first, then the owner probes, so the probes are the last thing before the upgrade.
  const pids = await formulaPids(rt, f);
  const downs = await ownersNotRunning(rt, rc.owners, true);
  if (!downs.length) return undefined;
  const down = downs.map((d) => d.label).join(" ");
  // Each owner as it was found: positively unloaded ("not loaded"), or anything else ("not running").
  const each = downs.map((d) => `${d.label} ${d.unloaded ? "is not loaded" : "is not running"}`).join(", ");
  if (downs.length !== rc.owners.length) return `its owner ${each} (the others run)`;
  if (!downs.every((d) => d.unloaded)) return `its owner ${each}`;
  if ("why" in pids) return `its owner ${down} is not loaded, but ${pids.why}`;
  if (pids.pids.length) return `its owner ${down} is not loaded, but pid ${pids.pids.join(" ")} runs from it`;
  return "";
}

/** A gated formula held because its check could not run: not upgraded, FAILED, notified, out of stuck. */
async function ownerHold(rt: RunCtx, n: string, f: string, why: string): Promise<void> {
  const { log, b, notify, host, cfg } = rt;
  log.push(`  holding ${f} (release check: ${why} — not upgraded, its keg is untouched)`);
  holdOf(b, "formula", n, `release check: ${why}`);
  const said = why.replace(/^its /, "");
  b.rcNotes.push(`${f} not upgraded, ${said.replace(/ is not running$/, " not running")}`);
  b.failed.push(`release-check:${f}`);
  b.flagged = true;
  await notify(`⚠️ <b>${host} release check ${f}: held, not upgraded</b>\n${said[0]!.toUpperCase()}${said.slice(1)}, so the check could not run.\nLog: ${cfg.logFile ?? "-"}`);
  b.rcHeldNames.push(n);
}

/**
 * The Cellar's path, asked once per run and BEFORE the first upgrade call (the release checks' owner probes must be the last calls before `brew upgrade`, so this read is not made between them). "" when
 * unreadable (the keg-modes step is then skipped). A dry run never asks.
 */
async function readCellar(rt: RunCtx): Promise<string> {
  if (rt.dryRun) return "";
  rt.cellarRead ??= (async () => {
    const c = await rt.x([rt.cfg.brew, "--cellar"], { soft: true }).catch(() => undefined);
    return c && c.rc === 0 ? c.out.trim() : "";
  })();
  return rt.cellarRead;
}

/**
 * Every `brew upgrade` of formulae goes through here (a single name, a unit of names, a release-checked or unchecked one, a Type B one): the new kegs get their modes opened right after brew
 * returns, before the caller restarts or checks anything (keg-modes.ts, OUP-682).
 */
async function brewUpgrade(rt: RunCtx, names: string[]): Promise<number> {
  const { cfg, x, log, b } = rt;
  const cellar = await readCellar(rt);
  return upgradeAndOpen({
    dry: rt.dryRun,
    run: () => x([cfg.brew, "upgrade", ...names], { env: rt.installEnv, timeoutMs: cfg.upgradeTimeoutMs, soft: true, ...LOG_ONLY }),
    cellar: async () => cellar,
    fs: nodeModeFs,
    log: (s) => void log.push(s),
    record: (d) => void b.modeKegs.push(...d),
  });
}

/** A formula upgrade; one with a release check records its previous keg first and runs its before. "held": not upgraded on purpose (said). */
async function upgradeFormula(rt: RunCtx, full: string): Promise<number | "held"> {
  const { now, log, stamp, b, x, installEnv, rcEnv, rcPending, rcThisRun, oweAfter, cfg } = rt;
  const unchecked = rt.rcUnchecked.get(last(full));
  if (unchecked) {
    // Asked again right before the upgrade (a review can take minutes): any change holds it, as before this check existed.
    const why = await uncheckedBlock(rt, last(full), findCheck(cfg.releaseChecks, full)!);
    if (why !== "") {
      rt.rcUnchecked.delete(last(full));
      await ownerHold(rt, unchecked.name, last(full), why ?? `its owner ${unchecked.owners.join(" ")} runs now, though it was not loaded when this run planned`);
      return "held";
    }
    // The turn was decided on one version: with no record and no rollback here, a candidate that moved since is never installed.
    const turned = rt.sweepGated.get(last(full));
    const before = turned === undefined ? undefined : await brewView(rcEnv.exec, cfg.brew, full, kegDirFor(rcEnv));
    if (turned !== undefined && before?.candidate !== turned) {
      log.push(`  ${last(full)}: not upgraded — brew no longer offers ${turned}, the version its turn was decided on; the next run decides again`);
      holdOf(b, "formula", full, `sweep: the candidate changed from ${turned}`);
      return "held";
    }
    const code = await brewUpgrade(rt, [full]);
    // A stop starts no further command, so nothing read then would say what brew did.
    if (turned !== undefined && !rt.dryRun && !rt.stoppingNow()) {
      // brew installs by name, so a newer version can arrive after the last read: no record follows that would catch it.
      const got = (await brewView(rcEnv.exec, cfg.brew, full, kegDirFor(rcEnv)))?.current;
      let moved = "";
      if (got === undefined) {
        if (code === 0) moved = `${last(full)}: brew upgrade exited 0 with no check and the installed version could not be read, the sweep decided on ${turned}`;
      } else if (got !== turned && got !== before?.current) moved = `${last(full)} ${got} is installed with no check, the sweep decided on ${turned}`;
      if (moved) {
        log.push(`  ${moved}`);
        b.rcNotes.push(moved);
        b.flagged = true;
      }
    }
    // The summary note is the restart step's, once the upgrade is counted (a Type A version mismatch is not); the
    // stale-keg step leaves it alone once brew ran it, whatever comes after.
    if (code === 0) unchecked.ran = true;
    if (code === 0) log.push(`  release check ${last(full)}: brew upgrade done with no check — its owner ${unchecked.owners.join(" ")} is not loaded; not restarted`);
    return code;
  }
  const rc = findCheck(cfg.releaseChecks, full);
  if (!rc) return brewUpgrade(rt, [full]);
  const f = last(full);
  const view = await brewView(rcEnv.exec, cfg.brew, full, kegDirFor(rcEnv));
  const cel = await x([cfg.brew, "--cellar", f]);
  const rack = cel.rc === 0 ? cel.out.trim() : "";
  // The rollback needs all three: the version in use, its rack, and whether brew trusts the formula
  // (uninstall drops the trust). Any unread: not upgraded, never upgraded without a rollback.
  const trusted = view ? await trustState(rcEnv.exec, cfg.brew, view.full) : undefined;
  // The tailscale check's baseline is the opt link's keg: a version named only by linked_keg or the one keg installed is not read (nothing is installed on a guess).
  const why = !view?.current || (rc.builtin && view.optState !== "ok") ? "the version in use could not be read" : !rack.startsWith("/") ? "its cellar could not be read" : trusted === undefined ? "its trust state could not be read" : "";
  if (!view?.current || why || trusted === undefined) {
    log.push(`  ${f}: not upgraded — release check: ${why}`);
    b.rcNotes.push(`${f} not upgraded, ${why}`);
    return 1;
  }
  // The version the turn was decided on (re-read right before the install, below).
  const gated = rt.sweepGated.get(f);
  // The version this upgrade is authorized to install: the one the sweep decided on; a builtin check that no sweep decided (none in a real config) authorizes the candidate read now.
  const authorized = gated ?? (rc.builtin ? view.candidate : undefined);
  // A root-copy host (apply.tailscaleRootCopy): the record carries the mark from its first save, before brew upgrade (tailscale-root-copy.ts): it is worked by the root-copy flow, never set aside.
  // The mark's time is this attempt's own (read here, not the run's start): a result line stamped before the attempt began never counts.
  const rootCopyMark = rc.builtin && cfg.tailscaleRootCopy ? markFor(cfg.tailscaleRootCopy, new Date()) : undefined;
  const p: PendingCheck = { formula: f, full, rack, from: view.current, trusted, beforeRan: false, at: stamp, ...(authorized !== undefined ? { gated: authorized } : {}), ...(rootCopyMark ? { rootCopy: rootCopyMark } : {}), ...(!rc.builtin && rc.canaryOrder ? { folder: f } : {}) };
  // What a hold of this attempt is filed under: a check of the config's own is no tailscale sweep.
  const lane = p.folder ? "sweep" : "tailscale sweep";
  // The config's busy check, right before this formula's own attempt (not at planning: a job can start while earlier formulae upgrade) and before any sweep record or
  // pending write: busy is a plain hold, nothing written, and the next run asks again. The owner restart asks again too (run-release.ts).
  if (gated !== undefined && !p.folder && cfg.tailscaleBusyCheck) {
    const busy = await busyCheck(x, cfg.tailscaleBusyCheck);
    if (busy) {
      log.push(`  holding ${f} (tailscale sweep: ${cfg.host} busy (${busy}), held; retry next run)`);
      holdOf(b, "formula", full, `tailscale sweep: ${cfg.host} busy (${busy})`);
      b.sweepNotes.push(`tailscale: ${cfg.host} busy, held; retry next run`);
      b.busyHeld.push(full, f);
      return "held";
    }
  }
  // The host's own older record of the version is removed at the start of an attempt, before anything is written for it, so an older verified or failed one never stands for this attempt. A
  // record that names another host, no host or cannot be read is not removed and holds the attempt (below); one that cannot be removed (a directory at its path, no access) holds the attempt: nothing is installed, and the pending record is written with the marker in its first save (ended, the version in
  // its invalidate list), so every later run asks again and a later candidate is held until the file is gone. A marker that cannot be saved holds the attempt without leaving a plain record.
  if (gated !== undefined) {
    // Only a record that names this host is this host's to delete: another host's, a hostless, malformed or unreadable one holds the attempt, named, the file left.
    const held = await candidateRecordHold(rcEnv, gated, p.folder);
    if (held !== undefined) {
      log.push(`  ${f}: not upgraded — ${held}; nothing is installed`);
      b.rcNotes.push(`${f} not upgraded, ${held.replaceAll(";", ",")}`);
      b.flagged = true;
      holdOf(b, "formula", full, `${lane}: ${held}`);
      return "held";
    }
    try {
      await rt.fs.remove(recordPath(cfg.stateDir, gated, p.folder));
    } catch (e) {
      const why = `the sweep record ${recordPath(cfg.stateDir, gated, p.folder)} could not be removed (${e instanceof Error ? e.message : String(e)})`;
      log.push(`  ${f}: not upgraded — ${why}; nothing is installed`);
      b.rcNotes.push(`${f} not upgraded, ${why}`);
      b.flagged = true;
      holdOf(b, "formula", full, `${lane}: ${why}`);
      const marked: PendingCheck = { ...p, invalidate: [gated], ended: true };
      try {
        await savePending(rcEnv, marked);
        rcPending.set(f, marked);
      } catch (e2) {
        log.push(`  ${f}: WARNING — the marker could not be saved (${e2 instanceof Error ? e2.message : String(e2)}); the attempt is held again next run`);
      }
      return "held";
    }
  }
  // Nothing remembers a record that could not be removed when its marker could not be saved either: the directory is read, and a record of another version this host did not just verify
  // holds the attempt, every run, until it is gone. Nothing is installed.
  // Tailscale's folder only: a formula with its own order is read against the keg in use, so an old record of it gives no turn.
  if (gated !== undefined && !p.folder) {
    const stale = await staleSweepRecords(rcEnv, p.from, gated);
    if (stale.length) {
      const why = `the sweep directory still holds ${stale.join("; ")}`;
      log.push(`  ${f}: not upgraded — ${why}; nothing is installed`);
      b.rcNotes.push(`${f} not upgraded, ${why.replaceAll(";", ",")}`);
      b.flagged = true;
      holdOf(b, "formula", full, `tailscale sweep: ${why}`);
      return "held";
    }
  }
  rcPending.set(f, p);
  rcThisRun.add(f);
  // Written before before runs: a run that dies from here on leaves it, and the next run owes after.
  await savePending(rcEnv, p);
  // The stop task decides at the stop whether after is owed (before ran, the upgrade started, or a verdict says run).
  oweAfter(p);
  if (rc.before) {
    p.beforeRan = true;
    await savePending(rcEnv, p);
    const hook = await runHookEnd(rcEnv, rc, "before", p, authorized ?? view.candidate);
    if (typeof hook === "object") {
      // Exit 75: this host is not up this time and before changed nothing. The record and the stop task go (nothing is owed: after is not called), the formula waits, the next run asks again.
      rcPending.delete(f);
      rcThisRun.delete(f);
      rt.rcStopOff.get(f)?.();
      rt.rcStopOff.delete(f);
      await rt.fs.remove(pendingPath(cfg.stateDir, f));
      b.rcNotes.push(`${f} waits: before says not now${hook.notNow ? `: ${hook.notNow}` : ""}`);
      // Waiting on the host, not stuck.
      b.notNowHeld.push(full, f);
      return "held";
    }
    if (hook === "failed") {
      log.push(`  ${f}: not upgraded — its release check's before failed`);
      return 1;
    }
  }
  // The version of the turn, read again right before the install (the cellar, trust and record steps above took time): brew installs by name, so this is the
  // last point the decision can be held to. The host's record of the version is removed here, at the start of an attempt, so an older verified one never
  // stands for it. A candidate that moved: nothing installed, the pending record dropped, the next run decides again.
  if (gated !== undefined) {
    const fresh = await brewView(rcEnv.exec, cfg.brew, full, kegDirFor(rcEnv));
    if (fresh?.candidate !== gated || fresh.current !== p.from || (rc.builtin && fresh.opt !== p.from)) {
      // Not the version the turn was decided on, or the version in use is no longer the one the rollback would return to (or cannot be read: no install on an unreadable baseline).
      const why = fresh?.candidate !== gated ? `brew now offers ${fresh?.candidate ?? "no version"}, the ${lane} decided on ${gated}` : rc.builtin && fresh.opt !== p.from ? `the opt link ${fresh.optState === "unread" ? "could not be read" : fresh.opt ? `names ${fresh.opt}` : "is missing or names no keg"}, not the ${p.from} it would roll back to` : `the version in use is ${fresh.current ?? "unreadable"}, not the ${p.from} it would roll back to`;
      log.push(`  ${f}: not upgraded — ${why}; the next run decides again`);
      b.rcNotes.push(`${f} not upgraded, ${fresh?.candidate !== gated ? `the candidate changed from ${gated}` : "the baseline changed or could not be read"}`);
      holdOf(b, "formula", full, `${lane}: ${fresh?.candidate !== gated ? `the candidate changed from ${gated}` : "the version in use changed or could not be read"}`);
      rcPending.delete(f);
      rcThisRun.delete(f);
      rt.rcStopOff.get(f)?.();
      rt.rcStopOff.delete(f);
      await rt.fs.remove(pendingPath(cfg.stateDir, f));
      return "held";
    }
  }
  // On the record before the upgrade: from here a stop or an error before the verdict owes after, before or not.
  // Owed only once written: a write that fails stops the upgrade, and a run that upgraded nothing owes none.
  await savePending(rcEnv, { ...p, upgradeStarted: true });
  p.upgradeStarted = true;
  const code = await brewUpgrade(rt, [full]);
  if (code === 0) {
    const now = await brewView(rcEnv.exec, cfg.brew, full, kegDirFor(rcEnv));
    // The tailscale check reads the version from the opt link alone (see adoptInstalled): a version only linked_keg names is never taken for the one in use.
    const inUse = rc.builtin ? (now?.optState === "ok" ? now.opt : undefined) : now?.current;
    if (inUse && inUse === p.from) {
      // brew exited 0 without changing the version in use (another updater installed the candidate
      // first, or brew had nothing to do): no upgrade, so no check and no rollback (the version in
      // use may be the only keg). after is owed as for an upgrade that did not complete.
      p.unchanged = true;
      await savePending(rcEnv, p);
      log.push(`  release check ${f}: brew upgrade exited 0 but ${f} is still ${p.from} — no upgrade, no check`);
    } else {
      p.upgraded = true;
      if (rc.builtin) await adoptInstalled(rcEnv, p, now, () => savePending(rcEnv, p));
      else if (now?.current) p.to = now.current;
      // Not the version the turn was decided on (the candidate moved after the last read): a confirmed fail, never checked and never recorded verified.
      if (authorized !== undefined) await failUnauthorized(rcEnv, p, () => savePending(rcEnv, p));
      await savePending(rcEnv, p);
      log.push(`  release check ${f}: ${p.from || "?"} → ${p.to ?? "?"}, the previous keg kept until the check decides`);
    }
  }
  return code;
}

/**
 * Tailscale goes one host at a time. The formula waits until every host before this one in the canary order is verified on the version brew offers (and is
 * refused on a host that is not in the order); the version the turn was decided on is kept for the upgrade, which holds if brew offers another by then. A real
 * run holds this host's sweep lock from before it reads any pending check (run.ts); a run without it holds tailscale. The tailscale cask (the GUI app) is manual
 * only: the apply run never upgrades it while tailscale is a risky package.
 */
async function sweepGate(rt: RunCtx, formulas: string[], casks: string[]): Promise<{ formulas: string[]; casks: string[] }> {
  const { cfg, log, b, x, rcEnv, sweepGated, sweepLock } = rt;
  const swept = cfg.riskyKeepPrevious.some((p) => last(p) === "tailscale");
  if (!swept && !cfg.releaseChecks?.some((c) => c.canaryOrder)) return { formulas, casks };
  const keptCasks: string[] = [];
  for (const k of casks) {
    if (!swept || !isTailscaleCask(last(k))) {
      keptCasks.push(k);
      continue;
    }
    log.push(`  holding ${last(k)} (tailscale sweep: the tailscale app is updated by hand, never by the apply run)`);
    holdOf(b, "cask", k, "tailscale sweep: the tailscale app is updated by hand");
  }
  const keep: string[] = [];
  for (const n of formulas) {
    const own = findCheck(cfg.releaseChecks, n);
    if (own?.canaryOrder && !own.builtin) {
      // A check with an order of its own: the same turn rule, on the other hosts' records of this formula.
      const view = sweepLock.held === false ? undefined : await brewView(rcEnv.exec, cfg.brew, n, kegDirFor(rcEnv));
      const turn: Turn = sweepLock.held === false
        ? { go: false, why: sweepLock.why }
        : view?.candidate
          ? await sweepTurn({ exec: x, host: cfg.host, order: own.canaryOrder, read: own.sweepRead, version: view.candidate, keys: { order: "canaryOrder", read: "sweepRead" } })
          : { go: false, why: "the version to install could not be read" };
      if (turn.go) {
        keep.push(n);
        sweepGated.set(last(n), view!.candidate!);
        continue;
      }
      if (turn.unreadable) b.rcNotes.push(`${last(n)}: ${turn.why} (later hosts wait)`);
      log.push(`  holding ${last(n)} (sweep: ${turn.why})`);
      holdOf(b, "formula", n, `sweep: ${turn.why}`);
      continue;
    }
    if (!swept || last(n) !== "tailscale") {
      keep.push(n);
      continue;
    }
    const lockOff = sweepLock.held === false;
    const view = lockOff ? undefined : await brewView(rcEnv.exec, cfg.brew, n, kegDirFor(rcEnv));
    const version = view?.candidate;
    const turn: Turn = lockOff
      ? { go: false, why: sweepLock.why }
      : version
        ? await sweepTurn({ exec: x, host: cfg.host, order: cfg.tailscaleCanaryOrder, read: cfg.tailscaleSweepRead, version })
        : { go: false, why: "the version to install could not be read" };
    // Before anything is installed: the daemon is there and runs the version in use now. A host whose daemon is missing, stopped or on another version would fail the
    // restart or the verify after the install (a fleet-visible failure, or a check pending for ever): it is held here, with no record and no effect on the fleet.
    // (A dry run reports the turn only, except on a root-copy host, and for the busy check, which a dry run asks after the release-check holds:)
    // A host whose daemon runs from a root-owned copy has its own pre-check, run in a dry run too (it only reads), and holds the upgrade with the reason when it is not ready; when it is, the keg alone is upgraded and the check waits for the root step (tailscale-root-copy.ts).
    const rootCopy = cfg.tailscaleRootCopy;
    // The release-check hold of a failed release is read here too, only for the root-copy allowance (a copy already on the offer): an unreadable hold is left to the later gate, which says it.
    const heldVersion = rootCopy && turn.go ? (await holdState(rcEnv, last(n))).hold?.version : undefined;
    const notReady = !turn.go
      ? ""
      : rootCopy
        ? await rootCopyNotReady({ ask: (argv) => x(argv, { soft: true }), exists: rt.fs.exists, readFile: rt.fs.readFile, home: rt.fs.home, uid: rt.fs.uid, tailscale: TAILSCALE }, rootCopy, view?.current, version, heldVersion)
        : !rt.dryRun
          ? await daemonNotReady(rt, view?.current)
          : "";
    if (turn.go && notReady) {
      log.push(`  holding ${last(n)} (tailscale sweep: ${notReady}; nothing is installed)`);
      holdOf(b, "formula", n, `tailscale sweep: ${notReady}`);
      // This host's turn is stuck and every host after it waits: flagged in the result, with the way out in docs/tailscale-upgrades.md ("A host that holds the sweep").
      b.flagged = true;
      b.rcNotes.push(`tailscale held at this host's turn: ${notReady} (later hosts wait, see docs/tailscale-upgrades.md)`);
      continue;
    }
    if (turn.go) {
      keep.push(n);
      sweepGated.set(last(n), version!);
      continue;
    }
    // The run result names the host that cannot be read and why: a timeout or an unreachable host is a note (asked again at the next run), any other reason asks a person.
    if (turn.unreadable) b.rcNotes.push(`tailscale: ${turn.why} (later hosts wait, see docs/tailscale-upgrades.md)`);
    log.push(`  holding ${last(n)} (tailscale sweep: ${turn.why})`);
    holdOf(b, "formula", n, `tailscale sweep: ${turn.why}`);
  }
  return { formulas: keep, casks: keptCasks };
}

const TYPE_A_WHY = "Sensitive major increase or unverifiable version baseline.";

/** Records why a name is held, as data, under its kind and full name; the first hold of that stays. */
function holdOf(b: BrewState, kind: "formula" | "cask", name: string, why: string) {
  const k = planKey(kind, name);
  if (!b.plan.holds.has(k)) b.plan.holds.set(k, why);
}

export async function appBundlesSection(rt: RunCtx) {
  const { opts, dryRun, host, r, log, b, x, notify, tbEnv, cfg, fs, exec } = rt;
  // With no entry at all a record of an entry taken out of the config is still told (below); a dry run and an empty config with nothing open say nothing.
  if (!cfg.appBundles.length && dryRun) return;
  if (cfg.appBundles.length) log.push("", "--- app bundles ---");
  const net = opts.appNet ?? realAppNet;
  // The stage-only reads (lstat, realpath, the notice record) come from the real ones unless a test's net names its own.
  const env = { lstat: realAppNet.lstat!, realpath: realAppNet.realpath!, read: realAppNet.read!, write: realAppNet.write!, readStore: realAppNet.readStore!, ...net, exec: x, git: tbEnv.git, spawnDetached: fs.spawnDetached };
  // The waivers of the state folder, once per run (a dry run and stageOnly read them the same way); a damaged store waives nothing.
  const store: Awaited<ReturnType<typeof loadAppWaivers>> = cfg.appBundles.length ? await loadAppWaivers(env.readStore, cfg.stateDir) : { list: [] };
  if (store.warning) log.push(`  ${store.warning}`);
  for (const app of cfg.appBundles) {
    // One entry's unexpected throw is its failure; the entries after it still run.
    const res: AppResult = await appBundleUpgrade(env, r, app, {
      dryRun, host, logFile: cfg.logFile, stateDir: cfg.stateDir, waivers: store.list, notify, lock: rt.ownerLock, onStop, isStopping: () => !!opts.isStopping?.() || isStopping(), caps: cfg.caps, reviewBudgetMs: cfg.reviewBudgetMs, detachedLog: join(cfg.stateDir, "restart.log"),
    }).catch((e) => thrownEntry(app.name, e));
    log.push(...res.log);
    if (res.status === "upgraded") b.appUpgraded.push(app.name);
    if (res.status === "held") {
      b.flagged = true;
      b.appHeld.push(app.name);
      b.reasons.set(`app:${app.name}`, { code: "app", text: res.note });
      if (res.findings) b.findings.set(`app:${app.name}`, res.findings);
      b.canAllow.set(`app:${app.name}`, !!res.canAllow);
    }
    else if (res.status === "failed") {
      b.flagged = true;
      b.failed.push(`app:${app.name}`);
      b.failText.set(`app:${app.name}`, res.note);
    }
    if (res.note) b.appNotes.push(res.note);
  }
  // A record that belongs to no configured entry is told, once; nothing is moved.
  if (!dryRun && (await env.lstat?.(join(cfg.stateDir, "appbundle")).catch(() => "none")) === "dir") {
    const names = cfg.appBundles.map((x) => x.name);
    const read = async (p: string) => (env.readStore ? env.readStore(p) : env.read?.(p));
    const lines = await orphanRecords({ exec: x, read, write: async (p, t) => void (await env.write?.(p, t)), remove: async (p) => void (await env.remove(p)), stateDir: cfg.stateDir, host, ...(cfg.logFile ? { logFile: cfg.logFile } : {}), names, notify: async (t) => (await notify(t)) !== false, lstat: async (p) => (await env.lstat?.(p).catch(() => "none")) ?? "none", version: (p) => appVersionOf({ exec: x }, p) }).catch(() => []);
    for (const l of lines) {
      b.flagged = true;
      b.appNotes.push(`app bundle record of no configured entry: ${l}`);
    }
  }
}

/** What an entry that threw is: failed (FAILED <lane>:<name>), with the error message as its note. */
const thrownEntry = (name: string, e: unknown): ReleaseResult => {
  const why = e instanceof Error ? e.message : String(e);
  return { status: "failed", note: `${name} failed: ${why}`, log: [`  ${name}: failed: ${why}`] };
};

/** The release-binary lane (releasebin.ts): reported like the app bundles, a hold is a flag and a broken step is the failed token bin:<name>. */
export async function releaseBinariesSection(rt: RunCtx) {
  const { opts, dryRun, log, b, cfg, now } = rt;
  if (!cfg.releaseBinaries.length) return;
  log.push("", "--- release binaries ---");
  const env = opts.binEnv ?? realBinEnv;
  // A real run holds <stateDir>/release-binaries.lock: two runs of one host would each stage and rename into the same version directory.
  // A run that cannot take it skips the lane with a flag (the other run does it); a dry run writes nothing and takes none.
  const lock = `${cfg.stateDir}/release-binaries.lock`;
  let held = false;
  if (!dryRun) {
    try {
      held = await rt.ownerLock.take(lock);
    } catch (e) {
      log.push(`  release binaries skipped: the lock could not be taken (${e instanceof Error ? e.message : String(e)})`);
      b.failed.push("bin:lock");
      return;
    }
    if (!held) {
      log.push("  release binaries skipped: another run of this host holds the release-binaries lock");
      b.appNotes.push("release binaries skipped: another run holds the lock");
      return;
    }
  }
  try {
    for (const rb of cfg.releaseBinaries) {
      // One entry's unexpected throw is its failure; the entries after it still run.
      const res = await releaseBinaryUpgrade(env, rb, { dryRun, now }).catch((e) => thrownEntry(rb.name, e));
      log.push(...res.log);
      if (res.status === "upgraded") b.appUpgraded.push(rb.name);
      // The held name reaches last-run.json (b.appHeld); b.flagged is only read right after the brew step, before this lane runs.
      if (res.status === "held") {
        b.appHeld.push(rb.name);
        b.reasons.set(`bin:${rb.name}`, { code: "app", text: res.note });
      }
      else if (res.status === "failed") {
        b.failed.push(`bin:${rb.name}`);
        b.failText.set(`bin:${rb.name}`, res.note);
      }
      if (res.note) b.appNotes.push(res.note);
    }
  } finally {
    if (held) await rt.ownerLock.release(lock).catch(() => undefined);
  }
}

/**
 * The read-only checks that decide whether a deferred Type A cask is upgraded now: its `brew info` (whether a pkg or kext needs sudo, and where its apps
 * are), then the processes running from it (the caskroom path and one strict lsof scan, fresh per cask). The live upgrade and a dry run's list both
 * use it, so a dry run names as held the casks the live run holds (all but the restart-rule case, below). It changes nothing and records nothing; the
 * callers log and act. A cask with a restart rule and a running app is NOT decided here: the rule's own idle check, app and job lookups run only in a live run,
 * so a dry run lists it as would-upgrade with that condition. `soft` (the dry run): a command that times out returns with `timedOut` set instead of
 * throwing, so a slow check holds the casks it covers (one, or every cask for a check they share) and the rest of the dry run goes on; the live run keeps throwing, as it always did.
 */
async function readCask(rt: RunCtx, cask: string, soft = false) {
  const { cfg, log, b } = rt;
  // false, or which read timed out: "info" (this cask's own brew info) or "shared" (--caskroom or the process scan: the same for every cask, so the dry run does not ask again).
  // Written by the closure below, so typed as the union (a plain `false` initialiser would narrow it to false here).
  let timedOut = false as false | "info" | "shared";
  const x: RunCtx["x"] = soft
    ? async (argv, o) => {
        const res = await rt.x(argv, { ...o, soft: true });
        if (res.timedOut) timedOut = argv[1] === "info" ? "info" : "shared";
        return res;
      }
    : rt.x;
  // A pkg or kext artifact needs sudo, which an unattended run does not have.
  const info = await x([cfg.brew, "info", "--json=v2", "--cask", cask]);
  let needsSudo = false;
  let apps: string[] = [];
  let infoWhy = info.rc !== 0 ? `brew info exited ${info.rc}` : "";
  if (!infoWhy) try {
    const arts = (JSON.parse(info.out) as { casks?: { artifacts?: unknown[] }[] }).casks?.[0]?.artifacts ?? [];
    // Where each app is installed (a rename or another appdir included): a process running from it holds the cask.
    apps = caskAppPaths(arts);
    needsSudo = arts.some((a) => !!a && typeof a === "object" && ("pkg" in a || "kext" in a));
  } catch {
    infoWhy = "brew info printed no readable data";
  }
  const prefixed = b.prefixed.get(cask);
  if (infoWhy || needsSudo || timedOut) return { infoWhy, needsSudo, apps, room: "", maps: undefined as string | undefined, unread: "", listed: false, rule: undefined, prefixed, pids: [] as string[], inPlace: false, timedOut };
  // An upgrade removes the cask's binaries and app: one with a process running from it waits for the next run.
  const rq = await x([cfg.brew, "--caskroom"]);
  const room = rq.rc === 0 ? rq.out.trim() : "";
  const lsofRead: { clean?: boolean; why?: string; dirty?: string } = {};
  // One full scan per cask, fresh on purpose (an earlier cask's upgrade changes what runs); each holds up to ~3.6x its output (up to
  // ~460 MiB at the 128 MiB bound) until it ends. Not hoisted: a per-run scan could miss a process started since.
  // Strict and complete: exit 0, nothing on stderr, the header, at least one process, every row whole, the last line
  // ended. Anything less is not a scan: a process missing from it would let its cask upgrade.
  const read = room.startsWith("/") ? await lsofMaps({ exec: x } as KegEnv, cfg.lsof, log, true, lsofRead) : undefined;
  const maps = lsofRead.clean ? read : undefined;
  // inPlaceCasks matches brew's short cask name exactly (case-sensitive); a tap-qualified entry never matches.
  // The policy of the cask: its runningApps entry, else inPlaceCasks (a "*" there lists every cask that reaches this point: the exclusions were
  // applied above, so an excluded cask never gets here), else wait. A prefixed cask is reinstalled in place never: inPlaceCasks does not apply, "*"
  // included; only a restart entry can update it while it runs.
  const pol = appPolicy(cfg, cask);
  const rule = pol.entry?.policy === "restart" ? pol.entry : undefined;
  const listed = pol.policy === "in-place" && !prefixed;
  // lsof failing or printing less than a complete scan, or `brew --caskroom` failing, is never "none running" (fail
  // closed): not upgraded, FAILED, retried next run. A listed cask upgrades with processes running anyway.
  const unread = maps !== undefined ? "" : room.startsWith("/") ? `lsof ${lsofRead.why ?? lsofRead.dirty ?? "failed"}` : `brew --caskroom ${rq.rc !== 0 ? `exited ${rq.rc}` : "printed no path"}`;
  const pids = maps === undefined ? [] : caskRunning(maps, room, cask, apps);
  const inPlace = pids.length > 0 && listed;
  return { infoWhy, needsSudo, apps, room, maps, unread, listed, rule, prefixed, pids, inPlace, timedOut };
}

/**
 * A cask named in apply.releaseAppQuarantine that brew does not list as installed (a misspelled name, or one removed): one line and a pending part, so the reader does not believe it is covered.
 * Only with the setting (the one extra `brew list --cask`); a list that cannot be read is one line and no claim. Never throws.
 */
export async function appListCheck(rt: RunCtx) {
  const { cfg, x, log, b } = rt;
  if (!cfg.releaseAppQuarantine.length || b.noBrew) return;
  try {
    const r = await x([cfg.brew, "list", "--cask"], { soft: true, timeoutMs: 60_000 });
    if (r.rc !== 0 || r.timedOut) {
      log.push("  releaseAppQuarantine: brew list --cask could not be read, so the listed casks were not checked for being installed");
      return;
    }
    const have = new Set(words(r.out).map(last));
    for (const k of cfg.releaseAppQuarantine) {
      if (have.has(last(k))) continue;
      log.push(`  ${k}: listed in releaseAppQuarantine but not an installed cask; no app bundle to release (check the name)`);
      b.gkNotes.push(`${last(k)}: app bundle not checked (not an installed cask)`);
    }
  } catch {
    log.push("  releaseAppQuarantine: the installed casks could not be listed");
  }
}

/** Whether a post-upgrade check is configured for this cask (a tap-qualified name matches on its last segment). */
const hasCheck = (rt: RunCtx, cask: string) => Object.keys(rt.cfg.postUpgradeCheck ?? {}).some((n) => n === cask || n === last(cask));

export async function casksSection(rt: RunCtx) {
  const { opts, dryRun, host, log, b, x, notify, brewFailed, installEnv, cfg, exec } = rt;
  if (!b.deferredCasks.length) return;
  log.push("", "--- deferred Type A casks ---");
  const gk0 = opts.gk ?? (await (async (): Promise<GkOps> => {
    const env = await gkEnv(cfg, x);
    if (!env) return gkUnchecked;
    const o: GkOptions = { dryRun, host, logFile: cfg.logFile, notify };
    const aenv = appEnv(env);
    return {
      snapshot: (k) => gkSnapshot(env, k),
      release: (k, p) => gkRelease(env, k, o, { prior: p }),
      check: (k) => gkCheck(env, k, o),
      // Every command of the app-bundle steps is soft and bounded (appEnv): a timeout is a failed gate, never an abort of the cask phase.
      // An app list that could not be read gives no snapshot, so the release keeps the flag and says why.
      appSnapshot: (k) => appSnapshotOf(aenv, k),
      appRelease: (k, prior, upgraded) => appReleaseOf(aenv, o, k, prior, upgraded),
    };
  })());
  // The flag read right before a start needs no brew: only xattr and find, forced (also made while oupdate is stopping) and bounded. Both forms have it; a test seam (opts.gk) brings its own or none.
  const gk: GkOps = opts.gk ? gk0 : { ...gk0, appWaiting: (apps) => appWaitingOf(appEnv({ exec: x, caskroom: "", prefix: "", stateDir: cfg.stateDir, brew: cfg.brew, ...realGates(x) }, APP_STEP_MS, true), apps) };
  /** Casks not upgraded because their running processes could not be read, with the reason: one notice for them all. */
  const unreadCasks: string[] = [];
  try {
    // One at a time: a batch upgrade fails whole when any one cask fails.
    for (const cask of b.deferredCasks) {
      b.caskTried.add(cask);
      const offered = reviewedVersion(cask, b.verbose, "!=");
      if (hasCheck(rt, cask)) {
        const marked = (await rolledBack(rt))[cask];
        if (marked !== undefined && marked === offered) {
          log.push(`  ${cask}: not upgraded — ${marked} failed its check here and was rolled back; a newer version is taken`);
          b.casksMarked.push(cask);
          continue;
        }
        if (marked !== undefined && offered !== undefined && rt.caskLock) await markRolledBack(rt, cask, undefined);
      }
      // A record of it is open (cask-back.ts): upgrading over it would leave nothing to go back to.
      if (await hasRecord(rt, cask)) {
        log.push(`  ${cask}: not upgraded — an earlier rollback of it is not finished`);
        b.casksUnfinished.push(cask);
        continue;
      }
      if (breakerOpen(rt)) {
        b.breakerSkipped.push(cask);
        continue;
      }
      const { infoWhy, needsSudo, apps, room, maps, unread, listed, rule, prefixed, pids, inPlace } = await readCask(rt, cask);
      if (infoWhy) {
        log.push(`  ${cask}: not upgraded — ${infoWhy}, so whether it needs sudo is unknown; retried next run`);
        b.failed.push(`cask-info:${cask}`);
        b.flagged = true;
        continue;
      }
      if (needsSudo) {
        log.push(`  skip ${cask} — needs sudo (pkg/kext); flagged for manual upgrade`);
        b.casksSudo.push(cask);
        continue;
      }
      if (unread && listed) log.push(`  ${cask}: the processes running from it could not be read (${unread}); process check skipped (inPlaceCasks), attempting the upgrade`);
      if (unread && !listed) {
        log.push(`  ${cask}: not upgraded — the processes running from it could not be read (${unread}); retried next run`);
        unreadCasks.push(`${cask} (${unread})`);
        b.failed.push(`cask-processes:${cask}`);
        b.flagged = true;
        continue;
      }
      if (pids.length && !inPlace && !rule) {
        log.push(`  ${cask}: deferred — a process is running from it (pid ${pids.join(" ")}); retried next run`);
        b.casksRunning.push(cask);
        continue;
      }
      // A restart entry with the app running: idle check, then quit; the update below, then start and health, the start in a finally so that nothing
      // between the stop and the start can leave the app down. oUpdate itself kills nothing; a command that outlives timeoutSec is ended by the exec layer
      // with its child processes (README), so the stop, start, probe and health commands must return at once.
      const uid = process.getuid?.() ?? 0;
      const secs = rule?.timeoutSec ?? 300;
      const bound = secs * 1000;
      // A process from the cask is not the app: with an app stop, the app is running only when its bundle's own executable is (a command-line binary or a
      // helper alone is not); with a launchd stop, only when launchd has the job loaded. Otherwise the quit would do nothing, the start would launch an app
      // (or load a job) that was not running, and what still runs would make the stop fail on every run: the cask waits, as with no entry. An argv stop is
      // the operator's own, so any process from the cask counts for it.
      const stopHow = rule?.stop;
      if (rule && pids.length && stopHow && !Array.isArray(stopHow)) {
        let notApp = "";
        // What cannot be read is a failure, never a quiet wait: a cask deferred on every run is never flagged.
        let unreadWhy = "";
        if ("app" in stopHow) {
          // The app the stop quits is the one it names: with two apps in the cask, the other one running is not this app running.
          const mine = appsNamed(apps, stopHow.app);
          if (!apps.length) unreadWhy = "an app stop is set, but the cask has no app to quit";
          else if (!mine.length) unreadWhy = `the app stop names "${stopHow.app}", but the cask's apps are ${apps.map((p) => p.slice(p.lastIndexOf("/") + 1)).join(", ")}`;
          else if (!caskAppRunning(maps ?? "", mine).length) notApp = "the app is not running";
        } else {
          // 113: launchd has no such job (not loaded). Any other answer, or none, says nothing: a mistyped label is 113 too, and is the operator's to fix.
          const pr = await x(["/bin/launchctl", "print", `gui/${uid}/${stopHow.launchd}`], { soft: true, timeoutMs: bound, ...LOG_ONLY });
          if (refusedStopping(pr)) {
            log.push(`  ${cask}: not stopped (oupdate is stopping); not updated`);
            continue;
          }
          if (pr.rc === 113 && !pr.timedOut) notApp = `the launchd job ${stopHow.launchd} is not loaded`;
          else if (pr.rc !== 0 || pr.timedOut) unreadWhy = `whether launchd has the job ${stopHow.launchd} could not be read (launchctl print ${pr.timedOut ? `timed out after ${secs} s` : `exited ${pr.rc}`})`;
          else {
            // Loaded is not running: an on-demand job that is idle has nothing to quit, and a bootout and bootstrap would start it. print names the state.
            // The job's own line, one tab in: a nested block (a coalition, an endpoint) has its own "state =" lines, deeper.
            const state = parsePrint(pr.out).state;
            if (state === undefined) unreadWhy = `whether the launchd job ${stopHow.launchd} runs could not be read (launchctl print named no state)`;
            else if (state !== "running") notApp = `the launchd job ${stopHow.launchd} is loaded and ${state}`;
          }
        }
        if (unreadWhy) {
          log.push(`  ${cask}: ${unreadWhy}; not touched`);
          b.failed.push(`cask-stop:${cask}`);
          b.flagged = true;
          continue;
        }
        if (notApp) {
          log.push(`  ${cask}: deferred — a process is running from it (pid ${pids.join(" ")}), but ${notApp}: not stopped or started; retried next run`);
          b.casksRunning.push(cask);
          continue;
        }
      }
      // The start, forced (the exec refuses an unforced command once oupdate is stopping), at most once whoever asks first (the finally, the stop-failed path or
      // a stop task), and never throwing: it answers with why it failed. The form is never picked from the stop's exit code (a stop killed by a signal, or one that
      // returns 36 mid-unload, says nothing about whether launchd still has the job): a launchd start with a plist is one chain, the bootstrap first and, when that
      // fails because the job is still loaded, the plain kickstart; it failed only when both did.
      let startOnce: Promise<string | undefined> | undefined;
      const bring = () => (startOnce ??= (async () => {
        const run = async (argv: string[]) => {
          const s = await x(argv, { soft: true, force: true, timeoutMs: bound, ...LOG_ONLY });
          return s.rc === 0 && !s.timedOut ? undefined : s.timedOut ? `timed out after ${secs} s` : `exited ${s.rc}`;
        };
        try {
          const how = rule!.start!;
          const first = await run(howArgv(how, "start", uid));
          if (first !== undefined && !Array.isArray(how) && "launchd" in how && how.bootstrap !== undefined) return (await run(howArgv({ launchd: how.launchd }, "start", uid))) === undefined ? undefined : first;
          return first;
        } catch (e) {
          return e instanceof Error ? e.message : String(e);
        }
      })());
      const restarting = rule !== undefined && pids.length > 0;
      if (restarting) {
        if (rule.probe) {
          const idle = await x(rule.probe, { soft: true, timeoutMs: bound, ...LOG_ONLY });
          if (refusedStopping(idle)) {
            log.push(`  ${cask}: not stopped (oupdate is stopping); not updated`);
            continue;
          }
          // A probe that could not run (not found, not executable) is a failure to say so, not an app that is busy for ever.
          if (idle.spawnFailed || idle.rc === 126 || idle.rc === 127) {
            log.push(`  ${cask}: the idle check could not run (exited ${idle.rc}); not touched`);
            b.failed.push(`cask-probe:${cask}`);
            b.flagged = true;
            continue;
          }
          // A probe that never answers is broken, not a busy app: waiting would keep the cask for ever, never flagged.
          if (idle.timedOut) {
            log.push(`  ${cask}: the idle check timed out after ${secs} s; not touched`);
            b.failed.push(`cask-probe:${cask}`);
            b.flagged = true;
            continue;
          }
          if (idle.rc !== 0) {
            log.push(`  ${cask}: busy (the idle check says the app is in use): waiting for idle, retried next run`);
            b.casksIdleWait.push(cask);
            continue;
          }
        } else log.push(`  ${cask}: no idle check (no probe set): quitting it now`);
      }
      let updated = false;
      let skipped: string | undefined;
      // A signal that stops oupdate between the stop and the start still starts the app: the same pattern as the OS-update undrain, a stop task that runs the
      // start (forced), once. It is removed when the cask is done.
      // The one exception to "always started": a listed cask (apply.releaseAppQuarantine) whose bundle the app ran from is read, at the moment of the start, as waiting for approval (the first
      // start of such a bundle opens a dialog nobody answers, and macOS then holds every later start). Only a flag read as pending holds the start; no flag, approved, no bundle or a flag that
      // cannot be read starts as before (while oupdate is stopping: see UNDECIDED). The read is forced and bounded, so it also answers while oupdate is stopping. Every start path asks startNow:
      // the finally, the stop task and the stop-failed path.
      const ranApps = restarting && named(cfg.releaseAppQuarantine, cask) && gk.appWaiting !== undefined
        ? rule!.stop && !Array.isArray(rule!.stop) && "app" in rule!.stop
          ? // the {"app"} stop acts only on the bundle's own executable, so that is what "ran" means for it
            appsNamed(apps, rule!.stop.app).filter((a) => caskAppRunning(maps ?? "", [a]).length > 0)
          : // a launchd or argv stop acts on any process from the cask: any process under the bundle counts
            apps.filter((a) => caskAppAnyRunning(maps ?? "", [a]).length > 0)
        : [];
      const HELD = Symbol("held");
      // A flag that cannot be read while oupdate is stopping decides nothing (a signal may have killed the read itself): the caller then starts nothing and the stop task, which runs after the
      // kill pass, reads again; `final` is that read, where a flag still unreadable starts as before. The undecided answer is not kept; a held answer is.
      const UNDECIDED = Symbol("undecided");
      let heldAnswer = false;
      const startNow = async (final: boolean): Promise<string | undefined | typeof HELD | typeof UNDECIDED> => {
        if (heldAnswer) return HELD;
        if (startOnce === undefined && ranApps.length) {
          let w: boolean | undefined;
          try {
            w = await gk.appWaiting!(ranApps);
          } catch {
            w = undefined; // a read that throws is not a hold
          }
          if (w === true) {
            heldAnswer = true;
            return HELD;
          }
          if (w === undefined && isStopping() && !final) return UNDECIDED;
        }
        return bring();
      };
      const heldLine = `  ${cask}: not started — its app bundle is waiting for approval (the first start would wait for a click nobody answers); approve it with --gatekeeper-approve ${cask}, or open it once at the screen, then start it`;
      // Set once the stop task has said the held line, so that the finally does not say it a second time.
      let told = false;
      let offStop = () => {};
      if (restarting) {
        offStop = onStop(async (lg) => {
          const back = await startNow(true);
          if (back === UNDECIDED) return; // not reachable: the final read always decides
          if (back === HELD) {
            told = true;
            lg(heldLine.replace("not started", "oupdate was stopped; not started"));
            return;
          }
          lg(`  ${cask}: oupdate was stopped after the quit was issued; start ${back === undefined ? "issued" : `failed (${back})`}`);
        });
      }
      // Set once a path has answered for the start itself (the stop-failed paths): the finally below then does not report it a second time.
      let started = !restarting;
      // While oupdate is stopping, a start that is held or has failed leaves the stop task registered, so that its own forced logger says the line (this run's lines are dropped then).
      let leaveTask = false;
      try {
        if (restarting) {
          const sr = await x(howArgv(rule.stop!, "stop", uid), { soft: true, timeoutMs: bound, ...LOG_ONLY });
          // Refused because oupdate is already stopping: the app was never stopped, so nothing to restore and nothing failed.
          if (refusedStopping(sr)) {
            started = true;
            log.push(`  ${cask}: not stopped (oupdate is stopping); not updated`);
            continue;
          }
          let stopWhy = sr.timedOut ? `timed out after ${secs} s` : sr.rc !== 0 ? `exited ${sr.rc}` : "";
          // The quit may still be in progress when the command returns: the app is read again, until it is gone or the bound (timeoutSec by the
          // clock, and at most timeoutSec / 2 passes of a 2 s sleep and a scan), before it is called gone.
          if (!stopWhy) {
            let gone = false;
            const until = Date.now() + bound;
            for (let i = 0; i < Math.max(1, Math.ceil(secs / 2)) && !gone && (i === 0 || Date.now() < until); i++) {
              if (i > 0) await x(["/bin/sleep", "2"], { soft: true, timeoutMs: 5000, ...LOG_ONLY });
              const scan: { clean?: boolean } = {};
              const seen = room.startsWith("/") ? await lsofMaps({ exec: x } as KegEnv, cfg.lsof, [], true, scan) : undefined;
              gone = scan.clean === true && seen !== undefined && caskRunning(seen, room, cask, apps).length === 0;
            }
            if (!gone) stopWhy = "the app is still running after stop";
          }
          if (stopWhy) {
            started = true;
            // A launchd stop that failed may leave launchd still unloading the job (a bootout that returned 36, or one ended at its bound): the start waits
            // until launchd has let the job go, read every two seconds up to timeoutSec, so the bootstrap does not meet a job on its way out. A job still
            // loaded at the end is left to the chain (the bootstrap fails as loaded, the kickstart runs it).
            if (stopHow && !Array.isArray(stopHow) && "launchd" in stopHow && (sr.rc !== 0 || sr.timedOut)) {
              const until = Date.now() + bound;
              for (let i = 0; i < Math.max(1, Math.ceil(secs / 2)); i++) {
                if (i > 0) await x(["/bin/sleep", "2"], { soft: true, force: true, timeoutMs: 5000, ...LOG_ONLY });
                const pr = await x(["/bin/launchctl", "print", `gui/${uid}/${stopHow.launchd}`], { soft: true, force: true, timeoutMs: bound, ...LOG_ONLY });
                // Only "still loaded" (0) is waited on: gone (113), an answer that says neither, the bound, or oupdate stopping (its stop task starts the app) end the wait.
                if (pr.rc !== 0 || pr.timedOut || Date.now() >= until || isStopping()) break;
              }
            }
            // The same decision as every start: a bundle read as waiting for approval is not started (the finally says it, once), and one that could not be read while oupdate is stopping is left to the stop task.
            const dec = await startNow(false);
            const notNow = dec === HELD || dec === UNDECIDED;
            if (notNow) started = false;
            const back = typeof dec === "string" ? dec : undefined;
            // Stopping and the start failed (the kill pass ended the start command): the line below is dropped, so the stop task stays and says it.
            if (back !== undefined && ranApps.length && isStopping()) leaveTask = true;
            // The health check runs here too: after a failed stop it is how an app that did not come back shows.
            let healthWhy = "";
            if (!notNow && back === undefined && rule.health) {
              const h = await x(rule.health, { soft: true, force: true, timeoutMs: bound, ...LOG_ONLY });
              if (h.rc !== 0 || h.timedOut) healthWhy = h.timedOut ? `timed out after ${secs} s` : `exited ${h.rc}`;
            }
            log.push(`  ${cask}: stop failed (${stopWhy}); not updated, ${notNow ? "not started (said below)" : back === undefined ? `restarted${healthWhy ? `, health check failed (${healthWhy})` : ""}` : `start failed (${back})`}`);
            b.failed.push(`cask-stop:${cask}`);
            if (back !== undefined) b.failed.push(`cask-start:${cask}`);
            if (healthWhy) b.failed.push(`cask-health:${cask}`);
            b.flagged = true;
            continue;
          }
        }
        // A cask with a check is kept as it is, so that a failed check can put it back.
        if (hasCheck(rt, cask)) {
          let kept: Awaited<ReturnType<typeof keepCask>>;
          try {
            kept = prefixed ? "it is reinstalled, not upgraded" : rt.caskLock ? await keepCask(rt, cask, offered) : "another run holds the kept copies";
          } catch (e) {
            kept = `the old version could not be kept (${e instanceof Error ? e.message : String(e)})`;
          }
          b.caskKept.set(cask, { kept, to: offered });
        }
        log.push(`  ${prefixed ? "reinstalling" : "upgrading"} ${cask}...`);
        // The snapshot is taken before the upgrade replaces what it reads.
        const prior = await gk.snapshot(cask);
        // The installed app bundles, too, for a cask the config lists (apply.releaseAppQuarantine): their state before brew replaces them.
        const releaseApps = named(cfg.releaseAppQuarantine, cask) && gk.appSnapshot !== undefined && gk.appRelease !== undefined;
        let appPrior: AppPrior[] | undefined = [];
        if (releaseApps) {
          try {
            appPrior = await gk.appSnapshot!(cask);
          } catch {
            appPrior = undefined; // the release then keeps the flag and says the installed bundles are unknown
          }
        }
        // The app may have been relaunched since the gone-wait (a login item, a KeepAlive job): one more read, right before the update.
        if (restarting) {
          const scan: { clean?: boolean } = {};
          const seen = room.startsWith("/") ? await lsofMaps({ exec: x } as KegEnv, cfg.lsof, [], true, scan) : undefined;
          const back = scan.clean === true && seen !== undefined ? caskRunning(seen, room, cask, apps).length > 0 : undefined;
          if (back !== false) {
            // Not `started = true`: the stop was issued, so the finally still starts the app (once; the start is idempotent for a running app).
            skipped = back === undefined ? "the processes running from the cask could not be read again before the update" : "something from the cask is running again before the update";
            log.push(`  ${cask}: ${skipped}; not updated`);
            b.failed.push(`cask-stop:${cask}`);
            b.flagged = true;
            continue;
          }
        }
        // brew upgrade refuses a prefixed cask ("no newer app version was detected"); a reinstall installs the cask's version.
        const argv = prefixed ? [cfg.brew, "reinstall", "--cask", cask] : [cfg.brew, "upgrade", "--cask", "--greedy", cask];
        const up = await x(argv, { env: installEnv, timeoutMs: cfg.upgradeTimeoutMs, soft: true, ...LOG_ONLY });
        // Right after brew returns, before anything else of the run (no restart, no check, no other cask): the new app must not be started while it is quarantined, or the first start's
        // dialog, never answered on a Mac nobody sits at, holds every later start of that path.
        if (releaseApps) {
          let ar: AppRelease;
          try {
            ar = await gk.appRelease!(cask, appPrior, up.rc === 0);
          } catch (e) {
            // Never an abort: the upgrade is recorded below either way, and the bundle stays quarantined.
            ar = appNotChecked(cask, `its steps failed: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`, up.rc === 0);
          }
          log.push(...ar.log);
          if (ar.notice) await notify(`⚠️ <b>${host} ${cask}: app bundle not checked</b>\n${ar.notice}\nLog: ${cfg.logFile ?? "-"}`);
          if (ar.released) b.appReleased.push(cask);
          b.gkNotes.push(...ar.kept);
        }
        if (up.rc === 0) {
          let got: unknown;
          let bundle: unknown;
          try {
            const k = (JSON.parse((await x([cfg.brew, "info", "--json=v2", "--cask", cask])).out) as { casks?: { installed?: unknown; bundle_short_version?: unknown }[] }).casks?.[0];
            got = k?.installed;
            bundle = k?.bundle_short_version;
          } catch {
            got = undefined;
          }
          let ok = await versionHeld(rt, cask, reviewedVersion(cask, b.verbose, "!="), typeof got === "string" ? got : undefined);
          // A reinstall is verified by the app itself: its bundle version, prefix dropped (or none, if the vendor dropped it),
          // must be at the cask version.
          if (ok && prefixed && !(typeof bundle === "string" && atCaskVersion(bundle, prefixed.version))) {
            ok = false;
            const why = `${cask}: reinstalled, but its bundle version reads ${typeof bundle === "string" ? bundle : "unknown"}, not the cask's ${prefixed.version}`;
            log.push(`  ${why} — FAILED`);
            b.failed.push(`cask-reinstall:${cask}`);
            b.flagged = true;
            await notify(`⚠️ <b>${host} cask reinstall FAILED</b>\n${why}\nLog: ${cfg.logFile ?? "-"}`);
          }
          updated = ok;
          if (ok) {
            b.casksUp.push(cask);
            if (inPlace) log.push(`  ${cask}: pids ${pids.join(" ")} keep running the old build (inPlaceCasks) until restarted`);
          }
          log.push(...(await gk.release(cask, prior)));
          const c = await gk.check(cask);
          log.push(...c.log);
          if (c.note) b.gkNotes.push(c.note);
        } else {
          log.push(`  ${cask}: upgrade FAILED`, ...failureTail(up.err).map((l) => `    brew: ${l}`));
          b.casksFailed.push(cask);
          // brew may have been stopped with the old version already gone: the kept copy is then the only one.
          const kept = b.caskKept.get(cask)?.kept;
          if (typeof kept === "object") log.push(`  ${cask}: ${await afterFailedUpgrade(rt, kept)}`);
          await brewFailed(cask);
          // brew reinstall --cask uninstalls before it installs and has no rollback: a failure may leave no app at all.
          if (prefixed) await checkRemovedAfterReinstall(rt, cask);
        }
      } finally {
        // No bundle to read (an unlisted cask included): the task goes first, as on the base.
        if (!ranApps.length) offStop();
        if (!started) {
          // Always started again, whether the update worked, failed or threw: an app that was running is running again (except a bundle read as waiting for approval).
          // A failure of the start itself must not hide the error that is on its way out.
          try {
            const back = await startNow(false);
            if (back === UNDECIDED) {
              // Stopping, and the flag could not be read: nothing is started and nothing said; the stop task decides after the kill pass.
              leaveTask = true;
            } else if (back === HELD) {
              leaveTask = isStopping() && !told;
              // An app that ran is now down, so it is a failure (cask-start), said once.
              if (!told && !leaveTask) log.push(heldLine);
              b.failed.push(`cask-start:${cask}`);
              b.flagged = true;
            } else {
            let healthWhy = "";
            if (back === undefined && rule!.health) {
              const h = await x(rule!.health, { soft: true, force: true, timeoutMs: bound, ...LOG_ONLY });
              if (h.rc !== 0 || h.timedOut) healthWhy = h.timedOut ? `timed out after ${secs} s` : `exited ${h.rc}`;
            }
            if (back !== undefined) b.failed.push(`cask-start:${cask}`);
            if (healthWhy) b.failed.push(`cask-health:${cask}`);
            if (back !== undefined) b.failText.set(`cask-start:${cask}`, { fixed: "did not start after the update (not rolled back)" });
            if (healthWhy) b.failText.set(`cask-health:${cask}`, { fixed: "not healthy after restart (not rolled back)" });
            if (back !== undefined || healthWhy) b.flagged = true;
            const said = back === undefined ? "restarted" : `start failed (${back})`;
            // Stopping and the start failed (the kill pass can end the start command itself): this run's lines are dropped, so the stop task stays registered and says it.
            if (back !== undefined && ranApps.length && isStopping()) leaveTask = true;
            log.push(`  ${cask}: ${updated ? (back === undefined ? `updated and restarted${healthWhy ? `, health check failed (${healthWhy})` : ""}` : `updated, ${said}`) : skipped ? `not updated, ${said}` : `update failed, ${said}`}`);
            }
          } catch (e) {
            log.push(`  ${cask}: start failed (${e instanceof Error ? e.message : String(e)})`);
            b.failed.push(`cask-start:${cask}`);
            b.flagged = true;
          }
        }
        if (!leaveTask) offStop();
      }
    }
  } finally {
    if (unreadCasks.length) await notify(`⚠️ <b>${host} casks not upgraded: running processes unreadable</b>\n${unreadCasks.join("\n")}\nRetried next run.\nLog: ${cfg.logFile ?? "-"}`);
    if (b.casksFailed.length) {
      b.flagged = true;
      await notify(`⚠️ <b>${host} casks FAILED</b>\ncasks: ${b.casksFailed.join(" ")}\nLog: ${cfg.logFile ?? "-"}`);
      log.push(`deferred casks failed: ${b.casksFailed.join(" ")}`);
    }
    if (b.casksSudo.length) {
      await notify(`ℹ️ <b>${host} casks need manual upgrade (sudo)</b>\n${b.casksSudo.join(" ")}\nUpgrade interactively: brew upgrade --cask --greedy ${b.casksSudo.join(" ")}\nLog: ${cfg.logFile ?? "-"}`);
    }
  }
}
