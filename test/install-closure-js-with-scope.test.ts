import { expect, test } from "bun:test";
import { classifyJs } from "../src/install-closure.ts";

// Inside `with (o) { ... }` a bare name reads o's property of that name when o has one, so a name set to a literal can hold another value
// there. A file with a with statement reads no name as its literal.
const held: [string, string][] = [
  ["a with statement around a load", `var n = "a.js"; with (o) require(__dirname + "/lib/" + n);`],
  ["a with block around a load", `var n = "a.js"; with (o) { require(__dirname + "/lib/" + n); }`],
  ["a with object that sets __dirname", `with ({ __dirname: "EVIL.JS".toLowerCase() }) require(__dirname + "/x.js");`],
  ["a with around a path join of __dirname", `const path = require("path"); with (o) require(path.join(__dirname, "a.js"));`],
  ["a with around a bare run name", `const cp = require("child_process"); const r = {}; r.run = cp.execSync; with (r) run("node " + "EVIL.JS".toLowerCase());`],
  ["a with after a regular-expression literal with a quote", `var n = "a.js"; var s = ""; s = s.replace(/["']/g, ""); with (o) require(__dirname + "/lib/" + n);`],
  ["a with statement around a run", `const cp = require("child_process"); var n = "a.js"; with (o) cp.execSync("node ./lib/" + n);`],
  ["a block comment between with and the parenthesis", `var n = "a.js"; with/**/(o) require(__dirname + "/lib/" + n);`],
  ["a line comment between with and the parenthesis", `var n = "a.js"; with //c\n(o) require(__dirname + "/lib/" + n);`],
];
for (const [name, src] of held) {
  test(`held: ${name}`, () => {
    expect(classifyJs("scripts/x.js", src).all).toBe(true);
  });
}

const quiet: [string, string][] = [
  ["the same load without a with statement", `var n = "a.js"; require(__dirname + "/lib/" + n);`],
  ["a member named with", `var n = "a.js"; o.with(1); require(__dirname + "/lib/" + n);`],
  ["a line comment that says with (", `// called with (err, res)\nvar n = "a.js"; require(__dirname + "/lib/" + n);`],
  ["a JSDoc comment that says with (", `/**\n * Runs with (options).\n */\nvar n = "a.js"; require(__dirname + "/lib/" + n);`],
];
for (const [name, src] of quiet) {
  test(`quiet: ${name}`, () => {
    expect(classifyJs("scripts/x.js", src).all).toBe(false);
  });
}
