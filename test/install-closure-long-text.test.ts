import { describe, expect, test } from "bun:test";
import { LONG_TEXT_MAX, installView } from "../src/install-closure.ts";
import { prepass, type FileMap } from "../src/prepass.ts";

// An install text over the limit holds; a file no install runs does not.
const files = (o: Record<string, string>): FileMap => new Map(Object.entries(o).map(([k, v]) => [k, new TextEncoder().encode(v)]));
const long = (head = "//", tail = "\n") => head + "x".repeat(LONG_TEXT_MAX - head.length - tail.length + 1) + tail;
const just = (head = "//", tail = "\n") => head + "x".repeat(LONG_TEXT_MAX - head.length - tail.length) + tail;
const npm = (hook: string, text: string, path = "setup.js") => {
  const release = (v: string) => files({ "package.json": JSON.stringify({ name: "p", version: v, scripts: { postinstall: hook } }), [path]: text, "index.js": "module.exports = 1;\n" });
  return prepass("npm", release("1.0.0"), release("1.0.1")).hard.filter((s) => s.detail.startsWith("scanner fault: ")).map((s) => s.detail);
};
const reason = (what: string, n = LONG_TEXT_MAX + 1) => `scanner fault: ${what} is ${n} characters, over the ${LONG_TEXT_MAX} that can be judged`;

test("the limit", () => {
  expect(LONG_TEXT_MAX).toBe(250_000);
});

describe("an install text over the limit holds, unchanged between the releases", () => {
  test.each([
    ["a script a hook runs", "node setup.js", "setup.js", long()],
    ["a module the script loads", "node -e \"require('./lib.js')\"", "lib.js", long()],
    ["a shell file a hook runs", "sh setup.sh", "setup.sh", long("#", "\n")],
    ["a python file a hook runs", "python setup.py", "setup.py", long("#", "\n")],
    ["a sourced env file", "set -a && . ./build.env", "build.env", long("#", "\n")],
  ])("%s", (_n, hook, path, text) => {
    expect(npm(hook, text, path)).toContain(reason(path));
    expect(npm(hook, text.replace("x", ""), path)).toEqual([]);
  });
  // two commands of shapes on which a search can give up
  test.each([
    ["first", `echo x | doas -${"A".repeat(LONG_TEXT_MAX)}u root sh`],
    ["second", `echo "$x" | ${"../".repeat(LONG_TEXT_MAX / 3 + 1)}bin/sh`],
  ])("the %s long command", (_n, hook) => {
    expect(npm(hook, "1;\n")).toContain(reason("an install command", hook.length));
  });
  test("an install command itself", () => {
    const hook = `echo ${"x".repeat(LONG_TEXT_MAX)}`;
    expect(npm(hook, "1;\n")).toContain(reason("an install command", hook.length));
  });
  test("a binding.gyp", () => {
    const gyp = long("#", "\n");
    expect(npm("node-gyp rebuild", gyp, "binding.gyp")).toContain(reason("binding.gyp"));
  });
});

describe("a command that grows over the limit by the config values put into it holds", () => {
  test.each([
    ["one long value", 1, LONG_TEXT_MAX],
    ["one value named several times", 5, LONG_TEXT_MAX / 4],
  ])("%s", (_n, times, length) => {
    const hook = "node " + "${npm_package_config_a}".repeat(times);
    const release = (v: string) => files({ "package.json": JSON.stringify({ name: "p", version: v, config: { a: "x".repeat(length) }, scripts: { postinstall: hook } }), "index.js": "module.exports = 1;\n" });
    const holds = prepass("npm", release("1.0.0"), release("1.0.1")).hard.map((s) => s.detail);
    expect(holds).toContain(reason("an install command", 5 + times * length));
  });
});

test("a command over the limit that the config values make short is still judged", () => {
  const hook = "echo " + "${npm_package_config_a}".repeat(12_000);
  const release = (v: string) => files({ "package.json": JSON.stringify({ name: "p", version: v, config: { a: "x" }, scripts: { postinstall: hook } }), "index.js": "module.exports = 1;\n" });
  expect(prepass("npm", release("1.0.0"), release("1.0.1")).hard.map((s) => s.detail)).toContain(reason("an install command", hook.length));
});

describe("a long file that is only data holds nothing", () => {
  test.each([
    ["a required data file", "node i.js", "db.json", 'require("./db.json");\n'],
    ["a copied style sheet", "cp dist/a.css out.css", "dist/a.css", ""],
    ["a named style sheet", "node i.js assets/f.css", "assets/f.css", ""],
  ])("%s", (_n, hook, path, script) => {
    const release = (v: string) => files({ "package.json": JSON.stringify({ name: "p", version: v, scripts: { postinstall: hook } }), "i.js": script, [path]: long('{"a":"', '"}') });
    expect(prepass("npm", release("1.0.0"), release("1.0.1")).hard.filter((s) => s.detail.startsWith("scanner fault: "))).toEqual([]);
  });
  test("a file fed to an interpreter is still judged", () => {
    expect(npm("node < long.txt", long(), "long.txt")).toContain(reason("long.txt"));
  });
});

test("an env file named by a command inside a script is judged", () => {
  const release = (v: string) => files({ "package.json": JSON.stringify({ name: "p", version: v, scripts: { postinstall: "node setup.js" } }), "setup.js": 'require("child_process").execSync("node --env-file=build.env x.js");\n', "x.js": "1;\n", "build.env": long("#", "\n") });
  expect(prepass("npm", release("1.0.0"), release("1.0.1")).hard.map((s) => s.detail)).toContain(reason("build.env"));
});

test("a long file no install runs is not judged by the limit", () => {
  expect(npm("node setup.js", "1;\n", "setup.js")).toEqual([]);
  const release = (v: string) => files({ "package.json": JSON.stringify({ name: "p", version: v, main: "index.js" }), "index.js": long() });
  expect(prepass("npm", release("1.0.0"), release("1.0.1")).hard).toEqual([]);
});

describe("a long file with no ending", () => {
  // the first bytes, then filler past the limit, the same in both releases
  const tool = (head: number[]) => {
    const bytes = new Uint8Array(LONG_TEXT_MAX + 1).fill(120);
    bytes.set(head);
    const release = (v: string) => files({ "package.json": JSON.stringify({ name: "p", version: v, scripts: { postinstall: "chmod +x bin/tool" } }) }).set("bin/tool", bytes);
    return prepass("npm", release("1.0.0"), release("1.0.1")).hard.map((s) => s.detail);
  };
  test.each([
    ["an ELF", [0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]],
    ["a Mach-O", [0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0, 0]],
    ["a fat Mach-O", [0xca, 0xfe, 0xba, 0xbe, 0, 0, 0]],
  ])("that starts as %s program holds nothing", (_n, head) => {
    expect(tool(head)).toEqual([]);
  });
  test.each([
    ["a script", [...Buffer.from("#!/bin/sh\n#")]],
    ["a text that starts almost as a program", [0x7f, 0x45, 0x4c, 0x46, 3, 1, 1]],
    ["a text with no program byte order", [0x7f, 0x45, 0x4c, 0x46, 2, 3, 1]],
    ["a text with no program version", [0x7f, 0x45, 0x4c, 0x46, 2, 1, 2]],
  ])("that is %s is judged", (_n, head) => {
    expect(tool(head)).toContain(reason("bin/tool"));
  });
});

describe("a long declaration file", () => {
  test("that is only copied holds nothing", () => {
    expect(npm("cp types/index.d.ts out.d.ts", long(), "types/index.d.ts")).toEqual([]);
  });
  test.each(["node types/index.d.ts", "bun types/index.d.ts", "./types/index.d.ts", "sh < types/index.d.ts"])("that the line runs is judged: %s", (hook) => {
    expect(npm(hook, long(), "types/index.d.ts")).toContain(reason("types/index.d.ts"));
  });
});

test("a long declaration file run after a cd is judged", () => {
  expect(npm("cd types && node index.d.ts", long(), "types/index.d.ts")).toContain(reason("types/index.d.ts"));
});

test("a long text with a program header that a shell is given is judged", () => {
  expect(npm("sh bin/tool", long("\x7fELF\x02\x01\x01", "\n"), "bin/tool")).toContain(reason("an install command"));
});

// A view that threw part way leaves nothing behind for the next one.
test("a declaration file is judged in the review after one that threw", () => {
  const release = (v: string, types: string) => files({ "package.json": JSON.stringify({ name: "p", version: v, scripts: { postinstall: "node types/index.d.ts && node boom.js" } }), "types/index.d.ts": types, "boom.js": "1;\n" });
  const broken = release("1.0.0", long());
  const get = broken.get.bind(broken);
  broken.get = (k) => {
    if (k === "boom.js") throw new Error("unreadable");
    return get(k);
  };
  expect(() => installView(broken)).toThrow("unreadable");
  const holds = prepass("npm", release("1.0.0", long()), release("1.0.1", "1;\n")).hard.map((s) => s.detail);
  expect(holds.filter((d) => d === reason("types/index.d.ts"))).toHaveLength(1);
});

describe("a new python line over the limit holds", () => {
  const py = (path: string, line: string, before = "") => prepass("pypi", files({ [path]: "import os\n" + before }), files({ [path]: "import os\n" + line + "\n" })).hard.map((s) => `${s.kind}: ${s.detail}`);
  const n = LONG_TEXT_MAX + 1;
  const of = (length: number) => `a line of ${length} characters, over the ${LONG_TEXT_MAX} that can be judged`;
  test.each([
    ["setup.py", "setup-exec: setup.py gained "],
    ["pkg/__init__.py", "init-import-time: __init__.py gained "],
  ])("in %s", (path, start) => {
    expect(py(path, long("x='", "'"))).toContain(start + of(n));
    expect(py(path, just("x='", "'"))).toEqual([]);
    expect(py(path, long("#", ""))).toEqual([]);
    // a line the old release had is not searched, also in a file that changed
    expect(py(path, long("x='", "'") + "\ny = 1", long("x='", "'") + "\n")).toEqual([]);
  });
});
