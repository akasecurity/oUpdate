// Model notices: for each model folder under the configured models folders, which commit of its hub repo is on disk and which is the hub's
// current one, and which other repos declare the same base model as a quantization. Read only: folders and download records are read, the hub's
// model-info API is asked, nothing is downloaded, written, installed or restarted, and no folder or lock file is created.
//
// A model's source is its folder path (<org>/<model> is the hub repo id, as the downloader saves a hub download) and the per-file records the hub
// client keeps in <folder>/.cache/huggingface/download/<file>.metadata (line 1 the commit, line 2 the etag, line 3 the time). A model with no record
// is "source unknown": a repo is never guessed from a folder name; apply.models.sources names one by hand.

import type { ApplyFs } from "./fs.ts";
import type { Claim } from "./status-models.ts";

export interface ModelsConfig {
  /** The folders that hold models (each: <org>/<model> folders, or model folders directly). */
  dirs: string[];
  /** A folder (its path under a models folder, or its whole path) to the hub repo id it came from, for a model with no download record. */
  sources: Record<string, string>;
  /** The status file's listing only (status-models.ts), not the notices: more folders to list, and who says a path is in use. */
  extraRoots?: string[];
  claims?: Claim[];
  claimFiles?: string[];
  /** Model servers on this computer, asked what they serve (status-models.ts): each is a "served" claim source. */
  engines?: { url: string }[];
}

export type HubReply = { status: number; body: string };
/** The read-only surface the lane uses: a link is never followed (kind is an lstat, readHead refuses a link and never opens a FIFO or device). */
export interface ModelsFs {
  isDir: ApplyFs["isDir"];
  listDir: ApplyFs["listDir"];
  kind: NonNullable<ApplyFs["kind"]>;
  readHead: NonNullable<ApplyFs["readHead"]>;
}
/** The longest a whole lookup may take (all repos together); what is not asked by then is unchecked. */
export const MODELS_CAP_MS = 120_000;
export interface ModelsEnv {
  fs: ModelsFs;
  /** One GET of the hub's read API; throws when the hub cannot be reached. */
  hubGet: (url: string, headers: Record<string, string>) => Promise<HubReply>;
  /** The hub token (optional: public repos need none). Sent only with a request to HUB. */
  token?: string;
  /** True once the run is stopping: nothing more is asked. */
  stopping?: () => boolean;
  /** The clock and the whole lookup's time cap (tests). */
  now?: () => number;
  capMs?: number;
}

/** A request that outlived the cap. */
class TimeLimit extends Error {}
/** The promise, or a TimeLimit after `ms`; the timer never outlives the call. */
function bounded<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_, no) => (t = setTimeout(() => no(new TimeLimit()), Math.max(0, ms))));
  return Promise.race([p, limit]).finally(() => clearTimeout(t));
}

export const HUB = "https://huggingface.co";
export const REPO_ID = /^[A-Za-z0-9][\w.-]{0,95}\/[A-Za-z0-9][\w.-]{0,95}$/;
const SHA = /^[0-9a-f]{40}$/;
const RECORDS = ".cache/huggingface/download";
const MODEL_FILE = /\.(?:safetensors|gguf|bin|npz|pt|pth)$|^config\.json$/;
const CANDIDATES_MAX = 5;

const short = (c: string) => c.slice(0, 7);
/** A name as one safe line: control characters and line breaks are not shown. */
const plain = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");
const stripSlash = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);

interface Unit {
  /** Its path (a folder, or a loose GGUF file). */
  path: string;
  /** The path under the models folder, "<org>/<model>" or one segment. */
  rel: string;
  file: boolean;
}

/** A folder holds a model when it has a model file or a download record folder. */
async function isModelFolder(env: ModelsEnv, path: string): Promise<boolean> {
  const names = await env.fs.listDir(path);
  return names.some((n) => MODEL_FILE.test(n) || n === ".cache");
}

async function unitsOf(env: ModelsEnv, dir: string): Promise<Unit[]> {
  const out: Unit[] = [];
  // A link is never walked (kind is an lstat): a model or org folder that points elsewhere would list and read outside the configured folder.
  for (const name of (await env.fs.listDir(dir)).sort()) {
    if (name.startsWith(".")) continue;
    const p = `${dir}/${name}`;
    const kind = await env.fs.kind(p);
    if (kind === "dir") {
      if (await isModelFolder(env, p)) {
        out.push({ path: p, rel: name, file: false });
        continue;
      }
      for (const child of (await env.fs.listDir(p)).sort()) {
        if (child.startsWith(".")) continue;
        if ((await env.fs.kind(`${p}/${child}`)) === "dir" && (await isModelFolder(env, `${p}/${child}`))) out.push({ path: `${p}/${child}`, rel: `${name}/${child}`, file: false });
      }
    } else if (kind === "file" && /\.gguf$/.test(name)) out.push({ path: p, rel: name, file: true });
  }
  return out;
}

/** The commit the records of a model name: the most common one (a tie: the first by file name); undefined when no record holds a commit line. */
export async function recordedCommit(env: ModelsEnv, dir: string, u: Unit): Promise<string | undefined> {
  const base = u.file ? dir : u.path;
  // Each step of the records' path must itself be a folder, not a link out of the model's.
  for (const step of [".cache", ".cache/huggingface", RECORDS]) if ((await env.fs.kind(`${base}/${step}`)) !== "dir") return undefined;
  const recDir = `${base}/${RECORDS}`;
  const names = u.file ? [`${u.rel}.metadata`] : (await env.fs.listDir(recDir)).filter((n) => n.endsWith(".metadata")).sort();
  const count = new Map<string, number>();
  for (const n of names) {
    // A bounded read of a regular file only: a link, a FIFO or a device gives nothing.
    const first = ((await env.fs.readHead(`${recDir}/${n}`, 128, { noFollow: true })) ?? "").split("\n", 1)[0]!.trim();
    if (SHA.test(first)) count.set(first, (count.get(first) ?? 0) + 1);
  }
  let best: string | undefined;
  for (const [c, n] of count) if (best === undefined || n > count.get(best)!) best = c;
  return best;
}

type Hub = { state: "ok"; sha: string; base?: string } | { state: "unknown" } | { state: "unchecked"; why: string };

const encodeRepo = (repo: string) => repo.split("/").map(encodeURIComponent).join("/");

function baseOf(json: unknown): string | undefined {
  const b = (json as { cardData?: { base_model?: unknown } } | null)?.cardData?.base_model;
  const first = Array.isArray(b) ? b[0] : b;
  return typeof first === "string" && REPO_ID.test(first) ? first : undefined;
}

/** The notice rows: one line per folder, per model with a known source and per candidate list, and one for all models whose source is unknown. Never throws. */
export async function modelNotices(cfg: ModelsConfig, env: ModelsEnv): Promise<string[]> {
  const rows: string[] = [];
  const headers: Record<string, string> = { accept: "application/json", "user-agent": "oupdate", ...(env.token ? { authorization: `Bearer ${env.token}` } : {}) };
  let stop: string | undefined;
  const now = env.now ?? Date.now;
  const end = now() + (env.capMs ?? MODELS_CAP_MS);
  /** Why nothing more is asked: the run is stopping, or the lookup's time is up. Sticky, like the hub's own stops. */
  const halted = () => (stop ??= env.stopping?.() ? "run stopping" : now() >= end ? "time limit" : undefined);
  /** One GET inside the cap. A thrown error sets the stop (the cap, or unreachable) and returns undefined. */
  const get = async (url: string): Promise<HubReply | undefined> => {
    try {
      return await bounded(env.hubGet(url, headers), end - now());
    } catch (e) {
      stop = e instanceof TimeLimit ? "time limit" : "hub unreachable";
      return undefined;
    }
  };
  const cache = new Map<string, Hub>();
  const ask = async (repo: string): Promise<Hub> => {
    const have = cache.get(repo);
    if (have) return have;
    let r: Hub;
    if (halted()) r = { state: "unchecked", why: stop! };
    else {
      const res = await get(`${HUB}/api/models/${encodeRepo(repo)}`);
      if (!res) r = { state: "unchecked", why: stop! };
      else if (res.status === 200) {
        // An answer that is not JSON or has no commit is unreadable for this model; it says nothing about the hub, so the rest are still asked.
        let json: unknown;
        try {
          json = JSON.parse(res.body);
        } catch {
          json = undefined;
        }
        const sha = (json as { sha?: unknown } | null | undefined)?.sha;
        const base = baseOf(json);
        r = typeof sha === "string" && SHA.test(sha) ? { state: "ok", sha, ...(base ? { base } : {}) } : { state: "unchecked", why: "hub answer unreadable" };
      } else if (res.status === 401 || res.status === 403 || res.status === 404) r = { state: "unknown" };
      else if (res.status === 429) r = { state: "unchecked", why: (stop = "rate limited") };
      else if (res.status >= 500) r = { state: "unchecked", why: (stop = `hub answered ${res.status}`) };
      else r = { state: "unchecked", why: `hub answered ${res.status}` };
    }
    cache.set(repo, r);
    return r;
  };

  interface Found { repo?: string; rel: string; commit?: string }
  // A key written with a trailing slash names the same folder as without (a path pasted from a shell).
  const sources = new Map(Object.entries(cfg.sources).map(([k, v]) => [stripSlash(k), v] as const));
  const found: Found[] = [];
  for (const raw of cfg.dirs) {
    const dir = stripSlash(raw);
    if (!(await env.fs.isDir(dir))) {
      rows.push(`${plain(dir)}: not a folder`);
      continue;
    }
    const units = await unitsOf(env, dir);
    if (!units.length) {
      rows.push(`${plain(dir)}: no models found`);
      continue;
    }
    rows.push(`${plain(dir)}: ${units.length} model${units.length === 1 ? "" : "s"}`);
    for (const u of units) {
      const commit = await recordedCommit(env, dir, u);
      // A repo comes from the record only when the folder is <org>/<model>; a loose file or a folder with no org names none.
      const fromRecord = commit && REPO_ID.test(u.rel) ? u.rel : undefined;
      const named = sources.get(stripSlash(u.rel)) ?? sources.get(stripSlash(u.path));
      if (fromRecord) found.push({ repo: fromRecord, rel: u.rel, commit });
      else if (named && REPO_ID.test(named)) found.push({ repo: named, rel: u.rel, ...(commit ? { commit } : {}) });
      else found.push({ rel: u.rel });
    }
  }

  const onDisk = new Set(found.flatMap((f) => (f.repo ? [f.repo] : [])));
  const unknown: string[] = [];
  const candidates: string[] = [];
  for (const f of found) {
    if (!f.repo) {
      unknown.push(plain(f.rel));
      continue;
    }
    const hub = await ask(f.repo);
    const disk = f.commit ? short(f.commit) : "unknown (source recorded by hand)";
    if (hub.state === "ok") rows.push(`model ${f.repo}: on disk ${disk}, hub ${short(hub.sha)}`);
    else if (hub.state === "unknown") rows.push(`model ${f.repo}: on disk ${disk}, hub unknown repo`);
    else rows.push(`model ${f.repo}: on disk ${disk}, hub unchecked (${hub.why})`);
    if (hub.state === "ok" && hub.base && !halted()) {
      const res = await get(`${HUB}/api/models?filter=${encodeURIComponent(`base_model:quantized:${hub.base}`)}&limit=20`);
      if (res?.status === 200) {
        let list: unknown;
        try {
          list = JSON.parse(res.body);
        } catch {
          list = undefined;
        }
        const ids = (Array.isArray(list) ? list : []).map((e: { id?: unknown }) => e?.id).filter((id): id is string => typeof id === "string" && REPO_ID.test(id) && id !== f.repo && !onDisk.has(id));
        if (ids.length) candidates.push(`candidate quants for ${f.repo}: ${ids.slice(0, CANDIDATES_MAX).join(", ")}`);
      } else if (res?.status === 429) stop = "rate limited";
      else if (res && res.status >= 500) stop = `hub answered ${res.status}`;
    }
  }
  rows.push(...candidates);
  // One row for all of them. The advice comes before the names: the digest cuts a long line, and only names may be lost.
  if (unknown.length) rows.push(`${unknown.length} model${unknown.length === 1 ? "" : "s"} with source unknown (no download record; to record one by hand, add it to apply.models.sources in the config as "<folder>": "<org>/<model>"): ${unknown.join(", ")}`);
  return rows;
}
