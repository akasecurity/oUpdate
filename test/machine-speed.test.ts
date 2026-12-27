import { describe, expect, test } from "bun:test";
import { cpuNow, growthOn, linearLimit, ROW_TIMEOUT_MS } from "./machine-speed.ts";

/** Spins until this process has used `ms` more CPU, the clock growthOn judges by. */
const spin = (ms: number): void => {
  const until = cpuNow() + ms;
  while (cpuNow() < until);
};

describe("growthOn with no confirm given", () => {
  // Fails on: the default of `confirm` in growthOn (machine-speed.ts): with none, one bad measurement is the answer.
  test("a stall that lasts one measurement of a linear read does not put it over linearLimit(4)", () => {
    let larges = 0;
    const g = growthOn((n: number) => spin(n === 4 && larges++ < 2 ? 200 : n * 10), 1, 4, { rounds: 2 });
    expect(g).toBeLessThan(linearLimit(4));
  }, ROW_TIMEOUT_MS);
  // Fails on: a re-measure that keeps anything but the least of real measurements (or a cap on the ratio): a quadratic read stays over in each of them.
  test("a quadratic read stays over linearLimit(4)", () => {
    const g = growthOn((n: number) => spin(n * n * 10), 1, 4, { rounds: 2 });
    expect(g).toBeGreaterThan(linearLimit(4));
  }, ROW_TIMEOUT_MS);
});
