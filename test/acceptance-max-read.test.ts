// acceptance/run.ts --max-read-ms: given, it needs a value, and a value past setTimeout's 2147483647 ms is refused.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RUN = join(import.meta.dir, "..", "acceptance", "run.ts");
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

// Offline, with no case selected: the run reads its flags and stops without a network call; its results go to a temp dir.
function run(...extra: string[]) {
  const cwd = mkdtempSync(join(tmpdir(), "acc-max-read-"));
  dirs.push(cwd);
  const p = Bun.spawnSync([process.execPath, RUN, "--offline", "--only", "__none__", ...extra], { cwd, stdout: "pipe", stderr: "pipe" });
  return { rc: p.exitCode, err: p.stderr.toString() };
}

describe("acceptance --max-read-ms", () => {
  // Fails on: the maxReadMs line in acceptance/run.ts: a flag with no value fell back to the default, and no upper bound.
  test("a flag with no value is refused, not read as the default", () => {
    const r = run("--max-read-ms");
    expect(r.rc).not.toBe(0);
    expect(r.err).toContain("--max-read-ms must be a positive integer (ms), at most 2147483647");
  });
  test("a value past 2147483647 is refused", () => {
    const r = run("--max-read-ms", "2147483648");
    expect(r.rc).not.toBe(0);
    expect(r.err).toContain("--max-read-ms must be a positive integer (ms), at most 2147483647");
  });
  // Fails on: the `--max-read-ms=` form in acceptance/run.ts (flag/hasFlag): the `=N` form was taken for no flag at all and the default 1200000 ms stood.
  test("the --max-read-ms=N form is read like the two-word form: a bad value is refused, an empty one too", () => {
    for (const v of ["2147483648", "0", "abc", ""]) {
      const r = run(`--max-read-ms=${v}`);
      expect(r.rc, v).not.toBe(0);
      expect(r.err, v).toContain("--max-read-ms must be a positive integer (ms), at most 2147483647");
    }
    expect(run("--max-read-ms=2147483647").rc).toBe(0);
  });
  test("2147483647 and an absent flag are accepted", () => {
    expect(run("--max-read-ms", "2147483647").rc).toBe(0);
    expect(run().rc).toBe(0);
  });
});
