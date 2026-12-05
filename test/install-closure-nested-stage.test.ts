import { describe, expect, test } from "bun:test";
import { prepass, type FileMap } from "../src/prepass.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, enc(v)]));
const holds = (old: FileMap, now: FileMap) => prepass("npm", old, now).hard.filter((s) => s.kind === "install-script").map((s) => s.detail);

// A piped line inside a script that a piped stage runs is a stage of a stage: it has to count the same as at the top.
const pkg = (scripts: Record<string, string>, extra: Record<string, string> = {}) =>
  files({ "package.json": JSON.stringify({ name: "p", version: "1.0.0", scripts }), ...extra });

describe("a nested piped stage", () => {
  const f = (y: string) => pkg({ postinstall: "cross-env npm run x | cat", x: "cross-env npm run y | cat", y });
  test("a changed script y two pipes down is named", () => expect(holds(f("echo 0"), f("echo 1"))).toContain("script y"));
  test("control: one pipe down names script x", () => {
    const g = (x: string) => pkg({ postinstall: "cross-env npm run x | cat", x });
    expect(holds(g("echo 0"), g("echo 1"))).toContain("script x");
  });
  const h = (z: string) => pkg({ postinstall: "cross-env npm run x | cat", x: "cross-env npm run y | cat", y: "cross-env npm run z | cat", z });
  test("three pipes down names script z", () => expect(holds(h("echo 0"), h("echo 1"))).toContain("script z"));
  const k = (a: string) => pkg({ postinstall: "cross-env npm run x | cat", x: "cross-env node lib/a.js | cat" }, { "lib/a.js": a });
  test("a file two pipes down is named", () => expect(holds(k("console.log(0)\n"), k("console.log(1)\n"))).toContain("file lib/a.js"));
});

describe("the scripts a stage's self-run followed count in the parent", () => {
  const s = (hook: string, y: string) =>
    files({
      "package.json": JSON.stringify({ name: "p", version: "1.0.0", bin: { p: "cli.sh" }, scripts: { postinstall: hook, y } }),
      "cli.sh": "npm run y\n",
    });
  for (const hook of ["npx . | cat", "cross-env npx p | cat"]) {
    test(`${JSON.stringify(hook)}: a changed script y is named`, () => expect(holds(s(hook, "echo 0"), s(hook, "echo 1"))).toContain("script y"));
  }
});

describe("many piped stages", () => {
  const chain = (n: number, last: string) => {
    const sc: Record<string, string> = { postinstall: "cross-env npm run s0 | cat" };
    for (let i = 0; i < n; i++) sc["s" + i] = `cross-env npm run s${i + 1} | cat`;
    sc["s" + n] = last;
    return pkg(sc);
  };
  test("a changed script at the end of 20 links is named", () => expect(holds(chain(20, "echo 0"), chain(20, "echo 1"))).toContain("script s20"));
  test("a script that runs itself through a pipe holds nothing when it did not change", () => {
    const c = pkg({ postinstall: "cross-env npm run x | cat", x: "cross-env npm run x | cat" });
    expect(holds(c, c)).toEqual([]);
  });
  // 300 distinct piped lines, the last one a nested stage: past the cap the pass cannot read it, so the package is held.
  const wide = (x: string) => {
    const lines = Array.from({ length: 300 }, (_, i) => `echo ${i} | cat`);
    lines.push("cross-env npm run x | cat");
    return pkg({ postinstall: lines.join("\n"), x });
  };
  test("more piped lines than the cap holds, it is not released", () => expect(holds(wide("echo 0"), wide("echo 1"))).toContain("stage count > 256"));
  // The count includes the lines a stage queues: one nested stage with 300 distinct piped lines and a last one that runs script y.
  const deep = (yy: string) => {
    const lines = Array.from({ length: 300 }, (_, i) => `echo ${i} | cat`);
    lines.push("cross-env npm run y | cat");
    return pkg({ postinstall: "cross-env npm run x | cat", x: lines.join("\n"), y: yy });
  };
  test("more nested piped lines than the cap holds, it is not released", () => expect(holds(deep("echo 0"), deep("echo 1"))).toContain("stage count > 256"));
});
