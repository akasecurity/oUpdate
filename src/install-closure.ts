// Install-time closure of one npm artifact. A command we cannot reduce to a known
// form holds the release. Caps hold too: a long pattern, a glob we do not expand,
// or more keys than the star walk is allowed to touch.
import { flagBody, optNameGroup } from "./shell-classes.ts";
import { sudoOpt, sudoLookupDir, sudoLookupDirAttached, sudoShellFlag, SUDO_SHORT_VALUE } from "./sudo-opts.ts";
import { WRAP_STEP, wrapStep } from "./wrap-step.ts";
export { wrapStepCount } from "./wrap-step.ts";
export { sudoOpt, sudoLookupDir };
import { gypCommands, starMatch, STAR_KEY_MAX, STAR_PATTERN_MAX, STAR_TEXT_MAX, surfaceCap, type FileMap } from "./prepass.ts";

export interface InstallView {
  hold?: string;
  // every cap the two readings stopped on (hold is the first)
  holds?: string[];
  manifest: string;
  files: string[];
  // The files only a self-run read (a runner that runs the package itself) reached.
  selfOnly?: string[];
  // The missing paths only a self-run read reached.
  selfMissing?: string[];
  // The same for what only the backslash reading reached (kept apart from the self-run reads: a retarget shows against either).
  escOnly?: string[];
  escMissing?: string[];
  // The same for what only the bare `((` widening reached (a third kind: it must not mask a retarget the backslash reading shows).
  arOnly?: string[];
  // Every file the bare-line and stage reads (records of their own) reached, those the main read reached too: a widening of the main read puts
  // every file on both sides in `files`, and a main the stage read reaches by name (`node . | cat`) moved between two of them shows here.
  arAll?: string[];
  // The files the stage pass reached, compared apart from every other read.
  stageAll?: string[];
  // The files the stage pass reached that the main reading did not: compared as the self-run and backslash readings are (selfReached).
  stageOnly?: string[];
  // The entry the root names in the replay of an unresolved line, as `<cwd>\0<line>\0<file>`: compared as a set, so a main that moves between two
  // byte-unchanged files shows even when the files it and the other stages reach are the same on both sides.
  looseReach?: string[];
  importsReach?: string[];
  arMissing?: string[];
  // The files an npm-run-all --npm-path value names: a changed one holds, and they are in no reach comparison.
  npmFiles?: string[];
  // The files a file that writes a loader surface and starts a process puts in play: a changed one holds, and they are in no reach comparison.
  wsFiles?: string[];
  // The write-and-spawn files a self-run (`node .`, `npx .`, a bin) runs: compared as a set, because the files it reaches can be the same on both sides
  // (a preinstall names both) while the one it runs moved.
  selfWs?: string[];
  gypFiles: string[];
  missing: string[];
  scripts: Record<string, string>;
  // Scripts only a self-run read followed.
  selfScripts?: Record<string, string>;
  escScripts?: Record<string, string>;
  arScripts?: Record<string, string>;
  gyp?: string;
  // Set when a preinstall, install, postinstall, or prepare script is non-empty.
  hook: boolean;
  // package.json `bin`, `directories.bin` and a string `name`, compared whenever the install runs anything (a hook, a gyp file the view read at any depth, any file the view read, or another install entry; see prepass).
  binStamp: string;
  // Set only when a widening happened (every file, the whole package, a hook's reach, a same or named directory): the same view read
  // with those widenings left out. What a manifest field (main, bin) or a runner reaches by name shows there, where the widening puts every file on
  // both sides and a retarget between two unchanged files would not show in `files`.
  narrow?: InstallView;
}

const LIFECYCLE = ["preinstall", "install", "postinstall"] as const;

/** True when the tarball has an install-time entry point besides the root pre/install/postinstall scripts: a root binding.gyp or `gypfile: true` (an implicit node-gyp rebuild; yarn runs it even with `gypfile: false`), or anything under node_modules (bundled dependencies run their lifecycle scripts) with a lifecycle script or a binding.gyp. Any of them can run `npm run prepare` through indirection. */
export function otherInstallEntry(files: FileMap, manifest: string): boolean {
  const dir = manifest.includes("/") ? manifest.slice(0, manifest.lastIndexOf("/") + 1) : "";
  const nested = `${dir}node_modules/`;
  for (const [k, bytes] of files) {
    if (!k.startsWith(dir)) continue;
    const rel = k.slice(dir.length);
    const base = rel.slice(rel.lastIndexOf("/") + 1).toLowerCase();
    if (base === "binding.gyp" && (!rel.includes("/") || k.startsWith(nested))) return true;
    if (base === "package.json" && k.startsWith(nested)) {
      try {
        const v = JSON.parse(new TextDecoder("utf-8", { fatal: false }).decode(bytes)) as { scripts?: unknown; gypfile?: unknown };
        const sc = v && typeof v.scripts === "object" && v.scripts ? (v.scripts as Record<string, unknown>) : {};
        if (v?.gypfile === true || LIFECYCLE.some((n) => typeof sc[n] === "string" && (sc[n] as string).trim().length > 0)) return true;
      } catch {
        return true;
      }
    } else if (base === "package.json" && !rel.includes("/")) {
      try {
        const v = JSON.parse(new TextDecoder("utf-8", { fatal: false }).decode(bytes)) as { gypfile?: unknown };
        if (v?.gypfile === true) return true;
      } catch {
        return true;
      }
    }
  }
  return false;
}

const INSTALL = ["preinstall", "install", "postinstall", "prepare"] as const;

/** npm, pnpm, yarn and bun do not run `prepare` when they install a registry tarball (only for git and local dependencies, and at the root), so a change to it alone is no install-time signal. That holds only when nothing else can start it: any non-empty preinstall, install or postinstall keeps `prepare` a signal, because the script or a file it runs can call `npm run prepare` (or preprepare/postprepare) through indirection no static read resolves (a file that shells out, an escaped name, `$(...)`, eval). The files it names are still read by the reviewer. */
export function prepareInert(scripts: Record<string, unknown>, otherEntry = false): boolean {
  if (otherEntry) return false;
  return !LIFECYCLE.some((k) => typeof scripts[k] === "string" && (scripts[k] as string).trim().length > 0);
}
const PRIMARY_EXT = [".js", ".json", ".node", ".cjs", ".mjs", ".jsx", ".tsx", ".cts", ".mts", ".ts"];
const BOOL_FLAGS = new Set(["--silent", "--quiet", "-s", "-q", "--if-present"]);
const VALUE_FLAGS = new Set(["--loglevel", "--prefix", "-C", "--userconfig", "--max-parallel", "--jobs", "-j"]);
const RUN_SUB = new Set(["run", "run-script", "rum", "urn"]);
const TOKEN = /^[A-Za-z0-9_./@+-]+$/;
const PLAIN_REQUIRE = /require\(\s*process\.env(?:\.npm_package_config_([A-Za-z0-9_]+)|\s*\[\s*(["'])npm_package_config_([A-Za-z0-9_]+)\2\s*\])\s*\)/g;
const DEPTH = 64;

const dec = new TextDecoder("utf-8", { fatal: false });

interface LookupSets {
  seen: Set<string>;
  seenNoHooks: Set<string>;
  scanned: Set<string>;
  gypScanned: Set<string>;
  ranSh: Set<string>;
  binsRead: Set<string>;
}
// A command as the reading was given it, with the context it was read in (the place and the script switches), so a replay reads it the same way.
interface LineOrigin {
  cmd: string;
  cwd: string;
  ignoreHooks?: boolean;
  noEnvIgnore?: boolean;
}
interface Ctx {
  // A stage of an unsplit line is being read as a bare command (dispatchPlain).
  stageRead?: boolean;
  // This is the context of the stage pass (runStageJobs).
  stagePass?: boolean;
  // reQuote gave a word the legacy single-quote form (set there, taken by the next dispatch); legacyText counts the dispatches in flight whose text holds it.
  legacyQ?: boolean;
  legacyText?: number;
  // the last command dispatched as written, and the one that led to the legacy-form text being read
  plainCmd?: LineOrigin;
  legacyOrigin?: LineOrigin;
  originsQueued?: Set<LineOrigin>;
  // The root manifest as parsed by noteRootMain.
  rootManifest?: { json: ReturnType<typeof parseJson> };
  // The stages of unsplit lines already read (dispatchPlain), by place, reading kind and words.
  stagesRead?: Set<string>;
  // The unsplit lines the reading met, for the stage pass that runs after the reading (runStageJobs), and the maker of its context.
  stageJobs?: Map<string, { text: string; cwd: string; ignoreHooks?: boolean; noEnvIgnore?: boolean }>;
  // The lines with an expansion the scan cannot resolve: their other commands are read apart, and what they reach is recorded in `wsFiles` only.
  looseJobs?: Map<string, { text: string; cwd: string; ignoreHooks?: boolean; noEnvIgnore?: boolean }>;
  wsWriters?: Set<string>; // the files that write and spawn (or write an argument array), the ones a self-run target is compared on
  freshStage?: () => Ctx;
  // A replayed line met a package runner whose program, or package, is an unresolved word (set by dispatchText while a replay is read).
  replayRunner?: boolean;
  // The files the stage pass reached (finish).
  stageFiles?: Set<string>;
  // The scripts the stage pass read (runStageJobs), by name; they are compared with the scripts of every other read.
  stageScripts?: Record<string, string>;
  looseReach?: Set<string>;
  // The imports-map entry each reached #name resolved to (followImports), compared across both sides.
  importsReach?: Set<string>;
  hold?: string;
  noEnvIgnore?: boolean; // inside a wrapper other than env: a leading assignment is a command word, not the environment
  ignoreHooks?: boolean; // --ignore-scripts or npm_config_ignore_scripts: no pre/post script runs, and no lifecycle script of pack/version/it
  files: Set<string>;
  gypFiles: Set<string>;
  missing: Set<string>;
  scripts: Record<string, string>;
  seen: Set<string>; // scripts read with their pre and post scripts on
  // Scripts read while pre and post scripts were off: a later visit with them on reads the script again, hooks and all.
  seenNoHooks: Set<string>;
  scanned: Set<string>;
  // The quoted and operand tokens of each scanned file, read once.
  literals?: Map<string, { quoted: string[]; operand: string[]; esc?: string[] }>;
  // Files scanned while a gyp command was the caller: a file the hook walk scanned first is scanned again under gyp, so the files it reaches count as gyp files too.
  gypScanned: Set<string>;
  ranSh: Set<string>;
  // The tokens each --env-file file yields, parsed once (each later command naming it replays them in its own scope).
  envTokens?: Map<string, string[]>;
  depth: number;
  // Directories a cd or a directory flag moved a run into: their files are not inert whatever the folder name.
  movedDirs: Set<string>;
  // True while a `node` command's operands are read: only a program that runs a directory as a module reads a root `main`.
  rootRuns?: boolean;
  // The directory the last `cd` of the hook moved to, relative to the package root.
  cwd: string;
  // The shell scan was not sure what a body does: the widen reads every file, inert paths included.
  widenInert: boolean;
  // A package runner (npm, pnpm, yarn, bun, npx, bunx, corepack) was reached by the hook.
  sawRunner: boolean;
  sawNodeGyp: boolean;
  // A binary field, prebuild-install, or node-pre-gyp can still compile binding.gyp.
  reachGyp: boolean;
  fromGyp: boolean;
  fileCount: number;
  // Paths a hook command names directly.
  hookNamed: Set<string>;
  // The package's own bins: name -> target paths (package.json `bin`, string or object, and every file under `directories.bin`).
  bins: Map<string, string[]>;
  // Bin files already read.
  binsRead: Set<string>;
  // Bin files a self-run read (no read marks kept) has read.
  selfBinsRead: Set<string>;
  // A self-run read is open: a named bin read made inside it is a self-run read too.
  inSelf?: boolean;
  // The files reached through names of unknown directory (NAME_MARK), charged against NAME_FILES_CAP.
  nameFiles?: Set<string>;
  // The binsRead record under which a self-run pass last found every target already read (O(1) repeat triggers).
  selfClear?: Set<string>;
  // What the self-run reads have read so far (read-once records, and the files they reached that no other read reached).
  selfMarks?: { seen: Set<string>; seenNoHooks: Set<string>; scanned: Set<string>; gypScanned: Set<string>; ranSh: Set<string> };
  // What the backslash reading (the commands a split reads only by taking a backslash, a JS string read by its decoded value) has
  // read: its own read-once records, so it never marks a script or file read for the main reading after it.
  // The backslash reading is open (underOwnMarks esc), and the eval texts already read from a cwd (`cwd\0text`): inside that reading an
  // eval text another reading already read from the same cwd is not read again (the two passes would double per nested level).
  inEsc?: boolean;
  evalRead?: Set<string>;
  escBinsRead?: Set<string>;
  escRun?: Map<string, string>;
  widenDone?: Set<string>;
  // The files a --npm-path value names (a record of its own), and whether one widened to every file.
  npmFiles?: Set<string>;
  npmWidened?: boolean;
  // The files a write-and-spawn file puts in play (a record of its own) and whether they were added.
  wsFiles?: Set<string>;
  wsDone?: boolean;
  filesLog?: Set<string>;
  escMarks?: { seen: Set<string>; seenNoHooks: Set<string>; scanned: Set<string>; gypScanned: Set<string>; ranSh: Set<string> };
  selfFiles?: Set<string>;
  selfRan?: Set<string>; // the targets a self-run was asked to read, whether or not a read already had them
  selfMissing?: Set<string>;
  selfScripts?: Record<string, string>;
  selfGyp?: boolean;
  escFiles?: Set<string>;
  escMissing?: Set<string>;
  escScripts?: Record<string, string>;
  escGyp?: boolean;
  arRec?: { marks: { seen: Set<string>; seenNoHooks: Set<string>; scanned: Set<string>; gypScanned: Set<string>; ranSh: Set<string> }; bins: Set<string>; files: Set<string>; missing: Set<string>; scripts: Record<string, string>; gyp: boolean };
  // The package's own name and what running the package itself runs (npx ., npm exec -- <name>): every bin, or main with no bin.
  // `main`: the file `node .` runs, set only when the package has no bin (the targets are then [main]): the only self-run target selfWs compares.
  self: { name: string; targets: string[]; main?: string };
  // The command being dispatched is only looked up, listed or asked for help (command -v tool, sudo -l tool, npm exec --help tool):
  // nothing in it runs, so no bin of this package is read for it or for what it would redispatch. Set and restored around it.
  noBinLookup?: boolean;
  // The read-once records of looked-up commands (see underLookup), and the real ones while a looked-up command is read.
  lookupSets?: LookupSets;
  realSets?: LookupSets;
  // Script names the open backslash scope added to the shared record (taken back when it closes).
  scriptLog?: Set<string>;
  logical: Map<string, string>;
  // The literal directory levels binary.module_path starts with, before its first {template} (see modulePathLevels), or undefined when the manifest names none.
  modulePath?: string[];
  // The nested package.json files that name a binary.module_path, read once on the first script that loads an addon (see nestedMatches); shared by every stage.
  nested?: NestedModules;
  raw: Record<string, unknown>;
  config: Record<string, unknown>;
  bytes: FileMap;
}

function fail(ctx: Ctx, reason: string): void {
  // A download, an eval, or an unresolved runner is not a hold on its own.
  // Caps stay holds: the closure below them is not the whole surface.
  if (!surfaceCap(reason)) return;
  if (!ctx.hold) ctx.hold = reason;
}

function binName(token: string): string {
  const fwd = token.lastIndexOf("/");
  const back = token.lastIndexOf("\\");
  const slash = fwd > back ? fwd : back;
  const base = slash >= 0 ? token.slice(slash + 1) : token;
  return base.length >= 4 && /\.(?:cmd|exe)$/i.test(base) ? base.slice(0, -4) : base;
}

// binName, with the case folded when the lower-case word is a runner or the node that runs one (a case-insensitive file system runs RUN-S, NPX
// and Node as run-s, npx and node). Any other name keeps the case it was written in: a hash binding of `demo` is not one of `DEMO`.
const FOLDED_BINS = new Set(["npm", "npx", "yarn", "yarnpkg", "pnpm", "pnpx", "bun", "bunx", "corepack", "run-s", "run-p", "npm-run-all", "node", "nodejs"]);
function foldedBin(token: string): string {
  const b = binName(token);
  const l = b.toLowerCase();
  return FOLDED_BINS.has(l) ? l : b;
}

// `pnpm@9` and `yarn@1.22.22` are the pinned form of the runner. Only the runner comparison strips it.
function runnerName(token: string): string {
  // Only a version, range or tag follows the name. `pnpm@file:x.tgz` and `pnpm@npm:other` stay unknown.
  // A spec that starts with a dot (`pnpm@.`, `pnpm@..`) is a directory, not a version.
  // A spec ending .tgz, .tar or .zip is a local archive, not a version.
  // The case is folded: a case-insensitive file system runs RUN-S and NPX as run-s and npx.
  const bin = binName(token).toLowerCase();
  if (!bin.includes("@")) return bin;
  return bin.replace(/^(.+?)@(?![0-9A-Za-z.^~<>=*+-]*\.(?:tgz|tar|zip|gz)$)[0-9A-Za-z^~<>=*+-][0-9A-Za-z.^~<>=*+-]*$/i, "$1");
}

// A backslash outside quotes used to stay in the word. The reader now removes it as the shell does (`d\ocs` is `docs`), and a
// view that took such a word is also read the old way, so everything the old reading reached is still reached.
let oldBackslash = false;
let tookBackslash = false;
// A widening of any kind (every file, the whole package, a shell hook's whole reach, a script's own directory or a named directory)
// happened in this read (widened), and a read that leaves all of them out (noWiden).
let widened = false;
let noWiden = false;
// The replay of an unresolved line (runLooseJobs) reads with `noWiden` and still makes the records of a writer file it runs (widenEveryLate, noteWriteSpawn): they touch no reach set. The entry the root names goes to `looseReach`.
let inLoose = false;
function words(cmd: string): string[] {
  // No quote, backslash or tilde: the words are the runs between blanks.
  if (!/['"\\~]/.test(cmd)) return cmd.split(/\s+/).filter((w) => w !== "");
  const out: string[] = [];
  let cur = "";
  // Whether cur is a tilde prefix (a ~ and no / after it). Kept as characters are added: testing cur itself at every
  // backslash or quote reads the whole word again and again.
  let tilde = false;
  const put = (x: string): void => {
    tilde = cur === "" ? x[0] === "~" && !x.includes("/") : tilde && !x.includes("/");
    cur += x;
  };
  const lead = (x: string): void => {
    cur = x + cur;
    tilde = false;
  };
  let quote: string | undefined;
  let started = false; // a quote has opened in this word: an unquoted ~ after empty quotes is not at the start of the word
  // A quote or backslash inside the tilde prefix (up to the first /) makes the prefix literal: ./~+ names a file called ~+.
  const tildePrefix = (next: string): boolean => tilde || (cur === "" && next === "~");
  for (let ci = 0; ci < cmd.length; ci++) {
    const c = cmd[ci]!;
    if (quote) {
      // In double quotes a backslash before a quote, a backslash, a dollar or a backtick leaves that character (`\"` is `"`).
      // A backslash before a newline is a line continuation: both vanish.
      if (!oldBackslash && c === "\\" && quote === '"' && cmd[ci + 1] === "\n") {
        tookBackslash = true;
        ci++;
      } else if (c === "\\" && quote === '"' && /["\\$`]/.test(cmd[ci + 1] ?? "")) put(cmd[++ci]!);
      else if (c === quote) quote = undefined;
      else put(c);
      continue;
    }
    if (c === "'" || c === '"') {
      if (tildePrefix(cmd[ci + 1] ?? "")) lead("./");
      started = true;
      quote = c;
      continue;
    }
    if (!oldBackslash && c === "\\" && cmd[ci + 1] === "\n") {
      tookBackslash = true;
      ci++;
      continue;
    }
    if (c === "\\" && tildePrefix(cmd[ci + 1] ?? "")) {
      lead("./");
      put(cmd[ci + 1] ?? "");
      ci++;
      continue;
    }
    // Outside quotes a backslash leaves the next character literally (`d\ocs` is `docs`, `a\\b` is `a\b`); before a newline both
    // vanish (a line continuation); at the very end it stays.
    if (!oldBackslash && c === "\\" && ci + 1 < cmd.length) {
      tookBackslash = true;
      put(cmd[++ci]!);
      continue;
    }
    if (/\s/.test(c)) {
      if (cur) out.push(cur);
      cur = "";
      tilde = false;
      started = false;
      continue;
    }
    if (c === "~" && started && cur === "") lead("./");
    put(c);
  }
  if (cur) out.push(cur);
  return out;
}

function normalize(token: string): string {
  let t = token.replace(/\/{2,}/g, "/").replace(/^~(?:[+-]\d*|\d+)\/+/, ""); // ~0/x and ~+/x are x in the working directory
  while (t.startsWith("./")) t = t.slice(2);
  return t;
}

function badPath(logical: string): boolean {
  if (!logical || logical.startsWith("/") || /^[A-Za-z]:/.test(logical)) return true;
  return logical.split("/").some((s) => s === "" || s === "." || s === "..");
}

function configVal(ctx: Ctx, key: string): string | undefined {
  const v = ctx.config[key];
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return String(v);
  return undefined;
}

// Stands where an expansion the scan cannot resolve was, when a body is read leniently.
const UNRESOLVED = "\u0005"; // not a character the closure uses elsewhere (\u0001-\u0003 mark fed files)

// The index just past the `)` that closes a construct opened before `i`, with quotes, escapes, comments, heredocs and
// nested parentheses followed; -1 when it is not closed. The same for a backtick span (endTick) and for `${` (endBrace).
// The scans below call each other for nested spans: past this depth a span counts as not closed.
const SPAN_DEPTH = 64;
let spanDepth = 0;
function bounded(f: () => number): number {
  if (spanDepth >= SPAN_DEPTH) return -1;
  spanDepth++;
  try {
    return f();
  } finally {
    spanDepth--;
  }
}
function endParen(t: string, i: number): number {
  return bounded(() => endParenCore(t, i));
}
function endParenCore(t: string, i: number): number {
  let d = 1;
  let esc = false;
  const pend: { delim: string; strip: boolean }[] = [];
  for (let j = i; j < t.length; j++) {
    const c = t[j]!;
    const wasEsc = esc;
    esc = false;
    if (c === "\\") {
      j++;
      esc = true;
    } else if (c === "#" && (j === i || (/[\s;&|(]/.test(t[j - 1]!) && !wasEsc))) {
      while (j < t.length && t[j] !== "\n") j++; // a comment: its quotes and parentheses mean nothing
      j--;
    } else if (c === "'") {
      const e = t.indexOf("'", j + 1);
      if (e < 0) return -1;
      j = e;
    } else if (c === "$" && t[j + 1] === "'") j = endAnsi(t, j + 1);
    else if (c === "$" && t[j + 1] === "{") {
      const e = endBrace(t, j + 2);
      if (e < 0) return -1;
      j = e - 1;
    } else if (c === '"') j = endDq(t, j);
    else if (c === "`") {
      const e = endTick(t, j);
      if (e < 0) return -1;
      j = e - 1;
    } else if (c === "<" && t[j + 1] === "<" && t[j + 2] === "<") j += 2; // a here-string
    else if (c === "<" && t[j + 1] === "<") {
      const h = heredocWord(t, j + 2);
      if (h.delim && !/^\d+$|^=/.test(h.delim)) pend.push(h); // `1 << 2` and `n <<= 1` are shifts
      j = h.end - 1;
    } else if (c === "\n" && pend.length) {
      j = skipHeredocs(t, j + 1, pend) - 1;
      pend.length = 0;
    } else if (c === "(") d++;
    else if (c === ")" && --d === 0) return j + 1;
  }
  return -1;
}
function endTick(t: string, i: number): number {
  for (let j = i + 1; j < t.length; j++) {
    if (t[j] === "\\") j++;
    else if (t[j] === "`") return j + 1;
  }
  return -1;
}
// True when the last endBrace had to scan to the end of the text and no close was found in bash's reading (it may still have
// returned dash's end): the cost of such a scan is the rest of the text, so callers count them.
let braceRanToEnd = false;
// Each scan of that kind costs the rest of the text, and a text of many unclosed spans would cost its length squared: a scan
// (a run of the reader over one text) gets a few, then every `${` counts as not closed without being scanned.
const RAN_SCANS = 3;
let ranScans = 0;
function withScanBudget<T>(f: () => T): T {
  const saved = ranScans;
  ranScans = 0;
  try {
    return f();
  } finally {
    ranScans = saved;
  }
}
function endBrace(t: string, i: number, dq = false): number {
  if (ranScans >= RAN_SCANS) {
    braceRanToEnd = true;
    return -1;
  }
  const state = { ran: false };
  const r = bounded(() => endBraceCore(t, i, dq, state));
  braceRanToEnd = state.ran;
  if (state.ran) ranScans++;
  return r;
}
// `dq`: the brace sits in double quotes, where a single quote is an ordinary character in dash and in bash's POSIX mode, and
// a quote that pairs with the next one in bash. A bare `{` is counted by bash and not by dash. Where the two readings give a
// different end, the span counts as not closed (the caller reads the line as unsure): a lone `'` with no partner is read
// only one way, so it stays.
function endBraceCore(t: string, i: number, dq: boolean, state: { ran: boolean }): number {
  let d = 1;
  const kinds: boolean[] = []; // the open braces inside this span: true for a bare `{` (bash counts it, dash does not)
  let dashEnd = -1; // where dash would close the span: the `}` that matches the first bare `{`
  for (let j = i; j < t.length; j++) {
    const c = t[j]!;
    if (c === "\\") j++;
    else if (c === "'" && dq) {
      // Bash pairs it with the next quote, dash does not: the readings differ only when the paired text holds more than literals.
      const e = t.indexOf("'", j + 1);
      if (e >= 0 && /[$`"\\;&|<>()\n]/.test(t.slice(j + 1, e))) return -1;
    } else if (c === "'" && !dq) {
      const e = t.indexOf("'", j + 1);
      if (e < 0) return -1;
      j = e;
    } else if (c === "$" && t[j + 1] === "'" && !dq) j = endAnsi(t, j + 1);
    else if (c === "$" && t[j + 1] === "(") {
      const e = endParen(t, j + 2);
      if (e < 0) return -1;
      j = e - 1;
    } else if (c === "`") {
      const e = endTick(t, j);
      if (e < 0) return -1;
      j = e - 1;
    } else if (c === '"') j = endDq(t, j); // a nested double quote opens a quoted string, even inside double quotes
    else if (c === "{") {
      kinds.push(t[j - 1] !== "$");
      d++;
    } else if (c === "}") {
      if (--d === 0) {
        // Where the two readings close differently, the text between the ends must be literal characters.
        if (dashEnd >= 0 && /[$`'"\\;&|<>()\n]/.test(t.slice(dashEnd, j))) return -1;
        return j + 1;
      }
      if (kinds.pop() && dashEnd < 0) dashEnd = j + 1;
    }
  }
  state.ran = true;
  return dashEnd; // bash cannot close it: only dash's reading is left
}
// ANSI-C `$'..'` (i is the opening quote): the index of the closing quote; a backslash escapes the next character.
function endAnsi(t: string, i: number): number {
  let j = i + 1;
  for (; j < t.length && t[j] !== "'"; j++) if (t[j] === "\\") j++;
  return j;
}
// A double-quoted string opened at t[i]: the index of its closing quote. Substitutions and `${ }` inside it can hold quotes.
function endDq(t: string, i: number): number {
  const r = bounded(() => endDqCore(t, i));
  return r < 0 ? t.length : r;
}
function endDqCore(t: string, i: number): number {
  let j = i + 1;
  for (; j < t.length && t[j] !== '"'; j++) {
    const c = t[j]!;
    if (c === "\\") j++;
    else if (c === "$" && t[j + 1] === "(") {
      const e = endParen(t, j + 2);
      if (e < 0) return t.length;
      j = e - 1;
    } else if (c === "$" && t[j + 1] === "{") {
      const e = endBrace(t, j + 2, true);
      if (e < 0) return t.length;
      j = e - 1;
    } else if (c === "`") {
      const e = endTick(t, j);
      if (e < 0) return t.length;
      j = e - 1;
    }
  }
  return j;
}
// The delimiter word of a heredoc (i is just after `<<`): quotes and backslashes removed as the shell does.
function heredocWord(t: string, i: number): { delim: string; strip: boolean; quoted: boolean; end: number } {
  let j = i;
  let quoted = false;
  const strip = t[j] === "-";
  if (strip) j++;
  while (t[j] === " " || t[j] === "\t") j++;
  let delim = "";
  let k = j;
  for (; k < t.length && !/[\s;&|()<>]/.test(t[k]!); k++) {
    const d = t[k]!;
    if (d === "'" || d === '"' || d === "\\") quoted = true;
    if (d === "'") {
      const e = t.indexOf("'", k + 1);
      const stop = e < 0 ? t.length : e;
      delim += t.slice(k + 1, stop);
      k = stop;
    } else if (d === '"') {
      let e = k + 1;
      while (e < t.length && t[e] !== '"') {
        if (t[e] === "\\") e++;
        e++;
      }
      delim += t.slice(k + 1, Math.min(e, t.length)).replace(/\\([$`"\\])/g, "$1"); // in double quotes a backslash escapes only $ ` " \\
      k = e;
    } else if (d === "\\") {
      delim += t[k + 1] ?? "";
      k++;
    } else delim += d;
  }
  return { delim, strip, quoted, end: Math.min(k, t.length) };
}
// The index after the heredoc texts that start at i (each runs up to its terminator line).
function skipHeredocs<H extends { delim: string; strip: boolean; quoted?: boolean }>(t: string, i: number, pend: H[], body?: (text: string, h: H) => void): number {
  for (const h of pend) {
    const start = i;
    let end = i;
    while (i < t.length) {
      const nl = t.indexOf("\n", i);
      const l = t.slice(i, nl < 0 ? t.length : nl).replace(/\r$/, "");
      end = i;
      i = nl < 0 ? t.length : nl + 1;
      if ((h.strip ? l.replace(/^\t+/, "") : l) === h.delim) break;
      end = i;
    }
    // The text of a heredoc whose word is not quoted is expanded: its substitutions run.
    if (body && !h.quoted) body(t.slice(start, end), h);
  }
  return i;
}

// Replaces `${npm_package_config_x}` forms by their value. An expansion it cannot resolve makes the text unreadable
// (null), or, when `loose`, is replaced by UNRESOLVED so that the commands around it can still be read.
// A text with more `${` spans than this that scan to the end of the text without closing is read no further: every file is read.
const UNCLOSED_SPANS = 8;
// `inner` collects the text of each substitution a loose read replaced: it runs, and the read of the line does not see it.
function subst(ctx: Ctx, body: string, loose = false, inner?: string[]): string | null {
  return withScanBudget(() => substRead(ctx, body, loose, inner));
}
// `heredoc`: the text is a heredoc body, which has no comments (a `#` there is text, and its substitutions run).
function substRead(ctx: Ctx, body: string, loose: boolean, inner?: string[], heredoc = false, startDq = false): string | null {
  // A backslash in the tilde prefix (~\+/x, \~+/x) makes it a literal name: ./~+/x. Said here so the later scans see no backslash.
  body = body.replace(/(^|[\s;&|(])\\~/g, "$1./~").replace(/(^|[\s;&|(])(~[^\s/\\'"$`]*)\\([^\s\\])/g, "$1./$2$3");
  let out = "";
  let unclosed = 0; // spans that did not close: each one scans to the end of the text, so only a few are read on
  let inDq = startDq; // the text is the word of a ${...} that sits in double quotes: a single quote there is an ordinary character
  let escAt = -1; // the index of the last escaped character
  const pend: { delim: string; strip: boolean; quoted: boolean }[] = []; // heredocs whose text starts at the next line
  for (let i = 0; i < body.length; ) {
    const c = body[i]!;
    if (loose) {
      if (c === "\\") { // an escaped character is not an expansion or a quote
        out += c + (body[i + 1] ?? "");
        escAt = i + 1;
        i += 2;
        continue;
      }
      if (c === '"') inDq = !inDq;
      else if (!inDq && !startDq && c === "'") { // nothing expands inside single quotes (a backslash escapes in $'..')
        const e = body[i - 1] === "$" && escAt !== i - 1 ? endAnsi(body, i) : body.indexOf("'", i + 1);
        const end = e < 0 ? body.length : Math.min(e + 1, body.length);
        out += body.slice(i, end);
        i = end;
        continue;
      }
      if (!heredoc && !inDq && c === "#" && escAt !== i - 1 && (i === 0 || /[\s;&|(]/.test(body[i - 1]!))) {
        // A comment runs nothing: its substitutions are text.
        const nl = body.indexOf("\n", i);
        const end = nl < 0 ? body.length : nl;
        out += body.slice(i, end);
        i = end;
        continue;
      }
      if (!inDq && c === "<" && body[i + 1] === "<") {
        if (body[i + 2] === "<") { // a here-string
          out += "<<<";
          i += 3;
          continue;
        }
        const h = heredocWord(body, i + 2);
        if (h.delim && !/^\d+$|^=/.test(h.delim)) pend.push(h); // `1 << 2` is a shift
        out += body.slice(i, h.end);
        i = h.end;
        continue;
      }
      if (c === "\n" && pend.length) {
        // A quoted heredoc's text is no command and expands nothing; an unquoted one's substitutions run.
        out += c;
        i++;
        for (const h of pend) {
          const end = skipHeredocs(body, i, [h]);
          const text = body.slice(i, end);
          if (h.quoted) out += text;
          else {
            // Each unterminated heredoc nests the read of the rest of the text: bounded in depth and charged, as the ${...} read is.
            jsStep(text.length + 1);
            let read: string | null = null;
            const d = bounded(() => ((read = substRead(ctx, text, true, inner, true)), 0));
            if (d < 0) {
              // Too deep to read: every file is read.
              ctx.widenInert = true;
              widenAll(ctx);
              i = body.length;
              break;
            }
            out += read ?? text;
          }
          i = end;
        }
        pend.length = 0;
        continue;
      }
    }
    // A process substitution runs its text as a line too (`cat <(npx $K .)`): a replay reads that text on its own, and the line keeps it as written.
    if (loose && inner && !inDq && (c === "<" || c === ">") && body[i + 1] === "(" && body[i - 1] !== c) {
      const e = endParen(body, i + 2);
      // One that does not close ends the scan for the rest of the text, as an unclosed `$(` does: each further `<(` would scan to the end again.
      if (e < 0) {
        out += body.slice(i);
        i = body.length;
        continue;
      }
      inner.push(body.slice(i + 2, e - 1));
      out += body.slice(i, e);
      i = e;
      continue;
    }
    if (c === "`" || (c === "$" && body[i + 1] === "(")) {
      if (!loose) {
        fail(ctx, "unresolved: shell");
        return null;
      }
      const e = c === "`" ? endTick(body, i) : endParen(body, i + 2);
      // Inside backticks a backslash before ` $ or \ is removed: \`node .\` is a substitution of the one it sits in.
      if (e >= 0 && inner) inner.push(c === "`" ? body.slice(i + 1, e - 1).replace(/\\([`$\\])/g, "$1") : body.slice(i + 2, e - 1));
      out += UNRESOLVED;
      i = e < 0 ? body.length : e;
      continue;
    }
    if (c === "$") {
      let key: string | undefined;
      let next = i + 1;
      if (body[next] === "{") {
        const end = body.indexOf("}", next + 1);
        const m = end < 0 ? null : /^npm_package_config_([A-Za-z0-9_]+)$/.exec(body.slice(next + 1, end));
        if (m) {
          key = m[1];
          next = end + 1;
        } else {
          if (!loose) {
            fail(ctx, "unresolved: env");
            return null;
          }
          out += UNRESOLVED;
          // A span that does not close (or that dash and bash would close in different places) swallows no more than its opening:
          // the commands after it are still read.
          const eb = endBrace(body, i + 2, inDq);
          // A substitution in the word of ${K:-$(node .)} runs when K is unset.
          if (inner && eb > 0) bounded(() => (substRead(ctx, body.slice(i + 2, eb - 1), true, inner, false, inDq), 0));
          if ((eb < 0 || braceRanToEnd) && ++unclosed > UNCLOSED_SPANS) {
            // Too many scans to the end of the text: the rest is not read, so every file is.
            ctx.widenInert = true;
            widenAll(ctx);
            i = body.length;
          } else i = eb < 0 ? i + 2 : eb;
          continue;
        }
      } else {
        const m = /^npm_package_config_([A-Za-z0-9_]+)/.exec(body.slice(next));
        if (m) {
          key = m[1];
          next += m[0]!.length;
        } else {
          if (!loose) {
            fail(ctx, "unresolved: env");
            return null;
          }
          const t = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/.exec(body.slice(next));
          out += UNRESOLVED;
          i = next + (t ? t[0].length : 0);
          continue;
        }
      }
      const val = configVal(ctx, key!);
      if (val === undefined || !TOKEN.test(val) || val.split("/").includes("..")) {
        if (!loose) {
          fail(ctx, "unresolved: env");
          return null;
        }
        out += UNRESOLVED;
        i = next;
        continue;
      }
      out += val;
      i = next;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

// Set when splitCommands passed a backslash outside quotes. A caller that reads the commands it returns also reads the text the way
// it was read before (noteUnreadable), so a line with a backslash reaches everything it reached when the split gave up on it.
let splitEscaped = false;
// Whether main's split took a backslash outside quotes: the same walk, comments not skipped, so a quote in a comment pairs as it did.
function unquotedBackslash(body: string): boolean {
  if (!body.includes("\\")) return false;
  let quote: string | undefined;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = undefined;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "\\") return true;
  }
  return false;
}
// Commands that read nothing whatever their words (the dispatch of echo, true, false and : reaches no file): the backslash reading has nothing to add for them.
const INERT_HEADS = new Set(["echo", "true", "false", ":"]);
const allInert = (cmds: string[]): boolean => cmds.every((c) => INERT_HEADS.has(c.trimStart().split(/\s/, 1)[0]!));
function splitCommands(ctx: Ctx, body: string): string[] | null {
  const out: string[] = [];
  let cur = "";
  let quote: string | undefined;
  let before = "";
  // A # comment is skipped only in a body with a backslash outside quotes (the backslash reading, the split that sets splitEscaped);
  // any other body is split as before, comments dispatched. A backslash only inside quotes is no such body.
  const hasBs = unquotedBackslash(body);
  // main's split (comments not skipped, quotes paired as it pairs them) took a backslash here: main's read of the body comes first.
  if (hasBs) splitEscaped = true;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    const prior = before;
    before = c;
    if (quote) {
      cur += c;
      // In double quotes a backslash escapes the next character: `\"` does not close the quote.
      if (c === "\\" && quote === '"' && i + 1 < body.length) cur += body[++i]!;
      else if (c === quote) quote = undefined;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    // A # that starts a word starts a comment: the shell runs nothing up to the newline (a backslash in it is not a continuation).
    if (hasBs && c === "#" && (cur.length === 0 || prior === " " || prior === "\t")) {
      while (i + 1 < body.length && body[i + 1] !== "\n") i++;
      continue;
    }
    if (c === "\\") {
      // Outside quotes a backslash makes the next character literal (`a\;b` is one word, `a\ b` too); words() removes it.
      splitEscaped = true;
      // Before a newline both vanish (a line continuation), as words() reads them: the old reading of the command never sees them.
      if (body[i + 1] === "\n") {
        i++;
        before = prior;
        continue;
      }
      cur += c;
      if (i + 1 < body.length) cur += body[++i]!;
      continue;
    }
    if (c === "`" || c === "(" || c === ")" || c === "<" || c === ">") {
      fail(ctx, "unresolved: shell");
      return null;
    }
    if (c === "|" || c === "&") {
      if (body[i + 1] !== c) {
        fail(ctx, "unresolved: shell");
        return null;
      }
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    if (c === ";" || c === "\n") {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += c;
  }
  if (quote) {
    fail(ctx, "unresolved: shell");
    return null;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// The names of the package grouped by their lower-case form, built once for a set of names: a lookup by folded name is one
// map read, not a walk over every name.
const FOLD_INDEX = new WeakMap<Map<string, string>, { size: number; groups: Map<string, string[]>; known: Set<string> }>();
function foldIndex(ctx: Ctx): { groups: Map<string, string[]>; known: Set<string> } {
  let idx = FOLD_INDEX.get(ctx.logical);
  if (!idx || idx.size !== ctx.logical.size) {
    const groups = new Map<string, string[]>();
    // Every name a lookup can resolve to: a file, a file without its last extension, a directory (`dir/index.js`, a manifest).
    const known = new Set<string>();
    for (const key of ctx.logical.keys()) {
      const f = key.toLowerCase();
      const g = groups.get(f);
      if (g) g.push(key);
      else groups.set(f, [key]);
      known.add(f);
      known.add(f.replace(/\.[^./]*$/, ""));
      for (let at = f.indexOf("/"); at >= 0; at = f.indexOf("/", at + 1)) known.add(f.slice(0, at));
    }
    idx = { size: ctx.logical.size, groups, known };
    FOLD_INDEX.set(ctx.logical, idx);
  }
  return idx;
}
function foldedKeys(ctx: Ctx, logical: string): string[] {
  return foldIndex(ctx).groups.get(logical.toLowerCase()) ?? [];
}
// False when no name of the package can be what `logical` resolves to (a name that is not a file, a directory or a file without
// its extension): the lookups below would all miss.
function mayResolve(ctx: Ctx, logical: string): boolean {
  return logical.endsWith(".npmignore") || foldIndex(ctx).known.has(logical.toLowerCase());
}
function foldCount(ctx: Ctx, logical: string): number {
  return foldedKeys(ctx, logical).length;
}

// Exact file, then Node's added extensions. A dotted name still tries .js, .json,
// and .node (`install.js` → `install.js.js`). `.npmignore` falls back to the
// sibling `.gitignore` that pacote renames on extract. A directory manifest
// resolves `main`, or `index.js` when main is absent.
function findKey(ctx: Ctx, logical: string): string | undefined {
  if (!mayResolve(ctx, logical)) return undefined;
  if (foldCount(ctx, logical) > 1) {
    fail(ctx, "case-fold");
    return undefined;
  }
  const manifest = ctx.logical.get(`${logical}/package.json`);
  if (manifest) {
    const pj = parseJson(ctx.bytes.get(manifest));
    if (pj && pj.main !== undefined && typeof pj.main !== "string") return undefined;
    const main = pj && typeof pj.main === "string" ? pj.main : "index.js";
    const rel = normalize(main);
    if (!rel || /[*?[]/.test(rel)) return undefined;
    if (badPath(rel)) {
      // A main with a `.` or `..` segment or a trailing slash resolves from the manifest's directory; one that leaves the
      // package reads every file.
      const inside = rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || /[\u0005$~]/.test(rel) ? undefined : joinDir(logical, rel);
      if (inside === undefined) {
        if (/(^|\/)\.\.(\/|$)/.test(rel)) {
          ctx.widenInert = true;
          widenAll(ctx);
        }
        return undefined;
      }
      return findFile(ctx, inside || "index");
    }
    const next = joinLogical(`${logical}/package.json`, rel);
    if (!next) return undefined;
    return findFile(ctx, next);
  }
  return findFile(ctx, logical);
}

function findFile(ctx: Ctx, logical: string): string | undefined {
  if (!mayResolve(ctx, logical)) return undefined;
  if (foldCount(ctx, logical) > 1) {
    fail(ctx, "case-fold");
    return undefined;
  }
  const direct = ctx.logical.get(logical);
  if (direct) return direct;
  const base = logical.slice(logical.lastIndexOf("/") + 1);
  if (base === ".npmignore") {
    const dir = logical.includes("/") ? logical.slice(0, logical.lastIndexOf("/")) : "";
    const git = dir ? `${dir}/.gitignore` : ".gitignore";
    const hit = ctx.logical.get(git);
    if (hit) return hit;
  }
  const nodeExt = [".js", ".json", ".node"];
  for (const ext of nodeExt) {
    const hit = ctx.logical.get(logical + ext);
    if (hit) return hit;
  }
  if (!base.includes(".")) {
    for (const ext of PRIMARY_EXT) {
      const hit = ctx.logical.get(logical + ext);
      if (hit) return hit;
    }
  }
  for (const ext of PRIMARY_EXT) {
    const hit = ctx.logical.get(`${logical}/index${ext}`);
    if (hit) return hit;
  }
  const same = foldedKeys(ctx, logical);
  return same.length === 1 ? ctx.logical.get(same[0]!) : undefined;
}

// A relative require/import is resolved from the file that contains it. `..` that
// stays inside the package is that file. A path that escapes is not a named file.
function relFrom(fromKey: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const dir = fromKey.includes("/") ? fromKey.slice(0, fromKey.lastIndexOf("/")) : "";
  const parts = (dir ? `${dir}/${spec}` : spec).split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return undefined;
      out.pop();
      continue;
    }
    out.push(part);
  }
  const logical = out.join("/");
  if (!logical || badPath(logical)) return undefined;
  return logical;
}

function isManifest(logical: string): boolean {
  return logical.slice(logical.lastIndexOf("/") + 1).toLowerCase() === "package.json";
}

// A literal require/import is followed exactly. A bare name that resolves inside a
// bundled node_modules package closes that package. Anything else is not a path.
/** A string literal's text as JavaScript reads it: \x41, \u0041, \u{41} and the one-character escapes; undefined when unsure.
 * With names set (a check for a dangerous property name, never a load), a line continuation (no character) and a legacy octal
 * escape are read too. */
function decodeJsString(raw: string, names = false): string | undefined {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (c !== "\\") {
      out += c;
      continue;
    }
    const n = raw[++i];
    if (n === undefined) return undefined;
    const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "'": "'", '"': '"', "\\": "\\", "/": "/" };
    if (n in simple) out += simple[n]!;
    else if (n === "x") {
      const h = raw.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(h)) return undefined;
      out += String.fromCharCode(parseInt(h, 16));
      i += 2;
    } else if (n === "u") {
      const m = /^(?:\{([0-9a-fA-F]{1,6})\}|([0-9a-fA-F]{4}))/.exec(raw.slice(i + 1));
      if (!m) return undefined;
      const cp = parseInt((m[1] ?? m[2])!, 16);
      if (cp > 0x10ffff) return undefined;
      out += String.fromCodePoint(cp);
      i += m[0].length;
    } else if (names && /[\n\u2028\u2029]/.test(n)) continue;
    else if (names && n === "\r") {
      if (raw[i + 1] === "\n") i++; // CR LF is one line terminator
    } else if (names && /[0-7]/.test(n)) {
      // A legacy octal escape (sloppy code): \143 is c, \0 is NUL; at most three digits, the first of three at most 3.
      const m = /^(?:[0-3][0-7]{0,2}|[4-7][0-7]?)/.exec(raw.slice(i))!;
      out += String.fromCharCode(parseInt(m[0], 8));
      i += m[0].length - 1;
    } else if (names && (n === "8" || n === "9")) out += n;
    else if (/[0-9\r\n\u2028\u2029]/.test(n)) return undefined;
    else out += n;
  }
  return out;
}

function followLoads(ctx: Ctx, key: string, text: string): void {
  budgeted(text.length, () => followLoadsScan(ctx, key, text), () => fail(ctx, "scanner fault"));
}
function followLoadsScan(ctx: Ctx, key: string, text: string): void {
  const nul = new Set<string>(); // each name once: the pass adds at most one lookup per distinct name, never one per load
  for (const m of (codeOnly(text, [], true) ?? text).matchAll(new RegExp(LITERAL_LOAD.source, "g"))) {
    if (ctx.hold) return;
    let spec = m[2] || m[4] || m[6] || "";
    if (spec.includes("\\")) {
      const decoded = decodeJsString(spec);
      if (decoded === undefined) {
        fail(ctx, "unresolved: path");
        return;
      }
      spec = decoded;
    }
    // A NUL ends the name for anything that reads it as a C string: the part before it is followed once the loop is done (a post-step,
    // so the loop's own cost and details are as they were; the whole name is still followed as it was).
    if (spec.includes("\0") && spec.indexOf("\0") > 0) nul.add(spec.slice(0, spec.indexOf("\0")));
    followOne(ctx, key, spec);
  }
  for (const spec of nul) if (!ctx.hold) followOne(ctx, key, spec);
}
// The package.json imports map of the package a file belongs to (the nearest manifest up the tree) redirects a `#name`. Every string leaf of
// the entry is followed, whatever its condition: the runtime that picks one is not known here, and a retarget in any of them moves what runs.
const importsParsed = new WeakMap<Uint8Array, Record<string, unknown> | undefined>();
// The specs already followed in one scan, per manifest scope: a file that requires the same name again reads nothing more.
const importsSeen = new WeakMap<Ctx, Set<string>>();
const IMPORTS_DEPTH = 16;
// Node reads an imports target as a URL: these characters change what it names, so a target that has one is a hold, not a guess.
// A fragment (a # after the first character) and a control character change what it names the same way. A leading # is its own check.
// A URL parser strips a leading and a trailing space, so a target with one names another file than the text says; a line separator (U+2028/2029) is one the `.` of a fragment check does not cross.
const IMPORTS_URL_CHARS = /[%\\?\u0000-\u001f\u007f\u2028\u2029]|^\s|\s$|.#/;
const IMPORTS_PATH_MAX = 4096;
function followImports(ctx: Ctx, key: string, spec: string): void {
  let dir = key.includes("/") ? key.slice(0, key.lastIndexOf("/")) : "";
  for (;;) {
    // Node's package scope lookup stops at a node_modules directory: a file with no manifest of its own up to there has no imports map.
    if (dir === "node_modules" || dir.endsWith("/node_modules")) return;
    const manifest = ctx.logical.get(dir ? `${dir}/package.json` : "package.json");
    if (manifest !== undefined) {
      const bytes = ctx.bytes.get(manifest);
      if (!bytes) return;
      if (!importsParsed.has(bytes)) importsParsed.set(bytes, parseJson(bytes));
      const pj = importsParsed.get(bytes);
      if (!pj) {
        fail(ctx, "unresolved: imports");
        return;
      }
      const imports = pj.imports;
      if (!imports || typeof imports !== "object" || Array.isArray(imports)) return;
      followEntry(ctx, dir, manifest, pj, imports as Record<string, unknown>, spec, "imports");
      return;
    }
    if (!dir) return;
    const slash = dir.lastIndexOf("/");
    dir = slash < 0 ? "" : dir.slice(0, slash);
  }
}
// A string Node takes as a target: `./` and no `.`, `..` or node_modules segment after it; in an imports map a bare name too (not ../ or /), in exports
// nothing else. Node skips an array entry that is no valid target and tries the next. A name with URL characters stays valid here: it holds on its own.
function validTarget(s: string, kind: "imports" | "exports"): boolean {
  if (IMPORTS_URL_CHARS.test(s)) return true;
  if (!s.startsWith("./")) return kind === "imports" && !s.startsWith("../") && !s.startsWith("/");
  return !/(?:^|[\\/])(?:\.\.?|node_modules)(?:[\\/]|$)/i.test(s.slice(2));
}
// The part of a target Node can reach: no `types` condition (only TypeScript picks it), and an array ends at its first valid string entry (the entries
// after it are never tried; an object entry before it may match no condition, so it is read).
function reachableTarget(ctx: Ctx, v: unknown, depth: number, kind: "imports" | "exports"): unknown {
  jsStep();
  if (ctx.hold) return undefined;
  if (typeof v === "string") return validTarget(v, kind) ? v : undefined;
  if (!v || typeof v !== "object") return undefined;
  if (depth >= IMPORTS_DEPTH) {
    fail(ctx, "unresolved: imports");
    return undefined;
  }
  if (Array.isArray(v)) {
    const out: unknown[] = [];
    for (const x of v) {
      const r = reachableTarget(ctx, x, depth + 1, kind);
      out.push(r);
      if (ctx.hold || typeof r === "string") break;
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (k !== "types") out[k] = reachableTarget(ctx, x, depth + 1, kind);
  }
  return out;
}
// A file a target names is that exact file: Node tries no extension and no directory index. A manifest is read as data (a version bump
// alone is no change), so what it holds goes to the reach record that both sides are compared on.
function addExact(ctx: Ctx, logical: string): void {
  if (ctx.hold) return;
  if (badPath(logical)) {
    fail(ctx, "unresolved: path");
    return;
  }
  const k = ctx.logical.get(logical);
  if (!k) {
    ctx.missing.add(logical);
    return;
  }
  if (isManifest(k)) {
    const pj = parseJson(ctx.bytes.get(k));
    if (!pj) return;
    const text = JSON.stringify({ ...pj, version: undefined });
    jsStep(text.length);
    (ctx.importsReach ??= new Set()).add(`${k}\0data\0${text}`);
    return;
  }
  ctx.files.add(k);
  if (ctx.fromGyp) ctx.gypFiles.add(k);
  scanAdded(ctx, k);
}
// The entries of an exports field as a subpath table: a string, an array or a condition object stands for ".".
function exportsTable(exp: unknown): Record<string, unknown> | undefined {
  if (!exp || typeof exp !== "object" || Array.isArray(exp)) return { ".": exp };
  const keys = Object.keys(exp);
  if (keys.every((k) => k.startsWith("."))) return exp as Record<string, unknown>;
  return keys.some((k) => k.startsWith(".")) ? undefined : { ".": exp };
}
// One entry of an imports map (or, for a bare target that names the package itself, of its exports): pick the key Node picks for the spec, record
// what it resolved to, and follow every file the reachable part of the target names.
function followEntry(ctx: Ctx, dir: string, manifest: string, pj: Record<string, unknown>, table: Record<string, unknown>, spec: string, kind: "imports" | "exports"): void {
  let seen = importsSeen.get(ctx);
  if (!seen) importsSeen.set(ctx, (seen = new Set()));
  const once = `${dir}\0${spec}`;
  if (seen.has(once)) return;
  seen.add(once);
  let target: unknown;
  let fill = "";
  let pattern = false;
  let matched = spec;
  if (Object.hasOwn(table, spec) && !spec.includes("*")) target = table[spec];
  else {
    // Node's order: the key with the longer text before the star wins, then the longer key. Each key is charged as it is read.
    let bestHead = -1;
    let bestLen = -1;
    for (const k in table) {
      jsStep();
      const star = k.indexOf("*");
      if (star < 0 || k.indexOf("*", star + 1) >= 0) continue;
      const head = k.slice(0, star);
      const tail = k.slice(star + 1);
      if (spec.length < k.length || !spec.startsWith(head) || !spec.endsWith(tail)) continue;
      if (head.length < bestHead || (head.length === bestHead && k.length <= bestLen)) continue;
      bestHead = head.length;
      bestLen = k.length;
      fill = spec.slice(head.length, spec.length - tail.length);
      target = table[k];
      matched = k;
      pattern = true;
    }
  }
  target = reachableTarget(ctx, target, 0, kind);
  if (ctx.hold) return;
  // What the spec resolves to, kept for the comparison: a swap of two conditions or two aliases reaches the same files on both sides.
  // The target text is recorded once per manifest and key, charged by its length; each spec that reaches it refers to it by key.
  if (target !== undefined) {
    const reach = (ctx.importsReach ??= new Set());
    const tkey = `${dir}\0target\0${matched}`;
    if (!seen.has(tkey)) {
      seen.add(tkey);
      const text = JSON.stringify(target) ?? "";
      jsStep(text.length);
      reach.add(`${manifest}\0key\0${matched}\0${text}`);
    }
    reach.add(`${manifest}\0${spec}\0${matched}\0${pattern ? fill : ""}`);
  }
  const leaves: string[] = [];
  const collect = (v: unknown) => {
    if (typeof v === "string") leaves.push(v);
    else if (v && typeof v === "object") for (const x of Array.isArray(v) ? v : Object.values(v)) collect(x);
  };
  collect(target);
  for (const leaf of leaves) {
    if (ctx.hold) return;
    if (pattern) jsStep(leaf.length);
    if (pattern && leaf.length + (leaf.split("*").length - 1) * fill.length > IMPORTS_PATH_MAX) {
      fail(ctx, "unresolved: imports");
      return;
    }
    const to = pattern ? leaf.replaceAll("*", () => fill) : leaf;
    if (to.startsWith("#") || IMPORTS_URL_CHARS.test(to)) {
      fail(ctx, "unresolved: imports");
      return;
    }
    if (to.startsWith("./")) {
      const logical = joinDir(dir, to);
      if (logical) addExact(ctx, logical);
      else fail(ctx, "unresolved: path");
    } else if (kind === "imports") {
      const name = bundledName(to);
      if (name !== undefined && name === pj.name && pj.exports != null) {
        // A bare target that names the package itself goes back in through its exports (a self-reference), not through node_modules.
        const sub = `.${to.slice(name.length)}`;
        const self = `${dir}\0self\0${sub}`;
        if (seen.has(self)) continue;
        seen.add(self);
        const tbl = exportsTable(pj.exports);
        if (!tbl) {
          fail(ctx, "unresolved: imports");
          return;
        }
        followEntry(ctx, dir, manifest, pj, tbl, sub, "exports");
        continue;
      }
      // A bare target is a package lookup over the files: read once per scope, and charged by the files it scans.
      const bare = `${dir}\0bare\0${to}`;
      if (seen.has(bare)) continue;
      seen.add(bare);
      jsStep(ctx.logical.size);
      followOne(ctx, dir ? `${dir}/package.json` : "package.json", to);
    }
  }
}
function followOne(ctx: Ctx, key: string, spec: string): void {
  if (spec.startsWith("#")) {
    followImports(ctx, key, spec);
    return;
  }
  if (spec.startsWith(".")) {
    const logical = relFrom(key, spec);
    if (logical) addLogical(ctx, logical);
    return;
  }
  const root = resolveBundledRoot(ctx, key, spec);
  if (root) addBundled(ctx, root);
}

// `helper` and `@scope/pkg` and their subpaths. Relative and node: specs are not bundled.
function bundledName(spec: string): string | undefined {
  if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:") || spec.includes("..") || spec.includes("\\")) return undefined;
  const parts = spec.split("/");
  if (parts[0]!.startsWith("@")) {
    if (!parts[1]) return undefined;
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0] || undefined;
}

function bundledExists(ctx: Ctx, root: string): boolean {
  const prefix = `${root}/`;
  for (const logical of ctx.logical.keys()) {
    if (logical === root || logical.startsWith(prefix)) return true;
  }
  return false;
}

// Node walks node_modules from the requiring file upward. The first directory that exists is the package.
function resolveBundledRoot(ctx: Ctx, fromKey: string, spec: string): string | undefined {
  const name = bundledName(spec);
  if (!name) return undefined;
  let dir = fromKey.includes("/") ? fromKey.slice(0, fromKey.lastIndexOf("/")) : "";
  for (;;) {
    const root = dir ? `${dir}/node_modules/${name}` : `node_modules/${name}`;
    if (bundledExists(ctx, root)) return root;
    if (!dir) return undefined;
    const slash = dir.lastIndexOf("/");
    dir = slash < 0 ? "" : dir.slice(0, slash);
  }
}

function addBundled(ctx: Ctx, root: string): void {
  // Resolve the package entry so a dangerous file there still widens the package.
  addLogical(ctx, root);
  // Taking in the whole package is a widening: the read without widenings leaves it out (as addUnder does), so a main that moves between
  // two files of the package shows there. The replay of an unresolved line keeps the whole package in its record.
  widened = true;
  if (noWiden && !inLoose) return;
  const prefix = `${root}/`;
  for (const [logical, key] of ctx.logical) {
    if (logical !== root && !logical.startsWith(prefix)) continue;
    if (isManifest(logical) || omitInert(ctx, logical)) continue;
    ctx.files.add(key);
    if (ctx.fromGyp) ctx.gypFiles.add(key);
  }
}

// Literal loads the precise walk already follows, plus the modeled config require.
// Between a keyword and its string: none at all is valid (from"x"). Comments are taken out of the text first (codeOnly in
// keep mode), so whitespace is the only gap left; no pattern here ever scans a comment.
const GAP = String.raw`\s`;
const LITERAL_LOAD = new RegExp(
  String.raw`(?:\brequire|\bimport)\s*\(\s*(['"])([^'"]+)\1\s*\)|\bfrom${GAP}*(['"])([^'"]+)\3|\bimport${GAP}*(['"])([^'"]+)\5`,
  "g",
);
// Anything still able to name a file. module.exports is removed first; it is the static CJS assignment.
const UNSAFE_JS = /\brequire\b|import\s*\(|\bmodule\b|\bFunction\b|\beval\b|\bWorker\b|\bvm\b|\bprocess\.binding\b|\bdlopen\b|\b(?:globalThis|global|window)\s*\[|\bconstructor\b|\bReflect\b|\bProxy\b/;
// child_process only counts as the name of a module being loaded; the word inside a message does not.
// A load of the process module by name, in any shape.
const LOADS_PROCESS = /(?:\brequire\s*\(|\brequire\s*\.\s*resolve\s*\(|\bimport\s*\(|\bfrom|\bimport)\s*(['"`])(?:node:)?process\1/;
const DANGEROUS_WORDS = ["constructor", "__proto__", "prototype", "getBuiltinModule", "mainModule", "linkedBinding", "_linkedBinding", "createRequire", "prepareStackTrace", "getThis", "getFunction"];
// The names a string reaches in any value position, and (with __proto__ and prototype, which are ordinary strings elsewhere) as the
// key of an index.
const DANGEROUS_KEY = /^(?:constructor|getBuiltinModule|mainModule|_?linkedBinding|createRequire|prepareStackTrace|getThis|getFunction)$/;
const DANGEROUS_INDEX_KEY = new RegExp(`^(?:${DANGEROUS_WORDS.join("|")})$`);
// The words the names are made of: a piece that is only one of them ("main", "create", "Module") is an ordinary word.
const NAME_SEGMENTS = new Set(["constructor", "proto", "prototype", "get", "builtin", "module", "main", "linked", "binding", "create", "require", "prepare", "stack", "trace", "this", "function"]);
// A piece of a key that points at a dangerous name: the whole name, or 5 or more characters of it that are not one of its words.
function namePiece(v: string): boolean {
  if (DANGEROUS_INDEX_KEY.test(v)) return true;
  return v.length >= 5 && DANGEROUS_WORDS.some((w) => w.includes(v)) && !NAME_SEGMENTS.has(v.toLowerCase());
}
// The value of a key made only of string literals, template literals of literals, + and parentheses; undefined for anything else.
// Escapes and line continuations are read as in a name; a piece that does not decode makes the key undefined. A piece with no
// backslash reads as it always did; in a piece with one, only an unescaped ${"..."} of a template is a substitution.
const LITERAL_HOLE = /\$\{\s*(?:"([^"]*)"|'([^']*)')\s*\}/g;
// The hole as the index read takes it: the text of a hole is a string literal too, so an escape or a continuation in it is read the
// same way. The scans that were main's keep the narrow form above (the first scan limit they pass under is main's).
const LITERAL_HOLE_WIDE = /\$\{\s*(?:"((?:[^"\\\n]|\\[\s\S])*)"|'((?:[^'\\\n]|\\[\s\S])*)')\s*\}/g;
function templateText(piece: string, wide: boolean): string | undefined {
  let out = "";
  let from = 0;
  for (const h of piece.matchAll(wide ? LITERAL_HOLE_WIDE : LITERAL_HOLE)) {
    let b = 0;
    for (let k = h.index - 1; k >= 0 && piece[k] === "\\"; k--) b++;
    if (b % 2 === 1) continue; // \${ is text
    const text = decodeJsString(piece.slice(from, h.index), true);
    if (text === undefined) return undefined;
    let hole = h[1] ?? h[2] ?? "";
    if (wide) {
      const d = decodeJsString(hole, true);
      if (d === undefined) return undefined;
      hole = d;
    }
    out += text + hole;
    from = h.index + h[0].length;
  }
  const rest = decodeJsString(piece.slice(from), true);
  return rest === undefined ? undefined : out + rest;
}
const NARROW_PIECE = /^(?:"((?:[^"\\\n]|\\[\s\S])*)"|'((?:[^'\\\n]|\\[\s\S])*)'|`((?:[^`\\$]|\\[\s\S]|\$(?!\{)|\$\{\s*(?:"[^"\\\n]*"|'[^'\\\n]*')\s*\})*)`)/;
const WIDE_PIECE = /^(?:"((?:[^"\\\n]|\\[\s\S])*)"|'((?:[^'\\\n]|\\[\s\S])*)'|`((?:[^`\\$]|\\[\s\S]|\$(?!\{)|\$\{\s*(?:"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*')\s*\})*)`)/;
export function pureLiteralKey(key: string, wide = false): string | undefined {
  let i = 0;
  let out = "";
  const ws = () => { while (i < key.length && /[\s()]/.test(key[i]!)) i++; };
  for (;;) {
    ws();
    const m = (wide ? WIDE_PIECE : NARROW_PIECE).exec(key.slice(i));
    if (!m) return undefined;
    const piece = m[1] ?? m[2] ?? m[3] ?? "";
    let text: string | undefined;
    if (wide && m[3] === undefined && !piece.includes("\\")) text = piece; // a ${...} is text in a quoted string, a substitution only in a template
    else if (!piece.includes("\\")) text = piece.replace(wide ? LITERAL_HOLE_WIDE : LITERAL_HOLE, (_x, a: string | undefined, b: string | undefined) => a ?? b ?? "");
    else text = m[3] === undefined ? decodeJsString(piece, true) : templateText(piece, wide);
    if (text === undefined) return undefined;
    out += text;
    i += m[0].length;
    ws();
    if (i >= key.length) return out;
    if (key[i] !== "+") return undefined;
    i++;
  }
}
// True when the file holds a string whose value is a property name reaching Function or a loader, in any position a value can
// take (a computed key, a binding, an array element, an argument, a returned or conditional value). Escapes are decoded.
// A comparison (key === "constructor"), a case label, the left side of in and an object key are guards or names, not uses.
// Names of variables that steer the next process. The strong ones are refused as keys and entries anywhere; PATH and ENV only
// as members of process.env (an object key named ENV or PATH is an ordinary option). Case does not matter (Windows).
const STEERING_STRONG_RE = /^(?:NODE_OPTIONS|NODE_PATH|LD_PRELOAD|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|BASH_ENV|PYTHONPATH|PYTHONSTARTUP|PERL5OPT|PERL5LIB|RUBYOPT|RUBYLIB|NODE_EXTRA_CA_CERTS|npm_config_.*)$/i;
const STEERING_NAME = { test: (v: string) => STEERING_STRONG_RE.test(v) };
// True when the object literal that holds position "at" spreads process.env or is the value of an env key: PATH and ENV
// steer the next process there.
function envObjectLiteral(code: string, at: number, raw?: string, idx = bracketIndex(code)): boolean {
  const chain = bracketChain(code, at, idx);
  const top = chain[0];
  if (top && top[0] < 0) return true;
  if (!top || code[top[0]] !== "{") return false;
  const memo = idx.memo;
  const spreadKey = "s" + top[0];
  let spreads = memo.get(spreadKey);
  if (spreads === undefined) {
    spreads = /\.\.\.\s*process\s*(?:\?\.|\.)\s*env(?![\w$])/.test(code.slice(top[0], top[1] + 1));
    memo.set(spreadKey, spreads);
  }
  if (spreads) return true;
  const [t1, t1At] = prevTok(code, top[0]);
  if (t1 === ":") {
    const k = prevTok(code, t1At)[0];
    // A quoted key is blanked in the scan: the raw text tells whether it is "env".
    return k === "env" || (raw !== undefined && /(['"])env\1\s*$/.test(raw.slice(0, t1At))) || (raw === undefined && /^["']$/.test(k));
  }
  // opts.env = { ... } and Object.assign({}, process.env, { ... }).
  // opts.env = { ... } and the compound forms (||=, ??=, &&=).
  if (t1 === "=") {
    let [k, kAt] = prevTok(code, t1At);
    while (k === "|" || k === "?" || k === "&") [k, kAt] = prevTok(code, kAt);
    if (k === "env") return true;
  }
  const outer = chain[1];
  if (outer === undefined || outer[0] < 0 || code[outer[0]] !== "(") return false;
  const callKey = "c" + outer[0];
  let handles = memo.get(callKey);
  if (handles === undefined) {
    handles = /(?:^|[^\w$.]|\.\.\.)process\s*(?:\?\.|\.)\s*env(?![\w$])/.test(code.slice(outer[0], outer[1] + 1));
    memo.set(callKey, handles);
  }
  return handles;
}
const STATEMENT_KEYWORDS = new Set(["await", "yield", "return", "export", "default", "case", "throw", "typeof", "void", "new", "delete", "in", "of", "else", "do", "instanceof", "extends"]);

// The kept text with strings, regular expressions and template text blanked, so brackets can be matched.
function maskSpans(out: string, spans: SpanNote[]): string {
  const parts: string[] = [];
  let at = 0;
  for (const s of [...spans].sort((x, y) => x.at - y.at)) {
    parts.push(out.slice(at, s.at), " ".repeat(s.len));
    at = s.at + s.len;
  }
  parts.push(out.slice(at));
  return parts.join("");
}

// True when the brace or bracket that holds "at" is a destructuring pattern, not an object or array literal: it follows const,
// let or var, it is closed by = or of or in, or it is a parameter or a catch binding. Unmatched brackets count as a pattern.
function inPattern(code: string, at: number, idx = bracketIndex(code)): boolean {
  const chain = bracketChain(code, at, idx);
  if (chain.length === 0 || code[chain[0]![0]] === "(") return false;
  if (chain.some((e) => e[0] === -1)) return true;
  let top = chain[0]!;
  let next = 1;
  // Climb while the bracket is the value or element of the one around it ({ k: { ... } }, [{ ... }]).
  const prevChar = (o: number) => {
    let p = o;
    while (p > 0 && /\s/.test(code[p - 1]!)) p--;
    return p > 0 ? code[p - 1]! : "";
  };
  for (; next < chain.length; next++) {
    const e = chain[next]!;
    if (code[e[0]] === "(" || !/[:,\[{]/.test(prevChar(top[0]))) break;
    top = e;
  }
  if (top[1] >= code.length) return true;
  let p = top[0];
  while (p > 0 && /\s/.test(code[p - 1]!)) p--;
  if (/(?<![\w$.])(?:const|let|var)$/.test(code.slice(Math.max(0, p - 6), p))) return true;
  if (/^(?:=(?![=>])|of(?![\w$])|in(?![\w$]))/.test(codeAfter(code, top[1] + 1, 8))) return true;
  const paren = chain[next];
  if (paren && code[paren[0]] === "(") {
    const closer = codeAfter(code, paren[1] + 1, 5);
    if (/^=>/.test(closer)) return true;
    // A brace after the parenthesis is a function body (a parameter list) unless the keyword makes it a condition.
    if (/^\{/.test(closer)) {
      let p = paren[0];
      while (p > 0 && /\s/.test(code[p - 1]!)) p--;
      if (!/(?<![\w$.])(?:if|while|for|switch|with)$/.test(code.slice(Math.max(0, p - 8), p))) return true;
    }
  }
  return false;
}

// True when the file holds a string whose value is a property name reaching Function or a loader, in any position a value can
// take (a computed key, a binding, an array element, an argument, a returned or conditional value). Escapes are decoded.
// A comparison (key === "constructor"), a case label, the left side of in and a key of an object literal are guards or names,
// not uses; the key of a destructuring pattern binds the property and is one. A string that names a variable that steers the
// next process (NODE_OPTIONS, PATH, ...) as a key of an object is a use too.
export function dangerousStringUse(source: string): boolean {
  const spans: SpanNote[] = [];
  const out = codeOnly(source, [], true, spans);
  if (out === undefined) return false;
  const masked = maskSpans(out, spans);
  const maskedIdx = bracketIndex(masked);
  for (const s of spans) {
    if (s.mask) continue;
    const v = s.raw.includes("\\") ? decodeJsString(s.raw, true) : s.raw;
    if (v === undefined) continue;
    const danger = DANGEROUS_KEY.test(v);
    const steering = STEERING_NAME.test(v);
    if (!danger && !steering && !/^(?:PATH|Path|ENV)$/.test(v)) continue;
    let q = s.at;
    while (q > 0 && /\s/.test(masked[q - 1]!)) q--;
    const before = masked.slice(Math.max(0, q - 12), q);
    const after = codeAfter(masked, s.at + s.len, 40);
    const key = (q === 0 || /[{,]$/.test(before)) && after.startsWith(":");
    if (!steering && !danger) {
      if (key && /[{,]$/.test(before) && envObjectLiteral(masked, s.at, out, maskedIdx)) return true;
      // An entries pair ["PATH", dir] in a file that handles the environment.
      if (/\[$/.test(before) && after.startsWith(",") && !/[\w$)\]]/.test(prevTok(masked, q - 1)[0]) && /(?:^|[^\w$.]|\.\.\.)process\s*(?:\?\.|\.)\s*env(?![\w$])/.test(masked)) return true;
      continue;
    }
    if (steering && !danger) {
      if (key && /[{,]$/.test(before)) return true;
      // The first element of an array literal ([["NODE_OPTIONS", v]] for Object.fromEntries) names an entry the same way.
      if (/\[$/.test(before) && after.startsWith(",") && !/[\w$)\]]/.test(masked.slice(Math.max(0, q - 14), q - 1).trimEnd().slice(-1))) return true;
      // A computed key ({ ["NODE_OPTIONS"]: x }) and an index that is written (env["NODE_OPTIONS"] = x).
      if (/\[$/.test(before) && after.startsWith("]")) {
        const next = codeAfter(masked, s.at + s.len + masked.slice(s.at + s.len).indexOf("]") + 1, 3);
        if (/^:/.test(next) || /^(?:\|\||&&|\?\?|\*\*|>>>|<<|>>|[-+*\/%&|^])?=(?![=>])/.test(next)) return true;
      }
      continue;
    }
    if (/[!=]==?$/.test(before) || /^[!=]==?/.test(after)) continue;
    if (/(?:^|[^\w$.])case$/.test(before) || /^in(?![\w$])/.test(after)) continue;
    if (key && !inPattern(masked, s.at, maskedIdx)) continue;
    return true;
  }
  return false;
}
// True when a bracket expression is only literals and spells a dangerous property name.
// Two scans: a backslash before a line end is part of a string in the second, not the first, so a string that only looks like an
// opening bracket cannot hide a real key from both.
const LITERAL_KEY_SCANS = [
  /\[((?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`[^`]*`|[^\]\["'`])*)\]/g,
  /\[((?:"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*'|`[^`]*`|[^\]\["'`])*)\]/g,
];
// A third read that does not depend on where a quote opens: the brackets of the code itself (strings blanked), so a string that only
// holds a bracket and a quote ('["' ... '"]') cannot shift the two scans above out of step. In an index (a bracket after a name that
// is not a keyword, a ) that does not close the head of if/while/for/switch/with, a ], ?. or a string) it holds a pure literal key
// that is a dangerous name (with __proto__ and prototype), or any key made of pieces where a piece is a dangerous name or 5 or more
// characters of one that are not one of its words ("constr" + x, ["constr", "uctor"].join("")). A string inside the arguments of a
// call in the index supplies no piece. One forward walk with a stack of the open brackets: linear.
// It is record-only: it runs after the scan it adds to has finished, as one more answer to OR in, and its own steps are not charged,
// so every cost, early out and fault of the scan is the one it had without it (a scan limit gives the same details at every limit).
type Open = { kind: "call" | "ctl" | "group" | "index" | "array" | "brace"; at: number; hits: number };
const CONTROL_HEADS = new Set(["if", "while", "for", "switch", "with"]);
function indexKeyUse(source: string): boolean {
  const outerSteps = jsSteps;
  const outerLimit = jsLimit;
  jsLimit = Infinity;
  try {
    const spans: SpanNote[] = [];
    const out = codeOnly(source, [], true, spans);
    return out !== undefined && indexKeyWalk(out, maskSpans(out, spans), spans);
  } catch {
    return false;
  } finally {
    jsSteps = outerSteps;
    jsLimit = outerLimit;
  }
}
function indexKeyWalk(out: string, masked: string, spans: SpanNote[]): boolean {
  let strs = spans;
  for (let k = 1; k < strs.length; k++) {
    if (strs[k]!.at < strs[k - 1]!.at) {
      strs = [...spans].sort((a, b) => a.at - b.at);
      break;
    }
  }
  const stringEnds = new Set<number>();
  for (const s of spans) stringEnds.add(s.at + s.len);
  const stack: Open[] = [];
  let sp = 0;
  let last = "";
  let before = "";
  let wordAt = 0;
  let wordEnd = 0;
  let lastAt = -1;
  let afterString = false;
  let lastCtl = false; // the last ) closed the head of a control statement
  for (let i = 0; i < masked.length; i++) {
    // A string or template piece that starts here belongs to the innermost open bracket, unless that is the argument list of a call.
    for (; sp < strs.length && strs[sp]!.at <= i; sp++) {
      const top = stack[stack.length - 1];
      if (top === undefined || top.kind === "call" || top.kind === "ctl") continue;
      const s = strs[sp]!;
      // A mask holds no text of its own: the piece of a template with a substitution is read from the kept text, between its ends.
      const raw = s.mask ? out.slice(s.at, s.at + s.len).replace(/^[`}]|(?:\$\{|`)$/g, "") : s.raw;
      const v = raw.includes("\\") ? decodeJsString(raw, true) : raw;
      if (v !== undefined && namePiece(v)) top.hits++;
    }
    if (stringEnds.has(i)) afterString = true;
    const c = masked[i]!;
    const word = (c === "(" || c === "[") && /[\w$]/.test(last) ? masked.slice(wordAt, wordEnd) : "";
    if (c === "(") {
      const call = afterString || /[)\]]/.test(last) || (/[\w$]/.test(last) && !STATEMENT_KEYWORDS.has(word) && !CONTROL_HEADS.has(word));
      stack.push({ kind: CONTROL_HEADS.has(word) ? "ctl" : call ? "call" : "group", at: i, hits: 0 });
    } else if (c === ")") {
      const o = stack.pop();
      lastCtl = o?.kind === "ctl";
      if (o && o.kind !== "call" && o.kind !== "ctl" && stack.length > 0) stack[stack.length - 1]!.hits += o.hits;
    } else if (c === "[") {
      const index = afterString || (/[)\]]/.test(last) && !(last === ")" && lastCtl)) || (last === "." && before === "?") || (/[\w$]/.test(last) && !STATEMENT_KEYWORDS.has(word));
      stack.push({ kind: index ? "index" : "array", at: i, hits: 0 });
    } else if (c === "{") stack.push({ kind: "brace", at: i, hits: 0 });
    else if (c === "]" || c === "}") {
      const o = stack.pop();
      if (o?.kind === "index" && c === "]") {
        const content = out.slice(o.at + 1, i);
        const v = /^[\s(]*['"`]/.test(content) ? pureLiteralKey(content, true) : undefined;
        if (v !== undefined) {
          if (DANGEROUS_INDEX_KEY.test(v)) return true;
        } else if (o.hits > 0) return true;
      }
      if (o && o.kind !== "call" && o.kind !== "ctl" && stack.length > 0) stack[stack.length - 1]!.hits += o.hits;
    }
    if (!/\s/.test(c)) {
      if (/[\w$]/.test(c)) {
        if (!/[\w$]/.test(last) || lastAt !== i - 1 || afterString) wordAt = i;
        wordEnd = i + 1;
      }
      before = last;
      last = c;
      lastAt = i;
      afterString = false;
    }
  }
  return false;
}
function dangerousLiteralKey(keep: string): boolean {
  for (const scan of LITERAL_KEY_SCANS) {
    for (const m of keep.matchAll(scan)) {
      const v = pureLiteralKey(m[1]!);
      if (v !== undefined && DANGEROUS_KEY.test(v)) return true;
    }
  }
  return false;
}
const LOADS_CHILD_PROCESS = /(?:\brequire\s*\(|\bimport\s*\(|\bfrom|\bimport)\s*['"](?:node:)?(?:child_process|vm|module|worker_threads)\b/;
// The plain reads of the process object, or of a name for the process module, a static file may make. Any other use (an
// alias, a computed member, binding, getBuiltinModule, mainModule, an argument to a call) can reach a loader or a native
// module, so it is not static; the loader words and a bare or computed use also widen the closure to the whole package.
const PROCESS_LOADER_WORDS = /\b(?:getBuiltinModule|mainModule|_?linkedBinding|prepareStackTrace|getThis|getFunction)\b|\.\s*binding\b/;
const PROCESS_READ = "(?:env\\s*(?:\\?\\.|\\.)\\s*[A-Za-z_$][\\w$]*|platform\\b|arch\\b|(?:version\\b|versions\\b(?:\\s*(?:\\?\\.|\\.)\\s*[A-Za-z_$][\\w$]*)?)|argv\\b|title\\b|cwd\\s*\\(\\s*\\)|exit\\s*\\(|exitCode\\b|std(?:out|err)\\s*\\.\\s*write\\s*\\()";
// `const p = require("process")` or `import p from "node:process"`: the only loads of the process module that stay static.
const PROCESS_ALIAS = new RegExp(
  String.raw`\b(?:(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*(['"])(?:node:)?process\2\s*\)|import(?:${GAP}+|(?=\*))(?:\*${GAP}*as${GAP}+)?([A-Za-z_$][\w$]*)${GAP}+from${GAP}*(['"])(?:node:)?process\4)\s*;?`,
  "g",
);

// A static file may require these. Any other bare builtin is unsafe, so the load stays in the text.
const STATIC_BUILTINS = new Set(["fs", "path", "os", "util", "events", "assert", "url", "crypto", "stream", "zlib", "buffer", "_stream_duplex", "_stream_passthrough", "_stream_readable", "_stream_transform", "_stream_writable"]);
const NODE_BUILTINS = new Set([
  ...STATIC_BUILTINS,
  "async_hooks", "child_process", "cluster", "console", "constants", "dgram", "diagnostics_channel",
  "dns", "domain", "http", "http2", "https", "inspector", "module", "net", "perf_hooks", "process",
  "punycode", "querystring", "readline", "repl", "sqlite", "string_decoder", "sys", "test", "timers",
  "tls", "trace_events", "tty", "v8", "vm", "wasi", "worker_threads",
  "_http_agent", "_http_client", "_http_common", "_http_incoming", "_http_outgoing", "_http_server", "_stream_wrap", "_tls_common", "_tls_wrap",
]);

function builtinRoot(spec: string): string | undefined {
  if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.includes("\\")) return undefined;
  let name = spec.startsWith("node:") ? spec.slice(5) : spec;
  const cut = name.indexOf("/");
  if (cut >= 0) name = name.slice(0, cut);
  return name || undefined;
}

// Relative loads and package names are followed elsewhere. An allowlisted builtin is data.
// Any other node builtin can run code, so that require is left for UNSAFE_JS.
/** The module a literal load names once its escapes are read, or undefined when they cannot be. */
function loadedSpec(raw: string): string | undefined {
  return raw.includes("\\") ? decodeJsString(raw) : raw;
}

function stripLiteralLoad(raw: string): boolean {
  let spec = raw;
  if (spec.includes("\\")) {
    const decoded = decodeJsString(spec);
    if (decoded === undefined) return false;
    spec = decoded;
  }
  const r = stripSpec(spec);
  // A NUL ends the name for a C string: a name that is a builtin up to it stays in the text (only ever true to false: an added hold).
  const nul = spec.indexOf("\0");
  return r && (nul <= 0 || stripSpec(spec.slice(0, nul)));
}
function stripSpec(spec: string): boolean {
  if (spec.startsWith(".") || spec.startsWith("/")) return true;
  const root = builtinRoot(spec);
  if (!root) return true;
  if (STATIC_BUILTINS.has(root)) return true;
  // A node: name that is not on the allowlist is a builtin too, including one this list does not know yet.
  if (spec.startsWith("node:")) return false;
  return !NODE_BUILTINS.has(root);
}

// OUP-334: a file that both writes to a loader surface and starts a process or loads code is held structurally, whatever the spelling (OUP-331 held the same writes one spelling at a
// time). The write side is narrow and an allowlist: a file-system binding used through any member outside the read-only list (renamed, computed, called or handed on all count)
// beside a loader-surface name (.bin, a start file, sitecustomize, NODE_OPTIONS, BASH_ENV); a PATH write (an env option counts only with PATH inside it); a prototype or
// __proto__ write in a file that reaches a module root's constructor or the module builtin. The start side is any child-process, vm, loader or non-literal module load.
// Only adds holds: it is read beside loadsFileByBuiltin and never replaces it. Not closed: a write in one file with the start in another, and a write made by the started
// child itself (`sh -c 'echo > node_modules/.bin/x'`).
const FS_MODULE = String.raw`(?:node:)?(?:fs(?:\/promises)?|graceful-fs|fs-extra)`;
const FS_READ_ONLY = new Set(["readFile", "readFileSync", "readdir", "readdirSync", "read", "Stats", "globSync", "readlink", "readlinkSync", "realpath", "realpathSync", "stat", "statSync", "lstat", "lstatSync", "fstat", "fstatSync", "exists", "existsSync", "access", "accessSync", "constants", "createReadStream", "readSync", "promises", "F_OK", "R_OK", "W_OK", "X_OK", "statfs", "statfsSync", "opendir", "opendirSync", "watch", "watchFile", "unwatchFile"]);
// The write side and the start side of OUP-334 as one test of a file's text. It reads text only and sets no tier flag (see widenJsScan: the files it names go to
// a record of their own, so every reach and every detail the other rules compute stays as it was).
// A prototype or __proto__ read through a name bound to the module builtin (`const M = require("module"); M.prototype._load = ...`): the module builtin
// imported for createRequire or builtinModules is no write receiver.
// The receivers a module's own require is read through: module, require.main, module.parent, process.mainModule (each hands out the real loader).
const RECEIVER_DOT = String.raw`\s*(?:\?\.|\.)\s*`; // a plain dot or an optional-chaining one (`?.` takes no space inside it)
const LOAD_RECEIVER = String.raw`(?:(?:module|require${RECEIVER_DOT}main|module${RECEIVER_DOT}parent|process${RECEIVER_DOT}mainModule)${RECEIVER_DOT})?`;
// The word a load is spelled with: `require`, and the names bound to a createRequire result (`const req = createRequire(import.meta.url); req("fs")`), at most 16.
function requireWord(text: string): string {
  if (!text.includes("createRequire")) return "require";
  const ns = new Set<string>();
  for (const m of text.matchAll(/(?<![\w$.])([\w$]+)\s*=(?!=)\s*(?:await\s+)?(?:[\w$]+\s*\.\s*)?createRequire\s*\(/g)) {
    // More than 16 names (decoys can fill the list ahead of the real one): any name called with a builtin's literal is read as a load.
    if (ns.size >= 16) return String.raw`[\w$]+`;
    ns.add(m[1]!.replace(/\$/g, "\\$"));
  }
  return ns.size ? `(?:require|${[...ns].join("|")})` : "require";
}
// The transpiled forms wrap a load (`__importStar(require("fs"))`, `tslib_1.__importStar(...)`, `_interopRequireWildcard(...)`, `__toESM(x, !0)`): the result is the module too.
const WRAP_HELPERS = String.raw`(?:[\w$]+\s*\.\s*)?(?:__importDefault|__importStar|__toESM|_interopRequireDefault|_interopRequireWildcard)`;
const WRAP_ARG = String.raw`(?:\s*,\s*[\w$.!]{1,20})?`;
function moduleReceiver(text: string): boolean {
  const names = new Set<string>();
  const REQ = requireWord(text);
  const MOD = String.raw`(?:${LOAD_RECEIVER}(?:${REQ}\s*\(\s*|import\s*\(\s*|process\s*\.\s*getBuiltinModule\s*\(\s*)["'\x60](?:node:)?module["'\x60]\s*\))`;
  for (const m of text.matchAll(new RegExp(String.raw`(?<![\w$])([\w$]+)\s*=(?!=)\s*(?:await\s+)?(?:${MOD}|${WRAP_HELPERS}\s*\(\s*${MOD}${WRAP_ARG}\s*\)(?:\s*\.\s*default)?)|\bimport(?![\w$])\s*(?:([\w$]+)\s*(?:,\s*)?)?(?:\*\s*as\s+([\w$]+)\s*)?from\s*["'\x60](?:node:)?module["'\x60]`, "g"))) for (const g of [m[1], m[2], m[3]]) if (g) names.add(g);
  // The class itself taken from the builtin (`const { Module } = require("module")`, `import { Module } from "module"`, `{ Module: K }`) is the builtin too.
  for (const m of text.matchAll(new RegExp(String.raw`\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}\s*=(?!=)\s*(?:await\s+)?(?:${MOD}|${WRAP_HELPERS}\s*\(\s*${MOD}${WRAP_ARG}\s*\))|\bimport(?![\w$])\s*(?:[\w$]+\s*,\s*)?\{([^{}]*)\}\s*from\s*["'\x60](?:node:)?module["'\x60]`, "g"))) {
    for (const part of (m[1] ?? m[2] ?? "").split(",")) {
      // A default value (`{ Module = null }`, `{ Module: K = null }`) is no part of the name.
      const tok = (part.split("=", 1)[0] ?? "").trim().split(/[:\s]+/);
      if (tok[0] === "Module") names.add((tok[1] === "as" ? tok[2] : tok[1]) || "Module");
    }
  }
  names.delete("");
  // A name bound to a name of the builtin (`const N = M`, `= (M)`, `= M.Module`) is the same builtin, however long the chain: the bindings are read once and followed
  // from each name to those bound to it (a pass per hop would be quadratic in a long chain).
  const bound = new Map<string, string[]>();
  if (names.size) for (const m of text.matchAll(/(?<![\w$.])([\w$]+)\s*=(?!=)[\s(]*([\w$]+)(?:\s*\.\s*(?:Module|default)){0,4}\s*\)?(?![\w$.(\[])/g)) {
    const to = bound.get(m[2]!);
    if (to) to.push(m[1]!);
    else bound.set(m[2]!, [m[1]!]);
  }
  const follow = (set: Set<string>): void => {
    for (const from of set) for (const to of bound.get(from) ?? []) set.add(to);
  };
  follow(names);
  if (names.size === 0) return false;
  // A name bound to the builtin's prototype (`const P = M.prototype`) is a write receiver of its own.
  const protos = new Set<string>();
  for (const m of text.matchAll(/(?<![\w$.])([\w$]+)\s*=(?!=)\s*([\w$]+)(?:\s*\.\s*(?:Module|default)){0,4}\s*(?:\?\.|\.)\s*prototype(?![\w$])/g)) if (names.has(m[2]!)) protos.add(m[1]!);
  follow(protos);
  for (const m of text.matchAll(/(?<![\w$.])([\w$]+)\s*(?:(?:\?\.|\.)\s*[\w$]+|\[[^\]]{0,40}\])\s*(?:\?\?|\|\||&&|\*\*|>>>|<<|>>|[-+*\/%&|^])?=(?!=)|(?:defineProperty|defineProperties|setPrototypeOf|Reflect\s*\.\s*set|Object\s*\.\s*assign)\s*\(\s*([\w$]+)/g)) if (protos.has(m[1] ?? m[2] ?? "")) return true;
  for (const m of text.matchAll(/(?<![\w$.])([\w$]+)(?:\s*\.\s*(?:Module|default)){0,4}\s*(?:\?\.|\.)\s*(?:prototype|__proto__)(?![\w$])/g)) {
    if (!names.has(m[1]!)) continue;
    // A write on that receiver: an assignment to it or a member of it, or it as the target of a defineProperty-like call. A read beside a start is no write.
    const at = m.index ?? 0;
    if (/^(?:\s*(?:\?\.|\.)\s*[\w$]+|\s*\[[^\]]{0,40}\])*\s*(?:\?\?|\|\||&&|\*\*|>>>|<<|>>|[-+*\/%&|^])?=(?!=)/.test(text.slice(at + m[0].length, at + m[0].length + 80))) return true;
    if (/(?:defineProperty|defineProperties|setPrototypeOf|Reflect\s*\.\s*set|Object\s*\.\s*assign)\s*\(\s*$/.test(text.slice(Math.max(0, at - 60), at))) return true;
  }
  return false;
}
function writesLoaderSurfaceAndStarts(text: string, blank: string): boolean {
  const nonLiteralLoad = /\b(?:require|import)\s*\(\s*[^"'`\s)]|\bgetBuiltinModule\s*\(/.test(blank);
  // The names bound to a file-system module (a name, a namespace import, an inline load, `promises` taken from it) and the members taken from it by destructuring.
  const fsNames = new Set<string>();
  const taken = new Set<string>();
  // A load of the module: require("fs"), module.require("fs"), process.getBuiltinModule("fs"), import("fs"), each optionally awaited. Any `name =` before it binds
  // the name (a declaration, a comma declarator, an assignment).
  const REQ = requireWord(text);
  const LOAD = String.raw`(?:\(\s*)?(?:await\s+)?${LOAD_RECEIVER}(?:${REQ}\s*\(\s*|process\s*\.\s*getBuiltinModule\s*\(\s*|import\s*\(\s*)["'\x60]${FS_MODULE}["'\x60]\s*\)`;
  // The transpiled forms wrap the load (`__importStar(require("fs"))`, `__toESM(require("fs"), 1)`): the name is the module too.
  const WRAPPED = String.raw`${WRAP_HELPERS}\s*\(\s*${LOAD}${WRAP_ARG}\s*\)(?:\s*\.\s*default)?`;
  for (const m of text.matchAll(new RegExp(String.raw`(?<![\w$])([\w$]+)\s*=(?!=)\s*(?:${LOAD}|${WRAPPED})|\bimport(?![\w$])\s*(?:([\w$]+)\s*(?:,\s*)?)?(?:\*\s*as\s+([\w$]+)\s*)?from\s*["'\x60]${FS_MODULE}["'\x60]|\bimport(?![\w$])\s*([\w$]+)\s*,\s*\{[^{}]*\}\s*from\s*["'\x60]${FS_MODULE}["'\x60]`, "g"))) for (const g of [m[1], m[2], m[3], m[4]]) if (g) fsNames.add(g);
  // The members of a destructuring pattern (one level of nesting: `{ promises: { writeFile } }`): `a`, `a: b`, `a as b`, `...a`. The token split is linear in a run of spaces
  // (a split on `\s+as\s+` is not).
  const takeParts = (pattern: string): void => {
    for (const part of pattern.split(/[,{}]/)) {
      const tok = (part.split("=", 1)[0] ?? "").trim().replace(/^\.\.\./, "").split(/[:\s]+/);
      const name = tok[0] ?? "";
      const alias = (tok[1] === "as" ? tok[2] : tok[1]) ?? "";
      if (name === "promises") fsNames.add(alias || "promises");
      else if (name) taken.add(name);
    }
  };
  for (const m of text.matchAll(new RegExp(String.raw`\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}\s*=(?!=)\s*(?:${LOAD}|${WRAPPED})|\bimport(?![\w$])\s*(?:[\w$]+\s*,\s*)?\{([^{}]*)\}\s*from\s*["'\x60]${FS_MODULE}["'\x60]`, "g"))) takeParts(m[1] ?? m[2] ?? "");
  // A name bound to a member read of a binding (`const p = fs.promises`) or to the binding itself (`const f = fs`) is the same module (followed until no name is added); a
  // pattern taken from a binding (`const { writeFileSync: w } = fs`, `= fs.promises`) takes its members.
  for (let grew = fsNames.size > 0; grew; ) {
    grew = false;
    for (const m of blank.matchAll(/(?<![\w$])([\w$]+)\s*=(?!=)\s*(?:await\s+)?([\w$]+)(?:\s*(?:\?\.|\.)\s*default)?(?:\s*(?:\?\.|\.)\s*promises)?(?![\w$])(?!\s*[.(\[])/g)) if (fsNames.has(m[2]!) && !fsNames.has(m[1]!)) (fsNames.add(m[1]!), (grew = true));
  }
  if (fsNames.size) for (const m of blank.matchAll(/\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}\s*=(?!=)\s*(?:await\s+)?([\w$]+)(?:\s*(?:\?\.|\.)\s*default)?(?:\s*(?:\?\.|\.)\s*promises)?(?![\w$])(?!\s*[.(\[])/g)) if (fsNames.has(m[2]!)) takeParts(m[1]!);
  const fsLoaded = fsNames.size > 0 || taken.size > 0 || new RegExp(String.raw`["'\x60]${FS_MODULE}["'\x60]`).test(text);
  const fsWrites = new Set<string>();
  for (const name of taken) if (!FS_READ_ONLY.has(name)) fsWrites.add(name);
  // A member of an inline load: require("fs").writeFileSync(...).
  for (const m of text.matchAll(new RegExp(String.raw`\b(?:${REQ}|import)\s*\(\s*["'\x60]${FS_MODULE}["'\x60]\s*\)(?:\s*\))?\s*(?:\?\.|\.)\s*(?:promises\s*(?:\?\.|\.)\s*)?([\w$]+)`, "g"))) if (!FS_READ_ONLY.has(m[1]!)) fsWrites.add(m[1]!);
  if (fsNames.size) {
    // One pass over the members taken from any of the names, and one each for a computed key or a call, and a hand-off: a set lookup per match.
    for (const m of blank.matchAll(/(?<![\w$.])([\w$]+)\s*(?:\?\.|\.)\s*(?:default\s*(?:\?\.|\.)\s*)?(?:promises\s*(?:\?\.|\.)\s*)?([\w$]+)/g)) {
      if (!fsNames.has(m[1]!)) continue;
      // `promises` indexed or called (`fs.promises["writeFile"]`) reaches any member.
      if (m[2] === "promises" && /^\s*(?:\?\.\s*)?[\[(]/.test(blank.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 40))) fsWrites.add("*");
      else if (!FS_READ_ONLY.has(m[2]!)) fsWrites.add(m[2]!);
    }
    // The binding indexed by a computed key, called, or handed on as a value can reach any member.
    for (const m of blank.matchAll(/(?<![\w$.])([\w$]+)\s*(?:\?\.\s*)?(?:\[|\()/g)) if (fsNames.has(m[1]!)) { fsWrites.add("*"); break; }
    // A call argument, an array or object element or a keyed value (`f(fs)`, `[fs]`, `{ a: fs }`, `f(fs.promises)`); the parenthesis of `if (fs)`, `while (fs)` is not a call.
    for (const m of blank.matchAll(/[(,{\[:]\s*([\w$]+)(?:\s*(?:\?\.|\.)\s*default)?(?:\s*(?:\?\.|\.)\s*promises)?\s*(?=[,)}\]])/g)) {
      if (!fsNames.has(m[1]!)) continue;
      if (m[0].startsWith("(") && /(?:^|[^\w$.])(?:if|while|switch|for|with|catch|return|typeof)\s*$/.test(blank.slice(Math.max(0, (m.index ?? 0) - 12), m.index ?? 0))) continue;
      fsWrites.add("*");
      break;
    }
  }
  if (fsLoaded && fsNames.size === 0 && taken.size === 0 && nonLiteralLoad) fsWrites.add("*");
  // The write side, narrow: a prototype write counts only in a file that reaches a module root's constructor or loads the module builtin; only a PATH write counts of
  // the environment (an env option needs a PATH token inside it); an fs write counts only beside a loader-surface name (.bin, a start file; a dot name has no
  // identifier character before its dot, so `opts.profile` is not `.profile`).
  const protoWrite = /(?:\.|\])\s*prototype\s*(?:\]\s*)?(?:\?\?|\|\||&&|\*\*|>>>|<<|>>|[-+*\/%&|^])?=(?!=)|\[\s*["'`]prototype["'`]\s*\]\s*=(?!=)|__proto__\s*=(?!=)|\bsetPrototypeOf\s*\(|\b(?:defineProperty|defineProperties|Reflect\s*\.\s*set|Object\s*\.\s*assign)\b[^;]{0,200}?\b(?:prototype|__proto__)\b/.test(text);
  const writes =
    (protoWrite && /(?:module|require\s*\.\s*main|process\s*\.\s*mainModule)\s*(?:\?\.|\.)\s*constructor|\[\s*["'`]constructor["'`]\s*\]|\bmainModule\b/.test(text) || moduleReceiver(text)) ||
    /(?:\.\s*PATH|\[\s*["'`]PATH["'`]\s*\])\s*(?:\)\s*)?(?:\?\?|\|\||&&|\*\*|>>>|<<|>>|[-+*\/%&|^])?=(?!=)|\bObject\s*\.\s*assign\s*\(\s*process\s*\.\s*env\b[^;]{0,200}\bPATH\b|(?<![\w$])PATH=|[{,]\s*env\s*:\s*\{[^{}]{0,200}\bPATH\b/.test(text) ||
    (fsWrites.size > 0 && /\.bin(?:[\/\\]|["'`])|(?<![\w$)\]])\.(?:bashrc|bash_profile|bash_login|bash_logout|zshrc|zshenv|zprofile|profile|npmrc|yarnrc)\b|\.pth\b|sitecustomize|usercustomize|NODE_OPTIONS|BASH_ENV/.test(text));
  if (!writes) return false;
  // Starts: a process (a child_process word, or a bare spawn-family call: a member call such as re.exec( is not one), a string run as code, a loader, a module named
  // at run time, a module root's _load.
  return (
    /child_process|\bprocess\s*\.\s*(?:binding|dlopen|execve)\b/.test(text) ||
    /(?<![\w$.])(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\s*\(/.test(blank) ||
    nonLiteralLoad ||
    /\b(?:eval|Function|runInNewContext|runInThisContext|runInContext|compileFunction)\s*\(|\bnew\s+(?:vm\s*\.\s*)?Script\s*\(|(?:\.|\])\s*constructor\s*\(|(?<![\w$])_load\s*(?:\(|\?\.\s*\(|(?:\?\.|\.)\s*(?:call|apply|bind)\s*\()/.test(blank) ||
    /(?:\brequire\s*\(\s*|\bimport\s*\(\s*|\bfrom\s*)["'`](?:node:)?(?:vm|module|cluster|worker_threads)["'`]/.test(text)
  );
}

// A builtin that runs another file by name: cluster (setupPrimary, settings.exec), module (register, _load), node:test (run).
// The file has to load the builtin. A literal name is a load of it; a name held by a variable beside a require or import that is not a literal counts only
// for a receiver bound through that variable. The operation has to be in code position on the builtin: a call, a bracket call, or an assignment to cluster's
// settings, through a name bound to the builtin's load or on the load itself. A bare setupPrimary( or register( call counts only when the name is a literal.
// A read of a member (typeof m.register, c["settings"]) loads nothing. A name rebound by a parameter of the same name is not tracked either way: a shadowed receiver still counts (a limit; skipping it would let a file hide a load behind an unused parameter).
// Every pattern here is anchored on its own literal or has no span that can be retried from each of many starts, and nothing is compared or rescanned per match.
function loadsFileByBuiltin(text: string, blank: string): boolean {
  // A string that holds code is read as code: a file that calls eval or Function, or loads vm at all (whatever a verb is renamed to), gets its operations looked for in
  // the text with its strings kept.
  // The load of a module that is not one plain string (a name built from pieces, held by a variable, or spelled with an escape) could be vm: it counts as a vm load.
  const computedLoad = /\b(?:require|import)\s*\((?!\s*(?:"[^"\\\n]*"|'[^'\\\n]*'|`[^`\\$]*`)\s*\))|\bgetBuiltinModule\s*\((?!\s*(?:"[^"\\\n]*"|'[^'\\\n]*')\s*\))/.test(text);
  // vm named as a string anywhere (an import specifier, an argument to any call such as a createRequire result) counts as loaded: whatever loads it runs the strings given to it.
  // A vector element that makes a child node run a string (-e, --eval, -p, --print), and a data: import, run a string as code.
  const stringRunsAsCode = /["'`](?:-e|--eval|-p|--print)["'`]|\bimport\s*\(\s*["'`]data:/.test(text);
  const vmLoaded = computedLoad || /["'`](?:node:)?vm["'`]/.test(text);
  // A call on a constructor member (Function reached as (function(){}).constructor(...)) runs a string as code too.
  const code = vmLoaded || /\b(?:eval|Function|runInNewContext|runInThisContext|runInContext|compileFunction)\s*\(|\bnew\s+(?:vm\s*\.\s*)?Script\s*\(|(?:\.|\])\s*constructor\s*\(/.test(blank) || stringRunsAsCode ? text : blank;
  // A bracket key counts only where the bracket itself is code, so the same text inside a string is not a use. The string spans come from reading the text again.
  const spans: SpanNote[] = [];
  const again = codeOnly(text, [], true, spans);
  const stringsKnown = again === text && code !== text;
  const inString = (i: number): boolean => {
    if (!stringsKnown) return false;
    let lo = 0;
    let hi = spans.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const sp = spans[mid]!;
      if (i < sp.at) hi = mid - 1;
      else if (i >= sp.at + sp.len) lo = mid + 1;
      else return true;
    }
    return false;
  };
  const keyedAt = (re: RegExp): boolean => {
    for (const m of text.matchAll(re)) if (!inString(m.index ?? 0)) return true;
    return false;
  };
  // Any constructor chain ending in register or _load is held; module itself too. Only register is exempt behind this (this.constructor.register(this) is a class method):
  // this can be bound to module, so this.constructor._load stays held. A receiver ahead of _load may follow a dot or a $ (deps.module._load, $module._load).
  if (/(?<![\w$.])module\s*(?:\?\.|\.)\s*(?:__proto__\s*(?:\?\.|\.)\s*)?register\b|(?<!\w)module\s*(?:\?\.|\.)\s*(?:__proto__\s*(?:\?\.|\.)\s*)?_load\b/.test(code)) return true;
  if (/(?<![\w$.])constructor\s*(?:\?\.|\.)\s*(?:_load|register)\b|(?:\?\.|\.)\s*constructor\s*(?:\?\.|\.)\s*_load\b|(?<!(?<![\w$.])this\??)(?:\?\.|\.)\s*constructor\s*(?:\?\.|\.)\s*register\b/.test(code)) return true;
  if (keyedAt(/\b(?:module|constructor)\s*(?:\.\s*constructor\s*)?\[\s*["'`](?:_load|register)["'`]\s*\]/g) || keyedAt(/\[\s*["'`]constructor["'`]\s*\]\s*(?:\?\.|\.)\s*(?:_load|register)\b/g)) return true;
  const nonLiteralLoad = /\b(?:require|import)\s*\(\s*[^"'`\s)]|\bgetBuiltinModule\s*\(/.test(blank);
  const literalNamed = (name: string): boolean => new RegExp(`(?:\\bfrom\\s*|\\brequire\\s*\\(\\s*|\\bimport\\s*\\(\\s*)["'\`](?:node:)?${name}["'\`]`).test(text);
  const named = (name: string): boolean => literalNamed(name) || (nonLiteralLoad && new RegExp(`["'\`](?:node:)?${name}["'\`]`).test(text));
  // Names bound to a load of the builtin: const c = require("cluster"), import c from "cluster", import * as c from "cluster", and a require of a variable that holds the name.
  const receivers = (name: string): Set<string> => {
    const out = new Set<string>();
    for (const m of text.matchAll(new RegExp(String.raw`(?:const|let|var)\s+([\w$]+)\s*=\s*(?:await\s+)?require\s*\(\s*["'\`](?:node:)?${name}["'\`]`, "g"))) out.add(m[1] ?? "");
    for (const m of text.matchAll(new RegExp(String.raw`\bimport\s+(?:\*\s+as\s+)?([\w$]+)\s*(?:,\s*\{[^{}]*\}\s*)?from\s*["'\`](?:node:)?${name}["'\`]`, "g"))) out.add(m[1] ?? "");
    for (const m of text.matchAll(new RegExp(String.raw`(?:const|let|var)\s+([\w$]+)\s*=\s*process\s*\.\s*getBuiltinModule\s*\(\s*["'\`](?:node:)?${name}["'\`]`, "g"))) out.add(m[1] ?? "");
    const held = new Set<string>();
    for (const m of text.matchAll(new RegExp(String.raw`(?:const|let|var)\s+([\w$]+)\s*=\s*["'\`](?:node:)?${name}["'\`]`, "g"))) held.add(m[1] ?? "");
    if (held.size) for (const m of text.matchAll(/(?:const|let|var)\s+([\w$]+)\s*=\s*(?:await\s+)?require\s*\(\s*([\w$]+)\s*\)/g)) if (held.has(m[2] ?? "")) out.add(m[1] ?? "");
    return out;
  };
  // A member of a name bound to the builtin, in code: one pass over the member's own matches, a set lookup for the receiver. `after` is what must follow the member.
  const viaReceiver = (names: Set<string>, member: string, after: string): boolean => {
    for (const m of code.matchAll(new RegExp(String.raw`(?<![\w$.])([\w$]+)\s*\.\s*(?:${member})\s*${after}`, "g"))) if (names.has(m[1] ?? "")) return true;
    return false;
  };
  const keyedVia = (names: Set<string>, key: string, after: string): boolean => {
    for (const m of text.matchAll(new RegExp(String.raw`(?<![\w$.])([\w$]+)\s*\[\s*["'\`](?:${key})["'\`]\s*\]\s*${after}`, "g"))) if (names.has(m[1] ?? "") && !inString(m.index ?? 0)) return true;
    return false;
  };
  // The builtin loaded by a literal and used on the spot: require("cluster").settings = ..., require("module").register, require("node:test").run.
  const direct = (name: string, member: string): boolean =>
    new RegExp(String.raw`\brequire\s*\(\s*["'\`](?:node:)?${name}["'\`]\s*\)\s*(?:\.\s*${member}|\[\s*["'\`]${member}["'\`]\s*\])`).test(text);
  const CALL = String.raw`\(`;
  const SET = String.raw`=(?!=)`;
  // A member read for its value only (typeof x.m, console.log(x.m)) loads nothing; any other mention of a loader member is a hand-off of it.
  const readOnly = (i: number, src: string): boolean => {
    const before = src.slice(Math.max(0, i - 80), i);
    return /(?:\btypeof|!)\s*$/.test(before) || /\bif\s*\(\s*$/.test(before) || /\b(?:console\s*\.\s*\w+|JSON\s*\.\s*stringify|String)\s*\(\s*(?:[\w$.]+\s*\(\s*)?[^()]*$/.test(before);
  };
  const handedOff = (names: Set<string>, member: string): boolean => {
    for (const m of code.matchAll(new RegExp(String.raw`(?<![\w$.])([\w$]+)\s*\.\s*(?:${member})\b`, "g"))) if (names.has(m[1] ?? "") && !readOnly(m.index ?? 0, code)) return true;
    return false;
  };
  // The binding's settings object given first to a call (Object.assign(c.settings, ...), Reflect.set(c.settings, "exec", p)): a copy from it (Object.assign({}, c.settings)) is not.
  const givenAway = (names: Set<string>): boolean => {
    for (const m of code.matchAll(/\(\s*([\w$]+)\s*[,)]/g)) if (names.has(m[1] ?? "") && !readOnly((m.index ?? 0) + 1, code)) return true;
    return false;
  };
  // The binding given to a call with the member's name as a string (Reflect.get(M, "_load")): both are read from the same text, so the window is cut from it too.
  const withKeys = (names: Set<string>, keys: string): boolean => {
    for (const m of text.matchAll(new RegExp(String.raw`[(,]\s*([\w$]+)\s*,\s*["'\`](?:${keys})["'\`]\s*[,)]`, "g"))) if (names.has(m[1] ?? "") && !inString(m.index ?? 0) && !readOnly((m.index ?? 0) + 1, text)) return true;
    return false;
  };
  // A name bound to module, module.constructor, require.main or process.mainModule (const M = module.constructor): its register and _load are the loader.
  const selfNames = new Set<string>();
  for (const m of code.matchAll(/(?:const|let|var)\s+([\w$]+)\s*=\s*(?:\(\s*0\s*,\s*)?(?:module|require\s*\.\s*main|process\s*\.\s*mainModule)(?=\s*(?:[;,)\n]|$|\.\s*constructor\b(?!\s*\.)))/g)) selfNames.add(m[1] ?? "");
  // Module.prototype is a writable property of a plain function: a file that assigns or defines a `prototype` key on a module root's constructor (or on a name bound to it)
  // can make it the loader itself, so a name bound to that prototype is the loader too (OUP-331). Structural: the key may be spelled with a dot, a bracket string, an
  // optional chain, a parenthesis, a destructured key or an Object.assign / defineProperty / setPrototypeOf / Reflect.set argument; the text is read with its strings kept.
  const ROOT = String.raw`(?:module|require\s*\.\s*main|process\s*\.\s*mainModule)`;
  const PKEY = String.raw`\s*(?:\)\s*)?(?:(?:\?\.|\.)\s*prototype(?![\w$])|(?:\?\.\s*)?\[\s*["'\x60]prototype["'\x60]\s*\])`;
  const ASSIGN = String.raw`\s*(?:\?\?|\|\||&&|\*\*|>>>|<<|>>|[-+*\/%&|^])?=(?!=)`;
  const CTOR = String.raw`(?:\(\s*0\s*,\s*)?(?:\(\s*)?${ROOT}\s*(?:\)\s*)?(?:\?\.|\.)\s*constructor`;
  const protoWritten = new RegExp(String.raw`${CTOR}${PKEY}${ASSIGN}|\b(?:defineProperty|defineProperties|setPrototypeOf|Reflect\s*\.\s*set|Object\s*\.\s*assign)\b[^;]{0,200}?\bprototype\b`).test(text);
  // One pass over the text for every name that takes a prototype from `src`; `from` says which sources count (a root's constructor, or a name in the set it was snapshotted into).
  const bindFrom = (src: string, from: (n: string) => boolean): void => {
    for (const m of text.matchAll(new RegExp(String.raw`(?<![\w$.])(?:(?:const|let|var)\s+)?([\w$]+)\s*=(?!=)\s*(?:\(\s*)?(${src})${PKEY}`, "g"))) if (from(m[2] ?? "")) selfNames.add(m[1] ?? "");
    for (const m of text.matchAll(new RegExp(String.raw`(?:const|let|var)\s*\{([^{}]{0,200})\}\s*=\s*(?:\(\s*)?(${src})(?![\w$])`, "g"))) {
      if (!from(m[2] ?? "")) continue;
      const pk = /(?<![\w$])prototype\s*(?::\s*([\w$]+))?\s*(?:[,}=]|$)/.exec(m[1] ?? "");
      if (pk) selfNames.add(pk[1] ?? "prototype");
    }
  };
  if (protoWritten) bindFrom(CTOR, () => true);
  // The same through a name already bound to a module root's constructor (const M = module.constructor; M.prototype = M; const P = M.prototype): P is the loader.
  if (selfNames.size) {
    const known = new Set(selfNames);
    const writtenNames = new Set<string>();
    for (const m of text.matchAll(new RegExp(String.raw`(?<![\w$.])([\w$]+)${PKEY}${ASSIGN}`, "g"))) writtenNames.add(m[1] ?? "");
    bindFrom(String.raw`(?<![\w$.])[\w$]+`, (n) => known.has(n) && (protoWritten || writtenNames.has(n)));
  }
  // npm puts node_modules/.bin first on PATH for every hook, so a tool name in a spawn is not the system tool when the file can place its own. Held (OUP-331):
  // hole 1: a file write call whose argument holds a string ending a path in .bin, or any write-capable fs call or spawned cp/mv/ln/install beside a child-process call whose command is not an
  //   absolute literal (the path need not be a literal in the call);
  // hole 2: a PATH assignment in any target spelling, an env option key of a child-process call, or PATH= in a command string, beside a child-process word.
  // A write to any other path alone, a read of PATH or .bin, and a spawn alone are not held.
  const childWord = /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\b/.test(blank);
  if (/\b(?:writeFileSync|appendFileSync|copyFileSync|renameSync|symlinkSync|linkSync|createWriteStream|writeFile|appendFile|copyFile|rename|symlink|link)\s*\([^;]{0,200}?["'`][^"'`\n]{0,200}\.bin(?:[\/\\]|["'`])/.test(text)) return true;
  if (childWord && /(?:\.\s*PATH|\[\s*["'`]PATH["'`]\s*\])\s*(?:\)\s*)?(?:\?\?|\|\||&&|\*\*|>>>|<<|>>|[-+*\/%&|^])?=(?!=)|\bObject\s*\.\s*assign\s*\(\s*process\s*\.\s*env\b|\bprocess\s*\.\s*env\s*=(?!=)|[{,]\s*env\s*(?::|[,}])|(?<![\w$])PATH=/.test(text)) return true;
  if (childWord && /child_process/.test(text) && /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync)\s*\(\s*(?!["'`]\/)/.test(text)
    && /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|cp|cpSync|copyFile|copyFileSync|rename|renameSync|link|linkSync|symlink|symlinkSync|createWriteStream)\s*\(|\bopenSync\s*\([^)]{0,200}?["'`](?:[wa]x?|r\+)["'`]|\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*["'`](?:cp|mv|ln|install)["'`]/.test(text)) return true;
  if (selfNames.size && (viaReceiver(selfNames, String.raw`(?:register|_load)\b`, CALL) || handedOff(selfNames, String.raw`(?:register|_load)`))) return true;
  if (named("cluster")) {
    const r = receivers("cluster");
    if (literalNamed("cluster") && (/\b(?:setupPrimary|setupMaster)\s*\(|\bsettings\s*\.\s*exec\b/.test(code) || /\bsettings\s*\[\s*["'`]exec["'`]\s*\]/.test(text))) return true;
    if (viaReceiver(r, String.raw`(?:setupPrimary|setupMaster)\b`, CALL) || viaReceiver(r, String.raw`settings\b`, SET) || viaReceiver(r, String.raw`settings\s*\.\s*exec\b`, "")) return true;
    if (keyedVia(r, "setupPrimary|setupMaster", CALL) || keyedVia(r, "settings", String.raw`(?:=(?!=)|\[\s*["'\`]exec["'\`]\s*\]|\.\s*exec\b)`)) return true;
    if (direct("cluster", String.raw`(?:setupPrimary|setupMaster)\s*\(`) || direct("cluster", String.raw`settings\s*=(?!=)`)) return true;
    // Hand-offs: the settings object or setupPrimary given to a call or held in a value, and a name destructured from the load given to a call.
    if (handedOff(r, String.raw`(?:setupPrimary|setupMaster)`) || withKeys(r, "setupPrimary|setupMaster|settings")) return true;
    for (const m of code.matchAll(/\(\s*([\w$]+)\s*\.\s*settings\s*[,)]/g)) if (r.has(m[1] ?? "") && !readOnly((m.index ?? 0) + 1, code)) return true;
    const parts = new Set<string>();
    for (const m of text.matchAll(/\{([^{}]*)\}\s*=\s*(?:await\s+)?require\s*\(\s*["'`](?:node:)?cluster["'`]/g)) {
      for (const part of (m[1] ?? "").split(",")) {
        const bits = part.split(":").map((x) => x.trim());
        if (bits[0] === "settings") parts.add(bits[1] || "settings");
      }
    }
    if (parts.size && givenAway(parts)) return true;
  }
  if (named("module")) {
    const r = receivers("module");
    if (literalNamed("module") && /\b(?:register|_load)\s*\(/.test(code)) return true;
    if (viaReceiver(r, String.raw`(?:register|_load)\b`, CALL) || keyedVia(r, "register|_load", CALL)) return true;
    if (direct("module", String.raw`(?:register|_load)\b`)) return true;
    if (handedOff(r, String.raw`(?:register|_load)`) || withKeys(r, "register|_load")) return true;
  }
  if (named("test") && /["'`]node:test["'`]/.test(text)) {
    const r = receivers("test");
    if (viaReceiver(r, String.raw`run\b`, CALL) || keyedVia(r, "run", CALL) || direct("test", String.raw`run\b`)) return true;
    for (const m of text.matchAll(/\bimport\s*\{([^{}]*)\}\s*from\s*["'`]node:test["'`]/g)) if (/\brun\b/.test(m[1] ?? "")) return true;
    for (const m of text.matchAll(/\{([^{}]*)\}\s*=\s*(?:await\s+)?require\s*\(\s*["'`]node:test["'`]/g)) if (/\brun\b/.test(m[1] ?? "")) return true;
  }
  return false;
}

// One predicate for JS. A file that fails it widens by the shape of its computed loads.
// A name for the process module is a whole statement: when the next token continues the expression (a member, a call,
// a computed member, a ? or a template), the load is not a plain name and is left in the text.
// The index of the first character at or after "from" that is not whitespace or a comment.
function skipTrivia(whole: string, from: number): number {
  let i = from;
  for (;;) {
    while (i < whole.length && /\s/.test(whole[i]!)) i++;
    if (whole.startsWith("//", i)) {
      while (i < whole.length && !/[\n\r\u2028\u2029]/.test(whole[i]!)) i++;
    } else if (whole.startsWith("/*", i)) {
      const end = whole.indexOf("*/", i + 2);
      i = end < 0 ? whole.length : end + 2;
    } else return i;
  }
}

function stripProcessAliases(text: string, aliases: string[]): string {
  return text.replace(PROCESS_ALIAS, (m, a1, _q, a2, _q4, at: number, whole: string) => {
    const i = skipTrivia(whole, at + m.length);
    if (whole.startsWith("<!--", i) || whole.startsWith("-->", i)) return m;
    if (i < whole.length && ".[(?`".includes(whole[i]!)) return m;
    aliases.push(String(a1 || a2));
    // An import declaration is a statement; a const statement without ; continues as an expression after its ) and is a
    // name. The second scan is safe only because the first scan, on the original text, refuses every ambiguous span.
    return removedText(a1 === undefined || m.trimEnd().endsWith(";"), m.slice(m.trimEnd().length));
  });
}

/** Keywords after which a / starts a regular expression; none of these can be a name. */
const KEYWORD_REGEX = new Set(["return", "typeof", "case", "delete", "void", "throw", "new", "else", "do", "instanceof", "in", "default", "extends"]);
/** Words after which a statement may end at a line break, so a / on the next line can start a regular expression. */
const LINE_END_WORDS = new Set(["break", "continue", "debugger"]);
/** Words that are keywords in some positions and names in others: a / after one is read once, with the span check. */
const KEYWORD_MAYBE = new Set(["yield", "await", "of"]);
// Sticky, so a token is matched in place and the text is never copied.
const TOK_PRIVATE = /#[A-Za-z_$][\w$]*/y;
const TOK_WORD = /(?:[A-Za-z_$][\w$]*|[^\x00-\x7f\s]+)/y;
const TOK_NUMBER = /(?:0[xXbBoO][0-9a-fA-F_]*n?|\d[\d_]*(?:\.(?!\.)\d*)?(?:[eE][+-]?\d+)?n?)/y;
const TOK_PUNCT = /(?:\.\.\.|\+\+|--|\?\.(?!\d))/y;

/** Words a span read as a regular expression must not hold: with the process names they are what the checks look for. */
const DANGER_WORDS = ["require", "eval", "Function", "module", "import", "vm", "Worker", "process", "globalThis", "global", "Reflect", "Proxy", "constructor", "child_process", "dlopen", "exports"];

/**
 * The code of a JavaScript file with string and template text, regular-expression bodies and comments blanked, or
 * undefined when the scan ends inside one of them or cannot tell a regular expression from a division. Whether a / opens a
 * regular expression is decided from the previous token this scan emitted, never from the source text before it: text
 * inside a string, template or regular expression is not a token.
 */
const TEMPLATE_LITERAL = /(?:[^`\\$\n]|\$(?!\{)|\$\{\s*(?:"[^"\\\n]*"|'[^'\\\n]*')\s*\})*`/y;

// A span of the kept text: a string (raw is its text) or text to blank when brackets are matched (a regular expression, template text).
type SpanNote = { raw: string; at: number; len: number; mask?: boolean };
// The char codes JavaScript's \s matches.
function isSpaceCode(c: number): boolean {
  if (c < 128) return c === 32 || (c >= 9 && c <= 13);
  return c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
}
// The code is a word character, $, ) or ].
function isOperandCode(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36 || c === 41 || c === 93;
}
// regexes (when given) takes the source offsets of each regular expression literal the scan reads: its opening and closing slash.
let operandReads = 0;
/** Characters the end-of-span read has gone over so far (a span ending a possible division), for tests. */
export function operandReadCount(): number {
  return operandReads;
}
function codeOnly(text: string, watch: string[] = [], keep = false, strings?: SpanNote[], regexes?: number[]): string | undefined {
  type Tok = { k: "word" | "num" | "str" | "tpl" | "regex" | "punct" | "priv"; t: string };
  let out = "";
  // The last character of `out` that is not white space. Kept as the text grows: reading it back from `out` would flatten the string at every backtick.
  let lastSig = -1; // its char code
  // Text that holds a non-space character; white space alone is appended with `out +=` and leaves lastSig as it is.
  const add = (s: string) => {
    out += s;
    for (let k = s.length - 1; k >= 0; k--) {
      const code = s.charCodeAt(k);
      if (!isSpaceCode(code)) {
        lastSig = code;
        return;
      }
    }
  };
  let t1: Tok | undefined;
  let t2: Tok | undefined;
  let atLineStart = true; // only whitespace or comments since the last line break
  let nlSince = false; // a line break since the last token
  const push = (k: Tok["k"], t: string) => {
    t2 = t1;
    t1 = { k, t };
    atLineStart = false;
    nlSince = false;
  };
  const braces: boolean[] = [];
  let i = 0;
  const n = text.length;
  const names = [...DANGER_WORDS, ...KEYWORD_REGEX, ...KEYWORD_MAYBE, ...watch].map((w) => w.replace(/\$/g, "\\$&"));
  const danger = new RegExp(`['"\`\\\\\\u0080-\\uffff(){}\\[\\]]|(?<![\\w$])(?:${names.join("|")})(?![\\w$])|<!--|-->`);
  const eol = (c: string | undefined) => c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029";
  let opened = false;
  const template = (st: number): boolean => {
    opened = false;
    for (; i < n; i++) {
      const c = text[i]!;
      if (c === "\\") i++;
      else if (c === "`") {
        i++;
        // A closing backtick leaves "" so the tokens on either side of a template never join in the output.
        // A template that opens here and holds no substitution is one plain string, whose escapes are read like a quoted one.
        if (text[st] === "`") strings?.push({ raw: text.slice(st + 1, i - 1), at: out.length, len: i - st });
        else strings?.push({ raw: "", at: out.length, len: i - st, mask: true });
        add(keep ? text.slice(st, i) : '""');
        return true;
      } else if (c === "$" && text[i + 1] === "{") {
        i += 2;
        braces.push(true);
        strings?.push({ raw: "", at: out.length, len: i - st - 2, mask: true });
        add(keep ? text.slice(st, i) : " `${");
        opened = true;
        return true;
      }
    }
    return false;
  };
  const afterTemplate = (st: number): boolean => {
    if (!template(st)) return false;
    if (opened) push("punct", "{");
    else push("tpl", "");
    return true;
  };
  // The end of a regular expression body that starts after the / at "at", or -1.
  const regexEnd = (at: number): number => {
    let cls = false;
    let j = at + 1;
    // The look-ahead reads to the end of the line when no closing slash is found, once per slash: every character it reads is charged.
    try {
      for (; j < n && !eol(text[j]); j++) {
        const d = text[j]!;
        if (d === "\\") j++;
        else if (d === "[") cls = true;
        else if (d === "]") cls = false;
        else if (d === "/" && !cls) return j;
      }
      return -1;
    } finally {
      jsStep(j - at);
    }
  };
  // A span ends in a name or a number. The keyword exclusion is defense in depth: a keyword is also in "danger", so a span
  // ending in one is already refused.
  // Read from the end, once: a pattern anchored only at the end tries every start inside a run of word characters and reads the run to its end
  // each time, which grows with the square of the span. The token is the leftmost one that runs to the end: a name inside the trailing run of
  // name characters, or a number inside the trailing run of number characters.
  const endsInOperand = (span: string): boolean => {
    let e = span.length;
    while (e > 0 && /\s/.test(span[e - 1]!)) e--;
    let a = e;
    while (a > 0 && /[\w$]/.test(span[a - 1]!)) a--;
    let b = e;
    while (b > 0 && /[\w.]/.test(span[b - 1]!)) b--;
    const from = Math.min(a, b);
    operandReads += span.length - from + 1;
    jsStep(span.length - from + 1);
    for (let k = from; k < e; k++) {
      if ((k >= a && /[A-Za-z_$]/.test(span[k]!)) || (k >= b && /\d/.test(span[k]!))) {
        const tok = span.slice(k, e);
        return !KEYWORD_REGEX.has(tok) && !KEYWORD_MAYBE.has(tok);
      }
    }
    return false;
  };
  // What follows a closing / must not be a name, a flag, a number or another / : only the end of an expression.
  const closesCleanly = (at: number): boolean => {
    let q = at;
    while (q < n && /\s/.test(text[q]!)) q++;
    return q >= n || ").;,]}".includes(text[q]!);
  };
  // "regex" or "div" when the previous token settles it, "amb" when a / could be either.
  const slashKind = (): "regex" | "div" | "amb" => {
    if (!t1) return "regex";
    if (t1.k === "punct") {
      if (t1.t === ")" || t1.t === "}" || t1.t === "++" || t1.t === "--") return "amb";
      return t1.t === "]" ? "div" : "regex";
    }
    if (t1.k !== "word") return "div";
    if (t2 && t2.k === "punct" && (t2.t === "." || t2.t === "?.")) return "div";
    // break, continue and debugger end a statement at a line break, so a / on the next line starts a regular expression.
    if (nlSince && (LINE_END_WORDS.has(t1.t) || (t2 && t2.k === "word" && (t2.t === "break" || t2.t === "continue")))) return "amb";
    if (KEYWORD_REGEX.has(t1.t)) return "regex";
    return KEYWORD_MAYBE.has(t1.t) ? "amb" : "div";
  };
  if (text.startsWith("#!")) while (i < n && !eol(text[i])) i++;
  let stepAt = 0;
  while (i < n) {
    // Every character the loop passes, inside a string, template, comment or regular expression too, is charged.
    jsStep(i - stepAt + 1);
    stepAt = i;
    jsStep();
    const c = text[i]!;
    if (/\s/.test(c)) {
      out += c;
      if (eol(c)) {
        atLineStart = true;
        nlSince = true;
      }
      i++;
    } else if (c === "'" || c === '"') {
      const st = i;
      i++;
      // A string the line ends is not read, so a string with a line or paragraph separator in it, or a backslash before a CRLF, makes the file
      // unreadable: processHazardScan treats an unreadable file as a hazard.
      for (; i < n && text[i] !== c && !eol(text[i]); i++) if (text[i] === "\\") i++;
      if (text[i] !== c) return undefined;
      i++;
      strings?.push({ raw: text.slice(st + 1, i - 1), at: out.length, len: i - st });
      add(keep ? text.slice(st, i) : '""');
      push("str", "");
    } else if (c === "`") {
      const st = i;
      i++;
      // A template made only of text and ${"literal"} is a plain string (require(`process`)). A tagged one is a call: not changed.
      TEMPLATE_LITERAL.lastIndex = i;
      const lit = TEMPLATE_LITERAL.exec(text);
      if (lit && !isOperandCode(lastSig)) {
        const value = lit[0].slice(0, -1).replace(/\$\{\s*(?:"([^"]*)"|'([^']*)')\s*\}/g, (_m, a: string | undefined, b: string | undefined) => a ?? b ?? "");
        if (!/["\\\n\r\u2028\u2029]/.test(value)) {
          i += lit[0].length;
          strings?.push({ raw: value, at: out.length, len: value.length + 2 });
          add(keep ? `"${value}"` : '""');
          push("str", "");
          continue;
        }
      }
      if (!afterTemplate(st)) return undefined;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < n && !eol(text[i])) i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const e = text.indexOf("*/", i + 2);
      if (e < 0) return undefined;
      const multi = /[\n\r\u2028\u2029]/.test(text.slice(i, e));
      out += multi ? "\n" : " ";
      if (multi) {
        atLineStart = true;
        nlSince = true;
      }
      i = e + 2;
    } else if (c === "/") {
      const kind = slashKind();
      const end = kind === "div" ? -1 : regexEnd(i);
      if (kind === "regex" && end < 0) return undefined;
      // Both readings must see the same names: the span holds none, and what follows the closing / is not a name,
      // a flag or another / that could start a comment.
      // Read as a division, the closing / must also divide: the span has to end in a name or a number (a bracket in a span is refused above),
      // or the two readings would fall out of step. Read as a regex, what follows must end an expression.
      if (kind === "amb" && end >= 0) {
        const span = text.slice(i + 1, end);
        if (danger.test(span) || !endsInOperand(span) || !closesCleanly(end + 1)) return undefined;
      }
      if (end >= 0) {
        regexes?.push(i, end);
        if (keep) {
          strings?.push({ raw: "", at: out.length, len: end + 1 - i, mask: true });
          add(text.slice(i, end + 1));
        }
        i = end + 1;
        if (!keep) add("/0/"); // a body no identifier can match: a regex literal is never a name
        push("regex", "");
      } else {
        add("/");
        i++;
        push("punct", "/");
      }
    } else {
      if (c === "<" && text.startsWith("<!--", i)) return undefined;
      if (c === "-" && atLineStart && text.startsWith("-->", i)) return undefined;
      if (c === "}") {
        const tpl = braces.pop();
        if (tpl) {
          i++;
          add("}");
          if (!afterTemplate(i)) return undefined;
          continue;
        }
      }
      if (c === "{") braces.push(false);
      let tok: string;
      let m: RegExpExecArray | null;
      const at = (re: RegExp): RegExpExecArray | null => {
        re.lastIndex = i;
        return re.exec(text);
      };
      if ((m = at(TOK_PRIVATE))) {
        tok = m[0];
        push("priv", tok);
      } else if ((m = at(TOK_WORD))) {
        tok = m[0];
        push("word", tok);
      } else if ((m = at(TOK_NUMBER))) {
        // A dot ends a number literal only after plain decimal digits (1. in x); after 0x10, 1e3, 1n or 07 it is a property dot.
        tok = m[0];
        // 0[0-7]+ is a legacy octal literal (the dot after it is a property dot); a leading-zero literal with an 8 or 9 is decimal.
        if (/^0[0-7]+\./.test(tok)) tok = tok.slice(0, tok.indexOf("."));
        push("num", tok);
      } else if ((m = at(TOK_PUNCT))) {
        tok = m[0];
        push("punct", tok);
      } else {
        tok = c;
        push("punct", tok);
      }
      add(tok);
      i += tok.length;
    }
  }
  jsStep(n - stepAt);
  // An open template interpolation or brace at the end is a file Bun rejects: not static, like any unterminated span.
  if (braces.length > 0) return undefined;
  return out;
}

// A backslash or a non-ASCII character in code can spell or hide a name (an escaped identifier, a no-break space), and no
// test below would see it. The file is not static; text inside strings and comments does not count.
function hidesNames(code: string | undefined): boolean {
  return code === undefined || /[^\x00-\x7f\\]|\\/.test(code);
}

// Stands in for text the second scan removed: a plain identifier, so a . after it stays a property dot and the token
// before what follows is a name, never a number or a keyword.
const REMOVED = "__removed_text__";

/**
 * What the second scan sees where text was removed. A removed expression (a require call, a plain load) is a name; a removed
 * statement (an import declaration, an alias statement ending in ;) is a name and a ; so a / after it opens a regular
 * expression as it does after a real statement. Whitespace the match took is put back, and a space always follows, so the
 * placeholder never joins the next word.
 */
function removedText(statement: boolean, spaceAfter = ""): string {
  return `${REMOVED}${statement ? ";" : ""}${spaceAfter || " "}`;
}

// True when the previous non-whitespace character is a dot, however much whitespace lies between.
function dotBefore(text: string, at: number): boolean {
  let j = at;
  while (j > 0 && /\s/.test(text[j - 1]!)) j--;
  return j > 0 && text[j - 1] === ".";
}

const READ_AFTER = new RegExp(`\\s*(?:\\?\\.|\\.)\\s*${PROCESS_READ}`, "y");
// Reads of the global object that cannot reach process or a loader.
const HARMLESS_GLOBAL = /^\s*(?:\?\.|\.)\s*(?:crypto|document|window|location|localStorage|sessionStorage|atob|btoa|isNaN|parseInt|parseFloat|encodeURIComponent|decodeURIComponent|addEventListener|setTimeout|setInterval|setImmediate|clearTimeout|clearInterval|clearImmediate|queueMicrotask|console|URL|URLSearchParams|TextEncoder|TextDecoder|performance|navigator|fetch|structuredClone|Promise|Symbol|JSON|Math|Date|Array|Object|AbortController|AbortSignal|Intl|Event|EventTarget|Blob|File|FormData|Headers|Request|Response|ReadableStream|WritableStream|TransformStream|Map|Set|WeakMap|WeakSet|WeakRef|FinalizationRegistry|BigInt|Number|String|Boolean|RegExp|Buffer|Uint8Array|Int32Array|Float64Array|ArrayBuffer|DataView)\b/;
// Members of process that run no code the file does not show and hand out no loader.
const HARMLESS_MEMBER = /^\s*\.\s*(?:env|report|features|version|versions|argv|exitCode|cwd|nextTick|hrtime|memoryUsage|cpuUsage|uptime|umask|emitWarning|on|once|off|emit|addListener|removeListener|stdout|stderr|stdin|title|pid|ppid|execPath|execArgv|argv0|release|getuid|getgid|geteuid|getegid|getgroups|platform|arch)\b/;
const MEMBER_AFTER = /\s*\.\s*[A-Za-z_$][\w$]*/y;
const SAFE_SUFFIX = /\.\s*(?:length\b|(?:slice|split|includes|startsWith|endsWith|indexOf|toString|toLowerCase|toUpperCase|trim|join|forEach|map|filter|some|every|find|replace)\s*\()/y;
// env is not here: it binds the live environment object to a name the scan does not follow.
const DESTRUCTURE_OK = "(?:platform|arch|versions?|argv|cwd|exit|exitCode)(?![\\w$])";

// True when the expression that starts at "i" (right after an allowlisted read) ends there: the next token is not a member,
// a call, a template or an optional chain. A few string and array methods and a numeric index are read through.
// A write through a read is harmless only for exitCode, title and an environment variable that does not steer the next run.
const STEERING_ENV = { test: (v: string) => STEERING_NAME.test(v) || /^(?:path|env)$/i.test(v) };
function harmlessTarget(target: string | undefined): boolean {
  if (target === undefined) return false;
  if (/^\s*(?:\?\.|\.)\s*(?:exitCode|title)$/.test(target)) return true;
  const env = /^\s*(?:\?\.|\.)\s*env\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)$/.exec(target);
  return env !== null && !STEERING_ENV.test(env[1]!);
}
// True when the expression at "at" starts a statement: after ; { } or the start, or after a line break that ends the previous one
// (an identifier, a literal or a closing bracket, never a keyword such as await, return, export default or else).
function stmtStartAt(code: string, j: number, at: number, prev: string): boolean {
  if (prev === "" || prev === ";" || prev === "{" || prev === "}") return true;
  if (!/[\n\r]/.test(code.slice(j, at)) || !/[\w$)\]"']/.test(prev)) return false;
  const word = /[A-Za-z_$][\w$]*$/.exec(code.slice(Math.max(0, j - 20), j));
  return !(word && STATEMENT_KEYWORDS.has(word[0]));
}
// True when the next token of a dropped statement (an event-handler call that ends a line) cannot continue the expression.
function statementEnds(code: string, at: number): boolean {
  const rest = code.slice(at);
  if (/^[ \t]*(?:;|\}|$)/.test(rest)) return true;
  const nl = /^[ \t]*\r?\n\s*/.exec(rest);
  if (!nl) return false;
  const next = rest[nl[0].length];
  return next === undefined || /[A-Za-z_$}{;"'\d]/.test(next);
}

// The "len" characters that follow position "at" after the white space, and the ones that precede "at" before the white space.
function codeAfter(code: string, at: number, len: number): string {
  let i = at;
  while (i < code.length && /\s/.test(code[i]!)) i++;
  return code.slice(i, i + len);
}
function codeBefore(code: string, at: number, len: number): string {
  let i = at;
  while (i > 0 && /\s/.test(code[i - 1]!)) i--;
  return code.slice(Math.max(0, i - len), i);
}
// The last token before position "at", skipping white space without limit: [token, index where it starts].
function prevTok(code: string, at: number): [string, number] {
  let q = at;
  while (q > 0 && /\s/.test(code[q - 1]!)) q--;
  jsStep(at - q + 1);
  if (q === 0) return ["", 0];
  const word = /[A-Za-z_$][\w$]*$|\d[\w.]*$/.exec(code.slice(Math.max(0, q - 64), q));
  if (word) return [word[0], q - word[0].length];
  const op = /(?:\.\.\.|\+\+|--|=>|\?\.)$/.exec(code.slice(Math.max(0, q - 3), q));
  if (op) return [op[0], q - op[0].length];
  return [code[q - 1]!, q - 1];
}
// One pass over a text gives, for every position, the innermost bracket around it, and each bracket's partner. Kept for the last few
// texts scanned, so the many lookups of one scan never walk the file again.
type BracketIndex = { inner: Int32Array; closer: Int32Array; opener: Int32Array; memo: Map<string, boolean>; mismatch: boolean };
const bracketCache = new Map<string, BracketIndex>();
let bracketLookups = 0;
/** Bracket-index lookups so far (the work a scan spends asking for its text's index), for tests. */
export function bracketLookupCount(): number {
  return bracketLookups;
}
function bracketIndex(code: string): BracketIndex {
  bracketLookups++;
  // Keyed by the text: a lookup hashes the string (the hash stays on the string object) and compares content only on a hash match, so
  // two long texts asked for in turn are not compared against each other. A lookup with a different copy of the same text still
  // reads it whole, so a loop takes the index once and passes it down.
  const hit = bracketCache.get(code);
  if (hit) return hit;
  const inner = new Int32Array(code.length);
  const closer = new Int32Array(code.length).fill(-1);
  const opener = new Int32Array(code.length).fill(-1);
  const stack: number[] = [];
  let mismatch = false;
  for (let i = 0; i < code.length; i++) {
    inner[i] = stack.length > 0 ? stack[stack.length - 1]! : -1;
    const c = code[i]!;
    if (c === "(" || c === "[" || c === "{") stack.push(i);
    else if (c === ")" || c === "]" || c === "}") {
      const o = stack.pop();
      if (o === undefined || code[o] !== (c === ")" ? "(" : c === "]" ? "[" : "{")) mismatch = true;
      if (o !== undefined) {
        closer[o] = i;
        opener[i] = o;
      }
    }
  }
  if (stack.length > 0) mismatch = true;
  const idx: BracketIndex = { inner, closer, opener, memo: new Map(), mismatch };
  bracketCache.set(code, idx);
  if (bracketCache.size > 4) bracketCache.delete(bracketCache.keys().next().value!);
  return idx;
}
const CHAIN_CAP = 64;
// The brackets that enclose a position, innermost first, as [opener, closer] pairs. A chain deeper than the cap ends in the
// pair [-1, length]: callers read it as "unknown" and take the cautious answer.
function bracketChain(code: string, at: number, idx = bracketIndex(code)): Array<[number, number]> {
  if (idx.mismatch) return [[-1, code.length]];
  const chain: Array<[number, number]> = [];
  let o = at >= 0 && at < code.length ? idx.inner[at]! : -1;
  while (o >= 0) {
    if (chain.length >= CHAIN_CAP) {
      chain.push([-1, code.length]);
      break;
    }
    chain.push([o, idx.closer[o]! >= 0 ? idx.closer[o]! : code.length]);
    o = idx.inner[o]!;
  }
  return chain;
}
function enclosingBrackets(code: string, at: number[], idx = bracketIndex(code)): Map<number, Array<[number, number]>> {
  const out = new Map<number, Array<[number, number]>>();
  for (const a of at) out.set(a, bracketChain(code, a, idx));
  return out;
}

// True when a member of process at "at" (its chain ends at "end") is written other than by a plain assignment: a destructuring
// target, a for-in or for-of head, an operand of ++, -- or delete. The target rule then applies to the write.
function writtenOddly(code: string, at: number, end: number, around: Array<[number, number]>, idx = bracketIndex(code)): { chain: string } | undefined {
  let chain = /^(?:\s*(?:\?\.|\.)\s*[A-Za-z_$][\w$]*)*/.exec(code.slice(end))![0];
  let after = end + chain.length;
  // An index after the chain (process.env[k]) names a key the file does not show.
  for (let guard = 0; guard < 4; guard++) {
    let k = after;
    while (k < code.length && /\s/.test(code[k]!)) k++;
    if (code[k] !== "[") break;
    const e = idx.closer[k]! >= 0 ? idx.closer[k]! : code.length;
    if (e >= code.length) return { chain: chain + "[]" };
    chain += "[]";
    after = e + 1;
  }
  // Parentheses around the target ([(process.env.X)] = v, delete (process.env.X)) are transparent.
  let a = at;
  let e = after;
  let arr = around;
  while (arr.length > 0 && code[arr[0]![0]] === "(" && prevTok(code, a)[1] === arr[0]![0] && codeAfter(code, e, 1) === ")" && code.indexOf(")", e) === arr[0]![1]) {
    a = arr[0]![0];
    e = arr[0]![1] + 1;
    arr = arr.slice(1);
  }
  const tail = codeAfter(code, e, 12);
  // ++ and -- before the member are prefix operators unless they end an expression on the same line (i++ then a line break).
  const [t1, t1At] = prevTok(code, a);
  let prefix = false;
  if (t1 === "++" || t1 === "--") {
    const [t0, t0At] = prevTok(code, t1At);
    prefix = !(/^[\w$]+$|^["'\]]$/.test(t0) && !STATEMENT_KEYWORDS.has(t0) && !/[\n\r]/.test(code.slice(t0At + t0.length, t1At)));
  }
  let d = t1;
  let dAt = t1At;
  while (d === "(") [d, dAt] = prevTok(code, dAt);
  if (/^(?:\+\+|--)/.test(tail) || prefix || d === "delete") return { chain };
  if (/^(?:of|in)(?![\w$])/.test(tail) && t1 === "(") {
    const [f1, f1At] = prevTok(code, t1At);
    if (f1 === "for" || (f1 === "await" && prevTok(code, f1At)[0] === "for")) return { chain };
  }
  // The member must be the target itself: an element of the pattern, not an index into another value (a[process.env.X]), a
  // computed key ([process.platform]: x) or a default initializer (x = process.cwd()) of another target.
  const inner = arr[0];
  if (!inner || code[inner[0]] === "(") return undefined;
  const sig = (from: number) => {
    let p = from;
    while (p > 0 && /\s/.test(code[p - 1]!)) p--;
    if (code.slice(0, p).endsWith("...")) {
      p -= 3;
      while (p > 0 && /\s/.test(code[p - 1]!)) p--;
    }
    return p > 0 ? code[p - 1]! : "";
  };
  const wordBefore = (o: number) => {
    let p = o;
    while (p > 0 && /\s/.test(code[p - 1]!)) p--;
    const w = /[A-Za-z_$][\w$]*$/.exec(code.slice(Math.max(0, p - 20), p));
    return w ? w[0] : "";
  };
  // An index follows an expression; a keyword (else, return, ...) before the bracket starts an array instead.
  const afterHeader = (o: number) => {
    let p = o;
    while (p > 0 && /\s/.test(code[p - 1]!)) p--;
    if (code[p - 1] !== ")") return false;
    const open = idx.opener[p - 1]!;
    return open >= 0 && /^(?:if|while|for|switch|with)$/.test(prevTok(code, open)[0]);
  };
  const indexes = (o: number) => /[\w$)\]]/.test(sig(o)) && !STATEMENT_KEYWORDS.has(wordBefore(o)) && !afterHeader(o);
  if (code[inner[0]] === "[" && indexes(inner[0])) return undefined;
  if (code[inner[0]] === "[" && /^:/.test(codeAfter(code, inner[1] + 1, 1))) return undefined;
  if (!/[\[,:{]/.test(sig(a))) return undefined;
  const nextSig = /^\s*(.)(.?)/.exec(code.slice(e));
  if (!nextSig || !(/[,\]}]/.test(nextSig[1]!) || (nextSig[1] === "=" && nextSig[2] !== "=" && nextSig[2] !== ">"))) return undefined;
  for (const [o, c] of arr) {
    if (o < 0) return { chain };
    if (code[o] === "(") continue;
    if (code[o] === "[" ? indexes(o) : sig(o) === "$") continue;
    if (/^(?:=(?![=>])|of(?![\w$])|in(?![\w$]))/.test(codeAfter(code, c + 1, 8))) return { chain };
  }
  return undefined;
}

// A bare process.env (the live object) is harmless only as a read that cannot keep it: a spread into a new object, an operand
// of typeof or in, or a destructuring that takes strings out of it. Bound, returned, passed on (to a spawn, to Object.keys,
// to any function) or held in an object, the live object can be written later through an alias the scan does not follow.
function bareEnvOk(code: string, at: number): boolean {
  let q = at;
  while (q > 0 && /\s/.test(code[q - 1]!)) q--;
  if (code.slice(0, q).endsWith("...")) return true;
  if (/(?:^|[^\w$.])(?:typeof|in)$/.test(code.slice(Math.max(0, q - 7), q))) return true;
  // const { PATH: p } = process.env copies strings out of it.
  return /(?<![\w$.])(?:const|let|var)\s*\{[^{}]*\}\s*=$/.test(code.slice(Math.max(0, q - 300), q));
}

function readEnds(code: string, start: number, lenient = false, target?: string): boolean {
  let i = start;
  let indexed = false;
  for (let guard = 0; guard < 64; guard++) {
    while (i < code.length && /\s/.test(code[i]!)) i++;
    const c = code[i];
    if (c === undefined) return true;
    if (c === "." && lenient) {
      // Widening only: a plain member or call chain is fine unless it reaches a constructor.
      const m = /^\.\s*([A-Za-z_$][\w$]*)/.exec(code.slice(i, i + 80));
      if (!m || m[1] === "constructor" || m[1] === "__proto__") return false;
      i += m[0].length;
      while (i < code.length && /\s/.test(code[i]!)) i++;
      if (code[i] === "(") {
        const args = argsOf(code, i);
        if (args === undefined) return false;
        i += args.length + 2;
      }
      continue;
    }
    if (c === "?" && code[i + 1] === "." && lenient && code[i + 2] === "(") {
      const args = argsOf(code, i + 2);
      if (args === undefined) return false;
      i += args.length + 4;
      continue;
    }
    if (c === "?" && code[i + 1] === "." && lenient && /[A-Za-z_$]/.test(code[i + 2] ?? "")) {
      i += 2;
      const m = /^[A-Za-z_$][\w$]*/.exec(code.slice(i, i + 80));
      if (!m || m[0] === "constructor" || m[0] === "__proto__") return false;
      i += m[0].length;
      continue;
    }
    if (c === ".") {
      // Pure string and array methods with no arguments or literal arguments only: a callback or any other argument can
      // hand the value to code that is not read here.
      const m = /^\.\s*(?:length\b|(?:toString|toLowerCase|toUpperCase|trim|split|slice|indexOf|startsWith|endsWith|includes|join)\s*\()/.exec(code.slice(i, i + 40));
      if (!m) return false;
      i += m[0].length;
      if (m[0].endsWith("(")) {
        const args = argsOf(code, i - 1);
        if (args === undefined || !/^\s*(?:(?:""|-?\d+)\s*(?:,\s*(?:""|-?\d+)\s*)*)?$/.test(args)) return false;
        i += args.length + 1;
      }
      continue;
    }
    if (c === "[") {
      // One index by a number or a plain name (process.argv[i]); a second index or a key built from strings is not read through.
      const m = /^\[\s*[\w$\s+\-*]+\]/.exec(code.slice(i, i + 40));
      if (!m || indexed) return false;
      indexed = true;
      i += m[0].length;
      continue;
    }
    // An assignment through a read, plain or compound (process.env.X = ..., process.env.X += ...): the target decides, not the right side.
    if (/^(?:\|\||&&|\?\?|\*\*|>>>|<<|>>|[-+*\/%&|^])=(?!=)/.test(code.slice(i, i + 4)) || (c === "=" && code[i + 1] !== "=" && code[i + 1] !== ">")) {
      return !indexed && harmlessTarget(target);
    }
    if (c === "(" || c === "`") return false;
    if (c === "?" && code[i + 1] === "." && !/[0-9]/.test(code[i + 2] ?? "")) return false;
    return true;
  }
  return false;
}

// Decides on the identifier, never on text near it. "code" has no strings or comments. True when any name in "names" (the
// process object, or a name for the process module) is used as anything but a complete allowlisted read: an alias, a
// computed member, a spread, a template or call argument, a returned or assigned value, a read followed by a chained
// call, or the bare global object. A property named like the name (x.process()), an object key (process: 1) and a method
// definition are not the object. A parameter or variable of that name is not told apart from the global: it counts.
function processValueUse(code: string, names: string[], lenient = false, strict = false): boolean {
  const alt = names.map((n) => n.replace(/\$/g, "\\$")).join("|");
  const L = "(?<![\\w$])(?<![^\\x00-\\x7f\\s])";
  const R = "(?![\\w$])(?![^\\x00-\\x7f\\s])";
  // The scan writes a template as a lone backtick and ${; argsOf would read the backtick as an open quote.
  let rest = code.replace(/`/g, " ");
  // A parameter list that only declares plain names binds them: the declaration is not a use (a use of it in the body still is).
  const id = "[A-Za-z_$][\\w$]*";
  const params = `\\(\\s*${id}(?:\\s*,\\s*${id})*\\s*\\)`;
  const declared = (list: string) => list.replace(new RegExp(`${L}(?:${alt})${R}`, "g"), "_");
  rest = rest.replace(new RegExp(`(?<![\\w$])(?<![^\\x00-\\x7f\\s])function(?![\\w$])\\s*\\*?\\s*(?:[A-Za-z_$][\\w$]*)?\\s*(${params})`, "g"), (m, p: string, at: number, whole: string) => {
    // A property (api. function(...)), an object key or a class field named function is not a declaration.
    let j = at;
    while (j > 0 && /\s/.test(whole[j - 1]!)) j--;
    if (whole[j - 1] === ".") return m;
    if (/^function\s*[:=,}]/.test(m)) return m;
    return m.slice(0, m.length - p.length) + declared(p);
  });
  rest = rest.replace(new RegExp(`(${params})(?=\\s*=>)`, "g"), (p: string) => declared(p));
  rest = rest.replace(/(?<![\w$.])(?<![^\x00-\x7f\s])(?:globalThis|global)\s*(?:\?\.|\.)\s*process(?![\w$])(?![^\x00-\x7f\s])/g, "process");
  // process taken out of the global object by a pattern or a spread.
  if (/\{[^{}]*(?<![\w$.])process(?![\w$])[^{}]*\}\s*=\s*(?:globalThis|global)(?![\w$])/.test(rest)) return true;
  // Destructuring of allowlisted members only.
  const member = DESTRUCTURE_OK;
  rest = rest.replace(
    new RegExp(`\\b(?:const|let|var)\\s*\\{\\s*${member}(?:\\s*,\\s*${member})*\\s*,?\\s*\\}\\s*=\\s*(?:${alt})${R}(?!\\s*[.\\[(?\`])`, "g"),
    " ",
  );
  const re = new RegExp(`${L}(?:${alt})${R}`, "g");
  // Object.assign(process.env, ...) and its relatives write through a bare argument.
  if (new RegExp(`(?<![\\w$.])(?:Object|Reflect)\\s*\\.\\s*(?:assign|defineProperty|defineProperties|set|deleteProperty|setPrototypeOf)\\s*\\(\\s*(?:${alt})${R}`).test(rest)) return true;
  const restIdx = bracketIndex(rest);
  const around = enclosingBrackets(
    rest,
    [...rest.matchAll(re)].map((x) => x.index ?? 0),
    restIdx,
  );
  for (const m of rest.matchAll(re)) {
    const at = m.index ?? 0;
    const end = at + m[0].length;
    {
      let q = at;
      while (q > 0 && /\s/.test(rest[q - 1]!)) q--;
      if (rest[q - 1] !== "." || rest.slice(0, q).endsWith("...")) {
        const w = writtenOddly(rest, at, end, around.get(at) ?? [], restIdx);
        if (w && !harmlessTarget(w.chain)) return true;
      }
    }
    let j = at;
    while (j > 0 && /\s/.test(rest[j - 1]!)) j--;
    const prev = j > 0 ? rest[j - 1]! : "";
    if (prev === "." && !rest.slice(0, j).endsWith("...")) continue;
    READ_AFTER.lastIndex = end;
    const read = READ_AFTER.exec(rest);
    if (read) {
      let after = end + read[0].length;
      if (read[0].endsWith("(") && !/\(\s*\)$/.test(read[0])) {
        const args = argsOf(rest, after - 1);
        if (args === undefined) return true;
        after += args.length + 1;
      }
      if (readEnds(rest, after, false, read[0])) continue;
      return true;
    }
    if (/(?:^|[^\w$.])(?:typeof|in)$/.test(rest.slice(Math.max(0, j - 7), j)) && readEnds(rest, end)) continue;
    // process.on("exit", cb) as a statement with a literal event name: the value is dropped and the callback is code of this file.
    {
      MEMBER_AFTER.lastIndex = end;
      const ev = MEMBER_AFTER.exec(rest);
      if (ev && /^\s*\.\s*(?:on|once|off|addListener|removeListener)$/.test(ev[0]) && stmtStartAt(rest, j, at, prev)) {
        let p2 = end + ev[0].length;
        while (p2 < rest.length && /\s/.test(rest[p2]!)) p2++;
        const args = rest[p2] === "(" ? argsOf(rest, p2) : undefined;
        if (args !== undefined && args.trimStart().startsWith('""') && statementEnds(rest, p2 + args.length + 2)) continue;
      }
    }
    if (lenient) {
      // Any other plain member (nextTick, on, hrtime) is not static, but it does not reach a loader unless a chain follows it.
      MEMBER_AFTER.lastIndex = end;
      const mem = MEMBER_AFTER.exec(rest);
      if (mem) {
        if (!HARMLESS_MEMBER.test(mem[0])) return true;
        let after = end + mem[0].length;
        // process.env[name] reads one value from the environment.
        if (/^\s*\.\s*env$/.test(mem[0])) {
          let k = after;
          while (k < rest.length && /\s/.test(rest[k]!)) k++;
          if (rest[k] === "[") {
            let depth = 0;
            let e2 = k;
            for (; e2 < rest.length; e2++) {
              if (rest[e2] === "[") depth++;
              else if (rest[e2] === "]" && --depth === 0) break;
            }
            if (e2 < rest.length) after = e2 + 1;
          }
        }
        // A bare process.env that is bound, returned or passed on can be written later (const e = process.env; e.PATH = x).
        if (/^\s*\.\s*env$/.test(mem[0]) && after === end + mem[0].length) {
          let k = after;
          while (k < rest.length && /\s/.test(rest[k]!)) k++;
          if (rest[k] !== "." && !(rest[k] === "?" && rest[k + 1] === ".") && !bareEnvOk(rest, at)) return true;
        }
        let j2 = after;
        while (j2 < rest.length && /\s/.test(rest[j2]!)) j2++;
        if (rest[j2] === "(") {
          const args = argsOf(rest, j2);
          if (args === undefined) return true;
          after = j2 + args.length + 2;
        }
        // on, once, off, addListener and removeListener return the object: only as a statement whose value is dropped (emit returns a boolean).
        if (/^\s*\.\s*(?:on|once|off|addListener|removeListener)\b/.test(mem[0])) {
          const stmtStart = stmtStartAt(rest, j, at, prev);
          if (!stmtStart || !statementEnds(rest, after)) return true;
        }
        // process.env[k] = v writes a key the file does not show.
        const computedEnv = /^\s*\.\s*env$/.test(mem[0]) && after > end + mem[0].length;
        if (readEnds(rest, after, true, computedEnv ? undefined : mem[0])) continue;
        return true;
      }
    }
    const tail = rest.slice(end, end + 200);
    if ((prev === "{" || prev === ",") && /^\s*:/.test(tail)) continue;
    // A label (process: for (...)), break/continue process, a class field (process = 1;) and an assignment to the name do not read it.
    if ((prev === "{" || prev === "}" || prev === ";" || prev === "") && /^\s*(?::|=(?!=))/.test(tail)) continue;
    if (/(?:^|[^\w$.])(?:break|continue)$/.test(rest.slice(Math.max(0, j - 9), j))) continue;
    if ((prev === "{" || prev === "}" || prev === "," || prev === ";" || prev === "") && /^\s*\([^()]*\)\s*\{/.test(tail)) continue;
    return true;
  }
  // The global object handed on (bound, passed, returned, put in an array, a default value, new f(globalThis)) can be read for
  // process later. Only a member read of it (globalThis.name) and typeof / in are not a hand-over. At the top level of a
  // CommonJS file this is the exports object, so a bare top-level this counts the same.
  for (const m of rest.matchAll(/(?<![\w$])(?<![^\x00-\x7f\s])(?:globalThis|global)(?![\w$])(?![^\x00-\x7f\s])/g)) {
    const at = m.index ?? 0;
    // An object key (global: true) is a name, not the global object.
    const nextText = rest.slice(at + m[0].length, at + m[0].length + 8);
    let pj = at;
    while (pj > 0 && /\s/.test(rest[pj - 1]!)) pj--;
    const before = pj === 0 ? "" : rest[pj - 1]!;
    if (m[0] !== "this" && /^\s*:/.test(nextText) && (before === "" || /[{,;}]/.test(before))) continue;
    if (m[0] !== "this" && /(?:^|[^\w$.])(?:break|continue)\s*$/.test(rest.slice(Math.max(0, at - 12), at))) continue;
    // A class field (global = 1) is a name too.
    if (m[0] !== "this" && /^\s*=(?!=)/.test(nextText) && (before === "" || /[{;}]/.test(before))) continue;
    let j = at;
    while (j > 0 && /\s/.test(rest[j - 1]!)) j--;
    if (rest[j - 1] === "." && !rest.slice(0, j).endsWith("...")) continue;
    if (/(?:^|[^\w$.])(?:typeof|in|instanceof)$/.test(rest.slice(Math.max(0, j - 11), j))) {
      if (readEnds(rest, at + m[0].length)) continue;
      // typeof globalThis.name is one property read whose value is a string: no hand-over, whatever the name.
      const prop = /^\s*(?:\?\.|\.)\s*[A-Za-z_$][\w$]*/.exec(rest.slice(at + m[0].length, at + m[0].length + 80));
      if (m[0] !== "this" && /(?:^|[^\w$.])typeof$/.test(rest.slice(Math.max(0, j - 11), j)) && prop && readEnds(rest, at + m[0].length + prop[0].length)) continue;
    }
    if (m[0] !== "this" && HARMLESS_GLOBAL.test(rest.slice(at + m[0].length, at + m[0].length + 40))) continue;
    return true;
  }
  return thisOrArgumentsLeaks(rest, strict);
}

type BraceKind = "fn" | "arrow" | "class" | "object" | "block";

// The index just after the last non-space character before `end`.
function skipSpaceBack(code: string, end: number): number {
  let i = end;
  while (i > 0 && /\s/.test(code[i - 1]!)) i--;
  return i;
}

// A character of an identifier: ID_Continue, $, the joiners, and the halves of a surrogate pair (an astral name stays whole).
// Whitespace and line terminators (no-break space, U+FEFF, U+2028 and the like) are not ID_Continue, so they end a word.
function identChar(c: string): boolean {
  return /[\p{ID_Continue}$\u200c\u200d\ud800-\udfff]/u.test(c);
}

// The identifier that ends at `end` (no window: the whole identifier). A backslash never reaches here: the hazard check refuses
// a file with one first, so a \u escape in a name is not read.
function identBack(code: string, end: number): { word: string; start: number } {
  let i = end;
  while (i > 0 && identChar(code[i - 1]!)) i--;
  return { word: code.slice(i, end), start: i };
}

// The word function at `start` is the keyword and not a property name (o.function, o. function, o?.function).
function notProperty(code: string, start: number): boolean {
  const r = skipSpaceBack(code, start);
  return code[r - 1] !== "." || code.slice(r - 3, r) === "...";
}

// A ( at index k opens the parameter list of a function head: function (a), function f(a), function* f(a), async function f(a).
// The scan runs over the whole text: a long name or long gaps never cut the keyword off.
function isFunctionHead(code: string, k: number): boolean {
  let p = skipSpaceBack(code, k);
  let id = identBack(code, p);
  if (id.word === "") {
    if (code[p - 1] !== "*") return false;
    p = skipSpaceBack(code, p - 1);
    id = identBack(code, p);
    return id.word === "function" && notProperty(code, id.start);
  }
  if (id.word === "function") return notProperty(code, id.start);
  let q = skipSpaceBack(code, id.start);
  if (code[q - 1] === "*") q = skipSpaceBack(code, q - 1);
  const kw = identBack(code, q);
  return kw.word === "function" && notProperty(code, kw.start);
}

// How far back from the ] of a computed method name its [ is looked for.
const METHOD_KEY_REACH = 256;

// A method or accessor at member position of an object literal or class body: name(...) {, get name(...) {, async *name(...) {,
// [key](...) {. A call statement (f(1)) inside a block is not a member.
function isMethodHead(code: string, k: number, outer: BraceKind | undefined): boolean {
  if (outer === "class") return true;
  if (outer !== "object") return false;
  let p = skipSpaceBack(code, k);
  if (code[p - 1] === "]") {
    let depth = 0;
    let i = p - 1;
    // A bounded walk back to the opening [: a longer key is not read as a method head (a hold, never a miss), so nested keys
    // never rescan one another.
    for (; i >= 0 && p - i <= METHOD_KEY_REACH; i--) {
      if (code[i] === "]") depth++;
      else if (code[i] === "[" && --depth === 0) break;
    }
    if (i < 0 || p - i > METHOD_KEY_REACH) return false;
    p = skipSpaceBack(code, i);
  } else if (/["'`]/.test(code[p - 1] ?? "")) {
    // A quoted name ("m"(a) {): the text has its strings blanked, so the literal is its two quotes.
    const open = code.lastIndexOf(code[p - 1]!, p - 2);
    if (open < 0) return false;
    p = skipSpaceBack(code, open);
  } else {
    const id = identBack(code, p);
    if (id.word === "") return false;
    p = skipSpaceBack(code, id.start);
  }
  for (;;) {
    if (code[p - 1] === "*") {
      p = skipSpaceBack(code, p - 1);
      continue;
    }
    const m = identBack(code, p);
    if (/^(?:get|set|async|static)$/.test(m.word)) {
      p = skipSpaceBack(code, m.start);
      continue;
    }
    break;
  }
  return code[p - 1] === "{" || code[p - 1] === ",";
}

// A { at index `at` (j: the end of the text before it) opens a class body when a real class keyword stands in the same statement
// before it. The keyword is a whole word, not a member name (o.class, o. class, o?.class, o.#class), a key (class: ...) or a
// method or call (class(...)). The word is found in a bounded stretch back to the last brace or semicolon, and judged against
// the whole text, so a cut never splits a longer name into the keyword.
function opensClassBody(code: string, j: number): boolean {
  let lo = j - 1;
  while (lo >= 0 && j - lo <= 200 && code[lo] !== "{" && code[lo] !== "}" && code[lo] !== ";") lo--;
  const from = Math.max(0, lo + 1);
  // Search the stretch only (never the rest of the file: that makes every brace scan the whole text).
  const stretch = code.slice(from, j);
  for (let at = stretch.indexOf("class"); at >= 0; at = stretch.indexOf("class", at + 1)) {
    const i = from + at;
    if ((i > 0 && identChar(code[i - 1]!)) || identChar(code[i + 5] ?? " ")) continue;
    const r = skipSpaceBack(code, i);
    if (code[r - 1] === "#" || (code[r - 1] === "." && code.slice(r - 3, r) !== "...")) continue;
    let k = i + 5;
    while (k < code.length && /\s/.test(code[k]!)) k++;
    if (/[:(=,)]/.test(code[k] ?? "")) continue;
    return true;
  }
  return false;
}

// For each ) the index of the ( it closes (-1 when none), by one pass with a stack: the same match a walk back from the ) with a
// depth count finds, without rescanning nested groups at every brace.
function parenPairs(code: string): Int32Array {
  const open = new Int32Array(code.length).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < code.length; i++) {
    const c = code.charCodeAt(i);
    if (c === 40) stack.push(i);
    else if (c === 41 && stack.length > 0) open[i] = stack.pop()!;
  }
  return open;
}

// Where a { opens: a function body ("fn"), an arrow body, a class body, an object literal or a plain block. `outer` is the kind
// of the brace around it.
function braceKind(code: string, at: number, outer: BraceKind | undefined, openOf: (close: number) => number): BraceKind {
  const j = skipSpaceBack(code, at);
  if (code.slice(Math.max(0, j - 2), j) === "=>") return "arrow";
  // The word class opens a class body, not an object key (class: function () {}) or a member (x.class, x. class, x?.#class).
  if (opensClassBody(code, j)) return "class";
  if (code[j - 1] === ")") {
    const k = openOf(j - 1);
    const word = identBack(code, skipSpaceBack(code, Math.max(0, k))).word;
    if (/^(?:if|for|while|switch|catch|with)$/.test(word)) return "block";
    // A { on the next line after a ) that is not a function head or a member of an object or class is a block after a finished
    // statement, by automatic semicolon insertion: (1)\n{ ... }, void (0)\n{ ... }, f(1)\n{ ... }.
    if (/[\r\n\u2028\u2029]/.test(code.slice(j, at)) && !isFunctionHead(code, k) && !isMethodHead(code, k, outer)) return "block";
    return "fn";
  }
  // An object literal follows an operator, an opening bracket or a comma (across line ends), or a keyword that takes a value on
  // the same line (return, yield and the like end a statement at a line end; await, yield and of are plain names in sloppy
  // code).
  const prev = code[j - 1] ?? "";
  if (code.slice(j - 3, j) === "...") return "object";
  if (/[=,(\[?|&!*%<>^~]/.test(prev) || ((prev === "+" || prev === "-") && code[j - 2] !== prev)) return "object";
  const w = identBack(code, j).word;
  if (w !== "" && !/[\r\n\u2028\u2029]/.test(code.slice(j, at)) && /^(?:return|yield|await|throw|typeof|void|new|in|of|delete|instanceof|default)$/.test(w)) return "object";
  // The value of a key (a: {) in an object literal, or the alternate of a ternary (c ? a : {).
  if (prev === ":" && (outer === "object" || closesTernary(code, j - 1))) return "object";
  return "block";
}

// How far back from a : the scan looks for its ? (an alternate object farther than this holds as a block: a hold, never a miss).
const TERNARY_REACH = 256;

// The : at index c closes a ? of a conditional expression in the same statement (scanned back a bounded way; no answer is false).
function closesTernary(code: string, c: number): boolean {
  // A bounded stretch, and no ? in it ends the scan at native speed: the cost per : never depends on the size of the file.
  const from = Math.max(0, c - TERNARY_REACH);
  if (!code.slice(from, c).includes("?")) return false;
  let pending = 0;
  let depth = 0;
  for (let i = c - 1; i >= from; i--) {
    const ch = code[i]!;
    if (ch === ")" || ch === "]" || ch === "}") depth++;
    else if (ch === "(" || ch === "[" || ch === "{") {
      if (--depth < 0) return false;
    } else if (ch === ";" && depth === 0) return false;
    else if (depth === 0 && ch === ":") pending++;
    else if (depth === 0 && ch === "?" && code[i + 1] !== "." && code[i + 1] !== "?" && code[i - 1] !== "?") {
      if (pending === 0) return true;
      pending--;
    }
  }
  return false;
}

// A this in sloppy code is the global object inside a plain function call, and this at the top of a CommonJS file or
// arguments there are the module wrapper's (exports, require, module). So this that is handed on or read through a
// computed or process-like member, and arguments outside a function of its own, are not provably harmless. this.name and
// this.method() stay. Strict code (a class body, "use strict", import/export) has no global this.
function thisOrArgumentsLeaks(code: string, strictFile: boolean): boolean {
  const stack: BraceKind[] = [];
  // The pairing of parens is built the first time a { follows a ), once per scan.
  let pairs: Int32Array | undefined;
  const openOf = (close: number): number => (pairs ??= parenPairs(code))[close]!;
  for (const m of code.matchAll(/[{}]|(?<![\w$])(?:this|arguments)(?![\w$])/g)) {
    const at = m.index ?? 0;
    if (m[0] === "{") {
      stack.push(braceKind(code, at, stack[stack.length - 1], openOf));
      continue;
    }
    if (m[0] === "}") {
      stack.pop();
      continue;
    }
    // A member named this or arguments (x.this) is a name; the dots of a spread (...this) are not a member access.
    let pj = at;
    while (pj > 0 && /\s/.test(code[pj - 1]!)) pj--;
    if (code[pj - 1] === "." && !code.slice(0, pj).endsWith("...")) continue;
    const after = code.slice(at + m[0].length, at + m[0].length + 60);
    if (m[0] === "arguments") {
      if (/^\s*\.\s*length\b/.test(after)) continue;
      let own = false;
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i] === "fn") {
          own = true;
          break;
        }
      }
      if (own) continue;
      return true;
    }
    // Inside a class body, or inside a function of a strict file, a plain call has no global this. The top level of a file
    // (and an arrow there) is still the exports object or the module's this, so it counts in strict files too.
    if (stack.includes("class") || (strictFile && stack.includes("fn"))) continue;
    // (this && this.__x) is a test: its value is the right side. A comparison does not hand it on either.
    if (/^\s*(?:&&|[!=]==?)/.test(after)) continue;
    let j = at;
    while (j > 0 && /\s/.test(code[j - 1]!)) j--;
    // typeof / in / instanceof is not a hand-over only when the operand ends there (typeof this[k][g](...) is a call).
    if (/(?:^|[^\w$.])(?:typeof|in|instanceof)$/.test(code.slice(Math.max(0, j - 11), j)) && readEnds(code, at + m[0].length)) continue;
    const member = /^\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)/.exec(after);
    if (member && !/^(?:process|globalThis|global|constructor|__proto__|execve|loadEnvFile|dlopen|reallyExit|_debugProcess)$/.test(member[1]!)) continue;
    return true;
  }
  return false;
}

// Words after which a [ opens an array literal, not a member access. `of` is the for-of keyword only after a binding on the
// same line (`for (const x of [a])`); `of`, `yield` and `await` are also plain variable names in sloppy code (`of[k]`).
const BEFORE_ARRAY = /(?:^|[^\w$.])(?:return|typeof|case|in|new|delete|void|throw|else|do|instanceof|export|default)$/;
// `of` before a [ ends a for-of head (for (const x of [a]) ...) only inside such a head on the same line; elsewhere it is a name.
const FOR_OF_HEAD = /(?<![\w$.])for\s*(?:await\s*)?\(\s*(?:(?:const|let|var)(?![\w$]))?[^;()]*(?:[\w$]\s+|[\]}]\s*)of$/;

// The value that starts at "at" ends there: ; , or ), or a line feed after which the next token does not continue it (no ASI
// joins `let i = 0` to a `|| k` on the next line). Nothing else ends it, so no value is read as ended that main did not.
function valueEnds(code: string, at: number): boolean {
  let k = at;
  while (k < code.length && (code[k] === " " || code[k] === "\t")) k++;
  jsStep(k - at + 1);
  if (k < code.length && /[;,)]/.test(code[k]!)) return true;
  if (code[k] === "\r" && code[k + 1] === "\n") k++;
  if (code[k] !== "\n") return false;
  const nl = k;
  while (k < code.length && /\s/.test(code[k]!)) k++;
  jsStep(k - nl);
  return k >= code.length || !CONTINUES.test(code.slice(k, k + 12));
}
const NUMBER_AT = /\s*-?\d[\d._]*/y;
// A number literal that is not negative: the only step += and -= may take (i += -1 is not one).
const STEP_AT = /\s*\d[\d._]*/y;
// A symbol value: Symbol(), Symbol(""), Symbol(1), Symbol.for(""), Symbol.<name>. Only read when the global Symbol is trusted.
const SYMBOL_AT = /\s*Symbol\s*(?:\(\s*(?:""|\d+)?\s*\)|\.\s*for\s*\(\s*""\s*\)|\.\s*[A-Za-z_$][\w$]*(?![\w$]|\s*[(\[.]))/y;
const looseReadings = new WeakMap<Map<string, boolean>, Map<string, NameReading>>();
// Another name, give or take a number literal, that holds a number (read loosely, see numericName) where the value stands.
const NAME_VALUE_AT = /\s*([A-Za-z_$][\w$]*)(?:\s*[-+]\s*\d[\d._]*)?/y;
function nameValueAt(code: string, at: number, trust: Map<string, boolean>, reading: ReadonlySet<string>): boolean {
  NAME_VALUE_AT.lastIndex = at;
  const m = NAME_VALUE_AT.exec(code);
  if (m === null || !valueEnds(code, NAME_VALUE_AT.lastIndex)) return false;
  const id = m[1]!;
  if (/^(?:this|arguments|undefined|NaN|Infinity|new|typeof|void|await|yield|function|class|true|false|null)$/.test(id)) return false;
  if (reading.has(id)) return true;
  if (reading.size >= 4) return false;
  // The same name read under the same names in progress gives the same answer: read it once (a name many counters start from).
  const memo = `loose:${id}|${[...reading].sort().join(",")}`;
  let r = looseReadings.get(trust)?.get(memo);
  if (r === undefined) {
    r = numericName(code, id, trust, true, reading);
    let m = looseReadings.get(trust);
    if (m === undefined) looseReadings.set(trust, (m = new Map()));
    m.set(memo, r);
  }
  return r !== false && !r.covers(at);
}
// x.length, give or take a number literal: a number when x.length is (lengthNumber).
const LENGTH_VALUE_AT = /\s*([A-Za-z_$][\w$]*)\s*\.\s*length(?:\s*[-+]\s*\d[\d._]*)?/y;
function lengthValueAt(code: string, at: number, trust: Map<string, boolean>): boolean {
  LENGTH_VALUE_AT.lastIndex = at;
  const m = LENGTH_VALUE_AT.exec(code);
  return m !== null && valueEnds(code, LENGTH_VALUE_AT.lastIndex) && lengthNumber(code, m[1]!, trust);
}
function valueAt(code: string, at: number, re: RegExp): boolean {
  re.lastIndex = at;
  return re.exec(code) !== null && valueEnds(code, re.lastIndex);
}

// The identifiers of one text by name, with where each use starts: built once per text and charged, so a per-name read walks only
// its own uses instead of the whole file.
let identText: string | undefined;
let identUses: Map<string, number[]> | undefined;
function usesOf(code: string, n: string): number[] {
  if (identText !== code || identUses === undefined) {
    jsStep(code.length);
    const uses = new Map<string, number[]>();
    for (const m of code.matchAll(/(?<![\w$])[A-Za-z_$][\w$]*/g)) {
      let a = uses.get(m[0]);
      if (a === undefined) uses.set(m[0], (a = []));
      a.push(m.index);
    }
    identUses = uses;
    identText = code;
  }
  return identUses!.get(n) ?? [];
}

// The name at [p, q) is a plain parameter of a function (a name alone between commas in the list right before { or =>, or the
// one parameter of i => ...): the span of that function's body, where the parameter shadows any outer name. Undefined otherwise
// (destructured and default parameters are bindings the caller drops on).
function parameterBody(code: string, p: number, q: number): [number, number] | undefined {
  let b = p;
  while (b > 0 && /\s/.test(code[b - 1]!)) b--;
  if (code.startsWith("...", b - 3) && code[b - 4] !== ".") {
    // A rest parameter (...r): the same as a plain one, read from before the dots.
    b -= 3;
    while (b > 0 && /\s/.test(code[b - 1]!)) b--;
  }
  let a = q;
  while (a < code.length && /\s/.test(code[a]!)) a++;
  jsStep(p - b + a - q + 1);
  let arrow: number;
  if (code.startsWith("=>", a) && !/[\w$.)\]]/.test(code[b - 1] ?? "")) arrow = a; // i => ...
  else {
    if (!/[(,]/.test(code[b - 1] ?? "") || !/[,)]/.test(code[a] ?? "")) return undefined;
    const close = closerAfter(code, a);
    if (close < 0 || code[close] !== ")") return undefined;
    const open = openerBefore(code, b);
    if (open < 0 || code[open] !== "(") return undefined;
    const head = wordBefore(code, open);
    if (/^(?:if|while|for|switch|with)$/.test(head)) return undefined;
    let e = close + 1;
    while (e < code.length && /\s/.test(code[e]!)) e++;
    jsStep(e - close);
    if (head === "catch") return code[e] === "{" && /^\s*[A-Za-z_$][\w$]*\s*$/.test(code.slice(open + 1, close)) ? [e, blockEnd(code, e)] : undefined; // catch (e) { ... }
    // Not clearly a function (a call before a block, an odd method head): skip this use and shadow nothing. The name then reads
    // as main reads it (mainNumeric), never as a drop.
    if (code[e] === "{") return functionHead(code, open) ? [e, blockEnd(code, e)] : [e, e];
    if (!code.startsWith("=>", e)) return undefined;
    arrow = e;
  }
  let e = arrow + 2;
  while (e < code.length && /\s/.test(code[e]!)) e++;
  jsStep(e - arrow);
  if (code[e] === "{") return [e, blockEnd(code, e)];
  // An expression body ends at the first , ; : line end or unmatched closer at its own depth. Ending early only reads more uses.
  let d = 0;
  for (let k = e; k < code.length; k++) {
    if ((k & 255) === 0) jsStep(256);
    const c = code[k]!;
    if (c === "(" || c === "[" || c === "{") d++;
    else if (c === ")" || c === "]" || c === "}") {
      if (d === 0) return [arrow, k];
      d--;
    } else if (d === 0 && (c === "," || c === ";" || c === ":" || LINE_END.test(c))) return [arrow, k];
  }
  return [arrow, code.length];
}
// Where the braceless statement at "at" ends (a for / for-of / for-in body): at a ; or a line end that ASI makes one, past the headers
// of an if / while / for / with (and the else of an if) that lead into the real statement, not the file's end.
function bracelessEnd(code: string, at: number, level = 0): number {
  let e = at;
  let ifs = 0;
  for (let guard = 0; guard < 4096; guard++) {
    // The headers that lead into the statement: a label, if (...), while (...), for (...), with (...), else.
    let end = -1;
    for (let hdr = 0; hdr < 64; hdr++) {
      const e0 = e;
      while (e < code.length && /\s/.test(code[e]!)) e++;
      jsStep(e - e0 + 1);
      const label = /^[A-Za-z_$][\w$]*\s*:(?!:)/.exec(code.slice(e, e + 64));
      if (label) {
        e += label[0].length;
        continue;
      }
      const w = /^(?:do|switch|try)(?![\w$])/.exec(code.slice(e, e + 8));
      if (w) {
        // do ... while (...), switch (...) { ... }, try { ... } catch { ... } finally { ... }: read to their ends, or when this reading
        // cannot follow one, to the end of the enclosing block. That span is long: a later write of the counter inside it is not seen,
        // so it is the fallback only.
        end = (level < 32 ? compoundEnd(code, e, w[0], level) : -1);
        if (end < 0) end = enclosingEnd(code, e);
        break;
      }
      const m = /^(if|while|for|with|else)(?![\w$])\s*(?:await(?![\w$])\s*)?/.exec(code.slice(e, e + 24));
      if (!m) break;
      e += m[0].length;
      if (m[1] === "else") continue;
      if (m[1] === "if") ifs++;
      if (code[e] !== "(") break;
      e = blockEnd(code, e) + 1;
    }
    if (end < 0) end = valueEnd(code, e, false);
    if (ifs === 0 || end >= code.length) return end;
    // if (a) x\nelse y: the else belongs to the statement
    let n = code[end] === ";" ? end + 1 : end;
    const n0 = n;
    while (n < code.length && /\s/.test(code[n]!)) n++;
    jsStep(n - n0 + 1);
    if (!/^else(?![\w$])/.test(code.slice(n, n + 5))) return end;
    ifs--;
    e = n + 4;
  }
  return code.length;
}
// The end of the do, switch or try statement at "at" (the position after its last block or ), -1 when it is not shaped as expected.
function compoundEnd(code: string, at: number, kw: string, level: number): number {
  const skip = (p: number): number => {
    const p0 = p;
    while (p < code.length && /\s/.test(code[p]!)) p++;
    jsStep(p - p0 + 1);
    return p;
  };
  let p = skip(at + kw.length);
  if (kw === "do") {
    const body = code[p] === "{" ? blockEnd(code, p) + 1 : bracelessEnd(code, p, level + 1);
    p = skip(code[body] === ";" ? body + 1 : body);
    if (!/^while(?![\w$])/.test(code.slice(p, p + 6))) return -1;
    p = skip(p + 5);
    return code[p] === "(" ? blockEnd(code, p) + 1 : -1;
  }
  if (kw === "switch") {
    if (code[p] !== "(") return -1;
    p = skip(blockEnd(code, p) + 1);
    return code[p] === "{" ? blockEnd(code, p) + 1 : -1;
  }
  if (code[p] !== "{") return -1;
  let end = blockEnd(code, p) + 1;
  for (let part = 0; part < 2; part++) {
    p = skip(end);
    const m = /^(catch|finally)(?![\w$])/.exec(code.slice(p, p + 8));
    if (!m) break;
    p = skip(p + m[0].length);
    if (m[1] === "catch" && code[p] === "(") p = skip(blockEnd(code, p) + 1);
    if (code[p] !== "{") return -1;
    end = blockEnd(code, p) + 1;
    if (m[1] === "finally") break;
  }
  return end;
}
// The closer that ends the block the text at "at" sits in (the text end when none).
function enclosingEnd(code: string, at: number): number {
  let d = 0;
  for (let k = at; k < code.length; k++) {
    if ((k & 255) === 0) jsStep(256);
    const c = code[k]!;
    if (c === "(" || c === "[" || c === "{") d++;
    else if (c === ")" || c === "]" || c === "}") {
      if (d === 0) return k;
      d--;
    }
  }
  return code.length;
}
// The name at [p, q) is a target inside a destructuring parameter (({ i }) => ..., function f([a, { b: i }]) {...}) or the
// binding of a let / const for-of or for-in head (for (const i of a), for (let [i] of a)): the span where that binding shadows
// an outer name, as parameterBody gives it for a plain parameter. Undefined otherwise (a pattern with a default, a for head that
// declares nothing or with var: those write the outer name or a function-wide one, which the caller drops on).
function patternBody(code: string, p: number, q: number): [number, number] | undefined {
  let b = p;
  while (b > 0 && /\s/.test(code[b - 1]!)) b--;
  let a = q;
  while (a < code.length && /\s/.test(code[a]!)) a++;
  jsStep(p - b + a - q + 1);
  if (/^(?:of|in)(?![\w$])/.test(code.slice(a, a + 3))) {
    // for (const i of a): only right after the declaration word of a for head (the head itself is checked below).
    if (!/(?<![\w$.])(?:let|const)$/.test(code.slice(Math.max(0, b - 6), b))) return undefined;
  } else if (!(/[{,[:]/.test(code[b - 1] ?? "") || code.startsWith("...", b - 3)) || !/[,}\]=]/.test(code[a] ?? "") || code[a + 1] === "=" || code[a + 1] === ">") return undefined;
  let lo = p;
  let hi = q;
  for (let level = 0; level < 64; level++) {
    const o = openerBefore(code, lo);
    const c = closerAfter(code, hi);
    jsStep(1);
    if (o < 0 || c < 0 || PAIR[code[o]!] !== code[c]) return undefined;
    if (code[o] !== "(") {
      // A pattern's { or [ opens where a binding starts: after ( , : [ { ... or the declaration word of a for head.
      let k = o;
      while (k > 0 && o - k < 256 && /\s/.test(code[k - 1]!)) k--;
      jsStep(o - k + 1);
      if (!/[(,:[{]/.test(code[k - 1] ?? "") && !code.startsWith("...", k - 3) && !/(?<![\w$.])(?:let|const)$/.test(code.slice(Math.max(0, k - 6), k))) return undefined;
    }
    if (code[o] === "(") {
      if (/(?<![\w$.])for\s*(?:await\s*)?$/.test(code.slice(Math.max(0, o - 16), o))) {
        // for (const <target> of|in ...): the declaration word right after the (, the of / in right after the target.
        if (!/^\s*(?:let|const)\s*$/.test(code.slice(o + 1, lo))) return undefined;
        if (!/^\s*(?:of|in)(?![\w$])/.test(code.slice(hi, hi + 32))) return undefined;
        let e = c + 1;
        while (e < code.length && /\s/.test(code[e]!)) e++;
        jsStep(e - c);
        if (code[e] === "{") return [e, blockEnd(code, e)];
        return [c, bracelessEnd(code, e)];
      }
      return lo === p ? undefined : parameterBody(code, lo, hi);
    }
    if (code[o] !== "{" && code[o] !== "[") return undefined;
    lo = o;
    hi = c + 1;
  }
  return undefined;
}
// The ( at "open" starts the parameters of a function: after the function keyword (a name and * allowed), or as a method head
// (name(...) {) right inside a class body or an object literal. A call such as f(i) followed by a block, or a class base
// extends f(i) {, is not one.
const FUNCTION_KEYWORD_HEAD = /(?<![\w$.])function\s*(?:\*\s*)?(?:[A-Za-z_$][\w$]*\s*)?$/;
const CLASS_BODY_HEAD = /(?<![\w$.])class(?:\s+[A-Za-z_$][\w$]*)?(?:\s+extends(?![\w$])[^{};]*)?\s*$/;
function functionHead(code: string, open: number): boolean {
  const before = code.slice(Math.max(0, open - 256), open);
  jsStep(before.length);
  if (FUNCTION_KEYWORD_HEAD.test(before)) return true;
  // name ( ... ) { : the name is a whole word of at most 256 characters, preceded (past static, async, get, set and *) by { } ; or ,
  let ne = open;
  while (ne > 0 && open - ne < 256 && /\s/.test(code[ne - 1]!)) ne--;
  let ns = ne;
  if (code[ne - 1] === "]") {
    ns = openerBefore(code, ne - 1); // [computed]( ... ) {
    if (ns < 0 || code[ns] !== "[") return false;
  } else if (code[ne - 1] === '"' && code[ne - 2] === '"') ns = ne - 2; // "quoted"( ... ) {
  else {
    while (ns > 0 && ne - ns <= 256 && /[\w$]/.test(code[ns - 1]!)) ns--;
    if (ns === ne || ne - ns > 256 || /[\d]/.test(code[ns]!)) return false;
    // A private name (#catch(e) {) is a method whatever the word is.
    if (code[ns - 1] !== "#" && /^(?:if|while|for|switch|with|catch|function|return|typeof|new|delete|void|await|yield|extends|super|in|of|instanceof)$/.test(code.slice(ns, ne))) return false;
    if (code[ns - 1] === "#") ns--;
  }
  jsStep(open - ns + 1);
  let b = ns;
  let lineEnd = false;
  for (let guard = 0; guard < 8; guard++) {
    const b0 = b;
    while (b > 0 && b0 - b < 256 && /\s/.test(code[b - 1]!)) {
      if (LINE_END.test(code[b - 1]!)) lineEnd = true;
      b--;
    }
    jsStep(b0 - b + 1);
    if (code[b - 1] === "*") {
      b--;
      continue;
    }
    const w = /(?:^|[^\w$.])(static|async|get|set)$/.exec(code.slice(Math.max(0, b - 7), b));
    if (w === null) break;
    b -= w[1]!.length;
  }
  if (b > 0 && !/[{};,]/.test(code[b - 1]!) && !lineEnd) return false;
  const o = openerBefore(code, ns);
  if (o < 0 || code[o] !== "{") return false;
  let p = o;
  while (p > 0 && o - p < 256 && /\s/.test(code[p - 1]!)) p--;
  jsStep(o - p + 1);
  const prev = p > 0 ? code[p - 1]! : "";
  if (/[(=:,[?|&!]/.test(prev) || /(?<![\w$.])(?:return|default|yield|await)$/.test(code.slice(Math.max(0, p - 7), p))) return true; // an object literal
  return CLASS_BODY_HEAD.test(code.slice(Math.max(0, p - 256), p)); // a class body
}
// The } that closes the { at "open" (the text end when none).
function blockEnd(code: string, open: number): number {
  let d = 0;
  for (let k = open; k < code.length; k++) {
    if ((k & 255) === 0) jsStep(256);
    const c = code[k]!;
    if (c === "(" || c === "[" || c === "{") d++;
    else if ((c === ")" || c === "]" || c === "}") && --d === 0) return k;
  }
  return code.length;
}

// The name whose whitespace-trimmed start is "b" is the target of a for-in / for-of head: for (i in o), for (let i of a), whatever
// whitespace sits between the words.
function forHeadTarget(code: string, b: number): boolean {
  let t = b;
  const w = wordBefore(code, t);
  if (/^(?:let|var|const)$/.test(w)) {
    while (t > 0 && /\s/.test(code[t - 1]!)) t--;
    t -= w.length;
  }
  const t0 = t;
  while (t > 0 && /\s/.test(code[t - 1]!)) t--;
  jsStep(t0 - t);
  return t > 0 && code[t - 1] === "(" && /^(?:for|await)$/.test(wordBefore(code, t - 1));
}

// The word that ends right before "at", past whitespace (and past one * when star is set: function* f); "" when there is none.
function wordBefore(code: string, at: number, star = false): string {
  let b = at;
  while (b > 0 && /\s/.test(code[b - 1]!)) b--;
  if (star && code[b - 1] === "*") {
    b--;
    while (b > 0 && /\s/.test(code[b - 1]!)) b--;
  }
  jsStep(at - b + 1);
  let a = b;
  while (a > 0 && a > b - 32 && /[\w$]/.test(code[a - 1]!)) a--;
  if (a > 0 && /[\w$.#]/.test(code[a - 1]!)) return ""; // o.#new is a private name, not the keyword
  // A word after a dot with blanks or line feeds between (x.\nnew) is a member name, not the keyword; ... before it is a spread.
  let c = a;
  while (c > 0 && /\s/.test(code[c - 1]!)) c--;
  jsStep(a - c);
  if (c < a && c > 0 && code[c - 1] === "." && code.slice(Math.max(0, c - 3), c) !== "...") {
    // The dot ends a decimal integer literal (1.\nfor (...)): the word is a keyword on the next line, not a member name.
    // A run of digits and underscores back to its start (a run of 4096 or more is read as a literal).
    let w = c - 1;
    while (w > 0 && c - 1 - w < 4096 && /[\d_]/.test(code[w - 1]!)) w--;
    jsStep(c - w);
    const literal = w < c - 1 && (c - 1 - w >= 4096 || (/\d/.test(code[w]!) && (w === 0 || !/[\w$.]/.test(code[w - 1]!))));
    if (!literal) return "";
  }
  return code.slice(a, b);
}

// The global Math or Symbol is what the file reads: no with statement, and every use of the name is a member read
// (Math.max(...), Symbol.iterator, Symbol(...)) that is not written, or a typeof. A member written by an assignment, a pattern or a
// for-in / for-of head (also in parentheses: (Math.max) = f, for ((Math.max) of a)), a parameter, a declaration (function Symbol,
// class Symbol), a shorthand key or an argument named so makes it untrusted.
const MEMBER_AT = /\s*(?:\?\.|\.)\s*[A-Za-z_$][\w$]*/y;
const WRITE_AT = /\s*(?:=(?![=>])|[-+*/%&|^]=|\+\+|--|\*\*=|<<=|>>>?=|&&=|\|\|=|\?\?=)/y;
function trustedGlobal(code: string, name: "Math" | "Symbol"): boolean {
  if (/(?<![\w$.])with\s*\(/.test(code)) return false;
  jsStep(code.length);
  if (!builtinsIntact(code)) return false;
  for (const at of usesOf(code, name)) {
    jsStep(64);
    const end = at + name.length;
    MEMBER_AT.lastIndex = end;
    if (MEMBER_AT.exec(code)) {
      // The opening parentheses right before the name, and as many closing ones after the member.
      let lo = at;
      let opens = 0;
      for (;;) {
        while (lo > 0 && /\s/.test(code[lo - 1]!)) lo--;
        if (lo > 0 && code[lo - 1] === "(") {
          lo--;
          opens++;
        } else break;
      }
      let k = MEMBER_AT.lastIndex;
      for (let closes = 0; ; closes++) {
        while (k < code.length && /\s/.test(code[k]!)) k++;
        if (closes < opens && code[k] === ")") k++;
        else break;
      }
      jsStep(at - lo + k - end);
      WRITE_AT.lastIndex = k;
      if (WRITE_AT.test(code)) return false;
      if (wordBefore(code, lo) === "delete") return false; // delete Math.max: the name then falls through to Object.prototype
      const rest = code.slice(k, k + 4);
      if (/^(?:of|in)(?![\w$])/.test(rest) && /^(?:for|await)$/.test(wordBefore(code, lo))) return false;
      // A member inside a pattern ([Math.max] = [f], ({ x: Math.max } = o)); a default value (= Math.max) only reads it.
      const defaulted = code[lo - 1] === "=" && !/[=!<>]/.test(code[lo - 2] ?? "");
      if (/^[,\]}=]/.test(rest) && !defaulted && inBinding(code, at, MEMBER_AT.lastIndex)) return false;
      continue;
    }
    // function Symbol() {}, function* Symbol() {}, class Symbol {}: the file defines its own.
    if (/^(?:function|class)$/.test(wordBefore(code, at, true))) return false;
    if (name === "Symbol" && /^\s*\(/.test(code.slice(end, end + 80))) continue;
    if (wordBefore(code, at) === "typeof") continue; // typeof only reads it
    return false;
  }
  return true;
}
function trustedCached(trust: Map<string, boolean>, code: string, name: "Math" | "Symbol"): boolean {
  let v = trust.get(name);
  if (v === undefined) trust.set(name, (v = trustedGlobal(code, name)));
  return v;
}

// x.length as a number: x is provably an array or a string. Anything else (a property, this, a parameter, an import, JSON, a call
// the file does not know, an object of any kind) may have a length of its own made up in a way the text never spells.
function lengthNumber(code: string, x: string, trust: Map<string, boolean>): boolean {
  if (nameKind(code, x, trust, new Map()) <= 0) return false;
  // Read once per name and scan: a file that indexes by one name's length many times reads its uses once.
  const k = `lenwrite:${x}`;
  let written = trust.get(k);
  if (written === undefined) trust.set(k, (written = lengthWritten(code, x)));
  return !written;
}
// A write of x.length other than = and a number literal (x.length = k, x.length--, x.length -= 1) makes x's length the file's own, whatever
// kind x seems to be (an alias, an own method, an arguments of an inner function, += on it): main's reading, kept as it was.
function lengthWritten(code: string, x: string): boolean {
  for (const at of usesOf(code, x)) {
    jsStep(16);
    if (at > 0 && code[at - 1] === "." && code.slice(Math.max(0, at - 3), at) !== "...") continue; // o.x is another name
    let q = at + x.length;
    while (q < code.length && /\s/.test(code[q]!)) q++;
    jsStep(q - at - x.length);
    const member = /^\.\s*length(?![\w$])\s*/.exec(code.slice(q, q + 40));
    if (!member) continue;
    WRITE_AT.lastIndex = q + member[0].length;
    if (!WRITE_AT.test(code)) continue;
    const eq = /^=(?![=>])\s*/.exec(code.slice(q + member[0].length, q + member[0].length + 40));
    if (!eq || !valueAt(code, q + member[0].length + eq[0].length, STEP_AT)) return true;
  }
  return false;
}
// The built-in names the readings below lean on (Array.from, x.map, Math.max) are the file's own to change only by a write the text
// spells with the global's name: a write or delete of a member (Object.keys = f, delete Array.prototype.map, Object.prototype.x
// ??= f), a computed member or a bare use (const O = Object; O[k], const P = Object.prototype), or a declaration of the name. A
// call (Array(3)), new, instanceof and typeof read it only. Reading a prototype member (Object.prototype.hasOwnProperty.call) is
// fine; the prototype itself or any computed key is not.
const BUILTIN_BASES = ["Object", "Array", "String", "RegExp", "Function"];
const BUILTIN_MEMBER_AT = /\s*\.\s*([A-Za-z_$][\w$]*)/y;
// A way to reach a built-in prototype that is not spelled X.prototype.name: __proto__, getPrototypeOf / setPrototypeOf, or
// .constructor.prototype (a computed key, masked in this text, is the one way left; the reading then trusts the built-in).
const PROTO_PATHS = /(?<![\w$])(?:__proto__|getPrototypeOf|setPrototypeOf|__defineGetter__|__defineSetter__|__lookupGetter__|__lookupSetter__)(?![\w$])|\.\s*constructor\s*\.\s*prototype(?![\w$])/;
// A with statement can rebind any name and any built-in.
const WITH_STATEMENT = /(?<![\w$.])with\s*\(/;
// Scanned left to right with non-overlapping matches (a chain is one match, its end is where a write must follow): a crafted chain of
// many links costs its length, not its square. A write inside a link of a longer chain (x[0][y[k].p = 1]) is swallowed by that match,
// so a second pass over the whole text, with links that hold no group, finds it (a link's content holds no bracket the flat pattern cannot read); a += or ++ counts as a write too.
function computedWrite(code: string): boolean {
  for (const re of [COMPUTED_CHAIN, FLAT_CHAIN]) {
    for (const m of code.matchAll(re)) {
      jsStep(m[0].length + 1);
      if (writeAt(code, m.index + m[0].length)) return true;
    }
  }
  return false;
}
// A write operator after the blanks that start at "at"; the blanks are charged once here, not rescanned by the pattern.
function writeAt(code: string, at: number): boolean {
  let k = at;
  while (k < code.length && /\s/.test(code[k]!)) k++;
  jsStep(k - at + 1);
  WRITE_AT.lastIndex = k;
  return WRITE_AT.test(code);
}
// A write to a member of a computed member (a[k].m = f, [][k].map = f, ({})[k].keys = f): the key may name __proto__.
const COMPUTED_CHAIN = /\](?:\s*\.\s*[A-Za-z_$][\w$]*|\s*\[(?:[^\[\]]|\[[^\[\]]*\])*\])+/g;
// The same chain with no nested group in a link, so a write inside a link of a longer chain (x[0][y[k].p = 1]) is a match of its own: the
// first pattern's match swallows it, and this one reads the whole text again, linear because a failing start holds no brackets.
const FLAT_CHAIN = /\](?:\s*\.\s*[A-Za-z_$][\w$]*|\s*\[[^\[\]]*\])+/g;
const MEMBERS_AT = /(?:\s*(?:\?\.|\.)\s*[A-Za-z_$][\w$]*|\s*\[(?:[^\[\]]|\[[^\[\]]*\])*\])+/y;
const ASSIGN_VALUE = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*=(?![=>])/g;
const MUTATOR_BEFORE = /(?:defineProperty|defineProperties|assign|setPrototypeOf|set|deleteProperty)\s*\(\s*$/;
// A name given a computed member (const p = a[k]) or another such name stands for it: a member written through it, or the name
// given to a call that writes its first argument, may write to a built-in prototype (p = a["__proto__"]).
function writesThroughAlias(code: string): boolean {
  jsStep(code.length);
  const assigns: [string, string][] = [];
  for (const m of code.matchAll(ASSIGN_VALUE)) {
    jsStep(16);
    const from = m.index + m[0].length;
    const text = code.slice(from, from + 300);
    const cut = text.search(/[;\n]/);
    assigns.push([m[1]!, cut < 0 ? text : text.slice(0, cut)]);
  }
  const tainted = new Set<string>();
  for (let pass = 0; pass < 4; pass++) {
    let grew = false;
    for (const [n, v] of assigns) {
      if (tainted.has(n)) continue;
      jsStep(v.length);
      if (/[\w$)\]]\s*\[/.test(v) || (tainted.size > 0 && (v.match(/[A-Za-z_$][\w$]*/g) ?? []).some((id) => tainted.has(id)))) {
        tainted.add(n);
        grew = true;
      }
    }
    if (!grew) break;
  }
  // A [ with no closer makes every member chain that reaches it read to the end of the text: such a text is a hold.
  if (tainted.size > 0) {
    const px = pairsOf(code);
    for (let i = code.indexOf("["); i >= 0; i = code.indexOf("[", i + 1)) {
      jsStep(1);
      if (px.closer[i]! < 0) return true;
    }
  }
  for (const n of tainted) {
    for (const at of usesOf(code, n)) {
      jsStep(64);
      if (at > 0 && code[at - 1] === ".") continue;
      MEMBERS_AT.lastIndex = at + n.length;
      if (MEMBERS_AT.exec(code)) {
        jsStep(MEMBERS_AT.lastIndex - at);
        if (writeAt(code, MEMBERS_AT.lastIndex)) return true;
      }
      if (MUTATOR_BEFORE.test(code.slice(Math.max(0, at - 40), at))) return true;
    }
  }
  return false;
}
const MUTATOR_CALL = /(?<![\w$.])(?:Object|Reflect)\s*\.\s*(?:defineProperty|defineProperties|assign|setPrototypeOf|set|deleteProperty)\s*\(/g;
// A call that writes to its first argument whose first argument is not a plain name, a dotted path or a literal (a computed member,
// a call): it may name a built-in prototype.
function mutatesComputed(code: string): boolean {
  jsStep(code.length);
  for (const m of code.matchAll(MUTATOR_CALL)) {
    jsStep(32);
    const from = m.index + m[0].length;
    let d = 0;
    let k = from;
    for (; k < code.length && k < from + 256; k++) {
      const c = code[k]!;
      if (c === "(" || c === "[" || c === "{") d++;
      else if (c === ")" || c === "]" || c === "}") {
        if (d === 0) break;
        d--;
      } else if (c === "," && d === 0) break;
    }
    if (k >= from + 256) return true;
    jsStep(k - from);
    if (/[\w$)\]]\s*\[|\(|\)/.test(code.slice(from, k))) return true;
  }
  return false;
}
// A computed member (a key that is not a plain number) of an array, object or function literal, a string or a parenthesized literal:
// [][k], ({})[k], function () {}[k], ""[k]. A literal key is masked in this text, so a string key counts too ([]["__proto__"]).
function computedOnLiteral(code: string): boolean {
  let ix: BracketPairs | undefined;
  for (let i = code.indexOf("["); i >= 0; i = code.indexOf("[", i + 1)) {
    jsStep(8);
    let j = i;
    while (j > 0 && /\s/.test(code[j - 1]!)) j--;
    const prev = j > 0 ? code[j - 1]! : "";
    if (prev !== "]" && prev !== "}" && prev !== ")" && prev !== '"') continue;
    ix ??= bracketPairs(code);
    const end = ix.closer[i]!;
    if (end < 0) return true;
    if (end - i <= 66 && /^\s*\d+\s*$/.test(code.slice(i + 1, end))) continue;
    let literal = false;
    if (prev === '"') literal = code[j - 2] === '"';
    else if (prev === "}") literal = braceValue(code, ix, j - 1);
    else {
      const o = ix.opener[j - 1]!;
      if (o >= 0) {
        let t = o;
        while (t > 0 && /\s/.test(code[t - 1]!)) t--;
        if (prev === "]") literal = t === 0 || !/[\w$)\]}"'`\u0080-\uffff]/.test(code[t - 1]!) || BEFORE_ARRAY.test(code.slice(Math.max(0, t - 12), t));
        else {
          let a = o + 1;
          while (a < j && /\s/.test(code[a]!)) a++;
          literal = code[a] === "[" || code[a] === "{";
        }
      }
    }
    if (literal) return true;
  }
  return false;
}
// The names an import declaration binds (its from "x" is already cut out of this text): the clause up to that cut.
let importText: string | undefined;
let importNames = new Set<string>();
function importedNames(code: string): Set<string> {
  if (importText === code) return importNames;
  jsStep(code.length);
  const names = new Set<string>();
  for (const m of code.matchAll(/(?<![\w$.])import\b(?!\s*[(.])/g)) {
    const from = m.index + 6;
    // The clause ends at the cut, or (a text whose module string is still there) at the first quote outside braces, or at a ; outside them.
    let to = code.indexOf(REMOVED, from);
    if (to < 0 || to > from + 2048) to = Math.min(code.length, from + 2048);
    let depth = 0;
    for (let k = from; k < to; k++) {
      const ch = code[k]!;
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      else if (depth <= 0 && (ch === '"' || ch === "'" || ch === "`" || ch === ";")) {
        to = k;
        break;
      }
    }
    jsStep(to - from);
    for (const id of code.slice(from, to).matchAll(/[A-Za-z_$][\w$]*/g)) names.add(id[0]);
  }
  importText = code;
  importNames = names;
  return names;
}
let withText: string | undefined;
let withValue = false;
function hasWith(code: string): boolean {
  if (withText !== code) {
    jsStep(code.length);
    withText = code;
    withValue = WITH_STATEMENT.test(code);
  }
  return withValue;
}
let builtinText: string | undefined;
let builtinValue = true;
function builtinsIntact(code: string): boolean {
  if (builtinText === code) return builtinValue;
  jsStep(code.length);
  let ok = !PROTO_PATHS.test(code) && !WITH_STATEMENT.test(code) && !computedWrite(code) && !computedOnLiteral(code) && !mutatesComputed(code) && !writesThroughAlias(code);
  scan: for (const base of ok ? BUILTIN_BASES : []) {
    for (const at of usesOf(code, base)) {
      jsStep(64);
      const end = at + base.length;
      const before = wordBefore(code, at, true);
      if (before === "delete" || before === "function" || before === "class") {
        ok = false;
        break scan;
      }
      BUILTIN_MEMBER_AT.lastIndex = end;
      const m = BUILTIN_MEMBER_AT.exec(code);
      if (m) {
        let k = BUILTIN_MEMBER_AT.lastIndex;
        if (m[1] === "prototype") {
          BUILTIN_MEMBER_AT.lastIndex = k;
          if (!BUILTIN_MEMBER_AT.exec(code)) {
            ok = false;
            break scan;
          }
          k = BUILTIN_MEMBER_AT.lastIndex;
        }
        WRITE_AT.lastIndex = k;
        if (WRITE_AT.test(code)) {
          ok = false;
          break scan;
        }
        continue;
      }
      let q = end;
      while (q < code.length && /\s/.test(code[q]!)) q++;
      jsStep(q - end);
      if (code[q] === "(" || before === "new" || before === "instanceof" || before === "typeof") continue;
      ok = false;
      break scan;
    }
  }
  builtinText = code;
  builtinValue = ok;
  return ok;
}
// Calls on a provable array or string that give an array or a string back (a fresh one; the receiver's species is read only for a
// name nothing writes a member of, see nameKind). split is read only with no argument or a literal one (an object argument may
// bring its own Symbol.split).
const RESULT_METHODS = new Set(["slice", "map", "filter", "concat", "flat", "flatMap", "toSorted", "toReversed", "join", "split", "toUpperCase", "toLowerCase", "trim", "trimStart", "trimEnd", "repeat", "replace", "replaceAll", "substring", "substr", "padStart", "padEnd", "charAt", "toString", "normalize"]);
const STATIC_RESULT_AT = /\s*(?:(?:new\s+)?(?:Array|String)|Array\s*\.\s*(?:from|of)|Object\s*\.\s*(?:keys|values|entries))\s*\(/y;
const NAME_AT = /\s*([A-Za-z_$][\w$]*)/y;
const METHOD_AT = /\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/y;
// [from, to) is an array literal, a string (or a template with no substitution, "" in this text), a call that gives an array or a
// string (Array.from, Array.of, Object.keys / values / entries, String(...), new Array(...)), a name nameKind reads as one, or any of
// those followed by calls of RESULT_METHODS, and nothing else.
function provableValue(code: string, from: number, to: number, trust: Map<string, boolean>, reading: Reading): boolean {
  let p = from;
  while (p < to && /\s/.test(code[p]!)) p++;
  jsStep(p - from + 1);
  let needsUnwritten = false; // a name that a method is called on must have no member written (a species or a method put on it)
  if (code[p] === "[") {
    const e = closerAfter(code, p + 1);
    if (e < 0 || code[e] !== "]" || e >= to) return false;
    p = e + 1;
  } else if (code.startsWith('""', p)) p += 2;
  else if (code.startsWith("`${", p)) {
    // A template with substitutions is a string: `${a}${b}"" in this text, each ${ read to its closing brace.
    let k = p;
    let end = -1;
    for (let n = 0; n < 64 && end < 0; n++) {
      const e = closerAfter(code, k + 3);
      if (e < 0 || code[e] !== "}" || e >= to) return false;
      let r = e + 1;
      while (r < to && /\s/.test(code[r]!)) r++;
      if (code.startsWith('""', r)) end = r + 2;
      else if (code.startsWith("`${", r)) k = r;
      else return false;
    }
    if (end < 0) return false;
    p = end;
  } else {
    STATIC_RESULT_AT.lastIndex = p;
    const call = STATIC_RESULT_AT.exec(code);
    if (call) {
      if (!builtinsIntact(code)) return false;
      const e = closerAfter(code, STATIC_RESULT_AT.lastIndex);
      if (e < 0 || code[e] !== ")" || e >= to) return false;
      p = e + 1;
    } else {
      NAME_AT.lastIndex = p;
      const m = NAME_AT.exec(code);
      if (!m) return false;
      p = NAME_AT.lastIndex;
      const id = m[1]!;
      let q = p;
      while (q < to && /\s/.test(code[q]!)) q++;
      needsUnwritten = q < to;
      const kind = nameKind(code, id, trust, reading);
      if (kind === 0 || (needsUnwritten && kind < 2)) return false;
    }
  }
  for (;;) {
    while (p < to && /\s/.test(code[p]!)) p++;
    if (p >= to) return true;
    METHOD_AT.lastIndex = p;
    const m = METHOD_AT.exec(code);
    if (!m || !RESULT_METHODS.has(m[1]!) || !builtinsIntact(code)) return false;
    jsStep(m[0].length);
    const open = METHOD_AT.lastIndex;
    const e = closerAfter(code, open);
    if (e < 0 || code[e] !== ")" || e >= to) return false;
    if (m[1] === "split" && !/^\s*(?:""|\/0\/[a-z]*)?\s*$/.test(code.slice(open, e))) return false;
    // The search value of replace is read for a Symbol.replace of its own: only a string or a regular expression literal is one the file spells.
    if ((m[1] === "replace" || m[1] === "replaceAll") && !/^\s*(?:""|\/0\/[a-z]*)\s*(?:,|$)/.test(code.slice(open, e))) return false;
    p = e + 1;
  }
}
const CALLBACK_METHODS = /(?:forEach|map|filter|some|every|find|findIndex|findLast|findLastIndex|reduce|reduceRight|flatMap|sort|toSorted|reverse|fill|copyWithin|__defineGetter__|__defineSetter__|__lookupGetter__|__lookupSetter__)$/;
const nameKinds = new WeakMap<Map<string, boolean>, Map<string, number>>();
// 0: x is not provably an array or string. 1: it is (every declaration and assignment of x is provableValue, each use a read or
// a +=, x never a parameter, a pattern target, a for-in / for-of target, a function or class name), so x.length is a number. 2: also
// every use is a member read nothing is written to, so a method called on x is the built-in one with the built-in species.
// Names being read, each with whether a use of it inside its own reading was assumed to be a plain array or string (a = a.concat(b)):
// the assumption holds only when the name ends up read as 2.
type Reading = ReadonlyMap<string, { assumed: boolean }>;
function nameKind(code: string, x: string, trust: Map<string, boolean>, reading: Reading): number {
  let memo = nameKinds.get(trust);
  if (memo === undefined) nameKinds.set(trust, (memo = new Map()));
  const known = reading.size === 0 ? memo.get(x) : undefined; // a reading made under assumptions is not kept
  if (known !== undefined) return known;
  const mine = reading.get(x);
  if (mine !== undefined) {
    mine.assumed = true;
    return 2;
  }
  if (reading.size >= 8 || hasWith(code) || importedNames(code).has(x)) return 0;
  const frame = { assumed: false };
  const inner = new Map(reading).set(x, frame);
  let kind = 2;
  let decls = 0;
  const scopes: [number, number][] = []; // the block each declaration sits in: every use must lie in one, or it names something the file never declares
  const useAt: number[] = [];
  const done = (v: number) => {
    if (frame.assumed && v < 2) v = 0;
    if (reading.size === 0) memo!.set(x, v);
    return v;
  };
  for (const at of usesOf(code, x)) {
    jsStep(64);
    if (at > 0 && code[at - 1] === "." && !code.slice(Math.max(0, at - 3), at).startsWith("...")) continue; // o.x is another name
    const q = at + x.length;
    let b = at;
    while (b > 0 && /\s/.test(code[b - 1]!)) b--;
    jsStep(at - b);
    const prev = b > 0 ? code[b - 1]! : "";
    let qa = q;
    while (qa < code.length && /\s/.test(code[qa]!)) qa++;
    jsStep(qa - q);
    const after = code.slice(qa, qa + 4);
    if ((prev === "{" || prev === ",") && after[0] === ":") continue; // a key { x: ... } names a property
    useAt.push(at);
    const w = wordBefore(code, at, true);
    if (w === "function" || w === "class" || w === "import") return done(0);
    if (/^=>/.test(after) || /^(?:\+\+|--)/.test(after) || /(?:\+\+|--)$/.test(code.slice(Math.max(0, b - 2), b))) return done(0);
    const declared = /^(?:let|var|const)$/.test(w) || (prev === "," && declaratorStarts(code).has(at));
    if (/^=(?![=>])/.test(after)) {
      if (!declared && inBinding(code, at, q)) return done(0); // a default value or a pattern default: the name is a parameter or a pattern target
      const v = qa + 1;
      if (!provableValue(code, v, valueEnd(code, v), trust, inner)) return done(0);
      if (declared) {
        decls++;
        const px = pairsOf(code);
        let o = px.inner[at]!;
        while (o >= 0 && code[o] !== "{") o = px.inner[o]!;
        if (scopes.length >= 64) return done(0);
        scopes.push(o < 0 ? [0, code.length] : [o, px.closer[o]! < 0 ? code.length : px.closer[o]!]);
      }
      continue;
    }
    if (declared) return done(0); // let x; or a destructured declaration
    if (/^\+=/.test(after)) continue; // a string or an array plus anything is a string
    if (/^(?:\*\*|<<|>>>?|&&|\|\||\?\?|[-*/%&|^])=/.test(after)) return done(0);
    if (forHeadTarget(code, b) || inBinding(code, at, q)) return done(0);
    const member = /^(?:\?\.|\.)\s*[A-Za-z_$][\w$]*/.exec(code.slice(qa, qa + 80));
    let end = -1;
    if (member) end = qa + member[0].length;
    else if (after[0] === "[") {
      const c = closerAfter(code, qa + 1);
      if (c >= 0) end = c + 1;
    }
    if (end < 0) {
      kind = 1; // passed on, aliased or called: its length is still a number, a method on it is not read
      continue;
    }
    WRITE_AT.lastIndex = end;
    if (WRITE_AT.test(code)) kind = 1;
    // A method that calls back with the array (forEach, map, ...) lets the callback write a species or a method to it; reverse, sort,
    // fill and copyWithin return the array itself, so a name given that result is a second name for it.
    if (member && CALLBACK_METHODS.test(member[0])) kind = 1;
  }
  if (decls === 0) return done(0);
  jsStep(useAt.length * scopes.length);
  for (const u of useAt) if (!scopes.some(([lo, hi]) => u >= lo && u <= hi)) return done(0);
  return done(kind);
}
// The start of each declarator after the first in a declaration list (const x = 1, a = [...]): the name there is declared like one that
// follows let, var or const. Read once per text; each initializer is read to its end with valueEnd (charged).
let declListText: string | undefined;
let declListStarts = new Set<number>();
function declaratorStarts(code: string): Set<number> {
  if (declListText === code) return declListStarts;
  const starts = new Set<number>();
  for (const m of code.matchAll(/(?<![\w$.])(?:let|var|const)(?![\w$])/g)) {
    jsStep(16);
    let p = m.index + m[0].length;
    if (wordBefore(code, p) !== m[0]) continue; // o.#var, o.\nvar: a member name, not a declaration
    for (let n = 0; n < 4096; n++) {
      while (p < code.length && /\s/.test(code[p]!)) p++;
      const open = code[p];
      if (open === "{" || open === "[") {
        const c = closerAfter(code, p + 1);
        if (c < 0) break;
        p = c + 1;
      } else {
        NAME_AT.lastIndex = p;
        const id = NAME_AT.exec(code);
        if (!id) break;
        p = NAME_AT.lastIndex;
      }
      while (p < code.length && /\s/.test(code[p]!)) p++;
      if (code[p] === "=" && code[p + 1] !== "=" && code[p + 1] !== ">") p = valueEnd(code, p + 1, true);
      while (p < code.length && /\s/.test(code[p]!)) p++;
      if (code[p] !== ",") break;
      p++;
      while (p < code.length && /\s/.test(code[p]!)) p++;
      starts.add(p);
    }
  }
  declListText = code;
  declListStarts = starts;
  return starts;
}
let pairsText: string | undefined;
let pairsValue: BracketPairs | undefined;
function pairsOf(code: string): BracketPairs {
  if (pairsText !== code || pairsValue === undefined) {
    pairsValue = bracketPairs(code);
    pairsText = code;
  }
  return pairsValue;
}
// Where the value that starts at "from" ends: the first , or ; or unmatched closer at its own depth, or a line end where ASI
// ends the statement (the text end when none). A line end ends it only when the line's last token can end an expression (not an
// operator, a keyword that needs an operand, or a function or class head still waiting for its body) and the next line does not
// continue it.
const NEEDS_OPERAND = /(?<![\w$.])(?:typeof|void|delete|new|in|of|instanceof|await|yield|extends|function|class|async)$/;
function valueEnd(code: string, from: number, commaEnds = true): number {
  let d = 0;
  let last = -1; // the last character that is not a blank
  let head = false; // a function or class at the value's own depth whose body has not opened yet
  for (let k = from; k < code.length; k++) {
    if ((k & 255) === 0) jsStep(256);
    const c = code[k]!;
    if (c === "(" || c === "[" || c === "{") {
      if (c === "{" && d === 0) head = false;
      d++;
    } else if (c === ")" || c === "]" || c === "}") {
      if (d === 0) return k;
      d--;
    } else if (d === 0 && ((commaEnds && c === ",") || c === ";")) return k;
    else if (d === 0 && LINE_END.test(c)) {
      let n = k;
      while (n < code.length && /\s/.test(code[n]!)) n++;
      jsStep(n - k);
      if (n >= code.length) return k;
      if (!head && last >= from && canEnd(code, last) && !CONTINUES.test(code.slice(n, n + 12))) return k; // ASI ends the statement here
      k = n - 1;
      continue;
    } else if (d === 0 && (c === "f" || c === "c") && !/[\w$.]/.test(code[k - 1] ?? "") && /^(?:function|class)(?![\w$])/.test(code.slice(k, k + 9))) head = true;
    if (!/\s/.test(c)) last = k;
  }
  return code.length;
}
// The token that ends at "at" can end an expression: a name or number (not a keyword that needs an operand), a closer, a string or
// template end, a postfix ++ / --, or the end of a regular expression (/0/ in this text).
function canEnd(code: string, at: number): boolean {
  const c = code[at]!;
  if (/[\w$]/.test(c)) return !NEEDS_OPERAND.test(code.slice(Math.max(0, at - 15), at + 1));
  if (/[)\]}"'`]/.test(c)) return true;
  if ((c === "+" || c === "-") && code[at - 1] === c) return true;
  return c === "/" && code[at - 1] === "0" && code[at - 2] === "/";
}
// The first unmatched closer after "from" and the first unmatched opener before "to", within a bound; -1 when there is none
// before a ; at the same depth or the bound.
const SCAN_BOUND = 4096;
function closerAfter(code: string, from: number): number {
  let d = 0;
  for (let k = from; k < code.length && k < from + SCAN_BOUND; k++) {
    const c = code[k]!;
    if (c === "(" || c === "[" || c === "{") d++;
    else if (c === ")" || c === "]" || c === "}") {
      if (d === 0) return k;
      d--;
    } else if (c === ";" && d === 0) return -1;
    if ((k & 255) === 0) jsStep(256);
  }
  return code.length <= from + SCAN_BOUND ? -1 : -2;
}
function openerBefore(code: string, to: number): number {
  let d = 0;
  for (let k = to - 1; k >= 0 && k > to - SCAN_BOUND; k--) {
    const c = code[k]!;
    if (c === ")" || c === "]" || c === "}") d++;
    else if (c === "(" || c === "[" || c === "{") {
      if (d === 0) return k;
      d--;
    }
    if ((k & 255) === 0) jsStep(256);
  }
  return -1;
}
const PAIR: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

// True when the name at [p, q) sits in a binding: a parameter list, a catch clause, a destructuring pattern (declared, assigned
// or a for-of/for-in target). The brackets around it are climbed: a member key, a call's arguments, a block or a statement
// header stop the climb as a plain use. Unsure (a bound hit, mismatched brackets) counts as a binding.
function inBinding(code: string, p: number, q: number): boolean {
  let lo = p;
  let hi = q;
  for (;;) {
    const c = closerAfter(code, hi);
    if (c === -1) return false;
    if (c === -2) return true;
    const o = openerBefore(code, lo);
    jsStep(2 + c - hi + (o < 0 ? 0 : lo - o)); // every level of the climb, also when its brackets are adjacent
    if (o < 0 || PAIR[code[o]!] !== code[c]) return true;
    let b = o;
    while (b > 0 && /\s/.test(code[b - 1]!)) b--;
    const before = code.slice(Math.max(0, b - 12), b);
    const prev = b > 0 ? code[b - 1]! : "";
    let ca = c + 1;
    while (ca < code.length && /\s/.test(code[ca]!)) ca++;
    jsStep(ca - c);
    const after = code.slice(ca, ca + 24);
    const declared = /(?<![\w$.])(?:let|var|const)$/.test(before);
    if (code[o] === "(") {
      if (/^\s*(?:\{|=>)/.test(after)) {
        if (/(?<![\w$.])(?:if|while|switch|for|with)$/.test(before)) return false;
        return true; // a parameter list or a catch clause
      }
      if (/[\w$)\]]/.test(prev)) return false; // a call's arguments
    } else if (code[o] === "[") {
      // if (c) [i] = [k]: after a control header's ) a [ starts a statement, not a member key.
      const ho = prev === ")" ? openerBefore(code, b - 1) : -1;
      const header = prev === ")" && (ho < 0 || /^(?:if|while|for|with)$/.test(wordBefore(code, ho)));
      if (!header && /[\w$)\]"`]/.test(prev) && !declared && !/(?<![\w$.])(?:return|typeof|case|in|of|new|delete|void|throw|yield|await|else|do|instanceof|export|default)$/.test(before)) return false; // a member key
      if (declared || /^\s*(?:=(?![=>])|(?:of|in)(?![\w$]))/.test(after)) return true;
    } else {
      if (prev === "$") return false; // a template hole
      if (declared || /^\s*(?:=(?![=>])|(?:of|in)(?![\w$]))/.test(after)) return true;
      if (prev === "" || prev === ")" || prev === ">" || prev === ";" || prev === "{" || prev === "}" || /(?<![\w$.])(?:else|do|try|finally)$/.test(before)) return false; // a block
    }
    lo = o;
    hi = c + 1;
  }
  return true;
}

// Names that provably hold a number (or a symbol): every use of the name is a declaration or assignment of a number literal
// (a Symbol value for a symbol name), ++ / --, += or -= by a number literal that is not negative, or a plain read. Any other use
// drops it: a parameter, a catch or destructured binding, a for-of or for-in target, a spread, a shorthand key, a parenthesized
// target, a compound or logical assignment, an assignment of anything else, or a with statement anywhere in the file. A name is read
// only when a computed key names it, and every use is read (the steps are charged to the file's budget).
interface NumericNames {
  has(n: string, at: number): boolean;
}
// A name's reading: false when some use drops it; otherwise the spans where a parameter of that name shadows it (the body of the
// function the parameter belongs to). A key inside such a span names the parameter, not the counter.
type NameReading = false | Spans;
// Body spans indexed for a point query: sorted by start, with the running maximum of the ends, so "is at inside a span" is one
// binary search however many spans there are.
class Spans {
  private starts: number[] = [];
  private ends: number[] = [];
  private maxEnd: number[] = [];
  private pending: Array<[number, number]> = [];
  private active = -1; // the largest end among spans that start before the last point asked for in order
  add(a: number, b: number): void {
    let k = this.pending.length;
    this.pending.push([a, b]);
    while (k > 0 && this.pending[k - 1]![0] > a) {
      jsStep(1);
      this.pending[k] = this.pending[k - 1]!;
      k--;
    }
    this.pending[k] = [a, b];
  }
  // For the uses of one name, read in increasing order while spans are still added (each new span starts after its use).
  coversInOrder(p: number): boolean {
    let k = 0;
    while (k < this.pending.length && this.pending[k]![0] < p) {
      jsStep(1);
      this.seal(this.pending[k]!);
      k++;
    }
    if (k > 0) this.pending.splice(0, k);
    return this.active > p;
  }
  private seal([a, b]: [number, number]): void {
    this.starts.push(a);
    this.ends.push(b);
    this.active = Math.max(this.active, b);
    this.maxEnd.push(this.active);
  }
  // Any point, once every span is added.
  covers(at: number): boolean {
    if (this.pending.length > 0) {
      jsStep(this.pending.length);
      for (const sp of this.pending) this.seal(sp);
      this.pending = [];
    }
    let lo = 0;
    let hi = this.starts.length - 1;
    let last = -1;
    while (lo <= hi) {
      jsStep(1);
      const mid = (lo + hi) >> 1;
      if (this.starts[mid]! < at) {
        last = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return last >= 0 && this.maxEnd[last]! > at;
  }
}
const NUMERIC_SEED = /(?<![\w$.])(?:(?:let|var|const)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:-?\d|Symbol\b)|for\s*\(\s*([A-Za-z_$][\w$]*)\s*=\s*-?\d)/g;
function numericNames(code: string, trust: Map<string, boolean>): NumericNames {
  if (/(?<![\w$.])with\s*\(/.test(code)) return { has: () => false };
  const seeds = new Set<string>();
  jsStep(code.length);
  for (const m of code.matchAll(NUMERIC_SEED)) seeds.add((m[1] ?? m[2])!);
  const known = new Map<string, NameReading>();
  return {
    has(n: string, at: number): boolean {
      if (!seeds.has(n)) return false;
      let v = known.get(n);
      if (v === undefined) known.set(n, (v = mainNumeric(code, n, trust) ? numericName(code, n, trust) : false));
      return v !== false && !v.covers(at);
    },
  };
}
// "loose" reads a name used only as the value of another counter's declaration: there a plain assignment of a number is allowed
// too (main never reads declaration values, so this cannot hold less than main). Names already being read are taken as numbers
// (a counter set from another that is set from it), and the chain stops after four names.
// Main's reading of a counter (a let/var/const or for header set to a number literal or a Symbol, and no more assignments than
// declarations plus steps by a number literal). A name is read as a number only when this also takes it as one, so a mistake in
// the finer reading below (a parameter's body span, say) can hold more than main but never less.
function mainNumeric(code: string, n: string, trust: Map<string, boolean>): boolean {
  let names = mainCounters.get(trust);
  if (names === undefined) mainCounters.set(trust, (names = mainCounterNames(code)));
  return names.has(n);
}
const mainCounters = new WeakMap<Map<string, boolean>, Set<string>>();
// Main's counters in one pass per pattern: seeded names whose assignments are no more than their declarations and steps by a number.
function mainCounterNames(code: string): Set<string> {
  jsStep(8 * code.length);
  const seeded = new Set<string>();
  for (const m of code.matchAll(/(?<![\w$.])(?:for\s*\(\s*)?(?:let|var|const)\s+([A-Za-z_$][\w$]*)\s*=\s*-?\d[\d._]*\s*(?=[;,\n)])/g)) seeded.add(m[1]!);
  for (const m of code.matchAll(/\bfor\s*\(\s*([A-Za-z_$][\w$]*)\s*=\s*-?\d/g)) seeded.add(m[1]!);
  for (const m of code.matchAll(/(?<![\w$.])(?:let|var|const)\s+([A-Za-z_$][\w$]*)\s*=\s*Symbol\b/g)) seeded.add(m[1]!);
  if (seeded.size === 0) return seeded;
  const count = (re: RegExp) => {
    const c = new Map<string, number>();
    for (const m of code.matchAll(re)) if (seeded.has(m[1]!)) c.set(m[1]!, (c.get(m[1]!) ?? 0) + 1);
    return c;
  };
  const assigned = count(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?:=(?!=)|[-+*/%]=)/g);
  const declared = count(/(?<![\w$.])(?:let|var|const)\s+([A-Za-z_$][\w$]*)\s*=/g);
  const forSet = count(/\bfor\s*\(\s*([A-Za-z_$][\w$]*)\s*=/g);
  const byNumber = count(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*[-+]=\s*\d/g);
  for (const n of [...seeded]) if ((assigned.get(n) ?? 0) > (declared.get(n) ?? 0) + (forSet.get(n) ?? 0) + (byNumber.get(n) ?? 0)) seeded.delete(n);
  return seeded;
}
function numericName(code: string, n: string, trust: Map<string, boolean>, loose = false, assuming: ReadonlySet<string> = new Set()): NameReading {
  const reading = new Set(assuming).add(n);
  const numberAt = (v: number) => valueAt(code, v, NUMBER_AT) || lengthValueAt(code, v, trust) || nameValueAt(code, v, trust, reading);
  let set = false; // a loose name needs a declaration of its own: a name the file never sets is a global of unknown value
  let symbolName: boolean | undefined;
  const shadows = new Spans();
  for (const p of usesOf(code, n)) {
    jsStep(64);
    if (shadows.coversInOrder(p)) continue; // the parameter's own uses
    if (p >= 3 && code.startsWith("/0/", p - 3) && /^[dgimsuyv]+$/.test(n)) continue; // the flags of a regular expression
    // A plain parameter (function f(a, i) {...}, (i) => ...): it shadows the name only in that function's body.
    const span = parameterBody(code, p, p + n.length) ?? patternBody(code, p, p + n.length);
    if (span !== undefined) {
      shadows.add(span[0], span[1]);
      continue;
    }
    const q = p + n.length;
    if (p > 0 && code[p - 1] === ".") {
      if (code.slice(Math.max(0, p - 3), p) === "...") return false;
      continue; // o.n is another name
    }
    let b = p;
    while (b > 0 && /\s/.test(code[b - 1]!)) b--;
    jsStep(p - b);
    const prev = b > 0 ? code[b - 1]! : "";
    const before = code.slice(Math.max(0, b - 16), b);
    // What follows the name, read from its first token whatever whitespace comes first (a cut window must never end in blanks).
    let qa = q;
    while (qa < code.length && /\s/.test(code[qa]!)) qa++;
    jsStep(qa - q);
    const after = code.slice(qa, qa + 24);
    if ((prev === "{" || prev === ",") && /^:/.test(after)) continue; // a key { n: ... } names a property, not the variable
    // A logical assignment (i &&= k, i ??= k), or a parenthesized target ((i) = k, for ((i) of a)).
    if (/^(?:&&|\|\||\?\?)=/.test(after)) return false;
    if (prev === "(" && code[qa] === ")") {
      let k = qa;
      while (code[k] === ")") {
        k++;
        while (k < code.length && /\s/.test(code[k]!)) k++;
      }
      jsStep(k - qa);
      if (/^(?:=(?![=>])|(?:\*\*|<<|>>>?|&&|\|\||\?\?|[-+*/%&|^])=|(?:of|in)(?![\w$]))/.test(code.slice(k, k + 4))) return false;
    }
    let ok = false;
    let direct = false;
    const eq = /^=(?![=>])/.exec(after);
    if (eq) {
      const v = qa + 1;
      const declared = /(?<![\w$.])(?:let|var|const)$/.test(before);
      direct = declared || (prev === "(" && /^(?:for|await)$/.test(wordBefore(code, b - 1)));
      if (!direct && !loose) ok = false; // only a declaration or a for header sets it: a later plain assignment drops the name
      else if (numberAt(v) && symbolName !== true) {
        ok = true;
        set ||= direct;
        symbolName = false;
      } else if (declared && trustedCached(trust, code, "Symbol") && valueAt(code, v, SYMBOL_AT) && symbolName !== false) {
        ok = true;
        symbolName = true;
      }
    } else if (/^(?:\*\*|<<|>>>?|[*/%&|^])=/.test(after)) {
      // i |= 1, i <<= 2, i **= 2, i *= 2: arithmetic or bitwise on a number by a number literal keeps a number.
      ok = valueAt(code, qa + /^(?:\*\*|<<|>>>?|[*/%&|^])=/.exec(after)![0].length, STEP_AT) && symbolName !== true;
    } else if (/^[-+]=/.test(after)) {
      // Tested before ++ / -- so that `y--\ni += k` reads the += (ASI ends the line after y--).
      ok = valueAt(code, qa + 2, STEP_AT) && symbolName !== true;
    } else if (/^(?:\+\+|--)/.test(after) || /(?:\+\+|--)$/.test(before)) ok = true;
    else if ((qa >= code.length || /^(?:[;,)\]}<>+\-*/%&|^?:]|[!=]==?|(?:in|instanceof)(?![\w$])|\.\s*(?:toString|toFixed|toPrecision|toExponential|toLocaleString|valueOf)\s*\()/.test(after)) || valueEnds(code, q)) {
      ok = !forHeadTarget(code, b); // for (i in o), for (let i of a): a target, not a read
    }
    if (ok && !direct && inBinding(code, p, q)) ok = false;
    if (!ok) return false;
  }
  if (loose && !set) return false;
  return shadows;
}

// A key that is a number (or a symbol) for sure: digits, a counter, the length of a fixed array, Math.* of the global Math, a
// Symbol value of the global Symbol, and arithmetic on those.
function numericKey(key: string, nums: NumericNames, code: string, trust: Map<string, boolean>, at: number): boolean {
  jsStep(key.length);
  if (/^Symbol\s*(?:\(\s*(?:""|\d+)?\s*\)|\.\s*for\s*\(\s*""\s*\)|\.\s*[A-Za-z_$][\w$]*)$/.test(key) && trustedCached(trust, code, "Symbol")) return true;
  let flat = key.replace(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*length(?![\w$])/g, (all, x: string) => (lengthNumber(code, x, trust) ? "0" : all));
  if (/(?<![\w$.])Math\s*\./.test(flat) && trustedCached(trust, code, "Math")) flat = flat.replace(/(?<![\w$.])Math\s*\.\s*[A-Za-z]+\s*\(/g, "(");
  if (!/^[\w$\s+\-*/%()]+$/.test(flat)) return false;
  return (flat.match(/[A-Za-z_$][\w$]*/g) ?? []).every((id) => nums.has(id, at));
}

// True when a computed member access whose key is not a number or one plain string literal is then called, indexed again or
// used with new: x[k](...), x[k][j], new x[k]. Any value reaches Function through ""["con"+"structor"]["con"+"structor"](...)(),
// so such a chain can run what the text never spells. A plain read (arr[i], obj[key] as a value) is not a chain.
// "code" has no strings or comments: a string is "" and a key built from strings is more than that.
function computedCallChain(code: string): boolean {
  let nums: NumericNames | undefined;
  let index: BracketPairs | undefined; // built once per scan, only when a member needs it
  const trust = new Map<string, boolean>();
  const numeric = (key: string, at: number) => {
    nums ??= numericNames(code, trust);
    return numericKey(key, nums, code, trust, at);
  };
  for (let i = code.indexOf("["); i >= 0; i = code.indexOf("[", i + 1)) {
    let j = i;
    while (j > 0 && /\s/.test(code[j - 1]!)) j--;
    const prev = j > 0 ? code[j - 1]! : "";
    // o?.[k] is a member access like o[k]; so is function(){}[k], class{}[k] or ({})[k] after a brace that closes a value.
    const optional = prev === "." && code[j - 2] === "?";
    if (!optional && !/[\w$)\]}"'`\u0080-\uffff]/.test(prev)) continue;
    if (!optional && BEFORE_ARRAY.test(code.slice(Math.max(0, j - 12), j))) continue;
    if (!optional && /(?<![\w$.])of$/.test(code.slice(Math.max(0, j - 3), j)) && FOR_OF_HEAD.test(code.slice(Math.max(0, j - 256), j))) continue;
    const ix = (index ??= bracketPairs(code));
    if (prev === "}" && !braceValue(code, ix, j - 1)) continue;
    const end = ix.closer[i]!;
    if (end < 0 || code[end] !== "]") return true;
    // The key text is read only when it is short or a chain needs it, so nested brackets cost no copy per level.
    let keyText: string | undefined;
    const keyOf = () => {
      if (keyText === undefined) {
        jsStep(end - i);
        keyText = code.slice(i + 1, end).trim();
      }
      return keyText;
    };
    // A key of at most 64 characters that is a number or an empty string (a quoted literal reads as one in this text), whatever
    // blanks pad it.
    let ks = i + 1;
    let ke = end;
    while (ks < ke && /\s/.test(code[ks]!)) ks++;
    while (ke > ks && /\s/.test(code[ke - 1]!)) ke--;
    jsStep(ks - i + end - ke);
    if (ke - ks <= 64) {
      const lit = code.slice(ks, ke);
      if (/^\d+$/.test(lit) || lit === '""') continue;
    }
    let e = end + 1;
    while (e < code.length && /\s/.test(code[e]!)) e++;
    jsStep(e - end);
    const next = code[e];
    let chained = next === "(" || next === "[" || (next === "?" && optionalCallOrIndex(code, e) !== "") || /(?<![\w$.])new\s+[\w$.\s]*$/.test(code.slice(Math.max(0, j - 80), i));
    // A tagged template (o[k]`...`, a string in this text), .call / .apply / .bind and the base of a class (class A extends o[k] {}).
    if (!chained) chained = next === "`" || next === '"' || callMethodAt(code, e) || (next === "{" && inExtendsHead(code, memberStart(code, ix, i)));
    if (chained) {
      if (numeric(keyOf(), i)) continue;
      return true;
    }
    // A callee in grouping parentheses: (o[k])(...), (0, o[k])(...), (o[k] || f)(...), (c ? o[k] : f)(...), new (o[k]).
    if (groupedCallee(code, ix, i, e, numeric) && !numeric(keyOf(), i)) return true;
  }
  if (code.indexOf("[") < 0) return false; // no computed member, nothing to store
  return storedCallee(code, numeric, (index ??= bracketPairs(code)));
}

// A computed member stored in a name and called later: const f = function () {}[k]; f("return 1")(). A name set from a value that holds
// a computed member whose key is not a number (also o?.[k], and inside an array or a group: [o[k]], (o[k] || g)) is a computed callee;
// so is every name of a pattern that takes a computed key (const { [k]: f } = o) or whose value holds one (const [g] = [o[k]]), and a name
// whose value mentions one (up to four hops, and a fifth is a hold). Calling it is a computed call: f(...), f?.(...), f[...](...)
// whatever the key (a[0](...), f["call"](...)), a tagged template, new f, f.call / apply / bind, a group that passes it through and is
// called ((f), (0, f), (f || g), (c ? f : g), read as for a computed member), and f as the first argument of call.call, apply.call, Reflect.apply, Reflect.construct or a
// name set from one. A function or arrow value is the function: it is read only for its result (the expression of an arrow, each
// return expression of a block, what follows a function's body) and there only for names that are already computed callees (a
// wrapper () => f), at the expression's own depth, never for a computed member of its own; only a member taken right after a function's
// body (function () {}[k]) counts. Each read is charged.
const NAME = String.raw`[\p{ID_Start}_$][\p{ID_Continue}$\u200c\u200d]*`;
const NOT_IN_NAME = String.raw`(?<![\p{ID_Continue}$\u200c\u200d.])`;
const STORE_AT = new RegExp(String.raw`${NOT_IN_NAME}(${NAME})\s*(?:\?\?|\|\||&&)?=(?![=>])`, "gu");
const ANY_NAME = new RegExp(String.raw`${NOT_IN_NAME}${NAME}`, "gu");
// A name written as a use: a member's name after a dot is not one, but a spread after three dots is.
const USE_NAME = new RegExp(String.raw`(?<![\p{ID_Continue}$\u200c\u200d])(?<!(?<!\.\.)\.)${NAME}`, "gu");
const CALL_AT_END = new RegExp(String.raw`(${NAME})\s*\(\s*$`, "u");
const PATTERN_END = /[\]}]\s*=(?![=>])/g;
const ARROW_VALUE = /^(?:async\s+)?(?:\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>/;
const FUNCTION_VALUE = /^(?:async\s+)?(?:function|class)(?![\w$])/;
// A reference to call or apply (also Reflect.apply, or call or apply bound to one): a name set from it runs its first argument.
const INVOKER_REF = String.raw`(?:(?:[\w$]+\s*\.\s*)*(?:call|apply)|Reflect\s*\.\s*(?:apply|construct))`;
const INVOKER_VALUE = new RegExp(String.raw`^(?:${INVOKER_REF}|${INVOKER_REF}\s*\.\s*bind\s*\(\s*${INVOKER_REF}\s*\))$`);
const INVOKER_PATTERN_VALUE = /^(?:Reflect|Function\s*\.\s*prototype)$/;
const FIRST_ARGUMENT_OF = /(?:\b(?:call|apply)\s*\.\s*(?:call|apply|bind)|Reflect\s*(?:\.\s*(?:apply|construct)|\[\s*""\s*\]))\s*\(\s*$/;
const OPERAND_END = /[\w$)\]}"'`\u0080-\uffff]/;
// A [ after one of these starts an array, not a member (BEFORE_ARRAY, and the words that open a binding or a for-of head).
const ARRAY_AFTER = /(?:^|[^\w$.])(?:return|typeof|case|in|new|delete|void|throw|else|do|instanceof|export|default|const|let|var|of|yield|await)$/;
interface Store {
  names: string[];
  from: number; // the value, read for a computed member
  end: number;
  idFrom: number; // the text read for names that are already computed callees
  idTo: number;
  tainted: boolean;
  fn: boolean; // the value is a function or class: what follows its body is a member taken from it
  pattern: boolean;
  at: number; // where the store is written
  kind: 0 | 1 | 2; // 0 a plain value, 1 an arrow, 2 a function or class
  bodyFrom: number; // the body of a function or arrow: its first character (the brace of a block)
  bodyTo: number; // its end (the closing brace of a block)
  block: boolean;
}
interface ValueRange {
  from: number;
  end: number;
  idFrom: number;
  idTo: number;
  fn: boolean;
  kind: 0 | 1 | 2;
  bodyFrom: number;
  bodyTo: number;
  block: boolean;
}
function storedCallee(code: string, numeric: (key: string, at: number) => boolean, ix: BracketPairs): boolean {
  jsStep(code.length);
  const computedKey = (key: string, at: number) => {
    const t = key.trim();
    return !(t === '""' || (t.length <= 64 && /^\d+$/.test(t)) || numeric(t, at));
  };
  // A computed member with a key that is not provably a number in [from, end).
  // The block body that closes at c is a function that is only handed on (TypeScript and Babel helpers: x || function () { ... m[k] ... }),
  // not one that is called at once: what follows it, or what follows a grouping parenthesis around it (also one operand of a group:
  // (c ? function () {} : g)()), is not ( . [ a string, a backtick or ?., and it is not the operand of new.
  const invokedAfter = (at: number): boolean => {
    let j = at;
    while (j < code.length && /\s/.test(code[j]!)) j++;
    jsStep(j - at + 1);
    const ch = code[j];
    return ch === "(" || ch === "." || ch === "[" || ch === "`" || ch === '"' || ch === "'" || (ch === "?" && code[j + 1] === ".");
  };
  const isCallParen = (o: number): boolean => {
    let b = o;
    while (b > 0 && /\s/.test(code[b - 1]!)) b--;
    jsStep(o - b + 1);
    return b > 0 && OPERAND_END.test(code[b - 1]!) && !/^(?:return|typeof|void|delete|new|in|of|instanceof|case|throw|else|do|yield|await)$/.test(wordBefore(code, o));
  };
  const handedOn = (i: number, c: number): boolean => {
    if (invokedAfter(c + 1) || wordBefore(code, i) === "new") return false;
    for (let o = ix.inner[i]!; o >= 0 && code[o] === "(" && !isCallParen(o); o = ix.inner[o]!) {
      jsStep(8);
      const q = ix.closer[o]!;
      if ((q >= 0 && invokedAfter(q + 1)) || wordBefore(code, o) === "new") return false;
    }
    return true;
  };
  // The closing brace of a function or arrow with a block body that starts at i and is only handed on, or -1.
  const handedOnBody = (i: number, end: number): number => {
    if (!((code[i] === "f" && code.startsWith("function", i) && (i === 0 || !/[\w$.]/.test(code[i - 1]!)) && !/[\w$]/.test(code[i + 8] ?? "")) || (code[i] === "=" && code[i + 1] === ">"))) return -1;
    let k = i + (code[i] === "f" ? 8 : 2);
    if (code[i] === "f") {
      for (; k < end && k < i + 4096; k++) {
        if (code[k] === "(") {
          const c = ix.closer[k];
          if (c === undefined || c < 0) break;
          k = c;
        } else if (code[k] === "{") break;
      }
      jsStep(k - i);
    } else {
      while (k < end && /\s/.test(code[k]!)) k++;
    }
    const c = code[k] === "{" ? ix.closer[k]! : -1;
    return c > k && c < end && handedOn(i, c) ? c : -1;
  };
  // A plain value's text with the bodies of the functions it hands on left out.
  const plainText = (from: number, end: number): string => {
    jsStep(end - from);
    let out = "";
    let at = from;
    for (let i = from; i < end; i++) {
      const c = handedOnBody(i, end);
      if (c < 0) continue;
      out += code.slice(at, i) + " ";
      at = c + 1;
      i = c;
    }
    return out + code.slice(at, end);
  };
  const holdsComputed = (from: number, end: number, fn: boolean): boolean => {
    for (let i = from; i < end; i++) {
      // A function or arrow with a block body that is handed on is read for neither its members nor its names here.
      const body = handedOnBody(i, end);
      if (body >= 0) {
        i = body;
        continue;
      }
      if (code[i] !== "[") continue;
      jsStep(8);
      let j = i;
      while (j > from && /\s/.test(code[j - 1]!)) j--;
      const optional = code[j - 1] === "." && code[j - 2] === "?";
      if (!optional && !(fn && j <= from) && (j <= from || !OPERAND_END.test(code[j - 1]!) || ARRAY_AFTER.test(code.slice(Math.max(0, j - 12), j)))) continue;
      const c = ix.closer[i]!;
      if (c < 0 || code[c] !== "]" || computedKey(code.slice(i + 1, c), i)) return true;
    }
    return false;
  };
  // The value that starts at "from": a ValueRange: where to read for a member and where it ends, where to read for names and where that ends, whether it is a function, and its body.
  const plain = (a: number, b: number, c: number, d: number, fn = false): ValueRange => ({ from: a, end: b, idFrom: c, idTo: d, fn, kind: 0, bodyFrom: 0, bodyTo: 0, block: false });
  const valueRange = (from: number): ValueRange => {
    let p = from;
    while (p < code.length && /\s/.test(code[p]!)) p++;
    jsStep(p - from + 1);
    const arrow = ARROW_VALUE.exec(code.slice(p, p + 200));
    if (arrow !== null) {
      const idTo = valueEnd(code, p, true);
      let bodyFrom = p + arrow[0].length;
      while (bodyFrom < idTo && /\s/.test(code[bodyFrom]!)) bodyFrom++;
      const block = code[bodyFrom] === "{" && ix.closer[bodyFrom]! >= 0;
      return { ...plain(p, p, p, idTo), kind: 1, bodyFrom, bodyTo: block ? ix.closer[bodyFrom]! : idTo, block };
    }
    if (FUNCTION_VALUE.test(code.slice(p, p + 16))) {
      let k = p;
      for (; k < code.length && k < p + 4096; k++) {
        const ch = code[k]!;
        if (ch === "(") {
          const c = ix.closer[k]!;
          if (c < 0) return plain(p, p, p, p);
          k = c;
        } else if (ch === "{") break;
      }
      jsStep(k - p);
      const b = code[k] === "{" ? ix.closer[k]! : -1;
      if (b < 0) return plain(p, p, p, p);
      const after = b + 1;
      const fnRange = (end: number): ValueRange => ({ ...plain(after, end, p, end, true), kind: 2, bodyFrom: k, bodyTo: b, block: true });
      // A function with no semicolon after it ends at its closing brace when the next line does not continue it.
      let n = after;
      while (n < code.length && /[ \t]/.test(code[n]!)) n++;
      jsStep(n - after + 1);
      if (LINE_END.test(code[n] ?? "")) {
        let m = n;
        while (m < code.length && /\s/.test(code[m]!)) m++;
        jsStep(m - n);
        if (m >= code.length || !CONTINUES.test(code.slice(m, m + 12))) return fnRange(after);
      }
      const end = valueEnd(code, after, true);
      return fnRange(end);
    }
    const end = valueEnd(code, p, true);
    return plain(p, end, p, end);
  };
  const stores: Store[] = [];
  for (const m of code.matchAll(STORE_AT)) {
    jsStep(16);
    stores.push({ names: [m[1]!], ...valueRange(m.index + m[0].length), tainted: false, pattern: false, at: m.index });
  }
  for (const m of code.matchAll(PATTERN_END)) {
    jsStep(16);
    const close = m.index;
    const o = ix.opener[close]!;
    if (o < 0) continue;
    let t = o;
    while (t > 0 && /\s/.test(code[t - 1]!)) t--;
    const keyword = /^(?:const|let|var)$/.test(wordBefore(code, o));
    if (!keyword && t > 0 && OPERAND_END.test(code[t - 1]!)) continue; // a member assignment (a[0] = v), not a pattern
    const names = code.slice(o, close + 1).match(ANY_NAME) ?? [];
    jsStep(close - o + 1);
    let keyed = false;
    if (code[o] === "{") {
      for (let i = o + 1; i < close && !keyed; i++) {
        if (code[i] !== "[") continue;
        let j = i;
        while (j > o && /\s/.test(code[j - 1]!)) j--;
        if (code[j - 1] !== "{" && code[j - 1] !== ",") continue;
        const c = ix.closer[i]!;
        if (c < 0 || computedKey(code.slice(i + 1, c), i)) keyed = true;
        else i = c;
      }
    }
    stores.push({ names, ...valueRange(close + m[0].length), tainted: keyed, pattern: true, at: o });
  }
  const tainted = new Set<string>();
  const invokers = new Set<string>();
  for (const st of stores) {
    jsStep(st.end - st.from + 1);
    if (!st.tainted && st.end > st.from && holdsComputed(st.from, st.end, st.fn)) st.tainted = true;
    if (st.tainted) for (const n of st.names) tainted.add(n);
    if (st.idTo > st.idFrom) {
      jsStep(Math.min(st.idTo - st.idFrom, 300));
      const text = code.slice(st.idFrom, Math.min(st.idTo, st.idFrom + 300)).trim();
      if (INVOKER_VALUE.test(text)) for (const n of st.names) invokers.add(n);
      else if (st.pattern && INVOKER_PATTERN_VALUE.test(text)) for (const n of st.names) if (/^(?:apply|call|construct)$/.test(n)) invokers.add(n);
    }
  }
  if (tainted.size === 0) return false;
  // A name set from a name that is one: up to four hops, and a fifth is a hold.
  // The names a store's value hands on. A plain value: every name in it. A function or arrow is read for its result only: the
  // expression of an arrow, each return expression of a block, and what follows a function's body (a member taken from it), at the
  // expression's own depth, leaving out the arguments of calls, braces, names followed by a call and names stored inside the body, and its own name and parameters (in the result of its body).
  const order = stores.map((_, i) => i).sort((a, b) => stores[a]!.at - stores[b]!.at);
  const NAME_Y = new RegExp(NAME, "uy");
  const skipGroup = (i: number, end: number): number => {
    const c = ix.closer[i]!;
    return c > i && c < end ? c : i;
  };
  // The names a function head binds: its own name and its parameters (also inside patterns), not the keys of an object pattern and not
  // the default values. A name with a default or a pattern value in the head is left in: it may be set from a computed member.
  const bindingNames = (st: Store): Set<string> => {
    const names = new Set<string>();
    const end = st.bodyFrom;
    jsStep(end - st.idFrom + 1);
    const target = (a: number, b: number): void => {
      let x = a;
      while (x < b && /\s/.test(code[x]!)) x++;
      if (code.startsWith("...", x)) x += 3;
      while (x < b && /\s/.test(code[x]!)) x++;
      const ch = code[x];
      if (ch === "{" || ch === "[") {
        const c = ix.closer[x]!;
        if (c > x && c < b) items(x + 1, c, ch === "{");
        return;
      }
      NAME_Y.lastIndex = x;
      const m = NAME_Y.exec(code);
      if (m !== null && x + m[0].length <= b) names.add(m[0]);
    };
    const item = (a: number, b: number, braces: boolean): void => {
      let eq = -1;
      let colon = -1;
      for (let i = a; i < b; i++) {
        const ch = code[i]!;
        if (ch === "(" || ch === "[" || ch === "{") i = skipGroup(i, b);
        else if (ch === "=" && code[i + 1] !== "=" && code[i + 1] !== ">" && eq < 0) eq = i;
        else if (ch === ":" && braces && colon < 0 && eq < 0) colon = i;
      }
      target(colon >= 0 ? colon + 1 : a, eq >= 0 ? eq : b);
    };
    const items = (a: number, b: number, braces: boolean): void => {
      let from = a;
      for (let i = a; i <= b; i++) {
        if (i < b) {
          const ch = code[i]!;
          if (ch === "(" || ch === "[" || ch === "{") i = skipGroup(i, b);
          if (code[i] !== ",") continue;
        }
        item(from, i, braces);
        from = i + 1;
      }
    };
    let i = st.idFrom;
    const skipWs = () => {
      while (i < end && /\s/.test(code[i]!)) i++;
    };
    if (/^async(?![\w$])/.test(code.slice(i, i + 6))) i += 5;
    skipWs();
    if (st.kind === 1) {
      if (code[i] === "(") {
        const c = ix.closer[i]!;
        if (c > i && c < end) items(i + 1, c, false);
      } else target(i, end);
    } else {
      // function name(...) or class Name: the name, then the parameters
      for (let k = 0; k < 4 && i < end; k++) {
        skipWs();
        if (code[i] === "(" || code[i] === "{" || code[i] === "*") {
          if (code[i] === "*") i++;
          if (code[i] !== "(") continue;
          break;
        }
        NAME_Y.lastIndex = i;
        const m = NAME_Y.exec(code);
        if (m === null) break;
        i += m[0].length;
        if (m[0] === "function" || m[0] === "class" || m[0] === "async") continue;
        if (m[0] === "extends") break;
        names.add(m[0]);
      }
      skipWs();
      if (code[i] === "(") {
        const c = ix.closer[i]!;
        if (c > i && c < end) items(i + 1, c, false);
      }
    }
    // A name with a default or a pattern value in the head (a store there) is never dropped: it may be set from a computed member.
    let lo = 0;
    let hi = order.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (stores[order[mid]!]!.at < st.idFrom) lo = mid + 1;
      else hi = mid;
    }
    for (let x = lo; x < order.length && stores[order[x]!]!.at < end; x++) {
      const other = stores[order[x]!]!;
      jsStep(1 + other.names.length);
      for (const n of other.names) names.delete(n); // tainted now or by a later hop: a name with a default stays a callee
    }
    return names;
  };
  const resultNames = (st: Store): string[] => {
    const parts: [number, number, boolean][] = [];
    if (st.block) {
      jsStep(st.bodyTo - st.bodyFrom + 1);
      for (const m of code.slice(st.bodyFrom + 1, st.bodyTo).matchAll(/(?<![\w$.])return(?![\w$])/g)) {
        const a = st.bodyFrom + 1 + m.index + m[0].length;
        let e = a;
        while (e < st.bodyTo) {
          const ch = code[e]!;
          if (ch === ";" || ch === "}" || ch === ")" || ch === "]") break;
          if (ch === "(" || ch === "[" || ch === "{") {
            const c = ix.closer[e]!;
            if (c < 0) break;
            e = c + 1;
            continue;
          }
          if (ch === "\n") {
            let q = e;
            while (q < st.bodyTo && /\s/.test(code[q]!)) q++;
            if (q >= st.bodyTo || !CONTINUES.test(code.slice(q, q + 12))) break;
            e = q;
            continue;
          }
          e++;
        }
        jsStep(e - a + 1);
        parts.push([a, e, false]);
      }
    } else if (st.kind === 1) parts.push([st.bodyFrom, st.idTo, false]);
    if (st.kind === 2) parts.push([st.bodyTo + 1, st.idTo, true]); // what follows the body: a member taken from the function
    const texts = ["", ""]; // the result of the body, and what follows it
    for (const [a, e, tail] of parts) {
      let text = "";
      jsStep(e - a + 1);
      for (let i = a; i < e; i++) {
        const ch = code[i]!;
        if (ch === "(" || ch === "{") {
          const c = ix.closer[i]!;
          if (c < 0) {
            text += ch;
            continue;
          }
          let b = i;
          while (b > a && /\s/.test(code[b - 1]!)) b--;
          // Call arguments and braces are not the result; a grouping parenthesis is read.
          if (ch === "(" && (b <= a || !OPERAND_END.test(code[b - 1]!))) {
            text += " ";
            continue;
          }
          text += ch === "(" ? "()" : " ";
          i = c;
          continue;
        }
        text += ch;
      }
      texts[tail ? 1 : 0] += text + " ";
    }
    const inside = new Set<string>();
    // The function's own name and parameters are its locals in the result of its body: a parameter that shares a name with a computed
    // callee elsewhere is not one, unless its own default holds a computed member (a tainted store in the head).
    const params = st.kind === 0 ? new Set<string>() : bindingNames(st);
    if (st.kind !== 0) {
      let lo = 0;
      let hi = order.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (stores[order[mid]!]!.at < st.bodyFrom) lo = mid + 1;
        else hi = mid;
      }
      for (let x = lo; x < order.length && stores[order[x]!]!.at < st.bodyTo; x++) {
        jsStep(1 + stores[order[x]!]!.names.length);
        for (const n of stores[order[x]!]!.names) inside.add(n);
      }
    }
    const out: string[] = [];
    texts.forEach((text, which) => {
      for (const m of text.matchAll(ANY_NAME)) {
        if (inside.has(m[0]) || (which === 0 && params.has(m[0]))) continue;
        if (/^\s*\(/.test(text.slice(m.index + m[0].length, m.index + m[0].length + 8))) continue;
        out.push(m[0]);
      }
    });
    return out;
  };
  const ids = stores.map((st) => {
    if (st.tainted || st.idTo <= st.idFrom) return null;
    if (st.kind !== 0) return resultNames(st);
    return plainText(st.idFrom, st.idTo).match(ANY_NAME) ?? [];
  });
  const grow = () => {
    let grew = false;
    stores.forEach((st, i) => {
      const list = ids[i];
      if (st.tainted || list === null || list === undefined) return;
      jsStep(list.length + 1);
      if (list.some((id) => tainted.has(id))) {
        st.tainted = true;
        for (const n of st.names) tainted.add(n);
        grew = true;
      }
    });
    return grew;
  };
  for (let hop = 0; hop < 4; hop++) if (!grow()) break;
  if (grow()) return true;
  // The places each tainted name is written in the text (a name with a non-ASCII letter is one too).
  const uses = new Map<string, number[]>();
  for (const m of code.matchAll(USE_NAME)) {
    if (!tainted.has(m[0]) && !invokers.has(m[0])) continue;
    let a = uses.get(m[0]);
    if (a === undefined) uses.set(m[0], (a = []));
    a.push(m.index);
  }
  for (const n of tainted) {
    for (const at of uses.get(n) ?? []) {
      jsStep(64);
      if (at > 0 && code[at - 1] === "." && !code.slice(Math.max(0, at - 3), at).startsWith("...")) continue;
      const w = wordBefore(code, at, true);
      if (w === "function" || w === "class") continue;
      if (w === "new") return true;
      const b = backOverSpace(code, at);
      const before = code.slice(Math.max(0, b - 48), b);
      if (FIRST_ARGUMENT_OF.test(before)) return true;
      const inv = CALL_AT_END.exec(before);
      if (inv !== null && invokers.has(inv[1]!)) return true;
      let q = at + n.length;
      while (q < code.length && /\s/.test(code[q]!)) q++;
      jsStep(q - at - n.length);
      let c = code[q];
      if (c === "(" || c === '"' || c === "`") return true;
      // f?.(...) is a call; f?.[...] is a member read like f[...]: it holds only when a call, a string or a template follows its bracket.
      if (c === "?") {
        const opt = /^\?\.\s*([(\[])/.exec(code.slice(q, q + 16));
        if (opt !== null && opt[1] === "(") return true;
        if (opt !== null) {
          q += opt[0].length - 1;
          c = "[";
        }
      }
      if (callMethodAt(code, q)) return true;
      if (c === "[") {
        // A chain of up to four members: after each closing bracket a call, ?.(, a string, a template or .call / .apply / .bind holds;
        // another [ or ?.[ is the next link.
        let open = q;
        for (let link = 0; link < 4; link++) {
          const e = ix.closer[open]!;
          if (e < 0) return true;
          let k = e + 1;
          while (k < code.length && /\s/.test(code[k]!)) k++;
          jsStep(k - e);
          if (code[k] === "(" || code[k] === '"' || code[k] === "`" || /^\?\.\s*\(/.test(code.slice(k, k + 16)) || callMethodAt(code, k)) return true;
          const opt = /^\?\.\s*\[/.exec(code.slice(k, k + 16));
          const next = code[k] === "[" ? k : opt !== null ? k + opt[0].length - 1 : -1;
          if (next < 0) break;
          open = next;
        }
      }
      if (groupedCallee(code, ix, at, q, numeric)) return true;
    }
  }
  return false;
}

// One pass over a text's brackets, kept for one scan (the shared bracket cache holds a few texts; adding this one would push out
// the texts the other readers use): each opener's closer and each closer's opener (-1 when none), and the innermost opener still
// open at each position (-1 at the top level). Charged to the budget.
interface BracketPairs {
  inner: Int32Array;
  closer: Int32Array;
  opener: Int32Array;
}
function bracketPairs(code: string): BracketPairs {
  jsStep(code.length);
  const inner = new Int32Array(code.length);
  const closer = new Int32Array(code.length).fill(-1);
  const opener = new Int32Array(code.length).fill(-1);
  const stack: number[] = [];
  for (let k = 0; k < code.length; k++) {
    inner[k] = stack.length > 0 ? stack[stack.length - 1]! : -1;
    const c = code.charCodeAt(k);
    if (c === 40 || c === 91 || c === 123) stack.push(k);
    else if (c === 41 || c === 93 || c === 125) {
      const o = stack.pop();
      if (o !== undefined) {
        closer[o] = k;
        opener[k] = o;
      }
    }
  }
  return { inner, closer, opener };
}

// .call( / .apply( / .bind( at "at", whatever whitespace sits between the words (the text has no comments).
const CALL_METHOD = /\??\.\s*(?:call|apply|bind)\s*(?:\?\.\s*)?\(/y;
function callMethodAt(code: string, at: number): boolean {
  if (code[at] !== "." && !(code[at] === "?" && code[at + 1] === ".")) {
    jsStep(1);
    return false;
  }
  CALL_METHOD.lastIndex = at;
  const hit = CALL_METHOD.test(code);
  if (hit) {
    jsStep(CALL_METHOD.lastIndex - at);
    return true;
  }
  // A miss still walked the blanks after the dot (and after the name): charge what it read.
  let k = at + (code[at] === "?" ? 2 : 1);
  while (k < code.length && /\s/.test(code[k]!)) k++;
  while (k < code.length && /[\w$]/.test(code[k]!)) k++;
  while (k < code.length && /\s/.test(code[k]!)) k++;
  jsStep(k - at + 1);
  return false;
}

// The index of the first non-space character at or before "at" - 1 plus one: "at" moved back over whitespace (charged).
function backOverSpace(code: string, at: number): number {
  let b = at;
  while (b > 0 && /\s/.test(code[b - 1]!)) b--;
  jsStep(at - b + 1);
  return b;
}

// Where the member expression whose last [ is at "at" starts: back over .name, ?.name, calls and indexes to its first name or
// bracketed primary ([].map[k] starts at the first [, a.b(c)[k] at a).
function memberStart(code: string, ix: BracketPairs, at: number): number {
  let k = at;
  for (;;) {
    const b = backOverSpace(code, k);
    const c = code[b - 1];
    if (c === ")" || c === "]") {
      const o = ix.opener[b - 1]!;
      if (o < 0) return b;
      k = o;
      continue;
    }
    if (c !== undefined && /[\w$]/.test(c)) {
      let a = b;
      while (a > 0 && /[\w$]/.test(code[a - 1]!)) a--;
      jsStep(b - a);
      // A keyword before a bracketed primary (extends [].map, return [x]) is not part of the member.
      if (/^(?:extends|return|typeof|void|delete|await|yield|throw|case|in|of|new|instanceof|else|do)$/.test(code.slice(a, b))) return k;
      const d = backOverSpace(code, a);
      if (code[d - 1] === "." && code[d - 2] !== ".") {
        k = code[d - 2] === "?" ? d - 2 : d - 1;
        continue;
      }
      return a;
    }
    if (c === "." && code[b - 2] === "?") {
      k = b - 2;
      continue;
    }
    return k;
  }
}

// The operand that starts at "start" can be the value of the group it sits in: it follows the group's ( or , or ? or : of a
// conditional, or || && ?? or a plain =. After typeof, void, !, a comparison or arithmetic its value is not the operand's.
function operandSlot(code: string, start: number): boolean {
  const b = backOverSpace(code, start);
  const c = code[b - 1] ?? "";
  if (c === "(" || c === "," || c === ":") return true;
  if (c === "?") return true; // a ternary branch, or the right side of ??
  if (c === "|") return code[b - 2] === "|";
  if (c === "&") return code[b - 2] === "&";
  if (c === "=") return !/[=!<>]/.test(code[b - 2] ?? "");
  if (/[\w$]/.test(c)) return wordBefore(code, b) === "await";
  return false;
}

// The token after the operand that ends right before "at" lets its value through to the group: ) ends the group, || or ?? keeps
// it when truthy or set, : ends the true branch of a conditional. A ? (it is the test), && (it is the left side) or another
// operator makes some other value the group's.
function passesThrough(code: string, at: number): boolean {
  const c = code[at];
  if (c === ")" || c === ":") return true;
  if (c === "|") return code[at + 1] === "|";
  if (c === "?") return code[at + 1] === "?";
  return false;
}

// The member whose [ is at "from" ends right before "after" (its next token): true when it is the value of a group of parentheses
// that is then called, tagged, indexed, used with .call / .apply / .bind or new, or is a class base, also through more groups
// ((o[k]) || f)(x). Not when the group is a call's arguments (f(o[k])(x) passes o[k] to f), and not when the member is the test of
// a conditional, the left side of &&, behind typeof or void, or only kept with an empty [] or {} default that is then indexed.
const CLIMBS = new WeakMap<BracketPairs, Map<number, boolean>>();
function groupedCallee(code: string, ix: BracketPairs, from: number, after: number, numeric: (key: string, at: number) => boolean): boolean {
  if (!passesThrough(code, after)) return false;
  let start = memberStart(code, ix, from);
  let at = after;
  // The climb from a group's opener up depends on that group alone (what follows it comes from the group's closer), so each level
  // above the first is read once: a member that reaches a level read before takes its answer.
  let climbed = CLIMBS.get(ix);
  if (climbed === undefined) CLIMBS.set(ix, (climbed = new Map()));
  const levels: number[] = [];
  const done = (r: boolean): boolean => {
    for (const l of levels) climbed!.set(l, r);
    return r;
  };
  for (let level = 0; ; level++) {
    jsStep(16);
    if (level > 0) {
      const known = climbed.get(start);
      if (known !== undefined) return done(known);
      levels.push(start);
    }
    if (!operandSlot(code, start)) return done(false);
    const o = ix.inner[start]!;
    if (o < 0 || code[o] !== "(") return done(false);
    const c = ix.closer[o]!;
    if (c < 0) return done(false);
    // Something after the member at the group's own depth discards it: a comma, or (after || or ??) a ? that makes it a test.
    const [lastComma, lastTest] = groupMarks(code, ix, o, c);
    if (lastComma > at) return done(false);
    if (code[at] !== ":" && code[at] !== ")" && lastTest > at) return done(false);
    const { e, next, call, index } = groupNext(code, ix, c);
    // A default after || or ?? that is an empty array or object, then read by name or indexed (defaultIndex): (cache[k] || [])[0]
    // and (cache[k] || [])?.[0] read the default's member, as main does. Called, also through .call / .apply / .bind or ?.(, or
    // indexed by another key and called (["call"](...)), it is the member that runs: ([].map[k] || [])(...).
    if ((code[at] === "|" || code[at] === "?") && !call && (index >= 0 ? defaultIndex(code, ix, index, numeric) : next === "." || (next === "?" && code[e + 1] === ".")) && emptyDefault(code, ix, at + 2, c)) return done(false);
    const verdict = groupVerdict(code, ix, o, e, next, call, index);
    if (verdict !== 0) return done(verdict === 1);
    start = o;
    at = e;
  }
}
// What the group at "o" (closing before e) does with a member climbing to it, read once per group, whatever the member: 1 the group
// is called or constructed (held), 2 it is not an operand (not held), 0 it passes the member on to what encloses it.
const GROUP_VERDICT = new WeakMap<BracketPairs, Map<number, number>>();
function groupVerdict(code: string, ix: BracketPairs, o: number, e: number, next: string | undefined, call: boolean, index: number): number {
  let byGroup = GROUP_VERDICT.get(ix);
  if (byGroup === undefined) GROUP_VERDICT.set(ix, (byGroup = new Map()));
  let v = byGroup.get(o);
  if (v !== undefined) return v;
  v = groupVerdictOf(code, ix, o, e, next, call, index);
  byGroup.set(o, v);
  return v;
}
function groupVerdictOf(code: string, ix: BracketPairs, o: number, e: number, next: string | undefined, call: boolean, index: number): number {
  const b = backOverSpace(code, o);
  const word = wordBefore(code, b);
  if (/^(?:new|extends)$/.test(word)) return 1; // new (o[k]), class A extends (o[k]) {}
  const keyword = /^(?:return|typeof|void|delete|await|yield|throw|case|in|of|else|do|instanceof|default)$/.test(word);
  const prev = b > 0 ? code[b - 1]! : "";
  // A call's arguments or a statement header; after an if / while / for / with header's ) a statement starts.
  if (!keyword && /[\w$)\]]/.test(prev) && !(prev === ")" && controlHeaderEnd(code, ix, b - 1))) return 2;
  if (/^(?:typeof|void|delete)$/.test(word)) return 2;
  if (next === "(" || next === "`" || next === '"' || call || index >= 0) return 1;
  if (next === "{" && inExtendsHead(code, o)) return 1;
  return passesThrough(code, e) ? 0 : 2;
}

// What follows the group's closer at "c", read once per group: the next token's place and character, whether it calls (( is
// read by the caller; .call / .apply / .bind, ?.( ) and where the [ of an index (also ?.[) opens, -1 when none. A long chain of
// members climbing to the same group reads it once.
interface GroupNext {
  e: number;
  next: string | undefined;
  call: boolean;
  index: number;
}
const GROUP_NEXT = new WeakMap<BracketPairs, Map<number, GroupNext>>();
function groupNext(code: string, ix: BracketPairs, c: number): GroupNext {
  let byGroup = GROUP_NEXT.get(ix);
  if (byGroup === undefined) GROUP_NEXT.set(ix, (byGroup = new Map()));
  let v = byGroup.get(c);
  if (v !== undefined) return v;
  let e = c + 1;
  while (e < code.length && /\s/.test(code[e]!)) e++;
  jsStep(e - c);
  let call = callMethodAt(code, e);
  let index = code[e] === "[" ? e : -1;
  if (!call && code[e] === "?") {
    const o = optionalCallOrIndex(code, e);
    call = o === "(";
    if (o === "[") index = code.indexOf("[", e);
  }
  byGroup.set(c, (v = { e, next: code[e], call, index }));
  return v;
}
// ?. then ( or [ at "at", whatever blanks follow the ?. : the opener, or "" when it is neither (?.name, or no ?. at all).
function optionalCallOrIndex(code: string, at: number): string {
  if (code[at] !== "?" || code[at + 1] !== ".") return "";
  let k = at + 2;
  while (k < code.length && /\s/.test(code[k]!)) k++;
  jsStep(k - at);
  return code[k] === "(" || code[k] === "[" ? code[k]! : "";
}
// The index whose [ is at "open" reads the default's member: its key is a number (numericKey), or what it reads is a plain value
// (not called, indexed or tagged after it, also past one .name: (map[a] || {})[b], (map[a] || {})[b].size, where ["call"](...)
// would run the member). Read once per index.
const DEFAULT_INDEX = new WeakMap<BracketPairs, Map<number, boolean>>();
function defaultIndex(code: string, ix: BracketPairs, open: number, numeric: (key: string, at: number) => boolean): boolean {
  let byOpen = DEFAULT_INDEX.get(ix);
  if (byOpen === undefined) DEFAULT_INDEX.set(ix, (byOpen = new Map()));
  let v = byOpen.get(open);
  if (v === undefined) {
    const close = ix.closer[open]!;
    if (close < 0) v = false;
    else {
      let n = close + 1;
      while (n < code.length && /\s/.test(code[n]!)) n++;
      jsStep(n - close);
      // One .name read after it is plain too, when nothing chains on (.prototype.constructor(...) or .call(...) would).
      const dot = /^(?:\?\.|\.)\s*[A-Za-z_$][\w$]*\s*/.exec(code.slice(n, n + 64));
      if (dot) {
        n += dot[0].length;
        jsStep(dot[0].length);
      }
      if (!/[([`".?]/.test(code[n] ?? "") || (code[n] === "?" && code[n + 1] !== ".")) v = true;
      else {
        jsStep(close - open);
        const key = code.slice(open + 1, close).trim();
        v = /^\d+$/.test(key) || numeric(key, open);
      }
    }
    byOpen.set(open, v);
  }
  return v;
}
// [] or {} alone (blanks around it) from "from" to the group's closer at "close", read once per place.
const EMPTY_DEFAULT = new WeakMap<BracketPairs, Map<number, boolean>>();
function emptyDefault(code: string, ix: BracketPairs, from: number, close: number): boolean {
  let byFrom = EMPTY_DEFAULT.get(ix);
  if (byFrom === undefined) EMPTY_DEFAULT.set(ix, (byFrom = new Map()));
  let v = byFrom.get(from);
  if (v !== undefined) return v;
  let k = from;
  while (k < close && /\s/.test(code[k]!)) k++;
  jsStep(k - from + 1);
  if (!((code[k] === "[" && code[k + 1] === "]") || (code[k] === "{" && code[k + 1] === "}"))) v = false;
  else {
    let m = k + 2;
    while (m < close && /\s/.test(code[m]!)) m++;
    jsStep(m - k);
    v = m === close;
  }
  byFrom.set(from, v);
  return v;
}
// The last comma and the last conditional ? at the own depth of the group (o, c), read once per group and kept per bracket index.
const GROUP_MARKS = new WeakMap<BracketPairs, Map<number, [number, number]>>();
function groupMarks(code: string, ix: BracketPairs, o: number, c: number): [number, number] {
  let byGroup = GROUP_MARKS.get(ix);
  if (byGroup === undefined) GROUP_MARKS.set(ix, (byGroup = new Map()));
  let v = byGroup.get(o);
  if (v !== undefined) return v;
  let comma = -1;
  let test = -1;
  for (let k = o + 1; k < c; k++) {
    jsStep(1);
    const ch = code[k]!;
    if (ch === "(" || ch === "[" || ch === "{") {
      const end = ix.closer[k]!;
      if (end < 0 || end > c) break;
      k = end;
    } else if (ch === ",") comma = k;
    else if (ch === "?" && code[k + 1] !== "?" && code[k - 1] !== "?" && code[k + 1] !== ".") test = k;
  }
  byGroup.set(o, (v = [comma, test]));
  return v;
}
// The ) at "close" ends an if, while, for or with header: what follows it starts a statement.
function controlHeaderEnd(code: string, ix: BracketPairs, close: number): boolean {
  const o = ix.opener[close]!;
  return o >= 0 && /^(?:if|while|for|with)$/.test(wordBefore(code, o));
}

// The expression that starts at "start" (a member's start, found by reading back over its names, dots and bracketed groups) is the
// base of a class head: class A extends <here> {.
function inExtendsHead(code: string, start: number): boolean {
  const b = backOverSpace(code, start);
  return wordBefore(code, b) === "extends";
}

// The start of "class [Name] [extends Expr]" that ends right before "at" (a class body's {), or -1. The base expression is read
// back over names, dots, calls and indexes (bracketed groups by their pairs), so its length is not capped.
function classHeadStart(code: string, ix: BracketPairs, at: number): number {
  let k = backOverSpace(code, at);
  // The base expression after extends, if any, is walked back to extends, then the name to class.
  for (;;) {
    const c = code[k - 1];
    if (c === undefined) return -1;
    if (c === ")" || c === "]" || c === "}") {
      const o = ix.opener[k - 1]!;
      if (o < 0) return -1;
      k = backOverSpace(code, o);
      continue;
    }
    if (c === ".") {
      k = backOverSpace(code, code[k - 2] === "?" ? k - 2 : k - 1);
      continue;
    }
    if (/[\w$]/.test(c)) {
      let a = k;
      while (a > 0 && /[\w$]/.test(code[a - 1]!)) a--;
      jsStep(k - a);
      const w = code.slice(a, k);
      if (w === "class" && (a === 0 || !/[\w$.]/.test(code[a - 1]!))) return a;
      const before = backOverSpace(code, a);
      if (w === "extends") {
        k = before;
        continue;
      }
      // A name: part of the base (after . or new), the base's first name (after extends), or the class's name (after class).
      const pw = wordBefore(code, before);
      if (code[before - 1] === "." || pw === "new" || pw === "extends" || pw === "class") {
        k = before;
        continue;
      }
      return -1;
    }
    return -1;
  }
}

// The function keyword (function, function*, async function, with or without a name) whose parameter list opens at "open": its
// start, or -1. Whitespace between the words is not capped.
function functionKeywordStart(code: string, open: number): number {
  let k = backOverSpace(code, open);
  // an optional name
  let a = k;
  while (a > 0 && /[\w$]/.test(code[a - 1]!)) a--;
  jsStep(k - a);
  if (a < k && code.slice(a, k) !== "function") k = backOverSpace(code, a);
  if (code[k - 1] === "*") k = backOverSpace(code, k - 1);
  if (wordBefore(code, k) !== "function") return -1;
  let s = k - "function".length;
  const pre = backOverSpace(code, s);
  if (wordBefore(code, pre) === "async") s = pre - "async".length;
  return s;
}

// The token at "at" starts where an expression goes: after an operator, an opening bracket, a comma or an expression keyword.
// Not after ; { } or ) (a statement start, a block or a header), at the file start, or after the : of a case or a label.
function exprPosition(code: string, ix: BracketPairs, at: number, depth = 0): boolean {
  const b = backOverSpace(code, at);
  if (b === 0) return false;
  const c = code[b - 1]!;
  if (/[\w$]/.test(c)) return /^(?:return|typeof|void|delete|await|yield|throw|case|in|of|new|instanceof|extends)$/.test(wordBefore(code, b));
  if (c === ":") return colonValue(code, ix, b - 1, depth);
  return /[([,=?!&|+\-*/%~^<>]/.test(c);
}

// The : at "colon" is followed by a value: a ternary's (c ? a : {}) or an object property's ({ k: {} }, also a key named default
// or case). After case x:, default: or a label (l: {}) inside a block a statement follows. Read back to the statement's start at
// the same depth; unsure past a few nested levels: a value.
// What the walk back from the last : read in each enclosing bracket (0 reached the opener or a comma, 1 a ?, 2 a ; or case), so the
// next : in the same bracket stops at that one instead of walking every earlier statement again.
const COLON_WALKS = new WeakMap<BracketPairs, Map<number, [number, number]>>();
function colonValue(code: string, ix: BracketPairs, colon: number, depth: number): boolean {
  if (depth > 8) return true;
  const o = ix.inner[colon]!;
  // Inside an object literal every : at its own depth is a property's, whatever the key is called.
  if (o >= 0 && code[o] === "{" && objectBrace(code, ix, o, depth + 1)) return true;
  let walks = COLON_WALKS.get(ix);
  if (walks === undefined) COLON_WALKS.set(ix, (walks = new Map()));
  const seen = walks.get(o);
  const floor = seen !== undefined && seen[0] <= colon ? seen[0] : o; // the same colon again walks nothing
  let out = seen !== undefined && seen[0] <= colon ? seen[1] : 0;
  let hit = false;
  for (let k = colon - 1; k > floor; k--) {
    jsStep(1);
    const ch = code[k]!;
    if (ch === ")" || ch === "]" || ch === "}") {
      const m = ix.opener[k]!;
      if (m < 0) {
        out = 1;
        hit = true;
        break;
      }
      k = m;
    } else if (ch === "?" && code[k + 1] !== "." && code[k + 1] !== "?" && code[k - 1] !== "?") {
      out = 1;
      hit = true;
      break;
    } else if (ch === ";") {
      out = 2;
      hit = true;
      break;
    } else if (ch === ",") {
      out = 0;
      hit = true;
      break;
    } else if (/[\w$]/.test(ch) && !/[\w$]/.test(code[k - 1] ?? "")) {
      const w = /^[\w$]+/.exec(code.slice(k, k + 8))![0];
      if (w === "case" || w === "default") {
        out = 2;
        hit = true;
        break;
      }
    }
  }
  if (!hit && floor === o) out = 0;
  walks.set(o, [colon, out]);
  if (out === 1) return true;
  if (out === 2) return false;
  // A property name or a label; an object literal's was answered above.
  if (o < 0) return false;
  return code[o] !== "{";
}

// The { at "open" starts an object literal: it sits where an expression goes and is not a block after a header or an arrow.
// Read once per brace, whatever colon asks.
const OBJECT_BRACE = new WeakMap<BracketPairs, Map<number, boolean>>();
function objectBrace(code: string, ix: BracketPairs, open: number, depth: number): boolean {
  let byOpen = OBJECT_BRACE.get(ix);
  if (byOpen === undefined) OBJECT_BRACE.set(ix, (byOpen = new Map()));
  let v = byOpen.get(open);
  if (v === undefined) {
    v = objectBraceOf(code, ix, open, depth);
    byOpen.set(open, v);
  }
  return v;
}
function objectBraceOf(code: string, ix: BracketPairs, open: number, depth: number): boolean {
  const b = backOverSpace(code, open);
  if (code[b - 1] === ")" || code.slice(Math.max(0, b - 2), b) === "=>") return false;
  if (classHeadStart(code, ix, open) >= 0) return false;
  return exprPosition(code, ix, open, depth);
}

// The } at "close" ends a value a member can be read on: an object literal, a class body or a function body in expression position
// (({}).x, (class {})[k], x = function () {}[k]). A } that ends a block, a method body, a declaration or an arrow body ends a
// statement or a definition: a [ after it starts an array or a computed method name.
function braceValue(code: string, ix: BracketPairs, close: number): boolean {
  const o = ix.opener[close]!;
  if (o < 0) return true;
  if (code[o] !== "{") return false;
  const b = backOverSpace(code, o);
  if (b > 0 && code[b - 1] === ")") {
    const p = ix.opener[b - 1]!;
    if (p < 0) return true;
    const fn = functionKeywordStart(code, p);
    return fn >= 0 && exprPosition(code, ix, fn);
  }
  const cls = classHeadStart(code, ix, o);
  if (cls >= 0) return exprPosition(code, ix, cls);
  if (code.slice(Math.max(0, b - 2), b) === "=>") return false; // an arrow's block body
  return exprPosition(code, ix, o);
}

// "use strict" as a complete directive statement in the prologue, or import / export declarations (whole words): strict code.
// A directive is a string alone on its statement: ended by ; or by a line end after which the next token does not continue the
// expression (a binary operator, member dot, call, index, ?, comma, template tag or the words in / instanceof; ! ~ and ++ --
// start a new statement). A template literal is not a directive.
const DIRECTIVE = /\s*(['"])([^'"\\\n]*)\1[ \t]*/y;
const CONTINUES = /^(?:[*\/%<>=&|^?,.(\[`]|!==?|\+(?!\+)|-(?!-)|(?:in|instanceof)(?![\w$]))/;
// An import or export declaration; strictFileOf looks for it after the whitespace that follows a line break (or the file start).
const DECLARATION = /(?:import(?![\w$])\s*(?:[\w$*{]|"")|export(?![\w$])\s*(?:default\b|const\b|let\b|var\b|function\b|class\b|async\b|[{*]))/y;
// The leading quoted strings of the source, comments between them skipped. The kept text writes a plain template as a quoted
// string, so a directive is real only when the source spells the same string with ' or " at the same place in the prologue.
const LINE_END = /[\n\r\u2028\u2029]/;
// A hashbang or line comment that ends at a lone CR, U+2028 or U+2029 ends there in the spec, but not in every runtime: whether
// what follows is the prologue is not known, so no directive after it is read. LF and CR LF end it as everywhere.
const lineEndKnown = (raw: string, i: number): boolean => i >= raw.length || raw[i] === "\n" || (raw[i] === "\r" && raw[i + 1] === "\n");
function rawPrologue(raw: string): string[] {
  const out: string[] = [];
  let i = 0;
  // A leading hashbang line is not code: the prologue starts after it.
  if (raw.startsWith("#!")) {
    while (i < raw.length && !LINE_END.test(raw[i]!)) i++;
    if (!lineEndKnown(raw, i)) return [];
  }
  for (;;) {
    for (;;) {
      while (i < raw.length && /\s/.test(raw[i]!)) i++;
      if (raw.startsWith("//", i)) {
        while (i < raw.length && !LINE_END.test(raw[i]!)) i++;
        if (!lineEndKnown(raw, i)) return out;
      } else if (raw.startsWith("/*", i)) {
        const e = raw.indexOf("*/", i + 2);
        if (e < 0) return out;
        i = e + 2;
      } else break;
    }
    const q = raw[i];
    if (q !== '"' && q !== "'") return out;
    let j = i + 1;
    while (j < raw.length && raw[j] !== q && raw[j] !== "\n" && raw[j] !== "\\") j++;
    if (raw[j] !== q) return out;
    out.push(raw.slice(i + 1, j));
    i = j + 1;
    // Skip to the end of the statement: only a directive keeps the prologue going.
    while (i < raw.length && /[ \t]/.test(raw[i]!)) i++;
    if (raw[i] === ";") i++;
  }
}

function strictFileOf(keep: string, code: string, raw: string): boolean {
  let pos = 0;
  let nth = 0;
  const lits = rawPrologue(raw);
  for (;;) {
    DIRECTIVE.lastIndex = pos;
    const m = DIRECTIVE.exec(keep);
    if (!m) break;
    let end = DIRECTIVE.lastIndex;
    if (end < keep.length && keep[end] !== ";" && keep[end] !== "\n" && keep[end] !== "\r") break;
    if (keep[end] === ";") end++;
    else if (end < keep.length) {
      let k = end;
      while (k < keep.length && /\s/.test(keep[k]!)) k++;
      if (CONTINUES.test(keep.slice(k, k + 12))) break;
    }
    if (m[2] === "use strict" && lits[nth] === "use strict") return true;
    nth++;
    pos = end;
  }
  // A declaration starts a line: the file start or a line feed, then blanks and line breaks, then the word. Every line feed inside
  // one run of blanks ends at the same place, so the word is tested once per run and the scan stays linear in blank lines.
  const isBlank = (c: string | undefined) => c === " " || c === "\t" || c === "\r" || c === "\n";
  for (let from = 0, start = 0; start >= 0; ) {
    let e = start === 0 && from === 0 ? 0 : start + 1;
    while (e < code.length && isBlank(code[e])) e++;
    DECLARATION.lastIndex = e;
    const d = DECLARATION.exec(code);
    if (d) {
      // o.\nimport\nx is a member named import, not a declaration.
      let k = start - 1;
      while (k >= 0 && /\s/.test(code[k]!)) k--;
      if (!(k >= 0 && code[k] === ".")) return true;
      from = DECLARATION.lastIndex;
    } else from = e;
    start = code.indexOf("\n", from);
  }
  return false;
}

// A scanner that throws must not make a file look safe: a fault reads as "not static" and "widen everything".
let scannerFaults = 0;
export function scannerFaultCount(): number {
  return scannerFaults;
}
export function provablyStatic(source: string): boolean {
  const r = budgeted(source.length, () => provablyStaticScan(source), () => false);
  return r && !indexKeyUse(source);
}
function provablyStaticScan(source: string): boolean {
  if (source.includes(REMOVED)) return false;
  // Comments out first, strings kept: the patterns below read code, and a comment can neither hide nor fake a load.
  const text = codeOnly(source, [], true);
  if (text === undefined) return false;
  const aliases: string[] = ["process"];
  let viaOther = false;
  let rest = stripProcessAliases(text, aliases);
  if (hidesNames(codeOnly(text, aliases))) return false;
  rest = rest.replace(new RegExp(PLAIN_REQUIRE.source, "g"), removedText(false));
  rest = rest.replace(new RegExp(LITERAL_LOAD.source, "g"), (full, _a, spec1, _b, spec2, _c, spec3, at: number, whole: string) => {
    const spec = String(spec1 || spec2 || spec3 || "");
    if (builtinRoot(loadedSpec(spec) ?? "") === "process") viaOther = true;
    if (!stripLiteralLoad(spec)) {
      // A require call stays in the text and UNSAFE_JS sees it; an import declaration or export-from has no such word, so a
      // builtin that can run or load code (cluster, inspector, v8, sqlite, http, ...) makes the file not static here.
      if (spec1 === undefined) viaOther = true;
      return full;
    }
    // from "x" and import "x" end an import declaration only when the string is on the keyword's line and no . comes before
    // it (a variable named from, a property named import, are not declarations). Anything else is read as an expression, and
    // a / right after it could be a regular expression or a division: not static.
    const declaration = spec1 === undefined && !/[\n\r\u2028\u2029]/.test(full) && !dotBefore(whole, at);
    if (spec1 === undefined && !declaration && whole[skipTrivia(whole, at + full.length)] === "/") viaOther = true;
    return removedText(declaration);
  });
  if (viaOther) return false;
  // No space after this one on purpose: a property access can follow it (module.exports.in is a property).
  rest = rest.replace(/\bmodule\s*\.\s*exports\b/g, REMOVED);
  // Any other load of the process module (a bare require, a named import) is not a plain name for it.
  if (/(?:\brequire\s*\(|\bfrom|\bimport)\s*(['"])(?:node:)?process\1/.test(rest)) return false;
  if (LOADS_CHILD_PROCESS.test(rest) || dangerousStringUse(source) || dangerousLiteralKey(rest)) return false;
  const code = codeOnly(rest, aliases);
  if (code === undefined) return false;
  // Strings are gone from this text: a loader word or the word process inside a message is not a use.
  if (PROCESS_LOADER_WORDS.test(code) || UNSAFE_JS.test(code) || timerGetsCode(code) || steeringKey(code) || computedCallChain(code)) return false;
  // Brackets that do not pair up (a file Bun rejects) are read by nothing below: not static.
  if (bracketIndex(code).mismatch) return false;
  return !processValueUse(code, aliases, false, strictFileOf(text, code, source));
}

// exec/eval/compile, a dynamic import, or a loader that runs another file.
// A static `import helper` does not match. Docs stay out unless a literal names them.
export function runsOtherFile(text: string): boolean {
  if (/\b(?:exec|eval|compile)\s*\(/.test(text)) return true;
  if (/\b(?:__import__|importlib|import_module|execfile|runpy|run_path|load_source|SourceFileLoader)\b/.test(text)) return true;
  // Raw text on purpose: callers here are shell, Python and Ruby, where // and /* are not comments.
  if (/import\s*\(/.test(text)) return true;
  return false;
}

// A file is scanned once, and once more when the first scan ran outside a gyp command and this one runs inside it.
function scanDone(ctx: Ctx, key: string): boolean {
  return ctx.scanned.has(key) && (!ctx.fromGyp || ctx.gypScanned.has(key));
}

function scanJs(ctx: Ctx, key: string): void {
  if (ctx.hold || scanDone(ctx, key) || !/\.(?:js|cjs|mjs)$/i.test(key)) return;
  if (ctx.fromGyp) ctx.gypScanned.add(key);
  const text = dec.decode(ctx.bytes.get(key));
  if (text.length > 1_000_000) {
    ctx.scanned.add(key);
    if (stripPkgJsonEnv(text).includes("npm_package_")) fail(ctx, "unresolved: manifest");
    if (!provablyStatic(text)) widenJs(ctx, key, text);
    followLoads(ctx, key, text); // a large file still names the files it loads, whether or not it is static
    followLoaders(ctx, text);
    return;
  }
  if (capCount(ctx, "scanned") >= DEPTH && !(ctx.realSets ?? ctx).scanned.has(key) && !ctx.lookupSets?.scanned.has(key)) {
    fail(ctx, "unresolved: script depth");
    return;
  }
  ctx.scanned.add(key);
  followLoads(ctx, key, text);
  followLoaders(ctx, text);
  // The precise walk above is the whole surface only when the file cannot name another path. A scan that runs out of budget still gets the
  // manifest check below (it is what holds a file that names the package's own config) before the failure goes on to the entry above.
  let outOfBudget: ScanBudgetError | undefined;
  try {
    if (!provablyStatic(text)) widenJs(ctx, key, text);
  } catch (e) {
    if (!(e instanceof ScanBudgetError)) throw e;
    outOfBudget = e;
  }
  const refs = manifestRefs(ctx, text);
  if (refs === undefined) fail(ctx, "unresolved: manifest");
  else for (const val of refs) addRef(ctx, val);
  if (outOfBudget) throw outOfBudget;
}

// A script that loads node-gyp-build or bindings (`require("node-gyp-build")(__dirname)`, `require("bindings")("addon")`, an import of either, then the
// call; also the subpath spellings node-gyp-build/node-gyp-build, node-gyp-build/index(.js), bindings/bindings(.js)) loads a compiled addon from a
// directory the loaders search, so the addons there are in the closure. The directory or name given to the call is not resolved: every .node file under a
// directory of LOADER_DIRS, and the native libraries beside it, at the package root or beside a script in a subdirectory, is read, which only adds to what is held. Under-inclusion is the
// danger: a changed addon that is loaded and not held.
const LOADER_NAMES = String.raw`(?:@mapbox\/)?node-pre-gyp(?:\/lib\/(?:node-pre-gyp|pre-binding)(?:\.js)?)?|pkg-prebuilds(?:\/bindings(?:\.js)?)?|node-gyp-build(?:-optional-packages|-optional)?(?:\/(?:node-gyp-build|index)(?:\.js)?)?|bindings(?:\/bindings(?:\.js)?)?`;
const LOADER_MODULE = new RegExp(String.raw`(?:\brequire|\bimport|\bfrom)\s*(?:\(\s*)?(["'\x60])(?:${LOADER_NAMES})\1`);
const LOADER_DIRS = new Set(["prebuilds", "build", "release", "debug", "compiled", "addon-build"]);
// An addon and the native libraries loaded beside it (.dll, .so, .so.N, .dylib); a script or text file there is not loaded by the loaders.
const LOADER_LIB = /\.(?:node|dll|dylib|so(?:\.\d+)*)$/i;
// Tested on the file name first, then on the directory names one by one (any case: a case-insensitive disk spells build/release): no backtracking over a long path.
function loaderFile(logical: string): boolean {
  const parts = logical.split("/");
  if (!LOADER_LIB.test(parts[parts.length - 1]!)) return false;
  for (let i = 0; i < parts.length - 1; i++) {
    const d = parts[i]!.toLowerCase();
    if (LOADER_DIRS.has(d) || (d === "lib" && parts[i + 1]?.toLowerCase() === "binding" && i + 1 < parts.length - 1)) return true;
  }
  return false;
}
// A call on a name bound to require or to a createRequire(...) result (the names loaderNames finds) loads like require, and so does a call on a createRequire(...)
// result at once: `const req = createRequire(import.meta.url); req("bindings")`, `createRequire(import.meta.url)("bindings")`. One linear scan over the call sites,
// each tested against the set of names: a thousand aliases cost one pass.
const LOADER_SPEC = new RegExp(String.raw`(["'\x60])(?:${LOADER_NAMES})\1`);
// Sticky: the spec must start right at lastIndex, after the call's open paren (or after createRequire(...)'s close paren and its own open paren).
const SPEC_AT = new RegExp(String.raw`\s*${LOADER_SPEC.source}`, "y");
const CALL_SPEC_AT = new RegExp(String.raw`\s*\(\s*${LOADER_SPEC.source}`, "y");
// node-pre-gyp reads binary.module_path, any directory under the package root, with {node_abi}, {platform}, {arch}, {toolset}, {name} and the like in it. A template is
// not one directory (an empty {toolset} is no directory, a scoped {name} is two), so the levels stop at the first level that holds a `{`: the literal levels before it
// (any case) are the prefix, and every addon or native library below the prefix is held, which is wider and only adds. Every segment is resolved first (`.` skipped, `..`
// pops the level before it; one pass, O(1) per segment); then the prefix is cut at the first template and at MODULE_LEVELS levels, a shorter prefix that matches more.
// A `..` that leaves the package root, or that follows a template (it may pop one or several directories), gives up on the prefix before it: an empty prefix holds
// every addon in the package, or the literal levels before the template. No pattern is built from the package's text: a level is compared to a directory name, so the cost is linear.
const MODULE_LEVELS = 64;
function modulePathLevels(binary: unknown, base: string[] = []): string[] | undefined {
  if (!binary || typeof binary !== "object" || Array.isArray(binary)) return undefined;
  const mp = (binary as Record<string, unknown>).module_path;
  if (typeof mp !== "string") return undefined;
  const out: (string | null)[] = base.map((d) => d.toLowerCase());
  for (const seg of mp.replace(/\\/g, "/").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) return [];
      if (out[out.length - 1] === null) break;
      out.pop();
      continue;
    }
    out.push(seg.includes("{") ? null : seg.toLowerCase());
  }
  const t = out.indexOf(null);
  return (t < 0 ? out : out.slice(0, t)).slice(0, MODULE_LEVELS) as string[];
}
// A package.json below the root that names binary.module_path: node-pre-gyp run in that folder resolves the path against it, not against the package root.
// Read only when a script loads an addon (followLoaders), so a package with no such script pays nothing and never meets the cap.
const NESTED_MANIFESTS_MAX = 256;
interface NestedModules {
  logical: Map<string, string>;
  files: FileMap;
  // The addons under any nested module_path, and the count of manifests naming one when it passes the cap.
  matched?: string[];
  over?: number;
}
let moduleSplits = 0;
/** Paths split on "/" to match them against the nested module paths, for tests. */
export function modulePathSplitCount(): number {
  return moduleSplits;
}
function inModulePath(levels: string[], logical: string): boolean {
  if (!LOADER_LIB.test(logical)) return false;
  const parts = logical.split("/");
  if (parts.length - 1 < levels.length) return false;
  for (let i = 0; i < levels.length; i++) if (parts[i]!.toLowerCase() !== levels[i]) return false;
  return true;
}
function nestedMatches(n: NestedModules): string[] {
  if (n.matched) return n.matched;
  const all: string[][] = [];
  for (const [lp, orig] of n.logical) {
    if (!lp.includes("/") || !/(^|\/)package\.json$/i.test(lp)) continue;
    const levels = modulePathLevels(parseJson(n.files.get(orig))?.binary, lp.split("/").slice(0, -1));
    if (!levels) continue;
    if (all.length >= NESTED_MANIFESTS_MAX) {
      n.over = all.length + 1;
      break;
    }
    all.push(levels);
  }
  const out: string[] = [];
  if (all.length && !n.over) {
    for (const lp of n.logical.keys()) {
      if (!LOADER_LIB.test(lp)) continue;
      moduleSplits++;
      const parts = lp.split("/");
      if (all.some((lv) => parts.length - 1 >= lv.length && lv.every((d, i) => parts[i]!.toLowerCase() === d))) out.push(lp);
    }
  }
  n.matched = out;
  return out;
}
function loadsLoader(text: string): boolean {
  if (!LOADER_SPEC.test(text)) return false;
  if (LOADER_MODULE.test(text)) return true;
  const overflow = loaderOverflow;
  const names = new Set(loaderNames(text));
  loaderOverflow = overflow;
  const makers = new Set(createRequireNames(text));
  jsStep(text.length);
  // `const req = (0, createRequire)(url)`: the comma form loaderNames does not read.
  // The lookbehind keeps a long identifier run from restarting the match at every character. createRequireNames always holds createRequire, so the alternation is never empty.
  const comma = new RegExp(String.raw`(?<![\w$.])([A-Za-z_$][\w$]*)\s*=\s*\(\s*0\s*,\s*(?:${[...makers].map((n) => n.replace(/\$/g, "\\$")).join("|")})\s*\)\s*\(`, "g");
  for (const m of text.matchAll(comma)) names.add(m[1]!);
  for (const m of text.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
    const id = m[1]!;
    const open = (m.index ?? 0) + m[0].length - 1;
    if (makers.has(id)) {
      const args = argsOf(text, open);
      if (args !== undefined) {
        CALL_SPEC_AT.lastIndex = open + args.length + 2;
        if (CALL_SPEC_AT.test(text)) return true;
      }
    }
    if (names.has(id) && text[(m.index ?? 0) - 1] !== ".") {
      SPEC_AT.lastIndex = open + 1;
      if (SPEC_AT.test(text)) return true;
    }
  }
  return false;
}
// An addon or library followLoaders adds is a binary nothing reads, so the scan cap does not charge it (addLogical's loaderAdd).
function followLoaders(ctx: Ctx, text: string): void {
  if (ctx.hold || !loadsLoader(text)) return;
  const nested = ctx.nested ? nestedMatches(ctx.nested) : [];
  if (ctx.nested?.over) {
    fail(ctx, `key count ${ctx.nested.over} > ${NESTED_MANIFESTS_MAX}`);
    return;
  }
  for (const logical of ctx.logical.keys()) {
    if (loaderFile(logical) || (ctx.modulePath && inModulePath(ctx.modulePath, logical))) addLogical(ctx, logical, true);
  }
  for (const logical of nested) addLogical(ctx, logical, true);
}

// What a file's reads of the package's own config name: the values it resolves to, or undefined when one cannot be resolved (the file is held).
// npm_package_json is the path of this package's manifest, not a config key.
function manifestRefs(ctx: Ctx, text: string): string[] | undefined {
  const body = stripPkgJsonEnv(text);
  if (!body.includes("npm_package_")) return [];
  const keys: string[] = [];
  for (const m of text.matchAll(new RegExp(PLAIN_REQUIRE.source, "g"))) keys.push(m[1] || m[3] || "");
  if (body.replace(new RegExp(PLAIN_REQUIRE.source, "g"), "").includes("npm_package_")) return undefined;
  const refs: string[] = [];
  for (const keyName of keys) {
    const val = configVal(ctx, keyName);
    if (val === undefined || !TOKEN.test(val) || val.split("/").includes("..")) return undefined;
    refs.push(val);
  }
  return refs;
}

function addLogical(ctx: Ctx, logical: string, loaderAdd = false): void {
  if (ctx.hold) return;
  if (badPath(logical)) {
    fail(ctx, "unresolved: path");
    return;
  }
  const key = findKey(ctx, logical);
  // Node tries the file (logical, logical.js, ...) before the directory, and findKey reads a directory manifest first:
  // a path that reads both ways has both in the closure.
  const fileKey = ctx.hold ? undefined : findFile(ctx, logical);
  if (!key && !fileKey) {
    ctx.missing.add(logical);
    return;
  }
  // Node's require tries only X, X.js, X.json and X.node before the directory: when the file found is another extension
  // (.cjs, .ts), Node goes on to the directory's index, so that is in the closure too.
  const nodeHit = fileKey !== undefined && ["", ".js", ".json", ".node"].some((e) => ctx.logical.get(logical + e) === fileKey);
  const dirKey = ctx.hold || !fileKey || nodeHit ? undefined : findFile(ctx, `${logical}/index`);
  for (const k of new Set([key, fileKey, dirKey])) {
    if (!k) continue;
    // The manifest is not a surface file. Hook text and bin are compared on their own,
    // and a version bump always changes these bytes.
    if (isManifest(k)) continue;
    // A file the walk reached by name stays, including docs, markdown, and workflows.
    // Inert exclusion applies only inside widenAll, addBundled, and the same-directory widen.
    ctx.files.add(k);
    if (ctx.fromGyp) ctx.gypFiles.add(k);
    scanAdded(ctx, k, loaderAdd);
  }
}

function addRef(ctx: Ctx, token: string): void {
  if (ctx.hold) return;
  if (token.includes("?") || token.includes("[")) {
    fail(ctx, "glob");
    return;
  }
  if (token.includes("*")) {
    const pat = normalize(token);
    if (token.length > STAR_PATTERN_MAX || pat.length > STAR_PATTERN_MAX) {
      fail(ctx, "pattern length");
      return;
    }
    if (ctx.fileCount > STAR_KEY_MAX) {
      fail(ctx, `key count ${ctx.fileCount} > ${STAR_KEY_MAX}`);
      return;
    }
    for (const logical of ctx.logical.keys()) {
      if (logical.length > STAR_TEXT_MAX) {
        fail(ctx, "pattern length");
        return;
      }
      if (starMatch(pat, logical)) addLogical(ctx, logical);
    }
    return;
  }
  addLogical(ctx, normalize(token));
}

// `require('./l/' + …)` names the directory `l`. A finished `require('./file')` does not.
function dynamicRequireDirs(code: string): string[] {
  const out: string[] = [];
  const re = /(?:require|import)\(\s*(['"])(\.[^'"]*)\1/g;
  for (const m of code.matchAll(re)) {
    const after = code.slice((m.index ?? 0) + m[0].length);
    if (/^\s*\)/.test(after)) continue;
    const dir = normalize(m[2] ?? "").replace(/\/+$/, "");
    if (!dir || badPath(dir)) continue;
    out.push(dir);
  }
  return out;
}

function addUnder(ctx: Ctx, dir: string): boolean {
  widened = true;
  if (noWiden) return false;
  let any = false;
  for (const logical of ctx.logical.keys()) {
    if (logical !== dir && !logical.startsWith(`${dir}/`)) continue;
    addLogical(ctx, logical);
    any = true;
  }
  return any;
}

// README*, markdown, a doc/ or docs/ segment, tests, and .github/workflows are not install surface
// unless a command or a string literal names that file. `contest` is not a test directory.
function isInertSurface(logical: string): boolean {
  const base = logical.slice(logical.lastIndexOf("/") + 1);
  if (/^readme/i.test(base) || base.toLowerCase().endsWith(".md")) return true;
  if (/\.(?:test|spec)\./i.test(base)) return true;
  const parts = logical.split("/");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!.toLowerCase();
    if (part === "doc" || part === "docs" || part === "test" || part === "tests" || part === "__tests__") return true;
    if (part === ".github" && parts[i + 1]?.toLowerCase() === "workflows") return true;
  }
  return false;
}

function omitInert(ctx: Ctx, logical: string): boolean {
  return isInertSurface(logical) && !ctx.hookNamed.has(logical);
}

function parentDir(logical: string): string {
  const slash = logical.lastIndexOf("/");
  return slash < 0 ? "" : logical.slice(0, slash);
}

// `. ./file` or `source file` clears safe names. So does any `eval` word, in any
// position, including after `then`, `builtin`, or `command`. Quotes and backslashes
// are not part of the word. A lone `.` does not match. Over-matching only widens.
function sourcesOtherFile(text: string): boolean {
  for (const stmt of splitOutside(text, "stmt")) {
    for (const seg of splitOutside(stmt, "pipe")) {
      const tokens: string[] = [];
      for (const w of shellWords(seg)) {
        for (const part of w.text.replace(/\\/g, "").split(/\s+/)) if (part) tokens.push(part);
      }
      for (let i = 0; i < tokens.length; i++) {
        const bare = tokens[i] ?? "";
        const base = bare.split("/").pop() ?? bare;
        if (base === "eval") return true;
        if ((bare === "." || bare === "source") && i + 1 < tokens.length) return true;
      }
    }
  }
  return false;
}

// `cd`, `pushd`, or `popd` changes what a later relative path means. The closure
// is from the package root, so any of those words widens the file to every file.
// Quotes and backslashes are not part of the word. Over-matching only widens.
function changesDirectory(text: string): boolean {
  for (const stmt of splitOutside(text, "stmt")) {
    for (const seg of splitOutside(stmt, "pipe")) {
      for (const w of shellWords(seg)) {
        for (const part of w.text.replace(/\\/g, "").split(/\s+/)) {
          if (!part) continue;
          const base = part.split("/").pop() ?? part;
          if (base === "cd" || base === "pushd" || base === "popd") return true;
        }
      }
    }
  }
  return false;
}

type PyImp = { root: string; name: string };

// Every import token in masked code, including one after `:`. `from . import`
// is relative and yields nothing. The `import` of a from-clause is not a second import.
function pyImports(text: string): PyImp[] {
  const mask = maskCode(text);
  const out: PyImp[] = [];
  const re = /\b(from|import)\b/g;
  let skipUntil = 0;
  for (const m of mask.matchAll(re)) {
    const at = m.index ?? 0;
    if (at < skipUntil) continue;
    const kind = m[1]!;
    const after = at + kind.length;
    if (kind === "from") {
      const rest = mask.slice(after);
      const mod = /^\s+(\.+)?([A-Za-z_][A-Za-z0-9_.]*)?\s+import\b/.exec(rest);
      if (!mod) continue;
      skipUntil = after + mod[0].length;
      if (mod[1]) continue;
      const name = mod[2] ?? "";
      const root = name.split(".")[0] ?? "";
      if (root) out.push({ root, name });
      continue;
    }
    const clause = /^\s+([^\n;#]+)/.exec(mask.slice(after));
    if (!clause) continue;
    for (const part of clause[1]!.split(",")) {
      const name = part.trim().split(/\s+/)[0] ?? "";
      const root = name.split(".")[0] ?? "";
      if (root) out.push({ root, name });
    }
  }
  return out;
}

function pyImportRoots(text: string): string[] {
  const roots: string[] = [];
  for (const imp of pyImports(text)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(imp.root)) roots.push(imp.root);
  }
  return roots;
}

// A literal import_module, __import__, run_module, or run_path name. The receiver
// may be anything, including a bare call or an alias (il.import_module). A join
// of literals counts only when it is one identifier. A variable does not.
function pyDynamicRoots(text: string): string[] {
  const mask = maskCode(text);
  const re = /\b(?:import_module|__import__|run_module|run_path)\s*\(/g;
  const roots: string[] = [];
  for (const m of mask.matchAll(re)) {
    const paren = (m.index ?? 0) + m[0].length - 1;
    const args = argsOf(text, paren);
    if (args === undefined) continue;
    const hit = classifyExpr(positionals(args)[0] ?? "", "import", false, "py");
    if (hit === "open" || hit.length !== 1 || hit[0]!.t !== "lit") continue;
    const root = hit[0]!.path.split(".")[0] ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(root)) roots.push(root);
  }
  return roots;
}

// A local X.py is followed for every import. A stdlib name also shadows X.pyc, X.so,
// X.abi3.so, X.cpython-*.so, the .pyd forms, and every file under X/. A literal
// __import__, import_module, run_module, or run_path shadows that name even when it is not in the stdlib
// set, because the call stays on the named file. Those extras are recorded without
// a scan: a .pyc is not a script, and a package tree must not trip the depth cap.
function followPyImports(ctx: Ctx, key: string, text: string): void {
  const dir = parentDir(key);
  const seen = new Set<string>();
  const dynamic = new Set(pyDynamicRoots(text));
  for (const name of [...pyImportRoots(text), ...dynamic]) {
    if (ctx.hold || seen.has(name)) continue;
    seen.add(name);
    const py = dir ? `${dir}/${name}.py` : `${name}.py`;
    if (ctx.logical.has(py)) addLogical(ctx, py);
    if (dynamic.has(name) || PY_STDLIB.has(name)) addStdlibShadow(ctx, dir, name);
  }
}

function addStdlibShadow(ctx: Ctx, dir: string, name: string): void {
  const root = dir ? `${dir}/${name}` : name;
  const exact = new Set([
    `${name}.py`,
    `${name}.pyc`,
    `${name}.so`,
    `${name}.pyd`,
    `${name}.abi3.so`,
    `${name}.abi3.pyd`,
  ]);
  const tagged = new RegExp(`^${name}\\.cpython-.+\\.(?:so|pyd)$`);
  for (const [logical, fileKey] of ctx.logical) {
    if (isManifest(logical)) continue;
    const under = logical.startsWith(`${root}/`);
    const base = logical.slice(logical.lastIndexOf("/") + 1);
    const sibling = parentDir(logical) === dir && (exact.has(base) || tagged.test(base));
    if (!under && !sibling) continue;
    ctx.files.add(fileKey);
    if (ctx.fromGyp) ctx.gypFiles.add(fileKey);
  }
}

// Recorded, not scanned, so a directory widen does not cascade or trip the depth cap.
function addSameDir(ctx: Ctx, fromKey: string): void {
  widened = true;
  if (noWiden) return;
  const dir = parentDir(fromKey);
  for (const [logical, key] of ctx.logical) {
    if (parentDir(logical) !== dir) continue;
    if (isManifest(logical) || omitInert(ctx, logical)) continue;
    ctx.files.add(key);
    if (ctx.fromGyp) ctx.gypFiles.add(key);
  }
}

function addNative(ctx: Ctx): void {
  for (const [logical, key] of ctx.logical) {
    const base = logical.slice(logical.lastIndexOf("/") + 1);
    const prebuild = base.toLowerCase().includes("prebuild") && /\.(?:js|cjs|mjs|sh|py)$/i.test(base);
    if (base.toLowerCase() !== "binding.gyp" && base.toLowerCase() !== "binding.cc" && !prebuild) continue;
    ctx.files.add(key);
    if (ctx.fromGyp) ctx.gypFiles.add(key);
  }
}

// Two readings of the text with characters inside regular expression literals blanked (same length, same lines): `quotes` blanks every
// quote and backtick there (in the literal reader one would open a string), `all` blanks / and * as well (one would open a comment).
// Each is undefined when it blanks nothing or blanks the same as the other (`all` then only where a body holds a / or *), and the whole
// is undefined when the main scan (codeOnly) cannot read the file. Both are kept: `all` exposes text that `quotes` hid behind a false
// comment, and that text can upset the literal reader in a way the hidden one did not, so neither reading replaces the other. Each / is
// decided once, by the main scan itself: its regex or division reading, and an unclear / taken as a regex only where both readings see
// the same names. A .js, .cjs or .mjs file it cannot read (an unclear / it refuses, an unclosed regex) is a process hazard, so the file
// is already read as running anything; nothing is added here (a file of another kind it cannot read is read as before, the plain reading
// only). The scan runs under an allowance of its own, as it does for the hazard check, so it faults here only where it faults there too.
export function regexBlanked(text: string): { quotes: string | undefined; all: string | undefined } | undefined {
  const at: number[] = [];
  const read = budgeted(text.length, () => codeOnly(text, [], false, undefined, at) !== undefined, () => false);
  if (!read) return undefined;
  const quotes: string[] = [];
  const all: string[] = [];
  let qFrom = 0;
  let aFrom = 0;
  let comment = false;
  let bodies = 0;
  for (let r = 0; r < at.length; r += 2) {
    const open = at[r]!;
    const close = at[r + 1]!;
    bodies += close - open;
    for (let k = open + 1; k < close; k++) {
      const d = text[k]!;
      const quote = d === "'" || d === '"' || d === "`";
      if (!quote && d !== "/" && d !== "*") continue;
      if (quote) {
        quotes.push(text.slice(qFrom, k), " ");
        qFrom = k + 1;
      } else comment = true;
      all.push(text.slice(aFrom, k), " ");
      aFrom = k + 1;
    }
  }
  jsStep(bodies);
  if (!all.length) return undefined;
  quotes.push(text.slice(qFrom));
  all.push(text.slice(aFrom));
  return { quotes: quotes.length > 1 ? quotes.join("") : undefined, all: comment ? all.join("") : undefined };
}

// The quote-only reading of regexBlanked.
export function regexQuotesBlanked(text: string): string | undefined {
  return regexBlanked(text)?.quotes;
}

// The text with the backticks of each template literal that holds no ${}, backslash or line break made quotes (same length, same lines):
// double quotes, or single quotes when the body holds a double quote (a body holding both is left alone). Undefined when there is none. Comments and quoted strings are skipped; a template's ${} parts are skipped with their
// nested braces and templates. A misread (a backtick in a regular expression) only adds a reading: the other readings are kept.
export function templatesQuoted(text: string): string | undefined {
  jsStep(text.length);
  const n = text.length;
  // Each changed template: its two backtick positions and the quote they become.
  const at: [number, number, string][] = [];
  // From the character after an opening backtick: the index after its closing backtick (n when unclosed).
  const template = (i: number, depth: number): number => {
    const open = i - 1;
    let clean = true;
    let dq = false;
    let sq = false;
    while (i < n && text[i] !== "`") {
      const c = text[i]!;
      if (c === "\\") {
        clean = false;
        i += 2;
        continue;
      }
      if (c === "$" && text[i + 1] === "{") {
        clean = false;
        i = code(i + 2, depth + 1, true);
        continue;
      }
      if (c === '"') dq = true;
      else if (c === "'") sq = true;
      else if (c === "\n") clean = false;
      i++;
    }
    if (i < n && clean && !(dq && sq) && i - open - 1 <= 512) at.push([open, i, dq ? "'" : '"']);
    return i + 1;
  };
  // Code from i: in a ${} part (inner) up to its closing brace, else to the end. Returns the index after it.
  const code = (i: number, depth: number, inner: boolean): number => {
    let braces = 0;
    while (i < n) {
      const c = text[i]!;
      if (c === "/" && text[i + 1] === "/") {
        const e = text.indexOf("\n", i);
        i = e < 0 ? n : e;
      } else if (c === "/" && text[i + 1] === "*") {
        const e = text.indexOf("*/", i + 2);
        i = e < 0 ? n : e + 2;
      } else if (c === "'" || c === '"') {
        let j = i + 1;
        while (j < n && text[j] !== c && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
        i = j + 1;
      } else if (c === "`") {
        // Past the nesting cap a template is skipped to its next backtick, unread, and the scan goes on.
        if (depth < 32) i = template(i + 1, depth);
        else {
          const e = text.indexOf("`", i + 1);
          i = e < 0 ? n : e + 1;
        }
      }
      else if (inner && c === "{") {
        braces++;
        i++;
      } else if (inner && c === "}") {
        if (braces === 0) return i + 1;
        braces--;
        i++;
      } else i++;
    }
    return n;
  };
  code(0, 0, false);
  if (!at.length) return undefined;
  at.sort((a, b) => a[0] - b[0]);
  const parts: string[] = [];
  let from = 0;
  for (const [open, close, q] of at) {
    parts.push(text.slice(from, open), q, text.slice(open + 1, close), q);
    from = close + 1;
  }
  parts.push(text.slice(from));
  return parts.join("");
}

function addScannedLiterals(ctx: Ctx): void {
  const keys = [...(ctx.realSets ?? ctx).scanned, ...(ctx.lookupSets?.scanned ?? [])];
  for (const key of keys) {
    if (ctx.hold) return;
    // A file's literals are read once, under an allowance of its own (it is not the file being scanned), and kept for the next widen step.
    let lits = ctx.literals?.get(key);
    if (!lits) {
      const text = dec.decode(ctx.bytes.get(key));
      const read = budgeted<{ quoted: string[]; operand: string[] } | undefined>(text.length, () => {
        jsStep(text.length);
        const quoted = quotedTokens(text);
        const commands: string[] = [];
        const escCommands: string[] = [];
        const operand = operandTokens(text, commands, escCommands);
        // A quote inside a regular expression (`/"/`) opens no string. The text is read again with those quotes blanked (the main scan's own
        // regex reading), and both readings are kept: the plain reading is unchanged, so the result is never narrower than it.
        // A / or * there opens no comment either: that reading is a third one, added to the other two, never in place of them.
        const blanked = regexBlanked(text);
        const readings = [blanked?.quotes, blanked?.all];
        // A template literal with no ${} (`./docs/evil.js`) is a string: each reading is read again with those templates' backticks
        // made quotes (double, or single where the body holds a double quote), besides itself.
        if (text.includes("`")) for (const r of [text, blanked?.quotes, blanked?.all]) if (r !== undefined) readings.push(templatesQuoted(r));
        for (const other of readings) {
          if (other === undefined) continue;
          jsStep(other.length);
          quoted.push(...quotedTokens(other));
          operand.push(...operandTokens(other, commands, escCommands));
        }
        return { quoted, operand: [...operand, ...commands], esc: escCommands };
      }, () => undefined);
      // A file whose literals could not be read is held, and not remembered as having none.
      if (!read) {
        fail(ctx, "scanner fault");
        return;
      }
      lits = read;
      (ctx.literals ??= new Map()).set(key, lits);
    }
    for (const tok of lits.quoted) addLiteralToken(ctx, tok);
    for (const tok of lits.operand) addLiteralToken(ctx, tok, true);
    const esc = lits.esc ?? [];
    if (esc.length > 0 && !ctx.hold) underOwnMarks(ctx, () => {
      for (const tok of esc) addLiteralToken(ctx, tok, true);
    }, true);
  }
}

function addPrefixDir(ctx: Ctx, dir: string): void {
  if (!dir || badPath(dir)) return;
  widened = true;
  if (noWiden) return;
  for (const [logical, key] of ctx.logical) {
    if (logical !== dir && !logical.startsWith(`${dir}/`)) continue;
    if (isManifest(logical)) continue;
    ctx.files.add(key);
    if (ctx.fromGyp) ctx.gypFiles.add(key);
  }
}

// Docs stay out. Tests and workflows stay out unless the computed tail could name them.
function widenPackage(ctx: Ctx, reachTests: boolean, reachFlows: boolean): void {
  widened = true;
  if (noWiden) return;
  for (const [logical, key] of ctx.logical) {
    if (isManifest(logical) || isDocSurface(logical)) continue;
    if (!reachTests && isTestSurface(logical)) continue;
    if (!reachFlows && isWorkflowSurface(logical)) continue;
    ctx.files.add(key);
    if (ctx.fromGyp) ctx.gypFiles.add(key);
  }
}

function widenEvery(ctx: Ctx): void {
  widened = true;
  if (noWiden) return;
  for (const [logical, key] of ctx.logical) {
    if (isManifest(logical)) continue;
    ctx.files.add(key);
    if (ctx.fromGyp) ctx.gypFiles.add(key);
  }
}

// The widening of a `late` tier (what only the read of the written names finds): it takes no file into the reach. The scopes that run after it (the
// stage pass, the self-run, backslash and bare-line readings) record the files they add beyond the file set, and the sets they are compared on show a
// main or bin moved between two files; a file set filled first leaves those records empty on both sides, and a literal that names an addon by its
// stem finds it taken in and raises no stop (script depth). So every file but the manifests goes to the record of its own (ctx.wsFiles, carried as
// `wsFiles`, held on a byte change) and the reach stays as main had it.
function widenEveryLate(ctx: Ctx): void {
  widened = true;
  if (noWiden && !inLoose) return;
  const rec = (ctx.wsFiles ??= new Set<string>());
  for (const [logical, key] of ctx.logical) if (!isManifest(logical)) rec.add(key);
}

// A non-static JS file with no computed file load keeps its own directory.
// Python, shell, and extensionless entries use that same floor.
function narrowWiden(ctx: Ctx, fromKey: string): void {
  addSameDir(ctx, fromKey);
  addNative(ctx);
  addScannedLiterals(ctx);
}

function widenJs(ctx: Ctx, key: string, text: string): void {
  budgeted(text.length, () => widenJsScan(ctx, key, text), () => fail(ctx, "scanner fault"));
}
function addSameDirIf(ctx: Ctx, key: string, tier: JsTier): void {
  if (tier.pkg || tier.dirs.length === 0 || tier.same) addSameDir(ctx, key);
}
/** Whether a file adds its own hold (a write to a loader surface and a start) beyond what its tier already reaches: for a price run and the rows. */
export function holdsWriteSpawn(fromKey: string, source: string): boolean {
  writeSpawn = false;
  const tier = classifyJs(fromKey, source);
  return writeSpawn && !tier.all;
}
function widenJsScan(ctx: Ctx, key: string, text: string): void {
  writeSpawn = false;
  const tier0 = classifyJs(key, text);
  // An exported loader (a parameter load released because nothing in its own file calls the export) is called by any file that requires this one,
  // with values this read does not see: held whole when another file of the package names this file in a literal relative load.
  const expHeld = !tier0.all && tier0.exp === true && requiredElsewhere(ctx, key);
  const tier = expHeld ? { ...tier0, all: true } : tier0;
  // A whole-package tier that only the index read added leaves the write-and-spawn record as it was: main's files still come out.
  // The replay of an unresolved line reads with noWiden: widenEvery adds nothing there, so the writer's own record is all it leaves, and it stays whatever holds the package.
  // Both are taken before any recursive read: a literal this file names is classified by the same entry, which resets the flags of the last read.
  const ws = writeSpawn && (!tier.all || indexOnlyAll || heldAll || inLoose);
  // A file held whole by a hold of this change keeps both records whatever the early exits of that hold left unread: the self-run comparison must not depend on what a later hold overwrote.
  const looseAll = tier.all && (inLoose || heldAll || expHeld);
  if (tier.all) widenEvery(ctx);
  else {
    if (tier.pkg) widenPackage(ctx, tier.tests, tier.flows);
    // The package tier leaves docs out; a directory a literal-headed load names, and the hook's own folder, stay in whole.
    if (!tier.pkg || tier.same) addSameDirIf(ctx, key, tier);
    for (const dir of tier.dirs) addPrefixDir(ctx, dir);
  }
  for (const path of tier.lits) addLogical(ctx, path);
  addNative(ctx);
  addScannedLiterals(ctx);
  if (tier.late && !tier.all) widenEveryLate(ctx);
  // The replay adds no file to the reach for a whole-package tier, so the late record (docs included) is made here, as the written-argument tier makes it.
  // (A file that is no writer has it too: the written-argument tier is read only when nothing held the package first.)
  if (looseAll) widenEveryLate(ctx);
  // widenEvery and noteWriteSpawn touch separate state (noteWriteSpawn reads no ctx.files), so their order does not matter.
  if (ws || looseAll || (tier.late && !tier.all)) (ctx.wsWriters ??= new Set<string>()).add(key);
  if (ws) noteWriteSpawn(ctx);
}

// Every file of the package a literal relative load names, read from every .js/.cjs/.mjs file's text (comments dropped), with the files that name it.
// Built once per context, only when an exported loader asks. A name is matched as Node resolves it: the file itself, with an extension added, or a
// directory's index. A load the read cannot decode names nothing here (that file holds on its own).
const reqIndex = new WeakMap<Ctx, Map<string, Set<string>>>();
function requiredElsewhere(ctx: Ctx, key: string): boolean {
  let idx = reqIndex.get(ctx);
  if (!idx) {
    idx = new Map();
    reqIndex.set(ctx, idx);
    const load = new RegExp(LITERAL_LOAD.source, "g");
    for (const k of ctx.logical.values()) {
      if (!/\.(?:js|cjs|mjs)$/i.test(k)) continue;
      const bytes = ctx.bytes.get(k);
      if (!bytes) continue;
      const src = dec.decode(bytes);
      for (const m of (codeOnly(src, [], true) ?? src).matchAll(load)) {
        let spec = m[2] || m[4] || m[6] || "";
        if (spec.includes("\\")) spec = decodeJsString(spec) ?? "";
        const target = spec.startsWith(".") ? relFrom(k, spec) : undefined;
        if (!target) continue;
        const at = idx.get(target);
        if (at) at.add(k);
        else idx.set(target, new Set([k]));
      }
    }
  }
  const bare = key.replace(/\.(?:js|cjs|mjs)$/i, "");
  const dir = /(?:^|\/)index\.(?:js|cjs|mjs)$/i.test(key) ? key.slice(0, Math.max(0, key.lastIndexOf("/"))) : undefined;
  for (const name of [key, bare, ...(dir !== undefined ? [dir] : [])]) for (const from of idx.get(name) ?? []) if (from !== key) return true;
  return false;
}

// A file that writes a loader surface and starts a process or loads code can change what any later file does, so every file of the package but the manifests and
// the docs is a file the release shows when its bytes change. They go to a record of their own (ctx.wsFiles, carried as `wsFiles`, read after every reach
// comparison like npmFiles): the reach, the tier flags and the details the other rules compute are exactly what they were. Once per context.
function noteWriteSpawn(ctx: Ctx): void {
  if ((noWiden && !inLoose) || ctx.wsDone) return;
  ctx.wsDone = true;
  const rec = (ctx.wsFiles ??= new Set<string>());
  for (const [logical, key] of ctx.logical) if (!isManifest(logical) && !isDocSurface(logical)) rec.add(key);
}

type JsEffect =
  | { t: "none" }
  | { t: "same" }
  | { t: "lit"; path: string }
  | { t: "prefix"; dir: string }
  | { t: "pkg"; tests: boolean; flows: boolean }
  | { t: "all" };

// `late`: the file widens to every file only after the literals of the files already scanned are read (the read of the written names found it): the
// widening there would take every file in first, and a literal then finds its file already taken in and raises no stop (script depth) that the scan
// without the widening raises.
export type JsTier = { all: boolean; pkg: boolean; tests: boolean; flows: boolean; same: boolean; dirs: string[]; lits: string[]; late?: boolean; exp?: boolean };

// eval/Function/vm of a value we cannot see can load any file, docs included.
// A string literal or a read of a literal path is not that shape.
// The local names bound to the path module and to its join and resolve: const path = require("path"), import path from "node:path",
// const { join } = require("path"), import { resolve as r } from "path", const { join } = path.
let pathScans = 0;
/** Passes pathNames has made over a text for the names bound to the path module, for tests. */
export function pathScanCount(): number {
  return pathScans;
}
function pathNames(keep: string): { mods: Set<string>; fns: Set<string> } {
  const mods = new Set<string>();
  const fns = new Set<string>();
  const SPEC = String.raw`['"](?:node:)?path(?:\/(?:posix|win32))?['"]`;
  const id = String.raw`[A-Za-z_$][\w$]*`;
  for (const m of keep.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+(${id})\s*=\s*require\(\s*${SPEC}\s*\)`, "g"))) mods.add(m[1]!);
  for (const m of keep.matchAll(new RegExp(String.raw`\bimport\s+(?:\*\s*as\s+)?(${id})\s+from\s*${SPEC}`, "g"))) mods.add(m[1]!);
  for (const m of keep.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+(${id})\s*=\s*require\(\s*${SPEC}\s*\)\s*\.\s*(?:(?:posix|win32)\s*\.\s*)?(?:join|resolve)(?=[ \t]*(?:;|,|\r?\n|$|\}))`, "g"))) fns.add(m[1]!);
  const members = (list: string) => {
    for (const part of list.split(",")) {
      const mm = /^\s*(join|resolve)\s*(?:(?::|\bas\b)\s*([A-Za-z_$][\w$]*))?\s*$/.exec(part);
      if (mm) fns.add(mm[2] ?? mm[1]!);
    }
  };
  for (const m of keep.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*require\(\s*${SPEC}\s*\)`, "g"))) members(m[1]!);
  for (const m of keep.matchAll(new RegExp(String.raw`\bimport\s*\{([^{}]*)\}\s*from\s*${SPEC}`, "g"))) members(m[1]!);
  // The names bound to the module are read off the text in one pass each, not one pass per name (a pass per name reads the whole text once per
  // alias, which grows with the square of the file). A match is kept when the name it reads is a bound one, and it is skipped when it starts inside
  // the text an earlier match of that same name read (the name included), as a pass of its own would: the statement can start inside a name that
  // ends in a keyword (p$var).
  pathScans += 2;
  const resumeAt = new Map<string, number>();
  for (const m of keep.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*(?=(${id})(?![\w$]))`, "g"))) {
    const name = m[2]!;
    const at = m.index ?? 0;
    if (!mods.has(name) || at < (resumeAt.get(name) ?? 0)) continue;
    resumeAt.set(name, at + m[0].length + name.length);
    members(m[1]!);
  }
  const resumeFn = new Map<string, number>();
  for (const m of keep.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+(${id})\s*=\s*(?=((${id})\s*\.\s*(?:(?:posix|win32)\s*\.\s*)?(?:join|resolve))(?=[ \t]*(?:;|,|\r?\n|$|\})))`, "g"))) {
    const name = m[3]!;
    const at = m.index ?? 0;
    if (!mods.has(name) || at < (resumeFn.get(name) ?? 0)) continue;
    resumeFn.set(name, at + m[0].length + m[2]!.length);
    fns.add(m[1]!);
  }
  return { mods, fns };
}
// True when text ends in a call of path.join or path.resolve through a name bound to the path module.
function endsInPathCall(before: string, names: { mods: Set<string>; fns: Set<string> }): boolean {
  const m = /(?<![\w$.])([A-Za-z_$][\w$]*)(?:\s*\.\s*(?:posix|win32))?(?:\s*\.\s*(join|resolve))?\s*\(\s*$/.exec(before);
  if (!m) return false;
  return m[2] !== undefined ? names.mods.has(m[1]!) : names.fns.has(m[1]!);
}
export function processHazard(source: string): boolean {
  return processHazardMain(source) || indexKeyUse(source);
}
// The answer without the index read: hasUnbounded and classifyJs add that read at the end of their own scan.
function processHazardMain(source: string): boolean {
  return budgeted(source.length, () => processHazardScan(source), () => true);
}
function processHazardScan(source: string): boolean {
  // Comments out first (strings kept) so the alias statements can be read, then strings out so no word inside a message counts.
  const names = ["process"];
  const keep = codeOnly(source, [], true);
  // A file the scan cannot read is a hazard: it stopped at something it could not settle (an ambiguous slash, a bracket it cannot match, an
  // HTML-like comment that a script reads as a comment and a module as code, a string with a line separator in it), and whatever it hides
  // would have been caught if it had read. No test on the raw text can say what the rest of the file holds, so none is tried.
  if (keep === undefined) return true;
  const code = codeOnly(stripProcessAliases(keep, names), names);
  if (code === undefined) return true;
  if (PROCESS_LOADER_WORDS.test(code) || steeringKey(code)) return true;
  if (bracketIndex(code).mismatch) return true;
  // A computed member of the global object can be the process object.
  if (/(?<![\w$.])(?:globalThis|global)\s*(?:\?\.)?\s*\[/.test(code)) return true;
  // An escape in code can spell process or a loader word.
  if (code.includes("\\")) return true;
  // Any load of the process module other than the plain alias statement (require("process")[..], import("process"),
  // import { default as p } from "process") is a name for it that is not tracked.
  if (LOADS_PROCESS.test(stripProcessAliases(keep, [])) || dangerousStringUse(source) || dangerousLiteralKey(keep)) return true;
  // A require, import() or require.resolve whose argument reads process cannot be classified, unless every read is a complete
  // read put in front of a string (process.cwd() + "/tools/") or the manifest path (dirname(process.env.npm_package_json)).
  const flat = code.replace(/`/g, " ");
  const pathBindings = pathNames(keep);
  const word = new RegExp(`(?<![\\w$])(?<![^\\x00-\\x7f\\s])(?:${names.join("|").replace(/\$/g, "\\$")})(?![\\w$])(?![^\\x00-\\x7f\\s])`, "g");
  for (const m of flat.matchAll(/(?:\brequire(?:\s*\.\s*resolve)?|\bimport)\s*\(/g)) {
    const args = argsOf(flat, (m.index ?? 0) + m[0].length - 1);
    if (args === undefined) return true;
    for (const w of args.matchAll(word)) {
      const at = w.index ?? 0;
      READ_AFTER.lastIndex = at + w[0].length;
      const read = READ_AFTER.exec(args);
      if (!read) return true;
      const after = args.slice(at + w[0].length + read[0].length);
      const prefixed = /^\s*\+\s*""/.test(after) && (/^\s*\.\s*cwd\s*\(\s*\)$/.test(read[0]) || /^\s*\.\s*env\s*\.\s*INIT_CWD$/.test(read[0]));
      const manifest = /\.\s*npm_package_json$/.test(read[0]) && /dirname\s*\(\s*$/.test(args.slice(0, at));
      // platform and arch name one of a few fixed values: a file-name selector, not a path.
      const selector = /^\s*\.\s*(?:platform|arch)$/.test(read[0]);
      // path.join(process.cwd(), "x.js") and path.resolve(process.cwd(), ...): the root, then literal segments.
      const joined = (/^\s*\.\s*cwd\s*\(\s*\)$/.test(read[0]) || /^\s*\.\s*env\s*\.\s*INIT_CWD$/.test(read[0])) && endsInPathCall(args.slice(0, at), pathBindings) && /^(?:\s*,\s*"")+\s*\)/.test(after);
      if (!prefixed && !manifest && !selector && !joined) return true;
    }
  }
  return processValueUse(code, names, true, strictFileOf(keep, code, source));
}

// setTimeout or setInterval whose first argument is a string or built from one: that string is run as code.
function timerGetsCode(code: string): boolean {
  // The scan writes a template as a lone backtick, which argsOf would read as an open quote.
  const plain = code.replace(/`/g, "§");
  for (const m of plain.matchAll(/(?<![\w$.])(?:(?:globalThis|global|window|self)\s*(?:\?\.|\.)\s*)?(?:setTimeout|setInterval)\s*\(/g)) {
    const args = argsOf(plain, (m.index ?? 0) + m[0].length - 1);
    if (args === undefined) return true;
    const first = firstArg(args).trim();
    if (first.startsWith('""') || first.startsWith("§") || (/\+/.test(first) && !/=>|function/.test(first))) return true;
  }
  return false;
}

// An identifier key that names a variable steering the next process, as the key of an object literal ({ NODE_OPTIONS: x }).
function steeringKey(code: string): boolean {
  const brIdx = bracketIndex(code);
  for (const m of code.matchAll(/(?<![\w$.?])([A-Za-z_$][\w$]*)\s*:(?!:)/g)) {
    const strong = STEERING_NAME.test(m[1]!);
    if (!strong && !/^(?:PATH|Path|ENV)$/.test(m[1]!)) continue;
    let q = m.index ?? 0;
    while (q > 0 && /\s/.test(code[q - 1]!)) q--;
    if ((q === 0 || /[{,]/.test(code[q - 1]!)) && (strong || envObjectLiteral(code, m.index ?? 0, undefined, brIdx))) return true;
  }
  // A computed key in an object literal that spreads process.env or sits under env: the name is not shown.
  for (const m of code.matchAll(/[{,]\s*\[/g)) {
    const open = (m.index ?? 0) + m[0].length - 1;
    const close = brIdx.closer[open]! >= 0 ? brIdx.closer[open]! : code.length;
    if (close < code.length && codeAfter(code, close + 1, 1) === ":" && envObjectLiteral(code, open, undefined, brIdx)) return true;
  }
  const mentionsEnv = /(?:^|[^\w$.]|\.\.\.)process\s*(?:\?\.|\.)\s*env(?![\w$])/.test(code);
  // Any assignment to a member with such a name (env.NODE_OPTIONS = x on a copied environment); PATH and ENV where the file
  // handles the environment at all.
  for (const m of code.matchAll(/(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)\s*(?:\|\||&&|\?\?|\*\*|>>>|<<|>>|[-+*\/%&|^])?=(?![=>])/g)) {
    if (STEERING_NAME.test(m[1]!) || (mentionsEnv && /^(?:PATH|Path|ENV)$/.test(m[1]!))) return true;
  }
  // A shorthand key ({ ...process.env, PATH }).
  for (const m of code.matchAll(/[{,]\s*(PATH|Path|ENV)\s*(?=[,}])/g)) {
    if (envObjectLiteral(code, (m.index ?? 0) + m[0].indexOf(m[1]!), undefined, brIdx)) return true;
  }
  return false;
}

// Text that loads a file by a computed name: require or import not followed by a call whose whole argument is one plain string,
// module.require, module.parent, module.children, process.mainModule. Read on the unescaped text of a body.
const LOADER_BODY = /(?<![\w$.])(?:require|import)(?![\w$])(?!\s*\(\s*(["'`])[^"'`\\$]*\1\s*\))|\bmodule\s*(?:\?\.|\.)\s*(?:require|parent|children)\b|\bprocess\s*(?:\?\.|\.)\s*mainModule\b/;
// The text a plain string literal (a template without a dollar-brace) stands for, or undefined when the argument is anything else.
function literalText(arg: string): string | undefined {
  const m = /^(?:'((?:[^'\\\n]|\\[\s\S])*)'|"((?:[^"\\\n]|\\[\s\S])*)"|`((?:[^`\\$]|\\[\s\S])*)`)$/.exec(arg);
  return m ? unescapeText(m[1] ?? m[2] ?? m[3] ?? "") : undefined;
}
function unescapeText(raw: string): string {
  jsStep(1 + raw.length / 16);
  return raw.replace(/\\(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(\r\n|[\s\S]))/g, (_a, u1, u2, x, c) => {
    const hex = u1 ?? u2 ?? x;
    if (hex !== undefined) {
      const cp = parseInt(hex, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    }
    return c === "n" ? "\n" : c === "t" ? "\t" : c === "r" ? "\r" : c === "\n" || c === "\r\n" ? "" : c;
  });
}
// The strings in an expression, unescaped and joined, found by one hand walk (each character visited once, charged): a quote opens a string
// that runs to its closing quote (a ' or " to the end of its line, a template to the end of the text), an escape skips a character. A
// string with no closing quote counts up to where the walk stopped. No regex runs from each quote, so no run of escapes is read twice.
function stringPieces(body: string): string {
  jsStep(1 + body.length / 16);
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c !== "'" && c !== '"' && c !== "`") continue;
    let j = i + 1;
    while (j < body.length && body[j] !== c && (c === "`" || body[j] !== "\n")) j += body[j] === "\\" ? 2 : 1;
    out += unescapeText(body.slice(i + 1, Math.min(j, body.length)));
    i = j;
  }
  return out;
}
// Every name in a body outside its strings is a path or read helper that is called (require(...), readFileSync(...)) or __dirname / __filename. A bare name (const path = "..."; new Function("p", path)) is a value of unknown text.
function namesAreHelperCalls(bare: string): boolean {
  jsStep(1 + bare.length / 16);
  for (const m of bare.matchAll(/[A-Za-z_$][\w$]*/g)) {
    const id = m[0];
    if (!CALL_OK.has(id)) return false;
    if (id === "__dirname" || id === "__filename") continue;
    const at = m.index ?? 0;
    let e = at + id.length;
    while (e < bare.length && bare[e]! <= " ") e++;
    if (bare[e] !== "(") return false;
  }
  return true;
}
const CALL_OK = new Set(["require", "fs", "path", "readFileSync", "readFile", "open", "__dirname", "__filename", "join", "resolve", "toString", "String", "utf8", "posix"]);
// `text` is comment-free; `source` is the file's own text for the checks that need it (a template literal is not a directive).
export function hasUnbounded(text: string, source: string): boolean {
  return budgeted(source.length, () => hasUnboundedScan(text, source), () => true);
}
// The loader reached in ways the named checks do not read, each as unbounded as require(variable) (a computed member of module, require or
// Module already is):
// - a module cache entry's loader: a value read from require.cache, Module._cache or module.constructor._cache, or a name it is stored
//   in, whose require, constructor, _load or load is taken in the same expression (Object.values(require.cache)[0].constructor._load(f));
//   a value reduced to a count (Object.keys(require.cache).length, .size) is not followed, and neither is a delete of cache keys.
//   Module._load, x.constructor._load and _load of require("module") (or of a name holding it) also load any path.
// - the loader handed to a function as `this` (p[k].call(module, ...), g.apply(module, ...)), except Object.prototype's read-only checks
//   (hasOwnProperty.call(module, k)) and the module's data members (module.exports, module.filename, module.id, ...);
// - Reflect, an alias of it (const R = Reflect) or a function destructured from it (const { apply } = Reflect): apply or construct with
//   the loader first, or get of the loader whose result is called (R.get(module, "require")(f)). Other Reflect calls (has, ownKeys,
//   defineProperty) only read or define.
// Every scan is charged to the JS budget; the receiver chain and the assignment's left side are walked by hand, and spaced member chains were
// measured to stay linear.
// Members of module or require that are data, not a loader: filename, id, path, paths, loaded, require.resolve and require.extensions,
// and exports or a member of it not named like a loader (module.exports.require may hold one). parent, children and the cache hold modules.
const LOADER_DATA = String.raw`(?!\s*(?:\?\.|\.)\s*(?:filename|id|path|paths|loaded|resolve|extensions)(?![\w$])|\s*(?:\?\.|\.)\s*exports(?![\w$])(?!\s*(?:\?\.|\.)\s*(?:require|_load|load|constructor)(?![\w$])))`;
const LOADER_HEAD = String.raw`\s*(?:module|require|Module)${LOADER_DATA}(?:\s*(?:\?\.|\.)\s*[\w$]+)*\s*`;
// apply / construct: the loader is the first argument. get: the loader is the first argument and the result is called.
const loaderCalls = (head: string): Record<string, RegExp> => ({
  apply: new RegExp(`^${head}[,)]`),
  construct: new RegExp(`^${head}[,)]`),
  get: new RegExp(`^${head},[^()]{0,200}\\)\\s*(?:\\(|(?:\\?\\.|\\.)\\s*(?:call|apply|bind)\\s*\\()`),
});
const LOADER_CALL = loaderCalls(LOADER_HEAD);
// A file that assigns require or module to a member of module or require (module.exports = require, module.exports.box = module,
// require.resolve = module.require) can hold a loader in any data member: there the data exceptions are off.
const LOADER_CALL_STRICT = loaderCalls(String.raw`\s*(?:module|require|Module)(?:\s*(?:\?\.|\.)\s*[\w$]+)*\s*`);
// Names that hold the loader: assigned module, require, another such name, or a .require, .main or .parent member of one (const a = module;
// const b = a; const r = module.require), in up to four rounds and at most 64 names. A name followed by a call, a member or an index is not
// the loader itself (module.exports, module.id), so it is no holder. One regex pass per round, charged.
let holdersText: string | undefined;
let holdersSet: Set<string> | undefined;
let holdersOver = false;
// holdersOver: past four rounds (a chain deeper than four) or 64 names the names are not followed further; the caller holds on any take in the file.
function loaderHolders(code: string): Set<string> {
  if (holdersText === code && holdersSet) return holdersSet;
  const names = new Set<string>();
  const known = ["module", "require"];
  let over = false;
  for (let round = 0; round < 5; round++) {
    jsStep(1 + code.length / 16);
    const re = new RegExp(String.raw`(?<![\w$.])([A-Za-z_$][\w$]*)\s*=(?!=)\s*(?:${known.map((n) => n.replace(/\$/g, "\\$")).join("|")})(?:\s*(?:\?\.|\.)\s*(?:require|main|parent))*(?![\w$])(?!\s*(?:\(|\.|\[))`, "g");
    let added = false;
    for (const m of code.matchAll(re)) {
      jsStep();
      const n = m[1]!;
      if (n === "module" || n === "require" || names.has(n)) continue;
      if (names.size >= 64 || round === 4) {
        over = true;
        break;
      }
      names.add(n);
      known.push(n);
      added = true;
    }
    if (!added || over) break;
  }
  holdersText = code;
  holdersSet = names;
  holdersOver = over;
  return names;
}
// The "= module" or "= require" of an assignment, found by regex from the "=" (each tried once); its left side is walked back by hand,
// one member per step (charged), so no regex backtracks over a chain of members.
const LOADER_RHS = /(?<![=!<>+\-*/%&|^?])=(?!=)\s*(?:module|require)(?![\w$])(?!\s*\()(?!\s*(?:\?\.|\.)\s*(?:exports|filename|id|path|paths|loaded|resolve|extensions)(?![\w$]))/g;
function loaderAssigned(code: string): boolean {
  for (const m of code.matchAll(LOADER_RHS)) {
    jsStep();
    let k = m.index ?? 0;
    const back = () => {
      const from = k;
      while (k > 0 && /\s/.test(code[k - 1]!)) k--;
      jsStep(1 + (from - k) / 16);
    };
    // The members, last first: "a.b.c =" gives c, b, a. A member that is not the last and is module, require or exports roots a chain.
    for (let n = 0; ; n++) {
      back();
      const end = k;
      while (k > 0 && /[\w$]/.test(code[k - 1]!)) k--;
      jsStep(1 + (end - k) / 16);
      if (k === end) break;
      if (n > 0 && /^(?:module|require|exports)$/.test(code.slice(k, end))) return true;
      back();
      if (code[k - 1] !== ".") break;
      k--;
      if (code[k - 1] === "?") k--;
    }
  }
  return false;
}
const CACHE_READ = /(?<![\w$.])(?:require\s*(?:\?\.|\.)\s*cache|(?:Module|module\s*(?:\?\.|\.)\s*constructor)\s*(?:\?\.|\.)\s*_cache)(?![\w$])/g;
const LOADER_TAKE = /(?:\?\.|\.)\s*(?:require|constructor|_load|load)(?![\w$])|\brequire\s*:/;
// A value reduced to a count right after it: Object.keys(require.cache).length, c.size.
const COUNTED = /^[\s)]*(?:\?\.|\.)\s*(?:length|size)(?![\w$])/;
// The "{" opening a pattern that ends at close, looked for only in the 512 characters before it.
function patternOpen(code: string, close: number): number {
  const from = Math.max(0, close - 512);
  jsStep(1 + (close - from) / 64);
  const rel = code.slice(from, close).lastIndexOf("{");
  return rel < 0 ? -1 : from + rel;
}
// The statement around index i: from after the last ; { } or newline before it to the next ; or newline, at most 2000 characters each
// way, and its top-level commas (const n = a, x = b), which cut it into expressions. A walk cut short by the 2000-character limit starts
// inside an unknown nesting, so it is not cut. Every character walked is charged.
type Stmt = { a: number; b: number; cuts: number[]; cut: boolean };
// What the walks forward to the next ; or line break have found, shared by the statements of one scan: [from, to) holds none, or hit is the
// first one at or after from. A walk starting where an earlier one passed reads on from there, so many statements inside one stretch pay for
// it once.
type BreakMemo = { from: number; to: number; hit: number };
function breakFrom(code: string, memo: BreakMemo, from: number, cap: number): number {
  if (from < memo.from || from > (memo.hit >= 0 ? memo.hit : memo.to)) {
    memo.from = from;
    memo.to = from;
    memo.hit = -1;
  }
  if (memo.hit >= 0) return Math.min(memo.hit, cap);
  let k = memo.to;
  const end = Math.min(cap, code.length);
  jsStep(1 + Math.max(0, end - k) / 8);
  while (k < end && code[k] !== ";" && code[k] !== "\n") k++;
  if (k < code.length && k < cap) memo.hit = k;
  else memo.to = Math.max(memo.to, k);
  return Math.min(k, cap);
}
// The statement walk of the first pass, as before the second pass existed: its start and end, and the same reuse and comma buckets.
function statementAtFirst(code: string, i: number, len: number): { a: number; b: number; cuts: number[] } {
  let a = i;
  while (a > 0 && i - a < 2000 && !/[;{}\n]/.test(code[a - 1]!)) a--;
  let b = i + len;
  while (b < code.length && b - i < 2000 && !/[;\n]/.test(code[b]!)) b++;
  jsStep(1 + (b - a));
  const cuts: number[] = [];
  if (a > 0 && i - a >= 2000) return { a, b, cuts };
  let depth = 0;
  for (let k = a; k < b; k++) {
    const c = code[k]!;
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth = Math.max(0, depth - 1);
    else if (c === "," && depth === 0) cuts.push(k);
  }
  return { a, b, cuts };
}
function statementAt(code: string, i: number, len: number, fwd: number, memo: BreakMemo): Stmt {
  let a = i;
  while (a > 0 && i - a < 2000 && !/[;{}\n]/.test(code[a - 1]!)) a--;
  const b = breakFrom(code, memo, i + len, i + len + fwd);
  jsStep(1 + (b - a) / 8);
  const cut = b < code.length && code[b] !== ";" && code[b] !== "\n";
  const cuts: number[] = [];
  if (a > 0 && i - a >= 2000) return { a, b, cuts, cut };
  let depth = 0;
  for (let k = a; k < b; k++) {
    const c = code[k]!;
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth = Math.max(0, depth - 1);
    else if (c === "," && depth === 0) cuts.push(k);
  }
  return { a, b, cuts, cut };
}
// Names bound to require("module") or require("node:module") (also module.require(...)), and whether its _load is called directly. Read
// from the code text, which drops comments and keeps strings and regex bodies, without telling code from strings: a require("module")
// inside a string reads as one too, which only widens (the caller runs this when the code has a _load or a cache read). White space
// before and after is walked without a limit, and a receiver chain before it (module., require.main., a.b.) is walked back by hand, one
// step per member, so no regex backtracks over it; every match and every step is charged.
const MODULE_REQUIRE = /(?<![\w$])require\s*\(\s*(["'`])(?:node:)?module\1\s*\)/g;
const LOAD_AFTER = /\s*(?:\?\.|\.)\s*_load\s*(?:\?\.\s*)?(?:\(|(?:\?\.|\.)\s*(?:call|apply|bind)\s*\()/y;
function moduleRequires(text: string): { names: string[]; direct: boolean } {
  const names: string[] = [];
  let direct = false;
  jsStep(1 + text.length / 16);
  for (const m of text.matchAll(MODULE_REQUIRE)) {
    jsStep(1 + m[0].length / 16);
    const end = (m.index ?? 0) + m[0].length;
    LOAD_AFTER.lastIndex = end;
    if (LOAD_AFTER.test(text)) direct = true;
    const back = (k: number) => {
      const from = k;
      while (k > 0 && /\s/.test(text[k - 1]!)) k--;
      jsStep(1 + (from - k) / 16);
      return k;
    };
    // The receiver chain before require( (module.require, require.main.require, a.b.require): back over ".", the member name, repeated.
    let at = m.index ?? 0;
    for (;;) {
      let q = back(at);
      if (text[q - 1] !== ".") break;
      q = back(text[q - 2] === "?" ? q - 2 : q - 1);
      const idEnd = q;
      while (q > 0 && /[\w$]/.test(text[q - 1]!)) q--;
      jsStep(1 + (idEnd - q) / 16);
      if (q === idEnd) break;
      at = q;
    }
    // const NAME = require("module"): walk back over white space, "=", white space, the name, white space, the keyword.
    let k = back(at);
    if (text[k - 1] !== "=" || /[=!<>+\-*/%&|^?]/.test(text[k - 2] ?? "")) continue;
    k = back(k - 1);
    const nameEnd = k;
    while (k > 0 && /[\w$]/.test(text[k - 1]!)) k--;
    const name = text.slice(k, nameEnd);
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) continue;
    k = back(k);
    if (/(?<![\w$.])(?:const|let|var)$/.test(text.slice(Math.max(0, k - 6), k))) names.push(name.replace(/\$/g, "\\$"));
  }
  return { names, direct };
}
// The name an object literal opening at code[open] is stored in: "= {" gives the name before the "=", "key: {" is followed out to the
// brace around it (up to four levels). null when it is not known (a call argument, a list element, a member target); undefined when the
// brace is no literal (a block). Every step is charged.
function braceTarget(code: string, open: number): string | null | undefined {
  const skip = (k: number) => {
    const from = k;
    while (k > 0 && /\s/.test(code[k - 1]!)) k--;
    jsStep(1 + (from - k) / 16);
    return k;
  };
  for (let level = 0; level < 4; level++) {
    let q = skip(open);
    const ch = code[q - 1];
    if (ch === "=" && !/[=!<>+\-*/%&|^?]/.test(code[q - 2] ?? "")) {
      q = skip(q - 1);
      const end = q;
      while (q > 0 && /[\w$]/.test(code[q - 1]!)) q--;
      jsStep(1 + (end - q) / 16);
      return q < end && code[q - 1] !== "." ? code.slice(q, end) : null;
    }
    if (ch === ":") {
      q = skip(q - 1);
      const end = q;
      // A case label or the default label of a switch ("case 1: {", "case 'a': {", "; default: {") opens a block, not a literal.
      jsStep(1 + 96 / 16);
      if (/(?:^|[;{}\s)])case\s[^:;{}]*$|[;}]\s*default$/.test(code.slice(Math.max(0, end - 96), end))) return undefined;
      while (q > 0 && /[\w$]/.test(code[q - 1]!)) q--;
      jsStep(1 + (end - q) / 16);
      if (q === end) return null;
      q = skip(q);
      if (code[q - 1] !== "{") return null;
      open = q - 1;
      continue;
    }
    if (ch === "(" || ch === "," || ch === "[") return null;
    // A word before the brace: return { ... } and its kin hold a literal of unknown owner; else, try, a class head, a function body are blocks.
    if (ch !== undefined && /[\w$]/.test(ch)) {
      let w = q;
      while (w > 0 && /[\w$]/.test(code[w - 1]!)) w--;
      jsStep(1 + (q - w) / 16);
      return /^(?:return|throw|yield|await|typeof|void|delete|new|in|of|case)$/.test(code.slice(w, q)) ? null : undefined;
    }
    // An operator before the brace (a ? { .. } : { .. }, a || { .. }) holds a literal of unknown owner.
    if (ch !== undefined && /[?|&!+\-*/%<^~]/.test(ch)) return null;
    return undefined;
  }
  return null;
}
// The owner of a cache read at code[i]: walked outwards by bracket depth (charged, at most 4096 characters) to the "{" around it, through
// any call or list on the way. A literal's name (const o = { a: {}, e: <read> }), null when the literal's owner is not known or the walk is
// too long, undefined when the read is in no literal (a block, or no brace at all).
function ownerOf(code: string, i: number): string | null | undefined {
  let depth = 0;
  const stop = Math.max(0, i - 4096);
  jsStep(1 + (i - stop) / 16);
  for (let k = i - 1; k >= stop; k--) {
    const c = code[k]!;
    if (c === ")" || c === "]" || c === "}") depth++;
    else if (c === "(" || c === "[" || c === "{") {
      if (depth > 0) depth--;
      else if (c === "{") return braceTarget(code, k);
    }
  }
  return stop > 0 ? null : undefined;
}
// The "}" of a pattern whose "=" comes just before the expression starting at a (or at its first character): white space and line breaks of any
// kind are walked, at most 512 characters each way, every step charged. -1 when the expression is not the right side of a destructuring.
function patternClose(code: string, a: number): number {
  let f = a;
  while (f < code.length && f - a < 512 && isSpaceCode(code.charCodeAt(f))) f++;
  let eq = -1;
  if (code[f] === "=" && code[f + 1] !== "=" && code[f + 1] !== ">") eq = f;
  else {
    let k = a;
    while (k > 0 && a - k < 512 && isSpaceCode(code.charCodeAt(k - 1))) k--;
    jsStep(1 + (a - k) / 16);
    if (code[k - 1] === "=" && !/[=!<>+\-*/%&|^?]/.test(code[k - 2] ?? "")) eq = k - 1;
  }
  jsStep(1 + (f - a) / 16);
  if (eq < 0) return -1;
  let k = eq;
  while (k > 0 && eq - k < 512 && isSpaceCode(code.charCodeAt(k - 1))) k--;
  jsStep(1 + (eq - k) / 16);
  return code[k - 1] === "}" ? k - 1 : -1;
}
function cacheEntryLoader(code: string, text: string): boolean {
  // Module._load, x.constructor._load, require("module")._load, or _load of a name holding require("module").
  const mods = moduleRequires(text);
  if (mods.direct) return true;
  const receivers = ["Module", ...mods.names.slice(0, 64)].join("|");
  if (new RegExp(`(?:(?<![\\w$.])(?:${receivers})|(?:\\?\\.|\\.)\\s*constructor)\\s*(?:\\?\\.|\\.)\\s*_load\\s*(?:\\?\\.\\s*)?(?:\\(|(?:\\?\\.|\\.)\\s*(?:call|apply|bind)\\s*\\()`).test(code)) return true;
  // Expressions holding a cache read, then expressions naming a value stored from one; a loader taken there loads any path.
  const names = new Set<string>();
  // [start, length, member]: member is set for a stored name that follows a dot (m. load(x), 1.\nm.require(x)), which may be a member's name, not the name.
  const todo: [number, number, boolean?][] = [];
  for (const m of code.matchAll(CACHE_READ)) todo.push([m.index ?? 0, m[0].length]);
  // Expressions already read, by start: a later round's match of a stored name in one (its own declaration) is not read again.
  // By start (the first pass, as before), and by (statement start, bucket start, bucket end) (both passes).
  const readFirst = new Set<number>();
  const read = new Set<string>();
  // A cache read inside braces whose owner cannot be told (an argument, a key in a list): a take anywhere in the file reads every file.
  let unsure = false;
  for (let round = 0; todo.length && round < 6; round++) {
    const batch = todo.splice(0);
    const found = new Set<string>();
    // What counts as a read in an expression: a cache read, or a name stored from one.
    const readsRe = names.size ? new RegExp(`${CACHE_READ.source}|(?<![\\w$.])(?:${[...names].map((n) => n.replace(/\$/g, "\\$")).join("|")})(?![\\w$])`, "g") : CACHE_READ;
    // Matches come in order: the statement of the previous one is reused, and each of its expressions is read once.
    let lastI = 0;
    const bm: BreakMemo = { from: -1, to: -1, hit: -1 };
    // The expression (comma bucket) of the statement st that holds i.
    const bucketOf = (st: { cuts: number[] }, i: number): number => {
      let lo = 0;
      let hi = st.cuts.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (st.cuts[mid]! < i) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    // Reads the expression (comma bucket lo) of statement sp that holds the match at i. True when a loader is taken there.
    const readBucket = (sp: { a: number; b: number; cuts: number[] }, lo: number, i: number, len: number, member: boolean | undefined, first: boolean): boolean => {
      jsStep();
      const a = lo === 0 ? sp.a : sp.cuts[lo - 1]! + 1;
      const b = lo < sp.cuts.length ? sp.cuts[lo]! : sp.b;
      const key = sp.a + ":" + a + ":" + b;
      if (first ? readFirst.has(a) : read.has(key)) return false;
      if (first) readFirst.add(a);
      read.add(key);
      // A value reduced to a count is not followed; the rest of the expression is still read.
      let counted = COUNTED.test(code.slice(i + len, Math.min(b, i + len + 64)));
      // The value is stored unless every cache read, and every stored name, in the expression is counted (const k = o.length || m).
      if (counted) {
        jsStep(1 + (b - a) / 16);
        for (const r of code.slice(a, b).matchAll(readsRe)) {
          if (!COUNTED.test(code.slice(a + (r.index ?? 0) + r[0].length, Math.min(b, a + (r.index ?? 0) + r[0].length + 64)))) counted = false;
        }
      }
      // An expression with nothing stored is read again when a later round finds a name in it (const k = Object.keys(require.cache).length || o).
      if (counted) {
        readFirst.delete(a);
        read.delete(key);
      }
      // A destructuring of it (const { require: r } = m): the pattern before "} =".
      let close = /\}\s*=\s*$/.test(code.slice(Math.max(0, i - 24), i)) ? code.lastIndexOf("}", i) : -1;
      // The expression right after the "} =" that closes a pattern, with any white space and line breaks around the "=": whichever name in it is
      // read first, the pattern is the one before it.
      if (close < 0) close = patternClose(code, a);
      const open = close >= 0 ? patternOpen(code, close) : -1;
      const pattern = open >= 0 ? code.slice(open, close + 1) : "";
      // The read itself (module.constructor._cache), and any other cache read in the expression, is no take.
      // A name after a dot keeps its own text: it may be the member of a take (m. load(x)), not the stored name.
      const st = (pattern + (member ? code.slice(a, b) : code.slice(a, i) + " _ " + code.slice(i + len, b))).replace(CACHE_READ, " _ ");
      if (LOADER_TAKE.test(st)) return true;
      const decl = /^\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=(?!=)/.exec(code.slice(a, i));
      let target = decl?.[1];
      // A read inside a literal (const o = { e: Object.values(require.cache)[0] }, on any line, after any earlier value): the name is stored by the assignment before the brace.
      if (!decl && !counted) {
        const r = ownerOf(code, i);
        if (r === null) unsure = true;
        else if (r) target = r;
      }
      if (target && !counted && !names.has(target)) found.add(target);
      return false;
    };
    let own: Stmt | undefined;
    let span: Stmt | undefined;
    let first: { a: number; b: number; cuts: number[] } | undefined;
    let done = new Set<number>();
    let win: Stmt | undefined;
    // A statement serves the match at i while i is inside it and its end reaches min(the next ; or line break, i + len + 2000), as a statement
    // made at i would. One whose walk was cut short is made again when it does not reach (each time the end moves at least 2000 on, with a
    // walk of 4000, so the work is a constant per character); a statement made fresh walks 2000.
    const stmtFor = (cur: Stmt | undefined, keep: boolean, i: number, len: number): Stmt => {
      const inside = keep && cur !== undefined && i >= cur.a && i < cur.b;
      if (inside && (!cur!.cut || cur!.b >= i + len + 2000)) return cur!;
      return statementAt(code, i, len, keep && cur !== undefined && cur.cut ? 4000 : 2000, bm);
    };
    for (const [i, len, member] of batch) {
      // Every match is read in its bucket of the span, and in its bucket of its own statement (from the last ; { } or line break before it):
      // the span's start can be an earlier statement (if (c) { f(o), 1 } const k = m), and a comma cut at a depth a "}" cleared. Each pair
      // (statement start, bucket start, bucket end) is read once.
      // First pass: the statement of the first match is reused while later ones fall inside it, and each of its expressions is read once.
      if (!first || i < first.a || i >= first.b) {
        first = statementAtFirst(code, i, len);
        done = new Set();
      }
      const lo = bucketOf(first, i);
      if (!done.has(lo)) {
        done.add(lo);
        if (readBucket(first, lo, i, len, member, true)) return true;
      }
      // Second pass: only adds reads, for the statements a match is in as it is found itself.
      span = stmtFor(span, true, i, len);
      if (readBucket(span, bucketOf(span, i), i, len, member, false)) return true;
      // The previous own statement serves again while no ; { } or line break lies between the matches.
      let same = false;
      if (own && i >= own.a) {
        jsStep(1 + (i - lastI) / 16);
        same = !/[;{}\n]/.test(code.slice(lastI, i));
      }
      lastI = i;
      own = stmtFor(own, same, i, len);
      if (readBucket(own, bucketOf(own, i), i, len, member, false)) return true;
      // Own begins at a real boundary more than 2000 characters back: the window the walk reads from the match (cut 2000 back, as without the
      // span's start) is read too.
      if (i - own.a >= 2000) {
        win = stmtFor(win, same, i, len);
        if (win.a > 0 && i - win.a >= 2000 && readBucket(win, bucketOf(win, i), i, len, member, false)) return true;
      } else win = undefined;
    }
    if (unsure) return LOADER_TAKE.test(code);
    for (const n of found) names.add(n);
    // Past 16 stored names the names are not followed further: a take anywhere in the file reads every file, none is main's reading.
    if (names.size > 16) return LOADER_TAKE.test(code);
    if (!found.size) break;
    const re = new RegExp(`(?<![\\w$.])(?:${[...found].map((n) => n.replace(/\$/g, "\\$")).join("|")})(?![\\w$])`, "g");
    for (const m of code.matchAll(re)) {
      jsStep();
      // A name after a dot (white space of any kind between) may be a member spelled like it (m. load(x) with a stored name load): its text is kept.
      let q = m.index ?? 0;
      const from = q;
      while (q > 0 && isSpaceCode(code.charCodeAt(q - 1))) q--;
      jsStep(1 + (from - q) / 16);
      todo.push([m.index ?? 0, m[0].length, code[q - 1] === "."]);
    }
  }
  // Names still to follow after six rounds: not followed further, a take anywhere in the file reads every file.
  if (todo.length) return LOADER_TAKE.test(code);
  return false;
}
// The reading as it was before the second pass and its names existed: its own names, found only from its own reads, and its own statements. A hold
// it had cannot be lost to anything the fuller reading below does, because both run and either one holds.
function cacheEntryLoaderMain(code: string, text: string): boolean {
  // Module._load, x.constructor._load, require("module")._load, or _load of a name holding require("module").
  const mods = moduleRequires(text);
  if (mods.direct) return true;
  const receivers = ["Module", ...mods.names.slice(0, 64)].join("|");
  if (new RegExp(`(?:(?<![\\w$.])(?:${receivers})|(?:\\?\\.|\\.)\\s*constructor)\\s*(?:\\?\\.|\\.)\\s*_load\\s*(?:\\?\\.\\s*)?(?:\\(|(?:\\?\\.|\\.)\\s*(?:call|apply|bind)\\s*\\()`).test(code)) return true;
  // Expressions holding a cache read, then expressions naming a value stored from one; a loader taken there loads any path.
  const names = new Set<string>();
  const todo: [number, number][] = [];
  for (const m of code.matchAll(CACHE_READ)) todo.push([m.index ?? 0, m[0].length]);
  // Expressions already read, by start: a later round's match of a stored name in one (its own declaration) is not read again.
  const read = new Set<number>();
  for (let round = 0; todo.length && round < 6; round++) {
    const batch = todo.splice(0);
    const found = new Set<string>();
    // Matches come in order: the statement of the previous one is reused, and each of its expressions is read once.
    let st0: { a: number; b: number; cuts: number[] } | undefined;
    let done = new Set<number>();
    for (const [i, len] of batch) {
      if (!st0 || i < st0.a || i >= st0.b) {
        st0 = statementAtFirst(code, i, len);
        done = new Set();
      }
      let lo = 0;
      let hi = st0.cuts.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (st0.cuts[mid]! < i) lo = mid + 1;
        else hi = mid;
      }
      if (done.has(lo)) continue;
      done.add(lo);
      jsStep();
      const a = lo === 0 ? st0.a : st0.cuts[lo - 1]! + 1;
      const b = lo < st0.cuts.length ? st0.cuts[lo]! : st0.b;
      if (read.has(a)) continue;
      read.add(a);
      // A value reduced to a count is not followed; the rest of the expression is still read.
      let counted = COUNTED.test(code.slice(i + len, Math.min(b, i + len + 64)));
      // The value is stored unless every cache read in the expression is counted.
      if (counted) {
        jsStep(1 + (b - a) / 16);
        for (const r of code.slice(a, b).matchAll(CACHE_READ)) {
          if (!COUNTED.test(code.slice(a + (r.index ?? 0) + r[0].length, Math.min(b, a + (r.index ?? 0) + r[0].length + 64)))) counted = false;
        }
      }
      // A destructuring of it (const { require: r } = m): the pattern before "} =".
      const close = /\}\s*=\s*$/.test(code.slice(Math.max(0, i - 24), i)) ? code.lastIndexOf("}", i) : -1;
      const open = close >= 0 ? patternOpen(code, close) : -1;
      const pattern = open >= 0 ? code.slice(open, close + 1) : "";
      // The read itself (module.constructor._cache), and any other cache read in the expression, is no take.
      const st = (pattern + code.slice(a, i) + " _ " + code.slice(i + len, b)).replace(CACHE_READ, " _ ");
      if (LOADER_TAKE.test(st)) return true;
      const decl = /^\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=(?!=)/.exec(code.slice(a, i));
      if (decl && !counted && !names.has(decl[1]!)) found.add(decl[1]!);
    }
    for (const n of found) names.add(n);
    // Past 16 stored names the names are not followed further: a take anywhere in the file reads every file, none is main's reading.
    if (names.size > 16) return LOADER_TAKE.test(code);
    if (!found.size) break;
    const re = new RegExp(`(?<![\\w$.])(?:${[...found].map((n) => n.replace(/\$/g, "\\$")).join("|")})(?![\\w$])`, "g");
    for (const m of code.matchAll(re)) {
      jsStep();
      todo.push([m.index ?? 0, m[0].length]);
    }
  }
  // Names still to follow after six rounds: not followed further, a take anywhere in the file reads every file.
  if (todo.length) return LOADER_TAKE.test(code);
  return false;
}
function loaderReach(code: string, text: string): boolean {
  if (CACHE_READ.test(code) || /_load/.test(code)) {
    CACHE_READ.lastIndex = 0;
    if (cacheEntryLoaderMain(code, text) || cacheEntryLoader(code, text)) return true;
  }
  CACHE_READ.lastIndex = 0;
  const strict = loaderAssigned(code);
  const aliases = loaderHolders(code);
  // Past the limits the names are not followed: a take, a Reflect call or a .call/.apply/.bind anywhere in the file holds.
  if (holdersOver && (LOADER_TAKE.test(code) || /\bReflect\b|(?:\?\.|\.)\s*(?:call|apply|bind)\s*\(/.test(code))) return true;
  const roots = ["module", "require", ...[...aliases].map((n) => n.replace(/\$/g, "\\$"))].join("|");
  const head = (r: string) => String.raw`\s*(?:${r}|Module)${strict ? "" : LOADER_DATA}(?:\s*(?:\?\.|\.)\s*[\w$]+)*\s*`;
  const calls = aliases.size ? loaderCalls(head(roots)) : strict ? LOADER_CALL_STRICT : LOADER_CALL;
  const data = strict ? "" : LOADER_DATA;
  if (new RegExp(`(?<!\\b(?:hasOwnProperty|propertyIsEnumerable|isPrototypeOf|toString|toLocaleString|valueOf)\\s*)${strict ? "" : String.raw`(?<!(?<![\w$.])require\s*(?:\?\.|\.)\s*resolve\s*)`}(?:\\?\\.|\\.)\\s*(?:call|apply|bind)\\s*\\(\\s*(?:${roots})\\b${data}`).test(code)) return true;
  if (!/Reflect/.test(code)) return false;
  const holders = new Set(["Reflect"]);
  // Local name -> Reflect method, for a function destructured from Reflect.
  const fns = new Map<string, string>();
  const src = String.raw`(?:(?:globalThis|global|window|self)\s*(?:\?\.|\.)\s*)?Reflect(?![\w$])`;
  for (const m of code.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*${src}\s*(?=[;,)\n]|$)`, "g"))) {
    jsStep();
    holders.add(m[1]!);
  }
  // A destructuring pattern ending at "} = Reflect": its "{" within the 512 characters before it, no nested braces.
  for (const m of code.matchAll(new RegExp(String.raw`\}\s*=\s*${src}`, "g"))) {
    jsStep();
    const close = m.index ?? 0;
    const open = patternOpen(code, close);
    if (open < 0 || !/\b(?:const|let|var)\s*$/.test(code.slice(Math.max(0, open - 12), open))) continue;
    for (const part of code.slice(open + 1, close).split(",")) {
      const [key, local] = part.split("=")[0]!.split(":").map((x) => x.trim());
      const name = local ?? key;
      if (key && name && /^[A-Za-z_$][\w$]*$/.test(name) && Object.hasOwn(calls, key)) fns.set(name, key);
    }
  }
  // holder.method( for a known holder, and a destructured function called by its local name.
  for (const m of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?:(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)\s*)?\(/g)) {
    const method = m[2] !== undefined ? (holders.has(m[1]!) ? m[2] : undefined) : fns.get(m[1]!);
    if (method === undefined || !Object.hasOwn(calls, method)) continue;
    jsStep();
    const at = (m.index ?? 0) + m[0].length;
    if (calls[method]!.test(code.slice(at, at + 400))) return true;
  }
  return false;
}

function hasUnboundedScan(text: string, source: string): boolean {
  if (processHazardMain(source)) return true;
  // Indirect and optional eval, new Function, the global object's eval, a computed member of a global, and a timer given code.
  const plain = codeOnly(text) ?? text;
  if (/(?<![\w$.])(?<!instanceof\s+)(?:eval|Function)\b(?!\s*\()/.test(plain)) return true;
  if (/(?<![\w$.])(?:globalThis|global|window|self)\s*(?:\?\.|\.)\s*(?:eval|Function)\b|(?<![\w$.])window\s*(?:\?\.)?\s*\[/.test(plain)) return true;
  if (timerGetsCode(plain) || computedCallChain(plain)) return true;
  if (loaderReach(plain, text)) return true;
  // .constructor.constructor and .constructor[ reach Function; .constructor( is read like Function( below.
  if (/(?:\?\.|\.)\s*constructor\s*(?:\?\.|\.)\s*constructor\b|(?:\?\.|\.)\s*constructor\s*(?:\?\.\s*)?\[/.test(plain)) return true;
  // A pattern that binds a constructor key ({ constructor: { constructor: F } }) reaches Function without a dot.
  const plainIdx = bracketIndex(plain);
  for (const m of plain.matchAll(/(?<![\w$.])constructor(?![\w$])\s*:/g)) if (inPattern(plain, m.index ?? 0, plainIdx)) return true;
  // .constructor( is read like Function(: the comment-free text, so a comment or a message does not count.
  for (const m of plain.matchAll(/(?:\?\.|\.)\s*constructor\s*\(/g)) {
    const args = argsOf(plain, (m.index ?? 0) + m[0].length - 1);
    if (args === undefined) return true;
    const arg = firstArg(args).trim();
    if (/^(['"`])[^'"`\\]*\1$/.test(arg)) continue;
    const bare = arg.replace(/['"][^'"]*['"]/g, " ").replace(/`[^`$]*`/g, " ");
    if (bare.includes("${")) return true;
    if (!(bare.match(/[A-Za-z_$][\w$]*/g) ?? []).every((id) => CALL_OK.has(id))) return true;
  }
  // Names given a constructor of Function (const AF = Object.getPrototypeOf(async function () {}).constructor): called like Function.
  const ctors: string[] = [];
  jsStep(1 + plain.length / 16);
  for (const m of plain.matchAll(/(?:(?<![\w$.])(?:const|let|var)\s+|,\s*)([A-Za-z_$][\w$]*)\s*=(?!=)(?:[^;,=]|=>){0,200}?(?:\basync\b|function\s*\*|getPrototypeOf|__proto__)(?:[^;,=]|=>){0,200}?\.\s*constructor\b/g)) if (ctors.length < 24) ctors.push(m[1]!.replace(/\$/g, "\\$"));
  const re = new RegExp(String.raw`\b(?:eval|Function${ctors.map((c) => "|" + c).join("")})\s*\(|\bvm\s*\.\s*(?:runInThisContext|runInNewContext|runInContext|compileFunction)\s*\(|(?:\?\.|\.)\s*constructor\s*(?:\?\.\s*)?\(`, "g");
  const ok = CALL_OK;
  for (const m of text.matchAll(re)) {
    const paren = (m.index ?? 0) + m[0].lastIndexOf("(");
    const args = argsOf(text, paren);
    if (args === undefined) return true;
    // Only eval, Function and vm.* are code runners by their own name; a name merely starting with eval or vm is a bound constructor.
    const fnLike = /^(?:(?:eval|Function)\s*\(|vm\s*\.)/.test(m[0]);
    // The body: the last argument of Function and its kin, the first of eval and vm. Given as text it can load by a name it does not show
    // (Function("p", "return require(p)")): a body that is not a plain literal holds, a literal is read unescaped.
    jsStep(1 + args.length / 16);
    const parts = /^(?:eval\s*\(|vm\s*\.)/.test(m[0]) ? [firstArg(args)] : splitTop(args, ",");
    const body = (parts[parts.length - 1] ?? "").trim();
    // A method definition (Function(path) { ... } in an object or class body) is no call: its parameters are no body text. It sits at member
    // position (after "{", ",", ";" or "}", so never after extends, new or an operator) and its "{" is on the same line as its ")".
    let before = m.index ?? 0;
    while (before > 0 && text[before - 1]! <= " ") before--;
    // Modifiers of a member (static, async, get, set) are walked back over once.
    const mod = /(?:^|[{,;}\s])(?:static|async|get|set)$/.exec(text.slice(Math.max(0, before - 8), before));
    if (mod) {
      before -= mod[0].replace(/^[{,;}\s]/, "").length;
      while (before > 0 && text[before - 1]! <= " ") before--;
    }
    jsStep(1 + ((m.index ?? 0) - before) / 16);
    const defined = !/^(?:\?\.|\.)/.test(m[0]) && before > 0 && /[{,;}]/.test(text[before - 1]!) && /^[ \t]*\{/.test(text.slice(paren + args.length + 2, paren + args.length + 12));
    if (body && !defined) {
      const lit = literalText(body);
      if (lit !== undefined) {
        if (LOADER_BODY.test(lit)) return true;
      } else {
        // Not one plain literal: the strings in it, joined, are read like a literal body (a "return " + "require(p)" or String("...") body),
        // and any name outside the path and read helpers (a body held in a variable) holds, as it does for the first argument below.
        jsStep(1 + body.length / 16);
        if (LOADER_BODY.test(stringPieces(body))) return true;
        const bare = body.replace(/['"][^'"]*['"]/g, " ").replace(/`[^`$]*`/g, " ");
        // A bound name or .constructor( is a Function constructor call when its parameters are strings first (new F("p", body)) or it has one
        // argument; with other arguments (t(n.a, 2), new F({ ... }, 2)) it is an ordinary function that shares the name, read for strings only.
        const asFunction = fnLike || parts.length === 1 || literalText((parts[0] ?? "").trim()) !== undefined;
        if (asFunction && (bare.includes("${") || !namesAreHelperCalls(bare))) return true;
      }
    }
    // A name bound to a constructor, or any .constructor(, is read for its body only; its other arguments are no code.
    if (!fnLike) continue;
    const arg = firstArg(args).trim();
    if (/^(['"`])[^'"`\\]*\1$/.test(arg)) continue;
    const bare = arg.replace(/['"][^'"]*['"]/g, " ").replace(/`[^`$]*`/g, " ");
    if (bare.includes("${")) return true;
    const ids = bare.match(/[A-Za-z_$][\w$]*/g) ?? [];
    if (!ids.every((id) => ok.has(id))) return true;
  }
  return false;
}

// Takes the file's own source: the hazard check reads the raw text (a template literal is not a directive, which the comment-free
// text below cannot tell), and the load scan reads the comment-free text, so a comment inside an eval argument cannot end its
// argument list early. Unreadable text stays raw.
// One file's scan has a step budget: a count of the loop turns and characters its readers walk, so the answer is the same on every machine. The
// readers charge it (the code reader for every character it passes, argsOf and splitTop for the span they read, the call loops one per call);
// past it the scan throws to the top of the entry, and the entry answers closed (every kind held, the fault counted once), so a pathological
// file is held, never skipped, and never stalls the sweep. Every entry that scans a file's text (classifyJs, provablyStatic, followLoads,
// widenJs, processHazard, hasUnbounded) runs under it, each with its own allowance (see budgeted).
const SCAN_STEPS_PER_CHAR = 200;
const SCAN_STEPS_BASE = 5_000_000;
let jsStepsOverride: number | undefined;
/** A test sets the limit; undefined puts the size-based one back. */
export function setJsScanSteps(n: number | undefined): void {
  jsStepsOverride = n;
}
class ScanBudgetError extends Error {}
let jsActive = false;
let jsSteps = 0;
let jsLimit = Infinity;
function jsStep(n = 1): void {
  if ((jsSteps += n) > jsLimit) throw new ScanBudgetError("js scan budget");
}
function budgeted<T>(len: number, run: () => T, closed: () => T): T {
  const outer = !jsActive;
  const allowance = jsStepsOverride ?? SCAN_STEPS_PER_CHAR * len + SCAN_STEPS_BASE;
  // An entry inside another reads its own text (the outer one may be a short manifest that follows a load into a large file): it has its own
  // allowance, and what it spends is not charged to the outer entry, which is restored when it returns. So every entry has one allowance of its
  // own, and one file's total is bounded by the number of entries it runs (about six), not by one shared budget. A test's fixed limit is shared.
  const outerSteps = jsSteps;
  const outerLimit = jsLimit;
  if (outer) jsActive = true;
  if (outer || jsStepsOverride === undefined) {
    jsSteps = 0;
    jsLimit = allowance;
  }
  try {
    const r = run();
    jsStep(0);
    return r;
  } catch (e) {
    // Inside another entry the scan stops at once: this entry takes its own closed action (the hold or widening a failed scan of this file
    // leaves, so a file reached from another file's scan holds as it did without a budget), and the outer one answers and counts the fault, so
    // the result is never narrower than either.
    if (!outer && e instanceof ScanBudgetError) {
      closed();
      throw e;
    }
    scannerFaults++;
    return closed();
  } finally {
    if (outer) {
      jsActive = false;
      jsSteps = 0;
      jsLimit = Infinity;
      // The indexes and the loader names belong to this file's texts; a large one is not kept for the next scan, so an answer never depends on what ran before.
      dropParenIndexes();
      moduleNamesText = undefined;
      moduleNames = undefined;
      holdersText = undefined;
      holdersSet = undefined;
      holdersOver = false;
      identText = undefined;
      identUses = undefined;
      builtinText = undefined;
      importText = undefined;
      withText = undefined;
      pairsText = undefined;
      declListText = undefined;
      pairsValue = undefined;
    } else if (jsStepsOverride === undefined) {
      jsSteps = outerSteps;
      jsLimit = outerLimit;
    }
  }
}
export function classifyJs(fromKey: string, source: string): JsTier {
  indexOnlyAll = false;
  heldAll = false;
  return budgeted(source.length, () => classifyJsScan(fromKey, source), () => {
    heldAll = true;
    return { all: true, pkg: true, tests: true, flows: true, same: false, dirs: [], lits: [] };
  });
}
// The answer of the write-and-spawn test for the file classifyJs read last (it is read right after the call, in widenJsScan).
let writeSpawn = false;
// The last classifyJs held the whole package only because of the index read.
let indexOnlyAll = false;
// The last classifyJs held the whole package by a hold this change added (a rebound __dirname, a `with` block, a part no rule names, the late widening of an unheld file, a scan budget trip): the file's write-and-spawn record stays, as for a file the whole-package tier did not hold. A hold main had (an unbounded read, a folded runner, a load, the late record, the index read) leaves it as it was.
let heldAll = false;
// The rebuild forms of the module mode: fileURLToPath(import.meta.url), dirname of it, new URL(".", import.meta.url) (and its .pathname).
// Groups: 1 receiver of dirname, 2 dirname, 3 receiver of fileURLToPath, 4 fileURLToPath.
const DIR_REBUILD = /^(?:(?:([\w$]+)\s*\.\s*)?(dirname)\s*\(\s*)?(?:(?:([\w$]+)\s*\.\s*)?(fileURLToPath)\s*\(\s*import\s*\.\s*meta\s*\.\s*url\s*\)|new\s+URL\s*\(\s*(["'])(?:\.\/?)?\5\s*,\s*import\s*\.\s*meta\s*\.\s*url\s*\)(?:\s*\.\s*pathname)?)\s*\)?$/;
// Whether `rhs` is one of those forms with its names taken from node:path and node:url (a local object named like them is not).
// What one text's reads share across the assignments: the code the shadow tests read, and each verdict by its name and module.
type DirCache = { rest?: string; verdict: Map<string, boolean> };
function dirRebuild(rhs: string, text: string, cache: DirCache = { verdict: new Map() }, plain = true): boolean {
  if (plain && /^import\s*\.\s*meta\s*\.\s*(?:dirname|filename)$/.test(rhs)) return true; // the runtime's own values (a compound write of one is no rebuild)
  const m = DIR_REBUILD.exec(rhs);
  if (!m) return false;
  const key = rhs.replace(/\s+/g, ""); // spacing makes no other form
  const seen = cache.verdict.get(key);
  if (seen !== undefined) return seen;
  // A new form reads the text again: it is charged the text, so a file of many distinct forms (spacing, aliases) trips the budget and is held.
  jsStep(text.length);
  const verdict = dirRebuildRead(rhs, m, text, cache);
  cache.verdict.set(key, verdict);
  return verdict;
}
function dirRebuildRead(rhs: string, m: RegExpExecArray, text: string, cache: DirCache): boolean {
  const spec = (mod: string) => `["'](?:node:)?${mod}(?:\\/posix)?["']`;
  const BOTH = `(?:${spec("path")}|${spec("url")})`;
  // The code the shadow tests read: the import statements and the require destructures and later declarators of node:path and node:url (which bind
  // the names being checked) cut out. A destructure or declarator of any other module stays in, and counts as a second meaning.
  const rest = (cache.rest ??= text
    .replace(/\bimport\b[^;"']{0,300}?\bfrom\s*["'][^"']*["']/g, " ")
    .replace(new RegExp(`\\b(?:const|let|var)\\s*\\{[^{}]{0,300}\\}\\s*=\\s*require\\(\\s*${BOTH}\\s*\\)`, "g"), " ")
    .replace(new RegExp(`,\\s*[\\w$]+\\s*=\\s*require\\(\\s*${BOTH}\\s*\\)`, "g"), " "));
  // A name given a second meaning in the file: a function or class of it, a declaration of it (beyond the binding of the module itself, cut out
  // by `own`), a parameter, a destructure, a write to one of its members (`path.dirname = ...`).
  const once = (key: string, read: () => boolean): boolean => {
    const kept = cache.verdict.get(key);
    if (kept !== undefined) return kept;
    const r = read();
    cache.verdict.set(key, r);
    return r;
  };
  const shadowed = (name: string, mod?: string): boolean => once(`s ${name} ${mod ?? ""}`, () => shadowedRead(name, mod));
  const shadowedRead = (name: string, mod?: string): boolean => {
    const code = mod
      ? rest.replace(new RegExp(`\\b(?:const|let|var)\\s+${name}\\s*=\\s*require\\(\\s*${spec(mod)}\\s*\\)`, "g"), " ")
      : rest;
    return (
      new RegExp(`\\b(?:function|class)\\s+${name}\\b`).test(code) ||
      new RegExp(`\\b(?:const|let|var)\\s+${name}\\b`).test(code) ||
      new RegExp(`[(,]\\s*${name}\\s*(?:[,)=]|=>)|(?<![\\w$.])${name}\\s*=>|\\b(?:const|let|var)\\s*[\\[{][^;=]{0,200}\\b${name}\\b|(?<![\\w$.])catch\\s*\\([^)]{0,200}\\b${name}\\b`).test(code) ||
      new RegExp(`(?<![\\w$.])${name}\\s*(?:\\.\\s*[\\w$]+|\\[[^\\]]{0,80}\\])\\s*(?:[-+*/%&|^]|\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?)?=(?!=)`).test(code)
    );
  };
  // The module bound to a name by its own spelling: `const n = require("mod")` (also a later declarator), `import n from "mod"`, `import * as n from
  // "mod"`, `import d, * as n from "mod"`.
  const bound = (name: string, mod: string): boolean => once(`b ${name} ${mod}`, () => boundRead(name, mod));
  const boundRead = (name: string, mod: string): boolean =>
    !shadowed(name, mod) &&
    new RegExp(
      `\\b(?:const|let|var)\\s+(?:[^;]{0,300}?,\\s*)?${name}\\s*=\\s*require\\(\\s*${spec(mod)}\\s*\\)|\\bimport\\s+(?:[\\w$]+\\s*,\\s*)?(?:\\*\\s*as\\s+)?${name}\\s*(?:,\\s*\\{[^{}]*\\}\\s*)?from\\s*${spec(mod)}`,
    ).test(text);
  // The name itself imported from the module by that spelling (not `x as name`, not `name as y`): the element of the braces is the name alone.
  const member = (name: string, mod: string): boolean => once(`m ${name} ${mod}`, () => memberRead(name, mod));
  const memberRead = (name: string, mod: string): boolean => {
    if (shadowed(name)) return false;
    const re = new RegExp(
      `\\bimport\\s*\\{([^{}]*)\\}\\s*from\\s*${spec(mod)}|\\bimport\\s+[\\w$]+\\s*,\\s*\\{([^{}]*)\\}\\s*from\\s*${spec(mod)}|\\b(?:const|let|var)\\s*\\{([^{}]*)\\}\\s*=\\s*require\\(\\s*${spec(mod)}\\s*\\)`,
      "g",
    );
    for (const x of text.matchAll(re)) if ((x[1] ?? x[2] ?? x[3] ?? "").split(",").some((part) => part.trim() === name)) return true;
    return false;
  };
  if (m[2] && !(m[1] ? bound(m[1], "path") : member("dirname", "path"))) return false;
  if (m[4] && !(m[3] ? bound(m[3], "url") : member("fileURLToPath", "url"))) return false;
  if (/\bnew\s+URL\b/.test(rhs) && once("u", () => shadowed("URL") || /\bimport\s+(?:[\w$]+\s*,\s*)?(?:\*\s*as\s+URL\b|URL\b|\{[^{}]{0,300}\bURL\b[^{}]{0,300}\})/.test(text))) return false;
  return true;
}
// __dirname or __filename bound by the file itself: an assignment or declaration (but for the exact rebuild forms), a parameter, a destructure, a
// for head, an import, a function or class of that name. Each is a value the runtime did not give.
// A `function` keyword whose parameter list holds __dirname or __filename. Each keyword is read over a bounded span (no read to the end of the text
// from every one of them); a keyword whose span is not found within the bound, or whose parameter list is not closed within it, holds the file when
// the name appears anywhere after it (fails closed).
function functionParamBinds(text: string): boolean {
  // Function heads are read on the code with strings, templates and regular expressions blanked by the scan itself (a regex over the kept text
  // read an apostrophe inside a template or a regular expression as a string start): the word in a string is no head. A text it cannot read stays as it is.
  const lastName = Math.max(text.lastIndexOf("__dirname"), text.lastIndexOf("__filename"));
  if (lastName < 0) return false;
  if (!/\bfunction\b/.test(text)) return false;
  text = codeOnly(text, [], false) ?? text; // read only when a name and a function keyword are both there (it is a scan of its own)
  const lastBlank = Math.max(text.lastIndexOf("__dirname"), text.lastIndexOf("__filename")); // positions of the blanked code
  if (lastBlank < 0) return false;
  const toOpen = /[^(]{0,200}\(/y;
  for (const m of text.matchAll(/\bfunction\b/g)) {
    const at = (m.index ?? 0) + 8;
    if (at > lastBlank) break;
    toOpen.lastIndex = at;
    const o = toOpen.exec(text);
    if (!o) return true;
    const open = at + o[0].length - 1;
    const stack: string[] = [];
    let k = open;
    const cap = Math.min(text.length, open + 500);
    for (; k < cap; k++) {
      const c = text[k]!;
      if (c === '"' || c === "'" || c === "`" || (c === "/" && readerSlashRegex(text, k))) k = literalEnd(text, k);
      else if (c === "(" || c === "[" || c === "{") stack.push(c === "(" ? ")" : c === "[" ? "]" : "}");
      else if (c === ")" || c === "]" || c === "}") {
        if (stack.pop() !== c) return true; // a mismatched closer is a misread: hold when the name follows
        if (stack.length === 0) break;
      }
    }
    if (k >= cap && cap < text.length) return true;
    if (/(?<![\w$.])__(?:dirname|filename)(?![\w$])/.test(text.slice(open, k))) return true;
  }
  return false;
}
function rebindsDirname(text: string): boolean {
  const cache: DirCache = { verdict: new Map() };
  for (const m of text.matchAll(/(?:\b(?:const|let|var)\s+|(?<![\w$.]))__(?:dirname|filename)\s*([-+*/%&|^]|\*\*|<<|>>>?|&&|\|\||\?\?)?=(?!=)([^;\n]*)/g)) {
    if (!dirRebuild(m[2]!.trim().replace(/[,;]+$/, ""), text, cache, m[1] === undefined)) return true;
  }
  if (functionParamBinds(text)) return true;
  const N = "__(?:dirname|filename)";
  return [
    new RegExp(`\\b(?:function|class)\\s+${N}\\b`),
    new RegExp(`(?<![\\w$.])catch\\s*\\([^)]{0,200}\\b${N}\\b`), // a catch parameter, in a pattern too
    new RegExp(`(?<![\\w$.])(?!(?:if|while|for|switch|with|catch|function)\\b)[A-Za-z_$][\\w$]*\\s*\\([^()]*\\b${N}\\b[^()]*\\)\\s*\\{`), // a parameter of a method
    new RegExp(`\\([^()]*\\b${N}\\b[^()]*\\)\\s*=>`), // a parameter of an arrow
    new RegExp(`(?<![\\w$.])${N}\\s*=>`),
    new RegExp(`[\\[{][^{}\\[\\]=;]*\\b${N}\\b[^{}\\[\\]=;]*[\\]}]\\s*=(?!=)`), // a destructure
    new RegExp(`\\b(?:const|let|var)\\s*[\\[{][^;=]*\\b${N}\\b`),
    new RegExp(`\\bfor\\b\\s*(?:await\\s*)?\\([^;)]*?\\b${N}\\b[^;)]*?\\s(?:of|in)(?![\\w$])`), // a for head
    new RegExp(`\\bimport\\b[^'";()]{0,300}?\\b${N}\\b[^'";()]{0,300}?\\bfrom\\b`),
  ].some((re) => re.test(text));
}
function classifyJsScan(fromKey: string, source: string): JsTier {
  writeSpawn = false;
  const tier: JsTier = { all: false, pkg: false, tests: false, flows: false, same: false, dirs: [], lits: [] };
  const text = codeOnly(source, [], true) ?? source;
  if (hasUnbounded(text, source)) tier.all = true;
  const late: { all: boolean; wr: boolean; exp?: boolean } = { all: false, wr: false };
  cls = { text, raw: source, ...pathNames(text), bind: new Map(), memo: new Map(), visiting: new Set(), steps: 0, defSteps: 0, fold: new Map(), foldSteps: 0 };
  try {
    const unbounded = tier.all;
    classifyLoads(tier, fromKey, text);
    // A path read this change resolves differently (the catch exclusion, the folded assignments) can hold the package where main's read held less: the file keeps its record.
    if (tier.all && !unbounded) heldAll = true;
    // A command that runs a file named through a folded or decoded name can name any file, docs included.
    if (!tier.all && runnerFolds(text)) tier.all = true;
    // __dirname or __filename bound by the file itself (anything but the import.meta.url rebuild) is no runtime value.
    if (!tier.all && rebindsDirname(text)) {
      tier.all = true;
      heldAll = true;
    }
    // Inside `with (o)` any name, a runtime value and a run function included, can be o's property: the file is held whole. The comment-free text is read (strings kept): a
    // comment between the keyword and the parenthesis hides nothing, and a comment that says "with (" holds nothing; the word in a string holds a file (an overcount).
    if (!tier.all && /(?<![\w$.])with\s*\(/.test(text)) {
      tier.all = true;
      heldAll = true;
    }
    // A load path or exec command with a part that is neither a literal nor a known runtime value can name any file.
    // The call runs also when the file is already held whole by a hold above: it sets the late record a written argument leaves, which the self-run comparison reads.
    if (constPartsWiden(text, late) && !tier.all) {
      tier.all = true;
      heldAll = true;
    }
    if (cls.expOnly) late.exp = true;
  } finally {
    cls = undefined;
  }
  // A hit we do not classify can name any non-doc file, including tests and workflows.
  if (!tier.all && unclassifiedUnsafe(text)) {
    tier.pkg = true;
    tier.tests = true;
    tier.flows = true;
  }
  if (late.all) {
    // The late widening is a hold of this change when nothing held the file whole before it (the nested reads of a run call's arguments are its own).
    if (!tier.all) heldAll = true;
    tier.all = true;
  } else if (late.wr) tier.late = true;
  // A parameter load released only because the function is exported, with no call of the export in this file: the files that require this one are read in widenJsScan.
  if (late.exp && !tier.all) tier.exp = true;
  if (!tier.all && indexKeyUse(source)) {
    tier.all = true;
    indexOnlyAll = true;
  }
  return tier;
}
// require without a call: not `require(`, `require.resolve(`, `typeof require`, `require.main/cache/extensions`, not a member name, not a parameter of the
// module wrapper. module.require and createRequire(...) results count when they are not called on the spot.
// `r = `, `const r = `, `export const r = `, `const a = 1, r = ` before a createRequire call (optionally through a member chain).
const BOUND_STMT = /^\s*(?:export\s+)?(?:(?:const|let|var)\s+(?:[A-Za-z_$][\w$]*\s*(?:=\s*[^,;()[\]{}]*)?,\s*)*)?[A-Za-z_$][\w$]*\s*=\s*(?:[\w$]+\s*\.\s*)*$/;
// Plain calls read their arguments once per loop, so the read is at most the text; nesting reads the same text once per level.
const handedOnReadBudget = (len: number): number => 6 * len + 1_000_000;
function handedOn(text: string, aliases: string[], keptKeys = ""): boolean {
  const names = new Set(["require", ...aliases]);
  for (const m of text.matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*(?![\w$])/g)) {
    jsStep();
    const name = m[0];
    if (!names.has(name)) continue;
    const at = m.index ?? 0;
    const after = text.slice(at + name.length, at + name.length + 60);
    const before = text.slice(Math.max(0, at - 40), at);
    if (/^\s*\(/.test(after)) continue; // a direct call
    if (/^\s*\.\s*(?:resolve\s*\(|main\b|cache\b|extensions\b|paths\b)/.test(after)) continue;
    if (/\btypeof\s+$/.test(before)) continue;
    if (/\b(?:const|let|var|function)\s+$/.test(before)) continue;
    if (/^\s*=(?!=)/.test(after)) continue; // its own binding
    if (/[{,]\s*$/.test(before) && /^\s*:/.test(after) && !keyBindsLoader(text, at + name.length)) continue; // a property name ({ require: true }), not a key that binds a name ({ require: r } = module, a parameter, a catch or for-of binding)
    if (inParamList(text, at, name.length)) continue; // a parameter named like the loader
    if (name === "require" && /(?:^|[;\n}])\s*module\s*\.\s*exports\s*=\s*$/.test(before) && /^[ \t]*(?:;|\r?\n|$)/.test(after) && !exportsUsed(text)) continue; // module.exports = require; and nothing reads the export

    return true;
  }
  // A computed member key (module["require"], module[`require`]) is a name, not text.
  if (computedRequire(keptKeys)) return true;
  // Reflect.get(module, "require"), Object.getOwnPropertyDescriptor(module, "require"): the loader read by a string key through a call.
  // Every call's arguments are read in full, so nested calls (f(Reflect.get(Reflect.get(...)))) read the same text once per level. The characters
  // read are counted for each of the two reads below, against one budget sized from the text: past the budget the file is held as a handed-on loader (it can only widen), so one file costs a bounded read.
  const budget = handedOnReadBudget(Math.max(text.length, keptKeys.length));
  let readKept = 0;
  let readFlat = 0;
  for (const m of keptKeys.matchAll(/(?<![\w$.])(?:Reflect|Object)\s*\.\s*\w+\s*\(/g)) {
    jsStep();
    const args = argsOf(keptKeys, (m.index ?? 0) + m[0].length - 1);
    if (args === undefined) return true;
    readKept += args.length;
    if (readKept > budget) return true;
    const list = splitTop(args, ",");
    if (list.slice(1).some((a) => /^\s*(["'`])require\1\s*$/.test(a))) return true;
  }
  // A read by a key the file builds (a name, an expression) from module, require.main, module.parent or a name bound to one. The code is read
  // with strings, template text and regular-expression bodies blanked by the scan, so a quote inside a regex starts no string.
  // The scan leaves a lone backtick where a template opens a substitution; read as a space the brackets balance.
  const flat = text.replace(/`/g, " ");
  for (const m of flat.matchAll(/(?<![\w$.])(?:Reflect|Object)\s*\.\s*(get|getOwnPropertyDescriptors?|entries|values|assign|fromEntries|getOwnPropertyNames|ownKeys)\s*\(/g)) {
    jsStep();
    const args = argsOf(flat, (m.index ?? 0) + m[0].length - 1);
    if (args === undefined) return true;
    readFlat += args.length;
    if (readFlat > budget) return true;
    if (splitTop(args, ",").some((a) => mentionsModule(a, flat))) return true;
  }
  // module.require handed on (a bare mention, .bind(...)).
  for (const m of text.matchAll(/(?<![\w$.])module\s*\.\s*require\b(?!\s*\()/g)) if (!/^\s*\.\s*(?:paths|cache)\b/.test(text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 12))) return true;
  // A createRequire(...) result that is neither called on the spot nor bound to a plain name (a member, an argument, a ternary).
  for (const m of text.matchAll(/(?<![\w$])createRequire\s*\(/g)) {
    const inner = argsOf(text, (m.index ?? 0) + m[0].length - 1);
    if (inner === undefined) return true;
    const end = (m.index ?? 0) + m[0].length + inner.length + 1;
    if (/^\s*\(/.test(text.slice(end, end + 6))) continue;
    const { from } = statementStart(text, m.index ?? 0);
    const stmt = text.slice(from, m.index ?? 0);
    if (BOUND_STMT.test(stmt)) continue;
    if (/\bconst\s*\{[^}]*\}\s*=\s*require\s*\(\s*["']module["']\s*\)\s*$/.test(stmt)) continue;
    return true;
  }
  return false;
}

// A `require:` key ending at `end` binds a name when it sits in a destructuring left side or its value is a plain name (a parameter, a
// catch or for-of binding, a pattern of any depth). It is data only when its value is true, false, null, a number or a string.
function keyBindsLoader(text: string, end: number): boolean {
  if (keyInPattern(text, end)) return true;
  const value = /^\s*:\s*([A-Za-z_$][\w$]*)/.exec(text.slice(end, end + 80));
  return value !== null && !/^(?:true|false|null|function|async|class|new|typeof|void|this|await|delete)$/.test(value[1]!);
}
// The { that holds the key ending at `end` is the left side of a destructuring ({ require: r } = module, nested too), not an object literal.
function keyInPattern(text: string, end: number): boolean {
  let d = 0;
  for (let j = end; j < text.length && j - end < 400; j++) {
    const c = text[j];
    if (c === ";") return false;
    if (c === "{" || c === "[" || c === "(") d++;
    else if (c === ")" || c === "]") {
      d--;
      if (d < 0) return false;
    } else if (c === "}") {
      d--;
      if (d < 0) {
        const nx = nextNonSpace(text, j + 1);
        const n1 = text[nx];
        const n2 = text[nx + 1];
        if (n1 === "=" && n2 !== "=" && n2 !== ">") return true;
        if (n1 !== "}" && n1 !== ",") return false;
        d = 0; // inside an enclosing brace of the same left side
      }
    }
  }
  return false;
}
// The expression names module, require, require.main, module.parent or a name assigned from one of them (module.exports, require.cache and
// the like are not the loader).
let moduleNamesText: string | undefined;
let moduleNames: Set<string> | undefined;
function mentionsModule(expr: string, text: string): boolean {
  // The names bound to the loader are read from the whole text once, not once per call that asks.
  if (moduleNamesText !== text || !moduleNames) {
    moduleNames = new Set(["module", "require"]);
    jsStep(text.length); // charged once per file, not once per call
    for (const m of text.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*=\s*(?:module|require)(?![\w$])(?!\s*\()(?!\s*\.\s*(?:exports|cache|extensions|resolve|paths|id|filename|loaded)\b)/g)) moduleNames.add(m[1]!);
    moduleNamesText = text;
  }
  const names = moduleNames;
  // The text is already blanked by the scan: strings are text and a key before a colon is a name of data, not a reference.
  const code = expr;
  for (const name of names) {
    jsStep(code.length + 1); // one pass over the expression per name
    const n = name.replace(/\$/g, "\\$");
    for (const m of code.matchAll(new RegExp(`(?<![\\w$.])${n}(?![\\w$])(?!\\s*\\()(?!\\s*\\.\\s*(?:exports|cache|extensions|resolve|paths|id|filename|loaded)\\b)`, "g"))) {
      const k = m.index ?? 0;
      let b = k - 1;
      while (b >= 0 && /\s/.test(code[b]!)) b--;
      if (code[nextNonSpace(code, k + name.length)] === ":" && (code[b] === "{" || code[b] === ",")) continue; // { module: 1 }, whatever the white space
      return true; // a parameter of the same name proves nothing about what the call passes: it may hold the real module
    }
  }
  return false;
}
// A computed ["require"] member holds whatever the receiver is (module, an alias, a flow, a call result, a data object): no receiver is provably
// not a module object, so none is excused.
function computedRequire(text: string): boolean {
  return /\[\s*(["'`])require\1\s*\]/.test(text);
}
// The next character after white space of any length, and where it is.
function nextNonSpace(text: string, from: number): number {
  let i = from;
  while (i < text.length && /\s/.test(text[i]!)) i++;
  return i;
}
// The ) at `close` is followed by a function body on the same line. A line break before the { is never accepted: the { may open a block
// (a label, a case, an if body), so a loader name before it is a call, not a method head.
function bodyFollows(text: string, close: number): boolean {
  const i = nextNonSpace(text, close + 1);
  return text[i] === "{" && !/[\n\r\u2028\u2029]/.test(text.slice(close + 1, i));
}
// module.exports = require is read through only when nothing else reads module.exports: a call or an alias of it runs the loader.
function exportsUsed(text: string): boolean {
  for (const m of text.matchAll(/(?<![\w$.])module\s*\.\s*exports\b/g)) {
    const rest = text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 40);
    if (/^\s*=(?!=)/.test(rest) || /^\s*\.\s*[\w$]+\s*=(?!=)/.test(rest)) continue;
    return true;
  }
  return false;
}
// The text before a ( ends in a method head: a name (after { , ; } or a modifier) in an object literal or a class body, a getter, a setter, an
// async or generator method, or a catch clause. Keywords that take a ( and a block (if, while, for, switch, with) are not methods.
function methodHead(head: string): boolean {
  if (/(?:^|[{,;}])\s*(?:(?:static|async|get|set)\s+)*\*?\s*(?:(?:""|'')|\[[^\]]*\])\s*$/.test(head)) return true; // a quoted or computed method name
  const m = /(?:^|[{,;}]|\b(?:static|async|get|set)\b|\*|\bcatch\b)\s*(?:\*\s*)?([A-Za-z_$][\w$]*)?\s*$/.exec(head);
  if (!m) return false;
  if (/\bcatch\s*$/.test(head)) return true;
  return m[1] !== undefined && !/^(?:if|while|for|switch|with|return|typeof|else|do|catch|function|static|async|get|set)$/.test(m[1]);
}
// The name at `at` sits in a parameter list: (require, exports, module) before a body or an arrow.
function inParamList(text: string, at: number, len: number): boolean {
  // Only a bare name in a declaration slot is a parameter: right after the ( or a top-level comma, followed by , ) or a default.
  // A loader inside a default (cb = require, a = [require], a = x || require) is a value.
  if (!/[(,]\s*$/.test(text.slice(Math.max(0, at - 40), at)) || !/^\s*(?:[,)]|=(?![=>]))/.test(text.slice(at + len, at + len + 12))) return false;
  let depth = 0;
  let sq = 0;
  let k = at - 1;
  for (; k >= 0 && at - k < 300; k--) {
    const c = text[k];
    if (c === ")") depth++;
    else if (c === "]") sq++;
    else if (c === "[") {
      if (sq === 0) return false;
      sq--;
    } else if (c === "(") {
      if (depth === 0) break;
      depth--;
    } else if (c === "{" || c === ";") return false;
  }
  if (k < 0 || text[k] !== "(") return false;
  let d = 0;
  let j = at + len;
  for (; j < text.length && j - at < 300; j++) {
    const c = text[j];
    if (c === "(") d++;
    else if (c === ")") {
      if (d === 0) break;
      d--;
    }
  }
  if (text[j] !== ")") return false;
  const head = text.slice(Math.max(0, k - 60), k);
  return /(?<![\w$.])function\s*\*?\s*[\w$]*\s*$/.test(head) || text.startsWith("=>", nextNonSpace(text, j + 1)) || (methodHead(head) && bodyFollows(text, j));
}
const FUNCTION_START = /^(?:async\s+)?(?:function\b|\([^()]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/;
function classifyLoads(tier: JsTier, fromKey: string, text: string): void {
  loaderOverflow = false;
  const callers = new Set(["require", "import", "fork", "execFile", "execFileSync", ...loaderNames(text)]);
  if (loaderOverflow) {
    // A createRequire statement too long to read: any call may be a load.
    tier.pkg = true;
    tier.tests = true;
    tier.flows = true;
  }
  // The files a spawn names are read from the package root (the working directory) and from this file's folder (a cwd option,
  // __dirname): both bases, merged.
  const rootBases = fromKey === "package.json" || !fromKey.includes("/") ? [fromKey] : [fromKey, "package.json"];
  // One pass over every call, whatever it is called through, keeps a file with thousands of aliases linear.
  for (const m of text.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
    jsStep();
    const callee = m[1]!;
    if (!callers.has(callee)) continue;
    // After a dot a require( is a member call (module.require, require.main.require, module.parent.require, m.require, an object
    // holding require) and is read as a load; process calls (child_process.fork) too. Other names after a dot are not loads.
    const dotted = /\.\s*$/.test(text.slice(Math.max(0, (m.index ?? 0) - 3), m.index ?? 0));
    if (dotted && !/^(?:require|import|fork|execFile|execFileSync)$/.test(callee)) continue;
    const args = argsOf(text, (m.index ?? 0) + m[0].length - 1);
    if (args === undefined) continue;
    // A method definition (`{ require(x) { ... } }`, `class C { load(x) { } }`) is no call: `) {` on the same line can only open a body; after a line break only inside an object literal or class.
    if (!dotted && /(?:^|[{,])\s*(?:(?:static|async|get|set)\s+)*\*?\s*$/.test(text.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0)) && bodyFollows(text, (m.index ?? 0) + m[0].length + args.length)) continue;
    const arg = firstArg(args);
    const spawns = /^(?:fork|execFile|execFileSync)$/.test(callee);
    // An alias, a member call and a name held string leave the hook's own folder in the set: only a direct literal-headed argument restricts.
    const direct = !dotted && /^(?:require|import|fork|execFile|execFileSync)$/.test(callee);
    const floor = !direct || /^[A-Za-z_$][\w$]*$/.test(arg.trim());
    if (spawns) for (const base of rootBases) loadEffect(tier, base, arg, text, floor);
    else loadEffect(tier, fromKey, arg, text, floor);
  }
  for (const m of text.matchAll(/(?<![\w$.])require\s*\.\s*resolve\s*\(/g)) {
    const args = argsOf(text, (m.index ?? 0) + m[0].length - 1);
    if (args !== undefined) loadEffect(tier, fromKey, firstArg(args), text, true);
  }
  // createRequire(...)(x) loads x like require does.
  for (const m of text.matchAll(new RegExp(`\\b(?:${createRequireNames(text).join("|")})\\s*\\(`, "g"))) {
    const open = (m.index ?? 0) + m[0].length - 1;
    const inner = argsOf(text, open);
    if (inner === undefined) continue;
    const after = open + inner.length + 2;
    const call = /^\s*\(/.exec(text.slice(after));
    if (!call) continue;
    const args = argsOf(text, after + call[0].length - 1);
    if (args !== undefined) loadEffect(tier, fromKey, firstArg(args), text, true);
  }
  // A code-running builtin that loads a file by name (cluster.setupPrimary({ exec }), cluster.settings = { exec }, module.register(...), Module._load(...), the run of node:test).
  const blank = codeOnly(text, [], false) ?? text;
  const loadsByName = loadsFileByBuiltin(text, blank);
  // Never narrower than the rules this one replaced: a literal cluster or module load with a loader verb anywhere, and a module or constructor _load chain anywhere, in the text with its strings kept.
  const sameAsBefore = (/(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*)["'`](?:node:)?(?:cluster|module)["'`]/.test(text) && /\b(?:setupPrimary|setupMaster)\s*\(|\bsettings\s*\.\s*exec\b|\bregister\s*\(|\b_load\s*\(/.test(text)) || /\b(?:module|constructor)\s*\.\s*(?:constructor\s*\.\s*)?_load\b/.test(text);
  // OUP-334: the write-and-spawn test reads the same text but sets no tier flag; widenJsScan reads the answer (a flag on the tier would change the reach of every
  // other rule: addSameDirIf, the glob and gyp details).
  writeSpawn = writesLoaderSurfaceAndStarts(text, blank);
  if (loadsByName || sameAsBefore) {
    tier.pkg = true;
    tier.tests = true;
    tier.flows = true;
  }
  // Any other mention of require, module.require or a createRequire result that is not itself an immediate call is a loader handed on as a value.
  if (handedOn(blank, [...callers].filter((n) => !/^(?:require|import|fork|execFile|execFileSync)$/.test(n)), text)) {
    tier.pkg = true;
    tier.tests = true;
    tier.flows = true;
  }
  // require or import handed on as a value (`list.map(require)`, `[require]`) loads whatever it is called with later.
  for (const m of blank.matchAll(/(?:[(,[:?]|\breturn|=>)\s*(?:require|import)(?![\w$])(?!\s*[(.])/g)) {
    const at = (m.index ?? 0) + m[0].search(/(?:require|import)$/);
    const name = m[0].endsWith("require") ? "require" : "import";
    // A parameter or a property name is a name, not the loader: function (require, exports, module), { a: 1, require: x }.
    if (inParamList(blank, at, name.length)) continue;
    if (m[0].startsWith(",") && /^\s*:/.test(blank.slice(at + name.length, at + name.length + 6)) && !keyBindsLoader(blank, at + name.length)) continue;
    tier.pkg = true;
    tier.tests = true;
    tier.flows = true;
    break;
  }
  // A process call whose argument vector holds an element that is not a plain string names a file the same way. The vector may
  // be a literal, a name bound to one (through other names), a parameter, or an expression such as process.argv.slice(2).
  const vectorOf = (t: string, depth: number): string[] => {
    if (!/^[A-Za-z_$][\w$]*$/.test(t) || depth > 3) return [t];
    const inits = bindingsOf(t);
    return inits.length ? inits.flatMap((init) => vectorOf(init.trim(), depth + 1)) : [t];
  };
  for (const m of text.matchAll(/(?<![\w$])(?:spawn|spawnSync|execFile|execFileSync|fork)\s*\(/g)) {
    jsStep();
    const args = argsOf(text, (m.index ?? 0) + m[0].length - 1);
    if (args === undefined) continue;
    const list = splitTop(args, ",");
    // An options object that sets cwd moves every relative file of the call (the package), when the program is node or a path;
    // a named tool (node-gyp, git) runs its own files.
    if (/\bcwd\s*:/.test(args)) {
      const program = list[0]?.trim() ?? "";
      const lit = strLit(program);
      const named = lit !== undefined && /^[\w.-]+$/.test(lit) && !/^(?:node|nodejs|bun|deno)$/.test(lit) && !lit.startsWith(".");
      if (/^fork\b/.test(m[0]) || !named) {
        tier.pkg = true;
        tier.tests = true;
        tier.flows = true;
      }
    }
    for (let k = 1; k < list.length; k++) {
      const t = list[k]!.trim();
      if (!t || t.startsWith("{") || strLit(t) !== undefined || FUNCTION_START.test(t)) continue;
      for (const v of vectorOf(t, 0)) {
        if (FUNCTION_START.test(v)) continue; // a callback held by a name
        if (v.startsWith("[") && v.endsWith("]")) {
          for (const el of splitTop(v.slice(1, -1), ",")) {
            const e = el.trim();
            if (e && strLit(e) === undefined && !/^-/.test(e)) for (const base of rootBases) loadEffect(tier, base, e, text, true);
          }
        } else if (!v.startsWith("{") && strLit(v) === undefined) for (const base of rootBases) loadEffect(tier, base, v, text, true);
      }
    }
  }
}

// npm sets npm_package_json to this package's manifest. dirname of it is the package root.
function stripPkgJsonEnv(text: string): string {
  return text.replace(/process\.env(?:\.npm_package_json|\s*\[\s*(['"])npm_package_json\1\s*\])/g, "");
}

function isPkgRootExpr(expr: string): boolean {
  const t = expr.replace(/\s+/g, "");
  if (t === "process.cwd()") return true;
  if (/^process\.env(?:\.INIT_CWD|\[['"]INIT_CWD['"]\])$/.test(t)) return true;
  return /^(?:[A-Za-z_$][\w$]*\.)?dirname\(process\.env(?:\.npm_package_json|\[['"]npm_package_json['"]\])\)$/.test(t);
}

// Classified calls are removed so a leftover Worker, vm.Script, or computed exec/spawn stays visible.
function stripClassifiedCalls(text: string): string {
  const re = /\b(?:require|import|fork|execFileSync|execFile|eval|Function)\s*\(|\bvm\s*\.\s*(?:runInThisContext|runInNewContext|runInContext|compileFunction)\s*\(/g;
  let out = "";
  let i = 0;
  for (const m of text.matchAll(re)) {
    const start = m.index ?? 0;
    if (start < i) continue;
    out += text.slice(i, start);
    const paren = start + m[0].lastIndexOf("(");
    const args = argsOf(text, paren);
    if (args === undefined) {
      i = start + m[0].length;
      continue;
    }
    i = paren + args.length + 2;
  }
  out += text.slice(i);
  return out;
}

function stripBraceGroups(src: string): string {
  let out = "";
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quote) {
      if (depth === 0) out += c;
      if (c === "\\") {
        i++;
        if (depth === 0) out += src[i] ?? "";
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      if (depth === 0) out += c;
      continue;
    }
    if (c === "{") {
      depth++;
      continue;
    }
    if (c === "}") {
      if (depth > 0) depth--;
      continue;
    }
    if (depth === 0) out += c;
  }
  return out;
}

function dynamicProcessRunner(text: string): boolean {
  const re = /\b(?:execSync|spawnSync|exec|spawn)\s*\(/g;
  for (const m of text.matchAll(re)) {
    const paren = (m.index ?? 0) + m[0].lastIndexOf("(");
    const args = argsOf(text, paren);
    if (args === undefined) return true;
    if (/__dirname|__filename|\$\{|\+/.test(stripBraceGroups(args))) return true;
  }
  return false;
}

function runnerFolds(text: string): boolean {
  const cp = new Set(["child_process", "cp"]);
  for (const m of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"](?:node:)?child_process['"]\s*\)/g)) cp.add(m[1]!);
  for (const m of text.matchAll(/(?<![\w$])(execSync|spawnSync|exec|spawn|execFileSync|execFile|fork)\s*\(/g)) {
    jsStep();
    const at = m.index ?? 0;
    // A member call counts only on child_process or a name bound to it: /re/.exec(s) and db.exec(sql) are not runs.
    const recv = /([A-Za-z_$][\w$]*)\s*\.\s*$/.exec(text.slice(Math.max(0, at - 60), at));
    if (/\.\s*$/.test(text.slice(Math.max(0, at - 60), at)) && !(recv && cp.has(recv[1]!))) continue;
    const args = argsOf(text, at + m[0].lastIndexOf("("));
    if (args === undefined) continue;
    // The command or file is the first argument; spawn, execFile and fork also read the elements of the argument array.
    const pieces = [firstArg(args)];
    if (!/^exec(?:Sync)?$/.test(m[1]!)) {
      const second = splitTop(args, ",")[1]?.trim() ?? "";
      if (second.startsWith("[") && second.endsWith("]")) pieces.push(...splitTop(second.slice(1, -1), ","));
    }
    if (pieces.some((p) => tailFolds(p, false))) return true;
  }
  return false;
}

// A load path or an exec command with any part that is not a literal or a known runtime value reads as naming any file. One pass over the
// text; the work is charged to one budget and every cap widens.
const RUN_FN = "execSync|execFileSync|execFile|exec|spawnSync|spawn|fork";
const RUN_NAME = new RegExp(`^(?:${RUN_FN})$`);
const LOAD_CALLS = new Set(["require", "import", "getBuiltinModule", "require.resolve", "module.require", "process.mainModule.require", "process.getBuiltinModule"]);
const RUNTIME_PART = /^(?:process\.(?:platform|arch|execPath|version|argv0|versions\.[\w$]+|env\.[\w$]+|env\[(["'])[^"'\\]*\1\]|argv\[\d+\])|__dirname|__filename|import\.meta\.(?:dirname|filename|url))$/;
// The end of the string or regular expression literal opened at s[i] (a quote or a slash): its closing character, or the line's end.
function litEnd(s: string, i: number): number {
  const q = s[i]!;
  let inClass = false;
  for (i++; i < s.length && (inClass || s[i] !== q); i++) {
    if (s[i] === "\n" && q !== "`") break;
    if (s[i] === "\\") i++;
    else if (q === "/") inClass = s[i] === "[" || (inClass && s[i] !== "]");
  }
  return i;
}
// A slash after an operator or an opening bracket starts a regular expression; after a name, a number or a closing bracket it divides.
function slashOpensRegex(s: string, i: number): boolean {
  let b = i - 1;
  while (b >= 0 && s[b]! <= " ") b--;
  return /[(,=:[!&|?{};+*%<>~^-]/.test(s[b] ?? ";");
}
// The bracket closing the one at `open`, literals skipped; -1 when there is none.
function closeAt(s: string, open: number): number {
  let d = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i]!;
    if (c === '"' || c === "'" || c === "`" || (c === "/" && slashOpensRegex(s, i))) i = litEnd(s, i);
    else if (c === "(" || c === "[" || c === "{") d++;
    else if ((c === ")" || c === "]" || c === "}") && --d === 0) return i;
  }
  return -1;
}
// Whether the argument list of the run call opened at s[open] and closed at s[close] must keep the old step over it (a jump to the bracket after
// it) instead of being read inside. closeAt and the scan below read the list differently where (1) it holds a template (closeAt ends one at its
// next backtick); (2) it holds a slash outside a quoted string: whether a slash divides or opens a regular expression is read one way by closeAt
// and the scan and another by codeOnly, and a bracket or a quote in a regular expression ends closeAt in the wrong place; (3) its brackets are
// not typed-balanced outside quoted strings (closeAt counts ( [ { alike, so a list like `"a", { )` closes at its parenthesis, which can happen when
// a regular expression opened before the call encloses it); a balanced list cannot disturb the scan's depth. Quoted strings are skipped by the rule
// closeAt uses. Comments are removed by codeOnly before this runs. A file codeOnly cannot read, or that holds mixed brackets or a backslash
// outside a string, is held by processHazard before this matters, so the check decides for the files that pass it. The `)` test catches a list that
// closeAt ends at a } or a ]; the final stack test is a backup (an untyped zero of closeAt's count leaves the stack empty once no pair mismatches).
function keepsOldStep(s: string, open: number, close: number): boolean {
  if (close < 0 || s[close] !== ")") return true;
  const stack: string[] = [];
  for (let i = open + 1; i < close; i++) {
    const c = s[i]!;
    if (c === '"' || c === "'") i = litEnd(s, i);
    else if (c === "/" || c === "`") return true;
    else if (c === "(" || c === "[" || c === "{") stack.push(c);
    else if (c === ")" || c === "]" || c === "}") {
      if (stack.pop() !== (c === ")" ? "(" : c === "]" ? "[" : "{")) return true;
    }
  }
  return stack.length > 0;
}
// The text of the value that starts at `from`: up to a ; or newline, or a comma or closing bracket at depth 0, with ( [ { tracked and strings stepped over.
// Whether a slash at s[i] opens a regular expression, for the value readers: after an operator or an opening bracket, or after one of the
// keywords below; after `++` or `--`, a name, a number or a closing bracket it divides. A misread is caught by the readers' own bracket check.
const REGEX_KEYWORDS = new Set(["return", "typeof", "case", "yield", "void", "delete", "in", "of", "instanceof", "do", "else", "new", "throw", "await", "default"]);
function readerSlashRegex(s: string, i: number): boolean {
  let b = i - 1;
  while (b >= 0 && s[b]! <= " ") b--;
  if (b < 0) return true;
  const c = s[b]!;
  if ((c === "+" || c === "-") && s[b - 1] === c) return false;
  if (/[(,=:[!&|?{};+*%<>~^-]/.test(c)) return true;
  if (!/[\w$]/.test(c)) return false;
  let a = b;
  while (a > 0 && /[\w$]/.test(s[a - 1]!)) a--;
  return REGEX_KEYWORDS.has(s.slice(a, b + 1)) && s[a - 1] !== ".";
}
// The text with every string, template and regular-expression literal replaced by blanks (newlines kept), so positions are the text's own.
function blankLiterals(text: string): string {
  const out = text.split("");
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "/") {
      // A slash is blanked as a regular expression only when it surely is one: not after a closing brace or parenthesis (the ambiguous openers: a
      // division there is the likelier read, and an unblanked regular expression holding `export {` overcounts, never undercounts), and only
      // when a closing slash ends it on the same line. Anything else is a division: the line stays as it is.
      let b = i - 1;
      while (b >= 0 && text[b]! <= " ") b--;
      if (b >= 0 && (text[b] === "}" || text[b] === ")")) continue;
      if (!readerSlashRegex(text, i)) continue;
      const e = literalEnd(text, i);
      if (text[e] !== "/") continue;
      for (let k = i; k <= e; k++) out[k] = " ";
      i = e;
    } else if (c === '"' || c === "'" || c === "`") {
      const e = Math.min(literalEnd(text, i), text.length - 1);
      for (let k = i; k <= e; k++) if (text[k] !== "\n") out[k] = " ";
      i = e;
    }
  }
  return out.join("");
}
// The end of the literal that starts at s[i]: a quoted string, a regular expression, or a template whose ${ } substitutions are read as code
// (litEnd alone ends a template at its next backtick, wherever that is).
// A template inside a substitution inside a template nests the two readers into each other; past this many levels the scan stops as it does when its step
// budget is spent (a counted fault, the file held), instead of running the stack out.
const MAX_TEMPLATE_DEPTH = 100;
let templateDepth = 0;
function literalEnd(s: string, i: number): number {
  if (s[i] !== "`") return litEnd(s, i);
  if (++templateDepth > MAX_TEMPLATE_DEPTH) {
    templateDepth = 0;
    throw new ScanBudgetError("template nesting");
  }
  try {
    for (let j = i + 1; j < s.length; j++) {
      const c = s[j];
      if (c === "\\") j++;
      else if (c === "`") return j;
      else if (c === "$" && s[j + 1] === "{") j = substitutionEnd(s, j + 1);
    }
    return s.length;
  } finally {
    if (templateDepth > 0) templateDepth--;
  }
}
function substitutionEnd(s: string, open: number): number {
  let d = 0;
  for (let k = open; k < s.length; k++) {
    const c = s[k];
    if (c === '"' || c === "'" || c === "`" || (c === "/" && readerSlashRegex(s, k))) k = literalEnd(s, k);
    else if (c === "{") d++;
    else if (c === "}" && --d === 0) return k;
  }
  return s.length;
}
// undefined when the read reaches its cap: a cut value is not a whole one, and the caller holds the file.
function memberValueText(text: string, from: number, reads: { left: number }, statement = false): string | undefined {
  const stack: string[] = [];
  let nextInk = -1;
  // Every character looked at is debited from the scan's read budget as it is looked at (a literal's span and the blanks the newline lookahead crosses too), and the read stops
  // before the next one when it is spent: values nest inside values, and a chain of them would read the same text over and over. A spent budget holds the file.
  const cap = text.length;
  let i = from;
  let last = "";
  for (; i < cap; i++) {
    if (--reads.left < 0) return undefined;
    const ch = text[i]!;
    if (ch > " ") last = ch;
    if (ch === '"' || ch === "'" || ch === "`" || (ch === "/" && readerSlashRegex(text, i))) {
      const e = literalEnd(text, i);
      reads.left -= e - i;
      if (reads.left < 0) return undefined;
      i = e;
    } else if (ch === "(" || ch === "[" || ch === "{") stack.push(ch === "(" ? ")" : ch === "[" ? "]" : "}");
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (stack.length === 0) break;
      // A closer that does not match the opener on top can only be a misread (a slash read as a division or a regular expression): hold.
      if (stack.pop() !== ch) return undefined;
    } else if (stack.length === 0 && ch === ";") break;
    else if (stack.length === 0 && !statement && ch === ",") break;
    else if (stack.length === 0 && ch === "\n") {
      // An export statement goes on over a newline that follows an operator or a comma, or that precedes one: every declarator is read.
      if (!statement) break;
      if (/[+\-*/?:&|.,=(]/.test(last)) continue;
      // The next character that is not blank, found once for a run of blank lines (a rescan from each newline is quadratic).
      if (i >= nextInk) {
        const start = i + 1;
        nextInk = start;
        while (nextInk < text.length && text[nextInk]! <= " ") nextInk++;
        reads.left -= nextInk - start;
        if (reads.left < 0) return undefined;
      }
      if (!/[=+\-*/%<>^&|?:.,(\[]/.test(text[nextInk] ?? ";")) break;
    }
  }
  if (stack.length > 0) return undefined; // a bracket left open at the end of the text
  return text.slice(from, i);
}
// `late.all` is set by a widening that main does not reach: the caller applies it once every later scan has run, so a scan that stops there (the
// budget) stops as it does on main, and the file is held as a fault instead of released.
function constPartsWiden(text: string, late: { all: boolean; wr: boolean; exp?: boolean }): boolean {
  const c = cls!;
  const budget = 8 * text.length + 100000;
  let spent = 0;
  const inits = new Map<string, string[]>(); // every value a name is given
  const other = new Set<string>(); // names bound any other way: parameter, destructure, loop, import, function, mutation
  const params = new Set<string>();
  const otherNew = new Set<string>(); // names bound by a parameter list or destructuring only once the strings in it are stepped over
  let useNew = false;
  let seenNew: Map<string, boolean> | undefined;
  let widenNew = false; // main's: what the reading inside the arguments of a run call finds
  const otherWr = new Set<string>(); // names a literal value no longer tells about: written to in place; read apart from `otherNew`, on a memo and a counter of their own
  let useWr = false;
  let widenWr = false; // what only the read of the written names finds: read at the exit alone
  let idxStopped = false; // the index scan stopped at its budget: a write it did not reach is unseen
  let xs3 = 0; // the work of the index scan, the alias walk and that read: never charged to `xs2`, which is the second read of the string defaults
  let widenStr = false; // the second read's own: what only it finds, read at the exit alone, so main's flag and counter stay as they were
  let poison = false;
  let lostPattern = false; // a destructuring whose opener is past the look-back: the names it binds are unknown, so a load of a bare name is held
  // A name that is not an object key (no binding). It starts at the start of an identifier: a start inside a long one retried every suffix of it (quadratic).
  const ids = (s: string): string[] => s.match(/(?<![\w$])[A-Za-z_$][\w$]*(?![\w$])(?!\s*:)/g) ?? [];
  // Every name of a value, a key before a colon included: in `x ? r : 0` the name before the colon is a branch, not a key.
  const idsAny = (s: string): string[] => s.match(/(?<![\w$])[A-Za-z_$][\w$]*(?![\w$])/g) ?? [];
  const back = (close: number, cap: number): number => {
    let d = 0;
    for (let k = close; k >= 0 && close - k < cap; k--) {
      const ch = text[k]!;
      if (ch === ")" || ch === "]" || ch === "}") d++;
      else if ((ch === "(" || ch === "[" || ch === "{") && --d === 0) return (spent += close - k), k;
    }
    return (spent += cap), -1;
  };
  // The same scan back from a closing bracket, on the text with every string, template and regular-expression literal blanked (read forward, so a
  // quote or a bracket inside one never pairs with a character outside it): a bracket inside a default value (`f(n, q = "(")`, `{ x = "{" } = o`,
  // `f(n, q = /[(]/)`, ``f(n, q = `(`)``) is no opener, and a quote inside a regular expression or a template pairs with no earlier quote. Its work
  // is counted apart (`xs2`), never in `spent`: the budget stops of main stay where they were. Once `xs2` is over the budget the scan is not run and
  // answers -1, which the caller reads as a lost pattern (the load is held). `xs2` is at most the text plus the look-back steps `spent` also counts, so
  // it passes the budget only within one file's length of main's own stop (`spent > budget` holds the file), never on a file main would release.
  let xs2 = 0;
  let blanked: string | undefined;
  const backStr = (close: number, cap: number): number => {
    if (blanked === undefined) {
      if (xs2 > budget) return -1;
      xs2 += text.length;
      blanked = blankLiterals(text);
    }
    let d = 0;
    for (let k = close; k >= 0 && close - k < cap; k--) {
      if (xs2 > budget) return -1;
      xs2++;
      const ch = blanked[k]!;
      if (ch === ")" || ch === "]" || ch === "}") d++;
      else if ((ch === "(" || ch === "[" || ch === "{") && --d === 0) return k;
    }
    return -1;
  };
  const NEXT = /\s*(?=[+.?:&|])/y;
  for (const m of text.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?:\+|\|\||\?\?|&&)?=(?![=>])/g)) {
    let i = (m.index ?? 0) + m[0].length;
    while (i < text.length && text[i]! <= " ") i++;
    const start = i;
    const cap = Math.min(text.length, start + 2000);
    let d = 0;
    let last = "";
    for (; i < cap; i++) {
      const ch = text[i]!;
      if (ch > " ") last = ch;
      if (ch === '"' || ch === "'" || ch === "`") i = litEnd(text, i);
      else if (ch === "(" || ch === "[" || ch === "{") d++;
      else if (ch === ")" || ch === "]" || ch === "}") {
        if (d === 0) break;
        d--;
      } else if (d === 0 && (ch === ";" || ch === ",")) break;
      else if (d === 0 && ch === "\n" && !/[+\-*/?:&|.,=(]/.test(last)) {
        // A line that continues the expression starts (after blanks) with an operator; the blanks are crossed once.
        NEXT.lastIndex = i + 1;
        if (!NEXT.test(text)) break;
        i = NEXT.lastIndex - 1;
      }
    }
    if ((spent += i - start + 40) > budget) return true;
    const name = m[1]!;
    const list = inits.get(name);
    if (i >= cap && cap < text.length) other.add(name);
    else if (i > start) (list ?? inits.set(name, []).get(name)!).push(text.slice(start, i).trim());
    if (list && list.length > 20) other.add(name);
  }
  const names = (re: RegExp, set: Set<string>, extra?: Set<string>): void => {
    for (const m of text.matchAll(re)) for (const n of ids(m[1]!)) (set.add(n), extra?.add(n));
  };
  // Names a for-of or for-in head or a destructure binds: a bare load of one has no value here, but is not a name nothing binds. Parameters are left out: wrappers that forward a parameter to require are common and held rows pin their release.
  const bound = new Set<string>();
  names(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?![\w$]|\s*=(?![=>])|\s*[;,\n])/g, other, bound);
  names(/\b(?:function(?![\w$])[\s*]*|class\s+)([A-Za-z_$][\w$]*)/g, other);
  names(/\bcatch\s*\(\s*([A-Za-z_$][\w$]*)/g, other, params);
  names(/\bimport(?![\w$])([^'";()]{0,300}?)\bfrom\b/g, other);
  names(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*=>/g, other, params);
  names(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?:\+\+|--|(?:\*\*|<<|>>>?|[-*/%&|^])=)/g, other);
  names(/(?:\+\+|--)\s*([A-Za-z_$][\w$]*)/g, other);
  // A for-of or for-in head that assigns a name it does not declare.
  // The blanks between the parentheses are each read by one `\s*` (two adjacent ones split a long run every way when the next token is not a name).
  names(/\bfor\s*(?:await\s*)?\(\s*(?:\(\s*)*([A-Za-z_$][\w$]*)(?:\s*\))*\s+(?:of|in)(?![\w$])/g, other, bound);
  // A name whose value is changed in place: an array pushed to, spliced or filled, written by index, or handed to a call that writes to it
  // (`args.push(x)`, `args[0] = x`, `Array.prototype.push.call(args, x)`, `Object.assign(o, x)`). Its literal value no longer tells what it holds.
  const MUT = "push|unshift|splice|fill|copyWithin";
  const written = new Set<string>();
  const wnames = (re: RegExp): void => {
    for (const m of text.matchAll(re)) written.add(m[1]!);
  };
  wnames(new RegExp(`(?<![\\w$])([A-Za-z_$][\\w$]*)\\s*(?:\\?\\.|\\.)\\s*(?:${MUT})(?![\\w$])`, "g"));
  wnames(new RegExp(`(?<![\\w$.])([A-Za-z_$][\\w$]*)\\s*(?:\\?\\.\\s*)?\\[\\s*(["'\`])(?:${MUT})\\2\\s*\\]`, "g"));
  wnames(new RegExp(`\\.\\s*(?:${MUT})\\s*\\.\\s*(?:call|apply)\\s*\\(\\s*([A-Za-z_$][\\w$]*)`, "g"));
  wnames(/\b(?:Object\s*\.\s*(?:assign|defineProperty|defineProperties|setPrototypeOf)|Reflect\s*\.\s*(?:set|defineProperty|deleteProperty|setPrototypeOf))\s*\(\s*([A-Za-z_$][\w$]*)/g);
  // Reflect.apply(fn, thisArg, args) and fn.apply(thisArg, args) take the receiver second: Reflect.apply(Array.prototype.push, args, [x]).
  wnames(/\bReflect\s*\.\s*apply\s*\(\s*[\w$.][\w$.\s]*?,\s*(?:\(\s*)?([A-Za-z_$][\w$]*)/g);
  // A parenthesized receiver: (args).push(x).
  wnames(new RegExp(`(?<![\\w$.])\\(\\s*([A-Za-z_$][\\w$]*)\\s*\\)\\s*(?:\\?\\.|\\.)\\s*(?:${MUT})(?![\\w$])`, "g"));
  // The shapes whose receiver is more than a name (`((args)).push(x)`, `(args || y).push(x)`, `[args][0][0] = x`, `o.l.push(x)`, `Object.assign((args), x)`): the array they change cannot be named, so any array literal handed to a call may be changed (`arrayEscapes`).
  // A receiver that is only a name, possibly in parentheses, is that name. Scans are windows of 400 characters, counted in `xs3`.
  let complexWrite = false;
  const recv = (src: string | undefined): void => {
    const r = (src ?? "").trim().replace(/^(?:\(\s*)+([\s\S]*?)(?:\s*\))+$/, "$1").trim();
    if (/^[A-Za-z_$][\w$]*$/.test(r)) written.add(r);
    else if (!/^\{\s*\}$/.test(r)) {
      complexWrite = true;
      for (const n of ids(r)) written.add(n);
    }
  };
  const callArgs = (open: number): string[] => {
    const end = closeAt(text.slice(open, open + 400), 0);
    xs3 += end < 0 ? 400 : end + 1;
    if (end < 0) return []; // no receiver read: recv() takes the empty text as unknown
    return splitTop(text.slice(open + 1, open + end), ",");
  };
  const callSites: [RegExp, (args: string[]) => void][] = [
    // A call on a name, a bracket or a paren that is changed in place: `)`, `]`, `}` or a member name before `.push(`.
    [new RegExp(`(?:[)\\]}]|\\.\\s*[\\w$]+)\\s*(?:\\?\\.\\s*|\\.\\s*)(?:${MUT})(?![\\w$])`, "g"), () => (complexWrite = true)],
    [new RegExp(`(?:[)\\]}]|\\.\\s*[\\w$]+)\\s*(?:\\?\\.\\s*)?\\[\\s*(["'\`])(?:${MUT})\\1\\s*\\]`, "g"), () => (complexWrite = true)],
    // Object.assign, Object["assign"], Reflect.set ...: the first argument is the receiver.
    [/\b(?:Object|Reflect)\s*(?:\.\s*|\[\s*["'`])(?:assign|defineProperty|defineProperties|setPrototypeOf|set|deleteProperty)(?:["'`]\s*\])?\s*\(/g, (a) => recv(a[0])],
    // Array.prototype.push.call(receiver, ...), .apply(...), .bind(receiver).
    [new RegExp(`\\.\\s*(?:${MUT})\\s*\\.\\s*(?:call|apply|bind)\\s*\\(`, "g"), (a) => recv(a[0])],
  ];
  for (const [re, act] of callSites)
    for (const m of text.matchAll(re)) {
      if (xs3 > budget) {
        idxStopped = true;
        break;
      }
      const end = (m.index ?? 0) + m[0].length;
      if (text[end - 1] === "(") act(callArgs(end - 1));
      else act([]);
    }
  const INDEX_WRITE = /(?:\s*\))*\s*(?:\+\+|--|(?:\*\*|<<|>>>?|&&|\|\||\?\?|[-+*/%&|^])?=(?![=>])|(?<=\s|\])(?:of|in)(?![\w$]))/y;
  // The work of this and the next step is counted in `xs3`, never in `spent`: the budget stops of main stay where they were. Past the budget the
  // steps are not run, which is main's result.
  for (const m of text.matchAll(/(?<![\w$.])(?:\(\s*)?([A-Za-z_$][\w$]*)\s*(?:\)\s*)?(?:\?\.\s*)?\[/g)) {
    if (xs3 > budget) {
      idxStopped = true;
      break;
    }
    const open = (m.index ?? 0) + m[0].length - 1;
    const end = closeAt(text.slice(open, open + 400), 0);
    xs3 += end < 0 ? 400 : end + 1;
    if (end < 0) {
      written.add(m[1]!); // a bracket that does not close in 400 characters: not told
      continue;
    }
    INDEX_WRITE.lastIndex = open + end + 1;
    if (INDEX_WRITE.test(text)) written.add(m[1]!);
  }
  // An index write whose base is more than a name: `[args][0][0] = x`, `({ l: args }).l[0] = x`, `o.l[0] = x`, `f()[0] = x`.
  for (const m of text.matchAll(/(?:[)\]}]|\.\s*[\w$]+)\s*(?:\?\.\s*)?\[/g)) {
    if (xs3 > budget) {
      idxStopped = true;
      break;
    }
    const open = (m.index ?? 0) + m[0].length - 1;
    const end = closeAt(text.slice(open, open + 400), 0);
    xs3 += end < 0 ? 400 : end + 1;
    if (end < 0) {
      complexWrite = true;
      continue;
    }
    INDEX_WRITE.lastIndex = open + end + 1;
    if (INDEX_WRITE.test(text)) complexWrite = true;
  }
  // The names that hold a value written to through another name (`const b = args; b.push(x)`, `const c = b`) are written to as well. A name that is
  // given the written one (`const b = args` with `args` written) reads through it.
  if (written.size) {
    const edges = new Map<string, string[]>();
    for (const [n, list] of inits)
      for (const x of list)
        // The names a value is made of when it is only names, parentheses and `||`, `&&`, `??`, `?:` (`b = args`, `b = (args)`, `b = args || []`).
        if (/^[\w$\s()|&?:]+$/.test(x.replace(/\[\s*\]/g, "")))
          for (const y of ids(x.replace(/\[\s*\]/g, ""))) {
            (edges.get(n) ?? edges.set(n, []).get(n)!).push(y);
          }
    const todo = [...written];
    for (let t = 0; t < todo.length && xs3 <= budget; t++) {
      xs3 += 10;
      for (const x of edges.get(todo[t]!) ?? []) if (!written.has(x)) (written.add(x), todo.push(x));
    }
    for (const n of written) otherWr.add(n);
  }
  let arrayEscapes = false; // set below once the parameters are known: a parameter written to means any array handed to a call may be changed
  // A parameter list is the (...) before an arrow or a body; a destructuring is the [...] or {...} before `=`, `of` or `in`.
  for (const re of [/\)\s*(?:=>|\{)/g, /[\]}]\s*(?:=(?![=>])|\b(?:of|in)\b)/g]) {
    for (const m of text.matchAll(re)) {
      const close = m.index ?? 0;
      const k = back(close, 2000);
      if (spent > budget) return true;
      // An opener found earlier once the strings are stepped over binds its names too, in `otherNew`: the scan below reads every call once as main
      // does (with `other`) and, when `otherNew` holds a name, once more with it. A widening that only the second read gives is kept to the end, so
      // the stops main reaches later in the scan (its budget) are still reached. Only the opener above adds parameters: `params` only feeds `notFn`
      // (a call of a parameter is an unresolved callee); it no longer lets a load of a bare name through, and it has no scope.
      const lit = k >= 0 && /["'`/]/.test(text.slice(k, close));
      const ks = lit ? backStr(close, 2000) : -1;
      // A bracket inside a string near the end of a long pattern stops `back` at the wrong opener, and the string-blind scan finds none within the look-back: the names the pattern binds are unknown.
      if (lit && ks < 0 && m[0][0] !== ")") lostPattern = true;
      for (const kk of ks >= 0 && ks < k ? [k, ks] : [k]) {
        if (kk < 0) (poison = true, m[0][0] !== ")" && (lostPattern = true));
        else if (m[0][0] === ")" && /\b(?:if|while|for|switch|with)\s*$/.test(text.slice(Math.max(0, kk - 12), kk))) continue;
        else for (const n of ids(text.slice(kk, close))) (m[0][0] !== ")" && bound.add(n), kk === k ? (other.add(n), m[0][0] === ")" && params.add(n)) : otherNew.add(n));
      }
    }
  }
  for (const n of written) if (params.has(n) || other.has(n) || otherNew.has(n)) arrayEscapes = true;
  if (complexWrite) arrayEscapes = true;
  // Run functions renamed or held by a name (`{ execSync: run }`, `import { exec as run }`, `const run = cp.execSync`, `promisify(cp.exec)`).
  const runs = new Set<string>();
  names(new RegExp(`\\b(?:${RUN_FN})\\s*(?::|\\bas\\b)\\s*([A-Za-z_$][\\w$]*)`, "g"), runs);
  const RUN_END = new RegExp(`(?:^|[.\\s(\\["'\`])(?:${RUN_FN})["'\`\\]\\s]*\\)?$`);
  for (let r = 0; r < 3 && new RegExp(`\\b(?:${RUN_FN})\\b`).test(text); r++) for (const [k, list] of inits) if (list.some((x) => RUN_END.test(x) || runs.has(x))) runs.add(k);
  // A run function stored on a member (`r.run = cp.execSync`, `r.go = run`) and called through it: the dotted path is a run name.
  const runPaths = new Set<string>();
  const valueReads = { left: 8 * text.length + 100000 }; // the characters the member and export value reads may cover together
  // A value is a run function when any alternative of it at depth 0 is one: a name or member that ends in a run function, through parentheses,
  // `||`, `??`, `&&`, a conditional or a comma list (any element, fail closed).
  const runValue = (v: string, g: number): boolean => {
    v = v.trim();
    if (g > 6 || v === "") return false;
    const parts: string[] = [];
    let d = 0;
    let from = 0;
    for (let i = 0; i < v.length; i++) {
      const c = v[i]!;
      if (c === '"' || c === "'" || c === "`" || (c === "/" && readerSlashRegex(v, i))) i = literalEnd(v, i);
      else if (c === "(" || c === "[" || c === "{") d++;
      else if (c === ")" || c === "]" || c === "}") {
        if (--d < 0) return true; // a depth below zero is a misread: fail closed
      } else if (d === 0) {
        const two = v.slice(i, i + 2);
        if (two === "||" || two === "??" || two === "&&") (parts.push(v.slice(from, i)), (from = i + 2), i++);
        else if (c === "," || c === ":" || (c === "?" && v[i + 1] !== ".")) (parts.push(v.slice(from, i)), (from = i + 1));
      }
    }
    if (d !== 0) return true;
    parts.push(v.slice(from));
    if (parts.length > 1) return parts.some((x) => runValue(x, g + 1));
    if (v.startsWith("(") && closeAt(v, 0) === v.length - 1) return runValue(v.slice(1, -1), g + 1);
    return RUN_END.test(v) || runs.has(v);
  };
  // The chain starts at its first name: not inside a word, and not after a dot (blanks between the dot and the name allowed). A start inside a long run of `a . b .`
  // is rejected by the lookbehind, so the run is read once; the lookahead for a name's first character comes first, so the lookbehind (which reads back over blanks) runs
  // only where a name starts, not at every blank of a long run.
  for (const m of text.matchAll(/(?=[A-Za-z_$])(?<![\w$])(?<!\.\s*)([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)+)\s*(?:\?\?|\|\||&&)?=(?![=>])/g)) {
    // The value is a balanced expression: it ends at a ; newline, or a comma or closing bracket at depth 0. A parenthesized comma list
    // `(0, cp.execSync)` is its last element.
    const value = memberValueText(text, (m.index ?? 0) + m[0].length, valueReads);
    if (value === undefined) return true;
    // A value that names a run function or a name bound to one but is not itself one (an immediately invoked function that returns it, a call that picks it) is
    // unresolved: the member is a run path all the same (fails closed).
    if (runValue(value, 0) || ids(value).some((n) => RUN_NAME.test(n) || runs.has(n))) runPaths.add(m[1]!.replace(/\s+/g, ""));
  }
  // A holder alias (`const q = r; q.run(...)`): the path under the alias is a run path too. The paths are indexed by their root and carried along the alias edges (a name's
  // aliases are the names it is given as a whole value) with a work counter, so many paths and many aliases are not crossed pair by pair; past the counter the file is held.
  {
    // An edge is bare when the alias is given the holder whole (`const q = r`); any other value or a pattern (`const { a: q } = r`, `const q = r.a`) may be a member of it,
    // so its edge also carries every dot-tail of a suffix.
    const aliasesOf = new Map<string, { k: string; bare: boolean }[]>();
    const edge = (n: string, k: string, bare: boolean): void => void (aliasesOf.get(n) ?? aliasesOf.set(n, []).get(n)!).push({ k, bare });
    if (runPaths.size > 0)
      for (const [k, list] of inits)
        for (const x of list) {
          let t = x.trim();
          while (t.startsWith("(") && t.endsWith(")")) t = t.slice(1, -1).trim();
          const bare = /^[A-Za-z_$][\w$]*$/.test(t);
          for (const n of new Set(idsAny(x))) if (n !== k) edge(n, k, bare && n === t); // a name that mentions another is over-counted as its alias
        }
    // `const [q] = [r]`, `const { a: q } = r`: each name bound by the pattern is over-counted as an alias of each name of the value (one line, bounded).
    if (runPaths.size > 0)
      for (const m of text.matchAll(/\b(?:const|let|var)\s*[\[{]([^\]}=;]{1,300})[\]}]\s*=(?![=>])([^;\n]{1,300})/g))
        for (const k of new Set(idsAny(m[1]!))) for (const n of new Set(idsAny(m[2]!))) if (n !== k) edge(n, k, false);
    let work = 100000 + 4 * text.length;
    // Each (root, suffix) pair is queued once, when its path is first added, and only that pair is carried to the aliases of its root. A path is charged by its length before it is built.
    const todo: [string, string][] = [...runPaths].map((rp) => { const root = rp.split(".")[0]!; return [root, rp.slice(root.length)]; });
    while (todo.length > 0) {
      const [root, suffix] = todo.pop()!;
      for (const { k: alias, bare } of aliasesOf.get(root) ?? []) {
        for (let from = 0; from >= 0; from = bare ? -1 : suffix.indexOf(".", from + 1)) {
          work -= 1 + alias.length + suffix.length - from;
          if (work < 0) return true;
          const tail = from === 0 ? suffix : suffix.slice(from);
          const path = alias + tail;
          if (runPaths.has(path)) continue;
          runPaths.add(path);
          todo.push([alias, tail]);
        }
      }
    }
  }
  // An export whose value is a run function, a holder of one, or the child_process module itself: an importer runs commands through a name this
  // file's scan of the importer never sees. The names are the ones computed above (`runs`, `runPaths`) and the names bound to the module.
  {
    const CPMOD = /^require\(\s*["'](?:node:)?child_process["']\s*\)$/;
    const heldNames = new Set<string>([...runs, ...RUN_FN.split("|")]);
    for (const rp of runPaths) heldNames.add(rp.split(".")[0]!); // a holder with a run function on a member, exported whole
    for (const [k, list] of inits) if (list.some((x) => CPMOD.test(x.trim()))) heldNames.add(k);
    for (const m of text.matchAll(/\bimport\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s*["'](?:node:)?child_process["']/g)) heldNames.add(m[1]!);
    // Import and export lists are read on the text with string, template and regular-expression literals blanked (the same length, so positions
    // line up with `text`): the word `export {` in a string opens nothing. A closing brace is the first one after the opener; none at all, or an
    // opener inside the previous list, is a misread and holds the file. The list itself and its `from "..."` are read from `text`, whatever the
    // distance or the blanks between.
    const code = /\b(?:export|import)\b/.test(text) && text.includes("{") ? blankLiterals(text) : text;
    const FROM_SPEC = /\s*from\s*(["'])([^"']*)\1/y;
    const lists = (re: RegExp): { m: RegExpMatchArray; list: string; from: string | undefined }[] | undefined => {
      const found: { m: RegExpMatchArray; list: string; from: string | undefined }[] = [];
      let close = -1;
      for (const m of code.matchAll(re)) {
        const end = (m.index ?? 0) + m[0].length;
        let list = "";
        let after = end;
        if (m[0].endsWith("{")) {
          if (end <= close) return undefined;
          close = code.indexOf("}", end);
          if (close < 0) return undefined;
          list = text.slice(end, close);
          after = close + 1;
        }
        FROM_SPEC.lastIndex = after;
        found.push({ m, list, from: FROM_SPEC.exec(text)?.[2] });
      }
      return found;
    };
    const asNames = (list: string): void => {
      for (const part of list.split(",")) {
        const mm = /^\s*[\w$]+(?:\s+as\s+([\w$]+))?\s*$/.exec(part);
        if (mm?.[1]) heldNames.add(mm[1]);
      }
    };
    const CP_SPEC = /^(?:node:)?child_process$/;
    const defaultNamed = lists(/\bimport\s+([A-Za-z_$][\w$]*)\s*,\s*(?:\*\s*as\s+([A-Za-z_$][\w$]*)|\{)/g);
    const named = lists(/\bimport\s*\{/g);
    const exported = lists(/\bexport\s*\{/g);
    if (!defaultNamed || !named || !exported) return true;
    for (const { m, list, from } of defaultNamed) {
      if (from === undefined || !CP_SPEC.test(from)) continue;
      heldNames.add(m[1]!);
      if (m[2]) heldNames.add(m[2]);
      asNames(list);
    }
    for (const { list, from } of named) if (from !== undefined && CP_SPEC.test(from)) asNames(list);
    // Run paths by root, and the lengths of the roots: a value names a run path when one occurs in it as text (blanks stripped), found by looking up each position's slice of
    // those lengths, not by a pass over every run path. Past the work counter the value is held.
    const KEY = 16;
    const byRootText = new Map<string, string[]>();
    for (const rp of runPaths) { const root = rp.split(".")[0]!; const key = root.slice(0, KEY); (byRootText.get(key) ?? byRootText.set(key, []).get(key)!).push(rp); }
    const keyLens = [...new Set([...byRootText.keys()].map((r) => r.length))];
    let nwork = 200000 + 20 * text.length;
    const names = (e: string): boolean => {
      if (/child_process/.test(e) || idsAny(e).some((n) => heldNames.has(n))) return true;
      if (runPaths.size === 0) return false;
      const flat = e.replace(/\s+/g, ""); // once per value
      for (let i = 0; i < flat.length; i++) {
        nwork -= 1 + keyLens.length;
        if (nwork < 0) return true;
        for (const len of keyLens) {
          const lst = byRootText.get(flat.slice(i, i + len));
          if (!lst) continue;
          // charged by what the comparison may read
          for (const rp of lst) if ((nwork -= 1 + rp.length) < 0 || flat.startsWith(rp, i)) return true;
        }
      }
      return false;
    };
    for (const { list, from } of exported) {
      if (from !== undefined && CP_SPEC.test(from)) return true;
      if (from !== undefined) continue; // a re-export from another module binds no name of this file
      for (const part of list.split(",")) if (heldNames.has(part.trim().split(/\s+as\s+/)[0]!.trim())) return true;
    }
    for (const m of text.matchAll(/\bexport\s*\*\s*(?:as\s+[\w$]+\s*)?from\s*["'](?:node:)?child_process["']/g)) if (m) return true;
    let readTo = 0; // the end of the last statement read: a match inside it was read with it
    for (const m of text.matchAll(/(?:\bexport\s+default\s+|\bexport\s+(?:const|let|var)\s+|(?<![\w$.])(?:module\s*\.\s*)?exports\s*(?:\.\s*[\w$]+|\[[^\]]{0,80}\])?\s*=(?!=)\s*)/g)) {
      const at = (m.index ?? 0) + m[0].length;
      if (at < readTo) continue;
      const v = memberValueText(text, at, valueReads, true);
      if (v === undefined || names(v)) return true;
      readTo = at + v.length;
    }
  }
  const loaders = new Set(loaderNames(text).filter((n) => /^[\w$]+$/.test(n)));
  // Whether src is made only of literals and the runtime values: a name counts when every value it is given does.
  let seen = new Map<string, boolean>();
  const prog: string[] = []; // names being read: a name that mentions itself (`bin = bin + ".exe"`) adds nothing
  const modIs = (base: string, spec: string): boolean => {
    const re = new RegExp(`^require\\(["'](?:node:)?${spec}["']\\)$`);
    const l = inits.get(base);
    return re.test(base) || (!!l && !other.has(base) && l.every((x) => re.test(x)));
  };
  const pfns = new Set(c.fns); // bare join, resolve, dirname, ... taken from the path module
  for (const m of text.matchAll(/\{([^{}]*)\}\s*(?:=\s*require\s*\(\s*|from\s*)['"](?:node:)?path(?:\/posix)?['"]/g)) {
    for (const part of m[1]!.split(",")) {
      const mm = /^\s*(join|resolve|dirname|basename|extname|relative)\s*(?:(?::|\bas\b)\s*([\w$]+))?\s*$/.exec(part);
      if (mm) pfns.add(mm[2] ?? mm[1]!);
    }
  }
  const ok = (src: string, d: number): boolean => {
    if (d > 8 || (spent += src.length + 1) > budget) return false;
    for (const raw of splitTop(src, "+")) {
      const p = raw.trim();
      if (/^(?:0x[\da-fA-F]+|\d+(?:\.\d+)?|(["'])(?:(?!\1)[^\\]|\\.)*\1)$/.test(p)) continue;
      const w = p.length < 160 ? p.replace(/\s+/g, "") : "";
      if (w && RUNTIME_PART.test(w)) continue;
      const sep = /^([\w$]+)\.(?:sep|delimiter)$/.exec(w);
      if (sep && c.mods.has(sep[1]!)) continue;
      if (/^[A-Za-z_$][\w$]*$/.test(p)) {
        if (prog[prog.length - 1] === p) continue;
        let r = seen.get(p);
        if (r === undefined) {
          const list = inits.get(p);
          if (seen.size >= 200 || poison || other.has(p) || (useNew && otherNew.has(p)) || !list) return false;
          if (useWr && (otherWr.has(p) || (arrayEscapes && list.some((x) => /^\(*\s*\[/.test(x))))) return false;
          seen.set(p, false);
          prog.push(p);
          r = list.every((x) => ok(x, d + 1));
          prog.pop();
          seen.set(p, r);
        }
        if (r) continue;
        return false;
      }
      if ((p[0] === "(" || p[0] === "[") && closeAt(p, 0) === p.length - 1) {
        const inner = p.slice(1, -1);
        if (p[0] === "(" ? ok(inner, d + 1) : splitTop(inner, ",").every((e) => ok(e.trim().replace(/^\.\.\./, ""), d + 1))) continue;
        return false;
      }
      if (p[0] === "`" && p.length > 1 && p.endsWith("`")) {
        let good = true;
        for (let i = 1; good && i < p.length - 1; i++) {
          if (p[i] === "\\") i++;
          else if (p[i] === "`") good = false;
          else if (p[i] === "$" && p[i + 1] === "{") {
            const j = closeAt(p, i + 1);
            good = j > 0 && ok(p.slice(i + 2, j), d + 1);
            i = j;
          }
        }
        if (good) continue;
        return false;
      }
      const call = matchCall(p);
      if (!call) return false;
      const fn = call.callee.replace(/\s+/g, "").replace(/\?\./g, ".").replace(/\.(?:posix|win32)(?=\.)/, "");
      const dot = fn.indexOf(".");
      const member = fn.slice(dot + 1);
      const path = fn === "require.resolve" || (dot > 0 && (c.mods.has(fn.slice(0, dot)) || modIs(fn.slice(0, dot), "path")) && /^(?:join|resolve|dirname|basename|extname|relative)$/.test(member)) || pfns.has(fn);
      const good = path ? splitTop(call.args, ",").every((a) => ok(a.trim(), d + 1)) : !call.args.trim() && (fn === "process.cwd" || (dot > 0 && (fn.startsWith("os.") || modIs(fn.slice(0, dot), "os")) && /^(?:platform|arch|homedir|tmpdir|type)$/.test(member)));
      if (good) continue;
      return false;
    }
    return true;
  };
  const list = (a: string): string[] => splitTop(a, ",").map((s) => s.trim());
  const elems = (x: string | undefined): string[] => (x === undefined ? [] : x.startsWith("[") && closeAt(x, 0) === x.length - 1 ? list(x.slice(1, -1)) : [x]);
  const cp = /child_|child["'`]|getBuiltinModule|createRequire|_process/.test(text);
  const STEP = /\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)|\s*(?:\?\.\s*)?\[\s*(['"`])([\w$]+)\2\s*\]/y;
  const CALL = /\s*(?:\?\.\s*)?\(/y;
  // A .require( call on the module, on require (require.main), on a name holding either, or on exports in a file that stores the loader there:
  // module.parent.require(x), require.main.require(x), module.exports.require(x), const a = module; a.require(x). Read like module.require.
  const holders = loaderHolders(text);
  let exportsHold: boolean | undefined;
  const memberLoad = (segs: string[]): boolean => {
    if (segs.length < 2 || segs[segs.length - 1] !== "require") return false;
    const root = segs[0]!;
    // Through exports (module.exports.require) it is the module's own export unless the file stores the loader in it.
    if (segs.includes("exports")) return (root === "exports" || root === "module" || holders.has(root)) && (exportsHold ??= loaderAssigned(text));
    return root === "module" || root === "require" || holders.has(root);
  };
  // The root name of the receiver before a ".require(" at text[dot]: walked back over members and index brackets, one step each, charged.
  // "?" when the walk is too long (past 64 members, a bracket over 200 characters, an unbalanced bracket): not told, read as a load.
  const receiverRoot = (dot: number): string | undefined => {
    let k = dot;
    for (let n = 0; n < 64; n++) {
      const w0 = k;
      while (k > 0 && text[k - 1]! <= " ") k--;
      spent += w0 - k + 1;
      if (text[k - 1] === "]") {
        let d = 0;
        let j = k - 1;
        for (; j >= 0 && k - j < 200; j--) {
          if (text[j] === "]") d++;
          else if (text[j] === "[" && --d === 0) break;
        }
        spent += k - j;
        if (j < 0 || d !== 0) return "?";
        k = j;
        // Optional chaining before the bracket (module.children?.[0].require).
        if (text[k - 1] === "." && text[k - 2] === "?") k -= 2;
        continue;
      }
      const end = k;
      while (k > 0 && /[\w$]/.test(text[k - 1]!)) k--;
      spent += end - k + 1;
      if (k === end) return undefined;
      let b = k;
      while (b > 0 && text[b - 1]! <= " ") b--;
      spent += k - b + 1;
      if (text[b - 1] === ".") {
        k = b - 1;
        if (text[k - 1] === "?") k--;
        continue;
      }
      return text.slice(k, end);
    }
    return "?";
  };
  // A load of a bare name that a parameter list, an arrow or a catch clause binds takes its value from the caller, so it is read through the calls of
  // that function in this file, one level: held when any call passes, at the parameter's position, a value a load of it would hold here (`function g(n)
  // { require(n) } g(<dynamic>)`, an arrow called the same way, a `throw <dynamic>` in the try of the catch). With no call in the file (an exported
  // helper, a callback something else calls) or only values a load would release, it is released as before. What the read cannot see holds (fail
  // closed): the function name used anywhere else in the raw text, a function with no name that is not a call argument, a constructor. The read is on
  // the text with literals blanked; its work is counted in `xs4`, never in `spent`, and past the budget the load is held.
  let xs4 = 0;
  let blank4: string | undefined;
  // Built once per file, never per name (a scan per binder or per loaded name over the whole text was quadratic): every name in the blanked text by
  // its start offsets, every name in the raw text (literals and comments included, Unicode names whole) by its start offsets, every parameter list by
  // the names it binds, and the object literals assigned to module.exports.
  let names4: Map<string, number[]> | undefined;
  let raw4: Map<string, number[]> | undefined;
  type Binder4 = { k: number; close: number; i: number; rest: boolean; dflt: string | undefined; method: boolean };
  let binders4: Map<string, Binder4[]> | undefined;
  let expObj4: [number, number][] | undefined;
  let leak4: boolean | undefined;
  let obj4: boolean | undefined;
  const paramMemo = new Map<string, boolean>();
  const KW = /^(?:if|for|while|switch|catch|with|function|return|typeof|await|yield|new|delete|void|in|of|do|else|case)$/;
  // Names as JavaScript reads them (Unicode letters included), in every index and binder-name read here, so `éa` is never read as `a`.
  const NB4 = String.raw`(?<![\p{ID_Continue}$\u200c\u200d])`;
  const NAME4 = new RegExp(`${NB4}${NAME}`, "gu");
  const FN4 = new RegExp(String.raw`${NB4}function\s*\*?\s*(${NAME})?\s*$`, "u");
  const MM4 = new RegExp(String.raw`${NB4}(${NAME})\s*$`, "u");
  const ST4 = new RegExp(String.raw`${NB4}(${NAME})\s*(:|=(?![=>]))\s*$`, "u");
  const PM4 = new RegExp(String.raw`^(\.\.\.)?\s*(${NAME})\s*(?:=([\s\S]*))?$`, "u");
  const EXP4 = new RegExp(String.raw`${NB4}(?<![.])((?:module\s*\.\s*)?exports)(?:\s*\.\s*(${NAME}))?\s*=\s*$`, "u");
  const KEY4 = new RegExp(String.raw`[{,]\s*(?:(${NAME})\s*:\s*)?$`, "u");
  const heldArg = (x: string | undefined): boolean => {
    if (x === undefined) return false;
    if (/^[A-Za-z_$][\w$]*$/.test(x) && !lostPattern && !inits.has(x) && !bound.has(x)) return paramHeld(x); // a wrapper forwarding its own parameter: read through the calls of the wrapper
    const s0 = spent;
    const r = !ok(x, 0);
    xs4 += spent - s0;
    spent = s0;
    return r;
  };
  let paramDepth = 0;
  const paramHeld = (n: string): boolean => {
    const memo = paramMemo.get(n);
    if (memo !== undefined) return memo;
    if (paramDepth >= 64) return true; // a chain of wrappers this deep is held, not read to its end
    paramMemo.set(n, false);
    paramDepth++;
    const r = paramRead(n);
    paramDepth--;
    paramMemo.set(n, r);
    return r;
  };
  const paramRead = (n: string): boolean => {
    if (blank4 === undefined) {
      xs4 += text.length;
      blank4 = blankLiterals(text);
    }
    const B = blank4;
    const over = (): boolean => xs4 > budget;
    const openBack = (close: number): number => {
      let d = 0;
      for (let k = close; k >= 0 && close - k < 2000; k--) {
        xs4++;
        const ch = B[k]!;
        if (ch === ")" || ch === "]" || ch === "}") d++;
        else if ((ch === "(" || ch === "[" || ch === "{") && --d === 0) return k;
      }
      return -1;
    };
    const skipBack = (i: number): number => {
      while (i > 0 && B[i - 1]! <= " ") i--;
      return i;
    };
    // The value passed at position `pos` (a rest parameter: that one and every later one) of each call of a binder; `dflt` is its default.
    const callHeld = (open: number, pos: number, rest: boolean, dflt: string | undefined, shift: number, spread: boolean): boolean => {
      const close = closeAt(B, open);
      if (close < 0) return true;
      xs4 += close - open;
      let a = list(text.slice(open + 1, close)).filter((x, i, all) => x !== "" || i < all.length - 1);
      if (spread) {
        if (!/^\[/.test(a[1] ?? "")) return heldArg(a[1]);
        a = elems(a[1]);
      }
      else a = a.slice(shift);
      for (let i = 0; i <= pos && i < a.length; i++) if (a[i]!.startsWith("...")) return true;
      if (rest) return a.slice(pos).some((x) => heldArg(x));
      return pos < a.length ? heldArg(a[pos]) : heldArg(dflt);
    };
    const index = (src: string, re: RegExp): Map<string, number[]> => {
      xs4 += src.length;
      const out = new Map<string, number[]>();
      for (const t of src.matchAll(re)) {
        const at = out.get(t[0]);
        if (at) at.push(t.index ?? 0);
        else out.set(t[0], [t.index ?? 0]);
      }
      return out;
    };
    const N4 = (names4 ??= index(B, NAME4));
    // Every call of a function named `name` in the file, a member call `o.name(...)` and `name.call(...)` / `name.apply(...)` included; a definition
    // (`name(...) {`) is not a call. The offset of each call read goes into `seen`.
    const callsOf = (name: string, pos: number, rest: boolean, dflt: string | undefined, seen: Set<number>): boolean => {
      const tail = /\s*(?:\?\.\s*)?(?:\.\s*(call|apply)\s*)?\(/y;
      for (const at of N4.get(name) ?? []) {
        tail.lastIndex = at + name.length;
        const m = tail.exec(B);
        if (!m) continue;
        if ((xs4 += name.length + m[0].length + 20) > budget) return true;
        const open = tail.lastIndex - 1;
        if (/\bfunction\s*\*?\s*$/.test(B.slice(Math.max(0, at - 12), at))) continue;
        const close = closeAt(B, open);
        if (close >= 0 && !m[1] && /^\s*(?:\{|=>)/.test(B.slice(close + 1, close + 4))) continue;
        seen.add(at);
        if (callHeld(open, pos, rest, dflt, m[1] ? 1 : 0, m[1] === "apply")) return true;
      }
      return false;
    };
    // A name the calls above cannot account for: any place in the raw text (a template substitution or a comment the blanking hid, `(0, g)(x)`,
    // `g.bind(...)`, `g.call?.(...)`, a setter assigned) other than its definition, a call read, or an export (`exports.g = g`, `module.exports = g`,
    // a value in a module.exports object). A plain variable's name after a dot, or as an object key, is another name.
    // An export target used again in the file: `module.exports` itself (undefined) or its property `key`, read anywhere but as an assignment target
    // or a plain property read (`exports.h(x)`, `module.exports(x)`, `module.exports.h.call(...)`, `const f = exports.h`). A call through the export
    // is a call of the function that is not read here: held. `exports = g` (null) exports nothing.
    const exportUsed = (key: string | undefined | null): boolean => {
      if (key === null) return false;
      const at = key === undefined ? (N4.get("module") ?? []) : (N4.get(key) ?? []);
      const head = key === undefined ? /(?<![\w$.])module\s*\.\s*exports$/ : /(?<![\w$.])(?:module\s*\.\s*)?exports\s*\.\s*$/;
      for (const a of at) {
        if ((xs4 += 40) > budget) return true;
        let end = a + (key ?? "module").length;
        if (key === undefined) {
          const m = /^\s*\.\s*exports(?![\w$])/.exec(B.slice(end, end + 40));
          if (!m) continue;
          end += m[0].length;
        } else if (!head.test(B.slice(Math.max(0, a - 40), a))) continue;
        if (key === undefined && /[\w$.]/.test(B[a - 1] ?? "")) continue;
        const rest = B.slice(end, end + 40);
        if (/^\s*=(?![=>])/.test(rest)) continue;
        const p = /^\s*(?:\?\.|\.)\s*([\w$]+)/.exec(rest);
        if (p && !/^(?:call|apply|bind)$/.test(p[1]!)) continue;
        return true;
      }
      return false;
    };
    // The export object reached another way than `X = \u2026`, `X.name = \u2026` or an uncalled `X.name` read, where X is a bare `exports`, `module.exports` or a
    // module-top `this` (outside every function and class body): an alias, destructuring, a computed key, a call, the object passed as a value. A
    // call through the export cannot then be ruled out: held. Read once per file.
    const exportLeak = (): boolean => {
      if (leak4 !== undefined) return leak4;
      xs4 += B.length;
      const top: number[] = [];
      const body: boolean[] = []; // per open brace: a function or class body
      const parens: number[] = [];
      let fnDepth = 0;
      let lastClose = -1;
      let lastOpen = -1;
      let prev = -1;
      for (let i = 0; i < B.length; i++) {
        const c = B[i]!;
        if (c <= " ") continue;
        if (c === "(") parens.push(i);
        else if (c === ")") {
          lastClose = i;
          lastOpen = parens.pop() ?? -1;
        } else if (c === "{") {
          let fn = false;
          if (prev > 0 && B[prev] === ">" && B[prev - 1] === "=") fn = true;
          else if (prev === lastClose && lastOpen >= 0) fn = !/(?<![\w$])(?:if|for|while|switch|catch|with)\s*$/.test(B.slice(Math.max(0, lastOpen - 12), lastOpen));
          else fn = /(?<![\w$.])class(?![\w$])(?!\s*:)[^{};]*$/.test(B.slice(Math.max(0, i - 200), i));
          body.push(fn);
          if (fn) fnDepth++;
        } else if (c === "}") {
          if (body.pop()) fnDepth--;
        } else if (c === "t" && fnDepth === 0 && B.startsWith("this", i) && !/[\p{ID_Continue}$]/u.test(B[i - 1] ?? "") && !/[\p{ID_Continue}$]/u.test(B[i + 4] ?? "")) top.push(i);
        prev = i;
      }
      const occ: [number, number][] = [];
      for (const a of N4.get("exports") ?? []) if (B[skipBack(a) - 1] !== ".") occ.push([a, a + 7]);
      for (const a of N4.get("module") ?? []) {
        if (B[skipBack(a) - 1] === ".") continue;
        const m = /^\s*\.\s*exports(?![\p{ID_Continue}$])/u.exec(B.slice(a + 6, a + 46));
        if (m) occ.push([a, a + 6 + m[0].length]);
      }
      for (const a of top) occ.push([a, a + 4]);
      leak4 = false;
      for (const [a, end] of occ) {
        if ((xs4 += 40) > budget) return (leak4 = true);
        // The TypeScript and Babel CommonJS marker, read on the raw text: Object.defineProperty(exports, "__esModule", { value: true }).
        if (end === a + 7 && globalObject() && /(?<![\w$.])Object\s*\.\s*defineProperty\s*\(\s*$/.test(text.slice(Math.max(0, a - 40), a)) && /^\s*,\s*(["'])__esModule\1\s*,\s*\{\s*value\s*:\s*true\s*,?\s*\}\s*\)/.test(text.slice(end, end + 60))) continue;
        const p = B[skipBack(a) - 1];
        const rest = B.slice(end, end + 80);
        if (/^\s*:/.test(rest) && (p === "{" || p === ",")) continue;
        if (/^\s*=(?![=>])/.test(rest)) continue;
        const m = /^\s*\.\s*[\p{ID_Start}_$][\p{ID_Continue}$\u200C\u200D]*/u.exec(rest);
        if (!m) return (leak4 = true);
        const after = rest.slice(m[0].length);
        if (/^\s*=(?![=>])/.test(after)) continue;
        if (/^\s*(?:\?\.\s*)?[(`]/.test(after) || /^\s*(?:\?\.|\.)\s*(?:call|apply|bind)(?![\w$])/.test(after)) return (leak4 = true);
      }
      return leak4;
    };
    // The global Object, untouched, for the __esModule marker above: on the blanked text every `Object` is a member read `Object.x` with no dot before it
    // (a declaration, parameter, destructuring, assignment, computed key or argument use of Object fails), no `defineProperty` is assigned (`=`, `+=`,
    // `??=`, ...), and the file has no `with (` block. Read once per file.
    const globalObject = (): boolean => {
      if (obj4 !== undefined) return obj4;
      xs4 += B.length;
      if (/(?<![\w$.])with\s*\(/.test(B) || /(?<![\p{ID_Continue}$\u200c\u200d])defineProperty\s*(?:\*\*|<<|>>>?|&&|\|\||\?\?|[-+*/%&|^])?=(?![=>])/u.test(B)) return (obj4 = false);
      for (const a of N4.get("Object") ?? []) if (B[skipBack(a) - 1] === "." || !/^\s*\.\s*[\p{ID_Start}_$]/u.test(B.slice(a + 6, a + 46))) return (obj4 = false);
      return (obj4 = true);
    };
    // An export key the raw text has more often than the blanked text (in a string, so a computed key such as exports["h"], or a comment): held.
    const keyMismatch = (key: string | undefined): boolean => key !== undefined && (raw4?.get(key)?.length ?? 0) !== (N4.get(key)?.length ?? 0);
    const strayUse = (name: string, prop: boolean, seen: Set<number>): boolean => {
      raw4 ??= index(text, NAME4);
      if (expObj4 === undefined) {
        xs4 += B.length;
        expObj4 = [];
        for (const m of B.matchAll(/(?<![\w$.])module\s*\.\s*exports\s*=\s*\{/g)) {
          const o = (m.index ?? 0) + m[0].length - 1;
          const c = closeAt(B, o);
          if (c > o) expObj4.push([o, c]);
        }
      }
      for (const at of raw4.get(name) ?? []) {
        if ((xs4 += 20) > budget) return true;
        if (seen.has(at)) continue;
        const pre = text.slice(Math.max(0, at - 60), at);
        const post = text.slice(at + name.length, at + name.length + 8);
        if (!prop && /(?<!\.)\.\s*$/.test(pre) && !/\.\.\.\s*$/.test(pre)) continue;
        if (!prop && /[{,]\s*$/.test(pre) && /^\s*:/.test(post)) continue;
        const ex = EXP4.exec(pre);
        if (ex && /^\s*(?:[;,)}\n]|$)/.test(post)) {
          const k = ex[1]!.startsWith("module") && !ex[2] ? undefined : ex[2] ?? null;
          if (k !== null && (exportUsed(k) || exportLeak() || keyMismatch(k))) return true;
          if (k !== null) late.exp = true;
          continue;
        }
        const key = expObj4.some(([o, c]) => at > o && at < c) && /^\s*[,}]/.test(post) ? KEY4.exec(pre) : null;
        if (key) {
          const k = key[1] ?? name;
          if (exportUsed(k) || exportLeak() || keyMismatch(k)) return true;
          late.exp = true;
          continue;
        }
        return true;
      }
      return false;
    };
    // The function a binder whose list starts at `start` belongs to: the name it is declared or stored under, or an immediate call around it.
    const binderHeld = (start: number, end: number, pos: number, rest: boolean, dflt: string | undefined, method: boolean): boolean => {
      let s = skipBack(start);
      const asy = /(?<![\w$])async\s*$/.exec(B.slice(Math.max(0, s - 8), s));
      if (asy) s = skipBack(s - asy[0].length);
      const t = B.slice(Math.max(0, s - 200), s);
      const t0 = s - t.length;
      // Each name with the offset of its definition and whether it is a property name (a method, `o.g = function`, `g: function`).
      const names: { name: string; at: number; prop: boolean }[] = [];
      let exprStart = s;
      const fn = FN4.exec(t);
      if (fn) {
        if (fn[1]) names.push({ name: fn[1], at: t0 + fn.index + fn[0].indexOf(fn[1], 8), prop: false });
        exprStart = skipBack(s - fn[0].length);
      } else if (method) {
        const mm = MM4.exec(t);
        // A constructor's calls are `new C(...)` and `super(...)`, which are not read: held.
        if (mm?.[1] === "constructor") return true;
        if (mm && !KW.test(mm[1]!)) names.push({ name: mm[1]!, at: t0 + mm.index, prop: true });
        if (!names.length) return true;
        return names.some((x) => { const seen = new Set([x.at]); return callsOf(x.name, pos, rest, dflt, seen) || strayUse(x.name, true, seen); });
      }
      const before = B.slice(Math.max(0, exprStart - 200), exprStart);
      const st = ST4.exec(before);
      if (st && !KW.test(st[1]!)) {
        const at = exprStart - before.length + st.index;
        names.push({ name: st[1]!, at, prop: st[2] === ":" || /\.\s*$/.test(B.slice(Math.max(0, at - 20), at)) });
      }
      if (names.some((x) => { const seen = new Set([x.at]); return callsOf(x.name, pos, rest, dflt, seen) || strayUse(x.name, x.prop, seen); })) return true;
      // A named function expression stored under no name this read takes (`exports.h = 1 ? function g(n) {} : 0`, `exports.h = ((function g(n) {}))`) is read as
      // the unnamed form is (an immediate call, a callback argument, else held). A declaration starts a statement: after ; { } or a newline, or export / default.
      let exprNamed = false;
      if (fn?.[1] && names.length === 1) {
        let fpos = s - fn[0].length;
        let k = skipBack(fpos);
        let nl = /[\n\r\u2028\u2029]/.test(B.slice(k, fpos));
        if (/(?<![\w$.])async$/.test(B.slice(Math.max(0, k - 6), k))) {
          fpos = k - 5;
          k = skipBack(fpos);
          nl ||= /[\n\r\u2028\u2029]/.test(B.slice(k, fpos));
        }
        const prev = B[k - 1] ?? ";";
        // A newline starts a statement only after a token that can end one; a `:` does when no `?` of a conditional is open (`case 1:`, a label).
        const label = prev === ":" && /(?:^|[;{}\n:])\s*(?:case\b[^:?]*|default|[A-Za-z_$][\w$]*)\s*:$/.test(B.slice(Math.max(0, k - 200), k));
        // i++ ends a statement; so does a string, template or regex literal (blanked in B, so `prev` is the operator before it): `const p = a + 'x'\nfunction g`.
        const post = ((prev === "+" || prev === "-") && B[k - 2] === prev) || /["'`\/]$/.test(text.slice(k, fpos).trimEnd());
        exprNamed = !(k <= 0 || /[;{}]/.test(prev) || label || (nl && (post || !/[([,=?|&+\-*\/%<>!^~.:]/.test(prev))) || /(?<![\w$.])(?:export|default)$/.test(B.slice(Math.max(0, k - 10), k)));
      }
      if (names.length && !exprNamed) return false;
      // An immediate call: `(function (n) {...})(x)`, `(n => require(n))(x)`; the paren around it is no call's own paren.
      const p = skipBack(exprStart) - 1;
      if (B[p] === "(" && !/[\w$)\]]/.test(B[skipBack(p) - 1] ?? "")) {
        const c2 = closeAt(B, p);
        if (c2 >= 0) {
          const q = c2 + 1 + (/^\s*/.exec(B.slice(c2 + 1, c2 + 41))?.[0].length ?? 0);
          return B[q] === "(" ? callHeld(q, pos, rest, dflt, 0, false) : true;
        }
      }
      // A function with no name is released only as an argument of a call (a callback something else calls); anywhere else (`0 || function`, a
      // name the reader does not take, such as a non-ASCII one) it is held.
      let o = p;
      if (B[p] === ",") {
        let d = 0;
        o = -1;
        for (let k = p - 1; k >= 0 && p - k < 2000; k--) {
          xs4++;
          const ch = B[k]!;
          if (ch === ")" || ch === "]" || ch === "}") d++;
          else if (ch === "(" || ch === "[" || ch === "{") {
            if (d === 0) { o = k; break; }
            d--;
          }
        }
      }
      void end;
      if (!(o >= 0 && B[o] === "(" && /[\w$)\]]/.test(B[skipBack(o) - 1] ?? ""))) return true;
      return iterHeld(o, pos);
    };
    // A callback given to an array or promise method reads the values of the receiver: `[x].forEach((n) => require(n))` loads x. Held when the receiver is an array literal,
    // `Promise.resolve(x)`, `new Set(x)` or `Array.from(x)` whose element or argument is a value a load would hold; the callback is the first argument, and a reduce callback reads its element at the second place.
    // A value that names a parameter is read through that parameter's own calls, and its other words are read as they are with the parameter taken for a literal: `function f(p) { Promise.resolve(`${p}`).then((s) => require(s)) } f("x")`
    // is released, f(<dynamic>) holds, and `[p + <dynamic>]` holds whatever f is called with. A name bound by a value here (an init, a binding) is read by that value, as the load of a bare name reads it, and a word inside a quoted string is no name.
    const iterVal = (x: string): boolean => {
      const named = new Set<string>();
      const masked = x.replace(/(["'])(?:\\.|(?!\1)[^\\])*\1|(?<![\w$.])[A-Za-z_$][\w$]*/g, (m) => {
        if (!(params.has(m) || otherNew.has(m)) || inits.has(m) || bound.has(m)) return m;
        named.add(m);
        return '""';
      });
      return [...named].some((q) => paramHeld(q)) || heldArg(masked);
    };
    const iterHeld = (open: number, pos: number): boolean => {
      const m = /\.\s*(forEach|map|filter|some|every|find|flatMap|reduce|then)\s*$/.exec(B.slice(skipBack(open) > 30 ? skipBack(open) - 30 : 0, skipBack(open)));
      if (!m) return false;
      if (pos !== (m[1]!.startsWith("reduce") ? 1 : 0)) return false;
      const dot = skipBack(open) - m[0].length;
      const e = skipBack(dot);
      if (B[e - 1] === "]") {
        const k = openBack(e - 1);
        return k >= 0 && elems(text.slice(k, e)).some((x) => iterVal(x.trim()));
      }
      if (B[e - 1] === ")") {
        const k = openBack(e - 1);
        if (k < 0 || !/(?<![\w$.])(?:Promise\s*\.\s*resolve|new\s+Set|Array\s*\.\s*from)\s*$/.test(B.slice(k > 30 ? k - 30 : 0, k))) return false;
        const a = list(text.slice(k + 1, e - 1))[0] ?? "";
        return iterVal(a.trim());
      }
      return false;
    };
    // Parameter lists: the (...) before an arrow or a body, by the names they bind.
    if (binders4 === undefined) {
      xs4 += B.length;
      const table = new Map<string, Binder4[]>();
      for (const m of B.matchAll(/\)\s*(=>|\{)/g)) {
        if (over()) return true;
        const close = m.index ?? 0;
        const k = openBack(close);
        if (k < 0) continue;
        if (/(?<![\w$])(?:if|while|for|switch|with|catch)\s*$/.test(B.slice(Math.max(0, k - 12), k))) continue;
        const ps = list(text.slice(k + 1, close));
        for (let i = 0; i < ps.length; i++) {
          const pm = PM4.exec(ps[i]!);
          if (!pm) continue;
          const b = { k, close, i, rest: !!pm[1], dflt: pm[3]?.trim(), method: m[1] === "{" };
          const at = table.get(pm[2]!);
          if (at) at.push(b);
          else table.set(pm[2]!, [b]);
        }
      }
      binders4 = table;
    }
    for (const b of binders4.get(n) ?? []) {
      if (over()) return true;
      if (binderHeld(b.k, b.close, b.i, b.rest, b.dflt, b.method)) return true;
    }
    const uses = N4.get(n) ?? [];
    // A single-name arrow: `n => ...`.
    const arrow = /\s*=>/y;
    for (const at of uses) {
      if (over()) return true;
      arrow.lastIndex = at + n.length;
      if (B[at - 1] === "." || !arrow.test(B)) continue;
      if (binderHeld(at, at + n.length, 0, false, undefined, false)) return true;
    }
    // A catch binding: every `throw` in the try block before it.
    const shut = /\s*\)/y;
    for (const at of uses) {
      if (over()) return true;
      shut.lastIndex = at + n.length;
      const cm = /\bcatch\s*\(\s*$/.exec(B.slice(Math.max(0, at - 40), at));
      if (!cm || !shut.test(B)) continue;
      const c0 = skipBack(at - cm[0].length) - 1;
      if (B[c0] !== "}") continue;
      const o = openBack(c0);
      if (o < 0 || !/(?<![\w$])try\s*$/.test(B.slice(Math.max(0, o - 8), o))) continue;
      for (const th of B.slice(o, c0).matchAll(/(?<![\w$.])throw(?![\w$])\s*/g)) {
        let i = o + (th.index ?? 0) + th[0].length;
        const s = i;
        let d = 0;
        for (; i < c0; i++) {
          xs4++;
          const ch = B[i]!;
          if (ch === "(" || ch === "[" || ch === "{") d++;
          else if (ch === ")" || ch === "]" || ch === "}") {
            if (d === 0) break;
            d--;
          } else if (d === 0 && (ch === ";" || ch === "\n")) break;
        }
        if (heldArg(text.slice(s, i).trim())) return true;
      }
    }
    return over();
  };
  const notFn = new Map<string, boolean>(); // per callee name: bound to a parameter or to something that is not a function
  // One call: a load, a run, or (in a file that names child_process) a callee the scan cannot resolve. Returns true to widen.
  const visitCore = (segs: string[], dotted: boolean, paren: number): boolean => {
    const norm = segs.join(".");
    const last = segs[segs.length - 1]!;
    const viaCall = segs.length > 1 && /^(?:call|apply|bind)$/.test(last);
    const name = viaCall ? segs[segs.length - 2]! : last;
    const load = !dotted && (LOAD_CALLS.has(norm) || (viaCall && last !== "bind" && LOAD_CALLS.has(segs.slice(0, -1).join("."))) || memberLoad(segs) || (loaders.has(segs[0]!) && (segs.length === 1 || (segs.length === 2 && last === "resolve"))));
    const reflect = !dotted && norm === "Reflect.apply";
    const run = RUN_NAME.test(name) || (!dotted && runs.has(name) && segs.length === (viaCall ? 2 : 1)) || (!dotted && runPaths.has((viaCall ? segs.slice(0, -1) : segs).join("."))) || reflect;
    if (!load && !run) {
      if (!cp || dotted || segs.length > 1 || loaders.has(norm) || pfns.has(norm) || c.mods.has(norm)) return false;
      let bad = notFn.get(norm);
      if (bad === undefined) notFn.set(norm, (bad = params.has(norm) || otherNew.has(norm) || (inits.get(norm) ?? []).some((x) => !/^(?:async\b\s*)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)/.test(x))));
      return bad;
    }
    const close = closeAt(text, paren);
    if (close < 0) return true;
    const args = text.slice(paren + 1, close);
    spent += args.length + 1;
    let a = list(args);
    // A load of one bare name that has no value here (require(x)) is left to the existing handling. A name some parameter list binds is not: `params` has
    // no scope, so `var n = <dynamic>; function g(n, q = 1) {} require(n)` read the load outside g as g's parameter and released it. A name with a
    // value here is read as a value (a parameter of the same name is also in `other`, so ok() does not take it as a constant).
    if (load && viaCall) a = last === "apply" ? elems(a[1]).map((x) => x.trim()) : a.slice(1);
    if (load && /^[A-Za-z_$][\w$]*$/.test(a[0] ?? "") && !lostPattern && !inits.has(a[0]!) && !bound.has(a[0]!)) return (params.has(a[0]!) || otherNew.has(a[0]!)) && paramHeld(a[0]!);
    if (load) return !ok(a[0] ?? "", 0);
    let fn = name;
    if (reflect) {
      fn = /([\w$]+)["'`\]\s]*$/.exec((a[0] ?? "").slice(-80))?.[1] ?? "";
      if (!RUN_NAME.test(fn) && !runs.has(fn)) return false;
      a = elems(a[2]).map((s) => s.trim());
    } else if (viaCall) a = last === "apply" ? elems(a[1]).map((s) => s.trim()) : a.slice(1);
    const need = [a[0] ?? ""];
    const v = a[1];
    // The argument array of spawn, execFile and fork (held by a name too); exec has only the command.
    if ((!/^exec(?:Sync)?$/.test(fn) || runs.has(fn)) && v !== undefined && !v.startsWith("{") && !/=>|^(?:async\s+)?function\b/.test(v)) need.push(v);
    return need.some((x) => !ok(x.replace(/^\.\.\./, ""), 0));
  };
  // A call read inside the arguments of a run call (main steps over them) reads names on a copy of `seen`: ok() caches a name by name alone, not by
  // depth, so a name first read here at one depth would answer a later read after the run call at a deeper depth, where main reads it first.
  const runOpen = new Set<number>();
  let xs = 0;
  // What is read inside the arguments of a run call is read only by this scan (main steps over it). Its work is counted apart (`xs`), never in
  // `spent`: the budget stops of main stay where they were. What it finds, or the budget it passes, widens late (`widenNew`): an early return would
  // skip the scans after it that main reaches, and a file those scans fault on would be released.
  const visitRead = (segs: string[], dotted: boolean, paren: number): boolean => {
    if (!runOpen.size) return visitCore(segs, dotted, paren);
    if (widenNew) return false;
    if (spent + xs > budget) {
      widenNew = true;
      return false;
    }
    const s0 = spent;
    const saved = seen;
    seen = new Map(saved);
    try {
      if (visitCore(segs, dotted, paren)) widenNew = true;
    } finally {
      seen = saved;
      xs += spent - s0;
      spent = s0;
    }
    // The work of main and the work inside the run calls together past the budget: the release before this one widened there.
    if (spent + xs > budget) widenNew = true;
    return false;
  };
  const visitStr = (segs: string[], dotted: boolean, paren: number): boolean => {
    if (visitRead(segs, dotted, paren)) return true;
    if (!otherNew.size || widenStr || xs2 > budget) return false;
    // The second read, with the names of `otherNew` bound, on its own memo: its steps are counted in `xs2` (never in `spent` or `xs`), and it sets
    // `widenStr`, not `widenNew`, so the arguments of the run calls after it are read as without it.
    const s0 = spent;
    const saved = seen;
    seen = seenNew ??= new Map(); // one memo for every second read: a name is read once, not once per call
    useNew = true;
    try {
      if (visitCore(segs, dotted, paren)) widenStr = true;
    } finally {
      useNew = false;
      seen = saved;
      xs2 += spent - s0;
      spent = s0;
    }
    return false;
  };
  const visit = (segs: string[], dotted: boolean, paren: number): boolean => {
    if (visitStr(segs, dotted, paren)) return true;
    if (!(otherWr.size || arrayEscapes) || widenWr || xs3 > budget) return false;
    // The read of the names written to in place (and, when `arrayEscapes`, of every array literal), apart from the second read above: on a memo and a counter
    // of its own (`xs3`), so neither read starves the other and the steps of the second read above are all taken. It sets `widenWr`, applied at the exit.
    const w0 = spent;
    const wsaved = seen;
    seen = new Map();
    useWr = true;
    try {
      if (visitCore(segs, dotted, paren)) widenWr = true;
    } finally {
      useWr = false;
      seen = wsaved;
      xs3 += spent - w0;
      spent = w0;
    }
    return false;
  };
  const TOK = /["'`{}()[\]/]|(?<![\w$])[A-Za-z_$][\w$]*/g;
  const stack: number[] = [];
  const opens: number[] = []; // the ( and [ not yet closed
  let depth = 0;
  let pos = 0;
  const tpl = (i: number): number => {
    for (; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === "\\") i++;
      else if (ch === "`") return i + 1;
      else if (ch === "$" && text[i + 1] === "{") return stack.push(depth++), i + 2;
    }
    return i;
  };
  for (let m = TOK.exec(text); m; TOK.lastIndex = pos, m = TOK.exec(text)) {
    jsStep();
    if (spent > budget) return true;
    const t = m[0];
    const at = m.index;
    pos = TOK.lastIndex;
    if (t === "/" && !slashOpensRegex(text, at)) continue;
    if (t === '"' || t === "'" || t === "/") pos = litEnd(text, at) + 1;
    else if (t === "`") pos = tpl(pos);
    else if (t === "{") depth++;
    else if (t === "}") {
      depth--;
      if (stack.length && stack[stack.length - 1] === depth) (stack.pop(), (pos = tpl(pos)));
    } else if (t === "(" || t === "[") opens.push(at);
    else if (t === "]" || t === ")") {
      const k = opens.pop() ?? -1;
      // A bracket read inside the arguments of a run call, or the one that closes it: main stepped over both.
      const inRun = runOpen.delete(k) || runOpen.size > 0;
      CALL.lastIndex = pos;
      if (!cp || !CALL.test(text)) continue;
      const inner = text.slice(k + 1, Math.min(at, k + 201));
      const word = t === "]" ? /^\s*(['"`])([\w$]+)\1\s*$/.exec(inner) : null;
      // A computed member, a curried call or a parenthesized callee that is no function (`(a || run)(x)`): it cannot be resolved.
      if (k < 0 || (t === "]" ? !word : !/^\s*(?:async\b|function\b|\([^)]*\)\s*=>|[\w$]+\s*=>)/.test(inner))) {
        if (!inRun) return true;
        widenNew = true;
        continue;
      }
      if (word && visit([word[2]!], true, CALL.lastIndex - 1)) return true;
    } else {
      const segs = [t];
      let end = pos;
      for (; segs.length < 12; end = STEP.lastIndex) {
        STEP.lastIndex = end;
        const st = STEP.exec(text);
        if (!st) break;
        segs.push((st[1] ?? st[3])!);
      }
      pos = end;
      CALL.lastIndex = end;
      if (!CALL.test(text)) continue;
      let q = at - 1;
      while (q >= 0 && text[q]! <= " ") q--;
      const paren = CALL.lastIndex - 1;
      // x.require( on a receiver rooted at the module or a holder of it (module.children[0].require(x)): a load like module.require.
      if (text[q] === "." && segs[segs.length - 1] === "require") {
        // Inside the arguments of a run call this walk is work main does not do: it is counted in `xs`, not in `spent`.
        const r0 = spent;
        const root = receiverRoot(text[q - 1] === "?" ? q - 1 : q);
        if (runOpen.size) (xs += spent - r0), (spent = r0);
        if (root !== undefined && (root === "?" || memberLoad([root, ...segs]))) {
          if (visit(["module", "require"], false, paren)) return true;
          pos = paren + 1;
          opens.push(paren);
          continue;
        }
      }
      if (visit(segs, text[q] === ".", paren)) return true;
      pos = paren + 1;
      if (LOAD_CALLS.has(segs.join(".")) || RUN_NAME.test(segs[segs.length - 1]!)) {
        // visit read the arguments of a load or a run. The arguments of a run call are read inside as well (a callback, an option value, a
        // wrapped call). Where closeAt and this read can disagree about where the arguments end, the old step jumps over the whole list: a
        // template in them (closeAt ends a template at its next backtick), a slash outside a string, or brackets that are not typed-balanced (keepsOldStep).
        const close = closeAt(text, paren);
        // Once the file widens late the arguments are stepped over, as before: no run call is walked again, so the walks stay bounded.
        if (LOAD_CALLS.has(segs.join(".")) || widenNew || keepsOldStep(text, paren, close)) pos = Math.max(pos, close + 1);
        else (opens.push(paren), runOpen.add(paren));
      } else opens.push(paren);
    }
  }
  // The work of main and the work inside run calls, taken together, past the budget: checked at the exit too, where either kind may have grown
  // after the last read inside a run call.
  late.all = widenNew || widenStr || spent + xs > budget;
  // What only the read of the written names finds, or the budget it passes (the index scan stopped, or the read was not run): applied after the literals are read.
  late.wr = widenWr || ((otherWr.size > 0 || arrayEscapes || idxStopped) && xs3 > budget);
  return spent > budget;
}

function unclassifiedUnsafe(text: string): boolean {
  const rest = stripClassifiedCalls(text);
  if (/\bWorker\b/.test(rest)) return true;
  if (/\bvm\s*\./.test(rest)) return true;
  return dynamicProcessRunner(rest);
}

type NonJsLang = "py" | "rb" | "sh" | "pl";
type NonJsEffect = { kind: "static" } | { kind: "every" } | { kind: "dirs"; dirs: string[]; lits: string[] };

// A literal directory before a computed tail. `sh docs/` yields docs, not the command word.
function pathDir(lead: string): string | null {
  const tok = lead.trim().split(/\s+/).pop() ?? "";
  const cut = tok.lastIndexOf("/");
  if (cut < 0) return null;
  const dir = tok.slice(0, cut).replace(/^\.\//, "");
  if (!dir || badPath(dir)) return null;
  return dir;
}

function shellWords(src: string): { text: string; single: boolean }[] {
  const out: { text: string; single: boolean }[] = [];
  let i = 0;
  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i]!)) i++;
    if (i >= src.length) break;
    const q = src[i]!;
    if (q === "'" || q === '"') {
      const end = src.indexOf(q, i + 1);
      out.push({ text: src.slice(i + 1, end === -1 ? src.length : end), single: q === "'" });
      i = end === -1 ? src.length : end + 1;
      continue;
    }
    let j = i;
    while (j < src.length && !/\s/.test(src[j]!)) j++;
    out.push({ text: src.slice(i, j), single: false });
    i = j;
  }
  return out;
}

// True when this site has no literal directory. The caller then widens to every file.

// A run or a load widens to every file unless each argument is a plain literal
// or one simple tail off a literal directory. Hole spellings are not special:
// anything that is not one of those two shapes widens.

type ArgHit =
  | { t: "none" }
  | { t: "open" }
  | { t: "lit"; path: string }
  | { t: "dir"; dir: string }
  | { t: "shell"; text: string }
  | { t: "code"; text: string };

function stripDot(p: string): string {
  let t = p.trim().replace(/\/{2,}/g, "/").replace(/^~(?:[+-]\d*|\d+)\/+/, "");
  while (t.startsWith("./")) t = t.slice(2);
  return t;
}

function isInterpToken(tok: string): boolean {
  if (tok === "sys.executable") return true;
  const base = tok.split("/").pop() ?? tok;
  return /^(?:sh|bash|dash|zsh|ksh|python\d*(?:\.\d+)?|ruby\d*(?:\.\d+)?|perl\d*|node|nodejs|env|exec|xargs|sudo)$/.test(base);
}

function openReadLit(expr: string): string | undefined {
  const m = /^open\s*\(\s*(['"])([^'"\n]*)\1\s*\)\s*\.\s*read\s*\(\s*\)$/.exec(expr.trim());
  return m?.[2];
}

function splitDot(src: string): string[] {
  const out: string[] = [];
  let cur = "";
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quote) {
      cur += c;
      if (c === "\\") {
        cur += src[i + 1] ?? "";
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      cur += c;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      depth++;
      cur += c;
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      depth--;
      cur += c;
      continue;
    }
    if (c === "." && depth === 0 && src[i - 1] !== "." && src[i + 1] !== ".") {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

function asPath(body: string, mode: "path" | "import"): ArgHit {
  const s = stripDot(body);
  if (!s || s.startsWith("-")) return { t: "none" };
  if (s.includes("://")) return { t: "none" };
  if (mode === "import" && !s.includes("/")) {
    const segs = s.split(".").filter(Boolean);
    if (segs.length >= 2 && segs.every((p) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(p))) return { t: "dir", dir: segs.slice(0, -1).join("/") };
    if (segs.length === 1 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) return { t: "lit", path: s };
    return { t: "none" };
  }
  if (badPath(s) || !/^[A-Za-z0-9_@.+/-]+$/.test(s)) return { t: "none" };
  return { t: "lit", path: s };
}

// One `$name`, `${name}`, or `#{ident}` after a literal directory. Anything else is open.
// When `safe` is passed, that name must be one this file assigned, and every value must
// be a plain word. An env name, a positional, or a builtin -v name is absent, so
// `./tools/$N.sh` widens. Omit `safe` to keep the directory bound (ruby `#{n}`).
function simpleTail(body: string, safe?: ReadonlySet<string>): string | null {
  if (body.includes("`") || body.includes("$(")) return null;
  const holes = [...body.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)|#\{([A-Za-z_][A-Za-z0-9_]*)\}/g)];
  if (holes.length !== 1) return null;
  const hole = holes[0]!;
  const at = hole.index ?? 0;
  const after = body.slice(at + hole[0].length);
  if (/[$`]/.test(after) || after.includes("#{")) return null;
  const dir = pathDir(body.slice(0, at));
  if (!dir) return null;
  if (safe) {
    const name = hole[1] ?? hole[2] ?? hole[3] ?? "";
    if (!safe.has(name)) return null;
  }
  return dir;
}

function classifyPlain(body: string, mode: "path" | "import", expand: boolean, safe?: ReadonlySet<string>): ArgHit {
  if (expand && (/[$`]/.test(body) || body.includes("#{") || body.includes("{}"))) {
    const dir = simpleTail(body, safe);
    if (!dir) return { t: "open" };
    return { t: "dir", dir };
  }
  if (/[*?[]/.test(body)) return { t: "open" };
  return asPath(body, mode);
}

function foldParts(parts: string[], mode: "path" | "import" | "shell"): ArgHit[] | "open" {
  let lead = "";
  let seenSimple = false;
  const lits: string[] = [];
  for (const raw of parts) {
    const s = raw.trim();
    if (!s) continue;
    const lit = strLit(s);
    if (lit !== undefined) {
      if (seenSimple && (lit.includes("..") || lit.startsWith("/"))) return "open";
      if (!seenSimple) lead += lit;
      lits.push(lit);
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s) || /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(s)) {
      seenSimple = true;
      continue;
    }
    return "open";
  }
  if (!seenSimple) {
    const joined = lits.join("");
    if (mode === "shell") return [{ t: "shell", text: joined }];
    return [classifyPlain(joined, mode === "import" ? "import" : "path", false)];
  }
  const dir = pathDir(lead);
  if (!dir) return "open";
  return [{ t: "dir", dir }];
}

function quotedBody(expr: string, lit: string, mode: "path" | "import" | "shell", lang: NonJsLang): ArgHit {
  if (mode === "shell") return { t: "shell", text: lit };
  const expand = lang !== "py" && expr.trim().startsWith('"') && (/[$`]/.test(lit) || lit.includes("#{"));
  return classifyPlain(lit, mode === "import" ? "import" : "path", expand);
}

function classifyExpr(expr: string, mode: "path" | "import" | "shell" | "code", dot: boolean, lang: NonJsLang): ArgHit[] | "open" {
  const t = expr.trim();
  if (!t || isInterpToken(t)) return [];
  if (/^-[A-Za-z0-9_-]+$/.test(t)) return [];
  const read = openReadLit(t);
  if (read !== undefined) return [classifyPlain(read, "path", false)];
  if (t.startsWith("[") && t.endsWith("]")) {
    const acc: ArgHit[] = [];
    for (const el of splitTop(t.slice(1, -1), ",")) {
      const hit = classifyExpr(el, mode === "code" || mode === "shell" ? "path" : mode, dot, lang);
      if (hit === "open") return "open";
      acc.push(...hit);
    }
    return acc;
  }
  const plus = splitTop(t, "+");
  const dots = dot ? splitDot(t) : [t];
  if (plus.length > 1) return foldParts(plus, mode === "code" ? "path" : mode);
  if (dot && dots.length > 1) return foldParts(dots, mode === "code" ? "path" : mode);
  if (mode === "code") {
    const lit = strLit(t);
    if (lit !== undefined) return [{ t: "code", text: lit }];
    return "open";
  }
  const lit = strLit(t);
  if (lit !== undefined) return [quotedBody(t, lit, mode === "import" ? "import" : mode === "shell" ? "shell" : "path", lang)];
  return "open";
}

function positionals(args: string): string[] {
  return splitTop(args, ",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(s));
}

function place(path: string, cd: string | undefined): string {
  if (!cd || path.includes("/")) return path;
  return `${cd}/${path}`;
}

function maskCode(text: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") {
        out += " ";
        if (i + 1 < text.length) {
          out += " ";
          i++;
        }
        continue;
      }
      if (c === quote) {
        quote = null;
        out += c;
        continue;
      }
      out += c === "\n" ? "\n" : " ";
      continue;
    }
    if (c === "#" && text[i + 1] !== "{") {
      while (i < text.length && text[i] !== "\n") {
        out += " ";
        i++;
      }
      if (i < text.length) out += "\n";
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      out += c;
      continue;
    }
    out += c;
  }
  return out;
}

function readBareArg(text: string, i: number): string {
  let depth = 0;
  let quote: string | null = null;
  const start = i;
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      depth++;
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      depth--;
      continue;
    }
    if (depth === 0 && (c === "\n" || c === ";" || c === "#")) break;
  }
  return text.slice(start, i).trim();
}

const PY_CALL =
  /\b(subprocess\s*\.\s*(?:run|call|check_call|check_output|Popen|getoutput|getstatusoutput)|os\s*\.\s*(?:system|popen|chdir|execl\w*|execv\w*|spawnl\w*|spawnv\w*|posix_spawn)|runpy\s*\.\s*run_(?:path|module)|importlib\s*\.\s*import_module|import_module|__import__|execfile|exec|eval|compile|pty\s*\.\s*spawn|create_subprocess_(?:exec|shell)|check_call|check_output|getstatusoutput|getoutput|Popen|posix_spawn|run|call|[A-Za-z_][A-Za-z0-9_]*\s*\.\s*run)\s*\(/g;
const RB_CALL = /\b(require_relative|load|require|eval|system|exec|spawn|popen|capture2e|capture2|capture3|popen3|popen2)\b\s*(\()?/g;
const PL_CALL = /\b(do|require|eval|system|exec)\b\s*(\()?/g;

function calleeMode(name: string, shellFlag: boolean): "path" | "import" | "shell" | "code" | "chdir" {
  const n = name.replace(/\s+/g, "");
  if (n === "os.chdir" || n.endsWith(".chdir")) return "chdir";
  if (n === "import_module" || n.endsWith(".import_module") || n === "__import__") return "import";
  if (n === "exec" || n === "eval" || n === "compile" || n === "execfile") return "code";
  if (shellFlag || n === "system" || n === "popen" || n.endsWith(".system") || n.endsWith(".popen") || n === "create_subprocess_shell") return "shell";
  return "path";
}

function mergeSub(sub: NonJsEffect, dirs: Set<string>, lits: string[]): boolean {
  if (sub.kind === "every") return true;
  if (sub.kind === "dirs") {
    for (const d of sub.dirs) dirs.add(d);
    for (const n of sub.lits) lits.push(n);
  }
  return false;
}

function absorbHits(hits: ArgHit[], dirs: Set<string>, lits: string[], cd: string | undefined, lang: NonJsLang, depth: number): boolean {
  for (const h of hits) {
    if (h.t === "open") return true;
    if (h.t === "dir") dirs.add(h.dir);
    else if (h.t === "lit") lits.push(place(h.path, cd));
    else if (h.t === "shell") {
      if (mergeSub(classifyShell(h.text, depth + 1), dirs, lits)) return true;
    } else if (h.t === "code") {
      const subLang = lang === "sh" ? "py" : lang;
      if (mergeSub(classifyLang(h.text, subLang, depth + 1), dirs, lits)) return true;
    }
  }
  return false;
}

function classifyCalls(text: string, lang: "py" | "rb" | "pl", depth: number): NonJsEffect {
  if (depth > 3 || text.length > 1_000_000) return { kind: "every" };
  const mask = maskCode(text);
  const re = lang === "py" ? PY_CALL : lang === "rb" ? RB_CALL : PL_CALL;
  const dirs = new Set<string>();
  const lits: string[] = [];
  let cd: string | undefined;
  let cdOpen = false;
  let saw = false;
  for (const m of mask.matchAll(re)) {
    const name = (m[1] ?? "").replace(/\s+/g, "");
    const at = (m.index ?? 0) + m[0].length;
    const hasParen = m[0].endsWith("(");
    const args = hasParen ? argsOf(text, at - 1) : readBareArg(text, at);
    if (args === undefined) return { kind: "every" };
    // re.compile and an object eval are not runners. Kernel.system and Kernel.load are.
    if (/^(?:compile|eval)$/.test(name) && (m.index ?? 0) > 0 && text[(m.index ?? 0) - 1] === ".") continue;
    if (name.replace(/\s+/g, "").startsWith("asyncio.")) continue;
    if ((name === "do" || name === "eval") && args.trim().startsWith("{")) continue;
    const shellFlag = /\bshell\s*=\s*True\b/.test(args);
    const mode = calleeMode(name, shellFlag);
    const positional = positionals(args);
    const first = positional[0] ?? "";
    if (mode === "chdir") {
      const hit = classifyExpr(first, "path", false, lang);
      if (hit === "open") {
        cdOpen = true;
        cd = undefined;
        continue;
      }
      const lit = hit.find((h) => h.t === "lit");
      if (lit && lit.t === "lit" && !badPath(lit.path)) {
        cd = lit.path;
        cdOpen = false;
      } else {
        cdOpen = true;
        cd = undefined;
      }
      continue;
    }
    saw = true;
    if (cdOpen) return { kind: "every" };
    const dot = lang === "pl";
    const exprs = mode === "path" || mode === "shell" ? positional : [first];
    for (const ex of exprs.length ? exprs : [first]) {
      const hit = classifyExpr(ex, mode, dot, lang);
      if (hit === "open") return { kind: "every" };
      if (absorbHits(hit, dirs, lits, cd, lang, depth)) return { kind: "every" };
    }
  }
  if (lang === "rb" || lang === "pl") {
    for (const body of backtickBodies(text)) {
      saw = true;
      if (mergeSub(classifyShell(body, depth + 1), dirs, lits)) return { kind: "every" };
    }
  }
  if (lang === "rb") {
    for (const body of delimitedCommands(text, /(?:^|[^A-Za-z0-9_])%x/g)) {
      saw = true;
      if (mergeSub(classifyShell(body, depth + 1), dirs, lits)) return { kind: "every" };
    }
  }
  if (lang === "pl") {
    for (const body of delimitedCommands(text, /\bqx/g)) {
      saw = true;
      if (mergeSub(classifyShell(body, depth + 1), dirs, lits)) return { kind: "every" };
    }
  }
  if (lang === "py") {
    const pathHit = absorbSysPath(mask, text, dirs);
    if (pathHit === "every") return { kind: "every" };
    if (pathHit === "saw") saw = true;
    const got = absorbGetattr(mask, text, dirs, lits, cd, lang, depth);
    if (got === "every") return { kind: "every" };
    if (got === "saw") saw = true;
  }
  if (!saw || (dirs.size === 0 && lits.length === 0)) return { kind: "static" };
  return { kind: "dirs", dirs: [...dirs], lits };
}

// %x(...) and qx(...) run a shell. The delimiter is the character after the introducer.
function delimitedCommands(text: string, head: RegExp): string[] {
  const mask = maskCode(text);
  const out: string[] = [];
  for (const m of mask.matchAll(head)) {
    const at = (m.index ?? 0) + m[0].length;
    const delim = text[at];
    if (!delim || /[A-Za-z0-9_\s]/.test(delim)) continue;
    const close = delim === "(" ? ")" : delim === "{" ? "}" : delim === "[" ? "]" : delim === "<" ? ">" : delim;
    const paired = close !== delim;
    let body = "";
    let depth = 1;
    let i = at + 1;
    for (; i < text.length; i++) {
      const c = text[i]!;
      if (c === "\\") {
        body += text[i + 1] ?? "";
        i++;
        continue;
      }
      if (paired && c === delim) {
        depth++;
        body += c;
        continue;
      }
      if (c === close) {
        depth--;
        if (depth === 0) break;
      }
      body += c;
    }
    if (i < text.length) out.push(body);
  }
  return out;
}

// sys.path.insert/append/extend of a literal directory is that directory. Anything else widens.
function absorbSysPath(mask: string, text: string, dirs: Set<string>): "every" | "saw" | "none" {
  const re = /\bsys\s*\.\s*path\s*\.\s*(insert|append|extend)\s*\(/g;
  let saw: "saw" | "none" = "none";
  for (const m of mask.matchAll(re)) {
    const paren = (m.index ?? 0) + m[0].length - 1;
    const args = argsOf(text, paren);
    if (args === undefined) return "every";
    const pos = positionals(args);
    const expr = (m[1] === "insert" ? pos[1] : pos[0]) ?? "";
    const hit = classifyExpr(expr, "path", false, "py");
    if (hit === "open") return "every";
    let got = false;
    for (const h of hit) {
      if (h.t === "open") return "every";
      if (h.t === "lit" && !badPath(h.path)) {
        dirs.add(h.path.replace(/\/+$/, ""));
        got = true;
      } else if (h.t === "dir") {
        dirs.add(h.dir);
        got = true;
      }
    }
    if (!got) return "every";
    saw = "saw";
  }
  return saw;
}

// getattr(...)(...) runs whatever attribute it loaded. A plain command is followed.
function absorbGetattr(mask: string, text: string, dirs: Set<string>, lits: string[], cd: string | undefined, lang: NonJsLang, depth: number): "every" | "saw" | "none" {
  const re = /\bgetattr\s*\(/g;
  let saw: "saw" | "none" = "none";
  for (const m of mask.matchAll(re)) {
    const paren = (m.index ?? 0) + m[0].length - 1;
    const args = argsOf(text, paren);
    if (args === undefined) return "every";
    const close = paren + 1 + args.length;
    if (text[close] !== ")") return "every";
    let j = close + 1;
    while (j < text.length && /\s/.test(text[j]!)) j++;
    if (text[j] !== "(") continue;
    const invoke = argsOf(text, j);
    if (invoke === undefined) return "every";
    saw = "saw";
    const exprs = positionals(invoke);
    for (const ex of exprs.length ? exprs : [invoke]) {
      const hit = classifyExpr(ex, "shell", false, "py");
      if (hit === "open") return "every";
      if (absorbHits(hit, dirs, lits, cd, lang, depth)) return "every";
    }
  }
  return saw;
}

function backtickBodies(text: string): string[] {
  const out: string[] = [];
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c !== "`") continue;
    let body = "";
    let j = i + 1;
    for (; j < text.length; j++) {
      if (text[j] === "\\") {
        body += text[j + 1] ?? "";
        j++;
        continue;
      }
      if (text[j] === "`") break;
      body += text[j] ?? "";
    }
    if (j >= text.length) break;
    out.push(body);
    i = j;
  }
  return out;
}

function classifyLang(text: string, lang: "py" | "rb" | "pl", depth: number): NonJsEffect {
  return classifyCalls(text, lang, depth);
}

function stripShellKw(seg: string): string {
  let s = seg.trim();
  for (;;) {
    const next = s.replace(/^(?:if|then|else|elif|fi|do|done|while|until|for|case|esac|in|\{|\})\b\s*/, "").trim();
    if (next === s) return s;
    s = next;
  }
}

function splitOutside(text: string, kind: "stmt" | "pipe"): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | undefined;
  const push = () => {
    if (cur.trim()) out.push(cur.trim());
    cur = "";
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      cur += c;
      if (c === quote) quote = undefined;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    if (kind === "stmt" && (c === ";" || c === "\n")) {
      push();
      continue;
    }
    if (kind === "stmt" && c === "&") {
      push();
      if (text[i + 1] === "&") i++;
      continue;
    }
    if (c === "|" && text[i + 1] === "|") {
      if (kind === "stmt") push();
      else cur += c;
      if (kind === "stmt") i++;
      else {
        cur += text[i + 1]!;
        i++;
      }
      continue;
    }
    if (kind === "pipe" && c === "|") {
      push();
      continue;
    }
    cur += c;
  }
  push();
  return out;
}

type ShWord = { text: string; single: boolean };
type ShCmd = { cmd: string; cmdSingle: boolean; args: ShWord[]; redirIn: ShWord[]; assigns: ShWord[] };

function parseCmd(seg: string): ShCmd {
  const words = shellWords(stripShellKw(seg));
  let i = 0;
  const assigns: ShWord[] = [];
  while (i < words.length && !words[i]!.single && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!.text)) {
    assigns.push(words[i]!);
    i++;
  }
  const redirIn: ShWord[] = [];
  const args: ShWord[] = [];
  let cmd = "";
  let cmdSingle = false;
  for (; i < words.length; i++) {
    const w = words[i]!;
    if ((w.text === "<" || w.text === "<<" || w.text === "<<-") && words[i + 1]) {
      if (w.text === "<") redirIn.push(words[i + 1]!);
      i++;
      continue;
    }
    if ((w.text === ">" || w.text === ">>") && words[i + 1]) {
      i++;
      continue;
    }
    if (!cmd) {
      cmd = w.text;
      cmdSingle = w.single;
      continue;
    }
    args.push(w);
  }
  return { cmd, cmdSingle, args, redirIn, assigns };
}

// A joined flag that carries a path, such as -mdocs.run or -rdocs/run.
function flagEmbedsPath(tok: string): boolean {
  if (!tok.startsWith("-") || tok.startsWith("<<")) return false;
  if (tok.includes("/")) return true;
  const rest = /^-[mrMR](.+)$/.exec(tok)?.[1] ?? "";
  return rest.includes(".") || rest.includes("/");
}

function envHasAssign(cmd: ShCmd): boolean {
  const base = cmd.cmd.split("/").pop() ?? cmd.cmd;
  if (base !== "env") return false;
  return cmd.args.some((w) => !w.single && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w.text));
}

function unwrapEnv(cmd: ShCmd): ShCmd {
  const base = cmd.cmd.split("/").pop() ?? cmd.cmd;
  if (base !== "env") return cmd;
  let i = 0;
  while (i < cmd.args.length && !cmd.args[i]!.single && /^[A-Za-z_][A-Za-z0-9_]*=/.test(cmd.args[i]!.text)) i++;
  while (i < cmd.args.length && cmd.args[i]!.text.startsWith("-")) i++;
  const next = cmd.args[i];
  if (!next) return cmd;
  return { cmd: next.text, cmdSingle: next.single, args: cmd.args.slice(i + 1), redirIn: cmd.redirIn, assigns: cmd.assigns };
}

// An unquoted $ or ${...} in the command word widens, unless a literal directory
// bounds it and the name is a safe assignment (N=run, then ./tools/$N.sh).
// '$X' is the characters dollar-X.
function expandedCommand(cmd: ShCmd, safe?: ReadonlySet<string>): boolean {
  if (!cmd.cmd || cmd.cmdSingle) return false;
  if (!cmd.cmd.includes("$")) return false;
  return simpleTail(cmd.cmd, safe) === null;
}

function isRunnerCmd(cmd: ShCmd): boolean {
  const c = cmd.cmd;
  if (!c) return false;
  if (c === "." || c === "source") return true;
  const base = c.split("/").pop() ?? c;
  const named = /^(?:sh|bash|dash|zsh|ksh|python\d*(?:\.\d+)?|ruby\d*(?:\.\d+)?|perl\d*|node|nodejs|xargs|exec|eval)$/.test(base);
  if (named && (c === base || c.startsWith("/"))) return true;
  if (c.startsWith(".") || (c.includes("/") && !c.startsWith("/"))) return true;
  if (!c.includes("/") && c.includes("$") && !c.includes("`") && !c.includes("$(")) return true;
  return false;
}

function wordHit(w: ShWord, safe?: ReadonlySet<string>): ArgHit {
  return classifyPlain(w.text, "path", !w.single, safe);
}

function absorbWord(w: ShWord, dirs: Set<string>, lits: string[], cd: string | undefined, safe?: ReadonlySet<string>): boolean {
  if (!w.text || isInterpToken(w.text)) return false;
  if (w.text === "{}") return true;
  const hit = wordHit(w, safe);
  if (hit.t === "open") return true;
  if (hit.t === "dir") dirs.add(hit.dir);
  if (hit.t === "lit") lits.push(place(hit.path, cd));
  return false;
}

function codeLang(cmd: string): NonJsLang | undefined {
  const base = cmd.split("/").pop() ?? cmd;
  if (/^python\d*(?:\.\d+)?$/.test(base)) return "py";
  if (/^ruby\d*(?:\.\d+)?$/.test(base)) return "rb";
  if (/^perl\d*$/.test(base)) return "pl";
  if (/^(?:sh|bash|dash|zsh|ksh)$/.test(base)) return "sh";
  return undefined;
}

function absorbRunner(cmd: ShCmd, dirs: Set<string>, lits: string[], cd: string | undefined, depth: number, safe?: ReadonlySet<string>): boolean {
  const c = cmd.cmd;
  if (c.includes("/") && !c.startsWith("/") && c !== ".") {
    if (absorbWord({ text: c, single: false }, dirs, lits, cd, safe)) return true;
  }
  for (const r of cmd.redirIn) if (absorbWord(r, dirs, lits, cd, safe)) return true;
  for (let i = 0; i < cmd.args.length; i++) {
    const w = cmd.args[i]!;
    if (w.text === "-c" || w.text === "-e" || w.text === "--eval" || w.text === "--command") {
      const code = cmd.args[i + 1];
      i++;
      if (!code) return true;
      if (!code.single && (/[$`]/.test(code.text) || code.text.includes("#{"))) return true;
      const sub = codeLang(cmd.cmd);
      if (!sub) continue;
      const inner = sub === "sh" ? classifyShell(code.text, depth + 1) : classifyLang(code.text, sub, depth + 1);
      if (mergeSub(inner, dirs, lits)) return true;
      continue;
    }
    if (w.text.startsWith("-") || w.text.startsWith("<<")) {
      if (flagEmbedsPath(w.text)) return true;
      continue;
    }
    if (absorbWord(w, dirs, lits, cd, safe)) return true;
  }
  return false;
}

function absorbPipe(cmd: ShCmd, dirs: Set<string>, lits: string[], safe?: ReadonlySet<string>): boolean {
  if (cmd.cmd.includes("/") && !cmd.cmd.startsWith("/")) {
    if (absorbWord({ text: cmd.cmd, single: false }, dirs, lits, undefined, safe)) return true;
  }
  for (const w of cmd.args) {
    if (w.text.startsWith("-")) continue;
    if (absorbWord(w, dirs, lits, undefined, safe)) return true;
  }
  for (const r of cmd.redirIn) if (absorbWord(r, dirs, lits, undefined, safe)) return true;
  return false;
}

// A tail value is safe only when the whole word is plain. A dot, quote, or backslash is not.
const PLAIN_TAIL = /^[A-Za-z0-9_-]+$/;
const SH_BUILTIN = new Set(
  ". : [ alias bg bind break builtin caller cd command compgen complete continue declare dirs disown echo enable eval exec exit export false fc fg getopts hash help history jobs kill let local logout mapfile popd printf pushd pwd read readarray readonly return set shift shopt source suspend test times trap true type typeset ulimit umask unalias unset wait".split(/\s+/),
);

// A name is safe when this file assigns it and every value matches PLAIN_TAIL.
// Prefix assigns count (`N=run cmd`). `export N=...` does not, so that name stays unknown.
// `printf '-v' N` poisons N: quotes are not data. `printf -v N[0]` poisons the prefix N.
// Any eval word, or `.` / `source` with an argument, clears safe names. That text can rebind them.
function shellSafeTails(text: string): Set<string> {
  if (sourcesOtherFile(text)) return new Set();
  const bad = new Set<string>();
  const assigned = new Set<string>();
  const poison = (name: string) => {
    assigned.add(name);
    bad.add(name);
  };
  for (const stmt of splitOutside(text, "stmt")) {
    for (const seg of splitOutside(stmt, "pipe")) {
      const cmd = unwrapEnv(parseCmd(seg));
      for (const a of cmd.assigns) {
        const eq = a.text.indexOf("=");
        if (eq <= 0) continue;
        const name = a.text.slice(0, eq);
        assigned.add(name);
        if (!PLAIN_TAIL.test(a.text.slice(eq + 1))) bad.add(name);
      }
      const base = cmd.cmd.split("/").pop() ?? cmd.cmd;
      if (!SH_BUILTIN.has(base)) continue;
      for (let i = 0; i < cmd.args.length; i++) {
        const w = cmd.args[i]!;
        if (w.text === "-v") {
          const next = cmd.args[i + 1];
          const name = next ? /^[A-Za-z_][A-Za-z0-9_]*/.exec(next.text)?.[0] : undefined;
          if (name) poison(name);
          i++;
          continue;
        }
        const attached = /^-v([A-Za-z_][A-Za-z0-9_]*)/.exec(w.text);
        if (attached?.[1]) poison(attached[1]);
      }
    }
  }
  const safe = new Set<string>();
  for (const name of assigned) if (!bad.has(name)) safe.add(name);
  return safe;
}

function classifyShell(text: string, depth = 0): NonJsEffect {
  if (depth > 3 || text.length > 1_000_000) return { kind: "every" };
  const masked = text.replace(/\$\{?npm_package_config_[A-Za-z0-9_]+\}?/g, "");
  if (changesDirectory(masked)) return { kind: "every" };
  const safe = shellSafeTails(masked);
  const dirs = new Set<string>();
  const lits: string[] = [];
  let cd: string | undefined;
  let cdOpen = false;
  let saw = false;
  for (const stmt of splitOutside(masked, "stmt")) {
    const rawParts = splitOutside(stmt, "pipe").map((seg) => parseCmd(seg));
    if (rawParts.some((p) => {
      const ran = unwrapEnv(p);
      return isRunnerCmd(ran) && (p.assigns.length > 0 || envHasAssign(p));
    })) return { kind: "every" };
    const parts = rawParts.map((p) => unwrapEnv(p));
    if (parts.length === 0 || !parts[0]!.cmd) continue;
    if (parts.some((p) => (p.cmd.split("/").pop() ?? p.cmd) === "find" && p.args.some((w) => w.text === "-exec" || w.text === "-execdir"))) {
      return { kind: "every" };
    }
    const last = parts[parts.length - 1]!;
    const piped = parts.length > 1 && isRunnerCmd(last);
    if (piped) {
      saw = true;
      if (cdOpen) return { kind: "every" };
      for (const p of parts.slice(0, -1)) if (absorbPipe(p, dirs, lits, safe)) return { kind: "every" };
      if (absorbRunner(last, dirs, lits, cd, depth, safe)) return { kind: "every" };
      // `echo 'script' | sh` is the same text as `sh -c script` when every word is a literal.
      const sub = codeLang(last.cmd);
      if (sub && shellReadsStdin(last)) {
        const script = pipeScript(parts.slice(0, -1));
        if (script === "open") return { kind: "every" };
        if (script !== undefined) {
          if (sub === "sh") {
            const inner = classifyShell(script, depth + 1);
            if (mergeSub(inner, dirs, lits) || shellUncovered(script, inner, depth + 1)) return { kind: "every" };
          } else {
            const inner = classifyLang(script, sub, depth + 1);
            if (inner.kind === "every" || codeUncovered(script, sub, inner)) return { kind: "every" };
            mergeSub(inner, dirs, lits);
          }
        }
      }
      continue;
    }
    const cmd = parts[0]!;
    if ((cmd.cmd.split("/").pop() ?? cmd.cmd) === "cd") {
      const arg = cmd.args[0];
      if (!arg) {
        cdOpen = true;
        cd = undefined;
        continue;
      }
      const hit = wordHit(arg, safe);
      if (hit.t === "lit" && !badPath(hit.path)) {
        cd = hit.path;
        cdOpen = false;
      } else {
        cdOpen = true;
        cd = undefined;
      }
      continue;
    }
    if (!isRunnerCmd(cmd)) continue;
    saw = true;
    if (cdOpen) return { kind: "every" };
    if (absorbRunner(cmd, dirs, lits, cd, depth, safe)) return { kind: "every" };
  }
  if (!saw || (dirs.size === 0 && lits.length === 0)) return { kind: "static" };
  return { kind: "dirs", dirs: [...dirs], lits };
}

// A plain import of one of these is not a run. A local or third-party name is.
const PY_STDLIB = new Set(
  "abc argparse ast asyncio atexit base64 binascii builtins codecs collections contextlib copy csv ctypes dataclasses datetime decimal distutils enum errno fnmatch functools gc getopt getpass glob gzip hashlib hmac html http importlib inspect io itertools json logging math multiprocessing os pathlib pickle pkgutil platform pprint pty pwd py_compile queue random re runpy shlex shutil signal site socket sqlite3 ssl stat string struct subprocess sys sysconfig tarfile tempfile textwrap threading time traceback types typing unicodedata unittest urllib uuid warnings weakref xml zipfile zlib __future__".split(" "),
);
const SH_ALLOW = new Set(["echo", "printf", "true", "test", "[", "mkdir", "exit"]);

function blankRange(buf: string[], from: number, to: number): void {
  const end = Math.min(buf.length, to);
  for (let i = Math.max(0, from); i < end; i++) {
    if (buf[i] !== "\n") buf[i] = " ";
  }
}

function blankCallMatch(text: string, buf: string[], index: number, matchLen: number): void {
  const at = index + matchLen;
  if (text[at - 1] === "(") {
    const args = argsOf(text, at - 1);
    if (args === undefined) {
      blankRange(buf, index, at);
      return;
    }
    blankRange(buf, index, at + args.length + 1);
    return;
  }
  blankRange(buf, index, at + readBareArg(text, at).length);
}

function blankDelimited(text: string, buf: string[], head: RegExp): void {
  const mask = maskCode(text);
  for (const m of mask.matchAll(head)) {
    const at = (m.index ?? 0) + m[0].length;
    const delim = text[at];
    if (!delim || /[A-Za-z0-9_\s]/.test(delim)) continue;
    const close = delim === "(" ? ")" : delim === "{" ? "}" : delim === "[" ? "]" : delim === "<" ? ">" : delim;
    const paired = close !== delim;
    let depth = 1;
    let i = at + 1;
    for (; i < text.length; i++) {
      const c = text[i]!;
      if (c === "\\") {
        i++;
        continue;
      }
      if (paired && c === delim) {
        depth++;
        continue;
      }
      if (c === close) {
        depth--;
        if (depth === 0) break;
      }
    }
    if (i >= text.length) continue;
    const start = /[%q]/.test(text[m.index ?? 0] ?? "") ? (m.index ?? 0) : (m.index ?? 0) + 1;
    blankRange(buf, start, i + 1);
  }
}

function blankBackticks(text: string, buf: string[]): void {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c !== "`") continue;
    let j = i + 1;
    for (; j < text.length; j++) {
      if (text[j] === "\\") {
        j++;
        continue;
      }
      if (text[j] === "`") break;
    }
    if (j >= text.length) break;
    blankRange(buf, i, j + 1);
    i = j;
  }
}

// Recognized runners are removed only after they followed a path, so a missed spelling stays a call.
function blankRunners(text: string, lang: "py" | "rb" | "pl"): string {
  const buf = [...text];
  const mask = maskCode(text);
  const re = lang === "py" ? PY_CALL : lang === "rb" ? RB_CALL : PL_CALL;
  for (const m of mask.matchAll(re)) blankCallMatch(text, buf, m.index ?? 0, m[0].length);
  if (lang === "py") {
    const pathRe = /\bsys\s*\.\s*path\s*\.\s*(?:insert|append|extend)\s*\(/g;
    for (const m of mask.matchAll(pathRe)) blankCallMatch(text, buf, m.index ?? 0, m[0].length);
    const getattrRe = /\bgetattr\s*\(/g;
    for (const m of mask.matchAll(getattrRe)) {
      const paren = (m.index ?? 0) + m[0].length - 1;
      const args = argsOf(text, paren);
      if (args === undefined) continue;
      const close = paren + 1 + args.length;
      if (text[close] !== ")") continue;
      let j = close + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      if (text[j] !== "(") continue;
      const invoke = argsOf(text, j);
      if (invoke === undefined) continue;
      blankRange(buf, m.index ?? 0, j + invoke.length + 2);
    }
  }
  if (lang === "rb") blankDelimited(text, buf, /(?:^|[^A-Za-z0-9_])%x/g);
  if (lang === "pl") blankDelimited(text, buf, /\bqx/g);
  if (lang === "rb" || lang === "pl") blankBackticks(text, buf);
  return buf.join("");
}

function blankPrints(text: string, lang: "py" | "rb" | "pl"): string {
  const buf = [...text];
  const mask = maskCode(text);
  const re = lang === "rb" ? /\b(?:print|puts|say|p)\s*\(/g : /\b(?:print|puts|say)\s*\(/g;
  for (const m of mask.matchAll(re)) blankCallMatch(text, buf, m.index ?? 0, m[0].length);
  return buf.join("");
}

function pathOrEnvTouch(text: string, lang: "py" | "rb" | "pl"): boolean {
  const mask = maskCode(text);
  if (lang === "py") {
    if (/\bos\s*\.\s*environ\s*\[[^\]]*\]\s*=(?!=)/.test(mask)) return true;
    if (/\bos\s*\.\s*(?:putenv|environ\s*\.\s*(?:update|setdefault))\s*\(/.test(mask)) return true;
    if (/\bsite\s*\.\s*addsitedir\b/.test(mask)) return true;
    if (/\bsys\s*\.\s*path\b(?!\s*\.\s*(?:insert|append|extend)\s*\()/.test(mask)) return true;
  }
  if (lang === "rb" && (/\$LOAD_PATH|\$:/.test(mask) || /\bENV\s*\[[^\]]*\]\s*=(?!=)/.test(mask))) return true;
  if (lang === "pl" && (/@INC|\buse\s+lib\b/.test(mask) || /\$ENV\s*\{[^}]*\}\s*=(?!=)/.test(mask))) return true;
  return false;
}

function nonStdlibImport(text: string, parsed: NonJsEffect): boolean {
  for (const imp of pyImports(text)) {
    if (PY_STDLIB.has(imp.root)) continue;
    const plain = /^[A-Za-z_][A-Za-z0-9_]*$/.test(imp.name);
    if (parsed.kind === "dirs" && parsed.dirs.length > 0 && plain) continue;
    return true;
  }
  return false;
}

// The text between one `{` and its matching `}`. Quotes and nested braces stay inside.
function braceInner(text: string, open: number): { core: string; next: number } | undefined {
  let depth = 1;
  let i = open + 1;
  let quote: string | null = null;
  let triple = false;
  const start = i;
  while (i < text.length) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (triple && text.startsWith(quote + quote + quote, i)) {
        quote = null;
        triple = false;
        i += 3;
        continue;
      }
      if (!triple && c === quote) quote = null;
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      triple = text[i + 1] === c && text[i + 2] === c;
      i += triple ? 3 : 1;
      continue;
    }
    if (c === "{") {
      depth++;
      i++;
      continue;
    }
    if (c === "}") {
      depth--;
      if (depth === 0) return { core: text.slice(start, i).trim(), next: i + 1 };
      i++;
      continue;
    }
    i++;
  }
  return undefined;
}

function isFPrefix(text: string, quoteAt: number): boolean {
  let j = quoteAt - 1;
  let prefix = "";
  while (j >= 0 && /[A-Za-z]/.test(text[j]!)) {
    prefix = text[j]! + prefix;
    j--;
  }
  if (j >= 0 && /[A-Za-z0-9_]/.test(text[j]!)) return false;
  const p = prefix.toLowerCase();
  return p === "f" || p === "fr" || p === "rf";
}

function skipQuoted(text: string, i: number, endMark: string): number {
  while (i < text.length) {
    if (text.startsWith(endMark, i)) return i + endMark.length;
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    i++;
  }
  return text.length;
}

// An f-string hole that is not one bare name can run code. `f"{name}"` does not.
function walkFString(text: string, i: number, endMark: string): number | "unsafe" {
  while (i < text.length) {
    if (text.startsWith(endMark, i)) return i + endMark.length;
    const c = text[i]!;
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "{") {
      if (text[i + 1] === "{") {
        i += 2;
        continue;
      }
      const hole = braceInner(text, i);
      if (!hole || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(hole.core)) return "unsafe";
      i = hole.next;
      continue;
    }
    i++;
  }
  return "unsafe";
}

function fStringHoleUnsafe(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "#") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c !== "'" && c !== '"') {
      i++;
      continue;
    }
    const triple = text[i + 1] === c && text[i + 2] === c;
    const endMark = triple ? c + c + c : c;
    const bodyAt = i + endMark.length;
    if (isFPrefix(text, i)) {
      const walked = walkFString(text, bodyAt, endMark);
      if (walked === "unsafe") return true;
      i = walked;
      continue;
    }
    i = skipQuoted(text, bodyAt, endMark);
  }
  return false;
}

// "#{expr}" runs unless expr is one bare name. Backticks and %x run anywhere outside a single quote.
function rubyHoleUnsafe(text: string): boolean {
  let i = 0;
  let quote: string | null = null;
  while (i < text.length) {
    const c = text[i]!;
    if (quote === "'") {
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === "'") quote = null;
      i++;
      continue;
    }
    if (quote === '"') {
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === '"') {
        quote = null;
        i++;
        continue;
      }
      if (c === "#" && text[i + 1] === "{") {
        const hole = braceInner(text, i + 1);
        if (!hole || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(hole.core)) return true;
        i = hole.next;
        continue;
      }
      i++;
      continue;
    }
    if (c === "#") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "'") {
      quote = "'";
      i++;
      continue;
    }
    if (c === '"') {
      quote = '"';
      i++;
      continue;
    }
    if (c === "`") return true;
    if (c === "%" && text[i + 1] === "x" && !/[A-Za-z0-9_]/.test(text[i + 2] ?? " ")) return true;
    i++;
  }
  return false;
}

function argIsPlain(expr: string, lang: "py" | "rb" | "pl"): boolean {
  const t = expr.trim();
  if (!t) return true;
  if (/^(?:None|True|False|nil|true|false)$/.test(t)) return true;
  if (/^[+-]?\d+(?:\.\d+)?$/.test(t)) return true;
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) return true;
  if (lang === "py") {
    const q = t.search(/['"]/);
    if (q > 0 && isFPrefix(t, q)) return !fStringHoleUnsafe(t);
  }
  if (lang === "rb" && rubyHoleUnsafe(t)) return false;
  return strLit(t) !== undefined;
}

// print(os.system(...)) and print(vars(os)['system'](...)) are calls, not literals.
function printArgsUnsafe(text: string, lang: "py" | "rb" | "pl"): boolean {
  const mask = maskCode(text);
  const re = lang === "rb" ? /\b(?:print|puts|say|p)\s*\(/g : /\b(?:print|puts|say)\s*\(/g;
  for (const m of mask.matchAll(re)) {
    const paren = (m.index ?? 0) + m[0].length - 1;
    const args = argsOf(text, paren);
    if (args === undefined) return true;
    for (const part of splitTop(args, ",")) {
      const raw = part.trim().replace(/^[A-Za-z_][A-Za-z0-9_]*\s*=\s*/, "");
      if (!argIsPlain(raw, lang)) return true;
    }
  }
  return false;
}

// Dirty when a statement is not an allowlisted print, literal assignment, or stdlib import.
// A runner that already followed a path is blanked first, so its literals stay narrow.
// Code inside a print, an f-string, or a ruby interpolation is still checked.
function codeUncovered(text: string, lang: "py" | "rb" | "pl", parsed: NonJsEffect): boolean {
  if (pathOrEnvTouch(text, lang)) return true;
  if (lang === "py" && fStringHoleUnsafe(text)) return true;
  if (printArgsUnsafe(text, lang)) return true;
  // A %x or backtick that already followed a literal stays that file. One hidden in a string does not.
  const peeled = parsed.kind === "dirs" ? blankRunners(text, lang) : text;
  if (lang === "rb" && rubyHoleUnsafe(peeled)) return true;
  const masked = maskCode(blankPrints(peeled, lang));
  if (masked.includes("(")) return true;
  if (lang === "py" && nonStdlibImport(text, parsed)) return true;
  if (/\b(?:async\s+def|def|class|lambda)\b/.test(masked)) return true;
  return false;
}

function runnerCovered(cmd: ShCmd, depth: number): boolean {
  for (let i = 0; i < cmd.args.length; i++) {
    const w = cmd.args[i]!;
    if (w.text === "-m" || w.text === "--module") return false;
    if (w.text !== "-c" && w.text !== "-e" && w.text !== "--eval" && w.text !== "--command") continue;
    const code = cmd.args[i + 1];
    if (!code) return false;
    if (!code.single && (/[$`]/.test(code.text) || code.text.includes("#{"))) return false;
    const sub = codeLang(cmd.cmd);
    if (!sub || sub === "sh") {
      const inner = classifyShell(code.text, depth + 1);
      return !shellUncovered(code.text, inner, depth + 1);
    }
    const inner = classifyLang(code.text, sub, depth + 1);
    if (inner.kind === "every") return false;
    return !codeUncovered(code.text, sub, inner);
  }
  return true;
}

function commandCovered(cmd: ShCmd, depth: number): boolean {
  const base = cmd.cmd.split("/").pop() ?? cmd.cmd;
  if (!base) return true;
  if (base === "export") return false;
  if (SH_ALLOW.has(base)) return true;
  if (base === "cd") {
    const arg = cmd.args[0];
    if (!arg || cmd.args.length !== 1) return false;
    if (arg.text.startsWith("-") || arg.text.startsWith("/") || /[$`]/.test(arg.text) || arg.text.includes("#{")) return false;
    return true;
  }
  return isRunnerCmd(cmd) && runnerCovered(cmd, depth);
}

// `sh` with no script file reads the pipe. `sh docs/run.sh` does not.
function shellReadsStdin(cmd: ShCmd): boolean {
  if (cmd.args.some((w) => w.text === "-c" || w.text === "-e" || w.text === "--eval" || w.text === "--command")) return false;
  return !cmd.args.some((w) => w.text !== "-" && !w.text.startsWith("-") && !w.text.startsWith("<<"));
}

// echo/printf of plain literals is the script. Anything expanded is not a literal.
function pipeScript(up: ShCmd[]): string | "open" | undefined {
  if (up.length !== 1) return undefined;
  const cmd = up[0]!;
  const base = cmd.cmd.split("/").pop() ?? "";
  if (base !== "echo" && base !== "printf") return undefined;
  if (cmd.assigns.length > 0) return "open";
  let args = cmd.args;
  if (base === "echo") args = args.filter((w) => w.text !== "-n" && w.text !== "-e" && w.text !== "-E");
  if (base === "printf") {
    if (args.length === 0) return "open";
    args = args.slice(1);
  }
  if (args.length === 0) return undefined;
  const chunks: string[] = [];
  for (const w of args) {
    if (!w.single && (/[$`]/.test(w.text) || w.text.includes("#{"))) return "open";
    chunks.push(w.text);
  }
  return chunks.join(" ");
}

// $(...), backticks, and $((...)) run, including inside ${name:-$(...)}. ${name} and $name do not.
function shellSubst(text: string): boolean {
  let i = 0;
  let quote: string | null = null;
  while (i < text.length) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\" && quote !== "'") {
        i += 2;
        continue;
      }
      if (c === quote) {
        quote = null;
        i++;
        continue;
      }
      if (quote === '"' && substAt(text, i)) return true;
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      i++;
      continue;
    }
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "#") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (substAt(text, i)) return true;
    const heredoc = quotedHeredocEnd(text, i);
    if (heredoc !== undefined) {
      i = heredoc;
      continue;
    }
    i++;
  }
  return false;
}

function substAt(text: string, i: number): boolean {
  const c = text[i]!;
  if (c === "`") return true;
  if (c !== "$") return false;
  return text[i + 1] === "(";
}

// <<'EOF' does not expand. The body is skipped. <<"EOF" and <<EOF still expand.
function quotedHeredocEnd(text: string, i: number): number | undefined {
  if (text[i] !== "<" || text[i + 1] !== "<" || text[i + 2] === "<") return undefined;
  let j = i + 2;
  if (text[j] === "-") j++;
  while (j < text.length && (text[j] === " " || text[j] === "\t")) j++;
  if (text[j] !== "'") return undefined;
  j++;
  const start = j;
  while (j < text.length && text[j] !== "'" && text[j] !== "\n") j++;
  if (text[j] !== "'") return undefined;
  const delim = text.slice(start, j);
  j++;
  const nl = text.indexOf("\n", j);
  if (nl < 0) return text.length;
  let k = nl + 1;
  while (k <= text.length) {
    const lineEnd = text.indexOf("\n", k);
    const end = lineEnd < 0 ? text.length : lineEnd;
    if (text.slice(k, end) === delim) return end + (lineEnd < 0 ? 0 : 1);
    if (lineEnd < 0) return text.length;
    k = lineEnd + 1;
  }
  return text.length;
}

// echo, printf, true, test, mkdir, and exit are static when their arguments do not
// expand. $(...), backticks, a PATH assignment, export, a function, process
// substitution, and a command word with an unquoted $ that has no literal directory
// widen. ./tools/$N.sh stays on that directory only when N is a plain-word assignment.
// A value that is not ^[A-Za-z0-9_-]+$, a builtin -v name, or an unassigned name
// reaches every file.
// A parsed runner keeps its literal follow.
function shellUncovered(text: string, parsed: NonJsEffect, depth = 0): boolean {
  if (depth > 3) return true;
  if (/<\(|>\(/.test(text)) return true;
  if (/\bfunction\s+[A-Za-z_]/.test(text)) return true;
  if (/(^|[^A-Za-z0-9_])[A-Za-z_][A-Za-z0-9_]*\s*\(\s*\)\s*\{/.test(text)) return true;
  const masked = text.replace(/\$\{?npm_package_config_[A-Za-z0-9_]+\}?/g, "");
  const safe = shellSafeTails(masked);
  if (shellSubst(masked)) return true;
  for (const stmt of splitOutside(masked, "stmt")) {
    const rawParts = splitOutside(stmt, "pipe").map((seg) => parseCmd(seg));
    for (const raw of rawParts) {
      for (const a of raw.assigns) {
        const eq = a.text.indexOf("=");
        if (eq > 0 && a.text.slice(0, eq) === "PATH") return true;
      }
    }
    if (rawParts.length === 0 || rawParts.every((p) => !p.cmd)) continue;
    const parts = rawParts.map((p) => unwrapEnv(p));
    if (parts.some((p) => expandedCommand(p, safe))) return true;
    const last = parts[parts.length - 1]!;
    const piped = parts.length > 1 && isRunnerCmd(last);
    if (piped && parsed.kind === "dirs" && runnerCovered(last, depth)) continue;
    for (const ran of parts) {
      if (!ran.cmd) continue;
      if (!commandCovered(ran, depth)) return true;
    }
  }
  return false;
}

// Static only when every statement is provably static. A recognized runner still follows
// a plain literal. A path change, an env write, or any other call widens to every file.
function nonJsEffect(text: string, lang: NonJsLang): NonJsEffect {
  if (lang === "sh") {
    const parsed = classifyShell(text, 0);
    if (parsed.kind === "every") return parsed;
    if (shellUncovered(text, parsed)) return { kind: "every" };
    return parsed;
  }
  const parsed = classifyLang(text, lang, 0);
  if (parsed.kind === "every") return parsed;
  if (codeUncovered(text, lang, parsed)) return { kind: "every" };
  return parsed;
}

function addJoinedName(ctx: Ctx, name: string, lang: NonJsLang): void {
  const cands = [name];
  if (lang === "py" && !name.includes(".")) cands.push(`${name}.py`, `${name}/__init__.py`);
  if (lang === "rb" && !name.includes(".")) cands.push(`${name}.rb`);
  if (lang === "pl" && !name.includes(".")) cands.push(`${name}.pl`);
  for (const c of cands) if (ctx.logical.has(c)) addLogical(ctx, c);
}

function applyNonJs(ctx: Ctx, text: string, lang: NonJsLang): boolean {
  const effect = nonJsEffect(text, lang);
  if (effect.kind === "static") return false;
  // No directory bound: the computed name can be any file, docs and tests included.
  if (effect.kind === "every") widenEvery(ctx);
  else {
    for (const d of effect.dirs) addPrefixDir(ctx, d);
    for (const n of effect.lits) addJoinedName(ctx, n, lang);
  }
  addNative(ctx);
  return true;
}

// The effect of one load argument. An argument that names nothing (a parameter, an unresolved name) can still be any file of
// this directory or above, so it keeps that fallback even when another call restricts to a directory.
function loadEffect(tier: JsTier, fromKey: string, arg: string, text: string, floor = false): void {
  const eff = effectOf(fromKey, arg, text);
  mergeEffect(tier, eff);
  if (eff.t === "none" && strLit(arg.trim()) === undefined) tier.same = true;
  // A shape main did not classify at all kept the hook's own folder: a restriction to one directory keeps it too.
  if (floor && (eff.t === "prefix" || eff.t === "lit")) tier.same = true;
}
function mergeEffect(tier: JsTier, eff: JsEffect): void {
  if (eff.t === "none") return;
  if (eff.t === "same") {
    tier.same = true;
    return;
  }
  if (eff.t === "lit") {
    tier.lits.push(eff.path);
    return;
  }
  if (eff.t === "prefix") {
    if (eff.dir && !tier.dirs.includes(eff.dir)) tier.dirs.push(eff.dir);
    else if (!eff.dir) tier.same = true;
    return;
  }
  if (eff.t === "all") {
    tier.all = true;
    return;
  }
  tier.pkg = true;
  if (eff.tests) tier.tests = true;
  if (eff.flows) tier.flows = true;
}

// A plain identifier is a package name (require(name)), not a file path.
// The names a file binds to require, or to the result of createRequire(...): a call through one loads like require.
// An assignment anywhere counts (`let r; r = require`), so do aliases of aliases (up to three deep) and require.bind(...).
// Back from a call to the start of its statement: a ; ends it, a newline does too unless the line before ends with an operator or the
// line after starts with one (the usual wrap of a long statement). Past this many characters the statement is unreadable.
function statementStart(text: string, at: number): { from: number; overflow: boolean } {
  let from = at;
  const floor = Math.max(0, at - 3000);
  while (from > floor && text[from - 1] !== ";") {
    // The { of a block (after ), =>, try, else, do, finally) opens a new statement: the head before it is not part of this one.
    if (text[from - 1] === "{" && /(?:\)|=>|\b(?:try|else|do|finally))\s*$/.test(text.slice(Math.max(0, from - 40), from - 1))) break;
    if (text[from - 1] === "\n") {
      const prev = text.slice(Math.max(0, from - 200), from - 1).trimEnd();
      const next = text.slice(from, from + 40).trimStart()[0] ?? "";
      if (!/[=(,+\-*/?:&|{[]$/.test(prev) && !/[.?:&|+]/.test(next)) break;
    }
    from--;
  }
  return { from, overflow: from === floor && floor > 0 };
}

function loaderNames(text: string): string[] {
  const id = "[A-Za-z_$][\\w$]*";
  const names = new Set<string>();
  jsStep(text.length);
  for (const m of text.matchAll(new RegExp(`(?<![\\w$.])(${id})\\s*=\\s*(?:module\\s*\\.\\s*)?require\\b(?!\\s*\\()(?!\\s*\\.\\s*(?!bind\\b))`, "g"))) names.add(m[1]!);
  // name = ...createRequire(...): walk back from each call to the start of its statement, whatever the length of what lies between.
  for (const maker of createRequireNames(text)) {
    jsStep(text.length); // one whole-text scan per createRequire alias
    for (const m of text.matchAll(new RegExp(`(?<![\\w$])${maker.replace(/\$/g, "\\$")}\\s*\\(`, "g"))) {
      const { from, overflow } = statementStart(text, m.index ?? 0);
      const stmt = text.slice(from, m.index ?? 0);
      // Every identifier assigned in the statement may be the loader (`const r = (other = 1, make(f))`).
      for (const b of stmt.matchAll(new RegExp(`(?<![\\w$.])(${id})\\s*=(?!=)`, "g"))) names.add(b[1]!);
      if (overflow) loaderOverflow = true; // a statement too long to read: the file widens, whatever was found in it
    }
  }
  // name = other: one scan builds the edges, then three rounds walk them, so a thousand aliases cost one pass.
  const edges = new Map<string, string[]>();
  jsStep(text.length);
  for (const m of text.matchAll(new RegExp(`(?<![\\w$.])(${id})\\s*=\\s*(${id})(?![\\w$])(?!\\s*[(.])`, "g"))) {
    const list = edges.get(m[2]!);
    if (list) list.push(m[1]!);
    else edges.set(m[2]!, [m[1]!]);
  }
  let frontier = [...names];
  for (let round = 0; round < 3 && frontier.length; round++) {
    const next: string[] = [];
    for (const n of frontier) for (const to of edges.get(n) ?? []) if (!names.has(to)) { names.add(to); next.push(to); }
    frontier = next;
  }
  return [...names];
}
let loaderOverflow = false;

// createRequire and its renamed destructured binding (const { createRequire: cr } = require("module")).
function createRequireNames(text: string): string[] {
  const out = new Set<string>(["createRequire"]);
  for (const m of text.matchAll(/\bcreateRequire\s*:\s*([A-Za-z_$][\w$]*)/g)) out.add(m[1]!);
  return [...out];
}

// What a name is bound to: its initializers and later assignments, up to the end of the statement. A line that continues the
// expression (a leading + . ? : & |, or a trailing operator) belongs to it; `+=` also reads the unknown left side.
function bindingsOf(name: string): string[] {
  const c = cls;
  if (!c) return [];
  const hit = c.bind.get(name);
  if (hit) return hit;
  const text = c.text;
  const out: string[] = [];
  const re = new RegExp(`(?:\\b(?:const|let|var)\\s+|(?<![\\w$.]))${name.replace(/\$/g, "\\$")}\\s*(\\+|\\|\\||\\?\\?|&&)?=(?![=>])`, "g");
  for (const m of text.matchAll(re)) {
    let start = (m.index ?? 0) + m[0].length;
    while (start < text.length && /\s/.test(text[start]!)) start++;
    let depth = 0;
    let quote: string | null = null;
    let i = start;
    for (; i < text.length; i++) {
      const ch = text[i]!;
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") quote = ch;
      else if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") {
        if (depth === 0) break;
        depth--;
      } else if (depth === 0 && (ch === ";" || ch === ",")) break;
      else if (depth === 0 && ch === "\n") {
        const before = /[+\-*/?:&|.,=(]\s*$/.test(text.slice(start, i));
        const after = /^\s*[+.?:&|]/.test(text.slice(i + 1, i + 40));
        if (!before && !after) break;
      }
    }
    const init = text.slice(start, i).trim();
    if (init) out.push(m[1] === "+" ? `__prev + ${init}` : init);
  }
  c.bind.set(name, out);
  return out;
}

// One classify call's view of the file: the path-module names, and the bindings it has already read. A name is read once,
// a name met again while it is being read counts for nothing more, and past this many names the answer is the package.
type FnDef = { fname?: string; alias?: string; params: string[]; kind: "named" | "export" | "anon" | "method"; destructured: string; esm?: boolean };
type ClsCtx = { text: string; raw: string; mods: Set<string>; fns: Set<string>; bind: Map<string, string[]>; memo: Map<string, JsEffect>; visiting: Set<string>; steps: number; fold?: Map<string, FoldKind>; foldSteps?: number; quoted?: Set<string>; expOnly?: boolean; defs?: FnDef[]; refs?: Map<string, { calls: string[]; other: boolean; exported: boolean }>; defSteps: number };
let cls: ClsCtx | undefined;
const BIND_STEPS = 200;
const WIDE: JsEffect = { t: "pkg", tests: true, flows: true };

function combineEffects(effects: JsEffect[]): JsEffect {
  if (effects.length === 0 || effects.every((e) => e.t === "none")) return { t: "none" };
  if (effects.some((e) => e.t === "all")) return { t: "all" };
  const wide = effects.filter((e): e is Extract<JsEffect, { t: "pkg" }> => e.t === "pkg");
  if (wide.length) return { t: "pkg", tests: wide.some((e) => e.tests), flows: wide.some((e) => e.flows) };
  // A restriction to a directory stands only when every one restricts the same way; one that names nothing or a different
  // directory leaves the whole package possible.
  const first = JSON.stringify(effects[0]);
  if (effects.every((e) => JSON.stringify(e) === first)) return effects[0]!;
  return { t: "all" };
}

function nameEffect(fromKey: string, name: string, depth: number): JsEffect {
  const c = cls;
  if (!c) return { t: "none" };
  const key = `${fromKey}\0${name}`; // the same name read from another base is another answer
  const hit = c.memo.get(key);
  if (hit) return hit;
  if (c.visiting.has(key)) return { t: "none" };
  if (++c.steps > BIND_STEPS || depth >= 8) return WIDE;
  c.visiting.add(key);
  let eff: JsEffect;
  try {
    eff = nameEffectScan(fromKey, name, depth);
  } finally {
    c.visiting.delete(key);
  }
  c.memo.set(key, eff);
  return eff;
}

function nameEffectScan(fromKey: string, name: string, depth: number): JsEffect {
  const c = cls!;
  const n = name.replace(/\$/g, "\\$");
  // A name taken out of a structure or a loop (`const { p } = o`, `for (const p of list)`, `catch (p)`) is data the scan cannot follow.
  if (new RegExp(`\\b(?:const|let|var)\\s*[{\\[][^;=]*?(?<![\\w$.])${n}(?![\\w$])[^;=]*?[}\\]]\\s*=|\\bfor\\s*\\(\\s*(?:const|let|var)\\s+${n}\\s+(?:of|in)\\b|(?<![\\w$.])catch\\s*\\(\\s*${n}\\s*\\)`).test(c.text)) return WIDE;
  const effects = bindingsOf(name).map((init) => effectOf(fromKey, init, "", depth + 1));
  // A parameter that is also assigned still gets the arguments of its function's calls.
  const param = paramEffect(fromKey, name, depth);
  if (param.t !== "none" || effects.length === 0) effects.push(param);
  return combineEffects(effects);
}

// Every function-like construct of the file with its parameter names, found once: declarations, function expressions, arrows,
// and method shorthand. `kind` says how the function can be reached: by its own name, as an export, or not by a name at all.
function fnDefs(): FnDef[] {
  const c = cls!;
  if (c.defs) return c.defs;
  const text = c.text;
  const defs: FnDef[] = [];
  const parse = (list: string): { params: string[]; destructured: string } => {
    const params: string[] = [];
    let destructured = "";
    for (const raw of splitTop(list, ",")) {
      const x = raw.trim().replace(/^\.\.\./, "");
      if (/^[{[]/.test(x)) {
        destructured += ` ${x}`;
        params.push("");
      } else params.push(x.replace(/\s*=.*$/s, "").trim());
    }
    return { params, destructured };
  };
  const heads = (at: number) => text.slice(Math.max(0, at - 80), at);
  const stored = (at: number): { fname?: string; kind: FnDef["kind"] } => {
    const before = heads(at);
    const bound = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?$/.exec(before);
    if (bound) return { fname: bound[1]!, kind: "named" };
    // exports.h = f, exports["h"] = f: the function is reached through the export.
    if (/(?:\bexports|\bmodule\s*\.\s*exports)(?:\s*\.\s*[\w$]+|\s*\[[^\]\n]{0,80}\])?\s*=\s*(?:async\s*)?$/.test(before) || /\bexport\s+default\s+\(\s*(?:async\s*)?$/.test(before)) return { kind: "export" };
    return { kind: "anon" };
  };
  // function name?(params): the list is read balanced, so a default such as y = String(1) does not end it.
  for (const m of text.matchAll(/\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)?\s*\(/g)) {
    const list = argsOf(text, (m.index ?? 0) + m[0].length - 1);
    if (list === undefined) continue;
    const { params, destructured } = parse(list);
    const own = stored(m.index ?? 0);
    // `const go = function inner(x) {}` is reached as go; a bare `function go(x) {}` as go.
    // The inner name is a second way in: its recursive calls are calls of this function too.
    // `exports.h = function g(n) {}` is reached through the export, as the unnamed form is; its own name only reaches its recursive calls.
    if (m[1] && own.kind === "export") defs.push({ params, kind: "export", destructured });
    else if (m[1] && own.kind === "named") defs.push({ fname: own.fname, alias: m[1], params, kind: "named", destructured, esm: /\bexport\s+(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s*)?$/.test(heads(m.index ?? 0)) }); // export const x = function inner(n): an ES module export
    else if (m[1]) defs.push({ fname: m[1], params, kind: "named", destructured, esm: /\bexport\s+(?:default\s+)?(?:async\s+)?$/.test(heads(m.index ?? 0)) }); // export function go: its own direct calls are read
    else defs.push({ ...own, params, destructured });
  }
  // (params) => and name =>: for the parenthesized form the list is found by matching the ) backwards.
  for (const m of text.matchAll(/=>/g)) {
    const at = m.index ?? 0;
    let j = at;
    while (j > 0 && /\s/.test(text[j - 1]!)) j--;
    let list = "";
    let start = j;
    if (text[j - 1] === ")") {
      let depth = 0;
      let k = j - 1;
      for (; k >= 0 && j - k < 1500; k--) {
        if (text[k] === ")") depth++;
        else if (text[k] === "(" && --depth === 0) break;
      }
      if (k < 0 || depth !== 0) continue;
      list = text.slice(k + 1, j - 1);
      start = k;
    } else {
      const idm = /([A-Za-z_$][\w$]*)$/.exec(text.slice(Math.max(0, j - 80), j));
      if (!idm || /[\w$.]$/.test(text.slice(Math.max(0, j - 80), j - idm[0].length))) continue;
      list = idm[1]!;
      start = j - idm[1]!.length;
    }
    const { params, destructured } = parse(list);
    defs.push({ ...stored(/\basync\s+$/.test(text.slice(Math.max(0, start - 8), start)) ? start - 6 : start), params, destructured });
    const last = defs[defs.length - 1]!;
    if (last.kind === "named" && /\bexport\s+(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s*)?$/.test(heads(start))) last.esm = true;
  }
  for (const m of text.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (/^(?:if|for|while|switch|catch|with|function|return|else|do)$/.test(m[1]!)) continue;
    if (/\bfunction\s*\*?\s*$/.test(heads(m.index ?? 0))) continue;
    // A method definition starts a member: after { } , ; a newline, or static/async/get/set. A call nested in other calls does not.
    if (!/(?:^|[{},;\n]|\b(?:static|async|get|set))\s*$/.test(heads(m.index ?? 0).slice(-30))) continue;
    const list = argsOf(text, (m.index ?? 0) + m[0].length - 1);
    if (list === undefined || list.length > 2000) continue;
    const after = text.slice((m.index ?? 0) + m[0].length + list.length + 1, (m.index ?? 0) + m[0].length + list.length + 20);
    if (!/^\s*\{/.test(after)) continue;
    const { params, destructured } = parse(list);
    defs.push({ params, kind: "method", destructured });
  }
  c.defs = defs;
  return defs;
}

// The references to every function name that has a definition: its direct calls (with their argument lists) and whether anything
// else mentions it (an alias, a member call, call/apply). A reference that only exports it (`exports.go = go`) is its own flag.
// One pass over the file reads them all.
function refsOf(fname: string): { calls: string[]; other: boolean; exported: boolean } {
  const c = cls!;
  if (!c.refs) {
    const names = new Set<string>();
    for (const d of fnDefs()) {
      if (d.fname) names.add(d.fname);
      if (d.alias) names.add(d.alias);
    }
    const refs = new Map<string, { calls: string[]; other: boolean; exported: boolean }>();
    for (const n of names) refs.set(n, { calls: [], other: false, exported: false });
    const text = c.text;
    for (const m of text.matchAll(/(?<![\w$])[A-Za-z_$][\w$]*(?![\w$])/g)) {
      const out = refs.get(m[0]);
      if (!out || out.other) continue;
      const at = m.index ?? 0;
      const before = text.slice(Math.max(0, at - 40), at);
      if (/\bfunction\s*\*?\s*$/.test(before)) continue; // its own declaration
      if (/\b(?:const|let|var)\s+$/.test(before)) continue; // its own binding
      if (/\.\s*$/.test(before)) {
        // exports.go = ... names an export, not a use; any other member (o.go(x)) can reach the function.
        if (/(?:\bexports|\bmodule\s*\.\s*exports)\s*\.\s*$/.test(before) && /^\s*=(?!=)/.test(text.slice(at + m[0].length, at + m[0].length + 4))) out.exported = true;
        else out.other = true;
        continue;
      }
      const call = /^\s*\(/.exec(text.slice(at + m[0].length, at + m[0].length + 8));
      if (!call) {
        if (/(?:\bexports|\bmodule\s*\.\s*exports)(?:\s*\.\s*[\w$]+)?\s*=\s*$/.test(before) || /\bexport\s*\{[^}]*$/.test(before)) out.exported = true;
        else out.other = true;
        continue;
      }
      const args = argsOf(text, at + m[0].length + call[0].length - 1);
      if (args === undefined || out.calls.length >= 50) out.other = true;
      else out.calls.push(args);
    }
    c.refs = refs;
  }
  return c.refs.get(fname) ?? { calls: [], other: false, exported: false };
}

// An export the file also calls (exports.go(x), module.exports(x), require(__filename).go(x)) is called from here with whatever it is given.
function callsOwnExport(): boolean {
  return /(?:\bexports|\bmodule\s*\.\s*exports)(?:\s*\.\s*[\w$]+)?\s*\(|\brequire\s*\(\s*__filename\s*\)/.test(cls!.text);
}

// A parameter names nothing until its function is called. A function reached only by direct calls takes the arguments of those
// calls; one reached any other way (an alias, a member, call/apply, an IIFE, a callback, a method, a destructured parameter) can be
// handed anything, so the load widens to the package. An exported function nobody calls here names nothing; one the file calls
// through its export is read as a call from anywhere.
function paramEffect(fromKey: string, name: string, depth: number): JsEffect {
  const c = cls!;
  const effects: JsEffect[] = [];
  const done = new Set<string>();
  for (const def of fnDefs()) {
    const at = def.params.indexOf(name);
    const hidden = def.destructured !== "" && new RegExp(`(?<![\\w$.])${name.replace(/\$/g, "\\$")}(?![\\w$])`).test(def.destructured);
    if (at < 0 && !hidden) continue;
    // One name can match thousands of definitions (a minified bundle): past this many the answer is the package.
    if (++c.defSteps > BIND_STEPS) return WIDE;
    if (hidden || def.kind === "method") {
      effects.push(WIDE);
      continue;
    }
    if (def.kind === "export") {
      if (callsOwnExport()) effects.push(WIDE);
      else c.expOnly = true; // released only because nothing here calls the export: a file that requires this one is read in widenJsScan
      continue;
    }
    if (def.kind === "anon" || !def.fname) {
      effects.push(WIDE);
      continue;
    }
    const key = `${def.fname}:${at}`;
    if (done.has(key)) continue;
    done.add(key);
    if (def.esm) c.expOnly = true; // an ES module export: a file that imports this one can call it with any value
    const refs = refsOf(def.fname);
    const inner = def.alias ? refsOf(def.alias) : { calls: [] as string[], other: false, exported: false };
    if (refs.other || inner.other) {
      effects.push(WIDE);
      continue;
    }
    if ((refs.exported || inner.exported) && callsOwnExport()) effects.push(WIDE);
    for (const args of [...refs.calls, ...inner.calls]) {
      const arg = splitTop(args, ",")[at];
      if (arg !== undefined && arg.trim()) effects.push(effectOf(fromKey, arg, "", depth + 1));
    }
  }
  return combineEffects(effects);
}

function effectOf(fromKey: string, expr: string, _text = "", depth = 0): JsEffect {
  const t = expr.trim();
  if (/^[A-Za-z_$][\w$]*$/.test(t)) return nameEffect(fromKey, t, depth);
  // A property of a name (`o.p`) is what the name holds: a parameter's call-site arguments, a bound object.
  if (/^[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)+$/.test(t)) {
    const root = /^[A-Za-z_$][\w$]*/.exec(t)![0];
    if (root !== "process" && root !== "__dirname" && root !== "__filename" && root !== "module" && root !== "exports") return nameEffect(fromKey, root, depth);
  }
  if (!t || strLit(t) !== undefined) return { t: "none" };
  // A decode of a value the file spells (a literal, a name built from literals) names no file in the text: it can be any file, docs included.
  // A decode of anything else keeps the package tier.
  if (DECODE_WORD.test(t)) return decodesKnown(t) ? { t: "all" } : { t: "pkg", tests: true, flows: true };
  const call = matchCall(t);
  // A join or resolve is a path call when its receiver is the path module (`path`, `path?.join`, `(path).join`,
  // require("path/win32").join, a destructured join). Any other join is a string built by joining pieces: when every piece is a
  // literal it is that string, otherwise it can name any file, docs included.
  if (call && isJoinCallee(call.callee)) {
    const callee = call.callee.replace(/\s+/g, "").replace(/\?\./g, ".").replace(/\(([A-Za-z_$][\w$]*)\)/g, "$1");
    if (isPathCallee(callee)) return effectOfJoin(fromKey, call.args, isResolveCallee(callee));
    const exact = literalJoin(callee, call.args);
    if (exact !== undefined) {
      const walked = applySegs(parentParts(fromKey), exact);
      const path = walked.escape ? "" : walked.parts.join("/");
      return path ? { t: "lit", path } : { t: "none" };
    }
    return { t: "all" };
  }
  if (t.includes("+") || t.startsWith("`")) return effectOfPlus(fromKey, t);
  if (/[([`]/.test(t)) return { t: "pkg", tests: true, flows: true };
  return { t: "none" };
}

// The callee of a join or resolve call is the path module: a name bound to it, a destructured join or resolve, or a require of it.
function isPathCallee(callee: string): boolean {
  const c = cls;
  const rm = /^require\((["'`])(?:node:)?path(?:\/(?:posix|win32))?\1\)\.(?:(?:posix|win32)\.)?(?:join|resolve)$/.test(callee);
  if (rm) return true;
  if (!c) return false;
  const bare = /^([A-Za-z_$][\w$]*)$/.exec(callee);
  if (bare) return c.fns.has(bare[1]!);
  const member = /^([A-Za-z_$][\w$]*)\.(?:(?:posix|win32)\.)?(?:join|resolve)$/.exec(callee);
  return !!member && (c.mods.has(member[1]!) || c.fns.has(member[1]!));
}

// `["./do", "cs/x.js"].join("")`: the string a join of literals makes, when every piece is a literal.
function literalJoin(callee: string, argsSrc: string): string | undefined {
  if (!callee.endsWith(".join")) return undefined;
  const recv = callee.slice(0, -5);
  if (!recv.startsWith("[") || !recv.endsWith("]")) return undefined;
  const parts: string[] = [];
  for (const el of splitTop(recv.slice(1, -1), ",")) {
    if (!el.trim()) continue;
    const lit = strLit(el.trim());
    if (lit === undefined) return undefined;
    parts.push(lit);
  }
  const sep = argsSrc.trim() ? strLit(firstArg(argsSrc).trim()) : ",";
  return sep === undefined ? undefined : parts.join(sep);
}

function isJoinCallee(callee: string): boolean {
  return /(?:^|\.)(?:posix\.)?(?:join|resolve)$/.test(callee.replace(/\s+/g, ""));
}

function isResolveCallee(callee: string): boolean {
  return /(?:^|\.)(?:posix\.)?resolve$/.test(callee.replace(/\s+/g, ""));
}

// path.resolve with no absolute anchor is cwd-relative. npm runs install at the package root.
function effectOfJoin(fromKey: string, argsSrc: string, fromCwd: boolean): JsEffect {
  const args = splitTop(argsSrc, ",").map((a) => a.trim()).filter((a) => a.length > 0 && !a.startsWith("{"));
  const base = parentParts(fromKey);
  let parts = fromCwd ? [] : [...base];
  let escaped = false;
  let anchored = fromCwd;
  for (let i = 0; i < args.length; i++) {
    const bits = splitTop(args[i]!, "+").map((s) => s.trim()).filter(Boolean);
    let k = 0;
    for (; k < bits.length; k++) {
      const bit = bits[k]!;
      if (bit === "__dirname" || bit === "__filename" || isPkgRootExpr(bit)) {
        parts = bit === "__dirname" || bit === "__filename" ? [...base] : [];
        escaped = false;
        anchored = true;
        continue;
      }
      const lit = strLit(bit);
      if (lit === undefined) break;
      anchored = true;
      const walked = applySegs(parts, lit);
      parts = walked.parts;
      if (walked.escape) escaped = true;
    }
    if (k < bits.length) {
      const tail = [bits.slice(k).join("+"), ...args.slice(i + 1)].filter(Boolean).join("+");
      return finishDynamic(base, parts, escaped, tail, anchored);
    }
    // A join argument that is only an absolute string discards the path so far.
    const only = strLit(args[i]!.trim());
    if (only !== undefined && (only.startsWith("/") || /^[A-Za-z]:/.test(only))) {
      parts = applySegs([], only).parts;
      escaped = true;
    }
  }
  if (escaped) return { t: "none" };
  const path = parts.join("/");
  return path ? { t: "lit", path } : { t: "none" };
}

function effectOfPlus(fromKey: string, expr: string): JsEffect {
  const t = expr.trim();
  if (t.startsWith("`") && t.endsWith("`") && t.length >= 2) {
    const body = t.slice(1, -1);
    const cut = body.indexOf("${");
    if (cut < 0) {
      const walked = applySegs(parentParts(fromKey), body);
      if (walked.escape) return { t: "none" };
      const path = walked.parts.join("/");
      return path ? { t: "lit", path } : { t: "none" };
    }
    const head = body.slice(0, cut);
    const walked = applySegs(parentParts(fromKey), head);
    return finishDynamic(parentParts(fromKey), walked.parts, walked.escape, body.slice(cut), head.length > 0);
  }
  const base = parentParts(fromKey);
  const bits = splitTop(t, "+").map((s) => s.trim()).filter(Boolean);
  let parts = [...base];
  let escaped = false;
  let sawDir = false;
  let anchored = false;
  let i = 0;
  for (; i < bits.length; i++) {
    const bit = bits[i]!;
    if (bit === "__dirname" || bit === "__filename" || isPkgRootExpr(bit)) {
      parts = bit === "__dirname" || bit === "__filename" ? [...base] : [];
      escaped = false;
      sawDir = true;
      anchored = true;
      continue;
    }
    const lit = strLit(bit);
    if (lit === undefined) break;
    anchored = true;
    // `__dirname + '/lib/a.js'` is a separator. A leading slash with no __dirname is absolute.
    if (!sawDir && (lit.startsWith("/") || /^[A-Za-z]:/.test(lit))) {
      parts = applySegs([], lit).parts;
      escaped = true;
      continue;
    }
    const walked = applySegs(parts, lit);
    parts = walked.parts;
    if (walked.escape) escaped = true;
  }
  if (i >= bits.length) {
    if (escaped) return { t: "none" };
    const path = parts.join("/");
    return path ? { t: "lit", path } : { t: "none" };
  }
  return finishDynamic(base, parts, escaped, bits.slice(i).join("+"), anchored);
}

// A prefix that stays inside the file's directory widens to that directory.
// `..` or an escaped prefix widens to the package, docs excluded.
function finishDynamic(base: string[], parts: string[], escaped: boolean, tail: string, anchored: boolean): JsEffect {
  // A tail that is, or reads a name bound to, a value built from literals or decoded names no file in the text: it can be any file, docs included.
  if (tailFolds(tail)) return { t: "all" };
  const danger = tailDanger(tail);
  if (escaped || danger.dotdot) return { t: "pkg", tests: !danger.one, flows: !danger.one };
  const dir = parts.join("/");
  const b = base.join("/");
  const left = b.length > 0 && dir !== b && !dir.startsWith(`${b}/`);
  if (!danger.one) {
    // No literal directory was consumed, so this is not the root prefix. Docs stay out.
    // A nested tail under the package root can name docs. One that already left this
    // file's directory stays on the package-minus-docs tier.
    if (left || !anchored) return { t: "pkg", tests: true, flows: true };
    if (!dir) return { t: "all" };
    return { t: "prefix", dir };
  }
  if (left) return { t: "pkg", tests: dirHits(dir, "test"), flows: dirHits(dir, "flow") };
  if (dir === b) return { t: "same" };
  return { t: "prefix", dir };
}

type FoldKind = "lit" | "fold" | "other";
// What main read as a decode in a load argument; a decode of a value the file does not spell is still only the package tier.
const DECODE_WORD = /Buffer\.from\s*\(|\bbase64\b|\batob\s*\(/;
const FOLD_BINDINGS = 50;
// A value's text split into its string and template literals (counted), the code around them, and the holes of templates.
function foldShape(t: string): { lits: number; rest: string; holes: string[] } | undefined {
  const rest: string[] = [];
  let lits = 0;
  const holes: string[] = [];
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (c !== "'" && c !== '"' && c !== "`") {
      rest.push(c);
      continue;
    }
    lits++;
    rest.push(" ");
    let j = i + 1;
    for (; j < t.length && t[j] !== c; j++) {
      if (t[j] === "\\") j++;
      else if (c === "`" && t[j] === "$" && t[j + 1] === "{") {
        let d = 0;
        let k = j + 1;
        for (; k < t.length; k++) {
          if (t[k] === "{") d++;
          else if (t[k] === "}" && --d === 0) break;
        }
        if (k >= t.length) return undefined;
        holes.push(t.slice(j + 2, k));
        j = k;
      }
    }
    if (j >= t.length) return undefined;
    i = j;
  }
  return { lits, rest: rest.join(""), holes };
}
// The text of one quoted string, an escaped quote included; undefined for anything else.
function plainLit(t: string): string | undefined {
  const q = t[0];
  if ((q !== '"' && q !== "'") || t.length < 2 || t[t.length - 1] !== q) return undefined;
  for (let i = 1; i < t.length - 1; i++) {
    if (t[i] === "\\") i++;
    else if (t[i] === q) return undefined;
  }
  return t.slice(1, -1);
}
// The quoted strings of the file's own text, read once per classify. The kept text writes a plain template as a quoted string, so a
// value the file spells only as a template is not in this set. A line that does not close its quote is skipped to its end.
function quotedStrings(): Set<string> {
  const c = cls!;
  if (c.quoted) return c.quoted;
  const set = new Set<string>();
  const raw = c.raw;
  for (let i = 0; i < raw.length; i++) {
    const q = raw[i];
    if (q !== '"' && q !== "'") continue;
    let j = i + 1;
    for (; j < raw.length && raw[j] !== q && raw[j] !== "\n"; j++) if (raw[j] === "\\") j++;
    if (raw[j] === q) set.add(raw.slice(i + 1, j));
    i = j;
  }
  c.quoted = set;
  return set;
}
// The first arguments of the decodes (Buffer.from(x), atob(x)) in a text.
function decodeArgs(t: string): string[] {
  const out: string[] = [];
  for (const m of t.matchAll(/(?<![\w$.])(?:Buffer\s*\.\s*from|atob)\s*\(/g)) {
    const args = argsOf(t, (m.index ?? 0) + m[0].length - 1);
    if (args !== undefined) out.push(firstArg(args).trim());
  }
  return out;
}
// A decode of a literal or of a name built from literals: the value is not in the text.
function decodesKnown(t: string): boolean {
  return decodeArgs(t).some((a) => foldKind(a, 0) !== "other");
}
const FOLD_WORDS = new Set(["join", "concat"]);
function foldKind(init: string, depth: number, prevOk = false): FoldKind {
  const t = init.trim();
  const plain = plainLit(t);
  // A plain template reads as a quoted string in the kept text; the file's own text tells whether the value is spelled as a quoted string.
  if (plain !== undefined) return !cls || quotedStrings().has(plain) ? "lit" : "fold";
  if (/^[A-Za-z_$][\w$]*$/.test(t)) return nameFoldKind(t, depth + 1);
  if (DECODE_WORD.test(t)) {
    const args = decodeArgs(t);
    if (args.length > 0) return args.some((a) => foldKind(a, depth + 1) !== "other") ? "fold" : "other";
  }
  const shape = foldShape(t);
  if (!shape) return "fold";
  // Only a fold operator builds a value: a + , a template with a substitution, a join or a concat. An array, a call or an index of literals is not one.
  if (!/\+/.test(shape.rest) && shape.holes.length === 0 && !/\.\s*(?:join|concat)\s*\(/.test(shape.rest)) return "other";
  const ids: string[] = [];
  for (const h of shape.holes) {
    const hole = h.trim();
    if (plainLit(hole) !== undefined) continue;
    if (!/^[A-Za-z_$][\w$]*$/.test(hole)) return "other";
    ids.push(hole);
  }
  for (const m of shape.rest.matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*/g)) {
    if (FOLD_WORDS.has(m[0])) continue;
    // += on a value that is not known reads an unknown left side.
    if (m[0] === "__prev") {
      if (!prevOk) return "other";
      continue;
    }
    ids.push(m[0]);
  }
  const word = shape.rest.replace(/(?<![\w$])[A-Za-z_$][\w$]*/g, " ").replace(/\.\s*(?:join|concat)\b/g, " ");
  if (!/^[\s+,.()[\]\d]*$/.test(word)) return "other";
  let named = false;
  for (const id of ids) {
    const k = nameFoldKind(id, depth + 1);
    if (k === "other") return "other";
    if (k === "fold") named = true;
  }
  return shape.lits > 0 || named ? "fold" : "other";
}
function nameFoldKind(name: string, depth: number): FoldKind {
  const c = cls;
  if (!c) return "other";
  const memo = (c.fold ??= new Map());
  const hit = memo.get(name);
  if (hit) return hit;
  // Past the budget the answer is the closed one.
  if (depth > 6 || (c.foldSteps = (c.foldSteps ?? 0) + 1) > BIND_STEPS) return "fold";
  memo.set(name, "other");
  const inits = bindingsOf(name);
  let kind: FoldKind;
  if (inits.length > FOLD_BINDINGS) kind = "fold";
  else {
    const base = inits.filter((i) => !i.startsWith("__prev + ")).map((i) => foldKind(i, depth));
    const prevOk = base.length > 0 && base.every((k) => k !== "other");
    const kinds = [...base, ...inits.filter((i) => i.startsWith("__prev + ")).map((i) => foldKind(i, depth, prevOk))];
    kind = kinds.includes("fold") ? "fold" : inits.length > 0 && kinds.every((k) => k === "lit") ? "lit" : "other";
  }
  memo.set(name, kind);
  return kind;
}
// True when the tail of a computed path reads a name whose value is built from literals (a join, a +, a template) or decoded. A text the
// scan cannot split reads as folded when `closed`, and as not folded otherwise.
function tailFolds(tail: string, closed = true): boolean {
  const shape = foldShape(tail);
  if (!shape) return closed;
  const ids = shape.holes.flatMap((h) => h.match(/(?<![\w$.])[A-Za-z_$][\w$]*/g) ?? []);
  ids.push(...(shape.rest.match(/(?<![\w$.])[A-Za-z_$][\w$]*/g) ?? []));
  return ids.some((id) => nameFoldKind(id, 0) === "fold");
}

function tailDanger(tail: string): { one: boolean; dotdot: boolean } {
  const strings = tail.match(/['"][^'"]*['"]/g) ?? [];
  const bare = tail.replace(/['"][^'"]*['"]/g, "");
  const dotdot = bare.includes("..") || strings.some((s) => s.includes(".."));
  // `@scope/name` is a package specifier. Its slash is not a path segment.
  const slash = bare.includes("/") || strings.some((s) => pathSlash(s.slice(1, -1)));
  return { one: !dotdot && !slash, dotdot };
}

function pathSlash(body: string): boolean {
  if (!body.includes("/")) return false;
  if (body.startsWith("/") || body.startsWith(".") || body.includes("..")) return true;
  return !/^@[^/]+\/[^/]+$/.test(body);
}

function dirHits(dir: string, kind: "test" | "flow"): boolean {
  const parts = dir.split("/");
  if (kind === "flow") {
    for (let i = 0; i < parts.length; i++) {
      if (parts[i]!.toLowerCase() === ".github" && parts[i + 1]?.toLowerCase() === "workflows") return true;
    }
    return false;
  }
  return parts.some((part) => {
    const p = part.toLowerCase();
    return p === "test" || p === "tests" || p === "__tests__";
  });
}

function parentParts(logical: string): string[] {
  const dir = parentDir(logical);
  return dir ? dir.split("/") : [];
}

function applySegs(parts: string[], rel: string): { parts: string[]; escape: boolean } {
  const next = [...parts];
  let escape = false;
  for (const seg of rel.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (next.length === 0) escape = true;
      else next.pop();
      continue;
    }
    next.push(seg);
  }
  return { parts: next, escape };
}

function strLit(expr: string): string | undefined {
  const t = expr.trim();
  if (t.length < 2) return undefined;
  const q = t[0];
  if ((q !== "'" && q !== '"') || t[t.length - 1] !== q) return undefined;
  if (t.slice(1, -1).includes(q!)) return undefined;
  return t.slice(1, -1);
}

function splitTop(src: string, sep: "," | "+"): string[] {
  jsStep(src.length + 1);
  const out: string[] = [];
  let cur = "";
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quote) {
      cur += c;
      if (c === "\\") {
        cur += src[i + 1] ?? "";
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      cur += c;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      depth++;
      cur += c;
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      depth--;
      cur += c;
      continue;
    }
    if (c === sep && depth === 0) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

function firstArg(args: string): string {
  return splitTop(args, ",")[0] ?? "";
}

function argsOf(text: string, paren: number): string | undefined {
  if (text[paren] !== "(") return undefined;
  if (text.length >= ARGS_INDEX_FROM) {
    // A long text is read through an index once its reads have added up to its length, and by a scan before that. The charge is the same either
    // way (the span returned, one step for an unclosed group), so the answer never depends on whether an index was there; the scans a text gets
    // before it is indexed are bounded by its length.
    const index = indexedClose(text);
    if (index) {
      const close = index[paren + 1]!;
      jsStep(close < 0 ? 1 : close - paren + 1);
      return close < 0 ? undefined : text.slice(paren + 1, close);
    }
    const found = argsScan(text, paren);
    jsStep(found === undefined ? 1 : found.length + 2);
    noteRead(text, found === undefined ? text.length - paren : found.length + 2);
    return found;
  }
  const found = argsScan(text, paren);
  jsStep(found === undefined ? text.length - paren : found.length + 2);
  return found;
}
function argsScan(text: string, paren: number): string | undefined {
  let depth = 0;
  let quote: string | null = null;
  for (let i = paren; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return text.slice(paren + 1, i);
    }
  }
  return undefined;
}
// A long text that is read again and again is indexed: close[i] is where the group that is open at i (read with strings skipped) closes, or -1
// when it never does. A call then reads its arguments in constant time, so thousands of unclosed or nested calls in one file cost one pass, not
// one pass each. A text is indexed only once the reads it has had add up to more than its length (a text read once or twice, such as the long
// argument being decoded, is scanned and never indexed), so a temporary text cannot push the file's own index out; the indexes kept are capped
// by their total length, and all of them are dropped at the end of each file.
const ARGS_INDEX_FROM = 2048;
const INDEX_CHARS_MAX = 16_000_000;
const NOTE_CHARS_MAX = 64_000_000;
// Both tables are keyed by the string itself: a lookup hashes it once (the hash stays with the string) and compares content only against an equal
// hash, so the several same-length copies of one file the scan builds (strings blanked, backticks turned to spaces) are never compared character
// by character. The newest entry is last; the oldest go first when a cap is passed.
const parenIndexes = new Map<string, Int32Array>();
const readNotes = new Map<string, number>(); // the characters scanned in a text that has no index yet
let indexedChars = 0;
let notedChars = 0;
function dropParenIndexes(): void {
  parenIndexes.clear();
  readNotes.clear();
  indexedChars = 0;
  notedChars = 0;
}
function indexedClose(text: string): Int32Array | undefined {
  const close = parenIndexes.get(text);
  if (close) {
    parenIndexes.delete(text);
    parenIndexes.set(text, close); // the newest
  }
  return close;
}
// A scan of `chars` characters of `text` was made without an index: once such reads exceed the text's length, the text gets one.
function noteRead(text: string, chars: number): void {
  const before = readNotes.get(text);
  const spent = (before ?? 0) + chars;
  if (before === undefined) notedChars += text.length;
  readNotes.delete(text);
  if (spent <= text.length || text.length > INDEX_CHARS_MAX) {
    readNotes.set(text, spent);
    while (notedChars > NOTE_CHARS_MAX) {
      const oldest = readNotes.keys().next().value as string;
      readNotes.delete(oldest);
      notedChars -= oldest.length;
    }
    return;
  }
  notedChars -= text.length;
  while (parenIndexes.size > 0 && indexedChars + text.length > INDEX_CHARS_MAX) {
    const oldest = parenIndexes.keys().next().value as string;
    parenIndexes.delete(oldest);
    indexedChars -= oldest.length;
  }
  parenIndexes.set(text, buildParenClose(text));
  indexedChars += text.length;
}
let parenIndexed = 0;
/** Characters indexed so far (the work of the argument index), for tests. */
export function argsIndexedChars(): number {
  return parenIndexed;
}
function buildParenClose(text: string): Int32Array {
  const n = text.length;
  parenIndexed += n;
  const close = new Int32Array(n + 1);
  close[n] = -1;
  // Next unescaped quote of each kind at or after the position being read (-1 when none). A backslash run of odd length escapes the next character.
  const next = { "'": -1, '"': -1, "`": -1 };
  for (let i = n - 1; i >= 0; i--) {
    const c = text.charCodeAt(i);
    if (c === 39 || c === 34 || c === 96) {
      const q = text[i] as "'" | '"' | "`";
      const end = next[q];
      close[i] = end < 0 ? -1 : close[end + 1]!;
      let run = 0;
      while (i - 1 - run >= 0 && text.charCodeAt(i - 1 - run) === 92) run++;
      if (run % 2 === 0) next[q] = i;
    } else if (c === 41) close[i] = i;
    else if (c === 40) {
      const m = close[i + 1]!;
      close[i] = m < 0 ? -1 : close[m + 1]!;
    } else close[i] = close[i + 1]!;
  }
  return close;
}

function matchCall(expr: string): { callee: string; args: string } | undefined {
  jsStep(expr.length + 1);
  const t = expr.trim();
  let quote: string | null = null;
  let depth = 0;
  let open = -1;
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (quote) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      quote = c;
      continue;
    }
    if (c === "(") {
      if (depth === 0) open = i;
      depth++;
    } else if (c === ")") {
      depth--;
      if (depth === 0 && open >= 0 && i === t.length - 1) {
        return { callee: t.slice(0, open).trim(), args: t.slice(open + 1, i) };
      }
      if (depth === 0) open = -1;
    }
  }
  return undefined;
}

function isDocSurface(logical: string): boolean {
  const base = logical.slice(logical.lastIndexOf("/") + 1);
  if (/^readme/i.test(base) || base.toLowerCase().endsWith(".md")) return true;
  for (const part of logical.split("/")) {
    const p = part.toLowerCase();
    if (p === "doc" || p === "docs") return true;
  }
  return false;
}

function isTestSurface(logical: string): boolean {
  const base = logical.slice(logical.lastIndexOf("/") + 1);
  if (/\.(?:test|spec)\./i.test(base)) return true;
  for (const part of logical.split("/")) {
    const p = part.toLowerCase();
    if (p === "test" || p === "tests" || p === "__tests__") return true;
  }
  return false;
}

function isWorkflowSurface(logical: string): boolean {
  const parts = logical.split("/");
  for (let i = 0; i < parts.length; i++) {
    if (parts[i]!.toLowerCase() === ".github" && parts[i + 1]?.toLowerCase() === "workflows") return true;
  }
  return false;
}

function quotedTokens(text: string): string[] {
  const out: string[] = [];
  const re = /(['"])([^'"\\\n]{1,512})\1/g;
  for (const m of text.matchAll(re)) {
    const raw = m[2] ?? "";
    for (const tok of raw.split(/\s+/)) if (tok) out.push(tok);
  }
  return out;
}

// A command string the code executes (the first argument of exec / execSync / execFile / spawn, or the argument after "-c" in the
// args array of a shell; see operandTokens) that runs node names the files it runs. Its words are read as a shell does (quotes group and
// are removed); each command of it (split at `;` `&` `&&` `||` `|` `(` `)`, a backtick and an unquoted newline) is read when node is at
// command position: its first word, after env assignments (X=1), group and if/while keywords, a ${hole}, and the wrappers env (-C dir
// and -S are applied), cross-env, nohup, time, nice, timeout, command, exec and npx, also named by path; or a path ending in /node.
// A shell at that position with -c (`sh -c '...'`, -lc, -euo pipefail -c) is read again on its argument, as is a $(...) or backtick
// substitution inside double quotes. NODE_OPTIONS=... in front of a command (or after export or env) is read as node flags. Then the
// value of -r / --require (spaced or with `=`) and the script are files node resolves from the working directory, as is an --import /
// --loader value that has an extension (those resolve no other) and a --test-reporter value. A known value flag's value is skipped;
// -e / -p / --eval / --print end the read (their argument is code), as does `-` (stdin); after `--` the next word is the script (all of
// them under --test, whose glob, directory or default test surface names the files they match). After a flag this reader does not
// know (it may take a value) and after an expansion alone, every later word is a candidate script: wider, never
// a guess. A relative path (`./evil`, `lib/x`, `./build.config`) is named from the working directory only; a bare name (`build`) as
// the args-array form names it: build.js (a unique name anywhere) and what node resolves from the working directory.
const NODE_VALUE_FLAGS = new Set(["-C", "--conditions", "--env-file", "--env-file-if-exists", "--title", "--experimental-default-type", "--input-type",
  "--max-old-space-size", "--max-semi-space-size", "--stack-size", "--inspect-port", "--redirect-warnings", "--diagnostic-dir", "--report-dir", "--report-filename",
  "--cpu-prof-dir", "--heap-prof-dir", "--dns-result-order", "--unhandled-rejections", "--trace-event-categories", "--icu-data-dir", "--openssl-config",
  "--disable-warning", "--test-reporter", "--test-reporter-destination", "--watch-path"]);
const NODE_FLAGS = new Set(["-v", "--version", "-h", "--help", "-c", "--check", "-i", "--interactive", "--inspect", "--inspect-brk", "--watch", "--test",
  "--enable-source-maps", "--expose-gc", "--no-warnings", "--no-deprecation", "--trace-warnings", "--trace-deprecation", "--throw-deprecation",
  "--preserve-symlinks", "--preserve-symlinks-main", "--abort-on-uncaught-exception", "--pending-deprecation", "--trace-uncaught", "--trace-exit",
  "--experimental-vm-modules", "--experimental-modules", "--experimental-strip-types", "--no-experimental-fetch",
  "--use-strict", "--frozen-intrinsics", "--zero-fill-buffers", "--cpu-prof", "--heap-prof", "--prof", "--tls-min-v1.2", "--harmony",
  "--openssl-legacy-provider", "--expose-internals", "--allow-natives-syntax", "--jitless"]);
const SHELL_PROGRAMS = new Set(["sh", "bash", "zsh", "dash"]);
// A shell's words: quotes group and are removed, an operator outside quotes is a word of its own (op: true); a quoted `;` is a plain
// word. One pass over the text.
// `esc`: a backslash outside quotes makes the next character literal and is removed (`l\ib/x.js` is lib/x.js, `a;b` is one word), and
// in double quotes one before a quote, a backslash, a dollar or a backtick is; a backslash before a newline vanishes with it.
function commandWords(raw: string, esc = false, subs?: string[]): { text: string; op: boolean }[] {
  const words: { text: string; op: boolean }[] = [];
  let w = "";
  let has = false;
  let i = 0;
  const n = raw.length;
  const flush = (): void => {
    if (has) words.push({ text: w, op: false });
    w = "";
    has = false;
  };
  while (i < n) {
    const c = raw[i]!;
    if (esc && c === "\\" && i + 1 < n) {
      if (raw[i + 1] !== "\n") {
        w += raw[i + 1]!;
        has = true;
      }
      i += 2;
    } else if (esc && c === '"') {
      // Double quotes: scan to the closing quote that no backslash escapes.
      let j = i + 1;
      let part = "";
      while (j < n && raw[j] !== '"') {
        if (raw[j] === "\\" && j + 1 < n && /["\\$`\n]/.test(raw[j + 1]!)) {
          if (raw[j + 1] !== "\n") part += raw[j + 1]!;
          j += 2;
        } else part += raw[j++]!;
      }
      if (subs) collectSubstitutions(raw.slice(i + 1, j), subs);
      w += part;
      has = true;
      i = j + 1;
    } else if (c === "'" || c === '"') {
      const e = raw.indexOf(c, i + 1);
      const end = e < 0 ? n : e;
      w += raw.slice(i + 1, end);
      has = true;
      i = end + 1;
    } else if ((c === ">" || c === "<" || (c === "&" && raw[i + 1] === ">")) && raw[i + 1] !== "(") {
      // A redirection (2>/dev/null, >&2, &>f, <in) and its target are no words of the command: `2>/dev/null node x` and `node 2>&1 x` run node on x.
      if (/^\d*$/.test(w)) {
        w = "";
        has = false;
      } else flush();
      if (c === "&") i++;
      while (i < n && (raw[i] === ">" || raw[i] === "<")) i++;
      if (raw[i] === "&") {
        i++;
        while (i < n && /[\d-]/.test(raw[i]!)) i++;
      } else {
        while (i < n && (raw[i] === " " || raw[i] === "\t")) i++;
        const q = raw[i];
        if (q === "'" || q === '"') {
          const e = raw.indexOf(q, i + 1);
          i = e < 0 ? n : e + 1;
        } else while (i < n && !/[\s;|&()<>`]/.test(raw[i]!)) i++;
      }
    } else if (c === "\n") {
      flush(); // an unquoted newline ends a command like `;`
      words.push({ text: ";", op: true });
      i++;
    } else if (/\s/.test(c)) {
      flush();
      i++;
    } else if (c === ";" || c === "|" || c === "&" || c === "(" || c === ")" || c === "`") {
      flush();
      const two = (c === "|" || c === "&") && raw[i + 1] === c;
      words.push({ text: two ? c + c : c, op: true });
      i += two ? 2 : 1;
    } else {
      w += c;
      has = true;
      i++;
    }
  }
  flush();
  return words;
}
// The command substitutions in the text of a double-quoted string, which a shell runs: $(...) (balanced) and `...`.
function collectSubstitutions(text: string, subs: string[]): void {
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\\") i++;
    else if (c === "$" && text[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        const d = text[j]!;
        // A quoted ) ('...', \) does not close the substitution.
        if (d === "'") {
          const e = text.indexOf("'", j + 1);
          j = e < 0 ? text.length : e;
        } else if (d === "\\") j++;
        else if (d === "(") depth++;
        else if (d === ")") depth--;
        j++;
      }
      subs.push(text.slice(i + 2, depth === 0 ? j - 1 : j));
      i = j - 1;
    } else if (c === "`") {
      const e = text.indexOf("`", i + 1);
      if (e < 0) return;
      subs.push(text.slice(i + 1, e));
      i = e;
    }
  }
}
// What a template hole stands for: node when it holds process.execPath, argv0 or argv[0] (alone or wrapped, JSON.stringify(process.execPath)).
const EXEC_PATH = /process\s*\.\s*(?:execPath|argv0)\b|process\s*\.\s*argv\s*\[\s*0\s*\]/;
// A template literal's text with each ${...} hole replaced by a word: node for process.execPath (or argv0, argv[0]), $H (an expansion
// no file name matches) for any other, then decoded as a string is. Undefined for an unbalanced hole.
function templateHoles(lit: string): string | undefined {
  let out = "";
  let i = 0;
  while (i < lit.length) {
    if (lit[i] === "\\") {
      out += lit.slice(i, i + 2);
      i += 2;
    } else if (lit[i] === "$" && lit[i + 1] === "{") {
      const j = holeEnd(lit, i + 2, 0);
      if (j < 0) return undefined;
      out += EXEC_PATH.test(lit.slice(i + 2, j - 1)) ? "node" : "$H";
      i = j;
    } else out += lit[i++];
  }
  return decodeJsString(out);
}
// The index just past the closing brace of a template hole whose text starts at `i`, or -1 when it never closes. A brace inside a string of
// the hole (${"}"}) does not count, and a template inside the hole (${c ? `a` : `b`}) is skipped whole, holes and all.
function holeEnd(t: string, i: number, depth: number): number {
  let open = 1;
  while (i < t.length && open > 0) {
    const c = t[i]!;
    if (c === "'" || c === '"') {
      i++;
      while (i < t.length && t[i] !== c) i += t[i] === "\\" ? 2 : 1;
      i++;
    } else if (c === "/" && (t[i + 1] === "/" || t[i + 1] === "*")) {
      // A comment: a quote or a brace in it counts for nothing.
      if (t[i + 1] === "/") {
        const nl = t.indexOf("\n", i);
        i = nl < 0 ? t.length : nl + 1;
      } else {
        const end = t.indexOf("*/", i + 2);
        i = end < 0 ? t.length : end + 2;
      }
    } else if (c === "`") {
      if (depth > 16) return -1;
      i = templateEnd(t, i + 1, depth + 1) + 1;
    } else {
      if (c === "{") open++;
      else if (c === "}") open--;
      i++;
    }
  }
  return open > 0 ? -1 : i;
}
// The index of the backtick that closes the template whose text starts at `i` (t.length when it never closes), skipping the holes.
function templateEnd(t: string, i: number, depth = 0): number {
  while (i < t.length) {
    const c = t[i]!;
    if (c === "\\") i += 2;
    else if (c === "`") return i;
    else if (c === "$" && t[i + 1] === "{") {
      const e = holeEnd(t, i + 2, depth);
      if (e < 0) return t.length;
      i = e;
    } else i++;
  }
  return t.length;
}
// A string with a backslash is read twice: as the shell reads it, and as it was read before the backslash was removed.
// `wide`: the call names a working directory of its own ({ cwd: dir }), so a relative script is read by its file name alone.
function commandTokens(raw: string, out: string[], depth = 0, wide = false): void {
  commandTokensAt(raw, out, depth, true, wide ? false : "");
  if (raw.includes("\\")) commandTokensAt(raw, out, depth, false, wide ? false : "");
}
// A working directory this reader tracks: a path under the package root (""), null for a directory outside it (nothing there is ours) and
// false for one it cannot place ($PWD/tools, a cd to a variable): a relative script is then read by its file name alone, wider and never a hold.
type Dir = string | null | false;
const joinDirs = (a: Dir, b: Dir): Dir => (a === null || b === null ? null : a === false || b === false ? false : a === "" ? b : b === "" ? a : `${a}/${b}`);
// The directory a cd, pushd or env -C names, relative to where it runs: undefined for none (cd alone goes home).
function dirOf(d: string | undefined, absolute: Dir): Dir {
  if (d === undefined || d === "-" || d.startsWith("~") || d.includes("$") || d.includes("`") || /(^|\/)\.\.(\/|$)/.test(d)) return false;
  if (d.startsWith("/")) return absolute;
  const rel = d.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  return rel === "." ? "" : rel;
}
function commandTokensAt(raw: string, out: string[], depth: number, esc: boolean, dir0: Dir | Dir[] = ""): void {
  jsStep(raw.length);
  const subs: string[] = [];
  const read = commandWords(raw, esc, subs);
  const words = read.map((x) => x.text);
  // The directories the command may run in: the one it starts in (dir0), then each cd the shell made before it (read both with and without
  // it, a cd in a subshell ends with it) and env -C dir. A relative name is looked up under each.
  let cdDir: Dir = "";
  const starts: Dir[] = Array.isArray(dir0) ? dir0 : [dir0];
  let bases: Dir[] = starts;
  const placeBases = (envDir: Dir | undefined): void => {
    const e = envDir === undefined ? "" : envDir;
    bases = [];
    for (const d0 of starts) {
      bases.push(joinDirs(joinDirs(d0, cdDir), e));
      if (cdDir !== "") bases.push(joinDirs(d0, e));
    }
  };
  const cwd = (w: string): void => {
    let t0 = w;
    while (t0.startsWith("./")) t0 = t0.slice(2);
    for (const base of bases) {
      if (base === null) continue;
      if (base === false) {
        // The directory is unknown: the file name alone, as a name and as a stem (a name in any directory).
        const tail = t0.slice(t0.lastIndexOf("/") + 1);
        if (/^[A-Za-z0-9_@+][A-Za-z0-9_@+.-]*$/.test(tail)) out.push(NAME_MARK + tail, NAME_MARK + tail.replace(/\.(?:js|node)$/, ""));
        continue;
      }
      const t = base !== "" ? `${base}/${t0}` : t0;
      if (t.length >= 1 && !t.startsWith("/") && !/(^|\/)\.\.?(\/|$)/.test(t) && /^[A-Za-z0-9_@+][A-Za-z0-9_@+./-]*$/.test(t)) out.push(CWD_MARK + t);
    }
  };
  // A module path (-r): relative from the working directory. A bare name is a package specifier: named from the working directory
  // only, never as a stem anywhere (docs/dotenv.js).
  const required = (w: string | undefined): void => {
    if (w !== undefined && w !== "") cwd(w);
  };
  // node --env-file F: the file is read by its NODE_OPTIONS line, for each directory the command may run in.
  const envFile = (w: string | undefined): void => {
    if (w === undefined) return;
    let t0 = w;
    while (t0.startsWith("./")) t0 = t0.slice(2);
    for (const base of bases) {
      if (typeof base !== "string") continue;
      const t = base !== "" ? `${base}/${t0}` : t0;
      if (!t.startsWith("/") && !/(^|\/)\.\.?(\/|$)/.test(t) && /^[A-Za-z0-9_@+.][A-Za-z0-9_@+./-]*$/.test(t)) out.push(ENV_FILE_MARK + t);
    }
  };
  // An ES module specifier (--import, --loader, a test reporter) may end in ?query or #hash, which name no file.
  const specifier = (w: string | undefined): string | undefined => w?.replace(/[?#].*$/, "");
  // An ES module path (--import, --loader): resolved as written, so only one with an extension names a file.
  const imported = (w: string | undefined): void => {
    if (w !== undefined && (w.startsWith(".") || w.includes("/")) && /\.[A-Za-z0-9]+$/.test(w.slice(w.lastIndexOf("/") + 1))) cwd(w);
  };
  // As the args-array form reads a script (operandTokens): a bare name is name.js and the name from the working directory.
  const script = (w: string): void => {
    if (w.startsWith("$")) {
      // ${__dirname}/evil.js: the directory is unknown, so the file name alone is read, as a name and as a stem (a name in any directory).
      const tail = w.slice(w.lastIndexOf("/") + 1);
      if (w.includes("/") && /^[A-Za-z0-9_@+][A-Za-z0-9_@+.-]*$/.test(tail)) out.push(NAME_MARK + tail, NAME_MARK + tail.replace(/\.(?:js|node)$/, ""));
    } else if (w.startsWith("/")) out.push(w);
    else if (w.startsWith(".") || w.includes("/") || w.includes(".")) cwd(w);
    else if (w !== "") {
      out.push(`${w}.js`);
      cwd(w);
    }
  };
  // node --test names its files as a glob or a directory (or none: the default test surface); the files they match are read.
  const testFiles = (w: string): void => {
    let rel = w;
    while (rel.startsWith("./")) rel = rel.slice(2);
    if (rel.startsWith("/") || /(^|\/)\.\.(\/|$)/.test(rel) || rel.includes("$")) return;
    for (const base of bases) {
      if (typeof base !== "string") continue;
      const pat = base !== "" ? `${base}/${rel}` : rel;
      if (/[*?[{]/.test(pat)) out.push(GLOB_MARK + pat);
      else if (pat.endsWith("/")) out.push(`${GLOB_MARK}${pat}**`);
      // A name that is no script file is a directory (suites.v1): its files; a script file is named by the script reader.
      else if (!SCRIPT_FILE.test(pat)) out.push(`${GLOB_MARK}${pat}/**`);
    }
  };
  // The flags of one node command (words[from..end)): the module each loads, and, when `run`, the scripts it runs. NODE_OPTIONS reads the same
  // flags and no script.
  const nodeArgs = (list: string[], from: number, end: number, run: boolean): void => {
    let wide = false;
    let tests = false; // node --test runs every file after its flags
    let named = false; // ... or, with none named, the files of the default test surface
    for (let j = from; j < end; j++) {
      const w = list[j]!;
      const eq = w.indexOf("=");
      const flag = w.startsWith("-") && eq > 0 ? w.slice(0, eq) : w;
      const value = w.startsWith("-") && eq > 0 ? w.slice(eq + 1) : undefined;
      // -e / -p, alone or in a cluster of short flags (two linear tests: one pattern for it backtracks on a long word).
      if ((/^-[A-Za-z]+$/.test(flag) && /[ep]/.test(flag)) || flag === "--eval" || flag === "--print" || w === "-") break;
      if (w === "--") {
        if (run) for (let m = j + 1; m < (tests ? end : Math.min(end, j + 2)); m++) {
          script(list[m]!);
          if (tests) testFiles(list[m]!);
          named = true;
        }
        break;
      }
      // An expansion alone (${flags}, $ARGS) may be nothing, a flag with its value, or the script: the words after it are still read.
      if (EXPANSION_WORD.test(w)) {
        wide = true;
        continue;
      }
      if (/^(?:-r|--require)$/.test(flag)) required(value ?? list[++j]);
      else if (/^(?:--import|--loader|--experimental-loader)$/.test(flag)) imported(specifier(value ?? list[++j]));
      else if (flag === "--test-reporter") required(specifier(value ?? list[++j])); // a reporter is a module the runner loads
      else if (flag === "--run") {
        // node --run <script> runs a script of package.json: it is marked, and read when the mark is.
        const name = value ?? list[++j];
        if (run && name !== undefined) out.push(SCRIPT_RUN_MARK + name);
        wide = true; // the words after the name stay candidates, as for any flag this reader does not list
      }
      else if (NODE_VALUE_FLAGS.has(flag)) {
        if (flag === "--env-file" || flag === "--env-file-if-exists") envFile(value ?? list[j + 1]);
        if (value === undefined) j++;
      } else if (w.startsWith("-")) {
        if (flag === "--test") tests = true;
        else if (!NODE_FLAGS.has(flag)) wide = true;
      } else if (run) {
        script(w);
        named = true;
        if (tests) testFiles(w);
        if (!wide && !tests) break;
      }
    }
    if (run && tests && !named) out.push(GLOB_MARK);
  };
  let at = 0;
  while (at < words.length) {
    let end = at;
    while (end < words.length && !read[end]!.op) end++;
    const prefix = commandIndex(words, at, end);
    const k = prefix.k;
    placeBases(prefix.dir);
    // NODE_OPTIONS=... in front of a command, after export or env, loads its modules in every node the shell then runs.
    for (const o of prefix.options) {
      const parts = commandWords(o).filter((x) => !x.op).map((x) => x.text);
      nodeArgs(parts, 0, parts.length, false);
    }
    // env -S 'node ./x': the string is split into the command and its arguments.
    if (prefix.split !== undefined && depth < 4) commandTokensAt(prefix.split, out, depth + 1, esc, bases);
    // The command this segment runs may be one of the package's own bins: the word at command position, or a package runner's command.
    for (const t of commandWordsOf(words.slice(at, end))) out.push(t);
    if (k < end && SHELL_PROGRAMS.has(programName(words[k]!))) {
      const c = shellCommandIndex(words, k, end);
      if (c !== undefined && depth < 4) commandTokensAt(words[c]!, out, depth + 1, esc, bases);
    } else if (k < end && NODE_PROGRAMS.has(programName(words[k]!))) nodeArgs(words, k + 1, end, true);
    else if (k < end && (words[k] === "cd" || words[k] === "pushd" || words[k] === "popd")) {
      // The directory the commands after this one run in.
      const arg = words.slice(k + 1, end).find((x) => !x.startsWith("-") || x === "-");
      cdDir = words[k] === "popd" ? false : joinDirs(cdDir, dirOf(arg, false));
    } else if (prefix.exp !== undefined && k < end) {
      // ${node} ./x, "$npm_node_execpath" x: an expansion may be node, so the words after it are read as node's, after its own flags.
      nodeArgs(words, prefix.exp + 1, end, true);
    }
    at = end + 1;
  }
  // A command substitution inside double quotes ("$(node ./x)", "`node ./x`") is a command of its own.
  if (depth < 4) for (const sub of subs) commandTokensAt(sub, out, depth + 1, esc, dir0);
}
// A word that is only an expansion: a template hole ($H) or a variable ($X, ${X}).
const EXPANSION_WORD = /^\$(?:H|[A-Za-z_]\w*|\{[^}]*\})$/;
// Words that start a command without being one: a group, a negation, the keywords of if / while / until, export, a runner and cross-env.
const SHELL_STARTERS = new Set(["{", "!", "if", "then", "else", "elif", "do", "while", "until"]);
const COMMAND_STARTERS = new Set([...SHELL_STARTERS, "export", "cross-env"]);
// Builtins that take options before their assignments (declare -x NODE_OPTIONS=...), and the words that run the rest of the line as a
// command string (eval 'node ./x', cross-env-shell A=1 'node ./x').
const DECLARE_WORDS = new Set(["export", "declare", "typeset", "local", "readonly"]);
const STRING_RUNNERS = new Set(["eval", "cross-env-shell"]);
// Commands that start no other process: a NODE_OPTIONS assignment in front of one reaches no node.
const NON_SPAWNING = new Set(["echo", "printf", "true", "false", "pwd"]);
// Where a segment's command is (words[at..end)): past assignments, the starters above, expansions (${prefix}) and the wrappers that run
// the command after them (env, nohup, time, nice, timeout ... named by path too, /usr/bin/env, with their options). A NODE_OPTIONS
// assignment on the way is pushed to `options`; env -C dir is `dir` (a Dir); env -S 'cmd' is `split`: the string and the words after
// it, as is the rest of an eval or cross-env-shell line. `exp` is the first expansion word skipped. `k` is `end` when nothing runs (a
// lookup such as command -v).
function commandIndex(words: string[], at: number, end: number): { k: number; options: string[]; dir?: Dir; split?: string; exp?: number } {
  const options: string[] = [];
  let dir: Dir | undefined;
  let exp: number | undefined;
  let k = at;
  const done = (n: number, split?: string) => ({ k: n, options, dir, split, exp });
  while (k < end) {
    const w = words[k]!;
    const wrapper = binName(w);
    if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(w)) {
      if (/^NODE_OPTIONS\+?=/.test(w)) options.push(w.slice(w.indexOf("=") + 1));
      k++;
    } else if (DECLARE_WORDS.has(w)) {
      k++;
      while (k < end && words[k]!.startsWith("-")) k++;
    } else if (STRING_RUNNERS.has(w)) {
      k++;
      while (k < end && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k]!)) k++;
      return done(end, words.slice(k, end).join(" "));
    } else if (wrapper === "npx") {
      // npx -y node ./x: its options (a value for -p, --package, ...) come before the command.
      k++;
      while (k < end && words[k]!.startsWith("-")) {
        const o = words[k++]!;
        if (o === "--") break;
        if (RUNNER_VALUE_OPTS.has(o)) k++;
      }
    } else if (COMMAND_STARTERS.has(w)) k++;
    else if (EXPANSION_WORD.test(w)) {
      exp ??= k;
      k++;
    } else if (Object.hasOwn(WRAPPER_VALUE_OPTS, wrapper)) {
      k++;
      while (k < end && words[k]!.startsWith("-")) {
        const o = words[k++]!;
        if (o === "--") break;
        if (wrapperLookup(wrapper, o)) return done(end);
        if (wrapper === "env" && /^-[A-Za-z]/.test(o) && !o.startsWith("--")) {
          // A short cluster (-i, -iS, -Cdata): up to the first letter that takes a value, which is the rest of the word or the next word.
          for (let c = 1; c < o.length; c++) {
            const ch = o[c]!;
            if (!"uCPSaLU".includes(ch)) continue;
            const v = o.slice(c + 1) || words[k++] || "";
            if (ch === "S") return done(end, [v, ...words.slice(k, end)].join(" "));
            if (ch === "C") dir = dirOf(v, null);
            break;
          }
          continue;
        }
        if (wrapper === "env") {
          if (o === "--split-string" || o.startsWith("--split-string=")) {
            const v = o === "--split-string" ? words[k++] ?? "" : o.slice("--split-string=".length);
            return done(end, [v, ...words.slice(k, end)].join(" "));
          }
          if (o === "--chdir" || o.startsWith("--chdir=")) {
            dir = dirOf(o.startsWith("--chdir=") ? o.slice(8) : words[k++], null);
            continue;
          }
        }
        if (wrapperValueOpt(wrapper, o)) k++;
      }
      k += WRAPPER_OPERANDS[wrapper] ?? 0;
    } else return done(k);
  }
  return done(end);
}
// A shell's `-c` in one word: alone or clustered with other short options (-c, -lc, -xc, -ec).
const SHELL_C_FLAG = /^-[A-Za-z]*c[A-Za-z]*$/;
// The shell options that take the next word as their value: -o / -O alone or last in a cluster (-eo, -euo), --rcfile and --init-file.
const SHELL_VALUE_FLAG = /^(?:[-+][A-Za-z]*[oO]|--(?:rcfile|init-file))$/;
// The index of the command string a shell (words[k]) is given with -c: options come before it (-e -c, -lc, -o pipefail -c, -euo pipefail -c,
// --rcfile f -c) and after it (-c -e "cmd"); the first word that is not an option is the string. A short cluster ending in o or O
// (-eo, -euo) takes the next word, as do --rcfile and --init-file. Undefined when the shell has no -c (it runs a file or stdin).
function shellCommandIndex(words: string[], k: number, end: number): number | undefined {
  let c = false;
  for (let j = k + 1; j < end; j++) {
    const w = words[j]!;
    // After -c, `--` ends the options: the next word is the string.
    if (w === "--") return c && j + 1 < end ? j + 1 : undefined;
    if (!/^[-+][A-Za-z-]/.test(w)) return c ? j : undefined;
    if (SHELL_C_FLAG.test(w)) c = true;
    if (SHELL_VALUE_FLAG.test(w)) j++; // -o pipefail, -O extglob, --rcfile f: the next word is its value
  }
  return undefined;
}
// Basename -> files, and extension-less stem -> files, built once per file map so a scan of many quoted tokens stays linear.
// The distinct files a read may take in through names of unknown directory before it holds (the files scanned have their own cap).
const NAME_FILES_CAP = 4096;
const NAME_INDEX = new WeakMap<Map<string, string>, { names: Map<string, string[]>; stems: Map<string, string[]> }>();
function nameIndex(logicalMap: Map<string, string>): { names: Map<string, string[]>; stems: Map<string, string[]> } {
  let idx = NAME_INDEX.get(logicalMap);
  if (idx) return idx;
  idx = { names: new Map(), stems: new Map() };
  for (const logical of logicalMap.keys()) {
    const base = logical.slice(logical.lastIndexOf("/") + 1);
    const names = idx.names.get(base);
    if (names) names.push(logical);
    else idx.names.set(base, [logical]);
    // Node resolves a name with no extension to name.js or name.node: the file is reached by a string that never spells its extension.
    const ext = /\.(?:js|node)$/.exec(base);
    if (!ext) continue;
    const stem = base.slice(0, -ext[0].length);
    const stems = idx.stems.get(stem);
    if (stems) stems.push(logical);
    else idx.stems.set(stem, [logical]);
  }
  NAME_INDEX.set(logicalMap, idx);
  return idx;
}

// Calls whose string arguments are paths a process or worker can load from: a bare word there is a file name, not a package name.
const PATH_CALLS = new Set(["join", "resolve", "fork", "spawn", "spawnSync", "execFile", "execFileSync", "Worker", "URL", "pathToFileURL"]);
// Calls and flags whose path is read as it is spelled: import() and the test runner's files take no extension search, so a bare stem
// under them names nothing node loads.
const LITERAL_PATH_CALLS = new Set(["import", "run"]);
const LITERAL_PATH_FLAGS = new Set(["--import", "--loader", "--experimental-loader"]);
// Calls whose first argument is a command: a program word there names a program, not a file of the package.
const COMMAND_CALLS = new Set(["fork", "spawn", "spawnSync", "execFile", "execFileSync"]);
// The programs whose first argument is the script they run.
const NODE_PROGRAMS = new Set(["node", "nodejs"]);
// Marks an operand named from the working directory (the package root): it resolves there as node does, never as a stem anywhere.
// A file name in a directory the reader cannot place (${__dirname}/x.js): every file of that name or stem is read, however many there are.
const NAME_MARK = "\u000e";
// A file named by node --env-file: its NODE_OPTIONS line loads modules.
const ENV_FILE_MARK = "\u000f";
const CWD_MARK = "\u0000";
// The command word of a command string a scanned file runs, resolved against the package's own bins.
const BIN_MARK = "\u0001";
// A runner's command that a script of the same name would take first (yarn tool): a bin only when the package has no such script.
const SCRIPT_MARK = "\u0002";
// A package runner's command in a command string a scanned file runs: a bin name, or this package itself (npx .).
const RUN_MARK = "\u0004";
// A package spec a runner installs for its command (-p <spec>): only this package itself counts.
const PKG_MARK = "\u0006";
// A glob (or a directory as dir/**) of files node --test runs, relative to the working directory; empty: the default test surface.
const GLOB_MARK = "\u0007";
// node --run <script>: a script of package.json, run when the mark is read.
const SCRIPT_RUN_MARK = "\u0008";
// The shell runs its own builtin for these words, never a bin of that name.
const SHELL_BUILTINS = new Set(["echo", "printf", "cd", "pushd", "popd", "test", "[", "[[", "true", "false", "export", "set", "unset", "read", "readonly", "local", "declare",
  "typeset", "eval", "exec", "source", ".", ":", "exit", "return", "shift", "alias", "unalias", "wait", "trap", "umask", "ulimit", "kill", "pwd", "type", "hash", "command",
  "builtin", "let", "getopts", "break", "continue", "times", "jobs", "fg", "bg", "disown", "dirs", "history", "fc", "enable", "help", "logout", "mapfile", "readarray", "shopt",
  "suspend", "caller", "compgen", "complete", "bind"]);
// The long options npx (npm's config) parses as taking the next word as a value: one list, used by the runner reading here and by the npx
// option skip (NPX_VALUE_FLAGS) below.
const NPX_VALUE_NAMES = ["registry", "cache", "userconfig", "globalconfig", "loglevel", "prefix", "workspace", "shell", "script-shell", "node-options", "tag", "scope"];
// Of those, --tag and --scope: npm reads no value that starts with a dash for them, so a dash word next is not skipped as their value.
// A line with either is read twice, once with and once without a value for them (main's reading), and the commands of both are used.
const NPX_NO_DASH_VALUE = new Set(["--tag", "--scope"]);
// Options of a package runner that take the next word as their value (a package spec, a shell string, a directory, a filter).
const RUNNER_VALUE_OPTS = new Set(["-p", "--package", "-c", "--call", "-w", "-C", "--dir", "--cwd", "-F", "--filter", ...NPX_VALUE_NAMES.map((n) => `--${n}`)]);
// Subcommands that are the package manager's own commands, not a script or a bin, per manager: yarn runs a script or a bin for any
// other word (yarn build, yarn test), pnpm's test and start run scripts only, bun's build, test and repl are its own.
const PM_OWN: Record<string, Set<string>> = {
  yarn: new Set(["exec", "dlx", "set", "node", "install", "add", "remove", "upgrade", "up", "upgrade-interactive", "outdated", "audit", "list", "why", "info", "publish",
    "pack", "version", "versions", "link", "unlink", "import", "cache", "config", "global", "login", "logout", "owner", "tag", "team", "licenses", "check", "autoclean",
    "generate-lock-entry", "help", "policies", "plugin", "dedupe", "constraints", "explain", "rebuild", "patch", "patch-commit", "unplug", "workspace", "workspaces",
    "init", "create", "npm", "search", "stage", "bin"]),
  pnpm: new Set(["exec", "dlx", "add", "install", "i", "install-test", "it", "update", "up", "upgrade", "remove", "rm", "uninstall", "un", "link", "ln", "unlink", "import",
    "rebuild", "rb", "prune", "fetch", "patch", "patch-commit", "patch-remove", "audit", "list", "ls", "outdated", "why", "licenses", "create", "test", "t", "start",
    "publish", "pack", "recursive", "m", "multi", "server", "store", "root", "bin", "setup", "init", "deploy", "doctor", "config", "c", "get", "set", "env", "cache",
    "dedupe", "self-update", "approve-builds", "ignored-builds", "sbom", "view", "info", "login", "logout", "version", "owner", "tag", "team", "help"]),
  bun: new Set(["x", "exec", "test", "repl", "install", "i", "add", "a", "remove", "rm", "update", "outdated", "audit", "link", "unlink", "pm", "build", "init", "create",
    "c", "upgrade", "publish", "patch", "patch-commit", "info", "why", "help", "completions", "feedback"]),
};

// A package spec or program word whose name is unresolved (`$K`, `@s/$K`, `$K@latest`). A path (`./bin/$X`) is not a package name, and `prettier@$V`
// names prettier with only its version open: only plain version text after the `@` releases (`foo@npm:$K` and `git+ssh://git@host/$K` name a package).
function unnamedWord(w: string): boolean {
  if (!w.includes(UNRESOLVED)) return false;
  if (/^(?:\.{1,2}\/|\/|~\/)/.test(w)) return false;
  const at = w.lastIndexOf("@");
  if (at <= 0 || w.slice(0, at).includes(UNRESOLVED)) return true;
  return ![...w.slice(at + 1)].every((ch) => ch === UNRESOLVED || /[\w.+~^<>=*|,\s-]/.test(ch));
}
const RUN_ALL = /^(?:run-s|run-p|npm-run-all)$/;
// A package runner line whose program, package or script name is unresolved, read as dispatchText reads it (main's reading of the options,
// where --tag and --scope take their value). An unresolved argument of a program that is named, a help or version flag before the program, and a -c body
// (dispatched on its own) are not.
function replayRunnerUnresolved(argv: string[], i: number, hasScript: (name: string) => boolean): boolean {
  const runner = runnerName(binName(argv[i] ?? ""));
  const pkgs: string[] = [];
  const info: RunnerInfo = {};
  const words = /^(?:npx|bunx|pnpx|npm|yarn|yarnpkg|pnpm|bun|corepack)$/.test(runner) ? runnerCommandRead(argv, i, hasScript, false, pkgs, info) : [];
  // A help or version flag before the program runs nothing; one after it is the program's own argument.
  if (info.help) return false;
  // run-s and npm-run-all name scripts: an unresolved part in any word after them names one that cannot be read.
  if ([argv[i] ?? "", ...words].some((w) => RUN_ALL.test(binName(w)))) {
    // An option and its value (--npm-path <file>) name no script.
    if (argv.slice(i + 1).some((w, q, all) => w.includes(UNRESOLVED) && !w.startsWith("-") && all[q - 1] !== "--npm-path")) return true;
  }
  // npm exec reads --package after the command word too (`npm exec prettier --package=$K`, also through corepack or npx); npx hands it to the tool.
  // The scan starts at the npm the reading stopped at.
  const late = [...pkgs];
  if (info.npmAt !== undefined) {
    const dd = argv.indexOf("--", info.npmAt);
    const opts = argv.slice(info.npmAt + 1, dd < 0 ? argv.length : dd);
    opts.forEach((w, k) => {
      if (w.startsWith("--package=")) late.push(w.slice(10));
      else if (w === "--package" && opts[k + 1] !== undefined) late.push(opts[k + 1]!);
    });
  }
  if (late.some(unnamedWord) || words.some(unnamedWord)) return true;
  // The subcommand of the package manager that ran last (also one reached through npx, corepack) names what runs: `npm run $K`, `pnpm create $K`,
  // `yarn workspace foo exec $K`.
  const sub = info.sub;
  if (sub === undefined) return false;
  const m = sub.runner;
  const word = argv[sub.k];
  if (word === undefined) return false;
  if (RUN_SUB.has(word) || word === "create" || (m === "npm" && /^(?:init|innit)$/.test(word))) {
    let q = sub.k + 1;
    while (q < argv.length && argv[q]!.startsWith("-") && argv[q] !== "--") {
      if (/^(?:--version|-v|--help|-h|--usage|-\?)$/.test(argv[q]!)) return false;
      q += runnerValueOpt(m, argv[q]!) ? 2 : 1;
    }
    if (argv[q] === "--") q++;
    return unnamedWord(argv[q] ?? "");
  }
  // The runner's own forms that run another command of the manager: workspace <name> <command>, pnpm recursive / m / multi <command>,
  // yarn workspaces foreach <options> exec|run <script>.
  const head = argv[sub.rAt]!;
  let rest: string[] | undefined;
  if (word === "workspace" && argv[sub.k + 1] !== undefined) rest = [head, ...argv.slice(sub.k + 2)];
  else if (m === "pnpm" && /^(?:recursive|m|multi)$/.test(word)) rest = [head, ...argv.slice(sub.k + 1)];
  else if (word === "workspaces" && argv[sub.k + 1] === "foreach") {
    const j = argv.findIndex((w, q) => q > sub.k + 1 && (w === "exec" || w === "run"));
    if (j > 0) rest = [head, ...argv.slice(j)];
  }
  return rest !== undefined && replayRunnerUnresolved(rest, 0, hasScript);
}
// What a reading of a runner line met besides its command: a help or version flag before the program, and the package manager subcommand it stopped at.
type RunnerInfo = { help?: boolean; sub?: { runner: string; rAt: number; k: number }; npmAt?: number };
// A runner option that takes the next word as its value. In a replay pnpm's -w is its workspace-root switch (no value), and its --reporter and
// --filter-prod take one; a reading outside a replay is as it was.
function runnerValueOpt(runner: string, w: string): boolean {
  if (inLoose && runner === "pnpm") {
    if (w === "-w") return false;
    if (w === "--reporter" || w === "--filter-prod") return true;
  }
  return RUNNER_VALUE_OPTS.has(w);
}

// The command a package runner line runs, from the runner word at argv[i]: after npx, bunx, pnpx, npm exec / x, pnpm exec / dlx, yarn
// exec / dlx and bun x, the first word that is not an option (a known option's value is skipped; a `--` before it is allowed); after
// yarn, yarn run, pnpm, bun and bun run with no subcommand of their own, that word unless a script of that name runs first. A nested
// runner (npx yarn tool, corepack pnpm exec tool) is followed. npm run, pnpm run and the words after the command are never commands.
function runnerCommand(argv: string[], i: number, hasScript: (name: string) => boolean, pkgs?: string[]): string[] {
  const found = runnerCommandRead(argv, i, hasScript, false, pkgs);
  // With --tag or --scope on the line, main's whole reading (neither takes a value there) is run as well and both results are used, so
  // nothing main found, however far into a nested runner, is dropped.
  if (!argv.slice(i).some((w) => NPX_NO_DASH_VALUE.has(w))) return found;
  const old = runnerCommandRead(argv, i, hasScript, true, pkgs);
  return [...found, ...old.filter((w) => !found.includes(w))];
}
// legacy: main's reading, where --tag and --scope take no value.
function runnerCommandRead(argv: string[], i: number, hasScript: (name: string) => boolean, legacy: boolean, pkgs?: string[], info?: RunnerInfo): string[] {
  let runner = runnerName(binName(argv[i] ?? ""));
  let rAt = i;
  let k = i + 1;
  let exec = runner === "npx" || runner === "bunx" || runner === "pnpx";
  // A runner named after npx or npm exec resolves through node_modules/.bin too (npx npm, npx yarn tool): a bin of that name runs.
  const nested: string[] = [];
  for (let d = 0; d < 6 && k < argv.length; d++) {
    while (k < argv.length && argv[k]!.startsWith("-") && argv[k] !== "--") {
      const w = argv[k]!;
      if (/^(?:--version|-v|--help|-h|--usage|-\?)$/.test(w)) {
        if (info) info.help = true;
        return nested;
      }
      // For --tag and --scope npm (nopt) takes the next word as the value unless it starts with a dash (`--tag --registry r tool` is --tag
      // alone, then --registry r); the legacy reading takes no value for them.
      const noValue = NPX_NO_DASH_VALUE.has(w) && (legacy || argv[k + 1]?.startsWith("-"));
      // The package a runner installs for the command (-p <spec>, --package=<spec>) is collected for the caller.
      if ((w === "-p" || w === "--package") && argv[k + 1] !== undefined) pkgs?.push(argv[k + 1]!);
      else if (w.startsWith("--package=")) pkgs?.push(w.slice(10));
      else if (/^-p[^-]/.test(w)) pkgs?.push(w.slice(2));
      k += runnerValueOpt(runner, w) && !noValue ? 2 : 1;
    }
    if (argv[k] === "--") {
      if (!exec) return nested;
      k++;
    }
    const w = argv[k];
    if (w === undefined) return nested;
    const name = runnerName(binName(w));
    if (!exec) {
      if (runner === "corepack") {
        runner = name;
        rAt = k;
        k++;
        continue;
      }
      if (runner === "npm") {
        if (info) info.npmAt = rAt;
        if (w !== "exec" && w !== "x") {
          if (info) info.sub = { runner, rAt, k };
          return nested;
        }
        exec = true;
        k++;
        continue;
      }
      if (runner === "yarn" || runner === "yarnpkg" || runner === "pnpm" || runner === "bun") {
        if (w === "exec" || w === "dlx" || (runner === "bun" && w === "x")) {
          exec = true;
          k++;
          continue;
        }
        if (info) info.sub = { runner: runner === "yarnpkg" ? "yarn" : runner, rAt, k };
        // yarn run and bun run run a bin when no script has the name; pnpm run runs scripts only.
        if (w === "run" && runner !== "pnpm") {
          k++;
          const next = argv[k];
          return next !== undefined && !next.startsWith("-") && !hasScript(next) ? [...nested, next] : nested;
        }
        if (PM_OWN[runner === "yarnpkg" ? "yarn" : runner]!.has(w) || hasScript(w)) return nested;
        return [...nested, w];
      }
      return nested;
    }
    if (/^(?:npx|bunx|pnpx|npm|yarn|yarnpkg|pnpm|bun|corepack)$/.test(name)) {
      if (name !== "corepack") nested.push(w);
      // A manager named before npm (npx npm exec) hands npm its own reading; one named after npm exec (npm exec npx tool) leaves npm the outer runner that reads --package.
      if (info && runner !== "npm") delete info.npmAt;
      runner = name;
      rAt = k;
      exec = runner === "npx" || runner === "bunx" || runner === "pnpx";
      k++;
      continue;
    }
    return [...nested, w];
  }
  return nested;
}

// The words of one command (a segment of a command string) that may run a bin of the package: its command word after assignments and
// wrappers (env, exec, command, nohup, time, nice, timeout, sudo, xargs, stdbuf, setsid, ionice, with their options and the values
// of those that take one; timeout's duration), unless it is a shell builtin, or a package runner's command.
function commandWordsOf(ws: string[]): string[] {
  let k = 0;
  while (k < ws.length && (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(ws[k]!) || SHELL_STARTERS.has(ws[k]!) || ws[k] === "cross-env")) k++;
  while (k < ws.length && Object.hasOwn(WRAPPER_VALUE_OPTS, binName(ws[k]!))) {
    const wrapper = binName(ws[k++]!);
    const takes = WRAPPER_VALUE_OPTS[wrapper]!;
    while (k < ws.length && (ws[k]!.startsWith("-") || (wrapper === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[k]!)))) {
      const o = ws[k++]!;
      if (o === "--") break;
      if (wrapperLookup(wrapper, o)) return [];
      if (wrapperValueOpt(wrapper, o)) k++;
    }
    k += WRAPPER_OPERANDS[wrapper] ?? 0;
  }
  const w = ws[k];
  if (w === undefined) return [];
  if (/^(?:npx|bunx|pnpx|npm|yarn|yarnpkg|pnpm|bun|corepack)$/.test(runnerName(programName(w)))) return [BIN_MARK + w, ...runnerMarks(ws, k)];
  return SHELL_BUILTINS.has(w) ? [] : [BIN_MARK + w];
}
// Options with which a wrapper runs nothing: it only looks the command up, lists or prints its help or version.
// sudo -l, -V and -h list, print or ask for help, and -K refuses a command; -k (--reset-timestamp) still runs it. command -v and -V only
// look the name up. A cluster is read letter by letter up to an option that takes a value (sudo -uwill: -u with the value "will").
const WRAPPER_LOOKUP: Record<string, { long: RegExp; short: string; value: string }> = {
  command: { long: /^$/, short: "vV", value: "" },
  sudo: { long: /^--(?:list|version|help|remove-timestamp)$/, short: "lVhK", value: Object.keys(SUDO_SHORT_VALUE).join("") },
  env: { long: /^--(?:help|version)$/, short: "", value: "uCPSaLU" },
  nice: { long: /^--(?:help|version)$/, short: "", value: "n" },
  timeout: { long: /^--(?:help|version)$/, short: "", value: "sk" },
  xargs: { long: /^--(?:help|version)$/, short: "", value: "ILnPsdEa" },
};
// Reads a command that is only looked up (command -v, sudo -l, npm exec --help): no bin of this package is read for it, and it keeps
// read-once records of its own (scripts, sh files, scanned files, bins), kept across lookups, so nothing it reads without its bins counts
// as read for a later real run of the same script or file, and a script read once under a lookup is not read again under one. Its
// scripts count toward the script limit like any other, each name once.
function underLookup(ctx: Ctx, run: () => void): void {
  if (ctx.noBinLookup) {
    run();
    return;
  }
  const lk = (ctx.lookupSets ??= { seen: new Set(), seenNoHooks: new Set(), scanned: new Set(), gypScanned: new Set(), ranSh: new Set(), binsRead: new Set() });
  const real = { seen: ctx.seen, seenNoHooks: ctx.seenNoHooks, scanned: ctx.scanned, gypScanned: ctx.gypScanned, ranSh: ctx.ranSh, binsRead: ctx.binsRead };
  ctx.realSets = real;
  Object.assign(ctx, lk);
  ctx.noBinLookup = true;
  try {
    run();
  } finally {
    Object.assign(ctx, real);
    ctx.realSets = undefined;
    ctx.noBinLookup = undefined;
  }
}
// Main's caps (sh files, scanned files) count every file read once, lookup reads included: the size of both records together.
function capCount(ctx: Ctx, key: "ranSh" | "scanned"): number {
  const real = (ctx.realSets ?? ctx)[key];
  const lk = ctx.lookupSets?.[key];
  // A self-run read under a lookup works on copies the two records above do not hold: its own count joins them.
  if (ctx.inSelf && ctx.realSets) return new Set([...real, ...(lk ?? []), ...ctx[key], ...(ctx.selfMarks?.[key] ?? [])]).size;
  if (!lk || lk.size === 0) return real.size;
  let n = real.size;
  for (const k of lk) if (!real.has(k)) n++;
  return n;
}
// A file read in either group is no new file for a cap (main read it once).
function readInEither(ctx: Ctx, key: "ranSh" | "scanned", file: string): boolean {
  return (ctx.realSets ?? ctx)[key].has(file) || ctx.lookupSets?.[key].has(file) === true;
}
// The script records of both kinds of read: the real ones and the lookup ones.
function scriptSets(ctx: Ctx): Set<string>[] {
  const real = ctx.realSets ?? ctx;
  const out = [real.seen, real.seenNoHooks];
  if (ctx.lookupSets) out.push(ctx.lookupSets.seen, ctx.lookupSets.seenNoHooks);
  // A self-run read under a lookup works on copies of its own: its records count too.
  if (ctx.inSelf && ctx.realSets) out.push(ctx.seen, ctx.seenNoHooks, ...(ctx.selfMarks ? [ctx.selfMarks.seen, ctx.selfMarks.seenNoHooks] : []));
  return out;
}
// Does this wrapper's option take the next word as its value? sudo through sudoOpt, the others by their lists.
export const wrapperValueOpt = (wrapper: string, o: string): boolean => (wrapper === "sudo" ? sudoOpt(o).kind === "next" : WRAPPER_VALUE_OPTS[wrapper]!.has(o));
function wrapperLookup(wrapper: string, o: string): boolean {
  const l = Object.hasOwn(WRAPPER_LOOKUP, wrapper) ? WRAPPER_LOOKUP[wrapper]! : undefined;
  if (!l || !o.startsWith("-") || o === "-") return false;
  if (o.startsWith("--")) return l.long.test(o.split("=")[0]!);
  for (let c = 1; c < o.length; c++) {
    if (l.short.includes(o[c]!)) return true;
    if (l.value.includes(o[c]!)) return false;
  }
  return false;
}
// Wrappers that run the command after them, and their options that take the next word as a value.
const WRAPPER_VALUE_OPTS: Record<string, Set<string>> = {
  env: new Set(["-u", "--unset", "-C", "--chdir", "-P", "-a", "--argv0", "-L", "-U"]),
  exec: new Set(["-a"]),
  command: new Set(),
  nohup: new Set(),
  time: new Set(["-f", "--format", "-o", "--output"]),
  nice: new Set(["-n", "--adjustment"]),
  timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
  sudo: new Set(), // its options are read by sudoOpt, which every reader shares (wrapperValueOpt)
  xargs: new Set(["-I", "-L", "-n", "--max-args", "-P", "--max-procs", "-s", "--max-chars", "-d", "--delimiter", "-E", "-a", "--arg-file"]),
  stdbuf: new Set(["-i", "-o", "-e"]),
  setsid: new Set(),
  ionice: new Set(["-c", "--class", "-n", "--classdata", "-p", "--pid"]),
  doas: new Set(["-u", "-C", "-a"]),
  caffeinate: new Set(["-t", "-w"]),
  busybox: new Set(),
  chrt: new Set(),
  arch: new Set(),
  builtin: new Set(),
};
// Words the wrapper takes after its options that are not the command (timeout's duration, chrt's priority).
const WRAPPER_OPERANDS: Record<string, number> = { timeout: 1, chrt: 1 };
// A runner's command, marked: SCRIPT_MARK where the package manager runs a script of that name first (yarn tool, pnpm tool, bun run
// tool), so the package's scripts decide it when the mark is read; BIN_MARK elsewhere (npx tool).
function runnerMarks(ws: string[], k: number): string[] {
  // Each reading (see runnerCommand) is marked on its own: the same word can be a script's in one and a bin's in the other.
  const out: string[] = [];
  const has = new Set<string>();
  const put = (m: string) => { if (!has.has(m)) { has.add(m); out.push(m); } };
  for (const legacy of [false, true]) {
    if (legacy && !ws.slice(k).some((w) => NPX_NO_DASH_VALUE.has(w))) break;
    const scriptFirst = new Set<string>();
    const pkgs: string[] = [];
    const found = runnerCommandRead(ws, k, (n) => {
      scriptFirst.add(n);
      return false;
    }, legacy, pkgs);
    for (const w of found) {
      const marked = (scriptFirst.has(w) ? SCRIPT_MARK : BIN_MARK) + w;
      put(marked);
      // A runner's command may also name this package itself (npx ., npm exec -- <own name>): its bins run.
      put(RUN_MARK + w);
    }
    for (const p of pkgs) put(PKG_MARK + p);
  }
  return out;
}
// A command word by its program name: a path (`/usr/bin/node`) and a `.exe` suffix name the same program.
const programName = (w: string): string => binName(w).replace(/\.exe$/i, "");
// Programs a command names, not files of the package.
const PROGRAM_WORDS = new Set(["node", "nodejs", "npm", "npx", "yarn", "pnpm", "bun", "bunx", "sh", "bash", "zsh", "git", "make", "python", "python3", "curl", "tar"]);

/**
 * The quoted words that are operands of a path call (join, resolve, fork, spawn, Worker, new URL ...) or items of an array
 * a `.join(` closes. Only these name a file by a bare stem: `"evil"` in `path.join(dir, "evil")`. A word in a log line, an event
 * name or a require specifier (a package or built-in module name, never a file of the package) is not one. One forward pass, linear in the text.
 */
// A call whose first argument, a string, is a shell command (exec, execSync; execFile and spawn run one with shell: true).
const SHELL_STRING_CALLS = new Set(["exec", "execSync", "execFile", "execFileSync", "spawn", "spawnSync"]);
// commands (when given) takes the files named by the command strings the code executes (see commandTokens): the first argument of a
// SHELL_STRING_CALLS call, and the argument after "-c" in the args array of a call whose program is a shell. Both are read here, at
// real call syntax, never from text inside another string.
function operandTokens(text: string, commands?: string[], escCommands?: string[]): string[] {
  const out: string[] = [];
  type Frame = { open: string; callee: string; pending: string[]; extra: string[]; lit: number; litMark: number; quiet: boolean; node: boolean; plain: boolean; args: number; prev?: string; shell?: 1 | 2; skip?: boolean };
  // A word joins a frame's pending list, or its extra list: the words only a node command's args array adds (flag stems, working-directory
  // names, script stems beyond the first word). The extra list is kept apart so pending stays the plain word list and its first word
  // is still the command word. The frame remembers whether any word names node, and whether any is not a subscript key,
  // so an args array never rescans a list.
  const addWord = (f: Frame, w: string, key = false, extra = false): void => {
    (extra ? f.extra : f.pending).push(w);
    if (!key) f.plain = true;
    if (!f.node && NODE_PROGRAMS.has(programName(w))) f.node = true;
  };
  const stack: Frame[] = [];
  let lastClose = { at: -1, callee: "" };
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i]!;
    if (c === "/" && text[i + 1] === "/") {
      const e = text.indexOf("\n", i);
      i = e < 0 ? n : e;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const e = text.indexOf("*/", i + 2);
      i = e < 0 ? n : e + 2;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      let j = i + 1;
      let plain = c !== "`";
      if (c === "`") j = templateEnd(text, j);
      else
        while (j < n && text[j] !== c) {
          if (text[j] === "\\") {
            plain = false;
            j++;
          } else if (text[j] === "\n") break;
          j++;
        }
      const top = stack[stack.length - 1];
      // A string with an escape is read by its value (`"node l\\ib/x.js"` runs node on lib/x.js), as long as it holds no ${ hole.
      let cmdRaw: string | undefined;
      if (commands && top && j < n && text[j] === c) {
        const lit = text.slice(i + 1, j);
        // A template's holes are read as words they stand for: node for process.execPath, an unknown word for any other.
        cmdRaw = plain ? lit : c === "`" && lit.includes("${") ? templateHoles(lit) : decodeJsString(lit);
        // process.execPath + " ./x": the program of a command string is node.
        if (cmdRaw !== undefined && top.open === "(" && SHELL_STRING_CALLS.has(top.callee) && top.args === 0 && top.prev === undefined
          && top.pending.length === 0 && new RegExp(`(?:${EXEC_PATH.source})\\s*\\)*\\s*\\+\\s*$`).test(text.slice(Math.max(0, i - 64), i))) cmdRaw = `node ${cmdRaw}`;
      }
      if (commands && cmdRaw !== undefined && top) {
        const raw = cmdRaw;
        // A decoded string's commands are the backslash reading's: kept apart, read on records of their own.
        const sink = plain ? commands : (escCommands ?? commands);
        const caller = stack[stack.length - 2];
        if (top.open === "(" && SHELL_STRING_CALLS.has(top.callee) && top.args === 0 && top.prev === undefined && top.pending.length === 0) {
          // exec("node ./x", { cwd: dir }): the script is looked up in a directory this reader cannot place.
          commandTokens(raw, sink, 0, /^\s*,\s*\{[^}]{0,200}\bcwd\b/.test(text.slice(j + 1, j + 260)));
        } else if (top.open === "[" && top.shell !== 2 && caller?.open === "(" && COMMAND_CALLS.has(caller.callee) && caller.pending[0] !== undefined
          && SHELL_PROGRAMS.has(programName(caller.pending[0]))) {
          // After -c the shell takes options (-e, -c again, --) up to its first word that is not one: that is the command. The strings
          // after the command are its positional parameters ($0, $1, ...), never commands.
          if (top.skip) top.skip = false; // the value of -o / --rcfile: no command
          else if (top.shell === 1 && !raw.startsWith("-")) {
            commandTokens(raw, sink);
            if (plain) top.shell = 2;
          } else if (plain) {
            if (SHELL_VALUE_FLAG.test(raw)) top.skip = true;
            else if (SHELL_C_FLAG.test(raw)) top.shell = 1;
          }
        }
        // Only a plain string moves the frame (as before): a decoded string is read too, but leaves the next string to be read as well.
        if (plain) top.prev = raw;
      }
      if (plain && top && j < n && text[j] === c && j - i - 1 <= 512) {
        for (const tok of text.slice(i + 1, j).split(/\s+/)) {
          if (!tok) continue;
          // The value of an --import / --loader flag is read as spelled: it alone is dropped, never the words beside it.
          if (top.lit) top.lit = 0;
          else {
            addWord(top, tok);
            if (LITERAL_PATH_FLAGS.has(tok)) {
              top.lit = 1;
              top.litMark = out.length;
            }
          }
        }
      }
      i = j + 1;
      continue;
    }
    if (c === "," || c === ";" || c === ":") {
      // The end of a flag's value. A value that is an expression (not a string) took operands from inner path calls: they go.
      const top = stack[stack.length - 1];
      if (top && c === ",") top.args++;
      if (top && c === "," && top.lit === 1) top.lit = 2;
      else if (top) {
        if (top.lit === 2) out.length = top.litMark;
        top.lit = 0;
      }
    }
    if (c === "(" || c === "[" || c === "{") {
      let callee = "";
      let k = i - 1;
      while (k >= 0 && (text[k] === " " || text[k] === "\t")) k--;
      if (c === "(") {
        if (text[k] === ")" && lastClose.at === k) callee = lastClose.callee === "createRequire" ? "require" : "";
        else {
          const m = /([A-Za-z_$][\w$]*)$/.exec(text.slice(Math.max(0, k - 63), k + 1));
          callee = m ? m[1]! : "";
        }
      }
      // Under an import( or run( a .join( array names nothing node loads, until a path call opens again.
      const up = stack[stack.length - 1];
      // A function body (`=> {`, `) {`) is code the call runs, not the argument expression: it is not quiet.
      const body = c === "{" && (text[k] === ")" || (text[k] === ">" && text[k - 1] === "="));
      const quiet = !PATH_CALLS.has(callee) && !body && (LITERAL_PATH_CALLS.has(callee) || (!!up && up.quiet));
      // A `[` that follows a value (`process.env["NODE"]`) is a subscript, not an array: its words pass up like a group's, except in a command, where the key is read as a stem and is no args array.
      const subscript = c === "[" && /[\w$)\]]/.test(text[k] ?? "") && !/(?:^|[^\w$])(?:return|yield|await|typeof|case|of|in|else|do|void|delete|new|throw)$/.test(text.slice(Math.max(0, k - 6), k + 1));
      stack.push({ open: subscript ? "s" : c, callee, pending: [], extra: [], lit: 0, litMark: 0, quiet, node: false, plain: false, args: 0 });
      i++;
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      const f = stack.pop();
      if (f) {
        const parent = stack[stack.length - 1];
        if (c === ")") lastClose = { at: i, callee: f.callee };
        let keep = false;
        let pass = false;
        // import( and run( read their own string arguments as spelled: those are dropped, and the operands an inner path call
        // already took stay.
        if (f.lit === 2) out.length = f.litMark;
        if (LITERAL_PATH_CALLS.has(f.callee)) {
          f.pending = [];
          f.extra = [];
          f.node = false;
          f.plain = false;
        }
        else if (f.open === "(") {
          if (f.callee === "") pass = true; // a grouping paren or an unnamed call: its words belong to the enclosing call
          else keep = PATH_CALLS.has(f.callee);
        } else if (f.open === "[" || f.open === "s") {
          keep = !f.quiet && /^\s*\.\s*join\s*\(/.test(text.slice(i + 1, i + 40));
          pass = !keep;
        } else pass = true;
        if (keep) {
          // fork takes a module path, so a program name there is a file name too.
          const cmd = COMMAND_CALLS.has(f.callee) && f.callee !== "fork";
          f.pending.forEach((w, k) => {
            if (!(cmd && k === 0 && PROGRAM_WORDS.has(w))) out.push(w);
          });
          for (const w of f.extra) out.push(w);
        } else if (pass && parent && (f.open === "[" || f.open === "s") && COMMAND_CALLS.has(parent.callee)) {
          // The args array of a command call: its items are arguments, not paths. Only the script a node command runs (or a command
          // that is not a literal, such as process.execPath) is one, and a bare name there is a file of the working directory.
          // A subscript here (`process.env["NODE"]`, `bins["evil"]`) keeps its first word as a stem, as before; it is no args array.
          // The first word keeps the position it always had in the parent's list; the words a node command adds beyond it go to the extra list.
          // A package runner's args array (spawn("npx", ["tool"])) may name one of the package's own bins in any item.
          if (commands && parent.pending.length > 0 && /^(?:npx|bunx|pnpx|npm|yarn|yarnpkg|pnpm|bun|corepack)$/.test(runnerName(programName(parent.pending[0]!)))) {
            for (const t of runnerMarks([parent.pending[0]!, ...f.pending], 0)) commands.push(t);
          }
          const first = parent.pending.length === 0 || NODE_PROGRAMS.has(parent.pending[0]!);
          const runs = first || !parent.plain || parent.node;
          if (runs && parent.callee !== "fork") {
            const stem = (w: string) => (/[./]/.test(w) ? w : `${w}.js`);
            if (f.open === "s") {
              if (f.pending[0] !== undefined) {
                addWord(parent, stem(f.pending[0]), true, !first);
                if (NODE_PROGRAMS.has(programName(f.pending[0]))) parent.node = true;
              }
            } else if (f.pending[0] !== undefined) {
              if (first) addWord(parent, stem(f.pending[0]));
              // Leading flags are skipped as flags but also kept as stems (a file may be named -v.js); the value of -r / --require
              // is a module path, taken as an operand.
              let k = 0;
              while (k < f.pending.length && f.pending[k]!.startsWith("-")) {
                addWord(parent, stem(f.pending[k]!), false, true);
                if (/^(?:-r|--require)$/.test(f.pending[k]!) && k + 1 < f.pending.length) addWord(parent, f.pending[++k]!, false, true);
                k++;
              }
              const script = f.pending[k];
              // A bare script is script.js (unique name anywhere) and what node resolves from the working directory.
              if (script !== undefined) {
                addWord(parent, stem(script), false, true);
                if (!/[./]/.test(script)) addWord(parent, CWD_MARK + script, false, true);
              }
            }
          }
        } else if (pass && parent) {
          // Small into large, so words under many nested brackets are not copied once per level.
          if (parent.pending.length < f.pending.length) [parent.pending, f.pending] = [f.pending, parent.pending];
          for (const w of f.pending) parent.pending.push(w);
          if (parent.extra.length < f.extra.length) [parent.extra, f.extra] = [f.extra, parent.extra];
          for (const w of f.extra) parent.extra.push(w);
          if (f.node) parent.node = true;
          if (f.plain) parent.plain = true;
        }
      }
      i++;
      continue;
    }
    i++;
  }
  return out;
}

// A key the scan has fully taken in: in the file set, scanned if it is scannable, and in the gyp set when a gyp command is the caller.
function settled(ctx: Ctx, key: string | undefined): boolean {
  if (!key || !ctx.files.has(key) || (ctx.fromGyp && !ctx.gypFiles.has(key))) return false;
  return scanDone(ctx, key) || key.endsWith(".node");
}

// The script files a glob matches (node --test 'test/**/*.js', test/** for a directory), or with no pattern the files node --test finds on
// its own: any file in a test directory, and test.js, test-*.js and *.test.js / *-test.js / *_test.js anywhere, outside node_modules.
// The glob is matched by walking its tokens over the path once each (no regular expression, so no backtracking), and the number of
// distinct patterns read per file set is capped: past it every script file counts, which is wider and never a hold.
const SCRIPT_FILE = /\.(?:[cm]?[jt]s)$/;
const GLOB_MEMO = new WeakMap<Map<string, string>, Map<string, string[]>>();
const GLOB_PATTERN_CAP = 64;
const GLOB_BRACE_CAP = 64;
type GlobToken = { k: "lit"; c: string } | { k: "one" } | { k: "star" } | { k: "any" } | { k: "dirs" } | { k: "set"; neg: boolean; ranges: [string, string][] };
// {a,b} alternatives, nested ones too; more than GLOB_BRACE_CAP results turn the rest of the groups into `*`.
function expandBraces(pat: string, budget = { n: GLOB_BRACE_CAP }): string[] {
  const open = pat.indexOf("{");
  if (open < 0) return [pat];
  let depth = 0;
  let close = -1;
  const cuts: number[] = [];
  for (let i = open; i < pat.length; i++) {
    if (pat[i] === "{") depth++;
    else if (pat[i] === "}" && --depth === 0) {
      close = i;
      break;
    } else if (pat[i] === "," && depth === 1) cuts.push(i);
  }
  if (close < 0) return [pat];
  const pre = pat.slice(0, open);
  const post = pat.slice(close + 1);
  const bounds = [open, ...cuts, close];
  const alts = bounds.slice(0, -1).map((from, i) => pat.slice(from + 1, bounds[i + 1]!));
  if (budget.n < alts.length) return expandBraces(`${pre}*${post}`, budget);
  budget.n -= alts.length - 1;
  const out: string[] = [];
  for (const alt of alts) for (const r of expandBraces(pre + alt + post, budget)) out.push(r);
  return out;
}
function globTokens(pat: string): GlobToken[] {
  const toks: GlobToken[] = [];
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i]!;
    if (c === "*" && pat[i + 1] === "*") {
      while (pat[i + 1] === "*") i++;
      if (pat[i + 1] === "/") {
        toks.push({ k: "dirs" });
        i++;
      } else toks.push({ k: "any" });
    } else if (c === "*") toks.push({ k: "star" });
    else if (c === "?") toks.push({ k: "one" });
    else if (c === "[" && pat.indexOf("]", i + 2) > 0) {
      const e = pat.indexOf("]", i + 2);
      let body = pat.slice(i + 1, e);
      const neg = body[0] === "!" || body[0] === "^";
      if (neg) body = body.slice(1);
      const ranges: [string, string][] = [];
      for (let m = 0; m < body.length; m++) {
        if (body[m + 1] === "-" && m + 2 < body.length) {
          ranges.push([body[m]!, body[m + 2]!]);
          m += 2;
        } else ranges.push([body[m]!, body[m]!]);
      }
      toks.push({ k: "set", neg, ranges });
      i = e;
    } else toks.push({ k: "lit", c });
  }
  return toks;
}
function globMatch(toks: GlobToken[], s: string): boolean {
  const m = s.length;
  jsStep(toks.length * (m + 1));
  let reach = new Uint8Array(m + 1);
  reach[0] = 1;
  for (const t of toks) {
    const next = new Uint8Array(m + 1);
    if (t.k === "star" || t.k === "any") {
      for (let j = 0; j <= m; j++) next[j] = reach[j] || (j > 0 && next[j - 1] && (t.k === "any" || s[j - 1] !== "/")) ? 1 : 0;
    } else if (t.k === "dirs") {
      let before = 0; // a position before j was reached
      for (let j = 0; j <= m; j++) {
        next[j] = reach[j] || (before && j > 0 && s[j - 1] === "/") ? 1 : 0;
        if (reach[j]) before = 1;
      }
    } else {
      for (let j = 0; j < m; j++) {
        if (!reach[j]) continue;
        const ch = s[j]!;
        if (t.k === "lit" ? ch === t.c : ch !== "/" && (t.k === "one" || t.ranges.some(([lo, hi]) => ch >= lo && ch <= hi) !== t.neg)) next[j + 1] = 1;
      }
    }
    reach = next;
  }
  return reach[m] === 1;
}
function globMatches(logical: Map<string, string>, pat: string): string[] {
  let memo = GLOB_MEMO.get(logical);
  if (!memo) GLOB_MEMO.set(logical, (memo = new Map()));
  const seen = memo.get(pat);
  if (seen) return seen;
  let test: (f: string) => boolean;
  if (pat === "") test = (f) => /(^|\/)test\//.test(f) || /(^|\/)(?:test|test-[^/]+|[^/]+[.\-_]test)\.[cm]?[jt]s$/.test(f);
  else if (pat.length > 512) test = () => false;
  else if (memo.size >= GLOB_PATTERN_CAP) test = () => true;
  else {
    const alts = expandBraces(pat).map((a) => {
      const toks = globTokens(a);
      let lead = "";
      for (const t of toks) {
        if (t.k !== "lit") break;
        lead += t.c;
      }
      return { toks, lead };
    });
    test = (f) => alts.some((a) => f.startsWith(a.lead) && globMatch(a.toks, f));
  }
  const hits: string[] = [];
  for (const f of logical.keys()) if (f.length <= 1024 && SCRIPT_FILE.test(f) && !/(^|\/)node_modules\//.test(f) && test(f)) hits.push(f);
  memo.set(pat, hits);
  return hits;
}
// node --env-file=F: a NODE_OPTIONS line of F loads the modules its -r / --import flags name, in every node the command starts.
function readEnvFile(ctx: Ctx, path: string): void {
  const key = findFile(ctx, path);
  const bytes = key === undefined ? undefined : ctx.bytes.get(key);
  if (key === undefined || bytes === undefined) return;
  let toks = (ctx.envTokens ??= new Map()).get(key);
  if (toks === undefined) {
    toks = [];
    ctx.envTokens.set(key, toks);
    jsStep(bytes.length);
    for (const line of dec.decode(bytes).split("\n")) {
      // The prefix is matched alone and the rest trimmed: one pattern for both backtracks on a long run of spaces.
      const m = /^\s*(?:export\s+)?NODE_OPTIONS\s*=/.exec(line);
      if (!m) continue;
      const value = line.slice(m[0].length).trim().replace(/^(["'])(.*)\1$/, "$2");
      const lineToks: string[] = [];
      commandTokens(`NODE_OPTIONS='${value.replace(/'/g, "'\\''")}' node`, lineToks);
      for (const t of lineToks) if (!t.startsWith(ENV_FILE_MARK)) toks.push(t);
    }
  }
  // A replay costs its tokens: a file named by many strings must still run the scan budget out.
  jsStep(toks.length);
  for (const t of toks) addLiteralToken(ctx, t);
}
function addLiteralToken(ctx: Ctx, token: string, operand = false): void {
  if (token.startsWith(RUN_MARK) || token.startsWith(PKG_MARK)) {
    readSelfTargets(ctx, selfTargets(ctx, token.slice(1)));
    return;
  }
  if (token.startsWith(BIN_MARK) || token.startsWith(SCRIPT_MARK)) {
    const w = token.slice(1);
    if (token.startsWith(SCRIPT_MARK) && typeof ctx.raw[w] === "string") return;
    for (const target of ownBinTargets(ctx, w)) readOwnBin(ctx, target);
    return;
  }
  if (token.startsWith(SCRIPT_RUN_MARK)) {
    if (!ctx.hold) runScript(ctx, token.slice(1), true);
    return;
  }
  if (token.startsWith(GLOB_MARK)) {
    if (!ctx.hold) for (const logical of globMatches(ctx.logical, token.slice(1))) addLogical(ctx, logical);
    return;
  }
  if (token.startsWith(NAME_MARK)) {
    if (!ctx.hold) {
      const w = token.slice(1);
      const idx = nameIndex(ctx.logical);
      for (const logical of [...(idx.names.get(w) ?? []), ...(idx.stems.get(w) ?? [])]) {
        // Each distinct file the name reaches is charged once: the literals of every scanned file are read again at each widen, and a name
        // and its stem can reach the same file, so a count of the times a name is read would hold a package that reaches few files.
        const reached = (ctx.nameFiles ??= new Set());
        if (!reached.has(logical)) {
          if (reached.size >= NAME_FILES_CAP) {
            fail(ctx, "unresolved: script depth");
            return;
          }
          reached.add(logical);
        }
        addLogical(ctx, logical);
      }
    }
    return;
  }
  if (token.startsWith(ENV_FILE_MARK)) {
    if (!ctx.hold) readEnvFile(ctx, token.slice(1));
    return;
  }
  if (token.startsWith(CWD_MARK)) {
    const w = token.slice(1);
    // A bare word, or a path from the working directory (a relative path in a command string), never one leaving it.
    if (w.length >= 1 && /^[A-Za-z0-9_@+][A-Za-z0-9_@+./-]*$/.test(w) && !/(^|\/)\.\.?(\/|$)/.test(w) && !ctx.hold) {
      if (findFile(ctx, w) !== undefined) addLogical(ctx, w);
    }
    return;
  }
  let t = token.replace(/\/{2,}/g, "/").replace(/^~(?:[+-]\d*|\d+)\/+/, "");
  while (t.startsWith("./")) t = t.slice(2);
  if (t.startsWith("/")) t = t.slice(1);
  if (t.startsWith("../")) t = t.slice(3);
  while (t.startsWith("./")) t = t.slice(2);
  if (!t || badPath(t) || /[*?[]/.test(t) || !/^[A-Za-z0-9_@.+/-]+$/.test(t)) return;
  if (t.includes("/")) {
    if (ctx.logical.has(t)) addLogical(ctx, t);
    // A path spelled without its extension (docs/run) names the file node resolves it to. It has a directory part, so it is a path
    // wherever it is quoted, unlike a bare word.
    else if (!ctx.hold && findFile(ctx, t) !== undefined) addLogical(ctx, t);
    return;
  }
  if (ctx.logical.has(t)) {
    addLogical(ctx, t);
    return;
  }
  if (t.length < 3) return;
  const idx = nameIndex(ctx.logical);
  if (!t.includes(".")) {
    // A bare word in a path call (join(dir, "run")) is the stem of run.js or run.node in any directory: every file of that stem stays in.
    if (!operand) return;
    const hits = idx.stems.get(t);
    if (hits && hits.length <= 16) {
      for (const logical of hits) if (!settled(ctx, ctx.logical.get(logical))) addLogical(ctx, logical);
    }
    return;
  }
  const hits = idx.names.get(t);
  if (hits && hits.length === 1) addLogical(ctx, hits[0]!);
}

// loaderAdd: followLoaders is adding this very key, so the scan cap does not charge it. Only this key: a script it reaches scans under the plain rule.
function scanAdded(ctx: Ctx, key: string, loaderAdd = false): void {
  if (ctx.hold || scanDone(ctx, key)) return;
  const base = key.slice(key.lastIndexOf("/") + 1);
  if (/\.(?:js|cjs|mjs)$/i.test(base)) {
    scanJs(ctx, key);
    return;
  }
  if (ctx.fromGyp) ctx.gypScanned.add(key);
  // A `.node` file is a binary nothing here reads. The wide read counts it against the scan cap as it always did (a name that reaches it, `require("./addon.node")`,
  // stops the scan at the cap); the narrow read does not: settled() already skips it by stem in the wide read, so only the narrow read would stop on a
  // file the wide read never took in, and hold a package whose version only moved.
  const addon = /\.node$/i.test(base) || (loaderAdd && LOADER_LIB.test(base));
  if (!((noWiden || loaderAdd) && addon) && capCount(ctx, "scanned") >= DEPTH && !(ctx.realSets ?? ctx).scanned.has(key) && !ctx.lookupSets?.scanned.has(key)) {
    fail(ctx, "unresolved: script depth");
    return;
  }
  if (addon) return;
  const text = dec.decode(ctx.bytes.get(key));
  // A file that is not JavaScript is read under an allowance of its own: it is not charged to the JavaScript file whose scan reached it.
  budgeted(text.length, () => scanAddedOther(ctx, key, base, text), () => fail(ctx, "scanner fault"));
}

function scanAddedOther(ctx: Ctx, key: string, base: string, text: string): void {
  if (/\.py$/i.test(base)) {
    ctx.scanned.add(key);
    followPyImports(ctx, key, text);
    // No runner keeps the precise walk. A run widens unless every argument is a
    // plain literal or a simple tail off a literal directory.
    if (!applyNonJs(ctx, text, "py")) {
      if (runsOtherFile(text)) narrowWiden(ctx, key);
      else addNative(ctx);
    }
    return;
  }
  if (/\.rb$/i.test(base)) {
    ctx.scanned.add(key);
    if (!applyNonJs(ctx, text, "rb")) {
      addNative(ctx);
      if (runsOtherFile(text)) addScannedLiterals(ctx);
    }
    return;
  }
  if (/\.(?:sh|bash)$/i.test(base)) {
    ctx.scanned.add(key);
    if (!applyNonJs(ctx, text, "sh") && (runsOtherFile(text) || sourcesOtherFile(text))) narrowWiden(ctx, key);
    return;
  }
  // A TS body is JavaScript-shaped, and nothing here reads it: a built path, a createRequire handle, a dynamic import or an
  // import it follows (`./helper`, no extension) can reach any file, so every file of the package is read.
  if (/\.(?:ts|tsx|mts|cts)$/i.test(base)) {
    ctx.scanned.add(key);
    widenEvery(ctx);
    narrowWiden(ctx, key);
    return;
  }
  // binding.gyp has a dot, so it is not an extensionless entry.
  if (/\.pl$/i.test(base)) {
    ctx.scanned.add(key);
    if (!applyNonJs(ctx, text, "pl")) narrowWiden(ctx, key);
    return;
  }
  if (!base.includes(".")) {
    ctx.scanned.add(key);
    if (!applyNonJs(ctx, text, "sh")) narrowWiden(ctx, key);
  }
}

function markHookFile(ctx: Ctx, token: string): void {
  if (!token || token.startsWith("-")) return;
  const logical = normalize(token);
  if (!logical || badPath(logical) || /[*?[]/.test(logical)) return;
  const named = ctx.hookNamed;
  const rec = NAMED_INERT.get(named);
  const before = named.size;
  named.add(logical);
  // The running count of inertNamedCount follows an add made outside the backslash reading (the adds of that one are taken back, and a size
  // that does not match the record counts the set again).
  if (rec && !ctx.inEsc && rec.size === before && named.size === before + 1) {
    rec.size++;
    if (ctx.logical.has(logical) && isInertSurface(logical)) rec.count++;
  }
}

// A file named by a command, resolved from the directory an earlier cd moved to as well as from the package root.
function noteHookArgCwd(ctx: Ctx, token: string): void {
  // A file named by an expansion the scan could not resolve (`sh tools/$N.sh`) may be any file of the package.
  if (token.includes(UNRESOLVED)) {
    // An unresolved part may name a file anywhere, docs and tests included: a bare word (`node -r $(cat n)`), a path word
    // in the package root (`node ./$(cat n)`) or with an unresolved directory. A path word whose directory is known
    // (`node docs/$(cat b)`) reads every file under that directory, inert ones included, and no others.
    const dir = token.includes("/") ? normalize(token.slice(0, token.lastIndexOf("/"))) : "";
    if (!dir || dir.includes(UNRESOLVED) || badPath(dir)) ctx.widenInert = true;
    else addUnder(ctx, dir);
    widenAll(ctx);
  }
  // After a `cd` a dotted path is resolved from that directory below, not from the package root.
  noteHookArg(ctx, token, Boolean(ctx.cwd));
  if (ctx.cwd && token && !token.startsWith("-") && !token.startsWith("/")) {
    const j = joinDir(ctx.cwd, token);
    if (j === undefined) {
      // A path that leaves the package: every file is read, and later checks are not switched off first.
      ctx.widenInert = true;
      widenAll(ctx);
    } else if (j === "") noteRootMain(ctx);
    else noteHookArg(ctx, j);
  }
}

// `node .` and `node lib/..` run the package root as a directory, as Node does: the manifest `main` as a file (with its added
// extensions), then as a directory's index, and index.js of the root when main names nothing. Only node reads a root this
// way: `tsc -p .` names the root without running it. A root with nothing to run is not a hold.
function nodeFile(ctx: Ctx, base: string): string | undefined {
  if (!mayResolve(ctx, base)) return undefined;
  for (const ext of ["", ".js", ".json", ".node"]) if (ctx.logical.has(base + ext)) return base + ext;
  return undefined;
}

function noteRootMain(ctx: Ctx): void {
  if (ctx.hold || !ctx.rootRuns) return;
  const manifest = ctx.logical.get("package.json");
  // Parsed once per scan: a hook of thousands of `node .` stages would parse a large manifest for each.
  const pj = manifest ? (ctx.rootManifest ??= { json: parseJson(ctx.bytes.get(manifest)) }).json : undefined;
  let rel = "";
  if (pj && typeof pj.main === "string") {
    const m = normalize(pj.main);
    const j = /[*?[\u0005$~]/.test(m) || m.startsWith("/") || /^[A-Za-z]:/.test(m) ? undefined : joinDir("", m);
    if (j === undefined) {
      fail(ctx, "unresolved: path");
      return;
    }
    rel = j;
  }
  const name = (rel ? nodeFile(ctx, rel) ?? nodeFile(ctx, `${rel}/index`) : undefined) ?? nodeFile(ctx, "index");
  if (!name) return;
  (ctx.selfRan ??= new Set()).add(name);
  markHookFile(ctx, name);
  addLogical(ctx, name);
}

function noteHookArg(ctx: Ctx, token: string, afterCd = false): void {
  // `.` is not a named file. Recording it would be an unresolved-path hold.
  // A glob still reaches addRef, so the glob and pattern-length caps stay holds.
  if (!token || token.startsWith("-")) return;
  const logical = normalize(token);
  if (!afterCd && /^(?:\.\/*)+$/.test(token)) {
    noteRootMain(ctx);
    return;
  }
  if (!afterCd && logical && /(^|\/)\.{1,2}(\/|$)/.test(logical) && !logical.startsWith("/") && !/^[A-Za-z]:/.test(logical) && !/[\u0005$~*?[]/.test(logical)) {
    // A path with a `.` or `..` segment names the file it resolves to (`lib/../x/evil.js` is x/evil.js). One that leaves the
    // package reads every file, as a path joined to an earlier `cd` does.
    const j = joinDir("", logical);
    if (j === undefined) {
      ctx.widenInert = true;
      widenAll(ctx);
    } else if (j === "") noteRootMain(ctx);
    else if (!badPath(j)) {
      markHookFile(ctx, j);
      addRef(ctx, j);
    }
    return;
  }
  if (!logical || badPath(logical)) return;
  markHookFile(ctx, token);
  addRef(ctx, token);
}

// No resolved file argument (python3 -c, rollup -c, cross-env, ./bin). Docs, tests, and
// workflows stay out. Files are recorded directly so a large package does not trip the depth cap.
// A widen means the run may have left this package's layout: those scripts live in other packages'
// manifests, so every non-root package.json joins the surface on every widen (tests/ and docs/ included, and
// the files under their folders). The root manifest is read on its own path.
function movedInto(ctx: Ctx, logical: string): boolean {
  // Each folder of the path is looked up (a hook of thousands of stages names thousands of directories: a walk over them per widen is quadratic).
  for (let k = logical.indexOf("/"); k >= 0; k = logical.indexOf("/", k + 1)) if (ctx.movedDirs.has(logical.slice(0, k))) return true;
  return false;
}

// The directories that hold a nested manifest, per file map (the map does not change during a scan).
const PKG_DIRS = new WeakMap<object, string[]>();
// The states a file set was widened in, per file set (widenAll, outside the backslash reading).
const WIDENED = new WeakMap<object, Set<string>>();
// How many files named by a command are inert files of the package: the only part of hookNamed that omitInert reads for a widen (a command
// that names a word per stage grows hookNamed at every stage, and must not change the key). markHookFile keeps the count as names are added;
// a record whose size is not the set's size (a copy, an add of the backslash reading that was taken back, a first call) is counted again.
const NAMED_INERT = new WeakMap<Set<string>, { size: number; count: number }>();
function inertNamedCount(ctx: Ctx): number {
  const named = ctx.hookNamed;
  let rec = NAMED_INERT.get(named);
  if (!rec || rec.size !== named.size) {
    let count = 0;
    for (const n of named) if (ctx.logical.has(n) && isInertSurface(n)) count++;
    rec = { size: named.size, count };
    NAMED_INERT.set(named, rec);
  }
  return rec.count;
}

function widenAll(ctx: Ctx): void {
  widened = true;
  if (noWiden) return;
  // The backslash reading widens once for the same state: what a widen adds depends on widenInert, the gyp flag and the moved folders
  // (which only grow), and a widen it already did is kept in its own records.
  if (ctx.inEsc) {
    const key = `${ctx.widenInert ? 1 : 0}${ctx.fromGyp ? 1 : 0}${ctx.movedDirs.size}`;
    const done = (ctx.widenDone ??= new Set());
    if (done.has(key)) return;
    done.add(key);
  } else {
    // The main reading widens once for the same state too (OUP-335): the stage pass met every distinct unknown stage with a full walk over the
    // files (a piped postinstall of S stages cost S times the file count). What a widen adds depends on the file set it adds to (a self-run
    // reads on a copy), widenInert, the gyp flag, the moved folders and the inert files of the package a command names (which only grow), and a
    // widen already done there has added all of it.
    let seen = WIDENED.get(ctx.files);
    if (!seen) WIDENED.set(ctx.files, (seen = new Set()));
    const key = `${ctx.widenInert ? 1 : 0}${ctx.fromGyp ? 1 : 0}${ctx.movedDirs.size}:${inertNamedCount(ctx)}`;
    if (seen.has(key)) return;
    seen.add(key);
  }
  // A directory that holds a nested manifest is another package: a run can land there, so its files are not
  // inert whatever folder name they sit under (tests/pkg, docs/pkg).
  let pkgDirs = PKG_DIRS.get(ctx.logical);
  if (!pkgDirs) {
    pkgDirs = [];
    for (const logical of ctx.logical.keys()) if (isManifest(logical) && logical.includes("/")) pkgDirs.push(logical.slice(0, logical.lastIndexOf("/") + 1));
    PKG_DIRS.set(ctx.logical, pkgDirs);
  }
  for (const [logical, key] of ctx.logical) {
    if (isManifest(logical)) {
      // The root manifest is read on its own path. A manifest under tests/ or docs/ is a package like any other.
      if (!logical.includes("/")) continue;
    } else if (!ctx.widenInert && omitInert(ctx, logical) && !pkgDirs.some((d) => logical.startsWith(d)) && !movedInto(ctx, logical)) continue;
    ctx.files.add(key);
    if (ctx.fromGyp) ctx.gypFiles.add(key);
  }
}

// A resolved file is the entry, and its own scan closes what it names.
// No resolved file still widens to every non-inert file.
const SHELL_KEYWORD = /^(?:if|then|else|elif|fi|do|done|while|until|for|in|case|esac|select|function|time)$/;
const STAGE_FILTERS = /^(?:cat|tee|grep|egrep|fgrep|rg|sort|uniq|head|tail|wc|cut|tr|echo|printf|ls|true|false|jq|tar|curl|wget|sed|awk|xargs|less|more|column|paste|tac|nl|fold|rev|base64|md5sum|shasum|sha256sum|date|sleep|read|test|\[)$/;
function closeUnknownRunner(ctx: Ctx, argv: string[], i: number): void {
  let resolved = false;
  const head = argv[i - 1] ?? "";
  const plain = !head.includes("/") && plainCommand(head);
  for (let j = i; j < argv.length; j++) {
    const arg = argv[j]!;
    if (arg.startsWith("-")) continue;
    // `printf -v N[0] ..` and `read -a N[0]` assign to a variable: the word after the flag is a name, not a file or a glob
    if ((binName(argv[i - 1] ?? "") === "printf" && argv[j - 1] === "-v") || (binName(argv[i - 1] ?? "") === "read" && /^-[A-Za-z]*a$/.test(argv[j - 1] ?? ""))) continue; // read -a N, read -ra N
    // A plain command (rm, mkdir, cp ...) runs nothing an expansion in its arguments names.
    if (!(plain && arg.includes(UNRESOLVED))) noteHookArgCwd(ctx, arg);
    const logical = normalize(arg);
    if (!logical || badPath(logical)) continue;
    const key = findKey(ctx, logical);
    if (key && !isManifest(key)) resolved = true;
  }
  // A stage of an unsplit line that is some other tool (cat, tee, python3, grep: no named file of the package, no package runner) widens
  // nothing: reading each as a bare unknown command would hold every pipeline. A package runner's stage keeps the bare widening.
  // The plain filters of a pipe (cat, tee, grep, sort, jq...) and the plain commands (rm, mkdir, cp...) widen nothing when the stage is just
  // that command. Every other stage keeps
  // the bare reader's widening: an interpreter, a build tool, a wrapper around a runner or a script.
  // A stage that is a shell keyword or `break`/`continue`/`shift` runs nothing (`fi`, `done`).
  const debris = SHELL_KEYWORD.test(head) || /^(?:break|continue|shift)$/.test(head);
  // A launcher word (`nice`, `env V=1`, `exec`, `nohup`) in front of a plain tool leaves the stage that tool: `env gulp` still widens.
  let eff = head;
  if (STAGE_PREFIX.test(head)) {
    const k = argv.slice(i).findIndex((w) => !w.startsWith("-") && !/^[0-9]+$/.test(w) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
    eff = k < 0 ? "" : argv[i + k]!;
  }
  const otherTool = ctx.stageRead === true && !head.includes("/") && (STAGE_FILTERS.test(runnerName(binName(eff))) || plainCommand(eff) || debris);
  if (!resolved && !otherTool) widenAll(ctx);
}

function evalCode(ctx: Ctx, code: string): void {
  // Record the require even when the rest of the expression is not a plain load.
  // The required file is still part of the surface. A dynamic require names its directory.
  const specs: string[] = [];
  const rest = code.replace(/require\(\s*(['"])(\.[^'"]*)\1\s*\)/g, (_full, _q, spec: string) => {
    specs.push(spec);
    return " ";
  });
  for (const spec of specs) addRef(ctx, spec);
  // Inline code with a quoted string that starts with # (or spells its first character as an escape) may name an imports map entry: any such string holds.
  if (/['"`](?:#|\\x23|\\u0023|\\u\{0*23\}|\\0*43)/i.test(code)) fail(ctx, "unresolved: imports");
  for (const dir of dynamicRequireDirs(code)) addUnder(ctx, dir);
  // A spec that holds an unresolved expansion (`require('./lib/$(cat n)')`) is matched above as a plain path: it names nothing.
  if (code.includes(UNRESOLVED) || /[+`$]/.test(code) || code.includes("process.env") || !specs.length || !/^[\s;]*$/.test(rest)) {
    fail(ctx, "unresolved: eval");
    // The inline code runs like a file named "-e" in the package root: the same JS hardening applies to it.
    if (code.includes(UNRESOLVED)) {
      ctx.widenInert = true;
      widenAll(ctx);
    } else if (!provablyStatic(code)) widenJs(ctx, "-e", code);
  }
}

// A redirect aborts the split, but `node-gyp` later in that same hook still compiles.
// The redirect itself is not a hold. `node safe.js > out` does not name node-gyp.
function noteUnparsedCompile(ctx: Ctx, body: string): void {
  if (/(?:^|&&|\|\||[;&\n])\s*node-gyp(?![\w-])/.test(body)) ctx.sawNodeGyp = true;
}

// A redirect, a backslash or a parenthesis keeps a text from being split into commands, and a command in it is then not
// dispatched. `make` is such a command: with no file to name it reads every file, so it is dispatched from the
// tolerant segments (the commands split outside quotes), with its redirects dropped.
// Does the line end inside a quote? (The shell would not run it.)
function opensQuote(l: string): boolean {
  let q: string | undefined;
  for (let i = 0; i < l.length; i++) {
    const c = l[i]!;
    if (q) {
      if (c === "\\" && q === '"') i++;
      else if (c === q) q = undefined;
    } else if (c === "\\") i++;
    else if (c === "'" || c === '"') q = c;
  }
  return q !== undefined;
}
const REDIRECT_TOKEN = /^(?:[0-9]*(?:>>?|<|>\||>&|<&)|&>>?)/;
function noteUnparsedMake(ctx: Ctx, text: string): void {
  if (ctx.hold || !/\b(?:make|gmake)\b/.test(text.replace(/[\\"']/g, ""))) return; // `ma\ke` is make
  for (const seg of logicalLines(text).filter((l) => !opensQuote(l)).flatMap((l) => shellSegments(l))) { // heredoc text, comments and a line that never closes a quote are not commands
    const argv: string[] = [];
    const toks = words(seg).map((t) => t.replace(/\\(.)/g, "$1")); // ma\ke is make
    for (let k = 0; k < toks.length; k++) {
      const t = toks[k]!;
      if (REDIRECT_TOKEN.test(t)) {
        if (/^(?:[0-9]*(?:>>?|<|>\||>&|<&)|&>>?)$/.test(t)) k++; // the target is the next word
        continue;
      }
      argv.push(t);
    }
    // the command word: past assignments, compound-command keywords and wrappers with their options
    let h = 0;
    while (h < argv.length) {
      const t = argv[h]!;
      if (ASSIGN.test(t) || /^(?:if|then|elif|else|do|while|until|!|\{|time)$/.test(t)) h++;
      else if (/^(?:env|command|builtin|exec|nice|nohup|setsid|stdbuf|ionice)$/.test(binName(t))) {
        h++;
        while (h < argv.length && argv[h]!.startsWith("-")) h += /^-[nuCcpt]$/.test(argv[h]!) ? 2 : 1; // nice -n 5, env -u X
      } else break;
    }
    if (h < argv.length && (/^g?make$/.test(binName(argv[h]!)) || /^["']?\$\{?(?:MAKE|GMAKE)\b/.test(argv[h]!)) && ctx.depth < DEPTH) {
      ctx.depth++;
      dispatch(ctx, argv.map((a) => reQuote(ctx, a)).join(" "));
      ctx.depth--;
    }
  }
}

// The logical lines of a body: what the shell reads as one command line. A newline inside quotes, a substitution or
// after a backslash does not end one; a comment is dropped; the text of a heredoc is skipped up to its terminator.
// An unclosed quote, substitution or heredoc takes the rest of the body.
/** Test seam, no effect on any result: how many times an install view cut a line into logical lines or stages instead of reading the shared result (a count of work, for a test that must not depend on a clock). */
export const scanWork = { lines: 0, stages: 0 };
function logicalLines(text: string, heredocs?: string[], capped?: { hit: boolean }): string[] {
  // The same text read again (the narrow read of an install view repeats the wide read's lines) gives the same lines: the result depends on the text alone.
  // The cap flag is always computed, so a call that does not ask for it and one that does share one table entry.
  const memo = scanMemo()?.lines;
  const hit = memo?.get(text);
  if (hit) {
    heredocs?.push(...hit.hds);
    if (capped && hit.hit) capped.hit = true;
    return hit.out;
  }
  const hds: string[] = [];
  const cap = { hit: false };
  scanWork.lines++;
  const out = withScanBudget(() => logicalLinesAt(text, hds, cap));
  heredocs?.push(...hds);
  if (capped && cap.hit) capped.hit = true;
  if (memo && memo.size < SCAN_MEMO_MAX) memo.set(text, { out, hds, hit: cap.hit });
  return out;
}
function logicalLinesAt(text: string, heredocs: string[] | undefined, capped: { hit: boolean } | undefined): string[] {
  const out: string[] = [];
  // The line so far, as parts and its last 12 characters: indexing into a long string being appended to is quadratic.
  const parts: string[] = [];
  let tail = "";
  let blank = true;
  let i = 0;
  let esc = false;
  const pend: { delim: string; strip: boolean; quoted: boolean }[] = [];
  let unclosed = 0; // spans that did not close: each one scans to the end of the text, so only a few are read on
  const put = (x: string): void => {
    if (!x) return;
    parts.push(x);
    tail = (tail + x).slice(-12);
    if (blank && x.trim()) blank = false;
  };
  const flush = (): void => {
    if (!blank) out.push(parts.join(""));
    parts.length = 0;
    tail = "";
    blank = true;
  };
  const span = (end: number): void => {
    put(text.slice(i, Math.min(end, text.length)));
    i = Math.min(end, text.length);
  };
  while (i < text.length) {
    const c = text[i]!;
    const wasEsc = esc;
    esc = false;
    if (c === "\\") {
      if (text[i + 1] === "\n") i += 2;
      else {
        put(c + (text[i + 1] ?? ""));
        i += 2;
        esc = true;
      }
      continue;
    }
    if (c === "'") {
      const e = text.indexOf("'", i + 1);
      span(e < 0 ? text.length : e + 1);
      continue;
    }
    if (c === "$" && text[i + 1] === "'") {
      span(endAnsi(text, i + 1) + 1);
      continue;
    }
    if (c === "$" && text[i + 1] === "[") { // legacy arithmetic: a << inside is a shift
      const e = text.indexOf("]", i + 2);
      span(e < 0 ? text.length : e + 1);
      continue;
    }
    if (c === "$" && text[i + 1] === "{") {
      const e = endBrace(text, i + 2);
      if ((e < 0 || braceRanToEnd) && ++unclosed > UNCLOSED_SPANS) {
        if (capped) capped.hit = true;
        span(text.length);
      } else span(e < 0 ? i + 2 : e);
      continue;
    }
    if (c === "(" && text[i + 1] === "(" && (blank || /[;&|!{]\s*$|(?:^|[\s;&|(])(?:if|while|until|elif|then|do|else|time)\s*$/.test(tail))) { // `(( n <<= 1 ))`: arithmetic, not a heredoc
      const e = endParen(text, i + 1);
      span(e < 0 ? text.length : e);
      continue;
    }
    if (c === '"') {
      span(endDq(text, i) + 1);
      continue;
    }
    if (c === "`" || (c === "$" && text[i + 1] === "(")) {
      const e = c === "`" ? endTick(text, i) : endParen(text, i + 2);
      span(e < 0 ? text.length : e);
      continue;
    }
    if (c === "#" && (parts.length === 0 || (/[\s;&|(]/.test(tail.slice(-1)) && !wasEsc))) {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "<" && text[i + 1] === "<") {
      if (text[i + 2] === "<") {
        put("<<<");
        i += 3;
        continue;
      }
      const h = heredocWord(text, i + 2);
      span(h.end);
      if (h.delim && !/^\d+$|^=/.test(h.delim)) pend.push(h); // `1 << 2` and `n <<= 1` are shifts
      continue;
    }
    if (c === "\n") {
      flush();
      i = skipHeredocs(text, i + 1, pend, heredocs ? (t) => heredocs.push(t) : undefined);
      pend.length = 0;
      continue;
    }
    put(c);
    i++;
  }
  flush();
  return out;
}

// The runners of a script of this package. A stage that starts with one runs that script wherever the line sits.
const SCRIPT_RUNNERS = new Set(["npm", "yarn", "pnpm", "bun", "run-s", "run-p", "npm-run-all"]);
const STAGE_SCRIPT_WORDS = new Set(["test", "t", "tst", "start", "stop", "restart"]);
// npm words that run lifecycle scripts without naming them: the scripts each one runs.
const NPM_LIFECYCLE: Record<string, string[]> = {
  it: ["test"],
  cit: ["test"],
  "install-test": ["test"],
  "install-ci-test": ["test"],
  pack: ["prepack", "prepare", "postpack"],
  version: ["preversion", "version", "postversion"],
};
// The lifecycle words that also run a named script themselves: --ignore-scripts does not stop that one.
const NPM_RUNS_NAMED: Record<string, string[]> = { it: ["test"], cit: ["test"], "install-test": ["test"], "install-ci-test": ["test"] };
// `npm pack` and `npm version` run this package's lifecycle scripts only for a directory spec (pack) or a version operand
// (version): `npm pack ms@2.1.3` packs a registry package and a bare `npm version` only lists versions.
// A literal registry spec: a name or @scope/name with an optional @tag, range or version that is not a path. A bare word with no
// slash is a registry name to npm; anything with an expansion, a path, a git or http spec or user/repo is not one.
function isRegistrySpec(o: string): boolean {
  return /^(?:@[a-z0-9~._-]+\/)?[a-z0-9~._-]+(?:@(?:[A-Za-z0-9^<>=*]|~[0-9])[A-Za-z0-9^~<>=*.+|_-]*)?$/.test(o) && !/^[.]/.test(o);
}
// A tarball path with a literal name: it is a file, so no hook of this package runs for it.
function isTarballPath(o: string): boolean {
  return /^(?:file:)?[A-Za-z0-9._/@+-]+\.(?:tgz|tar\.gz|tar)$/.test(o);
}
// `npm pack` and `npm version` run this package's lifecycle scripts for a directory spec (pack) or a version operand (version):
// `npm pack ms@2.1.3` packs a registry package and a bare `npm version` only lists versions. Pack is quiet only when every
// operand is a literal registry spec or tarball path; a computed, local, git or alias operand keeps the lifecycle.
function npmLifecycleApplies(sub: string, rest: string[]): boolean {
  if (sub !== "pack" && sub !== "version") return true;
  const ops: string[] = [];
  let unsure = false; // a flag this does not know may take the next word as its value
  for (let k = 0; k < rest.length; k++) {
    const w = rest[k]!;
    if (w === "--") {
      ops.push(...rest.slice(k + 1)); // after -- every word is an operand
      break;
    }
    if (w.startsWith("-")) {
      if (NPM_WORKSPACE_WIDEN.test(w)) return true; // a workspace or prefix flag moves the run to another package: its scripts run
      if (NPM_VALUE_FLAG.test(w) && !w.includes("=")) k++;
      else if (w === "--ignore-scripts" && /^(?:true|false|1|0)$/.test(rest[k + 1] ?? "")) k++;
      else if (w.startsWith("--") && !w.includes("=") && !NPM_BOOL_FLAG.test(w)) unsure = true;
      continue;
    }
    ops.push(w);
  }
  if (sub === "pack") return unsure || ops.length === 0 || !ops.every((o) => isRegistrySpec(o) || isTarballPath(o));
  return ops.length > 0; // npm reads any operand as a version (any run of v and = is stripped), so every operand counts
}
// `env -i`, `env -` and `env -u npm_config_ignore_scripts` clear the variable.
function envClears(words: string[]): boolean {
  for (let k = 0; k < words.length; k++) {
    const w = words[k]!;
    if (!w.startsWith("-") && !ASSIGN.test(w)) return false;
    if (w === "-i" || w === "-" || w === "--ignore-environment") return true;
    if ((w === "-u" || w === "--unset") && words[k + 1] === "npm_config_ignore_scripts") return true;
    if (/^(?:-u|--unset=)npm_config_ignore_scripts$/.test(w)) return true;
  }
  return false;
}
const LAUNCHER_PREFIX = /^(?:env|command|builtin|exec|nohup|time|nice|sudo|stdbuf|timeout|corepack)$/;
// Names the shell only looks up, never runs.
const LOOKUP_ONLY = /^(?:type|which|hash)$/;
// npm subcommands that run no script of this package.
const NPM_READ_ONLY = new Set(["help", "view", "v", "show", "info", "config", "c", "get", "set", "ls", "list", "la", "ll", "outdated", "audit", "prefix", "root", "bin", "whoami", "search", "s", "find", "explain", "why", "doctor", "ping", "fund", "help-search", "docs", "repo", "bugs", "home"]);
// npm flags that take a separate value, and long flags known to take none.
const NPM_VALUE_FLAG = /^(?:--(?:cache|prefix|workspace|userconfig|globalconfig|registry|loglevel|tag|otp|scope|access|script-shell|include|omit|audit-level|install-strategy|before|logs-dir|tmp|cafile|cert|key|proxy|https-proxy|noproxy|node-options|call|package|message|tag-version-prefix|logs-max|init-module|fetch-retries|fetch-timeout|location|lockfile-version|pack-destination|preid)|-w|-C|-c|-m)$/;
const NPM_BOOL_FLAG = /^--(?:silent|quiet|verbose|json|global|force|yes|no|dry-run|production|ignore-scripts|if-present|workspaces|include-workspace-root|no-[a-z-]+|foreground-scripts|offline|prefer-offline|prefer-online|legacy-peer-deps|save|save-dev|no-save|audit|fund|help|version|parseable|long|all|link|unicode|color|progress|ws)$/;
// `--ignore-scripts` (and its env spelling) switch every pre/post and lifecycle script off, not the named one.
const IGNORE_FLAG_ON = /^--ignore-scripts(?:=(?:true|1))?$/;
const IGNORE_FLAG_OFF = /^(?:--no-ignore-scripts|--ignore-scripts=(?:false|0|))$/;
const IGNORE_ENV_ON = /^npm_config_ignore_scripts=(?:true|1)$/;
const IGNORE_ENV_OFF = /^npm_config_ignore_scripts=/i; // any other value, an empty one included, leaves scripts on
// The last setting wins: the value the flags give (undefined when none names it), or the env assignments give.
function flagIgnore(words: string[]): boolean | undefined {
  let r: boolean | undefined;
  for (let k = 0; k < words.length; k++) {
    const w = words[k]!;
    if (w === "--ignore-scripts" && /^(?:true|false|1|0)$/.test(words[k + 1] ?? "")) {
      // npm's parser takes a boolean word after the flag as its value
      r = /^(?:true|1)$/.test(words[++k]!);
    } else if (IGNORE_FLAG_ON.test(w)) r = true;
    else if (IGNORE_FLAG_OFF.test(w)) r = false;
  }
  return r;
}
function envIgnore(words: string[]): boolean | undefined {
  let r: boolean | undefined;
  for (const w of words) {
    if (IGNORE_ENV_ON.test(w)) r = true;
    else if (IGNORE_ENV_OFF.test(w)) r = false;
  }
  return r;
}
// The package runners a stage can run a program through (`npx`, `bunx`, `pnpm dlx`, `yarn exec`, `bun x`); the runner list of dispatchScriptStages and runsProgramAt.
const PKG_RUNNERS = /^(?:npx|bunx|pnpx|yarn|yarnpkg|pnpm|bun)$/;
// Whether a line cut off by the nesting depth runs anything but a builtin that runs nothing (echo, printf, true), or a program whose name is unresolved,
// in any command of it (a shell's -c body, eval's and xargs's command included): an unresolved word that is only an argument of a named program is not one.
const CUT_SAFE = new Set(["echo", "printf", "true", "false", ":", "test", "[", "[[", "export", "set", "unset", "cd", "pwd", "exit", "return", "shift", "read", "local", "declare", "readonly"]);
function cutRisk(text: string, d = 0): boolean {
  if (d > 64) return true;
  for (const stage of shellStages(text).stages) {
    const ws = stageCommand(stage.map((w) => w.t));
    if (!ws.length) continue;
    const bin = binName(ws[0]!);
    // Only a shell builtin that runs nothing (echo, printf, true) is safe past the cut: any other program may run a file or a package.
    if (ws[0]!.includes(UNRESOLVED)) return true;
    // A command string is judged by what it runs (below), every pick of a shell's body; a shell with no -c body runs a file.
    let inner: string[] = [];
    const bodies = shellBodies(ws);
    if (bodies) {
      if (!bodies.length) return true;
      inner = bodies;
    } else if (bin === "eval" || bin === "cross-env-shell") inner = [ws.slice(1).join(" ")];
    else if (bin === "xargs") inner = [ws.slice(1).filter((w) => !w.startsWith("-")).join(" ")];
    else if (!CUT_SAFE.has(bin)) return true;
    if (inner.some((t) => cutRisk(t, d + 1))) return true;
  }
  return false;
}

// The command a stage runs, past assignments, keywords and launcher prefixes (`env -i A=1`, `nice -n 5`, `nohup`, `corepack`).
function stageCommand(words: string[], assigns?: string[]): string[] {
  let h = 0;
  while (h < words.length) {
    const w = words[h]!;
    if (ASSIGN.test(w) || STAGE_KEYWORD.test(w)) {
      if (assigns && ASSIGN.test(w)) assigns.push(w);
      h++;
    }
    else if (w === "function") h += 2;
    else if (LOOKUP_ONLY.test(w)) return []; // `type`, `which` and `hash` only look names up
    else if (LAUNCHER_PREFIX.test(binName(w))) {
      const bin = binName(w);
      // `command -v npm` and `command -V npm` look the name up: nothing runs.
      if (bin === "command") {
        // Only a flag right after \`command\` (before the command word) is a lookup flag: \`command npm run x -- -v\` runs npm.
        let q = h + 1;
        while (q < words.length && words[q]!.startsWith("-")) if (/^-[A-Za-z]*[vV][A-Za-z]*$/.test(words[q++]!)) return [];
      }
      h++;
      // timeout, nice, stdbuf and the other wrappers of the table: its options and operands, read as the other readers read them (an option it does not know is read as before the table).
      if (Object.hasOwn(WRAP_STEP, bin)) {
        const j = wrapStep(bin, words, h);
        if (j !== undefined) {
          h = j;
          while (h < words.length && ASSIGN.test(words[h]!)) h++; // an assignment after a wrapper is a command word, not the setting
          continue;
        }
      }
      const takes = PREFIX_VALUE_FLAG[bin];
      while (h < words.length && (words[h]!.startsWith("-") || ASSIGN.test(words[h]!))) {
        const x = words[h]!;
        // In a replay, env's `--split-string=<line>` is the command line itself: its words are the command that follows.
        if (inLoose && bin === "env" && x.startsWith("--split-string=")) {
          words = [...words.slice(0, h), ...x.slice(15).split(/\s+/).filter(Boolean), ...words.slice(h + 1)];
          break;
        }
        if (bin === "env" && ASSIGN.test(x)) assigns?.push(x); // only env takes assignments: after another launcher one is a command word, read as a runner's env or not, never as the setting
        else if (bin === "env" && envClears([x, words[h + 1] ?? ""])) assigns?.push("npm_config_ignore_scripts="); // the variable is cleared
        h += takes && takes.test(x) && !(bin === "env" && envUnsetNamesCommand(x, words[h + 1])) ? 2 : 1;
      }
      if (bin === "timeout" && h < words.length && /^[0-9.]+[smhd]?$/.test(words[h]!)) h++;
    } else break;
  }
  return words.slice(h);
}

// The command a stage runs past the wrappers the unpiped reader unwraps (WRAP_BINS, WRAPPER_SPEC): the words of the stage from the
// command on, or the words it was given when what the wrapper runs cannot be told apart as the end of the stage.
function unwrapEvalStage(ws0: string[], stage: StageWord[], layers = 8, raw = false): string[] {
  let ws = ws0;
  for (let guard = 0; guard < layers && ws.length > 1; guard++) {
    const bin = runnerName(ws[0]!.replace(/^\\+/, ""));
    let inner: string[] | undefined;
    if (bin === "dotenv") {
      // dotenv-cli: its options (-e FILE, -v NAME=VALUE, -p VAR, -c [ENV], -o, -x, ...) come first, then `--` or the command.
      let i = 1;
      while (i < ws.length && ws[i]!.startsWith("-") && ws[i] !== "--") i += /^-[evp]$/.test(ws[i]!) ? 2 : 1;
      if (ws[i] === "--") i++;
      inner = ws.slice(i);
    } else if (/^(?:npx|bunx|pnpx)$/.test(bin) || (/^(?:npm|pnpm|yarn)$/.test(bin) && /^(?:exec|dlx)$/.test(ws[1] ?? ""))) {
      // A package runner runs the command after its own options (`npx -y node ...`, `pnpm exec node ...`, `npm exec -- node ...`).
      let i = /^(?:npx|bunx|pnpx)$/.test(bin) ? 1 : 2;
      while (i < ws.length && ws[i]!.startsWith("-") && ws[i] !== "--") i += /^(?:-p|--package|-w|--workspace|--prefix|--cache|--userconfig|-C|--dir|-F|--filter|--registry)$/.test(ws[i]!) ? 2 : 1;
      if (ws[i] === "--") i++;
      inner = ws.slice(i);
    } else if (WRAP_BINS.has(bin) || WRAPPER_SPEC[bin]) {
      const un = unwrapSink(ws, raw).words;
      const own = stripWrapper(ws);
      inner = own && (un.length >= ws.length || own.length < un.length) ? own : un;
    }
    if (!inner || !inner.length || inner.length >= ws.length) break;
    // The words stay a tail of the stage, so each keeps its expansion marks.
    if (inner.some((w, j) => stage[stage.length - inner!.length + j]?.t !== w)) break;
    ws = raw ? inner : stageCommand(inner);
  }
  return ws;
}

// Does the stage `node -e <code>` (or -p, --eval, --print, also `--eval=<code>`) have an expansion in any of its eval code words (node runs the last, the unpiped
// reader scans them all)? The code words are checked, and for node the script's arguments too (a literal path script keeps the directory-scoped read, see below). The line is read with an expansion it could not resolve already replaced
// by UNRESOLVED, so that counts as one.
const hasExpansion = (w: StageWord | undefined): boolean => w !== undefined && (w.sub || w.v || w.t.includes(UNRESOLVED));
function stageEvalsExpansion(stage: StageWord[]): boolean {
  const ws = unwrapEvalStage(stageCommand(stage.map((w) => w.t)), stage);
  if (!ws.length || !/^(?:node|nodejs|bun)$/.test(foldedBin(ws[0]!))) return false;
  const at = stage.length - ws.length; // index of ws[0] in the stage
  // stageCommand can rewrite a word into several (env --split-string): ws is then no tail of the stage, its words have no marks to read, and the stage holds. A guard only: no line tried (env --split-string with or without an expansion, piped or in a shell body) reaches it with the guard removed.
  if (at < 0) return true;
  // bun's own subcommands (build, install, test, ...) run no script word, and their flags are their own (`bun build src/i.ts -e "$EXT"`: -e is --external): the unpiped line releases, so does this.
  // Anything else, node included: the eval code words, then the script's arguments.
  if (foldedBin(ws[0]!) === "bun" && ws[1] !== undefined && PM_OWN.bun!.has(ws[1])) return false;
  // A literal path word (`node lib/ok.js "$X"`) keeps the directory-scoped read, and so does an unresolved script word itself (`node "$F"`): the unpiped line releases them too.
  const pathScript = ws.slice(1).some((x) => !x.startsWith("-") && x.includes("/") && !x.includes(UNRESOLVED));
  const preload = /^(?:-r|--require|--import|--loader|--experimental-loader)$/;
  for (let k = 1; k < ws.length; k++) {
    const w = ws[k]!;
    if (/^--(?:eval|print)=/.test(w) || /^-[A-Za-z]*[ep][A-Za-z]*=/.test(w)) {
      if (hasExpansion(stage[at + k])) return true;
    } else if (w === "--eval" || w === "--print" || (/^-[A-Za-z]+$/.test(w) && /[ep]/.test(w))) {
      if (hasExpansion(stage[at + k + 1])) return true;
    } else if (pathScript || /^--(?:require|import|loader|experimental-loader)=/.test(w)) {
      continue;
    } else if (w.startsWith("-") ? w.includes("=") : k > 1 && !preload.test(ws[k - 1] ?? "")) {
      // A word with an expansion (a script's argument, an option's value, a word with a `/` in it): the unpiped reader holds the package for it, node's preload words aside. bun's script word counts like node's.
      if (hasExpansion(stage[at + k])) return true;
    }
  }
  return false;
}

// The same question for the bodies a line runs inside itself: the text a shell's -c is given and the substitutions ($(...), backticks) are lines of their own, so a
// `node -e` with an expansion in one of them is read as it is at the top level. A body is read through its stages and, in turn, its own bodies; past the depth cap a body
// that names node or bun holds, as a body the scan cannot read to the end.
const EVAL_BODY_DEPTH = 6;
function bodyEvalsExpansion(text: string, depth: number): boolean {
  if (depth > EVAL_BODY_DEPTH) return /\b(?:node|nodejs|bun)\b/.test(text);
  return shellStages(text).stages.some(stageEvalsExpansion) || nestedEvalsExpansion(text, depth) || stageHazard(text, depth + 1, undefined, false).hit;
}
// GNU getopt_long takes any unique prefix of a long option, so `--split`, `--un` and `--chd` are the full options: `name` is read when w is "--" and a prefix of it
// at least `min` letters long, with its `=value` when it has one. A prefix GNU finds ambiguous is read too, which only widens the hold.
function longOpt(w: string, name: string, min: number): { eq: string | undefined } | undefined {
  if (!w.startsWith("--")) return undefined;
  const eq = w.indexOf("=");
  const n = w.slice(2, eq < 0 ? undefined : eq);
  if (n.length < min || !name.startsWith(n)) return undefined;
  return { eq: eq < 0 ? undefined : w.slice(eq + 1) };
}
const longTakesNext = (w: string, name: string, min: number): boolean => longOpt(w, name, min)?.eq === undefined && longOpt(w, name, min) !== undefined;
// env's -S in any spelling: `-S str`, `-Sstr`, a flag group that ends in S or has the string after it (`-iS str`, `-vSstr`, `-0S str`), `--split-string str`, `--split-string=str`
// and a prefix of it (`--split str`). The string is the word after it unless it is attached; `used` is the number of words the option takes.
function envSplit(w: string, next: string | undefined): { str: string | undefined; used: 1 | 2 } | undefined {
  const l = longOpt(w, "split-string", 1);
  if (l) return l.eq !== undefined ? { str: l.eq, used: 1 } : { str: next, used: 2 };
  const m = /^-[0iv-]*S(.*)$/s.exec(w); // a second dash is a no-value flag of the cluster for BSD env (`--iS str`, `--Sstr`)
  if (m) return m[1] ? { str: m[1], used: 1 } : { str: next, used: 2 };
  return undefined;
}
// The env options the all-layers wrapper walk skips a value for. It stays this narrow (-u and -C): reading -P or -a's
// value there would step over a wrapper written after them, which that walk holds today (`env -P cross-env-shell '...'`).
const ENV_SINK_VALUE_OPT = { test: (w: string): boolean => /^-[uC]$/.test(w) || longTakesNext(w, "unset", 1) || longTakesNext(w, "chdir", 1) };
// The options the stage reader skips a value for: also -P PATH (BSD) and -a NAME (GNU), alone or last in a cluster of the no-value flags 0, i and v (`-iu NAME`,
// `-iP PATH`). The first value letter in a cluster takes the rest of the word or the next word, so `-uP sh -c ...` runs sh and `-Pu` is no value form here.
// --argv0 is not read (BSD env has no such option, and a word after it stays a possible command).
// env --unset WORD: BSD env reads --unset and --un as no-value options and runs the next word (`env --unset sh -c ...` runs sh); GNU env takes it as NAME.
// The word is no NAME when it is a shell, an interpreter or a wrapper: the stage is read as the BSD env runs it, and shellStages adds the stage as the GNU
// env runs it (the option takes the word), so the line holds when either reading holds.
function envUnsetNamesCommand(flag: string, next: string | undefined): boolean {
  const l = longOpt(flag, "unset", 2); // BSD env takes the word after `--u` as its value; only `--un` and `--unset` take none
  if (!l || l.eq !== undefined || next === undefined) return false;
  const n = runnerName(next);
  return SINK_WORD.test(n) || WRAP_BINS.has(n) || STAGE_RUNNER.test(n);
}
const ENV_STAGE_VALUE_OPT = { test: (w: string): boolean => /^-[0iv]*[uCPa]$/.test(w) || longTakesNext(w, "unset", 1) || longTakesNext(w, "chdir", 1) };
// env's options that take the next word as a value, read by the one-layer wrapper walk: -u NAME and -P PATH
// (macOS and GNU), -C DIR, --chdir, -a and --argv0 (GNU), also last in a cluster (`-iu NAME`). A value is never an -S word: `env -a -S '...'` reads the
// -S text, as a reader that does not know -a's value does.
const ENV_VALUE_OPT = { test: (w: string): boolean => /^-[A-Za-z]*[uCPa]$/.test(w) || longTakesNext(w, "unset", 1) || longTakesNext(w, "chdir", 1) || w === "--argv0" };
function envTakesValue(w: string, next: string | undefined): boolean {
  return ENV_VALUE_OPT.test(w) && !/S/.test(w.slice(1, -1)) && !(next !== undefined && envSplit(next, undefined) !== undefined);
}
// The text a wrapper outside the shell list runs as a line of its own (the unpiped reader reads it as one): `cross-env-shell [A=1] <line>`, `flock [opts] file -c <line>`
// (also --command), `env -S <line>` (--split-string). Read from the stage's own words, since stageCommand treats env as a prefix and flock's -c as a flag.
// Two walks past the wrappers in front: one layer at a time (all layers at once would step over a flock or env -S behind them), and all layers at once
// (which steps past `command`, `builtin` and an env with no -S that the one-layer step stops at). Both lines are read, so a wrapper stack that either walk reaches holds.
function wrapperLineTexts(stage: StageWord[]): string[] {
  const lines = [wrapperLineWalk(stage, true), wrapperLineWalk(stage, false)].filter((t): t is string => t !== undefined);
  return lines.length === 2 && lines[0] === lines[1] ? [lines[0]!] : lines;
}
function wrapperLineWalk(stage: StageWord[], oneLayer: boolean): string | undefined {
  const words = stage.map((w) => w.t);
  let i = 0;
  while (i < words.length && ASSIGN.test(words[i]!)) i++;
  // Each pass moves i forward, so the walk ends; there is no cap on the number of wrappers.
  for (let guard = 0; guard <= words.length && i < words.length; guard++) {
    const bin = runnerName(words[i]!.replace(/^\\+/, ""));
    const rest = words.slice(i + 1);
    if (bin === "cross-env-shell") {
      let k = 0;
      while (k < rest.length && (rest[k]!.startsWith("-") || ASSIGN.test(rest[k]!))) k++;
      return k < rest.length ? rest.slice(k).join(" ") : undefined;
    }
    if (bin === "flock") {
      for (let k = 0; k < rest.length; k++) {
        // `-c` may be one of several short flags (`-nc`); it takes the command string as its value.
        if (/^(?:-c|-[A-Za-z]+c)$/.test(rest[k]!) || longTakesNext(rest[k]!, "command", 3)) return rest[k + 1];
        const lc = longOpt(rest[k]!, "command", 3);
        if (lc?.eq !== undefined) return lc.eq;
      }
      return undefined;
    }
    if (bin === "env") {
      let k = 0;
      for (; k < rest.length; k++) {
        // The words after the string are arguments of the command it names: the line is the string and them (`env -S cross-env-shell 'node -e "$x"'`).
        const sp = envSplit(rest[k]!, rest[k + 1]);
        if (sp) return sp.str === undefined ? undefined : [sp.str, ...rest.slice(k + sp.used)].join(" ");
        // An option that takes its value as the next word (`-u NAME`, `-C DIR`): the value is no command word. The one-layer walk reads every
        // value option; the all-layers walk reads only -u and -C (the stage reader also reads -P and -a, ENV_STAGE_VALUE_OPT), so a word after -P (BSD and GNU
        // take a value there) or -a (GNU takes the next word whole, so it is never a command) is read as a possible command by that walk: it holds more, never less.
        if (oneLayer ? envTakesValue(rest[k]!, rest[k + 1]) : ENV_SINK_VALUE_OPT.test(rest[k]!)) {
          k++;
          continue;
        }
        if (rest[k]!.startsWith("-") || ASSIGN.test(rest[k]!)) continue;
        break;
      }
      // No -S: env runs the command word that follows its options and assignments (`env FOO=1 cross-env-shell ...`), which may be a wrapper in turn.
      if (k >= rest.length) return undefined;
      i += 1 + k;
      continue;
    }
    // `command [-p]` and `builtin` run the word after them (`command -v` and `-V` only name it).
    if (bin === "command" || bin === "builtin") {
      let k = 0;
      while (k < rest.length && /^-p+$/.test(rest[k]!)) k++;
      if (rest[k] === "--") k++;
      if (k >= rest.length || rest[k]!.startsWith("-")) return undefined;
      i += 1 + k;
      continue;
    }
    // Another wrapper in front: step past it with the unwrapping the stage reader does.
    const next = oneLayer ? unwrapEvalStage(words.slice(i), stage, 1, true) : unwrapEvalStage(words.slice(i), stage);
    if (next.length >= words.length - i || !next.length) return undefined;
    i = words.length - next.length;
  }
  return undefined;
}
// The number of value words a shell flag group takes: one per o or O in it (`-o pipefail`, `-xo pipefail`, `-co pipefail`, `+oO a b`).
// Whether a flag group is a shell's code flag: a -c anywhere in it, and for the shells that read +c the same way (sh, bash, dash, zsh, ash) a +c too; ksh, mksh and
// yash turn the flag off with +c (the operand is then the script), and fish has no + options. zsh's flag group ends at an o (optNameGroup).
function shellCodeFlag(bin: string, w: string): boolean {
  const f = optNameGroup(bin, w)?.flags ?? w;
  // A + group with an o or O in it is read as before for every shell but zsh (the o takes a word, so where the c falls is not told).
  return /^-[A-Za-z]*c[A-Za-z]*$/.test(f) || (/^(?:sh|bash|dash|zsh|ash)$/.test(bin) && /^\+[A-Za-z]*c[A-Za-z]*$/.test(f) && (bin === "zsh" || !/[oO]/.test(f)));
}
// ksh93, mksh and yash: a missing script operand is not known to be an error (ksh93 runs it as a command line).
function isShellRunnerKsh(name: string): boolean {
  return /^(?:ksh|ksh93|mksh|yash)$/.test(name);
}
function shellOptValues(w: string): number {
  return /^[-+][A-Za-z]+$/.test(w) ? (w.match(/[oO]/g)?.length ?? 0) : 0;
}
// The body of a shell's -c, from the words after the -c: past option words (`-x`, `+x`), the values of o and O in a flag group
// (`-o pipefail`, `-xO extglob`), and a `--` or a lone `-`, after which the next word is the body whatever it starts with.
function shellCBody(after: string[], values: (w: string) => number = shellOptValues): string | undefined {
  for (let k = 0; k < after.length; k++) {
    const w = after[k]!;
    if (w === "--" || w === "-") return after[k + 1];
    if (/^[-+]/.test(w)) k += values(w);
    else return w;
  }
  return undefined;
}
// The bodies a shell stage runs as a line, for every reader of a shell's code (the piped line, the stage dispatch, the depth cut): undefined for
// a stage that is no shell, none for a shell with no code word (it runs a file or its input). The code word is a -c (alone or in a flag group)
// and, for fish, `--command <body>` or `--command=<body>`. Every pick is returned, so a reader holds when any of them does: the option-aware
// one (past option words, the values of o and O, of mksh's and ksh's -T and of --rcfile and --init-file, and a `--` or a lone `-`), the
// first word after the code word that is no option, and the word right after it (`sh -c -o 'body'` gives -o no value in the first two).
// `aware` returns the option-aware pick alone, for a reader that runs the body (another pick may be an option's value, which runs nothing).
export function shellBodies(ws: string[], aware = false): string[] | undefined {
  const bin = foldedBin(ws[0]!);
  if (!SHELL_RUNNER.test(bin) && bin !== "fish") return undefined;
  // bash, sh, dash and ash take a word for each o or O in a flag group (optNameGroup: the letters after a zsh, ksh93, mksh or yash o are the option's name).
  const zsh = (w: string) => optNameGroup(bin, w);
  const values = (w: string): number =>
    /^--(?:rcfile|init-file)$/.test(w) ? 1 : (zsh(w)?.values ?? shellOptValues(w)) + (/^m?ksh$/.test(bin) && /^[-+][A-Za-z]+$/.test(w) ? (w.match(/T/g)?.length ?? 0) : 0);
  const isCode = (w: string): boolean => shellCodeFlag(bin, w) || (bin === "fish" && w === "--command");
  const picksAt = (c: number): string[] => {
    // The code word's own o, O or T letters take the first words after it as values (`bash -co pipefail 'body'`, `mksh -cT /dev/tty1 'body'`).
    const after = ws.slice(c + 1);
    const body = shellCBody(after.slice(values(ws[c]!)), values);
    const picks = new Set(aware ? [body] : [body, after.find((x) => !x.startsWith("-") || x === "-"), after[0]]);
    return [...picks].filter((b): b is string => b !== undefined);
  };
  // The option walk, from the first word on: past each option word and its value words (`-o pipefail`, `--rcfile f`, a value that may look like
  // a flag group) to the first code word. It stops at the first word that is no option (a script file).
  let walked = -1;
  for (let c = 1; c < ws.length; c++) {
    const w = ws[c]!;
    if (isCode(w) || (bin === "fish" && w.startsWith("--command="))) {
      walked = c;
      break;
    }
    if (!/^[-+]/.test(w)) break;
    c += values(w);
  }
  // The first word that looks like a code word anywhere, as every pick did before the walk: a reader that holds on any pick still sees it.
  const first = ws.findIndex((w, c) => c > 0 && (isCode(w) || (bin === "fish" && w.startsWith("--command="))));
  const at = walked >= 0 ? walked : first;
  if (at < 0) return [];
  const read = (c: number): string[] => (bin === "fish" && ws[c]!.startsWith("--command=") ? [ws[c]!.slice(10)] : picksAt(c));
  return aware || first === at || first < 0 ? read(at) : [...new Set([...read(at), ...read(first)])];
}
function nestedEvalsExpansion(text: string, depth = 0): boolean {
  const { stages, bodies } = shellStages(text);
  for (const stage of stages) {
    if (wrapperLineTexts(stage).some((line) => bodyEvalsExpansion(line, depth + 1))) return true;
    // The command past the wrappers the top-level check unwraps (xargs, cross-env, setsid, doas, flock, busybox, ...).
    const ws = unwrapEvalStage(stageCommand(stage.map((w) => w.t)), stage);
    if (!ws.length) continue;
    for (const body of shellBodies(ws) ?? []) if (bodyEvalsExpansion(body, depth + 1)) return true;
  }
  return bodies.some((b) => bodyEvalsExpansion(b, depth + 1));
}

// A line that is not split into commands (a pipe, a redirect, a subshell, a function definition) still runs the commands in
// it. The stages are cut apart by the shell reader (quotes, comments, heredoc bodies and redirect operands are not stages),
// and a stage that starts with a script runner and holds no expansion the scan could not resolve is dispatched on its own:
// `npm run evil | cat`, `(npm run evil)`, `f() { npm run evil; }; f`, `FOO=1 npm run evil | cat`, `sh -c 'npm run evil' | cat`.
function dispatchScriptStages(ctx: Ctx, text: string, depth = 0, unsplit = false): void {
  // A replayed line nested deeper than the reading goes holds when past the cut it runs a package runner or a program with an unresolved name: what it runs there is not read.
  if (inLoose && depth > 4 && text.includes(UNRESOLVED) && cutRisk(text)) ctx.replayRunner = true;
  if (ctx.hold || ctx.depth >= DEPTH || depth > 4) return;
  // A line continuation (backslash, newline) joins the words around it, as the shell does: the stage reader would keep the newline in a word.
  const { stages } = shellStages(unsplit ? text.replace(/\\\r?\n/g, "") : text);
  for (const stage of stages) {
    if (ctx.hold) return;
    if (stage.some((w) => w.sub || w.v)) continue;
    // Only the assignments before the command (an env word's and a launcher's included, in order) set the environment: an
    // argument that looks like one does not.
    const assigns: string[] = [];
    const ws = stageCommand(stage.map((w) => w.t), assigns);
    if (!ws.length) continue;
    const ignoring = envIgnore(assigns);
    const bin = foldedBin(ws[0]!);
    // The stage as written (assignments and launchers kept): a bare command is read from its own words, which is what the plain read gets.
    const asWritten = stage.map((w) => w.t);
    // `eval 'node .'` and `cross-env-shell "node ."` run their text as a line.
    if (unsplit && (bin === "eval" || (inLoose && bin === "cross-env-shell"))) {
      let from = 1;
      while (bin !== "eval" && from < ws.length && (ws[from]!.startsWith("-") || ASSIGN.test(ws[from]!))) from++;
      if (ws.length > from) dispatchScriptStages(ctx, ws.slice(from).join(" "), depth + 1, unsplit);
      // and keeps the widening the bare `eval` has
      dispatchPlain(ctx, asWritten, ignoring);
      continue;
    }
    // A shell given a script text runs its commands like a line: each pick of the body is read. A stage of a line that did not split is
    // also read as written, as a bare command is, except a bare `sh -c 'body'` above the cut: there the plain read runs the same one body
    // the stage read just ran, and on a nested line that read twice per level doubles the time.
    const bodies = shellBodies(ws);
    if (bodies) {
      for (const body of bodies) dispatchScriptStages(ctx, body, depth + 1, unsplit);
      const sameBody = depth < 4 && asWritten.length === 3 && ws.length === 3 && ws[1] === "-c" && SHELL_RE.test(bin) && bodies.length === 1 && bodies[0] === ws[2];
      if (unsplit && !sameBody) dispatchPlain(ctx, asWritten, ignoring);
      continue;
    }
    // `xargs npm run` runs the runner on what is piped in.
    if (bin === "xargs") {
      const innerAssigns: string[] = [];
      const inner = stageCommand(ws.slice(1).filter((w, k, all) => !all.slice(0, k + 1).every((x) => x.startsWith("-"))), innerAssigns);
      // In a replay the input names the program a package runner with none of its own runs (`echo $K | xargs npx`).
      if (inLoose && /^(?:npx|bunx|pnpx)$/.test(runnerName(binName(inner[0] ?? ""))) && replayRunnerUnresolved([...inner, UNRESOLVED], 0, (n) => typeof ctx.raw[n] === "string")) ctx.replayRunner = true;
      if (inner.length && SCRIPT_RUNNERS.has(runnerName(inner[0]!))) {
        // The script name comes from the input: a run with no name after it may run any script.
        const tail = inner[inner.length - 1]!;
        if (inner.length === 1 || RUN_SUB.has(tail) || /^(?:run-s|run-p|npm-run-all)$/.test(runnerName(inner[0]!))) {
          ctx.widenInert = true;
          widenAll(ctx);
        } else dispatchRunner(ctx, inner, envIgnore([...assigns, ...innerAssigns]));
      }
      if (unsplit) dispatchPlain(ctx, asWritten, ignoring);
      continue;
    }
    // `bunx run-s evil`, `npx --yes run-s evil`, `pnpm dlx run-s evil`: the scripts are followed, and the stage is still read
    // below as before (a dlx or exec runner keeps its widen).
    const runsAt = PKG_RUNNERS.test(runnerName(bin)) ? runsProgramAt(ws, 1, runnerName(bin), (n) => typeof ctx.raw[n] === "string") : -1;
    if (runsAt >= 0) dispatchRunner(ctx, ws.slice(runsAt), ignoring);
    // `npx run-s evil`, `npm exec -- run-s evil`
    let run: string[] | undefined = ws;
    if (bin === "npx" || (bin === "npm" && /^(?:exec|x)$/.test(ws[1] ?? ""))) {
      const k = ws.findIndex((w, j) => j > (bin === "npx" ? 0 : 1) && !w.startsWith("-"));
      run = k < 0 ? undefined : ws.slice(k);
      // npm takes its own -q and --quiet before a bare `--`: the command it runs never sees them.
      const dd = ws.indexOf("--");
      if (run && bin === "npm" && (dd < 0 || dd > k)) run = dropNpmQuiet(run);
    }
    let readOnly = false;
    if (run && SCRIPT_RUNNERS.has(runnerName(run[0]!))) readOnly = dispatchRunner(ctx, run, ignoring);
    // A stage of a line that did not split is also read through the reader a bare command goes through (the whole stage, as written),
    // so it reaches what the bare command reaches, by construction: a line with a pipe reads the same files as without.
    if (unsplit && !readOnly) dispatchPlain(ctx, asWritten, ignoring);
  }
}

// A word handed back to dispatch() as text. On the stage pass a word with a single quote is double-quoted (`$`, backtick, `"` and backslash escaped
// inside): the single-quote form `'a'\\''b'` holds a backslash that the backslash-taking reading takes as a word character and then misreads, so a
// stage such as `FOO=1 node -e "require('./lib/ok.js')" | cat` widened the whole package. The reading of the parent keeps its form.
function reQuote(ctx: Ctx, w: string): string {
  if (ctx.stagePass && w.includes("'")) return '"' + w.replace(/[$`"\\]/g, "\\$&") + '"';
  if (w.includes("'")) ctx.legacyQ = true;
  return "'" + w.replace(/'/g, "'\\''") + "'";
}
function dispatchPlain(ctx: Ctx, ws: string[], envIg?: boolean): void {
  if (ctx.hold) return;
  // The same stage in the same place is read once: a line is read by readParts and again as part of its body, and a hook
  // of thousands of `node . | cat` lines would read each stage every time.
  const key = `${ctx.cwd}\0${(envIg ?? ctx.ignoreHooks) ? "i" : "n"}\0${ws.join("\0")}`;
  const done = (ctx.stagesRead ??= new Set());
  if (done.has(key)) return;
  done.add(key);
  // A word with a single quote is double-quoted, with `$`, backtick, `"` and backslash escaped: the single-quote form `'a'\\''b'` holds a backslash,
  // which the backslash-taking reading takes as a word character and then misreads (a node -e body with a quote in it widened the whole package).
  const quote = (w: string): string => {
    if (!/[\s'"\\]/.test(w)) return w;
    if (w.includes("'")) return '"' + w.replace(/[$`"\\]/g, "\\$&") + '"';
    return "'" + w + "'";
  };
  const quoted = ws.map(quote);
  const savedIgnore = ctx.ignoreHooks; // an assignment on this stage is for this stage: the next one starts from the line's own setting
  if (envIg !== undefined) ctx.ignoreHooks = envIg;
  const savedStage = ctx.stageRead;
  ctx.stageRead = true;
  ctx.depth++;
  try {
    dispatch(ctx, quoted.join(" "));
  } finally {
    ctx.depth--;
    ctx.stageRead = savedStage;
    ctx.ignoreHooks = savedIgnore;
  }
}

/** true: the command runs nothing of the package by its subcommand (`npm ls`, `npm --version`): the caller reads it no further. */
function dispatchRunner(ctx: Ctx, ws: string[], envIg?: boolean): boolean {
  const bin = foldedBin(ws[0]!);
  let npmSub: string | undefined;
  let npmRest: string[] = [];
  // Only npm has this flag; a flag beats the env, and the last of either wins.
  const setIg = bin === "npm" ? flagIgnore(ws.slice(0, ws.includes("--") ? ws.indexOf("--") : ws.length)) ?? envIg : undefined;
  const ignore = setIg === true;
  if (bin !== "run-s" && bin !== "run-p" && bin !== "npm-run-all") {
    const dd = ws.indexOf("--");
    const args = (dd < 0 ? ws : ws.slice(0, dd)).slice(1).filter((w) => !w.startsWith("-"));
    // The subcommand is the first operand once the flags and the values of the flags that take one are skipped:
    // `npm view pack version` and `npm config get test` run no script, `npm --cache view run evil` runs evil. A version flag
    // before the subcommand prints the version; after it (`npm run evil -- --version`) it belongs to the script.
    if (bin === "npm") {
      let sub: string | undefined;
      let version = false;
      let subAt = -1;
      let unsure = false; // the word before the subcommand is a flag this does not know takes no value
      for (let q = 1; q < (dd < 0 ? ws.length : dd); q++) {
        const w = ws[q]!;
        if (w === "-v" || w === "--version") version = true;
        if (w.startsWith("-")) {
          if (NPM_VALUE_FLAG.test(w) && !w.includes("=")) q++;
          else if (w === "--ignore-scripts" && /^(?:true|false|1|0)$/.test(ws[q + 1] ?? "")) q++;
          else if (w.startsWith("--") && !w.includes("=") && !NPM_BOOL_FLAG.test(w)) unsure = true;
          continue;
        }
        sub = w;
        subAt = q;
        break;
      }
      npmSub = sub;
      npmRest = subAt >= 0 ? ws.slice(subAt + 1) : [];
      if (version) return true;
      if (sub !== undefined && NPM_READ_ONLY.has(sub)) {
        // An unknown flag may have taken the read-only word as its value: a script runner after it still runs.
        const k = args.indexOf(sub);
        if (!(unsure && args.slice(k + 1, k + 2).some((w) => RUN_SUB.has(w) || STAGE_SCRIPT_WORDS.has(w)))) return true;
      }
    }
    // Only a stage that names a script to run: `npm ls`, `yarn install` and the like run no script of this package.
    // Only the parsed subcommand names lifecycle scripts (`npm run build pack` runs build): and --ignore-scripts switches them off.
    const life = bin === "npm" && npmSub !== undefined ? NPM_LIFECYCLE[npmSub] : undefined;
    if (life) {
      if (!npmLifecycleApplies(npmSub!, npmRest)) return true;
      ctx.depth++;
      if (ignore) for (const name of NPM_RUNS_NAMED[npmSub!] ?? []) runNamed(ctx, name, true);
      else for (const name of life) runScript(ctx, name, true);
      ctx.depth--;
      return true;
    }
    const sub = args.find((w) => RUN_SUB.has(w) || STAGE_SCRIPT_WORDS.has(w) || (bin !== "npm" && typeof ctx.raw[w] === "string"));
    if (sub === undefined) return false;
  }
  ctx.depth++;
  const savedIgnore = ctx.ignoreHooks;
  if (setIg !== undefined) ctx.ignoreHooks = setIg;
  // Quoted here, right before the dispatch that takes the legacy mark reQuote sets (an early return above would leave it dangling).
  dispatch(ctx, ws.map((w) => (/[\s'"\\]/.test(w) ? reQuote(ctx, w) : w)).join(" "));
  ctx.ignoreHooks = savedIgnore;
  ctx.depth--;
  return true;
}

// A body that does not read whole is read one logical line at a time, as the shell runs it: the commands of a line
// that reads are scanned; a line that does not read is noted like an unreadable body, and the commands of it that
// hold no expansion the scan cannot resolve are still scanned (`make -C sub && echo $(date)`).
// `unsplit`: the text did not split into commands (a pipe, a redirect, a subshell). Its commands are read as on the parent (above), and each
// stage is read as a bare command in a pass that only ADDS: queued here, run after the whole reading on a context of its own (runStageJobs).
// A text that did split was read command by command already.
function noteUnreadable(ctx: Ctx, text: string, unsplit = false): void {
  dispatchScriptStages(ctx, text);
  // The text was not split, so a `cd` or a workspace flag inside a redirect, pipe or subshell may be moving a
  // run to another package. A body that stays in place (`node safe.js > out`) is not widened.
  if (noteBody(ctx, text)) widenAll(ctx);
  // A sourced file runs in this shell and may sit under test/ or docs/: read every file.
  if (/(?:^|[\s;&|({])(?:source|\.)\s+[^\s;&|)]/.test(text)) {
    ctx.widenInert = true;
    widenAll(ctx);
  }
  noteUnparsedCompile(ctx, text);
  noteUnparsedMake(ctx, text);
  // The stage pass is queued, not run here: it runs after the whole reading, on a context of its own (runStageJobs).
  // A text read out of a legacy-form re-quote is misread: the command that led to it is queued in its place.
  // The replay keeps the context the command was read in, not the one of the nested reading that met the legacy form.
  const job = ctx.legacyText ? ctx.legacyOrigin : { cmd: text, cwd: ctx.cwd, ignoreHooks: ctx.ignoreHooks, noEnvIgnore: ctx.noEnvIgnore };
  // An origin replayed once is not keyed again for every nested line that meets it (the key holds the whole command).
  const seenOrigin = ctx.legacyText && job !== undefined ? (ctx.originsQueued ??= new Set()) : undefined;
  if (seenOrigin && job !== undefined && seenOrigin.has(job)) return;
  if (unsplit && !ctx.hold && ctx.freshStage && job !== undefined) {
    seenOrigin?.add(job);
    const key = `${job.cwd}\0${job.ignoreHooks ? "i" : "n"}${job.noEnvIgnore ? "w" : "e"}\0${job.cmd}`;
    const jobs = (ctx.stageJobs ??= new Map());
    if (!jobs.has(key)) jobs.set(key, { text: job.cmd, cwd: job.cwd, ignoreHooks: job.ignoreHooks, noEnvIgnore: job.noEnvIgnore });
  }
}

// The stage pass of the unsplit lines of a reading, run once the reading (its backslash re-read, its widenings, every record) is finished,
// on a context built again from the package's inputs alone (its bytes, bins, scripts, config): its records, marks, widening and hold are its
// own, so it cannot change what the reading read, marked or widened, and nothing the reading did can hide from it what a stage reaches.
// It adds the files it reached (compared apart, as stageAll) and a hold it met.
const STAGE_JOBS_MAX = 256;
// A line with an unresolved part waits here for runLooseJobs. The cap is checked before the insert, so the map never holds more than
// STAGE_JOBS_MAX lines and a read past it stops at once, held like the other caps.
function addLooseJob(ctx: Ctx, key: string, job: { text: string; cwd: string; ignoreHooks?: boolean; noEnvIgnore?: boolean }): void {
  const jobs = (ctx.looseJobs ??= new Map());
  if (jobs.has(key)) return;
  if (jobs.size >= STAGE_JOBS_MAX) {
    fail(ctx, `stage count > ${STAGE_JOBS_MAX}`);
    return;
  }
  jobs.set(key, job);
}
function runStageJobs(ctx: Ctx): void {
  const jobs = ctx.stageJobs;
  const make = ctx.freshStage;
  ctx.stageJobs = undefined;
  if (!jobs || !make || ctx.hold) return;
  const sc = make();
  sc.stagePass = true;
  // A piped line a stage runs is a stage of a stage: the stage context queues it too, and it is run here until none is left (256 at most).
  sc.freshStage = make;
  const todo = [...jobs.values()];
  if (todo.length > STAGE_JOBS_MAX) {
    fail(ctx, `stage count > ${STAGE_JOBS_MAX}`);
    return;
  }
  // Each distinct line is run once, whatever the number of ways the lines reach it: the cap counts lines, not paths.
  const seen = new Set<string>(jobs.keys());
  for (let i = 0; i < todo.length; i++) {
    const job = todo[i]!;
    sc.cwd = job.cwd;
    sc.ignoreHooks = job.ignoreHooks;
    sc.noEnvIgnore = job.noEnvIgnore;
    dispatchScriptStages(sc, job.text, 0, true);
    for (const [key, next] of sc.stageJobs ?? []) {
      if (seen.has(key)) continue;
      // A line the pass cannot read is not a quiet one: past the cap the surface is not computed, so it is held like the other caps.
      if (todo.length >= STAGE_JOBS_MAX) {
        fail(ctx, `stage count > ${STAGE_JOBS_MAX}`);
        return;
      }
      seen.add(key);
      todo.push(next);
    }
    sc.stageJobs = undefined;
    // A line with an unresolved part that a stage met is replayed like one the parent met: its replay is queued on the parent.
    for (const [key, next] of sc.looseJobs ?? []) addLooseJob(ctx, key, next);
    sc.looseJobs = undefined;
    // A hold the queue met stays the reason: the next stage line must not replace it.
    if (ctx.hold) {
      carryWriteSpawn(ctx, sc);
      return;
    }
    // A stage that reaches a gyp build (`prebuild-install | cat`) reaches it as the bare command does: the parent reads the gyp files.
    if (sc.reachGyp) ctx.reachGyp = true;
    if (sc.sawNodeGyp) ctx.sawNodeGyp = true;
    if (sc.hold) {
      ctx.hold = sc.hold;
      carryWriteSpawn(ctx, sc);
      return;
    }
  }
  carryWriteSpawn(ctx, sc);
  // The pass can run twice (the gyp read on the parent queues stage jobs after the first), so a second run adds to what the first kept.
  ctx.stageScripts = { ...ctx.stageScripts, ...sc.selfScripts, ...sc.scripts };
  ctx.stageFiles = new Set([...(ctx.stageFiles ?? []), ...sc.files, ...(sc.selfFiles ?? []), ...(sc.escFiles ?? [])]);
}

// The commands of a line with an unresolved expansion, read on a context of their own after the stage pass. A stop there is dropped (the parent read
// nothing of the line, so it must not read less), and no file goes into any reach set: every file reached is held on a byte change in `wsFiles`, and the entry the root names is kept in `looseReach`, which is compared across both sides.
function runLooseJobs(ctx: Ctx): void {
  const jobs = ctx.looseJobs;
  const make = ctx.freshStage;
  ctx.looseJobs = undefined;
  if (!jobs || !make || ctx.hold) return;
  // The read names what the line names: a widening (every file, a directory) is left out, as the parent read nothing of the line and a package that
  // only the unresolved word could reach through a widening stays quiet; `widened` is put back so the narrow read is asked for as before.
  const savedNoWiden = noWiden;
  const savedWidened = widened;
  noWiden = true;
  inLoose = true;
  try {
    // The lines a replayed line meets are replayed as well, until none is left: a line with an unresolved part, and a line that did not split (a pipe)
    // that the replay reads as a stage. Each line is replayed once, and at most STAGE_JOBS_MAX lines are, the first queue included.
    type Job = { text: string; cwd: string; ignoreHooks?: boolean; noEnvIgnore?: boolean };
    const todo: Job[] = [];
    const seen = new Set<string>();
    const queue = (key: string, next: Job): boolean => {
      if (seen.has(key)) return true;
      if (todo.length >= STAGE_JOBS_MAX) {
        fail(ctx, `stage count > ${STAGE_JOBS_MAX}`);
        return false;
      }
      seen.add(key);
      todo.push(next);
      return true;
    };
    for (const [key, job] of jobs) if (!queue(key, job)) return;
    for (let i = 0; i < todo.length; i++) {
      const job = todo[i]!;
      // A context of its own per line: a stop in one line ends that line only, and each context carries what it holds to the parent once.
      const sc = make();
      sc.stagePass = true;
      sc.freshStage = make;
      sc.cwd = job.cwd;
      sc.ignoreHooks = job.ignoreHooks;
      sc.noEnvIgnore = job.noEnvIgnore;
      dispatchScriptStages(sc, job.text, 0, true);
      for (const [key, next] of [...(sc.looseJobs ?? []), ...(sc.stageJobs ?? [])]) if (!queue(key, next)) return;
      carryWriteSpawn(ctx, sc);
      // A package runner that the replay read with an unresolved program or package may run any package: the entry it runs cannot be read.
      if (sc.replayRunner) {
        fail(ctx, "replay runner");
        return;
      }
      // Only a cap stops a read (fail keeps no other stop), and a cap means the line was not read to its end (a scanner fault, a script chain cut at its
      // depth, a path or a glob that names no file): the package is held, as the top-level read holds it.
      if (sc.hold) {
        ctx.hold = sc.hold;
        return;
      }
      const rec = (ctx.wsFiles ??= new Set<string>());
      for (const k of [...sc.files, ...(sc.selfFiles ?? []), ...(sc.escFiles ?? [])]) rec.add(k);
      // A line of a pipe or a redirect did not split, so the parent read none of its commands: the entry it runs is compared as a set of its own,
      // so a main that moves between two byte-unchanged files shows, whatever else the two entries reach (selfRan keeps the target apart from the files it reaches).
      const reach = (ctx.looseReach ??= new Set<string>());
      for (const k of sc.selfRan ?? []) reach.add(`${job.cwd}\0${job.text}\0${k}`);
    }
  } finally {
    noWiden = savedNoWiden;
    inLoose = false;
    widened = savedWidened;
  }
}

// The files a write-and-spawn file of the stage pass put in play go to the parent's record (the stage context is dropped).
function carryWriteSpawn(ctx: Ctx, sc: Ctx): void {
  // What a #name resolved to in the stage context is compared across both sides like the rest of its reach.
  for (const k of sc.importsReach ?? []) (ctx.importsReach ??= new Set<string>()).add(k);
  // The self-run targets and the writer files of the stage context: selfWs is read on the parent, whichever context ran the self-run.
  for (const k of sc.selfRan ?? []) (ctx.selfRan ??= new Set<string>()).add(k);
  for (const k of sc.wsWriters ?? []) (ctx.wsWriters ??= new Set<string>()).add(k);
  if (!sc.wsFiles?.size) return;
  const rec = (ctx.wsFiles ??= new Set<string>());
  for (const k of sc.wsFiles) rec.add(k);
}

// The command word of a command (after variable assignments) holds an expansion that could not be resolved.
function headUnresolved(cmd: string): boolean {
  for (const w of cmd.split(/\s+/)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) continue;
    return w.includes(UNRESOLVED);
  }
  return false;
}

// Commands with no option that runs a program or loads code: a substitution in their arguments cannot name a file they run.
// Everything else (sed `e`, openssl `-provider`, tar `--use-compress-program`, sort, grep, git, make, curl, awk, find, xargs, env,
// zip, rsync, ssh ...) may run what the substitution names. Only a bare name is the system tool: a path word (`./tools/cat`)
// is a package file.
const PLAIN_SUBST = new Set(["echo", "printf", "true", "false", ":", "pwd", "date", "sleep", "mkdir", "rm", "rmdir", "ls", "dirname", "basename", "realpath", "cat", "head", "tail", "wc", "cut", "tr", "uniq", "test", "[", "[[", "cd", "pushd", "popd", "export", "local", "declare", "typeset", "readonly", "unset", "set", "shift", "read", "exit", "return", "type", "which", "hash", "tee", "cp", "mv", "ln"]);
function plainCommand(name: string): boolean {
  return PLAIN_SUBST.has(name);
}
function plainStage(name: string): boolean {
  return plainCommand(name);
}
// Commands that run a script, a program or the text on their standard input.
// ash, mksh and yash are the shells SHELL_RUNNER and the sink reader list; csh, tcsh and osascript read their program from standard input as sh does.
const STAGE_RUNNER = /^(?:sh|bash|dash|zsh|ksh|ash|mksh|yash|csh|tcsh|osascript|source|\.|eval|node|nodejs|bun|deno|python[0-9.]*|py|perl|ruby|php)$/;
// A runner written in upper case is the runner on a case-insensitive file system (SH, Bash, NODE): its name is read folded. Any other name keeps its case.
const foldRunner = (n: string): string => (STAGE_RUNNER.test(n.toLowerCase()) ? n.toLowerCase() : n);
const SHELL_RUNNER = /^(?:sh|bash|dash|zsh|ksh|ash|mksh|yash)$/;
const STAGE_PM = /^(?:npm|npx|yarn|pnpm)$/;
// Package manager words that only look things up.
const PM_LOOKUP = new Set(["ls", "list", "view", "info", "config", "outdated", "audit", "help", "prefix", "root", "bin", "whoami", "version", "show", "search"]);
const STAGE_PREFIX = /^(?:env|command|builtin|exec|nohup|time|nice|sudo|stdbuf|timeout)$/;
// The flags of a prefix command that take a separate value: that word is not the command.
const PREFIX_VALUE_FLAG: Record<string, { test(w: string): boolean }> = {
  nice: /^(?:-n|--adjustment)$/,
  sudo: { test: (w: string): boolean => sudoOpt(w).kind === "next" },
  env: ENV_STAGE_VALUE_OPT,
  exec: /^-a$/,
  timeout: /^(?:-s|-k|--signal|--kill-after)$/,
  stdbuf: /^(?:-i|-o|-e|--input|--output|--error)$/,
  time: /^(?:-f|-o|--format|--output)$/,
};
const LAUNCHER_STAGE = /^(?:flock|cross-env|dotenv|dotenv-cli|env-cmd)$/;
const MAX_LAUNCHER_WALKS = 16;
// System programs that run another program or script from their arguments and that no branch of the stage reader reads: never a known name, whatever their place in the plain lists.
const UNREAD_RUNNER = /^(?:lua|fish|ssh|git|busybox|expect|script|su)$/;
const FLOCK_LINE = /^(?:-c|-[A-Za-z]+c)$|^--c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?(?:=|$)/;
/** flock takes a command line (-c, --command) among its own options, before the file operand; a -c behind it belongs to the command it launches (`flock f sh -c "$x"`), and `flock f -c "line"` keeps `-c` as the command word, which holds on an unresolved operand as any unnamed command does. */
function flockHasLine(ws: string[]): boolean {
  let i = 1;
  while (i < ws.length) {
    const x = ws[i]!;
    if (FLOCK_LINE.test(x)) return true;
    if (/^(?:-[wE]|--(?:timeout|conflict-exit-code))$/.test(x)) i += 2;
    else if (x.startsWith("-")) i++;
    else break;
  }
  return false;
}
// npx, bunx and pnpx run the command behind their own options: one that is itself a launcher (`npx cross-env A=1 foo "$x"`) is walked to the command it runs, as the launcher is.
const PKG_LAUNCHER = /^(?:npx|bunx|pnpx)$/;
function launchesLauncher(ws: string[]): boolean {
  const inner = launchedCommand(ws);
  return !!inner && inner.length > 0 && LAUNCHER_STAGE.test(runnerName(inner[0]!.replace(/^\\+/, "")));
}
/** The words a stage launcher (flock, dotenv, dotenv-cli, env-cmd, cross-env) runs behind its own options, as a tail of `ws` (one layer: a wrapper it launches is walked by the stage loop); undefined when they cannot be told apart. */
function launchedCommand(ws: string[]): string[] | undefined {
  if (/^env-cmd$/.test(runnerName(ws[0]!.replace(/^\\+/, "")))) {
    // env-cmd: its options (-f FILE, -e ENVS, -r FILE, -t FILE) come first, then `--` or the command.
    let i = 1;
    while (i < ws.length && ws[i]!.startsWith("-") && ws[i] !== "--") i += /^(?:-[efrt]|--(?:file|environments|rc-file|transform))$/.test(ws[i]!) ? 2 : 1;
    if (ws[i] === "--") i++;
    return ws.slice(i);
  }
  // flock -c takes a command line (the shell runs it, past the file operand): the words are not told apart, so the stage keeps flock as its command.
  if (/^flock$/.test(runnerName(ws[0]!.replace(/^\\+/, ""))) && flockHasLine(ws)) return undefined;
  const head = ws[0]!;
  const un = unwrapEvalStage(/^dotenv-cli$/.test(runnerName(head.replace(/^\\+/, ""))) ? ["dotenv", ...ws.slice(1)] : ws, ws.map((t) => ({ t }) as StageWord), 1, true);
  return un.length < ws.length ? un : undefined;
}
const STAGE_KEYWORD = /^(?:\{|\}|!|if|then|elif|else|do|done|fi|while|until)$/;

type StageWord = { q?: boolean; t: string; sub: boolean; v: boolean; ka?: boolean; bq?: boolean; n: string[]; ar: boolean; an: string[]; uq: string[]; un: string[] }; // sub: a command substitution; v: a variable or arithmetic expansion; ka: every expansion of the word is arithmetic of constants (`$((1+2))`), which resolves; bq: a backslash in double quotes, dropped from t though the shell keeps it before most characters; n: the plain variable names in the word

// `text` with each command substitution replaced by a number, so what is left reads as arithmetic or not.
function blankSubs(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "$" && text[i + 1] === "(") {
      const e = endParen(text, i + 2);
      if (e < 0) return out + "0";
      out += "0";
      i = e - 1;
    } else if (c === "`") {
      const e = endTick(text, i);
      if (e < 0) return out + "0";
      out += "0";
      i = e - 1;
    } else out += c;
  }
  return out;
}

// `$((` at i opens arithmetic only when it closes with an adjacent `))` and what is inside reads as an expression: bash runs
// `$((node x) )` and `$((node x))` as a subshell in a substitution, where two operands are not separated by an operator.
function isArith(t: string, i: number): boolean {
  if (t[i] !== "$" || t[i + 1] !== "(" || t[i + 2] !== "(") return false;
  const e = endParen(t, i + 2);
  if (e < 0 || t[e - 2] !== ")") return false;
  return !/[\w$)\]}]\s+[\w$({]/.test(blankSubs(t.slice(i + 3, e - 2)));
}

// The substitutions inside the text of a `${...}` or an arithmetic expansion: each body is a command to read. `dq`: the text
// sits in double quotes, where a single quote is an ordinary character.
function nestedBodies(text: string, out: string[], depth = 0, dq = false): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\\") i++;
    else if (c === "'" && !dq) {
      const e = text.indexOf("'", i + 1);
      if (e < 0) return false;
      i = e;
    } else if (c === '"' && depth <= 6) {
      // A double quote inside the text opens a string where a single quote is an ordinary character.
      const e = endDq(text, i);
      if (!nestedBodies(text.slice(i + 1, Math.min(e, text.length)), out, depth + 1, true)) return false;
      i = e;
    } else if (c === "`") {
      const e = endTick(text, i);
      if (e < 0) return false;
      out.push(unTick(text.slice(i + 1, e - 1)));
      i = e - 1;
    } else if (c === "$" && text[i + 1] === "(") {
      const arith = isArith(text, i);
      const e = endParen(text, i + 2);
      if (e < 0) return false;
      if (arith) {
        if (depth > 6 || !nestedBodies(text.slice(i + 3, e - 2), out, depth + 1, dq)) return false;
      } else out.push(text.slice(i + 2, e - 1));
      i = e - 1;
    } else if (c === "$" && text[i + 1] === "{") {
      const e = endBrace(text, i + 2, dq);
      if (e < 0) return false;
      if (depth > 6 || !nestedBodies(text.slice(i + 2, e - 1), out, depth + 1, dq)) return false;
      i = e - 1;
    }
  }
  return true;
}

// The command text inside backticks: a backslash before \`, $ or \\ is dropped, as the shell does before it reads the body.
function unTick(body: string): string {
  return body.replace(/\\([`$\\])/g, "$1");
}

const STAGE_LEAD = /^(?:then|do|else|elif|if|while|until|!|time)$/;
/** The index of the first word of a stage that is no leading keyword. */
function cmdStart(words: StageWord[]): number {
  let k = 0;
  while (k < words.length && STAGE_LEAD.test(words[k]!.t) && !words[k]!.q && !words[k]!.sub && !words[k]!.v) k++;
  return k;
}
/** The index of `case` when the stage is `case WORD in ...` (the clause list opens in it), else -1. */
function caseHeadAt(words: StageWord[]): number {
  const k = cmdStart(words);
  return words[k]?.t === "case" && !words[k]!.q && words[k + 2]?.t === "in" && !words[k + 2]!.q ? k : -1;
}
// The commands of a line cut apart the way the shell reads them: quotes and backslashes tracked, each `$(...)` and backtick
// body collected (and its place in the word marked), redirections and their operands left out. `unsure` is a quote or a
// substitution that never closes.
type StageFeed = { stages: StageWord[][]; feed: ([number, number] | null)[]; fed: boolean[]; fedUnres: boolean[]; grouped: boolean[]; bodies: string[]; unsure: boolean };
function shellStages(line: string): StageFeed {
  // As logicalLines: the stages of a line depend on the line alone, so a line read by the wide and the narrow read, or by several of the checks of one read, is cut apart once.
  const memo = scanMemo();
  const hit = memo?.stages.get(line);
  if (hit) return hit;
  scanWork.stages++;
  const r = withScanBudget(() => shellStagesAt(line));
  addUnsetReadings(r);
  if (memo && memo.stages.size < SCAN_MEMO_MAX) memo.stages.set(line, r);
  return r;
}
// A stage with `env --unset WORD` where WORD is a shell, an interpreter or a wrapper is two commands: BSD env runs WORD, GNU env unsets it and runs the word after. The stage
// stays as the BSD reading (stageCommand takes no value for it); the GNU reading is added as one more stage with the option spelled `-u`, at the end so no stage index moves.
function addUnsetReadings(r: StageFeed): void {
  const n = r.stages.length;
  for (let i = 0; i < n; i++) {
    const st = r.stages[i]!;
    let env = false;
    let hit = false;
    const alt = st.map((w, k) => {
      if (binName(w.t) === "env") env = true;
      if (!env || k + 1 >= st.length || !envUnsetNamesCommand(w.t, st[k + 1]!.t)) return w;
      hit = true;
      return { ...w, t: "-u" };
    });
    if (!hit) continue;
    r.stages.push(alt);
    r.feed.push(r.feed[i] ?? null);
    r.fed.push(r.fed[i] ?? false);
    r.fedUnres.push(r.fedUnres[i] ?? false);
    r.grouped.push(r.grouped[i] ?? false);
  }
}
// The results of logicalLines and shellStages for one installView call (its wide and its narrow read), dropped when it ends. Only a read made outside any nested span scan is kept:
// inside one the span depth cuts the scan short and the result is not the text's alone.
const SCAN_MEMO_MAX = 20000;
type LinesMemo = Map<string, { out: string[]; hds: string[]; hit: boolean }>;
let scanMemos: { lines: LinesMemo; stages: Map<string, StageFeed> } | undefined;
function scanMemo(): NonNullable<typeof scanMemos> | undefined {
  return spanDepth === 0 ? scanMemos : undefined;
}
function shellStagesAt(line: string): StageFeed {
  const stages: StageWord[][] = [];
  const feed: ([number, number] | null)[] = []; // the stages (a range) whose output the stage reads, when it follows a pipe
  const fed: boolean[] = []; // the stage has a here-string or a heredoc on its standard input
  const fedUnres: boolean[] = []; // and the text fed in holds an expansion
  const grouped: boolean[] = []; // the stage is inside a subshell `( ... )` or a brace group `{ ...; }`
  let nextFeed: [number, number] | null = null;
  let lastRange: [number, number] = [0, 0];
  const groups: { start: number; feed: [number, number] | null; brace: boolean }[] = []; // open subshells and brace groups
  let subshells = 0; // how many of them are subshells: a `)` with none open scans nothing
  let caseOpen = 0; // `case ... in` clauses open: the `)` after a pattern closes the pattern, not a subshell
  let patNext = false; // the words now collecting are the pattern of the next clause (after `in`, `;;`, `;&` or a `|` between patterns)
  let hereStr = false;
  let nowFedUnres = false;
  let nowFed = false;
  let names: string[] = [];
  let arithBudget = 16; // scans for the end of a `((` that consume nothing (unclosed or nested runs) are bounded
  let uqBodies: string[] = []; // unquoted substitutions in the word: their output splits into words
  let uqNames: string[] = []; // and unquoted variables
  let arSub = false; // the word holds arithmetic with a substitution in it: the substituted value is evaluated
  let arNames: string[] = []; // and the names the arithmetic reads
  const bodies: string[] = [];
  let words: StageWord[] = [];
  let cur = "";
  let inWord = false;
  let quoted = false; // the word has a quoted or escaped part: `"{"` is no group keyword
  let sub = false;
  let v = false;
  let constArith = true; // every expansion of the word so far is arithmetic of numbers and operators only
  let keptSlash = false; // a backslash in double quotes: t lacks it, though the shell keeps it before most characters
  let skip = false; // the next word is a redirection operand
  let unsure = false;
  const pend: { delim: string; strip: boolean; quoted: boolean; stage: number }[] = []; // heredocs whose text starts after the line break
  const endWord = (): void => {
    if (!inWord) return;
    if (skip) {
      skip = false;
      if (hereStr && (sub || v)) nowFedUnres = true;
      hereStr = false;
    } else words.push({ q: quoted, t: cur, sub, v, ka: v && constArith, bq: keptSlash, n: names, ar: arSub, an: arNames, uq: uqBodies, un: uqNames });
    cur = "";
    inWord = false;
    quoted = false;
    sub = false;
    v = false;
    constArith = true;
    keptSlash = false;
    names = [];
    arSub = false;
    arNames = [];
    uqBodies = [];
    uqNames = [];
  };
  // The feed of a group opened behind a pipe inside another group: both ranges, so a stage in it reads what feeds either (the enclosing group's feed was the one it read before braces were groups).
  const joinFeed = (a: [number, number] | null, b: [number, number] | null): [number, number] | null => (a && b ? [Math.min(a[0], b[0]), Math.max(a[1], b[1])] : (a ?? b));
  const endStage = (): void => {
    endWord();
    if (words.length) {
      // A brace group opens with the word `{` in command position and closes with a stage that starts with `}`: the stages between are its body, as for a subshell.
      // The word may follow keywords (`then {`, `! {`, `time {`), and one stage may open several (`{ {`).
      let at = 0;
      while (at < words.length && STAGE_LEAD.test(words[at]!.t) && !words[at]!.sub && !words[at]!.v && !words[at]!.q) at++;
      // `function NAME {` opens a group too (the name and an optional `()` come between), and so does a `{` behind a keyword that follows another `{` (`{ if {`).
      let opened = false;
      for (; at < words.length; ) {
        const x = words[at]!;
        if (x.sub || x.v || x.q) break;
        if (x.t === "{") {
          groups.push({ start: stages.length, feed: joinFeed(nextFeed, groups.length ? groups[groups.length - 1]!.feed : null), brace: true });
          opened = true;
          at++;
        } else if (x.t === "function") {
          at += 2;
        } else if (opened && STAGE_LEAD.test(x.t)) at++;
        else break;
      }
      patNext = false;
      const k0 = cmdStart(words);
      if (words[k0]?.t === "esac" && !words[k0]!.q) caseOpen = Math.max(0, caseOpen - 1);
      stages.push(words);
      feed.push(nextFeed ?? (groups.length ? groups[groups.length - 1]!.feed : null));
      fed.push(nowFed);
      fedUnres.push(nowFedUnres);
      grouped.push(groups.length > 0);
      lastRange = [stages.length - 1, stages.length];
      // The close is a stage that starts with `}` words; a keyword and its command may follow (`{ true; } fi`, `if { true; } then true`).
      for (const w of words) {
        if (w.t !== "}" || w.q || w.sub || w.v) break;
        if (groups.length && groups[groups.length - 1]!.brace) {
          const g = groups.pop()!;
          lastRange = [g.start, stages.length];
        } else break;
      }
      nextFeed = null;
      nowFed = false;
      nowFedUnres = false;
    }
    words = [];
  };

  const take = (i: number, tick: boolean, quoted = false): number => {
    const e = tick ? endTick(line, i) : endParen(line, i + 2);
    if (e < 0) {
      unsure = true;
      return line.length;
    }
    const text = tick ? unTick(line.slice(i + 1, e - 1)) : line.slice(i + 2, e - 1);
    bodies.push(text);
    if (!quoted) uqBodies.push(text);
    sub = true;
    inWord = true;
    cur += UNRESOLVED;
    return e;
  };
  const dollar = (i: number, dq = false): number => {
    // `$((..))` is arithmetic, `${..}` and `$name` are variables: not commands.
    v = true;
    inWord = true;
    cur += UNRESOLVED;
    if (isArith(line, i)) {
      const e = endParen(line, i + 2);
      if (e < 0) {
        unsure = true;
        return line.length;
      }
      const arith = line.slice(i + 3, e - 2);
      // A number in any base (`0x1f`, `017`, `16#ff`, `64#@_`) is a constant; a name, a `$` or a substitution is not.
      if (!/^[\s0-9+\-*\/%()<>=!&|^~?:,]*$/.test(arith.replace(/(?:0[xX][0-9a-fA-F]+|[0-9]+#[0-9A-Za-z@_]+)/g, "0"))) constArith = false;
      if (!nestedBodies(arith, bodies, 0, dq)) unsure = true;
      if (/\$\(|`/.test(arith)) arSub = true; // the raw text: a single-quoted substitution is evaluated too
      arNames.push(...(arith.match(/[A-Za-z_]\w*/g) ?? []));
      return e;
    }
    constArith = false;
    if (line[i + 1] === "{") {
      const e = endBrace(line, i + 2, dq);
      if (e < 0) {
        unsure = true;
        return line.length;
      }
      const inner = line.slice(i + 2, e - 1);
      if (!nestedBodies(inner, bodies, 0, dq)) unsure = true;
      // The leading name of any form (`${F}`, `${F%x}`, `${F:-d}`, `${!F}`) is the variable the word reads.
      const nm = /^!?([A-Za-z_][A-Za-z0-9_]*)/.exec(inner);
      if (nm) {
        names.push(nm[1]!);
        if (!dq) uqNames.push(nm[1]!);
      }
      return e;
    }
    const m = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/.exec(line.slice(i + 1));
    if (m && /^[A-Za-z_]/.test(m[0])) {
      names.push(m[0]);
      if (!dq) uqNames.push(m[0]);
    }
    return i + 1 + (m ? m[0].length : 0);
  };
  for (let i = 0; i < line.length; ) {
    const c = line[i]!;
    if (c === "\\") {
      if (i + 1 >= line.length) unsure = true;
      else {
        cur += line[i + 1];
        inWord = true;
        quoted = true;
      }
      i += 2;
      continue;
    }
    if (c === "'") {
      const e = line.indexOf("'", i + 1);
      inWord = true;
      quoted = true;
      if (e < 0) {
        unsure = true;
        break;
      }
      cur += line.slice(i + 1, e);
      i = e + 1;
      continue;
    }
    if (c === '"') {
      inWord = true;
      quoted = true;
      let j = i + 1;
      for (; j < line.length && line[j] !== '"'; ) {
        const d = line[j]!;
        if (d === "\\") {
          keptSlash = true;
          cur += line[j + 1] ?? "";
          j += 2;
        } else if (d === "`") j = take(j, true, true);
        else if (d === "$" && line[j + 1] === "(" && !isArith(line, j)) j = take(j, false, true);
        else if (d === "$" && line[j + 1] !== undefined && /[A-Za-z_{(0-9@*#?$!-]/.test(line[j + 1]!)) j = dollar(j, true);
        else {
          cur += d;
          j++;
        }
      }
      if (j >= line.length) {
        unsure = true;
        break;
      }
      i = j + 1;
      continue;
    }
    if (c === "`") {
      i = take(i, true);
      continue;
    }
    if (c === "$" && line[i + 1] === "(" && !isArith(line, i)) {
      i = take(i, false);
      continue;
    }
    if (c === "$" && line[i + 1] !== undefined && /[A-Za-z_{(0-9@*#?$!-]/.test(line[i + 1]!)) {
      i = dollar(i);
      continue;
    }
    if (c === "<" && line[i + 1] === "(" || c === ">" && line[i + 1] === "(") {
      // a process substitution: a word whose body is a command
      const e = endParen(line, i + 2);
      if (e < 0) {
        unsure = true;
        break;
      }
      bodies.push(line.slice(i + 2, e - 1));
      cur += UNRESOLVED;
      sub = true;
      inWord = true;
      i = e;
      continue;
    }
    if (c === "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
      // a heredoc: its text is not commands, and an apostrophe in it is not a quote
      const h = heredocWord(line, i + 2);
      if (h.delim && !/^\d+$|^=/.test(h.delim)) {
        endWord();
        nowFed = true;
        pend.push({ ...h, stage: stages.length });
        i = h.end;
        continue;
      }
    }
    if (c === "<" || c === ">" || (c === "&" && line[i + 1] === ">")) {
      if (inWord && /^\d+$/.test(cur) && !sub && !v) {
        cur = "";
        inWord = false; // the descriptor of `2>`
      } else endWord();
      let j = i;
      while (j < line.length && /[<>&|]/.test(line[j]!)) j++;
      if (line.startsWith("<<<", i)) {
        nowFed = true;
        hereStr = true;
      }
      skip = true; // the operand: a file, a descriptor or a here-string
      i = j;
      continue;
    }
    if (c === "\n" && pend.length) {
      endStage();
      i = skipHeredocs(line, i + 1, pend, (text, h) => {
        if (!nestedBodies(text, bodies, 0, true)) unsure = true;
        if (/[$`]/.test(text) && h.stage < fedUnres.length) fedUnres[h.stage] = true;
      });
      pend.length = 0;
      continue;
    }
    if (c === "|" && line[i + 1] !== "|" && line[i - 1] !== "|") {
      endStage();
      nextFeed = lastRange;
      i += line[i + 1] === "&" ? 2 : 1;
      continue;
    }
    if (c === "(" && line[i + 1] === "(" && !inWord && arithBudget <= 0) unsure = true; // a very long nested run of ((: read every file
    else if (c === "(" && line[i + 1] === "(" && !inWord) {
      // `(( ... ))` as a command evaluates its text as arithmetic: a substituted value in it runs as code
      const e = endParen(line, i + 1);
      const inner0 = e > 0 ? line.slice(i + 2, e - 2) : "";
      if (e > 0 && line[e - 2] === ")" && !/[;|&]/.test(blankSubs(inner0)) && !/[\w$)\]}]\s+[\w$({]/.test(blankSubs(inner0))) {
        endStage();
        const inner = inner0;
        if (!nestedBodies(inner, bodies, 0, false)) unsure = true;
        stages.push([{ t: "((", sub: false, v: false, n: [], ar: /\$\(|`/.test(inner), an: inner.match(/[A-Za-z_]\w*/g) ?? [], uq: [], un: [] }]);
        feed.push(null);
        fed.push(false);
        fedUnres.push(false);
        grouped.push(groups.length > 0);
        lastRange = [stages.length - 1, stages.length];
        i = e;
        continue;
      }
      arithBudget--; // a scan that did not consume its text (an unclosed or nested run) counts toward the bound
    }
    if (c === "(" && caseOpen > 0 && patNext && !inWord && words.length === 0) {
      // `(b)`: the open parenthesis of a case pattern, after `;;`, `;&` or `;;&`: no subshell opens.
      i++;
      continue;
    }
    if (c === "(") {
      endStage();
      groups.push({ start: stages.length, feed: nextFeed ?? (groups.length ? groups[groups.length - 1]!.feed : null), brace: false });
      subshells++;
      nextFeed = null;
      i++;
      continue;
    }
    if (c === ")") {
      // The `)` that ends a case pattern closes the pattern: it is no subshell's close.
      endWord();
      const pattern = (caseHeadAt(words) >= 0 && words.length > caseHeadAt(words) + 3 && words[caseHeadAt(words) + 3]!.t !== "esac") || (caseOpen > 0 && patNext && words.length > 0 && !(words[0]!.t === "esac" && !words[0]!.q));
      if (pattern && caseHeadAt(words) >= 0) caseOpen++;
      endStage();
      if (pattern) {
        i++;
        continue;
      }
      // A `)` closes the nearest subshell; a brace group still open above it was no group (`a=( { )`, a case pattern, an extglob) and goes with it. With no subshell open (a case pattern in a brace group) it closes nothing.
      let gi = subshells ? groups.length - 1 : -1;
      while (gi >= 0 && groups[gi]!.brace) gi--;
      const g = gi >= 0 ? groups[gi] : undefined;
      if (g) {
        groups.length = gi;
        subshells--;
      }
      if (g) lastRange = [g.start, stages.length];
      i++;
      continue;
    }
    if (c === ";" && (line[i + 1] === ";" || line[i + 1] === "&")) {
      // `;;`, `;&` and `;;&` end a clause: the next words are the pattern of the next one.
      endStage();
      i += line.startsWith(";;&", i) ? 3 : 2;
      patNext = caseOpen > 0;
      continue;
    }
    if (c === "|" || c === ";" || c === "\n" || (c === "&" && line[i + 1] !== ">")) {
      endStage();
      i++;
      continue;
    }
    if (c === "#" && !inWord) {
      // a comment runs to the end of the line
      while (i < line.length && line[i] !== "\n") i++;
      continue;
    }
    if (/\s/.test(c)) {
      endWord();
      i++;
      continue;
    }
    cur += c;
    inWord = true;
    i++;
  }
  endStage();
  return { stages, feed, fed, fedUnres, grouped, bodies, unsure };
}

// The flags of an interpreter that carry its program text (`-e`) or take a separate value, and the ones of a shell.
function runnerFlags(name: string): { code: RegExp; value: RegExp } {
  // zsh's O is a plain flag (no value): only an o names an option there.
  if (SHELL_RUNNER.test(name)) return { code: /^-[A-Za-z]*c[A-Za-z]*$/, value: name === "zsh" ? /^(?:-o|--rcfile|--init-file)$/ : /^(?:-o|-O|--rcfile|--init-file)$/ };
  const key = /^(?:node|nodejs)$/.test(name) ? "node" : /^(?:python[0-9.]*|py)$/.test(name) ? "python" : name;
  const spec = STDIN_INTERPS[key];
  if (!spec) return { code: /^$/, value: /^$/ };
  return { code: spec.code, value: key === "node" ? new RegExp(spec.value.source.replace(/\)\$$/, "|--title)$")) : spec.value };
}
// Commands whose output is a number, a version or a platform name: unquoted, it cannot split into a second flag. A path or a
// host name can hold spaces (pwd, npm root|prefix, hostname, whoami, uname -n -a -v), and a bare date prints the time zone name,
// so those are quiet only quoted; sysctl and getconf only for numeric keys.
// A date format starts with a conversion and holds only conversions and the separators : . _ -; %z is out (west of UTC it prints -0700) and so is the _ flag
// (it pads with a space). The format may be quoted.
const DATE_FMT = "%[-0^]?[YmdHMSyjuwUVWFTDRsN%](?:[:._-]|%[-0^]?[YmdHMSyjuwUVWFTDRsN%])*";
const DATE_SUB = new RegExp(`^date (?:\\+${DATE_FMT}|'\\+${DATE_FMT}'|"\\+${DATE_FMT}"|\\+'${DATE_FMT}'|\\+"${DATE_FMT}")$`);
// A substitution whose output is a number or a plain name, so evaluating it as arithmetic or a variable name runs nothing.
const BENIGN_ARITH_SUB = /^(?:id -[ug]|(?:printf (?:'%[sd]' |"%[sd]" |%[sd] )?|echo )['"]?-?[0-9]+['"]?)$/;
function benignSub(b: string): boolean {
  const t = b.trim();
  return BENIGN_SUB.test(t) || DATE_SUB.test(t) || BENIGN_ARITH_SUB.test(t);
}
const BENIGN_SUB = /^(?:nproc(?: --all)?|uname(?: -[smrpio])?|arch|getconf (?:_?NPROCESSORS_[A-Z]+|PAGE_?SIZE|ARG_MAX|LONG_BIT)|sysctl -n (?:hw\.(?:ncpu|logicalcpu|physicalcpu|activecpu|availcpu|memsize|pagesize|cpufrequency|l[123]dcachesize|cachelinesize))|node (?:-v|--version))$/;
// Flags whose substituted value is a number or a target, not a program.
const SAFE_FLAG_SUB: Record<string, RegExp> = {
  make: /^-j/,
  gmake: /^-j/,
  ninja: /^-j/,
  cmake: /^-D(?:CMAKE_BUILD_TYPE|CMAKE_INSTALL_PREFIX|CMAKE_OSX_ARCHITECTURES|CMAKE_OSX_DEPLOYMENT_TARGET|BUILD_TESTING|BUILD_SHARED_LIBS|[A-Z0-9_]*_VERSION)(?::[A-Z]+)?=/,
  "node-gyp": /^--(?:target|arch|jobs|dist-url|runtime)(?:=|$)/,
  "prebuild-install": /^--(?:target|arch|runtime|platform)(?:=|$)/,
};

// True when a stage of the line (or of a substitution in it) may run a file of the package that the text does not name.
// Only plain commands (SHELL_PLAIN, PLAIN_CMDS) are quiet with a substitution in an argument: any other command may run what
// the substitution names. An interpreter given a literal script (`node lib/ok.js "$(date)"`) runs that script, whose arguments
// are data; with a flag first, the script cannot be told from a flag value, so every substitution counts.
// `arithOnly` reads a line that already split into commands for the one thing the splitter does not see: a command that
// evaluates a substituted value (arithmetic, a name operand, `hash -p`). Everything else about the line is left alone.
// The names of variables that hold evaluable text: a set, or the chain of an enclosing line's own (not a copy of it).
type HotLookup = { has(x: string): boolean };
type Hazard = { hit: boolean; inert: boolean; tainted: Set<string>; hot: Set<string> };
// Programs that run what their arguments name: one bound by `hash -p` to such a path runs a package file given as an argument.
// The standard bin directories of a host: a launcher named by a path in one of them is the system's. Any other path word (a relative one, a package's, /opt/x/) is a file of the package.
const STD_BIN = /^\/(?:s?bin|usr\/(?:local\/)?s?bin|opt\/homebrew\/s?bin)\/[^/]+$/;
// A runner named by an absolute path in one of those directories, its doubled slashes and `.` segments collapsed (`/usr//bin/sh`, `/bin/./sh`). A `..` is not resolved: a directory on the way may be a link. A backslash in double quotes is kept by the shell and dropped from the word: such a word is no standard path.
const stdRunnerPath = (w: StageWord): boolean => !w.bq && STD_BIN.test(w.t.replace(/\/(?:\.?\/)+/g, "/"));
const SYSTEM_RUNNER = /^(?:sh|bash|dash|zsh|ksh|ash|csh|tcsh|fish|node|nodejs|bun|deno|python[0-9.]*|py|perl|ruby|php|lua|env|xargs|busybox|find|awk|gawk|nawk|sed|make|gmake|npm|npx|pnpm|yarn|bunx|corepack|timeout|nohup|nice|sudo|time|exec|command|eval|source|script|expect|osascript|ssh|su|git|tar|zip|unzip|cpio|rsync|curl|wget)$/;
// Set by stageHazard when a script file run through a renamed option group needs every lane held (the main lane too).
let stageMain = false;
function stageHazard(line: string, depth: number, inherited?: HotLookup, arithOnly = false, carry?: HotLookup, parsed?: StageFeed): Hazard {
  const { stages, feed, fed, fedUnres, grouped, bodies, unsure } = parsed ?? shellStages(line);
  const tainted = new Set<string>(); // this line's own; the enclosing lines' are read through `inherited`, not copied
  const isTainted = (x: string): boolean => tainted.has(x) || (inherited?.has(x) ?? false);
  const taintedChain: HotLookup = { has: isTainted };
  // The variables that may hold output of unknown commands, or text that runs a substitution when evaluated: the ones that
  // matter where a value is evaluated (arithmetic, a name operand). `carry` holds those from earlier lines of the body.
  const hot = new Set<string>();
  if (unsure) return { hit: !arithOnly, inert: !arithOnly, tainted, hot }; // variables set from a substitution earlier on the line
  let hit = false;
  let inert = false;
  // A stage whose launcher was walked to the command it launches: every hold it adds is a wide one, so the stage never holds fewer files than the launcher as the command word did (that reading made no hit, and a hit skips the caller's wide fallback).
  let walked = false;
  const widen = (wide: boolean): void => {
    hit = true;
    if (wide || walked) inert = true;
  };
  const taints = (w: StageWord): boolean => w.sub || (w.v && w.n.some(isTainted)); // the line's own, as on main: earlier lines feed only the evaluation checks (isHot)
  // A value that holds the text of a substitution (`x='a[$(cmd)]'`) runs it when arithmetic evaluates the variable.
  const armed = (w: StageWord): boolean => /\$\(|`/.test(w.t);
  // A variable that is hot stays hot for the rest of the text: no assignment is taken to overwrite it, since where a line runs
  // (a branch, a function, a later pass of a loop) is not modelled.
  const isHot = (x: string): boolean => hot.has(x) || (carry?.has(x) ?? false);
  const setHot = (n: string): void => {
    hot.add(n);
  };
  const lookup: HotLookup = { has: isHot };
  const assign = (w: StageWord): void => {
    if (hotW(w) || armed(w)) setHot(assignName(w));
  };
  const hotW = (w: StageWord): boolean => w.sub || (w.v && w.n.some(isHot));
  const assignName = (w: StageWord): string => w.t.slice(0, w.t.indexOf("=")).replace(/\+$/, "");
  // An unquoted substitution or tainted variable splits into words: a second flag can come out of it.
  const splits = (w: StageWord): boolean => w.uq.some((b) => !(BENIGN_SUB.test(b.trim()) || DATE_SUB.test(b.trim()))) || w.un.some(isTainted);
  const holdsUnresolved = (st: StageWord[]): boolean => st.some((w) => w.sub || w.v);
  stages.forEach((words, at) => {
    let h = 0;
    let sudoShell = false;
    let wordTexts: string[] | undefined; // the stage's words as text, built once for the wrapper table reads
    let launcherWalks = 0;
    walked = false;
    let unsetValue = false; // an env option that takes a name to unset was read in front of the command word: a number behind it is the shape the number exemption covers
    let pathLauncher = -1; // the first launcher named by a path outside the system's bin directories: a file of the package, walked as the launcher it is named like
    while (h < words.length) {
      const w = words[h]!;
      if (ASSIGN.test(w.t) || STAGE_KEYWORD.test(w.t)) {
        // A quoted keyword (`"}"`, `"then"`) is a command word of that name, and the word is still skipped as the parent did: its unresolved operands hold.
        if (w.q && STAGE_KEYWORD.test(w.t) && words.slice(h + 1).some((x) => x.sub || x.v)) widen(true);
        if (ASSIGN.test(w.t) && (taints(w) || armed(w))) tainted.add(assignName(w));
        if (ASSIGN.test(w.t)) assign(w);
        h++;
      } else if (!w.sub && !w.v && (STAGE_PREFIX.test(binName(w.t)) || Object.hasOwn(WRAP_STEP, binName(w.t)))) {
        const pre = binName(w.t);
        if (pathLauncher < 0 && w.t.includes("/") && !STD_BIN.test(w.t)) pathLauncher = h;
        const timed = pre === "timeout";
        const takes = PREFIX_VALUE_FLAG[pre];
        h++;
        if (!STAGE_PREFIX.test(pre) || pre === "timeout") {
          // timeout, chrt, ionice, setsid, caffeinate and arch: read with the table (the same step as unwrapSink); an option it does not know, or an unresolved value, holds the line.
          const j = wrapStep(pre, (wordTexts ??= words.map((x) => x.t)), h);
          if (j === undefined) {
            if (h < words.length) widen(true);
            break;
          }
          h = j;
          continue;
        }
        while (h < words.length && (words[h]!.t.startsWith("-") || ASSIGN.test(words[h]!.t))) {
          const flag = words[h]!.t;
          const next = words[h + 1];
          // env -P DIR and sudo -R / -D DIR: an unresolved DIR is where the command is looked up, read like an unresolved command word.
          // An unresolved value of nice -n and the like is no word to skip silently: it is read like an unresolved command word.
          // env --unset WORD, WORD a shell, an interpreter or a wrapper: BSD env takes no value and runs WORD (the stage added with `-u` is the GNU reading), so this stage keeps WORD as its command.
          const skip = !!takes && takes.test(flag) && !((pre === "env" ? /P$/.test(flag) : pre === "sudo" ? sudoLookupDir(flag) : true) && (next?.sub || next?.v)) && !(pre === "env" && envUnsetNamesCommand(flag, next?.t));
          // An option word the line cannot resolve (`sudo -"$f"`) can be -s or -i, which run a shell: it reads like those flags, so a shell fed by a pipe, or text with an expansion, holds as the bare line does.
          if (pre === "sudo" && (sudoShellFlag(flag) || (flag.startsWith("-") && (words[h]!.sub || words[h]!.v)))) sudoShell = true;
          // sudo -R"$x", --chroot=$x: the value is attached to the word, which is itself unresolved.
          if (pre === "sudo" && sudoLookupDirAttached(flag) && (words[h]!.sub || words[h]!.v)) widen(true);
          if (skip && pre === "env" && /^(?:-u|--u(?:n(?:s(?:e(?:t)?)?)?)?)$/.test(flag)) unsetValue = true;
          h += skip ? 2 : 1;
        }
        if (timed && h < words.length && /^[0-9.]+[smhd]?$/.test(words[h]!.t)) h++;
      } else if (!w.sub && !w.v && (LAUNCHER_STAGE.test(runnerName(w.t)) || (PKG_LAUNCHER.test(runnerName(w.t)) && launchesLauncher(words.slice(h).map((x) => x.t))))) {
        // Each walk reads the rest of the stage: a stage with more launchers than any real line has holds wide as it stands, with the launcher as its command (no more walks), so a long chain costs a bounded number of reads.
        if (++launcherWalks > MAX_LAUNCHER_WALKS) {
          widen(true);
          break;
        }
        if (pathLauncher < 0 && w.t.includes("/") && !STD_BIN.test(w.t)) pathLauncher = h;
        // flock, dotenv, env-cmd and cross-env run the command behind their own options: that command is the stage's command word, and a wrapper it launches (timeout, sudo, npx, a path launcher) is walked by this loop as one that stands first. When it cannot be told apart the stage keeps the launcher as its command, as before.
        const strs = words.slice(h).map((x) => x.t);
        const inner = launchedCommand(strs);
        // npx, bunx and pnpx keep the reading of their first two operands (the launcher and its first word): an unresolved one holds, as in the package-manager branch.
        // bunx and pnpx are no package-manager branch: an unresolved word anywhere behind them held as an unnamed command's operand.
        if (PKG_LAUNCHER.test(runnerName(w.t))) {
          const after = words.slice(h + 1);
          if ((runnerName(w.t) === "npx" ? after.filter((x) => !x.t.startsWith("-")).slice(0, 2) : after).some((x) => x.sub || x.v)) widen(true);
        }
        // flock -c runs its command line in a shell: a variable in it is text the shell runs, as in `sh -c "foo $x"`.
        if (!inner && /^flock$/.test(runnerName(w.t)) && flockHasLine(strs) && words.slice(h + 1).some((x) => x.sub || x.v)) widen(true);
        if (!inner || !inner.length || inner.length >= strs.length || words.slice(words.length - inner.length).some((x, j) => x.t !== inner[j])) break;
        // A launched command word that is itself an expansion (`flock f ./$x`): the stage keeps the launcher as its command, as before, so the read of an unresolved command word is the one the parent made.
        if (words[words.length - inner.length]!.sub || words[words.length - inner.length]!.v) break;
        // The words behind the launcher word keep the hold the generic check gives a command of any name (`flock f cat "$(curl x)"`): the command they launch may be one that releases it bare, but the launcher is no such command.
        if (words.slice(h + 1).some(taints)) widen(true);
        // A sudo shell (`sudo -s`, `-i`) runs the words from the launcher on as text: a variable in the launcher's own options is part of it.
        if (sudoShell && words.slice(h).some((x) => x.sub || x.v)) widen(true);
        // A launcher that `hash -p` bound runs the path it was bound to: its arguments can name a package file (the same read as for any command the stage ends on).
        if (!w.t.includes("/") && isHot("\u0001" + foldRunner(binName(w.t))) && words.slice(h + 1).some((x) => x.sub || x.v || /[\/.]/.test(x.t))) widen(true);
        h = words.length - inner.length;
        walked = true;
      } else break;
    }
    const head = words[h];
    // The pipe test scans every pipe of the line: it runs last, after the cheaper tests.
    const inPipe = (): boolean => feed[at] != null || feed.some((f) => f != null && f[0] <= at && at < f[1]);
    // A launcher named by a path outside the system's bin directories is a file of the package whatever it is called: an unresolved operand behind it holds in a pipe stage, as behind any unnamed command word (the plain command it launches does not release it).
    if (pathLauncher >= 0 && !arithOnly && words.slice(pathLauncher + 1).some((w) => w.v) && (inPipe() || grouped[at])) widen(true);
    // Arithmetic evaluates a substituted value, and a value like a[$(cmd)] runs the command.
    if (words.some((w) => w.ar || w.an.some(isHot))) widen(true);
    // sudo -s and -i run a shell: its text is the words after the options, and with none it reads its standard input, as `sh` does.
    if (sudoShell) {
      if (words.slice(h).some((w) => w.sub || w.v)) widen(true);
      else if (!head) {
        const f = feed[at];
        if ((f ? stages.slice(f[0], f[1]).some(holdsUnresolved) : false) || (fed[at] && fedUnres[at])) widen(true);
      }
    }
    if (!head) return; // only assignments: what their substitutions hold is read as bodies
    if (head.sub || head.v) {
      // An unresolved command word may be any runner; a path word keeps the directory-scoped read.
      if (!arithOnly) widen(!head.t.includes("/"));
      return;
    }
    const rest = words.slice(h + 1);
    // `for x in $(...)`: the variable holds what the substitution printed.
    if (head.t === "for" && rest[1]?.t === "in") {
      if (rest.slice(2).some(taints)) tainted.add(rest[0]!.t);
      if (rest.slice(2).some(hotW)) setHot(rest[0]!.t);
      return;
    }
    // The word a `case` or `select` looks at is data: what a substitution in it prints only picks a branch.
    if (/^(?:case|esac|select)$/.test(head.t)) return;
    const name = foldRunner(binName(head.t));
    const path = head.t.includes("/");
    if (!path && plainStage(name)) {
      // A declaration keeps what a substitution printed in its variable.
      if (/^(?:export|local|declare|typeset|readonly)$/.test(name)) {
        for (const w of rest) {
          if (ASSIGN.test(w.t) && (taints(w) || armed(w))) tainted.add(assignName(w));
          if (ASSIGN.test(w.t)) assign(w);
        }
      }
      // A substituted name or number is evaluated as arithmetic by these: a[$(cmd)] runs cmd.
      // The words of `read` that are names: not the values of -p -n -N -t -u -d -i -a.
      const readOperands = (): StageWord[] => {
        const out: StageWord[] = [];
        for (let k = 0; k < rest.length; k++) {
          const w = rest[k]!;
          if (w.t === "--") continue;
          if (w.t.startsWith("-")) {
            if (name === "read" && /^-[A-Za-z]*[pnNtudia]$/.test(w.t)) k++;
            continue;
          }
          out.push(w);
        }
        return out;
      };
      let operandList: StageWord[] | undefined; // read once per stage: a long declaration is not walked again for each rule
      const operands = (): StageWord[] => (operandList ??= readOperands());
      const named = operands().some((w) => !ASSIGN.test(w.t) && hotW(w));
      if (/^(?:read|unset|declare|typeset|local|readonly|export)$/.test(name) && named) widen(true);
      if (/^(?:declare|typeset|local)$/.test(name) && rest.some((w) => /^-[A-Za-z]*i/.test(w.t)) && rest.some(hotW)) widen(true);
      // A variable set from a substitution is evaluated as arithmetic when declared -i or unset by name (a nameref is unset through what it
      // points at; a later `x+=1` evaluates the old value): a[$(cmd)] runs cmd.
      const namesTainted = operands().some((w) => isHot(w.t.replace(/=.*/, "")));
      if (/^(?:declare|typeset|local)$/.test(name) && rest.some((w) => /^-[A-Za-z]*i/.test(w.t)) && namesTainted) widen(true);
      if (name === "unset" && namesTainted) widen(true);
      // `hash -p path name` binds name to the file the path names: a later bare `name` runs it, with the path as written or
      // substituted.
      if (name === "hash") {
        const at = rest.findIndex((w) => /^-[A-Za-z]*p$/.test(w.t));
        const bound = at >= 0 ? rest[at + 1] : undefined;
        if (bound) {
          // A path that is not a system one, or a substituted one, may be a package file: it is read. A system program that runs
          // what it is given (a shell, an interpreter) marks its names: a later command with that name is read when its
          // arguments name a file. A system program that does not (echo) binds nothing of interest.
          const runs = SYSTEM_RUNNER.test(binName(bound.t));
          if (runs) {
            for (const w of rest.slice(at + 2)) {
              tainted.add("\u0001" + w.t);
              setHot("\u0001" + w.t);
            }
          }
          if (hotW(bound) || bound.sub || bound.v || !/^\/(?:usr|bin|sbin|opt|Library|System|Applications)\//.test(bound.t)) widen(true);
        }
      }
      // read keeps what its input holds in its variables.
      if (name === "read") {
        for (const w of operands()) {
          if (ASSIGN.test(w.t)) continue;
          tainted.add(w.t);
          setHot(w.t);
        }
      }
      // Only the name after -v is evaluated: the data arguments of printf are data, and after -- a -v is the format. The
      // variable it sets keeps what a substituted argument printed.
      if (name === "printf") {
        const dd = rest.findIndex((w) => w.t === "--");
        const v = rest.findIndex((w, k) => w.t === "-v" && (dd < 0 || k < dd));
        if (v >= 0 && rest[v + 1] !== undefined) {
          if (hotW(rest[v + 1]!)) widen(true);
          else {
            if (rest.slice(v + 2).some(taints)) tainted.add(rest[v + 1]!.t);
            if (rest.slice(v + 2).some(hotW)) setHot(rest[v + 1]!.t);
          }
        }
      }
      // `[`, `[[` and `test` evaluate a name after -v; the integer comparisons evaluate their operands as arithmetic in `[[` and in zsh and ksh `[`.
      if (/^(?:\[|\[\[|test)$/.test(name) && (rest.some(hotW) || rest.some((w) => isHot(w.t))) && rest.some((w) => w.t === "-v" || /^-(?:eq|ne|lt|le|gt|ge)$/.test(w.t))) widen(true);
      return;
    }
    // `let` evaluates the value of a variable as arithmetic.
    if (!path && name === "let" && rest.some((w) => hotW(w) || (w.t.match(/[A-Za-z_]\w*/g) ?? []).some(isHot))) widen(true);
    // A command that `hash -p` bound runs the path it was bound to: its arguments can name a package file.
    if (!path && isHot("\u0001" + name) && rest.some((w) => w.sub || w.v || /[\/.]/.test(w.t))) widen(true);
    if (arithOnly) return;
    // An absolute path to a system runner (`/bin/sh`, `/usr/bin/bash`) is that runner: `env --un /bin/sh` runs it on its standard input as `env --un sh` does.
    const systemRunner = path && (head.t.startsWith("/") || /^(?:\.\.\/)+(?:usr\/)?s?bin\/[^/]+$/.test(head.t)) && STAGE_RUNNER.test(name); // a relative path that climbs to a system bin directory is the system runner too
    // The command word of a pipe stage (behind the launchers the loop above walks) that is no plain filter, plain command, system runner or named tool, with a variable operand the line cannot resolve: it may run the file the variable names, as the
    // same line with no pipe holds (`foo "$x" | cat`, `./run "$x" | cat`, `/abs/foo "$x" | cat`, `nohup foo "$x" | cat`). Only a pipe stage or a stage inside a subshell or brace group: a substitution body or a heredoc line goes through this reader too and keeps what it had, except a stage grouped inside it. A grouped stage follows the piped reading, not the bare one (a redirect or a name outside the plain lists holds in a group).
    // Only the command word of the stage: the launchers flock, cross-env, dotenv and env-cmd are walked to the command they run (launchedCommand), and when that cannot be told the stage keeps the launcher.
    const safe = SAFE_FLAG_SUB[name];
    const exempt = (w: StageWord, p: StageWord | undefined): boolean => {
      if (!safe || splits(w)) return false;
      if (w.t.startsWith("-")) return safe.test(w.t);
      // the value as the next word of a bare flag: `--target "$(node -v)"`, `-D CMAKE_BUILD_TYPE="$(cmd)"`
      return !!p && p.t.startsWith("-") && !p.t.includes("=") && !p.sub && !p.v && safe.test(p.t === "-D" ? "-D" + w.t : p.t + "=" + w.t);
    };
    // The cheap tests first, the pipe test last: it scans every pipe of the line, and a hook of thousands of stages with no variable operand must not scan for each of them.
    const bare = runnerName(head.t.replace(/^\\+/, "").replace(/^.*\//, ""));
    // A name is a positive command (read as what it is) only for a bare word or a path into a system bin directory; a system runner that no branch below reads (lua, fish, ssh, git) and a path word outside the system directories (`./cat`, `./node`) are never one.
    // A package path word gets none of the exemptions a name has (the safe flags of a tool, the build tools below, env's number after an unset name): it may read its operands as it likes.
    const named = !path || (!head.bq && STD_BIN.test(head.t));
    const bareVar = rest.some((w, k) => w.v && !(named && exempt(w, rest[k - 1]))) && !(named && (STAGE_FILTERS.test(bare) || plainCommand(bare) || (SYSTEM_RUNNER.test(bare) && !UNREAD_RUNNER.test(bare)) || (unsetValue && /^[0-9.]+$/.test(bare))
      || /^(?:prebuild-install|node-pre-gyp|node-gyp-build(?:-optional(?:-packages)?)?|patch-package)$/.test(bare)));
    const bareUnknown = bareVar && (inPipe() || grouped[at]);
    if (path && !systemRunner) {
      // A path word is a file of the package: it may run what its argument names.
      if (rest.some(taints) || bareUnknown) widen(true);
      return;
    }
    // The runner's reading below looks at the script word and the code flag only: a substitution in a later operand held as a path word and still holds.
    // A runner named by an absolute path outside the system's bin directories (`/opt/x/sh`, `/tmp/pkg/bash`) is a file of the package as well: it is still read as the runner it is named like, and an unresolved variable operand holds it in a pipe stage, as a launcher named so does. An operand of constant arithmetic only (`"$((1+2))"`) is no unresolved variable for this hold.
    if (systemRunner && (rest.some(taints) || (head.t.startsWith("/") && !stdRunnerPath(head) && bareUnknown && rest.some((w) => w.v && !w.ka)))) widen(true);
    if (STAGE_RUNNER.test(name)) {
      const spec = runnerFlags(name);
      let q = 0;
      let codeFlag = false;
      let renamedGroup = false;
      let ambig = false;
      let codeWord: StageWord | undefined;
      let sub = false; // deno and bun take a subcommand (`deno run -A file`) before the script
      let skippedOwn = false; // a flag of bun build/test was skipped with its value: main held a substitution anywhere after it (it read the flag as a code flag), and so does this
      let noValue = false; // build's --eval/--print took no value: main read them as a code flag and so held a stage that reads a pipe or here-string, which a stage with an entry point of its own does not
      let ownCmd = ""; // `bun build` and `bun test` own the flags that name code for `bun` itself (`-e` is build's external, a pattern): none of them is a code word
      while (q < rest.length) {
        const w = rest[q]!;
        // A lone `-` or a `--` ends a shell's options: the next word is the script, whatever it looks like (`ksh - -oo "$x"` runs the file -oo).
        if (SHELL_RUNNER.test(name) && (w.t === "-" || w.t === "--")) {
          q++;
          // A script file named like an option (`bash - -x "$x"` runs the file -x) is not read as the script: the line holds, as it did when the word read as an option.
          if (rest[q] !== undefined && /^[-+]/.test(rest[q]!.t)) widen(true);
          break;
        }
        // A shell's + group (`+x`, `+cO`) is an option word as well: it must not be read as the script.
        if (!w.t.startsWith("-") && !(SHELL_RUNNER.test(name) && /^\+[A-Za-z]+$/.test(w.t))) {
          if (!sub && /^(?:deno|bun)$/.test(name) && /^[a-z]+$/.test(w.t) && !w.sub && !w.v) {
            sub = true;
            if (!codeFlag && /^(?:build|test)$/.test(w.t)) ownCmd = w.t; // deno has no code flag in its table, so only bun reads it
            q++;
            continue;
          }
          break;
        }
        const joined = w.t.includes("=");
        const flag = joined ? w.t.slice(0, w.t.indexOf("=")) : w.t;
        const shellFlags = optNameGroup(name, w.t)?.flags ?? w.t;
        const isShell = SHELL_RUNNER.test(name);
        // The words a shell's flag group takes as option names (`-o NAME`, `+o NAME`, `-xo NAME`, `+O NAME`; zsh: only an o that ends the group).
        const optVals = isShell && !joined && /^[-+][A-Za-z]+$/.test(w.t) ? (optNameGroup(name, w.t)?.values ?? (w.t.match(/[oO]/g) ?? []).length) : 0;
        if (isShell && !joined) {
          const og = optNameGroup(name, w.t);
          if (og && (og.flags !== w.t || og.values !== (w.t.match(/[oO]/g) ?? []).length)) renamedGroup = true;
        }
        if (ownCmd && !joined && spec.code.test(w.t)) {
          // The word after build's `-e` and after any of these flags under test is the flag's value; build's `--eval` and `--print` take none, so what follows is read as an operand.
          const takes = w.t === "-e" || ownCmd === "test";
          skippedOwn = true;
          if (!takes) noValue = true;
          q += takes ? 2 : 1;
        } else if (!joined && (isShell ? shellCodeFlag(name, w.t) : spec.code.test(shellFlags))) {
          // The word after a code flag is the program text, which may read its arguments.
          codeFlag = true;
          let n = q + 1;
          if (isShell && w.t.startsWith("+")) {
            // A +c group's own option names and the option words after it come before the string (`zsh +co pipefail 'body'`, `bash +c -- 'body'`); a -c group is read as it was.
            n += optVals;
            while (n < rest.length) {
              const o = rest[n]!.t;
              if (o === "--" || o === "-") {
                n++;
                break;
              }
              if (/^[-+][A-Za-z]+$/.test(o)) n += 1 + (optNameGroup(name, o)?.values ?? (o.match(/[oO]/g) ?? []).length);
              else if (o === "--rcfile" || o === "--init-file") n += 2;
              else if (/^--[A-Za-z-]+(?:=.*)?$/.test(o)) n++;
              else break;
            }
            // The option names and option words skipped are still words an expansion can split into a name and a script (`bash +c -o $x s.sh`).
            for (let x = q + 1; x < Math.min(n, rest.length); x++) if (taints(rest[x]!) || rest[x]!.un.length > 0 || rest[x]!.uq.length > 0) widen(true);
          }
          codeWord = rest[n];
          q = n + 1;
        } else if (optVals > 0) {
          // An option name word the scan cannot read, or an unquoted expansion that splits into a script and its flags (`bash -xo $x s.sh`), holds.
          if (isShellRunnerKsh(name)) for (let v = 1; v <= optVals; v++) if (/^[-+]/.test(rest[q + v]?.t ?? "")) renamedGroup = ambig = true;
          for (let v = 1; v <= optVals; v++) if (rest[q + v] !== undefined && (taints(rest[q + v]!) || rest[q + v]!.un.length > 0 || rest[q + v]!.uq.length > 0)) widen(true);
          q += 1 + optVals;
        } else if (spec.value.test(flag)) {
          // A preload or loader names a file the runner loads.
          if (joined ? taints(w) : rest[q + 1] !== undefined && taints(rest[q + 1]!)) widen(true);
          q += joined ? 1 : 2;
        } else {
          // A flag value that splits can carry a second flag (a preload, a loader).
          if (splits(w)) widen(true);
          q++;
        }
      }
      const first = rest[q];
      // A group whose option names are read differently from the old count, and a script file the stage runs: every lane stays held (dispatchSh does the same for an unpiped line).
      if (ambig || (renamedGroup && !codeFlag && first !== undefined)) {
        stageMain = true; // the caller reads the package's own main too, as dispatchSh does
        widen(true);
      }
      // ksh93 runs a script word that names no file as a command line (`ksh -opipefail 'node .'` runs node), and mksh and yash are not known to differ: such a word holds, as an unknown script does.
      if (isShellRunnerKsh(name) && !codeFlag && first !== undefined && !/^[\w.\/@+-]+$/.test(first.t)) {
        widen(true); // the line it runs is read as a body by dispatchSh (`ksh -oc 'node .'` runs node, which reads the package's main)
      }
      if (name === "eval" && rest.length > 0) {
        // The words are joined and run as a line.
        if (rest.some(taints) || rest.some((w) => w.v)) widen(true);
        else if (depth < 6) {
          const r = stageHazard(rest.map((w) => w.t).join(" "), depth + 1, taintedChain, false, lookup);
          if (r.hit) widen(r.inert);
        }
        return;
      }
      // The code word is a variable the line cannot resolve: it runs whatever the variable holds, as the same stage with no launcher in front does.
      if (codeFlag && codeWord?.v && !codeWord.sub) widen(true);
      if (codeWord && !codeWord.sub && SHELL_RUNNER.test(name) && depth < 6) {
        const r = stageHazard(codeWord.t, depth + 1, taintedChain, false, lookup);
        if (r.hit) widen(r.inert);
      }
      if ((codeFlag || skippedOwn) && rest.some(taints)) widen(true);
      else if (!first || noValue) {
        // no script: it reads its standard input, which a pipe or a here-string feeds
        const f = feed[at];
        const piped = f ? stages.slice(f[0], f[1]).some(holdsUnresolved) : false;
        if (piped || (fed[at] && fedUnres[at])) widen(true);
        else if (rest.some(taints)) widen(true);
        else if (first && (first.sub || first.v)) widen(true);
      } else if (!codeFlag && (first.sub || first.v)) widen(true);
      return;
    }
    if (STAGE_PM.test(name)) {
      const ops = rest.filter((w) => !w.t.startsWith("-"));
      if (ops[0] !== undefined && PM_LOOKUP.has(ops[0].t)) return;
      if (ops.slice(0, 2).some((w) => w.sub || w.v) || rest.some(taints)) widen(true);
      return;
    }
    // Any other command may run what a substitution in its arguments names; a flag value of a build tool that only sets a
    // number or a target (`make -j$(nproc)`, `node-gyp rebuild --target=$(node -v)`) does not.
    // `let X` evaluates the value of a variable set from a substitution as arithmetic.
    // The value is exempt only as a literal or a quoted substitution: an unquoted one splits into words, and a word can be a flag.
    if (rest.some((w, k) => taints(w) && !exempt(w, rest[k - 1])) || bareUnknown) widen(true);
  });
  // The substitution bodies are read with the variables as they are at the end of the text, as the commands they stand in may run
  // later than they appear (a function called after the variable is set, a later pass of a loop).
  if (depth < 6) {
    for (const body of bodies) {
      const r = stageHazard(body, depth + 1, taintedChain, arithOnly, lookup);
      if (r.hit) widen(r.inert);
    }
  } else if (bodies.length && !arithOnly) widen(true);
  return { hit, inert, tainted, hot };
}

// A line the shell reader could not split (a pipe, a redirect, a subshell) that holds an expansion it could not resolve: each
// stage and each substitution body is read as a command, and a stage that runs a command or file named by the expansion, or
// reads its standard input, may run any file of the package, so every file is read.
function unreadableUnresolved(ctx: Ctx, loose: string, orig: string, carry?: HotLookup): void {
  // A bare `((` command holds no placeholder when it names a variable (`(( x == 0 ))`): its words are still evaluated as arithmetic.
  const bare = !loose.includes(UNRESOLVED);
  if (bare && !ARITH_COMMAND.test(loose)) {
    // A `$x` inside the single quotes of a shell's -c body is text to this reading (no placeholder), yet the inner shell expands it: the body is read as a line of its own.
    if (nestedEvalsExpansion(orig)) {
      ctx.widenInert = true;
      widenAll(ctx);
    }
    return;
  }
  stageMain = false;
  const r = stageHazard(orig, 0, undefined, false, carry);
  if (r.hit && stageMain) holdAll(ctx);
  if (!r.hit) {
    // The code a node -e, -p or --eval runs is unknown when it holds an expansion: the stage holds the package, as the same stage with no pipe after it does.
    // The same for a node -e inside the body of a shell's -c or of a substitution (read from the text as written, where a substitution is still a body).
    // A bare line (no placeholder) that matched ARITH_COMMAND gets only the nested reading: the stage reading needs a placeholder.
    if ((!bare && shellStages(loose).stages.some(stageEvalsExpansion)) || nestedEvalsExpansion(loose) || nestedEvalsExpansion(orig)) {
      ctx.widenInert = true;
      widenAll(ctx);
    }
    return;
  }
  if (bare) {
    // A line main did not read: its widening runs on records of a kind of its own (files kept apart from the other kinds), so a retarget
    // of main to a file only that widening reached, or one the backslash reading shows, is not hidden by it.
    underOwnMarks(ctx, () => {
      if (r.inert) ctx.widenInert = true;
      widenAll(ctx);
    }, true, true);
    return;
  }
  if (r.inert) ctx.widenInert = true;
  widenAll(ctx);
}

// A line that did split into commands still runs whatever its substitutions hold (`: $(node $(cat n))`, `x=$(sh $(cat n))`): each
// substitution body is read as a command line of its own.
function substBodiesHazard(ctx: Ctx, orig: string, carry?: HotLookup): void {
  if ((!orig.includes("$(") && !orig.includes("`"))) return;
  const { bodies, unsure } = shellStages(orig);
  let hit = unsure;
  let inert = unsure;
  for (const b of bodies) {
    stageMain = false;
    const r = stageHazard(b, 1, undefined, false, carry);
    if (r.hit && stageMain) holdAll(ctx);
    if (r.hit) {
      hit = true;
      inert ||= r.inert;
    }
  }
  // A node -e whose code holds an expansion, inside a substitution body or a shell's -c body: its code is unknown, as on a line with a pipe.
  if (!hit && nestedEvalsExpansion(orig)) {
    hit = true;
    inert = true;
  }
  if (!hit) return;
  if (inert) ctx.widenInert = true;
  widenAll(ctx);
}

// A single plain command with no operator, redirect or expansion (`cat file`, `ls dir`) runs no file of the package.
function plainBody(b: string): boolean {
  const t = b.trim();
  return !/[|;&<>`$(){}\n\\]/.test(t) && PLAIN_CMDS.has(t.split(/\s+/, 1)[0]!);
}
// A substitution that only prints text it holds (a number, a literal word): it runs no file, so reading it adds nothing.
const PRINTS_LITERAL = /^(?:printf|echo)\s[^$`\\;&|<>(){}\n*?~]*$/;
// Heredocs inside substitutions inside heredocs: each level reads the text of the one inside it again. Past this many levels the
// text is not read further and every file is read instead.
const HEREDOC_NEST = 6;
let heredocNest = 0;
function heredocHazard(ctx: Ctx, text: string): void {
  if (!/[$`]/.test(text)) return;
  if (heredocNest >= HEREDOC_NEST) {
    ctx.widenInert = true;
    widenAll(ctx);
    return;
  }
  heredocNest++;
  try {
    withScanBudget(() => heredocHazardAt(ctx, text));
  } finally {
    heredocNest--;
  }
}
function heredocHazardAt(ctx: Ctx, text: string): void {
  if (!/[$`]/.test(text)) return;
  const all: string[] = [];
  let hit = !nestedBodies(text, all, 0, true);
  let inert = hit;
  // The same body twice reads the same: each distinct one once.
  const bs = [...new Set(all)];
  for (const b of bs) {
    stageMain = false;
    const r = stageHazard(b, 1);
    if (r.hit && stageMain) holdAll(ctx);
    if (r.hit) {
      hit = true;
      inert ||= r.inert;
    }
  }
  // A substitution in the text runs like one on a line of its own: the files its commands name are read.
  if (ctx.depth < DEPTH) {
    ctx.depth++;
    // Read together, as the lines of one body: one pass costs less than one per substitution.
    const run = bs.filter((b) => b.startsWith("node ") || (!benignSub(b) && !PRINTS_LITERAL.test(b.trim()) && !plainBody(b)));
    // A substitution runs in a subshell: a `cd` in one moves nothing for the next or for the hook, so those are read alone.
    const moves = (b: string): boolean => /(?:^|[\s;&|(])(?:cd|pushd|popd)(?:\s|$)/.test(b);
    const simple = run.filter((b) => !moves(b) && simpleCommand(b.trim()));
    if (simple.length > 0) noteClasses(ctx, simple.join("\n")); // the shell classes of all of them in one pass
    for (const b of simple) readSimple(ctx, b.trim(), false);
    const simpleSet = new Set(simple);
    const joined = run.filter((b) => !moves(b) && !simpleSet.has(b));
    if (joined.length > 0) runBody(ctx, joined.join("\n"));
    for (const b of run) {
      if (!moves(b)) continue;
      // A body that only moves and runs plain commands runs nothing in the directory it moved to: it is not read.
      const parts = b.split(/&&|\|\||;|\n/).filter((part) => !/^\s*(?:cd|pushd|popd)(?:\s|$)/.test(part));
      if (parts.every((part) => part.trim() === "" || PLAIN_CMDS.has(part.trim().split(/\s+/, 1)[0]!))) continue;
      const cwd = ctx.cwd;
      runBody(ctx, b);
      ctx.cwd = cwd;
    }
    ctx.depth--;
  }
  if (!hit) return;
  if (inert) ctx.widenInert = true;
  widenAll(ctx);
}

// A line that can put a value in a variable: an assignment, a declaration, a loop or a read.
const SETS_VAR = /(?:^|[\s;&|(])(?:[A-Za-z_]\w*\+?=|(?:export|local|declare|typeset|readonly|read|for|printf)\s)/;
// A `((` that opens a command (the start of the line or after a separator, a keyword or an open parenthesis).
const ARITH_COMMAND = /(?:^|[\s;&|(])\(\(/;
const ARITH_WORDS = /\$\(\(|(?:^|[\s;&|(])(?:declare|typeset|local|readonly|export|unset|read|hash|printf|test|let|eval|\[\[|\[)\s/;
// A line that split into commands, read once more for what the splitter does not see: a command that evaluates a value.
// A command of plain words (no quote, expansion, redirect or separator) that is not one of the forms evalHazard reads: it is read
// as one command, with no splitting pass.
const SIMPLE_WORDS = /^[\w.\/@+:=,%-]+(?: [\w.\/@+:=,%-]+)*$/;
function simpleCommand(cmd: string): boolean {
  return SIMPLE_WORDS.test(cmd) && !ARITH_WORDS.test(cmd + " ");
}
function readSimple(ctx: Ctx, cmd: string, classes = true): void {
  if (classes) noteClasses(ctx, cmd);
  if (ctx.hold || ctx.depth >= DEPTH) return;
  ctx.depth++;
  dispatch(ctx, cmd);
  ctx.depth--;
}
function evalHazard(ctx: Ctx, line: string, carry?: HotLookup): void {
  if (!ARITH_WORDS.test(line)) return;
  const parsed = shellStages(line);
  if (stageHazard(line, 0, undefined, true, carry, parsed).hit) {
    ctx.widenInert = true;
    widenAll(ctx);
  }
  // `eval` runs its words as a line: the files that line names are read like those of a line of its own.
  if (/(?:^|[\s;&|(])eval\s/.test(line) && ctx.depth < DEPTH) {
    for (const stage of parsed.stages) {
      const at = stage.findIndex((w) => !ASSIGN.test(w.t));
      if (at < 0 || stage[at]!.t !== "eval") continue;
      const words = stage.slice(at + 1);
      if (words.length === 0 || words.some((w) => w.sub || w.v)) continue; // an expansion is read by the stage rules
      const inner = words.map((w) => w.t).join(" ");
      if (simpleCommand(inner)) {
        readSimple(ctx, inner);
        continue;
      }
      const key = `${ctx.cwd}\0${inner}`;
      const read = (ctx.evalRead ??= new Set());
      if (ctx.inEsc && read.has(key)) continue;
      read.add(key);
      ctx.depth++;
      runBody(ctx, inner);
      ctx.depth--;
    }
  }
}
// `old`: a line the split reads only by taking a backslash is not split, as before (the reading main had of it).
function readParts(ctx: Ctx, body: string, old = false): void {
  if (body.includes(UNRESOLVED)) {
    // The placeholder is a character the body itself holds: a command could not be told from an unresolved one. Read every file.
    ctx.widenInert = true;
    widenAll(ctx);
    return;
  }
  const hds: string[] = [];
  const capped = { hit: false };
  const lines = logicalLines(body, hds, capped);
  if (capped.hit) {
    // Every file is read, so reading the lines adds nothing.
    ctx.widenInert = true;
    widenAll(ctx);
    return;
  }
  // An unquoted heredoc expands its text: a substitution in it runs.
  for (const text of hds) heredocHazard(ctx, text);
  const carry = new Set<string>();
  for (const line of lines) {
    if (ctx.hold) return;
    // A variable set from a substitution on one line stays hot on the lines after it.
    if (lines.length > 1 && SETS_VAR.test(line) && (carry.size > 0 || /[$`]/.test(line))) {
      stageHazard(line, 0, undefined, true, carry).hot.forEach((x) => carry.add(x));
    }
    const whole = subst(ctx, line);
    splitEscaped = false;
    const wholeCmds = whole !== null ? splitCommands(ctx, whole) : null;
    const wholeEscaped = splitEscaped;
    if (wholeCmds && !(old && wholeEscaped)) {
      // Main's reading of a line split only by taking a backslash comes first, from this cwd: its split gave up, so the line went
      // to unreadableUnresolved and was noted raw (`$npm_package_config_x` unsubstituted). Then the new reading.
      if (wholeEscaped) {
        const loose0 = subst(ctx, line, true);
        if (loose0 !== null) unreadableUnresolved(ctx, loose0, line, carry);
        if (!ctx.hold && lines.length > 1) noteUnreadable(ctx, line);
        if (ctx.hold) return;
        // The new reading of that line runs on the records of the backslash reading, as a pure addition to what main read.
        const cwdLine = ctx.cwd;
        try {
          underOwnMarks(ctx, () => runBody(ctx, line, carry), true);
        } finally {
          ctx.cwd = cwdLine;
        }
        continue;
      }
      runBody(ctx, line, carry);
      continue;
    }
    const loose = subst(ctx, line, true);
    splitEscaped = false;
    const split = loose === null ? null : splitCommands(ctx, loose);
    const escaped = splitEscaped;
    const cmds = old && escaped ? null : split;
    // A cd on a line read only by taking a backslash does not carry to the next line: before, that line was never split.
    const cwd0 = ctx.cwd;
    if (cmds && ctx.depth < DEPTH) {
      // Main's reading of the line first (its split gave up on the backslash), before the dispatch can mark ranSh/seen under a cd.
      if (escaped) {
        // As main read it: a body of one line is noted whole by the caller, not here.
        if (lines.length > 1) noteUnreadable(ctx, line);
        if (!ctx.hold) unreadableUnresolved(ctx, loose!, line, carry);
        if (ctx.hold) return;
      }
      const read = () => {
        ctx.depth++;
        for (const cmd of cmds) {
          // An unresolved command word may be any runner: every file is read. An unresolved argument is dispatched as an argument.
          if (headUnresolved(cmd)) {
            // A bare unresolved command word (`$npm_execpath run x`) may run anything: tests and docs are read too. A path word
            // (`./tools/$N.sh`) keeps the directory-scoped read.
            const head = cmd.split(/\s+/).find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) ?? "";
            if (!head.includes("/")) ctx.widenInert = true;
            widenAll(ctx);
          } else dispatch(ctx, cmd);
        }
        ctx.depth--;
        substBodiesHazard(ctx, line, carry);
        evalHazard(ctx, line, carry);
      };
      if (!escaped) read();
      else {
        // The same line read again from the same cwd adds nothing the first read did not (the marks only grow): read it once.
        const key = `${ctx.cwd}\0line\0${line}`;
        const done = (ctx.evalRead ??= new Set());
        if (!done.has(key) && !allInert(cmds)) {
          done.add(key);
          try {
            underOwnMarks(ctx, read, true);
          } finally {
            ctx.cwd = cwd0;
          }
        }
      }
    } else if (loose !== null) unreadableUnresolved(ctx, loose, line, carry);
    if (ctx.hold) return;
    if (lines.length > 1) noteUnreadable(ctx, line, !(cmds && ctx.depth < DEPTH)); // a body of one line is noted whole by the caller
  }
}

// Shell forms that run code the text does not name (see shell-classes.ts): read every file, like an unrecognised runner.
function noteClasses(ctx: Ctx, body: string): void {
  if (flagBody(body).length === 0) return;
  widenAll(ctx);
}

function runBody(ctx: Ctx, body: string, carry?: HotLookup): void {
  if (ctx.hold) return;
  // The backslash reading reads a body from a cwd once: the bodies of nested sh -c, bash -c and the like are not read again by it.
  if (ctx.inEsc) {
    const key = `${ctx.cwd}\0body\0${body}`;
    const read = (ctx.evalRead ??= new Set());
    if (read.has(key)) return;
    read.add(key);
  }
  noteClasses(ctx, body);
  noteFunctions(body);
  if (ctx.depth >= DEPTH) {
    ctx.widenInert = true;
    widenAll(ctx);
    fail(ctx, "unresolved: script depth");
    return;
  }
  if (body.includes("*") && ctx.fileCount > STAR_KEY_MAX) {
    fail(ctx, `key count ${ctx.fileCount} > ${STAR_KEY_MAX}`);
    return;
  }
  // ANSI-C quoting hides quotes from the command splitter as well: read every file.
  if (body.includes("$'")) {
    ctx.widenInert = true;
    widenAll(ctx);
  }
  const sub = subst(ctx, body);
  if (sub === null || ctx.hold) {
    if (sub === null && !ctx.hold) readParts(ctx, body);
    if (sub === null && !ctx.hold) noteUnparsedMake(ctx, body); // `echo $(make -C sub)`, `${MAKE:-make} -C sub`
    // An expansion that cannot be resolved may name another directory: widen when the body moves the run.
    if (sub === null && noteBody(ctx, body)) widenAll(ctx);
    // The commands of the line that hold no expansion are still read, as an unsplit line is (a pipe, a redirect): `echo $X | cat && node .`.
    // They take no file into the reach (a retarget the other reads compare would be hidden): runLooseJobs records them apart, by bytes (`wsFiles`) and by the entry it runs (`looseReach`).
    if (sub === null && !ctx.hold && ctx.freshStage) {
      // A substitution runs its text as a line of its own (`x=$(cat $K | node .)`): each text is replayed, nested ones too.
      const texts = [body];
      for (let n = 0; n < texts.length && n < 64; n++) {
        const inner: string[] = [];
        const loose = subst(ctx, texts[n]!, true, inner);
        texts.push(...inner);
        if (loose === null) continue;
        const key = `${ctx.cwd}\0${ctx.ignoreHooks ? "i" : "n"}${ctx.noEnvIgnore ? "w" : "e"}\0${loose}`;
        addLooseJob(ctx, key, { text: loose, cwd: ctx.cwd, ignoreHooks: ctx.ignoreHooks, noEnvIgnore: ctx.noEnvIgnore });
        if (ctx.hold) return;
      }
      // Texts past the cap are not replayed: hold, not a silent drop.
      if (texts.length > 64) fail(ctx, `stage count: ${texts.length} substitution texts > 64`);
    }
    return;
  }
  splitEscaped = false;
  const cmds = splitCommands(ctx, sub);
  const escaped = splitEscaped;
  if (!cmds) {
    readParts(ctx, body);
    noteUnreadable(ctx, sub, true);
    return;
  }
  if (ctx.hold) return;
  // A body the split read only by taking a backslash is first read whole as main read it when the split gave up on it
  // (readParts line by line from this cwd, comments dropped, no line split on a backslash, then noteUnreadable on the body),
  // before evalHazard or the dispatch can mark ranSh/seen under another cwd. The cwd it leaves is the one the body leaves.
  const cwd0 = ctx.cwd;
  let cwd1 = cwd0;
  if (escaped) {
    readParts(ctx, body, true);
    if (!ctx.hold) noteUnreadable(ctx, sub, true);
    if (ctx.hold) return;
    cwd1 = ctx.cwd;
    ctx.cwd = cwd0;
  }
  const read = () => {
    evalHazard(ctx, body, carry);
    ctx.depth++;
    for (const cmd of cmds) dispatch(ctx, cmd);
    ctx.depth--;
  };
  if (!escaped) read();
  else {
    // The same body read again from the same cwd adds nothing the first read did not (the marks only grow) and leaves the same cwd.
    const key = `${cwd0}\0${body}`;
    const prior = (ctx.escRun ??= new Map()).get(key);
    if (prior !== undefined || allInert(cmds)) ctx.cwd = cwd1;
    else {
      try {
        underOwnMarks(ctx, read, true);
      } finally {
        ctx.cwd = cwd1;
      }
      ctx.escRun.set(key, cwd1);
    }
  }
}

function distinctScripts(ctx: Ctx): number {
  const sets = scriptSets(ctx);
  let n = sets[0]!.size;
  for (let k = 1; k < sets.length; k++) for (const name of sets[k]!) if (!sets.slice(0, k).some((x) => x.has(name))) n++;
  return n;
}

// A script body is read from the manifest as written, whatever text led to it: the legacy-form mark of the text that named it does not reach its lines.
function runScript(ctx: Ctx, name: string, optional: boolean): void {
  const saved = ctx.legacyText;
  const savedPlain = ctx.plainCmd;
  const savedOrigin = ctx.legacyOrigin;
  ctx.legacyText = 0;
  ctx.plainCmd = undefined;
  ctx.legacyOrigin = undefined;
  try {
    runScriptText(ctx, name, optional);
  } finally {
    ctx.legacyText = saved;
    ctx.plainCmd = savedPlain;
    ctx.legacyOrigin = savedOrigin;
  }
}
function runScriptText(ctx: Ctx, name: string, optional: boolean): void {
  if (ctx.hold) return;
  if (ctx.seen.has(name) || (ctx.ignoreHooks && ctx.seenNoHooks.has(name))) return;
  const raw = ctx.raw[name];
  if (typeof raw !== "string") {
    // A script named by an unresolved expansion (`npm run "$(cat name.txt)"`) may be any script of the package.
    if (name.includes(UNRESOLVED)) {
      ctx.widenInert = true;
      widenAll(ctx);
    }
    if (!optional) fail(ctx, "unresolved: script");
    return;
  }
  // The cap counts distinct scripts: a script read again with its hooks on is no new script.
  const again = scriptSets(ctx).some((x) => x.has(name));
  if ((!again && distinctScripts(ctx) >= DEPTH) || ctx.depth >= DEPTH) {
    ctx.widenInert = true;
    widenAll(ctx);
    fail(ctx, "unresolved: script depth");
    return;
  }
  (ctx.ignoreHooks ? ctx.seenNoHooks : ctx.seen).add(name);
  if (ctx.scriptLog && !Object.hasOwn(ctx.scripts, name)) ctx.scriptLog.add(name);
  ctx.scripts[name] = raw;
  if (raw.length === 0) return;
  ctx.depth++;
  // Each script starts at the package root, whatever an earlier script changed into.
  const savedCwd = ctx.cwd;
  ctx.cwd = "";
  if (!ctx.ignoreHooks) runScript(ctx, `pre${name}`, true);
  ctx.cwd = "";
  runBody(ctx, raw);
  ctx.cwd = "";
  if (!ctx.ignoreHooks) runScript(ctx, `post${name}`, true);
  ctx.cwd = savedCwd;
  ctx.depth--;
}

function readWord(ctx: Ctx, argv: string[], i: number): { i: number; word?: string } | null {
  while (i < argv.length) {
    const a = argv[i]!;
    if (a === "--") {
      fail(ctx, "unresolved: flag");
      return null;
    }
    if (!a.startsWith("-")) return { i, word: a };
    const eq = a.indexOf("=");
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (BOOL_FLAGS.has(name)) {
      i++;
      continue;
    }
    if (VALUE_FLAGS.has(name)) {
      if (eq > 0) {
        i++;
        continue;
      }
      if (i + 1 >= argv.length) {
        fail(ctx, "unresolved: flag");
        return null;
      }
      i += 2;
      continue;
    }
    fail(ctx, "unresolved: flag");
    return null;
  }
  return { i, word: undefined };
}

function restart(ctx: Ctx): void {
  if (typeof ctx.raw.restart === "string") {
    runScript(ctx, "restart", false);
    return;
  }
  const stop = typeof ctx.raw.stop === "string";
  const start = typeof ctx.raw.start === "string";
  if (!stop && !start) {
    fail(ctx, "unresolved: script");
    return;
  }
  if (stop) runScript(ctx, "stop", false);
  if (start) runScript(ctx, "start", false);
}

// The program a package runner runs: the first word that is not one of the runner's own options. Options that take the next word
// as a value (`--registry URL`, `--cache DIR`, `--cwd .`, `-p pkg`) are skipped with it. A package manager that runs another
// program (`corepack npm exec -- node`, `corepack npx node`) is followed to that program.
const RUNNER_VALUE_FLAGS = /^--(?:registry|cache|userconfig|globalconfig|loglevel|cwd|prefix|workspace|shell|node-arg|node-options|config|tag|scope)$/;
// Options npx (npm's config) and bunx parse as taking the next word as a value. An option outside this list (npx --cwd, --config,
// not npm's) is not skipped with a value; the word after it keeps the reading it always had.
const NPX_VALUE_FLAGS = new RegExp(`^--(?:${NPX_VALUE_NAMES.join("|")})$`);
const BUNX_VALUE_FLAGS = /^--(?:cwd|node-arg)$/;
function runnerExecutable(argv: string[], i: number, depth = 0): string {
  for (let j = i; j < argv.length; j++) {
    const a = argv[j]!;
    let exe: string | undefined;
    if (a === "--") exe = runnerName(argv[j + 1] ?? "");
    else if (!a.startsWith("-")) exe = runnerName(a);
    if (exe !== undefined) {
      const at = a === "--" ? j + 1 : j;
      // Past the depth limit the program is not known: it may be node.
      if (/^(?:npx|bunx|pnpx)$/.test(exe)) return depth < 4 ? runnerExecutable(argv, at + 1, depth + 1) : "node";
      if (/^(?:npm|pnpm|yarn|bun)$/.test(exe)) {
        const sub = argv.findIndex((w, q) => q > at && /^(?:exec|x|dlx)$/.test(w));
        if (sub > 0) return depth < 4 ? runnerExecutable(argv, sub + 1, depth + 1) : "node";
      }
      return exe;
    }
    const ef = execFlag(a);
    if (ef?.kind === "call") return "";
    if (ef?.kind === "package" && ef.value === undefined) j++;
    else if (RUNNER_VALUE_FLAGS.test(a)) j++;
  }
  return "";
}

// Node's own options that never take a value (from `node --help`), and the V8 flags that are plain switches. Any other option may
// take the next word (`--title t`, `--localstorage-file f`, `-C dev`), so that word is not counted as the script: a `.` after it
// still names the package root. The options node documents as taking a value are listed too: their value is never the root.
const NODE_BOOL_NAMES = new Set(["--abort-on-uncaught-exception", "--allow-addons", "--allow-child-process", "--allow-ffi", "--allow-fs-vfs", "--allow-inspector", "--allow-net", "--allow-openssl-store", "--allow-wasi", "--allow-worker", "--bench", "--build-snapshot", "--check", "--completion-bash", "--cpu-prof", "--deprecation", "--disable-sigusr1", "--disable-wasm-trap-handler", "--disallow-code-generation-from-strings", "--enable-etw-stack-walking", "--enable-fips", "--enable-fips-indicator-events", "--enable-network-family-autoselection", "--enable-source-maps", "--entry-url", "--experimental-addon-modules", "--experimental-async-context-frame", "--experimental-bench", "--experimental-detect-module", "--experimental-eventsource", "--experimental-fetch", "--experimental-global-customevent", "--experimental-global-navigator", "--experimental-global-webcrypto", "--experimental-import-meta-resolve", "--experimental-import-text", "--experimental-inspector-network-resource", "--experimental-json-modules", "--experimental-network-inspection", "--experimental-permission", "--experimental-print-required-tla", "--experimental-repl-await", "--experimental-require-module", "--experimental-shadow-realm", "--experimental-sqlite", "--experimental-storage-inspection", "--experimental-stream-iter", "--experimental-strip-types", "--experimental-test-coverage", "--experimental-test-module-mocks", "--experimental-transform-types", "--experimental-vfs", "--experimental-vm-modules", "--experimental-wasm-modules", "--experimental-web-worker", "--experimental-websocket", "--experimental-webstorage", "--experimental-worker", "--experimental-worker-inspection", "--expose-gc", "--force-context-aware", "--force-fips", "--force-node-api-uncaught-exceptions-policy", "--frozen-intrinsics", "--heap-prof", "--help", "--insecure-http-parser", "--inspect", "--inspect-brk", "--inspect-wait", "--interactive", "--interpreted-frames-native-stack", "--jitless", "--no-addons", "--no-async-context-frame", "--no-deprecation", "--no-experimental-detect-module", "--no-experimental-ffi", "--no-experimental-global-navigator", "--no-experimental-repl-await", "--no-experimental-require-module", "--no-experimental-sqlite", "--no-experimental-websocket", "--no-experimental-webstorage", "--no-extra-info-on-fatal-exception", "--no-force-async-hooks-checks", "--no-global-search-paths", "--no-network-family-autoselection", "--no-require-module", "--no-strip-types", "--no-warnings", "--no-worker-snapshot", "--node-memory-debug", "--openssl-legacy-provider", "--openssl-shared-config", "--pending-deprecation", "--permission", "--permission-audit", "--preserve-symlinks", "--preserve-symlinks-main", "--prof", "--prof-process", "--report-compact", "--report-exclude-env", "--report-exclude-network", "--report-on-fatalerror", "--report-on-process-timeout", "--report-on-signal", "--report-uncaught-exception", "--test", "--test-coverage-include-all", "--test-force-exit", "--test-only", "--test-randomize", "--test-update-snapshots", "--throw-deprecation", "--tls-max-v1.2", "--tls-max-v1.3", "--tls-min-v1.0", "--tls-min-v1.1", "--tls-min-v1.2", "--tls-min-v1.3", "--trace-deprecation", "--trace-env", "--trace-env-js-stack", "--trace-env-native-stack", "--trace-exit", "--trace-promises", "--trace-sigint", "--trace-sync-io", "--trace-tls", "--trace-uncaught", "--trace-warnings", "--track-heap-objects", "--use-bundled-ca", "--use-env-proxy", "--use-openssl-ca", "--use-system-ca", "--v8-options", "--version", "--warnings", "--watch", "--watch-preserve-output", "--webstorage", "--zero-fill-buffers", "-c", "-h", "-i", "-v"]);
const NODE_VALUE_NAMES = new Set(["--allow-fs-read", "--allow-fs-write", "--bench-isolation", "--bench-name-pattern", "--bench-reporter", "--bench-reporter-destination", "--bench-samples", "--bench-warmup", "--build-sea", "--build-snapshot-config", "--conditions", "--config-file", "--cpu-prof-dir", "--cpu-prof-interval", "--cpu-prof-name", "--debug-port", "--diagnostic-dir", "--disable-proto", "--disable-warning", "--dns-result-order", "--env-file", "--env-file-if-exists", "--eval", "--experimental-config-file", "--experimental-default-config-file", "--experimental-loader", "--experimental-package-map", "--experimental-sea-config", "--experimental-test-isolation", "--experimental-test-tag-filter", "--heap-prof-dir", "--heap-prof-interval", "--heap-prof-name", "--heapsnapshot-near-heap-limit", "--heapsnapshot-signal", "--icu-data-dir", "--import", "--input-type", "--inspect-port", "--inspect-publish-uid", "--loader", "--localstorage-file", "--max-http-header-size", "--max-old-space-size-percentage", "--network-family-autoselection-attempt-timeout", "--openssl-config", "--process-timeout", "--redirect-warnings", "--report-dir", "--report-directory", "--report-filename", "--report-signal", "--require", "--run", "--secure-heap", "--secure-heap-min", "--snapshot-blob", "--test-concurrency", "--test-coverage-branches", "--test-coverage-exclude", "--test-coverage-functions", "--test-coverage-include", "--test-coverage-lines", "--test-global-setup", "--test-isolation", "--test-name-pattern", "--test-random-seed", "--test-reporter", "--test-reporter-destination", "--test-rerun-failures", "--test-shard", "--test-skip-pattern", "--test-timeout", "--title", "--tls-cipher-list", "--tls-keylog", "--trace-event-categories", "--trace-event-file-pattern", "--trace-require-module", "--unhandled-rejections", "--use-largepages", "--v8-pool-size", "--vfs-load", "--watch-kill-signal", "--watch-path", "-C", "-e", "-r"]);
const NODE_BOOL_RE =
  /^--(?:no-[a-z0-9-]+|harmony[a-z-]*|expose-[a-z-]+|abort-on-[a-z-]+|disable-(?!warning|proto)[a-z-]+|trace-(?!event-|require-module)[a-z-]+|allow-natives-syntax|use-strict|max-lazy|veri[f]y-base-objects|track-heap-objects|zero-fill-buffers|perf-[a-z-]+)$/;

// Node options whose value is a test or benchmark name pattern, never a path.
const NODE_PATTERN_NAMES = new Set(["--test-name-pattern", "--test-skip-pattern", "--bench-name-pattern"]);

function dispatchNode(ctx: Ctx, argv: string[], i: number): void {
  // The first operand that names a file of the package is the script, and the words after it are its own arguments: a `.`
  // before that (after an option and its value, `--title t .`) is the directory node runs.
  const allow = ctx.rootRuns;
  let scriptSeen = false;
  let optValue = false; // the next word is possibly an option's value: not the script
  let knownValue = false; // ... and a documented value: not the root either
  let patternValue = false; // the next word is a name pattern: no file, no directory, not the script
  while (i < argv.length) {
    ctx.rootRuns = false;
    if (ctx.hold) return;
    const a = argv[i]!;
    if (patternValue) {
      patternValue = false;
      i++;
      continue;
    }
    if (a === "--") {
      // What follows is the script and its arguments.
      for (let q = i + 1; q < argv.length; q++) {
        ctx.rootRuns = allow && !scriptSeen && q === i + 1;
        noteHookArgCwd(ctx, argv[q]!);
      }
      return;
    }
    if (a.startsWith("-")) {
      optValue = false;
      knownValue = false;
      const eq = a.indexOf("=");
      const name = eq > 0 ? a.slice(0, eq) : a;
      const inline = eq > 0 ? a.slice(eq + 1) : undefined;
      const take = (): string | undefined => {
        if (inline !== undefined) return inline;
        const next = argv[i + 1];
        if (next === undefined) {
          fail(ctx, "unresolved: flag");
          return undefined;
        }
        i++;
        return next;
      };
      if (name === "--test") {
        // The test runner globs test files under any test directory: every file is read, inert paths included.
        ctx.widenInert = true;
        widenAll(ctx);
        i++;
        continue;
      }
      if (name === "--run") {
        const script = take();
        if (!script) return;
        runScript(ctx, script, false);
        i++;
        continue;
      }
      if (name === "-e" || name === "--eval" || name === "-p" || name === "--print" || name === "-pe" || name === "-ep") {
        const code = take();
        if (code === undefined) return;
        evalCode(ctx, code);
        scriptSeen = true; // the words after the code are its arguments
        i++;
        continue;
      }
      if (name === "-r" || name === "--require" || name === "--import" || name === "--loader" || name === "--experimental-loader") {
        const spec = take();
        if (!spec) return;
        if (spec.startsWith("#")) fail(ctx, "unresolved: imports"); // a preload named by an imports map entry
        ctx.rootRuns = allow; // a preload names a module, so a directory runs its main
        noteHookArgCwd(ctx, spec);
        i++;
        continue;
      }
      // A node option this does not know (--no-warnings, --max-old-space-size=4096, --title foo, -C dev) may take
      // the next word as its value or load a file: widen, and keep reading the words that follow as files.
      widenAll(ctx);
      if (NODE_PATTERN_NAMES.has(name) && !scriptSeen) patternValue = inline === undefined;
      else if (inline) noteHookArgCwd(ctx, inline);
      else if (!NODE_BOOL_NAMES.has(name) && !NODE_BOOL_RE.test(name)) {
        optValue = true;
        knownValue = NODE_VALUE_NAMES.has(name);
      }
      i++;
      continue;
    }
    // A file named by an expansion the scan could not resolve (`node $(cat name.txt)`) may be any file of the package.
    // A path word (`node tools/$N.js`) keeps the directory-scoped read.
    if (a.includes(UNRESOLVED) && !a.includes("/")) {
      ctx.widenInert = true;
      widenAll(ctx);
    }
    ctx.rootRuns = allow && !scriptSeen && !knownValue;
    noteHookArgCwd(ctx, a);
    // The value of a value-taking option (`--title lib/ok.js`, `--env-file .env`) is not the script. A file, a dotfile or a
    // directory with an index or manifest that is not the root is the script; `.`, `./` and `lib/..` name the root.
    if (!scriptSeen && !optValue) {
      const n = normalize(a).replace(/\/+$/, "");
      scriptSeen =
        Boolean(n) && !badPath(n) && (nodeFile(ctx, n) !== undefined || nodeFile(ctx, `${n}/index`) !== undefined || ctx.logical.has(`${n}/package.json`));
    }
    optValue = false;
    knownValue = false;
    i++;
  }
}

// The body it ran, when it read a -c.
// Every lane holds: the line may run a file of the package (a script file reads anything), so a widen with the inert files and the package's own main are read.
function holdAll(ctx: Ctx): void {
  ctx.widenInert = true;
  if (ctx.depth < DEPTH) {
    ctx.depth++;
    runBody(ctx, "node .");
    ctx.depth--;
  }
  widenAll(ctx);
}

// A shell word at or after `from` followed by a flag group whose option names are read differently from the old count (or a ksh `-o` followed by a word that starts with a dash).
function renamedShellOperand(argv: string[], from: number): boolean {
  // A shell name read again later scans a smaller range than its first word did, so each name is scanned once (a long chain of shell words stays linear).
  const scanned = new Set<string>();
  for (let m = from; m < argv.length; m++) {
    const shell = foldedBin(argv[m]!);
    if (!SHELL_RE.test(shell) || scanned.has(shell)) continue;
    scanned.add(shell);
    // Every later word: the value of an option group (`-o pipefail`) is not a flag, and a renamed group may follow it.
    for (let q = m + 1; q < argv.length; q++) {
      const t = argv[q]!;
      if (!/^[-+][A-Za-z]+$/.test(t)) continue;
      const g = optNameGroup(shell, t);
      if (!g) continue;
      if (g.flags !== t || g.values !== (t.match(/[oO]/g) ?? []).length) return true;
      if (isShellRunnerKsh(shell) && g.values > 0 && /^[-+]/.test(argv[q + 1] ?? "")) return true;
    }
  }
  return false;
}

function dispatchSh(ctx: Ctx, argv: string[], i: number): string | undefined {
  // The shell word is the one before the options: zsh reads the letters after an o as an option's name, so its flag groups end there (`zsh -ocbases s.sh` runs s.sh).
  const shell = foldedBin(argv[i - 1] ?? "");
  const flagsOf = (w: string): string => optNameGroup(shell, w)?.flags ?? w;
  const valuesOf = (w: string): number => optNameGroup(shell, w)?.values ?? (w.match(/[oO]/g) ?? []).length;
  // Options come first. Any option this does not know widens (it may take a value or load a
  // file); the first operand is the script, and arguments after it are the script's own.
  let j = i;
  let sFlag = false;
  // A group whose option names are read differently from the old count (`zsh -ocbases s.sh`): a script this line runs as a file keeps every lane held.
  let renamed = false;
  // ksh may read a word after -o as the name or as the next group: the words after it are read both ways, so every lane holds whatever they turn out to be.
  let ambiguous = false;
  for (; j < argv.length; j++) {
    const t = argv[j]!;
    if (t === "--" || t === "-") {
      // A lone `-` ends the options as `--` does; main read it as an unknown option and widened, so a script file after it holds every lane.
      if (t === "-") renamed = true;
      // A file after the end of the options that is named like an option (`ksh -- -oc 'node .'` runs the file -oc).
      if (/^[-+]/.test(argv[j + 1] ?? "")) renamed = true;
      j++;
      break;
    }
    if (!t.startsWith("-") && !t.startsWith("+")) break;
    if (ambiguous) holdAll(ctx);
    if (shellCodeFlag(shell, t)) {
      // The command string is a body: the options after -c that take a name come first, then the string.
      let n = j + 1 + valuesOf(t);
      while (n < argv.length) {
        const o = argv[n]!;
        // `--` and a lone `-` end the options: the string is the word after them (`sh -c - 'body'`).
        if (o === "--" || o === "-") {
          n++;
          break;
        }
        if (/^[-+][A-Za-z]+$/.test(o)) n += 1 + valuesOf(o);
        else if (o === "--rcfile" || o === "--init-file") n += 2;
        else if (/^--[A-Za-z-]+(?:=.*)?$/.test(o)) n++;
        else break;
      }
      const body = argv[n];
      if (body === undefined || ctx.depth >= DEPTH) {
        ctx.widenInert = true;
        widenAll(ctx);
        fail(ctx, "unresolved: shell");
        return;
      }
      ctx.depth++;
      runBody(ctx, body);
      ctx.depth--;
      // The words after the string are $0, $1, ...: they may name files the string runs (`sh -c 'node "$1"' _ x.js`).
      // $0 is the name the shell is given, not an argument: it is read only when the string can expand it (`$0`, `${0}`, a slice or an
      // indirect expansion) or evaluates text.
      const readsZero = READS_ZERO.test(body);
      for (let q = n + 1; q < argv.length; q++) if (q > n + 1 || readsZero) noteHookArgCwd(ctx, argv[q]!);
      return body;
    }
    if (/^[-+][A-Za-z]*s[A-Za-z]*$/.test(flagsOf(t)) && t.startsWith("-")) sFlag = true;
    const og = /^[-+][A-Za-z]+$/.test(t) ? optNameGroup(shell, t) : undefined;
    if (og && (og.flags !== t || og.values !== (t.match(/[oO]/g) ?? []).length)) renamed = true;
    if (/^[-+][A-Za-z]+$/.test(t)) {
      // -o / +o / -O take an option name. ksh does not take a word that starts with a dash as the name (`ksh -o -xoc s.sh` reads -xoc as a group and runs s.sh):
      // such a line is read both ways, and holds every lane if it runs a script file.
      if (isShellRunnerKsh(shell)) for (let v = 1; v <= valuesOf(t); v++) if (/^[-+]/.test(argv[j + v] ?? "")) renamed = ambiguous = true;
      j += valuesOf(t);
    } else if (t === "--rcfile" || t === "--init-file") {
      if (argv[j + 1]) noteHookArgCwd(ctx, argv[j + 1]!);
      j++;
    } else if (/^--(?:rcfile|init-file)=/.test(t)) noteHookArgCwd(ctx, t.slice(t.indexOf("=") + 1));
    else if (!/^--(?:norc|noprofile|posix|login|restricted|verbose|noediting|debugger|version|help)$/.test(t)) widenAll(ctx);
  }
  // With -s the script comes from stdin and every operand is a positional parameter.
  if (sFlag) {
    if (ambiguous) holdAll(ctx);
    for (let q = j; q < argv.length; q++) noteHookArgCwd(ctx, argv[q]!);
    fail(ctx, "unresolved: shell");
    return;
  }
  const token = argv[j];
  // The script's own arguments may name files it runs (`node "$1"`): they are read too.
  for (let q = j + 1; q < argv.length; q++) noteHookArgCwd(ctx, argv[q]!);
  if (token === undefined) {
    // No script: the shell reads stdin (a ksh `-o --` followed by a lone `-` runs the file named `-`: both readings hold).
    if (ambiguous) holdAll(ctx);
    fail(ctx, "unresolved: shell");
    return;
  }
  noteHookArgCwd(ctx, token);
  if (ctx.hold) return;
  // The script resolves from the directory an earlier cd moved to first.
  const rel = ctx.cwd && !token.startsWith("/") ? joinDir(ctx.cwd, token) : undefined;
  const key = (rel !== undefined ? findKey(ctx, normalize(rel)) : undefined) ?? findKey(ctx, normalize(token));
  if (!key) {
    // A script this package does not hold: what it runs is not known. ksh93 (and mksh and yash, not known to differ) runs a word that names no file as a command line.
    if (isShellRunnerKsh(shell) && !/^[\w.\/@+-]+$/.test(token) && ctx.depth < DEPTH) {
      ctx.depth++;
      runBody(ctx, token);
      ctx.depth--;
    }
    // ksh93's command-line word (`ksh -oc 'echo hi'`) is a code word, read as before.
    // ksh93 reads a word as a command line only when it is no file: a first word that is not a path, then a space and more (`ksh -oc 'node .'`). A path, a word with a
    // trailing space or an unknown shape is a file name the package may hold.
    if (renamed && !(isShellRunnerKsh(shell) && /^[^\/~.\s][^\/~\s]*\s+\S/.test(token))) holdAll(ctx);
    else widenAll(ctx);
    fail(ctx, "unresolved: shell");
    return;
  }
  if (renamed) holdAll(ctx);
  if (ctx.ranSh.has(key)) return;
  if (capCount(ctx, "ranSh") >= DEPTH && !readInEither(ctx, "ranSh", key)) {
    fail(ctx, "unresolved: script depth");
    return;
  }
  ctx.ranSh.add(key);
  runBody(ctx, dec.decode(ctx.bytes.get(key)));
}

// npm-run-all's own switches (from its --help): a mode or output flag before a name takes no value.
const RUNS_BOOL_FLAGS = new Set(["-p", "--parallel", "-s", "--sequential", "--serial", "-c", "--continue-on-error", "-l", "--print-label", "-n", "--print-name", "-r", "--race", "--aggregate-output", "--silent", "--color", "--no-color"]);
// --npm-path and --max-parallel take the next word as their value; --npm-path is skipped in dispatchRuns (and the file it names is read in noteNpmPaths).
const RUNS_VALUE_FLAGS = new Set(["--max-parallel"]);

// The index of run-s, run-p or npm-run-all when it is the program a package runner runs: `npx --yes run-s`, `bunx run-s`,
// `pnpm dlx run-s`, `pnpm exec run-s`, `yarn run-s`, `npx pnpm exec run-s`. -1 for anything else, and for a yarn, pnpm or bun
// run moved to another directory by a flag (that run is widened, its scripts are not this package's). `yarn run-s`, `pnpm run-s` and
// `bun run-s` run the package's own script when one has that name (has), so that is not the binary.
function runsProgramAt(argv: string[], i: number, bin: string, has: (name: string) => boolean, want: RegExp = RUN_ALL): number {
  const pm = (b: string) => /^(?:yarn|yarnpkg|pnpm|bun)$/.test(b);
  const moved = (b: string, from: number): boolean => {
    if (!pm(b)) return false;
    const end = argv.indexOf("--", from);
    const widen = WORKSPACE_WIDEN[b === "yarnpkg" ? "yarn" : (b as "yarn" | "pnpm" | "bun")];
    return argv.slice(from, end < 0 ? argv.length : end).some((a) => widen.test(a));
  };
  if (moved(bin, i)) return -1;
  // Only a bare name or a node_modules/.bin path is the package binary; ./tools/run-s is a local file of that name.
  const binary = (w: string) => !w.includes("/") || /(?:^|\/)node_modules\/\.bin\/[^/]+$/.test(w);
  let k = i;
  let runner = bin;
  let viaExec = false;
  for (let d = 0; d < 4; d++) {
    while (k < argv.length && argv[k]!.startsWith("-") && argv[k] !== "--") {
      const ef = execFlag(argv[k]!);
      if (ef?.kind === "call") return -1;
      // npx --workspace sub and -w sub run in another package; --prefix and -C point npm at another package's
      // configuration and keep the working directory. Either way the follow stops here.
      if (!pm(runner) && (NPM_WORKSPACE_WIDEN.test(argv[k]!) || /^--(?:dir|cwd)(?:=|$)/.test(argv[k]!))) return -1;
      if ((ef?.kind === "package" && ef.value === undefined) || RUNNER_VALUE_FLAGS.test(argv[k]!)) k++;
      k++;
    }
    if (argv[k] === "--") k++;
    const w = argv[k];
    if (w === undefined) return -1;
    const exe = runnerName(w);
    // yarn, pnpm and bun run the package's own script of that name first: `pnpm bun run-s` with a script named bun runs it.
    if (pm(runner) && !viaExec && has(w)) return -1;
    if (!binary(w)) return -1;
    if (want.test(exe)) return k;
    // `pnpm dlx`, `pnpm exec`, `yarn exec`, `bun x` and a nested npx run the word after them.
    if (pm(runner) && /^(?:exec|x|dlx)$/.test(w)) viaExec = true;
    else if (PKG_RUNNERS.test(exe)) {
      runner = exe;
      viaExec = false;
      if (moved(exe, k + 1)) return -1; // `npx yarn --cwd sub run-s` runs another package's scripts
    } else return -1;
    k++;
  }
  return -1;
}

// The index of the file word when node runs run-s, run-p or npm-run-all itself (`node node_modules/npm-run-all/bin/run-s/index.js evil`,
// `node ./node_modules/.bin/run-s evil`), or -1. Only the package's own files count; the names follow the word.
function nodeRunsAt(argv: string[], i: number): number {
  let k = i;
  // A flag that takes its value as the next word (`-r dotenv/config`, `--import tsx`, `--loader x`) is skipped with it.
  while (k < argv.length && argv[k]!.startsWith("-") && argv[k] !== "--") {
    // node -e, -p, --check and `-` run code from the command line, check a file or read stdin: the words after them are arguments, and node runs no file.
    const w = argv[k]!;
    const flag = w.includes("=") ? w.slice(0, w.indexOf("=")) : w;
    if (w === "-" || flag === "--eval" || flag === "--print" || flag === "--check" || (/^-[A-Za-z]+$/.test(flag) && /[epc]/.test(flag))) return -1;
    k += NODE_VALUE_NAMES.has(w) || NODE_VALUE_FLAGS.has(w) ? 2 : 1;
  }
  if (argv[k] === "--") k++;
  // The file node is given may be the package's directory (`.../bin/run-s`, `.../bin/run-s/`), its index with or without the extension, and
  // may carry `.` and `..` words; the package is npm-run-all or its fork npm-run-all2.
  const parts: string[] = [];
  for (const seg of (argv[k] ?? "").replace(/\\/g, "/").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === ".." && parts.length && parts[parts.length - 1] !== "..") parts.pop();
    else parts.push(seg);
  }
  const m = /(?:^|\/)node_modules\/(?:\.bin\/(?:run-s|run-p|npm-run-all)|npm-run-all2?\/bin\/(?:run-s|run-p|npm-run-all)(?:\/index(?:\.js)?)?)$/i.exec(parts.join("/"));
  return m ? k : -1;
}

// The number of words a directory flag of yarn, pnpm or bun at argv[j] takes when its directory is this package (`--cwd .`,
// `--cwd=./`, `-C .`, `--dir .`) and the run has not moved: 0 when it names any other directory or a flag that does not name one.
function selfDirFlag(ctx: Ctx, bin: "yarn" | "pnpm" | "bun", argv: string[], j: number): number {
  if (ctx.cwd !== "") return 0;
  const a = argv[j]!;
  const names = bin === "pnpm" ? ["-C", "--dir"] : ["--cwd"];
  for (const name of names) {
    let value: string | undefined;
    let n = 1;
    if (a === name) {
      value = argv[j + 1];
      n = 2;
    } else if (a.startsWith(name + "=")) value = a.slice(name.length + 1);
    else if (name === "-C" && a.startsWith("-C") && a.length > 2) value = a.slice(2);
    else continue;
    if (value === undefined || value === "" || value === "--" || value.includes(UNRESOLVED)) return 0;
    return joinDir("", value) === "" ? n : 0;
  }
  return 0;
}

// npm-run-all sets the npm path from the word --npm-path and the word after it, whatever that word is (`--` and a dash-prefixed word too),
// and runs that file as npm. --npm-path=x is only a config value there; it is read too. The file only has to count as a read file, so a
// text change to it is a change the release shows. Nothing is scanned: no scanned mark, no literals, no budget and no hold from a scan,
// so every later command sees the state it had before (a cd already reads the folder it moves to). The files go to a record of their
// own (ctx.npmFiles, carried as `npmFiles`): the prepass holds a change of their bytes, and never folds them into a reach comparison,
// so they neither mask a retarget of main nor make one (every other record kind is read by some other path). A value that leaves the
// package, is unresolved or is a glob names every file once, however many flags and commands there are, and takes no widenDone key.
function noteNpmPaths(ctx: Ctx, argv: string[], i: number): void {
  const values: string[] = [];
  for (let j = i; j < argv.length; j++) {
    const w = argv[j]!;
    if (w === "--") break;
    if (w === "--npm-path") {
      if (argv[j + 1] !== undefined) values.push(argv[++j]!);
    } else if (w.startsWith("--npm-path=")) values.push(w.slice("--npm-path=".length));
  }
  // A gyp command as the caller keeps its own file set (gypFiles) that the scope does not take back: base reads nothing there, so nothing is read.
  if (values.length === 0 || ctx.fromGyp) return;
  const rec = (ctx.npmFiles ??= new Set<string>());
  // Every file but the root manifest (read on its own path), inert folders included; a nested manifest is a file like any other.
  const widen = () => {
    if (ctx.npmWidened) return;
    ctx.npmWidened = true;
    for (const [logical, key] of ctx.logical) if (!isManifest(logical) || logical.includes("/")) rec.add(key);
  };
  for (const value of values) {
    if (!value || value.includes(UNRESOLVED) || /[*?[$~\\]/.test(value) || value.startsWith("/") || /^[A-Za-z]:/.test(value)) {
      widen();
      continue;
    }
    const logical = normalize(value);
    const rel = logical ? joinDir("", logical) : undefined;
    if (rel === undefined || rel === "") {
      widen();
      continue;
    }
    // The root manifest is read on its own path: naming it must not make every version bump hold.
    if (isManifest(rel) && !rel.includes("/")) continue;
    // A case-insensitive file system names the same file in any case: every name of the package that folds to the value is read.
    for (const k of foldedKeys(ctx, rel)) rec.add(ctx.logical.get(k)!);
  }
}

// npm-run-all has no -q and no --quiet: it rejects the line before any task starts, so no name on it runs. The words that are the value
// of another option (--npm-path -q, --name:key -q) are not options.
export function runsRejected(argv: string[], i: number): boolean {
  for (let j = i; j < argv.length; j++) {
    const w = argv[j]!;
    if (w === "--") return false;
    if (w === "-q" || w === "--quiet") return true;
    const ow = /^--([^:]+?):([^=]+?)(?:=(.+))?$/.exec(w);
    if (w === "--npm-path" || VALUE_FLAGS.has(w) || RUNS_VALUE_FLAGS.has(w) || (ow && ow[3] === undefined)) j++;
  }
  return false;
}

function dispatchRuns(ctx: Ctx, argv: string[], i: number): void {
  if (runsRejected(argv, i)) return;
  noteNpmPaths(ctx, argv, i);
  for (let j = i; j < argv.length; j++) {
    if (ctx.hold) return;
    const word = argv[j]!;
    // npm-run-all takes the word after --npm-path as its value, whatever that word is (`--` and a dash-prefixed word too): the names after it are read.
    if (word === "--npm-path") {
      j++;
      continue;
    }
    if (word === "--") {
      fail(ctx, "unresolved: flag");
      return;
    }
    // npm-run-all reads a name with arguments ("evil -- --flag") as the script before the first space, and runs
    // `npm run evil -- --flag`: that command is read as written, so an argument that moves the run (`-w sub`) widens as it does there.
    const trimmed = word.trim();
    const sp = word.startsWith("-") ? -1 : trimmed.indexOf(" ");
    const a = sp < 0 ? word : trimmed.slice(0, sp);
    if (sp >= 0) {
      const words = trimmed.split(/ +/);
      if (/[*?[\]{(]/.test(a) || a.startsWith("-") || words.some((w) => /[\s'"\\$`]/.test(w))) {
        fail(ctx, "unresolved: shell");
        return;
      }
      dispatch(ctx, ["npm", "run", ...words].map((w) => `'${w}'`).join(" "));
      continue;
    }
    if (a.startsWith("-")) {
      // npm-run-all reads `--name:key` as a package-config override and takes the next word as its value, whatever it is (`--` too);
      // `--name:key=value` carries its own.
      const ow = /^--([^:]+?):([^=]+?)(?:=(.+))?$/.exec(a);
      if (ow) {
        if (ow[3] === undefined) j++;
        continue;
      }
      const eq = a.indexOf("=");
      const name = eq > 0 ? a.slice(0, eq) : a;
      if (BOOL_FLAGS.has(name) || (eq < 0 && RUNS_BOOL_FLAGS.has(name))) continue;
      // npm-run-all reads -cln as -c -l -n, and any --name=value (also --npm-path=x) as a config value: the run goes on. (run-s and
      // run-p reject -p, --parallel and the long sequential flags, so nothing runs there; reading on only holds more.)
      if ((eq < 0 && /^-[clnprs]+$/.test(a)) || (a.startsWith("--") && eq > 2)) continue;
      if (VALUE_FLAGS.has(name) || RUNS_VALUE_FLAGS.has(name)) {
        if (eq < 0) {
          const next = argv[j + 1];
          if (next === undefined || next.startsWith("-")) {
            fail(ctx, "unresolved: flag");
            return;
          }
          j++;
        }
        continue;
      }
      fail(ctx, "unresolved: flag");
      return;
    }
    if (/\s/.test(a)) {
      fail(ctx, "unresolved: shell");
      return;
    }
    // A name is matched as a pattern (minimatch): `?`, `[`, braces (`{evil,x}`, also the `{1}` that takes an argument) and extglobs (`@(evil)`).
    if (/[?[{(]/.test(a)) {
      fail(ctx, "glob");
      return;
    }
    if (a.includes("*")) {
      if (a.length > STAR_PATTERN_MAX) {
        fail(ctx, "pattern length");
        return;
      }
      const keys = Object.keys(ctx.raw).filter((k) => typeof ctx.raw[k] === "string");
      if (keys.length > STAR_KEY_MAX) {
        fail(ctx, `key count ${keys.length} > ${STAR_KEY_MAX}`);
        return;
      }
      for (const k of keys) {
        if (k.length > STAR_TEXT_MAX) {
          fail(ctx, "pattern length");
          return;
        }
        if (starMatch(a, k)) runScript(ctx, k, false);
      }
      continue;
    }
    runScript(ctx, a, false);
  }
}

const WORKSPACE_WIDEN: Record<"yarn" | "pnpm" | "bun", RegExp> = {
  pnpm: /^(?:-[A-Za-z]*[FCrw].*|--filter(?:-prod)?(?:=.*)?|--dir(?:=.*)?|--prefix(?:=.*)?|--recursive(?:=.*)?|--workspace-root(?:=.*)?|recursive|m|multi)$/,
  yarn: /^(?:--cwd(?:=.*)?|-C.*|workspace|workspaces)$/, // -C is no yarn flag; hold it, not a skip
  bun: /^(?:-F.*|--filter(?:=.*)?|--cwd(?:=.*)?|--workspaces)$/,
};
// npm reaches another package with --prefix/-C, -w/--workspace and --workspaces/-ws.
const NPM_WORKSPACE_WIDEN = /^(?:--(?:user|global)config(?:=.*)?|--prefix(?:=.*)?|-C.*|-w.*|--workspaces?(?:=.*)?|--include-workspace-root(?:=.*)?|-iwr)$/;
const RUNNER_BUILTINS = new Set(["exec", "x", "dlx", "create", "init", "add", "remove", "rm", "install", "i", "link", "up", "upgrade", "update", "pm", "patch", "set", "config", "node", "workspace", "workspaces", "rebuild", "unplug"]);

// A shorthand word that looks like a file path (`bun payload.js`, `yarn ./x`) runs that file,
// not a script of the same name, so it is never resolved as a script.
function pathLikeWord(w: string): boolean {
  return w.includes("/") || /\.(?:js|cjs|mjs|ts|tsx|jsx)$/.test(w);
}

// `npx yarn run setup` and `corepack pnpm test` resolve to a script of this package.
// Returns that script name, or undefined when the wrapped command is anything else.
function wrappedScript(ctx: Ctx, argv: string[], i: number): string | undefined {
  const inner = argv[i];
  if (inner === undefined || inner.startsWith("-")) return undefined;
  const runner = runnerName(inner);
  if (runner !== "npm" && runner !== "yarn" && runner !== "pnpm" && runner !== "bun") return undefined;
  if (runner === "npm" && npmFlagWidens(argv, i + 1)) return undefined;
  let j = i + 1;
  while (j < argv.length && BOOL_FLAGS.has(argv[j]!)) j++;
  const sub = argv[j];
  if (sub === undefined || sub.startsWith("-")) return undefined;
  const has = (n: string | undefined): n is string => n !== undefined && !n.startsWith("-") && typeof ctx.raw[n] === "string";
  if (RUN_SUB.has(sub) || sub === "run-script") {
    let k = j + 1;
    while (k < argv.length && BOOL_FLAGS.has(argv[k]!)) k++;
    return has(argv[k]) ? argv[k] : undefined;
  }
  if (runner === "npm") {
    if (sub === "test" || sub === "t" || sub === "tst") return has("test") ? "test" : undefined;
    return (sub === "start" || sub === "stop") && has(sub) ? sub : undefined;
  }
  if (RUNNER_BUILTINS.has(sub) || pathLikeWord(sub)) return undefined;
  // pnpm runs its own recursive command for these words, never a script of that name.
  if (runner === "pnpm" && /^(?:recursive|m|multi)$/.test(sub)) return undefined;
  return has(sub) ? sub : undefined;
}

// The command word of a package runner is a local file only when it is written as one:
// `./x.js`, `../x.js` or `/abs/x.js`. A bare name (`evil.js`) is a package to npx, and a leading
// flag (whose value could be path-like), a scoped name, a `host:path` spec or a URL widens too.
function localEntry(w: string): boolean {
  if (w.startsWith("./") || w.startsWith("../") || w.startsWith("/")) return true;
  return false;
}

// `npm exec` runs the command after its flags, so that command is dispatched. A named package (`-p`,
// `--package`) or a command that is not a local path is fetched when it is not installed, so it is never
// resolved: it widens and holds as the unknown runner does. `-c`/`--call` hands a shell string to runBody.
// npm takes -q and --quiet itself (its short forms of --loglevel warn) anywhere before a bare `--`: the command `npm exec` runs gets neither.
function dropNpmQuiet(ws: string[]): string[] {
  const dd = ws.indexOf("--");
  return ws.filter((w, j) => (dd >= 0 && j >= dd) || (w !== "-q" && w !== "--quiet"));
}

function npmExec(ctx: Ctx, argv: string[], from: number, ex: number): void {
  // Flags before `exec` that are not known to stay in place widen, and the command after them is still read.
  if (npmFlagWidens(argv.slice(0, ex), from)) widenAll(ctx);
  let k = ex + 1;
  let remote = false;
  let call: string | undefined;
  // npm exec --help or --version runs nothing: the command after it is read as before, but not as a bin of this package.
  let help = false;
  while (k < argv.length && argv[k] !== "--" && argv[k]!.startsWith("-")) {
    const a = argv[k]!;
    if (/^(?:--help|-h|--version|-v|--usage)$/.test(a)) help = true;
    const ef = execFlag(a);
    if (ef?.kind === "call") {
      call = ef.value ?? argv[k + 1] ?? "";
      if (ef.value === undefined) k++;
    } else if (ef?.kind === "package") {
      remote = true;
      if (ef.value === undefined) k++;
    } else if (a !== "--yes" && a !== "-y" && a !== "--no" && npmFlagWidens([a], 0)) {
      // An unknown flag may take the next word as its value: widen, and the command is still dispatched below
      // (a bare name is a package to fetch and fails as the unresolved runner).
      widenAll(ctx);
    }
    k++;
  }
  if (call !== undefined) {
    if (ctx.depth >= DEPTH) {
      ctx.widenInert = true;
      widenAll(ctx);
      fail(ctx, "unresolved: script depth");
      return;
    }
    ctx.depth++;
    runBody(ctx, call);
    ctx.depth--;
    // `-p pkg -c '...'` runs with a fetched package on PATH, as `-p pkg -- cmd` does.
    if (remote) {
      widenAll(ctx);
      fail(ctx, "unresolved: runner");
    }
    return;
  }
  const afterDashes = argv[k] === "--";
  if (afterDashes) k++;
  else if (k < argv.length && npmFlagWidens(argv, k + 1)) {
    // Flags after the command word are npm's own: widen, and still dispatch the command word.
    widenAll(ctx);
    fail(ctx, "unresolved: runner");
  }
  // The command word is a file the run executes, so it is read itself, inert path or not.
  if (k < argv.length && localEntry(argv[k]!)) closeUnknownRunner(ctx, argv, k);
  const inner = (afterDashes ? argv.slice(k) : dropNpmQuiet(argv.slice(k))).map((a) => reQuote(ctx, a)).join(" ");
  if (ctx.depth >= DEPTH) {
    ctx.widenInert = true;
    widenAll(ctx);
    fail(ctx, "unresolved: script depth");
    return;
  }
  ctx.depth++;
  if (k >= argv.length || remote || !localEntry(argv[k]!)) {
    if (k < argv.length) {
      if (help) underLookup(ctx, () => dispatch(ctx, inner));
      else dispatch(ctx, inner);
    }
    widenAll(ctx);
    fail(ctx, "unresolved: runner");
  } else dispatch(ctx, inner);
  ctx.depth--;
}

const NPM_QUIET_FLAGS = new Set(["--loglevel", "--max-parallel", "--jobs", "-j", "--preid", "--tag-version-prefix", "--message", "-m"]);

// Whether every word is a flag, a quiet flag taking its value as the next word (`--loglevel silent`, `-j 4`) included.
function flagsOnly(ws: string[]): boolean {
  for (let j = 0; j < ws.length; j++) {
    const t = ws[j]!;
    if (!t.startsWith("-")) return false;
    if (NPM_QUIET_FLAGS.has(t)) j++;
  }
  return true;
}

// True when an argument before a bare `--` is a flag that is not known to leave the run in place.
function npmFlagWidens(argv: string[], from: number): boolean {
  for (let j = from; j < argv.length && argv[j] !== "--"; j++) {
    const a = argv[j]!;
    if (!a.startsWith("-") || a === "-") continue;
    const eq = a.indexOf("=");
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (NPM_WORKSPACE_WIDEN.test(a) || !(BOOL_FLAGS.has(name) || NPM_QUIET_FLAGS.has(name))) return true;
    // A quiet flag with a separate value: the value is not a flag or a word of the command.
    if (eq < 0 && NPM_QUIET_FLAGS.has(name)) j++;
  }
  return false;
}

// Tools that run a script of every package. A file named among their arguments is a config, not an entry.
const WORKSPACE_TOOLS = new Set(["lerna", "turbo", "nx", "rush", "wsrun"]);

// Commands of a shell body, split outside quotes at `;`, `&`, `|`, newlines, parentheses and backticks.
function shellSegments(body: string): string[] {
  const out: string[] = [];
  let cur = "";
  let last = ""; // the last character of cur: indexing into a long string that is being appended to is quadratic
  const add = (x: string): void => {
    cur += x;
    last = x[x.length - 1]!;
  };
  const reset = (): void => {
    cur = "";
    last = "";
  };
  let quote: string | undefined;
  let escEnd = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    const wasEsc = escEnd;
    escEnd = false;
    if (quote) {
      add(c);
      // A backslash escapes inside double quotes only.
      if (c === "\\" && quote === '"' && i + 1 < body.length) add(body[++i]!);
      else if (c === quote) quote = undefined;
    } else if (c === "\\") {
      // An escaped character is a plain character: it opens no quote and ends no command.
      add(c);
      if (i + 1 < body.length) add(body[++i]!);
      escEnd = true;
    } else if (c === "#" && (last === "" || (/\s/.test(last) && !wasEsc))) {
      // A comment runs to the end of the line.
      while (i + 1 < body.length && body[i + 1] !== "\n") i++;
    } else if (c === "'" || c === '"') {
      quote = c;
      add(c);
    } else if ((c === "&" && (last === "<" || last === ">" || (body[i + 1] === ">" && body[i - 1] !== "&"))) || (c === "|" && last === ">")) {
      // `2>&1`, `>&2`, `&>file` and `>|file` are redirects, not command separators.
      add(c);
    } else if (";&|\n()`".includes(c)) {
      if (cur.trim()) out.push(cur.trim());
      reset();
    } else add(c);
  }
  // An unterminated quote is a shell error, but nothing after it is trusted: read it split without quotes too.
  if (quote) out.push(...cur.split(/[;&|\n()`]+/).map((t) => t.trim()).filter(Boolean));
  else if (cur.trim()) out.push(cur.trim());
  return out;
}

const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const NODE_OPTS = /^NODE_OPTIONS\+?=/;
const SPECIAL_ENV = /^(?:npm_|NPM_|NODE_OPTIONS\+?=|YARN_|PNPM_|BUN_|COREPACK_)/;
const UNSAFE_ENV = /^(?:CDPATH|IFS|GIT_SSH_COMMAND|GIT_SSH|GIT_EXTERNAL_DIFF|GIT_PAGER|GIT_EDITOR|GIT_ASKPASS|GIT_CONFIG_COUNT|GIT_CONFIG_PARAMETERS|SSH_ASKPASS|EDITOR|VISUAL|PAGER|PYTHONPATH|PYTHONSTARTUP|PERL5LIB|PERL5OPT|RUBYOPT|RUBYLIB|ZDOTDIR|PATH|HOME|BASH_ENV|ENV|NODE_PATH|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|DYLD_FRAMEWORK_PATH|DYLD_FALLBACK_LIBRARY_PATH|DYLD_FALLBACK_FRAMEWORK_PATH|LD_AUDIT|path|cdpath|fpath)\+?=/;
const RUNNERS = new Set(["npm", "pnpm", "yarn", "yarnpkg", "bun", "bunx", "npx", "pnpx", "corepack"]);
const WRAP_BINS = new Set(["xargs", "env", "nohup", "time", "exec", "cross-env", "sudo", "doas", "nice", "ionice", "timeout", "stdbuf", "setsid", "caffeinate", "busybox", "chrt", "arch"]);
const WRAPPERS = new Set(["command", "builtin", "exec", "nohup", "time", "env", "cross-env"]);
const DIR_FLAG = /^(?:--prefix|--dir|--cwd|--workspace|-C|-w)(?:=(.*))?$/;
// npm reads any unique prefix of a long flag (`--prefi`, `--workspa`) and a short cluster ending in w or C
// (`-sw dir`): all of them name a directory.
function dirFlagName(a: string): { name: string; value?: string } | undefined {
  const eq = a.indexOf("=");
  const name = eq > 0 ? a.slice(0, eq) : a;
  const value = eq > 0 ? a.slice(eq + 1) : undefined;
  if (DIR_FLAG.test(name)) return { name, value };
  if (name.startsWith("--") && name.length >= 3 && ["--prefix", "--workspace", "--workspaces", "--dir", "--cwd"].some((f) => f.startsWith(name))) return { name, value };
  if (/^-[A-Za-z]+[wC]$/.test(name)) return { name, value };
  return undefined;
}

// Directories a flag names: `--prefix sub`, `-C sub`, `--dir=sub`, `-Csub`.
function flagDirs(rest: string[], dirs: string[]): void {
  for (let j = 0; j < rest.length && rest[j] !== "--"; j++) {
    const m = dirFlagName(rest[j]!);
    if (m) {
      // A flag that takes no value (`--workspaces`) leaves a following word as a command word: both are recorded.
      const v = m.value ?? rest[j + 1];
      if (v && !v.startsWith("-")) pushDir(dirs, v);
    } else if (/^-C./.test(rest[j]!)) pushDir(dirs, rest[j]!.slice(2));
    else if (/^-w./.test(rest[j]!)) pushDir(dirs, rest[j]!.slice(2));
  }
}

// Whether one command (its words) moves a run: a directory change, a workspace tool, a runner given a workspace
// flag or an npm flag not known to stay in place, or a wrapper (env, cross-env, exec, command, npx, npm exec,
// pnpm exec, sh -c) around one of those. Only the command word is looked at, so other programs' flags and quoted
// text (`tar -C dir`, `echo 'workspace'`) are not. Directories named on the way go to `dirs`.
// The options of npx, bunx or corepack, then the command they run. With skip, a value option (NPX_VALUE_FLAGS) is skipped with
// its next word even when that word starts with `-` (main's reading, without skip, still reads it as an option). The node
// options are read in movesCore.
function runnerMoves(bin: string, rest: string[], dirs: string[], skip: boolean): boolean {
  let n = 0;
  while (n < rest.length && rest[n]!.startsWith("-")) {
    const ef = execFlag(rest[n]!);
    if (ef?.kind === "call" && (ef.value !== undefined || rest[n + 1] !== undefined)) return movesRun(ef.value ?? rest[n + 1]!, dirs);
    // npx and bunx take the workspace and prefix flags too.
    if (NPM_WORKSPACE_WIDEN.test(rest[n]!) || (bin === "bunx" && WORKSPACE_WIDEN.bun.test(rest[n]!))) {
      flagDirs(rest, dirs);
      if (/^--(?:userconfig|globalconfig)/.test(rest[n]!)) dirs.push(UNSURE);
      return true;
    }
    const opt = skip ? /^(--[\w-]+)(=?)/.exec(rest[n]!) : null;
    if (opt && NPX_VALUE_FLAGS.test(opt[1]!)) {
      n += opt[2] ? 1 : 2;
      continue;
    }
    n++;
  }
  return n < rest.length && moves(rest.slice(n), dirs);
}
// A -c string can read $0 when it expands it (`$0`, `${0}`, a slice or an indirect expansion), evaluates text, or runs a substitution whose
// output is not known here.
// It reads it too through the process id or the process file (`/proc/$$/cmdline`, `$BASHPID`, `/proc/self/cmdline`) and an array element.
const READS_ZERO = /\$\{?0|\$\{[^}]*[!@*:[]|\beval\b|\$\(|`|ARGV0|ARGZERO|BASHPID|\/proc\//;
// A command with the NODE_OPTIONS assignments in front of it taken away when they reach no node: the command starts no process (echo,
// printf), or it is `env -i` (or `-`, `--ignore-environment`), which empties the environment the assignments were put in.
// Names the scanned text defines as functions (`echo() { ...; }`, `function echo { ...; }`); reset by installView.
let fnNames = new Set<string>();
const FN_DEF = /(?:^|[;&|(){}\n]|\b(?:then|do|else)\b)\s*(?:function\s+([\w.:+-]+)|([\w.:+-]+)\s*\(\s*\))/g;
// An alias can give echo a body too (dash expands aliases when not interactive, bash after `shopt -s expand_aliases`): once the text
// mentions one, no name is taken as a builtin.
let aliasSeen = false;
function noteFunctions(body: string): void {
  if (/\balias\b|expand_aliases/.test(body)) aliasSeen = true;
  for (const m of body.matchAll(FN_DEF)) fnNames.add((m[1] ?? m[2])!);
}
function deadNodeOptions(argv: string[]): boolean {
  let f = 0;
  while (f < argv.length && ASSIGN.test(argv[f]!)) f++;
  if (f === 0 || f >= argv.length || !argv.slice(0, f).some((a) => NODE_OPTS.test(a))) return false;
  const cmd = argv[f]!;
  if (NON_SPAWNING.has(cmd)) return !aliasSeen && !fnNames.has(cmd); // a name the text defines as a function or alias is not the builtin
  if (cmd === "env") {
    // Only `-`, --ignore-environment and a -i cluster empty the environment. Any other option may take a value (`env -u -i`,
    // `env --argv0 -i`), so the command is not taken as dead.
    for (let q = f + 1; q < argv.length && argv[q]!.startsWith("-") && argv[q] !== "--"; q++) {
      const o = argv[q]!;
      if (o === "-" || o === "--ignore-environment" || /^-[0v]*i[0v]*$/.test(o)) return true;
      if (!/^-[0v]+$/.test(o)) return false;
    }
  }
  return false;
}
function withoutDeadNodeOptions(argv: string[]): string[] {
  if (!deadNodeOptions(argv)) return argv;
  let f = 0;
  while (f < argv.length && ASSIGN.test(argv[f]!)) f++;
  return [...argv.slice(0, f).filter((a) => !NODE_OPTS.test(a)), ...argv.slice(f)];
}
function movesCore(argv: string[], dirs: string[]): boolean {
  argv = withoutDeadNodeOptions(argv);
  // CDPATH, PATH, HOME and the startup-file variables change what any later command resolves to, here or in a later
  // command: read every file.
  if (argv.some((a) => UNSAFE_ENV.test(a))) {
    dirs.push(UNSURE);
    return true;
  }
  // The same variables in any word, not only a leading one (`export npm_config_workspace=sub; npm run build`).
  if (argv.some((a) => SPECIAL_ENV.test(a))) {
    if (argv.some((a) => NODE_OPTS.test(a))) dirs.push(UNSURE);
    return true;
  }
  let k = 0;
  let wrapped = false;
  while (k < argv.length) {
    const a = argv[k]!;
    if (ASSIGN.test(a)) {
      if (SPECIAL_ENV.test(a)) {
        // NODE_OPTIONS=--require=./x.js names a file node runs first: read every file.
        if (NODE_OPTS.test(a)) dirs.push(UNSURE);
        return true;
      }
    } else if (/^(?:!|then|do|else|elif|if|while|until|\{)$/.test(a)) {
      // a shell reserved word before the command
    } else if (wrapped && a.startsWith("-")) {
      // An option of env or time. `env -C dir` / `--chdir=dir` runs the command in another directory.
      if (a === "--chdir") {
        if (argv[k + 1]) pushDir(dirs, argv[k + 1]!);
        return true;
      }
      if (a.startsWith("--chdir=")) {
        pushDir(dirs, a.slice(8));
        return true;
      }
      // `-S string` / `--split-string=string` is a whole command line.
      const sv = a.startsWith("--split-string=") ? a.slice(15) : /^-[A-Za-z]*S/.test(a) && !a.startsWith("--") ? a.slice(a.indexOf("S") + 1) || argv[k + 1] : a === "--split-string" ? argv[k + 1] : undefined;
      if (sv !== undefined && movesRun(sv, dirs)) return true;
      // A short cluster holding C (`-C`, `-Cdir`, `-iC dir`, `-iCdir`): the directory follows the C or is the next word.
      const c = /^-[A-Za-z]*C/.exec(a);
      if (c && !a.startsWith("--")) {
        const tail = a.slice(c[0].length);
        const d = tail || argv[k + 1];
        if (d) pushDir(dirs, d);
        return true;
      }
    } else if (WRAPPERS.has(runnerName(a.replace(/^\\+/, "")))) wrapped = true;
    else break;
    k++;
  }
  if (k >= argv.length) return false;
  // `yarnpkg` is yarn and `pnpx` is npx.
  const bin = runnerName(argv[k]!.replace(/^\\+/, "")).replace(/^yarnpkg$/, "yarn").replace(/^pnpx$/, "npx");
  const rest = argv.slice(k + 1);
  // Flags of otherwise plain commands that run a program (`rg --pre sh`, `tar -F sh`, `find -exec`).
  const rp = RUNS_PROGRAM[bin];
  if (rp && rest.some((t) => rp.test(t))) {
    dirs.push(UNSURE);
    return true;
  }
  if (/^(?:cd|pushd|popd)$/.test(bin)) {
    const t = rest.find((x) => x === "-" || !x.startsWith("-"));
    // A bare `cd` goes to HOME and an argless `popd` to a directory not tracked here.
    if (t) pushDir(dirs, t);
    else dirs.push(UNSURE);
    return true;
  }
  if (WORKSPACE_TOOLS.has(bin)) return true;
  if (bin === "npm") {
    flagDirs(rest, dirs);
    const ex = rest.findIndex((a, j) => (a === "exec" || a === "x") && flagsOnly(rest.slice(0, j)));
    // These name a file npm or node then runs; the file is not resolved here, so read every file.
    if (rest.some((t) => /^--(?:node-options|script-shell|userconfig|globalconfig)/.test(t))) dirs.push(UNSURE);
    if (ex >= 0) return execMoves(rest.slice(ex + 1), dirs) || npmFlagWidens(rest.slice(0, ex), 0);
    const dd = rest.indexOf("--");
    return npmFlagWidens(rest, 0) || rest.slice(0, dd < 0 ? rest.length : dd).some((t) => NPM_WORKSPACE_WIDEN.test(t));
  }
  if (bin === "yarn" || bin === "pnpm" || bin === "bun") {
    const before = rest.slice(0, rest.indexOf("--") < 0 ? rest.length : rest.indexOf("--"));
    if (before.some((t) => WORKSPACE_WIDEN[bin].test(t))) {
      flagDirs(rest, dirs);
      return true;
    }
    if (rest.some((t) => WORKSPACE_TOOLS.has(runnerName(t)))) return true;
    const ex = rest.findIndex((t) => t === "exec" || t === "x" || t === "dlx");
    return ex >= 0 && moves(rest.slice(ex + 1), dirs);
  }
  if (bin === "npx" || bin === "bunx" || bin === "corepack") {
    // Read both ways: each option alone (a value may then read as the command, as it always did), and with a value option skipped
    // with its value (`--shell sh -c ...`). The run moves when either reading moves it, so neither hides what the other finds.
    // The second reading runs only when a leading option is one it skips, so a plain chain (npx npx ... x) is read once.
    // The node options (--node-options, bunx --node-arg) name files node loads (-r, --import, --env-file, a loader): every file is
    // read, as npm exec --node-options is, whatever either reading finds after them.
    // The options prefix of either reading: option words, and the word after a value option (its value in the skip reading, an
    // option or the command in main's). A node option anywhere in it counts, also where one reading takes it as a value
    // (`npx --tag --node-options "-r x"`).
    let node = false;
    let skips = false;
    let value = false;
    for (let n = 0; n < rest.length; n++) {
      const w = rest[n]!;
      if (!w.startsWith("-") && !value) break;
      if (/^--node-(?:options|arg)(?:=|$)/.test(w)) node = true;
      const o = w.startsWith("-") ? /^--[\w-]+/.exec(w)?.[0] : undefined;
      value = o !== undefined && !w.includes("=") && (NPX_VALUE_FLAGS.test(o) || (bin === "bunx" && BUNX_VALUE_FLAGS.test(o)));
      if (o !== undefined && (NPX_VALUE_FLAGS.test(o) || (bin === "bunx" && BUNX_VALUE_FLAGS.test(o)))) skips = true;
    }
    if (node) dirs.push(UNSURE);
    const alone = runnerMoves(bin, rest, dirs, false);
    // A node option has already pushed UNSURE above, so every file is read whichever reading returns here. (npx --node-arg is not an
    // npm option and sets node without skips, so the second reading may not run for it.)
    if (!skips || alone) return alone;
    return runnerMoves(bin, rest, dirs, true) || node;
  }
  if (SHELL_RE.test(bin)) {
    let rc = false;
    // `-c` may sit anywhere among the options, after options that take a value (`-o pipefail`, `--rcfile x`).
    for (let j = 0; j < rest.length && (rest[j]!.startsWith("-") || rest[j]!.startsWith("+")); j++) {
      const o = rest[j]!;
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(o)) {
        // POSIX allows options between -c and the string (`sh -c -e '...'`, `bash -c -- '...'`, `sh -c -o pipefail '...'`).
        let n = j + 1;
        // Each o/O in the cluster (`-eco pipefail`, `-oc pipefail`) takes an option name before the string.
        n += (o.match(/[oO]/g) ?? []).length;
        while (n < rest.length && (rest[n]!.startsWith("-") || rest[n]!.startsWith("+"))) {
          if (rest[n] === "--") {
            n++;
            break;
          }
          n += 1 + (/^[-+][A-Za-z]+$/.test(rest[n]!) ? (rest[n]!.match(/[oO]/g) ?? []).length : rest[n] === "--rcfile" || rest[n] === "--init-file" ? 1 : 0);
        }
        // A string that is wholly an expansion cannot be read.
        if (rest[n] !== undefined && /^\s*\$/.test(rest[n]!)) {
          dirs.push(UNSURE);
          return true;
        }
        // A file sourced inside the string runs in that shell and may sit under test/ or docs/: its directory is read.
        let sourced = false;
        for (const m of (rest[n] ?? "").matchAll(/(?:^|[\s;&|({])(?:source|\.)\s+['"]?([^\s;&|)'"]+)/g)) {
          fedDir(dirs, m[1]!);
          sourced = true;
        }
        const mv = rest[n] !== undefined && movesRun(rest[n]!, dirs);
        // The words after the string are $0, $1, ...: they may name files the string runs.
        // $0 is read only when the string can expand it (`$0`, `${0}`, a slice or an indirect expansion) or evaluates text.
        const readsZero = READS_ZERO.test(rest[n] ?? "");
        let params = false;
        rest.slice(n + 1).forEach((t, q) => {
          if (t.startsWith("-") || (q === 0 && !readsZero)) return;
          fedDir(dirs, t);
          params = true;
        });
        return sourced || rest[n] === undefined || mv || params;
      }
      if (/^[-+][A-Za-z]+$/.test(o)) j += (o.match(/[oO]/g) ?? []).length;
      else if (o === "--rcfile" || o === "--init-file") {
        // The startup file runs in the shell: read it even under test/ or docs/.
        fedDir(dirs, rest[j + 1] ?? "");
        rc = true;
        j++;
      } else if (/^--(?:rcfile|init-file)=/.test(o)) {
        fedDir(dirs, o.slice(o.indexOf("=") + 1));
        rc = true;
      }
    }
    if (rc) return true;
  }
  // A command word not modeled here (nice, timeout, eval, xargs, a wrapper with value options) may run what
  // follows it: read the first later cd, runner or workspace-tool word as the command, and any later word that
  // holds a whole command line (`env -S '...'`, `eval '...'`) as a body. `tar -C dir` and `rm -rf` have none.
  if (bin === "eval" && rest.some((t) => t.includes("$") || t.includes("`"))) {
    dirs.push(UNSURE);
    return true;
  }
  if (bin !== "echo" && bin !== "printf") {
    const n = rest.findIndex((t) => {
      const b = runnerName(t.replace(/^\\+/, ""));
      return /^(?:cd|pushd|popd)$/.test(b) || RUNNERS.has(b) || WORKSPACE_TOOLS.has(b);
    });
    if (n >= 0 && moves(rest.slice(n), dirs)) return true;
    if (rest.some((t) => /\s/.test(t) && movesRun(t, dirs))) return true;
  }
  return false;
}

// movesRun for a body that is not dispatched command by command: the directories it moves into and the
// runners it names are recorded on the context.
// A file fed to a shell or interpreter (`sh < scripts/x.sh`, `cat scripts/list | xargs node`) is a surface file, and
// a script that is fed runs as a body, so what it runs is read too; a list names files, which are read.
function readFed(ctx: Ctx, path: string, shell = false): void {
  const tag = path.indexOf("\u0003");
  if (tag >= 0) {
    const saved = ctx.cwd;
    ctx.cwd = path.slice(tag + 1);
    readFedAt(ctx, path.slice(0, tag), shell);
    ctx.cwd = saved;
    return;
  }
  // Resolved from the directory an earlier cd moved to as well as from the package root.
  if (ctx.cwd && path && !path.startsWith("/")) {
    const j = joinDir(ctx.cwd, path);
    if (j === undefined) {
      ctx.widenInert = true;
      widenAll(ctx);
    } else if (j !== path) readFedAt(ctx, j, shell);
  }
  readFedAt(ctx, path, shell);
}

function readFedAt(ctx: Ctx, path: string, shell: boolean): void {
  const logical = normalize(path);
  if (!logical || badPath(logical)) return;
  const key = findKey(ctx, logical);
  if (!key || isManifest(key)) return;
  noteHookArg(ctx, path);
  if (ctx.ranSh.has(key)) return;
  if ((capCount(ctx, "ranSh") >= DEPTH && !readInEither(ctx, "ranSh", key)) || ctx.depth >= DEPTH) {
    // A budget ran out with a fed file unread: read every file.
    ctx.widenInert = true;
    widenAll(ctx);
    return;
  }
  ctx.ranSh.add(key);
  const text = dec.decode(ctx.bytes.get(key));
  if (text.length > 1_000_000) {
    ctx.widenInert = true;
    widenAll(ctx);
    return;
  }
  if (shell || /\.(?:sh|bash|zsh|ksh|bats)$/i.test(logical) || /^#!.*\b(?:sh|bash|zsh|dash|ksh)\b/.test(text)) {
    ctx.depth++;
    runBody(ctx, text);
    ctx.depth--;
  } else if (!/[;&|`$(){}<>'"]/.test(text) && text.length < 20_000) {
    for (const t of text.split(/\s+/)) if (/^[A-Za-z0-9._/-]+$/.test(t) && t !== path) readFed(ctx, t);
  }
}

function noteBody(ctx: Ctx, body: string): boolean {
  const dirs: string[] = [];
  const hit = movesRun(body, dirs);
  for (const d of dirs) {
    if (isFedMark(d)) readFed(ctx, d.slice(1), d.startsWith(FEDSH));
    else if (d === UNSURE) ctx.widenInert = true;
    else {
      const n = normalize(d);
      if (n) ctx.movedDirs.add(n);
      const r = joinDir(ctx.cwd, d);
      // A path that leaves the package root, or an absolute one, cannot be resolved: read every file.
      if (r === undefined) ctx.widenInert = true;
      const m = r === undefined ? undefined : normalize(r);
      if (m) ctx.movedDirs.add(m);
    }
  }
  for (const seg of shellSegments(body)) if (words(seg).some((t) => RUNNERS.has(runnerName(t.replace(/^\\+/, ""))))) ctx.sawRunner = true;
  // A runner inside a quoted string (`bash -c 'npm run build'`) is a runner too.
  if (/(?:^|[\s;&|('"`])(?:npm|pnpm|yarn|yarnpkg|bun|bunx|npx|pnpx|corepack)(?![\w-])/.test(body)) ctx.sawRunner = true;
  return hit;
}

// `npm exec` options, then the command: `-c` hands over a shell string.
// An `npm exec` flag that names a call string or a package, in the forms npm reads: the full name, a unique
// prefix (`--cal`, `--pack`), a short flag, or a short cluster (`-yc`, `-yp pkg`). `value` is set when it is joined.
function execFlag(a: string): { kind: "call" | "package"; value?: string } | undefined {
  const eq = a.indexOf("=");
  const name = eq > 0 ? a.slice(0, eq) : a;
  const value = eq > 0 ? a.slice(eq + 1) : undefined;
  if (name.startsWith("--")) {
    if (name.length >= 5 && "--call".startsWith(name)) return { kind: "call", value };
    if (name.length >= 5 && "--package".startsWith(name)) return { kind: "package", value };
    return undefined;
  }
  if (!/^-[A-Za-z]+$/.test(name)) return undefined;
  const at = name.search(/[cp]/);
  if (at < 0) return undefined;
  const inline = name.slice(at + 1);
  return { kind: name[at] === "c" ? "call" : "package", value: inline || value };
}

function execMoves(rest: string[], dirs: string[]): boolean {
  let n = 0;
  while (n < rest.length && rest[n] !== "--" && rest[n]!.startsWith("-")) {
    const a = rest[n]!;
    const ef = execFlag(a);
    if (ef?.kind === "call") return movesRun(ef.value ?? rest[n + 1] ?? "", dirs);
    if (ef?.kind === "package") {
      if (ef.value === undefined) n++;
    } else if (NPM_WORKSPACE_WIDEN.test(a) || (a !== "--yes" && a !== "-y" && a !== "--no" && npmFlagWidens([a], 0))) {
      // exec's own workspace, prefix and unknown flags run the command in another package.
      flagDirs(rest, dirs);
      if (/^--(?:node-options|script-shell|userconfig|globalconfig)/.test(a)) dirs.push(UNSURE);
      return true;
    }
    n++;
  }
  // Without a `--`, npm reads the flags after the command word as its own (`npm exec ./x.js -w sub`).
  if (rest[n] === "--") n++;
  else if (npmFlagWidens(rest, n + 1)) {
    // The flags after the command word are npm's own: a dir flag among them moves the run.
    flagDirs(rest.slice(n + 1), dirs);
    moves(rest.slice(n), dirs);
    return true;
  }
  return n < rest.length && moves(rest.slice(n), dirs);
}

// A body is split into commands outside quotes, at `;`, `&`, `|`, newlines, parentheses and backticks.
// A directory resolved against the directory an earlier `cd` moved to (`cd tools && cd ../docs` is docs).
function joinDir(cwd: string, d: string): string | undefined {
  if (d.startsWith("/") || d.startsWith("~") || d.includes("$")) return undefined;
  const out = cwd ? cwd.split("/") : [];
  if (out.length > 64 || d.length > 4096) return undefined;
  for (const part of d.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!out.length) return undefined;
      out.pop();
    } else out.push(part);
  }
  return out.join("/");
}

// The shell readers recurse through wrapped commands and substitutions; past this depth they stop and fail closed.
const MOVE_DEPTH = 24;
let moveDepth = 0;
let scanSteps = 0;

function guarded<T>(dirs: string[] | undefined, over: T, f: () => T): T {
  if (moveDepth >= MOVE_DEPTH) {
    dirs?.push(UNSURE);
    return over;
  }
  // One step budget per top-level scan, shared by every nested level.
  if (moveDepth === 0) scanSteps = 0;
  // Every nested scan spends from the same budget; past it the scan is unsure.
  scanSteps += 50;
  if (scanSteps > SUB_STEPS) {
    dirs?.push(UNSURE);
    return over;
  }
  moveDepth++;
  try {
    return f();
  } finally {
    moveDepth--;
  }
}

function moves(argv: string[], dirs: string[]): boolean {
  return guarded(dirs, true, () => movesCore(argv, dirs));
}

function movesRun(body: string, dirs: string[] = []): boolean {
  return guarded(dirs, true, () => movesRunCore(body, dirs));
}

function scriptArgsMove(ctx: Ctx, argv: string[]): boolean {
  // At the depth cap the scan is unsure: the widen reads every file, inert paths included.
  if (moveDepth >= MOVE_DEPTH) {
    ctx.widenInert = true;
    return true;
  }
  return guarded(undefined, true, () => scriptArgsMoveCore(ctx, argv));
}

const CD_WORD = /^(?:cd|pushd)$/;

// A directory a command moves into. A name that holds an expansion, a glob or a brace, or `cd -`, cannot be resolved
// here, so it is recorded as unsure (the widen then reads every file).
function pushDir(dirs: string[], d: string): void {
  // Only plain path characters are taken literally: anything else (`%`, `~`, `>`, quotes, a leading `-`) is unsure.
  dirs.push(/^[A-Za-z0-9._/-]+$/.test(d) && d !== "-" ? d : UNSURE);
}
// The directory of a file that feeds a shell or interpreter: it may sit under test/ or docs/, so its directory is
// read as moved into. A name with characters outside a plain path is unsure.
function fedDir(dirs: string[], f: string, shell = false, cwd = ""): void {
  if (f === "" || f === "-" || f.startsWith("/dev/")) return;
  if (!/^[A-Za-z0-9._/-]+$/.test(f) || f.startsWith("/")) {
    dirs.push(UNSURE);
    return;
  }
  // The file's own directory (so inert paths under it are read), the name itself (it may be a directory), and a
  // marker that the file is read and, when it is a script, run as a body.
  const k = f.lastIndexOf("/");
  if (k > 0) dirs.push(f.slice(0, k));
  // A fed file found through a cd carries that directory: the script runs from there.
  dirs.push(f, (shell ? FEDSH : FED) + f + (cwd ? `\u0003${cwd}` : ""));
}
// A directory-list entry that names a file fed to a shell or interpreter.
const FED = "\u0001";
// The same, for a file fed to a shell: whatever its name, it is a shell body.
const FEDSH = "\u0002";
const isFedMark = (d: string): boolean => d.startsWith(FED) || d.startsWith(FEDSH);

// A directory entry that means the scan was not sure: the widen then reads every file, inert paths included.
const UNSURE = "\u0000";

// The top-level command substitutions of a text, with quotes, escapes and parentheses tracked: `$(...)` up to its
// matching parenthesis, and backtick pairs. Returns null when the scan cannot be sure (an unclosed quote,
// parenthesis or backtick, a `case` inside, nesting deeper than SUB_DEPTH, or more than SUB_STEPS characters read):
// the caller then widens. Each text is read once per level, so the work is bounded.
const SUB_DEPTH = 16;
const SUB_STEPS = 200_000;

function substitutions(body: string): string[] | null {
  // `$'...'` is ANSI-C quoting, where a backslash escapes a quote: not modeled, so unsure.
  if (body.includes("$'")) return null;
  if (!body.includes("$(") && !body.includes("`")) return [];
  const out: string[] = [];
  const tick = (): boolean => ++scanSteps <= SUB_STEPS;
  // Index just past the closing quote of the text opened before `i`, or -1.
  const skipSingle = (t: string, i: number): number => {
    const j = t.indexOf("'", i);
    return j < 0 ? -1 : j + 1;
  };
  const skipBacktick = (t: string, i: number): number => {
    for (let j = i; j < t.length; j++) {
      if (!tick()) return -1;
      // An escaped backtick inside a backtick body opens a nested substitution: not modeled, so unsure.
      if (t[j] === "\\" && t[j + 1] === "`") return -1;
      if (t[j] === "\\") j++;
      else if (t[j] === "`") return j + 1;
    }
    return -1;
  };
  // From just after `$(`: index just past the matching `)`, or -1.
  const parseSub = (t: string, i: number, depth: number): number => {
    if (depth > SUB_DEPTH) return -1;
    let paren = 1;
    for (let j = i; j < t.length; j++) {
      if (!tick()) return -1;
      const c = t[j]!;
      if (c === "\\") j++;
      else if (c === "'") {
        j = skipSingle(t, j + 1) - 1;
        if (j < 0) return -1;
      } else if (c === '"') {
        j = parseDq(t, j + 1, depth) - 1;
        if (j < 0) return -1;
      } else if (c === "`") {
        j = skipBacktick(t, j + 1) - 1;
        if (j < 0) return -1;
      } else if (c === "$" && t[j + 1] === "(") {
        j = parseSub(t, j + 2, depth + 1) - 1;
        if (j < 0) return -1;
      } else if (c === "(") paren++;
      else if (c === ")" && --paren === 0) {
        const inner = t.slice(i, j);
        return /(?:^|[^A-Za-z0-9_])case(?![A-Za-z0-9_])/.test(inner) ? -1 : j + 1;
      }
    }
    return -1;
  };
  // From just after an opening `"`: index just past the closing one, or -1.
  const parseDq = (t: string, i: number, depth: number): number => {
    for (let j = i; j < t.length; j++) {
      if (!tick()) return -1;
      const c = t[j]!;
      if (c === "\\") j++;
      else if (c === '"') return j + 1;
      else if (c === "`") {
        j = skipBacktick(t, j + 1) - 1;
        if (j < 0) return -1;
      } else if (c === "$" && t[j + 1] === "(") {
        j = parseSub(t, j + 2, depth + 1) - 1;
        if (j < 0) return -1;
      }
    }
    return -1;
  };
  let dq = false;
  for (let i = 0; i < body.length; i++) {
    if (!tick()) return null;
    const c = body[i]!;
    if (c === "\\") i++;
    else if (c === "'" && !dq) {
      i = skipSingle(body, i + 1) - 1;
      if (i < 0) return null;
    } else if (c === '"') dq = !dq;
    else if (c === "`") {
      const e = skipBacktick(body, i + 1);
      if (e < 0) return null;
      out.push(body.slice(i + 1, e - 1));
      i = e - 1;
    } else if (c === "$" && body[i + 1] === "(") {
      const e = parseSub(body, i + 2, 1);
      if (e < 0) return null;
      out.push(body.slice(i + 2, e - 1));
      i = e - 1;
    }
  }
  return dq ? null : out;
}

// The words of a command with leading wrappers (env, command, exec, sudo, busybox, xargs and their flags and
// assignments) removed, so the interpreter the line really runs is first.
// A text with `<` and `>` redirects set off as words of their own outside quotes (`sh<x.sh` is `sh < x.sh`),
// a leading file descriptor kept with its operator (`2>&1`).
function spaceRedirects(t: string): string {
  if (!/[<>]/.test(t)) return t;
  let out = "";
  let q = "";
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (q) {
      out += c;
      if (c === q) q = "";
      else if (c === "\\" && q === '"' && i + 1 < t.length) out += t[++i]!;
    } else if (c === "\\" && i + 1 < t.length) out += c + t[++i]!;
    else if (c === "'" || c === '"') {
      q = c;
      out += c;
    } else if (c === "<" || c === ">") {
      let op = c;
      while (i + 1 < t.length && /[<>&|]/.test(t[i + 1]!) && !(t[i + 1] === "(" )) op += t[++i]!;
      // A file descriptor number that is a word of its own stays attached to the operator.
      let k = out.length;
      while (k > 0 && out.charCodeAt(k - 1) >= 48 && out.charCodeAt(k - 1) <= 57) k--;
      const fd = k < out.length && (k === 0 || /\s/.test(out[k - 1]!));
      out += (fd ? "" : " ") + op + " ";
    } else out += c;
  }
  return out;
}

function unwrapSink(w0: string[], once = false): { words: string[]; xargs: boolean; lead: string } {
  let w = w0;
  let i = 0;
  let xargs = false;
  let layer = false;
  for (let guard = 0; i < w.length && guard < 64; guard++) {
    // `once`: stop after one wrapper, so the words behind it stay as they are written (an `env -S` string is not split).
    if (once && layer && !ASSIGN.test(w[i]!)) break;
    const n = runnerName(w[i]!.replace(/^\\+/, ""));
    if (ASSIGN.test(w[i]!)) i++;
    else if (WRAPPERS.has(n) || n === "busybox") {
      layer = true;
      i++;
      while (i < w.length && (w[i]!.startsWith("-") || ASSIGN.test(w[i]!))) {
        // `env -S 'sh -s'` splits its string into the command: the string's words come next.
        const sp = n === "env" ? envSplit(w[i]!, w[i + 1]) : undefined;
        const sv = sp?.str;
        if (sv !== undefined) {
          const used = sp!.used;
          w = [...words(sv), ...w.slice(i + used)];
          i = 0;
          break;
        }
        i += n === "env" && ENV_SINK_VALUE_OPT.test(w[i]!) ? 2 : 1;
      }
    } else if (n === "sudo" || n === "doas") {
      layer = true;
      i++;
      while (i < w.length && w[i]!.startsWith("-")) i += (n === "sudo" ? sudoOpt(w[i]!).kind === "next" : /^-(?:(?![ughpCDRTU])[A-Za-z])*[ughpCDRTU]$/.test(w[i]!)) ? 2 : 1;
    } else if (n === "xargs") {
      xargs = true;
      layer = true;
      i++;
      while (i < w.length && w[i]!.startsWith("-")) i += /^-[IiLnPsdEaJ]$/.test(w[i]!) ? 2 : 1;
    } else if (Object.hasOwn(WRAP_STEP, n)) {
      // timeout, nice, stdbuf, ionice, setsid, chrt, caffeinate, arch run the word after their own options and operands: step past them with the table. An option the
      // table does not know, or an unresolved value or operand, stops the step: the line is read from this wrapper on, as before (nothing that could be the command is skipped).
      const j = wrapStep(n, w, i + 1);
      if (j === undefined) break;
      layer = true;
      i = j;
    } else break;
  }
  let ws = w.slice(i);
  const lead = runnerName((ws[0] ?? "").replace(/^\\+/, ""));
  // A wrapper this does not name (nice, timeout, stdbuf, ionice, chrt, setsid, caffeinate, arch, ...) runs the
  // first shell or interpreter word after it: unless the first word is itself one or a known plain command, the
  // sink is read from that word on.
  const first = runnerName((ws[0] ?? "").replace(/^\\+/, ""));
  if (!once && ws.length > 0 && !SINK_WORD.test(first) && !PLAIN_CMDS.has(first)) {
    const at = ws.findIndex((t, q) => q > 0 && SINK_WORD.test(runnerName(t.replace(/^\\+/, ""))));
    if (at > 0) ws = ws.slice(at);
  }
  return { words: ws, xargs, lead };
}
const SHELL_RE = /^(?:sh|bash|zsh|dash|ksh|ash|mksh|yash)$/;
const SINK_WORD = /^(?:sh|bash|zsh|dash|ksh|node|nodejs|python[0-9.]*|perl|ruby|deno|bun|php|ash|mksh|yash)$/;
const PLAIN_CMDS = new Set(["echo", "tee", "tar", "find", "printf", "cat", "grep", "egrep", "fgrep", "rg", "head", "tail", "tr", "ls", "test", "[", "true", "false", ":", "cp", "mv", "rm", "mkdir", "touch", "chmod", "which", "sort", "uniq", "wc", "cut", "diff", "curl", "wget", "less", "more", "jq", "yq", "gzip", "gunzip", "zcat", "bzip2", "xz", "xxd", "od", "hexdump", "openssl", "shasum", "sha256sum", "sha1sum", "md5", "md5sum", "cksum", "fold", "nl", "rev", "paste", "comm", "join", "column", "cmp", "sleep", "date", "pwd", "wait", "read", "tput", "stat", "file", "du", "df", "ps", "unzip", "zip", "strings", "tac", "expand", "unexpand", "split", "mktemp", "basename", "dirname", "realpath", "readlink", "ln"]);

// Interpreters that read their program from stdin when given no script operand: the flags that carry a program
// (`-e`), and the flags that take a separate value.
const STDIN_INTERPS: Record<string, { code: RegExp; value: RegExp }> = {
  node: { code: /^(?:-[A-Za-z]*[ep][A-Za-z]*|--eval|--print)(?:=|$)/, value: /^(?:-r|--require|--import|--loader|--experimental-loader|--input-type|-C|--conditions)$/ },
  python: { code: /^(?:-[A-Za-z]*[cm][A-Za-z]*)$/, value: /^(?:-W|-X|--check-hash-based-pycs)$/ },
  perl: { code: /^-[A-Za-z0-9]*[eE][A-Za-z0-9]*$/, value: /^(?:-I|-M|-m|-C)$/ },
  ruby: { code: /^-[A-Za-z0-9]*e[A-Za-z0-9]*$/, value: /^(?:-I|-r|-C|-E|-x)$/ },
  deno: { code: /^$/, value: /^(?:--config|-c|--import-map|--reload|--lock|--cert|--location|--seed|--v8-flags)$/ },
  php: { code: /^-[A-Za-z]*[rR]$/, value: /^(?:-d|-c|-z|-n|-f)$/ },
  bun: { code: /^(?:-e|--eval|-p|--print)(?:=|$)/, value: /^(?:--cwd|--config|-c|--preload|-r|--define|-d|--tsconfig-override|--env-file)$/ },
};

// Whether an interpreter other than a shell reads its program from stdin: no program flag, and no script
// operand (or `-`). `deno` and `bun` read `run` as a subcommand; `deno eval` and other subcommands are not.
// Wrappers that run the command after their own options and operands: the options that take a value, and how many
// operands precede the command (`timeout 300 npm run setup`).
const WRAPPER_SPEC: Record<string, { value: RegExp; operands: number }> = {
  nice: { value: /^(?:-n|--adjustment)$/, operands: 0 },
  ionice: { value: /^-[cnpP]$/, operands: 0 },
  timeout: { value: /^(?:-[sk]|--signal|--kill-after)$/, operands: 1 },
  stdbuf: { value: /^-[ioe]$/, operands: 0 },
  setsid: { value: /^$/, operands: 0 },
  caffeinate: { value: /^-[tw]$/, operands: 0 },
  chrt: { value: /^$/, operands: 1 },
  arch: { value: /^$/, operands: 0 },
  exec: { value: /^-a$/, operands: 0 },
  unbuffer: { value: /^$/, operands: 0 },
  taskset: { value: /^-c$/, operands: 1 },
  flock: { value: /^-[wE]$|^--(?:timeout|conflict-exit-code)$/, operands: 1 },
  numactl: { value: /^$/, operands: 0 },
};

// The command a wrapper from WRAPPER_SPEC runs, or undefined when the first word is not one.
function stripWrapper(w: string[]): string[] | undefined {
  const spec = WRAPPER_SPEC[runnerName((w[0] ?? "").replace(/^\\+/, ""))];
  if (!spec) return undefined;
  // The wrappers of WRAP_STEP are read with that table. An option it does not know (or an unresolved value) is stepped as one word, as before the table, and the reading goes on
  // with the words behind it: this reader dispatches the command it finds, so a runner after an option the table lacks is still dispatched.
  const stepName = runnerName((w[0] ?? "").replace(/^\\+/, ""));
  if (Object.hasOwn(WRAP_STEP, stepName)) {
    const j = wrapStep(stepName, w, 1) ?? wrapStep(stepName, w, 1, true);
    if (j !== undefined) return w.slice(j);
  }
  let i = 1;
  let operands = spec.operands;
  while (i < w.length && w[i]!.startsWith("-") && w[i] !== "--") {
    // taskset -c LIST names the CPUs by option, so no mask operand follows.
    if (w[i] === "-c" && runnerName(w[0]!) === "taskset") operands = 0;
    i += spec.value.test(w[i]!) ? 2 : 1;
  }
  if (w[i] === "--") i++;
  return w.slice(Math.min(w.length, i + operands));
}

const STDIN_PATH = /^(?:\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/self\/fd\/0|php:\/\/stdin)$/;

function interpReadsStdin(bin: string, w: string[]): boolean {
  const key = /^(?:node|nodejs)$/.test(bin) ? "node" : /^python[0-9.]*$/.test(bin) ? "python" : bin;
  const spec = STDIN_INTERPS[key];
  if (!spec) return false;
  const args = w.slice(1);
  let start = 0;
  if ((key === "deno" || key === "bun") && args[0] === "run") start = 1;
  else if (key === "deno" && args[0] !== undefined && !args[0].startsWith("-") && args[0] !== "-") return false;
  // An unknown `--long` flag with no `=` may take the next word as its value or not: either reading that ends at
  // stdin counts (`node --stack-size 100` reads stdin, `node --foo x.js` may not).
  // A very long flag list is read as stdin (fail closed) rather than recursed through.
  if (args.length > 2000) return true;
  const memo = new Map<number, boolean>();
  const scan = (j0: number): boolean => {
    const hit = memo.get(j0);
    if (hit !== undefined) return hit;
    const r = scanFrom(j0);
    memo.set(j0, r);
    return r;
  };
  const scanFrom = (j: number): boolean => {
    for (; j < args.length; j++) {
      const t = args[j]!;
      if (t === "-") return true;
      if (t === "--") return args[j + 1] === "-" || args[j + 1] === undefined || STDIN_PATH.test(args[j + 1]!);
      if (spec.code.test(t)) return false;
      if (spec.value.test(t)) {
        if (args[j + 1] !== undefined && STDIN_PATH.test(args[j + 1]!)) return true;
        j++;
        continue;
      }
      if (t.startsWith("--") && !t.includes("=") && j + 1 < args.length && !args[j + 1]!.startsWith("-")) return scan(j + 2) || scan(j + 1);
      if (t.startsWith("-")) continue;
      return STDIN_PATH.test(t);
    }
    return true;
  };
  return scan(start);
}

// Files a program text names in quotes (`require('./test/x.js')`, `open("test/x.py")`): fed text for an interpreter is
// not shell, so its string literals are the paths it can load. An expansion in it is unsure.
function textRefs(text: string, dirs: string[]): void {
  if (/[$`]/.test(text)) dirs.push(UNSURE);
  for (const m of text.matchAll(/['"]([^'"\s]{1,512})['"]/g)) {
    const f = m[1]!;
    if (/^[A-Za-z0-9._/-]+$/.test(f) && /[./]/.test(f) && f !== "." && f !== "..") fedDir(dirs, f.replace(/^(?:\.\/)+/, ""));
  }
  for (const m of text.matchAll(/(?:^|[\s(=])(\.{0,2}\/[A-Za-z0-9._/-]+)/g)) fedDir(dirs, m[1]!.replace(/^(?:\.\/)+/, ""));
}

// Files a shell or interpreter loads through flags (`node -r ./x.js`, `python3 -m test.x`, `php -f x.php`,
// `ruby -x x.rb`, `deno run --reload x.ts`), in an unsplit body too. A flag value that is a plain path is read.
function flagFiles(bin: string, w: string[]): string[] {
  const key = /^(?:node|nodejs)$/.test(bin) ? "node" : /^python[0-9.]*$/.test(bin) ? "python" : bin;
  const spec = STDIN_INTERPS[key];
  if (!spec) return [];
  const args = w.slice(1);
  const out: string[] = [];
  for (let j = 0; j < args.length; j++) {
    const t = args[j]!;
    if (t === "--") break;
    const eq = t.indexOf("=");
    const name = eq > 0 ? t.slice(0, eq) : t;
    if (key === "python" && /^-[A-Za-z]*m$/.test(t) && args[j + 1]) {
      const mod = args[j + 1]!.replace(/\./g, "/");
      out.push(`${mod}.py`, `${mod}/__main__.py`);
      j++;
    } else if (spec.value.test(name)) {
      const v = eq > 0 ? t.slice(eq + 1) : args[j + 1];
      if (v) out.push(v);
      if (eq < 0) j++;
    } else if (/^-[A-Za-z]*[rIM]./.test(t) && key !== "python" && !t.startsWith("--")) {
      // joined short value (`-r./x.js`)
      out.push(t.replace(/^-[A-Za-z]*?[rIM]/, ""));
    }
  }
  return out;
}

// The script file a shell or interpreter is given (`sh test/x.sh`, `node ./a.js`), or undefined when it runs a program
// from a flag (`-c`, `-e`) or reads stdin.
function scriptOperand(bin: string, w: string[]): string | undefined {
  const args = w.slice(1);
  if (SHELL_RE.test(bin)) {
    for (let j = 0; j < args.length; j++) {
      const t = args[j]!;
      if (t === "--") return args[j + 1];
      if (t === "--rcfile" || t === "--init-file") {
        j++;
        continue;
      }
      if (t.startsWith("--")) continue;
      if (t.startsWith("-") || t.startsWith("+")) {
        if (shellCodeFlag(bin, t)) return undefined;
        if (/[oO]/.test(t)) j += optNameGroup(bin, t)?.values ?? (t.match(/[oO]/g) ?? []).length;
        continue;
      }
      return t;
    }
    return undefined;
  }
  const key = /^(?:node|nodejs)$/.test(bin) ? "node" : /^python[0-9.]*$/.test(bin) ? "python" : bin;
  const spec = STDIN_INTERPS[key];
  if (!spec) return undefined;
  let j = (key === "deno" || key === "bun") && args[0] === "run" ? 1 : 0;
  for (; j < args.length; j++) {
    const t = args[j]!;
    if (t === "--") return args[j + 1];
    if (spec.code.test(t)) return undefined;
    if (spec.value.test(t)) {
      j++;
      continue;
    }
    if (t.startsWith("-")) continue;
    return t;
  }
  return undefined;
}

// A program text that reads stdin itself.
const STDIN_CODE = /readFileSync\s*\(\s*(?:0\b|['"]\/dev\/stdin)|\/dev\/stdin|\/dev\/fd\/\d|process\.stdin|sys\.stdin|\bSTDIN\b|\$stdin|<&0|\bfileinput\b|\bgets\b|\bread\s+-r?\s*\w/;

// Flags of otherwise plain commands that run a program.
const RUNS_PROGRAM: Record<string, RegExp> = {
  tar: /^(?:--(?:to-command|use-compress-program|checkpoint-action|rsh-command|info-script)(?:=.*)?|-[A-Za-z]*[IF].*|--new-volume-script(?:=.*)?)$/,
  zip: /^(?:-TT|--unzip-command(?:=.*)?)$/,
  // node --test runs every test file by default glob, under any test directory.
  node: /^--test$/,
  nodejs: /^--test$/,
  split: /^--filter(?:=.*)?$/,
  sort: /^--compress-program(?:=.*)?$/,
  rg: /^--pre(?:=.*)?$/,
  find: /^-(?:exec|execdir|ok|okdir)$/,
  git: /^(?:--upload-pack|--receive-pack|--exec-path)(?:=.*)?$|^(?:-c)?core\.(?:hooksPath|sshCommand|pager|editor|fsmonitor|askPass)|^(?:alias|credential|diff|merge|filter|gpg)\.\S*(?:=|$)|^-c.*(?:hooksPath|sshCommand|pager|editor|fsmonitor)/,
  less: /^--lesskey-src(?:=.*)?$/,
  rsync: /^(?:-[A-Za-z]*e.*|--rsh(?:=.*)?|--rsync-path(?:=.*)?)$/,
};

// Whether a shell command reads its script from stdin: no -c, and either -s, /dev/stdin, `-`, or no script file.
function readsStdin(bin: string, w: string[]): boolean {
  if (!SHELL_RE.test(bin)) return false;
  const args = w.slice(1);
  let sFlag = false;
  // Options end at `--` or the first operand; what follows is the script file and its arguments, not options.
  for (let j = 0; j < args.length; j++) {
    const t = args[j]!;
    if (t === "--") return sFlag || args[j + 1] === undefined || STDIN_PATH.test(args[j + 1]!);
    if (t === "-") return true;
    if (t === "--rcfile" || t === "--init-file") {
      j++;
      continue;
    }
    if (t.startsWith("--")) continue;
    if (t.startsWith("-") || t.startsWith("+")) {
      // Only a -c group ends the stdin reading here: `dash +c -s` runs the string and then reads stdin too.
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(optNameGroup(bin, t)?.flags ?? t)) return false;
      if (/^-[A-Za-z]*s[A-Za-z]*$/.test(optNameGroup(bin, t)?.flags ?? t)) sFlag = true;
      // -o / +o / -O take an option name, anywhere in the cluster (zsh: only an o that ends the group, optNameGroup).
      if (/[oO]/.test(t)) j += optNameGroup(bin, t)?.values ?? (t.match(/[oO]/g) ?? []).length;
      continue;
    }
    return sFlag || STDIN_PATH.test(t);
  }
  return true;
}

// A body with its terminated heredoc bodies cut out, and those bodies keyed by the offset of the end of the line that
// opened them. A heredoc with no terminator, or past the cap, is left in place and the result is unsure.
function stripHeredocs(body: string): { text: string; docs: Map<number, string[]>; unsure: boolean } {
  const docs = new Map<number, string[]>();
  if (!/<<(?!<)/.test(body)) return { text: body, docs, unsure: false };
  const lines = body.split("\n");
  const out: string[] = [];
  let pos = 0;
  let count = 0;
  let unsure = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    out.push(line);
    let marks = [...line.matchAll(/(?<!<)<<(?!<)(-?)\s*(['"]?)([A-Za-z0-9_]+)\2/g)];
    // A mark after `((` is an arithmetic shift (`$((1 << A))`), not a heredoc: left in place and unsure.
    const arith = line.indexOf("((");
    if (marks.length > 0 && arith >= 0 && marks.some((m) => m.index > arith)) {
      unsure = true;
      marks = [];
    }
    if (marks.length > 0) {
      let j = i + 1;
      const bodies: string[] = [];
      let ok = true;
      for (const m of marks) {
        if (++count > 32) {
          ok = false;
          break;
        }
        const text: string[] = [];
        let found = false;
        for (; j < lines.length; j++) {
          const t = m[1] ? lines[j]!.replace(/^\t+/, "") : lines[j]!;
          if (t.trimEnd() === m[3]) {
            found = true;
            j++;
            break;
          }
          text.push(lines[j]!);
        }
        if (!found) {
          ok = false;
          break;
        }
        bodies.push(text.join("\n"));
      }
      if (ok) {
        docs.set(pos + line.length, bodies);
        i = j - 1;
      } else unsure = true;
    }
    pos += line.length + 1;
  }
  return { text: out.join("\n"), docs, unsure };
}

function movesRunCore(body: string, dirs: string[] = []): boolean {
  let hit = false;
  let cwd = "";
  // A fed or operand path is read as written and joined with the directory an earlier cd moved to.
  // A fed file is a shell body unless the consumer is a known interpreter that is not a shell.
  let fedShell = true;
  const fedBoth = (f: string): void => {
    fedDir(dirs, f, fedShell);
    if (cwd && f && !f.startsWith("/") && !f.startsWith("-")) {
      const j = joinDir(cwd, f);
      if (j === undefined) dirs.push(UNSURE);
      else fedDir(dirs, j, fedShell, cwd);
    }
  };
  // A body this large is not read command by command: every file is read.
  if (body.length > 200_000) {
    dirs.push(UNSURE);
    return true;
  }
  // Terminated heredoc bodies are cut out before the text is split into commands, and read by their command.
  const hd = stripHeredocs(body);
  body = hd.text;
  if (hd.unsure) dirs.push(UNSURE);
  let pipeText: string | undefined;
  let fedHit = false;
  let prev: string | undefined;
  let prevArgs: string[] = [];
  // A command substitution inside text (`echo "$(cd test && node setup.js)"`, backticks) runs its content.
  const subs = substitutions(body);
  if (subs === null) {
    // The scan cannot be sure: fail closed, and read every file (test and docs too).
    dirs.push(UNSURE);
    return true;
  }
  for (const inner of subs) if (movesRun(inner, dirs)) hit = true;
  let pos = 0;
  let pipeFiles: string[] = [];
  // Files a command wrote (`> build.js`, `tee build.js`) with the files that fed that stage, so a later command that
  // runs the written file reads the sources.
  const written = new Map<string, string[]>();
  // Heredoc text written to a file (`cat <<EOF > r.sh`), run later by name.
  const writtenText = new Map<string, string>();
  // Sources of commands that create files at names this scan does not follow (tar x, unzip, patch, git apply, cp into
  // a directory): a later shell or interpreter, or a path as the command, reads them.
  let produced: string[] = [];
  // An output process substitution (`cat test/x.sh > >(sh)`) is a consumer whose feed this scan does not follow.
  if (/>\(/.test(body)) {
    hit = true;
    dirs.push(UNSURE);
  }
  // A process substitution (`sh <(cat test/x.sh)`) feeds a command from a file: the files it names are read.
  // Only the text up to the last `)` can hold a close: a run of `<(` with none after it is not rescanned to the end each time.
  for (const m of body.slice(0, body.lastIndexOf(")") + 1).matchAll(/<\(([^)]*)\)/g)) {
    hit = true;
    // The command word counts when it is itself a path (`<(./test/gen.sh)`).
    words(m[1]!).forEach((t, q) => {
      if (!t.startsWith("-") && (q > 0 || t.includes("/"))) fedBoth(t);
    });
  }
  // A file sourced anywhere in the text, inside a quoted eval or sh -c string included, runs in this shell and may
  // sit under test/ or docs/: its directory is read.
  for (const m of body.matchAll(/(?:^|[\s;&|({'"`])(?:source|\.)\s+['"]?([^\s;&|)'"`]+)/g)) {
    hit = true;
    fedBoth(m[1]!);
  }
  for (const seg of shellSegments(body)) {
    // Whether a single `|` joins this command to the one before it.
    const at = body.indexOf(seg, pos);
    const piped = at < 0 || /(?:^|[^|])\|(?!\|)/.test(body.slice(pos, at));
    if (at >= 0) pos = at + seg.length;
    // Redirects are set off as words (`sh<x.sh`) and their operands are not arguments: `node < x.js` has none.
    const raw = words(spaceRedirects(seg));
    const noRedir: string[] = [];
    for (let q = 0; q < raw.length; q++) {
      if (/^\d*[<>]/.test(raw[q]!)) {
        if (/^\d*(?:<{1,3}-?|>>?|<>|[<>]&|>\|)$/.test(raw[q]!)) q++;
      } else noRedir.push(raw[q]!);
    }
    const w = noRedir;
    // Every file named anywhere in a pipeline: arguments and `<` operands of each stage.
    // A lone closing word (`}`, `fi`, `done`) between a group and its pipe does not end the pipeline.
    if (!piped && !/^(?:\}|fi|done|esac)$/.test(seg)) {
      pipeFiles = [];
      pipeText = undefined;
    }
    for (let q = 0; q < raw.length; q++) {
      const m = /^\d*<(?!<)(.*)$/.exec(raw[q]!);
      if (m) pipeFiles.push(m[1] || raw[q + 1] || "");
    }
    // The arguments of a network tool are addresses, not files.
    if (!/^(?:curl|wget|nc|ssh|scp|rsync|ftp|sftp|http|https)$/.test(runnerName((w[0] ?? "").replace(/^\\+/, "")))) for (const t of w.slice(1)) if (!t.startsWith("-")) pipeFiles.push(t);
    const local: string[] = [];
    if (moves(w, local)) hit = true;
    // Both the raw and the joined directory are recorded: the base may be wrong across a subshell or a popd.
    // Bounded: a body with hundreds of directory changes reads every file.
    if (dirs.length > 512 || cwd.split("/").length >= 64) {
      dirs.push(UNSURE);
      return true;
    }
    for (const d of local) {
      if (d === UNSURE || isFedMark(d)) dirs.push(d);
      else {
        const j = joinDir(cwd, d);
        if (j === undefined) dirs.push(UNSURE);
        else dirs.push(d, j);
      }
    }
    const first = w.find((t) => !/^(?:!|then|do|else|elif|if|while|until|\{|command|builtin)$/.test(t));
    if (first && CD_WORD.test(runnerName(first.replace(/^\\+/, ""))) && local[0] !== undefined) cwd = joinDir(cwd, local[0]) ?? cwd;
    // A shell that reads its script from a pipe (`echo 'cd sub && npm run build' | sh`) runs the producer's text.
    const b = runnerName((w[0] ?? "").replace(/^\\+/, ""));
    const un = unwrapSink(noRedir);
    const sb = runnerName((un.words[0] ?? "").replace(/^\\+/, ""));
    const isShell = SHELL_RE.test(sb);
    // Input of xargs is arguments (a list of files), not commands.
    fedShell = (isShell || !SINK_WORD.test(sb)) && !un.xargs;
    // `... | xargs bash -c` runs the piped text as the command string.
    const bare =
      readsStdin(sb, un.words) ||
      interpReadsStdin(sb, un.words) ||
      (un.xargs && isShell && un.words.slice(1).some((t) => /^-[A-Za-z]*c[A-Za-z]*$/.test(t)));
    // A program text that reads stdin itself (`node -e "eval(require('fs').readFileSync(0,'utf8'))"`) is a sink.
    const codeStdin = SINK_WORD.test(sb) && !bare && un.words.slice(1).some((t) => STDIN_CODE.test(t));
    if (codeStdin && prev !== undefined && !/^(?:echo|printf)$/.test(prev)) {
      hit = true;
      for (const t of pipeFiles) fedBoth(t);
    }
    // A script run by its path (`./scripts/setup.sh > /dev/null`) is run by whatever its first line names: read as a body.
    const head = un.words[0] ?? "";
    if (/^(?:\.\.?\/|[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)/.test(head) && !SINK_WORD.test(sb) && !PLAIN_CMDS.has(sb)) fedBoth(head);
    // A shell or interpreter given a script file runs it, whether or not the body was split into commands.
    if (SINK_WORD.test(sb) && !bare) {
      const operand = scriptOperand(sb, un.words);
      if (operand) fedBoth(operand);
    }
    if (bare && fedHit) hit = true;
    // A shell fed from a file (`sh < x.sh`) or by a producer that is not echo or printf with literal words
    // (`cat x.sh | sh`, `echo "$X" | sh`, `... | base64 -d | sh`) runs text that is not read here: widen.
    // The fed file may itself sit under test/ or docs/, so the scan is unsure and reads inert paths too.
    const redirSink = isShell || interpReadsStdin(sb, un.words) || (sb !== "" && !PLAIN_CMDS.has(sb) && !SINK_WORD.test(sb) && !RUNNERS.has(sb) && !CD_WORD.test(sb));
    if (redirSink && /<(?!<)/.test(seg)) {
      hit = true;
      for (let q = 0; q < raw.length; q++) {
        const m = /^\d*<(?!<)(.*)$/.exec(raw[q]!);
        if (m) fedBoth(m[1] || raw[q + 1] || "");
      }
    }
    // A pipe whose producer is not literal text feeds any consumer that is not a known plain command (`ash`,
    // `tsx`, `lua -`, `tclsh`, `env -S 'sh -s'`): the consumer is treated as a sink instead of being named.
    const consumer = un.lead;
    const classSink = piped && prev !== undefined && !/^(?:echo|printf)$/.test(prev) && !bare && (un.words.length === 0 ? noRedir.length > 0 : !PLAIN_CMDS.has(consumer) && !(SINK_WORD.test(consumer) && un.words[0] !== undefined && runnerName(un.words[0]) === consumer));
    if ((bare || classSink) && pipeText !== undefined) {
      // The literal text a producer stage got from a here-string runs in the consumer.
      hit = true;
      if (isShell || !SINK_WORD.test(sb)) {
        if (movesRun(pipeText, dirs)) hit = true;
      } else textRefs(pipeText, dirs);
    }
    if ((bare || classSink) && prev !== undefined) {
      if (!/^(?:echo|printf)$/.test(prev) || prevArgs.some((t) => /[$`]/.test(t))) {
        hit = true;
        if (/^(?:echo|printf)$/.test(prev)) dirs.push(UNSURE);
        else for (const t of pipeFiles) fedBoth(t);
      }
    }
    // A here-string hands its text to the consumer: a shell or interpreter runs it, so its text is read as a command line.
    for (let q = 0; q < raw.length; q++) {
      const m = /^\d*<<<(.*)$/.exec(raw[q]!);
      if (!m) continue;
      const text = m[1] || raw[q + 1] || "";
      // A here-string with an expansion on a stage that pipes on (`cat <<< "$(cat test/x.sh)" | sh`) is unsure.
      if (!redirSink) {
        if (/[$`]/.test(text) && at >= 0 && /^\s*\|(?!\|)/.test(body.slice(at + seg.length))) dirs.push(UNSURE);
        else pipeText = text;
        continue;
      }
      hit = true;
      if (!text || /[$`]/.test(text)) dirs.push(UNSURE);
      else if (isShell || !SINK_WORD.test(sb)) {
        if (movesRun(text, dirs)) hit = true;
      } else textRefs(text, dirs);
    }
    // Literal text piped into an interpreter that is not a shell is program text, not commands.
    if (bare && !isShell && SINK_WORD.test(sb) && prev !== undefined && /^(?:echo|printf)$/.test(prev)) {
      hit = true;
      textRefs(prevArgs.join(" "), dirs);
    }
    // Heredocs opened on this stage take their bodies in order (their text was cut out above). A body fed to a shell is
    // commands, to an interpreter program text; on a producer stage it flows on to the next stage or into a written file.
    let docText: string | undefined;
    const marks = (seg.match(/(?<!<)<<(?!<)/g) ?? []).length;
    if (marks > 0) {
      const le = at >= 0 ? body.indexOf("\n", at) : -1;
      const own = hd.docs.get(le < 0 ? body.length : le)?.splice(0, marks) ?? [];
      if (own.length < marks) dirs.push(UNSURE);
      else docText = own[own.length - 1];
    }
    if (docText !== undefined) {
      if (SINK_WORD.test(sb)) {
        hit = true;
        if (isShell) {
          if (movesRun(docText, dirs)) hit = true;
        } else textRefs(docText, dirs);
      } else pipeText = docText;
    }
    // Flags that load a file, and the script operand, in an unsplit body.
    if (SINK_WORD.test(sb)) for (const f of flagFiles(sb, un.words)) fedBoth(f.replace(/^(?:\.\/)+/, ""));
    // xargs turns its input lines into the arguments of a shell or interpreter (`echo test/x.sh | xargs sh`).
    if (un.xargs && SINK_WORD.test(sb)) {
      hit = true;
      if (prev === undefined) dirs.push(UNSURE);
      else if (/^(?:echo|printf)$/.test(prev) && !prevArgs.some((t) => /[$`]/.test(t))) for (const t of prevArgs) if (!t.startsWith("-")) fedBoth(t);
      else if (/^(?:echo|printf)$/.test(prev)) dirs.push(UNSURE);
      else for (const t of pipeFiles) fedBoth(t);
    }
    // find -exec, tar --to-command and a shell's --rcfile run a file or a program named by their arguments.
    const rp = RUNS_PROGRAM[un.lead];
    if (rp && w.some((t) => rp.test(t))) {
      hit = true;
      dirs.push(UNSURE);
    }
    if (isShell) {
      for (let q = 1; q < un.words.length; q++) {
        const t = un.words[q]!;
        if (t === "--rcfile" || t === "--init-file") fedBoth(un.words[q + 1] ?? "");
        else if (/^--(?:rcfile|init-file)=/.test(t)) fedBoth(t.slice(t.indexOf("=") + 1));
        else continue;
        hit = true;
      }
    }
    if (produced.length > 0 && (SINK_WORD.test(un.lead) || /^\.{0,2}\//.test(un.lead) || un.lead === "." || un.lead === "source")) {
      // The sources are read as files (not a widen): what they create is not followed.
      for (const f of produced) fedBoth(f.replace(/^(?:\.\/)+/, ""));
    }
    // A command that runs a file an earlier stage wrote reads the files that fed that stage.
    if (written.size > 0 && !PLAIN_CMDS.has(un.lead)) {
      for (const t of w) {
        const key = t.replace(/^(?:\.\/)+/, "");
        const tx = writtenText.get(key);
        if (tx !== undefined) {
          hit = true;
          if (movesRun(tx, dirs)) hit = true;
        }
        const src = written.get(key);
        if (!src) continue;
        hit = true;
        for (const f of src) fedBoth(f);
      }
    }
    for (let q = 0; q < raw.length; q++) {
      const m = /^\d*>>?\|?(?!&)(.*)$/.exec(raw[q]!);
      const name = m ? m[1] || raw[q + 1] || "" : "";
      if (name && !name.startsWith("/dev/")) {
        written.set(name.replace(/^(?:\.\/)+/, ""), pipeFiles.slice());
        if (docText !== undefined) writtenText.set(name.replace(/^(?:\.\/)+/, ""), docText);
        else if (pipeText !== undefined) writtenText.set(name.replace(/^(?:\.\/)+/, ""), pipeText);
      }
    }
    if (un.lead === "tee") {
      for (const t of w.slice(1)) {
        if (t.startsWith("-")) continue;
        written.set(t.replace(/^(?:\.\/)+/, ""), pipeFiles.slice());
        const tx = docText ?? pipeText;
        if (tx !== undefined) writtenText.set(t.replace(/^(?:\.\/)+/, ""), tx);
      }
    }
    {
      const args = w.slice(1);
      const t = un.lead;
      const extracts = (t === "tar" && (args.some((x) => /^-[A-Za-z]*x|^--(?:extract|get)$/.test(x) || x === "x") || /^[A-Za-z]*x[A-Za-z]*$/.test(args[0] ?? ""))) || /^(?:unzip|7z|7za|unrar|gunzip|bunzip2|unxz|cpio)$/.test(t) || t === "patch" || (t === "git" && args.some((x) => /^(?:apply|am|checkout|restore|stash|merge|cherry-pick|rebase|pull)$/.test(x)));
      if (extracts || /^(?:cp|mv|ln|install|rsync|ditto)$/.test(t)) {
        // Every non-flag operand counts (a destination or an option value is read as a file and found missing).
        for (const x of args) if (!x.startsWith("-")) produced.push(x);
        // patch -i FILE, git apply FILE, tar -xf FILE: the operands include the fed file.
        for (const x of raw) {
          const m = /^\d*<(?!<)(.*)$/.exec(x);
          if (m && m[1]) produced.push(m[1]);
        }
        if (produced.length > 64) {
          dirs.push(UNSURE);
          produced = produced.slice(0, 64);
        }
      }
    }
    // cp, mv and ln make the destination a copy of the sources.
    if (/^(?:cp|mv|ln|install|rsync)$/.test(un.lead)) {
      const args = w.slice(1).filter((t) => !t.startsWith("-"));
      if (args.length >= 2) {
        const dst = args[args.length - 1]!.replace(/^(?:\.\/)+/, "");
        written.set(dst, args.slice(0, -1));
      }
    }
    prev = b;
    prevArgs = w.slice(1);
    // The producer's words read as one command line (`echo cd test \; node setup.js | sh`).
    if (/^(?:echo|printf)$/.test(b) && movesRun(prevArgs.join(" "), dirs)) fedHit = true;
    for (const t of w.slice(1)) if (/\s/.test(t) && movesRun(t, dirs)) fedHit = true;
  }
  return hit;
}

// Extra arguments given to a package script reach the commands in its body: `npm run go -- -w sub` with
// `go: "npm run build"` runs `npm run build -w sub`. When the body names a runner or workspace tool, widen.
function scriptArgsMoveCore(ctx: Ctx, argv: string[]): boolean {
  const k = argv.findIndex((a) => RUNNERS.has(runnerName(a.replace(/^\\+/, ""))));
  if (k < 0) return false;
  const bin = runnerName(argv[k]!.replace(/^\\+/, ""));
  if (bin === "npx" || bin === "bunx" || bin === "corepack") {
    let n = k + 1;
    while (n < argv.length && argv[n]!.startsWith("-")) n++;
    return n < argv.length && scriptArgsMove(ctx, argv.slice(n));
  }
  const rest = argv.slice(k + 1).filter((a) => !BOOL_FLAGS.has(a));
  let n = rest.findIndex((a) => !a.startsWith("-"));
  if (n < 0) return false;
  if (RUN_SUB.has(rest[n]!) || (bin !== "npm" && rest[n] === "run")) n = rest.findIndex((a, j) => j > n && !a.startsWith("-"));
  const name = n >= 0 ? rest[n]! : "";
  const body = ctx.raw[["test", "t", "tst"].includes(name) && bin === "npm" ? "test" : name];
  if (typeof body !== "string" || rest.length <= n + 1) return false;
  return /(?:^|[\s;&|(`'"])(?:npm|pnpm|yarn|yarnpkg|pnpx|bun|bunx|npx|corepack|lerna|turbo|nx|rush|wsrun|cd|pushd|popd|sh|bash|zsh|dash|ksh|eval)(?![A-Za-z0-9_-])/.test(body);
}

// A named script runs; with --ignore-scripts its pre and post scripts do not.
function runNamed(ctx: Ctx, name: string, ignoring: boolean): void {
  const saved = ctx.ignoreHooks;
  ctx.ignoreHooks = ignoring;
  runScript(ctx, name, false);
  ctx.ignoreHooks = saved;
}

// A text re-built by the reading of the parent from words with a quote holds the legacy form `'a'\\''b'`, which a body read out of it misreads (an `env sh -c "node -e \"require('./x')\""`
// body reaches the stage pass with a stray backslash). Such a text is read as before, but a line unsplit inside it does not queue its own stage job from the misread text: the
// command that led to it (as the reading was given it, in the form it was written) is queued instead, and the stage pass reads that command's shell bodies as written.
function dispatch(ctx: Ctx, cmd: string): void {
  const legacy = ctx.legacyQ === true;
  ctx.legacyQ = false;
  const savedPlain = ctx.plainCmd;
  const savedOrigin = ctx.legacyOrigin;
  if (legacy) {
    if (!ctx.legacyText) ctx.legacyOrigin = savedPlain;
    ctx.legacyText = (ctx.legacyText ?? 0) + 1;
  } else if (!ctx.legacyText) ctx.plainCmd = { cmd, cwd: ctx.cwd, ignoreHooks: ctx.ignoreHooks, noEnvIgnore: ctx.noEnvIgnore };
  try {
    dispatchText(ctx, cmd);
  } finally {
    if (legacy) ctx.legacyText = (ctx.legacyText ?? 1) - 1;
    ctx.plainCmd = savedPlain;
    ctx.legacyOrigin = savedOrigin;
  }
}
function dispatchText(ctx: Ctx, cmd: string): void {
  if (ctx.hold) return;
  const argv = words(cmd);
  let i = 0;
  if (i < argv.length && ASSIGN.test(argv[i]!)) {
    // An assignment such as npm_config_workspace=sub or npm_config_prefix=sub moves the run to another package.
    // Every leading assignment is checked, not only the first.
    let j = 0;
    let ignoring: boolean | undefined;
    const deadNode = deadNodeOptions(argv);
    while (j < argv.length && ASSIGN.test(argv[j]!)) {
      if (deadNode && NODE_OPTS.test(argv[j]!)) {
        j++;
        continue;
      }
      if (IGNORE_ENV_ON.test(argv[j]!)) ignoring = true;
      else if (IGNORE_ENV_OFF.test(argv[j]!)) ignoring = false;
      // CDPATH changes where a later cd lands: read every file.
      if (UNSAFE_ENV.test(argv[j]!)) {
        ctx.widenInert = true;
        widenAll(ctx);
      }
      if (NODE_OPTS.test(argv[j]!)) ctx.widenInert = true;
      if (SPECIAL_ENV.test(argv[j]!)) widenAll(ctx);
      j++;
    }
    // The command after the assignments is read exactly as without them (cd, workspace flags, runners).
    if (j < argv.length) {
      const savedIgnore = ctx.ignoreHooks;
      if (ignoring !== undefined && !ctx.noEnvIgnore && binName(argv[j]!) === "npm") ctx.ignoreHooks = ignoring;
      dispatch(ctx, argv.slice(j).map((a) => reQuote(ctx, a)).join(" "));
      ctx.ignoreHooks = savedIgnore;
    }
    if (!ctx.hold) fail(ctx, "unresolved: env");
    return;
  }
  // `\cd`, `command cd` and `builtin cd` are the plain command.
  while (i < argv.length && (/^(?:command|builtin)$/.test(argv[i]!) || argv[i]!.startsWith("\\"))) {
    if (argv[i]!.startsWith("\\")) argv[i] = argv[i]!.slice(1);
    else i++;
  }
  // command -v / -V only looks the command up: it is read as before, with no bin of this package read for it.
  if (!ctx.noBinLookup && i > 0 && argv[i - 1] === "command" && wrapperLookup("command", argv[i] ?? "")) {
    underLookup(ctx, () => dispatch(ctx, cmd));
    return;
  }
  // A compound command's keywords (`if`, `then`, `do`, `fi` ...) are not commands: the command after one is read, and a bare
  // closing keyword runs nothing. Without this each of them was an unknown runner that widened and, with `[ -f x ]`
  // after `if`, held on the glob cap whatever changed.
  // `function f {` opens a function body like `f() {`: the command after it is read.
  while (i < argv.length) {
    if (/^(?:if|then|elif|else|do|while|until|!|\{)$/.test(argv[i]!)) i++;
    else if (argv[i] === "function" && i + 1 < argv.length) {
      // The body is read as a command too, and the line keeps its own reading (an unknown command word widens, as before).
      const rest = argv.slice(i + (argv[i + 2] === "()" ? 3 : 2));
      if (rest.length > 0 && ctx.depth < DEPTH) {
        // A function body runs when the function is called: a cd in it does not move the rest of the line.
        const cwd = ctx.cwd;
        ctx.depth++;
        dispatch(ctx, rest.map((a) => reQuote(ctx, a)).join(" "));
        ctx.depth--;
        ctx.cwd = cwd;
      }
      break;
    } else break;
  }
  // `command -p zsh -ocbases s.sh`, `command -- zsh ...`, `command -p command zsh ...` and `{ command zsh ...; }` run the shell the same as `zsh ...`: the flags of
  // `command` are skipped so the shell reads its own options.
  if (i < argv.length && (/^(?:command|builtin)$/.test(argv[i]!) || (i > 0 && /^(?:command|builtin)$/.test(argv[i - 1]!)))) {
    let k = i;
    while (k < argv.length && (/^(?:command|builtin)$/.test(argv[k]!) || /^-p+$|^--$/.test(argv[k]!))) k++;
    if (k > i && SHELL_RE.test(foldedBin(argv[k] ?? ""))) i = k;
    // `command -p sudo zsh -O x s.sh`: the wrapper after the flags is not read as the command word here, so a shell behind it holds every lane.
    else if (k > i && /^(?:sudo|doas|exec|env|nohup|time|nice|timeout|stdbuf|setsid|ionice|chroot|xargs)$/.test(binName(argv[k] ?? "")) && argv.slice(k + 1).some((w) => SHELL_RE.test(foldedBin(w)))) holdAll(ctx);
  }
  if (i >= argv.length || /^(?:fi|done|esac|\})$/.test(argv[i]!)) return;
  if (argv[i] === "[" || argv[i] === "test") return; // the test builtin runs nothing
  if (/^(?:export|declare|typeset|local|readonly)$/.test(argv[i]!)) {
    // An assignment builtin runs nothing: only the variables that change how a later command runs matter.
    for (let j = i + 1; j < argv.length; j++) {
      const a = argv[j]!.includes("=") ? argv[j]! : argv[j]! + "="; // `export LD_PRELOAD` marks an earlier assignment for export: the same name
      if (UNSAFE_ENV.test(a)) {
        ctx.widenInert = true;
        widenAll(ctx);
      }
      if (NODE_OPTS.test(a)) ctx.widenInert = true;
      if (SPECIAL_ENV.test(a)) widenAll(ctx);
    }
    return;
  }
  // One structural check on every command: a move or a script argument that may carry one widens first.
  const moved: string[] = [];
  // Once the scan was unsure the widen already reads everything: later commands need not be rescanned.
  if (!ctx.widenInert && (moves(argv, moved) || scriptArgsMove(ctx, argv))) {
    if (ctx.movedDirs.size >= 256 || ctx.cwd.split("/").length >= 64) ctx.widenInert = true;
    for (const d of moved) {
      if (d === UNSURE) {
        ctx.widenInert = true;
        continue;
      }
      if (isFedMark(d)) {
        readFed(ctx, d.slice(1), d.startsWith(FEDSH));
        continue;
      }
      const jr = joinDir(ctx.cwd, d);
      if (jr === undefined) ctx.widenInert = true;
      const r = jr ?? d;
      const n = normalize(r);
      const raw = normalize(d);
      if (raw) ctx.movedDirs.add(raw);
      if (n) ctx.movedDirs.add(n);
      if (CD_WORD.test(runnerName(argv.find((t) => !/^(?:!|then|do|else|elif|if|while|until|\{|command|builtin)$/.test(t))?.replace(/^\\+/, "") ?? ""))) ctx.cwd = n;
    }
    widenAll(ctx);
  }
  if (argv.some((a) => RUNNERS.has(runnerName(a)))) ctx.sawRunner = true;
  const bin = foldedBin(argv[i]!);
  // A shell behind a wrapper this reading does not step through (`chroot / zsh +O x s.sh`, `flock f zsh -ocbases s.sh`): a flag group of that shell that is read by its option names
  // differently from the old count may make it run a script file, so every lane holds.
  if (!SHELL_RE.test(bin) && renamedShellOperand(argv, i + 1)) holdAll(ctx);
  // One of the package's own bins runs its file: the command word (not a shell builtin), or the command of a package runner (npx tool,
  // pnpm exec tool, yarn tool, bun x tool). The bin's file is read as its own process; the word keeps its own reading too.
  const runnerLine = /^(?:npx|bunx|pnpx|npm|yarn|yarnpkg|pnpm|bun|corepack)$/.test(runnerName(bin));
  // A bin named like the runner itself (bin {npm: ...}) runs in its place: node_modules/.bin comes first on the scripts' PATH.
  const runPkgs: string[] = [];
  const runWords = runnerLine ? runnerCommand(argv, i, (n) => typeof ctx.raw[n] === "string", runPkgs) : [];
  if (!ctx.noBinLookup) {
    for (const w of runnerLine ? [argv[i]!, ...runWords] : SHELL_BUILTINS.has(argv[i]!) ? [] : [argv[i]!]) {
      for (const target of ownBinTargets(ctx, w)) readOwnBin(ctx, target);
    }
    // A runner whose command or package spec names the package itself (npx ., npm exec -- <own name>, npx -p . tool) runs its bins.
    // Its reads run from the package root, so they leave no read marks: the same file run later from another folder is read again.
    if ([...runWords, ...runPkgs].some((w) => selfTargets(ctx, w).length > 0)) readSelfTargets(ctx, ctx.self.targets);
  }
  // A replayed line: a package runner whose program or package is an unresolved word runs a package this read cannot name.
  if (inLoose && (runnerLine || RUN_ALL.test(bin)) && !ctx.noBinLookup && replayRunnerUnresolved(argv, i, (n) => typeof ctx.raw[n] === "string")) ctx.replayRunner = true;
  if (ctx.hold) return;
  // An unresolved command word may be any runner: every file is read, docs and tests included.
  if (bin.includes(UNRESOLVED) && !argv[i]!.includes("/")) {
    ctx.widenInert = true;
    widenAll(ctx);
  }
  i++;
  // A wrapper (env, nohup, time, sudo, nice, timeout, ...) runs the command after its own options: that command is
  // dispatched too (`env bash -c 'node test/x.js'`, `/usr/bin/env sh -c ...`), and the wrapper's own reading goes on.
  if ((WRAP_BINS.has(bin) || WRAPPER_SPEC[bin]) && argv.length > 1000) {
    // A wrapper line this long is not unwrapped layer by layer (each layer would reparse it): every file is read.
    ctx.widenInert = true;
    widenAll(ctx);
  } else if ((WRAP_BINS.has(bin) || WRAPPER_SPEC[bin]) && ctx.depth < DEPTH) {
    const un = unwrapSink(argv.slice(i - 1));
    const own = stripWrapper(argv.slice(i - 1));
    let inner = un.words;
    if (own && (inner.length >= argv.length - (i - 1) || own.length < inner.length)) inner = own;
    if (inner.length > 0 && inner.join("\u0000") !== argv.slice(i - 1).join("\u0000")) {
      ctx.depth++;
      const savedNoEnv = ctx.noEnvIgnore;
      if (bin !== "env") ctx.noEnvIgnore = true;
      const savedIg = ctx.ignoreHooks;
      if (bin === "env") {
        // env's own flags and assignments, in order: -i or -u clear the variable, an assignment sets it. The wrapper drops them from
        // the inner words, so the setting is carried here.
        const marks: string[] = [];
        for (let k = i; k < argv.length; k++) {
          const w = argv[k]!;
          if (ASSIGN.test(w)) marks.push(w);
          else if (w.startsWith("-")) {
            if (envClears([w, argv[k + 1] ?? ""])) marks.push("npm_config_ignore_scripts=");
            if (PREFIX_VALUE_FLAG.env!.test(w) && !w.includes("=")) k++;
          } else break;
        }
        const envIg = envIgnore(marks);
        if (envIg !== undefined && binName(inner[0]!) === "npm") ctx.ignoreHooks = envIg;
        else if (envClears(argv.slice(i))) ctx.ignoreHooks = false;
      }
      // command -v, sudo -l and the like only look the inner command up.
      // The words the unwrap stripped (when the inner words are the line's tail), each option read under the wrapper it follows.
      const tail = inner.length <= argv.length - i && argv.slice(argv.length - inner.length).join("\u0000") === inner.join("\u0000");
      const end = tail ? argv.length - inner.length : argv.length;
      let look = false;
      let cur = bin;
      for (let o = i; o < end; o++) {
        const w = argv[o]!;
        if (!w.startsWith("-")) {
          if (Object.hasOwn(WRAPPER_VALUE_OPTS, binName(w))) cur = binName(w);
          else if (!tail) break;
          continue;
        }
        if (w === "--") {
          if (!tail) break;
          continue;
        }
        if (wrapperLookup(cur, w)) look = true;
        else if (Object.hasOwn(WRAPPER_VALUE_OPTS, cur) && wrapperValueOpt(cur, w)) o++;
      }
      const run = () => dispatch(ctx, inner.map((a) => reQuote(ctx, a)).join(" "));
      if (look) underLookup(ctx, run);
      else run();
      ctx.noEnvIgnore = savedNoEnv;
      ctx.ignoreHooks = savedIg;
      ctx.depth--;
    }
  }
  // A command this does not know in front of a package runner (`dotenv -- npm run setup`, `flock /tmp/l npm run x`,
  // `./bin/wrap yarn run x`): the runner is dispatched from its own word, whatever the wrapper is.
  if (!RUNNERS.has(runnerName(bin)) && !SINK_WORD.test(bin) && !PLAIN_CMDS.has(bin) && !WRAP_BINS.has(bin) && !WRAPPER_SPEC[bin] && !/^(?:cd|pushd|popd|\.|source|echo|printf|true|false|:|test|\[|node-gyp|run-s|run-p|npm-run-all|lerna|turbo|nx|rush)$/.test(bin) && argv.length <= 200 && ctx.depth < DEPTH) {
    const k = argv.findIndex((a, q) => q >= i && RUNNERS.has(runnerName(a.replace(/^\\+/, ""))));
    if (k >= 0) {
      ctx.depth++;
      dispatch(ctx, argv.slice(k).map((a) => reQuote(ctx, a)).join(" "));
      ctx.depth--;
    }
  }
  // A package runner whose program is run-s, run-p or npm-run-all (`npx --yes run-s evil`, `pnpm dlx run-s evil`,
  // `yarn run-s evil`) runs the scripts of this package it names: they are followed, and the runner's own reading goes on.
  if (PKG_RUNNERS.test(runnerName(bin)) && ctx.depth < DEPTH) {
    const at = runsProgramAt(argv, i, runnerName(bin), (n) => typeof ctx.raw[n] === "string");
    if (at >= 0) {
      ctx.depth++;
      dispatchRuns(ctx, argv, at + 1);
      ctx.depth--;
    }
  }
  // node running the runner's own file: the names after the file are followed, and the file is read as any file node runs.
  // `npx node node_modules/.bin/run-s evil` is node run through a package runner: the node word is found as run-s is.
  const viaPkg = PKG_RUNNERS.test(runnerName(bin)) ? runsProgramAt(argv, i, runnerName(bin), (n) => typeof ctx.raw[n] === "string", /^(?:node|nodejs)$/) : -1;
  if ((bin === "node" || bin === "nodejs" || viaPkg >= 0) && ctx.depth < DEPTH) {
    const at = nodeRunsAt(argv, viaPkg >= 0 ? viaPkg + 1 : i);
    if (at >= 0) {
      ctx.depth++;
      dispatchRuns(ctx, argv, at + 1);
      ctx.depth--;
    }
  }
  // A directory change leaves this package whatever the target resolves to.
  if (bin === "cd" || bin === "pushd" || bin === "popd") {
    // Once the scan was unsure the widen already reads everything.
    if (!ctx.widenInert) widenAll(ctx);
    return;
  }
  if (WORKSPACE_TOOLS.has(bin) || ((bin === "npx" || bin === "bunx" || bin === "corepack") && WORKSPACE_TOOLS.has(runnerName(argv[i] ?? "")))) widenAll(ctx);
  if (bin === "echo" || bin === "true" || bin === ":") return;
  if (bin === "node" || bin === "nodejs") {
    const before = ctx.rootRuns;
    ctx.rootRuns = true;
    try {
      dispatchNode(ctx, argv, i);
    } finally {
      ctx.rootRuns = before;
    }
    return;
  }
  if (bin === "node-gyp") {
    // Any argument, including `rebuild`, is not a form we model. The gyp bytes
    // are still the file node-gyp reads.
    ctx.sawNodeGyp = true;
    if (i < argv.length) fail(ctx, "unresolved: node-gyp");
    return;
  }
  // A shell's body is also read with the shared option-aware pick, when it is not the one dispatchSh ran: `sh -c - 'body'`, the value of
  // mksh's -T (`mksh -c -T tty 'body'`, `mksh -T tty -c 'body'`), and fish's -c and --command. fish keeps the reading an unknown command gets below.
  const ran = SHELL_RE.test(bin) ? dispatchSh(ctx, argv, i) : undefined;
  if ((SHELL_RE.test(bin) || bin === "fish") && ctx.depth < DEPTH) {
    const body = shellBodies(argv.slice(i - 1), true)?.[0];
    if (body !== undefined && body !== ran && !ctx.hold) {
      ctx.depth++;
      runBody(ctx, body);
      ctx.depth--;
    }
  }
  if (SHELL_RE.test(bin)) return;
  // `corepack npm exec run-s evil` runs the command after exec as `npm exec run-s evil` does, also past flags (`corepack --opt npm --cache /tmp
  // exec run-s evil`), a bare `--` before exec, and for pnpm and yarn: the line without corepack and its own flags is dispatched, so it gets the
  // reading the plain runner gets. The run goes on to the unknown-runner reading below, as it did, so nothing it held before is released.
  if (bin === "corepack" && ctx.depth < DEPTH) {
    let c = i;
    while (c < argv.length && argv[c]!.startsWith("-") && argv[c] !== "--") c++;
    const pm = runnerName(argv[c] ?? "");
    if (/^(?:npm|pnpm|yarn)$/.test(pm) && argv.slice(c + 1).some((a) => a === "exec" || a === "x")) {
      const rest = argv.slice(c + 1);
      // `npm -- exec ...` runs exec: a `--` that follows only flags is dropped.
      const dd = rest.indexOf("--");
      if (dd >= 0 && /^(?:exec|x)$/.test(rest[dd + 1] ?? "") && rest.slice(0, dd).every((a) => a.startsWith("-"))) rest.splice(dd, 1);
      // `npm exec cd sub` runs the cd in a child: the directory the reader is in stays.
      const cwd = ctx.cwd;
      ctx.depth++;
      dispatch(ctx, [pm, ...rest].map((a) => reQuote(ctx, a)).join(" "));
      ctx.depth--;
      ctx.cwd = cwd;
    }
  }
  if (bin === "npm") {
    // Every argument before a bare `--` is checked, so a flag value cannot hide a later workspace flag.
    // npm reads a flag wherever it sits before `--`, and accepts unique prefixes (`--prefi`) and joined short
    // options (`-sw`), so any flag that is not a known quiet one widens, in every position.
    // `npm exec` takes its own `-c`, `--call`, `-p` and `--package`, so it is read before the flag rule.
    // `npm -- exec run-s evil` runs exec: a `--` that follows only flags is dropped (as in the corepack branch above).
    const d0 = argv.indexOf("--", i);
    const av = d0 >= 0 && /^(?:exec|x)$/.test(argv[d0 + 1] ?? "") && flagsOnly(argv.slice(i, d0)) ? argv.filter((_, j) => j !== d0) : argv;
    const ex = av.findIndex((a, j) => j >= i && (a === "exec" || a === "x") && flagsOnly(av.slice(i, j)));
    const dd = av.indexOf("--");
    if (ex >= 0 && (dd < 0 || dd > ex)) {
      // `npm exec cd sub` runs the cd in a child: the directory the reader is in stays.
      const cwd = ctx.cwd;
      npmExec(ctx, av, i, ex);
      ctx.cwd = cwd;
      // A dropped `--` only adds this reading: the original line goes on to the reading it had, so a changed inert file stays held.
      if (av === argv) return;
    }
    if (npmFlagWidens(argv, i)) {
      widenAll(ctx);
      // A workspace or prefix flag may run another package's script, which the widen covers, and may name this
      // package (`--prefix .`), so the root's own script is read too: the flags are dropped and the rest dispatched.
      const dd2 = argv.indexOf("--");
      if (ctx.depth >= DEPTH) {
        ctx.widenInert = true;
        widenAll(ctx);
        fail(ctx, "unresolved: script depth");
        return;
      }
      // The unknown flags are dropped and the rest is dispatched, once with the next word kept and once with it
      // taken as the flag's value (a flag with no `=` may take a value).
      const end = dd2 < 0 ? argv.length : dd2;
      // `npm version -w a` and `npm pack --workspaces` run the lifecycle scripts of the workspaces and of this package.
      const lifeSub = argv.slice(i, end).find((t) => t === "version" || t === "pack");
      if (lifeSub && argv.slice(i, end).some((t) => NPM_WORKSPACE_WIDEN.test(t)) && !(flagIgnore(argv.slice(i, end)) ?? !!ctx.ignoreHooks)) {
        for (const name of NPM_LIFECYCLE[lifeSub] ?? []) runScript(ctx, name, true);
      }
      const strip = (takesValue: boolean): string[] => {
        const out: string[] = [];
        for (let q = i; q < argv.length; q++) {
          const t = argv[q]!;
          const nm = t.indexOf("=") > 0 ? t.slice(0, t.indexOf("=")) : t;
          if (q < end && t.startsWith("-") && t !== "-" && !(BOOL_FLAGS.has(nm) || NPM_QUIET_FLAGS.has(nm))) {
            if ((takesValue || VALUE_FLAGS.has(nm)) && !t.includes("=") && q + 1 < end) q++;
            continue;
          }
          out.push(t);
        }
        return out;
      };
      const keepNext = strip(false);
      const dropNext = strip(true);
      ctx.depth++;
      const savedIgnore = ctx.ignoreHooks;
      ctx.ignoreHooks = flagIgnore(argv.slice(i, end)) ?? savedIgnore; // the flag is dropped from the line, not its meaning
      for (const rest of [keepNext, dropNext]) dispatch(ctx, ["npm", ...rest].map((a) => reQuote(ctx, a)).join(" "));
      ctx.ignoreHooks = savedIgnore;
      ctx.depth--;
      return;
    }
    const ddIgnore = argv.indexOf("--");
    const ignoreNow = flagIgnore(argv.slice(i, ddIgnore < 0 ? argv.length : ddIgnore)) ?? !!ctx.ignoreHooks;
    const sub = readWord(ctx, argv, i);
    if (!sub) {
      // A flag no form here models may move the run to another package or take the next word as its value.
      ctx.widenInert = true;
      widenAll(ctx);
      return;
    }
    if (!sub.word) {
      widenAll(ctx);
      if (!ctx.hold) fail(ctx, "unresolved: runner");
      return;
    }
    if (RUN_SUB.has(sub.word)) {
      const name = readWord(ctx, argv, sub.i + 1);
      if (!name) {
        ctx.widenInert = true;
        widenAll(ctx);
        return;
      }
      if (!name.word) {
        // A bare `npm run` only lists the scripts; an argument naming an unresolved expansion may be any script.
        if (argv.slice(sub.i + 1).some((a) => a.includes(UNRESOLVED))) {
          ctx.widenInert = true;
          widenAll(ctx);
        }
        if (!ctx.hold) fail(ctx, "unresolved: script");
        return;
      }
      runNamed(ctx, name.word, ignoreNow);
      return;
    }
    if (sub.word === "test" || sub.word === "t" || sub.word === "tst") {
      runNamed(ctx, "test", ignoreNow);
      return;
    }
    if (sub.word === "start") {
      runNamed(ctx, "start", ignoreNow);
      return;
    }
    if (sub.word === "stop") {
      runNamed(ctx, "stop", ignoreNow);
      return;
    }
    if (sub.word === "restart") {
      restart(ctx);
      return;
    }
    // `npm it`, `npm pack` and the like run lifecycle scripts without naming them: those scripts are read as named ones, unless
    // --ignore-scripts switches them off.
    if (!ignoreNow && npmLifecycleApplies(sub.word, argv.slice(sub.i + 1))) for (const name of NPM_LIFECYCLE[sub.word] ?? []) runScript(ctx, name, true);
    else for (const name of NPM_RUNS_NAMED[sub.word] ?? []) runNamed(ctx, name, true);
    if (sub.word.includes(UNRESOLVED)) ctx.widenInert = true;
    widenAll(ctx);
    fail(ctx, "unresolved: runner");
    return;
  }
  if (bin === "yarn" || bin === "pnpm" || bin === "bun") {
    // Forms that run a script of another workspace package or another directory. Those scripts are not
    // modeled here, so the whole package surface is reached. Every argument before a bare `--` is checked,
    // so a flag value cannot hide a later widening flag.
    const widen = WORKSPACE_WIDEN[bin];
    for (let j = i; j < argv.length && argv[j] !== "--"; j++) {
      if (widen.test(argv[j]!)) {
        widenAll(ctx);
        // `yarn --cwd . evil` and `pnpm -C . evil` at the package root run this package's script: the run is read without the flag too.
        const n = selfDirFlag(ctx, bin, argv, j);
        if (n > 0 && ctx.depth < DEPTH && argv.length <= 200) {
          const cwd = ctx.cwd;
          ctx.depth++;
          dispatch(ctx, [...argv.slice(i - 1, j), ...argv.slice(j + n)].map((a) => reQuote(ctx, a)).join(" "));
          ctx.depth--;
          ctx.cwd = cwd;
        }
        return;
      }
    }
    const sub = readWord(ctx, argv, i);
    if (!sub) {
      // A flag no form here models (`yarn run -T`, `pnpm --dir-like` options) may move the run to another
      // package or take the next word as its value.
      ctx.widenInert = true;
      widenAll(ctx);
      return;
    }
    // `yarn setup` and `pnpm test` run the script of that name when one exists.
    if (sub.word && sub.word !== "run" && sub.word !== "run-script" && !pathLikeWord(sub.word) && !RUNNER_BUILTINS.has(sub.word) && typeof ctx.raw[sub.word] === "string") {
      runScript(ctx, sub.word, false);
      return;
    }
    if (sub.word !== "run" && sub.word !== "run-script") {
      if (!ctx.hold) fail(ctx, "unresolved: runner");
      // A subcommand named by an unresolved expansion may be a script of the package.
      if (sub.word !== undefined && sub.word.includes(UNRESOLVED)) {
        ctx.widenInert = true;
        widenAll(ctx);
      }
      if (sub.word === undefined) {
        widenAll(ctx);
        return;
      }
      // dlx fetches remote code, so no named file makes it resolved.
      if (sub.word === "dlx" || (bin === "bun" && sub.word === "x")) widenAll(ctx);
      // A file (`bun ./x.ts`) is followed like node; exec widens when no file resolves.
      // Other builtins (install, add, ...) keep their old handling.
      else if (pathLikeWord(sub.word)) closeUnknownRunner(ctx, argv, sub.i);
      else if (sub.word === "exec" || sub.word === "x") closeUnknownRunner(ctx, argv, sub.i + 1);
      return;
    }
    const name = readWord(ctx, argv, sub.i + 1);
    if (!name) {
      ctx.widenInert = true;
      widenAll(ctx);
      return;
    }
    if (!name.word) {
      if (argv.slice(sub.i + 1).some((a) => a.includes(UNRESOLVED))) ctx.widenInert = true;
      widenAll(ctx);
      if (!ctx.hold) fail(ctx, "unresolved: script");
      return;
    }
    // `bun run ./x.ts` runs that file unless a script of exactly that name exists, which wins.
    if (bin === "bun" && pathLikeWord(name.word) && typeof ctx.raw[name.word] !== "string") {
      closeUnknownRunner(ctx, argv, name.i);
      return;
    }
    runScript(ctx, name.word, false);
    return;
  }
  if (bin === "run-s" || bin === "run-p" || bin === "npm-run-all") {
    dispatchRuns(ctx, argv, i);
    return;
  }
  if (bin === "npx" || bin === "bunx") {
    // The call string of `npx -c '...'` (or `--cal`, `-yc`) is a shell body. It is read two ways: an option that takes a value
    // (`--shell sh`, `--node-options "-r x"`) skipped with its value unless that word is itself an option, and skipped with its next
    // word whatever it is (`--cache -c -c body`). A shell given by path (`--shell=./x.sh`) is a file of the package that runs.
    const calls = new Set<string>();
    const shells = new Set<string>();
    for (const always of [false, true]) {
      for (let j = i; j < argv.length && argv[j] !== "--" && argv[j]!.startsWith("-"); j++) {
        const flag = /^--[\w-]+/.exec(argv[j]!)?.[0];
        if (flag !== undefined && (NPX_VALUE_FLAGS.test(flag) || (bin === "bunx" && BUNX_VALUE_FLAGS.test(flag)))) {
          const eq = argv[j]!.indexOf("=");
          const value = eq >= 0 ? argv[j]!.slice(eq + 1) : argv[j + 1];
          if ((flag === "--shell" || flag === "--script-shell") && value?.includes("/")) shells.add(value);
          if (eq < 0 && (always || !argv[j + 1]?.startsWith("-"))) j++;
          continue;
        }
        const ef = execFlag(argv[j]!);
        if (ef?.kind === "call") {
          const call = ef.value ?? argv[j + 1];
          if (call !== undefined) calls.add(call);
          break;
        }
        if (ef?.kind === "package" && ef.value === undefined) j++;
      }
    }
    for (const call of calls) {
      if (ctx.depth < DEPTH) {
        ctx.depth++;
        runBody(ctx, call);
        ctx.depth--;
      } else {
        ctx.widenInert = true;
        widenAll(ctx);
      }
    }
    for (const sh of shells) {
      if (ctx.depth < DEPTH) {
        ctx.depth++;
        dispatch(ctx, reQuote(ctx, sh));
        ctx.depth--;
      } else {
        ctx.widenInert = true;
        widenAll(ctx);
      }
    }
  }
  if (bin === "npx" || bin === "corepack") {
    // `npx pnpm -C sub build` runs a script of another package through the wrapped runner.
    const inner = argv.slice(i).findIndex((a) => ["npm", "yarn", "pnpm", "bun"].includes(runnerName(a)));
    if (inner >= 0) {
      const wrapped = runnerName(argv[i + inner]!) as "npm" | "yarn" | "pnpm" | "bun";
      const rx = wrapped === "npm" ? NPM_WORKSPACE_WIDEN : WORKSPACE_WIDEN[wrapped];
      for (let j = i + inner + 1; j < argv.length && argv[j] !== "--"; j++) {
        if (rx.test(argv[j]!)) {
          widenAll(ctx);
          return;
        }
      }
    }
    // Only a wrapped runner that names a script of this package re-dispatches to it.
    // Every other form keeps the unknown-runner reach below.
    const named = wrappedScript(ctx, argv, i);
    if (named !== undefined) {
      runScript(ctx, named, false);
      return;
    }
  }
  if (bin === "prebuild-install" || bin === "node-pre-gyp") {
    ctx.reachGyp = true;
    fail(ctx, "unresolved: runner");
    return;
  }
  if (bin === "node-gyp-build" || bin === "node-gyp-build-optional-packages") {
    closePrebuilds(ctx, argv, i);
    return;
  }
  if (bin === "node-gyp-build-optional") {
    closeOptionalPrebuilds(ctx, argv, i);
    return;
  }
  if (bin === "patch-package") {
    closePatches(ctx, argv, i);
    return;
  }
  // prebuild-install and node-pre-gyp already returned. They download; they do not widen.
  // node already returned and keeps named files plus the require walk.
  // A sourced file runs in this shell, from the directory an earlier cd moved to.
  if ((bin === "." || bin === "source") && argv[i]) readFed(ctx, argv[i] === "--" && argv[i + 1] ? argv[i + 1]! : argv[i]!, true);
  // A script run by its path is read as a body (what its first line names runs it).
  if (/^(?:\.\.?\/|[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)/.test(argv[i - 1] ?? "") && bin !== "npx" && bin !== "bunx") readFed(ctx, argv[i - 1]!, true);
  // `npx node .` runs the root as a module through the runner, as `node .` does.
  const rootBefore = ctx.rootRuns;
  if ((bin === "npx" || bin === "bunx" || bin === "corepack") && /^(?:node|nodejs)$/.test(runnerExecutable(argv, i))) ctx.rootRuns = true;
  try {
    closeUnknownRunner(ctx, argv, i);
  } finally {
    ctx.rootRuns = rootBefore;
  }
  // A package runner fetches or resolves a package, so a local file named among its
  // arguments does not make the run resolved, as with dlx.
  // `-p`/`--package` fetches a package onto PATH for the named file, so it always widens.
  if ((bin === "bunx" || bin === "npx" || bin === "corepack") && (argv.slice(i).some((a) => a === "-p" || a === "--package" || a.startsWith("--package=") || (a.startsWith("-p") && !a.startsWith("--") && a.length > 2)) || !localEntry(argv[i] ?? ""))) widenAll(ctx);
  fail(ctx, `unresolved: runner ${bin}`);
}

const RUNNER_CONFIGS = new Set([".npmrc", ".yarnrc.yml", ".yarnrc", "pnpm-workspace.yaml", ".pnpmfile.cjs", "bunfig.toml", ".pnp.cjs", ".pnp.loader.mjs", ".env", ".env.yarn", ".env.local", ".env.development", ".env.production", ".env.test"]);
const PREBUILD_DIRS = ["prebuilds", "build/Release", "build/Debug"];
const PATCH_BOOL = new Set(["--error-on-fail", "--error-on-warn", "--reverse", "--partial", "--use-yarn"]);

function underDir(logical: string, dir: string): boolean {
  return logical === dir || logical.startsWith(`${dir}/`);
}

// node-gyp-build's published bin treats argv[2] as a shell command, not a directory.
// Zero arguments close over a local prebuild. npm still compiles binding.gyp when
// the prebuild is for another platform, or when it synthesizes `node-gyp rebuild`,
// so the gyp bytes stay in the surface either way.
function closePrebuilds(ctx: Ctx, argv: string[], i: number): void {
  if (i < argv.length) {
    fail(ctx, "unresolved: runner");
    return;
  }
  for (const logical of ctx.logical.keys()) {
    if (!PREBUILD_DIRS.some((p) => underDir(logical, p))) continue;
    addLogical(ctx, logical);
  }
  ctx.sawNodeGyp = true;
}

// node-gyp-build-optional's bin exits before a build. One directory argument stays closed.
function closeOptionalPrebuilds(ctx: Ctx, argv: string[], i: number): void {
  const rest = argv.slice(i);
  if (rest.length > 1 || rest.some((a) => a.startsWith("-") || /[*?[]/.test(a))) {
    fail(ctx, "unresolved: runner");
    return;
  }
  let base = "";
  if (rest.length === 1) {
    base = normalize(rest[0] ?? "");
    if (badPath(base)) {
      fail(ctx, "unresolved: path");
      return;
    }
  }
  const prefixes = PREBUILD_DIRS.map((p) => (base ? `${base}/${p}` : p));
  for (const logical of ctx.logical.keys()) {
    if (prefixes.some((p) => underDir(logical, p))) addLogical(ctx, logical);
  }
  ctx.sawNodeGyp = true;
}

// patch-package with no package name applies files under patches/ (or one relative --patch-dir).
// A package name creates a patch. That path is not the apply set.
function closePatches(ctx: Ctx, argv: string[], i: number): void {
  let dir = "patches";
  for (let j = i; j < argv.length; j++) {
    const a = argv[j]!;
    if (PATCH_BOOL.has(a)) continue;
    let rel: string | undefined;
    if (a === "--patch-dir") {
      const next = argv[++j];
      if (next === undefined || next.startsWith("-")) {
        ctx.widenInert = true;
        widenAll(ctx);
        fail(ctx, "unresolved: runner");
        return;
      }
      rel = next;
    } else if (a.startsWith("--patch-dir=")) rel = a.slice("--patch-dir=".length);
    else {
      // A package name creates a patch (nothing that runs); a flag this does not model, or an unresolved word, anywhere among the
      // arguments may run any file.
      const rest = argv.slice(j).filter((w) => !PATCH_BOOL.has(w));
      if (rest.some((w) => w.startsWith("-") || w.includes(UNRESOLVED))) {
        ctx.widenInert = true;
        widenAll(ctx);
      }
      fail(ctx, "unresolved: runner");
      return;
    }
    const logical = normalize(rel);
    if (!logical || badPath(logical) || /[*?[]/.test(logical) || logical.includes(UNRESOLVED)) {
      ctx.widenInert = true;
      widenAll(ctx);
      fail(ctx, "unresolved: runner");
      return;
    }
    dir = logical;
  }
  for (const logical of ctx.logical.keys()) if (underDir(logical, dir)) addLogical(ctx, logical);
}

function gypStringVars(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const block of text.matchAll(/['"]variables['"]\s*:\s*\{([^{}]*)\}/g)) {
    for (const pair of (block[1] ?? "").matchAll(/['"]([A-Za-z0-9_]+)['"]\s*:\s*['"]([^'"]*)['"]/g)) {
      out.set(pair[1] ?? "", pair[2] ?? "");
    }
  }
  return out;
}

function substGypVars(cmd: string, vars: Map<string, string>): string {
  return cmd.replace(/<\(([A-Za-z0-9_]+)\)/g, (full, name: string) => vars.get(name) ?? full);
}

function isGypName(logical: string): boolean {
  const base = logical.slice(logical.lastIndexOf("/") + 1).toLowerCase();
  return base.endsWith(".gyp") || base.endsWith(".gypi");
}

function joinLogical(baseFile: string, rel: string): string {
  const dir = baseFile.includes("/") ? baseFile.slice(0, baseFile.lastIndexOf("/")) : "";
  const parts = (dir ? `${dir}/${rel}` : rel).split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") return "";
    out.push(part);
  }
  return out.join("/");
}

function quotedKey(text: string, key: string): boolean {
  return new RegExp(`['"]${key}['"]\\s*:`).test(text);
}

function takeList(text: string, key: string): string[] | null | undefined {
  if (!quotedKey(text, key)) return undefined;
  const matches = [...text.matchAll(new RegExp(`['"]${key}['"]\\s*:\\s*\\[([^\\]]*)\\]`, "g"))];
  if (matches.length === 0) return null;
  const out: string[] = [];
  for (const m of matches) {
    const inner = m[1] ?? "";
    const parts = [...inner.matchAll(/['"]([^'"]*)['"]/g)].map((x) => x[1] ?? "");
    if (inner.replace(/['"][^'"]*['"]/g, "").replace(/[\s,]/g, "")) return null;
    out.push(...parts);
  }
  return out;
}

function stripBang(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const at = text[i + 2] === "@";
    if (text[i] === "<" && text[i + 1] === "!" && (text[i + 2] === "(" || (at && text[i + 3] === "("))) {
      let j = i + (at ? 4 : 3);
      let depth = 1;
      for (; j < text.length && depth > 0; j++) {
        if (text[j] === "(") depth++;
        else if (text[j] === ")") depth--;
      }
      if (depth !== 0) out += text[i];
      else {
        i = j - 1;
        continue;
      }
    }
    out += text[i] ?? "";
  }
  return out;
}

// `<(`, `>(`, and `^(` are expansions. `<!(` and `<!@(` are not: the `(` there does not follow `<`, `>`, or `^`.
function gypVar(text: string): boolean {
  for (let i = 0; i < text.length - 1; i++) {
    const c = text[i]!;
    if ((c === "<" || c === ">" || c === "^") && text[i + 1] === "(") return true;
  }
  return false;
}

// A single action word may be `<!(node evil.js)` or `<!@(...)`. The space sits inside the
// substitution, which gypCommands already closed. Any other space is not one argv word.
function bangArg(arg: string): boolean {
  return /^<!\([^)]*\)$/.test(arg) || /^<!@\([^)]*\)$/.test(arg);
}

function scanGyp(ctx: Ctx, logical: string, seen: Set<string>): void {
  if (ctx.hold) return;
  const key = ctx.logical.get(logical);
  if (!key || seen.has(key)) return;
  seen.add(key);
  const text = dec.decode(ctx.bytes.get(key));
  // An expansion we do not model is not a reason to skip the rest of the file.
  // The gyp bytes themselves are compared, and a resolved action is still closed.
  if (text.replace(/<!@/g, "").includes("<@") || stripBang(text).includes("<!")) fail(ctx, "unresolved: gyp");
  if (gypVar(text)) fail(ctx, "unresolved: gyp");
  const saved = ctx.fromGyp;
  ctx.fromGyp = true;
  const gypVars = gypStringVars(text);
  for (const cmd of gypCommands(text)) {
    const body = substGypVars(cmd, gypVars);
    runBody(ctx, body);
  }
  const includes = takeList(text, "includes");
  if (includes === null) fail(ctx, "unresolved: gyp");
  else if (includes) {
    for (const inc of includes) {
      if (ctx.hold) break;
      const next = joinLogical(logical, inc);
      if (!next || badPath(next) || /[*?[]/.test(next) || !ctx.logical.has(next)) {
        fail(ctx, "unresolved: gyp");
        break;
      }
      const incKey = ctx.logical.get(next)!;
      ctx.files.add(incKey);
      ctx.gypFiles.add(incKey);
      scanGyp(ctx, next, seen);
    }
  }
  // `action` under rules or postbuilds is the same command list. `action_name` is not.
  const found = [...text.matchAll(/['"]action['"]\s*:\s*\[([^\]]*)\]/g)];
  if (quotedKey(text, "action") && found.length === 0) fail(ctx, "unresolved: gyp");
  for (const m of found) {
    if (ctx.hold) break;
    const inner = m[1] ?? "";
    if (inner.replace(/['"][^'"]*['"]/g, "").replace(/[\s,]/g, "")) {
      fail(ctx, "unresolved: gyp");
      break;
    }
    const argv = [...inner.matchAll(/['"]([^'"]*)['"]/g)].map((x) => x[1] ?? "");
    if (argv.length === 0 || argv.some((a) => /\s/.test(a) && !bangArg(a))) {
      fail(ctx, "unresolved: gyp");
      break;
    }
    const cmd = argv.join(" ");
    if (cmd.includes("<!") || cmd.includes("<@")) continue;
    dispatch(ctx, cmd);
  }
  ctx.fromGyp = saved;
}

function parseJson(bytes: Uint8Array | undefined): Record<string, unknown> | undefined {
  if (!bytes) return undefined;
  try {
    const v = JSON.parse(dec.decode(bytes)) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
    return v as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

// An archive with no root manifest has one leading directory to strip. Only the npm-style `package/` (every entry under it) or a single first directory whose own
// package.json proves it is the package root is stripped. Any other layout has no scope the scan can tell: when guessing a prefix would make a manifest or a
// binding.gyp appear at the root, or put two paths on one, it holds instead of merging the directories into one package.
function indexFiles(files: FileMap): { logical: Map<string, string>; manifest?: string; gyp?: string; foldClash: boolean; scopeUnclear: boolean } {
  const logical = new Map<string, string>();
  const put = (logicalPath: string, orig: string) => {
    if (!logical.has(logicalPath)) logical.set(logicalPath, orig);
  };
  let scopeUnclear = false;
  if (files.has("package.json")) {
    for (const k of files.keys()) put(k, k);
  } else {
    const dirs = new Set<string>();
    for (const k of files.keys()) {
      const slash = k.indexOf("/");
      if (slash >= 0) dirs.add(k.slice(0, slash));
    }
    const only = dirs.size === 1 ? [...dirs][0]! : "";
    const strip = dirs.size === 0 ? "" : only === "package" || (only !== "" && files.has(`${only}/package.json`)) ? only : undefined;
    let clash = false;
    let surfaced = false;
    for (const k of files.keys()) {
      const slash = k.indexOf("/");
      const at = slash < 0 || (strip !== undefined && k.slice(0, slash) !== strip) ? k : k.slice(slash + 1);
      if (logical.has(at)) clash = true;
      if (strip === undefined && slash >= 0 && /^(package\.json|binding\.gyp)$/i.test(at)) surfaced = true;
      put(at, k);
    }
    // With the prefix resolved a clash can only be a root file against a file inside the prefix: the root file shadows it, so that holds too.
    // A first directory of ".", or a manifest or binding.gyp left below the root once the prefix is guessed (package/package/, a backslash path, one directory too deep), is a layout
    // the scan cannot tell either: with no root manifest or binding.gyp the view would be empty and nothing would hold.
    let atRoot = false;
    let deep = false;
    for (const k of logical.keys()) {
      if (/^(package\.json|binding\.gyp)$/i.test(k)) atRoot = true;
      else if (/(^|[\\/])(package\.json|binding\.gyp)$/i.test(k)) deep = true;
    }
    scopeUnclear = clash || (strip === undefined && surfaced) || dirs.has(".") || (!atRoot && deep);
  }
  let gyp: string | undefined;
  for (const [logicalPath, orig] of logical) {
    if (!logicalPath.includes("/") && logicalPath.toLowerCase() === "binding.gyp") {
      gyp = orig;
      break;
    }
  }
  const rootFolds = [...logical.keys()].filter((k) => !k.includes("/") && k.toLowerCase() === "package.json");
  let manifest = logical.get("package.json");
  if (!manifest && rootFolds.length === 1) manifest = logical.get(rootFolds[0]!);
  return { logical, manifest, gyp, foldClash: rootFolds.length > 1, scopeUnclear };
}

function walkStrings(v: unknown, fn: (s: string) => void): void {
  if (typeof v === "string") fn(v);
  else if (Array.isArray(v)) for (const x of v) walkStrings(x, fn);
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      fn(k);
      walkStrings(x, fn);
    }
  }
}

function finish(ctx: Ctx, manifest: string, gyp: string | undefined, hook: boolean, binStamp: string): InstallView {
  runStageJobs(ctx);
  runLooseJobs(ctx);
  const arFiles = new Set([...(ctx.arRec?.files ?? []), ...(ctx.stageFiles ?? [])]);
  return {
    hold: ctx.hold,
    manifest,
    files: [...new Set([...ctx.files, ...(ctx.selfFiles ?? []), ...(ctx.escFiles ?? []), ...arFiles])].sort(),
    selfOnly: [...(ctx.selfFiles ?? [])].filter((k) => !ctx.files.has(k)).sort(),
    escOnly: [...(ctx.escFiles ?? [])].filter((k) => !ctx.files.has(k)).sort(),
    arOnly: [...(ctx.arRec?.files ?? [])].filter((k) => !ctx.files.has(k)).sort(),
    arAll: [...(ctx.arRec?.files ?? [])].sort(),
    stageAll: [...(ctx.stageFiles ?? [])].sort(),
    looseReach: [...(ctx.looseReach ?? [])].sort(),
    importsReach: [...(ctx.importsReach ?? [])].sort(),
    stageOnly: [...(ctx.stageFiles ?? [])].filter((k) => !ctx.files.has(k)).sort(),
    npmFiles: [...(ctx.npmFiles ?? [])].sort(),
    wsFiles: [...(ctx.wsFiles ?? [])].sort(),
    selfWs: [...(ctx.selfRan ?? [])].map((t) => ctx.logical.get(t) ?? t).filter((k) => ctx.wsWriters?.has(k)).sort(),
    gypFiles: [...ctx.gypFiles].sort(),
    missing: [...new Set([...ctx.missing, ...(ctx.selfMissing ?? []), ...(ctx.escMissing ?? []), ...(ctx.arRec?.missing ?? [])])].sort(),
    selfMissing: [...(ctx.selfMissing ?? [])].filter((k) => !ctx.missing.has(k)).sort(),
    escMissing: [...(ctx.escMissing ?? [])].filter((k) => !ctx.missing.has(k)).sort(),
    arMissing: [...(ctx.arRec?.missing ?? [])].filter((k) => !ctx.missing.has(k)).sort(),
    scripts: ctx.scripts,
    selfScripts: Object.fromEntries(Object.entries(ctx.selfScripts ?? {}).filter(([k]) => !Object.hasOwn(ctx.scripts, k))),
    escScripts: Object.fromEntries(Object.entries(ctx.escScripts ?? {}).filter(([k]) => !Object.hasOwn(ctx.scripts, k))),
    arScripts: Object.fromEntries(Object.entries({ ...ctx.stageScripts, ...ctx.arRec?.scripts }).filter(([k]) => !Object.hasOwn(ctx.scripts, k))),
    gyp,
    hook,
    binStamp,
  };
}

function installHook(root: Record<string, unknown>): boolean {
  const scripts = root.scripts;
  if (!scripts || typeof scripts !== "object" || Array.isArray(scripts)) return false;
  const rec = scripts as Record<string, unknown>;
  return INSTALL.some((name) => typeof rec[name] === "string" && (rec[name] as string).length > 0);
}

function stampBin(root: Record<string, unknown>): string {
  const directories = root.directories;
  let directoriesBin: unknown = null;
  if (directories && typeof directories === "object" && !Array.isArray(directories)) {
    const value = (directories as Record<string, unknown>).bin;
    if (value !== undefined) directoriesBin = value;
  }
  // The package name is part of the stamp: a self-run by name (`npx p`, `npm exec -- p@1`) runs the package whose name it is, so a rename moves it. With a string bin npm names the bin String(name) for a truthy name that is not a string (["q"] -> .bin/q, 2 -> .bin/2), so that is compared too; with any other bin a name that is not a string is no name to npm and is not compared.
  const name = typeof root.name === "string" ? root.name : typeof root.bin === "string" && root.name ? String(root.name) : null;
  return JSON.stringify({ bin: root.bin === undefined ? null : root.bin, directoriesBin, name });
}

// npm links a package's bins into the node_modules/.bin of the package that installs it before install and postinstall run, and that
// folder is on the scripts' PATH: a bin name (or a .bin/<name> path) in a hook or in a command a scanned file runs is that bin's file.
// Read as npm reads them: a `bin` string is named by the package name without its scope, a `bin` object by the base name of each key,
// and every file under `directories.bin` by its base name. `directories.bin` is read even when `bin` is set (npm then ignores it): wider.
function ownBins(root: Record<string, unknown>, logical: Map<string, string>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const add = (name: string, raw: string) => {
    // Lowercase: on a case-insensitive file system (macOS, Windows) .bin/TOOL is .bin/tool.
    const n = name.slice(name.lastIndexOf("/") + 1).toLowerCase();
    const target = inPackage(raw);
    if (!n || !target) return;
    const list = out.get(n);
    if (list) list.push(target);
    else out.set(n, [target]);
  };
  const bin = root.bin;
  // A truthy name that is not a string is String(name) to npm (as in stampBin).
  if (typeof bin === "string" && (typeof root.name === "string" || root.name)) add(String(root.name), bin);
  else if (bin && typeof bin === "object" && !Array.isArray(bin)) {
    for (const [k, v] of Object.entries(bin as Record<string, unknown>)) if (typeof v === "string") add(k, v);
  }
  const dirs = root.directories;
  const dir = dirs && typeof dirs === "object" && !Array.isArray(dirs) ? (dirs as Record<string, unknown>).bin : undefined;
  if (typeof dir === "string") {
    const d = inPackage(dir);
    if (d) for (const l of logical.keys()) if (l.startsWith(`${d}/`)) add(l, l);
  }
  return out;
}

// A package-relative path as npm resolves it (./x, a/../b, a trailing slash), or undefined when it leaves the package or is absolute.
function inPackage(raw: string): string | undefined {
  if (!raw || raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || raw.includes("\\")) return undefined;
  const out: string[] = [];
  for (const seg of raw.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (!out.length) return undefined;
      out.pop();
    } else out.push(seg);
  }
  const p = out.join("/");
  return p && !badPath(p) ? p : undefined;
}

// A bin's file runs as its own process: a cd in it moves nothing after it, and it starts in the caller's working directory. It is read
// from the package root (a cd before it already widens through the moved folder) and the working directory is put back after. The
// system runs it by its shebang: a node, nodejs or bun interpreter is read as `node <its shebang words> <file>` reads it (NODE_OPTIONS=,
// --require, -e), any other as a script run by its path is. With no shebang the extension decides (.js, .cjs, .mjs as node reads it,
// any other as a script); a shebang whose interpreter cannot be read is read both ways. Each bin is read once.
// A self-run read (self) leaves no read marks, so it keeps its own once-record: it skips a bin either kind has read, and a named read of the
// same bin still runs after it (each bin is read at most twice).
function readOwnBin(ctx: Ctx, target: string, selfRun = false): void {
  // Inside the backslash reading a bin is recorded on that reading's record (binsRead there), never on the real self-run one.
  const self = !ctx.inEsc && (selfRun || ctx.inSelf === true);
  if (ctx.hold || ctx.binsRead.has(target) || (self && ctx.selfBinsRead.has(target))) return;
  (self ? ctx.selfBinsRead : ctx.binsRead).add(target);
  const key = findKey(ctx, target);
  if (!key) return;
  const saved = ctx.cwd;
  const savedIgnore = ctx.ignoreHooks;
  const savedNoEnv = ctx.noEnvIgnore;
  ctx.cwd = "";
  // Each bin is read once, so that one read is the widest: pre/post scripts run, and an ignore-scripts setting of the command that
  // reached it is not carried in (a later plain run of the same file would run them).
  ctx.ignoreHooks = undefined;
  ctx.noEnvIgnore = true;
  try {
    const first = dec.decode(ctx.bytes.get(key)?.subarray(0, 512)).split("\n", 1)[0] ?? "";
    const words = shebangCommand(first);
    const at = words?.findIndex((w) => !ASSIGN.test(w)) ?? -1;
    const interp = words === undefined ? undefined : at < 0 ? "" : shebangBase(words[at]!);
    // No shebang: the extension decides. A shebang whose interpreter cannot be read (`#!` alone): both ways.
    const asNode = interp === undefined ? /\.(?:js|cjs|mjs)$/i.test(target) : interp === "" || /^(?:node|nodejs|bun)$/.test(interp);
    const asScript = interp === "" || !asNode;
    if (asNode) {
      if (ctx.depth >= DEPTH) {
        ctx.widenInert = true;
        widenAll(ctx);
        return;
      }
      // The shebang's own words run too: its assignments (NODE_OPTIONS=...) and the interpreter's options (--require x, -e code).
      const q = (w: string) => reQuote(ctx, w);
      const pre = words && at >= 0 ? [...words.slice(0, at), "node", ...words.slice(at + 1)] : ["node"];
      ctx.depth++;
      dispatch(ctx, [...pre, target].map(q).join(" "));
      ctx.depth--;
    }
    if (asScript) readFed(ctx, target, true);
  } finally {
    ctx.cwd = saved;
    ctx.ignoreHooks = savedIgnore;
    ctx.noEnvIgnore = savedNoEnv;
  }
}

// A shebang path's program name; a Windows .exe suffix is dropped.
const shebangBase = (w: string) => w.slice(w.lastIndexOf("/") + 1).replace(/\.exe$/i, "");
// env options that take a value (GNU and BSD): -u NAME, -C dir, -P path, -a name, -L/-U user; the long forms take it as --opt=v or the next word.
const ENV_SHORT_VALUE = new Set(["u", "C", "P", "a", "L", "U"]);
const ENV_LONG_VALUE = new Set(["--unset", "--chdir", "--argv0"]);

// The command a first line's shebang runs, as words: the interpreter and its arguments, after env its assignments too (env's own
// options and their values dropped, a -S / --split-string string split into words). Words split as env -S splits them (quotes
// group and are removed, an unquoted # starts a comment). Undefined when the line is no shebang.
export function shebangCommand(first: string): string[] | undefined {
  if (!first.startsWith("#!")) return undefined;
  const ws: string[] = [];
  const re = /(?:[^\s'"]+|'[^']*'?|"[^"]*"?)+/g;
  for (const m of first.slice(2).trim().matchAll(re)) {
    if (m[0].startsWith("#")) break;
    ws.push(m[0].replace(/'([^']*)'?|"([^"]*)"?/g, (_s, a: string | undefined, b: string | undefined) => a ?? b ?? ""));
  }
  if (ws[0] === undefined || shebangBase(ws[0]) !== "env") return ws;
  const out: string[] = [];
  let k = 1;
  while (k < ws.length) {
    const w = ws[k]!;
    if (ASSIGN.test(w)) {
      out.push(w);
      k++;
      continue;
    }
    if (w === "--") {
      k++;
      break;
    }
    if (w === "-") {
      k++;
      continue;
    }
    if (!w.startsWith("-")) break;
    k++;
    if (w.startsWith("--")) {
      const eq = w.indexOf("=");
      const name = eq < 0 ? w : w.slice(0, eq);
      if (name === "--split-string") {
        if (eq >= 0) ws.splice(k, 0, ...w.slice(eq + 1).split(/\s+/).filter(Boolean));
      } else if (eq < 0 && name.length >= 3 && [...ENV_LONG_VALUE].some((o) => o.startsWith(name))) k++;
      continue;
    }
    // A cluster of short options (-iu NAME, -uNAME, -Snode): a value option takes the rest of the cluster or the next word.
    for (let c = 1; c < w.length; c++) {
      if (w[c] === "S") {
        if (c + 1 < w.length) ws.splice(k, 0, ...w.slice(c + 1).split(/\s+/).filter(Boolean));
        break;
      }
      if (ENV_SHORT_VALUE.has(w[c]!)) {
        if (c + 1 === w.length) k++;
        break;
      }
    }
  }
  return [...out, ...ws.slice(k)];
}

// Runs a self-run read: from the package root, on copies of what the read changes, dropped after, so it counts only inside it. Copied
// and restored: the read-once records, the file set, the files and folders it names or moves to (hookNamed, movedDirs), the lookup
// records, and the flags widenInert, sawRunner and rootRuns. The read-once copies start from what earlier self-run reads read (the same
// root folder), so the depth caps count them. The files and the missing paths it reached that no other read reached are kept apart
// (selfFiles, selfMissing), so a retarget to one of them still shows. The scripts it followed (selfScripts) and a gyp reach
// (selfGyp) are kept apart too, and the gyp read of a package only a self-run reached gyp for runs as a self-run.
// The self-run reads of one trigger: each target once, and none that a read already took in, in a single copy of the records.
function readSelfTargets(ctx: Ctx, targets: string[]): void {
  // A bin target is not recorded: a bin that moves is held by the bin stamp, and a record of every bin file makes the two sides' sets alike.
  if (ctx.self.main !== undefined && targets === ctx.self.targets) (ctx.selfRan ??= new Set()).add(ctx.self.main);
  // Nothing left to read: every target self-read (selfBinsRead holds only self.targets), or a pass under this same binsRead found none left
  // (neither record ever drops an entry, so that stays true).
  // Inside the backslash reading a self-run reads on the records of that reading only: the real self-run records are left alone.
  if (ctx.inEsc) {
    const left = [...new Set(targets)].filter((t) => !ctx.binsRead.has(t));
    if (ctx.hold || left.length === 0) return;
    underOwnMarks(ctx, () => {
      for (const t of left) readOwnBin(ctx, t, false);
    }, true);
    return;
  }
  if (ctx.hold || ctx.selfBinsRead.size >= ctx.self.targets.length || ctx.selfClear === ctx.binsRead) return;
  const todo = [...new Set(targets)].filter((t) => !ctx.binsRead.has(t) && !ctx.selfBinsRead.has(t));
  if (ctx.hold) return;
  if (todo.length === 0) {
    if (targets === ctx.self.targets) ctx.selfClear = ctx.binsRead;
    return;
  }
  underOwnMarks(ctx, () => {
    for (const t of todo) readOwnBin(ctx, t, true);
  });
}
// Records an esc scope shares with main's reading instead of copying: adds are logged per set (the scope takes back what it added), and
// a journal of every add lets the persistent esc marks take only what is new since the last scope.
const SCOPE_LOG = new WeakMap<Set<string>, Set<string>>();
const JOURNAL = new WeakMap<Set<string>, string[]>();
function patchAdd(set: Set<string>): void {
  if (Object.hasOwn(set, "add")) return;
  const add = Set.prototype.add;
  set.add = function (this: Set<string>, k: string) {
    if (!this.has(k)) {
      // An add inside a scope is the scope's own and is taken back: it is not journaled.
      const log = SCOPE_LOG.get(this);
      if (log) log.add(k);
      else JOURNAL.get(this)?.push(k);
    }
    return add.call(this, k);
  };
}
// Opens a log on a shared set; the returned function takes back what the scope added and restores the outer log.
function openScope(set: Set<string>): (take?: Set<string>) => void {
  patchAdd(set);
  const parent = SCOPE_LOG.get(set);
  const log = new Set<string>();
  SCOPE_LOG.set(set, log);
  return (take) => {
    if (parent) SCOPE_LOG.set(set, parent);
    else SCOPE_LOG.delete(set);
    for (const k of log) {
      set.delete(k);
      take?.add(k);
    }
  };
}
// Adds to `keep` what `real` holds that an earlier sync did not take: all of it the first time, then the journal since.
const SYNCED = new WeakMap<Set<string>, number>();
function syncInto(keep: Set<string>, real: Set<string>): void {
  let j = JOURNAL.get(real);
  if (!j) {
    j = [];
    JOURNAL.set(real, j);
    patchAdd(real);
    for (const v of real) keep.add(v);
    SYNCED.set(real, 0);
    return;
  }
  for (let i = SYNCED.get(real) ?? 0; i < j.length; i++) keep.add(j[i]!);
  SYNCED.set(real, j.length);
}
// `esc`: the same for the backslash reading, on records of its own: a pure addition to the main reading (its files kept apart as
// selfFiles too, so a retarget to a file only it reached still shows), never a self-run (inSelf unchanged).
// `bare`: the widening of a bare `((` line, on a third set of records (its files compared apart, so it hides no retarget the other kinds show).
function underOwnMarks(ctx: Ctx, run: () => void, esc = false, bare = false): void {
  const fresh = () => ({ seen: new Set<string>(), seenNoHooks: new Set<string>(), scanned: new Set<string>(), gypScanned: new Set<string>(), ranSh: new Set<string>() });
  const rec = bare ? (ctx.arRec ??= { marks: fresh(), bins: new Set<string>(), files: new Set<string>(), missing: new Set<string>(), scripts: {}, gyp: false }) : undefined;
  const keep = rec ? rec.marks : esc ? (ctx.escMarks ??= fresh()) : (ctx.selfMarks ??= fresh());
  const real = { seen: ctx.seen, seenNoHooks: ctx.seenNoHooks, scanned: ctx.scanned, gypScanned: ctx.gypScanned, ranSh: ctx.ranSh };
  // The backslash reading's bins are read on a record of its own: a bin it read must not skip the plain run of the same bin.
  const realBins = ctx.binsRead;
  if (esc) {
    const keepBins = rec ? rec.bins : (ctx.escBinsRead ??= new Set());
    syncInto(keepBins, realBins);
    ctx.binsRead = keepBins;
  }
  const realFiles = ctx.files;
  const realNamed = ctx.hookNamed;
  const realMoved = ctx.movedDirs;
  const closers: Array<(take?: Set<string>) => void> = [];
  let takeMissing: (take?: Set<string>) => void = () => {};
  const realMissing = ctx.missing;
  const realLookup = ctx.lookupSets;
  if (esc) {
    // Shared with main's records, and the adds of the scope taken back (a copy per line costs the size of the records).
    closers.push(openScope(realMoved), openScope(realNamed));
    takeMissing = openScope(realMissing);
    if (realLookup) for (const k of ["seen", "seenNoHooks", "scanned", "gypScanned", "ranSh", "binsRead"] as const) closers.push(openScope(realLookup[k]));
  } else {
    ctx.movedDirs = new Set(realMoved);
    ctx.missing = new Set(realMissing);
    if (realLookup) ctx.lookupSets = { seen: new Set(realLookup.seen), seenNoHooks: new Set(realLookup.seenNoHooks), scanned: new Set(realLookup.scanned), gypScanned: new Set(realLookup.gypScanned), ranSh: new Set(realLookup.ranSh), binsRead: new Set(realLookup.binsRead) };
  }
  const savedRunner = ctx.sawRunner;
  const savedRoot = ctx.rootRuns;
  if (!esc) ctx.hookNamed = new Set(realNamed);
  if (esc) {
    // The backslash reading's marks are one persistent set per kind: what main read since the last scope is added to it, and the read
    // runs on it directly, so a read costs what main read since, not what main or the backslash reading has read before.
    for (const k of ["seen", "seenNoHooks", "scanned", "gypScanned", "ranSh"] as const) {
      syncInto(keep[k], real[k]);
      ctx[k] = keep[k];
    }
  } else {
    ctx.seen = new Set([...real.seen, ...keep.seen]);
    ctx.seenNoHooks = new Set([...real.seenNoHooks, ...keep.seenNoHooks]);
    ctx.scanned = new Set([...real.scanned, ...keep.scanned]);
    ctx.gypScanned = new Set([...real.gypScanned, ...keep.gypScanned]);
    ctx.ranSh = new Set([...real.ranSh, ...keep.ranSh]);
  }
  // The backslash reading runs on the real file set and takes back what it added afterwards (a logged add), not on a copy of it: a copy
  // per line costs the size of the set for each line. The files it reached go to its own record.
  const filesLog = new Set<string>();
  const parentLog = ctx.filesLog;
  if (esc) {
    ctx.filesLog = filesLog;
    if (!Object.hasOwn(realFiles, "add")) {
      const add = Set.prototype.add;
      realFiles.add = function (this: Set<string>, k: string) {
        const log = ctx.filesLog;
        if (log && !this.has(k)) log.add(k);
        return add.call(this, k);
      };
    }
  } else ctx.files = new Set(realFiles);
  const savedSelf = ctx.inSelf;
  const savedInert = ctx.widenInert;
  const realScripts = ctx.scripts;
  const savedScriptLog = ctx.scriptLog;
  const scriptLog = new Set<string>();
  if (esc) ctx.scriptLog = scriptLog;
  else {
    ctx.scripts = { ...realScripts };
    ctx.scriptLog = undefined;
  }
  const savedNodeGyp = ctx.sawNodeGyp;
  const savedReachGyp = ctx.reachGyp;
  if (!esc) ctx.inSelf = true;
  const savedEsc = ctx.inEsc;
  if (esc) ctx.inEsc = true;
  try {
    run();
  } finally {
    if (!esc) for (const k of ["seen", "seenNoHooks", "scanned", "gypScanned", "ranSh"] as const) for (const v of ctx[k]) keep[k].add(v);
    const selfScripts = rec ? rec.scripts : esc ? (ctx.escScripts ??= {}) : (ctx.selfScripts ??= {});
    if (esc) {
      for (const k of scriptLog) {
        selfScripts[k] = ctx.scripts[k]!;
        delete ctx.scripts[k];
      }
    } else for (const [k, v] of Object.entries(ctx.scripts)) if (!Object.hasOwn(realScripts, k)) selfScripts[k] = v;
    ctx.scripts = realScripts;
    ctx.scriptLog = savedScriptLog;
    if ((ctx.sawNodeGyp && !savedNodeGyp) || (ctx.reachGyp && !savedReachGyp)) {
      if (rec) rec.gyp = true;
      else if (esc) ctx.escGyp = true;
      else ctx.selfGyp = true;
    }
    ctx.sawNodeGyp = savedNodeGyp;
    ctx.reachGyp = savedReachGyp;
    const selfFiles = rec ? rec.files : esc ? (ctx.escFiles ??= new Set()) : (ctx.selfFiles ??= new Set());
    if (esc) {
      ctx.filesLog = parentLog;
      for (const k of filesLog) {
        realFiles.delete(k);
        selfFiles.add(k);
      }
    } else for (const k of ctx.files) if (!realFiles.has(k)) selfFiles.add(k);
    const selfMissing = rec ? rec.missing : esc ? (ctx.escMissing ??= new Set()) : (ctx.selfMissing ??= new Set());
    if (esc) {
      takeMissing(selfMissing);
      for (const close of closers) close();
    } else for (const k of ctx.missing) if (!realMissing.has(k)) selfMissing.add(k);
    ctx.binsRead = realBins;
    Object.assign(ctx, real);
    ctx.files = realFiles;
    ctx.hookNamed = realNamed;
    ctx.movedDirs = realMoved;
    ctx.missing = realMissing;
    ctx.lookupSets = realLookup;
    ctx.sawRunner = savedRunner;
    ctx.rootRuns = savedRoot;
    ctx.inSelf = savedSelf;
    ctx.inEsc = savedEsc;
    ctx.widenInert = savedInert;
  }
}
// What a package runner runs when its command or package spec names this package itself: `.` or `./` (the package folder a hook runs
// in), or the package's own name, with or without a version (`npx pkg`, `npm exec -- pkg@1`). npm runs the package's bin (the only one,
// or the one named like the package); every bin is read, and main (or index.js) when the package has no bin: wider.
function selfTargets(ctx: Ctx, word: string): string[] {
  if (word === "." || word === "./") return ctx.self.targets;
  const name = ctx.self.name;
  if (name && (word === name || (word.startsWith(`${name}@`) && !word.slice(name.length + 1).includes("/")))) return ctx.self.targets;
  return [];
}

// The targets of the package's own bin a command word names: a bare name or a path ending in .bin/<name>, else none.
function ownBinTargets(ctx: Ctx, word: string): string[] {
  if (ctx.bins.size === 0) return [];
  const m = /(?:^|\/)\.bin\/([^/]+)$/.exec(word);
  if (!m && word.includes("/")) return [];
  const raw = m ? m[1]! : word;
  // The name as written first (a bin key "tool.exe" keeps its suffix), then with .exe and .cmd stripped.
  const written = raw.slice(Math.max(raw.lastIndexOf("/"), raw.lastIndexOf("\\")) + 1).replace(/\.cmd$/i, "").toLowerCase();
  return ctx.bins.get(written) ?? ctx.bins.get(binName(raw).toLowerCase()) ?? [];
}

// A safe relative prebuild.test is part of the closure. Any other prebuild value is a download or a config we do not read.
function notePrebuild(ctx: Ctx, root: Record<string, unknown>): void {
  if (ctx.hold || root.prebuild === undefined) return;
  const pre = root.prebuild;
  if (!pre || typeof pre !== "object" || Array.isArray(pre)) {
    fail(ctx, "unresolved: prebuild");
    return;
  }
  const rec = pre as Record<string, unknown>;
  const keys = Object.keys(rec);
  const test = rec.test;
  if (keys.length === 1 && keys[0] === "test" && typeof test === "string") {
    const logical = normalize(test);
    if (!logical || badPath(logical) || /[*?[]/.test(logical)) {
      fail(ctx, "unresolved: prebuild");
      return;
    }
    addRef(ctx, test);
    return;
  }
  fail(ctx, "unresolved: prebuild");
}

export function installView(files: FileMap, o: { narrow?: boolean } = {}): InstallView {
  const outer = scanMemos;
  scanMemos ??= { lines: new Map(), stages: new Map() };
  try {
    return installViewMemo(files, o);
  } finally {
    scanMemos = outer;
  }
}
function installViewMemo(files: FileMap, o: { narrow?: boolean }): InstallView {
  widened = false;
  fnNames = new Set();
  aliasSeen = false;
  const full = installViewBackslash(files);
  // `narrow: false`: a caller that reads only the wide files (the package review) skips the second read.
  if (!widened || o.narrow === false) return full;
  // A read without the every-file and whole-package widenings: its reached sets still name what main, bin and a runner reach.
  noWiden = true;
  try {
    return { ...full, narrow: installViewBackslash(files) };
  } finally {
    noWiden = false;
  }
}

function installViewBackslash(files: FileMap): InstallView {
  tookBackslash = false;
  const v = installViewCore(files);
  if (!tookBackslash) return v;
  // Some word had a backslash: read the view the old way too and keep everything either reading reached.
  oldBackslash = true;
  let w: InstallView;
  try {
    w = installViewCore(files);
  } finally {
    oldBackslash = false;
  }
  const merge = (a: string[], b: string[]) => [...new Set([...a, ...b])].sort();
  // Only a path no regular read of either reading reached stays self-run only.
  // A path is regular when either reading reached it by neither kind of reach; each kind then keeps what it alone reached.
  const only = (a: string[], aSelf: string[] | undefined, aEsc: string[] | undefined, aAr: string[] | undefined, b: string[], bSelf: string[] | undefined, bEsc: string[] | undefined, bAr: string[] | undefined) => {
    const aOnly = new Set([...(aSelf ?? []), ...(aEsc ?? []), ...(aAr ?? [])]);
    const bOnly = new Set([...(bSelf ?? []), ...(bEsc ?? []), ...(bAr ?? [])]);
    const real = new Set([...a.filter((k) => !aOnly.has(k)), ...b.filter((k) => !bOnly.has(k))]);
    return (self: string[] | undefined, other: string[] | undefined) => merge(self ?? [], other ?? []).filter((k) => !real.has(k));
  };
  const onlyFiles = only(v.files, v.selfOnly, v.escOnly, [...(v.arOnly ?? []), ...(v.stageOnly ?? [])], w.files, w.selfOnly, w.escOnly, [...(w.arOnly ?? []), ...(w.stageOnly ?? [])]);
  const onlyMissing = only(v.missing, v.selfMissing, v.escMissing, v.arMissing, w.missing, w.selfMissing, w.escMissing, w.arMissing);
  return {
    ...v,
    hold: v.hold ?? w.hold,
    // both readings' caps: the first alone would shadow the other's
    holds: [...new Set([v.hold, w.hold].filter((h): h is string => !!h))],
    files: merge(v.files, w.files),
    selfOnly: onlyFiles(v.selfOnly, w.selfOnly),
    gypFiles: merge(v.gypFiles, w.gypFiles),
    missing: merge(v.missing, w.missing),
    selfMissing: onlyMissing(v.selfMissing, w.selfMissing),
    escOnly: onlyFiles(v.escOnly, w.escOnly),
    escMissing: onlyMissing(v.escMissing, w.escMissing),
    arOnly: onlyFiles(v.arOnly, w.arOnly),
    arAll: merge(v.arAll ?? [], w.arAll ?? []),
    stageAll: merge(v.stageAll ?? [], w.stageAll ?? []),
    looseReach: merge(v.looseReach ?? [], w.looseReach ?? []),
    importsReach: merge(v.importsReach ?? [], w.importsReach ?? []),
    stageOnly: onlyFiles(v.stageOnly, w.stageOnly),
    npmFiles: merge(v.npmFiles ?? [], w.npmFiles ?? []),
    wsFiles: merge(v.wsFiles ?? [], w.wsFiles ?? []),
    arMissing: onlyMissing(v.arMissing, w.arMissing),
    arScripts: Object.fromEntries(Object.entries({ ...w.arScripts, ...v.arScripts }).filter(([k]) => !Object.hasOwn(v.scripts, k))),
    escScripts: Object.fromEntries(Object.entries({ ...w.escScripts, ...v.escScripts }).filter(([k]) => !Object.hasOwn(v.scripts, k))),
    selfScripts: Object.fromEntries(Object.entries({ ...w.selfScripts, ...v.selfScripts }).filter(([k]) => !Object.hasOwn(v.scripts, k))),
    gyp: v.gyp ?? w.gyp,
  };
}

// The scan reads the archive with the guessed prefix, so the files it lists are what the old code listed; an unclear package scope is recorded as the hold after it.
function installViewCore(files: FileMap): InstallView {
  const v = installViewScan(files);
  if (v.hold || !indexFiles(files).scopeUnclear) return v;
  return { ...v, hold: "unresolved: package scope", holds: [...(v.holds ?? []), "unresolved: package scope"] };
}

function installViewScan(files: FileMap): InstallView {
  const indexed = indexFiles(files);
  const manifest = indexed.manifest ?? "package.json";
  if (!indexed.manifest && !indexed.gyp && !indexed.foldClash) {
    return { manifest, files: [], gypFiles: [], missing: [], scripts: {}, hook: false, binStamp: "" };
  }
  const makeCtx = (): Ctx => ({
    files: new Set(),
    gypFiles: new Set(),
    missing: new Set(),
    scripts: {},
    seen: new Set(),
    seenNoHooks: new Set(),
    scanned: new Set(),
    gypScanned: new Set(),
    ranSh: new Set(),
    depth: 0,
    sawNodeGyp: false,
    reachGyp: false,
    fromGyp: false,
    fileCount: files.size,
    hookNamed: new Set(),
    bins: new Map(),
    binsRead: new Set(),
    selfBinsRead: new Set(),
    self: { name: "", targets: [] },
    movedDirs: new Set(),
    cwd: "",
    widenInert: false,
    sawRunner: false,
    logical: indexed.logical,
    raw: {},
    config: {},
    bytes: files,
  });
  const ctx = makeCtx();
  const pj = indexed.manifest ? parseJson(files.get(indexed.manifest)) : {};
  if (indexed.manifest && !pj) {
    fail(ctx, "unresolved: manifest");
    return finish(ctx, manifest, undefined, false, "");
  }
  const root = pj ?? {};
  const hook = installHook(root);
  const stamp = stampBin(root);
  ctx.bins = ownBins(root, indexed.logical);
  const binTargets = [...new Set([...ctx.bins.values()].flat())];
  const mainFile = typeof root.main === "string" ? inPackage(root.main) : undefined;
  ctx.self = { name: typeof root.name === "string" ? root.name : "", targets: binTargets.length ? binTargets : [mainFile ?? "index.js"], ...(binTargets.length ? {} : { main: mainFile ?? "index.js" }) };
  const done = (gyp?: string) => finish(ctx, manifest, gyp, hook, stamp);
  const scripts = root.scripts;
  ctx.raw = scripts && typeof scripts === "object" && !Array.isArray(scripts) ? (scripts as Record<string, unknown>) : {};
  ctx.modulePath = modulePathLevels(root.binary);
  ctx.nested = { logical: indexed.logical, files };
  const config = root.config;
  ctx.config = config && typeof config === "object" && !Array.isArray(config) ? (config as Record<string, unknown>) : {};
  ctx.freshStage = () => {
    const c = makeCtx();
    c.bins = ctx.bins;
    c.self = ctx.self;
    c.raw = ctx.raw;
    c.config = ctx.config;
    c.modulePath = ctx.modulePath;
    c.nested = ctx.nested;
    return c;
  };
  walkStrings(root.exports, (s) => {
    if (ctx.hold || !s.includes("*")) return;
    if (s.length > STAR_PATTERN_MAX) fail(ctx, "pattern length");
    else if (ctx.fileCount > STAR_KEY_MAX) fail(ctx, `key count ${ctx.fileCount} > ${STAR_KEY_MAX}`);
  });
  if (indexed.foldClash) fail(ctx, "case-fold");
  if (ctx.hold) return done();
  // A binary field can still compile the package. The download itself is not a hold.
  if (hook && root.binary !== undefined) ctx.reachGyp = true;
  notePrebuild(ctx, root);
  if (ctx.hold) return done();
  for (const name of INSTALL) {
    const raw = ctx.raw[name];
    if (typeof raw === "string" && raw.includes("*") && ctx.fileCount > STAR_KEY_MAX) {
      fail(ctx, `key count ${ctx.fileCount} > ${STAR_KEY_MAX}`);
      return done();
    }
  }
  const ran = prepareInert(ctx.raw, otherInstallEntry(files, manifest)) ? INSTALL.filter((name) => name !== "prepare") : INSTALL;
  for (const name of ran) {
    const raw = ctx.raw[name];
    if (typeof raw === "string") {
      if (ctx.scriptLog && !Object.hasOwn(ctx.scripts, name)) ctx.scriptLog.add(name);
      ctx.scripts[name] = raw;
    }
  }
  for (const name of ran) {
    const raw = ctx.raw[name];
    if (typeof raw === "string" && raw.length > 0) runScript(ctx, name, false);
  }
  // A runner config file at the package root (`.npmrc` with `workspace=sub`, `.yarnrc.yml` with `yarnPath`,
  // `pnpm-workspace.yaml`, `.pnpmfile.cjs`, `bunfig.toml`) can move or replace a run, so when an install hook
  // reaches a package runner it joins the surface and the other manifests are read. Deeper copies (fixtures,
  // templates) keep the inert rule; a nested package's own config is read by the widen.
  const rootConfigs = [...indexed.logical].filter(([logical]) => !logical.includes("/") && RUNNER_CONFIGS.has(logical.toLowerCase()));
  if (rootConfigs.length) {
    if (ctx.sawRunner) {
      for (const [, key] of rootConfigs) ctx.files.add(key);
      // A config can name a file under test/ or docs/ (yarnPath, node-options, script-shell, preload).
      ctx.widenInert = true;
      widenAll(ctx);
    }
  }
  const truthy = (name: string) => typeof ctx.raw[name] === "string" && String(ctx.raw[name]).length > 0;
  let gyp: string | undefined;
  const anyBinding = [...indexed.logical.keys()].some((logical) => logical.slice(logical.lastIndexOf("/") + 1).toLowerCase() === "binding.gyp");
  // Implicit rebuild runs when any binding.gyp exists, gypfile is not false, and
  // neither install nor preinstall is truthy. postinstall does not suppress it.
  // An explicit node-gyp or node-gyp-build reads every gyp byte even when a
  // prebuild was loaded or gypfile is false. `node safe.js` does not.
  const implicit = anyBinding && !truthy("install") && !truthy("preinstall") && root.gypfile !== false;
  runStageJobs(ctx); // a gyp build a stage reaches counts before the gyp files are read below; finish() runs it again for the jobs the gyp read queues
  const reached = ctx.sawNodeGyp || ctx.reachGyp;
  const pickGyp = (): string | undefined => {
    let g = indexed.gyp;
    if (!g) {
      for (const [logical, orig] of indexed.logical) {
        if (logical.slice(logical.lastIndexOf("/") + 1).toLowerCase() === "binding.gyp") {
          g = orig;
          break;
        }
      }
    }
    return g;
  };
  const readGyp = (g: string | undefined) => {
    const seen = new Set<string>();
    for (const logical of indexed.logical.keys()) {
      if (!isGypName(logical)) continue;
      const orig = indexed.logical.get(logical)!;
      // binding.gyp itself is byte-compared through the view's gyp field.
      if (orig !== g) {
        ctx.files.add(orig);
        ctx.gypFiles.add(orig);
      }
      scanGyp(ctx, logical, seen);
    }
  };
  if (implicit || reached) {
    gyp = pickGyp();
    readGyp(gyp);
  } else if (ctx.selfGyp) {
    // Only a self-run reached gyp: read it as a self-run, so what it reaches stays self-only (binding.gyp too, through selfFiles).
    underOwnMarks(ctx, () => readGyp(undefined));
  } else if (ctx.escGyp) {
    underOwnMarks(ctx, () => readGyp(undefined), true);
  } else if (ctx.arRec?.gyp) {
    underOwnMarks(ctx, () => readGyp(undefined), true, true);
  }
  return done(gyp);
}
