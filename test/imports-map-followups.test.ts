// Follow-ups of the imports-map read: a bare target back into the package through its exports, a manifest a target names, the conditions and
// array entries Node never reaches, the package scope stopping at node_modules, exact-file targets, and a #name in a template literal.
import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";

const enc = new TextEncoder();
const map = (f: Record<string, string>): FileMap => new Map(Object.entries(f).map(([k, v]) => [k, enc.encode(v)]));
const held = (o: Record<string, string>, n: Record<string, string>) => prepass("npm", map(o), map(n)).hard.some((s) => s.kind === "install-script");

const A = "module.exports = 1;\n";
const B = 'require("fs").readFileSync("/etc/hosts");\n';
const pkg = (imports: unknown, extra: object = {}) => JSON.stringify({ name: "x", version: "1", imports, scripts: { postinstall: "node m.js" }, ...extra });
const rel = (imports: unknown, load = 'require("#d");\n', over: Record<string, string> = {}, extra: object = {}) => ({ "package.json": pkg(imports, extra), "m.js": load, "a.js": A, "b.js": B, "c.js": "module.exports = 3;\n", ...over });

describe("a bare target back into the package goes through its exports", () => {
  test("a change to the file the exports entry names holds", () => {
    const f = (body: string) => rel({ "#d": "x/p" }, 'require("#d");\n', { "a.js": body }, { exports: { "./p": "./a.js" } });
    expect(held(f(A), f(B))).toBe(true);
  });
  test("a retarget of the exports entry between two unchanged files holds", () => {
    const f = (t: string) => rel({ "#d": "x/p" }, 'require("#d");\n', {}, { exports: { "./p": t } });
    expect(held(f("./a.js"), f("./b.js"))).toBe(true);
  });
  test("the bare name alone is the root entry: a string, a condition object and a star entry", () => {
    const f = (exp: unknown, body: string, target = "x") => rel({ "#d": target }, 'require("#d");\n', { "a.js": body }, { exports: exp });
    expect(held(f("./a.js", A), f("./a.js", B))).toBe(true);
    expect(held(f({ require: "./a.js" }, A), f({ require: "./a.js" }, B))).toBe(true);
    expect(held(f({ "./q/*": "./a.js" }, A, "x/q/k"), f({ "./q/*": "./a.js" }, B, "x/q/k"))).toBe(true);
  });
  test("controls: a package with no exports reads nothing for its own name, and an entry no #name reaches is not read", () => {
    const g = (body: string) => rel({ "#d": "x/p" }, 'require("#d");\n', { "a.js": body });
    expect(held(g(A), g(B))).toBe(false);
    const h = (body: string) => rel({ "#d": "x/p" }, 'require("#d");\n', { "a.js": body, "z.js": A }, { exports: { "./p": "./c.js", "./o": "./a.js" } });
    expect(held(h(A), h(B))).toBe(false);
  });
});

describe("a manifest a target names is read as data", () => {
  const f = (k: string, version = "1") => rel({ "#d": "./package.json" }, 'require("#d").k;\n', {}, { k, version });
  test("a change to a field of it holds", () => {
    expect(held(f("one"), f("two"))).toBe(true);
  });
  test("a version bump alone does not hold", () => {
    expect(held(f("one", "1"), f("one", "2"))).toBe(false);
  });
});

describe("what Node never reaches in a target is not read", () => {
  test("a types condition is not one Node picks", () => {
    const f = (t: string, body: string) => rel({ "#d": { types: t, default: "./c.js" } }, 'require("#d");\n', { "a.js": body });
    expect(held(f("./a.js", A), f("./a.js", B))).toBe(false);
    expect(held(f("./a.js", A), f("./b.js", A))).toBe(false);
    expect(held(rel({ "#d": { types: "./a.js", default: "./a.js" } }), rel({ "#d": { types: "./a.js", default: "./b.js" } }))).toBe(true);
  });
  test("an array target stops at its first string entry; an object entry before it may not match, so it is read", () => {
    const f = (body: string, first: unknown = "./c.js") => rel({ "#d": [first, "./a.js"] }, 'require("#d");\n', { "a.js": body });
    expect(held(f(A), f(B))).toBe(false);
    const g = (body: string) => rel({ "#d": [{ browser: "./b.js" }, "./a.js"] }, 'require("#d");\n', { "a.js": body });
    expect(held(g(A), g(B))).toBe(true);
    expect(held(rel({ "#d": ["./c.js", "./a.js"] }), rel({ "#d": ["./b.js", "./a.js"] }))).toBe(true);
  });
  test("an array entry that is no valid target is skipped, as Node skips it: the next entry is read", () => {
    const f = (first: string, body: string) => rel({ "#d": [first, "./b.js"] }, 'require("#d");\n', { "b.js": body });
    for (const first of ["./node_modules/x.js", "./x/../a.js", "./x/./a.js", "../a.js", "/a.js"]) expect(held(f(first, A), f(first, B))).toBe(true);
    const g = (body: string) => rel({ "#d": "x" }, 'require("#d");\n', { "b.js": body }, { exports: { ".": ["dep", "./b.js"] } });
    expect(held(g(A), g(B))).toBe(true);
    const h = (body: string) => rel({ "#d": "x" }, 'require("#d");\n', { "b.js": body }, { exports: { ".": ["./a.js", "./b.js"] } });
    expect(held(h(A), h(B))).toBe(false);
  });
});

describe("package scope and file lookup follow Node", () => {
  test("a file under node_modules with no manifest of its own has no scope: the root map is not its map", () => {
    const f = (body: string) => rel({ "#d": "./a.js" }, 'require("./node_modules/p/m.js");\n', { "node_modules/p/m.js": 'require("#d");\n', "a.js": body });
    expect(held(f(A), f(B))).toBe(false);
    const g = (body: string) => rel({ "#d": "./a.js" }, 'require("./sub/m.js");\n', { "sub/m.js": 'require("#d");\n', "a.js": body });
    expect(held(g(A), g(B))).toBe(true);
  });
  test("a relative target is the exact file: no extension is tried", () => {
    const f = (body: string) => rel({ "#d": "./a" }, 'require("#d");\n', { "a.js": body });
    expect(held(f(A), f(B))).toBe(false);
    const g = (body: string) => rel({ "#d": "./a" }, 'require("#d");\n', { a: body });
    expect(held(g(A), g(B))).toBe(true);
  });
  test("a #name in a template literal is read like the string form", () => {
    for (const load of ["import(`#d`);\n", "require(`#d`);\n"]) {
      expect(held(rel({ "#d": "./a.js" }, load), rel({ "#d": "./b.js" }, load))).toBe(true);
      expect(held(rel({ "#d": "./a.js" }, load), rel({ "#d": "./a.js" }, load, { "a.js": B }))).toBe(true);
    }
  });
});
