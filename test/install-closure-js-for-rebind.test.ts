import { expect, test } from "bun:test";
import { classifyJs } from "../src/install-closure.ts";
import { scaled } from "./machine-speed.ts";

const L = `"EVIL.JS".toLowerCase()`;

// A name that a for-of or for-in head assigns without declaring it (`for (n of [x]);`) takes a value the earlier literal does not tell,
// so a load that ends in that name can name any file in the package.
const held: [string, string][] = [
  ["for-of rebinds a name set to a literal", `let n = "x"; for (n of [${L}]); require(__dirname + "/lib/" + n);`],
  ["for-in rebinds a name set to a literal", `let n = "x"; for (n in {a:1}); require(__dirname + "/lib/" + n);`],
  ["for await rebinds a name", `let n = "x"; async function f() { for await (n of [${L}]); require(__dirname + "/lib/" + n); }`],
  ["a parenthesized for-of target", `let n = "x"; for ((n) of [${L}]); require(__dirname + "/lib/" + n);`],
  ["a parenthesized for-in target", `let n = "x"; for ((n) in {a:1}); require(__dirname + "/lib/" + n);`],
];
for (const [name, src] of held) {
  test(`held: ${name}`, () => {
    expect(classifyJs("scripts/x.js", src).all).toBe(true);
  });
}

// Quiet: a loop with its own declaration leaves a load of an unrelated literal-bound name alone.
const quiet: [string, string][] = [
  ["a declared loop name and a load of another name", `let n = "x.js"; for (const k of [1, 2]) console.log(k); require(__dirname + "/lib/" + n);`],
  ["a for-of that rebinds a different name", `let n = "x.js"; let k; for (k of [1, 2]); require(__dirname + "/lib/" + n);`],
];
for (const [name, src] of quiet) {
  test(`quiet: ${name}`, () => {
    expect(classifyJs("scripts/x.js", src).all).toBe(false);
  });
}

// A for head with a long run of blanks before a semicolon is read in linear time: the blanks between the parentheses are each read by one pattern, not split every way
// between two. And a long identifier before a colon in an assigned value is read once, not once per suffix. Each at 80 kB, under half a second.
for (const [name, make] of [
  ["a for head with 80 kB of blanks before a semicolon", () => "for (" + " ".repeat(80_000) + "; ; ) {}\nvar n = 1;"],
  ["a member value that is an 80 kB identifier followed by a colon", () => "x.y = " + "a".repeat(80_000) + ": 1;\n"],
  ["an export that is an 80 kB identifier followed by a colon", () => "module.exports = " + "a".repeat(80_000) + ": 1;\n"],
] as const) {
  test(`${name} is scanned in under half a second`, () => {
    const t0 = performance.now();
    classifyJs("scripts/x.js", make());
    expect(performance.now() - t0).toBeLessThan(scaled(500));
  }, 60_000);
}
