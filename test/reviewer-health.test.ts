// The reviewer health check (probeHealth in openai.ts, reviewerHealthLine in apply/reviewer-health.ts): the HTTP edge is a local stub server.
import { afterAll, describe, expect, test } from "bun:test";
import { openaiReviewer, probeHealth } from "../src/adapters/reviewer/openai.ts";
import { reviewerChain, reviewerHealthLine } from "../src/apply/reviewer-health.ts";
import { reviewChunk } from "../src/apply/verdict.ts";
import type { Reviewer } from "../src/review.ts";

const servers: ReturnType<typeof Bun.serve>[] = [];
afterAll(() => servers.forEach((s) => s.stop(true)));
function serve(status: number, body = "") {
  const hits = { n: 0, bodies: [] as unknown[] };
  const s = Bun.serve({
    port: 0,
    async fetch(req) {
      hits.n++;
      hits.bodies.push(await req.json());
      return status === 200 ? Response.json({ choices: [{ message: { content: "ok" } }] }) : new Response(body, { status });
    },
  });
  servers.push(s);
  return { hits, base: `http://127.0.0.1:${s.port}` };
}
const spec = (baseUrls: string[]) => ({ name: "example-router", baseUrls, model: "example-model", retryDelaysMs: [1] });
async function refusedBase() {
  const s = Bun.serve({ port: 0, fetch: () => new Response("") });
  const base = `http://127.0.0.1:${s.port}`;
  s.stop(true);
  return base;
}

describe("probeHealth", () => {
  test("a 200 is healthy: nothing returned, and the request is one token of the configured model", async () => {
    const a = serve(200);
    expect(await probeHealth(spec([a.base]))).toBeUndefined();
    expect(a.hits.n).toBe(1);
    expect(a.hits.bodies[0]).toMatchObject({ model: "example-model", max_tokens: 1 });
  });
  test("a 404 names the model and the status", async () => {
    // Fails on: the status read in probeHealth (openai.ts): a 404 was taken for an answer and the check stayed silent.
    expect(await probeHealth(spec([serve(404, "model not configured").base]))).toEqual({ model: "example-model", status: "404" });
  });
  test("no worker eligible is named by its words, and a 503 with them is not retried", async () => {
    const a = serve(503, '{"error":"no worker eligible for example-model"}');
    expect(await probeHealth(spec([a.base]))).toEqual({ model: "example-model", status: "no worker eligible" });
    expect(a.hits.n).toBe(1);
  });
  test("a plain 503 is retried (a cold-loading model), then reported", async () => {
    const a = serve(503, "loading");
    expect(await probeHealth(spec([a.base]))).toEqual({ model: "example-model", status: "503" });
    expect(a.hits.n).toBe(2);
  });
  test("a 429 is up, only busy: healthy", async () => {
    expect(await probeHealth(spec([serve(429).base]))).toBeUndefined();
  });
  test("every base unreachable is 'unreachable'", async () => {
    expect(await probeHealth(spec([await refusedBase()]))).toEqual({ model: "example-model", status: "unreachable" });
  });
  test("one healthy base is enough; all failing lists each distinct status", async () => {
    expect(await probeHealth(spec([serve(404).base, serve(200).base]))).toBeUndefined();
    expect(await probeHealth(spec([serve(404).base, await refusedBase(), serve(404).base]))).toEqual({ model: "example-model", status: "404, unreachable" });
  });
  test("a key is never sent to plain http on another host: that base is skipped, and said so", async () => {
    // Fails on: the keySafeUrl skip in probeHealth (openai.ts): the key would be sent over plain http to another host.
    process.env.OUP_HEALTH_TEST_KEY = "example-key";
    try {
      expect(await probeHealth({ ...spec(["http://203.0.113.9:1"]), apiKeyEnv: "OUP_HEALTH_TEST_KEY" })).toEqual({ model: "example-model", status: "base skipped" });
    } finally {
      delete process.env.OUP_HEALTH_TEST_KEY;
    }
  });
});

describe("reviewerHealthLine", () => {
  test("the exact line for a 404", async () => {
    const r = openaiReviewer(spec([serve(404).base]));
    expect(await reviewerHealthLine(r)).toBe("model example-model unavailable (404): reviews will hold; fix the reviewer config");
  });
  test("an answering reviewer, and one with no check, give no line", async () => {
    expect(await reviewerHealthLine(openaiReviewer(spec([serve(200).base])))).toBeUndefined();
    expect(await reviewerHealthLine({ name: "cmd", review: async () => "APPROVE" })).toBeUndefined();
  });
  test("a check that throws is a line, not a crash", async () => {
    const r = { name: "example-router", review: async () => "", health: async () => { throw new Error("boom"); } };
    expect(await reviewerHealthLine(r)).toBe("model example-router unavailable (health check failed): reviews will hold; fix the reviewer config");
  });
});

describe("reviewerChain", () => {
  const rv = (name: string, health: Reviewer["health"] | undefined, answer = "APPROVE\nfine"): Reviewer & { asked: number; checks: number } => {
    const r = { name, asked: 0, checks: 0, review: async () => (r.asked++, answer), ...(health ? { health: async () => (r.checks++, health()) } : {}) };
    return r as Reviewer & { asked: number; checks: number };
  };
  const down = (status: string) => async () => ({ model: "m", status });
  const grounded = () => "GROUNDED" as const;

  test("a failing first reviewer falls to the second, and the verdict text names the second", async () => {
    // Fails on: the first-healthy choice in reviewerChain (reviewer-health.ts): every review went to the first reviewer.
    const a = rv("first", down("404"));
    const b = rv("second", async () => undefined, "APPROVE\nno attack indicators");
    const c = reviewerChain([a, b]);
    expect(await c.health!()).toBeUndefined();
    const v = await reviewChunk(c, "P", { ground: grounded });
    expect(v.verdict).toBe("APPROVE");
    expect(v.log[0]).toBe("┌─ review (reviewer second)");
    expect([a.asked, b.asked]).toEqual([0, 1]);
    expect(c.name).toBe("second");
  });
  test("the first healthy reviewer is used and the later ones are not even checked; the check runs once", async () => {
    const a = rv("first", async () => undefined);
    const b = rv("second", async () => undefined);
    const c = reviewerChain([a, b]);
    await c.health!();
    await reviewChunk(c, "P", { ground: grounded });
    await reviewChunk(c, "P", { ground: grounded });
    expect([a.asked, a.checks, b.asked, b.checks]).toEqual([2, 1, 0, 0]);
  });
  test("none healthy: the check says each model and status once, and a review is unavailable (held), asking no one", async () => {
    const a = rv("first", async () => ({ model: "model-a", status: "404" }));
    const b = rv("second", async () => ({ model: "model-b", status: "unreachable" }));
    const c = reviewerChain([a, b]);
    expect(await reviewerHealthLine(c)).toBe("model model-a, model-b unavailable (404, unreachable): reviews will hold; fix the reviewer config");
    const v = await reviewChunk(c, "P", { ground: grounded });
    expect(v.verdict).toBe("UNAVAILABLE");
    expect([a.asked, b.asked]).toEqual([0, 0]);
  });
  test("a down primary with a healthy backup is said: which listed reviewers failed the check and which one answers", async () => {
    // Fails on: reviewerChain (reviewer-health.ts) setting `down` only when every reviewer fails: a retired first reviewer was silent.
    const a = rv("first", async () => ({ model: "model-a", status: "404" }));
    const b = rv("second", async () => undefined);
    const c = reviewerChain([a, b]);
    expect(await reviewerHealthLine(c)).toBe("model model-a failed the check (404): reviewer second answers instead; fix the reviewer config");
    expect((await reviewChunk(c, "P", { ground: grounded })).log[0]).toBe("┌─ review (reviewer second)");
  });
  test("a healthy first reviewer and a healthy list say nothing", async () => {
    const c = reviewerChain([rv("first", async () => undefined), rv("second", async () => undefined)]);
    expect(await reviewerHealthLine(c)).toBeUndefined();
  });
  test("a reviewer with no check (a command) counts as healthy; a check that throws is a failure, not a crash", async () => {
    const cmd = rv("cmd", undefined);
    const bad = rv("bad", async () => { throw new Error("boom"); });
    const c = reviewerChain([bad, cmd]);
    expect(await c.health!()).toBeUndefined();
    expect((await reviewChunk(c, "P", { ground: grounded })).verdict).toBe("APPROVE");
    expect(cmd.asked).toBe(1);
  });
  test("a list of one is that reviewer itself: no suffix in the verdict text", async () => {
    const a = rv("solo", async () => undefined);
    expect(reviewerChain([a])).toBe(a);
    expect((await reviewChunk(a, "P", { ground: grounded })).log[0]).toBe("┌─ review");
  });
});
