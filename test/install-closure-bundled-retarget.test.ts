import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";

// A hook file that requires a bundled dependency takes the whole dependency into the read (addBundled). That is a widening: the read without the
// widenings leaves it out, so a main moved between two byte-unchanged files of the dependency (`node .` runs a different file) is held, as it is
// for a folder named with an unresolved part (oup305-widen-retarget.test.ts).
const enc = (s: string) => new TextEncoder().encode(s);
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, enc(v)]));
const held = (a: Record<string, string>, b: Record<string, string>) => prepass("npm", files(a), files(b)).hard.some((s) => s.kind === "install-script");

const rel = (dep: string, main: string, hook: string, x = `require("${dep}")\n`, version = main.endsWith("a.js") ? "1.0.0" : "1.0.1") => ({
  "package.json": JSON.stringify({ name: "p", version, main, bundleDependencies: [dep], scripts: { postinstall: hook } }),
  "x.js": x,
  [`node_modules/${dep}/package.json`]: JSON.stringify({ name: dep, version: "1.0.0" }),
  [`node_modules/${dep}/a.js`]: `console.log("a")\n`,
  [`node_modules/${dep}/b.js`]: `console.log("b")\n`,
});
const moved = (dep: string, hook: string, x?: string) => held(rel(dep, `node_modules/${dep}/a.js`, hook, x), rel(dep, `node_modules/${dep}/b.js`, hook, x));

describe("a main moved between two files of a bundled dependency a hook file requires is held", () => {
  test.each([
    ["a bare dependency", "dep", "node x.js && node ."],
    ["a scoped dependency", "@s/dep", "node x.js && node ."],
    ["a subpath of the dependency", "dep", "node x.js && node ."],
  ])("%s", (what, dep) => {
    const x = what === "a subpath of the dependency" ? `require("${dep}/a.js")\n` : undefined;
    expect(moved(dep, "node x.js && node .", x)).toBe(true);
  });
  test("a hook line with an unresolved part beside the run (the replay of the line)", () => {
    expect(moved("dep", "node ./y/$K && node x.js && node .")).toBe(true);
  });
  test("control: nothing moved, only the version: released", () => {
    expect(held(rel("dep", "node_modules/dep/a.js", "node x.js && node .", undefined, "1.0.0"), rel("dep", "node_modules/dep/a.js", "node x.js && node .", undefined, "1.0.1"))).toBe(false);
  });
  test("a main moved inside the dependency, the run beside an unresolved line that only the replay reads", () => {
    expect(moved("dep", "echo $K && node x.js && node .")).toBe(true);
  });
});
