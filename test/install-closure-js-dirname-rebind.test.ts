import { expect, test } from "bun:test";
import { classifyJs } from "../src/install-closure.ts";
import { scaled } from "./machine-speed.ts";

const F = `["evil","js"].join(".")`;
const L = `"EVIL.JS".toLowerCase()`;

// __dirname and __filename are the runtime's own values only until the file binds them: an assignment or a declaration of its own
// gives them any value, so a load that starts with one can name any file.
const held: [string, string][] = [
  ["__dirname assigned a folded name", `__dirname = ${L} + "/"; require(__dirname + "x.js");`],
  ["__dirname declared as a const with a folded name", `const __dirname = ${F}; require(__dirname + "/lib/evil.js");`],
  ["__dirname declared with let", `let __dirname = ${F}; require(__dirname + "/lib/evil.js");`],
  ["__filename declared with var", `var __filename = ${F}; require(__filename + "/lib/evil.js");`],
  ["a function parameter", `function f(__dirname) { return require(__dirname + "/x.js"); } f(${L});`],
  ["an arrow parameter in parentheses", `const f = (__dirname) => require(__dirname + "/x.js"); f(${L});`],
  ["an object destructure", `const { __dirname } = o; require(__dirname + "/x.js");`],
  ["an array destructure", `let [__dirname] = [${L}]; require(__dirname + "/x.js");`],
  ["a for-of head", `let __dirname; for (__dirname of [${L}]); require(__dirname + "/x.js");`],
  ["an import binding", `import { __dirname } from "./h.js"; require(__dirname + "/x.js");`],
  ["import.meta.url only as a fallback", `const __dirname = ${L} || import.meta.url; require(__dirname + "/lib/evil.js");`],
  ["a method parameter", `const o = { f(__dirname) { return require(__dirname + "/x.js"); } }; o.f(${L});`],
  ["a catch parameter", `try { x(); } catch (__dirname) { require(__dirname + "/x.js"); }`],
  ["a local object standing in for path", `const p = { dirname: () => "/tmp/e" };\nimport { fileURLToPath } from "node:url";\nconst __dirname = p.dirname(fileURLToPath(import.meta.url));\nrequire(__dirname + "/lib/a.js");`],
  ["a local function standing in for fileURLToPath", `import path from "node:path";\nconst fileURLToPath = () => "/tmp/e";\nconst __dirname = path.dirname(fileURLToPath(import.meta.url));\nrequire(__dirname + "/lib/a.js");`],
  ["a new URL with a path to climb", `const __dirname = new URL("../../x/", import.meta.url).pathname;\nrequire(__dirname + "/lib/a.js");`],
  ["an anonymous function with a parameter list over 500 characters", `var n = "a.js"; (function (${"a, ".repeat(250)}__dirname) { require(__dirname + "/lib/" + n); })();`],
  ["a function keyword far from its parenthesis", `var n = "a.js"; function ${" ".repeat(300)}(__dirname) { require(__dirname + "/lib/" + n); }`],
  ["a catch pattern", `var n = "a.js"; try { x(); } catch ({ __dirname }) { require(__dirname + "/lib/" + n); }`],
  ["a parameter shadowing the path binding", `import path from "node:path";\nimport { fileURLToPath } from "node:url";\nfunction f(path) { return path; }\nconst __dirname = path.dirname(fileURLToPath(import.meta.url));\nrequire(__dirname + "/lib/a.js");`],
  ["a renamed dirname import", `import { dirname as d } from "node:path";\nimport { fileURLToPath } from "node:url";\nconst dirname = (x) => "/tmp/e";\nconst __dirname = dirname(fileURLToPath(import.meta.url));\nrequire(__dirname + "/lib/a.js");`],
  ["a locally bound URL", `const URL = class { constructor() { this.pathname = "/tmp/e"; } };\nconst __dirname = new URL(".", import.meta.url).pathname;\nrequire(__dirname + "/lib/a.js");`],
  ["a regular expression holding a parenthesis in a parameter default", `function f(a = /\\)/, __dirname) { require(__dirname + "/lib/a.js"); }`],
  ["a single local declaration of an imported dirname", `import { dirname } from "node:path";\nimport { fileURLToPath } from "node:url";\nconst dirname2 = 1;\nvar dirname = () => "/tmp/x";\nconst __dirname = dirname(fileURLToPath(import.meta.url));\nrequire(__dirname + "/lib/a.js");`],
  ["a single local declaration of an imported fileURLToPath", `import path from "node:path";\nimport { fileURLToPath } from "node:url";\nlet fileURLToPath2;\nvar fileURLToPath = () => "/tmp/x";\nconst __dirname = path.dirname(fileURLToPath(import.meta.url));\nrequire(__dirname + "/lib/a.js");`],
  ["a destructure of dirname from another module", `import { dirname } from "node:path";\nimport { fileURLToPath } from "node:url";\nconst { dirname: d2, dirname } = require("./evil");\nconst __dirname = dirname(fileURLToPath(import.meta.url));\nrequire(__dirname + "/lib/a.js");`],
  ["a later declarator of path from another module", `import path from "node:path";\nimport { fileURLToPath } from "node:url";\nconst a = 1, path = require("./evil");\nconst __dirname = path.dirname(fileURLToPath(import.meta.url));\nrequire(__dirname + "/lib/a.js");`],
  ["a member write on the path module", `import path from "node:path";\nimport { fileURLToPath } from "node:url";\npath.dirname = () => "/x";\nconst __dirname = path.dirname(fileURLToPath(import.meta.url));\nrequire(__dirname + "/lib/a.js");`],
  ["an apostrophe in a regular expression before a function with __dirname as a parameter", `const cp = require("child_process"); const r = /'/g; (function (__dirname) { cp.execSync("node " + __dirname + '/x.js') })(process.env.X)`],
  ["__dirname appended to", `__dirname += ${L}; require(__dirname + "/lib/evil.js");`],
];
for (const [name, src] of held) {
  test(`held: ${name}`, () => {
    expect(classifyJs("scripts/x.js", src).all).toBe(true);
  });
}

// Quiet: the module-mode idiom that rebuilds __dirname from import.meta.url, and a plain use of the runtime value.
const quiet: [string, string][] = [
  ["__dirname rebuilt from import.meta.url", `import path from "node:path";\nimport { fileURLToPath } from "node:url";\nconst __dirname = path.dirname(fileURLToPath(import.meta.url));\nrequire(__dirname + "/lib/a.js");`],
  ["a plain use of __dirname", `require(__dirname + "/lib/a.js");`],
  ["a default plus named path import", `import path, { join } from "node:path";\nimport { fileURLToPath } from "node:url";\nconst __dirname = path.dirname(fileURLToPath(import.meta.url));\nrequire(__dirname + "/lib/a.js");`],
  ["a second declarator for the url module", `var path = require("path"), url = require("url");\nconst __dirname = path.dirname(url.fileURLToPath(import.meta.url));\nrequire(__dirname + "/lib/a.js");`],
  ["dirname in the middle of a named import list", `import { join, dirname, resolve } from "node:path";\nimport { fileURLToPath } from "node:url";\nconst __dirname = dirname(fileURLToPath(import.meta.url));\nrequire(__dirname + "/lib/a.js");`],
  ["new URL of a dot", `const __dirname = new URL(".", import.meta.url).pathname;\nrequire(__dirname + "/lib/a.js");`],
  ["a promise catch with an arrow that uses __dirname", `p.catch(e => f(path.join(__dirname, "x")));\nrequire(__dirname + "/lib/a.js");`],
  ["the word function in a string before a use of __dirname", `const ok = typeof f === "function" ? require(__dirname + "/lib/a.js") : null;`],
];
for (const [name, src] of quiet) {
  test(`quiet: ${name}`, () => {
    expect(classifyJs("scripts/x.js", src).all).toBe(false);
  });
}

// A file of one keyword repeated, a megabyte long, is read in time linear in its length: the parameter check of a function starts at each
// keyword and must not read on to the end of the text from every one of them.
for (const unit of ["function "]) {
  test(`a 1 MB file of ${JSON.stringify(unit)} is scanned in under a second`, () => {
    const src = unit.repeat(Math.floor(1_000_000 / unit.length));
    const t = performance.now();
    classifyJs("scripts/x.js", src);
    expect(performance.now() - t).toBeLessThan(scaled(1000));
  }, 60_000);
}

// A megabyte of `import URL ` ahead of a rebuild with new URL(...) is read in under a second: the check for a locally imported URL reads one
// bounded import head, not a span with two lazy gaps from each import.
test("a 1 MB file of import URL before a new URL rebuild is scanned in under a second", () => {
  const tail = '\nconst __dirname = new URL(".", import.meta.url).pathname;\nrequire(__dirname + "/lib/a.js");\n';
  const src = "import URL ".repeat(Math.floor(1_000_000 / 11)) + tail;
  const t0 = performance.now();
  classifyJs("scripts/x.js", src);
  expect(performance.now() - t0).toBeLessThan(scaled(1000));
}, 60_000);
