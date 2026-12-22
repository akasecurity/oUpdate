// Restart helpers still running as root for a package with no pending record. A pending record carries its helper's pid and
// start time to the next run (run-ctx.ts seedHelpers); a package without one has nowhere to put it, so the next run would
// start a second helper beside the first. This file keeps those: one JSON object, package → pid and start time, read at the
// start of a run and rewritten as a step ends or a stop arrives. The same process only: a reused pid has another start time and
// holds nothing. The start time is read in UTC (startedUtc) so that runs in different time zones agree; an entry without one (an
// unreadable start, or one an earlier version wrote in local time) holds while its process group lives, which no other process can reuse.

import { groupAlive } from "./exec.ts";

export interface SeedFs {
  readFile(path: string): Promise<string | undefined>;
  writeFile(path: string, text: string): Promise<void>;
  remove(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
}

type Seeds = Record<string, { pid: number; startedUtc?: string; withheld?: number }>;

/** The pattern of a package key (the same as PKG_NAME in run-ctx.ts, which cannot be imported here without a cycle). */
export const SEED_KEY = /^[\w@.+-]+(\/[\w@.+-]+){0,2}$/;

/**
 * The key an owner argv restart still running is recorded under in a run's helper map (it is no package name). Here rather than in run-ctx.ts, which imports this
 * file. A seed file from an earlier version, or edited by hand, must not hold anything it cannot name: the key is the prefix and a JSON array of strings, and no longer
 * than MAX_OWNER_ARGV_KEY (what any argv the config takes writes to).
 */
export const OWNER_ARGV_PREFIX = "owner restart argv ";
// The longest key a config argv can make: at most 64 entries (owner-waiter.ts RESTART_ARGV_MAX) of at most 4096 characters (config.ts ARG_MAX), each of which JSON
// writes in at most 6 characters per character (\uXXXX) plus 2 quotes and a comma, in brackets, after the prefix. A longer key is no config argv.
const MAX_OWNER_ARGV_KEY = OWNER_ARGV_PREFIX.length + 2 + 64 * (4096 * 6 + 3);
export const isOwnerArgvKey = (key: string): boolean => {
  if (!key.startsWith(OWNER_ARGV_PREFIX) || key.length > MAX_OWNER_ARGV_KEY) return false;
  try {
    const v: unknown = JSON.parse(key.slice(OWNER_ARGV_PREFIX.length));
    return Array.isArray(v) && v.length > 0 && v.every((a) => typeof a === "string");
  } catch {
    return false;
  }
};

/** Runs in which each seed-only helper (no pending record) held the owner restart waiter: key → its pid and the count (a new pid starts again at 0). */
export type SeedWithheld = Map<string, { pid: number; n: number }>;
export const seedWithheld = (counts: SeedWithheld | undefined, key: string, pid: number): number => {
  const c = counts?.get(key);
  return c && c.pid === pid ? c.n : 0;
};

const parse = (text: string | undefined): Seeds | undefined => {
  if (text === undefined) return undefined;
  try {
    const v: unknown = JSON.parse(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
    const out: Seeds = {};
    for (const [k, e] of Object.entries(v)) {
      if (!SEED_KEY.test(k) && !isOwnerArgvKey(k)) continue;
      const { pid, startedUtc, withheld } = (e ?? {}) as { pid?: unknown; startedUtc?: unknown; withheld?: unknown };
      if (Number.isInteger(pid) && (pid as number) > 1) {
        out[k] = {
          pid: pid as number,
          ...(typeof startedUtc === "string" && startedUtc ? { startedUtc } : {}),
          ...(Number.isInteger(withheld) && (withheld as number) > 0 ? { withheld: withheld as number } : {}),
        };
      }
    }
    return out;
  } catch {
    return undefined;
  }
};

/** Puts the saved helpers that still run (same pid, same start time) into the run's map; a key already there is kept. */
export async function loadHelperSeeds(
  fs: SeedFs, file: string, running: Map<string, number>, startOf: (pid: number) => string | undefined, counts?: SeedWithheld, log?: string[],
): Promise<void> {
  if (!(await fs.exists(file))) return;
  const seeds = parse(await fs.readFile(file));
  if (seeds === undefined) log?.push(`  WARNING: ${file} is not readable — no helper is seeded from it, and the next save replaces it`);
  for (const [key, s] of Object.entries(seeds ?? {})) {
    // A helper a pending or set-aside record already seeded (the same pid) keeps the count the file saved for it: without it a count that no record carries restarts at 0 each run, and a hung helper holds the waiter for ever.
    if (running.get(key) === s.pid && s.withheld) counts?.set(key, { pid: s.pid, n: s.withheld });
    if (running.has(key) || !groupAlive(s.pid)) continue;
    // A pid cannot be reused while its process group lives: an entry or a reading without a start time still holds.
    const now = s.startedUtc === undefined ? undefined : startOf(s.pid);
    if (now === undefined || now === s.startedUtc) {
      running.set(key, s.pid);
      if (s.withheld) counts?.set(key, { pid: s.pid, n: s.withheld });
    }
  }
}

/** The lock the seed file's read-then-write takes: the owner lock's shape (a kernel advisory lock the kernel drops when its holder dies, so a dead holder never blocks). */
export interface SeedLock {
  take(path: string): Promise<boolean>;
  release(path: string): Promise<void>;
}
/** Tries to take the lock this many times, SEED_LOCK_WAIT_MS apart (about a second in all), then goes on without it: a save never waits on a holder that is alive and slow. */
export const SEED_LOCK_TRIES = 40;
export const SEED_LOCK_WAIT_MS = 25;

/**
 * Writes the running helpers of packages `covered` does not name (those ride on their pending record), and removes the file when none
 * is left. The file is read again just before it is written, and an entry another run wrote for a helper that still runs is kept
 * (a run's own map never held it). An alive helper whose start time cannot be read is written without one. Returns true when the file changed.
 * With a `lock` the read and the write happen under it, so two saves cannot both read before either writes (the second would drop the first's entry);
 * a lock not taken within SEED_LOCK_TRIES tries is skipped, which leaves the window open as it was.
 */
export async function saveHelperSeeds(
  fs: SeedFs, file: string, running: ReadonlyMap<string, number>, startOf: (pid: number) => string | undefined, covered: (key: string) => boolean, counts?: SeedWithheld, lock?: SeedLock,
): Promise<boolean> {
  const lockPath = `${file}.lock`;
  let held = false;
  if (lock) {
    for (let i = 0; i < SEED_LOCK_TRIES && !held; i++) {
      try {
        held = await lock.take(lockPath);
      } catch {
        break; // a lock that cannot be taken at all (not one a live run holds) is not worth waiting for
      }
      if (!held) await new Promise((r) => setTimeout(r, SEED_LOCK_WAIT_MS));
    }
  }
  try {
    return await saveLocked(fs, file, running, startOf, covered, counts);
  } finally {
    if (held) await lock!.release(lockPath).catch(() => {});
  }
}

async function saveLocked(
  fs: SeedFs, file: string, running: ReadonlyMap<string, number>, startOf: (pid: number) => string | undefined, covered: (key: string) => boolean, counts?: SeedWithheld,
): Promise<boolean> {
  const parsed = (await fs.exists(file)) ? parse(await fs.readFile(file)) : {};
  // An unreadable file is replaced by what this run knows (it was named when it was read).
  const had = parsed ?? {};
  const next: Seeds = {};
  for (const [key, pid] of running) {
    if (covered(key) || !groupAlive(pid)) continue;
    const startedUtc = startOf(pid) ?? (had[key]?.pid === pid ? had[key]!.startedUtc : undefined);
    const withheld = seedWithheld(counts, key, pid);
    next[key] = { pid, ...(startedUtc ? { startedUtc } : {}), ...(withheld ? { withheld } : {}) };
  }
  // Another run's helper: kept while it runs (its entry as that run wrote it), also when this run's own helper for the key has ended.
  for (const [key, e] of Object.entries(had)) if (!(key in next) && !covered(key) && groupAlive(e.pid)) next[key] = e;
  const text = JSON.stringify(next);
  if (parsed !== undefined && text === JSON.stringify(had)) return false;
  if (Object.keys(next).length) await fs.writeFile(file, `${text}\n`);
  else await fs.remove(file);
  return true;
}
