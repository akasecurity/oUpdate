import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";

// A write to a loader surface beside a start holds the package files (see install-closure-write-spawn.test.ts). These are the spellings of the file-system binding
// and of the module builtin that the scan read as no binding, so the write was never seen and the files were released. The controls show the same spellings with
// no write (or no start) stay released.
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

describe("a binding or receiver the scan did not follow still holds a write beside a start", () => {
  test.each([
    // Fails on: LOAD's receiver group in writesLoaderSurfaceAndStarts (only `module.` was read before `require(`), so the name is bound to no file-system module.
    ["fs through require.main.require", `const fs = require.main.require("fs");\n${CP}fs.writeFileSync(".profile", "x");\n${RUN}`],
    ["fs through module.parent.require", `const fs = module.parent.require("fs");\n${CP}fs.writeFileSync(".profile", "x");\n${RUN}`],
    // Fails on: the WRAPPED alternative: `fs_1 = __importStar(require("fs"))` is a call, not a load, to the binding read.
    ["fs wrapped by __importStar", `const fs_1 = __importStar(require("fs"));\n${CP}fs_1.writeFileSync(".profile", "x");\n${RUN}`],
    ["fs wrapped by __toESM with a flag", `const fs = __toESM(require("fs"), 1);\n${CP}fs.writeFileSync(".profile", "x");\n${RUN}`],
    // Fails on: the alias pass in moduleReceiver: N is bound to M, and only M was known as the module builtin.
    ["a prototype write through an alias of the module builtin", `const M = require("module");\nconst N = M;\nN.prototype._load = function () {};\n${CP}${RUN}`],
    // Fails on: LOAD_RECEIVER, whose dots are plain (`\s*\.\s*`): `?.` is no receiver dot, so the load is no load and the name is bound to no file-system module.
    ["fs through require.main?.require", `const fs = require.main?.require("fs");\n${CP}fs.writeFileSync(".profile", "x");\n${RUN}`],
    ["fs through module.parent?.require", `const fs = module.parent?.require("fs");\n${CP}fs.writeFileSync(".profile", "x");\n${RUN}`],
    ["fs through module?.require", `const fs = module?.require("fs");\n${CP}fs.writeFileSync(".profile", "x");\n${RUN}`],
    // Fails on: the same constant in MOD (the module builtin read through the receiver).
    ["a prototype write through a module builtin loaded by require.main?.require", `const M = require.main?.require("module");\nM.prototype.require = function () {};\n${CP}${RUN}`],
    ["a prototype write through a module builtin loaded by require.main.require", `const M = require.main.require("module");\nM.prototype.require = function () {};\n${CP}${RUN}`],
  ])("%s", (_why, body) => {
    expect(held(body)).toBe(true);
  });
  test.each([
    ["require.main.require of fs, a read, a start", `const fs = require.main.require("fs");\n${CP}fs.readFileSync("a");\n${RUN}`],
    ["require.main?.require of fs, a read, a start", `const fs = require.main?.require("fs");\n${CP}fs.readFileSync("a");\n${RUN}`],
    ["require.main?.require of fs, a write of no loader surface", `const fs = require.main?.require("fs");\n${CP}fs.writeFileSync("out.txt", "x");\n${RUN}`],
    ["a wrapped fs, a write of no loader surface", `const fs_1 = __importStar(require("fs"));\n${CP}fs_1.writeFileSync("out.txt", "x");\n${RUN}`],
    ["an alias of the module builtin read for its prototype", `const M = require("module");\nconst N = M;\nconst p = N.prototype;\n${CP}${RUN}`],
    ["a write through a name that is no alias", `const M = require("module");\nconst N = other;\nN.prototype._load = 1;\n${CP}${RUN}`],
  ])("control: %s stays released", (_why, body) => {
    expect(held(body)).toBe(false);
  });
});
