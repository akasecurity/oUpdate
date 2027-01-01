// OUP-914: the "models" part of the status file: what takes space under the model folders, and who says it is in use.
// Read only. The listing never descends through a link (lstat), so nothing outside a root is listed. Claims are followed
// wherever they lead, links outside the roots included: what cannot be followed makes "unclaimed" unknown. A file or
// folder is known by its device and inode, never by the text of its path (another case, another Unicode form, another
// mount spelling of the same thing). Every read
// is async and inside one time limit, so a dead mount neither blocks nor outlasts it. It stops with the run and never throws.
//
// Sizes are file sizes, a hard-linked file counted once. APFS clones share blocks that Node's file APIs cannot see, so
// two cloned files both count in full (`clonesDetected: false`).

import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, readlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, posix } from "node:path";
import { plainLine } from "./fail-text.ts";
import { isoZone } from "./last-run.ts";
import { REPO_ID, recordedCommit, type ModelsConfig, type ModelsFs } from "./model-notices.ts";

export const CLAIM_KINDS = ["served", "manifest", "router", "hand"] as const;
export type ClaimKind = (typeof CLAIM_KINDS)[number];
export interface Claim {
  path: string;
  kind: ClaimKind;
  by: string;
  why: string;
  until?: string;
}

/** The claims of a list from the config or a claim file; throws on anything else, so a half-read list is never taken for the whole. */
export function parseClaims(v: unknown, where: string): Claim[] {
  if (!Array.isArray(v)) throw new Error(`${where} must be a list of claims`);
  return v.map((c: Record<string, unknown> | null, i) => {
    const at = `${where}[${i}]`;
    if (!c || typeof c !== "object") throw new Error(`${at} must be an object`);
    for (const k of Object.keys(c)) if (!["path", "kind", "by", "why", "until"].includes(k)) throw new Error(`${at}: unknown key ${k}`);
    const { path, kind, by, why, until } = c;
    if (typeof path !== "string" || !(isAbsolute(path) || path.startsWith("~/"))) throw new Error(`${at}.path must be an absolute path or start with ~/`);
    if (!CLAIM_KINDS.includes(kind as ClaimKind)) throw new Error(`${at}.kind must be one of ${CLAIM_KINDS.join(", ")}`);
    if (typeof by !== "string" || !by || typeof why !== "string" || !why) throw new Error(`${at}.by and ${at}.why must be texts`);
    if (until !== undefined && typeof until !== "string") throw new Error(`${at}.until must be a text`);
    return { path, kind: kind as ClaimKind, by, why, ...(until === undefined ? {} : { until }) };
  });
}

export interface ModelEntry {
  /** The full path: of a folder or file; for one quantization of a folder, its first file; for what is left of that folder, "<folder> (other files)". */
  id: string;
  /** What removing the entry frees; null when part of it could not be read. */
  bytes: number | null;
  /** Held by a hard link from somewhere else too. */
  sharedBytes: number | null;
  modified: string | null;
  source: { repo: string; commit: string | null } | null;
  claims: { kind: ClaimKind; by: string; why: string; until: string | null }[];
  /** true: no claim, and every claim source was read. null: not known. */
  unclaimed: boolean | null;
  /** The paths of an entry that is only part of a folder: what to remove, since the id is not the whole of it. */
  files?: string[];
  /** false: `files` is cut, so the entry cannot be removed from this listing. */
  removable: boolean;
}
export interface ModelsStatus {
  state: "listed" | "not-configured" | "partial";
  readAt: string | null;
  roots: { path: string; state: "read" | "absent" | "unreadable" }[];
  /** One per kind a source holds; kind null: a source that holds none, or could not be read. path null: the config's own list. */
  claimSources: { kind: ClaimKind | null; state: "read" | "unreadable"; path: string | null }[];
  entries: ModelEntry[];
  left: number;
  clonesDetected: false;
  /** What a removal left under its working name: "removing" is whole, "deleting" may be part gone. */
  leftovers?: { path: string; state: "removing" | "deleting" }[];
}
/** A hub cache's lock folders and oUpdate's own: no server loads from them, so a match there is no second place. */
const NOT_SERVED = /\/(\.locks|\.oupdate-[^/]*)(\/|$)/;
const LEFTOVER = /^\.oupdate-(removing|deleting)-/;
/** The longest one engine is waited for. */
const ENGINE_CAP_MS = 5_000;

/** The ids each engine serves; undefined for one that does not answer with its list. */
export async function servedIds(engines: { url: string }[], io: ModelsIo = realIo): Promise<{ url: string; ids: string[] | undefined }[]> {
  return Promise.all(engines.map(async ({ url }) => {
    try {
      const data = (JSON.parse((await io.get!(`${url}/v1/models`))) as { data?: unknown }).data;
      if (!Array.isArray(data) || !data.every((m) => typeof m?.id === "string" && m.id)) return { url, ids: undefined };
      return { url, ids: data.map((m) => m.id as string) };
    } catch {
      return { url, ids: undefined };
    }
  }));
}
export const noModels = (): ModelsStatus => ({ state: "not-configured", readAt: null, roots: [], claimSources: [], entries: [], left: 0, clonesDetected: false });

/** The longest the whole listing takes; what is not read by then is left out and the state is "partial". */
export const MODELS_STATUS_CAP_MS = 60_000;
/** A claim file larger than this is unreadable. */
export const CLAIM_FILE_MAX = 1024 * 1024;
/** The most paths one entry carries, and the most claims: one huge entry must not crowd out the rest of the file. */
export const ENTRY_FILES_MAX = 200;
export const ENTRY_CLAIMS_MAX = 20;

/** The reads of the listing, all async so that one that never answers is left behind at the time limit. */
export interface ModelsIo {
  lstat(path: string): Promise<BigIntStats>;
  readdir(path: string): Promise<string[]>;
  readlink(path: string): Promise<string>;
  /** The first `bytes` of a regular file, never through a link at the path; undefined for anything else. */
  head(path: string, bytes: number): Promise<string | undefined>;
  /** The body of a 200 answer to a GET of a local engine; throws otherwise. */
  get?(url: string): Promise<string>;
}
export const realIo: ModelsIo = {
  get: async (url) => {
    const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(ENGINE_CAP_MS) });
    if (r.status !== 200) throw new Error(`${url}: ${r.status}`);
    return r.text();
  },
  lstat: (p) => lstat(p, { bigint: true }),
  readdir: (p) => readdir(p),
  readlink: (p) => readlink(p),
  head: async (p, bytes) => {
    try {
      // A stat first, so a device or a FIFO is never opened; O_NONBLOCK and the second stat cover one swapped in after it.
      if (!(await lstat(p)).isFile()) return undefined;
      const file = await open(p, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        const st = await file.stat();
        if (!st.isFile()) return undefined;
        const buf = Buffer.alloc(Math.min(bytes, st.size));
        let got = 0;
        while (got < buf.length) {
          const { bytesRead } = await file.read(buf, got, buf.length - got, got);
          if (!bytesRead) break;
          got += bytesRead;
        }
        return buf.subarray(0, got).toString("utf8");
      } finally {
        await file.close();
      }
    } catch {
      return undefined;
    }
  },
};

export interface ModelsStatusEnv {
  home: string;
  stopping?: () => boolean;
  now?: () => number;
  capMs?: number;
}

/** A path as configured, and the same with every link resolved (claims are matched on the second). */
interface At {
  path: string;
  real: string;
}
interface FileAt extends At {
  inode: string;
  links: number;
  size: number;
  mtime: number;
}
interface LinkAt extends At {
  inode: string;
  /** The identity of what the link leads to (it names a hub cache's blobs); undefined when that cannot be told. */
  target?: string;
}
/** One thing under a root, walked whole. */
interface Found {
  at: At;
  folder: boolean;
  files: FileAt[];
  links: LinkAt[];
  /** The identity of the entry and of every folder, file and link in it, by real path. */
  ids: Map<string, string>;
  unreadable: boolean;
  /** Another root lies inside: removing the folder would remove more than is counted here. */
  nested: boolean;
  source: ModelEntry["source"];
}

const JUNK = ".DS_Store";
const WEIGHTS = /\.(?:safetensors|gguf|bin|npz|pt|pth)$|^(?:config|model_index)\.json$/;
const HUB_DIR = /^models--(.+?)--(.+)$/;
const SHA = /^[0-9a-f]{40}$/;
/** A quantization's mark in a GGUF file's path. */
const QUANT = /(?:^|[-._/])(?:I?Q\d+(?:_[A-Z0-9]+)*|TQ\d+(?:_[A-Z0-9]+)*|BF16|FP?16|F32)(?=$|[-._/])/i;

const under = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
const gone = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";

/** What a file system object is, whatever path it is reached by. */
const idOf = (st: BigIntStats) => `${st.dev}:${st.ino}`;

class Halt extends Error {}
/** A folder that was no longer the folder once its names were read. */
class Swapped extends Error {}

/** A folder's names; thrown away when the folder became a link (or anything else) while it was read. */
async function names(io: ModelsIo, dir: string): Promise<string[]> {
  const got = await io.readdir(dir);
  if (!(await io.lstat(dir)).isDirectory()) throw new Swapped(dir);
  return got.filter((n) => n !== JUNK).sort();
}

interface Resolved {
  real: string;
  hops: string[];
  /** Set when a part does not exist: the folder that does, and whether a link led to the missing part (it dangles). */
  missing?: { at: string; dangling: boolean };
}

/**
 * `path` with every link resolved, one at a time, and the links passed; ".." is taken from where the walk really is.
 * A part that does not exist ends the walk: the rest stands under the nearest folder that does. Any other failure (no
 * access, a loop) is thrown.
 */
export async function resolveAll(io: ModelsIo, path: string): Promise<Resolved> {
  let rest = path.split("/").filter((p) => p && p !== ".");
  let at = "";
  /** How many of the parts still to walk came from a link's target. */
  let linked = 0;
  const hops: string[] = [];
  while (rest.length) {
    const name = rest.shift()!;
    const fromLink = linked > 0;
    if (fromLink) linked--;
    if (name === "..") {
      at = at.slice(0, Math.max(0, at.lastIndexOf("/")));
      continue;
    }
    const next = `${at}/${name}`;
    let st: BigIntStats;
    try {
      st = await io.lstat(next);
    } catch (e) {
      if (!gone(e)) throw e;
      // A ".." after a part that is not there leads nowhere that can be told.
      return { real: posix.normalize([next, ...rest].join("/")), hops, missing: { at: at || "/", dangling: fromLink || rest.includes("..") } };
    }
    if (!st.isSymbolicLink()) {
      at = next;
      continue;
    }
    if (hops.push(next) > 40) throw new Error(`too many links at ${path}`);
    const to = await io.readlink(next);
    if (isAbsolute(to)) at = "";
    const parts = to.split("/").filter((p) => p && p !== ".");
    linked += parts.length;
    rest = parts.concat(rest);
  }
  return { real: at || "/", hops };
}

async function linkAt(io: ModelsIo, at: At, st: BigIntStats): Promise<LinkAt> {
  const target = await resolveAll(io, at.real).then((r) => (r.missing ? undefined : io.lstat(r.real).then(idOf))).catch(() => undefined);
  return { ...at, inode: idOf(st), ...(target === undefined ? {} : { target }) };
}

/** A folder that holds a model itself: weights or a config at its top, a download record folder, or a hub cache folder. */
async function isModel(io: ModelsIo, real: string): Promise<boolean> {
  if (HUB_DIR.test(basename(real))) return true;
  return (await io.readdir(real).catch(() => [] as string[])).some((n) => WEIGHTS.test(n) || n === ".cache");
}

async function walk(io: ModelsIo, at: At, st: BigIntStats, into: Found, roots: ReadonlySet<string>, halted: () => boolean): Promise<void> {
  if (halted()) throw new Halt();
  into.ids.set(at.real, idOf(st));
  if (st.isSymbolicLink()) {
    into.links.push(await linkAt(io, at, st));
  } else if (st.isFile()) {
    into.files.push({ ...at, inode: idOf(st), links: Number(st.nlink), size: Number(st.size), mtime: Number(st.mtimeMs) });
  } else if (st.isDirectory()) {
    let list: string[];
    try {
      list = await names(io, at.real);
    } catch (e) {
      if (!gone(e)) into.unreadable = true;
      return;
    }
    for (const n of list) {
      const child = { path: `${at.path}/${n}`, real: `${at.real}/${n}` };
      try {
        const kid = await io.lstat(child.real);
        // A root inside another is listed as itself, once.
        if (roots.has(idOf(kid))) {
          into.nested = true;
          continue;
        }
        await walk(io, child, kid, into, roots, halted);
      } catch (e) {
        if (e instanceof Halt) throw e;
        if (!gone(e)) into.unreadable = true;
      }
    }
  }
}

/** The download-record reader's surface (model-notices.ts) over the async reads. */
const recordsFs = (io: ModelsIo): ModelsFs => ({
  isDir: async (p) => (await io.lstat(p).catch(() => undefined))?.isDirectory() ?? false,
  listDir: (p) => io.readdir(p).catch(() => []),
  kind: async (p) => {
    const st = await io.lstat(p).catch(() => undefined);
    return st === undefined ? undefined : st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : "file";
  },
  readHead: (p, bytes) => io.head(p, bytes),
});

/** Where a found folder came from: the hub cache's own name and ref, the download records, or the config's sources. */
async function sourceOf(cfg: ModelsConfig, io: ModelsIo, root: string, at: At, folder: boolean, home: string): Promise<ModelEntry["source"]> {
  const hub = folder ? HUB_DIR.exec(basename(at.path)) : null;
  if (hub) {
    const repo = `${hub[1]}/${hub[2]}`;
    const ref = ((await io.head(`${at.real}/refs/main`, 64)) ?? "").trim();
    return REPO_ID.test(repo) ? { repo, commit: SHA.test(ref) ? ref : null } : null;
  }
  const rel = at.path.slice(root.length + 1);
  const unit = { path: at.real, rel: folder ? rel : basename(rel), file: !folder };
  const commit = (await recordedCommit({ fs: recordsFs(io), hubGet: async () => ({ status: 0, body: "" }) }, dirname(at.real), unit)) ?? null;
  if (commit && REPO_ID.test(rel)) return { repo: rel, commit };
  const key = (k: string) => k.replace(/^~(?=\/)/, home).replace(/\/+$/, "");
  const named = Object.entries(cfg.sources).find(([k]) => key(k) === rel || key(k) === at.path)?.[1];
  return named ? { repo: named, commit } : null;
}

/** The parts one found thing is listed as: one per GGUF quantization when it holds two or more (split parts together), else itself whole. */
function partsOf(f: Found): Part[] {
  const groups = new Map<string, { id: string; files: Set<FileAt>; links: LinkAt[] }>();
  const byId = new Map(f.files.map((x) => [x.inode, x]));
  // A hub cache names its blobs only by the links of its snapshots, so a link to a file of this folder names that file.
  const named = [...f.links.flatMap((l) => (l.target !== undefined && byId.has(l.target) ? [{ name: l.path, file: byId.get(l.target)!, link: l }] : [])), ...f.files.map((x) => ({ name: x.path, file: x, link: undefined }))];
  const taken = new Set<FileAt>();
  for (const { name, file, link } of named) {
    const rel = name.slice(f.at.path.length + 1).replace(/^snapshots\/[0-9a-f]{40}\//, "");
    if (!/\.gguf$/i.test(rel) || /(?:^|\/)mmproj/i.test(rel)) continue;
    const stem = rel.replace(/\.gguf$/i, "").replace(/-\d{5}-of-\d{5}$/, "");
    if (!QUANT.test(stem)) continue;
    const g = groups.get(stem) ?? { id: name, files: new Set<FileAt>(), links: [] };
    if (name < g.id) g.id = name;
    if (link) g.links.push(link);
    g.files.add(file);
    taken.add(file);
    groups.set(stem, g);
  }
  const rest = `${f.at.path} (other files)`;
  // With a root inside, the folder's path is not what this entry is: it is listed as its files.
  if (groups.size < 2) return [f.nested ? { id: rest, files: f.files, links: f.links, listed: true, rest: false } : { id: f.at.path, files: f.files, links: f.links, listed: false, rest: false }];
  const parts: Part[] = [...groups.values()].map((g) => ({ id: g.id, files: [...g.files], links: g.links, listed: true, rest: false }));
  const usedLinks = new Set(parts.flatMap((p) => p.links));
  const files = f.files.filter((x) => !taken.has(x));
  const links = f.links.filter((x) => !usedLinks.has(x));
  return files.length || links.length ? [...parts, { id: rest, files, links, listed: true, rest: true }] : parts;
}

interface Part {
  id: string;
  files: FileAt[];
  links: LinkAt[];
  /** The entry is its files, not the whole folder: it carries them. */
  listed: boolean;
  /** What is left of a split folder. */
  rest: boolean;
}

function sizes(files: FileAt[]): { bytes: number; sharedBytes: number } {
  const inodes = new Map<string, { f: FileAt; here: number }>();
  for (const f of files) inodes.set(f.inode, { f, here: (inodes.get(f.inode)?.here ?? 0) + 1 });
  let bytes = 0;
  let sharedBytes = 0;
  // Freed only when every name of the file goes with the entry.
  for (const { f, here } of inodes.values()) if (here >= f.links) bytes += f.size;
  else sharedBytes += f.size;
  return { bytes, sharedBytes };
}

/** One found thing with its parts, which claim groups reach each, and where its paths are. */
interface Listed {
  f: Found;
  parts: Part[];
  claims: Set<number>[];
  /** The identity of a file, link or folder of the entry to the parts it belongs to. */
  index: Map<string, Set<number>>;
}

function listedOf(f: Found): Listed {
  const parts = partsOf(f);
  const index = new Map<string, Set<number>>();
  parts.forEach((p, i) => {
    for (const x of [...p.files, ...p.links]) {
      for (let at = x.real; ; at = dirname(at)) {
        const id = f.ids.get(at)!;
        const have = index.get(id);
        if (have?.has(i)) break;
        if (have) have.add(i);
        else index.set(id, new Set([i]));
        if (at === f.at.real || at === "/") break;
      }
    }
  });
  return { f, parts, claims: parts.map(() => new Set<number>()), index };
}

/**
 * Marks what each group of claims reaches. From a claim's paths: every entry that holds the path or lies under it, every
 * link of such an entry, and everything under the path on disk, links followed wherever they lead. Each path is visited
 * once per group. Returns false when something on the way could not be read, so that "no claim" proves nothing.
 */
async function reach(io: ModelsIo, groups: string[][], listed: Listed[], roots: ReadonlySet<string>, lost: (group: number, path: string) => void, halted: () => boolean): Promise<boolean> {
  let sure = true;
  const byId = new Map<string, Listed[]>();
  const add = (m: Map<string, Listed[]>, k: string, l: Listed) => {
    const have = m.get(k);
    if (have) have.push(l);
    else m.set(k, [l]);
  };
  const ids = new Map<string, Promise<string | undefined>>();
  const identity = (p: string) => {
    let got = ids.get(p);
    if (!got) ids.set(p, (got = io.lstat(p).then(idOf, (e) => {
      if (!gone(e)) sure = false;
      return undefined;
    })));
    return got;
  };
  for (const l of listed) {
    if (halted()) throw new Halt();
    add(byId, l.f.ids.get(l.f.at.real)!, l);
  }
  /** The identities known to be folders. */
  const folders = new Set<string>();
  // What lies at a path, read once: `open` is followed further (a folder's names, where a link leads), `passed` are the
  // links on the way there, which are kept but not followed again: following one claims all of what it points at.
  const seenOnDisk = new Map<string, Promise<{ open: string[]; passed: string[] }>>();
  const next = (p: string) => {
    let got = seenOnDisk.get(p);
    if (!got) {
      got = (async () => {
        const open = (list: string[], passed: string[] = []) => ({ open: list, passed });
        try {
          const st = await io.lstat(p);
          if (st.isSymbolicLink()) {
            const { real, hops, missing } = await resolveAll(io, p);
            // It leads nowhere now (a mount that is not there, say), so what it keeps cannot be told.
            if (missing) sure = false;
            return open([real], hops);
          }
          if (!st.isDirectory()) return open([]);
          folders.add(idOf(st));
          return open((await names(io, p)).map((n) => `${p === "/" ? "" : p}/${n}`));
        } catch (e) {
          if (!gone(e)) sure = false;
          return open([]);
        }
      })();
      seenOnDisk.set(p, got);
    }
    return got;
  };

  /** Whether the folder is a listed root or lies under one. */
  const within = async (dir: string) => {
    for (let at = dir; ; at = dirname(at)) {
      const id = await identity(at);
      if (id !== undefined && roots.has(id)) return true;
      if (at === "/") return false;
    }
  };

  for (let g = 0; g < groups.length; g++) {
    const queue: string[] = [];
    const passed: string[] = [];
    for (const start of groups[g]!) {
      if (halted()) throw new Halt();
      try {
        const r = await resolveAll(io, start);
        // A path that is not there proves nothing amiss only under a listed root, with no dangling link on the way.
        if (r.missing && (r.missing.dangling || !(await within(r.missing.at)))) lost(g, start);
        queue.push(r.real);
        for (const h of r.hops) passed.push(h);
      } catch {
        lost(g, start);
        queue.push(start);
      }
    }
    const seen = new Set<string>();
    const kept = new Set<Listed>();
    const mark = (l: Listed, parts: Iterable<number>) => {
      for (const i of parts) l.claims[i]!.add(g);
      if (kept.has(l)) return;
      kept.add(l);
      // What a kept entry links to is kept too, whichever of its files the claim named.
      for (const link of l.f.links) queue.push(link.real);
    };
    /** The entries that hold what is at the path. Entries under it are reached by the walk down from it. */
    const hit = async (p: string, id: string | undefined) => {
      for (let at = p; ; at = dirname(at)) {
        const holder = at === p ? id : await identity(at);
        // A path inside the folder that names no part keeps them all.
        for (const l of (holder === undefined ? undefined : byId.get(holder)) ?? []) mark(l, (id === undefined ? undefined : l.index.get(id)) ?? l.parts.keys());
        if (at === "/" || at === ".") break;
      }
    };
    while (queue.length || passed.length) {
      if (halted()) throw new Halt();
      if (passed.length) {
        const h = passed.pop()!;
        await hit(h, await identity(h));
        continue;
      }
      const p = queue.pop()!;
      const id = await identity(p);
      // One visit for a folder under any spelling; a file's place counts too (a hard link lies in two).
      const key = id !== undefined && folders.has(id) ? id : p;
      if (seen.has(key)) continue;
      seen.add(key);
      await hit(p, id);
      const found = await next(p);
      for (const n of found.open) queue.push(n);
      for (const n of found.passed) passed.push(n);
    }
  }
  return sure;
}

export async function modelsStatus(cfg: ModelsConfig | undefined, env: ModelsStatusEnv, io: ModelsIo = realIo): Promise<ModelsStatus> {
  const out: ModelsStatus = { ...noModels(), state: "listed", readAt: isoZone(new Date()) };
  const now = env.now ?? Date.now;
  const cap = env.capMs ?? MODELS_STATUS_CAP_MS;
  const end = now() + cap;
  let over = false;
  const halted = () => over || !!env.stopping?.() || now() >= end;
  let partial = false;
  let sure = true;
  const listed: Listed[] = [];
  /** Links directly under a root or an <org> folder: no entry, but an engine may serve a model by their name. */
  const aliases: string[] = [];
  /** The roots read: one may itself be a model's folder. */
  const rootPaths: string[] = [];
  /** The claims that read the same, as one: their paths together, and what an entry shows of them. */
  const groups = new Map<string, { paths: string[]; shown: ModelEntry["claims"][number] }>();
  // "~" expanded and a trailing slash cut, nothing else: ".." is only right after the link before it is followed.
  const full = (p: string) => p.replace(/^~(?=\/|$)/, env.home).replace(/(?!^)\/+$/, "");
  const claim = (c: Claim) => {
    const key = JSON.stringify([c.kind, c.by, c.why, c.until ?? null]);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { paths: [], shown: { kind: c.kind, by: plainLine(c.by), why: plainLine(c.why), until: c.until === undefined ? null : plainLine(c.until) } }));
    g.paths.push(full(c.path));
  };

  const read = async (c: ModelsConfig) => {
    const source = (path: string | null, list: () => Claim[]) => {
      try {
        const got = list();
        const kinds = new Set<ClaimKind>();
        for (const one of got) {
          claim(one);
          kinds.add(one.kind);
        }
        for (const kind of kinds.size ? kinds : [null]) out.claimSources.push({ kind, state: "read", path });
      } catch {
        out.claimSources.push({ kind: null, state: "unreadable", path });
      }
    };
    if (c.claims) source(null, () => c.claims!);
    for (const raw of c.claimFiles ?? []) {
      const path = full(raw);
      const text = await resolveAll(io, path).then((r) => io.head(r.real, CLAIM_FILE_MAX + 1), () => undefined);
      source(path, () => {
        if (text === undefined || Buffer.byteLength(text) > CLAIM_FILE_MAX) throw new Error("unreadable");
        return parseClaims(JSON.parse(text), path);
      });
    }

    const served = await servedIds(c.engines ?? [], io);
    for (const s of served) out.claimSources.push({ kind: "served", state: s.ids ? "read" : "unreadable", path: s.url });

    const dirs = c.dirs.map(full);
    const extra = (c.extraRoots ?? []).map(full);
    const roots: (At & { id: string })[] = [];
    const rootIds = new Set<string>();
    const spares: string[] = [];
    // The configured roots first: where a spare folder is another name of one, the configured name stands.
    for (const path of new Set([...dirs, ...extra, ...dirs.map((d) => `${d}-spare`)])) {
      const spareSibling = !dirs.includes(path) && !extra.includes(path);
      try {
        const { real } = await resolveAll(io, path);
        const id = idOf(await io.lstat(real));
        // One folder under two names is one root.
        if (rootIds.has(id)) {
          if (path.endsWith("-spare")) spares.push(path);
          continue;
        }
        await names(io, real);
        roots.push({ path, real, id });
        rootIds.add(id);
        if (path.endsWith("-spare")) spares.push(path);
        out.roots.push({ path, state: "read" });
        rootPaths.push(path);
      } catch (e) {
        // A spare folder is listed only when it is there.
        if (gone(e) && spareSibling) continue;
        out.roots.push({ path, state: gone(e) ? "absent" : "unreadable" });
        if (!gone(e)) partial = true;
      }
    }
    // A spare folder that is another name of a listed one still says that what it is is kept.
    for (const path of spares) claim({ path, kind: "manifest", by: "spare folder", why: "kept on purpose" });

    const take = async (root: At, at: At, top: boolean): Promise<void> => {
      if (halted()) throw new Halt();
      let st: BigIntStats;
      try {
        st = await io.lstat(at.real);
      } catch (e) {
        if (!gone(e)) partial = true;
        return;
      }
      const left = LEFTOVER.exec(basename(at.path));
      if (left) return void (out.leftovers ??= []).push({ path: at.path, state: left[1] as "removing" | "deleting" });
      // A link at this level is no entry: what it points at is listed where it lies, if under a root. A root inside another is listed as itself.
      if (st.isSymbolicLink()) return void aliases.push(at.path);
      if (rootIds.has(idOf(st))) return;
      if (top && st.isDirectory() && !(await isModel(io, at.real))) {
        const children = await names(io, at.real).catch((e) => {
          if (e instanceof Swapped) throw e;
          return [] as string[];
        });
        let container = false;
        for (const n of children) {
          const kid = await io.lstat(`${at.real}/${n}`).catch(() => undefined);
          if (kid?.isDirectory() && (await isModel(io, `${at.real}/${n}`))) container = true;
        }
        // An <org> folder (or a cache's "hub"): its children are the entries.
        if (container) {
          for (const n of children) await take(root, { path: `${at.path}/${n}`, real: `${at.real}/${n}` }, false);
          return;
        }
      }
      const f: Found = { at, folder: st.isDirectory(), files: [], links: [], ids: new Map(), unreadable: false, nested: false, source: null };
      await walk(io, at, st, f, rootIds, halted);
      // Parts of a folder are renamed beside themselves, so a leftover can lie deeper.
      for (const real of f.ids.keys()) {
        const deep = real === at.real ? null : LEFTOVER.exec(basename(real));
        if (deep) (out.leftovers ??= []).push({ path: at.path + real.slice(at.real.length), state: deep[1] as "removing" | "deleting" });
      }
      // Nothing of its own: the root inside lists what there is.
      if (f.nested && !f.files.length && !f.links.length && !f.unreadable) return;
      f.source = await sourceOf(c, io, root.path, at, f.folder, env.home);
      if (f.unreadable) partial = true;
      listed.push(listedOf(f));
    };
    for (const root of roots) {
      try {
        for (const n of await names(io, root.real)) {
          try {
            await take(root, { path: `${root.path}/${n}`, real: `${root.real}/${n}` }, true);
          } catch (e) {
            if (!(e instanceof Swapped)) throw e;
            partial = true;
          }
        }
      } catch (e) {
        if (e instanceof Halt) throw e;
        partial = true;
      }
    }
    // An id names a folder (or <its folder>/<name>), or GGUF files by their name without the split suffix, in any case.
    const byName = new Map<string, Set<string>>();
    const index = (name: string, path: string) => {
      const key = name.toLowerCase();
      byName.set(key, (byName.get(key) ?? new Set()).add(path));
    };
    const folder = (path: string) => {
      const name = basename(path);
      const hub = HUB_DIR.exec(name);
      for (const n of hub ? [name, hub[2]!, `${hub[1]}--${hub[2]}`, `${hub[1]}/${hub[2]}`] : [name, `${basename(dirname(path))}/${name}`]) index(n, path);
    };
    const gguf = (path: string) => {
      if (/\.gguf$/i.test(path)) index(basename(path).replace(/\.gguf$/i, "").replace(/-\d{5}-of-\d{5}$/, ""), path);
    };
    for (const { f } of listed) {
      const leaves = new Set([...f.files, ...f.links].map((x) => x.real));
      // Every folder of the entry, not only its top: a model may lie deeper.
      for (const real of f.ids.keys()) if (f.folder && !leaves.has(real) && under(real, f.at.real)) folder(f.at.path + real.slice(f.at.real.length));
      for (const x of [...f.files, ...f.links]) gguf(x.path);
      for (const x of f.links) folder(x.path);
    }
    for (const path of rootPaths) folder(path);
    for (const path of aliases) {
      folder(path);
      gguf(path);
    }
    /** What a match is, whatever path leads to it: split parts are one thing. */
    const placeOf = async (path: string) => (await resolveAll(io, path).then((r) => r.real, () => path)).replace(/-\d{5}-of-\d{5}(?=\.gguf$)/i, "");
    const spareReal = await Promise.all(spares.map(placeOf));
    for (const s of served) {
      for (const id of s.ids ?? []) {
        const paths = [...(byName.get(id.toLowerCase()) ?? [])];
        const real = await Promise.all(paths.map(placeOf));
        // A match inside a matched folder is that folder's. A spare copy is claimed already and is not where a server loads from.
        const places = new Set(real.filter((p) => !real.some((o) => o !== p && under(p, o)) && !spareReal.some((d) => under(p, d)) && !NOT_SERVED.test(p)));
        // No place, or two: what it serves cannot be told, so nothing is "nobody claims".
        if (places.size !== 1) out.claimSources.push({ kind: "served", state: "unreadable", path: `${s.url} ${plainLine(id)}` });
        for (const path of paths) claim({ path, kind: "served", by: s.url, why: "listed by the engine" });
      }
    }
    const all = [...groups.values()];
    const named = new Set<string>();
    // A claim that cannot be placed is a source that could not be read, under the claim's own path.
    const lost = (g: number, path: string) => {
      const kind = all[g]!.shown.kind;
      if (named.has(`${kind} ${path}`)) return;
      named.add(`${kind} ${path}`);
      out.claimSources.push({ kind, state: "unreadable", path });
    };
    sure = await reach(io, all.map((g) => g.paths), listed, rootIds, lost, halted);
  };

  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!cfg || !(cfg.dirs.length || cfg.extraRoots?.length)) return noModels();
    // The race ends a read that never answers (a dead mount); the checks between reads end the work itself.
    await Promise.race([read(cfg), new Promise<never>((_, no) => (timer = setTimeout(() => no(new Halt()), cap)))]);
    done = true;
  } catch {
    // out of time, stopping or a fault: what was read is listed, and nothing is called unclaimed
  } finally {
    clearTimeout(timer);
    over = true;
  }
  if (!done) partial = true;

  const claimGroups = [...groups.values()];
  const unsure = partial || !sure || !out.claimSources.length || out.claimSources.some((s) => s.state === "unreadable")
    // A list kept by hand does not know what a server may load.
    || !out.claimSources.some((s) => s.state === "read" && (s.kind === "served" || s.kind === "router"));
  for (const { f, parts, claims } of listed) {
    // What is left of a split folder goes with its quantizations: claimed whenever one of them is.
    parts.forEach((p, i) => {
      if (p.rest) for (const set of claims) for (const g of set) claims[i]!.add(g);
    });
    parts.forEach((p, i) => {
      // What a removal left is named in `leftovers`, not offered again.
      const ours = [...p.files, ...p.links].filter((x) => LEFTOVER.test(basename(x.real))).length;
      if (p.listed && ours && ours === p.files.length + p.links.length) return;
      // An empty folder nobody claims is no copy to offer.
      if (!f.unreadable && !p.files.length && !p.links.length && !claims[i]!.size) return;
      const size = f.unreadable ? { bytes: null, sharedBytes: null } : sizes(p.files);
      const newest = p.files.reduce((a, x) => Math.max(a, x.mtime), 0);
      const paths = p.listed ? [...p.links, ...p.files].map((x) => x.path).sort() : undefined;
      out.entries.push({
        id: p.id,
        ...size,
        modified: p.files.length ? isoZone(new Date(newest)) : null,
        source: f.source,
        claims: [...claims[i]!].sort((a, b) => a - b).slice(0, ENTRY_CLAIMS_MAX).map((g) => claimGroups[g]!.shown),
        unclaimed: claims[i]!.size ? false : unsure ? null : true,
        ...(paths ? { files: paths.slice(0, ENTRY_FILES_MAX) } : {}),
        removable: !paths || (!ours && paths.length <= ENTRY_FILES_MAX),
      });
    });
  }
  out.entries.sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0) || (b.sharedBytes ?? 0) - (a.sharedBytes ?? 0) || a.id.localeCompare(b.id));
  if (partial) out.state = "partial";
  return out;
}
