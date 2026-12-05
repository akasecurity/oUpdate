import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, enc(v)]));
const holds = (old: FileMap, now: FileMap) => prepass("npm", old, now).hard.filter((s) => s.kind === "install-script").map((s) => s.detail);

// A piped line is read on the main context and again stage by stage on a context of its own. What the stage pass reads (the scripts a stage runs,
// a gyp build it reaches) has to count the same as when the command stands alone.
const rel = (v: string, hook: string, x: string, extra: Record<string, unknown> = {}, gyp = v) =>
  files({
    "package.json": JSON.stringify({ name: "p", version: "1.0." + v, ...extra, scripts: { postinstall: hook, x } }),
    "lib/ok.js": "console.log('ok')\n",
    "binding.gyp": `{"targets":[{"target_name":"a${gyp}"}]}\n`,
  });

describe("a piped stage's scripts", () => {
  for (const hook of ["cross-env npm run x", "cross-env npm run x | cat", "cross-env A=1 npm run x | tee out.log"]) {
    test(`${JSON.stringify(hook)}: a changed script x is named`, () => {
      expect(holds(rel("0", hook, "node lib/ok.js"), rel("0", hook, "node lib/other.js"))).toContain("script x");
    });
  }
  test("the same script text through a pipe holds nothing", () => {
    const hook = "cross-env npm run x | cat";
    expect(holds(rel("0", hook, "node lib/ok.js"), rel("0", hook, "node lib/ok.js"))).toEqual([]);
  });
});

describe("a piped stage's gyp reach", () => {
  // gypfile is false and no install script is set, so only a command that runs a gyp build reaches binding.gyp.
  const off = { gypfile: false };
  for (const hook of ["prebuild-install", "prebuild-install | cat", "node-pre-gyp install | cat"]) {
    test(`${JSON.stringify(hook)}: a changed binding.gyp holds`, () => {
      expect(holds(rel("0", hook, "echo", off, "0"), rel("0", hook, "echo", off, "1"))).toContain("file binding.gyp");
    });
  }
  test("a pipe of plain readers does not reach it", () => {
    const hook = "echo hi | cat";
    expect(holds(rel("0", hook, "echo", off, "0"), rel("0", hook, "echo", off, "1"))).toEqual([]);
  });
});

describe("a stage's node-gyp reach", () => {
  const off = { gypfile: false };
  for (const hook of ["node-gyp-build | cat", "echo ok | node-gyp rebuild", "node-gyp rebuild | cat"]) {
    test(`${JSON.stringify(hook)}: a changed binding.gyp holds`, () => {
      expect(holds(rel("0", hook, "echo", off, "0"), rel("0", hook, "echo", off, "1"))).toContain("file binding.gyp");
    });
  }
});

describe("ignore-scripts on one stage stays on that stage", () => {
  const pre = (v: string) => files({
    "package.json": JSON.stringify({ name: "p", version: "1.0.0", scripts: { postinstall: "npm_config_ignore_scripts=true echo ok | cross-env npm run x", x: "echo x", prex: `echo ${v}` } }),
  });
  test("a plain first stage with the assignment does not switch off the hooks of the next", () => expect(holds(pre("0"), pre("1"))).toContain("script prex"));
  test("control: without the assignment the pre script is named", () => {
    const f = (v: string) => files({ "package.json": JSON.stringify({ name: "p", version: "1.0.0", scripts: { postinstall: "echo ok | cross-env npm run x", x: "echo x", prex: `echo ${v}` } }) });
    expect(holds(f("0"), f("1"))).toContain("script prex");
  });
});

describe("a second stage pass keeps what the first read", () => {
  // The hook is piped, and so is a command in binding.gyp: the gyp read on the parent queues a stage job after the first pass has run.
  const gyp = `{'targets':[{'target_name':'a','sources':['<!(node lib/b.js | cat)']}]}`;
  const f = (x: string) => files({
    "package.json": JSON.stringify({ name: "p", version: "1.0.0", scripts: { postinstall: "cross-env npm run x | cat", x } }),
    "binding.gyp": gyp,
    "lib/b.js": "console.log('b')\n",
  });
  test("the script the hook's stage ran is still named", () => expect(holds(f("echo 0"), f("echo 1"))).toContain("script x"));

  // `node .` in a piped hook reaches the package's main: the stage's file is docs/a.js on the old side and docs/b.js on the new one (same bytes).
  const g = (main: string) => files({
    "package.json": JSON.stringify({ name: "p", version: "1.0.0", main, scripts: { postinstall: "node . | cat" } }),
    "binding.gyp": gyp,
    "docs/a.js": "console.log(1)\n",
    "docs/b.js": "console.log(1)\n",
    "lib/b.js": "console.log('b')\n",
  });
  test("a file only the hook's stage reached is still named", () => expect(holds(g("docs/a.js"), g("docs/b.js"))).toEqual(expect.arrayContaining(["file docs/a.js", "file docs/b.js"])));
});
