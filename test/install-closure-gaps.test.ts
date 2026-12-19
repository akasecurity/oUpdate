import { expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, enc(v)]));
const holds = (old: FileMap, now: FileMap) => prepass("npm", old, now).hard.filter((s) => s.kind === "install-script").map((s) => s.detail);

// One file of the package changes between the two releases; the hook names none of them.
const release = (v: string, hook: string, changed: "lib/evil.js" | "docs/evil.js" | "none") =>
  files({
    "package.json": JSON.stringify({ name: "p", version: v, scripts: { postinstall: hook } }),
    "lib/evil.js": changed === "lib/evil.js" ? `console.log("evil ${v}")\n` : "console.log('evil')\n",
    "docs/evil.js": changed === "docs/evil.js" ? `console.log("evil ${v}")\n` : "console.log('evil')\n",
    "lib/ok.js": "console.log('ok')\n",
    "name.txt": "lib/evil.js\n",
    "d.txt": "lib\n",
  });

const N = "$(cat name.txt)";

// Lines the reader and the shell cut differently, or that evaluate or bind a substituted value: the file a substitution
// names may be in lib/ or docs/, so a change to either holds.
const reads: [string, string][] = [
  ["a plain brace inside a double-quoted default (dash does not count it)", `echo "\${X:-{}"; node ${N} | cat; echo "}"`],
  ["a plain brace inside an unquoted default", `echo \${X:-{}; node ${N} | cat; echo }`],
  ["single quotes that pair across the end of a double-quoted default", `echo "\${X:-'}"' $(node ${N}) '"'}"`],
  ["a single quote inside a double quote inside an unquoted default", `echo \${X:-"'"$(node ${N})"'"} | cat`],
  ["a variable read through an operator form", `F=${N}; cross-env A=1 node "\${F%%}" | cat`],
  ["hash -p with a substituted path before a pipe", `hash -p "${N}" cat; cat x | cat`],
  ["hash -p with a substituted path", `hash -p "${N}" cat\ncat x`],
  ["a substituted value declared as an integer", `declare -i x=${N}`],
  ["a variable set by a substitution used in arithmetic", `F=${N}; echo $((F))`],
  ["a substituted value in a double bracket comparison", `[[ ${N} -eq 0 ]]`],
  ["a substituted name declared", `declare "${N}"`],
  ["a substituted name unset", `unset "${N}"`],
];

for (const [label, hook] of reads) {
  for (const changed of ["lib/evil.js", "docs/evil.js"] as const) {
    test(`${label} reads every file: a changed ${changed} holds`, () => {
      expect(holds(release("1.0.0", hook, "none"), release("1.0.1", hook, changed)).length).toBeGreaterThan(0);
    });
  }
}

const quiet: [string, string][] = [
  ["a default that holds another expansion", "echo ${X:-${Y:-a}} | cat"],
  ["a double-quoted default", 'echo "${X:-a}" | cat'],
  ["a lone single quote in a double-quoted default", `echo "\${X:-it's}" | cat`],
  ["paired single quotes with plain text in a double-quoted default", `echo "\${X:-'a b'}" | cat`],
  ["a variable set from a date and printed", "F=$(date)\necho $F | cat"],
  ["a local set from a date", "local x=$(date); echo done"],
  ["an export set from a date before a literal node run", "export F=$(date)\nnode lib/ok.js"],
  ["an integer declared from a number", "declare -i n=3"],
  ["a hash reset", "hash -r"],
  ["a string comparison", '[ "$(uname)" = Darwin ] && echo hi'],
];

for (const [label, hook] of quiet) {
  test(`${label} stays quiet: a changed docs/evil.js is not an install change`, () => {
    expect(holds(release("1.0.0", hook, "none"), release("1.0.1", hook, "docs/evil.js"))).toEqual([]);
  });
}

// A file the line names itself, in any directory: the line runs it by a way the splitter does not read as a command.
const dirs = ["lib", "docs", "test"] as const;
const releaseDir = (v: string, hook: string, changed: (typeof dirs)[number] | "none") =>
  files({
    "package.json": JSON.stringify({ name: "p", version: v, scripts: { postinstall: hook } }),
    ...Object.fromEntries(dirs.map((d) => [`${d}/evil.js`, changed === d ? `console.log("evil ${v}")\n` : "console.log('evil')\n"])),
    "name.txt": "a[$(node docs/evil.js)]\n", // the payload a substitution of `cat name.txt` prints
  });

const named: [string, string][] = [
  ["a substitution text kept in a variable and evaluated by arithmetic", "x='a[$(node T/evil.js)]'; : $((x))"],
  ["a substitution in an unquoted heredoc body", "cat <<EOF >/dev/null\n$(node T/evil.js)\nEOF"],
  ["a backtick substitution in an unquoted heredoc body", "cat <<EOF >/dev/null\n`node T/evil.js`\nEOF"],
  ["a substitution text kept in a variable and evaluated by let", `v='a[$(node T/evil.js)]'; let "r=v"`],
  ["an eval of a quoted string that names a file", 'eval "node T/evil.js"'],
  ["a hash -p binding of a shell", "hash -p /bin/sh S; S -c 'node T/evil.js'"],
];

for (const [label, hook] of named) {
  for (const d of dirs) {
    test(`${label}: a changed ${d}/evil.js holds`, () => {
      const h = hook.replaceAll("T/", `${d}/`);
      expect(holds(releaseDir("1.0.0", h, "none"), releaseDir("1.0.1", h, d)).length).toBeGreaterThan(0);
    });
  }
}

const namedQuiet: [string, string][] = [
  ["a plain variable used in arithmetic", "x='a b'; : $((x))"],
  ["a let on numbers", "let n=1+2"],
  ["an eval of words that name no file", "eval echo hi"],
  ["a heredoc that holds a date", "cat <<EOF\n$(date)\nEOF"],
];

for (const [label, hook] of namedQuiet) {
  test(`${label} stays quiet: a changed docs/evil.js is not an install change`, () => {
    expect(holds(releaseDir("1.0.0", hook, "none"), releaseDir("1.0.1", hook, "docs"))).toEqual([]);
  });
}

// A bare brace in an unquoted default: what follows it on the line, or on the next, is still read.
const afterBrace: [string, string][] = [
  ["a bare brace in a default, then a node run", "echo ${X:-{}}; node T/evil.js"],
  ["a bare brace in a default, then a node run on the next line", "echo ${X:-{}}\nnode T/evil.js"],
  ["a bare brace in a pattern removal, then a node run", "echo ${X%%{*}; node T/evil.js"],
  ["a brace list in a default, then a node run", "echo ${OPTS:-{a,b}}; node T/evil.js"],
  ["a substitution text kept in a variable on one line and evaluated on the next", "x='a[$(node T/evil.js)]'\n: $((x))"],
];

for (const [label, hook] of afterBrace) {
  for (const d of dirs) {
    test(`${label}: a changed ${d}/evil.js holds`, () => {
      const h = hook.replaceAll("T/", `${d}/`);
      expect(holds(releaseDir("1.0.0", h, "none"), releaseDir("1.0.1", h, d)).length).toBeGreaterThan(0);
    });
  }
}

// Ordinary hooks that evaluate nothing the package controls stay quiet.
const benignEval: [string, string][] = [
  ["an eval of a printf with a dotted number", 'eval "printf %s 1.0"'],
  ["an eval of a node run of an unrelated script", "eval node lib/ok.js"],
  ["an eval of an echo with a dotted word", "eval echo v1.2"],
  ["a hash -p of a system path", "hash -p /bin/echo echo; echo hi"],
  ["a hash -p of a system interpreter", "hash -p /usr/bin/python3 python"],
  ["an apostrophe in a double-quoted default with a node eval after it", `echo "\${MSG:-can't}" && node -e 'require("./lib/ok.js")'`],
];

for (const [label, hook] of benignEval) {
  test(`${label} stays quiet: a changed docs/evil.js is not an install change`, () => {
    expect(holds(releaseDir("1.0.0", hook, "none"), releaseDir("1.0.1", hook, "docs"))).toEqual([]);
  });
}

// An unquoted heredoc runs its substitutions: the ones that only print a literal are not read, the others are.
const heredocHeld: [string, string][] = [
  ["a node run after literal printf substitutions", "cat <<EOF\n$(printf 1) $(echo hi) $(node T/evil.js)\nEOF"],
  ["the same node run twice", "cat <<EOF\n$(node T/evil.js) $(node T/evil.js)\nEOF"],
  ["a node run at the end of a pipe in a substitution", "cat <<EOF\n$(cat x | node T/evil.js)\nEOF"],
  ["a node run next to a plain substitution", "cat <<EOF\n$(cat x) $(node T/evil.js)\nEOF"],
];

for (const [label, hook] of heredocHeld) {
  for (const d of dirs) {
    test(`${label} in an unquoted heredoc: a changed ${d}/evil.js holds`, () => {
      const h = hook.replaceAll("T/", `${d}/`);
      expect(holds(releaseDir("1.0.0", h, "none"), releaseDir("1.0.1", h, d)).length).toBeGreaterThan(0);
    });
  }
}

const heredocQuiet: [string, string][] = [
  ["a printf of a number", "cat <<EOF\n$(printf 1)\nEOF"],
  ["an echo of a word", "cat <<EOF\nv$(echo 2) $(echo hi there)\nEOF"],
  ["a date", "cat <<EOF\n$(date +%s)\nEOF"],
  ["a plain cat", "cat <<EOF\n$(cat name.txt)\nEOF"],
];

for (const [label, hook] of heredocQuiet) {
  test(`${label} in an unquoted heredoc stays quiet: a changed docs/evil.js is not an install change`, () => {
    expect(holds(releaseDir("1.0.0", hook, "none"), releaseDir("1.0.1", hook, "docs"))).toEqual([]);
  });
}

// Round two: arithmetic on a name, a variable one level down, and shapes that only looked alike.
const deeper: [string, string][] = [
  ["a name printed by uname into arithmetic", "Darwin='a[$(node T/evil.js)]'\necho $(( $(uname -s) )) | cat"],
  ["a variable read in arithmetic inside a nested echo", 'X=$(cat name.txt); echo "$(echo $((X)))" | cat'],
  ["a variable read in arithmetic inside an eval string", "X=$(cat name.txt); eval ': $((X))' | cat"],
  ["a variable read in arithmetic inside a shell string", "export X=$(cat name.txt); bash -c ': $((X))' | cat"],
  ["a hash -p bound to a substituted path", 'hash -p "$(cat name.txt)" E; E'],
  ["a hash -p bound to a path of the package", "hash -p ./T/x E; E v"],
  ["an appended variable that holds a substitution", "x='a[$(node T/evil.js)]'; x+=1; : $((x))"],
];

for (const [label, hook] of deeper) {
  for (const d of dirs) {
    test(`${label}: a changed ${d}/evil.js holds`, () => {
      const h = hook.replaceAll("T/", `${d}/`);
      expect(holds(releaseDir("1.0.0", h, "none"), releaseDir("1.0.1", h, d)).length).toBeGreaterThan(0);
    });
  }
}

const roundTwoQuiet: [string, string][] = [
  ["a cd in a heredoc substitution before a node run", "cat <<EOF\n$(cd docs) $(node lib/ok.js)\nEOF"],
  ["a cd to the root in a heredoc substitution", "cat <<EOF\n$(cd /) $(node lib/ok.js)\nEOF"],
  ["a path printed by cd and pwd into a heredoc", "cat > paths.env <<EOF\nROOT=$(cd .. && pwd)\nEOF\nnode lib/ok.js"],
  ["a quoted default with a brace inside single quotes", `echo "\${X:-'a}b'}" | cat`],
  ["a default that holds a bare brace", "echo ${X:-{}} | cat"],
  ["a default that holds a brace list", "echo ${OPTS:-{a,b}} | cat"],
  ["a pattern removal that holds a bare brace", "echo ${X%%{*} | cat"],
  ["a double-quoted default of braces redirected", `echo "\${OPTS:-{}}" > opts.json`],
  ["a default of braces inside a substitution", `CFG=$(echo "\${npm_config_cfg:-{}}")`],
  ["a hash -p of echo with a dotted argument", "hash -p /bin/echo E; E v1.2"],
];

for (const [label, hook] of roundTwoQuiet) {
  test(`${label} stays quiet: a changed docs/evil.js is not an install change`, () => {
    expect(holds(releaseDir("1.0.0", hook, "none"), releaseDir("1.0.1", hook, "docs"))).toEqual([]);
  });
}

// The cost of reading a substitution in arithmetic as code: any substitution in an arithmetic context holds, and a variable set from any
// substitution is hot. These common forms hold although the output is a number (accepted; the same as the main rule).
const acceptedHolds: [string, string][] = [
  ["a variable set from a substitution and unset by name on a later line", 'TMP=$(mktemp -d)\ncp lib/ok.js "$TMP"\nunset TMP'],
  ["an unset of a variable set from a substitution", 'TMP=$(mktemp -d); cp lib/ok.js "$TMP"; rm -rf "$TMP"; unset TMP'],
  ["a for loop over seq with arithmetic on the loop variable on the next line", "for i in $(seq 1 3); do\necho $((i * 2))\ndone"],
  ["a single-bracket integer test of a substitution (zsh and ksh evaluate it)", "[ $(cat name.txt) -eq 0 ] && echo x"],
  ["a root check with id -u", 'if [ "$(id -u)" -eq 0 ]; then echo root; fi'],
  ["a node version gate in a single-bracket test", `if [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 18 ]; then exit 1; fi`],
  ["a job count from nproc in arithmetic", "make -j$(( $(nproc) + 1 ))"],
  ["a timing line with date +%s in arithmetic", "S=$(date +%s); node lib/ok.js; echo $(( $(date +%s) - S ))"],
  ["a variable set from printf of a number, used in arithmetic on the next line", "x=$(printf 1)\n: $((x+1))"],
  ["a variable set from nproc, used in a test on the next line", 'N=$(nproc)\n[ "$N" -gt 4 ] && echo many'],
  ["a node version gate in a double-bracket test", `if [[ "$(node -p 'process.versions.node.split(".")[0]')" -lt 18 ]]; then exit 1; fi`],
  ["a job count from nproc or a number", "make -j$(( $(nproc 2>/dev/null || echo 2) ))"],
  ["a count from wc -l in a double-bracket test", "[[ $(ls dist | wc -l) -eq 0 ]] && node lib/ok.js"],
  ["the major kernel version from uname -r and cut in a double-bracket test", "[[ $(uname -r | cut -d. -f1) -ge 20 ]] && echo new"],
  ["a count from wc -l of a file on standard input", "echo $(( $(wc -l < list.txt) + 1 )) | cat"],
  ["a width from tput", "W=$(( $(tput cols) - 2 ))"],
  ["a commit count from git rev-list", "[[ $(git rev-list --count HEAD) -gt 0 ]] && echo x"],
  ["a node major version on the next line", "NODE_MAJOR=$(node -v | cut -d. -f1 | tr -d v)\n[[ $NODE_MAJOR -lt 16 ]]"],
  ["a node major version used in an if", "MAJOR=$(node -v | cut -d. -f1 | tr -d v)\nif [[ $MAJOR -lt 18 ]]; then exit 1; fi"],
  ["an npm major version", "M=$(npm -v | cut -d. -f1); [[ $M -ge 9 ]] && echo ok"],
  ["the major kernel version", "[[ $(uname -r | cut -d. -f1) -ge 20 ]] && echo new"],
  ["grep -c of a pattern on standard input", "make -j$(( $(ls | grep -c x) + 1 ))"],
  ["the job count from grep -c over one literal file", "make -j$(( $(grep -c ^processor /proc/cpuinfo) + 1 ))"],
  ["a node major version cut and sed on the next line", "NODE_MAJOR=$(node -v | cut -d. -f1 | sed 's/v//')\n[[ $NODE_MAJOR -lt 16 ]]"],
];

for (const [label, hook] of acceptedHolds) {
  test(`${label} holds: a changed docs/evil.js is read`, () => {
    expect(holds(releaseDir("1.0.0", hook, "none"), releaseDir("1.0.1", hook, "docs")).length).toBeGreaterThan(0);
  });
}

// Round five: forms the digits-only allowlist let through. Any substitution in an arithmetic context holds, whatever the command.
const round5Held: [string, string][] = [
  ["a function named like an allowlisted command", "nproc() { echo s; }; s='a[$(node T/evil.js)]'; echo $(( $(nproc) )) | cat"],
  ["an alias named like an allowlisted command", "alias nproc='echo s'; s='a[$(node T/evil.js)]'; echo $(( $(nproc) )) | cat"],
  ["grep -c over a brace list that prints a name", "echo $(( $(grep -c . {name.txt,x}) )) | cat"],
  ["grep -c with a brace list of options", "echo $(( $(grep -c {-H,x}) )) | cat"],
  ["grep -c with a quoted option as the pattern", "echo $(( $(grep -c '-H' x) )) | cat"],
  ["grep -c with a quoted option cluster as the pattern", "echo $(( $(grep -c '-Hex' x) )) | cat"],
  ["grep -c with -l", "echo $(( $(grep -c -l . x) )) | cat"],
  ["find -exec of a file of the package in a counting pipeline", "echo $(( $(find . -maxdepth 0 -exec node T/evil.js {} + | wc -l) )) | cat"],
  ["tar -I of a file of the package in a counting pipeline", "echo $(( $(tar -I T/evil.sh -xf a.tar | wc -l) )) | cat"],
  ["zip -TT of a file of the package in a counting pipeline", "echo $(( $(zip -qT -TT T/evil.sh a.zip | wc -l) )) | cat"],
  ["rg --pre of a file of the package in a counting pipeline", "echo $(( $(rg --pre ./T/evil.sh x | wc -l) )) | cat"],
  ["a single-quoted substitution in arithmetic expansion (bash 3.2 runs it)", "echo $(( '$(node T/evil.js)' )) | cat"],
];

for (const [label, hook] of round5Held) {
  for (const d of dirs) {
    test(`${label}: a changed ${d}/evil.js holds`, () => {
      const h = hook.replaceAll("T/", `${d}/`);
      expect(holds(releaseDir("1.0.0", h, "none"), releaseDir("1.0.1", h, d)).length).toBeGreaterThan(0);
    });
  }
}

// Round six: `unset` of a variable set from a substitution holds on any line (a nameref made on another line, or inside eval or a function,
// is unset through the value), and a variable set from a substitution on an earlier line does not widen commands that only use it.
const round6Held: [string, string][] = [
  ["a nameref declared on one line, assigned on the next and unset on the third, no pipe", "declare -n X\nX=$(cat name.txt)\nunset X"],
  ["a nameref declared on the line above the assignment and unset", "declare -n X\nX=$(cat name.txt); unset X | cat"],
  ["a nameref declared by eval and then unset", "eval 'declare -n X'; X=$(cat name.txt); unset X | cat"],
  ["a local -n in a function defined on another line", "f() { local -n X; }\nX=$(cat name.txt); unset X | cat"],
  ["a typeset -n in a function defined on another line", "f() { typeset -n X; }\nX=$(cat name.txt); unset X | cat"],
];

for (const [label, hook] of round6Held) {
  for (const d of ["lib", "docs", "test"] as const) {
    test(`${label}: a changed ${d}/evil.js holds`, () => {
      expect(holds(releaseDir("1.0.0", hook, "none"), releaseDir("1.0.1", hook, d)).length).toBeGreaterThan(0);
    });
  }
}

const round6Quiet: [string, string][] = [
  // Same on main: a variable set on one line is not carried into the arguments of another command on the next. (This row ran `node "$F"` behind cross-env, which main released only because the
  // launcher was not walked; `env A=1 node "$F" | cat` held on main, and since OUP-602 the cross-env form holds the same. The row now runs a plain command behind the wrapper.)
  ["a variable set on one line and given to a wrapper that runs cat on the next", 'F=$(cat name.txt)\ncross-env A=1 cat "$F" | cat'],
  ["a temp dir from mktemp used as an argument on the next line", 'TMP=$(mktemp -d)\ncurl -fsSL https://example.com/x.tgz | tar -xz -C "$TMP"'],
  ["a path from pwd used as an argument on the next line", 'ROOT=$(pwd)\nmake -C "$ROOT/native" 2>&1 | tee build.log'],
  ["a temp dir from mktemp used by git clone on the next line", 'DIR=$(mktemp -d)\ngit clone --depth 1 https://example.com/r.git "$DIR" >/dev/null'],
];

// A bare (( )) command evaluates a variable set from a substitution as arithmetic, as `echo $((COUNT))` and `let` do (both hold this count
// on main): it was quiet only because a line that holds no placeholder was never read for evaluation.
test("a count in a variable evaluated by an arithmetic command on the next line holds like $((COUNT)) does", () => {
  const hook = "COUNT=$(ls dist | wc -l | tr -d ' ')\nif (( COUNT == 0 )); then node lib/ok.js; fi";
  expect(holds(releaseDir("1.0.0", hook, "none"), releaseDir("1.0.1", hook, "docs")).length).toBeGreaterThan(0);
});

for (const [label, hook] of round6Quiet) {
  test(`${label} stays quiet: a changed docs/evil.js is not an install change`, () => {
    expect(holds(releaseDir("1.0.0", hook, "none"), releaseDir("1.0.1", hook, "docs"))).toEqual([]);
  });
}

// Reads that must stay linear. Each shape is timed at 24, 48, 96 and 192 thousand characters: the reader gives up and reads every file
// on a hook script past 200 thousand characters (and a run past a million never scans), so larger sizes would time the give-up and not the
// scan. A point is the median of five runs after a warm-up, and the slope of a least-squares line through the points in log-log scale is
// taken: about 1 for a linear read and 2 for a quadratic one. A slope over the bound is measured twice more and the median of the three
// is taken. Every run also checks the closure: a changed file the hook never names is read only when the reader widens to every file, so
// a shape that main holds must hold at every size from `heldFrom` up (a read that gave up early, or a false hold that made the timing
// pass, shows there), and a shape the reader does not widen on (`heldFrom` of Infinity) must stay quiet at every size.
const median = <T>(xs: T[], key: (x: T) => number): T => [...xs].sort((x, y) => key(x) - key(y))[Math.floor(xs.length / 2)]!;
const perfRelease = (v: string, body: string, changed: boolean) => files({
  "package.json": JSON.stringify({ name: "p", version: v, scripts: { postinstall: "sh install.sh" } }),
  "install.sh": body + "true\n",
  "lib/ok.js": "console.log('ok')\n",
  "docs/evil.js": changed ? `console.log("evil ${v}")\n` : "console.log('evil')\n",
});
const scriptRun = (body: string): { ms: number; held: boolean } => {
  const old = perfRelease("1.0.0", body, false);
  const now = perfRelease("1.0.1", body, true);
  const t0 = performance.now();
  const found = holds(old, now);
  return { ms: performance.now() - t0, held: found.length > 0 };
};
type Shape = [string, (bytes: number) => string, number];
const timeAt = (make: (bytes: number) => string, bytes: number): { ms: number; held: boolean } => {
  const body = make(bytes);
  scriptRun(body);
  const runs = [scriptRun(body), scriptRun(body), scriptRun(body), scriptRun(body), scriptRun(body)];
  return { ms: median(runs, (r) => r.ms).ms, held: runs.every((r) => r.held) };
};
const slope = (points: [number, number][]): number => {
  const xs = points.map(([bytes]) => Math.log(bytes));
  const ys = points.map(([, ms]) => Math.log(Math.max(ms, 0.05)));
  const mx = xs.reduce((x, y) => x + y, 0) / xs.length;
  const my = ys.reduce((x, y) => x + y, 0) / ys.length;
  let num = 0;
  let den = 0;
  xs.forEach((x, k) => {
    num += (x - mx) * (ys[k]! - my);
    den += (x - mx) * (x - mx);
  });
  return num / den;
};
const lines = (bytes: number, line: (i: number) => string): string => {
  const out: string[] = [];
  for (let n = 0, i = 0; n < bytes; i++) {
    const l = line(i);
    out.push(l);
    n += l.length;
  }
  return out.join("");
};
// The third field is the size from which the shape holds, as on main (the reader gives up and reads every file); eval lines are read
// one by one and never hold here.
const linearShapes: Shape[] = [
  ["a line per variable set from a substitution", (b) => lines(b, (i) => `x${String(i).padStart(6, "0")}=$(cat n)${" ".repeat(100)}\n`), 0],
  ["a heredoc of literal substitutions", (b) => "cat <<EOF >/dev/null\n" + "$(printf 1) ".repeat(Math.floor(b / 12)) + "\nEOF\n", 0],
  ["a heredoc of substitutions that name distinct files", (b) => "cat <<EOF >/dev/null\n" + lines(b, (i) => `$(node n${i}.js)\n`) + "EOF\n", 0],
  ["eval lines that name distinct files", (b) => lines(b, (i) => `eval node lib/x${i}.js\n`), Infinity],
  ["a line per unclosed default with a dollar and a quote", (b) => lines(b, (i) => `echo "\${X${i}:-'a$'"\n`), 0],
  ["a line per unclosed brace", (b) => lines(b, (i) => `: \${X${i}\n`), 0],
  ["one long line of unclosed braces", (b) => ": ${X ".repeat(Math.floor(b / 6)) + "\n", 0],
  ["a line per default with a bare brace that bash never closes", (b) => lines(b, () => "echo ${X:-{}\n"), 0],
  // Head holds from nine such lines (the shared scan budget runs out); main is quiet below about 4,400 lines (49 thousand characters).
  ["a line per pattern removal with a bare brace", (b) => lines(b, () => "v=${v%%{*}\n"), 0],
  ["one double-quoted string of defaults with a bare brace", (b) => 'echo "' + "${X:-{}".repeat(Math.floor(b / 7)) + '"\n', 0],
  ["one unquoted heredoc of defaults with a bare brace", (b) => "cat <<EOF >/dev/null\n" + "${X:-{}".repeat(Math.floor(b / 7)) + "\nEOF\n", 0],
  ["one line of assignments from substitutions", (b) => Array.from({ length: Math.floor(b / 14) }, (_, i) => `x${i}=$(a)`).join(";") + "\n", 0],
  ["one export of assignments from substitutions", (b) => "export " + Array.from({ length: Math.floor(b / 12) }, (_, i) => `x${i}=$(a)`).join(" ") + "\n", 0],
  ["an unclosed substitution over a long run of spaces", (b) => "x=$(true" + " ".repeat(b) + "x)\n", 0],
  // Sized by length: a line of N names runs past the cap before b characters. Held at every size, on main too.
  ["one declare -n of many names", (b) => { let t = "declare -n "; for (let i = 0; t.length < b; i++) t += (i === 0 ? "" : " ") + `r${i}=x${i}`; return t + "\n"; }, 0],
  ["one declare -n with a repeated assignment word", (b) => { let t = "declare -n "; while (t.length < b) t += "x=y "; return t + "\n"; }, 0],
];

const PERF_SIZES = [24576, 49152, 98304, 196608];
for (const [label, make, heldFrom] of linearShapes) {
  test(`${label} reads in linear time and keeps the closure`, () => {
    const slopes: number[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const points: [number, number][] = [];
      for (const bytes of PERF_SIZES) {
        const r = timeAt(make, bytes);
        if (bytes >= heldFrom) expect(r.held).toBe(true);
        if (heldFrom === Infinity) expect(r.held).toBe(false);
        points.push([bytes, r.ms]);
      }
      slopes.push(slope(points));
      if (slopes[0]! < 1.4) break; // one clean fit is enough; a bad one is measured twice more
    }
    expect(median(slopes, (x) => x)).toBeLessThan(1.4);
  }, 600000);
}

// Round three: reads after many unclosed spans, assignments that do not clear, bodies in the order they run, and names that digits-only
// output could still carry. The package file name.txt holds `a[$(node docs/evil.js)]`.
const N3 = "x=$(cat name.txt)";
const round3Held: [string, string][] = [
  ["a node run after nine nested defaults", ": ${A:-{a}$b}\n".repeat(9) + "node T/evil.js"],
  ["a node run after nine nested defaults on one line", ": ${A:-{a}$b}".repeat(9) + "; node T/evil.js"],
  ["a node run after nine unclosed braces", ": ${X\n".repeat(9) + "node T/evil.js"],
  ["a prefix assignment that does not change the variable", `${N3}; x=0 true; echo $((x)) | cat`],
  ["an assignment after ||", `${N3}; [ -n "$x" ] || x=0; echo $((x)) | cat`],
  ["an assignment after true ||", `${N3}; true || x=1; echo $((x)) | cat`],
  ["an assignment after false &&", `${N3}; false && x=1; echo $((x)) | cat`],
  ["an assignment in an if branch", `${N3}; if false; then x=1; fi; echo $((x)) | cat`],
  ["an assignment in the environment of a command", `${N3}; x=1 true; echo $((x)) | cat`],
  ["an assignment in a pipeline stage", `${N3}; echo | x=1; echo $((x)) | cat`],
  ["an assignment in a subshell", `${N3}; (x=1); : $((x))`],
  ["an assignment in a function that is not called", `${N3}; f() { x=1; }; : $((x))`],
  ["an assignment in the background", `${N3}; x=0 & echo $((x)) | cat`],
  ["an assignment in a for body", `${N3}; for i in 1; do x=0; done; echo $((x)) | cat`],
  ["an assignment in an if branch on later lines", `${N3}\nif false; then\nx=1\nfi\necho $((x)) | cat`],
  ["a body read before the variable is overwritten", 'X=$(cat name.txt); echo "$(echo $((X)))" | cat; X=0'],
  ["the third field of the kernel release in arithmetic", "generic='a[$(node T/evil.js)]'; echo $(( $(uname -r | cut -d. -f3) )) | cat"],
  ["grep -Hc in arithmetic", "standard='a[$(node T/evil.js)]'; echo $(( $(echo x | grep -Hc x) )) | cat"],
  ["grep -c over a glob in arithmetic", "Q='a[$(node T/evil.js)]'; echo $(( $(grep -c . *) )) | cat"],
  ["grep -cH over a file in arithmetic", "Q='a[$(node T/evil.js)]'; echo $(( $(grep -cH . Q) )) | cat"],
  ["grep -c over two files in arithmetic", "Q='a[$(node T/evil.js)]'; echo $(( $(grep -c . Q R) )) | cat"],
  ["grep -cl with a label in arithmetic", `name='a[$(node T/evil.js)]'; echo $(( $(printf a | grep -cl a --label=n""ame) )) | cat`],
  ["grep -cH in a double-bracket test", "Q='a[$(node T/evil.js)]'; [[ $(grep -cH . Q) -eq 0 ]] && echo x | cat"],
  ["wc -l over a file operand in arithmetic", "list.txt='a[$(node T/evil.js)]'; echo $(( $(wc -l list.txt) )) | cat"],
  ["node -v cut without removing the v, in arithmetic", "v18='a[$(node T/evil.js)]'; echo $(( $(node -v | cut -d. -f1) )) | cat"],
  ["grep -rc in arithmetic", "Q='a[$(node T/evil.js)]'; echo $(( $(grep -rc . .) )) | cat"],
  ["grep -c over a variable operand in arithmetic", "f='a[$(node T/evil.js)]'; echo $(( $(grep -c . $f) )) | cat"],
  ["grep -ci over a file in arithmetic (only -c is taken)", "i='a[$(node T/evil.js)]'; echo $(( $(grep -ci . i) )) | cat"],
  ["a variable set on the line below the arithmetic that reads it", "x=$(cat name.txt)\necho $((x)) | cat; x=1"],
  ["a body read on the line below the variable is set, then the variable reset", 'X=$(cat name.txt)\necho "$(echo $((X)))" | cat; X=0'],
  ["a body that reads a variable set earlier on the same split line", "x=$(cat name.txt); y=$(echo $((x)))"],
  ["a variable overwritten by a literal before arithmetic (accepted cost: assignments never clear)", "x='a[$(node docs/evil.js)]'; x=1; : $((x))"],
  ["a variable set from cat then overwritten (accepted cost)", "x=$(cat name.txt); x=1; : $((x))"],
  ["a variable overwritten on a later line (accepted cost)", "v=$(git describe)\nv=1\n[[ $v -gt 0 ]]"],
  ["a declare -i of a variable already set from a substitution (accepted cost)", "x=$(cat name.txt); declare -i x | cat"],
  ["a node version read into two variables (accepted cost: read input is never taken as safe)", `read -r maj min <<< "$(node -v | tr -d v | tr . ' ')"; (( maj >= 18 ))`],
  ["a nested if after then closes no outer block", `${N3}; if false; then if true; then :; fi; x=1; fi; echo $((x)) | cat`],
  ["a brace group after then", `${N3}; if false; then { :; }; x=1; fi; echo $((x)) | cat`],
  ["an else if", `${N3}; if :; then :; else if :; then :; fi; x=1; fi; echo $((x)) | cat`],
  ["a case in a while", `${N3}; while false; do case a in a) :;; esac; x=1; done; echo $((x)) | cat`],
  ["a for after then", `${N3}; if false; then for i in 1; do :; done; x=1; fi; echo $((x)) | cat`],
  ["a while after then", `${N3}; if false; then while false; do :; done; x=1; fi; echo $((x)) | cat`],
  ["declare -p with an assignment", `${N3}; declare -p x=1; echo $((x)) | cat`],
  ["declare -f with an assignment", `${N3}; declare -f x=1; echo $((x)) | cat`],
  ["a readonly name declared again", `${N3}; readonly x; declare x=1; echo $((x)) | cat`],
  ["an assignment word before a body that reads the variable (accepted cost: no word order is modelled)", `${N3}; x=1 y=$(echo $((x)))`],
  ["a function body read before the variable is set and called after", 'f() { echo "$(: $((X)))"; }; X=$(cat name.txt); f | cat'],
  ["a loop body read before the variable is set on a later pass", 'for i in 1 2; do echo "$(: $((X)))"; X=$(cat name.txt); done | cat'],
  ["declare -i then an append", `printf -v X '%s' "$(cat name.txt)"; declare -i X; X+=1 | cat`],
  ["typeset -i after read then an append", "echo $(date); read X; typeset -i X; X+=0 | cat"],
  ["a read with a number-only substitution in the prompt and a file as input", 'read -p "$(nproc)> " x < name.txt; echo $((x)) | cat'],
  ["a read with a number-only substitution in the timeout and a file as input", "read -t $(nproc) x < name.txt; : $((x)) | cat"],
  ["a local outside a function", `${N3}; local x=1; echo $((x)) | cat`],
  ["a readonly variable assigned again", "bash -c 'readonly x=$(cat name.txt); x=1; echo $((x)) | cat'"],
  ["a counting pipeline whose first stage runs a file", "echo $(( $(node T/evil.js | wc -l) )) | cat"],
  ["a grep count whose first stage runs a file", "[[ $(sh T/evil.sh | grep -c ok) -eq 0 ]] && echo x | cat"],
  ["an unset of a nameref", `printf -v X '%s' "$(cat name.txt)"; declare -n X; unset X | cat`],
];

for (const [label, hook] of round3Held) {
  for (const d of dirs) {
    test(`${label}: a changed ${d}/evil.js holds`, () => {
      const h = hook.replaceAll("T/", `${d}/`);
      expect(holds(releaseDir("1.0.0", h, "none"), releaseDir("1.0.1", h, d)).length).toBeGreaterThan(0);
    });
  }
}

const round3Quiet: [string, string][] = [
  ["nine well-formed nested defaults before a node run of an unrelated file", ": ${A:-{a}}\n".repeat(9) + "node lib/ok.js"],
  ["a body that reads a variable set from a known number", "x=$(cat name.txt); y=$(echo 1)"],
];

for (const [label, hook] of round3Quiet) {
  test(`${label} stays quiet: a changed docs/evil.js is not an install change`, () => {
    expect(holds(releaseDir("1.0.0", hook, "none"), releaseDir("1.0.1", hook, "docs"))).toEqual([]);
  });
}
