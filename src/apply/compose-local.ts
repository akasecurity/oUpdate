// The compose step of the host flow: the compose leg over a local reach. Each service listed in `containers.services` has a
// policy. report (the default, also for any service not listed): nothing is pulled or started; the containers lane reports
// its age. pinned: never pulled or started; said in the lane with "flag" first so the digest shows it, and with `pin` the
// running image is checked against that digest. auto: `docker compose pull <service>`; when the pulled image differs from the
// running one, its layer diff goes through the same pre-gate and review prompt as the broker's compose leg, and only an
// APPROVE with no pre-gate hit runs `docker compose up -d --no-deps --pull never <service>` (never a second pull: a
// `pull_policy: always` in the compose file would otherwise fetch a tag pushed after the review). Anything short of that
// holds the service (pulled, not started), as does a run that is stopping by the time of the up. A dry run pulls and starts
// nothing. With no check, a failure (rc 1) is a failed `up -d` after a pull, or a service whose containers after the up do not all
// run the reviewed image: the service may be down or unreviewed, so the lane names the image it ran and the one pulled. With a
// check, either is a failed check (below): ROLLED BACK at rc 0 when the rollback's re-check passes, else a failure.
//
// An auto service may have a check (`check`), run after its update: an http status, an argv run in the service
// (`docker compose exec -T`), or every container (stopped ones too, at least as many as ran before) running and healthy.
// It is tried every 2 s until it passes or its timeout (a monotonic deadline that also bounds each probe) is spent, or the
// run is stopping; a probe that cannot run counts as failed. A stopping run ends the check with no rollback. On a failed check, with `rollback` (on by default with a check), the image id
// the service ran before the pull is tagged back onto its image reference and the service is started again with no pull,
// then checked again: back on the old image with a passing check is a ROLLED BACK flag; anything short of that (rollback
// off, a re-tag or up that fails, a container on another image, a failed re-check) is a failure. Each checked update is
// recorded with both image ids and the check's result (`checks`, written to last-run.json). A service left on an image that
// failed its check (the new one, or the old one whose re-check failed) is kept in the failed-check state (`failedChecks`,
// <stateDir>/compose-checks.json) with the replica count it had: before anything else, each run checks it again while it
// still runs that image, and stays FAILED until it passes; one that now runs no container or mixed images stays FAILED too, pinned
// or not. With rollback off, the image the service is seen running after the update is the one kept. A passing rollback keeps a
// marker in the same state (rollback: passed, the pulled image, the old one): a later run that pulls that same image while only
// the old one runs re-tags the reference to the old image and holds the service (HELD, nothing deployed), a newer pulled image is
// tried as usual, and the marker is dropped when another image runs or the service has no check. The marker is never a failure.
// A new container that is not running after the up is a failed check. A state that cannot be read or written is a FAILED
// part (stateFailed), and an unread state is never written over. No check: no change.

import { STOPPING_NOT_STARTED, type Exec } from "./exec.ts";
import type { ApplyFs } from "./fs.ts";
import type { ImageEvidence } from "../targets/broker/answer.ts";
import { approvedAnswer, layerDiffs, reviewDiff, structuralHits } from "../targets/compose/evidence.ts";
import { composePrompt } from "../targets/compose/prompt.ts";
import { ReviewerError, type Reviewer } from "../review.ts";

export type ServicePolicy = "auto" | "report" | "pinned";
export type ServiceCheck =
  | { kind: "http"; url: string; status: number; timeoutMs: number }
  | { kind: "exec"; argv: string[]; timeoutMs: number }
  | { kind: "healthy"; timeoutMs: number };
export interface ServiceConfig {
  policy: ServicePolicy;
  /** pinned only: the image digest (sha256:<64 hex>) the service must run. */
  pin?: string;
  /** auto only: the check run after an update. */
  check?: ServiceCheck;
  /** With a check: put the previous image back when it fails (the config default is true). */
  rollback?: boolean;
}
export const DEFAULT_CHECK_TIMEOUT_MS = 60_000;
const CHECK_INTERVAL_MS = 2000;
/** A docker read's or an http probe's own limit, inside the check's timeout (an exec probe gets all that is left of it). */
const PROBE_TIMEOUT_MS = 10_000;
/** The reads after a passing answer (the replica floor and each container's image) get at least this, even with the deadline almost spent: a pass given in time is not failed by a read that had no time left. */
const FINAL_READ_MS = 5000;

/** A service left on an image that failed its check: kept between runs until it runs another image or passes. */
export interface FailedCheck {
  /** The update's image ids. */
  was: string;
  pulled: string;
  /** The image that failed its check and that the service was left on (pulled, or was after a rollback whose re-check failed). */
  image: string;
  /** Containers the service ran before that update: a re-check needs at least as many. */
  replicas: number;
  check: string;
  /** Set when the service was rolled back and runs its old image again with a passing check: not a failure. The run that pulls this same image again does not redeploy it (`pulled` names the image); another pulled image tries again. */
  rollback?: "passed";
}
export interface FailedCheckStore {
  load(): Promise<Record<string, FailedCheck>>;
  save(m: Record<string, FailedCheck>): Promise<void>;
}

/** One checked update: the image ids before and after the pull, the check ("passed" or "failed: <why>") and, after a failed check, the rollback ("off", or the re-check's result, or "failed: <step>"). Names and ids only, nothing from the config. */
export interface ComposeCheck {
  service: string;
  was: string;
  pulled: string;
  check: string;
  rollback?: string;
}

/** How a kept failure is cleared by hand: its service's key in the state file. */
const clearHow = (name: string) => `clear it by deleting the "${name}" entry from <stateDir>/compose-checks.json`;

/** The failed-check state in <stateDir>/compose-checks.json (whole file each write). Only a missing file is no state: an unreadable or corrupt file, or a bad entry, throws, and the step reports it FAILED. */
export function composeChecksStore(fs: ApplyFs, stateDir: string): FailedCheckStore {
  const path = `${stateDir}/compose-checks.json`;
  return {
    load: async () => {
      // Strict: only a missing file is no state; an unreadable one throws (readState), as does a corrupt one or a bad entry.
      // readFile cannot tell a missing file from an unreadable one, so an fs without readState is refused.
      if (!fs.readState) throw new Error(`${path} cannot be read: the fs has no readState`);
      const text = await fs.readState(path);
      if (text === undefined) return {};
      const v: unknown = JSON.parse(text);
      if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${path} is not an object`);
      const out: Record<string, FailedCheck> = {};
      for (const [k, e] of Object.entries(v as Record<string, unknown>)) {
        const r = e as Partial<FailedCheck> | null;
        const id = (x: unknown) => typeof x === "string" && IMAGE_DIGEST.test(x);
        if (!r || !id(r.was) || !id(r.pulled) || !id(r.image) || typeof r.check !== "string" || typeof r.replicas !== "number" || !Number.isInteger(r.replicas) || r.replicas < 1 || (r.rollback !== undefined && r.rollback !== "passed")) throw new Error(`${path}: entry ${k} is not a failed check`);
        out[k] = { was: r.was!, pulled: r.pulled!, image: r.image!, replicas: r.replicas, check: r.check, ...(r.rollback ? { rollback: r.rollback } : {}) };
      }
      return out;
    },
    save: (m) => fs.writeFile(path, JSON.stringify(m, null, 2) + "\n"),
  };
}

/** A run that skips the compose step names the failures already kept, read only (nothing written, no lock needed): each is FAILED (kept) and not re-checked; an unreadable record is unknown, so a FAILED part and the state failure. */
export async function keptFailureParts(store: FailedCheckStore, why: string): Promise<{ parts: string[]; failed: string[]; stateFailed?: true }> {
  try {
    const kept = await store.load();
    const names = Object.keys(kept).filter((n) => !kept[n]!.rollback).sort((x, y) => x.localeCompare(y));
    return { parts: names.map((n) => `FAILED (kept): service ${n} failed its check on ${kept[n]!.image}; not re-checked this run, ${why}`), failed: names };
  } catch (e) {
    return { parts: [`FAILED: compose failed-check state could not be read: ${e instanceof Error ? e.message : String(e)}`], failed: [], stateFailed: true };
  }
}

/** A compose service name a docker argv can take (no leading "-"). */
export const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;
const IMAGE_REF = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;
const CONTAINER_ID = /^[0-9a-f]{12,64}$/;

/** A read is bounded by its own short limit; a pull or an up gets longer. */
const READ_TIMEOUT_MS = 30_000;
const PULL_TIMEOUT_MS = 10 * 60_000;
const UP_TIMEOUT_MS = 5 * 60_000;

export interface ComposeStepResult {
  /** The lane's parts, flags and failures first. */
  parts: string[];
  /** Services that failed: an unchecked update whose `up -d` failed or that does not run the reviewed image after it, a failed check not rolled back to a passing re-check, or a service kept as failed. */
  failed: string[];
  /** The step's log lines. */
  lines: string[];
  /** Updates of services with a check, in order. */
  checks: ComposeCheck[];
  /** The failed-check state could not be read or written: a failure of the step (rc 1). */
  stateFailed?: true;
}

class Skip extends Error {}

export async function composeStep(
  c: { composeDir: string; services?: Record<string, ServiceConfig> },
  exec: Exec,
  r: Reviewer,
  o: { dryRun: boolean; now: Date; reviewBudgetMs?: number; sleep?: (ms: number) => Promise<void>; clock?: () => number; isStopping?: () => boolean; failedChecks?: FailedCheckStore },
): Promise<ComposeStepResult | undefined> {
  const listed = Object.entries(c.services ?? {}).filter(([, s]) => s.policy !== "report");
  // Nothing listed to check: only a kept failure (read below) or an unreadable state keeps the step from ending here.
  if (!listed.length && !o.failedChecks) return undefined;
  const lines: string[] = [];
  const flags: string[] = [];
  const failures: string[] = [];
  const notes: string[] = [];
  const failed: string[] = [];
  const checks: ComposeCheck[] = [];
  const sleep = o.sleep ?? ((ms: number) => Bun.sleep(ms));
  const clock = o.clock ?? (() => performance.now());
  const stopping = o.isStopping ?? (() => false);
  let kept: Record<string, FailedCheck> = {};
  let stateFailed = false;
  let unread = false;
  try {
    kept = (await o.failedChecks?.load()) ?? {};
  } catch (e) {
    // An unread state is never no state: a failure, and it is not written over.
    stateFailed = unread = true;
    failures.push(`FAILED: compose failed-check state could not be read: ${e instanceof Error ? e.message : String(e)}`);
  }
  // A kept failure of a service that is report-only now or no longer listed is never visited by the loop below: still FAILED (rc 1) until the entry is cleared.
  // Not re-checked, not rolled back, not changed.
  for (const [name, k] of Object.entries(kept).sort(([x], [y]) => x.localeCompare(y))) {
    if (listed.some(([l]) => l === name) || k.rollback) continue;
    failed.push(name);
    failures.push(`FAILED (kept): service ${name} failed its check on ${k.image}; no longer checked (${c.services?.[name] ? "policy report" : "removed"}); ${clearHow(name)}`);
  }
  if (!listed.length && !failed.length && !unread) return undefined;
  if (!listed.length) return { parts: failures, failed, lines, checks, ...(stateFailed ? { stateFailed: true as const } : {}) };
  let keptChanged = false;
  let writeReported = false;
  const save = async () => {
    if (!keptChanged || o.dryRun || !o.failedChecks || unread) return;
    try {
      await o.failedChecks.save(kept);
      keptChanged = false;
    } catch (e) {
      stateFailed = true;
      if (!writeReported) failures.push(`FAILED: compose failed-check state could not be written: ${e instanceof Error ? e.message : String(e)}`);
      writeReported = true;
    }
  };
  // Saved as it is recorded, before the next service runs: a throw or a death later in the loop never loses it. Still never written while the state is unread.
  const keep = async (name: string, v: FailedCheck | undefined) => {
    if (v) kept[name] = v;
    else if (!(name in kept)) return;
    else delete kept[name];
    keptChanged = true;
    await save();
  };
  // A failure kept for a service: a rollback marker is not one.
  const failedOf = (name: string) => (kept[name]?.rollback ? undefined : kept[name]);
  // soft: a hung docker is returned as a timeout for this step to report, never a failed phase of the run.
  const x = async (argv: string[], timeoutMs = READ_TIMEOUT_MS) => {
    const res = await exec(argv, { cwd: c.composeDir, soft: true, timeoutMs });
    if (res.timedOut) throw new Skip(`${argv.slice(0, 3).join(" ")} timed out`);
    return res;
  };
  const read = async (argv: string[], what: string) => {
    const res = await x(argv);
    if (res.rc !== 0) throw new Skip(`${what} could not be read`);
    return res.out;
  };
  const done = (): ComposeStepResult => ({ parts: [...failures, ...flags, ...notes], failed, lines, checks, ...(stateFailed ? { stateFailed: true as const } : {}) });
  // The image ids a service's containers run, or (err) why they could not be read.
  const imagesOf = async (name: string): Promise<{ imgs: string[]; err?: string }> => {
    try {
      const ids = (await read(["docker", "compose", "ps", "-q", name], `service ${name}`)).split("\n").map((l) => l.trim()).filter(Boolean);
      const imgs: string[] = [];
      for (const id of ids) {
        if (!CONTAINER_ID.test(id)) return { imgs, err: "an unexpected container id" };
        imgs.push((await read(["docker", "inspect", "--format", "{{.Image}}", id], `container of ${name}`)).trim());
      }
      return { imgs };
    } catch (e) {
      if (!(e instanceof Skip)) throw e;
      return { imgs: [], err: e.message };
    }
  };
  const shown = (r: { imgs: string[]; err?: string }) => r.err ?? (r.imgs.length ? [...new Set(r.imgs)].join(", ") : "no container");
  const up = (name: string) => exec(["docker", "compose", "up", "-d", "--no-deps", "--pull", "never", name], { cwd: c.composeDir, soft: true, timeoutMs: UP_TIMEOUT_MS });
  // A kept failure no longer applies once the service runs neither the image that failed nor the pulled one.
  const onKept = (prior: FailedCheck, running: Set<string>) => running.has(prior.image) || running.has(prior.pulled);
  const check = (name: string, chk: ServiceCheck, replicas: number, image: string) => runCheck(chk, name, replicas, image, { run: (argv, timeoutMs) => exec(argv, { cwd: c.composeDir, soft: true, timeoutMs }), sleep, clock, stopping });
  try {
    if ((await x(["docker", "compose", "version"])).rc !== 0) throw new Skip("no compose");
    const cfgOut = await read(["docker", "compose", "config", "--format", "json"], "compose config");
    let project: { services?: Record<string, { image?: unknown; build?: unknown }> };
    try {
      project = JSON.parse(cfgOut);
    } catch {
      throw new Skip("compose config is not JSON");
    }
    const services = project.services ?? {};
    for (const [name, s] of listed.sort(([a], [b]) => a.localeCompare(b))) {
      const svc = services[name];
      if (!svc) {
        const k = failedOf(name);
        if (k) {
          failed.push(name);
          // Never cleared here: a service missing from one run's compose config (an inactive profile, a missing override) may still run the failed image.
          failures.push(`FAILED: service ${name} failed its check on ${k.image} and is not in the compose project; ${clearHow(name)}`);
        } else flags.push(`flag: service ${name} is not in the compose project`);
        continue;
      }
      // The image ids of the service's running containers.
      const ps = (await read(["docker", "compose", "ps", "-q", name], `service ${name}`)).split("\n").map((l) => l.trim()).filter(Boolean);
      const running = new Set<string>();
      for (const id of ps) {
        if (!CONTAINER_ID.test(id)) throw new Skip(`service ${name} gave an unexpected container id`);
        const img = (await read(["docker", "inspect", "--format", "{{.Image}}", id], `container of ${name}`)).trim();
        if (!IMAGE_DIGEST.test(img)) throw new Skip(`service ${name} gave an unexpected image id`);
        running.add(img);
      }
      if (s.policy === "pinned") {
        const k = failedOf(name);
        // As for auto: the entry clears only when the service runs one image and it is neither kept id; none or mixed stays FAILED.
        if (k && (running.size !== 1 || onKept(k, running))) {
          failed.push(name);
          failures.push(`FAILED: service ${name} failed its check on ${k.image} and is pinned${running.size === 1 ? " to an image it failed on" : `, now runs ${running.size ? [...running].join(", ") : "no container"}`}`);
          continue;
        }
        if (k) await keep(name, undefined);
        const [img] = running;
        if (!s.pin || !img) flags.push(`flag: PINNED service ${name}, will not update`);
        else {
          const digests = (await read(["docker", "image", "inspect", "--format", "{{range .RepoDigests}}{{.}} {{end}}", img], `image of ${name}`)).split(/\s+/).map((d) => d.slice(d.indexOf("@") + 1));
          if (running.size === 1 && (img === s.pin || digests.includes(s.pin))) flags.push(`flag: PINNED service ${name} at ${s.pin}, will not update`);
          else flags.push(`flag: PINNED service ${name} runs ${[...running].join(", ")}, not its pin ${s.pin}`);
        }
        continue;
      }
      // auto
      // A service kept as failed: read before anything else, FAILED until it runs that image alone and passes, or runs another image.
      let rolled = kept[name]?.rollback ? kept[name] : undefined;
      // A rollback marker stands while the service runs only the image it was rolled back to (or no container at all), with a check to run.
      if (rolled && (!s.check || [...running].some((img) => img !== rolled!.image))) {
        await keep(name, undefined);
        rolled = undefined;
      }
      const prior = failedOf(name);
      if (prior && !s.check) {
        // The check was taken away from a service that failed it: still FAILED, like a service that is no longer checked at all, until the entry is cleared.
        failed.push(name);
        failures.push(`FAILED (kept): service ${name} failed its check on ${prior.image}; no longer checked (check removed); ${clearHow(name)}`);
        continue;
      } else if (prior && running.size !== 1) {
        failed.push(name);
        failures.push(`FAILED: service ${name} failed its check on ${prior.image} and now runs ${running.size ? [...running].join(", ") : "no container"}`);
        continue;
      } else if (prior && !onKept(prior, running)) await keep(name, undefined);
      else if (prior && s.check) {
        if (o.dryRun) {
          // Still failed: a dry run does not check it again, and does not turn it into a note.
          failed.push(name);
          failures.push(`FAILED: service ${name} still runs ${[...running][0]}, which failed its check (dry run: not checked again)`);
          continue;
        }
        const result = await check(name, s.check, Math.max(prior.replicas, ps.length), [...running][0]!);
        checks.push({ service: name, was: prior.was, pulled: prior.pulled, check: result });
        lines.push(`compose: ${name} still on the image that failed its check, check ${result}`);
        if (result !== "passed") {
          await keep(name, { ...prior, check: result });
          failed.push(name);
          failures.push(`FAILED: service ${name} still runs ${[...running][0]}, which failed its check: ${result.slice("failed: ".length)}`);
          continue;
        }
        await keep(name, undefined);
      }
      const ref = typeof svc.image === "string" ? svc.image : undefined;
      if (!ref || !IMAGE_REF.test(ref)) {
        flags.push(`flag: HELD service ${name}, ${ref ? "image reference not usable" : "it has no image (built locally)"}`);
        continue;
      }
      // A digest reference names one image, so a pull changes nothing, and it cannot be a docker tag target: a failed check could never roll back.
      if (ref.includes("@")) {
        flags.push(`flag: HELD service ${name}, image reference is a digest (nothing to pull, no rollback possible)`);
        continue;
      }
      if (running.size !== 1) {
        flags.push(`flag: HELD service ${name}, ${running.size ? "its containers run different images" : "no running container"}`);
        continue;
      }
      const [old] = running as Set<string>;
      if (o.dryRun) {
        notes.push(rolled ? `dry run: service ${name} is held, pulled ${rolled.pulled} failed its check and was rolled back; it is pulled only to compare` : `dry run: would pull service ${name}`);
        continue;
      }
      const pull = await x(["docker", "compose", "pull", "--quiet", name], PULL_TIMEOUT_MS);
      if (pull.rc !== 0) {
        flags.push(`flag: HELD service ${name}, pull failed`);
        lines.push(`compose: pull ${name} rc ${pull.rc}: ${pull.err.trim().split("\n")[0] ?? ""}`);
        continue;
      }
      const pulled = (await read(["docker", "image", "inspect", "--format", "{{.Id}}", ref], `pulled image of ${name}`)).trim();
      if (!IMAGE_DIGEST.test(pulled)) throw new Skip(`service ${name} gave an unexpected image id`);
      if (pulled === old) {
        notes.push(`service ${name} up to date`);
        continue;
      }
      if (rolled) {
        if (rolled.pulled === pulled) {
          // The pull moved the reference to the image that failed: put it back on the one that runs, so an outside `up -d` does not deploy the bad one.
          const back = await exec(["docker", "tag", old!, ref], { cwd: c.composeDir, soft: true, timeoutMs: READ_TIMEOUT_MS });
          if (back.rc !== 0 || back.timedOut) lines.push(`compose: ${name} re-tag of ${old} onto ${ref} ${back.timedOut ? "timed out" : `failed (rc ${back.rc})`}`);
          flags.push(`flag: HELD service ${name}, pulled ${pulled} failed its check and was rolled back; not deployed again until a newer image is pulled; ${clearHow(name)}`);
          continue;
        }
        await keep(name, undefined);
      }
      const [was, now] = [await evidence(read, old!, name), await evidence(read, pulled, name)];
      const diff = reviewDiff(was, now);
      const diffs = layerDiffs([{ ref, diff }]);
      const hits = structuralHits(diffs);
      lines.push(`compose: ${name} ${ref}: running image -> pulled`, ...diff.split("\n").map((l) => `    ${l}`));
      let answer = "";
      let capped = false;
      const asked = performance.now(); // monotonic: a wall-clock step must not stretch or cut the budget
      try {
        answer = await r.review(composePrompt(o.now.toISOString().slice(0, 10), [ref], diffs), o.reviewBudgetMs ? { timeoutMs: o.reviewBudgetMs } : undefined);
      } catch (e) {
        // A call the budget's cap ended (a capped ReviewerError) is the budget hold, not "review unavailable".
        capped = e instanceof ReviewerError && e.capped;
        lines.push(`compose: ${name} review failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      lines.push(`compose: ${name} review: ${answer.split("\n")[0] ?? ""}`);
      // An APPROVE that came in after the budget ran out cannot land, and a review that failed once the budget was spent
      // (capped or not: one base refused, the next stalled to the cap) is the budget hold, not "review unavailable". A pre-gate
      // hit, and an answer that did not approve, are said first.
      const late = o.reviewBudgetMs !== undefined && performance.now() - asked >= o.reviewBudgetMs;
      if (o.reviewBudgetMs && !hits.length && (capped || (late && (approvedAnswer(answer) || answer === "")))) {
        flags.push(`flag: HELD service ${name}, review time budget (${o.reviewBudgetMs} ms) spent, pulled, not started`);
        continue;
      }
      if (hits.length || !approvedAnswer(answer)) {
        if (hits.length) lines.push("STRUCTURAL PRE-GATE: layer lines matched high-signal patterns —", ...hits.map((h) => `    ${h}`));
        flags.push(`flag: HELD service ${name}, ${hits.length ? `pre-gate: ${hits.length} hit${hits.length === 1 ? "" : "s"}` : answer ? "review did not approve" : "review unavailable"}, pulled, not started`);
        continue;
      }
      const started = await up(name);
      if (started.rc === 143 && !started.timedOut && started.err === STOPPING_NOT_STARTED) {
        // The run is stopping: exec started nothing, so the service still runs its old image.
        flags.push(`flag: HELD service ${name}, approved, not started (stopping)`);
        continue;
      }
      const upFailed = started.rc !== 0 || started.timedOut;
      if (upFailed) lines.push(`compose: up ${name} ${started.timedOut ? "timed out" : `rc ${started.rc}`}: ${started.err.trim().split("\n")[0] ?? ""}`);
      if (upFailed && !s.check) {
        failed.push(name);
        // No " — " and no parentheses: the fleet digest's short line drops both, and a person needs the two ids to re-point it.
        failures.push(`FAILED: service ${name} up -d after pull, was ${old}, pulled ${pulled}`);
        continue;
      }
      // What runs now must be the reviewed image; anything else (or an unreadable answer) is not a reviewed update.
      const after = upFailed ? { imgs: [] } : await imagesOf(name);
      const wrong = !!after.err || !after.imgs.length || after.imgs.some((img) => img !== pulled);
      if (wrong) lines.push(`compose: ${name} after up does not run the reviewed image`);
      if (!s.check) {
        if (wrong) {
          failed.push(name);
          failures.push(`FAILED: service ${name} after up -d runs ${shown(after)}, not the reviewed ${pulled}, was ${old}`);
        } else notes.push(`updated service ${name} (${ref})`);
        continue;
      }
      // With a check, the pulled image may be running whenever up -d has run: a failed up, an unread answer, no running container or
      // another image is a failed check, kept and rolled back like one.
      const pre = upFailed
        ? `failed: up -d ${started.timedOut ? "timed out" : `rc ${started.rc}`}`
        : after.err
          ? `failed: after up -d, ${after.err}`
          : !after.imgs.length
            ? "failed: not running after up -d"
            : wrong
              ? `failed: after up -d, runs ${after.imgs.join(", ")}`
              : undefined;
      const result = pre ?? (await check(name, s.check, ps.length, pulled));
      const rec: ComposeCheck = { service: name, was: old!, pulled, check: result };
      checks.push(rec);
      lines.push(`compose: ${name} check ${result}`);
      if (result === "passed") {
        notes.push(`updated service ${name} (${ref}), check passed`);
        continue;
      }
      const why = result.slice("failed: ".length);
      if (result === STOPPED) {
        await keep(name, { was: old!, pulled, image: pulled, replicas: ps.length, check: result });
        failed.push(name);
        failures.push(`FAILED: service ${name} check not finished, run stopping, runs ${pulled}, was ${old}`);
        continue;
      }
      // What runs now is kept, so the next run checks it again instead of taking it as up to date. An answer that names no one
      // image keeps the image the service ran before: with the pulled one, both images a failed update can leave are checked.
      const keepRuns = async (check: string, seen?: { imgs: string[]; err?: string }) => {
        const now = seen ?? (await imagesOf(name));
        const runs = !now.err && new Set(now.imgs).size === 1 && IMAGE_DIGEST.test(now.imgs[0]!) ? now.imgs[0]! : old!;
        await keep(name, { was: old!, pulled, image: runs, replicas: ps.length, check });
        return now;
      };
      if (s.rollback === false) {
        // up -d may have failed before it replaced anything, or started another image: what runs is read, never assumed.
        const now = await keepRuns(result, upFailed || after.err ? undefined : after);
        rec.rollback = "off";
        failed.push(name);
        // "after up -d, runs X" already names the image: it is not said twice.
        failures.push(`FAILED: service ${name} check failed: ${why},${why.startsWith("after up -d, runs ") ? "" : ` runs ${shown(now)},`} was ${old}, rollback off`);
        continue;
      }
      // Rollback: the old image id back under the reference, started with no pull, then checked again.
      const fail = async (step: string, seen?: { imgs: string[]; err?: string }) => {
        await keepRuns(result, seen);
        rec.rollback = `failed: ${step}`;
        failed.push(name);
        failures.push(`FAILED: service ${name} check failed: ${why}, rollback ${step}, was ${old}, pulled ${pulled}`);
        lines.push(`compose: ${name} rollback ${step}`);
      };
      const tag = await exec(["docker", "tag", old!, ref], { cwd: c.composeDir, soft: true, timeoutMs: READ_TIMEOUT_MS });
      if (tag.rc !== 0 || tag.timedOut) {
        await fail(`re-tag ${tag.timedOut ? "timed out" : `rc ${tag.rc}`}`);
        continue;
      }
      const again = await up(name);
      if (again.rc !== 0 || again.timedOut) {
        await fail(`up -d ${again.timedOut ? "timed out" : `rc ${again.rc}`}`);
        continue;
      }
      const back = await imagesOf(name);
      if (back.err || !back.imgs.length || back.imgs.some((img) => img !== old)) {
        await fail(`runs ${shown(back)}`, back.err ? undefined : back);
        continue;
      }
      rec.rollback = await check(name, s.check, ps.length, old!);
      lines.push(`compose: ${name} check after rollback ${rec.rollback}`);
      if (rec.rollback === "passed") {
        flags.push(`flag: ROLLED BACK service ${name}, check failed: ${why}, runs ${old} again, pulled ${pulled}`);
        // Remembered, so the next run does not pull the same image and redeploy it again (an outage each run): see the rollback marker.
        await keep(name, { was: old!, pulled, image: old!, replicas: ps.length, check: result, rollback: "passed" });
      } else {
        // Back on the old image, and it fails too: kept, so the next run checks it again instead of reading up to date.
        await keep(name, { was: old!, pulled, image: old!, replicas: ps.length, check: rec.rollback });
        failed.push(name);
        failures.push(`FAILED: service ${name} check failed: ${why}, rolled back to ${old}, check after rollback ${rec.rollback}, pulled ${pulled}`);
      }
    }
    await save();
    return done();
  } catch (e) {
    if (!(e instanceof Skip)) throw e;
    // A service kept as failed that this run did not reach is still failed: never a flag at rc 0.
    for (const [name, s] of listed) {
      const k = failedOf(name);
      if (!k || failed.includes(name)) continue;
      failed.push(name);
      failures.push(`FAILED: service ${name} failed its check on ${k.image} and was not checked again: ${e.message}`);
    }
    flags.push(`flag: compose services not checked, ${e.message}`);
    await save();
    return done();
  }
}

/** Entrypoint, Cmd and history of a local image, in the shape the broker's evidence decoder gives. */
async function evidence(read: (argv: string[], what: string) => Promise<string>, id: string, name: string): Promise<ImageEvidence | undefined> {
  try {
    const canon = (s: string) => JSON.stringify(JSON.parse(s.trim() || "null"));
    const entrypoint = canon(await read(["docker", "image", "inspect", "--format", "{{json .Config.Entrypoint}}", id], `image of ${name}`));
    const cmd = canon(await read(["docker", "image", "inspect", "--format", "{{json .Config.Cmd}}", id], `image of ${name}`));
    const hist = await read(["docker", "history", "--no-trunc", "--format", "{{json .CreatedBy}}", id], `history of ${name}`);
    const history = hist.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as string);
    return { id, entrypoint, cmd, history };
  } catch (e) {
    if (e instanceof Skip) throw e;
    return undefined;
  }
}

type Probe = { ok: true } | { ok: false; why: string; final?: boolean };
type Run = (argv: string[], timeoutMs: number) => ReturnType<Exec>;
const STOPPED = "failed: run stopping";

/**
 * A service's check, tried every CHECK_INTERVAL_MS until it passes or its timeout is spent: "passed", or "failed: <why>" from
 * the last try. The timeout is a monotonic deadline: each probe gets at most what is left of it, and no try starts with less than
 * an interval left. A stopping run ends it at once (STOPPED).
 */
async function runCheck(chk: ServiceCheck, name: string, replicas: number, image: string, d: { run: Run; sleep: (ms: number) => Promise<void>; clock: () => number; stopping: () => boolean }): Promise<string> {
  const end = d.clock() + chk.timeoutMs;
  let why = "";
  // A backstop to the deadline: never more tries than the timeout holds intervals, whatever the clock says.
  const cap = Math.ceil(chk.timeoutMs / CHECK_INTERVAL_MS) + 1;
  for (let i = 0; i < cap; i++) {
    if (d.stopping()) return STOPPED;
    // Each docker or curl call of a probe gets what is left of the one deadline, never more than PROBE_TIMEOUT_MS; an exec probe gets all that is left.
    const left = () => Math.min(PROBE_TIMEOUT_MS, Math.ceil(end - d.clock()));
    const r = await probe(chk, name, replicas, image, d.run, left, () => Math.ceil(end - d.clock()));
    // A stop that came during the probe: an interrupted check, never a pass.
    if (d.stopping()) return STOPPED;
    // A pass is one the probe took in time (it checks the deadline before its closing reads, which may run past it).
    if (r.ok) return "passed";
    why = d.clock() > end ? "timed out" : r.why;
    if (d.clock() > end) break;
    if ((!r.ok && r.final) || end - d.clock() <= CHECK_INTERVAL_MS) break;
    await d.sleep(CHECK_INTERVAL_MS);
  }
  return `failed: ${why}`;
}

async function probe(chk: ServiceCheck, name: string, replicas: number, image: string, run: Run, left: () => number, rest: () => number): Promise<Probe> {
  const late: Probe = { ok: false, why: "timed out" };
  if (left() <= 0) return late;
  if (chk.kind === "healthy") {
    const h = await healthy(name, replicas, run, left, late);
    return h.ok && rest() < 0 ? late : h;
  }
  // The replica floor: at least as many running containers as ran before the update, so one survivor's answer is not a pass. It is
  // read before the probe and again after a passing one, so a replica that exits during a slow probe does not pass with one left.
  // After the probe the floor also reads each running container's image again: a replica replaced by another image meanwhile is not the one checked.
  const floor = async (images = false): Promise<Probe> => {
    // The re-read after a passing answer is not cut by the deadline: the answer was in time, so the read gets a floor of its own.
    const budget = () => (images ? Math.max(left(), FINAL_READ_MS) : left());
    const ps = await run(["docker", "compose", "ps", "-q", name], budget());
    if (ps.rc !== 0 || ps.timedOut) return { ok: false, why: "containers could not be read" };
    const ids = ps.out.split("\n").map((l) => l.trim()).filter(Boolean);
    const n = ids.length;
    if (n < Math.max(1, replicas)) return { ok: false, why: n ? `${n} of ${replicas} containers` : "no container" };
    if (images) {
      for (const id of ids) {
        if (!CONTAINER_ID.test(id)) return { ok: false, why: "an unexpected container id", final: true };
        const r = await run(["docker", "inspect", "--format", "{{.Image}}", id], budget());
        if (r.rc !== 0 || r.timedOut) return { ok: false, why: "container images could not be read" };
        const img = r.out.trim();
        if (!img) return { ok: false, why: "inspect returned no image id" };
        if (img !== image) return { ok: false, why: `a container runs ${img}, not ${image}` };
      }
    }
    return images || left() > 0 ? { ok: true } : late;
  };
  const before = await floor();
  if (!before.ok) return before;
  const r = await answer(chk, name, run, left, rest);
  if (!r.ok) return r;
  // An answer that came after the deadline is not taken.
  return rest() < 0 ? late : floor(true);
}

async function answer(chk: Exclude<ServiceCheck, { kind: "healthy" }>, name: string, run: Run, left: () => number, rest: () => number): Promise<Probe> {
  if (chk.kind === "http") {
    const probeMs = left();
    // -q: no .curlrc; -g: the URL is literal; --noproxy *: the service itself, never a proxy's answer.
    const r = await run(["curl", "-q", "-s", "-g", "--noproxy", "*", "-o", "/dev/null", "-w", "%{http_code}", "--proto", "=http,https", "--max-time", String(probeMs / 1000), chk.url], probeMs);
    const code = r.out.trim();
    if (r.timedOut || r.rc === 28) return { ok: false, why: "timed out" };
    // A status with a curl error (a body cut short, say) is not an answer.
    if (r.rc !== 0) return { ok: false, why: `curl exit ${r.rc}` };
    if (/^[1-5]\d\d$/.test(code)) return code === String(chk.status) ? { ok: true } : { ok: false, why: `http status ${code}` };
    return { ok: false, why: "no answer" };
  }
  // A self-test may take longer than one read: it gets all that is left of the deadline.
  const r = await run(["docker", "compose", "exec", "-T", name, ...chk.argv], rest());
  if (r.timedOut) return { ok: false, why: "timed out" };
  return r.rc === 0 ? { ok: true } : { ok: false, why: `exit ${r.rc}` };
}

async function healthy(name: string, replicas: number, run: Run, left: () => number, late: Probe): Promise<Probe> {
  // Every container of the service, stopped ones too, and at least as many as ran before the update; a one-off (`docker compose
  // run`, label com.docker.compose.oneoff=True) is not one of them.
  const ps = await run(["docker", "compose", "ps", "-a", "-q", name], left());
  if (ps.rc !== 0 || ps.timedOut) return { ok: false, why: "containers could not be read" };
  const ids = ps.out.split("\n").map((l) => l.trim()).filter(Boolean);
  const few = (n: number): Probe => ({ ok: false, why: n ? `${n} of ${replicas} containers` : "no container" });
  if (!ids.length) return few(0);
  const status: string[] = [];
  const health: string[] = [];
  for (const id of ids) {
    if (!CONTAINER_ID.test(id)) return { ok: false, why: "an unexpected container id", final: true };
    if (left() <= 0) return late;
    const r = await run(["docker", "inspect", "--format", '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{index .Config.Labels "com.docker.compose.oneoff"}}', id], left());
    if (r.rc !== 0 || r.timedOut) return { ok: false, why: "health could not be read" };
    const [st = "", h = "", oneoff = ""] = r.out.trim().split(/\s+/);
    if (oneoff === "True") continue;
    status.push(st);
    health.push(h);
  }
  // An unhealthy replica is final, whatever the others are doing.
  if (health.includes("unhealthy")) return { ok: false, why: "unhealthy", final: true };
  if (status.length < Math.max(1, replicas)) return few(status.length);
  if (status.some((st) => st !== "running")) return { ok: false, why: `not running: ${[...new Set(status.filter((st) => st !== "running"))].join(", ")}` };
  if (health.includes("none")) return { ok: false, why: "no healthcheck", final: true };
  return health.every((h) => h === "healthy") ? { ok: true } : { ok: false, why: `not healthy: ${[...new Set(health)].join(", ")}` };
}
