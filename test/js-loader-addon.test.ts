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
