// The CI jobs run the test files in the split of test/shards.json (scripts/shards.ts), not Bun's own
// --shard, so a file left out of the list or named twice must fail here instead of dropping out of CI.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { SHARDS, assignShard, discoverTests, readList } from "../scripts/shards";

const root = join(import.meta.dir, "..");

test("every test file is listed in exactly one shard, and the list names no missing file", () => {
  // Fails on: the `count !== 1` check in this test (a file named twice or never) and the `discovered.includes` check for a stale entry.
  const discovered = discoverTests(root);
  const list = readList(root);
  const seen = new Map<string, number>();
  for (const files of Object.values(list)) for (const f of files) seen.set(f, (seen.get(f) ?? 0) + 1);
  const wrong = discovered.filter((f) => seen.get(f) !== 1);
  const stale = [...seen.keys()].filter((f) => !discovered.includes(f));
  expect({ wrong, stale }).toEqual({ wrong: [], stale: [] });
  expect(Object.keys(list).sort()).toEqual(Array.from({ length: SHARDS }, (_, i) => String(i + 1)));
});

test("a file missing from the list still runs, in exactly one shard", () => {
  // Fails on: the unlisted filter in assignShard (a new file would run in no shard) or its modulo (it would run in two).
  const list = { "1": ["a.test.ts"], "2": ["b.test.ts"], "3": [] };
  const discovered = ["a.test.ts", "b.test.ts", "n1.test.ts", "n2.test.ts", "n3.test.ts", "n4.test.ts"];
  const runs = [1, 2, 3].map((s) => assignShard(list, discovered, s));
  expect(runs).toEqual([
    ["a.test.ts", "n1.test.ts", "n4.test.ts"],
    ["b.test.ts", "n2.test.ts"],
    ["n3.test.ts"],
  ]);
});

test("a listed file that no longer exists is not passed to bun", () => {
  // Fails on: the `discovered.includes` filter in assignShard (bun would be handed a path that is gone).
  expect(assignShard({ "1": ["gone.test.ts", "a.test.ts"] }, ["a.test.ts"], 1)).toEqual(["a.test.ts"]);
});

test("the CLI prints each shard's files as ./ paths and the shards together cover every test file once", async () => {
  // Fails on: the ./ prefix in the CLI output (bun would treat a bare name as a substring filter) or a shard that prints a different set.
  const all: string[] = [];
  for (let s = 1; s <= SHARDS; s++) {
    const p = Bun.spawn(["bun", join(root, "scripts", "shards.ts"), String(s)], { stdout: "pipe", cwd: root });
    const out = (await new Response(p.stdout).text()).trim();
    await p.exited;
    const files = out.split(" ");
    expect(files.every((f) => f.startsWith("./test/") || f.startsWith("./eval/") || f.startsWith("./src/") || f.startsWith("./scripts/"))).toBe(true);
    all.push(...files.map((f) => f.slice(2)));
  }
  expect(all.sort()).toEqual(discoverTests(root));
});
