import { expect, test } from "bun:test";
import { definedNames, installView, spaceSkipCount } from "../src/install-closure.ts";
import type { FileMap } from "../src/prepass.ts";

// A shell script of many short lines: the search for function definitions passes each blank once, counted, not timed.
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, new TextEncoder().encode(v)]));
const skipped = (body: string): number => {
  const before = spaceSkipCount();
  installView(files({ "package.json": JSON.stringify({ name: "p", version: "1.0.0", scripts: { postinstall: "sh s.sh" } }), "s.sh": body }));
  return spaceSkipCount() - before;
};

test.each(["\n", " \n", "\t\r\n", ";\n", "then\n", "(\n"])("lines of %j are passed once each", (line) => {
  const small = skipped(line.repeat(2000));
  const large = skipped(line.repeat(4000));
  expect(large).toBeLessThanOrEqual(8 * 4000 * line.length);
  expect(large).toBeLessThanOrEqual(2.5 * small + 100);
});

test.each([
  ["f() { :; }", ["f"]],
  ["\n\n\n  g ()\n{ :; }", ["g"]],
  ["x;\n\nfunction h { :; }", ["h"]],
  ["if a; then\n\n i(){ :; }; else j() { :; }; fi", ["i", "j"]],
  ["k\n\n(\n)\n", ["k"]],
  ["function\n\nl", ["l"]],
  ["echo m()", []],
])("the names %j defines", (body, names) => {
  expect(definedNames(body)).toEqual(names);
});
