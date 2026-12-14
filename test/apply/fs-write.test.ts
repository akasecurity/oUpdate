// realFs.writeFile: the file is synced before the rename and its directory after, so a crash never leaves an empty state file.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as nodeFs from "node:fs";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realFs } from "../../src/apply/fs.ts";

let dir = "";
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "fs-write-test-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("realFs.writeFile", () => {
  test("writes the text, leaves no temporary file, and syncs the file before the rename and the directory after it", async () => {
    // Fails on: the fsync of the temporary file and of the directory in realFs.writeFile (fs.ts): the state was renamed into place without being on disk.
    const sync = spyOn(nodeFs, "fsyncSync");
    const rename = spyOn(nodeFs, "renameSync");
    try {
      await realFs.writeFile(join(dir, "state.json"), '{"a":1}');
      const [file, directory] = sync.mock.invocationCallOrder;
      expect(sync).toHaveBeenCalledTimes(2);
      expect(rename).toHaveBeenCalledTimes(1);
      expect(file!).toBeLessThan(rename.mock.invocationCallOrder[0]!);
      expect(directory!).toBeGreaterThan(rename.mock.invocationCallOrder[0]!);
    } finally {
      sync.mockRestore();
      rename.mockRestore();
    }
    expect(readFileSync(join(dir, "state.json"), "utf8")).toBe('{"a":1}');
    expect(readdirSync(dir)).toEqual(["state.json"]);
  });
});

describe("realFs.isExecutable", () => {
  test("a regular file with an execute bit is executable, a directory, a pipe and a missing path are not", () => {
    const bin = join(dir, "tool");
    nodeFs.writeFileSync(bin, "#!/bin/sh\n");
    nodeFs.chmodSync(bin, 0o755);
    const plain = join(dir, "plain");
    nodeFs.writeFileSync(plain, "x");
    nodeFs.chmodSync(plain, 0o644);
    const pipe = join(dir, "pipe");
    Bun.spawnSync(["mkfifo", pipe]);
    nodeFs.chmodSync(pipe, 0o755);
    const link = join(dir, "link");
    nodeFs.symlinkSync(bin, link);
    return Promise.all([realFs.isExecutable(bin), realFs.isExecutable(link), realFs.isExecutable(plain), realFs.isExecutable(dir), realFs.isExecutable(pipe), realFs.isExecutable(join(dir, "none"))]).then((got) =>
      // Fails on: the stat check, which only left a directory out: a named pipe with an execute bit counted as a program.
      expect(got).toEqual([true, true, false, false, false, false]),
    );
  });
});
