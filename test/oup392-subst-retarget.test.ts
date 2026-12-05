import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";

// A hook line with a substitution that runs the main (`x=$(cat $K | node .)`): the loose read replaced the substitution by an unresolved word, so
// nothing of what it runs was replayed, and a main moved between two byte-unchanged files was released.
const enc = (s: string) => new TextEncoder().encode(s);
const pkg = (main: string, hook: string, version = main === "a.js" ? "1.0.0" : "1.0.1"): FileMap =>
  new Map(
    Object.entries({
      "package.json": JSON.stringify({ name: "p", version, main, scripts: { postinstall: hook } }),
      "a.js": "1\n",
      "b.js": "2\n",
    }).map(([k, v]) => [k, enc(v)]),
  );
const held = (a: FileMap, b: FileMap) => prepass("npm", a, b).hard.some((s) => s.kind === "install-script");
const moved = (hook: string) => held(pkg("a.js", hook), pkg("b.js", hook));

describe("a main moved between two files beside a substitution that runs the main is held", () => {
  test.each([
    ["a pipe in the substitution, an unresolved word", "x=$(cat $K | node .)"],
    ["a pipe in the substitution, nothing unresolved", "x=$(cat k | node .)"],
    ["no pipe in the substitution", "x=$(node .)"],
    ["an unresolved word and a run", "x=$(echo $K && node .)"],
    ["backticks", "x=`cat $K | node .`"],
    ["backticks, no pipe", "x=`node .`"],
    ["the substitution is an argument", "echo $(cat $K | node .)"],
    ["a substitution inside a substitution", "x=$(echo $(node .))"],
    ["a substitution in a double-quoted word", 'x="$(node .)"'],
  ])("%s", (_what, hook) => {
    expect(moved(hook)).toBe(true);
  });
  // A substitution that does not close is a syntax error: the shell runs nothing of the line, so no text is replayed (the cut a missing end would make, `node . ;;`, is not read as a run).
  test("a substitution that does not close is not replayed", () => {
    expect(moved("x=$(node . ;;")).toBe(false);
  });
  // More substitution texts than the replay takes (64): the rest is not replayed, so the line is held, not read short.
  test("65 sibling substitutions, the last runs the main", () => {
    const hook = `echo ${Array(70).fill("$(echo a)").join(" ")} $(node .)`;
    expect(moved(hook)).toBe(true);
  });
  test("control: nothing moved, only the version: released", () => {
    const hook = "x=$(cat $K | node .)";
    expect(held(pkg("a.js", hook, "1.0.0"), pkg("a.js", hook, "1.0.1"))).toBe(false);
  });
  // Premise control, not a guard of the fix: the same text as a plain pipe line is held since the replay of pipe lines compares the stages.
  test("control: the same run in a pipe line", () => {
    expect(moved("cat $K | node .")).toBe(true);
  });
});
