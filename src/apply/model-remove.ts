// OUP-914: removing one listed model copy. The request names an entry as the page read it (id, size, time); the entry is
// listed again and removed only when nothing differs, nobody claims it and no file of it is seen open. It is first renamed
// beside itself, checked once more, then deleted; a difference renames it back. A link is removed, never followed.
//
// lsof shows a normal account nothing of another account's processes, so an empty answer proves nothing about them: what
// covers them is the claim sources, and without a read "served" or "router" one the answer is "cannot-tell".

import { execFile } from "node:child_process";
import { existsSync, type BigIntStats } from "node:fs";
import { link, lstat, readdir, readlink, realpath, rename, rm, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isoZone } from "./last-run.ts";
import { realIo, resolveAll, type ModelEntry, type ModelsStatus } from "./status-models.ts";

export interface RemoveRequest {
  id: string;
  bytes: number;
  modified: string;
}
export type RemoveRefusal = "not-listed" | "changed" | "claimed" | "not-known" | "cannot-remove" | "shared" | "cannot-tell" | "open" | "busy" | "failed";
/**
 * `left`: paths that could not be put back or deleted, under the name they have now. `partial`: something of the copy is
 * already deleted, so what is left is never to be put back as the model (it keeps the "deleting" name).
 */
export type RemoveResult = { id: string; removed: true; bytes: number } | { id: string; removed: false; why: RemoveRefusal; partial?: true; left?: string[] };
export type OpenState = "open" | "not-seen" | "unknown";

export interface RemoveDeps {
  list(): Promise<ModelsStatus>;
  /** The claim files' whole text: compared, never parsed here. */
  claimFiles(): Promise<string>;
  runActive(): Promise<boolean>;
  /** The ids every engine serves now; undefined when one does not answer. */
  served(): Promise<string[] | undefined>;
  /** The release of the repo's install lock; undefined when another holds it. */
  lockRepo(root: string, repo: string): Promise<(() => Promise<void>) | undefined>;
  openFiles(paths: string[]): Promise<OpenState>;
  /** A part of the working name, new for each removal. */
  token(): string;
  /** Deletes a file or a link, or a folder with all in it. */
  delete?(path: string, folder: boolean): Promise<void>;
}

/** Names oUpdate works under (staging, and an entry being removed): never removed from a listing. */
const OURS = ".oupdate-";
/** Renamed and still whole: may be renamed back. */
const STAGED = `${OURS}removing-`;
/** Being deleted: may be part gone, and is never renamed back after a crash. */
const DOOMED = `${OURS}deleting-`;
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
  /** The identity of every thing in the targets. */
  ids: Set<string>;
}

async function look(targets: string[]): Promise<Seen> {
  const lines: string[] = [];
  const seen: Seen = { print: "", paths: [], sizes: new Map(), newest: 0, ids: new Set() };
  const walk = async (path: string, place: string): Promise<void> => {
    const st: BigIntStats = await lstat(path, { bigint: true });
    const kind = st.isDirectory() ? "d" : st.isFile() ? "f" : st.isSymbolicLink() ? "l" : "?";
    lines.push(JSON.stringify([place, kind, `${st.dev}:${st.ino}`, String(st.size), String(st.mtimeNs)]));
    if (kind === "d" || kind === "f") seen.paths.push(path);
    seen.ids.add(`${st.dev}:${st.ino}`);
    if (kind === "f") {
      seen.sizes.set(`${st.dev}:${st.ino}`, Number(st.size));
      seen.newest = Math.max(seen.newest, Number(st.mtimeMs));
    }
    if (kind !== "d") return;
    for (const n of (await readdir(path)).sort()) {
      // Finder's own file comes and goes; a folder or link of that name counts like any other.
      if (n === JUNK && (await lstat(join(path, n))).isFile()) continue;
      await walk(join(path, n), `${place}/${n}`);
    }
  };
  for (const [i, t] of targets.entries()) await walk(t, String(i));
  seen.print = lines.join("\n");
  return seen;
}

const idOfPath = (path: string) => lstat(path, { bigint: true }).then((st) => `${st.dev}:${st.ino}`, (e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? undefined : Promise.reject(e)));

/** The path and every folder above it. */
function* upward(path: string): Generator<string> {
  for (let at = path; at !== dirname(at); at = dirname(at)) yield at;
}

/**
 * Whether the link at `path` needs something that would go: a link or folder it passes, or where it ends, is being
 * removed, or it ends at a folder that holds something being removed.
 */
async function borrows(path: string, doomed: ReadonlySet<string>, holders: ReadonlySet<string>): Promise<boolean> {
  let r: Awaited<ReturnType<typeof resolveAll>>;
  try {
    r = await resolveAll(realIo, path);
  } catch (e) {
    // A loop leads to nothing, so it needs nothing.
    if (e instanceof Error && e.message.startsWith("too many links")) return false;
    throw e;
  }
  for (const p of [...r.hops, r.real]) {
    for (const at of upward(p)) {
      const id = await idOfPath(at);
      if (id !== undefined && doomed.has(id)) return true;
    }
  }
  const end = await idOfPath(r.real);
  return end !== undefined && holders.has(end);
}

/**
 * Refuses when a link elsewhere under the roots needs something that would go (a blob two names share, a folder another
 * copy borrows from): the listing's paths do not show that. Not found this way: a link from outside every root, also one
 * reached through a link that leads out of them. A claim on it is what covers those.
 */
async function noneBorrow(roots: string[], targets: string[], doomed: ReadonlySet<string>): Promise<void> {
  const real = await Promise.all(roots.map((r) => realpath(r)));
  const rootIds = new Set(await Promise.all(real.map((r) => idOfPath(r))));
  /** The folders below a root that hold a target. */
  const holders = new Set<string>();
  for (const t of targets) {
    for (const at of upward(dirname(await realpath(dirname(t)).then((d) => join(d, basename(t)))))) {
      const id = await idOfPath(at);
      if (id === undefined) continue;
      if (rootIds.has(id)) break;
      holders.add(id);
    }
  }
  const walked = new Set<string>();
  const walk = async (path: string): Promise<void> => {
    const st = await lstat(path, { bigint: true });
    const id = `${st.dev}:${st.ino}`;
    // What goes takes its own links with it.
    if (walked.has(id) || doomed.has(id)) return;
    walked.add(id);
    if (st.isSymbolicLink()) {
      if (await borrows(path, doomed, holders)) refuse("shared");
    } else if (st.isDirectory()) {
      for (const n of await readdir(path)) await walk(join(path, n));
    }
  };
  for (const r of real) await walk(r);
}

/** The entry as the request names it, or the refusal. */
function chosen(status: ModelsStatus, req: RemoveRequest): ModelEntry {
  if (status.state !== "listed") refuse("not-known");
  const e = status.entries.find((x) => x.id === req.id) ?? refuse("not-listed");
  if (!e.removable || [e.id, ...(e.files ?? [])].some((p) => p.split("/").some((part) => part.startsWith(OURS)))) refuse("cannot-remove");
  if (e.claims.length) refuse("claimed");
  if (e.bytes !== req.bytes || e.modified !== req.modified) refuse("changed");
  if (!status.claimSources.some((s) => s.state === "read" && (s.kind === "served" || s.kind === "router"))) refuse("cannot-tell");
  if (e.unclaimed !== true) refuse("not-known");
  return e;
}

const notOpen = async (deps: RemoveDeps, paths: string[]) => {
  const state = await deps.openFiles(paths);
  if (state === "open") refuse("open");
  if (state !== "not-seen") refuse("cannot-tell");
};

/** Back to the old name unless something is there. A file is linked back, which cannot replace one that just appeared. */
async function restore(from: string, to: string): Promise<boolean> {
  if ((await lstat(to)).isFile()) {
    const linked = await link(to, from).then(() => true, (e: NodeJS.ErrnoException) => (e.code === "EEXIST" ? false : undefined));
    if (linked !== undefined) {
      if (linked) await unlink(to);
      return linked;
    }
  }
  if (await there(from)) return false;
  await rename(to, from);
  return true;
}

/** Renames each back, never over something that appeared at the old path; returns what stays under its working name. */
async function putBack(moved: { from: string; to: string }[]): Promise<string[]> {
  const left: string[] = [];
  for (const m of [...moved].reverse()) {
    if (!(await restore(m.from, m.to).catch(() => false))) left.push(m.to);
  }
  return left;
}

async function removeOne(req: RemoveRequest, deps: RemoveDeps): Promise<RemoveResult> {
  const moved: { from: string; to: string }[] = [];
  const remove = deps.delete ?? ((path: string, folder: boolean) => rm(path, { recursive: folder }));
  let release: (() => Promise<void>) | undefined;
  try {
    if (await deps.runActive()) refuse("busy");
    const claims = await deps.claimFiles();
    const served = new Set((await deps.served()) ?? refuse("cannot-tell"));
    const status = await deps.list();
    const entry = chosen(status, req);
    const targets = entry.files ?? [entry.id];
    if (entry.source) {
      // The innermost root: installs lock the folder the model is in.
      const root = status.roots.map((r) => r.path).filter((r) => entry.id.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0] ?? refuse("not-known");
      release = (await deps.lockRepo(root, entry.source.repo)) ?? refuse("busy");
    }
    const before = await look(targets);
    // The listing is a moment old: what is there now must still add up to what it said.
    const size = [...before.sizes.values()].reduce((a, b) => a + b, 0);
    if (size !== entry.bytes! + entry.sharedBytes! || isoZone(new Date(before.newest)) !== entry.modified) refuse("changed");
    await noneBorrow(status.roots.filter((r) => r.state === "read").map((r) => r.path), targets, before.ids).catch((e) => {
      throw e instanceof Refused ? e : new Refused("cannot-tell");
    });
    await notOpen(deps, before.paths);

    const token = deps.token();
    const named = (prefix: string, from: string, i: number) => join(dirname(from), `${prefix}${token}-${i ? `${i}-` : ""}${basename(from)}`);
    for (const [i, from] of targets.entries()) {
      const to = named(STAGED, from, i);
      if ((await there(to)) || (await there(named(DOOMED, from, i)))) refuse("failed");
      await rename(from, to);
      moved.push({ from, to });
    }
    const staged = moved.map((m) => m.to);
    await notOpen(deps, (await look(staged)).paths);
    if (await deps.runActive()) refuse("busy");
    if ((await deps.claimFiles()) !== claims) refuse("changed");
    // An id that appeared since: something is newly served. Ours is the renamed copy seen by a rescan.
    const now = (await deps.served()) ?? refuse("cannot-tell");
    if (now.some((id) => !served.has(id) && !id.startsWith(OURS))) refuse("changed");
    // Last, so that the least time lies between it and the delete.
    if ((await look(staged)).print !== before.print) refuse("changed");

    for (const [i, m] of moved.entries()) {
      const to = named(DOOMED, m.from, i);
      await rename(m.to, to);
      m.to = to;
    }
    const doomed = moved.map((m) => m.to);
    try {
      for (const path of doomed) await remove(path, (await lstat(path)).isDirectory());
    } catch {
      // Nothing gone: the copy goes back whole. Anything gone: it must not come back as the model.
      const whole = await look(doomed).then((s) => s.print === before.print, () => false);
      if (whole) refuse("failed");
      const left: string[] = [];
      for (const path of doomed) if (await there(path)) left.push(path);
      return { id: req.id, removed: false, why: "failed", partial: true, left };
    }
    return { id: req.id, removed: true, bytes: req.bytes };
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
