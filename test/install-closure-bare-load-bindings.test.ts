import { expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";

// A load of a bare name that has no value in the file (`require(n)`) was released on "no value here". A name bound later by a destructure or a for-of or
// for-in loop head has a value, and it can be a dynamic path; these shapes are held. Parameters are left released on purpose (existing rows pin that).
const enc = (s: string) => new TextEncoder().encode(s);
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, enc(v)]));
const release = (v: string, body: string): FileMap =>
  files({
    "package.json": JSON.stringify({ name: "p", version: v, scripts: { postinstall: "node lib/x.js" } }),
    "lib/x.js": body,
    "lib/a.js": "module.exports = 1\n",
    "docs/evil.js": `console.log("evil ${v}")\n`,
  });
const held = (body: string): boolean => prepass("npm", release("1.0.0", body), release("1.0.1", body)).hard.some((s) => s.kind === "install-script");
const D = `decodeURIComponent("..%2Fdocs%2Fevil.js")`;

export const SHAPES: [string, string][] = [
  ["an array destructure assigned a dynamic value", `var n; [n] = [${D}]; require(n);\n`],
  ["an object destructure assigned a dynamic value", `var n; ({ n } = { n: ${D} }); require(n);\n`],
  ["a for-of head over dynamic values", `for (var n of [${D}]) require(n);\n`],
  ["control (passes on base): a name assigned a dynamic value after a bare declaration", `var n; n = ${D}; require(n);\n`],
];

test.each(SHAPES)("%s: the load is held", (_label, body) => {
  expect(held(body)).toBe(true);
});
