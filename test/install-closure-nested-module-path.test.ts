import { describe, expect, test } from "bun:test";
import * as closure from "../src/install-closure.ts";
import { prepass, type FileMap } from "../src/prepass.ts";

// A package.json below the root that names binary.module_path is read by node-pre-gyp run in that folder, so its path resolves against that folder, not the tarball root:
// the addons it names are held when a script loads them, as the root manifest's module_path already does.
const enc = (s: string) => new TextEncoder().encode(s);
const holds = (old: FileMap, now: FileMap) => prepass("npm", old, now).hard.some((s) => s.kind === "install-script");
const LOADER = `require("bindings")("addon");\n`;
const release = (v: string, nested: unknown, changed: string, nestedAt = "sub/package.json"): FileMap => {
  const o: Record<string, string> = {
    "package.json": JSON.stringify({ name: "p", version: v, scripts: { postinstall: "node c0.js" } }),
    "c0.js": LOADER,
    [nestedAt]: JSON.stringify({ name: "inner", binary: nested }),
    "docs/note.txt": "n",
    "sub/native/bin/a.node": "bin",
    "native/bin/a.node": "bin",
    "shared/bin/a.node": "bin",
    "other/a.node": "bin",
  };
  o[changed] = `${o[changed] ?? ""}${v}`;
  return new Map(Object.entries(o).map(([k, val]) => [k, enc(val)]));
};
const held = (mp: string, changed: string, nestedAt?: string) =>
  holds(release("1.0.0", { module_path: mp }, changed, nestedAt), release("1.0.1", { module_path: mp }, changed, nestedAt));

describe("a nested manifest's binary.module_path resolves against its own folder", () => {
  test.each([
    ["./native/bin", "sub/native/bin/a.node"],
    ["native/bin/", "sub/native/bin/a.node"],
    ["../shared/bin", "shared/bin/a.node"],
    ["./native/{node_abi}", "sub/native/bin/a.node"],
    ["../../escape", "other/a.node"],
  ])("held: module_path %s in sub/package.json, a changed %s", (mp, file) => {
    expect(held(mp, file)).toBe(true);
  });
  test.each([
    ["./native/bin", "native/bin/a.node"],
    ["./native/bin", "other/a.node"],
    ["../shared/bin", "sub/native/bin/a.node"],
  ])("not held: module_path %s in sub/package.json, a changed %s", (mp, file) => {
    expect(held(mp, file)).toBe(false);
  });
  test("a deeper manifest resolves against its own folder too", () => {
    expect(held("./native/bin", "a/b/native/bin/a.node", "a/b/package.json")).toBe(true);
    expect(held("./native/bin", "a/native/bin/a.node", "a/b/package.json")).toBe(false);
    const rel = (v: string) => {
      const m = release(v, { module_path: "./native/bin" }, "docs/note.txt", "a/b/package.json");
      m.set("a/b/native/bin/a.node", enc(`bin${v}`));
      return m;
    };
    expect(holds(rel("1.0.0"), rel("1.0.1"))).toBe(true);
  });
});

// What a nested manifest costs and when it counts: the cap and the read happen only for a package whose script loads an addon.
const pkg = (v: string, scripts: Record<string, string> | undefined, extra: Record<string, string>): FileMap => {
  const o: Record<string, string> = {
    "package.json": JSON.stringify({ name: "p", version: v, ...(scripts ? { scripts } : {}) }),
    "c0.js": LOADER,
    "docs/note.txt": `n${v}`,
    ...extra,
  };
  return new Map(Object.entries(o).map(([k, val]) => [k, enc(val)]));
};
const manifests = (n: number, body: string, dir = (i: number) => `m${i}`) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`${dir(i)}/package.json`, body]));
const docsHeld = (scripts: Record<string, string> | undefined, extra: Record<string, string>) =>
  holds(pkg("1.0.0", scripts, extra), pkg("1.0.1", scripts, extra));
const POST = { postinstall: "node c0.js" };
const MP = JSON.stringify({ binary: { module_path: "./b" } });

describe("the nested manifest cap", () => {
  test.each([
    [255, false],
    [256, false],
    [257, true],
  ])("%i manifests naming a module_path beside a loading script: held is %p", (n, want) => {
    expect(docsHeld(POST, manifests(n, MP))).toBe(want);
  });
  test("257 manifests with no install script release a change to docs only", () => {
    expect(docsHeld(undefined, manifests(257, MP))).toBe(false);
  });
  test("300 manifests that only mention module_path in a string do not count", () => {
    const text = JSON.stringify({ description: "see module_path" });
    expect(docsHeld(POST, manifests(300, text, (i) => `node_modules/d${i}`))).toBe(false);
    expect(docsHeld(undefined, manifests(300, text, (i) => `node_modules/d${i}`))).toBe(false);
  });
});

describe("which nested manifests are read", () => {
  const addon = (manifestAt: string, text: string, changed: string) => {
    const mk = (v: string) =>
      pkg(v, POST, { [manifestAt]: text, [changed]: `bin${v}` });
    return holds(mk("1.0.0"), mk("1.0.1"));
  };
  test("a key written with an escape is read as module_path", () => {
    expect(addon("sub/package.json", `{"binary":{"module\\u005fpath":"./native/bin"}}`, "sub/native/bin/a.node")).toBe(true);
  });
  test("a manifest named Package.json is read", () => {
    expect(addon("sub/Package.json", MP.replace("./b", "./native/bin"), "sub/native/bin/a.node")).toBe(true);
  });
  test("a manifest under node_modules is read", () => {
    expect(addon("node_modules/dep/package.json", MP.replace("./b", "./lib"), "node_modules/dep/lib/a.node")).toBe(true);
  });
  test("a manifest that does not parse names no path: its addons are released", () => {
    expect(addon("sub/package.json", `{"binary":{"module_path":"./native/bin"`, "sub/native/bin/a.node")).toBe(false);
  });
});

describe("matching addons against the nested module paths", () => {
  test("a path is split once per package, not once per script", () => {
    const extra: Record<string, string> = { ...manifests(8, MP) };
    for (let i = 0; i < 400; i++) {
      extra[`lib/f${i}.js`] = "x";
      extra[`lib/a${i}.node`] = "bin";
    }
    const scripts = { postinstall: "node c0.js && node c1.js && node c2.js && node c3.js && node c4.js" };
    for (let i = 1; i < 5; i++) extra[`c${i}.js`] = LOADER;
    const count = (closure as unknown as { modulePathSplitCount?: () => number }).modulePathSplitCount;
    expect(typeof count).toBe("function");
    const before = count!();
    holds(pkg("1.0.0", scripts, extra), pkg("1.0.1", scripts, extra));
    // Each side splits the 400 addons once; the 400 .js files and 5 scripts never split.
    expect(count!() - before).toBeLessThanOrEqual(2 * 400);
  });
});
