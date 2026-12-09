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

describe("a piped line reads node -e inside a shell body, an eval and a substitution like a top-level stage", () => {
  // The shell-body rows: the piped line holds what the unpiped line holds.
  test.each([
    // Fails on: unreadableUnresolved, which checks the stages of the line only (shellStages(loose).stages.some(stageEvalsExpansion)): the body of sh -c is one word there, so a node -e in it is never a stage.
    `sh -c 'node -e "$x"'`,
    `bash -c "node -e \\"\\$x\\""`,
  ])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  // The substitution rows: the unpiped line releases today (substBodiesHazard, a separate row), so only the piped hold is asserted.
  test.each([
    // Fails on: the same call: a substitution body is in shellStages(loose).bodies, which it never reads, and in sh -c '...$(node -e "$x")' the body is read by neither.
    `echo $(node -e "$x")`,
    "echo `node -e \"$x\"`",
    `sh -c 'echo $(node -e "$x")'`,
  ])("%s", (line) => {
    expect(held(`${line} | cat`).length).toBeGreaterThan(0);
  });
  // Pinned: eval holds every line (dispatchScriptStages), piped and unpiped, so these were never released.
  test.each([`eval 'node -e "$x"'`, `eval node -e '"$x"'`, `sh -c 'eval "node -e \\"\\$x\\""'`])("pinned: %s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each([
    `sh -c 'node -e 1' | cat`,
    `echo $(node -e 1) | cat`,
    `sh -c 'echo "$a"' | cat`,
    `echo $(echo "$a") | cat`,
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
  // The resolved variable is no expansion the scan cannot read: pinned to what the top-level stage does, whichever way that goes.
  test("control: a resolved $npm_package_name in a shell body is read like the top-level stage", () => {
    expect(held(`sh -c 'node -e "$npm_package_name"' | cat`)).toEqual(held(`node -e "$npm_package_name" | cat`));
  });
});

describe("the nested reader is as complete as the top-level one", () => {
  test.each([
    // Fails on: unreadableUnresolved, whose `!bare &&` guard skips the nested reading when the line is bare and ARITH_COMMAND matches it.
    `sh -c ' (( 1 )); node -e "$x"' | cat`,
    `sh -c 'node -e "$x"' | while (( i < 1 )); do cat; done`,
  ])("an arithmetic command beside the body does not release it: %s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  test.each([
    // Fails on: nestedEvalsExpansion, which reads the stage through stageCommand only and not unwrapEvalStage: the wrapper is the command word and is no shell.
    `xargs sh -c 'node -e "$0"'`,
    `cross-env A=1 sh -c 'node -e "$x"'`,
    `setsid sh -c 'node -e "$x"'`,
    `doas sh -c 'node -e "$x"'`,
    `flock /tmp/l sh -c 'node -e "$x"'`,
    `busybox sh -c 'node -e "$x"'`,
  ])("a wrapper before the shell: %s", (line) => {
    expect(held(`${line} | cat`).length).toBeGreaterThan(0);
  });
  test.each([
    // Fails on: nestedEvalsExpansion, `ws[c + 1]` as the body: after -c come option words (`--`, `-x`) before the body.
    `sh -c -- 'node -e "$x"'`,
    `sh -c -x 'node -e "$x"'`,
    `sh -lc 'node -e "$x"'`,
    `bash -o pipefail -c 'node -e "$x"'`,
  ])("the -c body is picked past option words: %s", (line) => {
    expect(held(`${line} | cat`).length).toBeGreaterThan(0);
  });
  test.each([`bash -o pipefail -c 'echo "$a"' | cat`])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("a piped line reads the wrappers the unpiped reader holds outside its lists", () => {
  test.each([
    // Fails on: unwrapEvalStage, which unwraps only WRAP_BINS and WRAPPER_SPEC: dotenv is in neither, so it stays the command word and no node -e is seen behind it.
    'dotenv -- node -e "$x"',
    'dotenv -e .env -- node -e "$x"',
    // Fails on: nestedEvalsExpansion, which reads a body only from a shell's -c: the text cross-env-shell, flock -c and env -S run as a line is never read.
    `cross-env-shell 'node -e "$x"'`,
    `cross-env-shell A=1 node -e '"$x"'`,
    `env -S 'node -e "$x"'`,
    `env --split-string='node -e "$x"'`,
    `flock -c 'node -e "$x"' /tmp/l`,
    `flock /tmp/l -c 'node -e "$x"'`,
    `flock --command 'node -e "$x"' /tmp/l`,
  ])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each([
    `dotenv -- node -e 1 | tee "$LOG"`,
    `dotenv -e .env -- echo "$a" | cat`,
    `flock -c 'echo "$a"' /tmp/l | cat`,
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("a piped line unwraps a package runner in front of node like the unpiped line", () => {
  test.each([
    // Fails on: unwrapEvalStage, which unwraps WRAP_BINS, WRAPPER_SPEC and dotenv only: npx, bunx, pnpx and the exec subcommands of npm and pnpm stay the command word, so no node is seen behind them.
    'npx node build.js "$ENV"',
    'bunx node -e "$x"',
    'pnpx node -e "$x"',
    'npm exec -- node -e "$x"',
    'pnpm exec node -e "$x"',
    'pnpm dlx node -e "$x"',
    'yarn exec node -e "$x"',
  ])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each([
    'npx node -e 1 | tee "$LOG"',
    'pnpm exec echo "$a" | cat',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("a piped line reads an expansion in a script word's arguments like the unpiped line", () => {
  test.each([
    // Fails on: stageEvalsExpansion, whose script-argument branch skipped a word with a `/` (`"$A/b"`), a flag word (`--mode="$ENV"`) and every bun script.
    'node build.js --mode="$ENV"',
    'node build.js "$A/b"',
    'bun build.js "$ENV"',
    'bun build.js --mode="$ENV"',
  ])("%s", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(held(`${line} | cat`)).toEqual(held(line));
  });
  test.each([
    'node build.js | tee "$LOG"',
    'bun build src/i.ts -e "$EXT" | cat',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});
