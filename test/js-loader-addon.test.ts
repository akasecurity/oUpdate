// A script that calls the node-gyp-build or bindings loader loads a compiled addon from build/Release or prebuilds, so a changed addon is held.
// Only the bytes of the addon change between the two releases unless a row says otherwise, so a hold shows the addon was read.
import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";
import { allowFaults } from "./fault-guard.ts";
import { HANG_GUARD_MS, ROW_TIMEOUT_MS, growthOn, lapTimer, linearLimit } from "./machine-speed.ts";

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

// The growth rows below judge the CPU time of the read of a text four times as long as another (growthOn: best of several reads of each, in turns): a linear read
// gives about 4 and a quadratic one about 16, so linearLimit(4) lies between. No number of milliseconds is compared, so no Mac's speed or load enters it.
const growthOfHolds = (mk: (n: number) => string, small: number, large: number, expected?: boolean): number => {
  const pair = (n: number) => {
    const loader = mk(n);
    return [release("1.0.0", 2, "requires", loader, "docs/note.txt"), release("1.0.1", 2, "requires", loader, "docs/note.txt")] as const;
  };
  // expected: the answer every read must give (the row's own check that the hold is right, at both sizes, on every read)
  return growthOn(([a, b]) => (expected === undefined ? holds(a, b) : expect(holds(a, b)).toBe(expected)), pair(small), pair(large), { rounds: 3 });
};

// First in the file: placed after the other rows the 300 KB row stayed green on the mutant, so it runs before them.
describe("a long text beside a loader call is read in linear time", () => {
  // Fails on: the comma-form regex in loadsLoader, which without a lookbehind restarts at every character of an identifier run (4x per doubling: 3 s at 80 KB, a minute at 300 KB).
  test("a 300 KB identifier run beside a loader call finishes fast", () => {
    allowFaults();
    const mk = (n: number) => `import { createRequire } from "node:module";\n${"a".repeat(n)}\nfoo("bindings");\n`;
    expect(growthOfHolds(mk, 75_000, 300_000)).toBeLessThan(linearLimit(4));
  }, ROW_TIMEOUT_MS);
  // Measured, not a fix: many nested createRequire( calls read through argsOf must not be quadratic.
  test("20000 nested createRequire( calls finish fast", () => {
    allowFaults();
    const mk = (n: number) => `${"createRequire(".repeat(n)}x${")".repeat(n)}\nfoo("bindings");\n`;
    expect(growthOfHolds(mk, 5_000, 20_000)).toBeLessThan(linearLimit(4));
  }, ROW_TIMEOUT_MS);
});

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
  // Fails on: LOADER_MODULE written with two whitespace runs around an optional paren (`\s*\(?\s*`), which backtracks quadratically on a long
  // run of spaces. The quoted loader name on the next line gets the text past LOADER_SPEC, so the module test runs on it. Every read must also
  // answer "not held" (a wrong hold fails the row); the judgement of time is the growth of the CPU time from 50,000 to 200,000 spaces.
  for (const word of ["import", "from", "require"])
    test(`${word} then 200000 spaces reads in linear time`, () => {
      // 50,000 spaces against 200,000: linear gives about 4, the quadratic backtracking about 16.
      expect(growthOfHolds((n) => `${word}${" ".repeat(n)}x\n"bindings"\n`, 50_000, 200_000, false)).toBeLessThan(linearLimit(4));
    }, ROW_TIMEOUT_MS);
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
      const t = lapTimer();
      held(3, "requires", BIND, "docs/note.txt", { [f]: "t" });
      expect(t()).toBeLessThan(1500);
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

describe("a call on a name bound to createRequire(...) or to require reaches the addon", () => {
  // Fails on: loadsLoader, which tests the call sites of the names loaderNames finds (bound to require or to a createRequire(...) result) and a call on createRequire(...) itself.
  // Rows marked (widening) are also held by the widening of an unresolved createRequire or a require handed on as a value: they stay as controls and do not show loadsLoader.
  const forms: Record<string, string> = {
    "createRequire(...)(bindings) (widening)": `import { createRequire } from "node:module";\ncreateRequire(import.meta.url)("bindings")("addon");\n`,
    "createRequire(...)(node-gyp-build) (widening)": `import { createRequire } from "node:module";\ncreateRequire(import.meta.url)("node-gyp-build")(import.meta.dirname);\n`,
    "const r = require (widening)": `const r = require;\nr("bindings")("addon");\n`,
    "const r = module.require (widening)": `const r = module.require;\nr('node-gyp-build')(__dirname);\n`,
    "const $r = createRequire(...)": `const $r = createRequire(import.meta.url);\n$r("bindings")("addon");\n`,
    "const req = createRequire(...)": `import { createRequire } from "node:module";\nconst req = createRequire(import.meta.url);\nreq("bindings")("addon");\n`,
    "module.createRequire(...)": `const m = require("module");\nconst req = m.createRequire(__filename);\nreq("bindings")("addon");\n`,
    "renamed createRequire": `const { createRequire: cr } = require("module");\nconst req = cr(__filename);\nreq("bindings")("addon");\n`,
    "ternary": `const req = cond ? createRequire(a) : other;\nreq("bindings")("addon");\n`,
    "comment after =": `const req = /* the loader */ createRequire(__filename);\nreq("bindings")("addon");\n`,
    "(0, createRequire)(url)": `const req = (0, createRequire)(__filename);\nreq("bindings")("addon");\n`,
  };
  for (const [name, loader] of Object.entries(forms))
    for (const shape of SHAPES) for (const n of [1, 3, 60, 64]) test(`held: ${name}, ${shape}, ${n} files`, () => expect(held(n, shape, loader)).toBe(true));
  test("not held: a name bound to something else calls bindings", () => expect(held(3, "requires", `const r = (x) => x;\nr("bindings");\n`, "docs/note.txt")).toBe(false));
  // Fails on: loadsLoader, which must read a text of 100000 aliases in one pass (a regex built from the names backtracks over all of them at each call).
  test("100000 aliases of require finish fast", () => {
    allowFaults(); // other readers of the scan fault on a text this size; the time bound is on the whole pass
    const mk = (n: number) => `${Array.from({ length: n }, (_, i) => `a${i}=require;`).join("")}\nfoo("bindings");\n`;
    expect(growthOfHolds(mk, 25_000, 100_000)).toBeLessThan(linearLimit(4));
  }, HANG_GUARD_MS); // reads a 1.5 MB text ten times: tens of seconds on a busy host, so the guard against a hang, not the 60 s row timeout
});

describe("the pkg-prebuilds and node-pre-gyp loaders read the directories they search", () => {
  // Fails on: LOADER_MODULE, which names neither pkg-prebuilds nor the pre-binding subpath of node-pre-gyp.
  const loaders: Record<string, string> = {
    "pkg-prebuilds": `const load = require("pkg-prebuilds");\nload(__dirname, {});\n`,
    "pkg-prebuilds/bindings": `import load from "pkg-prebuilds/bindings";\nload(__dirname, {});\n`,
    "@mapbox/node-pre-gyp": `const b = require("@mapbox/node-pre-gyp");\nrequire(b.find(__dirname));\n`,
    "node-pre-gyp": `const b = require('node-pre-gyp');\nrequire(b.find(__dirname));\n`,
    "@mapbox/node-pre-gyp/lib/pre-binding": `require("@mapbox/node-pre-gyp/lib/pre-binding");\n`,
    "node-pre-gyp/lib/pre-binding.js": `require("node-pre-gyp/lib/pre-binding.js");\n`,
    "node-pre-gyp/lib/node-pre-gyp.js": `require("node-pre-gyp/lib/node-pre-gyp.js");\n`,
    "pkg-prebuilds/bindings.js": `require("pkg-prebuilds/bindings.js");\n`,
  };
  for (const [name, loader] of Object.entries(loaders))
    for (const f of ["prebuilds/linux-x64/pkg.node", "lib/binding/napi-v3/pkg.node", "build/stage/1.0.0/pkg.node"])
      test(`held: ${name}, a changed ${f}`, () => expect(held(3, "requires", loader, f, { [f]: "bin" })).toBe(true));
  test("not held: a longer module name is no loader", () => expect(held(3, "requires", `require("pkg-prebuilds-extra")("a");\n`)).toBe(false));
});

describe("the scan cap skip belongs to the key followLoaders adds, not to what that key reaches", () => {
  // Fails on: scanAdded, whose cap skip must not stay on while a script reached through a directory named like an addon (a.node/package.json) scans.
  const files = {
    "build/Release/a.node": "bin",
    "build/Release/a.node/package.json": JSON.stringify({ main: "m.js" }),
    "build/Release/a.node/m.js": `require("./lib.dll");\n`,
    "build/Release/a.node/lib.dll": "bin",
  };
  test("held: a script behind an addon-named directory that reaches a library at 63 files", () => expect(held(63, "and", BIND, "docs/note.txt", files)).toBe(true));
});

// A package whose node-pre-gyp config names binary.module_path: the addons in that directory are loaded by the loader and held, wherever the directory is.
describe("binary.module_path names the directory of the addons the loader reads", () => {
  const withBinary = (m: FileMap, binary: unknown): FileMap => {
    const pj = JSON.parse(new TextDecoder().decode(m.get("package.json")!));
    pj.binary = binary;
    return new Map([...m, ["package.json", enc(JSON.stringify(pj))]]);
  };
  const mp = (path: string, changed: string, loader = BIND, extra: Record<string, string> = {}) =>
    holds(withBinary(release("1.0.0", 3, "requires", loader, changed, { [changed]: "bin", ...extra }), { module_path: path }), withBinary(release("1.0.1", 3, "requires", loader, changed, { [changed]: "bin", ...extra }), { module_path: path }));
  // Fails on: followLoaders, which reads only the directories of LOADER_DIRS until it also tests the prefix modulePathLevels takes from binary.module_path.
  const rows: [string, string][] = [
    ["./native/bin", "native/bin/a.node"],
    ["native/bin/", "native/bin/a.node"],
    ["./out/{node_abi}-{platform}-{arch}/", "out/node-v115-linux-x64/a.node"],
    ["./out/{node_abi}/{platform}/{arch}", "out/115/linux/x64/a.node"],
    ["{platform}/lib", "linux/lib/a.node"],
    ["./{configuration}", "anything/a.node"],
    ["./a/../b", "b/a.node"],
    [".\\win\\bin", "win/bin/a.node"],
    ["./Native/Bin", "native/bin/a.node"],
    ["./native/bin", "Native/BIN/a.node"],
    ["./native", "native/deep/er/a.node"],
    ["./native", "native/libfoo.so.1"],
    ["./native", "native/foo.dll"],
    ["./../outside", "x/a.node"],
    // The template may stand for no directory or for two: the literals before it are the prefix and everything below counts.
    ["dist/{toolset}/bin", "dist/bin/x.node"],
    ["./out/{toolset}/mod/{node_abi}", "out/mod/x.node"],
    ["./{name}/lib", "@s/p/lib/x.node"],
    ["./native/{name}/bin", "native/@s/p/bin/x.node"],
    ["./native/{x}/../b", "native/q/r/x.node"],
    [`./${Array.from({ length: 64 }, (_, i) => `l${i}`).join("/")}/${"../".repeat(64)}native`, "native/a.node"],
  ];
  for (const [path, file] of rows) test(`held: module_path ${path}, a changed ${file}`, () => expect(mp(path, file)).toBe(true));
  test("held: a subdirectory loader and a module_path from the package root", () => expect(mp("./native/bin", "native/bin/a.node", BIND, {})).toBe(true));
  for (const [path, file] of [
    ["./native/bin", "native/other/a.node"],
    ["./native/bin", "other/native/bin/a.node"],
    ["./native/bin", "native/a.node"],
    ["./out/{node_abi}-{platform}", "elsewhere/115-linux/a.node"],
    ["./native/bin", "native/bin/note.txt"],
    ["./native/bin", "native/bin/helper.js"],
  ] as const)
    test(`not held: module_path ${path}, a changed ${file}`, () => expect(mp(path, file)).toBe(false));
  test("not held: module_path and no loader in any script", () => expect(mp("./native/bin", "native/bin/a.node", `module.exports = 1;\n`)).toBe(false));
  for (const bad of [undefined, null, 5, [], { module_path: 5 }, { module_path: ["a"] }])
    test(`not held: a binary field of ${JSON.stringify(bad)} adds no directory`, () => {
      const f = "native/bin/a.node";
      const a = withBinary(release("1.0.0", 3, "requires", BIND, f, { [f]: "bin" }), bad);
      const b = withBinary(release("1.0.1", 3, "requires", BIND, f, { [f]: "bin" }), bad);
      expect(holds(a, b)).toBe(false);
    });
  // Fails on: modulePathLevels, whose cap on the prefix must keep a shorter prefix: a longer path must match more, not fewer.
  test("held: a module_path of 100 levels, the addon at the 100th", () => {
    const dir = Array.from({ length: 100 }, (_, i) => `d${i}`).join("/");
    expect(mp(`./${dir}`, `${dir}/a.node`)).toBe(true);
  });
  // Fails on: inModulePath, whose per-file test must stay one pass over the levels; bound is far above the 12 ms measured on startup.
  test("a module_path of 200000 levels and 3000 addons finishes fast", () => {
    allowFaults();
    const path = `./${"a/".repeat(200_000)}`;
    const many = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`p${i}/q/r.node`, "bin"]));
    const a = withBinary(release("1.0.0", 3, "requires", BIND, "docs/note.txt", many), { module_path: path });
    const b = withBinary(release("1.0.1", 3, "requires", BIND, "docs/note.txt", many), { module_path: path });
    const t = lapTimer();
    holds(a, b);
    expect(t()).toBeLessThan(2000);
  });
  test("a module_path of 20000 templates and a 3000-level file path finishes fast", () => {
    allowFaults();
    const path = `./${"{x}/".repeat(20_000)}`;
    const f = `${"d/".repeat(3000)}a.node`;
    const a = withBinary(release("1.0.0", 3, "requires", BIND, "docs/note.txt", { [f]: "bin" }), { module_path: path });
    const b = withBinary(release("1.0.1", 3, "requires", BIND, "docs/note.txt", { [f]: "bin" }), { module_path: path });
    const t = lapTimer();
    holds(a, b);
    expect(t()).toBeLessThan(2000);
  });
});
