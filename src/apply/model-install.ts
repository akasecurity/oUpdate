// `oupdate models install <org>/<model>`: the files of the hub repo's current commit, put into <dir>/<org>/<model>. Run by hand only; no scheduled run downloads anything.
//
// Every file is fetched into <dir>/.oupdate-new/<org>/<model> (a name model loaders and the model notices skip), checked there for size and hash (sha256 for a
// large file, the git blob id for the rest), given the hub client's record (.cache/huggingface/download/<file>.metadata), and only then is the folder renamed
// into place. A run that stops early leaves the staging folder, and the next one goes on from it. Install leaves a model that is already there alone.
//
// `oupdate models update <org>/<model>` builds the new copy the same way (a file that did not change is cloned from the live one), moves the live folder to
// <dir>/.oupdate-old/<org>/<model>, renames the new one in and runs apply.models.check on it. A pass removes the old copy; a failure puts it back. The old copy
// is kept where there is no check, or where it holds a file that is not the hub's as downloaded. An old copy left without a live folder is put back first.
//
// Only the owner of the models folder installs into it. No link is written through, and no path the hub lists may leave the model's folder.
// One run per model at a time, install or update: a kernel lock on a file beside the staging folder, which stays, holds from the first write to the end,
// an update's check included.

import { createHash } from "node:crypto";
import { closeSync, constants, copyFileSync, createReadStream, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statfsSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { killLive, realExec, type Exec } from "./exec.ts";
import { HUB, REPO_ID } from "./model-notices.ts";
import { realReleaseLock, realTakeLock } from "./owner-waiter.ts";

export interface InstallDeps {
  /** One request; redirects are never followed by it (they are followed here, so the token stays with the hub). */
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  uid: number;
  freeBytes?: (dir: string) => number;
  ownerName?: (uid: number) => string;
  now?: () => number;
  /** How long a request, or a download between two pieces, may give nothing. */
  idleMs?: number;
  /** fsync of one open file or folder. */
  fsync?: (fd: number) => void;
  out: (line: string) => void;
  /** Runs the check of an update. */
  exec?: Exec;
  /** Clones one file, or throws where the volume cannot: asked before an update counts the space it needs. */
  cloneFile?: (from: string, to: string) => void;
  /** The renames that swap an update in, or back. */
  rename?: (from: string, to: string) => void;
}
export interface InstallArgs {
  repo: string;
  dir: string;
  token?: string;
  dryRun?: boolean;
}

const STAGING = ".oupdate-new";
const OLD = ".oupdate-old";
/** A check that hangs would leave the new copy live and unchecked; loading a large model takes minutes. */
const CHECK_MS = 600_000;
/** Beside an old copy while its successor is live and not yet checked. */
const UNCHECKED = "~unchecked";
const STOPS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const RECORDS = ".cache/huggingface/download";
/** What the hub client itself writes under .cache/huggingface. Anything else there is somebody's. */
const CLIENT = /^\.cache\/huggingface\/(download\/(.*\/)?[^/]+\.(metadata|lock|incomplete)|\.gitignore(\.lock)?|CACHEDIR\.TAG)$/;
const MAX_FILES = 10_000;
const MAX_PAGES = 100;
const MAX_REDIRECTS = 5;
const IDLE_MS = 120_000;

interface Listed {
  path: string;
  size: number;
  hash: string;
  lfs: boolean;
}

class Refusal extends Error {}
/** A name as one safe line. */
const shown = (s: string) => JSON.stringify(s.slice(0, 200)).replace(/[\u007f-\u009f\u2028\u2029]/g, "?");

/** lstat, undefined when there is nothing there. */
function at(path: string) {
  try {
    return lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/** Every step of `rel` under `root` that exists is a plain folder: nothing is written through a link. */
function plainFolders(root: string, rel: string): void {
  let p = root;
  for (const step of rel.split("/")) {
    p = join(p, step);
    const st = at(p);
    if (!st) return;
    if (!st.isDirectory()) throw new Refusal(`${p} is not a folder`);
  }
}

/** The hub's answer to a request, redirects followed over https only; the token is sent to the hub and nowhere else. */
async function request(d: InstallDeps, url: string, token: string | undefined, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
  let next = url;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const u = new URL(next);
    if (u.protocol !== "https:") throw new Refusal("the hub redirected to an address that is not https");
    const auth: Record<string, string> = token && u.origin === HUB ? { authorization: `Bearer ${token}` } : {};
    const r = await d.fetch(u.href, { headers: { "user-agent": "oupdate", ...headers, ...auth }, redirect: "manual", signal, timeout: false } as RequestInit);
    const to = r.status >= 300 && r.status < 400 ? r.headers.get("location") : null;
    if (!to) return r;
    await r.body?.cancel().catch(() => {});
    next = new URL(to, u).href;
  }
  throw new Refusal("the hub redirected too many times");
}

async function json(d: InstallDeps, url: string, token: string | undefined): Promise<{ body: unknown; link: string | null }> {
  const r = await request(d, url, token, { accept: "application/json" }, AbortSignal.timeout(d.idleMs ?? IDLE_MS));
  if (r.status !== 200) throw new Refusal(`the hub answered ${r.status}${r.status === 401 || r.status === 403 ? " (no access: a private or gated repo needs a token)" : ""}`);
  return { body: await r.json(), link: r.headers.get("link") };
}

function goodPath(p: string): boolean {
  if (!p || p.length > 1024 || /[\u0000-\u001f\u007f\\]/.test(p) || p.startsWith("/")) return false;
  const steps = p.split("/");
  return steps.every((s) => s !== "" && s !== "." && s !== "..") && steps[0]!.toLowerCase() !== ".cache";
}

/** The current commit of the repo and its files. */
async function listing(d: InstallDeps, repo: string, token: string | undefined): Promise<{ commit: string; files: Listed[] }> {
  const api = `${HUB}/api/models/${repo.split("/").map(encodeURIComponent).join("/")}`;
  const commit = ((await json(d, api, token)).body as { sha?: unknown } | null)?.sha;
  if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit)) throw new Refusal("the hub's answer names no commit");
  const files: Listed[] = [];
  let url: string | undefined = `${api}/tree/${commit}?recursive=true`;
  for (let page = 0; url; page++) {
    if (page >= MAX_PAGES) throw new Refusal("the file list is too long");
    const r: { body: unknown; link: string | null } = await json(d, url, token);
    if (!Array.isArray(r.body)) throw new Refusal("the hub's file list is unreadable");
    for (const e of r.body as { type?: unknown; path?: unknown; size?: unknown; oid?: unknown; lfs?: { oid?: unknown; size?: unknown } }[]) {
      if (e?.type === "directory") continue;
      if (e?.type !== "file" || typeof e.path !== "string") throw new Refusal("the hub's file list holds an entry that is no file");
      if (!goodPath(e.path)) throw new Refusal(`the file list holds a path that is not taken: ${shown(e.path)}`);
      const lfs = e.lfs !== undefined && e.lfs !== null;
      const size = lfs ? e.lfs!.size : e.size;
      const hash = lfs ? e.lfs!.oid : e.oid;
      if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || typeof hash !== "string" || !(lfs ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{40}$/).test(hash))
        throw new Refusal(`the file list gives no size or hash for ${shown(e.path)}`);
      files.push({ path: e.path, size, hash, lfs });
    }
    if (files.length > MAX_FILES) throw new Refusal("the file list is too long");
    const next = /<([^>]+)>\s*;\s*rel="next"/.exec(r.link ?? "")?.[1];
    if (next && new URL(next).origin !== HUB) throw new Refusal("the file list continues on another host");
    url = next;
  }
  if (!files.length) throw new Refusal("the repo lists no files");
  // The volume may fold case: two such paths would be one file.
  const names = new Set(files.map((f) => f.path.normalize("NFC").toLowerCase()));
  if (names.size !== files.length) throw new Refusal("the file list holds the same path twice");
  return { commit, files };
}

async function hashOf(path: string, f: Listed): Promise<string> {
  const h = createHash(f.lfs ? "sha256" : "sha1");
  if (!f.lfs) h.update(`blob ${f.size}\0`);
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest("hex");
}

/**
 * The bytes staged for a listed file: a plain file under exactly its name, every folder to it too (in NFC), and no longer than listed. Reads only, and refuses
 * nothing: what an earlier commit left in the way counts for nothing here and is removed by prune().
 */
function stagedBytes(root: string, f: Listed): number {
  let p = root;
  for (const step of f.path.split("/")) {
    if (!at(p)?.isDirectory() || !readdirSync(p).some((n) => n.normalize("NFC") === step.normalize("NFC"))) return 0;
    p = join(p, step);
  }
  const st = at(p);
  return st?.isFile() && st.size <= f.size && !stale(root, f) ? st.size : 0;
}

/**
 * Whether the record beside a staged file names other content than the listed one. Such a file may be a clone left by an update that did not end: it shares the
 * live model's blocks, so fetching over it takes the whole file's room and removing it frees none.
 */
function stale(root: string, f: Listed): boolean {
  try {
    const r = record(root, f.path);
    return r !== undefined && r.hash !== f.hash;
  } catch {
    return false;
  }
}

/** What may stay in a staging folder, by NFC name and largest size: the listed files and their records, but neither of a stale one. */
function toKeep(root: string, files: Listed[]): Map<string, number> {
  return new Map(files.filter((f) => !stale(root, f)).flatMap((f): [string, number][] => [[f.path.normalize("NFC"), f.size], [`${RECORDS}/${f.path}.metadata`.normalize("NFC"), Infinity]]));
}

/**
 * The prune walk's fs boundary: listing a folder and unlinking one file. The seam a test reads the removal order through, so the rule does not lean on the order one volume
 * happens to list names in (ext4, tmpfs and APFS differ) (OUP-892 review). The real fs by default.
 */
interface Walk {
  readdir(d: string): string[];
  unlink(p: string): void;
}
const realWalk: Walk = { readdir: readdirSync, unlink: unlinkSync };

/**
 * prune with the one order the space count depends on: a stale clone goes before its record (OUP-892). The record is the only thing that keeps a clone from counting as
 * bytes already downloaded, and the walk reads .cache wherever readdir puts it — a run killed within the few unlinks between a record and its clone, or a walk that
 * throws when the clone will not unlink, would otherwise leave the clone standing with no record and the next run fetching the whole file over it on a nearly full disk.
 * So the stale records stay in keep through the walk and go last; a record that cannot go then stays harmlessly beside a clone that is gone.
 */
export function pruneStaged(root: string, files: Listed[], vol: Walk = realWalk): void {
  const staleRecs = files.filter((f) => stale(root, f)).map((f) => `${RECORDS}/${f.path}.metadata`.normalize("NFC"));
  const keep = toKeep(root, files);
  for (const r of staleRecs) keep.set(r, Infinity);
  prune(root, keep, "", vol);
  for (const r of staleRecs) {
    try {
      vol.unlink(join(root, r));
    } catch {
      /* only this record could not be taken: it stays beside the clone that is gone and the next run asks about it again (a clone that will not unlink throws from the walk itself, before this loop) */
    }
  }
}

function writeRecord(model: string, path: string, commit: string, hash: string, time: number): void {
  const rec = join(model, RECORDS, `${path}.metadata`);
  mkdirSync(dirname(rec), { recursive: true });
  writeFileSync(rec, `${commit}\n${hash}\n${time}\n`);
}

/** The bytes of a staged file to go on from: a plain file no longer than the listed one, else none (and it is removed). */
function have(path: string, f: Listed): number {
  const st = at(path);
  if (!st) return 0;
  if (st.isFile() && st.size <= f.size) return st.size;
  if (st.isDirectory()) throw new Refusal(`${shown(f.path)} is a folder where a file goes`);
  unlinkSync(path);
  return 0;
}

/** Fetches what is missing of one file and checks the whole of it. A short file stays for the next run; a wrong one is removed. */
async function fetchFile(d: InstallDeps, a: InstallArgs, commit: string, f: Listed, path: string): Promise<void> {
  // Twice at most: a staged file that was wrong before this run is fetched again from the start.
  for (let attempt = 0; ; attempt++) {
    let from = have(path, f);
    const fetched = from < f.size || !at(path);
    if (fetched) {
      const stop = new AbortController();
      let idle = setTimeout(() => stop.abort(new Error("no data")), d.idleMs ?? IDLE_MS);
      let fd: number | undefined;
      try {
        const url = `${HUB}/${a.repo}/resolve/${commit}/${f.path.split("/").map(encodeURIComponent).join("/")}`;
        const r = await request(d, url, a.token, from ? { range: `bytes=${from}-` } : {}, stop.signal);
        if (r.status === 200) from = 0;
        else if (!(r.status === 206 && from && r.headers.get("content-range")?.startsWith(`bytes ${from}-`))) throw new Refusal(`${shown(f.path)}: the download was answered ${r.status}`);
        fd = openSync(path, from ? "a" : "w");
        let size = from;
        for await (const chunk of r.body ?? []) {
          clearTimeout(idle);
          idle = setTimeout(() => stop.abort(new Error("no data")), d.idleMs ?? IDLE_MS);
          size += chunk.length;
          if (size > f.size) {
            unlinkSync(path);
            throw new Refusal(`${shown(f.path)}: the download is longer than the listed ${f.size} bytes`);
          }
          for (let off = 0; off < chunk.length; ) off += writeSync(fd, chunk, off);
        }
      } finally {
        clearTimeout(idle);
        if (fd !== undefined) closeSync(fd);
      }
    }
    const size = statSync(path).size;
    if (size !== f.size) throw new Refusal(`${shown(f.path)}: ${size} of ${f.size} bytes; run again to resume`);
    if ((await hashOf(path, f)) === f.hash) return;
    unlinkSync(path);
    if (attempt || (fetched && !from)) throw new Refusal(`${shown(f.path)}: the content does not match the hash the hub lists`);
  }
}

/**
 * Removes what cannot count toward a listed file: a name the list does not hold (a file of an earlier commit, an old record, a name that differs in case),
 * and under a listed name whatever is no plain file of at most the listed size. So what takes room and is of no use is gone before space is asked for.
 * `keep` maps NFC names to sizes: a volume may store either form, and the list never holds both.
 */
function prune(root: string, keep: Map<string, number>, rel = "", vol: Walk = realWalk): void {
  for (const name of vol.readdir(join(root, rel))) {
    const r = rel ? `${rel}/${name}` : name;
    const p = join(root, r);
    const st = lstatSync(p);
    const size = keep.get(r.normalize("NFC"));
    if (st.isDirectory()) {
      prune(root, keep, r, vol);
      if (!vol.readdir(p).length) rmdirSync(p);
    } else if (size === undefined || !st.isFile() || st.size > size) vol.unlink(p);
  }
}

/** The files under a folder by the names the volume gives them, in NFC. */
function names(root: string, rel = ""): string[] {
  return readdirSync(join(root, rel)).flatMap((name) => {
    const r = rel ? `${rel}/${name}` : name;
    return lstatSync(join(root, r)).isDirectory() ? names(root, r) : [r.normalize("NFC")];
  });
}

/**
 * Every file under a folder, every folder, and the folder itself, put to disk with fsync before the rename. fsync is not F_FULLFSYNC on macOS: this does not claim
 * to survive a power cut (as apply/fs.ts). A folder that cannot be synced (a file system without it) is no failure; a file that cannot is one.
 */
function flushTree(path: string, fsync: (fd: number) => void): void {
  const folder = lstatSync(path).isDirectory();
  if (folder) for (const name of readdirSync(path)) flushTree(join(path, name), fsync);
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    fsync(fd);
  } catch (e) {
    if (!folder) throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function mustOwn(d: InstallDeps, root: string): void {
  const st = statSync(root, { throwIfNoEntry: false });
  if (!st?.isDirectory()) throw new Refusal(`${root} is not a folder`);
  if (st.uid !== d.uid) {
    const name = d.ownerName ?? ((uid: number) => Bun.spawnSync(["/usr/bin/id", "-nu", String(uid)]).stdout.toString().trim() || `uid ${uid}`);
    throw new Refusal(`${root} is owned by ${name(st.uid)}: run this as that user (nothing is written by another)`);
  }
}

const freeAt = (d: InstallDeps, root: string) => (d.freeBytes ?? ((p: string) => { const s = statfsSync(p); return s.bavail * s.bsize; }))(root);

/** The staging folder made whole: every listed file fetched or checked, nothing else, each with its record. */
async function stage(d: InstallDeps, a: InstallArgs, commit: string, files: Listed[], staged: string): Promise<void> {
  for (const f of files) {
    const path = join(staged, f.path);
    mkdirSync(dirname(path), { recursive: true });
    await fetchFile(d, a, commit, f, path);
  }
  // Two listed names the volume takes for one leave one of them: what goes live is every listed file under its own name.
  const there = new Set(names(staged));
  const lost = files.find((f) => !there.has(f.path.normalize("NFC")));
  if (lost) throw new Refusal(`the volume holds no file under that name beside the other listed ones: ${shown(lost.path)}`);
  const time = (d.now ?? Date.now)() / 1000;
  for (const f of files) writeRecord(staged, f.path, commit, f.hash, time);
  flushTree(staged, d.fsync ?? fsyncSync);
}

/** The model's lock, taken; "~" is in no repo id, so this name is no model's staging folder. */
async function lockModel(root: string, repo: string): Promise<string> {
  const path = `${join(root, STAGING, repo)}~lock`;
  for (const p of [path, `${path}.info`]) if (at(p) && !at(p)!.isFile()) throw new Refusal(`${p} is not a file`);
  if (!(await realTakeLock(path))) throw new Refusal(`another run is installing or updating ${repo} in ${root}`);
  return path;
}

/** Whether the volume under the staging folder clones: asked of one unchanged file, which costs nothing where it cannot. */
function canClone(d: InstallDeps, from: string, probe: string): boolean {
  mkdirSync(dirname(probe), { recursive: true });
  if (at(probe)) unlinkSync(probe);
  try {
    (d.cloneFile ?? ((f: string, t: string) => copyFileSync(f, t, constants.COPYFILE_FICLONE_FORCE)))(from, probe);
    return true;
  } catch {
    return false;
  } finally {
    if (at(probe)) unlinkSync(probe);
  }
}

/** An error as one safe line: a file system error names the whole path, listed name and all. */
function said(e: unknown): string {
  const why = e instanceof Error ? e.message : String(e);
  return why.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");
}

/** Removes the staging or old-copy folders that are empty; one that holds another model's stays. */
function dropEmpty(root: string, top: string, org: string): void {
  for (const p of [join(root, top, org), join(root, top)]) {
    try {
      rmdirSync(p);
    } catch {}
  }
}

export async function installModel(a: InstallArgs, d: InstallDeps): Promise<number> {
  let lock: string | undefined;
  try {
    if (!REPO_ID.test(a.repo)) throw new Refusal(`not a hub repo id "<org>/<model>": ${shown(a.repo)}`);
    const root = a.dir;
    mustOwn(d, root);
    const [org] = a.repo.split("/") as [string, string];
    const live = join(root, a.repo);
    const staged = join(root, STAGING, a.repo);
    plainFolders(root, org);
    plainFolders(root, `${STAGING}/${a.repo}`);
    if (at(live)) throw new Refusal(`${live} is already there; "oupdate models update" updates it`);
    const old = join(root, OLD, a.repo);
    plainFolders(root, `${OLD}/${a.repo}`);
    if (at(old)) throw new Refusal(`an update of ${a.repo} did not end, its old copy is at ${old}: "oupdate models update" puts it back`);

    const { commit, files } = await listing(d, a.repo, a.token);
    const missing = () => files.reduce((n, f) => n + f.size - stagedBytes(staged, f), 0);
    const freeNow = () => freeAt(d, root);
    let need = missing();
    let free = freeNow();
    d.out(`${a.repo} at ${commit}: ${files.length} files, ${need} bytes to fetch, ${free} free; target ${live}`);
    if (a.dryRun) {
      for (const f of files) d.out(`  ${shown(f.path)} ${f.size}`);
      return 0;
    }
    const space = () => {
      if (need > free) throw new Refusal(`not enough free space: ${need} bytes to fetch, ${free} free`);
    };
    // With something staged, pruning may free space: asked after it. With nothing, a refusal here writes nothing at all.
    if (!at(staged)) space();

    lock = await lockModel(root, a.repo);
    // Asked under the lock: a run that just ended may have put the model there.
    if (at(live)) throw new Refusal(`${live} is already there; "oupdate models update" updates it`);
    // Before anything is counted as here: only what can count toward a listed file stays in the staging folder.
    if (at(staged)) pruneStaged(staged, files);
    need = missing();
    free = freeNow();
    space();

    await stage(d, a, commit, files, staged);
    // Asked again: the download may have taken hours.
    plainFolders(root, org);
    if (at(live)) throw new Refusal(`${live} appeared during the download; the new copy is left in ${staged}`);
    mkdirSync(join(root, org), { recursive: true });
    renameSync(staged, live);
    dropEmpty(root, STAGING, org);
    d.out(`installed ${a.repo} at ${commit} in ${live}`);
    return 0;
  } catch (e) {
    d.out(`not installed: ${said(e)}`);
    return 1;
  } finally {
    if (lock) await realReleaseLock(lock);
  }
}

/** The commit and hash a file's record names, undefined without a readable record. */
function record(model: string, rel: string): { commit: string; hash: string } | undefined {
  const path = join(model, RECORDS, `${rel}.metadata`);
  plainFolders(model, dirname(`${RECORDS}/${rel}`));
  if (!at(path)?.isFile()) return undefined;
  const [commit = "", hash = ""] = readFileSync(path, "utf8").split("\n");
  return { commit, hash };
}

/** The files of a model folder that removing it would lose: not the ones the new copy holds, not the ones still as their record says they were downloaded. */
async function ownFiles(model: string, kept: Set<string>, rel = ""): Promise<string[]> {
  const own: string[] = [];
  for (const name of readdirSync(join(model, rel)).sort()) {
    const r = rel ? `${rel}/${name}` : name;
    const st = lstatSync(join(model, r));
    if (st.isFile() && CLIENT.test(r)) continue;
    if (st.isDirectory()) own.push(...(await ownFiles(model, kept, r)));
    else if (!kept.has(r)) {
      const hash = st.isFile() ? record(model, r)?.hash : undefined;
      if (!hash || (await hashOf(join(model, r), { path: r, size: st.size, hash, lfs: hash.length === 64 })) !== hash) own.push(r);
    }
  }
  return own;
}

export async function updateModel(a: InstallArgs & { check?: string[] }, d: InstallDeps): Promise<number> {
  let lock: string | undefined;
  try {
    if (!REPO_ID.test(a.repo)) throw new Refusal(`not a hub repo id "<org>/<model>": ${shown(a.repo)}`);
    const root = a.dir;
    mustOwn(d, root);
    const [org] = a.repo.split("/") as [string, string];
    const live = join(root, a.repo);
    const staged = join(root, STAGING, a.repo);
    const old = join(root, OLD, a.repo);
    for (const rel of [a.repo, `${STAGING}/${a.repo}`, `${OLD}/${a.repo}`]) plainFolders(root, rel);
    // Before the lock, so that a mistyped id leaves nothing behind; everything that decides what to move is asked under it.
    if (!at(live) && !at(old)) throw new Refusal(`no model at ${live}; "oupdate models install" installs one`);
    if (!a.dryRun) lock = await lockModel(root, a.repo);
    if (at(live) && at(old) && at(`${old}${UNCHECKED}`)) throw new Refusal(`the check of the new copy at ${live} never finished, so it is unchecked: move the old copy at ${old} back in its place, or remove the old copy once the new one works`);
    if (at(live) && at(old)) throw new Refusal(`an earlier update's old copy is at ${old}: remove it once ${live} works, or move it back in place of it`);
    // A run cut off between the two renames.
    let base = live;
    if (!at(live)) {
      if (a.dryRun) {
        d.out(`${live} is missing: a run would first have it put back from ${old}`);
        base = old;
      } else {
        mkdirSync(join(root, org), { recursive: true });
        renameSync(old, live);
        dropEmpty(root, OLD, org);
        d.out(`${live} was missing: the old copy is put back`);
      }
    }

    // A marker with no old copy beside it says nothing any more.
    if (!a.dryRun && !at(old) && at(`${old}${UNCHECKED}`)) unlinkSync(`${old}${UNCHECKED}`);

    const { commit, files } = await listing(d, a.repo, a.token);
    // Each unchanged file with its time of change when it was read: one touched since is looked at again before the old copy goes.
    const unchanged = new Map<string, number>();
    let recorded = true;
    for (const f of files) {
      plainFolders(base, dirname(f.path));
      const st = at(join(base, f.path));
      if (st?.isFile() && st.size === f.size && (await hashOf(join(base, f.path), f)) === f.hash) unchanged.set(f.path, st.mtimeMs);
      recorded &&= record(base, f.path)?.commit === commit;
    }
    if (recorded && unchanged.size === files.length) {
      d.out(`${a.repo} is already current at ${commit}`);
      return 0;
    }

    // As install does: only what can count toward a listed file stays in the staging folder, before space is asked for and before anything is written into it.
    if (!a.dryRun && at(staged)) pruneStaged(staged, files);
    // Where the volume cannot clone, an unchanged file is a full copy and needs its room like a fetched one.
    const [first] = unchanged.keys();
    const clones = a.dryRun || first === undefined || canClone(d, join(base, first), `${staged}~clone`);
    const need = files.reduce((n, f) => n + (unchanged.has(f.path) && clones ? 0 : f.size - stagedBytes(staged, f)), 0);
    const free = freeAt(d, root);
    d.out(`${a.repo} to ${commit}: ${files.length} files, ${unchanged.size} unchanged, ${need} bytes ${clones ? "to fetch" : "to fetch or copy (the volume cannot clone)"}, ${free} free; target ${live}`);
    if (a.dryRun) {
      for (const f of files) if (!unchanged.has(f.path)) d.out(`  ${shown(f.path)} ${f.size}`);
      return 0;
    }
    if (need > free) throw new Refusal(`not enough free space: ${need} bytes to ${clones ? "fetch" : "fetch or copy"}, ${free} free`);
    // A folder that cannot be read for this is refused here, before anything is fetched or moved.
    await ownFiles(live, new Set(unchanged.keys()));

    for (const f of files) {
      if (!unchanged.has(f.path)) continue;
      const to = join(staged, f.path);
      mkdirSync(dirname(to), { recursive: true });
      // Removed first: a copy onto a link would write through it.
      if (at(to)) unlinkSync(to);
      // The record first: a run cut off from here on leaves a copy the next one can tell from a download.
      writeRecord(staged, f.path, commit, f.hash, (d.now ?? Date.now)() / 1000);
      copyFileSync(join(live, f.path), to, constants.COPYFILE_FICLONE);
    }
    await stage(d, a, commit, files, staged);

    // Asked again: the download may have taken hours.
    for (const rel of [a.repo, `${OLD}/${a.repo}`]) plainFolders(root, rel);
    if (at(old)) throw new Refusal(`${old} appeared during the download; the new copy is left in ${staged}`);
    const rename = d.rename ?? renameSync;
    const marker = `${old}${UNCHECKED}`;
    mkdirSync(join(root, OLD, org), { recursive: true });
    // A stop signal (Ctrl-C, a closed terminal) stops the check and puts the old copy back. The marker is for what cannot be caught.
    let stoppedBy: string | undefined;
    let killing: Promise<void> | undefined;
    let saidStop: (value: "stopped") => void = () => {};
    // A check that left a process outside its group holding its output keeps the exec read open past the kill: a stop must not sit out the check's whole bound with the
    // unchecked copy live, so the stop also ends the wait for the answer (OUP-892). What the late answer says is then no one's: the stop's own words say what happened.
    const stopWait = new Promise<"stopped">((res) => (saidStop = res));
    const stop = (signal: string) => {
      stoppedBy ??= signal;
      killing ??= killLive();
      saidStop("stopped");
    };
    if (a.check) {
      writeFileSync(marker, "");
      for (const s of STOPS) process.on(s, stop);
    }
    try {
      rename(live, old);
      try {
        rename(staged, live);
      } catch (e) {
        rename(old, live);
        if (at(marker)) unlinkSync(marker);
        throw e;
      }
      dropEmpty(root, STAGING, org);

      if (!a.check) {
        d.out(`updated ${a.repo} to ${commit}; no check is configured (apply.models.check), so the old copy is kept at ${old}: remove it once the model works`);
        return 0;
      }
      d.out(`the new copy is live and not yet checked, the old copy is at ${old}; running the check (at most ${CHECK_MS / 60_000} minutes)`);
      let failed: string | undefined;
      try {
        // soft: a check that ignores SIGTERM is waited out to its SIGKILL, not left running when this command ends.
        const r = await Promise.race([(d.exec ?? realExec)([...a.check, a.repo], { timeoutMs: CHECK_MS, soft: true }), stopWait]);
        failed = r === "stopped" ? undefined : r.timedOut ? "ran out of time" : r.rc === 0 ? undefined : `exit ${r.rc}`;
      } catch (e) {
        failed = said(e);
      }
      await killing;
      if (stoppedBy) failed = `stopped by ${stoppedBy}`;
      if (failed !== undefined) {
        try {
          // What was added or edited in the new copy while the check ran must outlive the next run's pruning: that copy is then set aside whole.
          const mine = await ownFiles(live, new Set()).catch(() => ["(not readable)"]);
          const aside = mine.length ? `${staged}~kept-${(d.now ?? Date.now)()}` : staged;
          mkdirSync(join(root, STAGING, org), { recursive: true });
          rename(live, aside);
          rename(old, live);
          unlinkSync(marker);
          dropEmpty(root, OLD, org);
          d.out(`not updated: the check failed (${failed}); the old copy is put back, the new one is in ${aside}${mine.length ? `, kept because of files changed in it: ${mine.map(shown).join(", ")}` : ""}`);
        } catch (e) {
          d.out(`not updated: the check failed (${failed}) and the old copy could not be put back (${said(e)}): ${live} may hold the new copy that failed, the old one is at ${old}`);
        }
        return 1;
      }
      // From here the update is done and checked: what goes wrong with the old copy does not change that.
      try {
        unlinkSync(marker);
        // Read again from the old copy: a file may have been added or edited while the new one was fetched and checked.
        const own = await ownFiles(old, new Set([...unchanged].filter(([path, time]) => at(join(old, path))?.mtimeMs === time).map(([path]) => path)));
        if (own.length) {
          d.out(`updated ${a.repo} to ${commit}; the old copy is kept at ${old}, it holds files that are not the hub's as downloaded: ${own.map(shown).join(", ")}`);
          return 0;
        }
        // Under another name first: a removal that stops half way must never be offered for restore.
        const doomed = `${old}~removing-${(d.now ?? Date.now)()}`;
        rename(old, doomed);
        try {
          rmSync(doomed, { recursive: true });
        } catch (e) {
          d.out(`updated ${a.repo} to ${commit}; the old copy could not be removed (${said(e)}): what is left of it is in ${doomed}, delete it by hand`);
          return 0;
        }
        dropEmpty(root, OLD, org);
      } catch (e) {
        d.out(`updated ${a.repo} to ${commit}; the old copy at ${old} could not be removed (${said(e)})`);
        return 0;
      }
      d.out(`updated ${a.repo} to ${commit} in ${live}`);
      return 0;
    } finally {
      for (const s of STOPS) process.off(s, stop);
    }
  } catch (e) {
    d.out(`not updated: ${said(e)}`);
    return 1;
  } finally {
    if (lock) await realReleaseLock(lock);
  }
}
