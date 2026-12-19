import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";

// A stage in a pipe, a subshell or a brace group is read by its command word: a name the reader knows (a plain filter, a command that runs nothing)
// releases an operand it cannot resolve, and every other name holds, as the same line with no pipe holds. A system runner no branch reads (lua, fish,
// ssh, git, tar), a path word outside the system's bin directories (`./cat`, `./node`) and a launcher the walk cannot tell the command of are
// never a known name. The launchers (flock, cross-env, dotenv, env-cmd, and npx in front of one) are walked to the command they run under a whitelist.
const enc = new TextEncoder();
const map = (f: Record<string, string>): FileMap => new Map(Object.entries(f).map(([k, v]) => [k, enc.encode(v)]));
const held = (hook: string): string[] => {
  const base = { "package.json": JSON.stringify({ name: "x", version: "1", scripts: { postinstall: hook } }), "README.md": "a" };
  const o = { ...base, "sub/x.js": "1", "other/y.js": "1" };
  const n = { ...base, "sub/x.js": "changed()", "other/y.js": "changed()" };
  return prepass("npm", map(o), map(n)).hard.filter((s) => s.kind === "install-script").map((s) => s.detail);
};

// Only README.md changed: a widening that reaches the docs holds here, one that reaches the sources alone does not.
const heldDocs = (hook: string): string[] => {
  const pj = JSON.stringify({ name: "x", version: "1", scripts: { postinstall: hook } });
  return prepass("npm", map({ "package.json": pj, "README.md": "a", "sub/x.js": "1" }), map({ "package.json": pj, "README.md": "b", "sub/x.js": "1" })).hard.filter((s) => s.kind === "install-script").map((s) => s.detail);
};

describe("OUP-603: a system runner or a path word is never a known command in a pipe stage", () => {
  // Fails on: the SYSTEM_RUNNER exclusion and the plain-command exclusion in bareVar (stageHazard), which took the name as a command that runs nothing.
  test.each([
    'lua "$x" | cat', 'fish "$x" | cat', 'ssh "$x" | cat', 'git -C "$x" foo | cat', 'git log "$x" | cat', 'busybox sh "$x" | cat', 'su -c "$x" | cat',
    'csh "$x" | cat', 'tcsh "$x" | cat', 'ash "$x" | cat', 'osascript "$x" | cat', '/bin/sh "$x" | cat', '/usr/bin/perl "$x" | cat',
    'lua "$x" | cat | cat', '(lua "$x")', '{ lua "$x"; }', '(git log "$x")',
  ])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // Fails on: the path test in bareVar: a path outside the system's bin directories was read by its base name (`./cat`, `./node`).
  test.each(['./cat "$x" | cat', './node "$x" | cat', 'sub/grep "$x" | cat', '/opt/x/cat "$x" | cat', 'node_modules/.bin/cat "$x" | cat', '(./cat "$x")', '/local/bin/cat "$x" | cat'])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  test.each([
    'cat "$x" | cat', 'grep "$x" f | cat', 'echo "$x" | cat', 'sort "$x" | cat', '/bin/cat "$x" | cat', '/usr/bin/grep "$x" f | cat', '/usr/local/bin/cat "$x" | cat',
    'foo "$x" > o', 'cat "$x" | grep a', 'tar -xz -C "$x" | cat', 'xargs echo "$x" | cat',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
  // The system runners that a branch reads keep that reading.
  test.each(['sh "$x" | cat', 'node "$x" | cat', 'npx foo "$x" | cat', 'echo "$x" | /usr/local/bin/sudo -s', 'echo "$x" | sudo -s', 'sudo -s "$x" | cat', 'make -C "$x" | tee b'])("%s holds as before", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
});

describe("OUP-603: the launcher walk is a whitelist: what it cannot tell holds", () => {
  // Fails on: the walk reading flock, dotenv, env-cmd and cross-env by base name only (a case or a version spelling was no launcher) and the launcher exclusion in bareVar.
  test.each([
    'flock /tmp/l bash "$x" | cat', 'cross-env A=1 node "$x" | cat', 'flock /tmp/l lua "$x" | cat', 'dotenv -- git log "$x" | cat', 'cross-env A=1 git log "$x" | cat', 'flock f ./cat "$x" | cat',
    'FLOCK f foo "$x" | cat', 'Flock f sh -c "$x" | cat', 'dotenv@1 -- foo "$x" | cat', 'dotenv@1 -- sh -c "$x" | cat', 'Cross-Env A=1 foo "$x" | cat',
  ])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // Fails on: the walk stopping at npx, which runs the launcher behind it.
  test.each(['npx cross-env A=1 foo "$x" | cat', 'npx cross-env A=1 sh -c "$x" | cat', 'npx dotenv -- foo "$x" | cat', 'bunx cross-env A=1 foo "$x" | cat', 'pnpx flock f foo "$x" | cat'])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // Fails on: the launcher exclusion in bareVar for a flock whose -c line the walk cannot split: the stage kept flock as its command and a variable in the line released.
  test.each(['flock -c "foo $x" f | cat', 'flock -nc "foo $x" f | cat', 'flock --command "foo $x" f | cat', 'flock --comm="foo $x" f | cat', 'flock -c "foo $x" f', 'flock -c "foo $x" f > o', '(flock -c "foo $x" f)'])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  test.each([
    'flock f cat "$x" | cat', 'dotenv -- cat "$x" | cat', 'env-cmd cat "$x" | cat', 'cross-env A=1 cat "$x" | cat', 'npx cross-env A=1 cat "$x" | cat', 'flock f cat "$x" > o', 'FLOCK f cat "$x" | cat',
    'dotenv@1 -- cat "$x" | cat',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("OUP-603: the number exemption is one shape", () => {
  // Fails on: the exemption for a command word that is a number, which released any walked prefix that left a number as the command (`env --argv0 5 foo "$x"`).
  test.each(['env --argv0 5 foo "$x" | cat', 'env -a 5 foo "$x" | cat', 'nice --adj 5 sh -c "$x" | cat', 'stdbuf --out 0 sh -c "$x" | cat', '5 foo "$x" | cat', 'env --argv0 5 cat "$x" | cat'])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  test.each(['env --u timeout 5 sh -c "$x" | cat', 'env -u timeout 5 sh -c "$x" | cat'])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("OUP-638: a launcher in front of a shell or eval with an unresolved text holds as the bare line does", () => {
  // Fails on: the runner reading of stageHazard, which looked at a substituted code word only: `$x` as the code word of a walked shell was no hold.
  test.each([
    'flock f sh -c "$x" | cat', 'dotenv -- sh -c "$x" | cat', 'env-cmd sh -c "$x" | cat', 'flock f eval "$x" | cat', '(flock f sh -c "$x")', 'flock f sh -c "$x" > o',
    'flock f node -e "$x" | cat', 'cross-env A=1 sh -c "$x" | cat', 'sh -c "$x" | cat', 'sh -c "$x" > o', 'eval "$x" | cat',
  ])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  test.each(['echo a | sh -c "ls" | cat', 'sh -c "ls" | cat'])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("OUP-638: a group is closed by its own close only", () => {
  // Fails on: the `)` of a case pattern, which closed the subshell it stood in, so the later stage was no longer in a group.
  test.each([
    '( case a in a) true;; esac; foo "$x" > o )', '( case a in a|b) true;; c) true;; esac; foo "$x" > o )', '( case a in a) true;; b) true;; esac; foo "$x" > o )',
    '( case a in\n a) true;;\n esac; foo "$x" > o )', '( case a in (a) true;; esac; foo "$x" > o )', '{ case a in a) true;; esac; foo "$x" > o; }',
    '( case a in a) true;; esac; case b in b) true;; esac; foo "$x" > o )',
  ])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // Fails on: the brace group opened only by a `{` in command position: `function f {` and `if {` behind a `{` closed the outer group with their own `}`.
  test.each([
    '{ function f { true; }; foo "$x" > o; }', '{ if { true; } then true; fi; foo "$x" > o; }', '{ function f() { true; }; foo "$x" > o; }', '{ function g { { true; }; }; foo "$x" > o; }',
    'function f { foo "$x" > o; }',
  ])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // Fails on: STAGE_KEYWORD read without the quote test in the stage loop: a quoted `"}"` or `"then"` is a command word, not a keyword.
  test.each(['"}" cat "$x" | cat', '"then" cat "$x" | cat', '"if" cat "$x" | cat', '"{" cat "$x" | cat'])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  test.each([
    'function f { true; }; foo "$x" > o', 'case a in a) foo "$x" > o;; esac', 'if cat "$x" | cat; then true; fi', '! cat "$x" | cat', '( case a in a) true;; esac ) ; foo "$x" > o',
    '{ true; }; foo "$x" > o', '( true ); foo "$x" > o',
  ])("control: %s stays released", (line) => {
    expect(held(line)).toEqual([]);
  });
});

describe("OUP-603: what the first read found (rows that main held and the head must keep holding)", () => {
  // Fails on: a `(` after `;;` read as a subshell open: the pattern's `)` then closed nothing and the brace group never closed, so the pipe behind it fed only from the `}` stage.
  test.each([
    '{ echo "$x"; case a in a) true;; (b) true;; esac; } | sh', '{ echo "$x"; case "$y" in a) true;; (*) true;; esac; } | sh', '{ echo "$x"; case a in a) true;& (b) true;; esac; } | sh',
    '{ echo "$x"; case a in a) true;;& (b) true;; esac; } | sh', '{ { echo "$x"; case a in a) true;; (b) true;; esac; }; } | sh', '{ echo "$x"; case a in a) true;; b) (true);; esac; } | sh', 'case a in a) true;; b) (foo "$x" > o);; esac',
  ])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(heldDocs(line).length).toBeGreaterThan(0);
  });
  // Fails on: the `case WORD in esac` guard: the `)` that closes a subshell holding an empty case was read as a pattern.
  test.each(['{ echo "$x"; (case a in esac); } | sh', '{ echo "$x"; (case a in esac) ; } | sh'])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(heldDocs(line).length).toBeGreaterThan(0);
  });
  // Fails on: the npx walk without the first-two-operands hold: the launcher's own option was no longer read.
  test.each(['npx dotenv -e "$E" -- tsc > o', 'npx env-cmd -f "$ENVF" tsc | cat', 'npx cross-env A="$x" cat | cat', '(npx --yes flock "$L" node)', 'pnpx dotenv -- tar -xf "$x" | cat', 'bunx cross-env A=1 tar -xf "$x" | cat'])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(heldDocs(line).length).toBeGreaterThan(0);
  });
  // Fails on: a -c after flock's file operand read as flock's own: `flock f sh -c ...` was no longer walked to the shell it runs.
  test.each(['echo "$x" | flock /tmp/l sh -c "node"', 'echo "$x" | flock /tmp/l bash -c "node sub/x.js"', 'echo "$x" | flock /tmp/l sh -ec ". ./env.sh"', 'echo "$x" | flock -w 5 /tmp/l sh -c "make"'])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(heldDocs(line).length).toBeGreaterThan(0);
  });
  test.each(['flock -w 5 -c "foo $x" f | cat', 'flock f -c "foo $x" | cat'])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(heldDocs(line).length).toBeGreaterThan(0);
  });
  // Fails on: the ownFlag guard in the runner branch: `bun build -e` and `bun test -e` are the subcommand's own flag, not a code word, so a pipe after them releases as no pipe does.
  test.each(['bun build -e "$EXT" src/i.ts | cat', 'bun test --preload ./p.ts -e "$x" | cat', 'bun build -e "$EXT" src/i.ts', 'bun test -e "$x" | cat', 'bun test --eval "$x" | cat', 'bun test -p "$x" | cat', 'echo "$x" | bun build src/i.ts', 'echo "$x" | bun build -e x src/i.ts'])("%s releases, as the same line with no pipe does", (line) => {
    expect(held(line)).toEqual([]);
    expect(heldDocs(line)).toEqual([]);
  });
  // Guards for the ownFlag release: bun's own code flag (no subcommand, `run`, or a subcommand other than build and test) still holds.
  test.each(['bun -e "$x" | cat', 'bun run -e "$x" | cat', 'bun buildx -e "$x" | cat', 'bun tests -e "$x" | cat', 'deno test -e "$x" | cat', 'deno build -e "$x" | cat', 'bun repl -e "$x" | cat', 'bun -e "$x" build | cat', 'bun -e 1 build -e "$x" | cat', 'bun --eval "$x" test | cat'])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
  });
  // Fails on: reading build's `--eval`/`--print` (no value: the word after is the entry point) or the operands after the skipped `-e` value as skipped too: a variable entry point, test filter or flag value still holds.
  test.each(['bun build --eval "$f" | cat', 'bun build --print "$x" "$f" | cat', 'bun build -e "$x" "$f" | cat', 'bun test -e "$x" "$f" | cat', 'bun test --watch -e "$x" "$f" | cat', 'bun test -e "$x" -- "$f" | cat', 'bun test -e "$x" -t "$t" | cat', '( bun build -e "$x" "$f" | cat )', 'bun test -e $(echo x) a.test.ts | cat', 'bun test --eval $(echo x) a.test.ts | cat', 'bun test -e $(echo x) -- a.test.ts | cat', 'bun build -e $(cat list) src/i.ts | cat', 'y=$(cat f); bun test -e $y a.test.ts | cat', 'bun test -e "$(echo x)" a.test.ts | cat', '( bun build -e $(echo x) src/i.ts )', 'bun test -e x a.test.ts --preload $(cat f) | cat', 'bun test -e x a.test.ts "$(cat f)" | cat', 'bun build -e x src/i.ts "$(cat f)" | cat', 'bun build --eval src/i.ts "$(cat f)" | cat', 'y=$(cat f); bun build -e x src/i.ts $y | cat', 'bun test -e x a.test.ts -t "$(cat f)" | cat', 'bun test -e="$x" "$f" | cat', 'env-cmd bun -e 1 build -e "$x" | cat', 'env-cmd bun buildx -e "$x" | cat', 'env-cmd bun rebuild -e "$x" | cat', 'bun build -p "$f" | cat', 'echo "$x" | bun build --eval y', 'cat "$f" | bun build --eval src/i.ts', 'bun build --print x <<< "$x"', 'echo "$x" | bun build -e x -p ./p.ts'])("%s holds", (line) => {
    expect(held(line).length).toBeGreaterThan(0);
    expect(heldDocs(line).length).toBeGreaterThan(0);
  });
});
