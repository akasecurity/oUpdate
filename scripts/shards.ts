// Splits the test files across the CI test jobs. test/shards.json lists the files of each shard,
// balanced from measured per-file times. A test file the list does not name still runs: it goes to a
// shard by its place among the unlisted files, so a new file cannot fall out of every shard. The test
// in test/shards.test.ts fails until the new file is added to the list.
// Usage: bun test $(bun scripts/shards.ts <shard>)

import { readFileSync } from "node:fs";
import { join } from "node:path";

export const SHARDS = 3;

const TEST_FILE = /[._](test|spec)\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/;

export type ShardList = Record<string, string[]>;

export function discoverTests(root: string): string[] {
  const out: string[] = [];
  for (const rel of new Bun.Glob("**/*").scanSync({ cwd: root, onlyFiles: true })) {
    if (rel.split("/").includes("node_modules")) continue;
    if (TEST_FILE.test(rel)) out.push(rel);
  }
  return out.sort();
}

export function assignShard(list: ShardList, discovered: string[], shard: number): string[] {
  const listed = new Set(Object.values(list).flat());
  const own = (list[String(shard)] ?? []).filter((f) => discovered.includes(f));
  const unlisted = discovered.filter((f) => !listed.has(f));
  return [...own, ...unlisted.filter((_, i) => (i % SHARDS) + 1 === shard)];
}

export function readList(root: string): ShardList {
  return JSON.parse(readFileSync(join(root, "test", "shards.json"), "utf8")) as ShardList;
}

if (import.meta.main) {
  const shard = Number(process.argv[2]);
  if (!Number.isInteger(shard) || shard < 1 || shard > SHARDS) {
    console.error(`usage: bun scripts/shards.ts <1..${SHARDS}>`);
    process.exit(2);
  }
  const root = join(import.meta.dir, "..");
  const files = assignShard(readList(root), discoverTests(root), shard);
  console.log(files.map((f) => "./" + f).join(" "));
}
