import { expect, test } from "bun:test";
import { bothInTurns } from "./index-read-timing-probe.ts";
import { spawnBounded } from "./spawn-bounded.ts";
import { ROW_TIMEOUT_MS } from "./machine-speed.ts";

test("a child that outlives its timeout is a thrown error, not a result", () => {
  const t0 = performance.now();
  expect(() => spawnBounded(["sh", "-c", "sleep 30"], { timeoutMs: 300 })).toThrow(/timed out after 300 ms/);
  expect(performance.now() - t0).toBeLessThan(10_000);
}, ROW_TIMEOUT_MS);
test("a child that ends in time returns its output and code", () => {
  const r = spawnBounded(["sh", "-c", "printf ok; exit 3"], { timeoutMs: 10_000, stdout: "pipe", stderr: "pipe" });
  expect([r.exitCode, r.stdout.toString()]).toEqual([3, "ok"]);
});

// A sized shape reads its source in turns for both the key read and the stat read: one budget covers the two, so a slow shape costs at most that budget
// (plus the turn in flight) and not twice it. With no budget left each read still takes its minimum turns, and the best of them is compared.
test("one budget covers both reads of a shape: an exhausted budget leaves the minimum turns for each", () => {
  const { turns } = bothInTurns("x[0]", 'a["b"+c];'.repeat(20_000), 0);
  expect(turns).toEqual({ key: 5, stat: 5 });
});
