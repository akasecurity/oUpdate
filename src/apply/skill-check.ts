// `oupdate skills check` (OUP-822 condition 5): `skills add` guards only what goes through it. This walks the agents' skills folders and reads
// each skill that was copied in some other way, or changed since it was installed. It reports and changes nothing in them. Run by hand: no
// schedule is installed.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Reviewer } from "../review.ts";
import { treeHash } from "./extensions/lane.ts";
import { readSkill, records, refused } from "./skill-add.ts";
import { readTreeAt } from "./tree.ts";

export interface CheckArgs {
  verb: "check";
  /** The agents' skills folders. */
  dirs: string[];
  stateDir: string;
}
export interface CheckDeps {
  reader: Reviewer;
  out: (line: string) => void;
  now?: () => Date;
}
/** A reader's verdict on one tree under one folder name, so each is read once. "Not read" is never kept. */
export interface Verdict {
  folder: string;
  tree: string;
  verdict: "approve" | "flag";
  why: string;
  at: string;
  reader: string;
}

const CHECKS = "skill-checks.json";
// A folder name goes to the terminal: nothing that could write a line of its own or hide one.
const shown = (s: string) => s.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "?");

function verdicts(stateDir: string): Verdict[] {
  const path = join(stateDir, CHECKS);
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return [];
  try {
    const list = (JSON.parse(readFileSync(path, "utf8")) as { checks?: unknown }).checks;
    if (Array.isArray(list)) return list as Verdict[];
  } catch {}
  // It holds the FLAGs: read as empty they would stop holding, and the next write would drop them.
  throw new Error(`${path} cannot be read; fix it or remove it by hand`);
}

/** Why a check flagged this tree, under whatever folder name; `skills add` holds it too. */
export const flagFor = (stateDir: string, tree: string) => verdicts(stateDir).find((v) => v.tree === tree && v.verdict === "flag")?.why;

export function keep(stateDir: string, v: Verdict): void {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, CHECKS);
  const next = `${path}.new-${process.pid}`;
  writeFileSync(next, JSON.stringify({ checks: [...verdicts(stateDir).filter((x) => x.tree !== v.tree || x.folder !== v.folder), v] }, null, 2) + "\n");
  renameSync(next, path);
}

/** 0 when every skill found is as installed or passed its reading; 1 when one is held or could not be read. */
export async function checkSkills(a: CheckArgs, d: CheckDeps): Promise<number> {
  let checked = 0;
  let bad = 0;
  const held = (dir: string, why: string) => (bad++, d.out(`HELD ${shown(dir)}: ${why}`));
  const unread = (dir: string, why: string) => (bad++, d.out(`NOT READ ${shown(dir)}: ${why}`));
  let installed: ReturnType<typeof records>;
  try {
    installed = records(a.stateDir);
    verdicts(a.stateDir);
  } catch (e) {
    d.out(e instanceof Error ? e.message : String(e));
    return 1;
  }
  for (const root of a.dirs) {
    let names: string[];
    try {
      names = readdirSync(root).sort();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      unread(root, "the folder cannot be listed");
      continue;
    }
    // Codex makes .system itself and keeps skills of its own in it: the folder is no skill, the folders in it are.
    const system = join(root, ".system");
    if (lstatSync(system, { throwIfNoEntry: false })?.isDirectory() && !existsSync(join(system, "SKILL.md"))) {
      try {
        names = names.flatMap((n) => (n === ".system" ? readdirSync(system).sort().map((x) => join(n, x)) : [n]));
      } catch {
        // It stays in the list, and is reported as a folder that cannot be read.
      }
    }
    for (const entry of names) {
      const dir = join(root, entry);
      const name = basename(entry);
      const st = lstatSync(dir, { throwIfNoEntry: false });
      if (!st) continue;
      if (!st.isDirectory() && !st.isSymbolicLink()) {
        // No skill folder, and `skills add` makes none such, but an agent can load it.
        if (/^skill\.md$/i.test(name)) (checked++, unread(dir, "a SKILL.md outside any skill folder"));
        continue;
      }
      checked++;
      // A link's target can lead anywhere and change without this folder changing.
      if (st.isSymbolicLink()) {
        unread(dir, "it is a link");
        continue;
      }
      const tree = readTreeAt(dir, "candidate");
      if (!tree.ok) {
        unread(dir, shown(tree.why));
        continue;
      }
      const hash = treeHash(tree.files);
      if (installed.some((r) => r.dir === dir && r.tree === hash)) {
        d.out(`ok ${shown(dir)}: as installed`);
        continue;
      }
      const why = refused(tree.files, name);
      if (why) {
        held(dir, why);
        continue;
      }
      // An approval is for the tree under its name; a flag stays with the tree under any.
      const kept = verdicts(a.stateDir).filter((v) => v.tree === hash);
      const before = kept.find((v) => v.folder === name) ?? kept.find((v) => v.verdict === "flag");
      if (before) {
        if (before.verdict === "flag") held(dir, before.why);
        else d.out(`ok ${shown(dir)}: read before`);
        continue;
      }
      const read = await readSkill(name, tree.files, d.reader);
      if (read.verdict === "none") {
        unread(dir, read.why || "no reader gave a verdict");
        continue;
      }
      // The reader's own reason: its first line that is not the verdict word.
      const why2 = read.said.find((l) => l.trim() && !/^\W*FLAG\W*$/.test(l))?.trim().slice(0, 300) ?? read.why;
      keep(a.stateDir, { folder: name, tree: hash, verdict: read.verdict, why: why2, at: (d.now?.() ?? new Date()).toISOString(), reader: d.reader.name });
      if (read.verdict === "flag") held(dir, why2);
      else d.out(`ok ${shown(dir)}: read now`);
    }
  }
  d.out(`${checked} skills checked, ${bad} held or not read`);
  return bad ? 1 : 0;
}
