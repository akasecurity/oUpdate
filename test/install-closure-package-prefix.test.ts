import { describe, expect, test } from "bun:test";
import { installView } from "../src/install-closure.ts";
import { prepass, type FileMap } from "../src/prepass.ts";

// An archive with no root package.json has one leading directory to strip. Only the npm-style `package/` (every entry under it) or a single first directory whose own
// package.json proves it is the package root is stripped. Any other layout has no scope the scan can tell, so it holds rather than merging the directories into one package.
const enc = (s: string) => new TextEncoder().encode(s);
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, enc(v)]));
const manifest = JSON.stringify({ name: "p", version: "1.0.0", scripts: { postinstall: "node lib/x.js" } });

describe("which leading directory of a manifest-less archive is stripped", () => {
  test("package/ with its manifest is stripped: the postinstall resolves, no hold", () => {
    const v = installView(files({ "package/package.json": manifest, "package/lib/x.js": "1;\n" }));
    expect(v.hold).toBeUndefined();
    expect(v.scripts.postinstall).toBe("node lib/x.js");
    expect(v.files).toContain("package/lib/x.js");
  });
  test("another single first directory with its own manifest is stripped the same way", () => {
    const v = installView(files({ "pkg-1.0/package.json": manifest, "pkg-1.0/lib/x.js": "1;\n" }));
    expect(v.hold).toBeUndefined();
    expect(v.scripts.postinstall).toBe("node lib/x.js");
  });
  test("a root manifest is used as is, whatever directories sit beside it", () => {
    const v = installView(files({ "package.json": manifest, "lib/x.js": "1;\n", "other/y.js": "1;\n" }));
    expect(v.hold).toBeUndefined();
    expect(v.scripts.postinstall).toBe("node lib/x.js");
  });
  test("an unclear scope still lists the hook and gyp files the old reading listed, and holds", () => {
    const v = installView(files({ "a/package.json": manifest, "b/lib/x.js": "1;\n" }));
    expect(v.hold).toBe("unresolved: package scope");
    expect(v.files).toContain("b/lib/x.js");
    const g = installView(files({ "src-dir/binding.gyp": "{}\n", "src-dir/a.c": "int x;\n" }));
    expect(g.hold).toBe("unresolved: package scope");
    expect(g.gyp).toBe("src-dir/binding.gyp");
  });
  test("a single first directory with no manifest holds (its binding.gyp used to be read as the package's)", () => {
    const v = installView(files({ "src-dir/binding.gyp": "{}\n", "src-dir/a.c": "int x;\n" }));
    expect(v.hold).toMatch(/^unresolved: package scope/);
  });
  test("two first directories hold (the second package.json used to shadow the first one's silently)", () => {
    const v = installView(files({ "package/package.json": manifest, "package/lib/x.js": "1;\n", "other/package.json": "{}\n" }));
    expect(v.hold).toMatch(/^unresolved: package scope/);
  });
  test("two first directories where only one holds a manifest hold: the stripped manifest would land at the root", () => {
    const v = installView(files({ "a/package.json": manifest, "b/lib/x.js": "1;\n" }));
    expect(v.hold).toMatch(/^unresolved: package scope/);
  });
  test("a first directory beside a top-level file, with no manifest and nothing it would surface, stays released", () => {
    const v = installView(files({ "README": "x\n", "lib/y.js": "1;\n" }));
    expect(v.hold).toBeUndefined();
  });
  test("an archive with no directory at all is not a scope question", () => {
    const v = installView(files({ "README": "x\n", "index.js": "1;\n" }));
    expect(v.hold).toBeUndefined();
  });
});

describe("the prepass holds a release whose package scope is unclear", () => {
  const rel = (v: string) => files({ "a/package.json": manifest, "b/y.js": `console.log(${v})\n` });
  test("a changed file under an archive with two first directories holds, with the cap named", () => {
    const hard = prepass("npm", rel("0"), rel("0")).hard.map((s) => s.detail);
    expect(hard.join("\n")).toContain("unresolved: package scope");
  });
});

// With package/ resolved as the prefix, a root file that lands on the same logical path as a file inside package/ shadows it. The listing stays as it was; the clash is a hold.
describe("a root sibling that clashes with a file inside the resolved package/ prefix holds", () => {
  const pkg = JSON.stringify({ name: "p", version: "1.0.0", gypfile: true });
  test("a root binding.gyp beside package/binding.gyp holds, and the listing is unchanged", () => {
    const v = installView(files({ "binding.gyp": "{}", "package/package.json": pkg, "package/binding.gyp": '{"targets":[]}' }));
    expect(v.hold).toMatch(/^unresolved: package scope/);
    expect(v.gyp).toBe("binding.gyp");
  });
  test("the clash holds whichever of the two paths is listed first", () => {
    const v = installView(files({ "package/package.json": pkg, "package/binding.gyp": '{"targets":[]}', "binding.gyp": "{}" }));
    expect(v.hold).toMatch(/^unresolved: package scope/);
  });
  test("a root sibling that clashes on any other path holds too", () => {
    const v = installView(files({ "README": "root\n", "package/package.json": pkg, "package/README": "inner\n" }));
    expect(v.hold).toMatch(/^unresolved: package scope/);
  });
  test("control: package/ alone, no root sibling, is not held", () => {
    const v = installView(files({ "package/package.json": pkg, "package/binding.gyp": '{"targets":[]}' }));
    expect(v.hold).toBeUndefined();
    expect(v.gyp).toBe("package/binding.gyp");
  });
  test("control: a root sibling with no clash is not held", () => {
    const v = installView(files({ "LICENSE": "x\n", "package/package.json": pkg, "package/binding.gyp": '{"targets":[]}' }));
    expect(v.hold).toBeUndefined();
  });
  test("the prepass hold names the capped reason", () => {
    const rel = (g: string) => files({ "binding.gyp": g, "package/package.json": pkg, "package/binding.gyp": g });
    expect(prepass("npm", rel("{}"), rel("{}")).hard.map((s) => s.detail).join("\n")).toContain("unresolved: package scope");
  });
});

describe("layouts the prefix guess cannot read hold instead of giving an empty view", () => {
  const held = (o: Record<string, string>) => installView(files(o)).hold;
  test.each([
    ["a first directory of .", { "./package.json": manifest, "./lib/x.js": "1;\n" }],
    ["package/package/", { "package/package/package.json": manifest, "package/package/lib/x.js": "1;\n" }],
    ["backslash paths", { "pkg\\package.json": manifest, "pkg\\lib\\x.js": "1;\n" }],
    ["a manifest one directory too deep", { "a/b/package.json": manifest, "a/c.js": "1;\n" }],
    ["a binding.gyp one directory too deep", { "a/b/binding.gyp": "{}\n", "a/c.c": "int x;\n" }],
    ["a deep PACKAGE.JSON with no root manifest", { "a/b/PACKAGE.JSON": manifest, "a/c.js": "1;\n" }],
  ])("held: %s", (_name, o) => {
    expect(held(o)).toBe("unresolved: package scope");
  });
  test.each([
    ["package/ with its manifest", { "package/package.json": manifest, "package/lib/x.js": "1;\n" }],
    ["a root manifest with a nested one", { "package.json": manifest, "lib/x.js": "1;\n", "sub/package.json": "{}\n" }],
    ["package/ with a package/node_modules/a/package.json nested", { "package/package.json": manifest, "package/lib/x.js": "1;\n", "package/node_modules/a/package.json": "{}\n" }],
    ["no manifest or binding.gyp anywhere", { "README.md": "r\n", "lib/x.js": "1;\n" }],
  ])("released: %s", (_name, o) => {
    expect(held(o)).toBeUndefined();
  });
});
