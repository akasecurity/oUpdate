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
