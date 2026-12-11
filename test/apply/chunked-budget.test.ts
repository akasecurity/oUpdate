// A review time budget per update: a reviewer upstream that stalls (headers sent, then no more bytes) must cost at most the
// budget, not the reviewer's own per-base deadline (15 min a base by default), and the update holds.
import { afterAll, describe, expect, test } from "bun:test";
import { commandReviewer } from "../../src/adapters/reviewer/command.ts";
import { openaiReviewer } from "../../src/adapters/reviewer/openai.ts";
import { chunkedReview } from "../../src/apply/chunked.ts";
import { genFile } from "./helpers.ts";

const servers: ReturnType<typeof Bun.serve>[] = [];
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
