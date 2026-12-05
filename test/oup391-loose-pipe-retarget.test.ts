import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";

// A hook line with an unresolved part that also holds a pipe or a redirect does not split: the parent read none of its commands, and the replay of
// the line recorded the files only by their bytes. A main that moves between two byte-unchanged files was released; the same line without the
// pipe was held (oup305-widen-retarget.test.ts).
const enc = (s: string) => new TextEncoder().encode(s);
const pkg = (main: string, hook: string, version = main === "a.js" ? "1.0.0" : "1.0.1", extra: Record<string, string> = {}): FileMap =>
  new Map(
    Object.entries({
      "package.json": JSON.stringify({ name: "p", version, main, scripts: { postinstall: hook } }),
      "x.js": "1\n",
      "a.js": "1\n",
      "b.js": "2\n",
      ...extra,
    }).map(([k, v]) => [k, enc(v)]),
  );
const held = (a: FileMap, b: FileMap) => prepass("npm", a, b).hard.some((s) => s.kind === "install-script");
const moved = (hook: string) => held(pkg("a.js", hook), pkg("b.js", hook));

describe("a main moved between two files beside an unresolved line that holds a pipe or a redirect is held", () => {
  test.each([
    ["a pipe after the unresolved word", "echo $K | cat && node ."],
    ["a pipe on the run", "echo $K && node . | cat"],
    ["a pipe with a file run before the run", "echo $K | cat && node x.js && node ."],
    ["a pipe in a later list", "echo $K | cat; node ."],
    ["a redirect", "echo $K > out && node ."],
    ["an unresolved substitution", "echo $(cat n) | cat && node ."],
  ])("%s", (_what, hook) => {
    expect(moved(hook)).toBe(true);
  });
  // Premise control, not a guard of the fix: the same line without a pipe is held on base.
  test("control: the same line without a pipe", () => {
    expect(moved("echo $K && node .")).toBe(true);
  });
  // Premise control, not a guard of the fix: a pipe line with nothing unresolved is held on base.
  test("control: a pipe line with nothing unresolved", () => {
    expect(moved("echo k | cat && node .")).toBe(true);
  });
  test("control: nothing moved, only the version: released", () => {
    const hook = "echo $K | cat && node .";
    expect(held(pkg("a.js", hook, "1.0.0"), pkg("a.js", hook, "1.0.1"))).toBe(false);
  });
  // Both releases already reach both files through another stage (or another file), so the set of files reached does not change when the main moves.
  test.each([
    ["another stage of the line runs both files", "echo $K | cat && node a.js && node b.js && node .", {}],
    ["a file the line runs requires both files", "echo $K | cat && node x.js && node .", { "x.js": 'require("./a.js");require("./b.js")\n' }],
  ])("both files reached on both sides: %s", (_what, hook, extra) => {
    expect(held(pkg("a.js", hook, undefined, extra), pkg("b.js", hook, undefined, extra))).toBe(true);
  });
  // Only a target is added: the old release's main names no file (nothing is reached by the run), the new one names b.js, which both releases hold unchanged.
  test.each([
    ["the line holds an unresolved part", "echo $K | cat && node ."],
    ["the line holds nothing unresolved", "echo k | cat && node ."],
  ])("only a new target is reached: %s", (_what, hook) => {
    expect(held(pkg("gone.js", hook, "1.0.0"), pkg("b.js", hook, "1.0.1"))).toBe(true);
  });
  test("a self-run beside the line", () => {
    const hook = "echo $K | cat && npx .";
    expect(held(pkg("a.js", hook), pkg("b.js", hook))).toBe(true);
  });
  // Only a target is dropped: the old release's main names b.js, the new one names no file.
  test("only an old target is reached: the line holds an unresolved part", () => {
    const hook = "echo $K | cat && node .";
    expect(held(pkg("b.js", hook, "1.0.0"), pkg("gone.js", hook, "1.0.1"))).toBe(true);
  });
  // Two entries that require each other reach the same files; the entry the root names is compared on its own.
  test("the resolved entry is compared apart from what it reaches", () => {
    const hook = "echo $K | cat && node .";
    const extra = { "a.js": 'require("./b.js")\n', "b.js": 'require("./a.js")\n' };
    expect(held(pkg("a.js", hook, undefined, extra), pkg("b.js", hook, undefined, extra))).toBe(true);
  });
});
