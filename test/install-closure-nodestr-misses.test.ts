import { describe, expect, test } from "bun:test";
import { installView, scannerFaultCount, setJsScanSteps } from "../src/install-closure.ts";
import { allowFaults } from "./fault-guard.ts";
import { growthOn, HANG_GUARD_MS, linearLimit } from "./machine-speed.ts";

const enc = new TextEncoder();
const view = (files: Record<string, string>) => installView(new Map(Object.entries(files).map(([k, v]) => [k, enc.encode(v)])));
const pj = JSON.stringify({ name: "p", version: "1.0.0", scripts: { postinstall: "node lib/a.js" } });
const cp = "const cp = require('child_process');\n";
// Every row has files of its own, spelled in the command by a bare name. A plain quoted string never names such a file, so only the
// command reader reaches it: a row goes red when its own branch is broken.
const fixture = (a: string, ...names: string[]): Record<string, string> => ({
  "package.json": pj,
  "lib/a.js": a,
  "src/plain.js": "1;\n",
  ...Object.fromEntries(names.map((n) => [n, "1;\n"])),
});
const execOf = (cmd: string): string => cp + `cp.execSync(${JSON.stringify(cmd)});\n`;
const files = (code: string, ...names: string[]): string[] => view(fixture(code, ...names)).files;

describe("node in a shell string: what the first reader missed", () => {
  // Mutation: delete `&& j - i - 1 <= 512` from the `commands` test in the string loop of the command scanner.
  test("a command string over 512 characters is read", () => {
    expect(files(execOf(`echo ${"x".repeat(600)} && node nr50`), "nr50.js")).toContain("nr50.js");
  });
  // Mutation: in globTokens, `neg` to `false` (a [!x] class matches what it excludes), or the `[` case deleted.
  test("a character class in a node --test glob", () => {
    const f = files(execOf("node --test 'spec/[!_]*.js'"), "spec/nr70.js", "spec/_nr71.js");
    expect(f).toContain("spec/nr70.js");
    expect(f).not.toContain("spec/_nr71.js");
    expect(files(execOf("node --test 'spec/nr7[2-3].js'"), "spec/nr72.js", "spec/nr74.js")).toContain("spec/nr72.js");
  });
  // Mutation: delete the NAME_MARK branch of addLiteralToken (the stem of 20 files is then read by none in the narrow read).
  test("a file under ${__dirname} is read in every directory that has its stem", () => {
    const many = Array.from({ length: 20 }, (_, i) => `d${i}/nr91.js`);
    const v = view(fixture(execOf("node ${__dirname}/nr91"), ...many));
    expect((v.narrow ?? v).files).toEqual(expect.arrayContaining(many));
  });
  // Mutation: delete the ENV_FILE_MARK branch of addLiteralToken.
  test("node --env-file: a NODE_OPTIONS line of the file loads its modules", () => {
    const f = view({ ...fixture(execOf("node --env-file=nr80.env nr82"), "nr81.js", "nr82.js"), "nr80.env": "A=1\nNODE_OPTIONS=--require ./nr81\n" }).files;
    expect(f).toContain("nr81.js");
    const spaced = view({ ...fixture(execOf("node --env-file nr83.env nr85"), "nr84.js", "nr85.js"), "nr83.env": "export NODE_OPTIONS='-r ./nr84'\n" }).files;
    expect(spaced).toContain("nr84.js");
  });
  // The cost of reading an env file is linear in it and paid once, however many commands name it.
  // Mutation: in readEnvFile, the prefix pattern back to `...NODE_OPTIONS\\s*=\\s*(.*?)\\s*$` (a long run of spaces is then quadratic).
  test("node --env-file: a long run of spaces in a NODE_OPTIONS line costs linear time", () => {
    const mk = (n: number) => ({ ...fixture(execOf("node --env-file=nr95.env nr96"), "nr96.js"), "nr95.env": `NODE_OPTIONS=a${" ".repeat(n)}b\n` });
    // The judgement is the growth of the read's CPU time (growthOn) on inputs built before the timing: 4 times the run gives about 4 for a linear read and 16 for a
    // quadratic one; the limit lies between. No number of milliseconds is compared.
    // Fails on: the prefix pattern of readEnvFile matching the run of spaces together with the rest of the line (install-closure.ts)
    expect(growthOn((f) => view(f), mk(30_000), mk(120_000))).toBeLessThan(linearLimit(4));
  }, HANG_GUARD_MS);
  // Mutation: in readEnvFile, drop the `envTokens` lookup (every command string that names the file parses it again).
  test("node --env-file: a file named by many commands is read once", () => {
    allowFaults();
    // The judgement is a count: every read of an env file is charged its size to the scan budget (jsStep), so a budget of three files' worth of steps is
    // enough for a read or two and runs out long before the 400th read. 400 commands name the file; no clock is read.
    const env = "NODE_OPTIONS=-r ./nr98\n" + "A_LONG_VARIABLE_NAME=some value here\n".repeat(12_000);
    const before = scannerFaultCount();
    setJsScanSteps(3 * env.length);
    try {
      const v = view({ ...fixture(cp + `cp.execSync("node --env-file=nr97.env nr99");\n`.repeat(400), "nr98.js", "nr99.js"), "nr97.env": env });
      expect(v.files).toContain("nr98.js");
    } finally {
      setJsScanSteps(undefined);
    }
    // Fails on: readEnvFile parsing the file again for each command string that names it (the envTokens lookup in install-closure.ts)
    expect(scannerFaultCount() - before).toBe(0);
  });
  // Mutation: delete `jsStep(toks.length)` before the replay in readEnvFile (400 strings that name a 4000-line file then cost the scan nothing).
  test("node --env-file: a file named by many strings runs the scan budget out", () => {
    allowFaults();
    const faults = (lines: number): number => {
      const before = scannerFaultCount();
      setJsScanSteps(640_000);
      try {
        view({ ...fixture(cp + `cp.execSync("node --env-file=nr97.env nr99");\n`.repeat(400), "nr98.js", "nr99.js"), "nr97.env": "NODE_OPTIONS=-r ./nr98\n".repeat(lines) });
      } finally {
        setJsScanSteps(undefined);
      }
      return scannerFaultCount() - before;
    };
    expect(faults(1)).toBe(0);
    expect(faults(4000)).toBeGreaterThan(0);
  });
});
