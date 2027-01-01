// The compose step of the host flow: the compose leg over a local reach. Each service listed in `containers.services` has a
// policy. report (the default, also for any service not listed): nothing is pulled or started; the containers lane reports
// its age. pinned: never pulled or started; said in the lane with "flag" first so the digest shows it, and with `pin` the
// running image is checked against that digest. auto: the registry's digest for the service's reference is read
// (`docker buildx imagetools inspect`) and `docker pull <repo>@<digest>` fetches it, so no tag on the host moves (a pull of the tag would move it for every
// project, profile and spelling of that reference, and a plain `docker compose up -d` would start it); when the pulled image differs from the
// running one, its layer diff goes through the same pre-gate and review prompt as the broker's compose leg, and the service is held
// for a person whatever the review says: an image is never started by this step, since the list of changes the review reads can
// miss changes. A dry run pulls nothing. To take a held image, a person runs `docker compose pull <service>` and then `docker compose up -d`: the
// reference still points at the running image after this step, so an up alone starts nothing new.
// A compose file with `pull_policy: always` pulls by itself on any up; that is the compose file's doing, not this step's.
//
// A check (`check`) is kept from an earlier version of this step, which started updates itself: a service left on
// an image that failed its check is kept in the failed-check state (`failedChecks`, <stateDir>/compose-checks.json) with the replica
// count it had: before anything else, each run checks it again while it still runs that image, and stays FAILED until it passes; one that
// now runs no container or mixed images stays FAILED too, pinned or not. The check is an http status, an argv run in the service
// (`docker compose exec -T`), or every container (stopped ones too, at least as many as ran before) running and healthy, tried every
// 2 s until it passes or its timeout (a monotonic deadline that also bounds each probe) is spent, or the run is stopping; a probe that
// cannot run counts as failed. A marker of an earlier rollback that passed (rollback: passed, the pulled image, the old one) makes a pull
// that gives that same image hold the service with no review (HELD, nothing deployed); it is dropped
// when another image runs or the service has no check, and it is never a failure. A state that cannot be read or written is a FAILED
// part (stateFailed), and an unread state is never written over. No check: no change.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { STOPPING_NOT_STARTED, type Exec } from "./exec.ts";
import type { ApplyFs } from "./fs.ts";
import type { ImageEvidence } from "../targets/broker/answer.ts";
import { approvedAnswer, layerDiffs, NOT_UNATTENDED, reviewDiff, structuralHits } from "../targets/compose/evidence.ts";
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
  /** Accepted so an older config still loads; it does nothing now: this step starts no image, so there is nothing to roll back. */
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

/** One checked update: the image ids before and after the pull, the check ("passed" or "failed: <why>") and, after a failed check, the rollback an earlier version of the step made ("off", or the re-check's result, or "failed: <step>"). Names and ids only, nothing from the config. */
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
  /** Services that failed: a service kept as failed (its check, run again, does not pass). */
  failed: string[];
  /** The step's log lines. */
  lines: string[];
  /** Updates of services with a check, in order. */
  checks: ComposeCheck[];
  /** The failed-check state could not be read or written: a failure of the step (rc 1). */
  stateFailed?: true;
  /** A read, pull or review got no answer (an outage, not a hold on what an image is). */
  unread?: true;
}

class Skip extends Error {
  /** No answer came (a timeout or a network failure), as against an answer that says no. */
  constructor(message: string, readonly noAnswer = false) {
    super(message);
  }
}

// Statuses count only with their words: a bare number can be an image tag ("app:503: not found").
const NO_ANSWER = /time(d )?out|deadline exceeded|\bi\/o\b|dial tcp|no such host|network is unreachable|connection (refused|reset)|cannot connect to the docker daemon|failed to connect to the docker API|TLS handshake|\bEOF\b|\b429\b Too|toomanyrequests|\b50[0-4] (Internal|Bad|Service|Gateway)/i;
const noAnswer = (r: { err: string; timedOut?: boolean }) => !!r.timedOut || NO_ANSWER.test(r.err);

// os[/arch[/variant]], each part starting with a letter or digit: amd64, linux/amd64, x86_64, x86-64, linux/arm64/v8.
const PLATFORM = /^[a-z0-9][a-z0-9_.-]*(\/[a-z0-9][a-z0-9_.-]*(\/[a-z0-9][a-z0-9_.-]*)?)?$/i;

type PlatformChoice = { platform?: string } | { bad: true };

// The service's own platform, as compose config gives it; none when it is absent or empty, and bad when it is present and no platform this step reads.
function servicePlatform(v: unknown): PlatformChoice | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  return typeof v === "string" && PLATFORM.test(v) ? { platform: v } : { bad: true };
}

// DOCKER_DEFAULT_PLATFORM from the project's .env, read as compose reads it: KEY=value or KEY: value, the last entry wins, a quoted value ends at its closing quote, an
// unquoted one at a whitespace-led #; and a value in the process environment wins over the file (docker reads that one itself, so none is passed here). A value that is
// there and no platform this step reads (an interpolation, say) is bad, so the service is held and never compared against the native image by mistake.
function projectPlatform(dir: string): PlatformChoice {
  if (process.env.DOCKER_DEFAULT_PLATFORM !== undefined) return {};
  let text: string;
  try {
    text = readFileSync(join(dir, ".env"), "utf8");
  } catch {
    return {};
  }
  let raw: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?DOCKER_DEFAULT_PLATFORM\s*[=:](.*)$/.exec(line);
    if (m) raw = m[1]!.trim();
  }
  if (raw === undefined) return {};
  const q = /^(["'])(.*?)\1/.exec(raw);
  const v = q ? q[2]! : raw.replace(/(^|\s)#.*$/, "").trim();
  if (!v) return {};
  return PLATFORM.test(v) ? { platform: v } : { bad: true };
}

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
  // The registry, the daemon or a review gave no answer: such a run does not settle its day (last-run.ts).
  let outage = false;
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
  // env is added to the command's own environment: what must not stand in the command's text never goes on its command line.
  const x = async (argv: string[], timeoutMs = READ_TIMEOUT_MS, env?: Record<string, string>) => {
    const res = await exec(argv, { cwd: c.composeDir, soft: true, timeoutMs, ...(env ? { env } : {}) });
    if (res.timedOut) throw new Skip(`${argv.slice(0, 3).join(" ")} timed out`, true);
    return res;
  };
  const read = async (argv: string[], what: string) => {
    const res = await x(argv);
    if (res.rc !== 0) throw new Skip(`${what} could not be read`, noAnswer(res));
    return res.out;
  };
  const done = (): ComposeStepResult => ({ parts: [...failures, ...flags, ...notes], failed, lines, checks, ...(stateFailed ? { stateFailed: true as const } : {}), ...(outage ? { unread: true as const } : {}) });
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
    let project: { services?: Record<string, { image?: unknown; build?: unknown; platform?: unknown }> };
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
        flags.push(`flag: HELD service ${name}, image reference is a digest (nothing to pull)`);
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
      // The new image is read and pulled by its digest, never under the service's reference: a pull of the tag moves it for every compose project, profile and spelling of that
      // reference on the host, and a plain `docker compose up -d` would start it. `docker pull <repo>@<digest>` leaves every tag where it is. The digest comes from the registry
      // (`docker buildx imagetools inspect`, with the host's own docker credentials), nothing is pulled to find it.
      // The platform compose would pull: the service's own, else the project's DOCKER_DEFAULT_PLATFORM (its .env; the process environment is read by docker itself).
      // One that is there and not understood holds the service before anything is read or pulled: the native image is never compared in its place.
      const own = servicePlatform(svc.platform);
      const chosen = own ?? projectPlatform(c.composeDir);
      if ("bad" in chosen) {
        // The value is not printed: it is the project's own text, and a part is one line a digest splits at the next semicolon.
        flags.push(`flag: HELD service ${name}, ${own ? "its platform" : "DOCKER_DEFAULT_PLATFORM in .env"} is not understood, nothing read or pulled`);
        continue;
      }
      const platform = chosen.platform;
      // The value stays the project's own text even when it is understood: docker takes the pull's platform from the command's
      // own environment, so it never stands in the command line (which a run logs whole when it stops a command); and a
      // manifest error names the platform it was asked for, so it is taken out of docker's answer before it is logged. The
      // answer's case is docker's own, and with no .env docker reads the platform from the process environment itself, so the
      // redaction ignores case and knows that value too (OUP-924 4).
      const shown = platform ?? (process.env.DOCKER_DEFAULT_PLATFORM === "" ? undefined : process.env.DOCKER_DEFAULT_PLATFORM);
      const specials = ".+*?^${}()|[]" + String.fromCharCode(92);
      const hideRe = shown === undefined ? undefined : new RegExp(shown.split("").map((c) => (specials.includes(c) ? String.fromCharCode(92) + c : c)).join(""), "gi");
      const hide = (text: string) => (hideRe === undefined ? text : text.replace(hideRe, "<platform>"));
      const repo = ref.replace(/(?<=[^/]):[^/:@]+$/, "");
      const dig = await x(["docker", "buildx", "imagetools", "inspect", "--format", "{{.Manifest.Digest}}", ref]);
      const digest = dig.out.trim();
      if (dig.rc !== 0 || !IMAGE_DIGEST.test(digest)) {
        // A host with docker and compose but no buildx fails here with an unknown-flag error that names no cause.
        if (dig.rc !== 0 && (await x(["docker", "buildx", "version"])).rc !== 0) flags.push(`flag: HELD service ${name}, docker buildx is not installed (it reads the registry's digest)`);
        else flags.push(`flag: HELD service ${name}, the registry's digest for ${ref} could not be read`);
        // A host without buildx cannot ask, and "not a digest" at rc 0 is an answer: neither is an outage.
        if (dig.rc !== 0 && noAnswer(dig)) outage = true;
        lines.push(`compose: digest of ${ref} rc ${dig.rc}: ${(dig.rc !== 0 ? dig.err : "not a digest").trim().split("\n")[0] ?? ""}`);
        continue;
      }
      const byDigest = `${repo}@${digest}`;
      const pull = await x(["docker", "pull", "--quiet", byDigest], PULL_TIMEOUT_MS, platform === undefined ? undefined : { DOCKER_DEFAULT_PLATFORM: platform });
      if (pull.rc !== 0) {
        if (noAnswer(pull)) outage = true;
        flags.push(`flag: HELD service ${name}, pull failed`);
        lines.push(`compose: pull ${name} rc ${pull.rc}: ${hide(pull.err.trim().split("\n")[0] ?? "")}`);
        continue;
      }
      const pulled = (await read(["docker", "image", "inspect", "--format", "{{.Id}}", byDigest], `pulled image of ${name}`)).trim();
      if (!IMAGE_DIGEST.test(pulled)) throw new Skip(`service ${name} gave an unexpected image id`);
      if (pulled === old) {
        notes.push(`service ${name} up to date`);
        continue;
      }
      if (rolled?.pulled === pulled) {
        flags.push(`flag: HELD service ${name}, pulled ${pulled} failed its check and was rolled back; not deployed again until a newer image is pulled; ${clearHow(name)}`);
        continue;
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
        outage = true;
        flags.push(`flag: HELD service ${name}, review time budget (${o.reviewBudgetMs} ms) spent, pulled, not started`);
        continue;
      }
      if (hits.length || !approvedAnswer(answer)) {
        if (hits.length) lines.push("STRUCTURAL PRE-GATE: layer lines matched high-signal patterns —", ...hits.map((h) => `    ${h}`));
        flags.push(`flag: HELD service ${name}, ${hits.length ? `pre-gate: ${hits.length} hit${hits.length === 1 ? "" : "s"}` : answer ? "review did not approve" : "review unavailable"}, pulled, not started`);
        continue;
      }
      // An image is never taken without a person: the review is a list of changes, and a list can miss one. It was pulled to be compared, and the service keeps running the old one.
      lines.push(`compose: ${name} ${NOT_UNATTENDED}`);
      flags.push(`flag: HELD service ${name}, reviewers approved, pulled, not started: a person decides`);
      continue;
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
    if (e.noAnswer) outage = true;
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
