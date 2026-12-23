import { describe, expect, test } from "bun:test";
import { installView, setJsScanSteps } from "../src/install-closure.ts";
import { allowFaults } from "./fault-guard.ts";
import { lapTimer } from "./machine-speed.ts";

const enc = new TextEncoder();
const view = (files: Record<string, string>) => installView(new Map(Object.entries(files).map(([k, v]) => [k, enc.encode(v)])));
const pj = JSON.stringify({ name: "p", version: "1.0.0", scripts: { postinstall: "node lib/a.js" } });
const cp = "const cp = require('child_process');\n";
// Every row has a file of its own, spelled in the command by a bare name (no extension, no directory). A plain quoted string never
// names such a file, and execSync is no path call, so only the command reader reaches it: a row goes red when its own branch is broken.
const fixture = (a: string, ...names: string[]): Record<string, string> => ({
  "package.json": pj,
  "lib/a.js": a,
  "src/plain.js": "1;\n",
  ...Object.fromEntries(names.map((n) => [n, "1;\n"])),
});
const execOf = (cmd: string): string => cp + `cp.execSync(${JSON.stringify(cmd)});\n`;
const reads = (code: string, ...files: string[]): void => {
  const r = view(fixture(code, ...files));
  expect(r.hold).toBeUndefined();
  for (const f of files) expect(r.files).toContain(f);
};
const quiet = (code: string, file: string): void => {
  const r = view(fixture(code, file));
  expect(r.hold).toBeUndefined();
  expect(r.files).not.toContain(file);
};
const table = (rows: [string, string][]): void => {
  for (const [cmd, file] of rows) reads(execOf(cmd), file);
};

describe("node in a shell string: the shell's own flags", () => {
  // Mutation: delete `if (/^[-+][A-Za-z]*[oO]$/.test(w)) j++;` in shellCommandIndex (pipefail is taken for the command string).
  test("a combined flag ending in o takes the next word", () => {
    table([["bash -euo pipefail -c 'node na1'", "na1.js"], ["bash -eo pipefail -c 'node na2'", "na2.js"], ["bash -o pipefail -lc 'node na3'", "na3.js"]]);
  });
  // Mutation: delete `if (/^--(?:rcfile|init-file)$/.test(w)) j++;` (the file is taken for the command string).
  test("--rcfile and --init-file take a value", () => {
    table([["bash --rcfile ./rc -c 'node nb1'", "nb1.js"], ["bash --init-file ./rc -lc 'node nb2'", "nb2.js"]]);
  });
  // Mutation: `SHELL_C_FLAG` to /^-c$/ (a combined flag is no command flag).
  test("-c in a cluster, in a string and in an args array", () => {
    table([["bash -lc 'node nc1'", "nc1.js"], ["sh -xc \"node nc2\"", "nc2.js"], ["sh -e -c 'node nc3'", "nc3.js"], ["env bash -lc 'node nc4'", "nc4.js"]]);
    reads(cp + `cp.spawnSync("bash", ["-lc", "node nc5"]);\n`, "nc5.js");
    reads(cp + `cp.execFileSync("sh", ["-e", "-xc", "node nc6"]);\n`, "nc6.js");
  });
  test("control: a shell with no -c runs a file, never a command string", () => {
    for (const [cmd, f] of [["sh ./x.sh 'node nq1'", "nq1.js"], ["bash -l 'node nq2'", "nq2.js"], ["sh -- -c 'node nq3'", "nq3.js"]] as const) quiet(execOf(cmd), f);
  });
  test("escaped inner quotes", () => {
    reads(cp + `cp.execSync("sh -c \\"node -r \\\\\\"./nd1\\\\\\" nd2\\"");\n`, "nd1.js", "nd2.js");
  });
});

describe("node in a shell string: wrappers, groups and keywords", () => {
  // Mutation: in commandIndex, `binName(w)` to `w` for the wrapper name (a path is no wrapper).
  test("a wrapper named by its path", () => {
    table([["/usr/bin/env node ne1", "ne1.js"], ["/usr/bin/time node ne2", "ne2.js"], ["/usr/bin/nice -n 5 /usr/bin/env node ne3", "ne3.js"]]);
  });
  // Mutation: delete the `-S` block in commandIndex.
  test("env -S splits its string into the command", () => {
    table([["env -S 'node nf1'", "nf1.js"], ["env --split-string='node nf2' x", "nf2.js"], ["env -i -S 'node -r ./nf3 nf4'", "nf3.js"]]);
    reads(execOf("env -S 'node -r ./nf3 nf4'"), "nf3.js", "nf4.js");
  });
  // Mutation: delete the `-C` block in commandIndex (the script is looked up from the package root).
  test("env -C dir looks a relative script up under dir", () => {
    for (const cmd of ["env -C data node ./ng1", "env --chdir=data node ./ng1", "env -C ./data/ node -r ./ng1 b"]) {
      const r = view(fixture(execOf(cmd), "data/ng1.js"));
      expect(r.files).toContain("data/ng1.js");
    }
    // The root file of the same name is not the one run.
    const r = view(fixture(execOf("env -C data node ./ng2"), "ng2.js", "data/other.js"));
    expect(r.files).not.toContain("ng2.js");
    const out = view(fixture(execOf("env -C /elsewhere node ./ng3"), "ng3.js"));
    expect(out.files).not.toContain("ng3.js");
  });
  // Mutation: remove "until" (and, in turn, each other word) from SHELL_STARTERS.
  test("a group, a negation and the keywords of if, while and until", () => {
    table([["{ node nh1; }", "nh1.js"], ["! node nh2", "nh2.js"], ["if node nh3; then :; fi", "nh3.js"], ["while node nh4; do :; done", "nh4.js"],
      ["until node nh5; do :; done", "nh5.js"], ["if false; then :; else node nh6; fi", "nh6.js"], ["if false; then :; elif node nh7; then :; fi", "nh7.js"],
      ["if false; then node nh8; fi", "nh8.js"], ["while false; do node nh9; done", "nh9.js"], ["true && { cd . ; node nh10; }", "nh10.js"]]);
  });
  // Mutation: remove "cross-env" from COMMAND_STARTERS, and "nohup" etc. from the wrapper table.
  test("cross-env and the other wrappers", () => {
    table([["cross-env FOO=1 BAR=2 node ni1", "ni1.js"], ["nohup node ni2 &", "ni2.js"], ["env -i node ni3", "ni3.js"], ["env -u X FOO=1 node ni4", "ni4.js"],
      ["time node ni5", "ni5.js"], ["nice -n 5 node ni6", "ni6.js"], ["timeout 5 node ni7", "ni7.js"], ["command node ni8", "ni8.js"], ["exec node ni9", "ni9.js"]]);
  });
  test("a newline and a backtick end a command", () => {
    table([["true\nnode nj1", "nj1.js"], ["x=`node nj2`", "nj2.js"]]);
    reads(cp + "cp.execSync(`true\n  node nj4\n`);\n", "nj4.js");
  });
  // Mutation: delete the `for (const sub of subs)` line at the end of commandTokensAt.
  test("a substitution inside double quotes is a command", () => {
    table([["echo \"$(node nk1)\"", "nk1.js"], ["x=\"$(node nk2)\"", "nk2.js"], ["echo \"`node nk3`\"", "nk3.js"], ["echo \"a $(echo $(node nk4)) b\"", "nk4.js"]]);
  });
  test("control: single quotes, an escaped substitution and a keyword or option as an argument run nothing", () => {
    for (const [cmd, f] of [["echo '$(node nl1)'", "nl1.js"], ["echo \"\\$(node nl2)\"", "nl2.js"], ["echo then node nl3", "nl3.js"], ["echo 'a\nnode nl4'", "nl4.js"],
      ["echo { node nl5 }", "nl5.js"], ["command -v node nl6", "nl6.js"], ["echo nohup node nl7", "nl7.js"], ["env --version node nl8", "nl8.js"]] as const) quiet(execOf(cmd), f);
  });
});

describe("node in a shell string: template literals", () => {
  const tpl = (body: string): string => cp + "cp.execSync(`" + body + "`);\n";
  // Mutation: in the string reader, `templateHoles(lit)` back to `undefined` (a template with a hole is skipped).
  test("a hole anywhere in the string", () => {
    for (const [body, f] of [["node nm1 ${x}", "nm1.js"], ["node -r ./nm2 ${f} --flag", "nm2.js"], ["${x} && node nm3", "nm3.js"]] as const) reads(tpl(body), f);
  });
  // Mutation: change `argv0` to `argvX` in EXEC_PATH (and, in another run, `argv\s*\[\s*0\s*\]` to `argv\s*\[\s*9\s*\]`).
  test("process.execPath, argv0 and argv[0] as the program", () => {
    for (const [body, f] of [["${process.execPath} nn1", "nn1.js"], ["\"${process.execPath}\" -r ./nn2 nn3", "nn2.js"], ["${process.argv0} nn4", "nn4.js"],
      ["${process.argv[0]} nn5", "nn5.js"], ["${JSON.stringify(process.execPath)} nn6", "nn6.js"], ["${q(process.execPath)} nn7", "nn7.js"]] as const) reads(tpl(body), f);
  });
  // Mutation: delete the `cmdRaw = \`node ${cmdRaw}\`` assignment.
  test("process.execPath joined to a string with +", () => {
    reads(cp + `cp.execSync(process.execPath + " no1");\n`, "no1.js");
    reads(cp + `cp.execSync(JSON.stringify(process.execPath) + " no2");\n`, "no2.js");
    reads(cp + `cp.execSync(process.argv[0] + " -r ./no3 b");\n`, "no3.js");
  });
  // Mutation: delete `else if (EXPANSION_WORD.test(w)) k++` handling in commandIndex (an expansion before node ends the read).
  test("a hole before node, and between node's flags and its script", () => {
    reads(tpl("${envPrefix} node np1"), "np1.js");
    reads(tpl("node ${flags} np2"), "np2.js");
    reads(tpl("node --require ${r} ${flags} np3"), "np3.js");
  });
  // Mutation: in script(), delete the `w.startsWith("$")` branch (a file named under a hole is not named).
  test("a script under a hole names the file by its name", () => {
    reads(tpl("node ${__dirname}/nq1.js"), "nq1.js");
    reads(tpl("node ${root}/bin/nq2"), "nq2.js");
  });
  // Mutation: in templateHoles, drop the quote skip (a brace in a string closes the hole).
  test("a brace inside a string of a hole", () => {
    reads(tpl("${\"}\"} node nr1"), "nr1.js");
    reads(tpl("${'}' + x} node nr2"), "nr2.js");
  });
});

describe("node in a shell string: NODE_OPTIONS and the test runner", () => {
  // Mutation: parse the value with .split(/\s+/) instead of commandWords (the quotes stay on the operand).
  test("NODE_OPTIONS with a quoted operand", () => {
    table([["NODE_OPTIONS='--require \"./nt1\"' node b", "nt1.js"], ["NODE_OPTIONS=\"-r './nt2'\" npm test", "nt2.js"], ["export NODE_OPTIONS='--require ./nt3'; npm test", "nt3.js"]]);
  });
  // Mutation: in nodeArgs, `required(specifier(...))` to `required(...)` for --test-reporter, and the same for imported(specifier(...)).
  test("a test reporter or an import with a ?query or #hash", () => {
    table([["node --test-reporter ./nu1.js?x=1 b.js", "nu1.js"], ["node --test-reporter=./nu2.js#h b.js", "nu2.js"], ["node --import ./nu3.mjs?v=2 b.js", "nu3.mjs"],
      ["node --test-reporter ./nu4 b.js", "nu4.js"]]);
  });
  // Mutation: delete `if (run && tests && !named) out.push(GLOB_MARK);` (the default surface).
  test("node --test with no file: the files node finds on its own", () => {
    const r = view({ ...fixture(execOf("node --test"), "test/nv1.js", "tests/nv2.js", "lib/nv3.test.js", "lib/nv4-test.cjs", "test-nv5.js", "node_modules/x/test/nv6.js"), "other/plain.js": "1;\n" });
    for (const f of ["test/nv1.js", "lib/nv3.test.js", "lib/nv4-test.cjs", "test-nv5.js"]) expect(r.files).toContain(f);
    for (const f of ["tests/nv2.js", "other/plain.js", "src/plain.js", "node_modules/x/test/nv6.js"]) expect(r.files).not.toContain(f);
  });
  // Mutation: delete the `pat.endsWith("/")` and the no-extension dir lines in testFiles.
  test("node --test with a directory: the files under it", () => {
    for (const cmd of ["node --test dtest/", "node --test ./dtest", "node --test --test-only dtest"]) {
      const r = view(fixture(execOf(cmd), "dtest/nw1.js", "dtest/deep/nw2.mjs", "other/nw3.js"));
      expect(r.files).toContain("dtest/nw1.js");
      expect(r.files).toContain("dtest/deep/nw2.mjs");
      expect(r.files).not.toContain("other/nw3.js");
    }
  });
  // Mutation: in globMatches, `(?:.*/)?` to `.*/` (a ** that must hold a directory), and `[^/]*` to `.*`.
  test("node --test with a glob: the files it matches", () => {
    const files = ["gtest/nx1.js", "gtest/deep/nx2.js", "gtest/nx3.txt", "gother/nx4.js", "gtest/a/b/c.mjs"];
    const run = (glob: string) => view(fixture(execOf(`node --test '${glob}'`), ...files)).files;
    expect(run("gtest/**/*.js")).toEqual(expect.arrayContaining(["gtest/nx1.js", "gtest/deep/nx2.js"]));
    expect(run("gtest/**/*.js")).not.toContain("gother/nx4.js");
    expect(run("gtest/**/*.js")).not.toContain("gtest/nx3.txt");
    expect(run("gtest/*.js")).toContain("gtest/nx1.js");
    expect(run("gtest/*.js")).not.toContain("gtest/deep/nx2.js");
    expect(run("g{test,other}/*.js")).toEqual(expect.arrayContaining(["gtest/nx1.js", "gother/nx4.js"]));
    expect(run("gtest/?1.js")).not.toContain("gtest/nx1.js");
    expect(run("gtest/n?1.js")).toContain("gtest/nx1.js");
  });
  // Mutation: delete `if (tests) testFiles(...)` in the `--` loop of nodeArgs, or the `named = true` there.
  test("node --test reads every file after its flags, also after --", () => {
    table([["node --test nz1 ./nz2", "nz1.js"], ["node --test -- b.js ./nz3", "nz3.js"], ["node --test --test-only nz4.js nz5", "nz5.js"]]);
  });
  // Mutation: in nodeArgs, delete the `break` of the `--` branch (the words after the script are its arguments).
  test("control: without --test the words after the script are its arguments", () => {
    quiet(execOf("node b ./nz6"), "nz6.js");
    quiet(execOf("node -- b ./nz7"), "nz7.js");
    quiet(execOf("node --watch b ./nz8"), "nz8.js");
  });
});

describe("a bin named in a command string after a starter, a path wrapper or cross-env", () => {
  // The bin's file runs docs/evil.js; docs/ is left out of the plain widen, so only reading the bin reaches it.
  const cli = '#!/usr/bin/env node\nconst cp = require("child_process");\ncp.spawnSync("node", ["./docs/evil.js"]);\n';
  const reaches = (cmd: string): boolean =>
    view({ "package.json": JSON.stringify({ name: "p", version: "1.0.0", bin: { tool: "bin/cli" }, scripts: { postinstall: "node lib/a.js" } }), "lib/a.js": execOf(cmd), "bin/cli": cli, "docs/evil.js": "1;\n" })
      .files.includes("docs/evil.js");
  // Mutation: delete `|| SHELL_STARTERS.has(ws[k]!) || ws[k] === "cross-env"` in commandWordsOf, and `binName(...)` back to the bare word.
  test.each(["{ tool; }", "! tool", "if tool; then :; fi", "while tool; do :; done", "cross-env FOO=1 tool", "/usr/bin/env tool", "/usr/bin/time /usr/bin/env tool"])("%s", (cmd) => {
    expect(reaches(cmd)).toBe(true);
  });
  test("control: the name only echoed", () => {
    expect(reaches("echo tool")).toBe(false);
  });
});

// Round three: each row has its own bare-name file, so only the command reader reaches it.
const fx = (a: string, ...names: string[]): Record<string, string> => fixture(a, ...names);
describe("node in a shell string: further shapes", () => {
  // Mutation: GLOB_PATTERN_CAP to 0 (every pattern counts every file), and the star line of globMatch to match across `/`.
  test("a glob with many stars is matched in linear time and the result is right", () => {
    const long = "a".repeat(200);
    const stars = "a*".repeat(14);
    const lap = lapTimer();
    const miss = view(fx(execOf(`node --test '${stars}b.js'`), `${long}.js`)).files;
    const hit = view(fx(execOf(`node --test '${stars}.js'`), `${long}.js`)).files;
    expect(lap()).toBeLessThan(1000);
    expect(miss).not.toContain(`${long}.js`);
    expect(hit).toContain(`${long}.js`);
  });
  // Mutation: in shellCommandIndex, `return c && j + 1 < end ? j + 1 : undefined` after `--` back to `return c ? j : undefined`.
  test("bash -c -- 'command': the string after -- is the command", () => {
    table([["bash -c -- 'node nq10'", "nq10.js"], ["sh -c -- \"node nq11\"", "nq11.js"]]);
  });
  // Mutation: in the args-array reader, `if (SHELL_VALUE_FLAG.test(raw)) top.skip = true;` to `top.skip = false;`.
  test("an args array: the value of -o is no command", () => {
    const r = view(fx(cp + `cp.spawnSync("bash", ["-c", "-o", "pipefail", "node nq12"]);\n`, "nq12.js", "pipefail.js"));
    expect(r.files).toContain("nq12.js");
    expect(r.files).not.toContain("pipefail.js");
    reads(cp + `cp.spawnSync("bash", ["-o", "pipefail", "-c", "node nq13"]);\n`, "nq13.js");
  });
  // Mutation: in commandTokensAt, `prefix.exp !== undefined && k < end` to `false`.
  test("a variable or a hole as the node program", () => {
    table([["${node} nq20", "nq20.js"], ["\"${nodeBin}\" ./nq21", "nq21.js"], ["\"$npm_node_execpath\" nq22", "nq22.js"], ["$NODE --flag nq23", "nq23.js"]]);
  });
  // Mutation: in collectSubstitutions, `if (d === "'") {` to `if (d === "\u0000") {` (a quoted ) closes the substitution).
  test("a quoted ) inside a substitution", () => {
    table([["echo \"$(echo ')'; node nq31)\"", "nq31.js"], ["echo \"$(echo ')' | node nq32)\"", "nq32.js"], ["echo \"$(echo ')' ; node nq33 ')' )\"", "nq33.js"]]);
  });
  // Mutation: in the cd branch of commandTokensAt, `cdDir = words[k] === "popd" ? ...` to `cdDir = "";`.
  test("cd dir && node ./x looks the script up under dir", () => {
    for (const cmd of ["cd data5 && node ./nq40", "pushd data5; node ./nq40", "cd ./data5/ && node -r ./nq40 b"]) {
      expect(view(fx(execOf(cmd), "data5/nq40.js")).files).toContain("data5/nq40.js");
    }
    // After a cd to a variable the directory is unknown: the file name alone is read.
    expect(view(fx(execOf("cd $TARGET && node ./nq45"), "anywhere/nq45.js")).files).toContain("anywhere/nq45.js");
  });
  // Mutation: in commandTokens call of the string reader, the `{ cwd }` test to `false`.
  test("exec('node ./x', { cwd: dir }) reads the file name alone", () => {
    const code = cp + `cp.execSync("node ./nq42", { cwd: "data5" });\n`;
    expect(view(fx(code, "data5/nq42.js")).files).toContain("data5/nq42.js");
  });
  // Mutation: in the env cluster loop, `if (ch === "C") dir = dirOf(v, null);` to `if (ch === "Z") ...`.
  test("env -Cdir, env -C with a variable, -iS and -C with -S or a shell", () => {
    const at = (cmd: string, file: string) => expect(view(fx(execOf(cmd), file)).files).toContain(file);
    at("env -Cdata5 node ./nq43", "data5/nq43.js");
    at("env -C \"$PWD/tools\" node ./nq44", "tools/nq44.js");
    at("env -C data5 -S 'node ./nq46'", "data5/nq46.js");
    at("env -C data5 sh -c 'node ./nq47'", "data5/nq47.js");
    table([["env -iS 'node nq48'", "nq48.js"], ["env -i -u X node nq49", "nq49.js"]]);
    expect(view(fx(execOf("env -Cdata5 node ./nq50"), "nq50.js")).files).not.toContain("nq50.js");
  });
  // Mutation: in commandIndex, `STRING_RUNNERS.has(w)` to `false`.
  test("eval and cross-env-shell run their string", () => {
    table([["eval 'node nq51'", "nq51.js"], ["cross-env-shell A=1 'node nq52'", "nq52.js"]]);
  });
  // Mutation: `DECLARE_WORDS` to just export. (NODE_OPTIONS+= is not a row: another reader already widens the whole closure for it.)
  test("declare -x and typeset -x NODE_OPTIONS", () => {
    table([["declare -x NODE_OPTIONS='-r nq54'; node b", "nq54.js"], ["typeset -x NODE_OPTIONS='-r nq55'; node b", "nq55.js"]]);
  });
  // Mutation: in commandIndex, delete the `wrapper === "npx"` branch's option loop (`while (k < end && words[k]!.startsWith("-"))`).
  test("npx -y node ./x", () => {
    table([["npx -y node nq56", "nq56.js"], ["npx --yes node nq57", "nq57.js"], ["npx -p pkg node nq58", "nq58.js"]]);
  });
  // Mutation: remove `doas`, `caffeinate`, `busybox`, `chrt`, `arch` or `builtin` from WRAPPER_VALUE_OPTS (one at a time).
  test("doas, caffeinate, busybox, chrt, arch and builtin wrap a command", () => {
    table([["doas -u x node nq60", "nq60.js"], ["caffeinate -i node nq61", "nq61.js"], ["busybox node nq62", "nq62.js"], ["chrt 10 node nq63", "nq63.js"],
      ["arch -arm64 node nq64", "nq64.js"], ["builtin node nq65", "nq65.js"]]);
  });
  // Mutation: in commandWords, delete the redirection branch.
  test("a redirection before or between node and its script", () => {
    table([["2>/dev/null node nq66", "nq66.js"], ["node 2>&1 nq67", "nq67.js"], ["node >out.log nq68", "nq68.js"], ["node &>out.log nq69", "nq69.js"],
      ["node <in.txt nq70", "nq70.js"]]);
  });
  // Mutation: in nodeArgs, `out.push(SCRIPT_RUN_MARK + name)` to `void name`.
  test("node --run <script> runs the script of package.json", () => {
    const pkg = JSON.stringify({ name: "p", version: "1.0.0", scripts: { postinstall: "node lib/a.js", buildnq: "node nq71" } });
    const r = view({ ...fx(execOf("node --run buildnq"), "nq71.js"), "package.json": pkg });
    expect(r.files).toContain("nq71.js");
  });
  // Mutation: in testFiles, `!SCRIPT_FILE.test(pat)` back to the extension regular expression, or `[jt]s` in SCRIPT_FILE to `js`.
  test("node --test with a dotted directory and with TypeScript files", () => {
    expect(view(fx(execOf("node --test suites.v1"), "suites.v1/nq72.js")).files).toContain("suites.v1/nq72.js");
    expect(view(fx(execOf("node --test 'spec/*.ts'"), "spec/nq73.ts")).files).toContain("spec/nq73.ts");
  });
  // Mutation: delete `if (tests) testFiles(list[m]!);` in the `--` loop of nodeArgs.
  test("node --test -- spec/ reads the files under spec", () => {
    expect(view(fx(execOf("node --test -- spec/"), "spec/nq80.test.js")).files).toContain("spec/nq80.test.js");
  });
  // Mutation: in the `--` loop of nodeArgs, `named = true;` to `named = false;` (the default surface joins in).
  test("node --test -- spec/ names its files: the default surface is not read", () => {
    expect(view(fx(execOf("node --test -- spec/"), "spec/nq81.test.js", "other/nq82.test.js")).files).not.toContain("other/nq82.test.js");
  });
  // Mutation: delete the `if (EXPANSION_WORD.test(w)) { ... }` block of nodeArgs.
  test("node ${flags} -x script: a hole may be a flag with its value", () => {
    // A plain string: a template with a hole widens the whole closure on main, which would hide the row.
    reads(execOf("node $FLAGS --unknown-flag nq83"), "nq83.js");
  });
  // Mutation: in the shell and env -S calls of commandTokensAt, pass `bases[0]!` instead of `bases`.
  test("a command string in a shell after a cd is read from the cd'd directory and from where it started", () => {
    // The JSON of the command writes each quote as \" in the source, which keeps the plain quoted-token reader off the inner string.
    for (const [cmd, file] of [['(cd sub && make); sh -c "node nr10.js"', "nr10.js"], ['(cd sub && make); env -S "node nr11.js"', "nr11.js"]] as const) {
      expect(view(fx(execOf(cmd), file, "sub/" + file)).files).toContain(file);
      expect(view(fx(execOf(cmd), "sub/" + file)).files).toContain("sub/" + file);
    }
  });
  // Mutation: in holeEnd, delete the branch that skips a comment.
  test("a comment in a template hole is skipped, an apostrophe in it opens no string", () => {
    const code = cp + "const c = `${dir /* user's dir */}`;\n" + `cp.spawn(process.execPath, ["nr30"]);\n`;
    reads(code, "nr30.js");
    reads(cp + "const d = `${dir // user's dir\n}`;\n" + `cp.spawn(process.execPath, ["nr31"]);\n`, "nr31.js");
  });
  // Mutation: delete the `jsStep(toks.length * (m + 1));` line of globMatch.
  test("matching a glob is charged to the scan budget: long patterns over many long paths hold", () => {
    allowFaults();
    const files = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`${"d/".repeat(120)}f${i}.js`, "1;\n"]));
    const run = (pat: string) => {
      setJsScanSteps(3_000_000);
      try {
        return view({ ...fx(execOf(`node --test '${pat}'`), "nr40.js"), ...files }).hold;
      } finally {
        setJsScanSteps(undefined);
      }
    };
    expect(run("*.js")).toBeUndefined();
    expect(run("*/".repeat(100) + "*.js")).toBeDefined();
  });
});
