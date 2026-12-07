import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";

// A line with a pipe after it holds what the same line without the pipe holds: a wrapper around `node -e "$x"` and an expansion in a script word's arguments
// were read by the unpiped reader only. The controls are piped lines that release, as the unpiped form does: they stay released.
const enc = new TextEncoder();
const map = (f: Record<string, string>): FileMap => new Map(Object.entries(f).map(([k, v]) => [k, enc.encode(v)]));
const held = (hook: string): string[] => {
  const base = { "package.json": JSON.stringify({ name: "x", version: "1", scripts: { postinstall: hook } }), "README.md": "a" };
  const o = { ...base, "sub/x.js": "1", "other/y.js": "1" };
  const n = { ...base, "sub/x.js": "changed()", "other/y.js": "changed()" };
  return prepass("npm", map(o), map(n)).hard.filter((s) => s.kind === "install-script").map((s) => s.detail);
};

describe("a piped line holds what the unpiped line holds", () => {
  test.each([
    // Fails on: stageEvalsExpansion, which reads the stage through stageCommand (LAUNCHER_PREFIX only): a wrapper outside that list leaves `cross-env` or `flock` as the command word.
    'cross-env NODE_ENV=x node -e "$x"',
    'setsid node -e "$x"',
    'ionice node -e "$x"',
    'doas node -e "$x"',
    'flock /tmp/l node -e "$x"',
    'caffeinate node -e "$x"',
    // Fails on: the same function, which checks the eval code word only: an expansion in a script word's arguments (a word with no `/`) is not read.
    'node build.js "$ENV"',
    'node --title "$x" x.js',
    'node -e 1 "$a"',
    'node -p 1 "$a"',
    'node -e 1 -x "$a"',
    'env node build.js "$ENV"',
  ])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each([
    'bun build src/i.ts -e "$EXT" | cat',
    'npx node -e 1 | grep "$x"',
    'cross-env NODE_ENV=x node -e 1 | tee "$LOG"',
    'xargs echo "$a" | cat',
    'flock /tmp/l cat "$a" | cat',
    'cross-env NODE_ENV=x echo "$a" | cat',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});
