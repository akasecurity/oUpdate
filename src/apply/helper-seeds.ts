// Restart helpers still running as root for a package with no pending record. A pending record carries its helper's pid and
// start time to the next run (run-ctx.ts seedHelpers); a package without one has nowhere to put it, so the next run would
// start a second helper beside the first. This file keeps those: one JSON object, package → pid and start time, read at the
// start of a run and rewritten as a step ends. The same process only: a reused pid has another start time and holds nothing.

import { groupAlive } from "./exec.ts";

export interface SeedFs {
  readFile(path: string): Promise<string | undefined>;
  writeFile(path: string, text: string): Promise<void>;
  remove(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
}

type Seeds = Record<string, { pid: number; started: string; withheld?: number }>;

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
      const { pid, started, withheld } = (e ?? {}) as { pid?: unknown; started?: unknown; withheld?: unknown };
      if (Number.isInteger(pid) && (pid as number) > 1 && typeof started === "string" && started) {
        out[k] = { pid: pid as number, started, ...(Number.isInteger(withheld) && (withheld as number) > 0 ? { withheld: withheld as number } : {}) };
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
    if (running.has(key) || !groupAlive(s.pid)) continue;
    // A pid cannot be reused while its process group lives: an unreadable start time (the leader exited) still holds.
    const now = startOf(s.pid);
    if (now === undefined || now === s.started) {
      running.set(key, s.pid);
      if (s.withheld) counts?.set(key, { pid: s.pid, n: s.withheld });
    }
  }
}

/**
 * Writes the running helpers of packages `covered` does not name (those ride on their pending record), and removes the file when none
 * is left. An alive helper whose start time cannot be read keeps the entry the file already has. Returns true when the file changed.
 */
export async function saveHelperSeeds(
  fs: SeedFs, file: string, running: ReadonlyMap<string, number>, startOf: (pid: number) => string | undefined, covered: (key: string) => boolean, counts?: SeedWithheld,
): Promise<boolean> {
  const parsed = (await fs.exists(file)) ? parse(await fs.readFile(file)) : {};
  // An unreadable file is replaced by what this run knows (it was named when it was read).
  const had = parsed ?? {};
  const next: Seeds = {};
  for (const [key, pid] of running) {
    if (covered(key) || !groupAlive(pid)) continue;
    const started = startOf(pid);
    const withheld = seedWithheld(counts, key, pid);
    if (started !== undefined) next[key] = { pid, started, ...(withheld ? { withheld } : {}) };
    else if (had[key]?.pid === pid) next[key] = { ...had[key]!, ...(withheld ? { withheld } : {}) };
  }
  const text = JSON.stringify(next);
  if (parsed !== undefined && text === JSON.stringify(had)) return false;
  if (Object.keys(next).length) await fs.writeFile(file, `${text}\n`);
  else await fs.remove(file);
  return true;
}
