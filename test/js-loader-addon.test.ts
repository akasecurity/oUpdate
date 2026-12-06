// A script that calls the node-gyp-build or bindings loader loads a compiled addon from build/Release or prebuilds, so a changed addon is held.
// Only the bytes of the addon change between the two releases unless a row says otherwise, so a hold shows the addon was read.
import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const holds = (old: FileMap, now: FileMap) => prepass("npm", old, now).hard.some((s) => s.kind === "install-script");

type Shape = "requires" | "dirs" | "and";
// `changed` names the file whose bytes differ between the two releases.
const release = (v: string, n: number, shape: Shape, loader: string, changed: string, extra: Record<string, string> = {}): FileMap => {
  const o: Record<string, string> = { "build/Release/addon.node": "bin", "prebuilds/linux-x64/a.node": "bin", "docs/note.txt": "n", "other.js": "1;\n", ...extra };
  let hook = "";
  if (shape === "requires") {
    hook = "node c0.js";
    for (let i = 0; i < n; i++) o[`c${i}.js`] = i === n - 1 ? loader : `require("./c${i + 1}.js");\n`;
  } else if (shape === "dirs") {
    hook = "node d0/i.js";
    for (let i = 0; i < n; i++) o[`${Array.from({ length: i + 1 }, (_, j) => `d${j}`).join("/")}/i.js`] = i === n - 1 ? loader : `require("./d${i + 1}/i.js");\n`;
  } else {
    hook = Array.from({ length: n }, (_, i) => `node c${i}.js`).join(" && ");
    for (let i = 0; i < n; i++) o[`c${i}.js`] = i === n - 1 ? loader : "1;\n";
  }
  o[changed] = `${o[changed] ?? ""}${v}`;
  o["package.json"] = JSON.stringify({ name: "p", version: v, scripts: { postinstall: hook } });
  return new Map(Object.entries(o).map(([k, val]) => [k, enc(val)]));
};
const held = (n: number, shape: Shape, loader: string, changed = "build/Release/addon.node", extra: Record<string, string> = {}) =>
  holds(release("1.0.0", n, shape, loader, changed, extra), release("1.0.1", n, shape, loader, changed, extra));

const LOADERS: Record<string, string> = {
  "node-gyp-build(__dirname)": `require("node-gyp-build")(__dirname);\n`,
  "node-gyp-build(dir)": `require('node-gyp-build')('./build/..');\n`,
  'bindings("addon")': `require("bindings")("addon");\n`,
  'bindings("addon.node")': `require("bindings")("addon.node");\n`,
  "imported then called": `const ngb = require("node-gyp-build");\nmodule.exports = ngb(__dirname);\n`,
  "import then called": `import ngb from "node-gyp-build";\nngb(__dirname);\n`,
  "node-gyp-build-optional-packages": `require("node-gyp-build-optional-packages")(__dirname);\n`,
  "node-gyp-build-optional": `require("node-gyp-build-optional")(__dirname);\n`,
  "static import of bindings": `import bindings from "bindings";\nbindings("addon");\n`,
  "dynamic import of bindings": `const bindings = (await import("bindings")).default;\nbindings("addon");\n`,
};
const SHAPES: Shape[] = ["requires", "dirs", "and"];
const LENGTHS = [1, 10, 59, 60, 61, 62, 63];

describe("a loader call reaches the compiled addon, at every chain length", () => {
  // Fails on: followLoaders, called from scanJs, which adds the files of build/Release and prebuilds when a script loads either module.
  for (const [name, loader] of Object.entries(LOADERS))
    for (const shape of SHAPES)
      for (const n of LENGTHS) {
        test(`held: ${name}, ${shape}, ${n} files`, () => expect(held(n, shape, loader)).toBe(true));
        // The same chain with no addon change is not held, so the rows above show the addon read and not the file cap.
        test(`not held with no addon change: ${name}, ${shape}, ${n} files`, () => expect(held(n, shape, loader, "docs/note.txt")).toBe(false));
      }
  for (const shape of SHAPES) test(`held: a changed prebuild, ${shape}`, () => expect(held(3, shape, LOADERS['bindings("addon")']!, "prebuilds/linux-x64/a.node")).toBe(true));
});

describe("every directory the loaders search is read", () => {
  // Fails on: PREBUILD_DIRS, which names build/Release, build/Debug and prebuilds.
  for (const dir of ["build/Debug/addon.node", "build/Debug/other.node"])
    test(`held: a changed ${dir}`, () => expect(held(3, "requires", LOADERS['bindings("addon")']!, dir, { [dir]: "bin" })).toBe(true));
  test("not held: build/Debug unchanged, an unrelated file changed", () => expect(held(3, "requires", LOADERS['bindings("addon")']!, "docs/note.txt", { "build/Debug/addon.node": "bin" })).toBe(false));
});

describe("a long run of spaces after import or from does not stall the reader", () => {
  // Fails on: LOADER_MODULE, where two whitespace runs around an optional paren backtrack quadratically on a long run of spaces.
  for (const word of ["import", "from", "require"])
    test(`${word} then 200000 spaces finishes fast`, () => {
      const loader = `${word}${" ".repeat(200_000)}x\n`;
      const a = release("1.0.0", 2, "requires", loader, "docs/note.txt");
      const b = release("1.0.1", 2, "requires", loader, "docs/note.txt");
      const t = performance.now();
      expect(holds(a, b)).toBe(false);
      expect(performance.now() - t).toBeLessThan(1000);
    });
});

describe("controls that held before still hold", () => {
  const controls: Record<string, string> = {
    "direct addon require": `require("./build/Release/addon.node");\n`,
    "process.dlopen": `process.dlopen(module, __dirname + "/build/Release/addon.node");\n`,
    "loader plus a dynamic require": `require("node-gyp-build")(__dirname);\nrequire(process.argv[2]);\n`,
  };
  for (const [name, loader] of Object.entries(controls))
    // The nested-directory shape puts the loader file in a directory of its own, where a relative path to the addon would name another file.
    for (const shape of SHAPES.filter((x) => x !== "dirs")) for (const n of [1, 63]) test(`held: ${name}, ${shape}, ${n} files`, () => expect(held(n, shape, loader)).toBe(true));
});

describe("a loader call adds nothing when no addon it loads changed", () => {
  // Fails on: the directory test in followLoaders, which reads only build/Release, build/Debug and prebuilds.
  for (const shape of SHAPES) {
    test(`not held: an unrelated changed text file, ${shape}`, () => expect(held(3, shape, LOADERS['bindings("addon")']!, "docs/note.txt")).toBe(false));
    test(`not held: an unreached changed script, ${shape}`, () => expect(held(3, shape, LOADERS["node-gyp-build(__dirname)"]!, "other.js")).toBe(false));
  }
  // Fails on: the module-name test of LOADER_MODULE, which reads a script only when it loads node-gyp-build or bindings.
  test("not held: a script that names no loader, a changed addon nothing reaches", () => expect(held(3, "requires", `module.exports = 1;\n`)).toBe(false));
  test("not held: the word bindings in a string is not a loader", () => expect(held(3, "requires", `const s = "bindings";\n`)).toBe(false));
});

const BIND = LOADERS['bindings("addon")']!;
const spread = (dir: string, n: number, ext: string) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${dir}/s${i}${ext}`, "1;\n"]));

describe("exactly 64 scanned files plus a loader is not a cap hit", () => {
  // Fails on: scanAdded, whose cap test counts an addon the loader rule adds against the 64 files already scanned.
  for (const shape of ["requires", "dirs"] as Shape[]) {
    test(`held: a changed addon, ${shape}, 64 files`, () => expect(held(64, shape, BIND)).toBe(true));
    test(`not held: a version-only bump, ${shape}, 64 files`, () => expect(held(64, shape, BIND, "docs/note.txt")).toBe(false));
  }
});

describe("only addon files under the loader directories count", () => {
  // Fails on: followLoaders, which adds every file of the directories, so a script or a text file there is scanned and held by type.
  test("not held: 70 scripts under build/Release, version-only bump", () => expect(held(3, "requires", BIND, "docs/note.txt", spread("build/Release", 70, ".js"))).toBe(false));
  for (const f of ["build/Release/README", "build/Release/helper.js", "build/Debug/x.ts", "prebuilds/linux-x64/index.js", "prebuilds/linux-x64/node"])
    test(`not held: a changed ${f}`, () => expect(held(3, "requires", BIND, f, { [f]: "t" })).toBe(false));
  test("held: a changed .NODE name still counts", () => expect(held(3, "requires", BIND, "build/Release/A.NODE", { "build/Release/A.NODE": "bin" })).toBe(true));
});

describe("the subpath spellings of the loaders are loaders", () => {
  // Fails on: LOADER_MODULE, which names only the bare module.
  const forms: Record<string, string> = {
    "node-gyp-build/node-gyp-build": `require("node-gyp-build/node-gyp-build")(__dirname);\n`,
    "node-gyp-build/index.js": `require("node-gyp-build/index.js")(__dirname);\n`,
    "node-gyp-build/index": `require("node-gyp-build/index")(__dirname);\n`,
    "bindings/bindings.js": `require("bindings/bindings.js")("addon");\n`,
    "bindings/bindings": `require("bindings/bindings")("addon");\n`,
    "import bindings/bindings.js": `import b from "bindings/bindings.js";\nb("addon");\n`,
  };
  for (const [name, loader] of Object.entries(forms)) {
    test(`held: ${name}`, () => expect(held(3, "requires", loader)).toBe(true));
    test(`not held, no addon change: ${name}`, () => expect(held(3, "requires", loader, "docs/note.txt")).toBe(false));
  }
  test("not held: a longer module name is no loader", () => expect(held(3, "requires", `require("bindings/other")("a");\n`)).toBe(false));
});

describe("the other directories bindings searches are read", () => {
  // Fails on: LOADER_DIRS, which names the directories followLoaders reads.
  for (const f of ["build/bindings/a.node", "build/default/a.node", "out/Release/a.node", "out/Debug/a.node", "Release/a.node", "Debug/a.node", "compiled/18.0.0/linux/x64/a.node", "lib/binding/node-v108-linux-x64/a.node", "addon-build/release/install-root/a.node"])
    test(`held: a changed ${f}`, () => expect(held(3, "requires", BIND, f, { [f]: "bin" })).toBe(true));
  test("not held: a changed text file in out/Release", () => expect(held(3, "requires", BIND, "out/Release/note.txt", { "out/Release/note.txt": "t" })).toBe(false));
  test("not held: a changed addon outside every searched directory", () => expect(held(3, "requires", BIND, "src/a.node", { "src/a.node": "bin" })).toBe(false));
});

describe("a loader in a subdirectory reads the directories beside it", () => {
  // Fails on: followLoaders, which tests a path from the package root only.
  for (const f of ["sub/build/Release/addon.node", "sub/deep/prebuilds/linux-x64/a.node", "sub/out/Release/a.node"])
    test(`held: a changed ${f}`, () => expect(held(3, "requires", BIND, f, { [f]: "bin" })).toBe(true));
});

describe("native libraries beside the addon are held, and a long repeated directory path is cheap", () => {
  // Fails on: loaderFile, whose file-name test names .node, .dll, .so, .so.N and .dylib.
  for (const f of ["prebuilds/win32-x64/foo.dll", "build/Release/libfoo.so", "build/Release/libfoo.so.1", "build/Release/libfoo.so.1.2.3", "prebuilds/darwin-arm64/libfoo.dylib", "build/Debug/FOO.DLL", "sub/build/Release/libfoo.so.2"])
    test(`held: a changed ${f}`, () => expect(held(3, "requires", BIND, f, { [f]: "bin" })).toBe(true));
  test("held: a changed library, 64 files", () => expect(held(64, "requires", BIND, "prebuilds/win32-x64/foo.dll", { "prebuilds/win32-x64/foo.dll": "bin" })).toBe(true));
  test("not held: a file whose name only starts like a library", () => expect(held(3, "requires", BIND, "build/Release/libfoo.sox", { "build/Release/libfoo.sox": "t" })).toBe(false));
  // Fails on: loaderFile, which must not backtrack over a path of repeated directory names.
  for (const word of ["build/", "lib/"])
    test(`${word} repeated 20000 times then a name finishes fast`, () => {
      const f = `${word.repeat(20000)}x`;
      const t = performance.now();
      held(3, "requires", BIND, "docs/note.txt", { [f]: "t" });
      expect(performance.now() - t).toBeLessThan(1500);
    });
});

describe("a library the loader rule adds is not charged to the scan cap", () => {
  // Fails on: scanAdded, whose cap test counts a library as it counts a script unless followLoaders is adding it.
  test("not held: a version-only bump, 64 files, an unchanged library beside the addon", () => expect(held(64, "requires", BIND, "docs/note.txt", { "prebuilds/win32-x64/foo.dll": "bin", "build/Release/libfoo.so.1": "bin" })).toBe(false));
});

describe("directory names match in any case", () => {
  // Fails on: loaderFile, which lowercases each directory name before it tests the list.
  for (const f of ["build/release/x.node", "Build/Release/x.node", "Prebuilds/linux-x64/a.node", "build/DEBUG/x.node", "Lib/Binding/x.node", "lib/BINDING/node-v108/x.node", "Compiled/18.0.0/linux/x64/x.node", "Addon-Build/release/install-root/x.node"])
    test(`held: a changed ${f}`, () => expect(held(3, "requires", BIND, f, { [f]: "bin" })).toBe(true));
});
