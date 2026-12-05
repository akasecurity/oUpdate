// The fixture's git helper: a step that failed or hung is an error that names the command, not a blank head
// that a test later reads as "formula file not located" (rc 2) after the runner's 5 s default has passed.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, mustGit, runGit } from "./tap-fixture.ts";

const root = mkdtempSync(join(tmpdir(), "oupdate-fixture-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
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
  test("the user's git config is not read", () => {
    const d = repo("hermetic");
    expect(runGit(5000, d, "config", "--global", "--list").out).toBe("");
  });
});
