// The generic extension lane: the steps every tool's extension updater shares, driven by an ExtensionAdapter that knows one
// tool's layout. Per root (a tool's config dir) the adapter reads the installed items and the version each one's source offers
// now; the lane then does the rest:
//   - a freshness entry (kind from the adapter, named "<root label>:<id>") per item behind, so the days behind show as for brew and npm;
//   - an own item is updated with the adapter's update command; any other is staged first (its source's copy, or a fetch of the
//     exact commit into <stateDir>/<adapter.stageDir>), its files, modes, directory modes and symlink targets diffed against the
//     installed copy and reviewed (chunkedReview); a symlink resolving out of the item holds it unreviewed;
//   - only an APPROVE, or a waiver for that candidate's tree hash (`oupdate waive add --eco <adapter.eco>`), updates it. The
//     installed record and tree are kept first; after the update attempt (a failed one too) the installed tree must hash to the
//     reviewed candidate, or the old install is put back (else the item is uninstalled) and the part FAILED;
//   - a verdict is kept per item and candidate hash in <stateDir>/<adapter.verdictFile>, so the same candidate is not reviewed
//     again (an APPROVE of another DIFF_FORMAT is); a changed candidate is.
// Every part is one "; "-separated piece of the root's summary row; a reason never carries "; " itself.

import { basename, join } from "node:path";
import type { Exec } from "../exec.ts";
import type { FreshKind, FreshSeen } from "../freshness.ts";
import type { Tree, TreeEntry, TreeLimits, TreeSide } from "../tree.ts";
import { renderLineDiff } from "../../linediff.ts";
import { findWaiver, parseWaiverList, sha256Hex, type Waiver } from "../../waiver.ts";

export interface LaneEnv {
  x: Exec;
  home: string;
  stateDir: string;
  dryRun: boolean;
  stopping: () => boolean;
  readText: (path: string) => Promise<string | undefined>;
  writeText: (path: string, text: string) => Promise<void>;
  /** A tree read; side says what it may leave out (tree.ts TreeSide). */
  readTree: (dir: string, side?: TreeSide, limits?: TreeLimits) => Promise<Tree>;
  /** The real path (symlinks resolved); undefined when it does not exist or cannot be read. */
  realpath: (path: string) => Promise<string | undefined>;
  /** One chunked review of an item's file diff; approved only on APPROVE of every chunk. */
  review: (a: { id: string; upgrade: string; head: string; tail: string; diff: string }) => Promise<{ approved: boolean; reason?: string; noVerdict?: true; spent?: true; findings?: string; calls?: number; partial?: true }>;
  notify: (text: string) => Promise<void | boolean>;
  host: string;
  log: string[];
  /** A strict read: undefined only for a file that does not exist; any other failure throws (readText cannot tell the two apart). Required: a lane without it checks nothing (its verdict store and the files it keeps could be read as missing and written over). */
  readState?: (path: string) => Promise<string | undefined>;
  /** The entries of a directory; undefined when it cannot be read. Only a root with a trailing "*" needs it. */
  listDir?: (path: string) => Promise<string[] | undefined>;
}

/** The env with every tree read taking the lane's maxFiles / maxBytes (the defaults when a lane sets none). */
export function withTreeLimits<E extends LaneEnv>(env: E, cfg: TreeLimits): E {
  if (cfg.maxFiles === undefined && cfg.maxBytes === undefined) return env;
  const lim: TreeLimits = { ...(cfg.maxFiles !== undefined ? { maxFiles: cfg.maxFiles } : {}), ...(cfg.maxBytes !== undefined ? { maxBytes: cfg.maxBytes } : {}) };
  return { ...env, readTree: (dir, side) => env.readTree(dir, side, lim) };
}

export interface LaneResult {
  /** One summary row text per root: "<label>: part; part". */
  rows: string[];
  /** A failure token per failed part, for last-run.json and the rc. */
  failed: string[];
  /** "<label>:<id>" of each item held by the review. */
  held: string[];
  /** The reason of each held item, by its name in `held`, for the status file. */
  why?: Map<string, string>;
  /** By held name: the reviewer's own risk lines, and whether a waiver releases the hold. By failed token: its line. */
  findings?: Map<string, string>;
  canAllow?: Map<string, boolean>;
  failText?: Map<string, string>;
  updated: { name: string; from: string; to: string }[];
  seen: FreshSeen[];
  /** Every root and source was read: an item's freshness entry not seen now is current. */
  complete: boolean;
}

/** One installed item as the lane needs it. */
export interface ExtItem {
  id: string;
  version: string;
  installPath: string;
  /** The directory the review, the hash check and the rollback cover, when it is wider than installPath (a shared node_modules). */
  tree?: string;
  commit?: string;
}
const treeOf = (i: ExtItem) => i.tree ?? i.installPath;

/** What a source offers now. own: the item's own source is yours: it updates unreviewed. */
export type ExtLatest =
  | { kind: "local"; version: string; dir: string; own: boolean; root: boolean }
  | { kind: "git"; version: string; url: string; ref?: string; commit: string; path?: string; byVersion: boolean; own: boolean }
  | { kind: "npm"; version: string; name: string; byVersion: true; own: false }
  | { kind: "unknown"; why: string; failed?: string };

export type RunResult = { rc: number | "timeout" | "error"; out: string; err: string };
export type Run = (argv: string[], o?: { env?: Record<string, string>; cwd?: string }) => Promise<RunResult>;
export type Fail = (token: string, text: string, into?: string[]) => void;

/** What the lane hands an adapter hook for one root. */
export interface RootHelpers {
  /** The root's summary label. */
  label: string;
  run: Run;
  /** One indented line in the run log. */
  log: (line: string) => void;
  /** A failed part: the failure token (prefixed with kind and root label) and its part text, into `into` (the root's parts by default). */
  fail: Fail;
  /** Something could not be read: an item's freshness entry not seen is no longer taken as current. */
  incomplete: () => void;
}

/** How an adapter sets one item aside before any latest-version read. */
export type Screen = { unknown: string } | { skip: true } | { hold: string };

export interface Cmd {
  argv: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface ExtensionAdapter<I extends ExtItem, C = undefined> {
  /** The freshness kind and the failure token prefix. */
  kind: FreshKind;
  /** The waiver eco. */
  eco: Waiver["eco"];
  /** The run log heading. */
  title: string;
  /** What the item is called in a notification. */
  noun: string;
  /** What the item is called inside a tree review ("plugin", "package"). */
  word: string;
  /** File name of the verdict store in the state dir. */
  verdictFile: string;
  /** Directory name of the staging area in the state dir. */
  stageDir: string;
  /** The summary part said after an update landed. */
  restartPart: string;
  /** The roots to visit (absolute, or ~/...). */
  roots: string[];
  /** The label of a root in rows, stage names and failure tokens, given every root of the run; the last path segment when absent. */
  label?(dir: string, all: string[]): string;
  /** The items of a root to check, and how many were left out of scope; or the part (or failure) that stands for the whole root. */
  inventory(root: string, h: RootHelpers): Promise<{ stop: { part?: string; fail?: { token: string; text: string } } } | { items: I[]; skipped: number; skippedScope?: string; ctx: C }>;
  /** Before any change: refresh, guards. Returns a screen per item and parts to say last. */
  prepare?(root: string, items: I[], ctx: C, h: RootHelpers): Promise<{ screen?: (i: I) => Screen | undefined; trailing?: string[] }>;
  latest(i: I, ctx: C, h: RootHelpers): Promise<ExtLatest>;
  updateArgv(root: string, i: I, latest?: ExtLatest): Cmd;
  uninstallArgv(root: string, i: I): Cmd;
  /** The file holding the installed record, kept before an unreviewed update and put back on a rollback. */
  recordFile(root: string): string;
  /** This item as the record text now has it. */
  own(text: string, i: I, root: string): Promise<I | undefined> | I | undefined;
  /** Other files kept before an unreviewed update and put back on a rollback, besides recordFile. */
  alsoRecord?(root: string): string[];
  /** A reason to hold a candidate before any review (an install script, say); the waiver for its hash clears it. */
  screenCandidate?(old: Map<string, TreeEntry>, now: Map<string, TreeEntry>): string | undefined;
  /** A reason to hold a candidate that no waiver clears and that is said with no waiver offered: one the update could only end in a roll-back for. */
  holdAlways?(old: Map<string, TreeEntry>, now: Map<string, TreeEntry>): string | undefined;
  /** Before the update runs on a reviewed candidate: carry the staged files the tool's own install must see. A reason when it could not. */
  prepareUpdate?(root: string, i: I, stage: string): Promise<{ why: string; wrote: string[] } | undefined>;
  /** After a rollback, keep the candidate that landed differently from its review as a FLAG verdict, so the same candidate is held, not tried again. */
  rememberMismatch?: boolean;
  /** For an adapter with no installed tree to diff against (a pin): the tree the review's old side is, rebuilt in `stage`, or why not. */
  oldTree?(root: string, i: I, stage: string, h: { run: Run; log: (l: string) => void }): Promise<{ files: Map<string, TreeEntry> } | { why: string }>;
  /** For an adapter that records an approved candidate itself (a pin) instead of running an update: nothing is hashed or rolled back after it. */
  commit?(root: string, i: I, latest: Extract<ExtLatest, { kind: "npm" }>, c: { stage: string; files: Map<string, TreeEntry>; run: Run; log: (l: string) => void }): Promise<{ why: string } | { ok: true }>;
  /** Stages an npm candidate with its whole dependency tree, scripts not run: its directory, or why not. */
  stageNpm?(root: string, i: I, latest: Extract<ExtLatest, { kind: "npm" }>, stage: string, h: { run: Run }): Promise<{ dir: string } | { why: string }>;
  /** A path the rollback may remove. */
  removable(root: string, i: I, path: string): Promise<boolean>;
  /** The installed-copy layout a rollback removes, for the log line when a path is outside it. */
  cacheLayout: string;
  /** The reviewer's prompt around the diff. */
  reviewText(id: string, label: string, upgrade: string): { head: string; tail: string };
}

export { logText } from "../log-text.ts";
import { logText } from "../log-text.ts";
/** Free text for a summary part: one line, no "; " (the part separator), no parenthesis (the digest reads a FAILED (...) part by them; each is a bracket), at most 160 characters. */
export const partText = (s: string) => logText(s).replace(/;/g, ",").replace(/\(/g, "[").replace(/\)/g, "]").replace(/\s+/g, " ").trim().slice(0, 160).replace(/[\ud800-\udbff]$/, "").trimEnd();
/** A path or key from the config in a part: encoded as partText is, but never cut, so a step that names it ("move <path> away") stays whole. */
export const pathText = (s: string) => logText(s).replace(/;/g, ",").replace(/\(/g, "[").replace(/\)/g, "]").replace(/\s+/g, " ").trim();
/** A version for a part or a log line: kept whole when it holds only the characters of a version (the waive command takes it as written), else encoded as free text with no space or parenthesis, so the digest reads it back as one word. */
export const verText = (v: string): string => (/^[A-Za-z0-9@+._-]+$/.test(v) ? v : partText(v.replace(/[()]/g, "_")).replace(/\s/g, "_") || "_");
export const rcText = (rc: number | string) => (typeof rc === "number" ? `rc=${rc}` : rc);

const enc = new TextEncoder();
/** Sorted, length-framed sha256 of a tree: each entry framed by its kind, a file with its mode and bytes, a link with its target. The same tree hashes the same; any changed byte, path, mode, target or kind does not. */
export function treeHash(files: Map<string, TreeEntry>): string {
  const h = new Bun.CryptoHasher("sha256");
  for (const p of [...files.keys()].sort()) {
    const e = files.get(p)!;
    const b = e.kind === "file" ? e.bytes : e.kind === "link" ? enc.encode(e.target) : new Uint8Array();
    h.update(`${e.kind === "file" ? `F${e.mode.toString(8)}` : e.kind === "dir" ? `D${e.mode.toString(8)}` : "L"} ${enc.encode(p).length}:${p}\n${b.length}:`);
    h.update(b);
    h.update("\n");
  }
  return h.digest("hex");
}

/** Most links one resolution follows; more is a loop or a maze, read as leaving the tree. */
const MAX_LINK_HOPS = 40;
/** A path as a case-insensitive file system (APFS, HFS+ by default) matches it: Unicode-normalized, lowercased. */
const foldKey = (p: string) => p.normalize("NFC").toLowerCase();
const NON_ASCII = /[^\x00-\x7f]/;
const folds = new WeakMap<Map<string, TreeEntry>, { byKey: Map<string, TreeEntry[]>; nonAscii: boolean }>();
/**
 * The tree's entries by folded path, and whether any link has a non-ASCII path or target: lowercasing is not the file
 * system's full case folding ("\u017f" can reach "s"), so links near non-ASCII names cannot be resolved with confidence.
 * Built once per tree (a tree is never changed after its read).
 */
function folded(files: Map<string, TreeEntry>) {
  let f = folds.get(files);
  if (!f) {
    f = { byKey: new Map(), nonAscii: false };
    for (const [k, e] of files) {
      const kk = foldKey(k);
      const list = f.byKey.get(kk);
      if (list) list.push(e);
      else f.byKey.set(kk, [e]);
      if (e.kind === "link" && (NON_ASCII.test(k) || NON_ASCII.test(e.target))) f.nonAscii = true;
    }
    folds.set(files, f);
  }
  return f;
}
/**
 * A symlink of the tree that resolves outside it: its target is followed component by component from the link's own
 * directory, through any other link of the tree on the way, so `t -> s/..` with `s -> .` leaves it. Components match the way a
 * case-insensitive file system does (`S` reaches `s`); two entries that fold alike, one a link, cannot be told apart and count
 * as leaving, and so does any link of a tree where a link has a non-ASCII path or target. An absolute target, a ".." above the top, or more than MAX_LINK_HOPS links leaves it.
 */
export function linkEscapes(files: Map<string, TreeEntry>, path: string): boolean {
  const e = files.get(path);
  if (e?.kind !== "link") return false;
  // Fail closed: with any link near a non-ASCII name, the file system's folding may differ from foldKey.
  if (folded(files).nonAscii) return true;
  const at = path.split("/").slice(0, -1);
  const todo = e.target.split("/");
  if (e.target.startsWith("/")) return true;
  let hops = 0;
  while (todo.length) {
    const c = todo.shift()!;
    if (c === "" || c === ".") continue;
    if (c === "..") {
      if (!at.length) return true;
      at.pop();
      continue;
    }
    at.push(c);
    const xs = folded(files).byKey.get(foldKey(at.join("/")));
    const x = xs?.find((y) => y.kind === "link");
    if (x?.kind === "link") {
      if (xs!.length > 1) return true;
      if (++hops > MAX_LINK_HOPS || x.target.startsWith("/")) return true;
      at.pop();
      todo.unshift(...x.target.split("/"));
    }
  }
  return false;
}

const decoder = new TextDecoder("utf-8", { fatal: true });
const asText = (b: Uint8Array): string | undefined => {
  if (b.includes(0)) return undefined;
  try {
    return decoder.decode(b);
  } catch {
    return undefined;
  }
};

const oct = (m: number) => m.toString(8).padStart(3, "0");
const sameEntry = (a: TreeEntry, b: TreeEntry) =>
  a.kind === "link" ? b.kind === "link" && a.target === b.target
  : a.kind === "dir" ? b.kind === "dir" && a.mode === b.mode
  : b.kind === "file" && a.mode === b.mode && a.bytes.length === b.bytes.length && sha256Hex(a.bytes) === sha256Hex(b.bytes);

/** A path as one short word of safe characters, for a line an agent reads: its end is kept. */
const safeName = (path: string) => path.replace(/[^A-Za-z0-9._@\/+-]/g, "_").slice(-24);

/**
 * Stricter handling of files that cannot be read as text. Every lane applies it: any change to a tree that keeps or gains
 * one holds it. The added and changed ones are named first.
 */
export function unreadHold(old: Map<string, TreeEntry>, now: Map<string, TreeEntry>): { say: string; detail: string } | undefined {
  const unread = [...now].filter(([, e]) => e.kind === "file" && asText(e.bytes) === undefined);
  if (!unread.length) return undefined;
  const same = (path: string, e: TreeEntry) => old.has(path) && sameEntry(old.get(path)!, e);
  if (old.size === now.size && [...now].every(([path, e]) => same(path, e))) return undefined;
  const paths = [...unread.filter(([p, e]) => !same(p, e)), ...unread.filter(([p, e]) => same(p, e))].map(([p]) => p);
  // Short, since the digest cuts a line at 200 characters and the waiver hash follows: one file, the rest counted. The detail, for the run log, names every one.
  const more = paths.length - 1;
  return {
    say: `${safeName(paths[0]!)}${more ? ` +${more}` : ""} cannot be read as text, agent to read`,
    detail: `${paths.length} file${more ? "s" : ""} cannot be read as text: ${paths.map(pathText).join(", ")}`,
  };
}

/**
 * The review body: one "=== <path> (status: ...) ===" block per added, removed or changed entry. A text file by its line
 * diff, a binary file by size and hash, a symlink by its target (marked when it resolves outside the item), a directory by
 * its mode; a file mode other than 644 or a changed mode is in the header. A directory added or removed at 755 is left to its files.
 */
export function treeDiff(old: Map<string, TreeEntry>, now: Map<string, TreeEntry>, word = "plugin"): string {
  const blocks: string[] = [];
  const describe = (files: Map<string, TreeEntry>, p: string, e: TreeEntry | undefined) =>
    !e ? "none"
    : e.kind === "link" ? `symlink -> ${e.target}${linkEscapes(files, p) ? ` (outside the ${word})` : ""}`
    : e.kind === "dir" ? `directory mode ${oct(e.mode)}`
    : `file mode ${oct(e.mode)}, ${e.bytes.length} bytes sha256 ${sha256Hex(e.bytes)}`;
  for (const p of [...new Set([...old.keys(), ...now.keys()])].sort()) {
    const ea = old.get(p);
    const eb = now.get(p);
    if (ea && eb && sameEntry(ea, eb)) continue;
    const status = !ea ? "added" : !eb ? "removed" : "modified";
    if ((ea && ea.kind !== "file") || (eb && eb.kind !== "file")) {
      const one = ea ?? eb!;
      if (!(ea && eb) && one.kind === "dir" && one.mode === 0o755) continue;
      const what = ea?.kind === "link" || eb?.kind === "link" ? "symlink" : "directory";
      // A file on either side of a type change is also shown by its lines, when it is text.
      const lines = renderLineDiff(ea?.kind === "file" ? asText(ea.bytes) : undefined, eb?.kind === "file" ? asText(eb.bytes) : undefined).replace(/\n$/, "");
      blocks.push(`=== ${p} (status: ${status}, ${what}) ===\nbefore: ${describe(old, p, ea)}\nafter: ${describe(now, p, eb)}${lines ? `\n${lines}` : ""}`);
      continue;
    }
    const ma = ea ? oct(ea.mode) : undefined;
    const mb = eb ? oct(eb.mode) : undefined;
    const modeNote = ma && mb && ma !== mb ? `, mode ${ma} -> ${mb}` : (mb ?? ma) !== "644" ? `, mode ${mb ?? ma}` : "";
    const statusText = `${status}${modeNote}`;
    const a = ea?.bytes;
    const b = eb?.bytes;
    const ta = a && asText(a);
    const tb = b && asText(b);
    if ((a && ta === undefined) || (b && tb === undefined)) {
      const side = (x: Uint8Array | undefined) => (x ? `${x.length} bytes sha256 ${sha256Hex(x)}` : "none");
      // A side that is text is also shown by its lines.
      const lines = renderLineDiff(ta, tb).replace(/\n$/, "");
      blocks.push(`=== ${p} (status: ${statusText}, binary) ===\nbefore: ${side(a)}\nafter: ${side(b)}${lines ? `\n${lines}` : ""}`);
      continue;
    }
    blocks.push(`=== ${p} (status: ${statusText}) ===\n${renderLineDiff(ta, tb).replace(/\n$/, "")}`);
  }
  return blocks.join("\n");
}

interface VerdictEntry {
  id: string;
  sha256: string;
  /** SPENT is no verdict: it counts the runs in a row in which the review time budget ran out (see SPENT_RUNS). */
  verdict: "APPROVE" | "FLAG" | "SPENT";
  runs?: number;
  reason?: string;
  /** The reviewer's own risk lines of a FLAG. */
  findings?: string;
  /** A FLAG of a completed review (false: none was made, as with a diff too large to ask about). Absent: an older entry. */
  reviewed?: boolean;
  at: string;
  /** The DIFF_FORMAT the reviewer was shown. */
  format?: number;
}
const MAX_VERDICTS = 500;
/** Raised when treeDiff shows the reviewer something else: an APPROVE of another format is not reused. A FLAG still holds. */
const DIFF_FORMAT = 1;
/** After this many runs in a row out of review time, a candidate is held for a person and not read again. */
const SPENT_RUNS = 3;
const SPENT_HELD = `review FLAG: review time budget spent ${SPENT_RUNS} runs in a row: held for a person`;

const verdictKey = (id: string, sha256: string) => `${id}\n${sha256}`;
/** A FLAG outranks an APPROVE, and both outrank a count of spent runs or nothing. */
const rank = (e: VerdictEntry | undefined) => (e?.verdict === "FLAG" ? 2 : e?.verdict === "APPROVE" ? 1 : 0);

/**
 * What to write: the store as it is on disk now, with this run's entry (or its removal) for each id and hash it changed. A verdict another
 * run stored for one of those outranking this run's stays: a count never replaces a FLAG or an APPROVE, and nothing replaces a FLAG but a FLAG.
 */
function mergedVerdicts(theirs: VerdictEntry[], mine: VerdictEntry[], changed: Set<string>): VerdictEntry[] {
  const of = (list: VerdictEntry[], key: string) => list.find((e) => verdictKey(e.id, e.sha256) === key);
  const take = new Set([...changed].filter((key) => rank(of(theirs, key)) <= rank(of(mine, key))));
  return [...theirs.filter((e) => !take.has(verdictKey(e.id, e.sha256))), ...mine.filter((e) => take.has(verdictKey(e.id, e.sha256)))];
}

/** The entries of a verdict store (one that does not hold a list is undefined); a missing store is empty. */
function readVerdicts(text: string | undefined): VerdictEntry[] | undefined {
  if (text === undefined) return [];
  try {
    const j = JSON.parse(text);
    if (!Array.isArray(j?.entries)) return undefined;
    // A reason that is not a string is dropped, the entry kept: a FLAG still holds its candidate.
    return j.entries
      .filter((e: any) => e && typeof e.id === "string" && typeof e.sha256 === "string" && (e.verdict === "FLAG" || (e.verdict === "APPROVE" && e.format === DIFF_FORMAT) || (e.verdict === "SPENT" && e.format === DIFF_FORMAT && Number.isInteger(e.runs) && e.runs > 0)) && typeof e.at === "string")
      .slice(-MAX_VERDICTS)
      .map((e: any) => (e.reason === undefined || typeof e.reason === "string" ? e : (({ reason: _r, ...rest }) => rest)(e)));
  } catch {
    return undefined;
  }
}

/** Fetches exactly the commit into `stage` (removed first); a reason when it could not. The shared git fetcher of every adapter. */
export async function fetchCommit(run: Run, stage: string, g: { url: string; commit: string }): Promise<string | undefined> {
  const gitEnv = { env: { GIT_TERMINAL_PROMPT: "0" } };
  // The repository lives beside the stage, so the staged tree is the item's files only (the candidate read skips nothing).
  const gitDir = `${stage}.git`;
  await run(["rm", "-rf", "--", stage]);
  await run(["rm", "-rf", "--", gitDir]);
  for (const argv of [
    ["git", "init", "--quiet", "--separate-git-dir", gitDir, stage],
    ["git", "-C", stage, "fetch", "--quiet", "--depth", "1", "--no-tags", "--", g.url, g.commit],
    ["git", "-C", stage, "-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", "FETCH_HEAD"],
  ]) {
    const r = await run(argv, gitEnv);
    if (r.rc !== 0) return `${argv[3] === "fetch" ? "git fetch" : argv[1] === "init" ? "git init" : "git checkout"} ${rcText(r.rc)}`;
  }
  const h = await run(["git", "-C", stage, "rev-parse", "HEAD"], gitEnv);
  if (h.rc !== 0 || h.out.trim() !== g.commit) return `fetched ${partText(h.out.trim()) || "nothing"}, expected ${g.commit}`;
  // The worktree's .git is only git's pointer file to gitDir (the fetched tree can hold no .git of its own).
  const rm = await run(["rm", "-f", "--", join(stage, ".git")]);
  if (rm.rc !== 0) return `could not remove the stage's .git pointer: ${rcText(rm.rc)}`;
  return undefined;
}

/** The lane: one row per root, the failures, holds and updates. Never throws for a root's own trouble; a thrown error is the caller's step failure. */
export async function extensionLane<I extends ExtItem, C>(adapter: ExtensionAdapter<I, C>, env: LaneEnv, o: { review: boolean }): Promise<LaneResult> {
  const res: LaneResult = { rows: [], failed: [], held: [], updated: [], seen: [], complete: true };
  const log = (l: string) => env.log.push(`  ${l}`);
  const run: Run = async (argv, a = {}) => {
    try {
      const r = await env.x(argv, { ...a, soft: true });
      return r.timedOut ? { rc: "timeout" as const, out: r.out, err: r.err } : r;
    } catch (e) {
      return { rc: "error" as const, out: "", err: e instanceof Error ? e.message : String(e) };
    }
  };
  const verdictsFile = join(env.stateDir, adapter.verdictFile);
  const stageRoot = join(env.stateDir, adapter.stageDir);
  const waivers = await loadWaivers();
  // The store holds the FLAGs that keep a mismatched candidate from being tried again, and the next write replaces it: a store that cannot be
  // read whole (unreadable, corrupt, or no strict read to tell it from a missing one) checks nothing and is never written over.
  const storeName = basename(verdictsFile);
  const refuse = (why: string): LaneResult => {
    res.rows.push(`${storeName}: FAILED (${storeName} ${why}; nothing was checked or written)`);
    res.failed.push(`${adapter.kind}:verdicts`);
    res.complete = false;
    return res;
  };
  if (!env.readState) return refuse("cannot be read safely: this fs has no strict read");
  let storeText: string | undefined;
  try {
    storeText = await env.readState(verdictsFile);
  } catch (e) {
    return refuse(`cannot be read (${partText(e instanceof Error ? e.message : String(e))}); fix it or remove it by hand`);
  }
  const readList = readVerdicts(storeText);
  if (!readList) return refuse("is not a verdict list; fix it or remove it by hand");
  const verdicts: VerdictEntry[] = readList;
  // The ids and hashes this run changed: only these are written over what is on disk by then (see mergedVerdicts).
  const changed = new Set<string>();
  // Out of review time in this run: a second root with the same candidate is not read, or counted, again.
  const spentNow = new Map<string, string>();

  env.log.push("", `--- ${adapter.title} ---`);
  const dirs = await expandRoots();
  // Two roots can encode to one label (w(x) and w[x]): a later one takes "#2", "#3", so its row, tokens and freshness names stay its own.
  const used = new Set<string>();
  for (const dir of dirs) {
    const base = partText(adapter.label?.(dir, dirs) ?? (dir.replace(/\/+$/, "").split("/").at(-1) || dir));
    let label = base;
    for (let n = 2; used.has(label); n++) label = `${base}#${n}`;
    used.add(label);
    const parts: string[] = [];
    const fail: Fail = (token, text, into = parts) => (res.failed.push(`${adapter.kind}:${label}:${token}`), (res.failText ??= new Map()).set(`${adapter.kind}:${label}:${token}`, text), into.push(text));
    await root(dir, label, parts, fail);
    res.rows.push(`${label}: ${parts.join("; ")}`);
  }
  if (changed.size) {
    try {
      // Read again: another run may have written while this one's reviews were out.
      const theirs = readVerdicts(await env.readState!(verdictsFile));
      if (!theirs) throw new Error("it is no longer a verdict list");
      await env.writeText(verdictsFile, JSON.stringify({ entries: mergedVerdicts(theirs, verdicts, changed).slice(-MAX_VERDICTS) }, null, 2) + "\n");
    } catch (e) {
      log(`WARNING: could not write ${verdictsFile} (${partText(e instanceof Error ? e.message : String(e))})`);
    }
  }
  return res;

  /** The roots to visit: "~/" expanded, and a trailing "*" segment replaced by the directories below it (sorted). */
  async function expandRoots(): Promise<string[]> {
    const out: string[] = [];
    for (const raw of adapter.roots) {
      const dir = raw.startsWith("~/") ? join(env.home, raw.slice(2)) : raw;
      if (dir.split("/").at(-1) !== "*") {
        out.push(dir);
        continue;
      }
      const parent = dir.slice(0, -2) || "/";
      const names = (await env.listDir?.(parent).catch(() => undefined)) ?? [];
      for (const n of [...names].sort()) if (n && !n.startsWith(".")) out.push(join(parent, n));
    }
    return out;
  }

  async function loadWaivers(): Promise<Waiver[]> {
    const p = join(env.stateDir, "waivers.json");
    try {
      const t = await env.readText(p);
      return t === undefined ? [] : parseWaiverList(t, p);
    } catch (e) {
      // A damaged store waives nothing: every held item stays held.
      log(`WARNING: could not read the waivers (${partText(e instanceof Error ? e.message : String(e))}); none applied`);
      return [];
    }
  }

  async function root(dir: string, label: string, parts: string[], fail: Fail) {
    const h: RootHelpers = { label, run, log, fail, incomplete: () => (res.complete = false) };
    const inv = await adapter.inventory(dir, h);
    if ("stop" in inv) {
      res.complete = false;
      if (inv.stop.part !== undefined) parts.push(inv.stop.part);
      if (inv.stop.fail) fail(inv.stop.fail.token, inv.stop.fail.text);
      return;
    }
    const { items, skipped, skippedScope, ctx } = inv;
    let current = 0;
    const unknown: string[] = [];
    const tail: string[] = [];
    let restart = false;

    const prep = (await adapter.prepare?.(dir, items, ctx, h)) ?? {};

    for (const p of items) {
      const s = prep.screen?.(p);
      if (s && "unknown" in s) {
        unknown.push(s.unknown);
        continue;
      }
      if (s && "skip" in s) continue;
      if (s && "hold" in s) {
        res.held.push(`${label}:${p.id}`);
        (res.why ??= new Map()).set(`${label}:${p.id}`, s.hold);
        (res.canAllow ??= new Map()).set(`${label}:${p.id}`, false);
        tail.push(s.hold);
        continue;
      }
      const latest = await adapter.latest(p, ctx, h);
      if (latest.kind === "unknown") {
        if (latest.failed) {
          res.complete = false;
          fail(p.id, `${p.id} FAILED (${latest.failed})`, tail);
        } else unknown.push(`${p.id} unknown (${latest.why})`);
        continue;
      }
      const behind = latest.kind === "local" || latest.byVersion ? latest.version !== p.version : latest.commit !== p.commit;
      if (!behind) {
        current++;
        continue;
      }
      const name = `${label}:${p.id}`;
      res.seen.push({ kind: adapter.kind, name, from: p.version, to: latest.version });
      const upgrade = `${verText(p.version)} -> ${verText(latest.version)}`;
      if (env.dryRun || !o.review || env.stopping()) {
        tail.push(`${p.id} ${upgrade} behind${env.dryRun ? " (dry run)" : !o.review ? " (report only)" : " (oupdate is stopping)"}`);
        continue;
      }
      // An item's own failure stays among the item parts, after the count; a source failure comes first.
      const done = await applyOne(dir, label, p, latest, latest.own, tail, (token, text) => fail(token, text, tail));
      if (done) {
        restart = true;
        res.updated.push({ name, from: p.version, to: done });
      }
    }
    parts.push(`${current} current`, ...tail, ...unknown);
    if (skipped) parts.push(`${skipped} ${skippedScope ?? "project"}-scope not checked`);
    if (restart) parts.push(adapter.restartPart);
    parts.push(...(prep.trailing ?? []));
  }

  /** Updates one plugin; the new version, or undefined when it was held or failed (its part already pushed). */
  async function applyOne(dir: string, label: string, p: I, latest: Exclude<ExtLatest, { kind: "unknown" }>, own: boolean, tail: string[], fail: (token: string, text: string) => void): Promise<string | undefined> {
    const upgrade = `${verText(p.version)} -> ${verText(latest.version)}`;
    let reviewed: string | undefined; // the candidate tree hash the update must land
    let oldHash: string | undefined; // the installed tree before the update, when it could be read
    let stage: string | undefined;
    let snapshot: string | undefined;
    const base = join(stageRoot, `${label}-${p.id}`.replace(/[^A-Za-z0-9._@-]/g, "_"));
    const installedFile = adapter.recordFile(dir);
    try {
      if (!own) {
        let cand = latest.kind === "local" ? latest.dir : undefined;
        if (latest.kind === "npm") {
          stage = base;
          const st = await adapter.stageNpm!(dir, p, latest, stage, { run });
          if ("why" in st) {
            fail(p.id, `${p.id} FAILED (could not stage ${verText(latest.version)}: ${st.why})`);
            return undefined;
          }
          cand = st.dir;
        }
        if (latest.kind === "git") {
          stage = base;
          const why = await fetchCommit(run, stage, latest);
          if (why) {
            fail(p.id, `${p.id} FAILED (could not stage ${verText(latest.version)}: ${why})`);
            return undefined;
          }
          cand = latest.path ? join(stage, latest.path) : stage;
        }
        const now = await env.readTree(cand!, latest.kind === "local" && latest.root ? "checkout" : "candidate");
        if (!now.ok) {
          fail(p.id, `${p.id} FAILED (could not read the candidate: ${partText(now.why)})`);
          return undefined;
        }
        let old: Map<string, TreeEntry>;
        if (adapter.oldTree) {
          const ot = await adapter.oldTree(dir, p, `${base}.old`, { run, log });
          if ("why" in ot) {
            fail(p.id, `${p.id} FAILED (${ot.why})`);
            return undefined;
          }
          old = ot.files;
        } else {
          const was = await env.readTree(treeOf(p), "installed");
          old = was.ok ? was.files : new Map<string, TreeEntry>();
          if (was.ok) oldHash = treeHash(was.files);
        }
        const hash = treeHash(now.files);
        const ok = await decide(label, p, latest.version, upgrade, hash, old, now.files);
        if (!ok.approved) {
          res.held.push(`${label}:${p.id}`);
          const why = partText(ok.reason ?? "review FLAG");
          (res.why ??= new Map()).set(`${label}:${p.id}`, why);
          const allow = ok.noWaiver ? false : ok.canAllow;
          if (allow !== undefined) (res.canAllow ??= new Map()).set(`${label}:${p.id}`, allow);
          if (ok.findings) (res.findings ??= new Map()).set(`${label}:${p.id}`, ok.findings);
          if (ok.noWaiver) {
            log(`${label}: ${p.id} held: ${why}`);
            tail.push(`${p.id} ${upgrade} held (${why})`);
            return undefined;
          }
          log(`${label}: ${p.id} held: ${ok.detail ? pathText(ok.detail) : why}; to take it: oupdate waive add --state-dir ${env.stateDir} --eco ${adapter.eco} --name ${p.id} --version ${verText(latest.version)} --sha256 ${hash} --reason <why> --who <you>`);
          tail.push(`${p.id} ${upgrade} held (${why}) waive sha256 ${hash}`);
          return undefined;
        }
        reviewed = hash;
        if (adapter.commit && latest.kind === "npm") {
          const c = await adapter.commit(dir, p, latest, { stage: stage!, files: now.files, run, log });
          if ("why" in c) {
            fail(p.id, `${p.id} FAILED (${c.why})`);
            return undefined;
          }
          tail.push(`${p.id} ${verText(p.version)} -> ${verText(latest.version)} updated`);
          return latest.version;
        }
      }
      // `claude plugin update` fetches again, so what lands may not be what was reviewed: keep the installed record and a copy
      // of the installed tree first, to put back if it is not.
      let prevText: string | undefined;
      const alsoPrev = new Map<string, string>();
      const alsoAbsent: string[] = [];
      if (reviewed) {
        // A strict read (the lane refuses to start without one): an unreadable file is not an absent one, which the rollback would delete.
        for (const f of adapter.alsoRecord?.(dir) ?? []) {
          // A file that cannot be read is not a file that is absent: the rollback would delete it. Not started.
          let t: string | undefined;
          try {
            t = await env.readState!(f);
          } catch {
            fail(p.id, `${p.id} FAILED (could not keep ${basename(f)} before the update)`);
            return undefined;
          }
          if (t !== undefined) alsoPrev.set(f, t);
          else alsoAbsent.push(f);
        }
        prevText = await env.readText(installedFile).catch(() => undefined);
        if (prevText === undefined) {
          fail(p.id, `${p.id} FAILED (could not keep ${basename(installedFile)} before the update)`);
          return undefined;
        }
        if (oldHash) {
          snapshot = `${base}.prev`;
          await run(["mkdir", "-p", "--", stageRoot]);
          await run(["rm", "-rf", "--", snapshot]);
          const c = await run(["cp", "-Rp", "--", treeOf(p), snapshot]);
          if (c.rc !== 0) {
            fail(p.id, `${p.id} FAILED (could not copy the installed tree before the update: ${rcText(c.rc)})`);
            return undefined;
          }
        }
      }
      if (reviewed && stage && adapter.prepareUpdate) {
        const failed = await adapter.prepareUpdate(dir, p, stage);
        if (failed) {
          // The update never ran: the installed tree and the record are as they were. Only what the preparation wrote is put back, and nothing is uninstalled: a full disk can fail the preparation and the record write alike.
          const back = await putBackPrepared(p, alsoPrev, alsoAbsent, new Set(failed.wrote));
          fail(p.id, `${p.id} FAILED (${failed.why}, ${back})`);
          return undefined;
        }
      }
      const uc = adapter.updateArgv(dir, p, latest);
      const u = await run(uc.argv, { env: uc.env, ...(uc.cwd ? { cwd: uc.cwd } : {}) });
      for (const l of `${u.out}${u.err}`.split("\n")) if (l.trim()) log(`${p.id}: ${logText(l)}`);
      const after = await adapter.own((await env.readText(installedFile).catch(() => undefined)) ?? "", p, dir);
      let unchanged = false; // the installed tree still hashes to what it was before the update
      if (reviewed) {
        // Hashed after every attempt, a failed or timed-out one too: a changed tree that is not the reviewed one is rolled back.
        const landed = await env.readTree(treeOf(after ?? p), "installed");
        const got = landed.ok ? treeHash(landed.files) : undefined;
        unchanged = got !== undefined && got === oldHash;
        if (got !== reviewed && !(got !== undefined && got === oldHash)) {
          const why = `${u.rc !== 0 ? `update ${rcText(u.rc)}, ` : ""}${got ? `installed files differ from the reviewed candidate (sha256 ${got})` : `installed copy not readable: ${partText((landed as { why: string }).why)}`}`;
          const back = await rollBack(dir, p, prevText!, after ? treeOf(after) : undefined, oldHash, snapshot, alsoPrev, alsoAbsent);
          fail(p.id, `${p.id} FAILED (${why}, ${back})`);
          log(`${label}: ${p.id} ${verText(after?.version ?? p.version)}: ${why}; reviewed sha256 ${reviewed}; ${back}`);
          if (adapter.rememberMismatch) {
            // The same candidate is held on the next run, not installed (and its scripts run) again; a new registry version is a new candidate.
            const at = verdicts.findIndex((v) => v.id === p.id && v.sha256 === reviewed);
            if (at >= 0) verdicts.splice(at, 1);
            changed.add(verdictKey(p.id, reviewed));
            verdicts.push({ id: p.id, sha256: reviewed, verdict: "FLAG", reason: "last update did not match the review", at: new Date().toISOString(), format: DIFF_FORMAT });
          }
          try {
            await env.notify(`⚠️ <b>${env.host} ${adapter.noun} ${p.id} (${label})</b>\n${upgrade}: ${why}, ${back}`);
          } catch {}
          return undefined;
        }
      }
      if (u.rc !== 0 || !after || after.version === p.version) {
        // prepareUpdate wrote the reviewed manifest and lockfile before the update ran, and an update that did not land leaves them. With the tree unchanged only those files are put back
        // (never the record file, which the user may have edited meanwhile, and never an uninstall: the installed copy works); each file that cannot be written is named.
        const back = unchanged && stage && adapter.prepareUpdate ? `, ${await putBackPrepared(p, alsoPrev, alsoAbsent)}` : "";
        fail(p.id, `${p.id} FAILED (update ${u.rc !== 0 ? rcText(u.rc) : `left ${verText(p.version)}`}${back})`);
        return undefined;
      }
      tail.push(`${p.id} ${verText(p.version)} -> ${verText(after.version)} updated`);
      return after.version;
    } finally {
      if (stage) {
        await run(["rm", "-rf", "--", stage]);
        await run(["rm", "-rf", "--", `${stage}.git`]);
      }
      if (snapshot) await run(["rm", "-rf", "--", snapshot]);
      if (adapter.oldTree) await run(["rm", "-rf", "--", `${base}.old`]);
    }
  }

  /**
   * Puts the pre-update install back after an unreviewed tree landed: the installed record first (so Claude Code loads the old
   * copy), then the new copy removed when it is a removable cache dir (cacheVersionDir), then the old tree checked and, if it
   * changed and is itself a removable cache dir, copied back from the snapshot. When the old tree cannot be had back, the
   * plugin is uninstalled. The words for the FAILED part: what is installed now.
   */
  async function rollBack(dir: string, p: I, prevText: string, newPath: string | undefined, oldHash: string | undefined, snapshot: string | undefined, alsoPrev: Map<string, string>, alsoAbsent: string[]): Promise<string> {
    const left: string[] = [];
    const back = await rollBackSteps(dir, p, prevText, newPath, oldHash, snapshot, alsoPrev, alsoAbsent, left);
    return left.length ? `${back}; ${left.join("; ")}` : back;
  }

  /** The files the update's preparation wrote, put back as they were (or removed, when they did not exist); the words for the FAILED part. */
  async function putBackPrepared(p: I, alsoPrev: Map<string, string>, alsoAbsent: string[], wrote?: Set<string>): Promise<string> {
    // With a set, only the files the preparation finished writing are touched: a file it did not write may have changed since (the user's own edit) and is left as it is.
    if (wrote && !wrote.size) return "nothing of it was written, so nothing is put back";
    const left: string[] = [];
    for (const [f, text] of alsoPrev) {
      if (wrote && !wrote.has(f)) continue;
      try {
        await env.writeText(f, text);
      } catch (e) {
        log(`${p.id}: ${f} could not be written back (${partText(e instanceof Error ? e.message : String(e))})`);
        left.push(`${basename(f)} could not be written back (${partText(e instanceof Error ? e.message : String(e))}): restore it by hand`);
      }
    }
    for (const f of alsoAbsent) {
      if (wrote && !wrote.has(f)) continue;
      const r = await run(["rm", "-f", "--", f]);
      if (r.rc !== 0) {
        log(`${p.id}: ${f} could not be removed (rm ${rcText(r.rc)})`);
        left.push(`${basename(f)} could not be removed (rm ${rcText(r.rc)}): remove it by hand`);
      }
    }
    return left.length ? left.join("; ") : "the files prepared for the update are put back";
  }

  async function rollBackSteps(dir: string, p: I, prevText: string, newPath: string | undefined, oldHash: string | undefined, snapshot: string | undefined, alsoPrev: Map<string, string>, alsoAbsent: string[], left: string[]): Promise<string> {
    try {
      await env.writeText(adapter.recordFile(dir), prevText);
      for (const [f, t] of alsoPrev) await env.writeText(f, t);
      // A file the update carried that did not exist before is not left behind for the tool's next install to trust.
      for (const f of alsoAbsent) {
        const r = await run(["rm", "-f", "--", f]);
        if (r.rc !== 0) {
          log(`${p.id}: ${f} could not be removed (rm ${rcText(r.rc)})`);
          left.push(`${f} could not be removed (rm ${rcText(r.rc)}): remove it by hand`);
        }
      }
    } catch (e) {
      log(`${p.id}: could not restore ${basename(adapter.recordFile(dir))} (${partText(e instanceof Error ? e.message : String(e))})`);
      return await uninstall(dir, p);
    }
    // The same directory however the paths are spelled ("1.0.0/" and "1.0.0", a link): compared by real path.
    const [rNew, rOld] = await Promise.all([newPath, treeOf(p)].map((x) => (x ? env.realpath(x).catch(() => undefined) : Promise.resolve(undefined))));
    const sameDir = newPath === treeOf(p) || (!!rNew && rNew === rOld);
    if (newPath && !sameDir) {
      if (await adapter.removable(dir, p, newPath)) await run(["rm", "-rf", "--", newPath]);
      else log(`${p.id}: the new copy ${partText(newPath)} is not ${adapter.cacheLayout}: left in place, no longer installed`);
    }
    const isOld = async () => {
      const t = await env.readTree(treeOf(p), "installed");
      return !!oldHash && t.ok && treeHash(t.files) === oldHash;
    };
    if (await isOld()) return `rolled back to ${verText(p.version)}`;
    // The old dir changed (overwritten in place, or touched): copied back from the snapshot when it is a removable cache dir.
    if (snapshot && (await adapter.removable(dir, p, treeOf(p)))) {
      await run(["rm", "-rf", "--", treeOf(p)]);
      const c = await run(["cp", "-Rp", "--", snapshot, treeOf(p)]);
      if (c.rc === 0 && (await isOld())) return `rolled back to ${verText(p.version)}`;
    }
    return await uninstall(dir, p);
  }

  async function uninstall(dir: string, p: I): Promise<string> {
    const uc = adapter.uninstallArgv(dir, p);
    const r = await run(uc.argv, { env: uc.env, ...(uc.cwd ? { cwd: uc.cwd } : {}) });
    return r.rc === 0 ? "the old copy could not be restored, uninstalled" : `the old copy could not be restored and uninstall ${rcText(r.rc)}: remove it by hand`;
  }

  /** The verdict for this candidate: a waiver, a stored verdict for the same plugin and tree hash, else a review (stored). */
  async function decide(label: string, p: I, to: string, upgrade: string, hash: string, old: Map<string, TreeEntry>, now: Map<string, TreeEntry>): Promise<{ approved: boolean; reason?: string; detail?: string; noWaiver?: true; findings?: string; canAllow?: boolean }> {
    // Before any waiver: the update of such a candidate would only be installed and rolled back.
    const always = adapter.holdAlways?.(old, now);
    if (always) return { approved: false, reason: always, noWaiver: true };
    const w = findWaiver(waivers, { eco: adapter.eco, name: p.id, version: to, sha256: hash });
    if (w) {
      log(`${label}: ${p.id} ${verText(to)}: waived by ${partText(w.who)} (${partText(w.reason)})`);
      return { approved: true };
    }
    // A link out of the tree, or a file that cannot be read, is held before any review, and not stored (it is no reviewer's verdict).
    const out = [...now.keys()].find((path) => linkEscapes(now, path));
    const other = out ? `symlink ${partText(out)} points outside the ${adapter.word}` : adapter.screenCandidate?.(old, now);
    // A waiver releases every hold on the candidate, so the files that cannot be read are named beside any other.
    const unread = unreadHold(old, now);
    const and = (s: string) => (other ? `${s}, ${other}` : s);
    // A waiver for these skips the review, which has not been made: not one to offer.
    if (unread) return { approved: false, reason: and(unread.say), detail: and(unread.detail), canAllow: false };
    if (other) return { approved: false, reason: other, canAllow: false };
    const stored = verdicts.find((v) => v.id === p.id && v.sha256 === hash);
    if (stored && stored.verdict !== "SPENT") {
      log(`${label}: ${p.id} ${verText(to)}: ${stored.verdict} stored ${stored.at.slice(0, 10)} for sha256 ${hash}`);
      if (stored.verdict === "APPROVE") return { approved: true };
      return { approved: false, reason: stored.reason ?? "review FLAG", ...(typeof stored.findings === "string" ? { findings: stored.findings } : {}), ...(typeof stored.reviewed === "boolean" ? { canAllow: stored.reviewed } : {}) };
    }
    if (stored && stored.runs! >= SPENT_RUNS) {
      log(`${label}: ${p.id} ${verText(to)}: out of review time ${stored.runs} runs in a row, stored ${stored.at.slice(0, 10)} for sha256 ${hash}`);
      // Held for as long as it is the candidate: marked changed, so the write puts it at the end and newer entries do not push it out.
      changed.add(verdictKey(p.id, hash));
      return { approved: false, reason: SPENT_HELD, canAllow: false };
    }
    const key = verdictKey(p.id, hash);
    const again = spentNow.get(key);
    if (again) return { approved: false, reason: again, canAllow: false };
    const diff = treeDiff(old, now, adapter.word);
    if (!diff) {
      log(`${label}: ${p.id} ${verText(to)}: no file changes`);
      return { approved: true };
    }
    const r = await env.review({ id: p.id, upgrade, ...adapter.reviewText(p.id, label, upgrade), diff });
    let reason = r.approved ? undefined : `review FLAG: ${partText(r.reason ?? "no verdict")}`;
    // Any other end of a review starts the count again.
    if (stored) {
      verdicts.splice(verdicts.indexOf(stored), 1);
      changed.add(key);
    }
    if (r.spent) {
      const runs = (stored?.runs ?? 0) + 1;
      verdicts.push({ id: p.id, sha256: hash, verdict: "SPENT", runs, at: new Date().toISOString(), format: DIFF_FORMAT });
      changed.add(key);
      if (runs >= SPENT_RUNS) reason = SPENT_HELD;
      spentNow.set(key, reason!);
      return { approved: false, reason, canAllow: false };
    }
    // A waiver skips the review: offered only where the whole diff had one.
    const completed = !r.noVerdict && r.calls !== 0 && !r.partial;
    // No verdict (see ChunkedReviewResult.noVerdict) is not stored, so the next run asks again. The reason's words decide nothing: they are the reviewer's own.
    if (r.approved || !r.noVerdict) {
      verdicts.push({ id: p.id, sha256: hash, verdict: r.approved ? "APPROVE" : "FLAG", ...(reason ? { reason } : {}), ...(!r.approved && r.findings ? { findings: r.findings } : {}), ...(r.approved ? {} : { reviewed: completed }), at: new Date().toISOString(), format: DIFF_FORMAT });
      changed.add(key);
    }
    return { approved: r.approved, ...(reason ? { reason } : {}), ...(!r.approved && !r.noVerdict && r.findings ? { findings: r.findings } : {}), ...(r.approved ? {} : { canAllow: completed }) };
  }
}
