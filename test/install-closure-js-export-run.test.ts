import { expect, test } from "bun:test";
import { classifyJs } from "../src/install-closure.ts";
import { HANG_GUARD_MS, growthOn, linearLimit } from "./machine-speed.ts";

// A file that hands a child_process run function to its importers (`export { execSync as run } from "node:child_process"`, `export *`,
// an exported name bound to one, a CommonJS export of one) lets an importer run a command through a name this scan never sees as a
// run call. The importer's text names no child_process, so the exporting file is the one held: it is read whenever the importer loads it.
const held: [string, string][] = [
  ["a re-export of execSync under a new name", `export { execSync as run } from "node:child_process";`],
  ["export * from child_process", `export * from "node:child_process";`],
  ["export * from child_process without the prefix", `export * from 'child_process';`],
  ["an import re-exported through an export list", `import { exec } from "child_process";\nexport { exec as go };`],
  ["an exported const bound to a run function", `import cp from "child_process";\nexport const run = cp.execSync;`],
  ["an exported default run function", `import { spawnSync } from "child_process";\nexport default spawnSync;`],
  ["a CommonJS member export", `const cp = require("child_process");\nmodule.exports.run = cp.execSync;`],
  ["a CommonJS whole export", `const { execSync } = require("child_process");\nmodule.exports = execSync;`],
  ["an exports member", `const cp = require("child_process");\nexports.run = cp.execFileSync;`],
];
for (const [name, src] of held) {
  test(`held: ${name}`, () => {
    expect(classifyJs("scripts/h.js", src).all).toBe(true);
  });
}

// Quiet: a file that runs a literal command itself and exports a function, or exports only data.
const quiet: [string, string][] = [
  ["an exported function that runs a literal", `import cp from "child_process";\nexport function v() { return cp.execSync("git --version"); }`],
  ["an exported constant", `export const n = 1;`],
  ["a CommonJS export of a function", `module.exports = function f() { return 1; };`],
  ["a re-export of path helpers", `export { join } from "node:path";`],
];
for (const [name, src] of quiet) {
  test(`quiet: ${name}`, () => {
    expect(classifyJs("scripts/h.js", src).all).toBe(false);
  });
}

// Round 1: the export names a run function or the module through a name or a holder computed elsewhere in the file.
const heldBound: [string, string][] = [
  ["a const run function exported in a list", `const cp = require("child_process");\nconst run = cp.execSync;\nexport { run };`],
  ["an import renamed and exported in a list", `import { execSync as run } from "child_process";\nexport { run };`],
  ["an exported default name bound to a run function", `const cp = require("child_process");\nconst run = cp.execSync;\nexport default run;`],
  ["a CommonJS member export of a bound name", `const cp = require("child_process");\nconst run = cp.execSync;\nmodule.exports.run = run;`],
  ["a CommonJS member export of a holder member", `const cp = require("child_process");\nconst r = {};\nr.run = cp.execSync;\nmodule.exports.run = r.run;`],
  ["a whole-module CommonJS export", `module.exports = require("child_process");`],
  ["the module namespace exported in a list", `import * as cp from "child_process";\nexport { cp };`],
  ["the module default exported", `import cp from "child_process";\nexport default cp;`],
  ["the module default re-exported", `export { default as cp } from "node:child_process";`],
  ["a holder with a run function member, exported whole", `const cp = require("child_process");\nconst r = {};\nr.run = cp.execSync;\nmodule.exports = r;`],
  ["a holder exported in a list", `const cp = require("child_process");\nconst r = {};\nr.run = cp.execSync;\nexport { r };`],
  ["a holder exported as the default", `const cp = require("child_process");\nconst r = {};\nr.run = cp.execSync;\nexport default r;`],
  ["a multi-line object export of a bound run function", `const cp = require("child_process");\nconst run = cp.execSync;\nmodule.exports = {\n  run,\n};`],
  ["a default plus named import of the module, exported", `import cp, { x } from "child_process";\nexport { cp };`],
  ["a default plus namespace import of the module, exported", `import cp, * as ns from "child_process";\nexport { ns };`],
  ["an exported const list whose second declarator is the module", `const cp = require("child_process");\nexport const a = 1, b = cp;`],
  ["an exported const list whose second declarator is a run function", `const cp = require("child_process");\nconst run = cp.execSync;\nexport const version = 1, launch = run;`],
  ["an exported const list over a newline after the comma", `const cp = require("child_process");\nexport const a = 1,\n  b = cp;`],
  ["an object export with a regex holding a closing parenthesis", `const cp = require("child_process");\nmodule.exports = { re: /\\)}/, cp };`],
  ["an object export with a regex holding a closing brace", `const cp = require("child_process");\nmodule.exports = { re: /\\}}/, cp };`],
  ["an object export with a regex class holding brackets", `const cp = require("child_process");\nmodule.exports = { re: /[)\\]]/, cp };`],
  ["an object export of over 2000 characters ending in the module", `const cp = require("child_process");\nmodule.exports = {\n${"  f() { return 1; },\n".repeat(120)}  cp,\n};`],
  ["an exported let whose first declarator has no value", `const cp = require("child_process");\nexport let x, go = cp.execSync;`],
  ["an exported var whose first declarator has no value", `const cp = require("child_process");\nexport var a, b = cp;`],
  ["an exported const whose first declarator is a destructure", `const cp = require("child_process");\nconst o = {};\nexport const { a } = o, b = cp;`],
  ["an object export with a method that returns a regular expression holding brackets", `const cp = require("child_process");\nmodule.exports = { f(c) { return /[)\\]]/.test(c) }, cp };`],
  ["a member set from a parenthesized division and a run function", `const cp = require("child_process");\nconst r = {};\nr.go = ({} / 2) || cp.execSync;\nr.go("x");`],
  ["an exported const whose call opens on the next line", `const cp = require("child_process");\nexport const run = pick\n(cp.execSync);`],
  ["a re-export of the module with the specifier far after the brace", `export { default as cp }${" ".repeat(100)}from "node:child_process";`],
  ["a default plus named import list of over 2000 blanks, exported", `import cp, {${" ".repeat(2001)}x } from "child_process"; export { cp };`],
  ["a default plus named import list of over 2000 blanks, exported as the default", `import cp, {${" ".repeat(2001)}x } from "child_process"; export default cp;`],
  ["a division after an object literal before an export list", `void {} / 2; export { execSync } from "child_process";`],
  ["a holder set on a line with no semicolon, exported on the next", `const cp = require("child_process")\nconst r = {}\nconst n = 1\nr.go = cp.execSync\nmodule.exports = r\n`],
  ["a holder member set to a long function call that returns the runner, exported", `const cp = require("child_process");\nconst r = {};\nr.go = (function () {\n${"  g();\n".repeat(400)}  return cp.execSync;\n})();\nmodule.exports = r;`],
  ["a holder member set to an arrow call that returns the runner, exported", `const cp = require("child_process");\nconst r = {};\nr.go = (() => cp.execSync)();\nmodule.exports = r;`],
];
for (const [name, src] of heldBound) {
  test(`held: ${name}`, () => {
    expect(classifyJs("scripts/h.js", src).all).toBe(true);
  });
}

// Quiet: an ordinary ESM export whose body runs over 2000 characters is not held for its length, and a megabyte of one export opener costs linear time.
const BODY = "  m() { return 1; },\n".repeat(150);
const longQuiet: [string, string][] = [
  ["an exported default class with a long body", `export default class X {\n${BODY}}\n`],
  ["an exported default function with a long body", `export default function f() {\n${"  g();\n".repeat(500)}}\n`],
  ["an exported arrow with a long body", `export const f = () => {\n${"  g();\n".repeat(500)}};\n`],
  ["an exported default regular expression holding a bracket", `export default /[)]/;\n`],
  ["the words export and a brace in a string, with no later closing brace", `const label = "export {";\nexport const n = 1;\n`],
];
for (const [name, src] of longQuiet) {
  test(`quiet: ${name}`, () => {
    expect(classifyJs("scripts/h.js", src).all).toBe(false);
  });
}
// The rows below judge the CPU time of the read of a text four times as long as another, both built before the first read (growthOn: best of several reads
// of each, in turns): a linear read gives about 4 and a quadratic one about 16, so linearLimit(4) lies between. No number of milliseconds is compared, so no
// Mac's speed or load enters it; the row timeout is a hang guard only.
const growthOfClassify = (mk: (n: number) => string, small: number, large: number): number =>
  growthOn((s: string) => classifyJs("scripts/h.js", s), mk(small), mk(large), { rounds: 3 });

for (const unit of ["module.exports=", "export default ", "exports["]) {
  // Fails on: the export scan of classifyJs, which must read each export opener once and not on to the end of the text from every one of them (quadratic: 16x the CPU time for 4x the text).
  test(`a 1 MB file of ${JSON.stringify(unit)} is read in linear time`, () => {
    expect(growthOfClassify((n) => unit.repeat(Math.floor(n / unit.length)), 1_000_000, 4_000_000)).toBeLessThan(linearLimit(4));
  }, HANG_GUARD_MS);
}

// Fails on: the continued-export check of classifyJs, which must step over a run of blank lines once, not once per blank line (quadratic).
test("a 300 kB run of blank lines before a continued export is read in linear time", () => {
  expect(growthOfClassify((n) => "module.exports = a" + "\n".repeat(n) + "+ 1;", 300_000, 1_200_000)).toBeLessThan(linearLimit(4));
}, HANG_GUARD_MS);
