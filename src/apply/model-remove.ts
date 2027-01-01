// OUP-914: removing one listed model copy. The request names an entry as the page read it (id, size, time); the entry is
// listed again and removed only when nothing differs, nobody claims it and no file of it is seen open. It is first renamed
// beside itself, checked once more, then deleted; a difference renames it back. A link is removed, never followed.
//
// lsof shows a normal account nothing of another account's processes, so an empty answer proves nothing about them: what
// covers them is the claim sources, and without a read "served" or "router" one the answer is "cannot-tell".

import { execFile } from "node:child_process";
import { existsSync, type BigIntStats } from "node:fs";
import { lstat, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isoZone } from "./last-run.ts";
import type { ModelEntry, ModelsStatus } from "./status-models.ts";

export interface RemoveRequest {
  id: string;
  bytes: number;
  modified: string;
}
export type RemoveRefusal = "not-listed" | "changed" | "claimed" | "not-known" | "cannot-remove" | "cannot-tell" | "open" | "busy" | "failed";
/** `left`: paths that could not be put back or deleted, under the name they have now. */
export type RemoveResult = { id: string; removed: true; bytes: number } | { id: string; removed: false; why: RemoveRefusal; left?: string[] };
export type OpenState = "open" | "not-seen" | "unknown";

export interface RemoveDeps {
  list(): Promise<ModelsStatus>;
  /** The claim files' whole text: compared, never parsed here. */
  claimFiles(): Promise<string>;
  runActive(): Promise<boolean>;
  /** The release of the repo's install lock; undefined when another holds it. */
  lockRepo(root: string, repo: string): Promise<(() => Promise<void>) | undefined>;
  openFiles(paths: string[]): Promise<OpenState>;
  /** A part of the working name, new for each removal. */
  token(): string;
}

/** Names oUpdate works under (staging, and an entry being removed): never removed from a listing. */
const OURS = ".oupdate-";
const STAGED = `${OURS}removing-`;
const JUNK = ".DS_Store";

class Refused extends Error {
  constructor(readonly why: RemoveRefusal) {
    super(why);
  }
}
const refuse = (why: RemoveRefusal): never => {
  throw new Refused(why);
};

const there = (path: string) => lstat(path).then(() => true, (e: NodeJS.ErrnoException) => e.code !== "ENOENT");

interface Seen {
  /** One line per thing: its place in the target, identity, size and time. */
  print: string;
  /** The folders and regular files, for the open-file probe. */
  paths: string[];
  /** Each regular file's size by identity, so a hard-linked one counts once. */
  sizes: Map<string, number>;
  newest: number;
}

async function look(targets: string[]): Promise<Seen> {
  const lines: string[] = [];
  const seen: Seen = { print: "", paths: [], sizes: new Map(), newest: 0 };
  const walk = async (path: string, place: string): Promise<void> => {
    const st: BigIntStats = await lstat(path, { bigint: true });
    const kind = st.isDirectory() ? "d" : st.isFile() ? "f" : st.isSymbolicLink() ? "l" : "?";
    lines.push(JSON.stringify([place, kind, `${st.dev}:${st.ino}`, String(st.size), String(st.mtimeNs)]));
    if (kind === "d" || kind === "f") seen.paths.push(path);
    if (kind === "f") {
      seen.sizes.set(`${st.dev}:${st.ino}`, Number(st.size));
      seen.newest = Math.max(seen.newest, Number(st.mtimeMs));
    }
    if (kind === "d") for (const n of (await readdir(path)).sort()) if (n !== JUNK) await walk(join(path, n), `${place}/${n}`);
  };
  for (const [i, t] of targets.entries()) await walk(t, String(i));
  seen.print = lines.join("\n");
  return seen;
}

/** The entry as the request names it, or the refusal. */
function chosen(status: ModelsStatus, req: RemoveRequest): ModelEntry {
  if (status.state !== "listed") refuse("not-known");
  const e = status.entries.find((x) => x.id === req.id) ?? refuse("not-listed");
  if (!e.removable || [e.id, ...(e.files ?? [])].some((p) => p.split("/").some((part) => part.startsWith(OURS)))) refuse("cannot-remove");
  if (e.claims.length) refuse("claimed");
  if (e.unclaimed !== true) refuse("not-known");
  if (e.bytes !== req.bytes || e.modified !== req.modified) refuse("changed");
  if (!status.claimSources.some((s) => s.state === "read" && (s.kind === "served" || s.kind === "router"))) refuse("cannot-tell");
  return e;
}

const notOpen = async (deps: RemoveDeps, paths: string[]) => {
  const state = await deps.openFiles(paths);
  if (state === "open") refuse("open");
  if (state !== "not-seen") refuse("cannot-tell");
};

/** Renames each back, never over something that appeared at the old path; returns what stays under its working name. */
async function putBack(moved: { from: string; to: string }[]): Promise<string[]> {
  const left: string[] = [];
  for (const m of [...moved].reverse()) {
    if (await there(m.from)) left.push(m.to);
    else await rename(m.to, m.from).catch(() => left.push(m.to));
  }
  return left;
}

async function removeOne(req: RemoveRequest, deps: RemoveDeps): Promise<RemoveResult> {
  const moved: { from: string; to: string }[] = [];
  let release: (() => Promise<void>) | undefined;
  try {
    if (await deps.runActive()) refuse("busy");
    const claims = await deps.claimFiles();
    const status = await deps.list();
    const entry = chosen(status, req);
    const targets = entry.files ?? [entry.id];
    if (entry.source) {
      const root = status.roots.find((r) => entry.id.startsWith(`${r.path}/`))?.path ?? refuse("not-known");
      release = (await deps.lockRepo(root, entry.source.repo)) ?? refuse("busy");
    }
    const before = await look(targets);
    // The listing is a moment old: what is there now must still add up to what it said.
    const size = [...before.sizes.values()].reduce((a, b) => a + b, 0);
    if (size !== entry.bytes! + entry.sharedBytes! || isoZone(new Date(before.newest)) !== entry.modified) refuse("changed");
    await notOpen(deps, before.paths);

    const token = deps.token();
    for (const [i, from] of targets.entries()) {
      const to = join(dirname(from), `${STAGED}${token}-${i ? `${i}-` : ""}${basename(from)}`);
      if (await there(to)) refuse("failed");
      await rename(from, to);
      moved.push({ from, to });
    }
    const staged = moved.map((m) => m.to);
    await notOpen(deps, (await look(staged)).paths);
    if (await deps.runActive()) refuse("busy");
    if ((await deps.claimFiles()) !== claims) refuse("changed");
    // Last, so that the least time lies between it and the delete.
    if ((await look(staged)).print !== before.print) refuse("changed");

    const left: string[] = [];
    for (const path of staged) await lstat(path).then((st) => rm(path, { recursive: st.isDirectory() })).catch(() => left.push(path));
    return left.length ? { id: req.id, removed: false, why: "failed", left } : { id: req.id, removed: true, bytes: req.bytes };
  } catch (e) {
    const left = await putBack(moved);
    return { id: req.id, removed: false, why: e instanceof Refused ? e.why : "failed", ...(left.length ? { left } : {}) };
  } finally {
    await release?.().catch(() => {});
  }
}

let last: Promise<unknown> = Promise.resolve();
/** One removal at a time: a second request waits for the first. */
export function removeEntry(req: RemoveRequest, deps: RemoveDeps): Promise<RemoveResult> {
  const next = last.then(() => removeOne(req, deps));
  last = next.catch(() => {});
  return next;
}

export type LsofRun = (args: string[]) => Promise<{ rc: number | null; out: string; err: string }>;
const LSOF = existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "lsof";
export const runLsof: LsofRun = (args) =>
  new Promise((done) => {
    execFile(LSOF, args, { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (e, out, err) => {
      const code = e ? (e as { code?: unknown }).code : 0;
      done({ rc: typeof code === "number" ? code : null, out, err });
    });
  });

/** What lsof sees of these paths among this account's processes. It answers rc 1 both for "nothing" and for "some only". */
export async function lsofOpen(paths: string[], run: LsofRun): Promise<OpenState> {
  for (let i = 0; i < paths.length; i += 200) {
    const { rc, out, err } = await run(["-F", "n", "--", ...paths.slice(i, i + 200)]);
    if (/^n/m.test(out)) return "open";
    if ((rc !== 0 && rc !== 1) || out.trim() || err.trim()) return "unknown";
  }
  return "not-seen";
}
