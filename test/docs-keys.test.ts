import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// AGENTS.md tells a setup agent to add only keys the README documents, and an unknown key in the apply config is an error:
// a key the parser accepts and the docs never name is a key nobody can use on purpose.
const root = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const docs = read("README.md") + "\n" + read("AGENTS.md");

test("every apply config key the parser accepts is named in the README or AGENTS.md", () => {
  // Fails on: a key added to KEYS in src/apply/config.ts without a README entry (or a README entry deleted).
  const src = read("src/apply/config.ts");
  const start = src.indexOf("const KEYS = new Set([");
  const block = src.slice(start, src.indexOf("]);", start));
  const keys = [...block.matchAll(/"([A-Za-z][A-Za-z0-9]*)"/g)].map((m) => m[1]!);
  expect(keys.length).toBeGreaterThan(40);
  const missing = keys.filter((k) => !new RegExp("`(?:apply\\.)?" + k + "[`\\[.\"]").test(docs));
  expect(missing).toEqual([]);
});

test("every oupdate command the CLI dispatches is named in the README", () => {
  // Fails on: a `cmd === "<name>"` branch in src/cli.ts whose `oupdate <name>` the README never shows.
  const cli = read("src/cli.ts");
  const cmds = [...new Set([...cli.matchAll(/cmd === "([a-z-]+)"/g)].map((m) => m[1]!))];
  expect(cmds).toContain("verdicts");
  expect(cmds.filter((c) => !read("README.md").includes(`oupdate ${c}`))).toEqual([]);
});
