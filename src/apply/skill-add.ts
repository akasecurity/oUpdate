// `oupdate skills add <folder|git address>` (OUP-822): a skill is fetched into memory, checked and read, and only then written into the agent's
// skills folder. What is written is the tree that was read, never the source again, and its hash is compared after. Run by hand only.
// Anything that stops the reading (no signed-in reader, no answer) installs nothing.

import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { stripTerminal, type Reviewer } from "../review.ts";
import { chunkedReview } from "./chunked.ts";
import type { Exec } from "./exec.ts";
import { fetchCommit, treeDiff, treeHash, unreadHold } from "./extensions/lane.ts";
import { hiddenIn, hiddenText, skillCount } from "./hidden-text.ts";
import type { CheckArgs } from "./skill-check.ts";
import { head, TAIL } from "./skill-prompt.ts";
import { flagFor, keep } from "./skill-check.ts";
import { readTreeAt, type TreeEntry } from "./tree.ts";

export interface AddArgs {
  /** A folder, or a git address. */
  source: string;
  /** The skill's folder inside the source. */
  path?: string;
  /** A branch, tag or commit of a git source; its default branch when absent. */
  ref?: string;
  /** The installed folder's name; the source folder's name when absent. */
  name?: string;
  /** The agent's skills folder. */
  into: string;
  stateDir: string;
}
export interface AddDeps {
  exec: Exec;
  reader: Reviewer;
  out: (line: string) => void;
  now?: () => Date;
}
export interface SkillRecord {
  name: string;
  dir: string;
  source: string;
  path?: string;
  commit?: string;
  /** treeHash of what was read and installed. */
  tree: string;
  at: string;
  reader: string;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RECORD = "skills.json";
/** A reader that hangs would leave the command waiting for ever; one part of a skill takes seconds. */
const READ_MS = 600_000;
/** Git transports that only read: `ext::` and the like run a command. */
const TRANSPORTS = "file:git:http:https:ssh";

export class Refusal extends Error {}
export const line = (s: string) => stripTerminal(s.replace(/\s+/g, " ")).slice(0, 300);

/** The signed-in Claude Code reading a prompt as data: no tools, no settings, no MCP servers, an empty folder. Print mode opens an @path in its
 *  prompt and sends the file, whatever those flags say; CLAUDE_CODE_DISABLE_ATTACHMENTS stops that (seen on 2.1.358). */
export function claudeReader(exec: Exec): Reviewer {
  return {
    name: "claude",
    async review(prompt) {
      const cwd = mkdtempSync(join(tmpdir(), "oupdate-read-"));
      // A stop by signal exits without reaching the finally.
      const drop = () => rmSync(cwd, { recursive: true, force: true });
      process.once("exit", drop);
      try {
        const argv = ["claude", "-p", "--safe-mode", "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence",
          "--system-prompt", "You review text you are given. You have no tools.", "--output-format", "text"];
        const r = await exec(argv, { cwd, env: { CLAUDE_CODE_DISABLE_ATTACHMENTS: "1" }, stdin: prompt, timeoutMs: READ_MS, soft: true });
        if (r.timedOut) throw new Error("claude did not answer in time");
        if (r.rc !== 0) throw new Error(`claude exit ${r.rc}: ${line(r.err.trim() || r.out.trim())}`);
        return r.out;
      } finally {
        process.off("exit", drop);
        drop();
      }
    },
  };
}

const USAGE_FLAGS = ["--name", "--ref", "--path", "--into", "--state-dir"] as const;
export const SKILLS_USAGE =
  "usage: oupdate skills add <folder|git address> [--path DIR] [--ref REF] [--name NAME] [--into DIR] [--state-dir DIR]\n       oupdate skills check [--dir DIR]... [--state-dir DIR]";

/** The arguments of `oupdate skills`; undefined when they are no command. */
export function parseSkillsArgs(argv: string[], env: Record<string, string | undefined>, home: string): AddArgs | CheckArgs | undefined {
  const claude = join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "skills");
  if (argv[0] === "check") {
    const dirs: string[] = [];
    let stateDir = join(home, ".oupdate");
    for (let i = 1; i < argv.length; i += 2) {
      const [flag, value] = [argv[i]!, argv[i + 1]];
      if ((flag !== "--dir" && flag !== "--state-dir") || value === undefined || value.startsWith("--")) return undefined;
      if (flag === "--dir") dirs.push(resolve(value));
      else stateDir = value;
    }
    return { verb: "check", dirs: dirs.length ? dirs : [claude, join(home, ".codex", "skills"), join(home, ".agents", "skills")], stateDir: resolve(stateDir) };
  }
  const [verb, source, ...rest] = argv;
  if (verb !== "add" || !source || source.startsWith("-")) return undefined;
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, value] = [rest[i]!, rest[i + 1]];
    if (!(USAGE_FLAGS as readonly string[]).includes(flag) || value === undefined || value.startsWith("--")) return undefined;
    flags[flag] = value;
  }
  return {
    source,
    ...(flags["--ref"] !== undefined ? { ref: flags["--ref"] } : {}),
    ...(flags["--path"] !== undefined ? { path: flags["--path"] } : {}),
    ...(flags["--name"] !== undefined ? { name: flags["--name"] } : {}),
    into: resolve(flags["--into"] ?? claude),
    stateDir: resolve(flags["--state-dir"] ?? join(home, ".oupdate")),
  };
}

const isGit = (source: string) => source.includes("://") || source.includes("::") || /^[\w.-]+@[\w.-]+:/.test(source) || source.endsWith(".git");

/** An address as it is recorded: no password or token. */
const withoutSecret = (address: string) =>
  address.replace(/^(https?:\/\/)[^/?#]*@/i, "$1").replace(/^([a-z][\w+.-]*:\/\/[^/?#@:]*):[^/?#]*@/i, "$1@");

/** The folder `path` names below `root`, every step of it a plain folder. */
export function below(root: string, path: string | undefined, what = "--path"): string {
  if (path === undefined) return root;
  const steps = path.replace(/\/+$/, "").split("/");
  if (path.startsWith("/") || steps.some((s) => s === "" || s === "." || s === ".." || s === ".git")) throw new Refusal(`${what} is not a folder inside the source: ${line(path)}`);
  let p = root;
  for (const s of steps) {
    p = join(p, s);
    if (!lstatSync(p, { throwIfNoEntry: false })?.isDirectory()) throw new Refusal(`there is no folder ${line(path)} in the source`);
  }
  return p;
}

/** A git source at one commit, checked out under `stage`. */
export async function fetchGit(d: AddDeps, a: AddArgs, stage: string, noun = "the skill's folder"): Promise<{ root: string; commit: string }> {
  const run = async (argv: string[], o: { env?: Record<string, string> } = {}) => {
    const r = await d.exec(argv, { ...o, env: { ...o.env, GIT_ALLOW_PROTOCOL: TRANSPORTS, GIT_TERMINAL_PROMPT: "0" }, soft: true });
    return { rc: r.timedOut ? ("timeout" as const) : r.rc, out: r.out, err: r.err };
  };
  let commit = a.ref !== undefined && /^[0-9a-f]{40}$/.test(a.ref) ? a.ref : undefined;
  if (!commit) {
    const ref = a.ref ?? "HEAD";
    const r = await run(["git", "ls-remote", "--", a.source]);
    if (r.rc !== 0) throw new Refusal(`git could not read the address: ${line(r.err)}`);
    const refs = new Map(r.out.split("\n").map((l) => l.split("\t")).filter((p) => p.length === 2).map(([sha, name]) => [name!, sha!]));
    commit = [ref, `refs/tags/${ref}^{}`, `refs/tags/${ref}`, `refs/heads/${ref}`].map((n) => refs.get(n)).find(Boolean);
    if (!commit) throw new Refusal(`the repository has no ref ${line(ref)}`);
  }
  const repo = join(stage, "repo");
  const why = await fetchCommit(run, repo, { url: a.source, commit });
  if (why) throw new Refusal(why);
  // A submodule's files are not in the fetch: the folder that was read would not be the skill.
  const listed = await run(["git", `--git-dir=${repo}.git`, "ls-tree", "-r", "-z", commit, "--", a.path ?? "."]);
  if (listed.rc !== 0) throw new Refusal("git could not list the commit");
  // On a filesystem that ignores case the folder is found under another spelling, and git then lists nothing of it, submodules included.
  if (!listed.out) throw new Refusal(`the commit has no folder spelled ${line(a.path ?? ".")}`);
  if (listed.out.split("\0").some((e) => e.startsWith("160000 "))) throw new Refusal(`${noun} holds a submodule`);
  return { root: repo, commit };
}

/** A skill's text files an agent loads names from: at the top and, for some agents, in any folder below. */
const skillMds = (files: Map<string, TreeEntry>) =>
  [...files].flatMap(([p, e]) => (e.kind === "file" && /(^|\/)skill\.md$/i.test(p) ? [{ path: p, text: new TextDecoder().decode(e.bytes) }] : []));

type Front = { kind: "none" } | { kind: "unreadable" } | { kind: "read"; block: string; value: Record<string, unknown> };

/**
 * A SKILL.md's frontmatter. Agents differ in how lenient they are, so only one exact form is read: a first line `---`, a closing line `---`, a
 * YAML mapping between them. Anything else that starts like frontmatter is "unreadable", and held: what an agent makes of it is not known.
 */
function frontmatter(text: string): Front {
  const t = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!t.trimStart().startsWith("---")) return { kind: "none" };
  const m = /^---\n(?:([\s\S]*?)\n)??---[ \t]*(?:\n|$)/.exec(t);
  const block = m?.[1] ?? "";
  if (!m || block.split("\n").some((l) => l.trimStart().startsWith("---"))) return { kind: "unreadable" };
  try {
    const v = Bun.YAML.parse(block) ?? {};
    return typeof v === "object" && !Array.isArray(v) ? { kind: "read", block, value: v as Record<string, unknown> } : { kind: "unreadable" };
  } catch {
    return { kind: "unreadable" };
  }
}

/** The \x, \u, \U and \e escapes of a text as their characters, whatever quotes stand around them. */
const unescaped = (s: string) =>
  s.replace(/\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|(e))/g, (all, x, u, U, e) => {
    const n = e ? 0x1b : parseInt(x ?? u ?? U, 16);
    return n <= 0x10ffff ? String.fromCodePoint(n) : all;
  });

/** Every string in a decoded value, keys included; each object once, as anchors can point back. */
export function strings(v: unknown, seen = new Set<object>()): string[] {
  if (typeof v === "string") return [v];
  if (!v || typeof v !== "object" || seen.has(v)) return [];
  seen.add(v);
  return Object.entries(v).flatMap(([k, x]) => [k, ...strings(x, seen)]);
}

/** Why a tree is not one to read and copy, or undefined. `folder` is the name the agent will list it by. */
export function refused(files: Map<string, TreeEntry>, folder: string): string | undefined {
  if (/[\p{Cc}\u2028\u2029]/u.test(folder)) return "a control character in the skill's folder name";
  if (files.get("SKILL.md")?.kind !== "file") return "there is no SKILL.md: this is no skill folder";
  for (const [p, e] of files) {
    // A path is written into the prompt as it is: one with a line break would write lines of its own there.
    if (/[\p{Cc}\u2028\u2029]/u.test(p)) return `a control character in a file name: ${line(p.replace(/[\p{Cc}\u2028\u2029]/gu, "?"))}`;
    // A link's target is not part of what is read, and can lead anywhere.
    if (e.kind === "link") return `${line(p)} is a link`;
    if (e.mode & 0o7000 || (e.mode & (e.kind === "dir" ? 0o700 : 0o400)) !== (e.kind === "dir" ? 0o700 : 0o400)) return `${line(p)} has special permission bits`;
  }
  // The reader sees a folder's name only in the paths of the files below it. One with none would be installed, and listed by an agent, unread.
  const named = new Set<string>();
  for (const [p, e] of files) if (e.kind === "file") for (let i = p.indexOf("/"); i >= 0; i = p.indexOf("/", i + 1)) named.add(p.slice(0, i));
  const bare = [...files].filter(([p, e]) => e.kind === "dir" && p !== "." && !named.has(p)).map(([p]) => p).sort()[0];
  if (bare !== undefined) return `a folder with no file in it: ${line(bare)}`;
  const unread = unreadHold(new Map(), files);
  if (unread) return unread.detail;
  const hidden = hiddenText(files, folder);
  if (hidden) return `hidden text in ${line(hidden.path)} line ${hidden.line} (${hidden.points}): characters you do not see and an agent reads`;
  return frontmatterHidden(files, folder, skillMds(files));
}

/** Hidden text in the frontmatter of these markdown files as an agent decodes it, or "unreadable" frontmatter, as a reason; undefined when none. */
export function frontmatterHidden(files: Map<string, TreeEntry>, folder: string, mds: { path: string; text: string }[]): string | undefined {
  // An escape in the frontmatter is plain text in the file and the character itself to the agent.
  const count = skillCount(files, folder);
  for (const md of mds) {
    const front = frontmatter(md.text);
    if (front.kind === "unreadable") return `the frontmatter of ${line(md.path)} cannot be read the way an agent reads it`;
    if (front.kind === "none") continue;
    // The parsed values, and the escapes as written: a key given twice has one value here and may have the other for an agent.
    const decoded = [strings(front.value), [unescaped(front.block)]];
    const hit = hiddenIn(decoded[0]!) ?? hiddenIn(decoded[1]!) ?? count(front.block, decoded);
    if (hit) return `hidden text in the frontmatter of ${line(md.path)} as an agent decodes it (${hit})`;
  }
  return undefined;
}

export function records(stateDir: string): SkillRecord[] {
  const path = join(stateDir, RECORD);
  if (!existsSync(path)) return [];
  try {
    const list = (JSON.parse(readFileSync(path, "utf8")) as { skills?: unknown }).skills;
    if (Array.isArray(list)) return list as SkillRecord[];
  } catch {}
  throw new Refusal(`${path} cannot be read; fix it or remove it by hand`);
}

function writeRecord(stateDir: string, r: SkillRecord): void {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, RECORD);
  const next = `${path}.new-${process.pid}`;
  writeFileSync(next, JSON.stringify({ skills: [...records(stateDir).filter((x) => x.dir !== r.dir), r] }, null, 2) + "\n");
  renameSync(next, path);
}

const hashAt = (dir: string) => {
  const t = readTreeAt(dir);
  return t.ok ? treeHash(t.files) : undefined;
};

/** Writes the tree that was read into a new folder and renames it into place; the folder's hash is compared before and after. */
function install(files: Map<string, TreeEntry>, hash: string, into: string, name: string): string {
  mkdirSync(into, { recursive: true });
  const dest = join(into, name);
  // Beside the skills folder, not inside it, where the agent would take it for a skill.
  const tmp = mkdtempSync(join(dirname(realpathSync(into)), ".oupdate-new-"));
  try {
    const paths = [...files.keys()].filter((p) => p !== ".").sort();
    for (const p of paths) {
      const e = files.get(p)!;
      if (e.kind === "dir") mkdirSync(join(tmp, p));
      else if (e.kind === "file") writeFileSync(join(tmp, p), e.bytes, { flag: "wx" });
    }
    // Modes last, deepest first, and set outright so the umask has no say.
    for (const p of [...paths.reverse(), "."]) {
      const e = files.get(p)!;
      if (e.kind !== "link") chmodSync(join(tmp, p), e.mode);
    }
    if (hashAt(tmp) !== hash) throw new Refusal("the copy does not match what was read");
    if (lstatSync(dest, { throwIfNoEntry: false })) throw new Refusal(`${dest} appeared while the skill was read; it is left as it is`);
    renameSync(tmp, dest);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (hashAt(dest) !== hash) {
    rmSync(dest, { recursive: true, force: true });
    throw new Refusal("the installed folder does not match what was read, and was removed");
  }
  return dest;
}

export interface Read {
  /** "none": no reader gave a verdict, so the skill was not read. */
  verdict: "approve" | "flag" | "none";
  why: string;
  /** The first lines of a FLAG answer, as the reader gave them. */
  said: string[];
}

/** A name as one quoted line of the data the reader is given. */
const quoted = (s: string) => JSON.stringify(s).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

/** One skill's files and names read as data. `name` is its folder's. */
export async function readSkill(name: string, files: Map<string, TreeEntry>, asked: Reviewer, starting: (own: string, count: number) => void = () => {}): Promise<Read> {
  // The name the skill gives itself goes above the files, where the reader takes text for its instructions: only one that is a plain name.
  // The reader is told nothing else about where the skill came from.
  const md = files.get("SKILL.md") as { bytes: Uint8Array };
  const said = /^name:[ \t]*(.+)$/m.exec(new TextDecoder().decode(md.bytes))?.[1]?.trim();
  const own = said && NAME.test(said) ? said : NAME.test(name) ? name : "skill";
  let failure: string | undefined;
  let called = false;
  const reader: Reviewer = {
    name: asked.name,
    review: async (p, o) => {
      called = true;
      try {
        return await asked.review(p, o);
      } catch (e) {
        failure = e instanceof Error ? e.message : String(e);
        throw e;
      }
    },
  };
  // Every name the agent will see, as data: the folder's, and each SKILL.md's as it decodes (a description only where decoding changed it).
  const names = ["=== the names the agent lists this skill by (status: added) ===", `+folder name: ${quoted(name)}`];
  for (const f of skillMds(files)) {
    const front = frontmatter(f.text);
    if (front.kind !== "read") continue;
    const at = f.path === "SKILL.md" ? "" : ` in ${f.path}`;
    const { name: listed, description } = front.value;
    if (typeof listed === "string") names.push(`+name${at}: ${quoted(listed)}`);
    if (typeof description === "string" && !f.text.includes(description)) names.push(`+description${at}: ${quoted(description)}`);
  }
  starting(own, [...files.values()].filter((e) => e.kind === "file").length);
  const res = await chunkedReview(reader, {
    title: "Skill install review",
    label: own,
    upgrade: "(new) -> candidate",
    head: head(own),
    tail: TAIL,
    diff: `${names.join("\n")}\n${treeDiff(new Map(), files, "skill")}`,
    diffLabel: "The skill's files:",
    host: hostname(),
    notify: async () => true,
    words: "said",
  });
  if (res.approved) return { verdict: "approve", why: "", said: [] };
  // A skill too large to review is turned down before any reader sees it: that is no reader's verdict.
  if (!called) return { verdict: "none", why: line(res.reason ?? ""), said: [] };
  if (res.noVerdict) return { verdict: "none", why: failure ? line(failure) : "", said: [] };
  // The last answer the reader gave, as it gave it.
  const at = res.log.findLastIndex((l) => l.startsWith("┌─"));
  const lines = at < 0 ? [] : res.log.slice(at + 1).filter((l) => l.startsWith("│ ")).slice(0, 20).map((l) => stripTerminal(l.slice(2)));
  return { verdict: "flag", why: line(res.reason ?? "FLAG"), said: lines };
}

export async function addSkill(a: AddArgs, d: AddDeps): Promise<number> {
  const stage = mkdtempSync(join(tmpdir(), "oupdate-skill-"));
  const dropStage = () => rmSync(stage, { recursive: true, force: true });
  process.once("exit", dropStage);
  try {
    const git = isGit(a.source);
    const name = a.name ?? basename((a.path ?? (git ? a.source : resolve(a.source))).replace(/\/+$/, "")).replace(/\.git$/, "");
    if (!NAME.test(name)) throw new Refusal(`not a folder name for a skill: "${line(name)}" (give one with --name)`);
    const dest = join(a.into, name);
    if (lstatSync(dest, { throwIfNoEntry: false })) throw new Refusal(`${dest} is already there; updating a skill is not built yet`);
    records(a.stateDir);

    let commit: string | undefined;
    let root: string;
    if (git) ({ root, commit } = await fetchGit(d, a, stage));
    else {
      root = resolve(a.source);
      if (!statIsDir(root)) throw new Refusal(`${line(a.source)} is neither a folder nor a git address`);
    }
    const tree = readTreeAt(below(root, a.path), git ? "candidate" : "checkout");
    if (!tree.ok) throw new Refusal(`the skill could not be read: ${line(tree.why)}`);
    const why = refused(tree.files, name);
    if (why) throw new Refusal(why);
    const hash = treeHash(tree.files);
    const flagged = flagFor(a.stateDir, hash);
    if (flagged !== undefined) throw new Refusal(`held by an earlier check: ${flagged} (kept in ${join(a.stateDir, "skill-checks.json")}; to have it read again, remove that entry)`);

    const read = await readSkill(name, tree.files, d.reader, (own, count) => d.out(`reading ${own}: ${count} file(s), with ${d.reader.name}`));
    if (read.verdict === "none") throw new Refusal(`no reader gave a verdict, so it was not read${read.why ? `: ${read.why}` : ""}`);
    if (read.verdict === "flag") {
      for (const l of read.said) d.out(`  ${l}`);
      // Kept for the tree, as `skills check` keeps it: asking again does not turn a FLAG into an approval. The reader's own reason: its first line that is not the verdict word.
      const why = read.said.find((l) => l.trim() && !/^\W*FLAG\W*$/.test(l))?.trim().slice(0, 300) ?? read.why;
      try {
        keep(a.stateDir, { folder: name, tree: hash, verdict: "flag", why, at: (d.now?.() ?? new Date()).toISOString(), reader: d.reader.name });
      } catch (e) {
        d.out(`the FLAG could not be kept (${line(e instanceof Error ? e.message : String(e))}): a later run reads it again`);
      }
      throw new Refusal(`held by the reader: ${read.why}`);
    }

    install(tree.files, hash, a.into, name);
    try {
      writeRecord(a.stateDir, { name, dir: dest, source: git ? withoutSecret(a.source) : root, ...(a.path !== undefined ? { path: a.path } : {}), ...(commit ? { commit } : {}), tree: hash, at: (d.now?.() ?? new Date()).toISOString(), reader: d.reader.name });
    } catch (e) {
      // An install with no record would pass for one nobody read.
      rmSync(dest, { recursive: true, force: true });
      throw new Refusal(`the record could not be written, so the skill was removed: ${e instanceof Error ? e.message : String(e)}`);
    }
    d.out(`installed ${name} in ${dest} (tree ${hash})`);
    return 0;
  } catch (e) {
    d.out(`not installed: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  } finally {
    process.off("exit", dropStage);
    dropStage();
  }
}

function statIsDir(path: string): boolean {
  try {
    return lstatSync(realpathSync(path)).isDirectory();
  } catch {
    return false;
  }
}
