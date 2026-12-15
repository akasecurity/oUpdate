// The agent skills inventory (OUP-482): which skill folders (<dir>/<name>/SKILL.md) a host has and what each holds, read-only. One host's report is `host <name> kind=skills`, then
//   skills <dir> skill <name> tree=<sha12> files=<n> version=<SKILL.md frontmatter version|->
//   skills <dir> skill <name> link=<target> kind=symlink     a skill installed as a symlink: the target text only, never followed
//   skills <dir> notskill <name> tree=<sha12> files=<n>   a folder with no SKILL.md file of its own (its content is still hashed)
//   skills <dir> notskill <name>                 anything in the folder that is not a folder or link (a plain file, a FIFO)
//   skills <dir> absent                          the folder does not exist (a host need not have one)
//   skills <dir> empty                           the folder exists and holds nothing
//   skills <dir> unreadable <what>               a folder that cannot be listed, or a skill folder whose tree cannot be read (a FIFO or device in it, over the file or size cap)
// and `end <n>`. The tree hash covers file bytes and the execute bit, a link by its target (never followed), each entry as one JSON line (no
// name or target can make two trees print the same hash). Dot folders (.system) are skills like any other. Values are escaped with plugin-inventory.ts's one-to-one escape, and `pluginDrift` (there) compares the saved reports of several hosts.

import { oneWord, folderLabel } from "./plugin-inventory.ts";
import type { Tree, TreeEntry } from "./tree.ts";

export interface SkillsFs {
  /** A path as the skills folder it should be: a folder, missing (not found), or anything else (a permission error, a plain file). */
  kind(p: string): Promise<"dir" | "absent" | "error">;
  /** Is p a folder (not followed through a link)? */
  isDir(p: string): Promise<boolean>;
  /** The names in a folder; undefined when it is not a folder or cannot be listed. */
  listDir(p: string): Promise<string[] | undefined>;
  /** The target of a symlink at p (never followed) as the bytes it holds, or as text; undefined when p is not a symlink. */
  link(p: string): Promise<string | Uint8Array | undefined>;
  /** The tree of a folder, read without following links, regular files only, capped (readTreeAt). */
  tree(p: string): Tree;
}

/** A version value as written, or `unparsed` for a form this reader does not take (empty, a block scalar, a list or map, an anchor or tag). */
function versionValue(raw: string): string {
  const v = raw.replace(/(^|[ \t])#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2");
  return !v || v === "-" || /^[|>\[{&*!]/.test(v) ? "unparsed" : v;
}

/** The items of a flow mapping body split at top-level commas (a comma inside quotes or a deeper {} or [] does not split). */
function splitFlow(body: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let quote = "";
  let cur = "";
  for (const c of body) {
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth--;
    else if (c === "," && depth === 0) {
      items.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  items.push(cur);
  return items;
}

/**
 * The version of a SKILL.md's frontmatter block: a top-level `version:`, else `version:` one level under `metadata:` (block or `{version: 1}` flow form; a deeper key such as
 * metadata.deps.version does not count); undefined when neither (nothing outside the block counts); `unparsed` when it is written in a form this reader does not take.
 */
export function frontmatterVersion(text: string): string | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!m) return undefined;
  let top: string | undefined;
  let nested: string | undefined;
  let inMeta = false;
  let childIndent: string | undefined;
  for (const line of m[1]!.split(/\r?\n/)) {
    if (line.startsWith("#")) continue;
    if (/^\S/.test(line)) {
      inMeta = false;
      childIndent = undefined;
      const flow = /^metadata[ \t]*:[ \t]*\{(.*)\}[ \t]*(?:#.*)?$/.exec(line);
      if (flow) {
        for (const item of splitFlow(flow[1]!)) {
          const f = /^[ \t]*version[ \t]*:(.*)$/.exec(item);
          if (f && nested === undefined) nested = versionValue(f[1]!);
        }
      } else inMeta = /^metadata[ \t]*:[ \t]*(?:#.*)?$/.test(line);
      const t = /^version[ \t]*:(.*)$/.exec(line);
      if (t && top === undefined) top = versionValue(t[1]!);
    } else if (inMeta && line.trim() && !line.trim().startsWith("#")) {
      const indent = /^[ \t]*/.exec(line)![0];
      childIndent ??= indent;
      const t = indent === childIndent ? /^[ \t]*version[ \t]*:(.*)$/.exec(line) : null;
      if (t && nested === undefined) nested = versionValue(t[1]!);
    }
  }
  return top ?? nested;
}

const enc = new TextEncoder();
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
/**
 * A link target as one word of the report, from its bytes: each valid UTF-8 character as oneWord writes it, each byte that is not part of one as \xNN. A backslash is already
 * written \\, so a real `\xff` in a target (printed \\xff) never prints like the byte 0xff, and two targets that differ never print alike.
 */
function targetWord(t: string | Uint8Array): string {
  if (typeof t === "string") return oneWord(t);
  if (!t.length) return oneWord("");
  const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let out = "";
  for (let i = 0; i < t.length; ) {
    let done = false;
    for (let n = 1; n <= 4 && i + n <= t.length && !done; n++) {
      try {
        out += oneWord(strict.decode(t.subarray(i, i + n)));
        i += n;
        done = true;
      } catch {
        /* a longer sequence, or not UTF-8 at all */
      }
    }
    if (!done) out += `\\x${t[i]!.toString(16).padStart(2, "0")}`, i++;
  }
  return out;
}
const sha256Hex = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");
/** The tree hash: file bytes and the execute bit, a link by its target, folders ignored, no file left out. Each entry is one JSON array on its own line, so no path or link target (a newline, a space) can make two different trees hash alike. */
function skillTreeHash(files: Map<string, TreeEntry>): string {
  const lines: { key: Uint8Array; line: string }[] = [];
  for (const [rel, e] of files) {
    if (rel === "." || e.kind === "dir") continue;
    lines.push({ key: enc.encode(rel), line: JSON.stringify(e.kind === "link" ? ["l", hex(e.raw ?? enc.encode(e.target)), rel] : ["f", e.mode & 0o100 ? "x" : "-", sha256Hex(e.bytes), rel]) });
  }
  lines.sort((a, b) => Buffer.compare(a.key, b.key));
  return sha256Hex(enc.encode(lines.map((l) => l.line).join("\n")));
}

export async function skillsLines(fs: SkillsFs, o: { host: string; dirs: string[] }): Promise<string[]> {
  const out = [`host ${oneWord(o.host)} kind=skills`];
  // Keep a lone "/" (`--dir //` is the root, not the empty name).
  const dirs = o.dirs.map((raw) => raw.replace(/(.)\/+$/, "$1"));
  const labels = dirs.map(folderLabel);
  for (const [i, dir] of dirs.entries()) {
    const at = `skills ${oneWord(dir)}`;
    // Two folders that end in the same two steps would share report rows: say so, never merge them.
    if (labels.filter((l) => l === labels[i]).length > 1) {
      out.push(`${at} unreadable ambiguous folder: another folder given ends in the same two steps`);
      continue;
    }
    const kind = await fs.kind(dir);
    if (kind === "absent") {
      out.push(`${at} absent`);
      continue;
    }
    const names = kind === "dir" ? await fs.listDir(dir) : undefined;
    if (!names) {
      out.push(`${at} unreadable cannot be read`);
      continue;
    }
    if (!names.length) {
      out.push(`${at} empty`);
      continue;
    }
    for (const name of [...names].sort()) {
      const sub = `${dir === "/" ? "" : dir}/${name}`;
      // A skill installed as a link is its own row: the target text is the fact (it is never followed, so there is no tree hash and a dangling link prints the same).
      const target = await fs.link(sub);
      if (target !== undefined) {
        out.push(`${at} skill ${oneWord(name)} link=${targetWord(target)} kind=symlink`);
        continue;
      }
      if (!(await fs.isDir(sub))) {
        out.push(`${at} notskill ${oneWord(name)}`); // a plain file, FIFO or the like: not a skill folder, and still a row
        continue;
      }
      const t = fs.tree(sub);
      if (!t.ok) {
        out.push(`${at} unreadable ${oneWord(name)} ${oneWord(t.why)}`);
        continue;
      }
      const md = t.files.get("SKILL.md");
      const files = [...t.files.values()].filter((e) => e.kind !== "dir").length;
      if (!md || md.kind !== "file") {
        // A folder with no SKILL.md of its own (Codex's .system holds skills one level down; SKILL.md may be a link) still carries its content: the hash compares it.
        out.push(`${at} notskill ${oneWord(name)} tree=${skillTreeHash(t.files).slice(0, 12)} files=${files}`);
        continue;
      }
      const version = frontmatterVersion(new TextDecoder().decode(md.bytes));
      out.push(`${at} skill ${oneWord(name)} tree=${skillTreeHash(t.files).slice(0, 12)} files=${files} version=${version === undefined ? "-" : oneWord(version)}`);
    }
  }
  out.push(`end ${out.length - 1}`);
  return out;
}
