import { describe, expect, test } from "bun:test";
import { installView } from "../src/install-closure.ts";
import { prepass, type FileMap } from "../src/prepass.ts";

// A word that every plain object has a member for is looked up as any other word: the check answers, it does not throw.
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, new TextEncoder().encode(v)]));
const check = (hook: string, more: Record<string, string> = {}, manifest: Record<string, unknown> = {}) => {
  const rel = (version: string) => files({ "package.json": JSON.stringify({ name: "p", version, scripts: { postinstall: hook }, ...manifest }), "a.js": "1;\n", ...more });
  return prepass("npm", rel("1.0.0"), rel("1.0.1")).hard.map((s) => s.detail);
};

const lines = [
  "__proto__ a.js",
  "x `constructor` y",
  "npm toString",
  "npm constructor",
  "echo a | __proto__ b",
  "__proto__ -c 'node a.js' && __proto__ run x",
  "echo x | npm toString",
  "true && npm constructor | cat",
  'x "$(npm __proto__)"',
  'constructor --x="$(node -v)" | cat',
  '(toString -a "$x")',
  "echo `echo x | npm to\\x53tring`",
];
describe("a member name is a word like any other", () => {
  test.each(lines)("in a hook: %s", (hook) => {
    expect(check(hook).join("\n")).not.toContain("scanner fault");
  });
  test.each(lines.flatMap((line) => ["sh", "bash", "zsh"].map((shell) => [shell, line] as const)))("in a file run by %s: %s", (shell, line) => {
    expect(check(`${shell} s.sh`, { "s.sh": line + "\n" }).join("\n")).not.toContain("scanner fault");
  });
});

// A manifest too deeply nested to walk or write out again still gets an answer.
describe("a deeply nested manifest gets an answer", () => {
  const nested = "[".repeat(200_000) + "]".repeat(200_000);
  test.each(["deep", "bin", "exports", "config"])("in the field %s", (field) => {
    const rel = (version: string) => files({ "package.json": `{"name":"p","version":"${version}","${field}":${nested},"scripts":{"postinstall":"echo \`\\\\x61\` && node a.js"}}`, "a.js": "1;\n" });
    expect(() => prepass("npm", rel("1.0.0"), rel("1.0.1"))).not.toThrow();
  }, 120_000); // each overflow of the stack costs half a second, and a loaded runner several times that
});

describe("the view alone answers for a deeply nested manifest", () => {
  const nested = (leaf: string) => "[".repeat(200_000) + leaf + "]".repeat(200_000);
  const manifest = (field: string, leaf: string) => files({ "package.json": `{"name":"p","version":"1","${field}":${nested(leaf)},"scripts":{"postinstall":"node a.js"}}`, "a.js": "1;\n" });
  test.each(["bin", "exports"])("in the field %s", (field) => {
    expect(installView(manifest(field, ""), { narrow: false }).scripts.postinstall).toBe("node a.js");
  });
  test("a changed value at the bottom of bin changes the stamp", () => {
    expect(installView(manifest("bin", '"x"'), { narrow: false }).binStamp).not.toBe(installView(manifest("bin", '"y"'), { narrow: false }).binStamp);
  });
});
