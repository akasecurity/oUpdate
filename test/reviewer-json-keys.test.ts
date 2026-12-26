import { describe, expect, test } from "bun:test";
import { hasDuplicateKey } from "../src/adapters/reviewer/json-keys.ts";
import { HANG_GUARD_MS, growthOn, linearLimit } from "./machine-speed.ts";

describe("hasDuplicateKey", () => {
  test("a key twice in one object, at any depth, decoded", () => {
    for (const t of ['{"a":1,"a":2}', '{"x":{"a":1,"b":{"c":1},"a":2}}', '[{"a":1},{"b":[{"c":1,"c":2}]}]', '{"choices":[],"\\u0063hoices":[]}', '{ "a" : 1 , "a" : 2 }'])
      expect(hasDuplicateKey(t), t).toBe(true);
  });
  test("the same key in sibling or nested objects, and keys inside string values, are no repeat", () => {
    for (const t of ['{"a":1,"b":{"a":2}}', '[{"a":1},{"a":2}]', '{"a":"\\"a\\":1,{\\"a\\"","b":"a"}', '{"a":["a","a"],"b":1}', '{"s":"}{,","a":1,"t":"]["}', "[]", '"a"', "1", "{}"])
      expect(hasDuplicateKey(t), t).toBe(false);
  });
  // The rows below judge the CPU time of the scan of a text several times as long as another, both built before the first read (growthOn: best of several scans
  // of each, in turns): a linear scan gives about the factor and a quadratic one its square, so linearLimit(factor) lies between. No number of milliseconds is compared,
  // so no Mac's speed or load enters it.
  const growthOfScan = (mk: (n: number) => string, small: number, large: number): number =>
    growthOn((s: string) => expect(hasDuplicateKey(s)).toBe(false), mk(small), mk(large), { rounds: 7, confirm: linearLimit(4) });
  // Fails on: the one pass of hasDuplicateKey over the text, a rescan per key or per level (quadratic: 16x the CPU time for 4x the text).
  test("linear on a large answer", () => {
    const mk = (n: number) =>
      JSON.stringify({ choices: [{ message: { content: "x".repeat(20 * n) } }], keys: Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i])) });
    const g = growthOfScan(mk, 50_000, 200_000);
    expect(g, `${g.toFixed(1)}x the CPU time for 4x the text`).toBeLessThan(linearLimit(4));
  }, HANG_GUARD_MS);
  // A scan that went quadratic (a rescan per key or per level) would take about 64x the CPU time on 8x the input; linear takes about 8x.
  // Fails on: the one pass of hasDuplicateKey over the keys and over the nesting of objects and lists (a rescan per key or per level is quadratic).
  test("stays linear as the input grows 8x: many keys, and deep nesting of objects and lists", () => {
    const shapes: [string, (n: number) => string][] = [
      ["keys", (n) => JSON.stringify(Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, "v"])))],
      ["objects", (n) => '{"a":'.repeat(n) + "1" + "}".repeat(n)],
      ["mixed", (n) => '{"a":['.repeat(n) + "1" + "]}".repeat(n)],
    ];
    for (const [name, make] of shapes) {
      const g = growthOfScan(make, 20_000, 160_000);
      expect(g, `${name}: ${g.toFixed(1)}x the CPU time for 8x the input`).toBeLessThan(linearLimit(8));
    }
  }, HANG_GUARD_MS);
});
