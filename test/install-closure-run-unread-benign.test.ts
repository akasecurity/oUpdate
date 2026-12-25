import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";

// A file of another language that loads nothing of the package: a release where only the README changed holds nothing.
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, new TextEncoder().encode(v)]));
const holds = (hook: string, path: string, body: string) => {
  const rel = (version: string, readme: string) => files({ "package.json": JSON.stringify({ name: "p", version, scripts: { postinstall: hook } }), [path]: body, "README.md": readme, "in.txt": "a\n" });
  return prepass("npm", rel("1.0.0", "one\n"), rel("1.0.1", "two\n")).hard.map((s) => s.detail);
};

describe("only the README changed", () => {
  test.each([
    ["awk -f b.awk in.txt", "b.awk", "{ print $1 }\n"],
    ["php x.php", "x.php", "<?php echo 'ok';\n"],
    ["lua x.lua", "x.lua", "print('ok')\n"],
    ["make -f Makefile.unix", "Makefile.unix", "all:\n\techo ok\n"],
    ["sed -f s.sed in.txt", "s.sed", "s/a/b/g\n"],
    ["fish x.fish", "x.fish", "for f in *; echo $f; end\n"],
    ["node x.jsx", "x.jsx", "console.log(<b>ok</b>)\n"],
    ["node x.txt", "x.txt", "just some words, { not code\n"],
  ])("%s", (hook, path, body) => {
    expect(holds(hook, path, body)).toEqual([]);
  });
});

describe("a file of another language is still searched for the files it names", () => {
  test.each([
    ["php t/x.php", "t/x.php", "<?php require __DIR__ . '/../docs/run.js';\n"],
    ["lua t/x.lua", "t/x.lua", "os.execute('node docs/run.js')\n"],
    ["make -f t/a.mk", "t/a.mk", "all:\n\tcd docs && node run.js\n"],
    ["awk -f t/a.awk", "t/a.awk", 'BEGIN { system("node docs/run") }\n'],
    ["node t/x.jsx", "t/x.jsx", 'require("../docs/run.js");\nconsole.log(<b>ok</b>)\n'],
  ])("%s", (hook, path, body) => {
    const rel = (run: string) => files({ "package.json": JSON.stringify({ name: "p", version: "1.0.0", scripts: { postinstall: hook } }), [path]: body, "docs/run.js": run });
    expect(prepass("npm", rel("1;\n"), rel("2;\n")).hard.map((s) => s.detail)).toContain("file docs/run.js");
  });
});
