// readTreeAt with per-call limits (OUP-651): the defaults are unchanged, a raised limit reads a bigger tree, a tree over the limit in force is still refused and the message names that limit.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realFs } from "../../src/apply/fs.ts";
import { readTreeAt, TREE_CEILING_BYTES, TREE_CEILING_FILES, TREE_MAX_BYTES, TREE_MAX_FILES } from "../../src/apply/tree.ts";

const withDir = (n: number, fn: (d: string) => void) => {
  const d = mkdtempSync(join(tmpdir(), "tl651-"));
  try {
    for (let i = 0; i < n; i++) writeFileSync(join(d, `f${i}`), "");
    fn(d);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
};

describe("readTreeAt limits", () => {
  test("constants: default 5000 files / 64 MiB, ceiling 20000 / 200 MiB", () => {
    // Fails on: the four constants in tree.ts.
    expect([TREE_MAX_FILES, TREE_MAX_BYTES, TREE_CEILING_FILES, TREE_CEILING_BYTES]).toEqual([5000, 67108864, 20000, 209715200]);
  });
  test("a file limit: a tree above the default but below the key is read; at the key it is refused with the key's number; no limits keeps the default", () => {
    // Fails on: `files.size >= maxFiles` in readTreeAt and the message built from the limit in force.
    withDir(TREE_MAX_FILES + 5, (d) => {
      const def = readTreeAt(d, "candidate");
      expect(def.ok).toBe(false);
      expect(!def.ok && def.why).toBe(`more than ${TREE_MAX_FILES} files or ${TREE_MAX_BYTES} bytes`);
      const raised = readTreeAt(d, "candidate", { maxFiles: 6000 });
      expect(raised.ok).toBe(true);
      expect(raised.ok && raised.files.size).toBe(TREE_MAX_FILES + 5 + 1);
      const tight = readTreeAt(d, "candidate", { maxFiles: 5004 });
      expect(!tight.ok && tight.why).toBe(`more than 5004 files or ${TREE_MAX_BYTES} bytes`);
    });
  });
  test("a file limit counts the root entry: n files are refused at a limit of n and read at n + 1", () => {
    // Fails on: `files.size >= maxFiles` in the file branch of readTreeAt turned into `>`.
    withDir(5, (d) => {
      const at = readTreeAt(d, "candidate", { maxFiles: 5 });
      expect(!at.ok && at.why).toBe(`more than 5 files or ${TREE_MAX_BYTES} bytes`);
      expect(readTreeAt(d, "candidate", { maxFiles: 6 }).ok).toBe(true);
    });
  });
  test("a byte limit: a file above the default but below the key is read; over the key it is refused naming the key", () => {
    // Fails on: `bytes > maxBytes` in readTreeAt.
    withDir(1, (d) => {
      truncateSync(join(d, "f0"), TREE_MAX_BYTES + 1);
      expect(readTreeAt(d, "candidate").ok).toBe(false);
      expect(readTreeAt(d, "candidate", { maxBytes: TREE_MAX_BYTES + 1 }).ok).toBe(true);
      const over = readTreeAt(d, "candidate", { maxBytes: TREE_MAX_BYTES + 1000 });
      expect(over.ok).toBe(true);
      truncateSync(join(d, "f0"), TREE_MAX_BYTES + 1001);
      const over2 = readTreeAt(d, "candidate", { maxBytes: TREE_MAX_BYTES + 1000 });
      expect(!over2.ok && over2.why).toBe(`more than ${TREE_MAX_FILES} files or ${TREE_MAX_BYTES + 1000} bytes`);
    });
  });
  test("the real fs passes the limits to the walk", async () => {
    // Fails on: realFs.readTree in fs.ts dropping its third argument.
    const d = mkdtempSync(join(tmpdir(), "tl651-"));
    try {
      for (let i = 0; i < 12; i++) writeFileSync(join(d, `f${i}`), "");
      expect((await realFs.readTree!(d, "candidate", { maxFiles: 5 })).ok).toBe(false);
      expect((await realFs.readTree!(d, "candidate", { maxFiles: 50 })).ok).toBe(true);
      expect((await realFs.readTree!(d, "candidate")).ok).toBe(true);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
