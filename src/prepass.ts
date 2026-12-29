// Deterministic pre-pass over two unpacked release artifacts (old, new).
// Hard signals hold an update no matter what a model reviewer says; soft
// signals are handed to the reviewer as pointers. It reads bytes only.

import { buildSystemHolds } from "./build-system.ts";
import { dependencySignals, isNpmManifest } from "./dependency-signals.ts";
import { ecosystemSignals } from "./ecosystem-signals.ts";
import { LONG_TEXT_MAX, installView, otherInstallEntry, prepareInert, runsRejected } from "./install-closure.ts";

export type FileMap = Map<string, Uint8Array>;
export type Ecosystem = "npm" | "pypi";

// These mean the install surface could not be computed. Any other install hold
// is a form we compared and found unchanged, which is not a hold.
export function surfaceCap(reason: string): boolean {
  return /^(glob|pattern length|key count|unresolved: manifest|unresolved: package scope|unresolved: imports|unresolved: path|unresolved: script depth|replay runner|stage count|case-fold|scanner fault)/.test(reason);
}

// Symlink entries from readArtifact. Their bytes are the link target (what pip writes for a wheel's
// symlink entry), and the mark is kept on the bytes so it survives path renames and copies.
const LINKS = new WeakSet<Uint8Array>();

export function markLink(bytes: Uint8Array): Uint8Array {
  LINKS.add(bytes);
  return bytes;
}

export function isLink(bytes: Uint8Array): boolean {
  return LINKS.has(bytes);
}

// Tar member problems read from the archive listing, not the extracted tree.
// npm skips link entries; bsdtar does not. The note survives path normalization.
// `note` is shown as read (with the archive's top dir). `paths` are the note's members where this map holds them,
// carried through every step that moves a file (npm strip, normalizePaths, mergeArtifactPair; after a merge they are
// merged keys, possibly under a `label/` prefix, and `key` keeps the pre-merge paths), and `raw` the member names as
// listed. `key` compares one release's note with the other's: a JSON array of the kind and the normalized paths (a
// hardlink adds its target), never the display text, so "top dirs a b c" from {a, "b c"} and {"a b", c} differ. `pair`
// names the one mergeArtifactPair call (an artifact instance, not its label) the note came from: a note is compared
// only with that pair's old notes, and `from` is the artifact's own name, shown with the note. `collided`: the map does not hold the note's member as listed, so the note always
// holds. Either a path or target of the note is where two distinct paths of its release landed after normalizing
// (demo-1.data/x and demo-2.data/x), or the unpacked tree did not hold one of its members under its own name (a
// filesystem stored two names as one file).
export type TarNote = {
  note: string;
  key: string;
  kind: string;
  paths?: string[];
  raw?: string[];
  target?: string | null;
  rawTarget?: string | null;
  words?: string[];
  pair?: string;
  from?: string;
  collided?: boolean;
};

/** The comparison key: a JSON array of the kind and the note's paths in the current map, plus a hardlink's target name. */
export function noteKey(n: TarNote): string {
  const kind = n.kind;
  if (!n.paths && !n.words) return n.key;
  return JSON.stringify([kind, ...(n.paths ?? n.words ?? []), ...(kind === "hardlink" ? [n.target ?? null] : [])]);
}
const TAR_NOTES = new WeakMap<FileMap, TarNote[]>();

export function markTarNotes(files: FileMap, notes: readonly TarNote[]): void {
  if (notes.length === 0) return;
  const prev = TAR_NOTES.get(files) ?? [];
  // One note per pair: the same note text from two artifacts of a release is two notes.
  const id = (n: TarNote) => `${n.pair ?? ""}\0${n.note}`;
  const seen = new Set(prev.map(id));
  const next = [...prev];
  for (const n of notes) {
    if (seen.has(id(n))) continue;
    seen.add(id(n));
    next.push(n);
  }
  TAR_NOTES.set(files, next);
}

export function tarNoteEntries(files: FileMap): readonly TarNote[] {
  return TAR_NOTES.get(files) ?? [];
}

// Paths mergeArtifactPair placed, per merged map: the path inside the artifact (a `label/` prefix stripped), which
// is what a symlink target is relative to, and the paths that artifact holds, so a link resolves only inside it.
const LABELED = new WeakMap<FileMap, Map<string, { inner: string; members?: ReadonlySet<string> }>>();
// (member set, inner path) -> placed key. Rebuilt when labels change. First label wins, matching a linear scan.
const PLACED_INDEX = new WeakMap<FileMap, Map<ReadonlySet<string>, Map<string, string>>>();

export function markLabeled(files: FileMap, key: string, inner: string, members?: ReadonlySet<string>): void {
  let m = LABELED.get(files);
  if (!m) LABELED.set(files, (m = new Map()));
  m.set(key, { inner, members });
  PLACED_INDEX.delete(files);
}

export function artifactPath(files: FileMap, key: string): string {
  return LABELED.get(files)?.get(key)?.inner ?? key;
}

function placementIndex(files: FileMap): Map<ReadonlySet<string>, Map<string, string>> {
  let idx = PLACED_INDEX.get(files);
  if (idx) return idx;
  idx = new Map();
  for (const [k, v] of LABELED.get(files) ?? []) {
    if (!v.members) continue;
    let inner = idx.get(v.members);
    if (!inner) idx.set(v.members, (inner = new Map()));
    if (!inner.has(v.inner)) inner.set(v.inner, k);
  }
  PLACED_INDEX.set(files, idx);
  return idx;
}

/** The key a merge placed `inner` of the same artifact (same member set) under, if it placed it at all. */
export function artifactKey(files: FileMap, members: ReadonlySet<string>, inner: string): string | undefined {
  return placementIndex(files).get(members)?.get(inner);
}

/** The paths of the artifact a merged key came from, or undefined for a map no merge built. */
export function artifactMembers(files: FileMap, key: string): ReadonlySet<string> | undefined {
  return LABELED.get(files)?.get(key)?.members;
}

export interface Signal {
  kind: string;
  path: string;
  detail: string;
}

export interface PrepassResult {
  hard: Signal[];
  soft: Signal[];
  /** Tar notes the old release had too (same kind and path, a link's bytes unchanged): shown, never a hold. */
  carriedTarNotes?: string[];
  added: string[];
  removed: string[];
  changed: string[];
}

const NPM_INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "prepare"];

/** A new or changed file over this size is not scanned by the pre-pass. */
export const LARGE_FILE_BYTES = 5_000_000;

export const SOFT_PATTERNS: { kind: string; re: RegExp }[] = [
  { kind: "encoded-blob", re: /[A-Za-z0-9+/=_-]{400,}/ },
  { kind: "dynamic-exec", re: /\b(exec|eval)\s*\(\s*(base64|codecs|zlib|marshal|atob|Buffer\.from|bytes\.fromhex|__import__)/ },
  { kind: "dynamic-exec", re: /\bnew\s+Function\s*\(/ },
  { kind: "credential-path", re: /\.aws\/credentials|\.ssh\/id_|\.config\/gcloud|\.kube\/config|\.docker\/config\.json|\.npmrc|\.pypirc|\.netrc|\.git-credentials|Login Data|Cookies\.binarycookies/ },
  { kind: "credential-env", re: /(ANTHROPIC|OPENAI|AWS_SECRET|GITHUB|GH|NPM|PYPI)_[A-Z_]*(KEY|TOKEN|SECRET)/ },
  { kind: "metadata-endpoint", re: /169\.254\.169\.254|metadata\.google\.internal/ },
  { kind: "process-spawn", re: /\b(subprocess\.(Popen|run|call)|os\.system|child_process|execSync|spawnSync)\b/ },
];

const dec = new TextDecoder("utf-8", { fatal: false });

function basename(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? p : p.slice(i + 1);
}

function isPythonStartupHook(path: string): boolean {
  const b = basename(path);
  return b.endsWith(".pth") || b === "sitecustomize.py" || b === "usercustomize.py";
}

/** The line breaks python reads in a startup file: CR, LF, CRLF and, since 3.12, form feed, vertical tab, the information separators, NEL and the Unicode separators. */
const STARTUP_BREAK = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/;
function startupLines(text: string): string[] {
  return text.split(STARTUP_BREAK).map((l) => l.trimEnd());
}

/**
 * A coding cookie (PEP 263) that names an encoding other than utf-8, ascii or latin-1: another codec can decode a payload inside a comment. Used for sitecustomize.py, usercustomize.py and setup.py.
 * Python reads the cookie two ways, and this holds when either does: the C tokenizer takes the first two lines, a line ending at CR, LF or CRLF; `tokenize.detect_encoding` (what pip's and setuptools' setup.py
 * paths use through `tokenize.open`) takes the first two LF-terminated lines, and its `.` crosses a CR, VT, FF, NEL, U+2028 and U+2029. Here a line is a comment when it starts with white space and `#`, the name
 * search crosses any character, and every `coding:` or `coding=` in the line counts, not only the first. Over-holding is the safe side: a cookie python would not honor (a second line after code) still holds.
 */
const PLAIN_CODING_RE = /^(utf-?8(-sig)?|ascii|us-ascii|latin-?1|iso-?8859-?1|l1)$/i;
function oddCodingLine(line: string): boolean {
  if (!/^\s*#/.test(line)) return false;
  for (const m of line.matchAll(/coding[:=][ \t]*([-\w.]+)/g)) if (!PLAIN_CODING_RE.test(m[1]!.replace(/_/g, "-"))) return true;
  return false;
}
function oddCoding(text: string): boolean {
  return text.split(/\r\n|[\n\r]/).slice(0, 2).some(oddCodingLine) || text.split("\n").slice(0, 2).some(oddCodingLine);
}

const LATIN_CODING_RE = /^(latin-?1|iso-?8859-?1|l1)$/i;
/** A cookie in the first two lines names latin-1: python then reads other characters in the high bytes than utf-8 gives. */
function latinCoded(text: string): boolean {
  const lines = [...text.split(/\r\n|[\n\r]/).slice(0, 2), ...text.split("\n").slice(0, 2)];
  return lines.some((l) => /^\s*#/.test(l) && [...l.matchAll(/coding[:=][ \t]*([-\w.]+)/g)].some((m) => LATIN_CODING_RE.test(m[1]!.replace(/_/g, "-"))));
}

// tested once per file by the callers: a test per line makes the scan quadratic
const TRIPLE_FORMAT_OPEN_RE = /(?<![\p{L}\p{N}_])(?:[rR][fFtT]|[fFtT][rR]?)(?:'''|""")/u;
/**
 * Whether a line that starts with `#` can be more than a comment: inside a string that is already open it is string text, and it can end that string and go on as code.
 * It can when it holds a triple quote, when it holds a brace that may be a replacement field and the file opens a triple-quoted f- or t-string or the line before ends
 * in a backslash, or when the line before ends in a backslash and this one holds a quote. No line is tokenized, so a real comment of these shapes holds too.
 */
function commentMayRun(line: string, before: string | undefined, formatted: boolean): boolean {
  if (/'''|"""/.test(line)) return true;
  const continued = !!before?.endsWith("\\");
  if (/\{(?!\})/.test(line) && (continued || formatted)) return true;
  return continued && /['"]/.test(line);
}
/** The lines of python code, split as given, that the old file did not have and that are not plain comments. */
function gainedCodeLines(split: (t: string) => string[], before: string, text: string): string[] {
  const had = new Set(split(before));
  const formatted = TRIPLE_FORMAT_OPEN_RE.test(text);
  return split(text).filter((l, i, all) => !had.has(l) && l.trim() !== "" && (!l.trimStart().startsWith("#") || commentMayRun(l, all[i - 1], formatted)));
}

// True when a symlink at `path` with this target resolves above the package root (or is absolute).
function linkEscapes(path: string, target: string): boolean {
  if (target.startsWith("/") || /^[A-Za-z]:/.test(target)) return true;
  const stack = path.split("/").slice(0, -1);
  for (const seg of target.split("/")) {
    if (seg === "..") {
      if (!stack.length) return true;
      stack.pop();
    } else if (seg && seg !== ".") stack.push(seg);
  }
  return false;
}

/** Same bytes and same type: a file and a symlink with equal bytes (the link target) are different entries. */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length || isLink(a) !== isLink(b)) return false;
  return Buffer.from(a.buffer, a.byteOffset, a.length).equals(Buffer.from(b.buffer, b.byteOffset, b.length));
}

function addedLines(oldText: string | undefined, newText: string): string[] {
  const before = new Set((oldText ?? "").split("\n"));
  return newText.split("\n").filter((l) => !before.has(l));
}

/** Python source lines end at CR, LF or CRLF; a form feed at the start of a line is not indentation. */
const SOURCE_BREAK = /\r\n|[\n\r]/;
/**
 * An exec or eval call that starts a statement: at the start of a line (any indentation, form feeds too), or after a `;` or a `:` (`x = 1; exec(..)`, `if 1: exec(..)`).
 * Also `(exec)(..)` with any number of wrapping parentheses, `builtins.exec(..)`, `__builtins__.exec(..)` and `__import__('builtins').exec(..)`. A line whose first character is `#` is a comment.
 * Written so that no two `\s*` are separated by something optional: the match time is linear in the line (a quadratic one stalls the review on a crafted file).
 */
const EXEC_CALL_RE = /(?:^|[;:])[ \t\f]*(?:\(\s*)*(?:(?:__builtins__|builtins)[ \t]*\.[ \t]*)?(?:exec|eval)\s*(?:\)\s*)*\(|(?:^|[;:])[ \t\f]*__import__\s*\(\s*['"]builtins['"]\s*\)\s*\.\s*(?:exec|eval)\s*\(/;
// The exempt version read is built from slots that hold only a string literal (no f-string), a plain or dotted name, `{}`, or a path call: join, dirname, abspath, realpath, normpath
// or basename (with or without `os.path.`) over such atoms, at most two calls deep inside open(..). No `+`, no `and`/`or`, no other call, so no code runs inside the slot.
const ATOM = String.raw`(?:[A-Za-z_]\w*\s*=\s*)?(?:[rR]?'[^'\\\n]*'|[rR]?"[^"\\\n]*"|[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*|\{\})`;
const PATH_FN = String.raw`(?:os\.path\.)?(?:join|dirname|abspath|realpath|normpath|basename)`;
const PATH0 = String.raw`${PATH_FN}\(\s*${ATOM}(?:\s*,\s*${ATOM})*\s*\)`;
const PATH1 = String.raw`${PATH_FN}\(\s*(?:${ATOM}|${PATH0})(?:\s*,\s*(?:${ATOM}|${PATH0}))*\s*\)`;
const READ = String.raw`(?:(?:io\.|codecs\.)?open\(\s*(?:${ATOM}|${PATH1})(?:\s*,\s*${ATOM})*\s*\)\s*\.read\(\)|(?:pathlib\.)?Path\(\s*(?:${ATOM}|${PATH1})(?:\s*,\s*(?:${ATOM}|${PATH0}))*\s*\)\s*\.read_text\((?:\s*${ATOM}(?:\s*,\s*${ATOM})*)?\s*\))`;
const VERSION_READ_RE = new RegExp(
  String.raw`^[ \t\f]*(?:exec|eval)\(\s*(?:${READ}|compile\(\s*${READ}(?:\s*,\s*${ATOM})+\s*\)|[A-Za-z_]\w*\.read\(\))(?:\s*,\s*${ATOM}){0,2}\s*\)[ \t]*(?:#.*)?$`,
);
/** Lines of the text as python reads them, and again with each backslash continuation joined (`exec\` + newline + `(x)` is one line); trailing white space does not count. */
function sourceLines(text: string): string[] {
  // python reads identifiers in NFKC, so a fullwidth or math-bold `exec` is the name exec
  const t = text.normalize("NFKC");
  const lines = (x: string) => x.split(SOURCE_BREAK).map((l) => l.trimEnd());
  return [...lines(t), ...lines(t.replace(/\\(?:\r\n|[\n\r])/g, ""))];
}
/**
 * A version read a formatter split over lines (`exec(` newline `open(..).read(),` newline `about` newline `)`) is one statement to python. Each statement of the text is read here as python reads it
 * (quotes, brackets, comments and backslash continuations on the raw text); one that spans lines and is the version read is written back as the one line the base already releases.
 * A file with an f- or t-string anywhere, or a coding cookie other than utf-8, ascii or latin-1, is not joined at all. The scan runs on the raw text, never on the NFKC form (which closes a string python keeps open, or opens one it keeps closed), and a statement that NFKC changes is left split, so it stays held.
 */
// A string opening with an f or t prefix (f, t, rf, fr, tr, rt, any case) has replacement fields that may hold quotes of their own (python 3.12 and later), which the scan below does not model.
const FORMAT_STRING_OPEN_RE = /(?<![\p{L}\p{N}_])(?:[rR][fFtT]|[fFtT][rR]?)['"]/u;
function joinSplitVersionReads(text: string): string {
  // a file with one is left split, so every exec in it is held as on the base
  if (FORMAT_STRING_OPEN_RE.test(text)) return text;
  // another codec can turn a comment of the file into code before this scan sees it, whether or not the old file declared it too
  if (oddCoding(text)) return text;
  const n = text.length;
  const brk = (i: number) => (text[i] === "\r" && text[i + 1] === "\n" ? 2 : text[i] === "\n" || text[i] === "\r" ? 1 : 0);
  let out = "";
  let at = 0;
  while (at < n) {
    let i = at;
    let code = "";
    let depth = 0;
    let rows = 1;
    let quote = "";
    let long = false;
    let end = -1;
    while (i < n && end < 0) {
      const c = text[i]!;
      const b = brk(i);
      if (quote) {
        if (c === "\\" && i + 1 < n) {
          if (brk(i + 1)) { rows++; i += 1 + brk(i + 1); code += " "; } else { code += c + text[i + 1]!; i += 2; }
        } else if (b && !long) end = i;
        else if (b) { rows++; code += " "; i += b; }
        else if (c === quote && (!long || (text[i + 1] === quote && text[i + 2] === quote))) { code += long ? quote.repeat(3) : quote; i += long ? 3 : 1; quote = ""; long = false; }
        else { code += c; i++; }
      } else if (b) {
        if (depth > 0) { rows++; code += " "; i += b; } else end = i;
      } else if (c === "#") {
        while (i < n && !brk(i)) i++;
      } else if (c === "\\" && brk(i + 1)) {
        rows++; i += 1 + brk(i + 1);
      } else if (c === "'" || c === '"') {
        long = text[i + 1] === c && text[i + 2] === c;
        quote = c; code += long ? c.repeat(3) : c; i += long ? 3 : 1;
      } else {
        if ("([{".includes(c)) depth++;
        else if (")]}".includes(c) && depth > 0) {
          depth--;
          // a formatter's trailing comma before a closing bracket is not part of the one-line form
          code = code.replace(/,\s*$/, "");
        }
        code += c; i++;
      }
    }
    const stop = end < 0 ? n : end;
    const raw = text.slice(at, stop);
    const same = (x: string) => x.normalize("NFKC") === x;
    out += rows > 1 && same(raw) && VERSION_READ_RE.test(code.trimEnd()) ? code : raw;
    if (end < 0) break;
    const b = brk(stop);
    out += text.slice(stop, stop + b);
    at = stop + b;
  }
  return out;
}
// A new line over this length holds.
function longLine(lines: string[], had: Set<string>, skip: RegExp): string | undefined {
  const l = lines.find((x) => x.length > LONG_TEXT_MAX && !had.has(x) && !skip.test(x));
  return l === undefined ? undefined : `a line of ${l.length} characters, over the ${LONG_TEXT_MAX} that can be judged`;
}
/** What can make python run part of a line that looks like text: a triple quote (ends a string an earlier line left open) or a replacement field's `{`. */
const OPENS_RE = /'''|"""|\{(?!\})/;
/** sourceLines without the NFKC step, so a line can be compared with the old file as written before it is read as python reads it. */
function rawLines(text: string): string[] {
  const lines = (x: string) => x.split(SOURCE_BREAK).map((l) => l.trimEnd());
  return [...lines(text), ...lines(text.replace(/\\(?:\r\n|[\n\r])/g, ""))];
}
function setupExecLines(oldText: string | undefined, newText: string): string[] {
  const had = new Set(rawLines(oldText ?? ""));
  // The version read is released (on one line, or split and joined back) only in a file that reads as written: no codec that rewrites it and
  // nothing NFKC changes anywhere (a fullwidth quote is no quote to python). Its line, and a `#` line, must also hold nothing that opens.
  const asWritten = !oddCoding(newText) && newText.normalize("NFKC") === newText;
  const released = (l: string) => asWritten && !OPENS_RE.test(l) && VERSION_READ_RE.test(l);
  const comment = (l: string) => /^[ \t\f]*#/.test(l) && !OPENS_RE.test(l);
  return rawLines(asWritten ? joinSplitVersionReads(newText) : newText)
    .filter((l) => !had.has(l))
    .map((l) => l.normalize("NFKC").trimEnd())
    .filter((l) => !comment(l) && EXEC_CALL_RE.test(l) && !released(l));
}

const HOOK_BINS = new Set(["node", "nodejs", "npm", "npx", "echo", "sh", "bash", "run", "run-s", "run-p", "run-script", "npm-run-all", "yarn", "pnpm", "bun"]);
const HOOK_FILE_BINS = new Set(["node", "nodejs", "bun", "sh", "bash"]);

function npmPackageEnv(pj: Record<string, unknown>): Map<string, string> {
  const env = new Map<string, string>();
  const walk = (prefix: string, v: unknown) => {
    if (v === null || v === undefined) return;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      env.set(prefix, String(v));
      return;
    }
    if (Array.isArray(v)) {
      if (v.every((x) => x === null || x === undefined || ["string", "number", "boolean"].includes(typeof x))) {
        env.set(prefix, v.map((x) => (x == null ? "" : String(x))).join(","));
      }
      return;
    }
    if (typeof v === "object") {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (/^[A-Za-z0-9_]+$/.test(k)) walk(`${prefix}_${k}`, x);
      }
    }
  };
  walk("npm_package", pj);
  return env;
}

function substituteNpmPackage(body: string, env: Map<string, string>): string {
  let out = body;
  for (const k of [...env.keys()].sort((a, b) => b.length - a.length)) {
    const v = env.get(k)!;
    out = out.replace(new RegExp(`\\$\\{${k}\\}|\\$${k}(?![A-Za-z0-9_])`, "g"), () => v);
  }
  return out;
}

function splitShell(body: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | undefined;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quote) {
      cur += c;
      if (c === quote) quote = undefined;
      continue;
    }
    if (c === "\"" || c === "'" || c === "`") {
      quote = c;
      cur += c;
      continue;
    }
    if ((c === "&" || c === "|") && body[i + 1] === c) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    if (c === ";" || c === "|" || c === "&" || c === "\n") {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function shellWords(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | undefined;
  for (const c of cmd) {
    if (quote) {
      if (c === quote) quote = undefined;
      else cur += c;
      continue;
    }
    if (c === "\"" || c === "'" || c === "`") {
      quote = c;
      continue;
    }
    if (/\s/.test(c)) {
      if (cur) out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

function binName(token: string): string {
  return token.replace(/^.*\//, "").replace(/\.cmd$/i, "");
}

// A pattern or a key past these bounds is not matched. The matcher is linear, and a long
// pattern against every key of a huge package is still the cost this cap exists to stop.
export const STAR_PATTERN_MAX = 256;
export const STAR_KEY_MAX = 4096;
export const STAR_TEXT_MAX = 1024;

// `*` is any run of characters, including empty and `/`. Every other character is literal.
// Two pointers, no RegExp: a run of stars cannot backtrack exponentially over the text.
export function starMatch(pattern: string, text: string): boolean {
  if (pattern.length > STAR_PATTERN_MAX || text.length > STAR_TEXT_MAX) return false;
  let pi = 0;
  let ti = 0;
  let starP = -1;
  let starT = -1;
  while (ti < text.length) {
    if (pi < pattern.length && pattern[pi] === "*") {
      starP = pi;
      starT = ti;
      pi++;
      continue;
    }
    if (pi < pattern.length && pattern[pi] === text[ti]) {
      pi++;
      ti++;
      continue;
    }
    if (starP === -1) return false;
    starT++;
    pi = starP + 1;
    ti = starT;
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++;
  return pi === pattern.length;
}

const VALUE_FLAGS = new Set([
  "--prefix", "-C", "--registry", "--userconfig", "--globalconfig", "--cache", "--tmp",
  "--script-shell", "--workspace", "-w", "--omit", "--include", "--scope", "--user",
  "--filter", "--dir", "--cwd", "--max-parallel", "--jobs", "-j", "--npm-path", "--config",
]);
const BOOL_FLAGS = new Set([
  "--silent", "--quiet", "-s", "-q", "--if-present", "--ignore-scripts", "--no-color", "--color",
  "--continue-on-error", "-c", "--print-label", "--print-name", "-l", "--parallel", "-p",
  "--sequential", "--race", "--aggregate-output", "--serial", "--bun", "--frozen-lockfile",
  "--prefer-offline", "--offline", "--recursive", "-r",
]);
const NPM_RUN = new Set(["run", "run-script", "rum", "urn"]);
const NPM_LIFE = new Set(["test", "t", "tst", "start", "stop", "restart"]);

function flagName(token: string): string {
  const eq = token.indexOf("=");
  return eq > 0 ? token.slice(0, eq) : token;
}

// Flags before a subcommand. A value flag consumes the next word. A boolean flag does not,
// so `npm --silent run setup` still sees `run`. An unknown flag consumes the next word only
// when that word is not the subcommand (`npm --prefix . run setup`).
function skipFlags(argv: string[], i: number, protect: ReadonlySet<string> | null): number {
  while (i < argv.length) {
    const a = argv[i]!;
    if (a === "--") return -1;
    if (!a.startsWith("-")) return i;
    const name = flagName(a);
    const inline = a.includes("=");
    i++;
    if (inline || BOOL_FLAGS.has(name)) continue;
    const next = argv[i];
    if (!next || next.startsWith("-")) continue;
    // Before the subcommand, an unlisted flag still takes a value that is not itself the
    // subcommand. After it, only a known value flag does, so the script name is left intact.
    if (VALUE_FLAGS.has(name) || (protect !== null && !protect.has(next))) i++;
  }
  return i;
}

function referencedScripts(argv: string[], scripts: Record<string, unknown>): string[] {
  let i = 0;
  while (i < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i]!)) i++;
  if (i >= argv.length) return [];
  const bin = binName(argv[i]!);
  const names: string[] = [];
  if (bin === "npm") {
    i++;
    const subs = new Set<string>([...NPM_RUN, ...NPM_LIFE]);
    i = skipFlags(argv, i, subs);
    if (i < 0) return [];
    const sub = argv[i];
    if (sub && NPM_LIFE.has(sub)) return [sub === "t" || sub === "tst" ? "test" : sub];
    if (!sub || !NPM_RUN.has(sub)) return [];
    i++;
    i = skipFlags(argv, i, null);
    if (i < 0) return [];
    const name = argv[i];
    if (name && !name.startsWith("-")) names.push(name);
    return names;
  }
  if (bin === "npx" || bin === "corepack") {
    i = skipFlags(argv, i + 1, null);
    return i < 0 ? [] : referencedScripts(argv.slice(i), scripts);
  }
  if (bin === "yarn" || bin === "pnpm" || bin === "bun") {
    i++;
    // `yarn setup` and `pnpm test` run the script of that name when one exists.
    i = skipFlags(argv, i, new Set(["run", "run-script", ...Object.keys(scripts)]));
    if (i < 0) return [];
    const sub = argv[i];
    if (sub !== "run" && sub !== "run-script") return sub && !sub.startsWith("-") && typeof scripts[sub] === "string" ? [sub] : [];
    i++;
    i = skipFlags(argv, i, null);
    if (i < 0) return [];
    const name = argv[i];
    if (name && !name.startsWith("-")) names.push(name);
    return names;
  }
  if (bin === "run-s" || bin === "run-p" || bin === "npm-run-all") {
    i++;
    // npm-run-all rejects -q and --quiet before any task starts: no name on the line runs.
    if (runsRejected(argv, i)) return [];
    const keys = Object.keys(scripts);
    const pool = keys.length > STAR_KEY_MAX ? keys.slice(0, STAR_KEY_MAX) : keys;
    for (; i < argv.length; i++) {
      const a = argv[i]!;
      if (a === "--") break;
      if (a.startsWith("-")) {
        const name = flagName(a);
        if (!a.includes("=") && VALUE_FLAGS.has(name)) {
          const next = argv[i + 1];
          if (next && !next.startsWith("-")) i++;
        }
        continue;
      }
      if (a.includes("*")) {
        if (a.length > STAR_PATTERN_MAX) continue;
        for (const k of pool) if (starMatch(a, k)) names.push(k);
      } else names.push(a);
    }
  }
  return names;
}

function expandHookBody(raw: string, scripts: Record<string, unknown>, env: Map<string, string>): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  const queue: { body: string; depth: number }[] = [{ body: raw, depth: 0 }];
  while (queue.length) {
    const { body, depth } = queue.shift()!;
    const sub = substituteNpmPackage(body, env);
    parts.push(sub);
    if (depth >= 8) continue;
    for (const cmd of splitShell(sub)) {
      for (const name of referencedScripts(shellWords(cmd), scripts)) {
        if (seen.has(name)) continue;
        const next = scripts[name];
        if (typeof next !== "string") continue;
        seen.add(name);
        queue.push({ body: next, depth: depth + 1 });
      }
    }
  }
  return parts.join("\n");
}

// Install-hook text after `$npm_package_*` substitution, plus every script body a runner names:
// `npm run` / `run-script` / `rum` / `urn`, `npm test|start|stop|restart`, `yarn|pnpm|bun run`, and `run-s` / `run-p` / `npm-run-all`.
export function expandNpmScripts(pj: Record<string, unknown>, names: readonly string[]): Record<string, string> {
  if (!pj || typeof pj !== "object" || Array.isArray(pj)) return {};
  const scripts = (pj.scripts ?? {}) as Record<string, unknown>;
  const env = npmPackageEnv(pj);
  const out: Record<string, string> = {};
  for (const name of names) {
    const raw = scripts[name];
    if (typeof raw !== "string") continue;
    out[name] = expandHookBody(raw, scripts, env);
  }
  return out;
}

function pathLikeToken(token: string): boolean {
  return token.startsWith(".") || token.includes("/");
}

function tokenExt(token: string): boolean {
  return /\.[A-Za-z0-9]+$/.test(token);
}

// A quote, paren, or equals inside `node -e` / `--eval` / `-p` text. The shell word is the whole
// expression; the old split is what names `./evil.js` inside `require('./evil.js')`.
function pushSplitFiles(text: string, out: string[]) {
  for (const t of text.split(/[\s;&|()<>"'`=]+/)) {
    if (!t || t.startsWith("-")) continue;
    if (HOOK_BINS.has(binName(t)) && !pathLikeToken(t)) continue;
    if (pathLikeToken(t) || tokenExt(t)) out.push(t);
  }
}

// File arguments of an expanded install hook. Command words and script names are not files.
// `node evil` (no extension) is a file argument; `npm run setup` is not.
// `-e` / `--eval` / `-p` text and a `sh -c` / `bash -c` body are read again. `--require=`, `-r`, and `--import=` name a file.
export function npmHookFileArgs(body: string): string[] {
  const walk = (text: string, depth: number): string[] => {
    if (depth > 8) return [];
    const out: string[] = [];
    for (const cmd of splitShell(text)) {
      const argv = shellWords(cmd);
      let i = 0;
      while (i < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i]!)) i++;
      if (i >= argv.length) continue;
      const exe = argv[i]!;
      i++;
      const bin = binName(exe);
      if ((pathLikeToken(exe) || tokenExt(exe)) && !HOOK_BINS.has(bin)) out.push(exe);
      const fileBin = HOOK_FILE_BINS.has(bin);
      const nodeBin = bin === "node" || bin === "nodejs" || bin === "bun";
      const shellBin = bin === "sh" || bin === "bash";
      for (; i < argv.length; i++) {
        const a = argv[i]!;
        if (a === "--") break;
        if (a.startsWith("-")) {
          const eq = a.indexOf("=");
          const name = eq > 0 ? a.slice(0, eq) : a;
          const inline = eq > 0 ? a.slice(eq + 1) : undefined;
          const take = (): string | undefined => {
            if (inline !== undefined) return inline;
            const next = argv[i + 1];
            if (next === undefined || next.startsWith("-")) return undefined;
            i++;
            return next;
          };
          if (shellBin && name === "-c") {
            const nested = take();
            if (nested) out.push(...walk(nested, depth + 1));
            continue;
          }
          if (nodeBin && (name === "-e" || name === "--eval" || name === "-p" || name === "--print")) {
            const code = take();
            if (code) pushSplitFiles(code, out);
            continue;
          }
          if (nodeBin && (name === "-r" || name === "--require" || name === "--import")) {
            const spec = take();
            if (spec) out.push(spec);
            continue;
          }
          continue;
        }
        if (HOOK_BINS.has(binName(a)) && !pathLikeToken(a)) continue;
        if (pathLikeToken(a) || (fileBin && (tokenExt(a) || !a.includes("=")))) out.push(a);
      }
    }
    return out;
  };
  return walk(body, 0);
}

// npm runs `node-gyp rebuild` when binding.gyp is on disk, gypfile is not false, and neither
// install nor preinstall is set. A hook that itself runs node-gyp still reads the gyp file.
export function bindingRunsGyp(pj: Record<string, unknown>): boolean {
  if (pj.gypfile === false) return false;
  const scripts = pj.scripts;
  const s = scripts && typeof scripts === "object" && !Array.isArray(scripts) ? (scripts as Record<string, unknown>) : {};
  const install = typeof s.install === "string" ? s.install : "";
  const pre = typeof s.preinstall === "string" ? s.preinstall : "";
  if (typeof s.install !== "string" && typeof s.preinstall !== "string") return true;
  return /\bnode-gyp\b/.test(`${install}\n${pre}`);
}

// `<!(cmd)` and `<!@(cmd)` are the commands node-gyp runs while it reads binding.gyp.
export function gypCommands(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "<" || text[i + 1] !== "!") continue;
    let j = i + 2;
    if (text[j] === "@") j++;
    if (text[j] !== "(") continue;
    j++;
    let depth = 1;
    const start = j;
    for (; j < text.length && depth > 0; j++) {
      if (text[j] === "(") depth++;
      else if (text[j] === ")") depth--;
    }
    if (depth === 0) out.push(text.slice(start, j - 1));
    i = j - 1;
  }
  return out;
}

function envPathValue(v: string): boolean {
  if (!v || v.length > 240 || /\s/.test(v) || v.includes("://") || v.startsWith("/") || /^[A-Za-z]:[\\/]/.test(v)) return false;
  if (v.startsWith("./") || v.startsWith("../") || v.includes("/")) return true;
  return /\.(?:js|cjs|mjs|node|sh)$/i.test(v);
}

// A hook file that loads `process.env.npm_package_*` reads that value at install time.
// Only a path-shaped value is a file. A version string is not.
export function hookEnvPaths(text: string, pj: Record<string, unknown>): string[] {
  const env = npmPackageEnv(pj);
  const out: string[] = [];
  const re = /process\.env(?:\.|\s*\[\s*["'])npm_package_([A-Za-z0-9_]+)/g;
  for (const m of text.matchAll(re)) {
    const v = env.get(`npm_package_${m[1]}`);
    if (v && envPathValue(v)) out.push(v);
  }
  return out;
}

function npmInstallScripts(bytes: Uint8Array | undefined): Record<string, string> {
  if (!bytes) return {};
  try {
    const pj = JSON.parse(dec.decode(bytes)) as unknown;
    if (!pj || typeof pj !== "object") return { "<unparseable>": "package.json did not parse" };
    return expandNpmScripts(pj as Record<string, unknown>, NPM_INSTALL_SCRIPTS);
  } catch {
    return { "<unparseable>": "package.json did not parse" };
  }
}

function resolveMention(files: FileMap, token: string): string | undefined {
  const rel = token.replace(/^\.\//, "");
  if (!rel || rel.startsWith("/") || rel.split("/").includes("..")) return undefined;
  const bases = rel.startsWith("package/") ? [rel] : [rel, `package/${rel}`];
  for (const base of bases) {
    if (files.has(base)) return base;
    for (const ext of [".js", ".json", ".node", ".cjs", ".mjs"]) {
      if (files.has(base + ext)) return base + ext;
      if (files.has(`${base}/index${ext}`)) return `${base}/index${ext}`;
    }
  }
  return undefined;
}

// require('./rel') and `node ./file.js` inside a hook, even when eval does not close them.
function mentionFiles(files: FileMap, scripts: Record<string, string>): string[] {
  const text = Object.values(scripts).join("\n");
  const out: string[] = [];
  for (const m of text.matchAll(/['"](\.[^'"]+)['"]/g)) {
    const hit = resolveMention(files, m[1] ?? "");
    if (hit) out.push(hit);
  }
  for (const m of text.matchAll(/(?:^|[\s;&|])node\s+(\.\/\S+|\S+\.(?:js|cjs|mjs))/g)) {
    const hit = resolveMention(files, m[1] ?? "");
    if (hit) out.push(hit);
  }
  return out;
}

function reachedFiles(files: FileMap, view: ReturnType<typeof installView>): Set<string> {
  const found = new Set<string>(view.files);
  for (const k of view.gypFiles) found.add(k);
  if (view.gyp) found.add(view.gyp);
  for (const k of mentionFiles(files, view.scripts)) found.add(k);
  for (const k of mentionFiles(files, view.selfScripts ?? {})) found.add(k);
  for (const k of mentionFiles(files, view.escScripts ?? {})) found.add(k);
  for (const k of mentionFiles(files, view.arScripts ?? {})) found.add(k);
  return found;
}

// What only a self-run reached (kind "self"), or only the backslash reading reached (kind "esc"): its files, and what only the
// scripts it alone followed mention. Each kind is compared on its own, so one cannot hide a retarget the other shows.
function selfReached(files: FileMap, view: ReturnType<typeof installView>, kind: "self" | "esc" | "ar" | "st" = "self"): Set<string> {
  const sets = { self: view.selfOnly ?? [], esc: view.escOnly ?? [], ar: view.arOnly ?? [], st: view.stageOnly ?? [] };
  const other = new Set(Object.entries(sets).flatMap(([k, v]) => (k === kind ? [] : v)));
  const self = new Set(sets[kind]);
  const regular = new Set<string>(view.files.filter((k) => !self.has(k) && !other.has(k)));
  for (const k of view.gypFiles) if (!self.has(k)) regular.add(k);
  if (view.gyp) {
    regular.add(view.gyp);
    self.delete(view.gyp);
  }
  for (const k of mentionFiles(files, view.scripts)) {
    regular.add(k);
    self.delete(k);
  }
  for (const k of mentionFiles(files, (kind === "self" ? view.selfScripts : kind === "esc" ? view.escScripts : kind === "ar" ? view.arScripts : undefined) ?? {})) if (!regular.has(k)) self.add(k);
  return self;
}

function configStamp(files: FileMap, manifest: string): string {
  try {
    const pj = JSON.parse(dec.decode(files.get(manifest))) as { config?: unknown };
    return JSON.stringify(pj?.config ?? null);
  } catch {
    return "";
  }
}

function bundledStamp(files: FileMap): string {
  const lines: string[] = [];
  for (const key of [...files.keys()].sort()) {
    if (!key.split("/").includes("node_modules") || !key.endsWith("package.json")) continue;
    try {
      const v = JSON.parse(dec.decode(files.get(key))) as { scripts?: Record<string, unknown> };
      const scripts = v.scripts ?? {};
      lines.push(`${key} ${NPM_INSTALL_SCRIPTS.map((k) => `${k}=${typeof scripts[k] === "string" ? scripts[k] : ""}`).join(" ")}`);
    } catch {
      lines.push(`${key} <unparseable>`);
    }
  }
  return lines.join("\n");
}

function outsideKeys(files: FileMap): string[] {
  const keys = [...files.keys()];
  if (!keys.some((k) => k.startsWith("package/"))) return [];
  return keys.filter((k) => !k.startsWith("package/"));
}

// Lowest version a range allows. `exclusive` means the version itself is not included (`>`).
type Floor = { v: string; exclusive: boolean };
const FLOOR_ZERO: Floor = { v: "0.0.0", exclusive: false };

// "unread" when Bun cannot order the version. That spec holds instead of throwing.
function floorLower(a: Floor, b: Floor): boolean | "unread" {
  let c: number;
  try {
    c = Bun.semver.order(a.v, b.v);
  } catch {
    return "unread";
  }
  if (c < 0) return true;
  if (c > 0) return false;
  return !a.exclusive && b.exclusive;
}

// One comparator, or "upper" when it only caps the range. Wildcards expand to .0.
function comparatorFloor(token: string): Floor | "upper" | "unread" {
  const tok = token.replace(/\+[0-9A-Za-z.-]+$/, "");
  const m = /^(>=|<=|>|<|=|\^|~)?v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?$/.exec(tok);
  if (!m) return "unread";
  const op = m[1] ?? "";
  if (op === "<" || op === "<=") return "upper";
  const major = m[2] ?? "";
  if (major === "*" || major === "x" || major === "X") return FLOOR_ZERO;
  const wild = (p: string | undefined) => p == null || p === "x" || p === "X" || p === "*";
  const minorWild = wild(m[3]);
  const patchWild = wild(m[4]);
  const minor = minorWild ? "0" : (m[3] ?? "0");
  const patch = patchWild ? "0" : (m[4] ?? "0");
  const pre = !minorWild && !patchWild && m[5] ? `-${m[5]}` : "";
  return { v: `${major}.${minor}.${patch}${pre}`, exclusive: op === ">" };
}

// Floor of one alternative (comparators joined by spaces). No lower bound means 0.0.0.
function floorOfAnd(raw: string): Floor | "unread" {
  const s = raw.trim();
  if (!s) return "unread";
  const hy = /^([^\s]+)\s+-\s+([^\s]+)$/.exec(s);
  if (hy) {
    const left = comparatorFloor(hy[1] ?? "");
    if (left === "upper" || left === "unread") return "unread";
    return left;
  }
  const parts = s.split(/\s+/);
  const comps: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i] ?? "";
    if (/^(>=|<=|>|<|=)$/.test(p)) {
      const nxt = parts[i + 1];
      if (!nxt) return "unread";
      comps.push(p + nxt);
      i++;
      continue;
    }
    comps.push(p);
  }
  let lower: Floor | undefined;
  for (const c of comps) {
    const one = comparatorFloor(c);
    if (one === "unread") return "unread";
    if (one === "upper") continue;
    if (!lower) {
      lower = one;
      continue;
    }
    const cmp = floorLower(lower, one);
    if (cmp === "unread") return "unread";
    if (cmp) lower = one;
  }
  return lower ?? FLOOR_ZERO;
}

// Min floor across every `||` alternative. One unreadable alternative makes the whole spec unreadable.
function floorOf(spec: string): Floor | "unread" {
  const alts = spec.split("||").map((s) => s.trim()).filter((s) => s.length > 0);
  if (alts.length === 0) return "unread";
  let best: Floor | undefined;
  for (const alt of alts) {
    const f = floorOfAnd(alt);
    if (f === "unread") return "unread";
    if (!best) {
      best = f;
      continue;
    }
    const cmp = floorLower(f, best);
    if (cmp === "unread") return "unread";
    if (cmp) best = f;
  }
  return best ?? "unread";
}

// `npm:name@range` installs `name`. A bare `npm:name` is any version of that package.
function parseAlias(spec: string): { name: string; range: string } | undefined {
  const m = /^(@[^/\s]+\/[^@\s]+|[^@\s]+)(?:@(.*))?$/.exec(spec.slice(4).trim());
  if (!m) return undefined;
  const name = m[1];
  if (!name || name === "." || name === "..") return undefined;
  const range = (m[2] ?? "*").trim();
  if (!range) return undefined;
  return { name, range };
}

type FieldSpecs = { specs: Map<string, string>; unread: Set<string> };
type DepFields = { peer: FieldSpecs; prod: FieldSpecs; optional: FieldSpecs; bad: string[] };

function emptyField(): FieldSpecs {
  return { specs: new Map(), unread: new Set() };
}

function emptyFields(): DepFields {
  return { peer: emptyField(), prod: emptyField(), optional: emptyField(), bad: [] };
}

function addEdge(map: Map<string, string[]>, name: string, range: string) {
  const list = map.get(name) ?? [];
  list.push(range);
  map.set(name, list);
}

// npm applies field precedence per edge key (the node_modules folder name):
// optionalDependencies, else dependencies, else peerDependencies. An alias
// under a different key is its own install. Aliases are resolved only after
// that choice, then grouped by the package they install.
function depFields(bytes: Uint8Array | undefined): DepFields {
  const out = emptyFields();
  if (!bytes) return out;
  let pj: Record<string, unknown>;
  try {
    const v = JSON.parse(dec.decode(bytes)) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) {
      out.bad.push("<unparseable>");
      return out;
    }
    pj = v as Record<string, unknown>;
  } catch {
    out.bad.push("<unparseable>");
    return out;
  }
  const fields: [keyof Pick<DepFields, "peer" | "prod" | "optional">, string][] = [
    ["peer", "peerDependencies"],
    ["prod", "dependencies"],
    ["optional", "optionalDependencies"],
  ];
  for (const [slot, field] of fields) {
    const block = pj[field];
    if (block == null) continue;
    if (typeof block !== "object" || Array.isArray(block)) {
      out.bad.push(field);
      continue;
    }
    for (const [key, spec] of Object.entries(block as Record<string, unknown>)) {
      if (typeof spec !== "string") {
        out[slot].unread.add(key);
        continue;
      }
      out[slot].specs.set(key, spec.trim());
    }
  }
  return out;
}

function winningSpec(side: DepFields, key: string): string | "unread" | undefined {
  for (const field of [side.optional, side.prod, side.peer]) {
    if (field.unread.has(key)) return "unread";
    const spec = field.specs.get(key);
    if (spec !== undefined) return spec;
  }
  return undefined;
}

function edgeKeys(side: DepFields): string[] {
  const keys = new Set<string>();
  for (const field of [side.optional, side.prod, side.peer]) {
    for (const key of field.specs.keys()) keys.add(key);
    for (const key of field.unread) keys.add(key);
  }
  return [...keys];
}

// Winning spec per key, then one list of ranges per installed package.
function installedRanges(side: DepFields): { ranges: Map<string, string[]>; bad: string[] } {
  const bad = [...side.bad];
  const ranges = new Map<string, string[]>();
  for (const key of edgeKeys(side)) {
    const spec = winningSpec(side, key);
    if (spec === undefined) continue;
    if (spec === "unread") {
      bad.push(`${key} <unreadable>`);
      continue;
    }
    if (/^npm:/i.test(spec)) {
      const alias = parseAlias(spec);
      if (!alias) {
        bad.push(`${key} ${spec}`);
        continue;
      }
      addEdge(ranges, alias.name, alias.range);
      continue;
    }
    addEdge(ranges, key, spec);
  }
  return { ranges, bad };
}

// The package a key installs: itself, or the target of its `npm:` alias. undefined when unread.
function installedName(side: DepFields, key: string): string | undefined {
  const spec = winningSpec(side, key);
  if (spec === undefined || spec === "unread") return undefined;
  if (/^npm:/i.test(spec)) return parseAlias(spec)?.name;
  return key;
}

// Keys on both sides whose installed package changed (an alias swap). The new package is a new
// name to the floor rule, so the key is what ties the two together.
function retargetedKeys(before: DepFields, after: DepFields): string[] {
  const afterKeys = new Set(edgeKeys(after));
  const out: string[] = [];
  for (const key of edgeKeys(before)) {
    if (!afterKeys.has(key)) continue;
    const a = installedName(before, key);
    const b = installedName(after, key);
    if (a !== undefined && b !== undefined && a !== b) out.push(key);
  }
  return out;
}

function sameList(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const as = [...a].sort();
  const bs = [...b].sort();
  return as.every((v, i) => v === bs[i]);
}

// Floors of every spec in the winning field. A version Bun cannot order is unreadable.
function floorSpan(ranges: string[]): { min: Floor; max: Floor } | "unread" {
  let min: Floor | undefined;
  let max: Floor | undefined;
  for (const r of ranges) {
    const f = floorOf(r);
    if (f === "unread") return "unread";
    if (!min || !max) {
      min = f;
      max = f;
      continue;
    }
    const below = floorLower(f, min);
    const above = floorLower(max, f);
    if (below === "unread" || above === "unread") return "unread";
    if (below) min = f;
    if (above) max = f;
  }
  if (!min || !max) return "unread";
  return { min, max };
}

// Each key keeps the spec from its winning field. Keys that install the same
// package all stay in the list. A lower minimum or a lower maximum holds, so
// dropping one of two copies holds. A changed spec whose floor cannot be read
// holds too. A key that now installs a different package (alias swap) holds.
// A new name, a rise, and a removal do not: a new name has no floor to fall from,
// and the surface scan and model review read what it is (OUP-57).
export function dependencyDowngrades(oldFiles: FileMap, newFiles: FileMap): string[] {
  const names: string[] = [];
  const paths = [...new Set([...oldFiles.keys(), ...newFiles.keys()])].filter((p) => isNpmManifest(p));
  for (const p of paths) {
    const oldSide = depFields(oldFiles.get(p));
    const newSide = depFields(newFiles.get(p));
    const before = installedRanges(oldSide);
    const after = installedRanges(newSide);
    if (!sameList(before.bad, after.bad)) names.push("unreadable");
    for (const key of retargetedKeys(oldSide, newSide)) names.push(`${key} (alias target changed)`);
    for (const [name, next] of after.ranges) {
      const prev = before.ranges.get(name);
      if (!prev) continue;
      if (sameList(prev, next)) continue;
      const oldSpan = floorSpan(prev);
      const newSpan = floorSpan(next);
      if (oldSpan === "unread" || newSpan === "unread") {
        names.push(name);
        continue;
      }
      const dropMin = floorLower(newSpan.min, oldSpan.min);
      const dropMax = floorLower(newSpan.max, oldSpan.max);
      if (dropMin === "unread" || dropMax === "unread" || dropMin || dropMax) names.push(name);
    }
  }
  return names;
}

function shrinkwrapChanged(oldFiles: FileMap, newFiles: FileMap): boolean {
  const wrap = (p: string) => basename(p) === "npm-shrinkwrap.json" && !p.split("/").includes("node_modules");
  for (const k of new Set([...oldFiles.keys(), ...newFiles.keys()])) {
    if (!wrap(k)) continue;
    const a = oldFiles.get(k);
    const b = newFiles.get(k);
    if (!a || !b || !bytesEqual(a, b)) return true;
  }
  return false;
}

function installClosureSignals(oldFiles: FileMap, newFiles: FileMap): Signal[] {
  // A release the check cannot get through (a manifest nested past the stack) is held: it is never passed, and never a crash.
  try {
    return closureSignals(oldFiles, newFiles);
  } catch (e) {
    return [{ kind: "install-script", path: "package.json", detail: `scanner fault: the install check stopped (${e instanceof Error ? e.name : "error"})` }];
  }
}

function closureSignals(oldFiles: FileMap, newFiles: FileMap): Signal[] {
  const oldV = installView(oldFiles);
  const newV = installView(newFiles);
  const out = viewSignals(oldFiles, newFiles, oldV, newV);
  // A further reading is compared on its own and only adds: what it finds never changes what the first one holds. A side
  // without it is the reading it would have been built on.
  const have = new Set(out.map((s) => s.detail));
  const add = (o: typeof oldV, n: typeof newV) => {
    for (const s of viewSignals(oldFiles, newFiles, o, n)) {
      if (have.has(s.detail)) continue;
      have.add(s.detail);
      out.push(s);
    }
  };
  if (oldV.second || newV.second) add(oldV.second ?? oldV, newV.second ?? newV);
  if (oldV.spelled || newV.spelled) add(oldV.spelled ?? oldV.second ?? oldV, newV.spelled ?? newV.second ?? newV);
  return out;
}

function viewSignals(oldFiles: FileMap, newFiles: FileMap, oldV: ReturnType<typeof installView>, newV: ReturnType<typeof installView>): Signal[] {
  const path = newV.manifest || oldV.manifest || "package.json";
  const out: Signal[] = [];
  const seen = new Set<string>();
  const push = (detail: string) => {
    if (seen.has(detail)) return;
    seen.add(detail);
    out.push({ kind: "install-script", path, detail: detail.slice(0, 200) });
  };
  const inert =
    prepareInert(oldV.scripts, otherInstallEntry(oldFiles, oldV.manifest)) && prepareInert(newV.scripts, otherInstallEntry(newFiles, newV.manifest));
  // A script only a self-run followed is compared too (its body still runs).
  const oldScripts = { ...oldV.arScripts, ...oldV.escScripts, ...oldV.selfScripts, ...oldV.scripts };
  const newScripts = { ...newV.arScripts, ...newV.escScripts, ...newV.selfScripts, ...newV.scripts };
  for (const k of new Set([...Object.keys(oldScripts), ...Object.keys(newScripts)])) {
    if (k === "prepare" && inert) continue;
    if (oldScripts[k] !== newScripts[k]) push(`script ${k}`);
    // main's own test: a key followed regularly on one side only.
    if (Object.hasOwn(oldV.scripts, k) !== Object.hasOwn(newV.scripts, k)) push(`script ${k}`);
    // The same for a script only the self-runs followed, and only the backslash reading followed: each kind on its own.
    if (Object.hasOwn(oldV.selfScripts ?? {}, k) !== Object.hasOwn(newV.selfScripts ?? {}, k)) push(`script ${k}`);
    if (Object.hasOwn(oldV.escScripts ?? {}, k) !== Object.hasOwn(newV.escScripts ?? {}, k)) push(`script ${k}`);
    if (Object.hasOwn(oldV.arScripts ?? {}, k) !== Object.hasOwn(newV.arScripts ?? {}, k)) push(`script ${k}`);
  }
  const missN = new Set(newV.missing);
  for (const p of oldV.missing) if (!missN.has(p)) push(`file ${p}`);
  const missO = new Set(oldV.missing);
  for (const p of newV.missing) if (!missO.has(p)) push(`file ${p}`);
  // A retarget reaches a different key even when both files sit in both trees.
  const oldReached = reachedFiles(oldFiles, oldV);
  const newReached = reachedFiles(newFiles, newV);
  let stageNamed = false;
  // a stage channel contributed on either side (a file reached by the stage pass alone, equal or not)
  let stageUsed = false;
  const pushStage = (k: string) => {
    stageNamed = true;
    push(`file ${k}`);
  };
  const retargets = (oV: typeof oldV, nV: typeof newV, oR: Set<string>, nR: Set<string>) => {
    for (const k of oR) if (!nR.has(k)) push(`file ${k}`);
    for (const k of nR) if (!oR.has(k)) push(`file ${k}`);
    // A file only a self-run read reached on one side but another read reaches on the other is a retarget (`npx . ; node .` with main moved).
    for (const kind of ["self", "esc", "ar"] as const) {
      const a = selfReached(oldFiles, oV, kind);
      const b = selfReached(newFiles, nV, kind);
      for (const k of oR) if (a.has(k) !== b.has(k)) push(`file ${k}`);
    }
    // The stage pass's own channel, named as a stage file (the cap is named with it).
    const oSt = selfReached(oldFiles, oV, "st");
    const nSt = selfReached(newFiles, nV, "st");
    if (oSt.size > 0 || nSt.size > 0) stageUsed = true;
    for (const k of oR) if (oSt.has(k) !== nSt.has(k)) pushStage(k);
  };
  retargets(oldV, newV, oldReached, newReached);
  // What the bare-line read and the stage pass reached is compared as it is: the main read's widening may hold every file on both sides.
  {
    const oA = new Set(oldV.arAll ?? []);
    const nA = new Set(newV.arAll ?? []);
    for (const k of oA) if (!nA.has(k)) push(`file ${k}`);
    for (const k of nA) if (!oA.has(k)) push(`file ${k}`);
    const oS = new Set(oldV.stageAll ?? []);
    const nS = new Set(newV.stageAll ?? []);
    for (const k of oS) if (!nS.has(k)) pushStage(k);
    for (const k of nS) if (!oS.has(k)) pushStage(k);
    // The entry the root names in an unresolved line's replay: a main moved between two files that reach the same files shows here.
    const oL = new Set(oldV.looseReach ?? []);
    const nL = new Set(newV.looseReach ?? []);
    for (const e of oL) if (!nL.has(e)) push(`file ${e.slice(e.lastIndexOf("\0") + 1)}`);
    for (const e of nL) if (!oL.has(e)) push(`file ${e.slice(e.lastIndexOf("\0") + 1)}`);
  }
  // An imports-map entry a reached #name resolved to: a different one on the two sides holds, though the same files may be reached (a swap of two conditions).
  {
    const oI = new Set(oldV.importsReach ?? []);
    const nI = new Set(newV.importsReach ?? []);
    const at = (e: string) => e.slice(0, e.indexOf("\0"));
    for (const e of oI) if (!nI.has(e)) push(`file ${at(e)}`);
    for (const e of nI) if (!oI.has(e)) push(`file ${at(e)}`);
  }
  // A widening that takes every file puts every file on both sides in the sets above, so a main or bin moved between two files
  // both releases hold shows nowhere there. The same comparison on the reads without those widenings still shows it (a side that
  // never widened is its own narrow read). Holding more is the only change: a difference found here is one more `file` signal.
  if (oldV.narrow || newV.narrow) {
    const oN = oldV.narrow ?? oldV;
    const nN = newV.narrow ?? newV;
    retargets(oN, nN, reachedFiles(oldFiles, oN), reachedFiles(newFiles, nN));
  }
  // The same for a path that is missing: a self-run read alone reached it on one side only.
  const oldMissSelf = new Set(oldV.selfMissing ?? []);
  const newMissSelf = new Set(newV.selfMissing ?? []);
  const oldMissEsc = new Set(oldV.escMissing ?? []);
  const newMissEsc = new Set(newV.escMissing ?? []);
  const oldMissAr = new Set(oldV.arMissing ?? []);
  const newMissAr = new Set(newV.arMissing ?? []);
  for (const p of oldV.missing) if (missN.has(p) && (oldMissSelf.has(p) !== newMissSelf.has(p) || oldMissEsc.has(p) !== newMissEsc.has(p) || oldMissAr.has(p) !== newMissAr.has(p))) push(`file ${p}`);
  for (const k of oldReached) {
    if (!newReached.has(k)) continue;
    const a = oldFiles.get(k);
    const b = newFiles.get(k);
    if (!a || !b || !bytesEqual(a, b)) push(`file ${k}`);
  }
  // npm exposes the `config` block to every install hook as `npm_package_config_*`. A hook can
  // read it in forms no text test resolves (a computed name, a shell default), so any change
  // to the block holds whenever the package has an install hook at all.
  if ((oldV.hook || newV.hook) && configStamp(oldFiles, oldV.manifest) !== configStamp(newFiles, newV.manifest)) push("config");
  if (bundledStamp(oldFiles) !== bundledStamp(newFiles)) push("bundled");
  for (const k of new Set([...outsideKeys(oldFiles), ...outsideKeys(newFiles)])) {
    const a = oldFiles.get(k);
    const b = newFiles.get(k);
    if (!a || !b || !bytesEqual(a, b)) push(`file ${k}`);
  }
  // The bin stamp is compared whenever the install runs anything: an install hook, a gyp file the view read (the implicit node-gyp build of a binding.gyp at any depth, or one a hook reaches), any file the view read (a manifest field that names a file, such as `prebuild.test`, can run one), or another install entry (a root binding.gyp or `gypfile: true`, a bundled dependency with an install hook or a binding.gyp: otherInstallEntry). Each of these terms, as a pair for the old and new side, has a row in test/install-closure-bin-stamp-terms.test.ts that fails without it (one side alone only for otherInstallEntry).
  const installRuns = oldV.hook || newV.hook || oldV.gyp !== undefined || newV.gyp !== undefined || oldV.files.length > 0 || newV.files.length > 0 || otherInstallEntry(oldFiles, oldV.manifest) || otherInstallEntry(newFiles, newV.manifest);
  if (installRuns && oldV.binStamp !== newV.binStamp) push("bin");
  // A self-run of a write-and-spawn file that moved: the reach holds both files on each side when a hook names them, so the move is in no reach comparison.
  if ((oldV.selfWs ?? []).join("\0") !== (newV.selfWs ?? []).join("\0")) push("self-run target");
  // A dependency floor that fell, or a spec we cannot read, changes which
  // package's install scripts npm will run. An added or changed shrinkwrap
  // pins those versions and is the same kind of change.
  for (const name of dependencyDowngrades(oldFiles, newFiles)) push(`dependency ${name}`);
  if (shrinkwrapChanged(oldFiles, newFiles)) push("shrinkwrap");
  // The surface matched. A cap still holds, because the closure above is incomplete.
  // A download, an eval, or an unresolved runner does not.
  // A side that stopped does not run all of its reads, so the stage files the other side reached are not all a difference: the cap is named too.
  {
    const surfaceMatched = out.length === 0;
    // Both sides' caps are named: a stage pass can stop a side on a cap of its own that shadows the cap the side's main reading stopped on.
    const caps = new Set([...(newV.holds ?? [newV.hold]), ...(oldV.holds ?? [oldV.hold])]);
    if (surfaceMatched || stageNamed || stageUsed) for (const cap of caps) if (cap && surfaceCap(cap)) push(cap);
    if (surfaceMatched) {
      const cap = newV.hold ?? oldV.hold;
      // A stop only the narrow read made (the wide read already holds the file the narrow one adds by name, so it never reaches that cap)
      // aborts that read before it follows `node .`: its reached sets are incomplete. Holding is the only safe reading.
      const narrowStop = newV.narrow?.hold ?? oldV.narrow?.hold;
      if (!cap && narrowStop) push(`narrow read: ${narrowStop}`);
    }
  }
  // A file an npm-run-all --npm-path names holds when its bytes change (or it is added or removed); it is in no reach comparison. It comes after the cap block, so it adds its detail to the base's and never turns the surface unmatched first.
  for (const k of new Set([...(oldV.npmFiles ?? []), ...(newV.npmFiles ?? []), ...(oldV.wsFiles ?? []), ...(newV.wsFiles ?? [])])) {
    const a = oldFiles.get(k);
    const b = newFiles.get(k);
    if (!a || !b || !bytesEqual(a, b)) push(`file ${k}`);
  }
  // Install text over this length holds. Also after the cap block, for the same reason.
  for (const why of [...(newV.long ?? []), ...(oldV.long ?? [])]) push(`scanner fault: ${why}`);
  return out;
}

// A duplicate path, case-fold collision or unreadable entry: what an installer writes can differ from the file read here.
// A bundled node_modules member: a dependency's contents, which a carried note would stop reviewing as one.
// A path collision: two distinct paths of the release landed on one path after the npm strip or normalizePaths, so the
// map holds one file for both (package/x and other/x, demo-1.data/x and demo-2.data/x), with or without another note.
const ALWAYS_HOLD_NOTE = new Set(["duplicate path", "case-fold", "unreadable tar entry", "node_modules", "path collision", "unstored member", "zip member"]);

const BUILD_INCLUDE_RE = /^\s*(data|data-files|data_files|include|force-include|shared-data|package-data|package_data)\s*=/;

/**
 * Import-time payload in an `__init__.py` (python runs it when anything imports the package): an added line that starts at column 0 (a form feed at the start is not indentation)
 * and spawns a process, runs exec or eval, opens a connection, starts a thread or imports by name. Lines are read as python reads them: NFKC names, a backslash continuation joined, a lone CR a line end.
 * The only exemptions are the two stock namespace lines (pkgutil's extend_path and pkg_resources' declare_namespace), each matched as the whole line. Not covered: an indented line, an aliased or getattr-reached call, and a payload in another module the `__init__` imports.
 * Each pattern has only literal characters between its `\s*` runs (and `(?:\s*\))*` starts every repeat with its own `\s*`), so match time is linear in the line.
 */
const INIT_BREAK = /\r\n|[\n\r]/;
/** `a.b.c(` as a call, with any wrapping parentheses after a name: `(os).system(`, `(os.system)(`, `os . system ( `. Every `\s*` sits next to a literal, so the match time is linear in the line. */
const WRAP = String.raw`(?:\s*\))*`;
const callOf = (chain: string) => String.raw`${chain}${WRAP}\s*\(`;
const dotted = (...parts: string[]) => parts.join(String.raw`${WRAP}\s*\.\s*`);
const NOT_WORD = String.raw`(?<!\w)`;
const INIT_CALLS: [string, RegExp][] = [
  ["spawn", new RegExp(NOT_WORD + "(?:" + [
    callOf(dotted("subprocess", "(?:Popen|run|call|check_output|check_call|getoutput|getstatusoutput)")),
    callOf(dotted("os", "(?:system|popen|exec[lv]p?e?|spawn[lv]p?e?|posix_spawnp?)")),
    callOf(dotted("pty", "spawn")),
    callOf(dotted("asyncio", "create_subprocess_(?:exec|shell)")),
  ].join("|") + ")")],
  // a name after a dot (`model.eval()`) is a method of something else; only the builtins module prefix counts
  ["exec", new RegExp("(?<![\\w.][ \\t]*)" + callOf("(?:exec|eval)") + "|" + NOT_WORD + "(?:" + [
    callOf(dotted("(?:__builtins__|builtins)", "(?:exec|eval)")),
    callOf(dotted("runpy", "run_(?:path|module)")),
    callOf(dotted("pickle", "loads?")),
    callOf(dotted("ctypes", "(?:CDLL|PyDLL|WinDLL|OleDLL)")),
    callOf(dotted("ctypes", "cdll", "LoadLibrary")),
  ].join("|") + ")|(?<![\\w])" + callOf("exec_module"))],
  ["network", new RegExp(NOT_WORD + "(?:" + [
    callOf(dotted("urllib", "request", String.raw`\w+`)),
    callOf("urlopen"),
    callOf(dotted("requests", "(?:get|post|put|patch|delete|head|request|Session)")),
    callOf(dotted("http", "client", String.raw`\w+`)),
    callOf(dotted("httpx", "(?:get|post|put|patch|delete|head|request|Client|AsyncClient)")),
    callOf(dotted("urllib3", String.raw`\w+`)),
    callOf(dotted("socket", "(?:socket|create_connection)")),
  ].join("|") + ")")],
  ["thread", new RegExp(NOT_WORD + "(?:" + [
    callOf(dotted("threading", "(?:Thread|Timer)")),
    callOf(dotted("multiprocessing", "Process")),
  ].join("|") + ")")],
  ["dynimport", new RegExp(NOT_WORD + "(?:" + [callOf("__import__"), callOf(dotted("importlib", "import_module"))].join("|") + ")")],
];
const STOCK_NAMESPACE_LINES = [
  /^__path__ = __import__\((["'])pkgutil\1\)\.extend_path\(__path__, __name__\)[ \t]*(?:#.*)?$/,
  /^__import__\((["'])pkg_resources\1\)\.declare_namespace\(__name__\)[ \t]*(?:#.*)?$/,
];
function initLines(text: string): string[] {
  const t = text.normalize("NFKC");
  const lines = (x: string) => x.split(INIT_BREAK).map((l) => l.trimEnd());
  return [...lines(t), ...lines(t.replace(/\\(?:\r\n|[\n\r])/g, ""))];
}
function initImportTimeLines(oldText: string | undefined, newText: string): { kind: string; line: string }[] {
  const had = new Set(initLines(oldText ?? ""));
  const out: { kind: string; line: string }[] = [];
  const all = initLines(newText);
  const formatted = TRIPLE_FORMAT_OPEN_RE.test(newText);
  for (const [i, l] of all.entries()) {
    if (had.has(l)) continue;
    const c = l.replace(/^\f+/, "");
    if (c === "" || c[0] === " " || c[0] === "\t" || (c[0] === "#" && !commentMayRun(c, all[i - 1], formatted))) continue;
    if (STOCK_NAMESPACE_LINES.some((re) => re.test(c))) continue;
    const hit = INIT_CALLS.find(([, re]) => re.test(l));
    if (hit) out.push({ kind: hit[0], line: l });
  }
  return out;
}
/** The old release's file at the same place under a different first directory (an sdist: `pkg-1.0/pkg/__init__.py` for `pkg-1.1/pkg/__init__.py`), only when each release is one directory deep from a single root and the path under it has exactly one match. */
function oldUnderOtherRoot(p: string, oldFiles: FileMap, newFiles: FileMap): string | undefined {
  const root = (m: FileMap) => {
    const roots = new Set([...m.keys()].map((k) => (k.includes("/") ? k.slice(0, k.indexOf("/")) : "")));
    return roots.size === 1 && !roots.has("") ? [...roots][0]! : undefined;
  };
  const ro = root(oldFiles), rn = root(newFiles);
  if (ro === undefined || rn === undefined || ro === rn || !p.startsWith(rn + "/")) return undefined;
  const k = ro + p.slice(rn.length);
  return oldFiles.has(k) ? k : undefined;
}

/** The old release's pyproject.toml at the same place under a different first directory (`pkg-1.0/pyproject.toml` for `pkg-1.1/pyproject.toml`), when there is exactly one. */
function oldPyprojectKey(p: string, oldFiles: FileMap): string | undefined {
  const parts = p.split("/");
  if (parts.length !== 2) return undefined;
  const same = [...oldFiles.keys()].filter((k) => k.split("/").length === 2 && k.split("/")[1]!.toLowerCase() === parts[1]!.toLowerCase());
  return same.length === 1 ? same[0] : undefined;
}

export function prepass(eco: Ecosystem, oldFiles: FileMap, newFiles: FileMap): PrepassResult {
  const hard: Signal[] = [];
  const soft: Signal[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];

  // A tar note holds when the old release did not have it: a new link, homoglyph, root file and the like, or every note
  // of a first release. One the same pair's old side had too is carried over and shown, each old note used once, with
  // exceptions that still hold: a symlink whose target bytes changed, a hardlink whose target name is unread, and the
  // ALWAYS_HOLD_NOTE kinds. A hardlink's target name is in its key, so a retarget to identical bytes is a new note. A
  // collided note (two paths of a release on one normalized key) holds on either side: the map shows only one of them.
  const oldPool = new Map<string, TarNote[]>();
  for (const n of tarNoteEntries(oldFiles)) {
    const k = `${n.pair ?? ""}\0${n.key}`;
    const pool = oldPool.get(k);
    if (pool) pool.push(n);
    else oldPool.set(k, [n]);
  }
  const carriedTarNotes: string[] = [];
  const linkAt = (n: TarNote) => n.paths?.[0] ?? n.note.slice(n.kind.length + 1);
  // A merged note names its artifact, so a hold and a carry with one text tell which file each is about.
  // The name is shown with backslashes, tildes and control characters escaped, so two names never show alike and a
  // cut name's bare `~hash~` is never a real name's. A long name is cut in the middle: the head and the tail with a
  // short hash of the whole name between, so the note's own path is what the detail keeps. Cuts fall between code
  // points, never inside an escape.
  const label = (from: string) => {
    const unit = (c: string) => (c === "\\" || c === "~" ? `\\${c}` : /[\u0000-\u001f\u007f]/.test(c) ? `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}` : c);
    const units = [...from].map(unit);
    if (units.join("").length <= 60) return units.join("");
    const take = (list: string[]) => {
      const out: string[] = [];
      let n = 0;
      for (const u of list) {
        if (n + u.length > 24) break;
        out.push(u);
        n += u.length;
      }
      return out;
    };
    const hash = new Bun.CryptoHasher("sha256").update(from).digest("hex").slice(0, 6);
    return `${take(units).join("")}~${hash}~${take([...units].reverse()).reverse().join("")}`;
  };
  const shown = (n: TarNote) => (n.from !== undefined ? `${label(n.from)}: ${n.note}` : n.note);
  // The file the note is about, at its key in this map (a merged key), for the reviewer's pointer.
  const pathOf = (n: TarNote) => (n.paths?.[0] && !n.paths[0].startsWith("\0") ? n.paths[0] : n.note.split(" ").slice(1).join(" ") || "archive");
  const sameLink = (o: TarNote, n: TarNote) => {
    const a = oldFiles.get(linkAt(o));
    const b = newFiles.get(linkAt(n));
    return !!a && !!b && isLink(a) && isLink(b) && a.length === b.length && Buffer.compare(a, b) === 0;
  };
  for (const n of tarNoteEntries(newFiles)) {
    const kind = n.kind;
    const pool = oldPool.get(`${n.pair ?? ""}\0${n.key}`) ?? [];
    const ok = !n.collided && !ALWAYS_HOLD_NOTE.has(kind) && (kind !== "hardlink" || (n.target !== undefined && n.target !== null));
    // Any old note on the same key may be this one's counterpart; each is used once.
    const at = ok ? pool.findIndex((o) => !o.collided && (kind !== "symlink" || sameLink(o, n))) : -1;
    if (at >= 0) {
      pool.splice(at, 1);
      carriedTarNotes.push(shown(n));
    } else hard.push({ kind: "tar-entry", path: pathOf(n), detail: shown(n).slice(0, 200) });
  }

  for (const p of oldFiles.keys()) if (!newFiles.has(p)) removed.push(p);
  for (const [p, bytes] of newFiles) {
    const prev = oldFiles.get(p);
    if (!prev) added.push(p);
    else if (!bytesEqual(prev, bytes)) changed.push(p);
  }

  // A link named as a startup hook, or pointing outside the package, is hard whether or not it changed.
  for (const [p, bytes] of newFiles) {
    if (!isLink(bytes)) continue;
    const target = dec.decode(bytes);
    if (isPythonStartupHook(p)) hard.push({ kind: "link-startup-hook", path: p, detail: `symlink with a startup hook name; pip installs its target as the file: ${target.slice(0, 200)}` });
    else if (linkEscapes(artifactPath(newFiles, p), target)) hard.push({ kind: "link-outside", path: p, detail: `symlink outside the package: ${target.slice(0, 200)}` });
    else if (!oldFiles.has(p) || !bytesEqual(oldFiles.get(p)!, bytes)) soft.push({ kind: "symlink", path: p, detail: `symlink to ${target.slice(0, 160)}` });
  }

  if (eco === "pypi") {
    for (const p of added) {
      if (isPythonStartupHook(p)) hard.push({ kind: "startup-hook", path: p, detail: "new interpreter startup hook (.pth / sitecustomize / usercustomize)" });
    }
    for (const p of changed) {
      if (!isPythonStartupHook(p)) continue;
      const before = oldFiles.has(p) ? dec.decode(oldFiles.get(p)!) : undefined;
      const text = dec.decode(newFiles.get(p)!);
      // site runs a .pth line that starts with "import" plus a space or tab; sitecustomize and usercustomize are code, so a gained line runs at startup unless it is a comment that cannot end an open string.
      // Lines end at every break site reads (a lone CR, form feed, the Unicode separators), and a line compares without its trailing white space. Code is read a second time split at CR and LF only,
      // where python's compiler ends a line: inside a string the other breaks end nothing, so a piece that starts with # can belong to the line before it.
      const had = new Set(startupLines(before ?? ""));
      const gained = basename(p).endsWith(".pth")
        ? startupLines(text).filter((l) => !had.has(l) && /^import[ \t]/.test(l))
        : [startupLines, (t: string) => t.split(SOURCE_BREAK).map((l) => l.trimEnd())].flatMap((split) => gainedCodeLines(split, before ?? "", text));
      if (gained.length) hard.push({ kind: "startup-hook-exec-added", path: p, detail: `existing startup hook gained a line that runs at startup: ${gained[0]!.trim().slice(0, 200)}` });
      else if (!basename(p).endsWith(".pth") && oddCoding(text)) hard.push({ kind: "startup-hook-coding", path: p, detail: "changed startup code declares a source encoding other than utf-8, ascii or latin-1, which can turn a comment into code" });
      else soft.push({ kind: "startup-hook-changed", path: p, detail: "existing startup hook changed" });
    }
    for (const p of [...added, ...changed]) {
      if (basename(p).toLowerCase() !== "__init__.py") continue;
      const prev = oldFiles.get(p) ?? oldFiles.get(oldUnderOtherRoot(p, oldFiles, newFiles) ?? "");
      const before = prev ? dec.decode(prev) : undefined;
      const text = dec.decode(newFiles.get(p)!);
      const gained = initImportTimeLines(before, text);
      // the same lines initImportTimeLines searches: column 0, not a comment
      const formatted = TRIPLE_FORMAT_OPEN_RE.test(text);
      const judged = initLines(text).filter((l, i, all) => !/^\f*#/.test(l) || commentMayRun(l, all[i - 1], formatted));
      const long = longLine(judged, new Set(initLines(before ?? "")), /^\f*(?:[ \t]|$)/);
      if (long) hard.push({ kind: "init-import-time", path: p, detail: `__init__.py gained ${long}` });
      if (gained.length) hard.push({ kind: "init-import-time", path: p, detail: `__init__.py gained a column-0 line that runs at import (${gained[0]!.kind}): ${gained[0]!.line.trim().slice(0, 200)}` });
    }
    for (const p of [...added, ...changed]) {
      if (basename(p).toLowerCase() !== "pyproject.toml" || p.split("/").length > 2) continue;
      // An sdist's files sit under one versioned directory that differs per release: pair by the path without it when the path itself is not in the old release.
      const prev = oldFiles.get(p) ?? oldFiles.get(oldPyprojectKey(p, oldFiles) ?? "");
      for (const h of buildSystemHolds(prev ? dec.decode(prev) : undefined, dec.decode(newFiles.get(p)!))) hard.push({ kind: h.kind, path: p, detail: h.detail });
    }
    for (const p of [...added, ...changed]) {
      if (basename(p).toLowerCase() !== "setup.py" || p.split("/").length > 2) continue;
      const before = oldFiles.has(p) ? dec.decode(oldFiles.get(p)!) : undefined;
      const text = dec.decode(newFiles.get(p)!);
      // utf-8 and, where a cookie says so, latin-1: python takes the first of two cookies, so both readings are judged
      const read = (bytes: Uint8Array) => {
        const utf8 = dec.decode(bytes);
        return latinCoded(utf8) ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1") : utf8;
      };
      const gained = setupExecLines(before, text);
      const old = oldFiles.get(p);
      if (!gained.length && latinCoded(text)) gained.push(...setupExecLines(old && read(old), read(newFiles.get(p)!)));
      const long = longLine(sourceLines(joinSplitVersionReads(text)), new Set(sourceLines(before ?? "")), /^[ \t\f]*#/);
      if (long) hard.push({ kind: "setup-exec", path: p, detail: `setup.py gained ${long}` });
      if (gained.length) hard.push({ kind: "setup-exec", path: p, detail: `setup.py gained an exec or eval call: ${gained[0]!.trim().slice(0, 200)}` });
      // another source encoding can turn a comment into code
      const why = "setup.py declares a source encoding other than utf-8, ascii or latin-1, which can turn a comment into code";
      // Under a codec the old release already declared, what python reads cannot be told from the lines: a line ending joins two or not (hz,
      // unicode_escape), and a removed cookie changes the codec. So any change of the bytes holds; this file is here because they changed.
      if (before !== undefined && oddCoding(before)) hard.push({ kind: "setup-coding", path: p, detail: `${why}; the old release declared one and the file changed` });
      else if (oddCoding(text)) hard.push({ kind: "setup-coding", path: p, detail: why });
    }
    for (const p of [...added, ...changed]) {
      const b = basename(p);
      if (b !== "pyproject.toml" && b !== "setup.cfg" && b !== "setup.py" && b !== "MANIFEST.in") continue;
      const lines = addedLines(oldFiles.has(p) ? dec.decode(oldFiles.get(p)!) : undefined, dec.decode(newFiles.get(p)!));
      for (const l of lines) {
        if (BUILD_INCLUDE_RE.test(l)) hard.push({ kind: "build-include", path: p, detail: `new build include: ${l.trim().slice(0, 200)}` });
      }
    }
  }

  if (eco === "npm") {
    const pj = [...newFiles.keys()].filter((p) => p.split("/").length <= 2 && basename(p) === "package.json");
    for (const p of pj) {
      const before = npmInstallScripts(oldFiles.get(p));
      const after = npmInstallScripts(newFiles.get(p));
      const inert = prepareInert(after, otherInstallEntry(newFiles, p)) && prepareInert(before, otherInstallEntry(oldFiles, p));
      for (const [k, v] of Object.entries(after)) {
        if (k === "prepare" && inert) continue;
        if (before[k] !== v) hard.push({ kind: "install-script", path: p, detail: `${k}: ${v.slice(0, 200)}` });
      }
    }
    for (const signal of installClosureSignals(oldFiles, newFiles)) hard.push(signal);
  }

  for (const p of [...added, ...changed]) {
    const bytes = newFiles.get(p)!;
    if (bytes.length > LARGE_FILE_BYTES) {
      soft.push({ kind: "large-file", path: p, detail: `${bytes.length} bytes, not scanned` });
      continue;
    }
    const lines = addedLines(oldFiles.has(p) ? dec.decode(oldFiles.get(p)!) : undefined, dec.decode(bytes));
    const seen = new Set<string>();
    for (const l of lines) {
      for (const { kind, re } of SOFT_PATTERNS) {
        if (seen.has(kind) || !re.test(l)) continue;
        seen.add(kind);
        soft.push({ kind, path: p, detail: l.trim().slice(0, 160) });
      }
    }
  }

  soft.push(...dependencySignals(eco, oldFiles, newFiles));
  soft.push(...ecosystemSignals(oldFiles, newFiles));

  return { hard, soft, added, removed, changed, ...(carriedTarNotes.length ? { carriedTarNotes } : {}) };
}
