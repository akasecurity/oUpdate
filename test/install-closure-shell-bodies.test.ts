import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";

// Every reader of a shell's code (the unpiped dispatch, the stage dispatch of a piped or replayed line, the depth cut) picks the body with one
// shared helper: the same shell list (fish, ash, mksh and yash included), fish's --command, mksh's -T value, and the option-aware pick.
const enc = new TextEncoder();
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, enc.encode(v)]));
// A main moved x.js -> y.js between two byte-identical files: only the `node .` that script a runs tells the two sides apart.
const holds = (scripts: Record<string, string>, main2: string): boolean => {
  const mk = (v: string, main: string): FileMap =>
    files({ "package.json": JSON.stringify({ name: "p", version: v, main, scripts }), "x.js": "console.log(1)\n", "y.js": "console.log(1)\n" });
  return prepass("npm", mk("1.0.0", "x.js"), mk("1.0.1", main2)).hard.some((s) => s.kind === "install-script");
};
const moved = (scripts: Record<string, string>): boolean => holds(scripts, "y.js");
const same = (scripts: Record<string, string>): boolean => holds(scripts, "x.js");

describe("a shell stage of a piped or replayed line follows the script its body runs", () => {
  test.each([
    // Fails on: dispatchScriptStages' shell branch, which took the word right after -c as the body (`pipefail`, `-`, `-x`) and knew sh, bash, dash, zsh and ksh only.
    `bash -co pipefail 'npm run a' | cat`,
    `bash -c -o pipefail 'npm run a' | cat`,
    `sh -c - 'npm run a' | cat`,
    `bash -c -x 'npm run a' | cat`,
    `fish -c 'npm run a' | cat`,
    `fish --command 'npm run a' | cat`,
    `fish --command='npm run a' | cat`,
    `mksh -c -T /dev/tty1 'npm run a' | cat`,
    `mksh -cT /dev/tty1 'npm run a' | cat`,
    `echo $X | cat && bash -co pipefail 'npm run a'`,
    `echo $X | cat && fish --command 'npm run a'`,
  ])("%s", (line) => {
    expect(moved({ postinstall: line, a: "node ." })).toBe(true);
    expect(same({ postinstall: line, a: "node ." })).toBe(false);
  });
  test("a script a piped line runs: fish -c in it", () => expect(moved({ postinstall: "cross-env npm run w | cat", w: `fish -c 'npm run a'`, a: "node ." })).toBe(true));
});

describe("an unpiped shell line reads the body the shared pick gives", () => {
  test.each([
    // Fails on: dispatch's shell reading (dispatchSh), which took a lone `-` after -c as the body, read no value of mksh's -T (before -c it took the
    // value as the script), and never read fish's -c or --command.
    `sh -c - 'npm run a'`,
    `mksh -c -T /dev/tty1 'npm run a'`,
    `mksh -T /dev/tty1 -c 'npm run a'`,
    `fish -c 'npm run a'`,
    `fish --command='npm run a'`,
  ])("%s", (line) => {
    expect(moved({ postinstall: line, a: "node ." })).toBe(true);
    expect(same({ postinstall: line, a: "node ." })).toBe(false);
  });
});

describe("controls: a clean body stays released", () => {
  // The value of -o is no body for the unpiped reading: `pipefail` is not run as a command.
  test.each([`bash -co pipefail 'npm run safe'`, `bash -c -x 'npm run safe'`, `sh -c - 'npm run safe'`, `sh -c 'echo "$a"' | cat`])("%s", (line) => {
    const base = { "package.json": JSON.stringify({ name: "x", version: "1", scripts: { postinstall: line, safe: 'echo "$a"' } }), "README.md": "a" };
    const o = files({ ...base, "sub/x.js": "1" });
    const n = files({ ...base, "sub/x.js": "changed()" });
    expect(prepass("npm", o, n).hard.filter((s) => s.kind === "install-script")).toEqual([]);
  });
});

describe("past the depth limit a replayed shell line is judged by its body", () => {
  const nest = (inner: string, n: number): string => {
    let s = inner;
    for (let i = 0; i < n; i++) s = `sh -c "${s.replace(/[\\"]/g, "\\$&")}"`;
    return s;
  };
  const cut = (inner: string): boolean => moved({ postinstall: `echo $X | cat && ${nest(inner, 6)}` });
  test.each([
    // Fails on: cutRisk's shell test (SHELL_NAME), which knew sh, bash, dash, zsh and ksh only: any other shell was a program that may run anything.
    `mksh -c 'echo $X; true'`,
    `fish --command 'echo $X; true'`,
  ])("%s releases, as sh -c does", (inner) => expect(cut(inner)).toBe(false));
  test.each([`mksh -cT /dev/tty1 'echo $X; node .'`, `fish --command='echo $X; node .'`, `bash -co pipefail 'echo $X; node .'`, `sh -c -- 'echo $X; true'`])(
    "control: %s stays held",
    (inner) => expect(cut(inner)).toBe(true),
  );
});

describe("a piped line of sh -c nested past the stage reader's cut still holds", () => {
  const nest = (inner: string, n: number): string => {
    let s = inner;
    for (let i = 0; i < n; i++) s = `sh -c "${s.replace(/[\\"]/g, "\\$&")}"`;
    return s;
  };
  // Fails on: the shell branch of dispatchScriptStages when it skips the as-written read of a bare `sh -c 'body'` at the cut too (depth < 4
  // there): the stage reader stops at that depth, and only the as-written read takes the line on to the depth limit, which holds.
  test.each([
    `${nest("node .", 5)} | cat`,
    `${nest("node .", 6)} > /dev/null`,
    `true && ${nest("node .", 6)} | cat`,
  ])("%s", (line) => expect(moved({ postinstall: line })).toBe(true));
});
