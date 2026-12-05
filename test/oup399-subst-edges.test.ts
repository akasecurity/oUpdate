import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";

// The substitution reader of a hook line (a substitution that runs the main: `x=$(node .)`) reads some shapes short and some too far.
// A main moved between two byte-unchanged files is held when the line runs it: a shape read short releases it, a shape read too far holds
// a line that never runs the main.
const enc = (s: string) => new TextEncoder().encode(s);
const pkg = (main: string, hook: string): FileMap =>
  new Map(
    Object.entries({
      "package.json": JSON.stringify({ name: "p", version: main === "a.js" ? "1.0.0" : "1.0.1", main, scripts: { postinstall: hook } }),
      "a.js": "1\n",
      "b.js": "2\n",
    }).map(([k, v]) => [k, enc(v)]),
  );
const moved = (hook: string): boolean => prepass("npm", pkg("a.js", hook), pkg("b.js", hook)).hard.some((s) => s.kind === "install-script");

describe("a substitution the reader took short is held when the main moved", () => {
  test.each([
    ["a default value", "x=${K:-$(node .)}"],
    ["a default value in double quotes", 'x="${K:-$(node .)}"'],
    ["a default value with backticks", "x=${K:-`node .`}"],
    ["an alternative value", "x=${K:+$(node .)}"],
    ["a default inside a default", "x=${K:-${J:-$(node .)}}"],
    ["escaped backticks inside backticks", "x=`echo \\`node .\\``"],
  ])("%s", (_what, hook) => {
    expect(moved(hook)).toBe(true);
  });
});

describe("a substitution the reader took too far is not held", () => {
  test.each([
    ["a comment", "echo hi # $(node .)"],
    ["a comment with backticks", "true # x=`node .`"],
    ["a quoted heredoc body", "cat <<'EOF'\n$(node .)\nEOF\ntrue"],
    ["a quoted-word heredoc body", 'cat <<"EOF"\n$(node .)\nEOF\ntrue'],
  ])("%s", (_what, hook) => {
    expect(moved(hook)).toBe(false);
  });
  test("control: an unquoted heredoc runs its substitutions", () => {
    expect(moved("cat <<EOF\n$(node .)\nEOF\ntrue")).toBe(true);
  });
  test("a # line in an unquoted heredoc body is text that still runs its substitution", () => {
    expect(moved("cat <<EOF\n# $(node .)\nEOF\ntrue")).toBe(true);
    expect(moved("echo $K\ncat <<EOF\n# $(node .)\nEOF\ntrue")).toBe(true);
  });
  test("a long run of unterminated heredocs does not overflow the stack", () => {
    const hook = "echo $K\n" + "cat <<A\n".repeat(50000);
    expect(() => moved(hook)).not.toThrow();
  }, 20000);
  test("control: a # inside a word is no comment, and a comment after the run is", () => {
    expect(moved("echo a#b $(node .)")).toBe(true);
    expect(moved("x=$(node .) # done")).toBe(true);
  });
  // Pins, green before the change: a case pattern's ) does not end the substitution, and a run after a cd is in another directory.
  test("pin: a case pattern in a substitution, a run after a cd", () => {
    expect(moved("x=$(case a in a) node . ;; esac)")).toBe(true);
    expect(moved("x=$(case $K in (a) true ;; b|c) node . ;; esac)")).toBe(true);
    expect(moved("cd sub && x=$(node .)")).toBe(false);
  });
  test("control: nothing moved, nothing read short", () => {
    expect(moved("echo hi")).toBe(false);
  });
});
