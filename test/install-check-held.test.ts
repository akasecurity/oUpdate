import { expect, spyOn, test } from "bun:test";
import * as closure from "../src/install-closure.ts";
import { prepass, type FileMap } from "../src/prepass.ts";

const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, new TextEncoder().encode(v)]));
const release = (v: string) => files({ "package.json": `{"name":"p","version":"${v}"}`, "index.js": "module.exports = 1;\n" });

// No manifest known to us still overflows the walk, so the scanner the check calls is made to throw.
test("a release the install check cannot get through is held, not passed and not a crash", () => {
  const view = spyOn(closure, "installView").mockImplementation(() => {
    throw new RangeError("Maximum call stack size exceeded");
  });
  try {
    const held = prepass("npm", release("1.0.0"), release("1.0.1")).hard.filter((s) => s.detail.startsWith("scanner fault: "));
    expect(held.map((s) => `${s.kind} ${s.path} ${s.detail}`)).toEqual(["install-script package.json scanner fault: the install check stopped (RangeError)"]);
  } finally {
    view.mockRestore();
  }
});
