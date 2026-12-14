// A package.json `imports` map redirects a `#name` specifier a hook's file loads. The closure follows the target the map gives, so a retarget
// between two files neither of which changed, a changed target file, and a target that is a bundled package each hold.
import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";
import { setJsScanSteps } from "../src/install-closure.ts";
import { allowFaults } from "./fault-guard.ts";
import { lapTimer, ROW_TIMEOUT_MS } from "./machine-speed.ts";

const enc = new TextEncoder();
const map = (f: Record<string, string>): FileMap => new Map(Object.entries(f).map(([k, v]) => [k, enc.encode(v)]));
const held = (o: Record<string, string>, n: Record<string, string>) => prepass("npm", map(o), map(n)).hard.some((s) => s.kind === "install-script");

const A = "module.exports = 1;\n";
const B = 'require("fs").readFileSync("/etc/hosts");\n';
const pkg = (imports: unknown, extra: object = {}) => JSON.stringify({ name: "x", version: "1", imports, scripts: { postinstall: "node m.js" }, ...extra });
// Many targets for one #name: conditions are all read (an array stops at its first string entry), so they are the way to make a large read.
const cond = (xs: string[]) => Object.fromEntries(xs.map((x, i) => [`c${i}`, x]));
const rel = (imports: unknown, load = 'require("#d");\n', over: Record<string, string> = {}) => ({ "package.json": pkg(imports), "m.js": load, "a.js": A, "b.js": B, "c.js": "module.exports = 3;\n", ...over });

describe("imports map in the install closure", () => {
  test("a retarget between two files that did not change holds", () => {
    expect(held(rel({ "#d": "./a.js" }), rel({ "#d": "./b.js" }))).toBe(true);
  });
  test("the file an unchanged map names is read: a change to it holds", () => {
    expect(held(rel({ "#d": "./a.js" }), rel({ "#d": "./a.js" }, 'require("#d");\n', { "a.js": B }))).toBe(true);
  });
  test("an ES import and a dynamic import follow the map too", () => {
    for (const load of ['import "#d";\n', 'import("#d");\n', 'import x from "#d";\n']) {
      expect(held(rel({ "#d": "./a.js" }, load), rel({ "#d": "./b.js" }, load))).toBe(true);
    }
  });
  test("every condition of the entry is read: moving the one a runtime does not pick still holds", () => {
    const e = (req: string, imp: string) => ({ "#d": { require: req, import: imp, default: "./c.js" } });
    expect(held(rel(e("./a.js", "./a.js")), rel(e("./a.js", "./b.js")))).toBe(true);
  });
  test("an array target and a nested condition are read", () => {
    expect(held(rel({ "#d": ["./a.js"] }), rel({ "#d": ["./b.js"] }))).toBe(true);
    expect(held(rel({ "#d": { node: { require: "./a.js" } } }), rel({ "#d": { node: { require: "./b.js" } } }))).toBe(true);
  });
  test("a star pattern names the file the specifier fills in", () => {
    const f = (dir: string) => rel({ "#u/*": `./${dir}/*.js` }, 'require("#u/k");\n', { "p/k.js": A, "q/k.js": B });
    expect(held(f("p"), f("q"))).toBe(true);
  });
  test("a target in a nested package.json scope is the one of the file's own package", () => {
    const f = (t: string) => ({ ...rel({ "#d": "./a.js" }, 'require("./sub/s.js");\n'), "sub/package.json": JSON.stringify({ name: "s", imports: { "#d": t } }), "sub/s.js": 'require("#d");\n', "sub/a.js": A, "sub/b.js": B });
    expect(held(f("./a.js"), f("./b.js"))).toBe(true);
  });
  test("a target that is a bundled package closes that package", () => {
    const f = (body: string) => rel({ "#d": "dep" }, 'require("#d");\n', { "node_modules/dep/index.js": body, "node_modules/dep/package.json": '{"name":"dep","main":"index.js"}' });
    expect(held(f(A), f(B))).toBe(true);
  });
  test("controls: a hook that loads no #name does not hold on an imports retarget; an unmatched #name reads nothing", () => {
    const quiet = (t: string) => rel({ "#d": t }, 'require("./a.js");\n');
    expect(held(quiet("./a.js"), quiet("./b.js"))).toBe(false);
    expect(held(rel({ "#d": "./a.js" }, 'require("#other");\n'), rel({ "#d": "./b.js" }, 'require("#other");\n'))).toBe(false);
  });
});

describe("imports map: Node's selection and the holds", () => {
  const nest = (n: number, leaf: string, key = "default"): unknown => (n === 0 ? leaf : { [key]: nest(n - 1, leaf, key) });
  test("a target nested past the depth limit holds, one inside it is read", () => {
    for (const key of ["default", "node"]) {
      expect(held(rel({ "#d": nest(17, "./a.js", key) }), rel({ "#d": nest(17, "./b.js", key) }))).toBe(true);
    }
    expect(held(rel({ "#d": nest(3, "./a.js") }), rel({ "#d": nest(3, "./b.js") }))).toBe(true);
    expect(held(rel({ "#d": nest(15, "./a.js") }), rel({ "#d": nest(15, "./b.js") }))).toBe(true);
    // nothing moved: only the cap itself can hold, and not before the limit
    expect(held(rel({ "#d": nest(17, "./a.js") }), rel({ "#d": nest(17, "./a.js") }))).toBe(true);
    expect(held(rel({ "#d": nest(16, "./a.js") }), rel({ "#d": nest(16, "./a.js") }))).toBe(false);
  });
  test("of two star keys that match, the longer one wins", () => {
    const f = (q: string) => rel({ "#a/*": "./p/*", "#a/*.js": `./${q}/*.js` }, 'require("#a/x.js");\n', { "p/x.js": A, "q/x.js": A, "r/x.js": B });
    expect(held(f("q"), f("r"))).toBe(true);
    // the shorter key's target is not what node reads: moving it alone is no change to the surface
    const g = (p: string) => rel({ "#a/*": `./${p}/*`, "#a/*.js": "./q/*.js" }, 'require("#a/x.js");\n', { "p/x.js": A, "r/x.js": B, "q/x.js": A });
    expect(held(g("p"), g("r"))).toBe(false);
  });
  test("a longer text before the star beats a longer key", () => {
    const f = (p: string) => rel({ "#a/b/*": `./${p}/*.js`, "#a/*.js": "./q/*.js" }, 'require("#a/b/x.js");\n', { "p/x.js.js": A, "r/x.js.js": B, "q/b/x.js": A });
    expect(held(f("p"), f("r"))).toBe(true);
  });
  test("a key with two stars matches nothing, and a specifier with a star is filled as a pattern", () => {
    const two = (c: string) => rel({ "#a/*/*": "./p/*/*.js" }, 'require("#a/x/*");\n', { "p/x/x.js": c });
    expect(held(two(A), two(B))).toBe(false);
    const star = (c: string) => rel({ "#a*": "./p/*.js" }, 'require("#a*");\n', { "p/*.js": c });
    expect(held(star(A), star(B))).toBe(true);
  });
  test("every star in the target is filled", () => {
    const f = (c: string) => rel({ "#u/*": "./*/*.js" }, 'require("#u/k");\n', { "k/k.js": c });
    expect(held(f(A), f(B))).toBe(true);
  });
  test("of two star keys that match, the longer one wins when it is listed first", () => {
    const f = (q: string) => rel({ "#a/*.js": `./${q}/*.js`, "#a/*": "./p/*" }, 'require("#a/x.js");\n', { "p/x.js": A, "q/x.js": A, "r/x.js": B });
    expect(held(f("q"), f("r"))).toBe(true);
    const g = (p: string) => rel({ "#a/*.js": "./q/*.js", "#a/*": `./${p}/*` }, 'require("#a/x.js");\n', { "p/x.js": A, "r/x.js": B, "q/x.js": A });
    expect(held(g("p"), g("r"))).toBe(false);
  });
  test("a swap of two conditions, or of two aliases, that reaches the same files holds", () => {
    expect(held(rel({ "#d": { require: "./a.js", default: "./b.js" } }), rel({ "#d": { require: "./b.js", default: "./a.js" } }))).toBe(true);
    const two = 'require("#d");require("#e");\n';
    expect(held(rel({ "#d": "./a.js", "#e": "./b.js" }, two), rel({ "#d": "./b.js", "#e": "./a.js" }, two))).toBe(true);
    expect(held(rel({ "#d": { require: "./a.js", default: "./b.js" } }), rel({ "#d": { require: "./a.js", default: "./b.js" } }))).toBe(false);
  });
  test("an exact key's target is read as written: a star in it is not filled", () => {
    const f = (c: string) => rel({ "#x": "./p/*.js" }, 'require("#x");\n', { "p/*.js": c });
    expect(held(f(A), f(B))).toBe(true);
  });
  test("what a star is filled with is literal: $& in the spec does not expand", () => {
    const f = (c: string) => rel({ "#u/*": "./*.js" }, 'require("#u/$&x");\n', { "$&x.js": c });
    expect(held(f(A), f(B))).toBe(true);
  });
  test("a control character in a target holds", () => {
    for (const t of ["./a.js\t", "./a.js\n", "./a\u0000.js"]) expect(held(rel({ "#d": t }), rel({ "#d": t }))).toBe(true);
  });
  test("a star target filled past the path limit holds, one inside it is read", () => {
    const f = (n: number, c: string) => rel({ "#u/*": "./*/*.js" }, `require("#u/${"x".repeat(n)}");\n`, { [`${"x".repeat(n)}/${"x".repeat(n)}.js`]: c });
    // the hold is the imports cap, raised before the target is filled (the path cap would hold it after)
    const why = (n: number) => prepass("npm", map(f(n, A)), map(f(n, A))).hard.map((x) => x.detail);
    expect(why(3000)).toContain("unresolved: imports");
    expect(why(100)).toEqual([]);
    expect(held(f(100, A), f(100, B))).toBe(true);
  });
  test("node --loader and --experimental-loader with a #name hold", () => {
    for (const flag of ["--loader", "--experimental-loader"]) {
      const r = { "package.json": JSON.stringify({ name: "x", version: "1", imports: { "#x": "./a.js" }, scripts: { postinstall: `node ${flag} '#x' m.js` } }), "m.js": A, "a.js": A };
      expect(held(r, r)).toBe(true);
    }
  });
  test("inline code naming a #name in any quoted form holds", () => {
    for (const code of ["import '#d'", "import x from '#d'", "require('\\x23d')", "require('#d')"]) {
      const r = { "package.json": JSON.stringify({ name: "x", version: "1", imports: { "#d": "./a.js" }, scripts: { postinstall: `node -e "${code}"` } }), "a.js": A };
      expect(held(r, r)).toBe(true);
    }
  });
  test("a target with %, a backslash, ? or # holds", () => {
    for (const t of ["./a%2e.js", "./a\\b.js", "./a.js?x", "./a.js#x"]) {
      expect(held(rel({ "#d": t }), rel({ "#d": t }, 'require("#d");\n', { "c.js": B }))).toBe(true);
    }
  });
  test("a bare target is read once per scope: many of one name cost one read", () => {
    const f = (t: unknown[]) => rel({ "#d": cond(t as string[]) }, 'require("#d");\n', { "node_modules/dep/index.js": A, "node_modules/dep/package.json": '{"name":"dep"}' });
    try {
      setJsScanSteps(10000);
      expect(held(f(Array(600).fill("dep")), f(Array(600).fill("dep")))).toBe(false);
    } finally {
      setJsScanSteps(undefined);
    }
  });
  test("a bare target is charged by the files it scans", () => {
    allowFaults(); // the budget fault is the hold under test
    const names = Array.from({ length: 400 }, (_, i) => `dep${i}`);
    const f = () => rel({ "#d": cond(names) }, 'require("#d");\n', Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`z/f${i}.js`, A])));
    try {
      setJsScanSteps(3000);
      expect(held(f(), f())).toBe(true);
    } finally {
      setJsScanSteps(undefined);
    }
  });
  test("every key read is charged to the scan budget", () => {
    allowFaults(); // the budget fault is the hold under test
    const keys = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`#k${i}`, "./a.js"]));
    try {
      setJsScanSteps(1000);
      expect(held(rel(keys, 'require("#zz");\n'), rel(keys, 'require("#zz");\n'))).toBe(true);
      setJsScanSteps(undefined);
      expect(held(rel(keys, 'require("#zz");\n'), rel(keys, 'require("#zz");\n'))).toBe(false);
    } finally {
      setJsScanSteps(undefined);
    }
  });
  test("every target read is charged to the scan budget", () => {
    allowFaults(); // the budget fault is the hold under test
    const arr = Array.from({ length: 3000 }, (_, i) => `./g/${i}.js`);
    try {
      setJsScanSteps(1000);
      expect(held(rel({ "#d": cond(arr) }), rel({ "#d": cond(arr) }))).toBe(true);
    } finally {
      setJsScanSteps(undefined);
    }
  });
  test("the target text is charged by its length, and recorded once for the specs that reach it", () => {
    allowFaults(); // the budget fault is the hold under test
    const long = (n: number) => ({ ["p".repeat(n)]: "./a.js", ["q".repeat(n)]: "./a.js", default: "./a.js" });
    const big = (n: number) => rel({ "#d": long(n) });
    const star = (n: number) => {
      const loads = Array.from({ length: 40 }, (_, i) => `require("#u/s${i}");\n`).join("");
      return rel({ "#u/*": { ...long(n), default: "./*.js" } }, loads, Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`s${i}.js`, A])));
    };
    try {
      setJsScanSteps(20000);
      expect(held(big(400000), big(400000))).toBe(true);
      expect(held(big(100), big(100))).toBe(false);
      expect(held(star(100), star(100))).toBe(false);
      expect(held(star(4000), star(4000))).toBe(false); // 40 specs, one key: one record
    } finally {
      setJsScanSteps(undefined);
    }
  });
  test("a leading or trailing space, and a line separator before a #, hold", () => {
    for (const t of ["./a.js ", " ./a.js", "./a.js\u2028#x", "./a.js\u2029#x", "./a\u2028.js"]) {
      expect(held(rel({ "#d": t }), rel({ "#d": t }, 'require("#d");\n', { "c.js": B }))).toBe(true);
    }
  });
  test("each spec that fills a pattern target is charged by the length of its leaves", () => {
    allowFaults(); // the budget fault is the hold under test
    const leaves = Array.from({ length: 10 }, (_, i) => `./${i}/` + "x".repeat(3900) + "*.js");
    const star = (n: number) => rel({ "#u/*": leaves }, Array.from({ length: n }, (_, i) => `require("#u/s${i}");\n`).join(""));
    try {
      setJsScanSteps(100000);
      expect(held(star(40), star(40))).toBe(true);
      expect(held(star(1), star(1))).toBe(false);
    } finally {
      setJsScanSteps(undefined);
    }
  });
  test("inline code with a legacy octal escape for # holds", () => {
    const r = { "package.json": JSON.stringify({ name: "x", version: "1", imports: { "#d": "./a.js" }, scripts: { postinstall: 'node -e "require(\'\\\\43d\')"' } }), "a.js": A };
    expect(held(r, r)).toBe(true);
  });
  test("a target that names its own specifier ends and holds", () => {
    expect(held(rel({ "#a": "#a" }, 'require("#a");\n'), rel({ "#a": "#a" }, 'require("#a");\n'))).toBe(true);
    expect(held(rel({ "#a": "#b", "#b": "#a" }, 'require("#a");\n'), rel({ "#a": "#b", "#b": "#a" }, 'require("#a");\n'))).toBe(true);
  });
  test("a manifest that does not parse holds when a #name is loaded", () => {
    const f = (c: string) => ({ ...rel({ "#d": "./a.js" }, 'require("./sub/s.js");\n'), "sub/package.json": "{ not json", "sub/s.js": 'require("#d");\n', "sub/c.js": c });
    expect(held(f(A), f(B))).toBe(true);
  });
  test("a name loaded again costs one read: a very large array target is read once", () => {
    const big = Array.from({ length: 50000 }, (_, i) => `./g/${i}.js`);
    const load = 'require("#d");\n'.repeat(2000);
    const t0 = lapTimer();
    expect(held(rel({ "#d": big }, load), rel({ "#d": big }, load))).toBe(false);
    expect(t0()).toBeLessThan(4000);
  }, ROW_TIMEOUT_MS);
  test("load forms that name a #name: a backtick require, node -r, node --import, node -e", () => {
    const run = (cmd: string, load = "") => (map: Record<string, unknown>) => ({ ...rel(map, load), "package.json": JSON.stringify({ name: "x", version: "1", imports: map, scripts: { postinstall: cmd } }) });
    const bt = run("node m.js", "require(`#d`);\n");
    expect(held(bt({ "#d": "./a.js" }), bt({ "#d": "./b.js" }))).toBe(true); // already held before: a backtick name widens the read
    for (const cmd of ["node -r '#d' m.js", "node --import '#d' m.js", "node --require=#d m.js", 'node -e "require(\'#d\')"']) {
      const r = run(cmd);
      expect(held(r({ "#d": "./a.js" }), r({ "#d": "./b.js" }))).toBe(true);
    }
  });
});
