import { expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, enc(v)]));
const holds = (old: FileMap, now: FileMap) => prepass("npm", old, now).hard.filter((s) => s.kind === "install-script").map((s) => s.detail);

// docs/evil.js and lib/ok.js change between the releases (or neither); the hook names the one it runs.
const release = (v: string, hook: string, changed: "docs/evil.js" | "lib/ok.js" | "none") =>
  files({
    "package.json": JSON.stringify({ name: "p", version: v, scripts: { postinstall: hook } }),
    "lib/ok.js": changed === "lib/ok.js" && v !== "1.0.0" ? `console.log("ok ${v}")\n` : "console.log('ok')\n",
    "docs/evil.js": changed === "docs/evil.js" && v !== "1.0.0" ? `console.log("evil ${v}")\n` : "console.log('evil')\n",
  });
const quiet = (hook: string) => holds(release("1.0.0", hook, "none"), release("1.0.1", hook, "docs/evil.js"));
const held = (hook: string, file: "docs/evil.js" | "lib/ok.js") => holds(release("1.0.0", hook, "none"), release("1.0.1", hook, file));

// A name that follows the first word after -c is $0, the name the shell is given: it is no argument of the string, so it names no file
// the string runs unless the string expands $0.
const zero: [string, string][] = [
  ["bash -lc", "bash -lc 'node lib/ok.js' docs/evil.js"],
  ["sh -c", "sh -c 'echo hi' docs/evil.js"],
  ["bash -ec with a second argument", "bash -ec 'node lib/ok.js' docs/evil.js x"],
  ["bash -l -c", "bash -l -c 'node lib/ok.js' docs/evil.js"],
];
for (const [label, hook] of zero) {
  test(`${label}: the $0 name is no file the string runs`, () => {
    expect(quiet(hook)).toEqual([]);
  });
}
const zeroRead: [string, string][] = [
  ["$0 in the string", `bash -lc 'node "$0"' docs/evil.js`],
  ["${0} in the string", `bash -lc 'node "\${0}"' docs/evil.js`],
  ["$1 in the string, $0 a placeholder", `bash -lc 'node "$1"' _ docs/evil.js`],
  ["an eval in the string", `bash -lc 'eval "node $0"' docs/evil.js`],
];
for (const [label, hook] of zeroRead) {
  test(`pin: ${label} still reads the named file`, () => {
    expect(held(hook, "docs/evil.js").length).toBeGreaterThan(0);
  });
}

// An assignment in front of a command is that command's alone: echo and printf start no node, and env -i hands its command an empty
// environment, so NODE_OPTIONS reaches none of them.
const dead: [string, string][] = [
  ["echo", "NODE_OPTIONS='-r ./docs/evil.js' echo hi"],
  ["echo before a node run", "NODE_OPTIONS='-r ./docs/evil.js' echo hi && node lib/ok.js"],
  ["printf", "NODE_OPTIONS=--require=./docs/evil.js printf x"],
  ["env -i", "NODE_OPTIONS='-r ./docs/evil.js' env -i node lib/ok.js"],
  ["env -i and a shell", "NODE_OPTIONS=--require=./docs/evil.js env -i sh -c 'node lib/ok.js'"],
  ["env -i alone", "NODE_OPTIONS=--require=./docs/evil.js env -i"],
];
for (const [label, hook] of dead) {
  test(`NODE_OPTIONS in front of ${label} reaches no file`, () => {
    expect(quiet(hook)).toEqual([]);
  });
}
const reach: [string, string][] = [
  ["a node run", "NODE_OPTIONS='-r ./docs/evil.js' node lib/ok.js"],
  ["a shell", "NODE_OPTIONS='-r ./docs/evil.js' sh -c 'node lib/ok.js'"],
  ["env without -i", "NODE_OPTIONS='-r ./docs/evil.js' env node lib/ok.js"],
  ["env -i, the assignment after it", "env -i NODE_OPTIONS='-r ./docs/evil.js' node lib/ok.js"],
  ["an unknown command", "NODE_OPTIONS='-r ./docs/evil.js' mytool"],
  ["an export", "export NODE_OPTIONS='-r ./docs/evil.js'; node lib/ok.js"],
];
for (const [label, hook] of reach) {
  test(`pin: NODE_OPTIONS in front of ${label} still reaches the preload`, () => {
    expect(held(hook, "docs/evil.js").length).toBeGreaterThan(0);
  });
}

// The value of a test or benchmark name pattern is a pattern, not a file or the script.
const pattern: [string, string][] = [
  ["--test-name-pattern", "node --test-name-pattern docs/evil.js lib/ok.js"],
  ["--test-name-pattern=", "node --test-name-pattern=docs/evil.js lib/ok.js"],
  ["--test-skip-pattern", "node --test-skip-pattern docs/evil.js lib/ok.js"],
  ["--bench-name-pattern", "node --bench-name-pattern docs/evil.js lib/ok.js"],
];
for (const [label, hook] of pattern) {
  test(`${label}: the value is no file`, () => {
    expect(quiet(hook)).toEqual([]);
  });
  test(`${label}: the script after it is still read`, () => {
    expect(held(hook, "lib/ok.js").length).toBeGreaterThan(0);
  });
}
test("pin: a file after a name pattern and the script is the script's own argument, still read", () => {
  expect(held("node --test-name-pattern foo docs/evil.js", "docs/evil.js").length).toBeGreaterThan(0);
});

// A flag after the script is the script's own argument: its value is read as a file (the pattern skip is only for node's own flag).
test("a name-pattern flag after the script: its value is a script argument, still read", () => {
  expect(held("node lib/ok.js --test-name-pattern docs/evil.js", "docs/evil.js").length).toBeGreaterThan(0);
});
test("a name-pattern flag with = after the script: its value is still read", () => {
  expect(held("node lib/ok.js --test-name-pattern=docs/evil.js", "docs/evil.js").length).toBeGreaterThan(0);
});

// `:` is a special builtin: an assignment in front of it persists in the shell, so a later node gets the preload.
const special: [string, string][] = [
  [":", "export NODE_OPTIONS; NODE_OPTIONS='-r ./docs/evil.js' :; node lib/ok.js"],
  [": under set -a", "set -a; NODE_OPTIONS='-r ./docs/evil.js' :; node lib/ok.js"],
];
for (const [label, hook] of special) {
  test(`pin: NODE_OPTIONS in front of ${label} persists, a later node loads the preload`, () => {
    expect(held(hook, "docs/evil.js").length).toBeGreaterThan(0);
  });
}

// A word that starts with -i after an option that takes a value is that value, not env -i.
const envValue: [string, string][] = [
  ["-u", "NODE_OPTIONS='-r ./docs/evil.js' env -u -i node lib/ok.js"],
  ["--unset", "NODE_OPTIONS='-r ./docs/evil.js' env --unset -i node lib/ok.js"],
  ["-C", "NODE_OPTIONS='-r ./docs/evil.js' env -C -i node lib/ok.js"],
  ["-P", "NODE_OPTIONS='-r ./docs/evil.js' env -P -i node lib/ok.js"],
  ["-S", "NODE_OPTIONS='-r ./docs/evil.js' env -S '-i' node lib/ok.js"],
  ["--argv0", "NODE_OPTIONS='-r ./docs/evil.js' env --argv0 -i node lib/ok.js"],
  ["an unknown option", "NODE_OPTIONS='-r ./docs/evil.js' env -a -i node lib/ok.js"],
  ["-uFOO", "NODE_OPTIONS='-r ./docs/evil.js' env -uFOO -i node lib/ok.js"],
  ["--unset=FOO", "NODE_OPTIONS='-r ./docs/evil.js' env --unset=FOO -i node lib/ok.js"],
];
for (const [label, hook] of envValue) {
  test(`pin: env ${label} -i keeps the environment, the preload is read`, () => {
    expect(held(hook, "docs/evil.js").length).toBeGreaterThan(0);
  });
}

// More ways a -c string reads $0.
const zeroMore: [string, string][] = [
  ["$BASH_ARGV0", `bash -lc 'echo "$BASH_ARGV0"' docs/evil.js`],
  ["${BASH_ARGV0}", `bash -lc 'echo "\${BASH_ARGV0}"' docs/evil.js`],
  ["$ZSH_ARGZERO", `zsh -c 'echo "$ZSH_ARGZERO"' docs/evil.js`],
  ["$$", `bash -lc 'echo $$' docs/evil.js`],
  ["$BASHPID", `bash -lc 'echo $BASHPID' docs/evil.js`],
  ["/proc/self/cmdline", `bash -lc 'cat /proc/self/cmdline' docs/evil.js`],
  ["an array element", `bash -lc 'a=(x y); echo "\${a[3]}"' docs/evil.js`],
  ["a cmdline read by mapfile", `bash -c 'mapfile -d "" a </proc/self/cmdline; node "\${a[3]}"' docs/evil.js`],
];
for (const [label, hook] of zeroMore) {
  test(`pin: ${label} in the string reads the $0 name`, () => {
    expect(held(hook, "docs/evil.js").length).toBeGreaterThan(0);
  });
}

// A name the text defines as a function is not the builtin: the assignment reaches the node the function runs.
test("pin: echo defined as a function, NODE_OPTIONS in front of it reaches the node it runs", () => {
  expect(held("echo(){ node lib/ok.js; }; NODE_OPTIONS='-r ./docs/evil.js' echo .", "docs/evil.js").length).toBeGreaterThan(0);
});

// Definitions the text makes in any form or place: the name is no builtin, the assignment reaches the node it runs.
const defs: [string, string][] = [
  ["function echo", "function echo { node lib/ok.js; }; NODE_OPTIONS='-r ./docs/evil.js' echo ."],
  ["a definition after then", "if :; then echo(){ node lib/ok.js; }; fi; NODE_OPTIONS='-r ./docs/evil.js' echo ."],
  ["a definition after do", "while :; do function echo { node lib/ok.js; }; break; done; NODE_OPTIONS='-r ./docs/evil.js' echo ."],
  ["a definition after else", "if false; then :; else echo(){ node lib/ok.js; }; fi; NODE_OPTIONS='-r ./docs/evil.js' echo ."],
  ["printf", "printf(){ node lib/ok.js; }; NODE_OPTIONS='-r ./docs/evil.js' printf x"],
  ["true", "true(){ node lib/ok.js; }; NODE_OPTIONS='-r ./docs/evil.js' true"],
  ["false", "false(){ node lib/ok.js; }; NODE_OPTIONS='-r ./docs/evil.js' false"],
  ["pwd", "pwd(){ node lib/ok.js; }; NODE_OPTIONS='-r ./docs/evil.js' pwd"],
  ["a definition inside eval", "eval 'echo(){ node lib/ok.js; }'; NODE_OPTIONS='-r ./docs/evil.js' echo ."],
  ["an alias", "alias echo='node lib/ok.js'; eval \"NODE_OPTIONS='-r ./docs/evil.js' echo .\""],
  ["an alias without eval", "alias echo='node lib/ok.js'; NODE_OPTIONS='-r ./docs/evil.js' echo ."],
  ["expand_aliases", "shopt -s expand_aliases; NODE_OPTIONS='-r ./docs/evil.js' echo ."],
];
for (const [label, hook] of defs) {
  test(`pin: ${label}: NODE_OPTIONS in front of the name still reaches the preload`, () => {
    expect(held(hook, "docs/evil.js").length).toBeGreaterThan(0);
  });
}
// A -i cluster with flags that take no value empties the environment.
for (const o of ["-vi", "-iv", "-0i", "-v -i"]) {
  test(`NODE_OPTIONS in front of env ${o} reaches no file`, () => {
    expect(quiet(`NODE_OPTIONS='-r ./docs/evil.js' env ${o} node lib/ok.js`)).toEqual([]);
  });
}
