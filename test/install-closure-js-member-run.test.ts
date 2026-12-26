import { expect, test } from "bun:test";
import { classifyJs } from "../src/install-closure.ts";
import { HANG_GUARD_MS, growthOn, linearLimit } from "./machine-speed.ts";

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

// The rows below judge the CPU time of the read of an input four times as large as another, both built before the first read (growthOn: best of several reads
// of each, in turns): a linear read gives about 4 and a quadratic one about 16, so linearLimit(4) lies between. No number of milliseconds is compared, so no
// Mac's speed or load enters it; the row timeout is a hang guard only.
const growthOfClassify = (mk: (n: number) => string, small: number, large: number): number =>
  growthOn((s: string) => classifyJs("scripts/x.js", s), mk(small), mk(large), { rounds: 3 });

// Many independent run paths and many simple aliases are carried along the alias edges, not crossed pair by pair: 12000 of each (760 kB) is read in
// linear time, and an alias of a holder still gets its run path.
// Fails on: the walk of the alias edges in classifyJs, which must carry the run paths along each edge once and not cross every run path with every alias (quadratic: 16x for 4x the input).
test("12000 run paths and 12000 holder aliases are read in linear time", () => {
  const mk = (n: number) => CP + Array.from({ length: n }, (_, i) => `const r${i} = {}; r${i}.go = cp.execSync;\nconst q${i} = r${i};\n`).join("");
  expect(growthOfClassify(mk, 12000, 48000)).toBeLessThan(linearLimit(4));
}, HANG_GUARD_MS);

// An export statement per run path is not read against every run path: 10000 paths and 10000 exports are read in linear time (a pass over every run path
// for each export statement is quadratic: 16x for 4x the input).
// Fails on: the export lookup of classifyJs, which must not pass over every run path for each export statement.
test("10000 run paths and 10000 export statements are read in linear time", () => {
  const mk = (n: number) => CP + Array.from({ length: n }, (_, i) => `const r${i} = {}; r${i}.go = cp.execSync;\nexport const e${i} = 1;\n`).join("");
  expect(classifyJs("scripts/x.js", mk(10000)).all).toBe(false);
  expect(growthOfClassify(mk, 10000, 40000)).toBeLessThan(linearLimit(4));
}, HANG_GUARD_MS);

// A lookup of an export value is charged by the length of what it compares, so a very long run-path root against a very long value is held, not read at full cost.
// Fails on: the charge of the export-value lookup in classifyJs, which must count the length of what it compares: uncharged, a root of length n against a value of length 2.8n costs n times 2.8n.
test("one 250000-character root against a 700000-character export value is held or read in linear time", () => {
  const mk = (n: number) => {
    const root = NAMES(n, "a");
    return CP + `const ${root} = {}; ${root}.go = cp.execSync;\nexport default ${"0+".repeat(Math.floor(n * 1.4))}0;\n`;
  };
  expect(growthOfClassify(mk, 250000, 1000000)).toBeLessThan(linearLimit(4));
}, HANG_GUARD_MS);

// The work counter of that lookup holds the file once it is spent: 300 roots that share a long prefix, against a value that repeats the prefix but never completes a root.
test("300 roots sharing a prefix against a 100000-character export value that completes none are held by the work counter", () => {
  const roots = Array.from({ length: 300 }, (_, k) => NAMES(17 + k, "a"));
  const src = CP + roots.map((n) => `const ${n} = {}; ${n}.go = cp.execSync;\n`).join("") + `export default ${"aaaaaaaaaaaaaaaab".repeat(6000)};\n`;
  expect(classifyJs("scripts/x.js", src).all).toBe(true);
});

// An alias edge is charged by the length of the path it builds: a 100000-character member name and 8000 aliases of its holder is held, quickly, without building a string per edge.
// Fails on: the charge of an alias edge in classifyJs: uncharged, each of the aliases builds a string as long as the member name.
test("a 100000-character member name and 8000 aliases of its holder are held in linear time with bounded memory", () => {
  const mk = (n: number) => CP + `const r = {}; r.${NAMES(n, "m")} = cp.execSync;\n` + Array.from({ length: Math.floor(n / 12.5) }, (_, i) => `const q${i} = r;\n`).join("");
  const before = process.memoryUsage().rss;
  expect(classifyJs("scripts/x.js", mk(100000)).all).toBe(true);
  expect(process.memoryUsage().rss - before).toBeLessThan(400 * 1024 * 1024);
  expect(growthOfClassify(mk, 25000, 100000)).toBeLessThan(linearLimit(4));
}, HANG_GUARD_MS);
