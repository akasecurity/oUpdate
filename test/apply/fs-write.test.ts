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
