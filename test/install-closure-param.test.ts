import { expect, test } from "bun:test";
import { growthOn, HANG_GUARD_MS, linearLimit } from "./machine-speed.ts";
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
  ["a nested export object read through Object.values after an and", `module.exports = { o: x && { h: (n) => require(n) } };\nObject.values(module.exports.o)[0](${D});\n`],
  ["a nested export object read through Object.values off the export", `module.exports = { o: { h: (n) => require(n) } };\nObject.values(module.exports.o)[0](${D});\n`],
  ["a nested export object read through Object.values", `module.exports = { o: { h: (n) => require(n) } };\nconst { o } = module.exports;\nObject.values(o)[0](${D});\n`],
  ["a function given to Object.assign on exports, alone", `Object.assign(exports, { h: (n) => require(n) });\n`],
  // OUP-657: the result of Object.assign(exports, ...) is the export object itself; used, it leaks.
  ["a call through the result of Object.assign on exports", `function g(n) { return require(n); }\nexports.h = g;\nObject.assign(exports, {}).h(${D});\n`],
  ["a call through a const holding the result of Object.assign on exports", `function g(n) { return require(n); }\nexports.h = g;\nconst e = Object.assign(exports, {});\ne.h(${D});\n`],
  ["a call through a const bound to the result of Object.assign on the next line", `function g(n) { return require(n); }\nexports.h = g;\nconst e =\n  Object.assign(exports, {});\ne.h(${D});\n`],
  ["a call through the result of Object.assign after an or and a line break", `function g(n) { return require(n); }\nexports.h = g;\nconst e = 0 ||\n  Object.assign(exports, {});\ne.h(${D});\n`],
  ["a call through an arrow whose body is Object.assign on the next line", `function g(n) { return require(n); }\nexports.h = g;\nconst f = () =>\n  Object.assign(exports, {});\nf().h(${D});\n`],
  ["a call through the result of Object.assign passed on the next line", `function g(n) { return require(n); }\nexports.h = g;\nuse(\n  Object.assign(exports, {})\n);\nfunction use(e) { e.h(${D}); }\n`],
  ["a call through a member on the line after Object.assign on exports", `function g(n) { return require(n); }\nexports.h = g;\nObject.assign(exports, {})\n  .h(${D});\n`],
  ["a call through a member after a long gap after Object.assign on exports", `function g(n) { return require(n); }\nexports.h = g;\nObject.assign(exports, {})${" ".repeat(45)}.h(${D});\n`],
  ["a call through a function given the result of Object.assign on exports", `function g(n) { return require(n); }\nexports.h = g;\nuse(Object.assign(exports, {}));\nfunction use(e) { e.h(${D}); }\n`],
  // OUP-657 read: the name before a conditional's colon is no key; the function stays held as on main when the file reaches its own export through an alias.
  ["a call through an alias of module.exports whose key value is a conditional with an unnamed function", `const e = module.exports = { h: x ? y : function (n) { return require(n); } };\ne.h(${D});\n`],
  ["a call through an alias of module.exports whose key value is a conditional with a named function", `const e = module.exports = { h: x ? y : function g(n) { return require(n); } };\ne.h(${D});\n`],
  ["a call through an alias of module.exports whose key value is a conditional with an arrow", `const e = module.exports = { h: x ? y : (n) => require(n) };\ne.h(${D});\n`],
  ["a call through a var self alias of module.exports whose key value is a conditional", `var self = module.exports = { h: x ? y : function (n) { return require(n); } };\nself["h"](${D});\n`],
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
  // OUP-657: an object given to a call, a parameter default or an array element inside an exported literal is no export.
  ["a config object given to a call in an exported arrow", `module.exports = { run: () => go({ h: (n) => require(n) }) };\nfunction go(o) { o.h("./a.js"); }\n`],
  ["an object in a method's parameter default inside an export", `module.exports = { run(opts = { h: (n) => require(n) }) { opts.h("./a.js"); } };\n`],
  ["an object in an array element inside an export", `module.exports = { plugins: [new P({ h: (n) => require(n) })] };\nfunction P(o) { o.h("./a.js"); }\n`],
  ["many exported methods sharing a parameter name beside a load called with a literal", `function load(name) { return require(name); }\nload("./a.js");\nmodule.exports = {\n${Array.from({ length: 150 }, (_, i) => `m${i}(name) { return name + ${i}; },`).join("\n")}\n};\n`],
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

// OUP-587: the loader handed over as the callback itself, a receiver bound to a name, and a receiver another call builds read the receiver as an inline callback
// over it does: each row holds with a decoded path in place of V and is released with a literal there.
const RECEIVER: [string, string][] = [
  ["require given as a map callback", `[V].map(require);\n`],
  ["require given as a forEach callback", `[V].forEach(require);\n`],
  ["require given as a then callback", `Promise.resolve(V).then(require);\n`],
  ["require given as a then callback beside a rejection handler", `Promise.resolve(V).then(require, () => 0);\n`],
  ["an array bound to a const", `const a = [V];\na.forEach((n) => require(n));\n`],
  ["an array assigned to a let", `let a;\na = [V];\na.forEach((n) => require(n));\n`],
  ["a promise bound to a const and given require", `const p = Promise.resolve(V);\np.then(require);\n`],
  ["an array a parameter receives", `function f(a) { a.forEach((n) => require(n)); }\nf([V]);\n`],
  ["Object.keys of a computed key", `Object.keys({ [V]: 1 }).forEach((n) => require(n));\n`],
  ["Object.values of an object", `Object.values({ a: V }).forEach((n) => require(n));\n`],
  ["Object.values of an object bound to a const", `const o = { a: V };\nObject.values(o).map(require);\n`],
  ["an alias of require given as a callback", `const r = require;\n[V].map(r);\n`],
  ["a name bound to a name bound to an array", `const a = [V];\nconst b = a;\nb.forEach(require);\n`],
  ["Object.values of an object whose quoted key holds a colon and a paren", `Object.values({ "a:(b": V }).forEach(require);\n`],
  ["Promise.all of an array", `Promise.all([V]).then(require);\n`],
];
for (const [label, body] of RECEIVER) {
  test(`${label} over a decoded path holds`, () => expect(held(body.replaceAll("V", D))).toBe(true));
  test(`${label} over a literal is released`, () => expect(held(body.replaceAll("V", '"./a.js"'))).toBe(false));
}

// Shapes the receiver read must not lose (each held on the base for a decoded path, or a dynamic load the read reaches).
const RECEIVER_MORE: [string, string][] = [
  ["a promise after an unbraced if", `if (true) Promise.resolve(V).then((n) => require(n));\n`],
  ["Array.from after an unbraced if", `if (true) Array.from([V]).forEach((n) => require(n));\n`],
  ["a name called async in Promise.resolve", `const async = V;\nPromise.resolve(async).then((n) => require(n));\n`],
  ["a name called async as an object value", `const async = V;\nObject.values({ a: async }).map(require);\n`],
  ["require in parentheses as the callback", `[V].map((require));\n`],
  ["a parenthesized array receiver", `([V]).map(require);\n`],
  ["a parenthesized bound array receiver", `const a = [V];\n(a).forEach((n) => require(n));\n`],
  ["a name bound to a parenthesized array", `const a = ([V]);\na.forEach((n) => require(n));\n`],
  ["a generator method's computed key", `Object.keys({ *[V]() {} }).map(require);\n`],
  ["require given to reduce with no initial value", `[V, 1].reduce(require);\n`],
  ["a reduce callback's accumulator with no initial value", `[V].reduce((acc, n) => require(acc));\n`],
  ["require after a run of blanks as the callback", `[V].map(require${" ".repeat(40)});\n`],
  ["a method name after a run of blanks", `[V].${" ".repeat(40)}map(require);\n`],
  // Fails on: whitespace read as chars at or below an ASCII blank (U+00A0 and U+2028 are blanks too).
  ["a nonbreaking space after the dot", `[V].\u00a0map((n) => require(n));\n`],
  ["a nonbreaking space before require", `[V].map(\u00a0require);\n`],
  ["a line separator before the method", `[V]\u2028.map(require);\n`],
  // Round 4. Fails on: the key-value split crossing a blanked literal (a template or string value read as empty, or from its middle).
  ["a template value in Object.values", "Object.values({ a: `${V}` }).map(require);\n"],
  // Fails on: function\b taking `function$` (a name) for the keyword.
  ["a name function$", `const function$ = V;\nPromise.resolve(function$).then((n) => require(n));\n`],
  // Fails on: the lead of a computed key needing a blank between async and *.
  ["Object.keys of a computed async generator key", `Object.keys({ async*[V]() {} }).forEach((n) => require(n));\n`],
];
for (const [label, body] of RECEIVER_MORE) {
  test(`${label} over a decoded path holds`, () => expect(held(body.replaceAll("V", D))).toBe(true));
  test(`${label} over a literal is released`, () => expect(held(body.replaceAll("V", '"./a.js"'))).toBe(false));
}
// Held for a decoded path; a literal is not read for these (held either way).
const RECEIVER_HELD: [string, string][] = [
  ["a spread of a conditional", `[...(true ? [${D}] : [])].map((n) => require(n));\n`],
  ["a spread of Array.from with a mapper", `[...Array.from([1], () => ${D})].map((n) => require(n));\n`],
  ["an array pushed to", `const a = [];\na.push(${D});\na.forEach((n) => require(n));\n`],
  ["an array written by index", `const a = [];\na[0] = ${D};\na.forEach((n) => require(n));\n`],
  ["a getter Object.values reads", `Object.values({ get a() { return ${D}; } }).map(require);\n`],
  // Fails on: the getter check reading the blanked key (a quoted getter name).
  // Round 5. Fails on: the alias lookahead crossing a close paren (`(r = require).resolve(...)` taken for a member of require).
  ["an alias assigned inside parentheses", `let r;\n(r = require).resolve("./a.js");\n[${D}].map((n) => r(n));\n`],
  // Fails on: the then check reading the blanked key (a quoted or computed then) or skipping a shorthand then.
  ["a quoted then method", `Promise.resolve({ "then"(r) { r(${D}); } }).then((n) => require(n));\n`],
  ["a computed then method", `Promise.resolve({ ["then"](r) { r(${D}); } }).then((n) => require(n));\n`],
  ["a shorthand then", `function then(r) { r(${D}); }\nPromise.resolve({ then }).then((n) => require(n));\n`],
  // Fails on: the getter check wanting a blank before a quoted name.
  ["a quoted getter with no blank", `Array.from({ get"0"() { return ${D}; }, length: 1 }).map((n) => require(n));\n`],
  // Fails on: a receiver name whose property is assigned later read by its init alone.
  ["a then assigned after the init", `const a = {};\na.then = (r) => r(${D});\nPromise.resolve(a).then((n) => require(n));\n`],
  ["a property assigned after the init", `const a = {};\na.p = ${D};\nObject.values(a).map((n) => require(n));\n`],
  ["another call given the value", `list(${D}).forEach((n) => require(n));\n`],
  ["a spread of a named array", `const a = [${D}];\n[...a].forEach(require);\n`],
  ["a spread of a parenthesized array", `[...([${D}])].map((n) => require(n));\n`],
  ["a template object value in Array.from", "Array.from({ 0: `${${D}}`, length: 1 }).map((n) => require(n));\n"],
  // Round 7. Fails on: a parenthesized require alias made a file-wide loader name (the run check of a shadowing parameter is skipped).
  ["a run through a parameter that shadows a parenthesized alias", `const spawn = (require);\nfunction f(spawn) {\n  spawn("./a.js", ${D});\n}\nf((_, a) => require(a));\n`],
  // Fails on: the new read filling the base read's caches (a cached answer is taken without the depth limit the base read would meet).
  ["a load past the constant depth after the same name was read by the callback read", `const a = "./a.js";\n[a].map(require);\nrequire(((((((((a)))))))));\n`],
  ["a wrapper chain 64 deep whose middle parameter the callback read reads first", Array.from({ length: 64 }, (_, j) => `function g${j + 1}(m${j}) {${j === 32 ? " [m32].map(require);" : ""} g${j}(m${j}); }\n`).join("") + `function g0(n) { require(n); }\ng64("./a.js");\n`],
  ["a load past the constant depth after a callback parameter's read of the same name", `const a = "./a.js";\nconst b = [a];\nb.forEach((n) => require(n));\nrequire(((((((((a)))))))));\n`],
  // Fails on: a mapper passed by name to Array.from released (only a function written in place was held).
  ["Array.from with a named mapper", `function f() { return ${D}; }\nArray.from([1], f).map(require);\n`],
  // Fails on: a then method released in an object read through a named promise (Promise.resolve calls it).
  ["a thenable through a named promise", `const p = Promise.resolve({ then(r) { r(${D}); } });\np.then(require);\n`],
  // Round 6: the read fails closed. The base read of these callbacks is kept as a floor (what it held stays held), an object part holds unless it is
  // one of the named shapes, and a call builds a receiver only for the named callees. Fails on: a then given by name or through a parenthesized name.
  ["a named function as then", `function run(r) { r(${D}); }\nPromise.resolve({ then: run }).then((n) => require(n));\n`],
  ["a then assigned through a parenthesized name", `const a = {};\n(a).then = (r) => r(${D});\nPromise.resolve(a).then((n) => require(n));\n`],
  // Fails on: a call whose callee is not one of the named list read by its arguments (its result comes from its body).
  ["a call whose result comes from its body", `function list() { return [${D}]; }\nlist().forEach((n) => require(n));\n`],
  ["Array.from with a mapper", `Array.from([1], () => ${D}).forEach((n) => require(n));\n`],
  ["a Promise built by its executor", `new Promise((r) => r(${D})).then(require);\n`],
  // Fails on: an object value that is a call to a name async, or a function expression with more after it, taken for a function value.
  ["an object value that calls a function named async", `const async = (s) => s;\nObject.values({ a: async(${D}) }).map(require);\n`],
  ["an object value of a function and-ed with the value", `Object.values({ a: function () {} && ${D} }).map(require);\n`],
  // Fails on: a part the object read does not parse to its end released (the text need not be valid: the default is to hold).
  ["an object part not parsed to its end", `Object.values({ a b: 1 }).map(require);\n`],
  // Fails on: a name that is a parameter read by an outer init of the same name.
  ["a parameter receiver named like an outer init", `var a = [];\nfunction f(a) { a.forEach((n) => require(n)); }\nf([${D}]);\n`],
  // Fails on: a function value at the head of a longer expression taken for the whole argument. A literal is held too (as on main).
  ["a function value and-ed with the value", `Promise.resolve(function () {} && ${D}).then((n) => require(n));\n`],
  // Fails on: an outer init of the same name read instead of the parameter.
  ["a parameter named like an outer init", `var a = [];\nfunction f(a) { Array.from(a).map((n) => require(n)); }\nf([${D}]);\n`],
  ["a parameter named like an outer string", `var a = "";\nfunction f(a) { Promise.resolve(a).then((n) => require(n)); }\nf(${D});\n`],
  // Fails on: the known inits trusted for a name whose value ran past the scan cap.
  ["an assignment past the scan cap", `let a = [];\na = [${" ".repeat(2000)}${D}];\nArray.from(a).map((n) => require(n));\n`],
  // Fails on: a then method skipped (Promise.resolve calls a thenable's then).
  ["a thenable in Promise.resolve", `Promise.resolve({ then(r) { r(${D}); } }).then((n) => require(n));\n`],
  // Fails on: FNV taking `async(` for a function value (a call to a function named async). A literal is held too: a call's result is not read.
  ["a call to a function named async in Promise.resolve", `const async = (s) => s;\nPromise.resolve(async(${D})).then((n) => require(n));\n`],
  ["a quoted getter Object.values reads", `Object.values({ get "p"() { return ${D}; } }).map(require);\n`],
  ["an array whose close is past the look-back", `[${D}${" ".repeat(2000)}].map(require);\n`],
  ["Promise.resolve whose close is past the look-back", `Promise.resolve(${D}${" ".repeat(2000)}).then(require);\n`],
];
for (const [label, body] of RECEIVER_HELD) test(`${label} holds`, () => expect(held(body)).toBe(true));
test("a sum of literals in an object value is released", () => {
  // Fails on: the key-value split leaving `+ "a.js"` (the first string read as blanks).
  expect(held(`Object.values({ a: "./" + "a.js" }).map((n) => require(n));\n`)).toBe(false);
});
test("an array given a length is released", () => {
  expect(held(`const a = ["./a.js"];\na.length = 1;\na.map(require);\n`)).toBe(false);
});
test("Object.values of a nested literal object is released", () => {
  // Fails on: a nested object value read as a load reads it (an object literal holds there) and not by its parts.
  expect(held(`Object.values({ a: { b: "./a.js" } }).map(require);\n`)).toBe(false);
});
test("Object.keys of literal keys reads no values", () => {
  // Fails on: Object.keys reading the values of its object (only the keys reach the callback).
  expect(held(`Object.keys({ "./a.js": -1 }).map(require);\nObject.keys({ "./a.js": 123n, b: ${D} }).map(require);\n`)).toBe(false);
});
test("Object.keys of literal keys whose values are objects is released", () => {
  expect(held(`Object.keys({ "./a.js": {} }).map(require);\nObject.keys({ "./a.js": { k: 1 } }).map(require);\n`)).toBe(false);
});
test("spreads nested 240 deep in each of 64 names are read without a scanner fault", () => {
  // Fails on: recvHeld recursing once per spread with no depth bound (the 64-name cap counts names only).
  const body = (v: string) => Array.from({ length: 64 }, (_, i) => `const a${i} = ${"[...".repeat(240)}${i ? `a${i - 1}` : `[${v}]`}${"]".repeat(240)};\n`).join("") + "a63.map(require);\n";
  expect(held(body(D))).toBe(true);
}, 30_000);
test("a receiver bound through 20000 names holds without a scanner fault", () => {
  const body = `const a0 = [${D}];\n${Array.from({ length: 20000 }, (_, i) => `const a${i + 1} = a${i};\n`).join("")}a20000.forEach(require);\n`;
  expect(held(body)).toBe(true);
}, 30_000);

test("a receiver bound through 4000 names holds without a scanner fault", () => {
  const body = `const a0 = [${D}];\n${Array.from({ length: 4000 }, (_, i) => `const a${i + 1} = a${i};\n`).join("")}a4000.forEach(require);\n`;
  expect(held(body)).toBe(true);
});
test("names bound to each other in a ring are read once", () => {
  expect(held(`var a = b;\nvar b = a;\na.forEach(require);\n`)).toBe(false);
});
test("require.resolve given as a callback loads nothing", () => {
  expect(held(`[${D}].map(require.resolve);\n`)).toBe(false);
});

// Judged by growth, not by a fixed time: a busy host takes several times as long for the same work.
test("loads of distinct callback parameters are read in time linear in their number", () => {
  // Fails on: a whole-file scan per distinct loaded name in paramRead (quadratic; the budget never trips because only matches were charged).
  const body = (n: number) => Array.from({ length: n }, (_, i) => `[1].map(a${i} => require(a${i}));\n`).join("");
  const [small, large] = [body(1000), body(4000)];
  // Both are read to the end and released: a read that gave up early would be cheap whatever the scan costs.
  expect([held(small), held(large)]).toEqual([false, false]);
  expect(growthOn(held, small, large, { confirm: linearLimit(4) })).toBeLessThan(linearLimit(4));
}, HANG_GUARD_MS);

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
  // OUP-657: a function stored under a key of an exported object literal.
  ["a sibling calling a named function expression in a module.exports object", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `module.exports = { h: function g(n) { return require(n); } };\n` }],
  ["a sibling calling an unnamed function expression in a module.exports object", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `module.exports = { h: function (n) { return require(n); } };\n` }],
  ["a sibling calling an arrow in a module.exports object", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `module.exports = { h: (n) => require(n) };\n` }],
  ["a sibling calling a nested key after an or in a module.exports object", { "lib/m.js": `require("./x.js").o.h(${D});\n`, "lib/x.js": `module.exports = { o: x || { h: (n) => require(n) } };\n` }],
  ["a sibling calling a method in a module.exports object", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `module.exports = { h(n) { return require(n); } };\n` }],
  ["a sibling calling a named function expression given to Object.assign on exports", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `Object.assign(exports, { h: function g(n) { return require(n); } });\n` }],
  ["a sibling calling an unnamed function expression given to Object.assign on exports", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `Object.assign(exports, { h: function (n) { return require(n); } });\n` }],
  ["a sibling calling an arrow given to Object.assign on exports", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `Object.assign(exports, { h: (n) => require(n) });\n` }],
  ["a sibling calling a named function expression given to Object.assign on module.exports", { "lib/m.js": `require("./x.js").h(${D});\n`, "lib/x.js": `Object.assign(module.exports, { h: function g(n) { return require(n); } });\n` }],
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
  ["a local object inside an exported method, called with a literal, beside a sibling that requires the file", { "lib/m.js": "require(\"./x.js\").run();\n", "lib/x.js": `module.exports = { run() { const o = { j: (n) => require(n) }; o.j("./a.js"); } };\n` }],
  ["a local object inside an exported function property, called with a literal, beside a sibling that requires the file", { "lib/m.js": "require(\"./x.js\").run();\n", "lib/x.js": `module.exports = { run: function () { const o = { j: function (n) { return require(n); } }; o.j("./a.js"); } };\n` }],
  ["a local object inside an exported arrow body, called with a literal, beside a sibling that requires the file", { "lib/m.js": "require(\"./x.js\").run();\n", "lib/x.js": `module.exports = { run: () => { const o = { h: (n) => require(n) }; o.h("./a.js"); } };\n` }],
  ["a local object inside an exported class static block, called with a literal, beside a sibling that requires the file", { "lib/m.js": "require(\"./x.js\").C;\n", "lib/x.js": `module.exports = { C: class { static { const o = { h: (n) => require(n) }; o.h("./a.js"); } } };\n` }],
  ["a function in a module.exports object no other file requires", { "lib/m.js": "require(\"./a.js\");\n", "lib/x.js": `module.exports = { h: function g(n) { return require(n); } };\n` }],
  ["an ES module export no other file imports", { "lib/m.js": "require(\"./a.js\");\n", "lib/x.js": `export function g(n) { return import(n); }\n` }],
  ["an exported loader beside a sibling that requires a file with a longer name", { "lib/m.js": "require(\"./xy.js\");\n", "lib/xy.js": "module.exports = 2;\n", "lib/x.js": LOADER }],
];
for (const [label, extra] of CROSS_RELEASED) test(`${label} is released`, () => expect(heldSet(extra, "lib/x.js")).toBe(false));
