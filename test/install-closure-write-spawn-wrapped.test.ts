import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";
import { lapTimer, ROW_TIMEOUT_MS } from "./machine-speed.ts";

// A write to a loader surface beside a start holds the package files (install-closure-write-spawn-corners.test.ts). These are more spellings of the file-system
// binding and of the module builtin that the scan read as no binding: other interop helpers around the load, a destructure from a wrapped load, the builtin's
// class and prototype through an alias, and a load made through a createRequire result. The controls show the same spellings with no write, a write of no loader
// surface, or no start stay released.
const enc = (s: string) => new TextEncoder().encode(s);
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, enc(v)]));
const details = (old: FileMap, now: FileMap) => prepass("npm", old, now).hard.filter((s) => s.kind === "install-script").map((s) => s.detail);
const release = (v: string, body: string) =>
  files({
    "package.json": JSON.stringify({ name: "p", version: "1.0." + v, scripts: { postinstall: "node lib/x.js" } }),
    "lib/x.js": body,
    "deep/other.js": `console.log("other ${v}")\n`,
  });
const held = (body: string) => details(release("0", body), release("1", body)).includes("file deep/other.js");
const CP = `const cp = require("child_process");\n`;
const RUN = `cp.execSync("/bin/ls");\n`;
const WRITE = `.writeFileSync(".profile", "x");\n`;
const PROTO = `.prototype._load = function () {};\n`;

describe("a wrapped or aliased binding still holds a write beside a start", () => {
  test.each([
    ["fs through _interopRequireWildcard", `const fs = _interopRequireWildcard(require("fs"));\n${CP}fs${WRITE}${RUN}`],
    ["fs through tslib_1.__importStar", `const fs = tslib_1.__importStar(require("fs"));\n${CP}fs${WRITE}${RUN}`],
    ["fs through __toESM with a !0 flag", `const fs = __toESM(require("fs"), !0);\n${CP}fs${WRITE}${RUN}`],
    ["fs through _interopRequireDefault, read at .default", `const _fs = _interopRequireDefault(require("fs"));\n${CP}_fs.default${WRITE}${RUN}`],
    ["a member destructured from __importStar", `const { writeFileSync } = __importStar(require("fs"));\n${CP}writeFileSync(".profile", "x");\n${RUN}`],
    ["a member destructured from _interopRequireWildcard", `const { writeFileSync } = _interopRequireWildcard(require("fs"));\n${CP}writeFileSync(".profile", "x");\n${RUN}`],
    ["fs loaded by a createRequire result", `const { createRequire } = require("module");\nconst req = createRequire(__filename);\nconst fs = req("fs");\n${CP}fs${WRITE}${RUN}`],
    ["fs loaded by a createRequire result in an ES module", `import { createRequire } from "module";\nconst req = createRequire(import.meta.url);\nconst fs = req("fs");\nfs${WRITE}const cp = req("child_process");\ncp.execSync("/bin/ls");\n`],
    ["module wrapped by __importStar", `const M = __importStar(require("module"));\nM${PROTO}${CP}${RUN}`],
    ["module wrapped by _interopRequireDefault, read at .default", `const M = _interopRequireDefault(require("module")).default;\nM${PROTO}${CP}${RUN}`],
    ["module wrapped by __toESM with a !0 flag", `const M = __toESM(require("module"), !0);\nM${PROTO}${CP}${RUN}`],
    ["module parenthesized into a second name", `const M = require("module");\nconst N = (M);\nN${PROTO}${CP}${RUN}`],
    ["the Module class of the builtin", `const M = require("module");\nM.Module${PROTO}${CP}${RUN}`],
    ["the prototype held by a name", `const M = require("module");\nconst P = M.prototype;\nP._load = function () {};\n${CP}${RUN}`],
    ["the Module class destructured", `const { Module } = require("module");\nModule${PROTO}${CP}${RUN}`],
    ["the Module class renamed in a destructure", `const { Module: K } = require("module");\nK${PROTO}${CP}${RUN}`],
    ["the Module class imported", `import { Module } from "module";\nModule${PROTO}import cp from "child_process";\ncp.execSync("/bin/ls");\n`],
    ["the builtin loaded by a createRequire result", `const { createRequire } = require("module");\nconst req = createRequire(__filename);\nconst M = req("module");\nM${PROTO}${CP}${RUN}`],
  ])("%s", (_why, body) => {
    expect(held(body)).toBe(true);
  });
  // The same spellings, with the write, the loader surface or the start taken away.
  test.each([
    ["a wrapped fs, a read", `const fs = _interopRequireWildcard(require("fs"));\n${CP}fs.readFileSync("a");\n${RUN}`],
    ["a wrapped fs, a write of no loader surface", `const fs = _interopRequireWildcard(require("fs"));\n${CP}fs.writeFileSync("out.txt", "x");\n${RUN}`],
    ["a wrapped fs, a write, no start", `const fs = tslib_1.__importStar(require("fs"));\nfs${WRITE}`],
    ["a destructure from a wrapped fs, a write of no loader surface", `const { writeFileSync } = __importStar(require("fs"));\n${CP}writeFileSync("out.txt", "x");\n${RUN}`],
    ["a createRequire fs, a write of no loader surface", `const { createRequire } = require("module");\nconst req = createRequire(__filename);\nconst fs = req("fs");\n${CP}fs.writeFileSync("out.txt", "x");\n${RUN}`],
    ["a createRequire fs, a read", `const { createRequire } = require("module");\nconst req = createRequire(__filename);\nconst fs = req("fs");\n${CP}fs.readFileSync("a");\n${RUN}`],
    ["a createRequire name that loads a package, a write of no loader surface", `const { createRequire } = require("module");\nconst req = createRequire(__filename);\nconst x = req("left-pad");\n${CP}x.writeFileSync("out.txt", "x");\n${RUN}`],
    ["a parenthesized alias read for its prototype", `const M = require("module");\nconst N = (M);\nconst p = N.prototype;\n${CP}${RUN}`],
    ["the Module class read for its prototype", `const M = require("module");\nconst p = M.Module.prototype;\n${CP}${RUN}`],
    ["a prototype name that is read only", `const M = require("module");\nconst P = M.prototype;\nconst n = P._load;\n${CP}${RUN}`],
    ["a Module class destructured, a write of no prototype", `const { Module } = require("module");\nModule.x = 1;\n${CP}${RUN}`],
    ["a prototype write of a name that is no module", `const { Module } = other;\nconst P = Module;\nModule${PROTO}${CP}${RUN}`],
  ])("control: %s stays released", (_why, body) => {
    expect(held(body)).toBe(false);
  });
});

describe("a wrapped binding read at .default", () => {
  const PROTOW = `.default.prototype._load = function () {};\n`;
  test.each([
    ["Babel: _interopRequireDefault of the module builtin", `var _module = _interopRequireDefault(require("module"));\n${CP}_module${PROTOW}${RUN}`],
    ["esbuild: __toESM of the module builtin", `var import_module = __toESM(require("module"));\n${CP}import_module${PROTOW}${RUN}`],
    ["TS: __importDefault of the module builtin", `const module_1 = __importDefault(require("module"));\n${CP}module_1${PROTOW}${RUN}`],
    ["the prototype of a wrapped default held by a name", `const m = __importDefault(require("module"));\nconst P = m.default.prototype;\n${CP}P._load = function () {};\n${RUN}`],
    ["the Module class destructured from __importStar", `const { Module } = __importStar(require("module"));\n${CP}Module.prototype._load = function () {};\n${RUN}`],
  ])("held: %s", (_why, body) => {
    expect(held(body)).toBe(true);
  });
  test.each([
    ["Babel fs: an existence check of a bin path", `var _fs = _interopRequireDefault(require("fs"));\n${CP}_fs.default.existsSync("node_modules/.bin/x");\n${RUN}`],
    ["Babel fs: a read of a bin path", `var _fs = _interopRequireDefault(require("fs"));\n${CP}_fs.default.readFileSync("node_modules/.bin/x");\n${RUN}`],
    ["TS fs: a stat of a bin path", `const fs_1 = __importDefault(require("fs"));\n${CP}fs_1.default.statSync("node_modules/.bin/x");\n${RUN}`],
    ["Babel module: a read of the prototype", `var _module = _interopRequireDefault(require("module"));\nconst p = _module.default.prototype;\n${CP}${RUN}`],
  ])("control: %s stays released", (_why, body) => {
    expect(held(body)).toBe(false);
  });
});

describe("promises read through a wrapped default", () => {
  const BABEL = `var _fs = _interopRequireDefault(require("fs"));\n`;
  const TS = `const fs_1 = __importDefault(require("fs"));\n`;
  test.each([
    ["Babel: promises held by a name", `${BABEL}${CP}const p = _fs.default.promises;\np.writeFile(".profile", "x");\n${RUN}`],
    ["TS: promises held by a name", `${TS}${CP}const p = fs_1.default.promises;\np.writeFile(".profile", "x");\n${RUN}`],
    ["Babel: a member destructured from promises", `${BABEL}${CP}const { writeFile } = _fs.default.promises;\nwriteFile(".profile", "x");\n${RUN}`],
    ["TS: a member destructured from promises", `${TS}${CP}const { writeFile } = fs_1.default.promises;\nwriteFile(".profile", "x");\n${RUN}`],
    ["promises destructured from the default", `${BABEL}${CP}const { promises } = _fs.default;\npromises.writeFile(".profile", "x");\n${RUN}`],
    ["promises handed on", `${BABEL}${CP}g(_fs.default.promises, ".profile");\n${RUN}`],
    ["promises indexed by a computed key", `${BABEL}${CP}_fs.default.promises["writeFile"](".profile", "x");\n${RUN}`],
    ["promises indexed by a computed key, plain fs", `const fs = require("fs");\n${CP}fs.promises["writeFile"](".profile", "x");\n${RUN}`],
    ["the direct sync write", `${BABEL}${CP}_fs.default.writeFileSync(".profile", "x");\n${RUN}`],
    ["the direct promises write", `${BABEL}${CP}_fs.default.promises.writeFile(".profile", "x");\n${RUN}`],
  ])("held: %s", (_why, body) => {
    expect(held(body)).toBe(true);
  });
  test.each([
    ["promises held by a name, a read", `${BABEL}${CP}const p = _fs.default.promises;\np.readFile(".profile");\n${RUN}`],
    ["a member destructured from promises, a write of no loader surface", `${BABEL}${CP}const { writeFile } = _fs.default.promises;\nwriteFile("out.txt", "x");\n${RUN}`],
    ["promises held by a name, no start", `${BABEL}const p = _fs.default.promises;\np.writeFile(".profile", "x");\n`],
  ])("control: %s stays released", (_why, body) => {
    expect(held(body)).toBe(false);
  });
});

describe("a long run of spaces around an assignment", () => {
  test("the module alias scan stays linear", () => {
    const pad = " ".repeat(50_000);
    const body = `const M = require("module");\n${CP}${RUN}a${pad}=${pad}(\n{${pad}}\n`;
    const t = lapTimer();
    held(body);
    expect(t()).toBeLessThan(3000);
  }, ROW_TIMEOUT_MS);
});

describe("a prototype held by a name, written by a bracket key", () => {
  test.each([
    ["a string key", `const M = require("module");\nconst P = M.prototype;\nP["_load"] = function () {};\n${CP}${RUN}`],
    ["a template key", `const M = require("module");\nconst P = M.prototype;\nP[\`_load\`] = function () {};\n${CP}${RUN}`],
    ["a compound assignment", `const M = require("module");\nconst P = M.prototype;\nP["_load"] ||= function () {};\n${CP}${RUN}`],
    ["the dot write, as before", `const M = require("module");\nconst P = M.prototype;\nP._load = function () {};\n${CP}${RUN}`],
  ])("held: %s", (_why, body) => {
    expect(held(body)).toBe(true);
  });
  test.each([
    ["a bracket read", `const M = require("module");\nconst P = M.prototype;\nconst n = P["_load"];\n${CP}${RUN}`],
    ["a bracket comparison", `const M = require("module");\nconst P = M.prototype;\nif (P["_load"] == null) {}\n${CP}${RUN}`],
    ["a bracket write on a name that is no prototype", `const M = require("module");\nconst P = other;\nP["_load"] = 1;\n${CP}${RUN}`],
  ])("control: %s stays released", (_why, body) => {
    expect(held(body)).toBe(false);
  });
});

describe("a prototype write through a long chain of aliases", () => {
  test.each([
    ["the hops written in reverse order", `const M = require("module");\nlet C, B, A;\nC = B;\nB = A;\nA = M;\nC${PROTO}${CP}${RUN}`],
    ["one hop of the prototype", `const M = require("module");\nconst P = M.prototype;\nconst Q = P;\nQ._load = function () {};\n${CP}${RUN}`],
    ["three hops of the prototype, a bracket write", `const M = require("module");\nconst P = M.prototype;\nconst Q = P;\nconst R = Q;\nconst S = R;\nS["_load"] = function () {};\n${CP}${RUN}`],
  ])("held: %s", (_why, body) => {
    expect(held(body)).toBe(true);
  });
  test.each([
    ["a chain of the builtin, a read of the prototype", `const M = require("module");\nconst A = M;\nconst B = A;\nconst C = B;\nconst p = C.prototype;\n${CP}${RUN}`],
    ["a chain from a name that is no module", `const M = require("module");\nconst A = other;\nconst B = A;\nconst C = B;\nC${PROTO}${CP}${RUN}`],
    ["a prototype chain that is only read", `const M = require("module");\nconst P = M.prototype;\nconst Q = P;\nconst R = Q;\nconst n = R._load;\n${CP}${RUN}`],
  ])("control: %s stays released", (_why, body) => {
    expect(held(body)).toBe(false);
  });
});

describe("a destructuring default beside the member name", () => {
  test.each([
    ["the Module class with a default", `const { Module = null } = require("module");\nModule${PROTO}${CP}${RUN}`],
    ["the Module class with a default, from a wrapped load", `const { Module = null } = __importStar(require("module"));\nModule${PROTO}${CP}${RUN}`],
    ["a sibling with a default before the Module class", `const { createRequire = null, Module = null } = require("module");\nModule${PROTO}${CP}${RUN}`],
    ["promises with a default", `const { promises = null } = require("fs");\n${CP}promises.writeFile(".profile", "x");\n${RUN}`],
  ])("held: %s", (_why, body) => {
    expect(held(body)).toBe(true);
  });
  test.each([
    ["a default on a name that is no Module", `const { Other = null } = require("module");\nOther${PROTO}${CP}${RUN}`],
    ["a Module default taken from a name that is no module", `const { Module = null } = other;\nModule${PROTO}${CP}${RUN}`],
    ["promises with a default, a read", `const { promises = null } = require("fs");\n${CP}promises.readFile(".profile");\n${RUN}`],
  ])("control: %s stays released", (_why, body) => {
    expect(held(body)).toBe(false);
  });
});

describe("decoy createRequire names beside the real one", () => {
  const decoys = (n: number) => Array.from({ length: n }, (_, i) => `const d${i} = createRequire(__filename);\n`).join("");
  const HEAD = `const { createRequire } = require("module");\n`;
  test.each([
    ["17 decoys, then the fs load", `${HEAD}${decoys(17)}const req = createRequire(__filename);\nconst fs = req("fs");\n${CP}fs${WRITE}${RUN}`],
    ["30 decoys, then the module builtin", `${HEAD}${decoys(30)}const req = createRequire(__filename);\nconst M = req("module");\nM${PROTO}${CP}${RUN}`],
    ["16 decoys, then the real name", `${HEAD}${decoys(16)}const req = createRequire(__filename);\nconst fs = req("fs");\n${CP}fs${WRITE}${RUN}`],
  ])("held: %s", (_why, body) => {
    expect(held(body)).toBe(true);
  });
  test.each([
    ["decoys, then an fs read", `${HEAD}${decoys(20)}const req = createRequire(__filename);\nconst fs = req("fs");\n${CP}fs.readFileSync("a");\n${RUN}`],
    ["decoys, then a write of no loader surface", `${HEAD}${decoys(20)}const req = createRequire(__filename);\nconst fs = req("fs");\n${CP}fs.writeFileSync("out.txt", "x");\n${RUN}`],
    ["decoys, then a name that loads a package", `${HEAD}${decoys(20)}const req = createRequire(__filename);\nconst x = req("left-pad");\n${CP}x.writeFileSync(".profile", "x");\n${RUN}`],
  ])("control: %s stays released", (_why, body) => {
    expect(held(body)).toBe(false);
  });
});

describe("an optional-chain computed key or call on an fs binding", () => {
  const FSL = `const fs = require("fs");\n`;
  test.each([
    ["promises, ?.[ key", `${FSL}${CP}fs.promises?.["writeFile"](".profile", "x");\n${RUN}`],
    ["promises, ?.( call", `${FSL}${CP}fs.promises?.("x");\n${RUN}\nconst p = ".profile";\n`],
    ["the binding, ?.[ key", `${FSL}${CP}fs?.["writeFileSync"](".profile", "x");\n${RUN}`],
    ["a ?. [ key with a space", `${FSL}${CP}fs.promises ?. ["writeFile"](".profile", "x");\n${RUN}`],
  ])("held: %s", (_why, body) => {
    expect(held(body)).toBe(true);
  });
  test.each([
    ["promises, ?.[ key, no loader surface", `${FSL}${CP}fs.promises?.["writeFile"]("out.txt", "x");\n${RUN}`],
    ["promises, ?.[ key, no start", `${FSL}fs.promises?.["writeFile"](".profile", "x");\n`],
    ["promises, a read through ?.", `${FSL}${CP}fs.promises?.readFile(".profile");\n${RUN}`],
    ["an unrelated name, ?.[ key", `${FSL}${CP}other?.["writeFile"](".profile", "x");\n${RUN}`],
  ])("control: %s stays released", (_why, body) => {
    expect(held(body)).toBe(false);
  });
});


describe("a file-system alias chain of any length", () => {
  test.each([
    ["a chain of four, the hops in reverse order", `const f = require("fs");\nlet a;\nlet b;\nlet c;\nlet d;\nd = c;\nc = b;\nb = a;\na = f;\nd.writeFileSync(".profile", "x");\n${CP}${RUN}`],
    ["a chain of five, the hops in reverse order", `const f = require("fs");\nlet a;\nlet b;\nlet c;\nlet d;\nlet e;\ne = d;\nd = c;\nc = b;\nb = a;\na = f;\ne.writeFileSync(".profile", "x");\n${CP}${RUN}`],
    ["a reverse chain of three ending in promises", `const f = require("fs");\nlet a;\nlet b;\nlet p;\np = b.promises;\nb = a;\na = f;\np.writeFile(".profile", "x");\n${CP}${RUN}`],
  ])("held: %s", (_why, body) => {
    expect(held(body)).toBe(true);
  });
  test.each([
    ["a long chain, a read", `const f = require("fs");\nconst a = f;\nconst b = a;\nconst c = b;\nc.readFileSync(".profile");\n${CP}${RUN}`],
    ["a long chain from a name that is no module", `const f = require("fs");\nconst a = other;\nconst b = a;\nconst c = b;\nc.writeFileSync(".profile", "x");\n${CP}${RUN}`],
  ])("control: %s stays released", (_why, body) => {
    expect(held(body)).toBe(false);
  });
});

describe("an object default inside the Module destructure", () => {
  test.each([
    ["Module with an object default", `const { Module = {} } = require("module");\n${CP}Module.prototype._load = function () {};\n${RUN}`],
    ["Module renamed, with an object default", `const { Module: K = {} } = require("module");\n${CP}K.prototype._load = function () {};\n${RUN}`],
    ["an object default ahead of Module", `const { other = { a: 1 }, Module } = require("module");\n${CP}Module.prototype._load = function () {};\n${RUN}`],
    ["Module with an object default, from __importStar", `const { Module = {} } = __importStar(require("module"));\n${CP}Module.prototype._load = function () {};\n${RUN}`],
  ])("held: %s", (_why, body) => {
    expect(held(body)).toBe(true);
  });
  test.each([
    ["an object default on a name that is no Module", `const { Other = {} } = require("module");\nOther.prototype._load = function () {};\n${CP}${RUN}`],
    ["Module with an object default, no write", `const { Module = {} } = require("module");\nconst p = Module.prototype;\n${CP}${RUN}`],
  ])("control: %s stays released", (_why, body) => {
    expect(held(body)).toBe(false);
  });
});

describe("a chain of Module and default reads before the prototype", () => {
  test.each([
    ["default then Module, written", `var _module = _interopRequireDefault(require("module"));\n${CP}_module.default.Module.prototype._load = function () {};\n${RUN}`],
    ["Module then default, written", `const M = require("module");\n${CP}M.Module.default.prototype._load = function () {};\n${RUN}`],
    ["the prototype of a default-Module chain held by a name", `const m = __importDefault(require("module"));\nconst P = m.default.Module.prototype;\n${CP}P._load = function () {};\n${RUN}`],
    ["a name bound to a default-Module chain", `const m = __importDefault(require("module"));\nconst N = m.default.Module;\n${CP}N.prototype._load = function () {};\n${RUN}`],
  ])("held: %s", (_why, body) => {
    expect(held(body)).toBe(true);
  });
  test.each([
    ["a read of the prototype through the chain", `var _module = _interopRequireDefault(require("module"));\nconst p = _module.default.Module.prototype;\n${CP}${RUN}`],
    ["a write through a chain on a name that is no module", `const m = other;\n${CP}m.default.Module.prototype._load = function () {};\n${RUN}`],
  ])("control: %s stays released", (_why, body) => {
    expect(held(body)).toBe(false);
  });
});
