// The compose step of the host flow: the compose leg over a local reach. Each service listed in `containers.services` has a
// policy. report (the default, also for any service not listed): nothing is pulled or started; the containers lane reports
// its age. pinned: never pulled or started; said in the lane with "flag" first so the digest shows it, and with `pin` the
// running image is checked against that digest. auto: `docker compose pull <service>`; when the pulled image differs from the
// running one, its layer diff goes through the same pre-gate and review prompt as the broker's compose leg, and only an
// APPROVE with no pre-gate hit runs `docker compose up -d --no-deps --pull never <service>` (never a second pull: a
// `pull_policy: always` in the compose file would otherwise fetch a tag pushed after the review). Anything short of that
// holds the service (pulled, not started), as does a run that is stopping by the time of the up. A dry run pulls and starts
// nothing. A failure (rc 1) is a failed `up -d` after a pull, or a service whose containers after the up do not all run the
// reviewed image: the service may be down or unreviewed, so the lane names the image it ran and the one pulled.

import type { Exec } from "./exec.ts";
import type { ImageEvidence } from "../targets/broker/answer.ts";
import { approvedAnswer, layerDiffs, reviewDiff, structuralHits } from "../targets/compose/evidence.ts";
import { composePrompt } from "../targets/compose/prompt.ts";
import { ReviewerError, type Reviewer } from "../review.ts";

export type ServicePolicy = "auto" | "report" | "pinned";
export interface ServiceConfig {
  policy: ServicePolicy;
  /** pinned only: the image digest (sha256:<64 hex>) the service must run. */
  pin?: string;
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
  /** Services whose `up -d` failed after a pull, or that do not run the reviewed image after it. */
  failed: string[];
  /** The step's log lines. */
  lines: string[];
}

class Skip extends Error {}

export async function composeStep(
  c: { composeDir: string; services?: Record<string, ServiceConfig> },
  exec: Exec,
  r: Reviewer,
  o: { dryRun: boolean; now: Date; reviewBudgetMs?: number },
): Promise<ComposeStepResult | undefined> {
  const listed = Object.entries(c.services ?? {}).filter(([, s]) => s.policy !== "report");
  if (!listed.length) return undefined;
  const lines: string[] = [];
  const flags: string[] = [];
  const failures: string[] = [];
  const notes: string[] = [];
  const failed: string[] = [];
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
  const done = (): ComposeStepResult => ({ parts: [...failures, ...flags, ...notes], failed, lines });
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
        flags.push(`flag: service ${name} is not in the compose project`);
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
      const ref = typeof svc.image === "string" ? svc.image : undefined;
      if (!ref || !IMAGE_REF.test(ref)) {
        flags.push(`flag: HELD service ${name}, ${ref ? "image reference not usable" : "it has no image (built locally)"}`);
        continue;
      }
      if (running.size !== 1) {
        flags.push(`flag: HELD service ${name}, ${running.size ? "its containers run different images" : "no running container"}`);
        continue;
      }
      const [old] = running as Set<string>;
      if (o.dryRun) {
        notes.push(`dry run: would pull service ${name}`);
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
      const up = await exec(["docker", "compose", "up", "-d", "--no-deps", "--pull", "never", name], { cwd: c.composeDir, soft: true, timeoutMs: UP_TIMEOUT_MS });
      if (up.rc === 143 && !up.timedOut && up.err.includes("not started")) {
        // The run is stopping: exec started nothing, so the service still runs its old image.
        flags.push(`flag: HELD service ${name}, approved, not started (stopping)`);
        continue;
      }
      if (up.rc !== 0 || up.timedOut) {
        failed.push(name);
        // No " — " and no parentheses: the fleet digest's short line drops both, and a person needs the two ids to re-point it.
        failures.push(`FAILED: service ${name} up -d after pull, was ${old}, pulled ${pulled}`);
        lines.push(`compose: up ${name} ${up.timedOut ? "timed out" : `rc ${up.rc}`}: ${up.err.trim().split("\n")[0] ?? ""}`);
        continue;
      }
      // What runs now must be the reviewed image; anything else (or an unreadable answer) is not a reviewed update.
      let after: string[];
      try {
        const ids = (await read(["docker", "compose", "ps", "-q", name], `service ${name}`)).split("\n").map((l) => l.trim()).filter(Boolean);
        after = [];
        for (const id of ids) after.push(CONTAINER_ID.test(id) ? (await read(["docker", "inspect", "--format", "{{.Image}}", id], `container of ${name}`)).trim() : "an unexpected container id");
      } catch (e) {
        if (!(e instanceof Skip)) throw e;
        after = [e.message];
      }
      if (!after.length || after.some((img) => img !== pulled)) {
        failed.push(name);
        failures.push(`FAILED: service ${name} after up -d runs ${after.length ? [...new Set(after)].join(", ") : "no container"}, not the reviewed ${pulled}, was ${old}`);
        lines.push(`compose: ${name} after up does not run the reviewed image`);
        continue;
      }
      notes.push(`updated service ${name} (${ref})`);
    }
    return done();
  } catch (e) {
    if (!(e instanceof Skip)) throw e;
    flags.push(`flag: compose services not checked, ${e.message}`);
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
