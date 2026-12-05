// A file name whose directory is unknown (`cd $X && node addon.node` in a command a script runs) names every file of that name in the package.
// Each file the name reaches is charged to a count for the read, and past the cap the read holds, so a package of many same-named .node
// files is not walked without a bound.
import { describe, expect, test } from "bun:test";
import { installView } from "../src/install-closure.ts";

const enc = new TextEncoder();
const view = (n: number, cmd: string, extra: Record<string, string> = {}, run = `require("child_process").execSync(${JSON.stringify(cmd)});\n`) => {
  const o: Record<string, string> = {
    "package.json": JSON.stringify({ name: "p", version: "1.0.0", scripts: { postinstall: "node run.js" } }),
    ...extra,
    "run.js": run,
  };
  for (let i = 0; i < n; i++) o[`prebuilds/d${i}/addon.node`] = "x";
  return installView(new Map(Object.entries(o).map(([k, v]) => [k, enc.encode(v)])));
};

// Files that widen the read: each one replays the literals of every scanned file (run.js and its name included) when it is scanned.
const widening = (k: number): Record<string, string> => Object.fromEntries(Array.from({ length: k }, (_, i) => [`w${i}.js`, `require(process.argv[2] + "x${i}");\n`]));
const loaders = (k: number) => Array.from({ length: k }, (_, i) => `require("./w${i}.js");`).join("\n");
const runner = (cmd: string, k: number) => `require("child_process").execSync(${JSON.stringify(cmd)});\n${loaders(k)}\n`;

describe("a name in an unknown directory is charged once per distinct file it reaches", () => {
  // Fails on: the NAME_MARK branch of addLiteralToken, where each file the name reaches is added with no count and no cap.
  test("many .node files of one name trip the cap", () => expect(view(6000, "cd $X && node addon.node").hold).toBe("unresolved: script depth"));
  test("the stem form trips it too", () => expect(view(6000, "cd $X && node addon").hold).toBe("unresolved: script depth"));
  test("a few files stay in with no hold", () => {
    const v = view(40, "cd $X && node addon.node");
    expect(v.hold).toBeUndefined();
    expect(v.files.length).toBe(41);
  });
  // Fails on: the charge counting each reading of a name, where every widening file replays the literals of the files already scanned.
  test("a name replayed by eight widening files is charged once per file", () => {
    const cmd = "cd $X && node addon.node";
    const v = view(300, cmd, widening(8), runner(cmd, 8));
    expect(v.hold).toBeUndefined();
    expect(v.files.filter((f) => f.endsWith("addon.node")).length).toBe(300);
  });
  test("a quote in a regular expression adds readings, not charges", () => {
    const cmd = "cd $X && node addon.node";
    const v = view(2048, cmd, {}, `require("child_process").execSync(${JSON.stringify(cmd)});\nconst r = /"/;\n`);
    expect(v.hold).toBeUndefined();
    expect(v.files.filter((f) => f.endsWith("addon.node")).length).toBe(2048);
  });
  // Fails on: the cap, where the name and its stem each charge the file: 4096 distinct files hold, and the cap is not the 4097th.
  test("4096 distinct files hold nothing, the name and its stem reaching the same ones", () => expect(view(4096, "cd $X && node addon.node").hold).toBeUndefined());
  test("the 4097th distinct file holds", () => expect(view(4097, "cd $X && node addon.node").hold).toBe("unresolved: script depth"));
});
