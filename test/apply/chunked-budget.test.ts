// A review time budget per update: a reviewer upstream that stalls (headers sent, then no more bytes) must cost at most the
// budget, not the reviewer's own per-base deadline (15 min a base by default), and the update holds.
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { commandReviewer } from "../../src/adapters/reviewer/command.ts";
import { openaiReviewer } from "../../src/adapters/reviewer/openai.ts";
import { ReviewerError } from "../../src/review.ts";
import { chunkedReview } from "../../src/apply/chunked.ts";
import { genFile } from "./helpers.ts";

const servers: ReturnType<typeof Bun.serve>[] = [];
const spies: { mockRestore(): void }[] = [];
afterEach(() => spies.splice(0).forEach((s) => s.mockRestore()));

// The wall clock steps back an hour (an NTP correction, a manual set) from the moment this is called.
function wallClockStepsBack(): void {
  const real = Date.now.bind(Date);
  spies.push(spyOn(Date, "now").mockImplementation(() => real() - 3_600_000));
}
afterAll(() => servers.forEach((s) => s.stop(true)));

// Answers 200 with the start of a JSON body, then never sends another byte.
function stalled(): string {
  const s = Bun.serve({
    port: 0,
    fetch: () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"choices":[')) }), { headers: { "content-type": "application/json" } }),
  });
  servers.push(s);
  return `http://127.0.0.1:${s.port}`;
}

describe("openaiReviewer caller's cap", () => {
  test("a cap that fires during the lookup ends the base with no request, even while the clock shows time left", async () => {
    // Fails on: the `safe === "spent"` clause after the lookup in openaiReviewer's review (openai.ts): the re-read time
    // left is not spent on this clock, so without the clause the request would go out.
    const fetches = spyOn(globalThis, "fetch");
    spies.push(fetches);
    const lookup = async () => (await Bun.sleep(3000), [{ address: "127.0.0.1" }]);
    const r = openaiReviewer({ name: "router", baseUrls: ["http://slow-lookup.localhost:9/"], model: "m", headers: { "x-team": "t" }, retryDelaysMs: [] }, { lookup, now: () => 0 });
    const e = await r.review("p", { timeoutMs: 200 }).then(() => undefined, (x: unknown) => x);
    expect(fetches).toHaveBeenCalledTimes(0);
    expect((e as ReviewerError).capped).toBe(true);
    expect((e as ReviewerError).message).toContain("skipped, the call's time is spent");
  }, 8000);

  test("a name lookup that outlasts the cap ends the call at the cap, capped", async () => {
    // Fails on: the lookup in openaiReviewer's review (openai.ts) awaited with no cap, and left read before it.
    // A plain-http .localhost base with headers is looked up first; this lookup takes 3 s, then says loopback.
    let looked = 0;
    const lookup = async () => (looked++, await Bun.sleep(3000), [{ address: "127.0.0.1" }]);
    const r = openaiReviewer({ name: "router", baseUrls: ["http://slow-lookup.localhost:9/"], model: "m", headers: { "x-team": "t" }, retryDelaysMs: [] }, { lookup });
    const t0 = Date.now();
    const e = await r.review("p", { timeoutMs: 200 }).then(() => undefined, (x: unknown) => x);
    const took = Date.now() - t0;
    expect(looked).toBe(1);
    expect(e).toBeInstanceOf(ReviewerError);
    expect((e as ReviewerError).capped).toBe(true);
    expect((e as ReviewerError).message).toContain("skipped, the call's time is spent");
    expect(took).toBeLessThan(1500);
  }, 8000);
});

describe("chunkedReview budgetMs", () => {
  test("an APPROVE that comes back after the budget ran out holds on the budget", async () => {
    // Fails on: the late-APPROVE check in reviewChunk (verdict.ts): without it the late APPROVE lands.
    // A reviewer that overruns the timeout it is given (an adapter that starts its timer late).
    const r = { name: "late", review: async () => (await Bun.sleep(300), "APPROVE\nno attack indicators found") };
    const res = await chunkedReview(r, {
      title: "Type B review", label: "pkgx", upgrade: "1.0 → 1.1", head: "HEAD", tail: "TAIL",
      diff: genFile("a.py", 20), host: "fixture", notify: () => {}, budgetMs: 100,
    });
    expect(res.approved).toBe(false);
    expect(res.reason).toBe("review time budget (100 ms) spent: manual review");
    expect(res.log).toContain("APPROVE came in after the review time budget ran out: held");
  }, 8000);

  test("a wall clock that steps back during a call does not stretch the budget: the late APPROVE holds", async () => {
    // Fails on: the deadline in chunkedReview (chunked.ts) measured on Date.now: the step back reads as an hour left.
    const r = { name: "late", review: async () => (wallClockStepsBack(), await Bun.sleep(300), "APPROVE\nno attack indicators found") };
    const res = await chunkedReview(r, {
      title: "Type B review", label: "pkgx", upgrade: "1.0 → 1.1", head: "HEAD", tail: "TAIL",
      diff: genFile("a.py", 20), host: "fixture", notify: () => {}, budgetMs: 100,
    });
    expect(res.approved).toBe(false);
    expect(res.reason).toBe("review time budget (100 ms) spent: manual review");
  }, 8000);

  test("an APPROVE inside the budget still lands", async () => {
    const r = { name: "quick", review: async () => "APPROVE\nno attack indicators found" };
    const res = await chunkedReview(r, {
      title: "Type B review", label: "pkgx", upgrade: "1.0 → 1.1", head: "HEAD", tail: "TAIL",
      diff: genFile("a.py", 20), host: "fixture", notify: () => {}, budgetMs: 5000,
    });
    expect(res.approved).toBe(true);
  });

  test("a stream that stops after the headers ends at the budget and holds", async () => {
    const r = openaiReviewer({ name: "router", baseUrls: [stalled()], model: "m" });
    const t0 = Date.now();
    const res = await chunkedReview(r, {
      title: "Type B review", label: "pkgx", upgrade: "1.0 → 1.1", head: "HEAD", tail: "TAIL",
      diff: genFile("a.py", 200), host: "fixture", notify: () => {}, budgetMs: 400,
    });
    const took = Date.now() - t0;
    expect(res.approved).toBe(false);
    expect(res.reason).toBe("review time budget (400 ms) spent: manual review");
    expect(took).toBeGreaterThanOrEqual(400);
    expect(took).toBeLessThan(3000);
  }, 8000);

  test("a command reviewer that hangs ends at the budget and holds", async () => {
    const r = commandReviewer({ name: "hang", argv: [process.execPath, "-e", "await Bun.sleep(60_000)"] });
    const t0 = Date.now();
    const res = await chunkedReview(r, {
      title: "Type B review", label: "pkgx", upgrade: "1.0 → 1.1", head: "HEAD", tail: "TAIL",
      diff: genFile("a.py", 200), host: "fixture", notify: () => {}, budgetMs: 400,
    });
    const took = Date.now() - t0;
    expect(res.approved).toBe(false);
    expect(res.reason).toBe("review time budget (400 ms) spent: manual review");
    expect(took).toBeLessThan(3000);
  }, 8000);
});
