import { expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, enc(v)]));

// An entry at lib/x.js is the postinstall hook; only docs/evil.js changes between the releases. A file under docs/ is outside the package tier, so
// the release holds it only when the scan reaches it by name, by a literal prefix or by widening to every file.
const release = (v: string, body: string): FileMap =>
  files({
    "package.json": JSON.stringify({ name: "p", version: v, scripts: { postinstall: "node lib/x.js" } }),
    "lib/x.js": body,
    "lib/a.js": "module.exports = 1\n",
    "docs/evil.js": `console.log("evil ${v}")\n`,
  });
const held = (body: string): boolean => prepass("npm", release("1.0.0", body), release("1.0.1", body)).hard.some((s) => s.kind === "install-script");

// The name of docs/evil.js, spelled so that no literal in the text names it: from lib/x.js a load of "../lib/" + D is docs/evil.js.
const D = `decodeURIComponent("..%2Fdocs%2Fevil.js")`;

// A default value that is a regular expression or a template holding a bracket hides the parameter list from the scan back from its closing bracket:
// the scan stopped at the bracket inside the literal, so the parameter was not read as one and a load of it read as the constant of the same name.
// Each row loads docs/evil.js through a name the call rebinds, and must be held.
const hidden: [string, string][] = [
  ["a regular expression default holding a bracket", `var n = "a.js";\nfunction f(n, q = /[(]/) { return require("../lib/" + n); }\nf(${D});\n`],
  ["a regular expression default holding a quote and a bracket", `var n = "a.js";\nfunction f(n, q = /["(]/) { return require("../lib/" + n); }\nf(${D});\n`],
  ["a regular expression default with flags", `var n = "a.js";\nfunction f(n, q = /[(]/gi) { return require("../lib/" + n); }\nf(${D});\n`],
  ["a regular expression default in an arrow function parameter list", `var n = "a.js";\nconst f = (n, q = /[(]/) => require("../lib/" + n);\nf(${D});\n`],
  ["a template default holding a parenthesis", `var n = "a.js";\nfunction f(n, q = \`(\`) { return require("../lib/" + n); }\nf(${D});\n`],
  ["a template default with a substitution and a parenthesis", `var n = "a.js"; var m = "x";\nfunction f(n, q = \`\${m}(\`) { return require("../lib/" + n); }\nf(${D});\n`],
  ["a template default with a substitution and a brace in a destructuring", `var n = "a.js"; var m = "x";\nfunction f(o) { const { n, x = \`\${m}{\` } = o; return require("../lib/" + n); }\nf({ n: ${D} });\n`],
  ["a template default with a newline and a parenthesis", `var n = "a.js";\nfunction f(n, q = \`\n(\`) { return require("../lib/" + n); }\nf(${D});\n`],
  ["a template default with a backslash and a parenthesis", `var n = "a.js";\nfunction f(n, q = \`\\\\(\`) { return require("../lib/" + n); }\nf(${D});\n`],
  ["a template default with a substitution and a parenthesis in an arrow function", `var n = "a.js"; var m = "x";\nconst f = (n, q = \`\${m}(\`) => require("../lib/" + n);\nf(${D});\n`],
  ["a regular expression default after a string on the same line", `var n = "a.js"; var s = "x";\nfunction f(n, q = /["(]/) { return require("../lib/" + n); }\nf(${D});\n`],
];
for (const [label, body] of hidden) {
  test(`hidden: ${label} still binds the parameter, so the load is held`, () => {
    expect(held(body)).toBe(true);
  });
}

// A hidden parameter called as a function is an unresolved callee in a file that names child_process, as a parameter that no default hides is.
test("hidden: a parameter hidden by a string default and called as a function holds the file", () => {
  const body = (q: string) => `var cp = require("child_process");\nfunction f(run, q = ${q}) { run("x"); }\nf(console.log);\n`;
  expect(held(body('"x"'))).toBe(true);
  expect(held(body('"("'))).toBe(true);
  expect(held(body("/[(]/"))).toBe(true);
});

// A quote inside a regular expression or a template paired with an earlier quote, and the scan went on to the opener of the enclosing bracket: the
// names of the whole enclosing function were bound, and a load of a constant among them was read as unresolved and held.
test("a quote in a regular expression default pairs with no earlier quote: the load of a constant next to it is not held", () => {
  const body = `(function () {\nvar m = "a.js"; var s = "x"; function f(q = /"/) {}\nrequire("./" + m);\n})();\n`;
  expect(held(body)).toBe(false);
});
test("a regular expression or template default holding a bracket does not hold a literal load", () => {
  expect(held(`function f(n, q = /[(]/) { return require("./a.js"); }\nf(1);\n`)).toBe(false);
  expect(held(`function f(n, q = \`(\`) { return require("./a.js"); }\nf(1);\n`)).toBe(false);
});

// The second read of a hidden parameter's loads keeps one memo: a value built from 150 names and loaded 400 times costs its reading once, not 400
// times. The header of `h` binds a name through a hidden default before the loads, so each load gets a second read. With a memo of its own for every
// call the work passed the budget part-way through and the reads after it were skipped, so the load through the hidden parameter at the end read as
// the constant of the same name.
test("four hundred loads of a value built from 150 names do not switch the second read off for the load after them", () => {
  const names = Array.from({ length: 150 }, (_, i) => `v${i}`);
  const body =
    `function h(z, q = "(") {}\n` +
    names.map((v) => `var ${v} = "a";\n`).join("") +
    `var all = ${names.join(" + ")};\nvar n = "a.js";\n` +
    `require("./" + all);\n`.repeat(400) +
    `function f(n, q = "(") { return require("../lib/" + n); }\nf(${D});\n`;
  expect(held(body)).toBe(true);
});

// A template made only of text (no substitution, quote, newline or backslash) is read as a plain string before the scan, so its brackets are held as a
// string's are: these rows pin that (they hold without the rows above's trigger too).
for (const t of ["`)`", "`]`", "`}`", "`[`"]) {
  test(`hidden: a template default ${t} still binds the parameter, so the load is held`, () => {
    expect(held(`var n = "a.js";\nfunction f(n, q = ${t}) { return require("../lib/" + n); }\nf(${D});\n`)).toBe(true);
  });
}
