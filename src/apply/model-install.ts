// `oupdate models install <org>/<model>`: the files of the hub repo's current commit, put into <dir>/<org>/<model>. Run by hand only; no scheduled run downloads anything.
//
// Every file is fetched into <dir>/.oupdate-new/<org>/<model> (a name model loaders and the model notices skip), checked there for size and hash (sha256 for a
// large file, the git blob id for the rest), given the hub client's record (.cache/huggingface/download/<file>.metadata), and only then is the folder renamed
// into place. A run that stops early leaves the staging folder, and the next one goes on from it. A model already there is left alone: updating one is not done here.
// Only the owner of the models folder installs into it. No link is written through, and no path the hub lists may leave the model's folder.
// One run per model at a time: a kernel lock on a file beside the staging folder, which stays, holds from the first staged byte to the rename.

import { createHash } from "node:crypto";
import { closeSync, createReadStream, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmdirSync, statfsSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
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
}
export interface InstallArgs {
  repo: string;
  dir: string;
  token?: string;
  dryRun?: boolean;
}

const STAGING = ".oupdate-new";
const RECORDS = ".cache/huggingface/download";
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
  return st?.isFile() && st.size <= f.size ? st.size : 0;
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
function prune(root: string, keep: Map<string, number>, rel = ""): void {
  for (const name of readdirSync(join(root, rel))) {
    const r = rel ? `${rel}/${name}` : name;
    const p = join(root, r);
    const st = lstatSync(p);
    const size = keep.get(r.normalize("NFC"));
    if (st.isDirectory()) {
      prune(root, keep, r);
      if (!readdirSync(p).length) rmdirSync(p);
    } else if (size === undefined || !st.isFile() || st.size > size) unlinkSync(p);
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

export async function installModel(a: InstallArgs, d: InstallDeps): Promise<number> {
  let lock: string | undefined;
  try {
    if (!REPO_ID.test(a.repo)) throw new Refusal(`not a hub repo id "<org>/<model>": ${shown(a.repo)}`);
    const root = a.dir;
    const st = statSync(root, { throwIfNoEntry: false });
    if (!st?.isDirectory()) throw new Refusal(`${root} is not a folder`);
    if (st.uid !== d.uid) {
      const name = d.ownerName ?? ((uid: number) => Bun.spawnSync(["/usr/bin/id", "-nu", String(uid)]).stdout.toString().trim() || `uid ${uid}`);
      throw new Refusal(`${root} is owned by ${name(st.uid)}: run this as that user (nothing is written by another)`);
    }
    const [org] = a.repo.split("/") as [string, string];
    const live = join(root, a.repo);
    const staged = join(root, STAGING, a.repo);
    plainFolders(root, org);
    plainFolders(root, `${STAGING}/${a.repo}`);
    if (at(live)) throw new Refusal(`${live} is already there; updating a model is not done by this command`);

    const { commit, files } = await listing(d, a.repo, a.token);
    const missing = () => files.reduce((n, f) => n + f.size - stagedBytes(staged, f), 0);
    const freeNow = () => (d.freeBytes ?? ((p: string) => { const s = statfsSync(p); return s.bavail * s.bsize; }))(root);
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

    // "~" is in no repo id, so this name is no model's staging folder.
    const path = `${staged}~lock`;
    for (const p of [path, `${path}.info`]) if (at(p) && !at(p)!.isFile()) throw new Refusal(`${p} is not a file`);
    if (!(await realTakeLock(path))) throw new Refusal(`another run is installing ${a.repo} into ${root}`);
    lock = path;
    // Asked under the lock: a run that just ended may have put the model there.
    if (at(live)) throw new Refusal(`${live} is already there; updating a model is not done by this command`);
    // Before anything is counted as here: only what can count toward a listed file stays in the staging folder.
    const keep = new Map(files.map((f) => [f.path.normalize("NFC"), f.size]));
    if (at(staged)) prune(staged, keep);
    need = missing();
    free = freeNow();
    space();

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
    for (const f of files) {
      const rec = join(staged, RECORDS, `${f.path}.metadata`);
      mkdirSync(dirname(rec), { recursive: true });
      writeFileSync(rec, `${commit}\n${f.hash}\n${time}\n`);
    }
    flushTree(staged, d.fsync ?? fsyncSync);
    // Asked again: the download may have taken hours.
    plainFolders(root, org);
    if (at(live)) throw new Refusal(`${live} appeared during the download; the new copy is left in ${staged}`);
    mkdirSync(join(root, org), { recursive: true });
    renameSync(staged, live);
    d.out(`installed ${a.repo} at ${commit} in ${live}`);
    return 0;
  } catch (e) {
    // A file system error names the whole path, listed name and all.
    const why = e instanceof Error ? e.message : String(e);
    d.out(`not installed: ${e instanceof Refusal ? why : why.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?")}`);
    return 1;
  } finally {
    if (lock) await realReleaseLock(lock);
  }
}
