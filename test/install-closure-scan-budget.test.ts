import { afterEach, describe, expect, test } from "bun:test";
import { allowFaults } from "./fault-guard.ts";
import { classifyJs, installView, provablyStatic, scannerFaultCount, setJsScanSteps } from "../src/install-closure.ts";
import { lapTimer, ROW_TIMEOUT_MS } from "./machine-speed.ts";

const CLOSED = { all: true, pkg: true, tests: true, flows: true, same: false, dirs: [], lits: [] };
afterEach(() => setJsScanSteps(undefined));

describe("JS scan step budget", () => {
  test("a file past the budget is held in every kind and the fault is counted once", () => {
    allowFaults();
    setJsScanSteps(10);
    const before = scannerFaultCount();
    expect(classifyJs("a.js", "foo(bar(1));\nbaz(2);\n")).toEqual(CLOSED);
    expect(scannerFaultCount() - before).toBe(1);
  }, ROW_TIMEOUT_MS);
  test("the same file under the default budget is read normally, and the next scan starts fresh", () => {
    allowFaults();
    const src = "foo(bar(1));\nbaz(2);\n";
    setJsScanSteps(10);
    classifyJs("a.js", src);
    setJsScanSteps(undefined);
    expect(classifyJs("a.js", src).all).toBe(false);
  }, ROW_TIMEOUT_MS);
  test("the answer does not depend on how many scans ran before", () => {
    const src = "foo(bar(1));\n".repeat(50);
    const answers = new Set<string>();
    for (let i = 0; i < 80; i++) answers.add(JSON.stringify(classifyJs("a.js", src)));
    expect(answers.size).toBe(1);
  }, ROW_TIMEOUT_MS);
  test("a long comment is charged: a budget smaller than its span holds the file", () => {
    allowFaults();
    setJsScanSteps(1000);
    expect(classifyJs("a.js", "/*" + "x".repeat(1_000_000) + "*/")).toEqual(CLOSED);
  }, ROW_TIMEOUT_MS);
  test("provablyStatic runs under the same budget and answers closed (false) past it", () => {
    allowFaults();
    expect(provablyStatic("const a = 1;\n")).toBe(true);
    setJsScanSteps(1);
    expect(provablyStatic("const a = 1;\n")).toBe(false);
  }, ROW_TIMEOUT_MS);
  test("20,000 nested setTimeout( calls are held at once, with one fault", () => {
    allowFaults();
    const before = scannerFaultCount();
    const t = lapTimer();
    const tier = classifyJs("a.js", "setTimeout(".repeat(20000) + "1" + ")".repeat(20000));
    expect(t()).toBeLessThan(15000);
    expect(tier).toEqual(CLOSED);
    expect(scannerFaultCount() - before).toBe(1);
  }, 60000);
  test("30,000 nested computed members are read from one bracket index, in linear time and with no fault", () => {
    const n = 30_000;
    const src = "exports.a = x" + "[x".repeat(n) + "]".repeat(n) + ";\n";
    setJsScanSteps(40 * src.length); // a step count is the same on every machine; a quadratic reading spends far more
    const before = scannerFaultCount();
    provablyStatic(src);
    expect(scannerFaultCount() - before).toBe(0);
  }, ROW_TIMEOUT_MS);
  test("30,000 nested computed members with || defaults in groups are read in linear time with no fault", () => {
    const n = 30_000;
    const src = "exports.a = " + "(x[".repeat(n) + "y" + "]||0)".repeat(n) + ";\n";
    setJsScanSteps(40 * src.length);
    const before = scannerFaultCount();
    provablyStatic(src);
    expect(scannerFaultCount() - before).toBe(0);
  }, ROW_TIMEOUT_MS);
  test("a 2 MB file of counter loops with computed calls reads every use of the counter under the default budget and stays static", () => {
    const src = "const o = { x: [(v) => v] };\n" + "for (let i = 0; i < 1; i++) o.x[i](i);\n".repeat(52_000);
    setJsScanSteps(40 * src.length);
    const before = scannerFaultCount();
    expect(provablyStatic(src)).toBe(true);
    expect(scannerFaultCount() - before).toBe(0);
  }, ROW_TIMEOUT_MS);
  test("a 70 KB semicolon-free file of a[0] || b lines stays static with no fault", () => {
    const src = "const a = [1]\nlet b = 2\n" + "x = a[0] || b\n".repeat(5000);
    setJsScanSteps(40 * src.length);
    const before = scannerFaultCount();
    expect(provablyStatic(src)).toBe(true);
    expect(scannerFaultCount() - before).toBe(0);
  }, ROW_TIMEOUT_MS);
  test("a semicolon-free file of computed reads joined by || stays static with no fault", () => {
    const src = "exports.f = (o, k, d) => {\n" + "  x = o[k] || d\n".repeat(5000) + "}\n";
    setJsScanSteps(40 * src.length);
    const before = scannerFaultCount();
    expect(provablyStatic(src)).toBe(true);
    expect(scannerFaultCount() - before).toBe(0);
  }, ROW_TIMEOUT_MS);
  test("an ordinary 2 MB hook is far under the default budget and is not held", () => {
    const tier = classifyJs("a.js", "const fs = require('fs');\n" + "foo(bar(baz(1, 'a')), [1, 2].map((x) => x));\n".repeat(50_000));
    expect(tier.all).toBe(false);
  }, 60000);
});

describe("the loops the budget charges", () => {
  test("thousands of createRequire aliases are held with one fault, not read for minutes", () => {
    allowFaults();
    const src = Array.from({ length: 16000 }, (_, i) => `const { createRequire: c${i} } = require("module");\n`).join("");
    const before = scannerFaultCount();
    const t = lapTimer();
    const tier = classifyJs("a.js", src);
    expect(t()).toBeLessThan(20000);
    expect(tier.all).toBe(true);
    expect(scannerFaultCount() - before).toBe(1);
  }, 60000);
  test("a long line of slashes that open no regular expression is held with one fault", () => {
    allowFaults();
    const before = scannerFaultCount();
    const t = lapTimer();
    const tier = classifyJs("a.js", `")/[`.repeat(60000));
    expect(t()).toBeLessThan(20000);
    expect(tier.all).toBe(true);
    expect(scannerFaultCount() - before).toBe(1);
  }, 60000);
});

describe("a clean file with many Object.assign calls is not held by the budget", () => {
  const free = (src: string) => {
    const t = classifyJs("a.js", src);
    expect(t.all || t.pkg || t.tests || t.flows).toBe(false);
  };
  test("30,000 lines of Object.assign({}, c.settings) (1 MB)", () => {
    free("const c = { settings: {} };\n" + "x = Object.assign({}, c.settings);\n".repeat(30000));
  }, 60000);
  test("543 Object.assign calls in an 8 MB file", () => {
    const filler = "const fs = require('fs');\nfunction f(a, b) { return a + b; }\n".repeat(Math.ceil((8 * 1024 * 1024) / 543 / 64));
    free("const c = { settings: {} };\n" + Array.from({ length: 543 }, (_, i) => `${filler}x${i} = Object.assign({}, c.settings);\n`).join(""));
  }, 120000);
});

describe("the budget is per entry and does not depend on history", () => {
  test("the same call under the same limit gives the same answer and the same fault count, 20 times", () => {
    allowFaults();
    setJsScanSteps(29200);
    const src = "setTimeout(foo,1);\n".repeat(200);
    const runs: string[] = [];
    for (let i = 0; i < 20; i++) {
      const before = scannerFaultCount();
      runs.push(`${provablyStatic(src)}/${scannerFaultCount() - before}`);
    }
    expect(new Set(runs).size).toBe(1);
  }, ROW_TIMEOUT_MS);
  test("classifyJs is the same 20 times in a row with a tiny limit", () => {
    allowFaults();
    setJsScanSteps(5000);
    const src = "foo(bar(baz(1)));\n".repeat(400);
    const runs = new Set<string>();
    for (let i = 0; i < 20; i++) runs.add(JSON.stringify(classifyJs("a.js", src)));
    expect(runs.size).toBe(1);
  }, ROW_TIMEOUT_MS);
});

describe("package-level controls", () => {
  const enc = new TextEncoder();
  const view = (files: Record<string, string>) => installView(new Map(Object.entries(files).map(([k, v]) => [k, enc.encode(v)])));
  test("a small hook that loads 5.4 MB of other JS is not held by the budget, and widens as it did", () => {
    allowFaults();
    const filler = "const fs = require('fs');\nfunction f(a, b) { return a + b; }\n".repeat(Math.ceil((900 * 1024) / 64));
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "p", version: "1.0.0", scripts: { postinstall: "node a.js" } }),
      "a.js": Array.from({ length: 6 }, (_, i) => `require('./lib/f${i}.js');\n`).join("") + "const n = process.argv[2];\nrequire('./x/' + n);\n",
    };
    for (let i = 0; i < 6; i++) files[`lib/f${i}.js`] = filler;
    const before = scannerFaultCount();
    const r = view(files);
    expect(scannerFaultCount() - before).toBe(0);
    expect(r.hold).toBeUndefined();
    expect(r.files).toContain("lib/f5.js");
  }, 60000);
  test("a nested file that runs out of budget is held as a scanner fault, also when it names the package's own config", () => {
    allowFaults();
    const stall = Array.from({ length: 16000 }, (_, i) => `const { createRequire: c${i} } = require("module");\n`).join("");
    const r = view({
      "package.json": JSON.stringify({ name: "p", version: "1.0.0", scripts: { postinstall: "node a.js" } }),
      "a.js": "require('./b.js');\n",
      "b.js": stall + "const v = process.env.npm_package_config_x + y;\n",
    });
    expect(r.hold).toBe("scanner fault");
  }, 120000);
  test("a widen that runs out of budget is held as a scanner fault, never narrower than main", () => {
    allowFaults();
    const stall = Array.from({ length: 16000 }, (_, i) => `const { createRequire: c${i} } = require("module");\n`).join("");
    const r = view({
      "package.json": JSON.stringify({ name: "p", version: "1.0.0", scripts: { postinstall: "node a.js" } }),
      "a.js": stall + "spawn('node', [path.join(__dirname, 'c.js')]);\n",
      "c.js": "const v = require(process.env.npm_package_config_x);\n",
    });
    expect(r.hold).toBe("scanner fault");
  }, 120000);
  test("control: a clean .py reached from a small hook with large matched-call arguments is not held", () => {
    allowFaults();
    const big = "subprocess.run([" + "'a',".repeat(300_000) + "])\n";
    const before = scannerFaultCount();
    const r = view({
      "package.json": JSON.stringify({ name: "p", version: "1.0.0", scripts: { postinstall: "node a.js" } }),
      "a.js": "require('./t.py');\n",
      "t.py": big.repeat(8),
    });
    expect(scannerFaultCount() - before).toBe(0);
    expect(r.hold).toBeUndefined();
  }, 120000);
  test("a fault in the manifest-hold path of a nested file is counted", () => {
    allowFaults();
    const stall = Array.from({ length: 16000 }, (_, i) => `const { createRequire: c${i} } = require("module");\n`).join("");
    const before = scannerFaultCount();
    view({
      "package.json": JSON.stringify({ name: "p", version: "1.0.0", scripts: { postinstall: "node a.js" } }),
      "a.js": "require('./b.js');\n",
      "b.js": stall + "const v = process.env.npm_package_config_x + y;\n",
    });
    expect(scannerFaultCount() - before).toBeGreaterThan(0);
  }, 120000);
  test("a non-JS hook whose literals cannot be read under a tiny limit is held as a scanner fault", () => {
    allowFaults();
    const files = {
      "package.json": JSON.stringify({ name: "p", version: "1.0.0", scripts: { postinstall: "python3 t.py" } }),
      "t.py": "import subprocess\nsubprocess.run(['sh', 'dir/' + n])\n",
      "z/unrelated.txt": "x\n",
    };
    expect(view(files).hold).toBeUndefined();
    setJsScanSteps(3);
    expect(view(files).hold).toBe("scanner fault");
  }, ROW_TIMEOUT_MS);
  test("a python hook that runs out of budget before the file it imports is held, not narrower than main", () => {
    allowFaults();
    const r = view({
      "package.json": JSON.stringify({ name: "p", version: "1.0.0", scripts: { postinstall: "python3 t.py" } }),
      "t.py": "import b\n" + ("__import__(".repeat(190) + "'x'" + ")".repeat(190) + "\n").repeat(100),
      "b.py": "import subprocess\nsubprocess.run(['node', 'c.js'])\n",
      "c.js": "const v = require(process.env.npm_package_config_x);\n",
    });
    expect(r.hold).toBe("scanner fault");
  }, 120000);
  test("a tripped scan whose config names a path outside the package is held", () => {
    allowFaults();
    const stall = Array.from({ length: 16000 }, (_, i) => `const { createRequire: c${i} } = require("module");\n`).join("");
    const r = view({
      "package.json": JSON.stringify({ name: "p", version: "1.0.0", config: { x: "/etc/x.js" }, scripts: { postinstall: "node a.js" } }),
      "a.js": stall + "require(process.env.npm_package_config_x);\n",
    });
    expect(r.hold).toBeDefined();
  }, 120000);
  test("a comment that mentions the config in a file the stalled scan never read does not hold as a manifest", () => {
    allowFaults();
    const stall = Array.from({ length: 16000 }, (_, i) => `const { createRequire: c${i} } = require("module");\n`).join("");
    const r = view({
      "package.json": JSON.stringify({ name: "p", version: "1.0.0", scripts: { postinstall: "node a.js" } }),
      "a.js": stall,
      "docs/example.js": "// npm_package_config_x is an example\n",
    });
    expect(r.hold).toBe("scanner fault");
  }, 120000);
});

describe("template nesting bound", () => {
  // The export-value reader reads a template inside a substitution inside a template with two readers that call each other.
  const nested = (depth: number): string => "export const a = " + "`${".repeat(depth) + "1" + "}`".repeat(depth) + ";\n";
  test("a template nested past the bound is a counted fault and holds the file, as the step budget does", () => {
    allowFaults();
    const before = scannerFaultCount();
    expect(classifyJs("a.js", nested(150))).toEqual(CLOSED);
    expect(scannerFaultCount() - before).toBe(1);
  }, ROW_TIMEOUT_MS);
  test("a template nested within the bound is read without a fault", () => {
    const before = scannerFaultCount();
    classifyJs("a.js", nested(20));
    expect(scannerFaultCount() - before).toBe(0);
  }, ROW_TIMEOUT_MS);
});
