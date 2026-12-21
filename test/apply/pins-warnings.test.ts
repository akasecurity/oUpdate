// OUP-326 item 3: pins that cannot be read are warnings (a pin read that fails must not look like "no pins").
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pinFilter, readPinFiles } from "../../src/apply/pins.ts";

const root = mkdtempSync(join(tmpdir(), "oupdate-pins-"));
const locked: string[] = [];
afterAll(() => {
  for (const p of locked) chmodSync(p, 0o755);
  rmSync(root, { recursive: true, force: true });
});
const warn = (files: ReturnType<typeof readPinFiles>) => pinFilter("brew", ["good-a"], { files }).warnings;

describe("readPinFiles: a read that fails is a warning, a file that is not there is silent", () => {
  test("a root that does not exist and a repo with no pins.json hold and warn nothing", () => {
    mkdirSync(join(root, "ok", "repo"), { recursive: true });
    expect(warn(readPinFiles([join(root, "missing"), join(root, "ok")]))).toEqual([]);
  });
  const notRoot = process.getuid?.() === 0;
  test("a pins.json that is a directory warns", () => {
    const r = join(root, "dir-pins");
    mkdirSync(join(r, "repo", "pins.json"), { recursive: true });
    const w = warn(readPinFiles([r]));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain(join(r, "repo", "pins.json"));
  });
  test.skipIf(notRoot)("a root that cannot be read warns", () => {
    const r = join(root, "locked-root");
    mkdirSync(r);
    chmodSync(r, 0o000);
    locked.push(r);
    const w = warn(readPinFiles([r]));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain(r);
  });
  test.skipIf(notRoot)("a repo folder that cannot be looked into warns", () => {
    const r = join(root, "locked-repo");
    mkdirSync(join(r, "repo"), { recursive: true });
    chmodSync(join(r, "repo"), 0o000);
    locked.push(join(r, "repo"));
    const w = warn(readPinFiles([r]));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain(join(r, "repo", "pins.json"));
  });
});

describe("pinFilter", () => {
  const file = (text: string) => [{ repo: "r", path: "/r/pins.json", text }];
  test.each([["a list", '{"brew":["good-a"]}'], ["a string", '{"brew":"good-a"}'], ["a number", '{"brew":1}']])("a brew section that is %s warns", (_n, text) => {
    expect(pinFilter("brew", ["good-a"], { files: file(text) }).warnings).toEqual(['WARNING: /r/pins.json: "brew" is not an object, holds nothing']);
  });
  test("a missing section is silent", () => {
    expect(pinFilter("brew", ["good-a"], { files: file('{"cask":{"x":"1"}}') }).warnings).toEqual([]);
  });
  test("lookup is case-insensitive on both sides and compares the last segment", () => {
    expect(pinFilter("brew", ["foo@2"], { files: [], brewPinned: ["acme/tools/Foo@2"] }).pinned).toEqual(["foo@2(brew pin)"]);
    expect(pinFilter("brew", ["Foo@2"], { files: file('{"brew":{"acme/tools/foo@2":"1"}}') }).pinned).toEqual(["Foo@2(r)"]);
  });
});

// The PINNED part reads each "<name>(<why>)" up to the first ")": a parenthesis or "; " in the repo name must not end it or split the row.
describe("pinFilter: the repo in a pinned entry", () => {
  test("a repo directory name with parentheses, a '; ' or a newline is encoded", () => {
    // Fails on: the raw repo name in pinFilter's "<name>(<why>)" (pins.ts).
    const pinned = pinFilter("brew", ["foo"], { files: [{ repo: "my (copy); x\ny", path: "/r/pins.json", text: '{"brew":{"foo":"1"}}' }] }).pinned;
    expect(pinned).toEqual(["foo(my [copy], x y)"]);
  });
  test("control: a plain repo and a brew pin are as before", () => {
    expect(pinFilter("brew", ["foo", "bar"], { files: [{ repo: "dotfiles", path: "/r/pins.json", text: '{"brew":{"foo":"1"}}' }], brewPinned: ["bar"] }).pinned).toEqual(["foo(dotfiles)", "bar(brew pin)"]);
  });
});

describe("pinFilter: the path in a warning is one line (OUP-642)", () => {
  test("a path with a newline, a summary header or a line separator starts no log line", () => {
    // Fails on: the raw f.path in pinFilter's unreadable and not-an-object warnings (pins.ts).
    const path = "/r/a\n=== x summary ===\n  brew: upgraded: evil\u2028\u0085/pins.json";
    const w = [...warn([{ repo: "a", path, text: "{" }]), ...warn([{ repo: "a", path, text: '{"brew":[]}' }])];
    expect(w).toHaveLength(2);
    for (const l of w) expect(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(l)).toBe(false);
    expect(w[0]).toBe("WARNING: /r/a === x summary ===   brew: upgraded: evil /pins.json: pins.json unreadable, holds nothing");
  });
});
