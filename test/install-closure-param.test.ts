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

const chain = (n: number, call: string): string => `function g0(n) { return require(n); }\n${Array.from({ length: n }, (_, i) => `function g${i + 1}(m${i}) { return g${i}(m${i}); }\n`).join("")}g${n}(${call});\n`;
// A diamond: every level calls the one below it twice, so the unmemoized read grows as 2^levels.
const diamond = (n: number, call: string): string => `function g0(n) { return require(n); }\n${Array.from({ length: n }, (_, i) => `function g${i + 1}(m${i}) { g${i}(m${i}); g${i}(m${i}); }\n`).join("")}g${n}(${call});\n`;

const HELD: [string, string][] = [
  // OUP-658: an object key far to the right of its line is still a key (a fixed look-back lost it).
  ["a named function under a key indented 44 spaces, called through the object", `const o = {\n${" ".repeat(44)}a: function g(n) { return require(n); } };\no.a(${D});\n`],
  ["a named function under a key after a comma and a line break, called through the object", `const o = { b: 1,\n${" ".repeat(44)}a: function g(n) { return require(n); } };\no.a(${D});\n`],
  // A value that names a parameter is read through that parameter's own calls.
  ["a parameter in an array receiver of a callback", `function f(p) { [p].forEach((n) => require(n)); }\nf(${D});\n`],
  ["a parameter as the value of Promise.resolve", `function f(p) { Promise.resolve(p).then((s) => require(s)); }\nf(${D});\n`],
  ["a template of a parameter in a promise (the nx shim) called with a decoded path", `function f(pluginName) { return Promise.resolve(\`\${pluginName}\`).then(s => require(s)); }\nf(${D});\n`],
  ["a parameter forwarded two wrappers into a callback receiver", `function f(p) { [p].forEach((n) => require(n)); }\nfunction g(q) { f(q); }\ng(${D});\n`],
  ["a parameter in the argument of Array.from", `function f(p) { Array.from(p).forEach((n) => require(n)); }\nf(${D});\n`],
  ["an array literal in the argument of Array.from", `Array.from([${D}]).forEach((n) => require(n));\n`],
  ["a wrapper chain 4,000 deep (held without a scanner fault)", chain(4000, D)],
  ["a wrapper chain 63 deep", chain(63, D)],
  ["a wrapper chain 64 deep", chain(64, D)],
  ["a wrapper chain 65 deep", chain(65, D)],
  // The depth cap is 64 names: a literal chain past it is held (over-hold), up to it is read to its end and released.
  ["a literal at the foot of a wrapper chain 64 deep (past the cap)", chain(64, '"./a.js"')],
  // The other words of the receiver element are read with the parameter taken for a literal; a word inside a quoted string is no name.
  ["a parameter plus a decoded path in a receiver element", `function f(p) { [p + ${D}].forEach((n) => require(n)); }\nf("./");\n`],
  ["a parameter in a template with a decoded path in a promise", `function f(p) { Promise.resolve(\`\${p}\${${D}}\`).then((s) => require(s)); }\nf("./");\n`],
  ["a parameter or a decoded path in a receiver element", `function f(p) { [p || ${D}].forEach((n) => require(n)); }\nf("./a.js");\n`],
  ["a callback parameter named like the end of the decoded string", `[${D}].forEach((js) => require(js));\n`],
  // A name bound by a value in scope is read by that value, not by an unrelated function's parameter of the same name.
  ["a const holding a decoded path beside a function parameter of the same name", `function u(p) { return p; }\nu("./a.js");\nconst p = ${D};\n[p].forEach((n) => require(n));\n`],
  // A name a loop or a destructuring binds has a value here (the plain load path's `bound` guard): it is read by that value, not by the same-named parameter of an unrelated function. Fails on: the `bound` guard of iterVal.
  ["a for-of variable over a decoded path beside a function parameter of the same name", `function u(p) { return p; }\nu("./a.js");\nfor (const p of [${D}]) { [p].forEach((n) => require(n)); }\n`],
  ["an object-destructured const beside a function parameter of the same name", `function u(p) { return p; }\nu("./a.js");\nconst { p } = process.env;\n[p].forEach((n) => require(n));\n`],
  ["an array-destructured const holding a decoded path beside a function parameter of the same name", `function u(p) { return p; }\nu("./a.js");\nconst [p] = [${D}];\n[p].forEach((n) => require(n));\n`],
  ["a var holding a decoded path beside a function parameter of the same name", `function u(p) { return p; }\nu("./a.js");\nvar p = ${D};\nPromise.resolve(p).then((s) => require(s));\n`],
  // A callback given to an array or promise method reads the values of the receiver.
  ["a forEach callback over an array holding a decoded path", `[${D}].forEach((n) => require(n));\n`],
  ["a map callback function over an array holding a decoded path", `[${D}].map(function (n) { return require(n); });\n`],
  ["a callback over an array with one decoded path among literals", `["./a.js", ${D}].forEach((n) => require(n));\n`],
  ["a single-name arrow callback over an array holding a decoded path", `[${D}].some(n => require(n));\n`],
  ["a reduce callback reading the element at its second place", `[${D}].reduce((acc, n) => require(n), 0);\n`],
  ...["filter", "every", "find", "flatMap"].map((m): [string, string] => [`a ${m} callback over an array holding a decoded path`, `[${D}].${m}((n) => require(n));\n`]),
  ["a then callback of Promise.resolve of a decoded path", `Promise.resolve(${D}).then((s) => require(s));\n`],
  ["a forEach callback over a Set of a decoded path", `new Set([${D}]).forEach((n) => require(n));\n`],
  // OUP-516: a wrapper that forwards its own parameter to the loader is read through its own calls (a value two calls away holds).
  ["a wrapper forwarding its parameter", `function g(n) { return require(n); }\nfunction h(m) { return g(m); }\nh(${D});\n`],
  ["an arrow wrapper forwarding its parameter", `const g = (n) => require(n);\nconst h = (m) => g(m);\nh(${D});\n`],
  ["two wrappers deep", `function g(n) { return require(n); }\nfunction h(m) { return g(m); }\nfunction k(q) { return h(q); }\nk(${D});\n`],
  ["a method wrapper forwarding its parameter", `function g(n) { return require(n); }\nconst o = { h(m) { g(m); } };\no.h(${D});\n`],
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
  ["a declaration after a line ending in a regex with a star", `const trim = opts.trim || /^\\s*/\nfunction g(n) { return require(n); }\ng("./a.js");\n`],
  ["a declaration after a second case label on a line", `switch(x){case 1:case 2:function g(n){ return require(n); }g("./a.js")}\n`],
  ["a declaration after a default label then a case label", `switch (x) { default: case 1:\n function g(n) { return require(n); } g("./a.js"); }\n`],
  ["a declaration after a line ending in a string beside an operator", `const sep = isWin ? '\\\\' : '/'\nfunction g(n) { return require(n); }\ng('./a.js')\n`],
  ["a declaration after a line ending in a string after an or", `const p = process.env.X || 'x'\nfunction g(n) { return require(n); }\ng('./a.js')\n`],
  ["a declaration after a line ending in a string after a strict comparison", `const w = process.platform === 'win32'\nfunction g(n) { return require(n); }\ng('./a.js')\n`],
  ["an async declaration after a line ending in a string beside an operator", `const sep = isWin ? '\\\\' : '/'\nasync function g(n) { return require(n); }\ng('./a.js')\n`],
  ["a declaration after a line ending in a regex beside an operator", `var r = f() ? /a/ : /b/\nfunction g(n) { return require(n); }\ng('./a.js')\n`],
  ["an exported immediately called function with a literal", `module.exports = (function (n) { return require(n); })("./a.js");\n`],
  ["a declaration after a postfix increment and a newline", `var i = 0; i++\nfunction g(n) { return require(n); }\ng("./a.js");\n`],
  ["a declaration in a case clause", `switch (x) { case 1: function g(n) { return require(n); } g("./a.js"); }\n`],
  // OUP-586: a named function expression held as an export must not hold a declaration or a callback called with a literal.
  ["an async function declaration called with a literal", `async function g(n) { return require(n); }\ng("./a.js");\n`],
  ["an exported async function declaration called with a literal", `var a = 1;\nexport async function g(n) { return import(n); }\ng("./a.js");\n`],
  ["a declaration after a newline following a call", `foo()\nfunction g(n) { return require(n); }\ng("./a.js");\n`],
  ["a declaration after a newline following an identifier", `var a = 1\nfunction g(n) { return require(n); }\ng("./a.js");\n`],
  ["a named callback given a literal", `["./a.js"].forEach(function g(n) { require(n); });\n`],
  ["a named callback passed to a wrapper called with a literal", `function load(p, cb) { cb(p); }\nload("./a.js", function done(n) { require(n); });\n`],
  ["a literal at the foot of a wrapper chain 63 deep", chain(63, '"./a.js"')],
  ["a parameter plus a literal in a receiver element, called with a literal", `function f(p) { [p + "x"].forEach((n) => require(n)); }\nf("./a.js");\n`],
  ["a word inside a quoted string that is a parameter's name is no name", `function f(p) { [p + "p"].forEach((n) => require(n)); }\nf("./a.js");\n`],
  ["a word inside a single-quoted string that is a parameter's name is no name", `function f(p) { [p + 'p'].forEach((n) => require(n)); }\nf("./a.js");\n`],
  ["a parameter in an array receiver of a callback, called with a literal", `function f(p) { [p].forEach((n) => require(n)); }\nf("./a.js");\n`],
  ["a parameter forwarded two wrappers into a callback receiver, called with a literal", `function f(p) { [p].forEach((n) => require(n)); }\nfunction g(q) { f(q); }\ng("./a.js");\n`],
  ["two wrappers calling each other, a literal at the outside call", `function g(n) { return require(n); }\nfunction h(m) { g(m); k(m); }\nfunction k(q) { h(q); }\nh("./a.js");\n`],
  ["a three-function cycle over a wrapper, a literal at the outside call", `function g(n) { return require(n); }\nfunction p(x) { g(x); q(x); }\nfunction q(y) { r(y); }\nfunction r(z) { p(z); }\nq("./a.js");\n`],
  ["a 22-level diamond of wrappers called with a literal (read once per name)", diamond(22, '"./a.js"')],
  ["a callback over an array of literals", `["./a.js", "./a.js"].forEach((n) => require(n));\n`],
  ["a then callback of Promise.resolve of a literal", `Promise.resolve("./a.js").then((s) => require(s));\n`],
  ["a reduce callback whose accumulator is loaded", `[${D}].reduce((acc, n) => require(acc), 0);\n`],
  ["a wrapper called with a literal", `function g(n) { return require(n); }\nfunction h(m) { return g(m); }\nh("./a.js");\n`],
  ["a chain of wrappers, a literal at the only outside call", `function g(n) { return require(n); }\nfunction h(m) { return g(m); }\nfunction k(q) { return h(q); }\nk("./a.js");\n`],
  ["a wrapper that is never called", `function g(n) { return require(n); }\nfunction h(m) { return g(m); }\n`],
  ["an exported helper with no call here", `exports.g = function (n) { return require(n); };\n`],
  ["a template of a parameter in a promise (the nx shim)", `function f(pluginName) { return Promise.resolve(\`\${pluginName}\`).then(s => require(s)); }\nf("x");\n`],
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
  ["a sibling calling a named function expression in the false branch of a conditional export", { "lib/m.js": `require(\"./x.js\").h(${D});\n`, "lib/x.js": `exports.h = x ? y : function g(n) { return require(n); };\n` }],
  ["a sibling calling an unnamed function expression in the false branch of a conditional export", { "lib/m.js": `require(\"./x.js\").h(${D});\n`, "lib/x.js": `exports.h = x ? y : function (n) { return require(n); };\n` }],
  ["a sibling calling an arrow in the false branch of a conditional export", { "lib/m.js": `require(\"./x.js\").h(${D});\n`, "lib/x.js": `exports.h = x ? y : (n) => require(n);\n` }],
  ["a sibling calling a named function expression in the last branch of a nested conditional export", { "lib/m.js": `require(\"./x.js\").h(${D});\n`, "lib/x.js": `exports.h = a ? b : c ? d : function g(n) { return require(n); };\n` }],
  ["a sibling calling a named function expression in the false branch of a conditional module.exports", { "lib/m.js": `require(\"./x.js\")(${D});\n`, "lib/x.js": `module.exports = x ? y : function g(n) { return require(n); };\n` }],
  ["a sibling calling an unnamed function expression in the false branch of a conditional module.exports", { "lib/m.js": `require(\"./x.js\")(${D});\n`, "lib/x.js": `module.exports = x ? y : function (n) { return require(n); };\n` }],
  ["an importer of a named function expression in the false branch of a conditional default export", { "lib/m.mjs": `import h from "./x.mjs";\nh(${D});\n`, "lib/x.mjs": `export default x ? y : function g(n) { return import(n); };\n` }],
  ["an importer of an unnamed function expression in the false branch of a conditional default export", { "lib/m.mjs": `import h from "./x.mjs";\nh(${D});\n`, "lib/x.mjs": `export default x ? y : function (n) { return import(n); };\n` }],
  ["an importer of an arrow in the false branch of a conditional default export", { "lib/m.mjs": `import h from "./x.mjs";\nh(${D});\n`, "lib/x.mjs": `export default x ? y : (n) => import(n);\n` }],
  ["a sibling calling a named function expression after a nested conditional's true branch", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `exports.h = x ? x ? a : y : function g(n) { return require(n); };\n` }],
  ["a sibling calling a named function expression after a line break following the question mark", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `exports.h = x ?\ny : function g(n) { return require(n); };\n` }],
  // OUP-658 read: the true-branch name of a conditional is no name of the function, but main held the function when that name is used elsewhere; still held.
  ["a sibling calling a named function in a multi-line conditional object value whose true branch is a declared name", { "lib/m.js": `require("./x.js").load(${D});\n`, "lib/x.js": `const fallback = 1;\nmodule.exports = { load: cond ?\n  fallback : function g(n) { return require(n); } };\n` }],
  ["a sibling calling a named function after a brace group in the true branch whose last name is declared", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `const y = 1;\nexports.h = x ? a ? {} : y : function g(n) { return require(n); };\n` }],
  ["a sibling calling a named function returned from a multi-line conditional in a case clause whose true branch is declared", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `const y = 1;\nfunction mk(t) { switch (t) { case 1: return c ?\n y : function g(n) { return require(n); }; } }\nexports.h = mk(1);\n` }],
  ["an importer of an ES module exported arrow", { "lib/m.mjs": `import { g } from "./x.mjs";\ng(${D});\n`, "lib/x.mjs": `export const g = (n) => import(n);\n` }],
  // OUP-586: a named function expression assigned to an export is reached through the export, not through its own name.
  ["a sibling calling a named function expression assigned to an export", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `exports.h = function g(n) { return require(n); };\n` }],
  ["a sibling calling an async named function expression assigned to an export", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `exports.h = async function g(n) { return require(n); };\n` }],
  ["a sibling requiring a named function expression assigned to module.exports", { "lib/m.js": `require("./x.js")(${D});\n`, "lib/x.js": `module.exports = function g(n) { return require(n); };\n` }],
  ["a sibling calling a named function expression assigned to a bracket export", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `exports["h"] = function g(n) { return require(n); };\n` }],
  ["a sibling calling a parenthesised named function expression assigned to an export", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `exports.h = (function g(n) { return require(n); });\n` }],
  ["an importer of a parenthesised named function expression as the default export", { "lib/m.mjs": `import x from "./x.mjs";\nx(${D});\n`, "lib/x.mjs": `export default (function inner(n) { return import(n); });\n` }],
  ["a sibling calling a named function expression in a doubly parenthesised export", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `exports.h = ((function g(n) { return require(n); }));\n` }],
  ["a sibling calling a named function expression in a conditional export", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `exports.h = 1 ? function g(n) { return require(n); } : null;\n` }],
  ["a sibling calling a named function expression after an or in an export", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `exports.h = exports.h || function g(n) { return require(n); };\n` }],
  ["a sibling calling a named function expression under a long bracket key", { "lib/m.js": `require("./x.js")["${"k".repeat(90)}"](${D});\n`, "lib/x.js": `exports["${"k".repeat(90)}"] = function g(n) { return require(n); };\n` }],
  ["an importer of a parenthesised export const named function expression", { "lib/m.mjs": `import { x } from "./x.mjs";\nx(${D});\n`, "lib/x.mjs": `export const x = (function inner(n) { return import(n); });\n` }],
  ["a sibling calling a named function expression after an or and a newline", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `exports.h = exports.h ||\n  function g(n) { return require(n); };\n` }],
  ["a sibling calling a named function expression after a conditional and a newline", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `exports.h = x ?\n  function g(n) { return require(n); } : null;\n` }],
  ["a sibling calling a named function expression after a comma and a newline", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `exports.h = (0,\n  function g(n) { return require(n); });\n` }],
  ["a sibling calling a named function expression after a paren and a newline", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `exports.h = ((\n  function g(n) { return require(n); }));\n` }],
  ["a sibling calling a named function expression on the line after an equals sign", { "lib/m.js": `require("./x.js")["${"k".repeat(90)}"](${D});\n`, "lib/x.js": `exports["${"k".repeat(90)}"] =\n  function g(n) { return require(n); };\n` }],
  ["an importer of an export const named function expression after an or and a newline", { "lib/m.mjs": `import { h } from "./x.mjs";\nh(${D});\n`, "lib/x.mjs": `export const h = y ||\n  function inner(n) { return import(n); };\n` }],
  ["a sibling calling a named function expression in the false branch of a conditional after an object", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `exports.h = x ? {a:1} : function g(n) { return require(n); };\n` }],
  ["a sibling calling a named function expression in the false branch of a conditional after a long test", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `exports.h = x ? ${"0+".repeat(120)}0 : function g(n) { return require(n); };\n` }],
  ["an importer of an export const named function expression in the false branch after an object", { "lib/m.mjs": `import { h } from "./x.mjs";\nh(${D});\n`, "lib/x.mjs": `export const h = x ? {} : function inner(n) { return import(n); };\n` }],
  ["an importer of an ES module export const holding a named function expression", { "lib/m.mjs": `import { x } from "./x.mjs";\nx(${D});\n`, "lib/x.mjs": `export const x = function inner(n) { return import(n); };\n` }],
];
for (const [label, extra] of CROSS_HELD) test(`${label} holds`, () => expect(heldSet(extra, Object.keys(extra).find((k) => /\/m\.(?:c?js|mjs)$/.test(k)))).toBe(true));
const CROSS_RELEASED: [string, Record<string, string>][] = [
  ["an exported loader no other file requires", { "lib/m.js": "require(\"./a.js\");\n", "lib/x.js": LOADER }],
  ["an exported anonymous loader no other file requires", { "lib/m.js": "require(\"./a.js\");\n", "lib/x.js": `exports.h = function (n) { return require(n); };\n` }],
  ["a named function expression assigned to an export no other file requires", { "lib/m.js": "require(\"./a.js\");\n", "lib/x.js": `exports.h = function g(n) { return require(n); };\n` }],
  ["an ES module export no other file imports", { "lib/m.js": "require(\"./a.js\");\n", "lib/x.js": `export function g(n) { return import(n); }\n` }],
  ["an exported loader beside a sibling that requires a file with a longer name", { "lib/m.js": "require(\"./xy.js\");\n", "lib/xy.js": "module.exports = 2;\n", "lib/x.js": LOADER }],
];
for (const [label, extra] of CROSS_RELEASED) test(`${label} is released`, () => expect(heldSet(extra, "lib/x.js")).toBe(false));
