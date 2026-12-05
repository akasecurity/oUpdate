import { expect, test } from "bun:test";
import { classifyJs } from "../src/install-closure.ts";
import { scaled } from "./machine-speed.ts";

const CP = `const cp = require("child_process");\n`;
const L = `"EVIL.JS".toLowerCase()`;

// A run function stored on an object member (`r.run = cp.execSync`) and called through it runs a command built from a folded name, as a
// plain `cp.execSync("node " + name)` does: the file it names can be any file, so the whole package is held.
const held: [string, string][] = [
  ["a member set to execSync, called with a folded name", CP + `const r = {}; r.run = cp.execSync; r.run("node " + ${L});`],
  ["the same, through call", CP + `const r = {}; r.run = cp.execSync; r.run.call(null, "node " + ${L});`],
  ["a member set to a renamed run function", CP + `const e = cp.execSync; const r = {}; r.go = e; r.go("node " + ${L});`],
  ["a member of a member", CP + `const r = { o: {} }; r.o.run = cp.spawnSync; r.o.run("node", [${L}]);`],
  ["a member set inside a block", CP + `const r = {}; if (x) { r.run = cp.execSync } r.run("node " + ${L});`],
  ["a member set after a comma on one line", CP + `const r = {}; r.a = 0, r.run = cp.execSync; r.run("node " + ${L});`],
  ["a holder alias called", CP + `const r = {}; r.run = cp.execSync; const q = r; q.run("node " + ${L});`],
  ["a member set with ??=", CP + `const r = {}; r.run ??= cp.execSync; r.run("node " + ${L});`],
  ["a member set with ||=", CP + `const r = {}; r.run ||= cp.execSync; r.run("node " + ${L});`],
  ["a member set with &&=", CP + `const r = { run: 1 }; r.run &&= cp.execSync; r.run("node " + ${L});`],
  ["a member set from a require call's member", `r = {}; r.run = require("child_process").execSync; r.run("node " + ${L});`],
  ["a member set from a parenthesized comma list", CP + `const r = {}; r.go = (0, cp.execSync); r.go("node " + ${L});`],
  ["a member set to a parenthesized run function or a fallback", CP + `const r = {}; r.go = (cp.execSync) || fallback; r.go("node " + ${L});`],
  ["a member set through a conditional", CP + `const r = {}; r.go = x ? cp.execSync : other; r.go("node " + ${L});`],
  ["a member set to a comma list with a run function first", CP + `const r = {}; r.go = (cp.execSync, other); r.go("node " + ${L});`],
  ["a member set on the line after a statement with no semicolon", CP + `const r = {}; const n = 1\nr.go = cp.execSync\nr.go("node " + ${L});`],
  ["a member set after return", CP + `const r = {}; function f() { return r.go = cp.execSync }\nf(); r.go("node " + ${L});`],
  ["a member set after else", CP + `const r = {}; if (x) y(); else r.go = cp.execSync;\nr.go("node " + ${L});`],
  ["a member set after do", CP + `const r = {}; do r.go = cp.execSync; while (0)\nr.go("node " + ${L});`],
  ["a member set in a for-in head", CP + `const r = {}; for (const k in r.go = cp.execSync) {}\nr.go("node " + ${L});`],
  ["a member set after await", CP + `const r = {}; async function f() { await r.go = cp.execSync }\nr.go("node " + ${L});`],
  ["more than 8 blanks before the dot", CP + `const r = {}; r${" ".repeat(12)}.go = cp.execSync;\nr.go("node " + ${L});`],
  ["more than 8 blanks after the dot", CP + `const r = {}; r.${" ".repeat(12)}go = cp.execSync;\nr.go("node " + ${L});`],
  ["more than 8 blanks before the equals sign", CP + `const r = {}; r.go${" ".repeat(12)}= cp.execSync;\nr.go("node " + ${L});`],
  ["a form feed before the equals sign", CP + `const r = {}; r.go\f= cp.execSync;\nr.go("node " + ${L});`],
  ["a non-breaking space before the equals sign", CP + `const r = {}; r.go\u00A0= cp.execSync;\nr.go("node " + ${L});`],
  ["a member set to a call that returns the runner, then called with a folded name", CP + `const r = {}; r.go = (() => cp.execSync)(); r.go("node " + ${L});`],
  ["a holder alias read before the alias it shares a path with is rebound (diamond)", CP + `const r = {}; r.x = cp.execSync; const s = {}; s.y = cp.execSync; let a = s; a = r; const z = a; z.x("node " + ${L});`],
  ["a parenthesized alias of a holder", CP + `const r = {}; r.go = cp.execSync; const q = (r); q.go("node " + ${L});`],
  ["an export of a member of a name given a conditional whose branch before the colon is the holder", CP + `const r = {}; r.go = cp.execSync; const x = 1; const s = x ? r : 0; export default s.go;`],
  ["a holder alias given a conditional whose only holder branch is before the colon, called", CP + `const r = {}; r.go = cp.execSync; const x = 1; const q = x ? r : 0; q.go("node " + ${L});`],
  ["a destructured member of the holder, called", CP + `const r = { a: {} }; r.a.go = cp.execSync; const { a: q } = r; q.go("node " + ${L});`],
  ["a member of the holder taken whole, called", CP + `const r = { a: {} }; r.a.go = cp.execSync; const q = r.a; q.go("node " + ${L});`],
  ["an export of a member of another name whose text ends in a run path", CP + `const r = {}; r.go = cp.execSync; export default other.go;`],
  ["a holder alias given a conditional with the holder in both branches", CP + `const r = {}; r.go = cp.execSync; const q = x ? r : r; q.go("node " + ${L});`],
  ["a holder alias given a fallback", CP + `const r = {}; r.go = cp.execSync; const q = r || {}; q.go("node " + ${L});`],
  ["a holder alias given a comma list", CP + `const r = {}; r.go = cp.execSync; const q = (0, r); q.go("node " + ${L});`],
  ["a holder alias given by destructuring a list", CP + `const r = {}; r.go = cp.execSync; const [q] = [r]; q.go("node " + ${L});`],
  ["an export default of a conditional whose branch is a run function", CP + `const r = cp.execSync; export default x ? r : 0;`],
  ["a module.exports of a conditional whose branch is a run function", CP + `const run = cp.execSync; module.exports = x ? run : 0;`],
  ["a walk that spends its work counter (600 run paths on one holder and 600 aliases of it)", CP + `const r = {};\n${Array.from({ length: 600 }, (_, i) => `r.p${i} = cp.execSync;\n`).join("")}${Array.from({ length: 600 }, (_, i) => `const q${i} = r;\n`).join("")}`],
];
const NAMES = (n: number, c: string) => c.repeat(n);
for (const [name, src] of held) {
  test(`held: ${name}`, () => {
    expect(classifyJs("scripts/x.js", src).all).toBe(true);
  });
}

// Quiet: a member call with a literal command, and a member that is not set to a run function, stay as they were.
const quiet: [string, string][] = [
  ["a member set to execSync, called with a literal", CP + `const r = {}; r.run = cp.execSync; r.run("node ./lib/ok.js");`],
  ["300 run paths on one holder and a chain of aliases of it, never called", CP + `const r = {};\n${Array.from({ length: 300 }, (_, i) => `r.p${i} = cp.execSync;\n`).join("")}const a = r; const b = a; const c = b;\n`],
  ["a member set to something else, called with a folded name", CP + `const r = {}; r.run = console.log; r.run("node " + ${L});`],
];
for (const [name, src] of quiet) {
  test(`quiet: ${name}`, () => {
    expect(classifyJs("scripts/x.js", src).all).toBe(false);
  });
}

// Many independent run paths and many simple aliases are carried along the alias edges, not crossed pair by pair: 12000 of each (760 kB) is read in
// under a second, and an alias of a holder still gets its run path.
test("12000 run paths and 12000 holder aliases are scanned in under a second", () => {
  const src = CP + Array.from({ length: 12000 }, (_, i) => `const r${i} = {}; r${i}.go = cp.execSync;\nconst q${i} = r${i};\n`).join("");
  const t0 = performance.now();
  classifyJs("scripts/x.js", src);
  expect(performance.now() - t0).toBeLessThan(scaled(1000));
}, 60_000);

// An export statement per run path is not read against every run path: 10000 paths and 10000 exports in under a second. The scan reads this in about a
// sixth of that on a development Mac, so a slow runner stays under the bound; a pass over every run path for each export statement (100 million
// comparisons) is far over it.
test("10000 run paths and 10000 export statements are scanned in under a second", () => {
  const src = CP + Array.from({ length: 10000 }, (_, i) => `const r${i} = {}; r${i}.go = cp.execSync;\nexport const e${i} = 1;\n`).join("");
  const t0 = performance.now();
  const res = classifyJs("scripts/x.js", src);
  expect(performance.now() - t0).toBeLessThan(scaled(1000));
  expect(res.all).toBe(false);
}, 60_000);

// A lookup of an export value is charged by the length of what it compares, so a very long run-path root against a very long value is held, not read at full cost.
test("one 250000-character root against a 700000-character export value is held or read in well under a second", () => {
  const root = NAMES(250000, "a");
  const src = CP + `const ${root} = {}; ${root}.go = cp.execSync;\nexport default ${"0+".repeat(350000)}0;\n`;
  const t0 = performance.now();
  classifyJs("scripts/x.js", src);
  expect(performance.now() - t0).toBeLessThan(scaled(1000));
}, 60_000);

// The work counter of that lookup holds the file once it is spent: 300 roots that share a long prefix, against a value that repeats the prefix but never completes a root.
test("300 roots sharing a prefix against a 100000-character export value that completes none are held by the work counter", () => {
  const roots = Array.from({ length: 300 }, (_, k) => NAMES(17 + k, "a"));
  const src = CP + roots.map((n) => `const ${n} = {}; ${n}.go = cp.execSync;\n`).join("") + `export default ${"aaaaaaaaaaaaaaaab".repeat(6000)};\n`;
  expect(classifyJs("scripts/x.js", src).all).toBe(true);
});

// An alias edge is charged by the length of the path it builds: a 100000-character member name and 8000 aliases of its holder is held, quickly, without building a string per edge.
test("a 100000-character member name and 8000 aliases of its holder are held in under a second with bounded memory", () => {
  const src = CP + `const r = {}; r.${NAMES(100000, "m")} = cp.execSync;\n` + Array.from({ length: 8000 }, (_, i) => `const q${i} = r;\n`).join("");
  const before = process.memoryUsage().rss;
  const t0 = performance.now();
  const res = classifyJs("scripts/x.js", src);
  expect(performance.now() - t0).toBeLessThan(scaled(1000));
  expect(res.all).toBe(true);
  expect(process.memoryUsage().rss - before).toBeLessThan(400 * 1024 * 1024);
}, 60_000);
