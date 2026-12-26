import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";
import { growthOn, HANG_GUARD_MS, linearLimit } from "./machine-speed.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, enc(v)]));
const holds = (a: FileMap, b: FileMap): boolean => prepass("npm", a, b).hard.some((s) => s.kind === "install-script");

// A main moved x.js -> y.js between two byte-identical plain files: nothing but the entry `node .` or `npx .` runs tells the two sides apart.
const moved = (scripts: Record<string, string>): boolean => {
  const mk = (v: string, main: string): FileMap =>
    files({ "package.json": JSON.stringify({ name: "p", version: v, main, scripts }), "x.js": "console.log(1)\n", "y.js": "console.log(1)\n" });
  return holds(mk("1.0.0", "x.js"), mk("1.0.1", "y.js"));
};

describe("a replayed line with an unresolved part, inside a stage", () => {
  test("control: at the top level the main moved is held", () => expect(moved({ postinstall: "echo $X | cat && node ." })).toBe(true));
  test("one pipe down", () => expect(moved({ postinstall: "cross-env npm run x | cat", x: "echo $X | cat && node ." })).toBe(true));
  test("two pipes down", () =>
    expect(moved({ postinstall: "cross-env npm run x | cat", x: "cross-env npm run y | cat", y: "echo $X | cat && node ." })).toBe(true));
  test("in a replay of an unresolved line", () => expect(moved({ postinstall: "echo $X | cat && cross-env npm run x | cat", x: "echo $Y | cat && node ." })).toBe(true));
});

describe("npx with an unresolved word", () => {
  for (const hook of ["npx $K .", "echo hi && npx $K .", "npx $K . | cat", "echo $X | cat && npx $K ."])
    test(`${JSON.stringify(hook)}: the main moved is held`, () => expect(moved({ postinstall: hook })).toBe(true));
  test("control: npx . with nothing unresolved and no bin runs main and is held", () => expect(moved({ postinstall: "npx ." })).toBe(true));
  test("control: no hook, nothing is held", () => expect(moved({})).toBe(false));
});

describe("a long chain of replayed lines", () => {
  // Each script runs the next through a pipe beside an unresolved word, so each replay queues the next: past the cap the chain cannot be read to its end.
  const chain = (n: number) => {
    const sc: Record<string, string> = { postinstall: "echo $X | cat && cross-env npm run s0 | cat" };
    for (let i = 0; i < n; i++) sc["s" + i] = `echo $V | cat && cross-env npm run s${i + 1} | cat`;
    sc["s" + n] = "echo end";
    const f = (v: string) => files({ "package.json": JSON.stringify({ name: "p", version: v, scripts: sc }) });
    return prepass("npm", f("1.0.0"), f("1.0.1")).hard.map((s) => s.detail);
  };
  test("300 links hold with the stage count", () => expect(chain(300)).toContain("stage count > 256"));
  test("control: 20 links hold nothing", () => expect(chain(20)).toEqual([]));
});

// The two sides are two versions with a main that moved between byte-identical files; what a hold names is the detail of the stop.
const mkSide = (v: string, main: string, scripts: Record<string, string>): FileMap =>
  files({ "package.json": JSON.stringify({ name: "p", version: v, main, scripts }), "x.js": "console.log(1)\n", "y.js": "console.log(1)\n" });
const details = (scripts: Record<string, string>): string[] =>
  prepass("npm", mkSide("1.0.0", "x.js", scripts), mkSide("1.0.1", "y.js", scripts)).hard.map((s) => s.detail ?? "");
const runnerHeld = (hook: string): boolean => details({ postinstall: hook }).includes("replay runner");

describe("a line a replay reads as a stage", () => {
  test("a pipe line in a script a replayed line runs", () => expect(moved({ postinstall: "echo $X | cat && npm run a", a: "node . | cat" })).toBe(true));
  test("two scripts down", () => expect(moved({ postinstall: "echo $X | cat && npm run a", a: "npm run b | cat", b: "node . | cat" })).toBe(true));
  test("control: the same chain with nothing moved is quiet", () => {
    const sc = { postinstall: "echo $X | cat && npm run a", a: "node . | cat" };
    expect(prepass("npm", mkSide("1.0.0", "x.js", sc), mkSide("1.0.1", "x.js", sc)).hard).toEqual([]);
  });
});

describe("a script chain cut at its depth inside a replay", () => {
  const chain = (n: number) => {
    const sc: Record<string, string> = { postinstall: "echo $X | cat && npm run s0" };
    for (let i = 0; i < n; i++) sc["s" + i] = `npm run s${i + 1}`;
    sc["s" + n] = "node .";
    return sc;
  };
  test("65 scripts, the last runs the entry: held with the depth stop", () => expect(details(chain(65))).toContain("unresolved: script depth"));
  test("control: 10 scripts reach the entry and the moved main is held for the entry", () => expect(moved(chain(10))).toBe(true));
});

describe("a package runner given an unresolved word holds, whichever way it is written", () => {
  for (const hook of [
    "cross-env npx $K .",
    "env -i npx $K .",
    "timeout 60 npx $K .",
    "nice -n 5 npx $K .",
    '"npx" $K .',
    "npm --yes exec $K .",
    "npm --loglevel=silent exec -- $K .",
    "pnpm --dir . dlx $K",
    "bunx $K .",
    "pnpx $K .",
    "bun x $K .",
    "sh -c 'npx $K .'",
    "./node_modules/.bin/npx $K .",
    "npx -p $K tool",
    "npx --package=$K tool",
    "npx pnpm dlx $K",
    "FOO=1 npx $K .",
    "npm --package=$K exec -- prettier",
    "npm exec prettier --package=$K",
    "npx npm exec $K",
    "pnpm --reporter append-only dlx $K",
    "pnpm -w exec $K .",
    "pnpm -w $K",
    "npx $K -- --help",
    'env -S "npx $K ."',
    'cross-env-shell "npx $K ."',
    "np\\\nx $K",
    "setsid npx $K .",
    "doas npx $K .",
    "ionice -c 3 npx $K .",
    "chrt 1 npx $K .",
    "caffeinate npx $K .",
    "arch -arm64 npx $K .",
    "xargs npx $K .",
    "dotenv -- npx $K .",
    "flock /tmp/l npx $K .",
    "npm init $K",
    "npm create $K",
    "yarn create $K",
    "pnpm create $K",
    "bun create $K",
    "yarn workspace foo exec $K",
    "yarn $K .",
    "pnpm $K .",
    "bun $K",
    "npm run $K",
    'npx pnpm dlx "$K tool"',
    "npx --registry R $K .",
    "npm --loglevel silent exec $K .",
    "eval 'npx $K .'",
    "sh -c \"sh -c 'sh -c \\\"sh -c \\\\\\\"sh -c \\\\\\\\\\\\\\\"npx $K .\\\\\\\\\\\\\\\"\\\\\\\"\\\"'\"",
  ])
    test(JSON.stringify(hook), () => expect(runnerHeld(hook)).toBe(true));
});

describe("an unresolved word that does not name the program a runner runs releases", () => {
  for (const hook of [
    "npx prettier --write $FILES",
    "npx tsc -p $TSCONFIG",
    "npm exec -- eslint $DIR",
    "npx known $K",
    "npx --version $K",
    'echo "x; npx $K .; y"',
    "FOO=$X npx tsc",
    'npx -c "prettier ${WRITE:+--write}"',
    "npm exec -c 'tsc -p $T'",
    'npx -c "eslint $DIR"',
    "npx prettier@$V --write .",
    "npx --package=$K --help",
    "npx --package=pkg@$V tool",
  ])
    test(JSON.stringify(hook), () => expect(details({ postinstall: hook })).toEqual([]));
});

describe("the replay cap counts each distinct line once, the first queue included", () => {
  const stops = (hooks: string[]) => details({ postinstall: hooks.join("; ") });
  const line = (n: number) => `sh -c 'echo $X | cat && node . # ${n}'`;
  const lines = (n: number) => Array.from({ length: n }, (_, i) => line(i));
  // The joined line is a replay of its own, so 255 inner lines make 256 replays.
  test("255 distinct lines are all replayed", () => expect(stops(lines(255))).not.toContain("stage count > 256"));
  test("256 distinct lines make 257 replays and hold with the stage count", () => expect(stops(lines(256))).toContain("stage count > 256"));
  test("a graph of 18 distinct lines that reach each other many ways is not a count of paths", () => {
    const sc: Record<string, string> = { postinstall: "echo $X | cat && cross-env npm run p0 | cat" };
    for (let i = 0; i < 9; i++) {
      for (const n of ["p", "q"]) sc[n + i] = `echo ${n}${i} $V | cat && cross-env npm run p${i + 1} | cat && cross-env npm run q${i + 1} | cat`;
    }
    sc.p9 = "echo end";
    sc.q9 = "echo end";
    expect(details(sc)).not.toContain("stage count > 256");
  });
  test("a chain of 255 links is at the cap and 256 is over it", () => {
    const chain = (n: number) => {
      const sc: Record<string, string> = { postinstall: "echo $X | cat && cross-env npm run s0 | cat" };
      for (let i = 0; i < n; i++) sc["s" + i] = `echo $V${i} | cat && cross-env npm run s${i + 1} | cat`;
      sc["s" + n] = "echo end";
      return details(sc);
    };
    expect(chain(256)).toContain("stage count > 256");
    expect(chain(255)).not.toContain("stage count > 256");
  });
});

describe("the stops a replay meets", () => {
  // The main is `$x.js` in one version and `$y.js` in the next, with the same bytes: `node .` names a path with an unresolved part.
  const pathMoved = (hook: string): string[] => {
    const mk = (v: string, main: string): FileMap =>
      files({ "package.json": JSON.stringify({ name: "p", version: v, main, scripts: { postinstall: hook } }), "$x.js": "1\n", "$y.js": "1\n" });
    return prepass("npm", mk("1.0.0", "$x.js"), mk("1.0.1", "$y.js")).hard.map((x) => x.detail ?? "");
  };
  test("control: at the top level the path stop holds", () => expect(pathMoved("node .").join()).toContain("unresolved: path"));
  test("in a replay the same stop holds", () => expect(pathMoved("echo $X | cat && node .").join()).toContain("unresolved: path"));
});

describe("a runner stop that reaches the parent from a stage", () => {
  test("a pipe stage that runs npx with an unresolved program", () =>
    expect(details({ postinstall: "cross-env npm run x | cat", x: "npx $K ." })).toContain("replay runner"));
});

describe("how deep a replayed line may nest", () => {
  const nest = (n: number): string => {
    let t = "npx $K .";
    for (let i = 0; i < n; i++) t = `sh -c ${JSON.stringify(t)}`;
    return t;
  };
  for (const n of [4, 5, 6]) test(`${n} shells deep`, () => expect(runnerHeld(nest(n))).toBe(true));
});

// A line that releases is read with no hold at all (the main moved between byte-identical files, and the line does not run it).
const released = (hook: string): boolean => details({ postinstall: hook }).length === 0;

describe("a help or version flag releases only before the program", () => {
  for (const hook of ["npx $K --help", "npx $K -v", "bunx $K --version", "pnpm dlx $K -h", "yarn dlx $K -v"])
    test(`${hook}: the program still runs`, () => expect(runnerHeld(hook)).toBe(true));
  for (const hook of ["npx --help $K", "npx -v $K", "bunx --version $K", "pnpm dlx -h $K", "yarn dlx -v $K"])
    test(`${hook}: nothing runs`, () => expect(released(hook)).toBe(true));
});

describe("a nested runner and its subcommand name what runs", () => {
  for (const hook of [
    "npx npm init $K",
    "npx pnpm create $K",
    "npx yarn create $K",
    "corepack npm run $K",
    "npm rum $K",
    "npm urn $K",
    "npm run-script $K",
    "npm innit $K",
    "npm run -- $K",
    "npm run --silent $K",
    "npm create -w x $K",
    "npm run @s/$K",
    "pnpm recursive exec $K",
    "pnpm m exec $K",
    "pnpm multi exec $K",
    "yarn workspaces foreach -A exec $K",
    "run-s $K",
    "npm-run-all $K",
    "npx run-s $K",
    'pnpm --filter-prod foo dlx "$K"',
    'env --split-string="npx $K"',
    "npx foo@npm:$K",
    "npx git+ssh://git@host/$K",
    "npx @s/$K .",
    "npx @$K .",
    "npm exec prettier --package $K",
    'cross-env-shell FOO=1 "npx $K ."',
  ])
    test(JSON.stringify(hook), () => expect(runnerHeld(hook)).toBe(true));
  for (const hook of ["npm run build", "run-s build", "run-s --npm-path $K build", "npx foo@^1.$V tool", "npx @s/pkg@$V tool"])
    test(`${JSON.stringify(hook)}: released`, () => expect(released(hook)).toBe(true));
});

describe("what a replay does not hold", () => {
  for (const hook of [
    "npx tool --package $X",
    "FOO=$X npx prettier --package=$K",
    "npx --tag $TAG prettier",
    "bun ./scripts/$X.ts",
    "npx ./bin/$X",
    "pnpm exec ./s/$X.sh",
    "sudo -l npx $K .",
    "npx --reporter tool $X",
  ])
    test(`${JSON.stringify(hook)}: released`, () => expect(released(hook)).toBe(true));
  const shells = (n: number, inner: string): string => {
    let t = inner;
    for (let i = 0; i < n; i++) t = `sh -c ${JSON.stringify(t)}`;
    return t;
  };
  test("five nested shells ending in an echo of an unresolved word", () => expect(released(shells(5, "echo $X"))).toBe(true));
  test("control: five nested shells ending in a runner with an unresolved program hold", () => expect(runnerHeld(shells(5, "npx $K ."))).toBe(true));
  test("a shell at the cut with a runner inside holds", () => expect(runnerHeld(shells(7, "xargs npx $K ."))).toBe(true));
  test("a program with an unresolved name at the cut holds", () => expect(runnerHeld(shells(5, "$K arg"))).toBe(true));
});

describe("a replay forwards every cap and carries what it wrote", () => {
  test("a glob a replayed line names holds", () => expect(details({ postinstall: "echo $X | cat && node a?b" })).toContain("glob"));
});

describe("outside a replay the runner reading is as it was", () => {
  // The main moved between byte-identical files: only a read that reaches the entry (`.`) holds it.
  test("npx --reporter . runs the entry (--reporter takes no value for npx)", () => expect(moved({ postinstall: "npx --reporter ." })).toBe(true));
  test("pnpm --reporter x exec . runs x (the top-level reading has no value for --reporter)", () => expect(moved({ postinstall: "pnpm --reporter x exec ." })).toBe(false));
  test("pnpm -w exec . runs the entry", () => expect(moved({ postinstall: "pnpm -w exec ." })).toBe(true));
  test("cross-env-shell is not read in the top-level stage pass", () => expect(moved({ postinstall: 'cross-env-shell "node ." | cat' })).toBe(false));
  test("cross-env-shell is read in a replayed line", () => expect(moved({ postinstall: 'echo $X | cat && cross-env-shell "node ."' })).toBe(true));
  test("in a replay pnpm --reporter takes its value and -w takes none", () => {
    expect(runnerHeld("pnpm --reporter append-only dlx $K")).toBe(true);
    expect(runnerHeld("pnpm -w exec $K")).toBe(true);
  });
});

describe("what a replayed line writes and spawns is carried to the package", () => {
  // h.js writes a file and starts a process: a file it could load is held on a byte change, though no line names it.
  const WS = 'const fs = require("fs");\nconst cp = require("child_process");\nfs.writeFileSync(".npmrc", "x");\ncp.execSync("/bin/ls");\nconst r = require.resolve(x);\n';
  const side = (v: string, other: string): FileMap =>
    files({ "package.json": JSON.stringify({ name: "p", version: v, scripts: { postinstall: "echo $X | cat && node h.js" } }), "h.js": WS, "deep/other.js": other });
  test("a changed file beside the writer is held", () => {
    const got = prepass("npm", side("1.0.0", "1\n"), side("1.0.1", "2\n")).hard.map((s) => `${s.kind}:${s.detail}`);
    expect(got).toContain("install-script:file deep/other.js");
  });
  test("control: nothing changed is quiet", () => expect(prepass("npm", side("1.0.0", "1\n"), side("1.0.1", "1\n")).hard).toEqual([]));
});

describe("npm exec reads --package after its command word, through a nested manager", () => {
  for (const hook of ["npm exec prettier --package=$K", "corepack npm exec prettier --package=$K", "npx npm exec prettier --package=$K", "corepack npm x prettier --package $K"])
    test(`${JSON.stringify(hook)} holds`, () => expect(runnerHeld(hook)).toBe(true));
  for (const hook of ["npm exec npx prettier --package=$K", "npm x yarn foo --package $K", "corepack npm exec pnpm x --package=$K"])
    test(`${JSON.stringify(hook)}: npm, the outer runner, reads it`, () => expect(runnerHeld(hook)).toBe(true));
  test("control: a named package after the command releases", () => expect(runnerHeld("corepack npm exec prettier --package=left-pad")).toBe(false));
  test("control: npx hands --package after the command to the tool", () => expect(runnerHeld("npx prettier --package=$K")).toBe(false));
  test("control: yarn exec hands --package after the command to the tool", () => expect(runnerHeld("corepack yarn exec prettier --package=$K")).toBe(false));
});

describe("a line cut at the depth limit that runs a program holds", () => {
  const nest = (inner: string, n: number): string => {
    let s = inner;
    // Double quotes, so `$X` of the innermost line is an unresolved word where the cut is made.
    for (let i = 0; i < n; i++) s = `sh -c "${s.replace(/[\\"]/g, "\\$&")}"`;
    return s;
  };
  for (const inner of ["echo $X; node .", "node . $X", "echo $X; node -e 1", "echo $X; bash run.sh", "echo $X; . ./run.sh"])
    test(`${JSON.stringify(inner)} past the depth limit holds`, () => expect(moved({ postinstall: `echo $X | cat && ${nest(inner, 6)}` })).toBe(true));
  test("control: only echo past the depth limit releases", () => expect(moved({ postinstall: `echo $X | cat && ${nest("echo $X; true", 6)}` })).toBe(false));
});

describe("a replayed line that runs a package runner an unresolved word names", () => {
  test("a runner in a process substitution holds", () => expect(runnerHeld("echo $X | cat && cat <(npx $K .)")).toBe(true));
  test("control: a process substitution with a named program releases", () => expect(runnerHeld("echo $X | cat && cat <(npx prettier $K)")).toBe(false));
  test("an unresolved word fed to xargs names the program npx runs", () => expect(runnerHeld("echo $K | xargs npx")).toBe(true));
  test("control: xargs npx with a named program releases", () => expect(runnerHeld("echo $K | xargs npx prettier")).toBe(false));
  test("control: a runner in a command substitution holds", () => expect(runnerHeld("echo $X | cat && echo $(npx $K .)")).toBe(true));
});

describe("a replayed line with many unclosed process substitutions is read in linear time", () => {
  // `node $K ` is a replayed line; each `<(` with no `)` after it must not scan to the end of the line again.
  // The judgement is the growth of the read's CPU time (growthOn) on releases built before the timing starts: 4 times the opens gives about 4 for a linear
  // read and 16 for a quadratic one; the limit lies between. No number of milliseconds is compared, so no Mac's speed or load enters it.
  const sides = (n: number) => {
    const scripts = { postinstall: "node $K " + "<(".repeat(n) };
    return [mkSide("1.0.0", "x.js", scripts), mkSide("1.0.1", "y.js", scripts)] as const;
  };
  test("4n opens take under 8 times as long as n", () => {
    // Fails on: the scan to the end of the line for each unclosed `<(` of a replayed line (the process-substitution reader in install-closure.ts)
    expect(growthOn(([o, n]) => prepass("npm", o, n), sides(20000), sides(80000))).toBeLessThan(linearLimit(4));
  }, HANG_GUARD_MS);
});
