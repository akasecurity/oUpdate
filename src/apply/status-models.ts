// OUP-914: the "models" part of the status file: what takes space under the model folders, and who says it is in use.
// Read only. The walk never descends through a link (lstat), so nothing outside a root is listed; a link's target is
// resolved only to match claims. It is bounded in time, stops with the run, and never throws.
//
// Sizes are file sizes, a hard-linked file counted once. APFS clones share blocks that Node's file APIs cannot see, so
// two cloned files both count in full (`clonesDetected: false`).

import type { BigIntStats } from "node:fs";
import { lstat, readdir, readlink, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { clean } from "./freshness.ts";
import { realFs, type ApplyFs } from "./fs.ts";
import { isoZone } from "./last-run.ts";
import { REPO_ID, recordedCommit, type ModelsConfig } from "./model-notices.ts";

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
  /** Every path of an entry that is only part of a folder: what to remove, since the id is not the whole of it. */
  files?: string[];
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
}
export const noModels = (): ModelsStatus => ({ state: "not-configured", readAt: null, roots: [], claimSources: [], entries: [], left: 0, clonesDetected: false });

/** The longest the whole listing takes; what is not read by then is left out and the state is "partial". */
export const MODELS_STATUS_CAP_MS = 60_000;
/** A claim file larger than this is unreadable. */
export const CLAIM_FILE_MAX = 1024 * 1024;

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
  target: string;
}
/** One thing under a root, walked whole. */
interface Found {
  at: At;
  folder: boolean;
  files: FileAt[];
  links: LinkAt[];
  unreadable: boolean;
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

const names = async (dir: string) => (await readdir(dir)).filter((n) => n !== JUNK).sort();
const resolved = async (p: string) => realpath(p).catch(() => p);

/** A folder that holds a model itself: weights or a config at its top, a download record folder, or a hub cache folder. */
async function isModel(real: string): Promise<boolean> {
  if (HUB_DIR.test(basename(real))) return true;
  return (await readdir(real).catch(() => [] as string[])).some((n) => WEIGHTS.test(n) || n === ".cache");
}

class Halt extends Error {}

async function walk(at: At, st: BigIntStats, into: Found, roots: ReadonlySet<string>, halted: () => boolean): Promise<void> {
  if (halted()) throw new Halt();
  if (st.isSymbolicLink()) {
    const to = await readlink(at.real);
    into.links.push({ ...at, target: await resolved(resolve(dirname(at.real), to)) });
  } else if (st.isFile()) {
    into.files.push({ ...at, inode: `${st.dev}:${st.ino}`, links: Number(st.nlink), size: Number(st.size), mtime: Number(st.mtimeMs) });
  } else if (st.isDirectory()) {
    let list: string[];
    try {
      list = await names(at.real);
    } catch (e) {
      if (!gone(e)) into.unreadable = true;
      return;
    }
    for (const n of list) {
      const child = { path: `${at.path}/${n}`, real: `${at.real}/${n}` };
      // A root inside another is listed as itself, once.
      if (roots.has(child.real)) continue;
      try {
        await walk(child, await lstat(child.real, { bigint: true }), into, roots, halted);
      } catch (e) {
        if (e instanceof Halt) throw e;
        if (!gone(e)) into.unreadable = true;
      }
    }
  }
}

/** Where a found folder came from: the hub cache's own name and ref, the download records, or the config's sources. */
async function sourceOf(cfg: ModelsConfig, fs: ApplyFs, root: string, at: At, folder: boolean, home: string): Promise<ModelEntry["source"]> {
  const hub = folder ? HUB_DIR.exec(basename(at.path)) : null;
  if (hub) {
    const repo = `${hub[1]}/${hub[2]}`;
    const ref = ((await fs.readHead!(`${at.real}/refs/main`, 64, { noFollow: true })) ?? "").trim();
    return REPO_ID.test(repo) ? { repo, commit: SHA.test(ref) ? ref : null } : null;
  }
  const rel = at.path.slice(root.length + 1);
  const unit = { path: at.real, rel: folder ? rel : basename(rel), file: !folder };
  const commit = (await recordedCommit({ fs: { isDir: fs.isDir, listDir: fs.listDir, kind: fs.kind!, readHead: fs.readHead! }, hubGet: async () => ({ status: 0, body: "" }) }, dirname(at.real), unit)) ?? null;
  if (commit && REPO_ID.test(rel)) return { repo: rel, commit };
  const key = (k: string) => k.replace(/^~(?=\/)/, home).replace(/\/+$/, "");
  const named = Object.entries(cfg.sources).find(([k]) => key(k) === rel || key(k) === at.path)?.[1];
  return named ? { repo: named, commit } : null;
}

/** The parts one found thing is listed as: one per GGUF quantization when it holds two or more (split parts together), else itself whole. */
function partsOf(f: Found): { id: string; files: FileAt[]; links: LinkAt[]; whole: boolean }[] {
  const groups = new Map<string, { id: string; files: Set<FileAt>; links: LinkAt[] }>();
  const byReal = new Map(f.files.map((x) => [x.real, x]));
  // A hub cache names its blobs only by the links of its snapshots, so a link to a file of this folder names that file.
  const named = [...f.links.flatMap((l) => (byReal.has(l.target) ? [{ name: l.path, file: byReal.get(l.target)!, link: l }] : [])), ...f.files.map((x) => ({ name: x.path, file: x, link: undefined }))];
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
  if (groups.size < 2) return [{ id: f.at.path, files: f.files, links: f.links, whole: true }];
  const parts = [...groups.values()].map((g) => ({ id: g.id, files: [...g.files], links: g.links, whole: false }));
  const usedLinks = new Set(parts.flatMap((p) => p.links));
  const files = f.files.filter((x) => !taken.has(x));
  const links = f.links.filter((x) => !usedLinks.has(x));
  return files.length ? [...parts, { id: `${f.at.path} (other files)`, files, links, whole: false }] : parts;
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

export async function modelsStatus(cfg: ModelsConfig | undefined, env: ModelsStatusEnv, fs: ApplyFs = realFs): Promise<ModelsStatus> {
  if (!cfg || !(cfg.dirs.length || cfg.extraRoots?.length)) return noModels();
  const now = env.now ?? Date.now;
  const end = now() + (env.capMs ?? MODELS_STATUS_CAP_MS);
  let timedOut = false;
  const halted = () => timedOut || !!env.stopping?.() || now() >= end;
  const out: ModelsStatus = { ...noModels(), state: "listed", readAt: isoZone(new Date()) };
  let partial = false;
  const found: Found[] = [];
  const topLinks: LinkAt[] = [];
  const claims: Claim[] = [];
  const full = (p: string) => resolve(p.replace(/^~(?=\/|$)/, env.home));

  const read = async () => {
    const source = (path: string | null, list: () => Claim[]) => {
      try {
        const got = list();
        claims.push(...got);
        const kinds = [...new Set(got.map((c) => c.kind))];
        for (const kind of kinds.length ? kinds : [null]) out.claimSources.push({ kind, state: "read", path });
      } catch {
        out.claimSources.push({ kind: null, state: "unreadable", path });
      }
    };
    if (cfg.claims) source(null, () => cfg.claims!);
    for (const raw of cfg.claimFiles ?? []) {
      const path = full(raw);
      // A regular file within the bound (readHead opens nothing else, and never blocks on a FIFO).
      const text = await fs.readHead!(path, CLAIM_FILE_MAX + 1);
      source(path, () => {
        if (text === undefined || Buffer.byteLength(text) > CLAIM_FILE_MAX) throw new Error("unreadable");
        return parseClaims(JSON.parse(text), path);
      });
    }

    const dirs = cfg.dirs.map(full);
    const wanted = [...new Set([...dirs, ...dirs.map((d) => `${d}-spare`), ...(cfg.extraRoots ?? []).map(full)])];
    const roots: At[] = [];
    for (const path of wanted) {
      const spareSibling = !dirs.includes(path) && !(cfg.extraRoots ?? []).map(full).includes(path);
      try {
        const real = await realpath(path);
        await readdir(real);
        roots.push({ path, real });
        out.roots.push({ path, state: "read" });
      } catch (e) {
        // A spare folder is listed only when it is there.
        if (gone(e) && spareSibling) continue;
        out.roots.push({ path, state: gone(e) ? "absent" : "unreadable" });
        if (!gone(e)) partial = true;
      }
    }
    const rootReals = new Set(roots.map((r) => r.real));
    for (const root of roots) if (root.path.endsWith("-spare")) claims.push({ path: root.path, kind: "manifest", by: "spare folder", why: "kept on purpose" });

    const take = async (root: At, at: At, top: boolean): Promise<void> => {
      if (halted()) throw new Halt();
      if (rootReals.has(at.real) && at.real !== root.real) return;
      let st: BigIntStats;
      try {
        st = await lstat(at.real, { bigint: true });
      } catch (e) {
        if (!gone(e)) partial = true;
        return;
      }
      // A link at this level is no entry: what it points at is listed where it lies, if under a root.
      if (st.isSymbolicLink()) {
        topLinks.push({ ...at, target: await resolved(at.real) });
        return;
      }
      if (top && st.isDirectory() && !(await isModel(at.real))) {
        const children = await names(at.real).catch(() => [] as string[]);
        let container = false;
        for (const n of children) {
          const c = await lstat(`${at.real}/${n}`).catch(() => undefined);
          if (c?.isDirectory() && (await isModel(`${at.real}/${n}`))) container = true;
        }
        // An <org> folder (or a cache's "hub"): its children are the entries.
        if (container) {
          for (const n of children) await take(root, { path: `${at.path}/${n}`, real: `${at.real}/${n}` }, false);
          return;
        }
      }
      const f: Found = { at, folder: st.isDirectory(), files: [], links: [], unreadable: false, source: null };
      await walk(at, st, f, rootReals, halted);
      f.source = await sourceOf(cfg, fs, root.path, at, f.folder, env.home);
      if (f.unreadable) partial = true;
      found.push(f);
    };
    for (const root of roots) for (const n of await names(root.real)) await take(root, { path: `${root.path}/${n}`, real: `${root.real}/${n}` }, true);
  };

  // The race ends a read that hangs (a dead mount); the checks between files end the walk itself.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([read(), new Promise<never>((_, no) => (timer = setTimeout(() => no(new Halt()), env.capMs ?? MODELS_STATUS_CAP_MS)))]);
  } catch {
    partial = true;
  } finally {
    clearTimeout(timer);
    timedOut = true;
  }

  // Each claim's paths: as written, resolved, and what the links under them point at.
  const links = [...topLinks, ...found.flatMap((f) => f.links)];
  const reach: { claim: Claim; paths: string[] }[] = [];
  for (const claim of claims) {
    const path = full(claim.path);
    const paths = [...new Set([path, await resolved(path)])];
    for (let i = 0; i < paths.length; i++) for (const l of links) if (under(l.real, paths[i]!) && !paths.includes(l.target)) paths.push(l.target);
    reach.push({ claim, paths });
  }
  const unsure = partial || !out.claimSources.length || out.claimSources.some((s) => s.state === "unreadable");

  for (const f of found) {
    const parts = partsOf(f);
    const mine = parts.map((p) => [...p.files, ...p.links].map((x) => x.real));
    const claimed = parts.map(() => [] as Claim[]);
    for (const { claim, paths } of reach) {
      // A claim on a folder covers what is under it.
      let hit = parts.map((p, i) => paths.some((c) => (p.whole && under(f.at.real, c)) || mine[i]!.some((m) => under(m, c))));
      // A claim on something inside the folder keeps the folder; where it names no part, it keeps them all.
      if (!hit.some(Boolean) && paths.some((c) => under(c, f.at.real))) hit = parts.map(() => true);
      hit.forEach((h, i) => h && claimed[i]!.push(claim));
    }
    parts.forEach((p, i) => {
      const size = f.unreadable ? { bytes: null, sharedBytes: null } : sizes(p.files);
      const newest = Math.max(...p.files.map((x) => x.mtime));
      out.entries.push({
        id: p.id,
        ...size,
        modified: p.files.length ? isoZone(new Date(newest)) : null,
        source: f.source,
        claims: claimed[i]!.map((c) => ({ kind: c.kind, by: clean(c.by), why: clean(c.why), until: c.until === undefined ? null : clean(c.until) })),
        unclaimed: claimed[i]!.length ? false : unsure ? null : true,
        ...(p.whole ? {} : { files: [...p.links, ...p.files].map((x) => x.path).sort() }),
      });
    });
  }
  out.entries.sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0) || (b.sharedBytes ?? 0) - (a.sharedBytes ?? 0) || a.id.localeCompare(b.id));
  if (partial) out.state = "partial";
  return out;
}
