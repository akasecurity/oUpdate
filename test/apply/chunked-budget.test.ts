// A review time budget per update: a reviewer upstream that stalls (headers sent, then no more bytes) must cost at most the
// budget, not the reviewer's own per-base deadline (15 min a base by default), and the update holds.
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { commandReviewer } from "../../src/adapters/reviewer/command.ts";
import { openaiReviewer } from "../../src/adapters/reviewer/openai.ts";
import { ReviewerError } from "../../src/review.ts";
import { chunkedReview } from "../../src/apply/chunked.ts";
import { reviewChunk } from "../../src/apply/verdict.ts";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { genFile } from "./helpers.ts";

const servers: ReturnType<typeof Bun.serve>[] = [];
const spies: { mockRestore(): void }[] = [];
afterEach(() => spies.splice(0).forEach((s) => s.mockRestore()));

// The wall clock steps back an hour (an NTP correction, a manual set) from the moment this is called.
function wallClockStepsBack(): void {
  const real = Date.now.bind(Date);
  spies.push(spyOn(Date, "now").mockImplementation(() => real() - 3_600_000));
}
const roots: string[] = [];
afterAll(() => {
  servers.forEach((s) => s.stop(true));
  roots.forEach((d) => rmSync(d, { recursive: true, force: true }));
});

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

  test("a cap that fires while a 503's body is canceled ends the base, not after the retry backoff", async () => {
    // Fails on: the `signal.aborted` check before the retry wait in openaiReviewer's review (openai.ts): the abort
    // listener comes after the abort, so the whole 5 s backoff is waited out.
    const body = () => new ReadableStream({ cancel: () => Bun.sleep(300) });
    const fetches = spyOn(globalThis, "fetch").mockImplementation((async () => new Response(body(), { status: 503 })) as unknown as typeof fetch);
    spies.push(fetches);
    const r = openaiReviewer({ name: "router", baseUrls: ["http://127.0.0.1:9/"], model: "m", retryDelaysMs: [5000] });
    const t0 = performance.now();
    const e = await r.review("p", { timeoutMs: 100 }).then(() => undefined, (x: unknown) => x);
    const took = performance.now() - t0;
    expect(fetches).toHaveBeenCalledTimes(1);
    expect((e as ReviewerError).capped).toBe(true);
    expect(took).toBeLessThan(2000);
  }, 10000);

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

describe("commandReviewer caller's cap", () => {
  test("a setup that uses up the cap never starts the command", async () => {
    // Fails on: the time left read after reviewDir()/empty() in commandReviewer's review (command.ts): read before the
    // synchronous setup, the command spawned with the stale allowance.
    const root = mkdtempSync(join(tmpdir(), "oup-cap-setup-"));
    roots.push(root);
    const marker = join(root, "started");
    const r = commandReviewer({ name: "marker", argv: ["/bin/sh", "-c", `: > '${marker}'; echo APPROVE`], workRoot: root });
    expect(await r.review("p")).toContain("APPROVE");
    rmSync(marker);
    // The review dir now exists: leave a file in it, and let the monotonic clock jump past the cap the moment the setup has emptied it. A setup
    // that "takes long" by its real speed raced the cap (6000 files emptied in under 50 ms on a fast disk: the command was spawned).
    const dir = join(root, readdirSync(root).find((d) => d.startsWith("oupdate-review-"))!);
    const left = join(dir, "left-over");
    writeFileSync(left, "");
    const realNow = performance.now.bind(performance);
    spies.push(spyOn(performance, "now").mockImplementation(() => realNow() + (existsSync(left) ? 0 : 60_000)));
    const e = await r.review("p", { timeoutMs: 50 }).then(() => undefined, (x: unknown) => x);
    expect((e as ReviewerError).capped).toBe(true);
    await Bun.sleep(1000);
    expect(existsSync(marker)).toBe(false);
  }, 20000);
});

describe("commandReviewer kills what the cap cuts off", () => {
  test("a command still running when the caller's cap ends is killed, and the call is the capped error", async () => {
    // Fails on: `timeoutMs: capped ? left : own` in commandReviewer's review (command.ts): with the reviewer's own 600 s limit passed instead, the command ran on past the caller's cap.
    const root = mkdtempSync(join(tmpdir(), "oup-cap-kill-"));
    roots.push(root);
    const pidFile = join(root, "pid");
    const r = commandReviewer({ name: "slow", argv: ["/bin/sh", "-c", `echo $$ > '${pidFile}'; exec sleep 30`], workRoot: root });
    const t0 = performance.now();
    const e = await r.review("p", { timeoutMs: 600 }).then(() => undefined, (x: unknown) => x);
    const took = performance.now() - t0;
    expect((e as ReviewerError).capped).toBe(true);
    expect(took).toBeLessThan(5000);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(pid).toBeGreaterThan(1);
    let alive = true;
    for (let i = 0; i < 40 && alive; i++) {
      try { process.kill(pid, 0); await Bun.sleep(50); } catch { alive = false; }
    }
    expect(alive).toBe(false);
  }, 20000);
});

describe("commandReviewer with no time left on arrival", () => {
  test("a cap already spent when the turn starts touches no review folder and spawns nothing", async () => {
    // Fails on: the `deadline - performance.now() <= 0` refusal at the top of commandReviewer's turn (command.ts): without it the review folder is made and emptied (a
    // setup and a spawn path run) for a call that has no time at all; the check after the setup then alone refused it.
    const root = mkdtempSync(join(tmpdir(), "oup-cap-arrive-"));
    roots.push(root);
    const marker = join(root, "started");
    const r = commandReviewer({ name: "marker", argv: ["/bin/sh", "-c", `: > '${marker}'; echo APPROVE`], workRoot: root });
    for (const timeoutMs of [0, -5]) {
      const e = await r.review("p", { timeoutMs }).then(() => undefined, (x: unknown) => x);
      expect((e as ReviewerError).capped, String(timeoutMs)).toBe(true);
    }
    expect(readdirSync(root)).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("reviewChunk under a budget", () => {
  test("a chunk with no time left makes no call and counts none", async () => {
    // Fails on: the no-time-left return in reviewChunk (verdict.ts): it counted the call it skipped.
    let made = 0;
    const r = { name: "count", review: async () => (made++, "APPROVE") };
    const v = await reviewChunk(r, "p", { ground: () => "GROUNDED", left: () => 0 });
    expect(made).toBe(0);
    expect(v.calls).toBe(0);
    expect(v.spent).toBe(true);
  });
  test("a capped reviewer error with time still left holds on the budget", async () => {
    // Guards the `capped ||` in reviewChunk's spent (verdict.ts): the clock alone says time is left.
    const r = { name: "capped", review: async () => { throw new ReviewerError("x", true, true); } };
    const res = await chunkedReview(r, {
      title: "Type B review", label: "pkgx", upgrade: "1.0 → 1.1", head: "HEAD", tail: "TAIL",
      diff: genFile("a.py", 20), host: "fixture", notify: () => {}, budgetMs: 5000,
    });
    expect(res.reason).toBe("review time budget (5000 ms) spent: manual review");
    expect(res.spent).toBe(true);
  });
  test("a real outage with time left is \"reviewer unavailable\", not the budget", async () => {
    // Guards `left !== undefined &&` in reviewChunk's spent and the clock check beside it.
    const r = { name: "down", review: async () => { throw new Error("down"); } };
    const res = await chunkedReview(r, {
      title: "Type B review", label: "pkgx", upgrade: "1.0 → 1.1", head: "HEAD", tail: "TAIL",
      diff: genFile("a.py", 20), host: "fixture", notify: () => {}, budgetMs: 5000,
    });
    expect(res.reason).toBe("[no review output: reviewer unavailable]");
    expect(res.spent).toBeUndefined();
  });
});

describe("chunkedReview budgetMs", () => {
  test("an empty answer and then a late empty one is out of time, not an empty review (OUP-794)", async () => {
    let n = 0;
    const r = { name: "t", review: async () => (++n === 1 ? "" : (await Bun.sleep(300), "")) };
    const res = await chunkedReview(r, {
      title: "Type B review", label: "pkgx", upgrade: "1.0 → 1.1", head: "HEAD", tail: "TAIL",
      diff: genFile("a.py", 20), host: "fixture", notify: () => {}, budgetMs: 100,
    });
    expect(n).toBe(2);
    expect(res.spent).toBe(true);
    expect(res.noVerdict).toBe(true);
    expect(res.reason).toBe("review time budget (100 ms) spent: manual review");
  }, 8000);
  test("a re-review that comes too late leaves the first answer's FLAG, and it is a verdict (OUP-786)", async () => {
    let n = 0;
    let left = 100;
    const r = { name: "t", review: async () => (++n === 1 ? "APPROVE\nnothing to flag" : ((left = 0), "APPROVE")) };
    const v = await reviewChunk(r, "P", { ground: () => "GROUNDED", left: () => left });
    expect(v).toMatchObject({ verdict: "FLAG", reason: "APPROVE (contradictory APPROVE)", calls: 2 });
    n = 0;
    left = 100;
    const cut = await reviewChunk({ name: "t", review: async () => (++n === 1 ? ((left = 0), "I cannot tell.") : "APPROVE") }, "P", { ground: () => "NOQUOTE", left: () => left });
    expect(cut).toMatchObject({ verdict: "FLAG", reason: "I cannot tell.", calls: 1 });
  });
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
    expect(res.noVerdict).toBe(true);
    expect(res.log).toContain("APPROVE came in after the review time budget ran out: held");
  }, 8000);

  test("a contradictory APPROVE on the re-ask that comes back after the budget ran out is the FLAG with its reason, not a budget stop", async () => {
    // Fails on: the `!(v.contradictory && !retry)` term of the late-APPROVE check in reviewChunk (verdict.ts): the final attempt's contradictory APPROVE returned UNAVAILABLE before the FLAG branch and its reason was lost.
    let n = 0;
    const r = { name: "late", review: async () => (n++, n === 2 && (await Bun.sleep(300)), "APPROVE\nbut do not install this") };
    const res = await chunkedReview(r, {
      title: "Type B review", label: "pkgx", upgrade: "1.0 → 1.1", head: "HEAD", tail: "TAIL",
      diff: genFile("a.py", 20), host: "fixture", notify: () => {}, budgetMs: 150,
    });
    expect(n).toBe(2);
    expect(res.approved).toBe(false);
    expect(res.reason).toBe("APPROVE (contradictory APPROVE)");
    expect(res.log).not.toContain("APPROVE came in after the review time budget ran out: held");
  }, 8000);

  test("a clean APPROVE on the re-ask that comes back after the budget ran out holds with the first answer's FLAG, a verdict (OUP-786)", async () => {
    // Fails on: the `!retry` term of the late-APPROVE check in reviewChunk (verdict.ts) flipped to skip every re-ask's check (`v.contradictory || !retry`): the late clean APPROVE on the second call landed.
    let n = 0;
    const r = { name: "late", review: async () => (n++, n === 2 && (await Bun.sleep(300)), n === 1 ? "APPROVE\nbut do not install this" : "APPROVE\nno attack indicators found") };
    const res = await chunkedReview(r, {
      title: "Type B review", label: "pkgx", upgrade: "1.0 → 1.1", head: "HEAD", tail: "TAIL",
      diff: genFile("a.py", 20), host: "fixture", notify: () => {}, budgetMs: 150,
    });
    expect(n).toBe(2);
    expect(res.approved).toBe(false);
    expect(res.reason).toBe("APPROVE (contradictory APPROVE)");
    expect(res.noVerdict).toBeUndefined();
    expect(res.log).toContain("APPROVE came in after the review time budget ran out: held");
  }, 8000);
  test("a contradictory APPROVE on the first call that comes back after the budget ran out is its FLAG, with no re-ask (OUP-786)", async () => {
    // Fails on: the `retry` term of the late-APPROVE check in reviewChunk (verdict.ts): the late first answer was taken for a re-ask's FLAG, or asked again with no time left.
    let n = 0;
    const r = { name: "late", review: async () => (n++, await Bun.sleep(300), "APPROVE\nbut do not install this") };
    const res = await chunkedReview(r, {
      title: "Type B review", label: "pkgx", upgrade: "1.0 → 1.1", head: "HEAD", tail: "TAIL",
      diff: genFile("a.py", 20), host: "fixture", notify: () => {}, budgetMs: 100,
    });
    expect(n).toBe(1);
    expect(res.approved).toBe(false);
    expect(res.reason).toBe("APPROVE (contradictory APPROVE)");
    expect(res.noVerdict).toBeUndefined();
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
    const t0 = performance.now();
    const res = await chunkedReview(r, {
      title: "Type B review", label: "pkgx", upgrade: "1.0 → 1.1", head: "HEAD", tail: "TAIL",
      diff: genFile("a.py", 200), host: "fixture", notify: () => {}, budgetMs: 400,
    });
    const took = performance.now() - t0;
    expect(res.approved).toBe(false);
    expect(res.reason).toBe("review time budget (400 ms) spent: manual review");
    // A monotonic clock, with 2 ms for a timer that fires a fraction early.
    expect(took).toBeGreaterThanOrEqual(398);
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
