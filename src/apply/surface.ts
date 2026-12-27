// Upstream taps (apply.upstreamTaps): the tap IS the project's source repo, so a release diff is
// hundreds of source files. The review reads only the supply-chain surface of that diff: what brew
// or a build would run or fetch (install and build scripts, formula, manifests, lockfiles, CI and
// release workflows, packaging, new executables) and any binary. Plain source files are counted,
// not read. Deterministic findings on the surface FLAG before any reviewer call.

import { benignBinary } from "../benign-binary.ts";
import { binaryText, scanLines } from "../binary-text.ts";
import type { Exec } from "./exec.ts";
import { logText } from "./log-text.ts";

export type GitResult = { rc: number; out: string; truncated?: true };
export type Git = (dir: string, args: string[]) => Promise<GitResult>;

/** git's empty tree: no attribute of the release is read when it is the attribute source. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/** Global git options so a path is taken as it is given (git on macOS composes the paths it is given, and would read another file). */
export const PATHS_AS_GIVEN = ["-c", "core.precomposeunicode=false"];
/** Global git options of a read of the release's diff: the paths as given, and no attribute of the release (--attr-source needs git 2.41). */
export const DIFF_GLOBAL = [`--attr-source=${EMPTY_TREE}`, ...PATHS_AS_GIVEN];
/** Options of the diff command itself: no external diff, no text conversion, no color, whatever the user's config says. */
export const DIFF_OPTS = ["--no-ext-diff", "--no-textconv", "--no-color"];
/** What an exit 129 (an option git does not know) of a diff read means. */
export const gitTooOld = (rc: number) => (rc === 129 ? " (git 2.41 or newer is needed)" : "");

/** A git read that did not give its whole answer: it failed, or it was stopped over the output bound (rc 125, truncated). */
export const gitFailed = (r: GitResult) => r.rc !== 0 || r.truncated === true;

/** git -C dir <args> through an Exec, keeping what a gate needs to tell a whole answer from a cut one. */
export const gitVia = (x: Exec): Git => async (dir, args) => {
  const res = await x(["git", "-C", dir, ...args]);
  return { rc: res.rc, out: res.out, ...(res.truncated ? { truncated: true as const } : {}) };
};

const MANIFEST = /^(setup\.py|setup\.cfg|pyproject\.toml|MANIFEST\.in|Pipfile(\.lock)?|requirements[^/]*\.txt|package(-lock)?\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml|uv\.lock|poetry\.lock|Cargo\.(toml|lock)|build\.rs|Package\.(swift|resolved)|Gemfile(\.lock)?|go\.(mod|sum)|CMakeLists\.txt|GNUmakefile|[Mm]akefile|Dockerfile[^/]*|install[^/]*)$/;
const DIRS = /^(Formula|HomebrewFormula|Casks|\.github|\.circleci|packaging|scripts?|bin|ci)\//;
const EXT = /\.(sh|bash|zsh|lock|cmake|plist|rb|podspec|gemspec|pbxproj|xcconfig|entitlements|mk)$/;

/** Files brew or a build may run, fetch or resolve dependencies from. */
export function isSurfaceFile(path: string): boolean {
  return DIRS.test(path) || EXT.test(path) || MANIFEST.test(path.slice(path.lastIndexOf("/") + 1));
}

const FETCH_EXEC: [RegExp, string][] = [
  [/\b(curl|wget|fetch)\b[^\n]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/, "fetch piped into a shell"],
  [/\b(ba|z|da)?sh\s+-c\s+["']?\$\(\s*(curl|wget)/, "shell run on fetched code"],
  [/base64\s+(-d|-D|--decode)|\bb64decode\b|marshal\.loads|zlib\.decompress/, "encoded payload decoded at run time"],
];
const NET_FETCH: [RegExp, string][] = [
  [/(^|[\s;&|(`"'])(curl|wget)\s/, "network fetch (curl/wget)"],
  [/\b(urllib|urlopen|requests\.(get|post|put)|httpx\.|http\.client|create_connection)\b|\/dev\/tcp\/|\bgit\s+clone\b/, "network access from a build step"],
];
const DEP_SOURCE: [RegExp, string][] = [
  [/git\+|@\s*(https?|git|file):|--(extra-)?index-url|--trusted-host|--find-links|\bdependency_links\b/, "dependency from a url, vcs or another index"],
  [/^\+\s*"(?!homepage"|url"|repository"|bugs"|funding"|author)[^"]+"\s*:\s*"(https?:|git\+|git:|github:|file:)/, "dependency from a url or vcs"],
  [/^\+\s*"(preinstall|postinstall|install|prepare)"\s*:/, "package install hook"],
  [/^\+\s*\w[\w-]*\s*=\s*\{[^}]*\b(git|path)\s*=/, "dependency from a git or path source"],
];
const isManifest = (p: string) => /(^|\/)(requirements[^/]*\.txt|pyproject\.toml|setup\.(py|cfg)|package\.json|Cargo\.toml|Pipfile|Gemfile|go\.mod|Package\.swift)$/.test(p);

/**
 * git's text of one file without its headers: a line that begins with "diff --git " starts a header and the next line that begins with "@@" ends it; everything else is
 * content (a content line begins with "+", "-", " " or "\\", so it cannot start a header). Lines are split at \n only, never at U+2028, U+2029 or CR.
 */
export function withoutHeaders(text: string): string {
  const out: string[] = [];
  let header = false;
  for (const l of text.split("\n")) {
    if (!header && l.startsWith("diff --git ")) header = true;
    else if (header && l.startsWith("@@")) header = false;
    if (!header) out.push(l);
  }
  return out.join("\n");
}

/** One finding per file: the first added line that matches a rule, with the path it stands in. Removed lines never count. The text is scanned whole: a caller whose text has headers cuts them first (withoutHeaders). */
export function scanSurfaceFound(files: { path: string; diff: string }[]): { path: string; text: string; why: string }[] {
  const out: { path: string; text: string; why: string }[] = [];
  for (const f of files) {
    const added = f.diff.split("\n").filter((l) => l.startsWith("+"));
    const rules = [...FETCH_EXEC, ...(f.path.startsWith(".github/") ? [] : NET_FETCH), ...(isManifest(f.path) ? DEP_SOURCE : [])];
    for (const [re, why] of rules) {
      const hit = added.find((l) => re.test(l));
      if (hit) {
        out.push({ path: f.path, text: `${f.path}: ${why} (${hit.slice(0, 120).trim()})`, why });
        break;
      }
    }
  }
  return out;
}

/** One finding per file: the first suspicious thing added to it. Removed lines never count. */
export const scanSurface = (files: { path: string; diff: string }[]): string[] => scanSurfaceFound(files).map((x) => x.text);

export interface Surface {
  files: { path: string; diff: string }[];
  /** Deterministic findings: each one FLAGs. */
  findings: string[];
  /** The same findings, in the same order, each with the fixed name of its rule (`why`: never the quoted line), the path of the file it stands in and the revision to read that file at (the new one; the old one for a deleted file). */
  found: { path: string; rev: string; text: string; why: string }[];
  /** Changed files outside the surface, counted and not read. */
  otherCount: number;
}

export type SurfaceResult = { ok: true; surface: Surface } | { ok: false; why: string };

// git's text wrapper does not keep a blob's bytes, so blobBytes reads them from the blob.
// Only the first bytes are read: a blob of any size costs a few bytes of memory,
// git is stopped once they are in, and a read past the deadline gives up (it was spawnSync of the whole blob, with no bound and no timeout).
// On a partial clone (--filter=blob:none, appBundleUpgrade's src.git) cat-file fetches a missing blob, as the whole-blob read did: that is
// kept (a clean release whose binary numstat did not fetch must still pass). The fetch is bounded instead: git runs in its own process
// group, killed as a whole when the read ends, and the read gives up at the deadline, so a stalled fetch (or a child that holds the pipe
// past git's own death) costs the deadline and leaves no process.
const BLOB_HEAD_BYTES = 64;
export const BLOB_READ_MS = 30_000;
/** The largest binary read whole for its readable text; a larger one holds. */
const BINARY_TEXT_MAX_BYTES = 8 * 1024 * 1024;
type Kill = (pid: number, sig: NodeJS.Signals) => void;
type GitProc = Bun.Subprocess<"ignore", "pipe", "ignore">;

/**
 * However a blob read ends (enough bytes, a deadline, an error): stop git and anything it started, even after git itself exited (a lazy
 * fetch child outlives it). The group is git's own (detached), so this reaches nothing else. Only ESRCH (or EPERM once git has exited (waited for 250 ms)) means the group is gone; any other
 * error leaves a child we could not stop: git itself is killed by pid and false is returned (the read is then flagged).
 */
async function stopGit(p: GitProc, killer?: Kill): Promise<boolean> {
  const kill = killer ?? ((pid: number, sig: NodeJS.Signals) => void process.kill(pid, sig));
  try {
    kill(-p.pid, "SIGKILL");
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    // macOS answers EPERM, not ESRCH, for a group that is only zombies (git exited, not yet reaped by us): that is gone too, once git has exited (waited for 250 ms).
    let gone = code === "ESRCH";
    if (code === "EPERM") {
      let t2: ReturnType<typeof setTimeout> | undefined;
      gone = await Promise.race([p.exited.then(() => true), new Promise<boolean>((res) => (t2 = setTimeout(() => res(false), 250)))]);
      clearTimeout(t2);
    }
    if (!gone) {
      try {
        kill(p.pid, "SIGKILL");
      } catch {
        // the pid is gone too, or not ours to stop
      }
      try {
        p.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
    return gone;
  }
}

const spawnBlob = (dir: string, rev: string, path: string, git?: string): GitProc | undefined => {
  try {
    return Bun.spawn([git ?? "git", "-C", dir, ...PATHS_AS_GIVEN, "cat-file", "blob", "--", `${rev}:${path}`], {
      stdin: "ignore", stdout: "pipe", stderr: "ignore", detached: true, env: { ...process.env },
    } as never) as unknown as GitProc;
  } catch {
    return undefined;
  }
};

/** The most a whole-file hash reads: a file of a release's source that is larger is not hashed (and so cannot be waived). */
export const BLOB_HASH_MAX_BYTES = 64 * 1024 * 1024;

/**
 * The sha256 of a whole blob, streamed (never held in memory), or undefined when the read failed, was cut by the deadline, ended in a
 * non-zero git exit, or went past maxBytes. The same process group and the same deadline as blobBytes: whatever the end, git and its
 * children are stopped.
 */
export async function blobSha256(dir: string, rev: string, path: string, o: { git?: string; ms?: number; kill?: Kill; maxBytes?: number } = {}): Promise<string | undefined> {
  const p = spawnBlob(dir, rev, path, o.git);
  if (!p) return undefined;
  const max = o.maxBytes ?? BLOB_HASH_MAX_BYTES;
  const h = new Bun.CryptoHasher("sha256");
  let total = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let out: string | undefined;
  try {
    reader = p.stdout.getReader();
    const late = new Promise<"late">((res) => {
      timer = setTimeout(() => res("late"), o.ms ?? BLOB_READ_MS);
    });
    out = await (async () => {
      for (;;) {
        const r = await Promise.race([reader!.read(), late]);
        if (r === "late") return undefined;
        if (r.done) break;
        total += r.value.length;
        if (total > max) return undefined;
        h.update(r.value);
      }
      // The whole blob came: only a clean exit counts.
      const code = await Promise.race([p.exited, late]);
      return code === 0 ? h.digest("hex") : undefined;
    })();
  } catch {
    out = undefined;
  } finally {
    clearTimeout(timer);
    if (!(await stopGit(p, o.kill))) out = undefined;
    void reader?.cancel().catch(() => {});
  }
  return out;
}
export async function blobBytes(dir: string, rev: string, path: string, o: { git?: string; ms?: number; kill?: Kill; max?: number } = {}): Promise<Uint8Array | undefined> {
  const p = spawnBlob(dir, rev, path, o.git);
  if (!p) return undefined;
  const max = o.max ?? BLOB_HEAD_BYTES;
  let head = new Uint8Array(BLOB_HEAD_BYTES);
  let got = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let out: Uint8Array | undefined;
  try {
    reader = p.stdout.getReader();
    const late = new Promise<"late">((res) => {
      timer = setTimeout(() => res("late"), o.ms ?? BLOB_READ_MS);
    });
    out = await (async () => {
      while (got < max) {
        const r = await Promise.race([reader!.read(), late]);
        if (r === "late") return undefined;
        if (r.done) break;
        const take = Math.min(r.value.length, max - got);
        if (got + take > head.length) {
          const more = new Uint8Array(Math.min(max, Math.max(head.length * 2, got + take)));
          more.set(head.subarray(0, got));
          head = more;
        }
        head.set(r.value.subarray(0, take), got);
        got += take;
      }
      // A blob shorter than the head ends by itself: only a clean exit counts. One cut at the head size is stopped below, on purpose: the exit
      // status of a git we stop is not read (a git that prints 64 bytes and then fails passes once the magic is in; real git does that only
      // on a corrupt local object).
      if (got < max) {
        const code = await Promise.race([p.exited, late]);
        if (code !== 0) return undefined;
      }
      return head.subarray(0, got);
    })();
  } catch {
    out = undefined;
  } finally {
    clearTimeout(timer);
    if (!(await stopGit(p, o.kill))) out = undefined;
    void reader?.cancel().catch(() => {});
  }
  return out;
}

/**
 * The two listings of a release diff, read with -z so every file name is taken as it is (git quotes no name then, and a name holds any character but NUL).
 * Returns undefined when either one cannot be read whole: a record of another shape, an odd number of fields, an empty name, a name that is not UTF-8 or is listed twice.
 */
export function parseListings(rawOut: string, numOut: string): { modes: Map<string, { from: string; to: string; status: string }>; binary: Set<string> } | undefined {
  const fields = (s: string) => {
    if (s === "") return [];
    if (!s.endsWith("\0")) return undefined;
    return s.slice(0, -1).split("\0");
  };
  const rf = fields(rawOut);
  const nf = fields(numOut);
  if (!rf || !nf || rf.length % 2 !== 0) return undefined;
  const modes = new Map<string, { from: string; to: string; status: string }>();
  for (let i = 0; i < rf.length; i += 2) {
    const m = rf[i]!.match(/^:(\d+) (\d+) \S+ \S+ (\S+)$/);
    const path = rf[i + 1]!;
    // A name that is not UTF-8 was decoded to U+FFFD (it cannot be named again), and a name listed twice is two files read as one.
    if (!m || path === "" || path.includes("\ufffd") || modes.has(path)) return undefined;
    modes.set(path, { from: m[1]!, to: m[2]!, status: m[3]! });
  }
  const binary = new Set<string>();
  for (const f of nf) {
    const m = f.match(/^(\d+|-)\t(\d+|-)\t([\s\S]+)$/);
    if (!m || (m[1] === "-") !== (m[2] === "-")) return undefined;
    if (m[1] === "-") binary.add(m[3]!);
  }
  return { modes, binary };
}

/** The surface of the diff oldRev..head in the tap checkout. */
export async function gatherSurface(git: Git, dir: string, oldRev: string, head: string): Promise<SurfaceResult> {
  const range = `${oldRev}..${head}`;
  // --literal-pathspecs: the per-file diff below names a path that may hold glob characters or start with a pathspec magic.
  // The shared options take a path as it is listed and let no attribute of the release, no external diff and no color decide what is text.
  const base = ["--literal-pathspecs", ...DIFF_GLOBAL, "-c", "core.quotepath=false", "diff", "--no-renames", "--ignore-submodules=none", ...DIFF_OPTS];
  const raw = await git(dir, [...base, "--raw", "-z", range]);
  const num = await git(dir, [...base, "--numstat", "-z", range]);
  if (gitFailed(raw) || gitFailed(num)) return { ok: false, why: `git could not list the release diff${gitTooOld(raw.rc === 129 ? raw.rc : num.rc)}` };
  const lists = parseListings(raw.out, num.out);
  if (!lists) return { ok: false, why: "git's listing of the release diff could not be read whole" };
  const { modes, binary } = lists;
  const found: { path: string; rev: string; text: string; why: string }[] = [];
  const read: string[] = [];
  let otherCount = 0;
  const files: { path: string; diff: string }[] = [];
  const scanned: { path: string; diff: string }[] = [];
  for (const [path, m] of modes) {
    const execNew = m.to === "100755" && m.from !== "100755";
    const link = m.to === "120000" && m.from !== "120000";
    if (binary.has(path)) {
      // A deleted image or font is judged by its old bytes: it cannot run. An added or changed one passes the scan only when
      // its readable text is shown to the reviewer and scanned like any added line.
      const whole = (rev: string) => blobBytes(dir, rev, path, { max: BINARY_TEXT_MAX_BYTES + 1 });
      const deleted = m.status.startsWith("D");
      const rev = deleted ? oldRev : head;
      const now = deleted ? undefined : await whole(head);
      // Equal bytes mean a changed mode alone: a file newly made executable stays a finding.
      const was = now && !m.status.startsWith("A") ? await whole(oldRev) : undefined;
      const same = !!now && !!was && Buffer.from(was).equals(Buffer.from(now));
      const inside = now && !same && now.length <= BINARY_TEXT_MAX_BYTES ? binaryText(path, now) : undefined;
      if (now && inside !== undefined) {
        files.push({ path, diff: `Binary file, ${now.length} bytes sha256 ${new Bun.CryptoHasher("sha256").update(now).digest("hex")}\n${inside}` });
        scanned.push({ path, diff: scanLines(inside) });
      } else if (!deleted || !benignBinary(path, await blobBytes(dir, rev, path))) found.push({ path, rev, text: logText(`${path}: binary file added or changed`), why: "binary file added or changed" });
    }
    if (isSurfaceFile(path) || execNew || link) read.push(path);
    else otherCount++;
  }
  for (const path of read.sort()) {
    const d = await git(dir, [...base, "-U0", range, "--", path]);
    if (gitFailed(d)) return { ok: false, why: `git could not read the diff of ${logText(path)}${gitTooOld(d.rc)}` };
    // A listed file always has a diff: an empty one was not read.
    if (d.out === "") return { ok: false, why: `git printed no diff for ${logText(path)}` };
    // The reviewers get the text from its first hunk, mode line or binary note on; the scan gets it without any header.
    const lines = d.out.split("\n");
    const at = lines.findIndex((l) => /^(old mode|@@|Binary files|new file|deleted file)/.test(l));
    files.push({ path, diff: at > 0 ? lines.slice(at).join("\n") : d.out });
    scanned.push({ path, diff: withoutHeaders(d.out) });
  }
  found.push(...scanSurfaceFound(scanned).map((x) => ({ ...x, text: logText(x.text), rev: head })));
  return { ok: true, surface: { files, findings: found.map((x) => x.text), found, otherCount } };
}
