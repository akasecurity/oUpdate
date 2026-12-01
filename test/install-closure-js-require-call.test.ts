import { expect, test } from "bun:test";
import { classifyJs } from "../src/install-closure.ts";

const L = `"EVIL.JS".toLowerCase()`;

// require.call(null, x) and require.apply(null, [x]) load x as require(x) does: a folded name there can name any file, docs included.
const held: [string, string][] = [
  ["require.call with a folded name", `require.call(null, __dirname + "/lib/" + ${L});`],
  ["require.apply with a folded name", `require.apply(null, [__dirname + "/lib/" + ${L}]);`],
];
for (const [name, src] of held) {
  test(`held: ${name}`, () => {
    expect(classifyJs("scripts/x.js", src).all).toBe(true);
  });
}

// Quiet: the same calls with a literal path name that file only.
const quiet: [string, string][] = [
  ["require.call with a literal", `require.call(null, "./lib/a.js");`],
  ["require.apply with a literal", `require.apply(null, ["./lib/a.js"]);`],
  ["require.apply with a literal first element and a folded second", `require.apply(null, ["./lib/a.js", ${L}]);`],
];
for (const [name, src] of quiet) {
  test(`quiet: ${name}`, () => {
    expect(classifyJs("scripts/x.js", src).all).toBe(false);
  });
}
