// The fixture's git helper: a step that failed or hung is an error that names the command, not a blank head
// that a test later reads as "formula file not located" (rc 2).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, mustGit, runGit } from "./tap-fixture.ts";

const root = mkdtempSync(join(tmpdir(), "oupdate-fixture-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const withEnv = (vars: Record<string, string>, fn: () => void) => {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
};
const repo = (name: string) => {
  const d = join(root, name);
  mkdirSync(d);
  git(d, "init", "-q");
  return d;
};

describe("fixture git", () => {
  test("a step that fails throws with the command, the rc and git's own words", () => {
    const d = repo("failing");
    expect(() => mustGit(5000, d, "rev-parse", "HEAD")).toThrow(/^fixture git rev-parse HEAD failed \(rc 128\): .*HEAD/s);
  });
  test("a step that outlives its bound is killed and reported as timed out (rc 124), not an empty answer", () => {
    const d = repo("hung");
    const r = runGit(300, d, "-c", "alias.hang=!exec sleep 2", "hang");
    expect(r.rc).toBe(124);
    expect(r.err).toBe("timed out after 300 ms");
    expect(() => mustGit(300, d, "-c", "alias.hang=!exec sleep 2", "hang")).toThrow("failed (rc 124): timed out after 300 ms");
  });
  test("a step that works returns its output", () => {
    const d = repo("working");
    expect(mustGit(5000, d, "rev-parse", "--is-inside-work-tree").out.trim()).toBe("true");
  });
  test("the user's git config is not read, even when the host has one", () => {
    const d = repo("hermetic");
    const cfg = join(root, "global.gitconfig");
    writeFileSync(cfg, "[probe]\n\tkey = leaked\n");
    withEnv({ GIT_CONFIG_GLOBAL: cfg }, () => {
      const r = runGit(5000, d, "config", "--get", "probe.key");
      expect([r.rc, r.out]).toEqual([1, ""]);
    });
  });
  const dropped: [string, (other: string) => Record<string, string>, string[], (r: ReturnType<typeof runGit>) => void][] = [
    ["GIT_DIR", (o) => ({ GIT_DIR: join(o, ".git") }), ["rev-parse", "--absolute-git-dir"], (r) => expect(r.out.trim()).toEndWith("/sel-GIT_DIR/.git")],
    ["GIT_WORK_TREE", (o) => ({ GIT_WORK_TREE: o }), ["rev-parse", "--show-toplevel"], (r) => expect(r.out.trim()).toEndWith("/sel-GIT_WORK_TREE")],
    ["GIT_INDEX_FILE", (o) => ({ GIT_INDEX_FILE: join(o, "alt-index") }), ["rev-parse", "--git-path", "index"], (r) => expect(r.out.trim()).toBe(".git/index")],
    ["GIT_CONFIG_PARAMETERS", () => ({ GIT_CONFIG_PARAMETERS: "'probe.key=leaked'" }), ["config", "--get", "probe.key"], (r) => expect([r.rc, r.out]).toEqual([1, ""])],
    ["GIT_CONFIG_COUNT", () => ({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "probe.key", GIT_CONFIG_VALUE_0: "leaked" }), ["config", "--get", "probe.key"], (r) => expect([r.rc, r.out]).toEqual([1, ""])],
  ];
  for (const [name, vars, args, check] of dropped) {
    test(`an inherited ${name} is dropped`, () => {
      const d = repo("sel-" + name);
      const other = repo("other-" + name);
      withEnv(vars(other), () => check(runGit(5000, d, ...args)));
    });
  }
});
