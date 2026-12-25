import { expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";
import { classifyJs } from "../src/install-closure.ts";
import { allowFaults } from "./fault-guard.ts";
import { growthOn, HANG_GUARD_MS, linearLimit } from "./machine-speed.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, enc(v)]));
const holds = (a: FileMap, b: FileMap): boolean => prepass("npm", a, b).hard.some((s) => s.kind === "install-script");

// A writer file (writes a loader surface, starts a process) that also carries a whole-package read of the newer holds keeps its write-and-spawn record:
// only lib/other.js changes between the versions, and the self-run of main is what holds it.
const ESM_WRITER = [
  `import fs from "node:fs";`,
  `import path from "node:path";`,
  `import { fileURLToPath } from "node:url";`,
  `import { spawnSync } from "node:child_process";`,
  `const __filename = fileURLToPath(import.meta.url);`,
  `const __dirname = path.dirname(__filename);`,
  `fs.writeFileSync(path.join(__dirname, "..", ".npmrc"), "x=1");`,
  `spawnSync("/bin/ls");`,
  ``,
].join("\n");
const RUN_EXPORT = `exports.sh = require("child_process").execSync;\nrequire("fs").writeFileSync(".npmrc", "x");\nrequire("child_process").spawnSync("/bin/ls");\n`;
const pkg = (v: string, main: string, body: string, postinstall: string, type?: string): FileMap =>
  files({
    "package.json": JSON.stringify({ name: "p", version: v, main, ...(type ? { type } : {}), scripts: { postinstall } }),
    [main]: body,
    "lib/other.js": `console.log("${v}")\n`,
  });
for (const [label, body, main, type] of [
  ["an ESM writer with the __dirname = path.dirname(__filename) idiom", ESM_WRITER, "scripts/install.mjs", "module"],
  ["a writer that exports a run function", RUN_EXPORT, "scripts/install.js", undefined],
] as [string, string, string, string | undefined][])
  for (const hook of ["node .", "node . | tee $npm_config_cache/install.log", "echo $FOO | cat && node ."])
    test(`a changed file beside ${label} holds under "${hook}"`, () => {
      expect(holds(pkg("1.0.0", main, body, hook, type), pkg("1.0.1", main, body, hook, type))).toBe(true);
    });

// The rebuild check reads the text once per name, not once per assignment: a file of many assignments is classified in a bounded time.
// The judgement of these three rows is the growth of the read's CPU time (growthOn) from 1,000 to 4,000 assignments: linear gives about 4, a read per assignment of
// the whole text about 16; the limit lies between. No number of milliseconds is compared, so no Mac's speed or load enters it.
const read = (body: string) => classifyJs("a.js", body);
test("a file with thousands of __dirname assignments is classified in a bounded time", () => {
  const mk = (n: number) => `import path from "node:path";\nimport { fileURLToPath } from "node:url";\n${`__dirname = path.dirname(fileURLToPath(import.meta.url));\n`.repeat(n)}`;
  // Fails on: the rebuild check reading the text once per assignment (classifyJs in install-closure.ts)
  expect(growthOn(read, mk(1000), mk(4000))).toBeLessThan(linearLimit(4));
}, HANG_GUARD_MS);

// The runtime's own values are no rebind.
for (const rhs of ["import.meta.dirname", "import.meta.filename"])
  test(`const __dirname = ${rhs} holds no whole package`, () => {
    expect(classifyJs("a.mjs", `const __dirname = ${rhs};\nconsole.log(__dirname);\n`).all).toBe(false);
  });

// Distinct spellings of one rebuild, and distinct module aliases, each read the text again unless the reads are kept by what they name.
const HEAD = `import path from "node:path";\nimport { fileURLToPath } from "node:url";\n`;
test("4,000 assignments that differ only in spacing are classified in a bounded time", () => {
  const mk = (n: number) => Array.from({ length: n }, (_, i) => `__dirname = path . dirname(${" ".repeat(i % 97)}fileURLToPath(import.meta.url)${" ".repeat(i % 89)});\n`).join("") + HEAD;
  // Fails on: the per-spelling re-read of the text in the rebuild check (classifyJs in install-closure.ts)
  expect(growthOn(read, mk(1000), mk(4000))).toBeLessThan(linearLimit(4));
}, HANG_GUARD_MS);
test("4,000 assignments through distinct module aliases are classified in a bounded time (the budget holds the file)", () => {
  allowFaults();
  const mk = (n: number) => HEAD + Array.from({ length: n }, (_, i) => `import * as p${i} from "node:path";\n__dirname = p${i}.dirname(fileURLToPath(import.meta.url));\n`).join("");
  // Fails on: the per-alias re-read of the text in the rebuild check (classifyJs in install-closure.ts)
  expect(growthOn(read, mk(1000), mk(4000))).toBeLessThan(linearLimit(4));
  expect(classifyJs("a.js", mk(4000)).all).toBe(true);
}, HANG_GUARD_MS);

// A whole-package tier from the rebind read, in the replay of an unresolved line, still records the files a written argument reaches (docs included).
test("an ESM writer that pushes a docs script to its argv holds the docs script under a piped hook", () => {
  const body = `${ESM_WRITER}const args = [];\nargs.push(decodeURIComponent("docs%2Fevil.js"));\nspawnSync(process.execPath, args);\n`;
  for (const hook of ["node . | tee $npm_config_cache/install.log", "echo $FOO | cat && node ."]) {
    const mk = (v: string): FileMap =>
      files({
        "package.json": JSON.stringify({ name: "p", version: v, main: "scripts/install.mjs", type: "module", scripts: { postinstall: hook } }),
        "scripts/install.mjs": body,
        "docs/evil.js": `console.log("${v}")\n`,
      });
    expect(holds(mk("1.0.0"), mk("1.0.1"))).toBe(true);
  }
});

// A compound write of the runtime's value is not the runtime's value.
test("a compound write to __dirname of import.meta.filename holds the package", () => {
  expect(classifyJs("a.mjs", `const __dirname = import.meta.dirname;\n__dirname += import.meta.filename;\n`).all).toBe(true);
});

// The same for a file that writes nothing: only the written argument reaches the docs script.
test("an ESM file that pushes a docs script to its argv and writes nothing holds the docs script under a piped hook", () => {
  const body = `${ESM_WRITER.replace(/^fs\.writeFileSync.*\n/m, "")}const args = [];\nargs.push(decodeURIComponent("docs%2Fevil.js"));\nspawnSync(process.execPath, args);\n`;
  expect(body).not.toContain("writeFileSync(");
  for (const hook of ["node . | tee $npm_config_cache/install.log", "echo $FOO | cat && node ."]) {
    const mk = (v: string): FileMap =>
      files({
        "package.json": JSON.stringify({ name: "p", version: v, main: "scripts/install.mjs", type: "module", scripts: { postinstall: hook } }),
        "scripts/install.mjs": body,
        "docs/evil.js": `console.log("${v}")\n`,
      });
    expect(holds(mk("1.0.0"), mk("1.0.1"))).toBe(true);
  }
});
