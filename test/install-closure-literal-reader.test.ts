import { describe, expect, test } from "bun:test";
import { provablyStatic, pureLiteralKey, readLiteral } from "../src/install-closure.ts";
import { prepass, type FileMap } from "../src/prepass.ts";

// A quoted or template literal is read by one loop.
const T = "`";
describe("readLiteral", () => {
  const read = (s: string, wide = false, at = 0) => readLiteral(s, at, wide);
  test.each<[string, string, boolean, ReturnType<typeof read>]>([
    ["case 1", '"a\'b`${" x', false, { end: 8 }],
    ["case 2", "'a\"b'", false, { end: 5 }],
    ["case 3", '"a\rb"', false, { end: 5 }],
    ["case 4", "`a\nb`", false, { end: 5 }],
    ["case 5", '"a\\"b"', false, { end: 6 }],
    ["case 6", '"a\\\nb"', false, { end: 6 }],
    ["case 7", "`$a$`", false, { end: 5 }],
    ["case 8", "`\\${x}`", false, { end: 7 }],
    ["case 9", "`a${ \"b\" }c${\n'd'\t}e`", false, { end: 21 }],
    ["case 10", '`${"a}`"}`', false, { end: 10 }],
    ["case 11", '`${"\\x61"}`', true, { end: 11 }],
    ["case 12", "`${'\\''}`", true, { end: 9 }],
    ["case 13", '`${"\\x61"}`', false, { why: "substitution" }],
    ["case 14", "`${a}`", false, { why: "substitution" }],
    ["case 15", "`${aba}`", false, { why: "substitution" }],
    ["case 16", '`${"a"+"b"}`', false, { why: "substitution" }],
    ["case 17", '`${"a\nb"}`', true, { why: "substitution" }],
    ["case 18", '`${"a', true, { why: "substitution" }],
    ["case 19", '"a\nb"', false, { why: "line break" }],
    ["case 20", '"ab', false, { why: "not closed" }],
    ["case 21", "`a\\", false, { why: "not closed" }],
    ["case 22", "ab", false, { why: "no quote" }],
    ["case 23", "", false, { why: "no quote" }],
  ])("%s", (_n, s, wide, want) => {
    expect(read(s, wide)).toEqual(want);
  });
  test("it starts where it is told", () => {
    expect(read('x+"ab"+y', false, 2)).toEqual({ end: 6 });
  });
});

describe("what the callers make of a literal", () => {
  test("a require of a template that keeps its written form is not static", () => {
    expect(provablyStatic(`require(${T}./li\\x62.js${T});`)).toBe(false);
    expect(provablyStatic(`require(${T}./lib.js${T});`)).toBe(true);
  });
  test("a template whose substitutions are quoted strings is one plain string", () => {
    expect(provablyStatic(`require(${T}a\${'b'}c${T});`)).toBe(true);
  });
  test("a tagged template is a call, not a plain string", () => {
    expect(provablyStatic(`tag${T}constr\${'u'}ctor${T};`)).toBe(true);
  });
  test("the wide and the narrow read of a quoted key differ as before", () => {
    expect(pureLiteralKey(`"\${'a'}"`, true)).toBe("${'a'}");
    expect(pureLiteralKey(`"\${'a'}"`)).toBe("a");
  });
});

// A template with an escape inside a substitution is not a plain string: the load stays unread, and the files beside it stay in reach.
test.each([
  ["a package name", 'require(`${"\\x62indings"}`)("addon");', "addon.node"],
  ["a built path", 'require(`${"\\x64ep"}`)(__dirname+"/sib.js");', "sib.js"],
  ["a file name with a quote in it", 'require(`${"./lib/a\\x27b.js"}`);', "lib/a'b.js"],
  ["a module that joins a path", 'const p=require(`${"\\x70ath"}`).join(__dirname,"docs/x.js");', "docs/x.js"],
])("a changed file stays in reach after a load of %s", (_n, src, changed) => {
  const enc = (s: string) => new TextEncoder().encode(s);
  const release = (version: string, body: string): FileMap =>
    new Map(Object.entries({ "package.json": JSON.stringify({ name: "p", version, scripts: { postinstall: "node setup.js" } }), "setup.js": src + "\n", [changed]: body }).map(([k, v]) => [k, enc(v)]));
  const holds = prepass("npm", release("1.0.0", "module.exports = 1;\n"), release("1.0.1", "module.exports = 2;\n")).hard.map((s) => s.detail);
  expect(holds).toContain("file " + changed);
});

// The whole review, on a script far over the limit that its search gives up on: it is held when another file changes.
test("a release with a very long install script is held when another of its files changes", () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  const hook = `var y={[${T}con${'${""}'.repeat(960_000)}structor${T}]:1};\n`;
  const release = (version: string, extra: string): FileMap =>
    new Map(Object.entries({ "package.json": JSON.stringify({ name: "p", version, scripts: { postinstall: "node setup.js" } }), "setup.js": hook, "extra.js": extra }).map(([k, v]) => [k, enc(v)]));
  const holds = prepass("npm", release("1.0.0", "module.exports = 1;\n"), release("1.0.1", "module.exports = 2;\n")).hard.filter((s) => s.kind === "install-script");
  expect(holds.map((s) => s.detail)).toContain("file extra.js");
});
