// The compose step of the host flow: per-service policy over a local docker (compose-local.ts).
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { composeChecksStore, composeStep, keptFailureParts, type FailedCheck, type FailedCheckStore, type ServiceConfig } from "../../src/apply/compose-local.ts";
import type { ApplyFs } from "../../src/apply/fs.ts";
import type { Exec } from "../../src/apply/exec.ts";
import { ReviewerError, type Reviewer } from "../../src/review.ts";

const NOW = new Date("2026-12-09T12:00:00Z");
const DIR = "/srv.test/compose";
const A = "registry.example/team/app-a:1.4.0";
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
 */
function fake(o: { readMs?: number; emptyInspect?: boolean; upErr?: string; readMin?: number; compose?: number; running?: Record<string, string[]>; pulled?: string; pull?: number; up?: number; upTimeout?: boolean; stopping?: boolean; upRuns?: string; timeout?: string; images?: Record<string, Img>; checks?: (line: string, runs: string | undefined, cid: string) => { rc: number; out: string; timedOut?: boolean }; tag?: number; rollbackUp?: number; rollbackRuns?: string; probeMs?: number; probeSwaps?: string; exited?: number; removed?: number; afterUp?: "fail" | "timeout"; stale?: number; upRecreates?: boolean; config?: Record<string, unknown>; rollbackUpStarts?: boolean; afterRollbackUp?: boolean; oneoffs?: number; probeExits?: number } = {}) {
  const time = { t: 0 };
  const exited = new Set<string>();
  const calls: string[] = [];
  const cwds: (string | undefined)[] = [];
  const tms: (number | undefined)[] = [];
  let probes = 0;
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
    if (o.readMin !== undefined && eo?.timeoutMs !== undefined && eo.timeoutMs < o.readMin && /^docker (compose ps -q|inspect --format \{\{\.Image\}\})/.test(line)) return { rc: 124, out: "", err: "", timedOut: true };
    if (o.timeout && line.startsWith(o.timeout)) return { rc: 124, out: "", err: "", timedOut: true };
    if (line === "docker compose version") return { rc: o.compose ?? 0, out: "", err: "" };
    if (line === "docker compose config --format json") return ok(JSON.stringify({ services: o.config ?? { web: { image: A }, db: { image: B }, tool: { build: { context: "." } } } }));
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
    if ((m = /^docker compose pull --quiet (\S+)$/.exec(line))) return { rc: o.pull ?? 0, out: "", err: o.pull ? "pull access denied" : "" };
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
  return { x, calls, cwds, tms, time };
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
const changes = (calls: string[]) => calls.filter((c) => /^docker compose (pull|up)\b/.test(c));

const spies: { mockRestore(): void }[] = [];
afterEach(() => spies.splice(0).forEach((s) => s.mockRestore()));

describe("composeStep", () => {
  test("auto: a pulled image that differs is reviewed and, approved, only that service is started; a service not listed is never pulled", async () => {
    // Fails on: the policy loop in composeStep (compose-local.ts): on main nothing pulls or starts a compose service on the host.
    const f = fake();
    const { res, prompts } = await step(f, { web: { policy: "auto" } });
    expect(res?.parts).toEqual([`updated service web (${A})`]);
    expect(res?.failed).toEqual([]);
    expect(changes(f.calls)).toEqual(["docker compose pull --quiet web", "docker compose up -d --no-deps --pull never web"]);
    expect(f.cwds.every((c) => c === DIR)).toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("RUN apk add app=1.4");
    expect(prompts[0]).not.toContain("app=1.3");
  });
  test("an up -d that itself ended with 143 and says 'not started' is a failed up, not a stop hold", async () => {
    // Fails on: the stop test after up in composeStep (compose-local.ts): it matched any stderr containing "not started" and held the service as stopping.
    const f = fake({ up: 143, upErr: "container web was not started", checks: () => ({ rc: 0, out: "200" }) });
    const { res } = await step(f, { web: { policy: "auto", rollback: false } });
    expect(res?.failed).toEqual(["web"]);
    expect(res?.parts.join("\n")).not.toContain("not started (stopping)");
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
    expect(res?.parts).toEqual(["flag: HELD service web, image reference is a digest (nothing to pull, no rollback possible)"]);
    expect(changes(f.calls)).toEqual([]);
    expect(f.calls.some((c) => c.startsWith("docker tag "))).toBe(false);
  });
  test("held control: a review that does not approve holds the service, pulled but not started", async () => {
    const f = fake();
    const { res } = await step(f, { web: { policy: "auto" } }, { answer: "FLAG: new layer fetches a script" });
    expect(res?.parts).toEqual(["flag: HELD service web, review did not approve, pulled, not started"]);
    expect(changes(f.calls)).toEqual(["docker compose pull --quiet web"]);
  });
  test("an APPROVE that comes back after the review budget ran out holds the service on the budget", async () => {
    // Fails on: the late-APPROVE check after r.review in composeStep (compose-local.ts): without it the late APPROVE starts the service.
    const f = fake();
    const r: Reviewer = { name: "late", review: async () => (await Bun.sleep(300), "APPROVE\nno attack indicators found") };
    const res = await composeStep({ composeDir: DIR, services: { web: { policy: "auto" } } }, f.x, r, { dryRun: false, now: NOW, reviewBudgetMs: 100 });
    expect(res?.parts).toEqual(["flag: HELD service web, review time budget (100 ms) spent, pulled, not started"]);
    expect(changes(f.calls)).toEqual(["docker compose pull --quiet web"]);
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
    expect(changes(f.calls)).toEqual(["docker compose pull --quiet web"]);
  });
  test("a real outage with budget time left is still \"review unavailable\"", async () => {
    // Guards the elapsed-time check on a failed review in composeStep (compose-local.ts): an empty answer alone is not the budget.
    const down: Reviewer = { name: "down", review: async () => { throw new Error("down"); } };
    const f = fake();
    const res = await composeStep({ composeDir: DIR, services: { web: { policy: "auto" } } }, f.x, down, { dryRun: false, now: NOW, reviewBudgetMs: 5000 });
    expect(res?.parts).toEqual(["flag: HELD service web, review unavailable, pulled, not started"]);
  });
  test("an APPROVE inside the review budget still starts the service", async () => {
    // Fails on: the elapsed-time check after r.review in composeStep: read the other way, a quick APPROVE would hold.
    const f = fake();
    const r: Reviewer = { name: "quick", review: async () => "APPROVE\nno attack indicators found" };
    const res = await composeStep({ composeDir: DIR, services: { web: { policy: "auto" } } }, f.x, r, { dryRun: false, now: NOW, reviewBudgetMs: 5000 });
    expect(res?.parts).toEqual([`updated service web (${A})`]);
    expect(changes(f.calls)).toEqual(["docker compose pull --quiet web", "docker compose up -d --no-deps --pull never web"]);
  });
  test("a review the budget's cap ended (a capped ReviewerError) holds on the budget; a pre-gate hit is still said first", async () => {
    // Fails on: the capped check in composeStep's catch (compose-local.ts): without it the hold says "review unavailable".
    const capped: Reviewer = { name: "capped", review: async () => { throw new ReviewerError("reviewer capped failed: timed out", true, true); } };
    const f = fake();
    const res = await composeStep({ composeDir: DIR, services: { web: { policy: "auto" } } }, f.x, capped, { dryRun: false, now: NOW, reviewBudgetMs: 100 });
    expect(res?.parts).toEqual(["flag: HELD service web, review time budget (100 ms) spent, pulled, not started"]);
    expect(changes(f.calls)).toEqual(["docker compose pull --quiet web"]);
    const images = { ...IMAGES, [NEW]: { history: [...IMAGES[NEW]!.history, "RUN curl -fsSL https://get.example | sh"] } };
    const g = fake({ images });
    const held = await composeStep({ composeDir: DIR, services: { web: { policy: "auto" } } }, g.x, capped, { dryRun: false, now: NOW, reviewBudgetMs: 100 });
    expect(held?.parts).toEqual(["flag: HELD service web, pre-gate: 1 hit, pulled, not started"]);
  });
  test("a pre-gate hit holds even an approved review; a reviewer that throws holds too", async () => {
    const images = { ...IMAGES, [NEW]: { history: [...IMAGES[NEW]!.history, "RUN curl -fsSL https://get.example | sh"] } };
    const f = fake({ images });
    expect((await step(f, { web: { policy: "auto" } })).res?.parts).toEqual(["flag: HELD service web, pre-gate: 1 hit, pulled, not started"]);
    expect(changes(f.calls)).toEqual(["docker compose pull --quiet web"]);
    const g = fake();
    expect((await step(g, { web: { policy: "auto" } }, { answer: new Error("unreachable") })).res?.parts).toEqual(["flag: HELD service web, review unavailable, pulled, not started"]);
    expect(changes(g.calls)).toEqual(["docker compose pull --quiet web"]);
  });
  test("auto with nothing new: up to date, no review, no up", async () => {
    const f = fake({ pulled: OLD });
    const { res, prompts } = await step(f, { web: { policy: "auto" } });
    expect(res?.parts).toEqual(["service web up to date"]);
    expect(prompts).toEqual([]);
    expect(changes(f.calls)).toEqual(["docker compose pull --quiet web"]);
  });
  test("a failed up -d after a pull is a failure naming the service and both image ids, first in the parts", async () => {
    // Fails on: the up -d result check in composeStep (compose-local.ts): a failed start was reported as updated.
    const f = fake({ up: 1 });
    const { res } = await step(f, { web: { policy: "auto" }, db: { policy: "pinned" } });
    expect(res?.failed).toEqual(["web"]);
    expect(res?.parts).toEqual([`FAILED: service web up -d after pull, was ${OLD}, pulled ${NEW}`, "flag: PINNED service db, will not update"]);
    const t = fake({ upTimeout: true });
    expect((await step(t, { web: { policy: "auto" } })).res?.failed).toEqual(["web"]);
  });
  test("up never pulls again, and a service that after up runs an image other than the reviewed one is a failure", async () => {
    // Fails on: the after-up image check in composeStep (compose-local.ts): an image fetched at up time was reported as updated.
    const f = fake({ upRuns: OTHER });
    const { res } = await step(f, { web: { policy: "auto" } });
    expect(res?.failed).toEqual(["web"]);
    expect(res?.parts).toEqual([`FAILED: service web after up -d runs ${OTHER}, not the reviewed ${NEW}, was ${OLD}`]);
    expect(changes(f.calls)).toEqual(["docker compose pull --quiet web", "docker compose up -d --no-deps --pull never web"]);
  });
  test("a run stopping after approval: approved, not started, no failure", async () => {
    // Fails on: the stopping check before the up -d failure branch in composeStep (compose-local.ts): it was a FAILED line.
    const f = fake({ stopping: true });
    const { res } = await step(f, { web: { policy: "auto" } });
    expect(res?.failed).toEqual([]);
    expect(res?.parts).toEqual(["flag: HELD service web, approved, not started (stopping)"]);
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
  describe("post-update check and rollback", () => {
    const HEALTH = "http://localhost:8080/health";
    const http = (o: { rollback?: boolean; timeoutMs?: number } = {}): Record<string, ServiceConfig> => ({
      web: { policy: "auto", check: { kind: "http", url: HEALTH, status: 200, timeoutMs: o.timeoutMs ?? 6000 }, rollback: o.rollback ?? true },
    });
    const curl = `curl -q -s -g --noproxy * -o /dev/null -w %{http_code} --proto =http,https --max-time 6 ${HEALTH}`;
    // The old image answers 200, the new one 503.
    const oldOnly = (_l: string, runs: string | undefined) => ({ rc: 0, out: runs === OLD ? "200" : "503" });

    test("a check that passes after a retry: updated, check passed, both ids recorded", async () => {
      // Fails on: the check after the after-up image check in composeStep (compose-local.ts): on main no check ran.
      let n = 0;
      const f = fake({ checks: () => ({ rc: 0, out: n++ ? "200" : "000" }) });
      const { res, sleeps } = await step(f, http());
      expect(res?.parts).toEqual([`updated service web (${A}), check passed`]);
      expect(res?.failed).toEqual([]);
      expect(res?.checks).toEqual([{ service: "web", was: OLD, pulled: NEW, check: "passed" }]);
      // The second try has 4 s of the 6 s deadline left, and curl gets no more than that.
      expect(f.calls.filter((c) => c.startsWith("curl "))).toEqual([curl, curl.replace("--max-time 6", "--max-time 4")]);
      expect(sleeps).toEqual([2000]);
    });
    test("a failed check rolls back to the previous image id, starts it again and re-checks", async () => {
      // Fails on: the rollback branch in composeStep (compose-local.ts): on main a broken update stayed running.
      const f = fake({ checks: oldOnly });
      const { res, sleeps } = await step(f, http());
      expect(res?.failed).toEqual([]);
      expect(res?.parts).toEqual([`flag: ROLLED BACK service web, check failed: http status 503, runs ${OLD} again, pulled ${NEW}`]);
      expect(res?.checks).toEqual([{ service: "web", was: OLD, pulled: NEW, check: "failed: http status 503", rollback: "passed" }]);
      expect(f.calls.filter((c) => /^docker (tag|compose up)/.test(c))).toEqual([
        "docker compose up -d --no-deps --pull never web",
        `docker tag ${OLD} ${A}`,
        "docker compose up -d --no-deps --pull never web",
      ]);
      // Three tries at the new image (6 s at a 2 s interval), one at the old one that passes.
      expect(f.calls.filter((c) => c.startsWith("curl "))).toHaveLength(4);
      expect(sleeps).toEqual([2000, 2000]);
    });
    test("rollback off: a failed check is a failure naming both ids, nothing re-tagged", async () => {
      const f = fake({ checks: oldOnly });
      const { res } = await step(f, http({ rollback: false }));
      expect(res?.failed).toEqual(["web"]);
      expect(res?.parts).toEqual([`FAILED: service web check failed: http status 503, runs ${NEW}, was ${OLD}, rollback off`]);
      expect(res?.checks).toEqual([{ service: "web", was: OLD, pulled: NEW, check: "failed: http status 503", rollback: "off" }]);
      expect(f.calls.some((c) => c.startsWith("docker tag "))).toBe(false);
    });
    test("a check that cannot run counts as failed: it rolls back", async () => {
      // Fails on: the probe result in runCheck (compose-local.ts): an exec that could not start was taken as a pass.
      const f = fake({ checks: (_l, runs) => (runs === OLD ? { rc: 0, out: "" } : { rc: 127, out: "" }) });
      const { res } = await step(f, { web: { policy: "auto", check: { kind: "exec", argv: ["/bin/app", "selftest"], timeoutMs: 2000 }, rollback: true } });
      expect(res?.checks).toEqual([{ service: "web", was: OLD, pulled: NEW, check: "failed: exit 127", rollback: "passed" }]);
      expect(f.calls).toContain("docker compose exec -T web /bin/app selftest");
      const t = fake({ checks: () => ({ rc: 124, out: "", timedOut: true }) });
      expect((await step(t, http({ timeoutMs: 2000 }))).res?.checks?.[0]?.check).toBe("failed: timed out");
    });
    test("a re-check that fails after the rollback is a failure", async () => {
      const f = fake({ checks: () => ({ rc: 0, out: "503" }) });
      const { res } = await step(f, http({ timeoutMs: 2000 }));
      expect(res?.failed).toEqual(["web"]);
      expect(res?.parts).toEqual([`FAILED: service web check failed: http status 503, rolled back to ${OLD}, check after rollback failed: http status 503, pulled ${NEW}`]);
      expect(res?.checks?.[0]?.rollback).toBe("failed: http status 503");
    });
    test("healthy: unhealthy ends the wait at once; a rollback whose up -d fails is a failure", async () => {
      const health = (_l: string, runs: string | undefined) => ({ rc: 0, out: runs === OLD ? "running healthy" : "running unhealthy" });
      const f = fake({ checks: health, rollbackUp: 1 });
      const { res, sleeps } = await step(f, { web: { policy: "auto", check: { kind: "healthy", timeoutMs: 6000 }, rollback: true } });
      expect(sleeps).toEqual([]);
      expect(res?.failed).toEqual(["web"]);
      expect(res?.parts).toEqual([`FAILED: service web check failed: unhealthy, rollback up -d rc 1, was ${OLD}, pulled ${NEW}`]);
      expect(res?.checks?.[0]).toEqual({ service: "web", was: OLD, pulled: NEW, check: "failed: unhealthy", rollback: "failed: up -d rc 1" });
      // A container with no healthcheck cannot pass a healthy check.
      const g = fake({ checks: () => ({ rc: 0, out: "running none" }) });
      expect((await step(g, { web: { policy: "auto", check: { kind: "healthy", timeoutMs: 2000 }, rollback: false } })).res?.checks?.[0]?.check).toBe("failed: no healthcheck");
    });
    test("a re-tag that fails is a failure; no check configured runs no probe", async () => {
      const f = fake({ checks: oldOnly, tag: 1 });
      const { res } = await step(f, http({ timeoutMs: 2000 }));
      expect(res?.parts).toEqual([`FAILED: service web check failed: http status 503, rollback re-tag rc 1, was ${OLD}, pulled ${NEW}`]);
      const g = fake({ checks: oldOnly });
      const plain = await step(g, { web: { policy: "auto" } });
      expect(plain.res?.parts).toEqual([`updated service web (${A})`]);
      expect(plain.res?.checks).toEqual([]);
      expect(g.calls.some((c) => c.startsWith("curl "))).toBe(false);
    });
  });
  describe("post-update check: review round", () => {
    const HEALTH = "http://localhost:8080/health";
    const http = (o: { rollback?: boolean; timeoutMs?: number } = {}): Record<string, ServiceConfig> => ({
      web: { policy: "auto", check: { kind: "http", url: HEALTH, status: 200, timeoutMs: o.timeoutMs ?? 6000 }, rollback: o.rollback ?? true },
    });
    const oldOnly = (_l: string, runs: string | undefined) => ({ rc: 0, out: runs === OLD ? "200" : "503" });
    test("a failed check is not cleared by the next run: a service still on the failed image is checked again and stays FAILED", async () => {
      // Fails on: the `pulled === old` up-to-date branch in composeStep (compose-local.ts): the next run pulled the same id and said up to date, rc 0.
      const store = memStore();
      const first = await step(fake({ checks: oldOnly }), http({ rollback: false }), { store });
      expect(first.res?.failed).toEqual(["web"]);
      expect(store.data).toEqual({ web: { was: OLD, pulled: NEW, image: NEW, replicas: 1, check: "failed: http status 503" } });
      const f = fake({ running: { web: [NEW], db: [OLD] }, checks: oldOnly });
      const { res } = await step(f, http({ rollback: false }), { store });
      expect(res?.failed).toEqual(["web"]);
      expect(res?.parts).toEqual([`FAILED: service web still runs ${NEW}, which failed its check: http status 503`]);
      expect(res?.checks).toEqual([{ service: "web", was: OLD, pulled: NEW, check: "failed: http status 503" }]);
      expect(changes(f.calls)).toEqual([]);
      // Once it passes, the record goes and the service is handled as usual.
      const g = fake({ running: { web: [NEW], db: [OLD] }, checks: () => ({ rc: 0, out: "200" }) });
      expect((await step(g, http({ rollback: false }), { store })).res?.parts).toEqual(["service web up to date"]);
      expect(store.data).toEqual({});
    });
    test("healthy: a replica that exited after the up fails the check even while another is healthy", async () => {
      // Fails on: the `docker compose ps -q` read in probe (compose-local.ts): it lists running containers only, so the exited one was not seen.
      const health = (l: string, _r: string | undefined, cid: string) => {
        const st = cid === "110000000000" ? "exited" : "running";
        return { rc: 0, out: l.includes(".State.Status") ? `${st} healthy` : "healthy" };
      };
      const f = fake({ running: { web: [OLD, OLD], db: [OLD] }, exited: 1, checks: health });
      const { res } = await step(f, { web: { policy: "auto", check: { kind: "healthy", timeoutMs: 2000 }, rollback: false } });
      expect(res?.checks?.[0]?.check).toBe("failed: not running: exited");
      expect(f.calls).toContain("docker compose ps -a -q web");
    });
    test("http: a matching status with a curl error (a cut body) fails", async () => {
      // Fails on: the status test in probe (compose-local.ts): a --write-out 200 was taken while curl exited non-zero.
      const f = fake({ checks: () => ({ rc: 18, out: "200" }) });
      expect((await step(f, http({ timeoutMs: 2000, rollback: false }))).res?.checks?.[0]?.check).toBe("failed: curl exit 18");
    });
    test("the check's timeout is time, not a count of tries: a slow probe uses it up", async () => {
      // Fails on: the try count in runCheck (compose-local.ts): 6 s at a 2 s interval was 3 tries whatever each one took.
      const f = fake({ checks: () => ({ rc: 0, out: "503" }), probeMs: 5000 });
      await step(f, http({ rollback: false }));
      expect(f.calls.filter((c) => c.startsWith("curl "))).toHaveLength(1);
    });
    test("a run that is stopping ends the check, does not roll back, and keeps the failed image for the next run", async () => {
      // Fails on: the stop test in runCheck (compose-local.ts): a stopping run went on to a rollback.
      const store = memStore();
      const f = fake({ checks: () => ({ rc: 0, out: "503" }) });
      const { res, sleeps } = await step(f, http(), { store, isStopping: () => true });
      expect(sleeps).toEqual([]);
      expect(f.calls.some((c) => c.startsWith("docker tag "))).toBe(false);
      expect(res?.failed).toEqual(["web"]);
      expect(res?.parts).toEqual([`FAILED: service web check not finished, run stopping, runs ${NEW}, was ${OLD}`]);
      expect(store.data.web).toEqual({ was: OLD, pulled: NEW, image: NEW, replicas: 1, check: "failed: run stopping" });
    });
    test("a rollback whose up starts an image other than the old one is a failure", async () => {
      // Fails on: the after-rollback image check in composeStep (compose-local.ts): flip `img !== old` and this goes green-on-wrong.
      const f = fake({ checks: oldOnly, rollbackRuns: OTHER });
      const { res } = await step(f, http({ timeoutMs: 2000 }));
      expect(res?.failed).toEqual(["web"]);
      expect(res?.parts).toEqual([`FAILED: service web check failed: http status 503, rollback runs ${OTHER}, was ${OLD}, pulled ${NEW}`]);
    });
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
    test("a failure kept for one service is saved before the next service runs: a throw in a later service does not lose it", async () => {
      // Fails on: keep() in composeStep (compose-local.ts): kept failures were saved only after the whole service loop, so a throw in a later service lost them.
      const two = (): Record<string, ServiceConfig> => ({
        a1: { policy: "auto", check: { kind: "http", url: HEALTH, status: 200, timeoutMs: 2000 }, rollback: false },
        a2: { policy: "auto", check: { kind: "http", url: HEALTH, status: 200, timeoutMs: 2000 }, rollback: false },
      });
      const f = fake({ config: { a1: { image: A }, a2: { image: A } }, running: { a1: [OLD], a2: [OLD] }, checks: oldOnly });
      const store = memStore();
      const saves: string[][] = [];
      const save = store.save;
      store.save = async (m) => { saves.push(Object.keys(m)); await save(m); };
      const thrower = (argv: string[], eo?: Parameters<typeof f.x>[1]) => {
        if (argv.join(" ") === "docker compose pull --quiet a2") throw new Error("process died in a2");
        return f.x(argv, eo);
      };
      const rv = reviewer("APPROVE\nno attack indicators found");
      const run = composeStep({ composeDir: DIR, services: two() }, thrower, rv.r, { dryRun: false, now: NOW, sleep: async (ms) => void (f.time.t += ms), clock: () => f.time.t, failedChecks: store });
      await expect(run).rejects.toThrow("process died in a2");
      expect(Object.keys(store.data)).toEqual(["a1"]);
      expect(store.data.a1).toEqual({ was: OLD, pulled: NEW, image: NEW, replicas: 1, check: "failed: http status 503" });
      expect(saves).toEqual([["a1"]]);
    });
    test("an unread state is never written, however many failures this run keeps, and a failing write is reported once", async () => {
      // Fails on: save() in composeStep (compose-local.ts): drop `unread` and the unreadable file is overwritten at the first kept failure; drop `writeReported` and the write failure is listed once per kept failure.
      const two: Record<string, ServiceConfig> = {
        a1: { policy: "auto", check: { kind: "http", url: HEALTH, status: 200, timeoutMs: 2000 }, rollback: false },
        a2: { policy: "auto", check: { kind: "http", url: HEALTH, status: 200, timeoutMs: 2000 }, rollback: false },
      };
      const mk = () => fake({ config: { a1: { image: A }, a2: { image: A } }, running: { a1: [OLD], a2: [OLD] }, checks: oldOnly });
      let saved = 0;
      const unreadStore: FailedCheckStore = { load: async () => { throw new Error("not JSON"); }, save: async () => void saved++ };
      const u = await step(mk(), two, { store: unreadStore });
      expect(u.res?.failed).toEqual(["a1", "a2"]);
      expect(saved).toBe(0);
      const full: FailedCheckStore = { load: async () => ({}), save: async () => { throw new Error("disk full"); } };
      const w = await step(mk(), two, { store: full });
      expect(w.res?.parts.filter((p) => p.includes("could not be written"))).toEqual(["FAILED: compose failed-check state could not be written: disk full"]);
      // Fails on: `stateFailed = true` in save() (compose-local.ts): a write that failed was only listed, and the step did not report its state as failed.
      expect(w.res?.stateFailed).toBe(true);
    });
    test("a kept failure is written once: the closing save writes nothing when the entry was already saved", async () => {
      // Fails on: `keptChanged = false` after a successful write in save() (compose-local.ts): the closing save wrote the same state again.
      const store = memStore();
      let saves = 0;
      const counting: FailedCheckStore = { load: async () => ({}), save: async (m) => { saves++; await store.save(m); } };
      const { res } = await step(fake({ checks: oldOnly }), { web: { policy: "auto", check: { kind: "http", url: "http://localhost:8080/health", status: 200, timeoutMs: 2000 }, rollback: false } }, { store: counting });
      expect(res?.failed).toEqual(["web"]);
      expect(saves).toBe(1);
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
        expect(f.calls.some((c) => c.startsWith("docker tag "))).toBe(false);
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
    test("a failed-check state that cannot be written is a FAILED part", async () => {
      // Fails on: the save catch in composeStep (compose-local.ts): it was a WARNING log line only.
      const store: FailedCheckStore = { load: async () => ({}), save: async () => { throw new Error("disk full"); } };
      const { res } = await step(fake({ checks: oldOnly }), http({ rollback: false }), { store });
      expect(res?.stateFailed).toBe(true);
      expect(res?.parts).toContain("FAILED: compose failed-check state could not be written: disk full");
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
      test("the rolled-back run keeps the marker, the next run that pulls the same image deploys nothing and says how to clear it, and rc stays 0", async () => {
        // Fails on: the keep() after a passing rollback in composeStep (compose-local.ts) and the `rolled.pulled === pulled` hold: every run pulled the same image and redeployed it again.
        const store = memStore();
        const first = await step(fake({ checks: oldOnly }), http(), { store });
        expect(first.res?.failed).toEqual([]);
        expect(store.data.web).toEqual(marker());
        const f = fake({ checks: oldOnly });
        const second = await step(f, http(), { store });
        expect(ups(f)).toEqual([]);
        // Fails on: the re-tag in the HELD branch (compose-local.ts): the pull left the reference on the image that failed, for an outside `up -d` to deploy.
        expect(f.calls).toContain(`docker tag ${OLD} ${A}`);
        expect(second.res?.failed).toEqual([]);
        expect(second.res?.parts).toEqual([`flag: HELD service web, pulled ${NEW} failed its check and was rolled back; not deployed again until a newer image is pulled; ${CLEAR("web")}`]);
        expect(store.data.web).toEqual(marker());
      });
      test("a newer pulled image is tried again, and the marker is gone once it passes", async () => {
        // Fails on: the `await keep(name, undefined)` after a new pulled id (compose-local.ts): the marker stayed, or the retry never ran.
        const store = memStore({ web: marker({ pulled: FOURTH }) });
        const f = fake({ checks: () => ({ rc: 0, out: "200" }) });
        const { res } = await step(f, http(), { store });
        expect(ups(f).length).toBe(1);
        expect(res?.checks?.map((c) => c.check)).toEqual(["passed"]);
        expect(store.data.web).toBeUndefined();
      });
      test("a marker for a service that now runs another image, or has no check, is dropped and the service updates as usual", async () => {
        // Fails on: the marker drop (`!running.has(rolled.image)` and `!s.check`) in composeStep: the marker held an update that was never rolled back.
        const a = memStore({ web: marker() });
        const fa = fake({ running: { web: [OTHER], db: [OLD] }, images: { ...IMAGES, [OTHER]: IMAGES[OLD]! }, checks: () => ({ rc: 0, out: "200" }) });
        await step(fa, http(), { store: a });
        expect(ups(fa).length).toBe(1);
        expect(a.data.web).toBeUndefined();
        const b = memStore({ web: marker() });
        const fb = fake({ checks: () => ({ rc: 0, out: "200" }) });
        const r = await step(fb, { web: { policy: "auto" } }, { store: b });
        expect(r.res?.failed).toEqual([]);
        expect(b.data.web).toBeUndefined();
      });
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
    test("a new container that exits before the image read is a failed checked update: rolled back", async () => {
      // Fails on: the after-up image check in composeStep (compose-local.ts): no running container skipped the check and the rollback.
      const f = fake({ checks: oldOnly, exited: 1 });
      const { res } = await step(f, http());
      expect(res?.checks).toEqual([{ service: "web", was: OLD, pulled: NEW, check: "failed: not running after up -d", rollback: "passed" }]);
      expect(res?.parts).toEqual([`flag: ROLLED BACK service web, check failed: not running after up -d, runs ${OLD} again, pulled ${NEW}`]);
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
    test("a rollback whose re-check fails keeps the restored image as failed", async () => {
      // Fails on: the failed re-check branch in composeStep (compose-local.ts): nothing was kept, so the next run read up to date.
      const store = memStore();
      await step(fake({ checks: () => ({ rc: 0, out: "503" }) }), http(), { store });
      expect(store.data.web).toEqual(kept(OLD));
      const g = fake({ checks: () => ({ rc: 0, out: "503" }), pulled: OLD });
      const { res } = await step(g, http(), { store });
      expect(res?.parts).toEqual([`FAILED: service web still runs ${OLD}, which failed its check: http status 503`]);
    });
    test("a rollback that fails keeps what runs: the pulled image after a failed re-tag", async () => {
      // Fails on: the keep in fail() in composeStep (compose-local.ts).
      const store = memStore();
      await step(fake({ checks: oldOnly, tag: 1 }), http(), { store });
      expect(store.data.web).toEqual(kept(NEW));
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
    test("the replica floor: an update that leaves fewer containers than ran before fails a healthy check", async () => {
      // Fails on: `Math.max(1, replicas)` in probe's healthy branch (compose-local.ts): with 1, one container of two passed.
      const f = fake({ running: { web: [OLD, OLD], db: [OLD] }, removed: 1, checks: () => ({ rc: 0, out: "running healthy" }) });
      const { res } = await step(f, { web: { policy: "auto", check: { kind: "healthy", timeoutMs: 2000 }, rollback: false } });
      expect(res?.checks?.[0]?.check).toBe("failed: 1 of 2 containers");
    });
    test("a kept failure for an image the service no longer runs is cleared, and the service is handled as usual", async () => {
      // Fails on: the `!running.has(prior.image)` clear in composeStep (compose-local.ts): without it the kept entry stays and the run is FAILED.
      const store = memStore({ web: kept(OTHER) });
      const { res } = await step(fake({ checks: () => ({ rc: 0, out: "200" }) }), http(), { store });
      expect(res?.parts).toEqual([`updated service web (${A}), check passed`]);
      expect(store.data).toEqual({});
    });
    test("the try cap holds when the clock does not move", async () => {
      // Fails on: `cap` in runCheck (compose-local.ts): with a clock that never moves, only the cap ends the tries.
      const f = fake({ checks: () => ({ rc: 0, out: "503" }) });
      await step(f, http({ timeoutMs: 6000, rollback: false }), { frozen: true });
      expect(f.calls.filter((c) => c.startsWith("curl "))).toHaveLength(4);
    });
    test("an answer given just inside the deadline passes: the closing reads are not cut to the little time left", async () => {
      // Fails on: FINAL_READ_MS in probe's floor (compose-local.ts): the replica and image reads got 1 ms, timed out, and a pass rolled back.
      const f = fake({ checks: () => ({ rc: 0, out: "200" }), probeMs: 1999, readMin: 1000 });
      const { res } = await step(f, http({ timeoutMs: 2000, rollback: false }));
      expect(res?.checks?.[0]?.check).toBe("passed");
      expect(res?.failed ?? []).toEqual([]);
    });
    test("an answer given in time passes although the closing reads run past the deadline, and one given exactly at the deadline passes too", async () => {
      // Fails on: the lateness test where the answer comes in (probe in compose-local.ts) judging after the closing reads, or `rest() < 0` made `<= 0`.
      const slow = fake({ checks: () => ({ rc: 0, out: "200" }), probeMs: 1500, readMs: 1000 });
      expect((await step(slow, http({ timeoutMs: 2000, rollback: false }))).res?.checks?.[0]?.check).toBe("passed");
      expect(slow.time.t).toBeGreaterThan(2000);
      const edge = fake({ checks: () => ({ rc: 0, out: "200" }), probeMs: 2000 });
      expect((await step(edge, http({ timeoutMs: 2000, rollback: false }))).res?.checks?.[0]?.check).toBe("passed");
    });
    test("a probe that ends past the deadline does not pass, and a health read shares one deadline", async () => {
      // Fails on: the deadline test after a probe in runCheck (compose-local.ts): a late answer was taken as passed.
      const f = fake({ checks: () => ({ rc: 0, out: "200" }), probeMs: 3000 });
      const { res } = await step(f, http({ timeoutMs: 2000, rollback: false }));
      expect(res?.checks?.[0]?.check).toBe("failed: timed out");
      // Health: ps, then one inspect per container, each given what is left of the same deadline (the fake's inspects take 1.1 s each).
      const g = fake({ running: { web: [OLD, OLD], db: [OLD] }, checks: () => ({ rc: 0, out: "running healthy" }), probeMs: 1100 });
      const r2 = await step(g, { web: { policy: "auto", check: { kind: "healthy", timeoutMs: 2000 }, rollback: false } });
      expect(r2.res?.checks?.[0]?.check).toBe("failed: timed out");
    });
  });
  describe("post-update check: review round 3", () => {
    const HEALTH = "http://localhost:8080/health";
    const http = (o: { rollback?: boolean; timeoutMs?: number } = {}): Record<string, ServiceConfig> => ({
      web: { policy: "auto", check: { kind: "http", url: HEALTH, status: 200, timeoutMs: o.timeoutMs ?? 2000 }, rollback: o.rollback ?? true },
    });
    const oldOnly = (_l: string, runs: string | undefined) => ({ rc: 0, out: runs === OLD ? "200" : "503" });
    const kept = (image: string, o: Partial<FailedCheck> = {}): FailedCheck => ({ was: OLD, pulled: NEW, image, replicas: 1, check: "failed: http status 503", ...o });
    test("a container read that fails after up -d is a failed checked update: rolled back", async () => {
      // Fails on: the after-up image check in composeStep (compose-local.ts): an unread answer was a FAILED part with nothing kept and no rollback.
      const { res } = await step(fake({ checks: oldOnly, afterUp: "fail" }), http());
      expect(res?.checks).toEqual([{ service: "web", was: OLD, pulled: NEW, check: "failed: after up -d, service web could not be read", rollback: "passed" }]);
      expect(res?.parts).toEqual([`flag: ROLLED BACK service web, check failed: after up -d, service web could not be read, runs ${OLD} again, pulled ${NEW}`]);
    });
    test("a container read that times out after up -d, rollback off: kept as failed, on the old image as nothing was read", async () => {
      // Fails on: the after-up image check in composeStep (compose-local.ts): nothing was kept, so the next run read up to date.
      const store = memStore();
      const { res } = await step(fake({ checks: oldOnly, afterUp: "timeout" }), http({ rollback: false }), { store });
      expect(res?.failed).toEqual(["web"]);
      expect(store.data.web).toEqual(kept(OLD, { check: "failed: after up -d, docker compose ps timed out" }));
    });
    test("a kept failure whose read failed names the old image beside the pulled one; a third image running clears it and the service is a normal service again", async () => {
      // Fails on: the `!onKept` clear in composeStep (compose-local.ts): keep the entry for a third image and the dry run reports "still runs ... which failed its check" for an image that never failed.
      const store = memStore();
      await step(fake({ checks: oldOnly, afterUp: "timeout" }), http({ rollback: false }), { store });
      expect(store.data.web).toMatchObject({ was: OLD, pulled: NEW, image: OLD });
      const { res } = await step(fake({ running: { web: [OTHER], db: [OLD] }, checks: oldOnly }), http({ rollback: false }), { store, dryRun: true });
      expect(res?.failed).toEqual([]);
      expect(res?.parts).toEqual(["dry run: would pull service web"]);
    });
    test("a dry run reports a kept failure still on its failed image as FAILED, not as a note", async () => {
      // Fails on: the dry-run branch of the kept-failure re-check in composeStep (compose-local.ts): it was a note, so the dry run of a failed service looked fine.
      const store = memStore({ web: kept(NEW) });
      const { res } = await step(fake({ running: { web: [NEW], db: [OLD] }, checks: oldOnly }), http({ rollback: false }), { store, dryRun: true });
      expect(res?.failed).toEqual(["web"]);
      expect(res?.parts).toEqual([`FAILED: service web still runs ${NEW}, which failed its check (dry run: not checked again)`]);
      expect(store.data.web).toEqual(kept(NEW));
    });
    test("an inspect that answers rc 0 with no image id says so, not 'a container runs , not ...'", async () => {
      // Fails on: the empty-id test in probe's floor (compose-local.ts): the reason read "a container runs , not <image>".
      const f = fake({ checks: () => ({ rc: 0, out: "200" }), emptyInspect: true });
      const { res } = await step(f, http({ rollback: false }));
      expect(res?.checks?.[0]?.check).toContain("inspect returned no image id");
      expect(res?.checks?.[0]?.check).not.toContain("a container runs ,");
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
    test("an up -d that fails after it started the new image is a failed checked update: rolled back", async () => {
      // Fails on: the failed up -d branch in composeStep (compose-local.ts): FAILED with nothing kept and no rollback.
      const f = fake({ checks: oldOnly, up: 1, upRecreates: true });
      const { res } = await step(f, http());
      expect(res?.checks).toEqual([{ service: "web", was: OLD, pulled: NEW, check: "failed: up -d rc 1", rollback: "passed" }]);
      expect(f.calls).toContain(`docker tag ${OLD} ${A}`);
      const store = memStore();
      await step(fake({ checks: oldOnly, upTimeout: true, upRecreates: true }), http({ rollback: false }), { store });
      expect(store.data.web).toEqual(kept(NEW, { check: "failed: up -d timed out" }));
    });
    test("replicas on mixed images after up -d: a failed checked update, kept on the old image (no one image runs)", async () => {
      // Fails on: the after-up image check in composeStep (compose-local.ts): FAILED with nothing kept, then HELD at rc 0.
      const store = memStore();
      const f = fake({ running: { web: [OLD, OLD], db: [OLD] }, stale: 1, checks: oldOnly });
      const { res } = await step(f, http({ rollback: false }), { store });
      expect(res?.failed).toEqual(["web"]);
      expect(store.data.web).toEqual(kept(OLD, { replicas: 2, check: `failed: after up -d, runs ${NEW}, ${OLD}` }));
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
    test("curl gets the time left in fractional seconds", async () => {
      // Fails on: --max-time in probe (compose-local.ts): it floored 1.9 s to 1.
      const f = fake({ checks: () => ({ rc: 0, out: "200" }) });
      await step(f, http({ timeoutMs: 1900 }));
      expect(f.calls.find((c) => c.startsWith("curl "))).toContain("--max-time 1.9 ");
    });
  });
  describe("post-update check: review round 4", () => {
    const HEALTH = "http://localhost:8080/health";
    const http = (o: { rollback?: boolean } = {}): Record<string, ServiceConfig> => ({
      web: { policy: "auto", check: { kind: "http", url: HEALTH, status: 200, timeoutMs: 2000 }, rollback: o.rollback ?? true },
    });
    const oldOnly = (_l: string, runs: string | undefined) => ({ rc: 0, out: runs === OLD ? "200" : "503" });
    const kept = (image: string, o: Partial<FailedCheck> = {}): FailedCheck => ({ was: OLD, pulled: NEW, image, replicas: 1, check: "failed: http status 503", ...o });
    test("a rollback up -d that starts the old image and then fails keeps what runs, and the next run checks it again", async () => {
      // Fails on: fail() in composeStep (compose-local.ts): it kept the pulled image without reading what runs, so the next run cleared it.
      const store = memStore();
      await step(fake({ checks: oldOnly, rollbackUp: 1, rollbackUpStarts: true }), http(), { store });
      expect(store.data.web?.image).toBe(OLD);
      const { res } = await step(fake({ running: { web: [OLD], db: [OLD] }, checks: () => ({ rc: 0, out: "503" }) }), http(), { store });
      expect(res?.parts[0]).toBe(`FAILED: service web still runs ${OLD}, which failed its check: http status 503`);
    });
    test("a failed rollback whose image read fails keeps the image the service ran before, so either image is checked again", async () => {
      // Fails on: the post-rollback read in composeStep (compose-local.ts): an unread answer kept the pulled image.
      const store = memStore();
      await step(fake({ checks: oldOnly, afterRollbackUp: true }), http(), { store });
      expect(store.data.web).toEqual(kept(OLD));
    });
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
    test("healthy: a stopped one-off container (compose run) is not a replica", async () => {
      // Fails on: the one-off label test in probe's healthy branch (compose-local.ts): a finished one-off failed the check.
      const f = fake({ oneoffs: 1, checks: (_l, _r, cid) => ({ rc: 0, out: cid.startsWith("f") ? "exited none True" : "running healthy" }) });
      const { res } = await step(f, { web: { policy: "auto", check: { kind: "healthy", timeoutMs: 2000 }, rollback: false } });
      expect(res?.checks?.[0]?.check).toBe("passed");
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
    test("rollback off, an up -d that fails before replacing the container: the old image is kept, and the next run checks it", async () => {
      // Fails on: the rollback-off keep in composeStep (compose-local.ts): it recorded the pulled image, so the next run cleared it.
      const store = memStore();
      const { res } = await step(fake({ checks: oldOnly, up: 1 }), http({ rollback: false }), { store });
      expect(store.data.web).toEqual(kept(OLD, { check: "failed: up -d rc 1" }));
      expect(res?.parts).toEqual([`FAILED: service web check failed: up -d rc 1, runs ${OLD}, was ${OLD}, rollback off`]);
      const r2 = await step(fake({ checks: () => ({ rc: 0, out: "503" }) }), http({ rollback: false }), { store });
      expect(r2.res?.parts[0]).toBe(`FAILED: service web still runs ${OLD}, which failed its check: http status 503`);
    });
    test("rollback off, an up -d that starts another image: that image is kept and named", async () => {
      // Fails on: the rollback-off keep in composeStep (compose-local.ts): it named and kept the pulled image; and the rollback-off message (the `why.startsWith("after up -d, runs ")` test), which said the image twice.
      const store = memStore();
      const { res } = await step(fake({ checks: oldOnly, upRuns: OTHER }), http({ rollback: false }), { store });
      expect(store.data.web).toEqual(kept(OTHER, { check: `failed: after up -d, runs ${OTHER}` }));
      expect(res?.parts).toEqual([`FAILED: service web check failed: after up -d, runs ${OTHER}, was ${OLD}, rollback off`]);
    });
    test("the replica floor is read again after a passing probe: a replica that exits during it fails the check", async () => {
      // Fails on: the floor after the probe in probe (compose-local.ts): one survivor's 200 passed.
      const f = fake({ running: { web: [OLD, OLD], db: [OLD] }, probeExits: 1, checks: () => ({ rc: 0, out: "200" }) });
      const { res } = await step(f, http({ rollback: false }));
      expect(res?.checks?.[0]?.check).toBe("failed: 1 of 2 containers");
    });
    test("the replicas' images are read again after a passing probe: a replica replaced by another image during it fails the check", async () => {
      // Fails on: the image read after the probe in probe's floor (compose-local.ts): a replica on another image passed on its count alone.
      const f = fake({ running: { web: [OLD, OLD], db: [OLD] }, probeSwaps: OTHER, checks: () => ({ rc: 0, out: "200" }) });
      const { res } = await step(f, http({ rollback: false }));
      expect(res?.checks?.[0]?.check).toBe(`failed: a container runs ${OTHER}, not ${NEW}`);
    });
    test("an image read that fails after a passing probe fails the check", async () => {
      // Fails on: the read error branch of the image read in probe's floor (compose-local.ts): an unread image passed.
      const f = fake({ checks: () => ({ rc: 0, out: "200" }) });
      let afterProbe = false;
      const x: typeof f.x = async (argv, eo) => {
        const line = argv.join(" ");
        if (line.startsWith("curl ")) afterProbe = true;
        else if (afterProbe && line.startsWith("docker inspect --format {{.Image}}")) return { rc: 1, out: "", err: "no such container" };
        return f.x(argv, eo);
      };
      const rv = reviewer("APPROVE\nno attack indicators found");
      const res = await composeStep({ composeDir: DIR, services: http({ rollback: false }) }, x, rv.r, { dryRun: false, now: NOW, sleep: async (ms) => void (f.time.t += ms), clock: () => f.time.t, failedChecks: memStore() });
      expect(res?.checks?.[0]?.check).toBe("failed: container images could not be read");
    });
    test("an exec probe gets what is left of the check's timeout, not a fixed 10 s", async () => {
      // Fails on: the exec probe's limit in probe (compose-local.ts): left() capped it at PROBE_TIMEOUT_MS.
      const f = fake({ checks: () => ({ rc: 0, out: "" }) });
      await step(f, { web: { policy: "auto", check: { kind: "exec", argv: ["/bin/app", "selftest"], timeoutMs: 60_000 }, rollback: false } });
      const i = f.calls.indexOf("docker compose exec -T web /bin/app selftest");
      expect(f.tms[i]).toBe(60_000);
    });
    test("healthy: an unhealthy replica ends the check even while another is not running", async () => {
      // Fails on: the unhealthy test in probe's healthy branch (compose-local.ts): the not-running return came first and was retried.
      const f = fake({ running: { web: [OLD, OLD], db: [OLD] }, checks: (_l, _r, cid) => ({ rc: 0, out: cid === "100000000000" ? "running unhealthy " : "restarting starting " }) });
      const { res } = await step(f, { web: { policy: "auto", check: { kind: "healthy", timeoutMs: 2000 }, rollback: false } });
      expect(res?.checks?.[0]?.check).toBe("failed: unhealthy");
    });
    test("a rollback up -d that starts another image and then fails keeps that image: the pulled one, or a third", async () => {
      // Fails on: the read in fail() in composeStep (compose-local.ts): without it the old image (the fallback) was kept.
      for (const runs of [NEW, OTHER]) {
        const store = memStore();
        await step(fake({ checks: oldOnly, rollbackUp: 1, rollbackUpStarts: true, rollbackRuns: runs }), http(), { store });
        expect(store.data.web?.image).toBe(runs);
      }
    });
  });
  test("no compose, or a read that times out: one flagged skip, nothing changed", async () => {
    expect((await step(fake({ compose: 1 }), { web: { policy: "auto" } })).res?.parts).toEqual(["flag: compose services not checked, no compose"]);
    const f = fake({ timeout: "docker compose ps" });
    expect((await step(f, { web: { policy: "auto" } })).res?.parts).toEqual(["flag: compose services not checked, docker compose ps timed out"]);
    expect(changes(f.calls)).toEqual([]);
  });
});
