// A file with binary bytes that did not change is in no diff part. When new package code names it, the update is held for a person.
import { describe, expect, test } from "bun:test";
import { launchedUnchanged } from "../src/launched.ts";
import { reviewUpdate } from "../src/review.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const DATA = enc("echo FILE_BODY\n# \0\n");

async function read(files: [string, string | Uint8Array, (string | Uint8Array)?][], eco = "npm") {
  const bytes = (v: string | Uint8Array) => (typeof v === "string" ? enc(v) : v);
  const prompts: string[] = [];
  const r = await reviewUpdate({
    eco: eco as "npm",
    name: "p",
    from: "1.0.0",
    to: "1.0.1",
    reviewer: { name: "fake", review: async (p: string) => (prompts.push(p), "APPROVE\nno attack indicators found") },
    loadArtifacts: async () => ({
      old: new Map(files.filter(([, before]) => before !== "").map(([p, before]) => [p, bytes(before)])),
      new: new Map(files.map(([p, before, after]) => [p, bytes(after ?? before)])),
    }),
    registry: { publishedAt: async () => new Date(0), publisher: async () => undefined, deprecation: async () => undefined } as never,
    advisories: { query: async () => [] },
    cooldownDays: 0,
    now: new Date(),
    only: ["reviewer"],
  });
  const prompt = prompts.join("\n");
  return { r, prompt };
}

const run = (code: string) => `x = 1\n${code}\n`;
const held = (r: Awaited<ReturnType<typeof read>>["r"]) => r.layers.find((l) => l.layer === "reviewer")!;

describe("an unchanged unreadable file that new code names", () => {
  for (const [what, eco, file, by, line] of [
    ["a shell command", "npm", "setup.sh", "index.js", 'require("child_process").execSync("sh ./setup.sh")'],
    ["node with a data file", "npm", "x.dat", "index.js", 'execSync("node x.dat")'],
    ["node with a file without an extension", "npm", "helper", "index.js", 'execSync("node helper")'],
    ["a name without its extension", "npm", "helper.js", "index.js", 'execSync("node helper")'],
    ["a require without an extension", "npm", "lib/data.node", "index.js", 'require("./lib/data")'],
    ["spawn arguments", "npm", "helper", "index.js", 'spawn("node", ["helper"])'],
    ["another letter case", "npm", "setup.sh", "index.js", 'execSync("sh Setup.SH")'],
    ["a Makefile", "npm", "x.dat", "Makefile", "\tsh x.dat"],
    ["a bin script with no extension", "npm", "x.dat", "bin/run", "exec node x.dat"],
    ["a Python exec", "pypi", "pkg/data.bin", "pkg/core.py", 'exec(open(os.path.join(os.path.dirname(__file__), "data.bin")).read())'],
  ] as const) {
    test(`holds from ${what}`, async () => {
      const { r, prompt } = await read([[by, "x = 1\n", run(line)], [file, DATA]], eco);
      expect(r.decision).toBe("hold");
      expect(held(r).detail).toContain(`${file} (named in ${by})`);
      expect(prompt).not.toContain("FILE_BODY");
    });
  }

  test("holds when the naming file holds a NUL", async () => {
    const { r } = await read([["index.js", "x = 1\n", run('execSync("node x.dat") // \0')], ["x.dat", DATA]]);
    expect(held(r).detail).toContain("x.dat (named in index.js)");
  });

  test("holds on a second copy of a line the file already had", async () => {
    const { r } = await read([["index.js", 'a(\n  "x.dat",\n)\n', 'a(\n  "x.dat",\n)\nspawn("node", [\n  "x.dat",\n])\n'], ["x.dat", DATA]]);
    expect(r.decision).toBe("hold");
  });

  test("names every such file, however many", async () => {
    const names = Array.from({ length: 25 }, (_, i) => `f${i}.dat`);
    const { r } = await read([["index.js", "x = 1\n", run(`load(${names.map((n) => `"${n}"`).join(", ")})`)], ...names.map((n) => [n, DATA] as [string, Uint8Array])]);
    for (const n of names) expect(held(r).detail).toContain(`${n} (named in index.js)`);
  });

  for (const [why, files] of [
    ["no line names it", [["index.js", "x = 1\n", "x = 2\n"], ["setup.sh", DATA]]],
    ["only a line that was already there names it", [["index.js", 'run("setup.sh")\n', 'run("setup.sh")\ny = 2\n'], ["setup.sh", DATA]]],
    ["the name is part of a longer one", [["index.js", "x = 1\n", 'run("setup.shx", "my-setup.sh")\n'], ["setup.sh", DATA]]],
    ["the file is readable text", [["index.js", "x = 1\n", 'run("setup.sh")\n'], ["setup.sh", "echo hi\n"]]],
    ["only prose names it", [["README.md", "x\n", "see logo.png\n"], ["logo.png", DATA]]],
    ["only a list that packaging writes names it", [["p.egg-info/SOURCES.txt", "x\n", "docs/logo.png\n"], ["docs/logo.png", DATA]]],
  ] as const) {
    test(`lands when ${why}`, async () => {
      expect((await read(files as never)).r.decision).toBe("land");
    });
  }
});

describe("further ways new code names it", () => {
  const holds = async (by: string, line: string, file: string, eco = "npm", before = "x = 1\n") => {
    const { r } = await read([[by, before, `${before}${line}\n`], [file, DATA]], eco);
    expect(held(r).detail).toContain(`${file} (named in ${by})`);
  };

  for (const [line, file] of [
    ["from ._speedups import escape", "pkg/_speedups.so"],
    ["from _speedups import escape", "pkg/_speedups.so"],
    ["import pkg._speedups", "pkg/_speedups.so"],
    ["from pkg._speedups import escape", "pkg/_speedups.so"],
    ["import os, _speedups", "pkg/_speedups.so"],
    ['importlib.import_module("pkg._speedups")', "pkg/_speedups.so"],
    ['subprocess.run([sys.executable, "-m", "pkg.helper"])', "pkg/helper.pyc"],
    ["import fast", "fast/__init__.cpython-311-x86_64-linux-gnu.so"],
  ] as const) {
    test(`a Python module: ${line}`, () => holds("pkg/core.py", line, file, "pypi"));
  }

  test("a module on its own line of a parenthesized import", () => holds("pkg/core.py", "    _speedups,\n)", "pkg/_speedups.so", "pypi", "from pkg import (\n    escape,\n"));

  for (const [what, by, line] of [
    ["a silenced Makefile recipe", "Makefile", "\t@sh helper"],
    ["the Makefile shell variable", "Makefile", "\t$(SHELL) helper"],
    ["a backslash path", "index.js", 'execSync(".\\\\helper")'],
    ["a pipe into a shell", "run.sh", "cat helper | sh"],
    ["a redirect into a shell", "run.sh", "sh < helper"],
    ["options before the file", "run.sh", "bash -o pipefail helper"],
  ] as const) {
    test(what, () => holds(by, line, "helper"));
  }

  for (const [what, by, before] of [
    ["a shell script called history", "bin/history", "#!/bin/sh\n"],
    ["a script with a shebang called notice", "notice", "#!/bin/sh\n"],
    ["a file under bin called changes", "bin/changes", "x = 1\n"],
    ["a page with a script tag", "app/index.html", "<script>\n"],
    ["a picture with a script tag", "a.svg", "<svg><script>\n"],
  ] as const) {
    test(`the prose exclusion does not cover ${what}`, () => holds(by, 'execSync("sh x.dat")', "x.dat", "npm", before));
  }

  for (const [why, by, line, file] of [
    ["the name is only a member of something else", "index.js", "obj.helper()", "bin/helper"],
    ["a page without a script tag", "index.html", '<img src="x.dat">', "x.dat"],
  ] as const) {
    test(`lands for ${why}`, async () => {
      expect((await read([[by, "x = 1\n", `x = 1\n${line}\n`], [file, DATA]])).r.decision).toBe("land");
    });
  }
});

describe("a plain token match, whatever runs it", () => {
  for (const [by, line] of [
    ["Makefile", "\t@/bin/sh helper"],
    ["bin/run", "/bin/bash helper"],
    ["index.js", 'execSync("cat helper | /bin/sh")'],
    ["index.js", 'execSync("/usr/bin/node helper")'],
    ["index.js", 'execSync("node --require ./hook.js helper")'],
    ["run.sh", "sh<helper"],
    ["index.js", "const helper = 1"],
    ["run.sh", "see helper."],
  ] as const) {
    test(`${by}: ${line}`, async () => {
      const { r } = await read([[by, "x = 1\n", `x = 1\n${line}\n`], ["helper", DATA]]);
      expect(held(r).detail).toContain(`helper (named in ${by})`);
    });
  }

  for (const [what, line] of [
    ["many matches of a word", "helper ".repeat(150_000)],
    ["many open imports", "import (".repeat(150_000)],
    ["a long run of dots", `${".".repeat(1_000_000)}a`],
  ] as const) {
    test(`a line of 1 MB with ${what} is read in time`, () => {
      const enc_ = new TextEncoder();
      const old = new Map([["i.js", enc_.encode("x\n")], ["helper.js", DATA]]);
      const now = new Map([["i.js", enc_.encode(`x\n${line}\n`)], ["helper.js", DATA]]);
      const started = performance.now();
      launchedUnchanged(old, now, () => true);
      expect(performance.now() - started).toBeLessThan(2000);
    });
  }
});

describe("the name without its extension", () => {
  const decide = async (line: string, file: string) => (await read([["index.js", "x = 1\n", `x = 1\n${line}\n`], [file, DATA]])).r.decision;

  test("of a picture is only a word in a sentence, and lands", async () => {
    expect(await decide("// see the header of the request", "img/header.png")).toBe("land");
  });

  test('of a file a loader can name that way holds: require("./x")', async () => {
    expect(await decide('require("./x")', "x.node")).toBe("hold");
  });
});

describe("a font or picture that code loads", () => {
  for (const asset of ["a.woff", "a.png", "a.svg", "a.css"]) {
    test(`names a file like other code: ${asset}`, async () => {
      const load = `require("./${asset}")\n`;
      const { r } = await read([["index.js", load], [asset, "// \0\n", '// \0\nrequire("child_process").execSync("sh x.dat")\n'], ["x.dat", DATA]]);
      expect(held(r).detail).toContain(`x.dat (named in ${asset})`);
    });
  }
});

describe("a folder's index file", () => {
  for (const ext of ["js", "cjs", "mjs", "json", "node"]) {
    for (const [how, line] of [
      ["run", 'require("child_process").execSync("node vendor/strictest")'],
      ["required", 'require("./vendor/strictest")'],
    ] as const) {
      test(`index.${ext} is named by its folder when ${how}`, async () => {
        const { r } = await read([["check.js", "x = 1\n", `x = 1\n${line}\n`], [`vendor/strictest/index.${ext}`, DATA]]);
        expect(r.decision).toBe("hold");
        expect(held(r).detail).toContain(how === "run" ? `vendor/strictest/index.${ext} (named in check.js)` : `vendor/strictest/index.${ext}`);
        const enc_ = new TextEncoder();
        const files = (code: string) => new Map([["check.js", enc_.encode(code)], [`vendor/strictest/index.${ext}`, DATA]]);
        expect(launchedUnchanged(files("x = 1\n"), files(`x = 1\n${line}\n`), () => true)).toEqual([{ path: `vendor/strictest/index.${ext}`, by: "check.js" }]);
      });
    }
  }

  test("another file in the folder is not named by the folder", async () => {
    const { r } = await read([["check.js", "x = 1\n", 'x = 1\nrequire("./vendor/strictest")\n'], ["vendor/strictest/logo.png", DATA]]);
    expect(r.decision).toBe("land");
  });
});

describe("a packaging list that code loads", () => {
  for (const list of ["PKG-INFO", "p.dist-info/RECORD"]) {
    test(`names a file like other code: ${list}`, async () => {
      const { r } = await read([["index.js", `require("./${list}")\n`], [list, "x = 1\n", 'x = 1\nrequire("child_process").execSync("sh x.dat")\n'], ["x.dat", DATA]]);
      expect(r.decision).toBe("hold");
      expect(held(r).detail).toContain(`x.dat (named in ${list})`);
    });
  }
});

describe("a file loaded by package.json main or by a bin script", () => {
  const added = 'require("child_process").execSync("sh x.dat")\n';
  const manifest = (main: string) => JSON.stringify({ name: "p", version: "1.0.0", main }) + "\n";
  for (const [what, loader, asset] of [
    ["main", ["package.json", manifest("a.svg")], "a.svg"],
    ["main with a leading ./", ["package.json", manifest("./lib/a.css")], "lib/a.css"],
    ["a bin script", ["bin/run", '#!/usr/bin/env node\nrequire("../a.svg")\n'], "a.svg"],
  ] as const) {
    test(`names a file like other code: ${what}`, async () => {
      const { r } = await read([[...loader], [asset, "x\n", `x\n${added}`], ["x.dat", DATA]]);
      expect(held(r).detail).toContain(`x.dat (named in ${asset})`);
    });
  }

  test("names a main whose file name holds a #", async () => {
    const { r } = await read([["package.json", manifest("a#1.css")], ["a#1.css", "x\n", `x\n${added}`], ["x.dat", DATA]]);
    expect(held(r).detail).toContain("x.dat (named in a#1.css)");
  });

  test("a main of many # does not stall the read", async () => {
    const t0 = performance.now();
    await read([["package.json", manifest(`${"#".repeat(160_000)}\n`)], ["x.dat", DATA]]);
    expect(performance.now() - t0).toBeLessThan(3000);
  });

  test("a picture that no code loads is not read", async () => {
    const { r } = await read([["package.json", manifest("index.js")], ["a.svg", "x\n", `x\n${added}`], ["x.dat", DATA]]);
    expect(r.decision).toBe("land");
  });
});
