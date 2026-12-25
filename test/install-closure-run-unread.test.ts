import { describe, expect, test } from "bun:test";
import { installView } from "../src/install-closure.ts";
import { prepass, type FileMap } from "../src/prepass.ts";

// A file a program runs is searched whatever it is called: what it loads is compared, though the file itself did not change.
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, new TextEncoder().encode(v)]));
const release = (hook: string, path: string, body: string, run: string) =>
  files({ "package.json": JSON.stringify({ name: "p", version: "1.0.0", scripts: { postinstall: hook } }), [path]: body, ".env": "A=1\n", "i.js": "1;\n", "docs/run.js": run });
const holds = (hook: string, path: string, body: string) =>
  prepass("npm", release(hook, path, body, "1;\n"), release(hook, path, body, "2;\n")).hard.map((s) => s.detail);

const js = 'require("../docs/run.js");\n';
const py = 'import subprocess\nsubprocess.run(["node", "docs/run.js"])\n';
const sh = "node docs/run.js\n";
const call = 'system("node docs/run.js");\n';
const mk = "all:\n\tnode docs/run.js\n";

describe("a file with an unknown ending that a program runs is searched", () => {
  test.each([
    ["node t/a.txt", "t/a.txt", js],
    ["node t/a.jsx", "t/a.jsx", js],
    ["python t/a.txt", "t/a.txt", py],
    ["python3 -u t/a.txt", "t/a.txt", py],
    ["fish t/a.fish", "t/a.fish", sh],
    ["make -f t/a.mk", "t/a.mk", mk],
    ["make -ft/a.mk", "t/a.mk", mk],
    ["make --file=t/a.mk", "t/a.mk", mk],
    ["ruby t/a.txt", "t/a.txt", call],
    ["perl t/a.txt", "t/a.txt", call],
    ["awk -f t/a.awk", "t/a.awk", sh],
    ["sed -f t/a.sed i.js", "t/a.sed", sh],
    ["node -r ./t/a.txt i.js", "t/a.txt", js],
    ["node --require=./t/a.txt i.js", "t/a.txt", js],
    ["bun run t/a.txt", "t/a.txt", js],
    ["deno run t/a.txt", "t/a.txt", js],
    ["cd t && node a.txt", "t/a.txt", js],
    ["npx node t/a.txt", "t/a.txt", js],
    ["node --env-file .env t/a.txt", "t/a.txt", js],
    ["pnpm exec node t/a.txt", "t/a.txt", js],
    ["yarn node t/a.txt", "t/a.txt", js],
    ["sh -c 'node t/a.txt'", "t/a.txt", js],
  ])("%s", (hook, path, body) => {
    expect(holds(hook, path, body)).toContain("file docs/run.js");
  });
});

describe("a file no program runs is not searched", () => {
  test.each([["node i.js t/a.txt"], ["cp t/a.txt out"], ["cat t/a.txt"], ["sed s/a/b/ t/a.txt"]])("%s", (hook) => {
    expect(holds(hook, "t/a.txt", js)).toEqual([]);
    expect(installView(release(hook, "t/a.txt", js, "1;\n")).second).toBeUndefined();
  });
});

test("a main moved in a release whose run file did not change still holds as before, and the searched file adds its own", () => {
  const rel = (main: string, run: string) =>
    files({ "package.json": JSON.stringify({ name: "p", version: "1.0.0", main, scripts: { postinstall: "node . && node t/a.txt" } }), "t/a.txt": js, "a.js": "1;\n", "b.js": "1;\n", "docs/run.js": run });
  const got = prepass("npm", rel("a.js", "1;\n"), rel("b.js", "2;\n")).hard.map((s) => s.detail);
  expect(got).toEqual(expect.arrayContaining(["file a.js", "file b.js", "file docs/run.js"]));
});

test("a run file over the length limit holds", () => {
  const long = "//" + "x".repeat(250_000) + "\n";
  expect(holds("node t/a.txt", "t/a.txt", long).join("\n")).toContain("scanner fault: t/a.txt is ");
});
