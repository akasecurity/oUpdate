import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";
import { allowFaults } from "./fault-guard.ts";

// A name spelled with an escape inside a template literal holds what the plain spelling holds. It is read a second time, and
// that reading only adds holds.
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, new TextEncoder().encode(v)]));
const holds = (before: Record<string, string>, after: Record<string, string>, hook = "node a.js", main: [string, string] = ["index.js", "index.js"]) => {
  const rel = (o: Record<string, string>, m: string) => files({ "package.json": JSON.stringify({ name: "p", version: "1.0.0", main: m, scripts: { postinstall: hook } }), "index.js": "1;\n", ...o });
  return prepass("npm", rel(before, main[0]), rel(after, main[1])).hard.map((s) => s.detail);
};
const changed = (script: string, path: string, hook?: string) =>
  holds({ "a.js": script, [path]: "1;\n" }, { "a.js": script, [path]: "2;\n" }, hook);

describe("an escaped name in a template holds what the plain name holds", () => {
  test.each([
    ["a file read and run", (p: string) => `eval(require("fs").readFileSync(\`${p}\`, "utf8"));\n`, "docs/\\x72un.js", "docs/run.js"],
    ["the same with a unicode escape", (p: string) => `eval(require("fs").readFileSync(\`${p}\`, "utf8"));\n`, "docs/\\u{72}un.js", "docs/run.js"],
    ["a line continuation", (p: string) => `eval(require("fs").readFileSync(\`${p}\`, "utf8"));\n`, "docs/r\\\nun.js", "docs/run.js"],
  ])("%s", (_n, script, escaped, plain) => {
    expect(changed(script(plain), "docs/run.js")).toContain("file docs/run.js");
    expect(changed(script(escaped), "docs/run.js")).toContain("file docs/run.js");
  });
  test("in the code of node -e", () => {
    const code = (p: string) => `node -e 'eval(require("fs").readFileSync(\`${p}\`, "utf8"))'`;
    expect(changed("1;\n", "docs/run.js", code("docs/run.js"))).toContain("file docs/run.js");
    expect(changed("1;\n", "docs/run.js", code("docs/\\x72un.js"))).toContain("file docs/run.js");
  });
  test("a written file name: a main moved between two writers is a self-run target change", () => {
    const got = (name: string) => {
      const w = `const cp = require("child_process");\nrequire("fs").writeFileSync(\`${name}\`, "x");\ncp.spawnSync("/bin/ls");\n`;
      const o = { "a.js": w, "b.js": w };
      return holds(o, o, "node a.js; node b.js; node .", ["a.js", "b.js"]);
    };
    expect(got(".npmrc")).toContain("self-run target");
    expect(got(".n\\x70mrc")).toContain("self-run target");
  });
});

// The second reading is compared on its own: the holds of the first are as they were.
describe("the holds of the first reading stay", () => {
  const writer = 'const cp = require("child_process"); require("fs").writeFileSync(".npmrc","x"); cp.spawnSync("/bin/ls");\n';
  const escape = "require(`./\\x6cib.js`);\n";
  test("a moved main in a package that writes and spawns", () => {
    const o = { "a.js": writer + escape, "b.js": "1;\n", "lib.js": "1;\n", "one.js": "1;\n", "two.js": "1;\n" };
    expect(holds(o, o, "node a.js; node b.js; node .", ["one.js", "two.js"])).toEqual(expect.arrayContaining(["file one.js", "file two.js"]));
  });
  test("a main moved to a file a printed string names", () => {
    const o = { "a.js": 'console.log("lib/z.js");\n' + escape, "lib.js": "1;\n", "lib/z.js": "1;\n", "one.js": "1;\n" };
    expect(holds(o, o, "node a.js; node .", ["one.js", "lib/z.js"])).toContain("file one.js");
  });
  test("a scanner fault", () => {
    allowFaults();
    const o = { "a.js": "setTimeout(".repeat(800) + "1" + ")".repeat(800) + ";\n" + escape, "lib.js": "1;\n" };
    expect(holds(o, o).join("\n")).toContain("scanner fault");
  });
});

test("a backtick in a comment or a regular expression opens no template", () => {
  const script = "// ` \\x6c\nconst r = /`\\x2f/; const s = \"require(`./\\x6cib.js`)\";\n";
  expect(changed(script, "lib.js")).toEqual([]);
});
