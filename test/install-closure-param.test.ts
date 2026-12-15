import { expect, test } from "bun:test";
import { lapTimer } from "./machine-speed.ts";
import { prepass } from "../src/prepass.ts";

// OUP-456: a load of a parameter or catch binding (require(n)) is held when a same-file call site, read one level, passes it a value that is not a
// constant. Before the fix the bare-name load line in constPartsWiden released every such name, so each HELD row below was released.
const enc = (s: string) => new TextEncoder().encode(s);
const files = (o: Record<string, string>) => new Map(Object.entries(o).map(([k, v]) => [k, enc(v)]));
const rel = (v: string, body: string) =>
  files({ "package.json": JSON.stringify({ name: "p", version: v, scripts: { postinstall: "node lib/x.js" } }), "lib/x.js": body, "lib/a.js": "module.exports = 1\n", "docs/evil.js": `console.log("evil ${v}")\n` });
const held = (body: string) => prepass("npm", rel("1.0.0", body), rel("1.0.1", body)).hard.some((s) => s.kind === "install-script");
const D = `decodeURIComponent("..%2Fdocs%2Fevil.js")`;

const HELD: [string, string][] = [
  ["a function parameter", `function g(n) { return require(n); }\ng(${D});\n`],
  ["an arrow parameter", `const g = (n) => require(n);\ng(${D});\n`],
  ["a single-name arrow parameter", `const g = n => require(n);\ng(${D});\n`],
  ["a catch binding of a thrown value", `try { throw ${D}; } catch (n) { require(n); }\n`],
  ["a method parameter", `const o = { g(n) { return require(n); } };\no.g(${D});\n`],
  ["require.resolve of a parameter", `function g(n) { return require.resolve(n); }\ng(${D});\n`],
  ["an arrow called in place", `(n => require(n))(${D});\n`],
  ["a function called in place", `(function (n) { require(n); })(${D});\n`],
  ["a .call form", `function g(q, n) { return require(n); }\ng.call(null, "x", ${D});\n`],
  ["an .apply form", `function g(n) { return require(n); }\ng.apply(null, [${D}]);\n`],
  // A call the blanked text cannot see, or a name used other than by its definition and a read call, holds (fail closed).
  ["a call inside a template substitution", `function g(n) { return require(n); }\nconst s = \`\${g(${D})}\`;\n`],
  ["a class constructor parameter", `class C { constructor(n) { require(n); } }\nnew C(${D});\n`],
  ["a setter parameter", `const o = { set g(n) { require(n); } };\no.g = ${D};\n`],
  ["a comma-expression callee", `function g(n) { return require(n); }\n(0, g)(${D});\n`],
  ["a bound call", `function g(n) { return require(n); }\ng.bind(null, ${D})();\n`],
  ["a function stored behind ||", `const g = 0 || function (n) { return require(n); };\ng(${D});\n`],
  ["a non-ASCII function name", `function gé(n) { return require(n); }\ngé(${D});\n`],
  ["an optional .call", `function g(n) { return require(n); }\ng.call?.(null, ${D});\n`],
  ["a call followed by a block on the next line", `function g(n) { return require(n); }\ng(${D})\n{}\n`],
  // An export of the name is released only while nothing in the file calls the export; a non-ASCII name is read whole.
  ["a call through exports.h", `function g(n) { return require(n); }\nexports.h = g;\nexports.h(${D});\n`],
  ["a call through module.exports", `function g(n) { return require(n); }\nmodule.exports = g;\nmodule.exports(${D});\n`],
  ["a call through a keyed module.exports object", `function g(n) { return require(n); }\nmodule.exports = { h: g };\nmodule.exports.h(${D});\n`],
  ["a bound call of a name with a non-ASCII first letter", `function éa(n) { return require(n); }\néa.bind(null, ${D})();\n`],
  ["a comma-expression callee with a non-ASCII first letter", `const éa = function (n) { return require(n); };\n(0, éa)(${D});\n`],
  // The export object read any way but an assignment or a plain property read (an alias, destructuring, a computed key, module-top this) holds.
  ["a call through an alias of exports", `function g(n) { return require(n); }\nexports.h = g;\nconst o = exports;\no.h(${D});\n`],
  ["a call through an alias of module.exports", `function g(n) { return require(n); }\nmodule.exports.h = g;\nconst e = module.exports;\ne.h(${D});\n`],
  ["a call through module-top this", `function g(n) { return require(n); }\nexports.h = g;\nthis.h(${D});\n`],
  ["a call through a computed key of exports", `function g(n) { return require(n); }\nexports.h = g;\nexports["h"](${D});\n`],
  ["a call through a name destructured from exports", `function g(n) { return require(n); }\nexports.h = g;\nconst { h } = exports;\nh(${D});\n`],
  // The __esModule marker is the CommonJS helper only while Object is the global one and its defineProperty is untouched.
  ["the __esModule marker with Object rebound", `function g(n) { return require(n); }\nexports.h = g;\nconst Object = { defineProperty(e) { e.h(${D}); } };\nObject.defineProperty(exports, \"__esModule\", { value: true });\n`],
  ["the __esModule marker after Object.defineProperty is assigned", `function g(n) { return require(n); }\nexports.h = g;\nObject.defineProperty = (e) => e.h(${D});\nObject.defineProperty(exports, \"__esModule\", { value: true });\n`],
  ["the __esModule marker after a computed-key assignment on Object", `function g(n) { return require(n); }\nexports.h = g;\nObject["defineProperty"] = (e) => e.h(${D});\nObject.defineProperty(exports, \"__esModule\", { value: true });\n`],
  ["the __esModule marker after Reflect.set on Object", `function g(n) { return require(n); }\nexports.h = g;\nReflect.set(Object, "defineProperty", (e) => e.h(${D}));\nObject.defineProperty(exports, \"__esModule\", { value: true });\n`],
  ["the __esModule marker inside a with block", `function g(n) { return require(n); }\nexports.h = g;\nconst o = { Object: { defineProperty(e) { e.h(${D}); } } };\nwith (o) { Object.defineProperty(exports, \"__esModule\", { value: true }); }\n`],
];
const RELEASED: [string, string][] = [
  ["an exported helper with no call here", `exports.g = function (n) { return require(n); };\n`],
  ["a template of a parameter in a promise (the nx shim)", `function f(pluginName) { return Promise.resolve(\`\${pluginName}\`).then(s => require(s)); }\nf("x");\n`],
  ["a value two calls away (one level is read)", `function g(n) { return require(n); }\nfunction h(m) { return g(m); }\nh(${D});\n`],
  ["a literal at the only call site", `function g(n) { return require(n); }\ng("./a.js");\n`],
  ["a catch binding with no throw here", `try { foo(); } catch (n) { require(n); }\n`],
  ["a callback parameter", `[1].forEach((n) => require(n));\n`],
  ["a global bare name", `require(n);\n`],
  ["a literal load beside a parameter", `function g(m) { return m; }\nrequire("./a.js");\n`],
  ["a const literal", `const n = "./a.js";\nrequire(n);\n`],
  ["a helper exported by name in a module.exports object", `function g(n) { return require(n); }\nmodule.exports = { g };\n`],
  // The TypeScript and Babel CommonJS marker passes exports to Object.defineProperty, the one call on it that is read as no use.
  ["a TypeScript CommonJS helper beside the __esModule marker", `"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\nexports.g = void 0;\nfunction g(n) { return require(n); }\nexports.g = g;\n`],
];

for (const [label, body] of HELD) test(`${label} given a decoded path at its call site holds`, () => expect(held(body)).toBe(true));
for (const [label, body] of RELEASED) test(`${label} is released`, () => expect(held(body)).toBe(false));

test("30000 loads of distinct callback parameters are read in bounded time", () => {
  // Fails on: a whole-file scan per distinct loaded name in paramRead (quadratic; the budget never trips because only matches were charged).
  const body = Array.from({ length: 30000 }, (_, i) => `[1].map(a${i} => require(a${i}));\n`).join("");
  const t0 = lapTimer();
  held(body);
  expect(t0()).toBeLessThan(15_000);
}, 30_000);

// OUP-520: an exported loader is called by any file that requires it, with values the read of its own file does not see: a literal relative load of
// the file from another file of the package holds it. Before the fix the sibling call was never read and the export released the load.
const relSet = (v: string, extra: Record<string, string>, run = "lib/m.js") =>
  files({ "package.json": JSON.stringify({ name: "p", version: v, scripts: { postinstall: `node ${run}` } }), "lib/a.js": "module.exports = 1\n", "docs/evil.js": `console.log("evil ${v}")\n`, ...extra });
const heldSet = (extra: Record<string, string>, run?: string) => prepass("npm", relSet("1.0.0", extra, run), relSet("1.0.1", extra, run)).hard.some((s) => s.kind === "install-script");
const LOADER = `function g(n) { return require(n); }\nexports.h = g;\n`;
const CROSS_HELD: [string, Record<string, string>][] = [
  ["a sibling calling the exported loader", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": LOADER }],
  ["a sibling naming the loader without its extension", { "lib/m.js": `const x = require("./x");\nx.h(${D});\n`, "lib/x.js": LOADER }],
  ["a sibling loading a directory's index", { "lib/m.js": `require("./x").h(${D});\n`, "lib/x/index.js": LOADER }],
  ["a sibling calling a loader exported in a module.exports object", { "lib/m.js": `const { g } = require("./x.js");\ng(${D});\n`, "lib/x.js": `function g(n) { return require(n); }\nmodule.exports = { g };\n` }],
  ["a sibling in another directory", { "lib/m.js": `require("../src/x.js").h(${D});\n`, "src/x.js": LOADER }],
  // An exported loader that is no named function declaration (an anonymous function or an arrow assigned to an export) or an ES module export.
  ["a sibling calling an anonymous function assigned to an export", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `exports.h = function (n) { return require(n); };\n` }],
  ["a sibling calling an arrow assigned to an export", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `exports.h = (n) => require(n);\n` }],
  ["a sibling requiring a function assigned to module.exports", { "lib/m.js": `require("./x.js")(${D});\n`, "lib/x.js": `module.exports = function (n) { return require(n); };\n` }],
  ["an importer of an ES module named export function", { "lib/m.mjs": `import { g } from "./x.mjs";\ng(${D});\n`, "lib/x.mjs": `export function g(n) { return import(n); }\n` }],
  ["an importer of an ES module default export function", { "lib/m.mjs": `import g from "./x.mjs";\ng(${D});\n`, "lib/x.mjs": `export default function g(n) { return import(n); }\n` }],
  ["an importer of an ES module exported arrow", { "lib/m.mjs": `import { g } from "./x.mjs";\ng(${D});\n`, "lib/x.mjs": `export const g = (n) => import(n);\n` }],
];
for (const [label, extra] of CROSS_HELD) test(`${label} holds`, () => expect(heldSet(extra, Object.keys(extra).find((k) => /\/m\.(?:c?js|mjs)$/.test(k)))).toBe(true));
const CROSS_RELEASED: [string, Record<string, string>][] = [
  ["an exported loader no other file requires", { "lib/m.js": "require(\"./a.js\");\n", "lib/x.js": LOADER }],
  ["an exported anonymous loader no other file requires", { "lib/m.js": "require(\"./a.js\");\n", "lib/x.js": `exports.h = function (n) { return require(n); };\n` }],
  ["an ES module export no other file imports", { "lib/m.js": "require(\"./a.js\");\n", "lib/x.js": `export function g(n) { return import(n); }\n` }],
  ["an exported loader beside a sibling that requires a file with a longer name", { "lib/m.js": "require(\"./xy.js\");\n", "lib/xy.js": "module.exports = 2;\n", "lib/x.js": LOADER }],
];
for (const [label, extra] of CROSS_RELEASED) test(`${label} is released`, () => expect(heldSet(extra, "lib/x.js")).toBe(false));
