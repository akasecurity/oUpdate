// The restarts that follow an upgrade of the formula the updater itself runs under (config `restart`). The run upgrades it with install cleanup off, so the
// old keg stays and running processes keep their old binary; the services are then restarted one at a time, lowest order first, behind an optional guard;
// when all exited 0 the old keg is cleaned. A guard that says busy, or a restart that fails, leaves a pending record under <stateDir>/pending-restarts,
// and the next run retries it before anything else. A record is a file named by the formula: its name is what counts, its text is for people.

import { join } from "node:path";
import type { RuntimeRestart } from "./config.ts";
import { LOG_ONLY, type Exec } from "./exec.ts";
import type { ApplyFs } from "./fs.ts";
import { saidLines, saidNote } from "./failure-tail.ts";

export const pendingRestartDir = (stateDir: string) => join(stateDir, "pending-restarts");
const recordPath = (stateDir: string, formula: string) => join(pendingRestartDir(stateDir), `${encodeURIComponent(formula)}.json`);

export interface RestartEnv {
  exec: Exec;
  fs: Pick<ApplyFs, "writeFile" | "remove" | "listDir" | "readFile"> & { listState?: ApplyFs["listState"] };
  stateDir: string;
  log: string[];
}

export type RestartOutcome =
  | { state: "done" }
  /** The guard exited non-zero (or could not run): nothing was restarted. `said` is the last line it printed (cleaned, cut), when it printed any: it decides nothing. */
  | { state: "busy"; said?: string }
  /** A restart exited non-zero or timed out: the services after it did not run. `said` as for busy. */
  | { state: "failed"; service: string; said?: string };
/** `runs` is the pending run count the record now holds (after a busy or failed outcome). */
export type RestartResult = RestartOutcome & { runs?: number };

/** A formula name as brew spells it: it starts with a letter or digit, so a record file can never put an option (`--prune=all`) into a brew argv. */
const FORMULA_NAME = /^[A-Za-z0-9][A-Za-z0-9@+._-]*$/;

/** Runs a record has stayed pending (its `runs` field); 0 when there is none or it cannot be read. */
async function recordRuns(env: Pick<RestartEnv, "fs" | "stateDir">, formula: string): Promise<number> {
  try {
    const n = Number((JSON.parse((await env.fs.readFile(recordPath(env.stateDir, formula))) ?? "") as { runs?: unknown }).runs);
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

/** Writes the record that says the formula's services still have to be restarted (its run count is kept, or set to `runs`); throws when it cannot be written. */
export async function recordPendingRestart(env: Pick<RestartEnv, "fs" | "stateDir">, formula: string, reason: string, runs?: number): Promise<void> {
  const n = runs ?? (await recordRuns(env, formula));
  await env.fs.writeFile(recordPath(env.stateDir, formula), `${JSON.stringify({ formula, reason, runs: n })}\n`);
}

/** After this many consecutive runs with the record still pending, a run reports it as FAILED (restart-stuck). */
export const STUCK_AFTER_RUNS = 3;

/** Removes the record of a formula whose upgrade did not happen; a record that cannot be removed is logged, it is retried next run. */
export async function clearPendingRestart(env: Pick<RestartEnv, "fs" | "stateDir" | "log">, formula: string): Promise<void> {
  try {
    await env.fs.remove(recordPath(env.stateDir, formula));
  } catch (e) {
    env.log.push(`  WARNING: could not remove the pending record of ${formula}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The formulae with a pending record. A directory that cannot be listed throws: an unread state is never no state. A file whose name is not a formula name is skipped (and logged when a log is given). */
export async function pendingRestarts(env: Pick<RestartEnv, "fs" | "stateDir"> & { log?: string[]; ignored?: string[] }): Promise<string[]> {
  const dir = pendingRestartDir(env.stateDir);
  const names = env.fs.listState ? await env.fs.listState(dir) : await env.fs.listDir(dir);
  const out: string[] = [];
  for (const n of names.filter((m) => m.endsWith(".json")).sort()) {
    let f: string;
    try {
      f = decodeURIComponent(n.slice(0, -".json".length));
    } catch {
      f = "";
    }
    if (FORMULA_NAME.test(f)) out.push(f);
    else (env.ignored?.push(n), env.log?.push(`  ignoring the pending restart record ${JSON.stringify(n)}: its name is not a formula name`));
  }
  return out;
}

const DEFAULT_TIMEOUT_SEC = 60;

/**
 * Runs the guard, then the services in `order` (a stable sort, so equal orders keep their listed order). Records the formula as pending unless every restart
 * exited 0, and removes the record when they did. Never throws for a command's failure: that is the outcome.
 */
export async function runRestarts(env: RestartEnv, restart: RuntimeRestart, formula: string, retry = false): Promise<RestartResult> {
  const { exec, log } = env;
  // The count is of runs: the retry at the start of a run adds one; a restart in the run that upgraded keeps the count (at least 1).
  let runs = 0;
  const pend = async (reason: string): Promise<void> => {
    const prior = await recordRuns(env, formula);
    runs = retry ? prior + 1 : Math.max(prior, 1);
    try {
      await recordPendingRestart(env, formula, reason, runs);
    } catch (e) {
      log.push(`  FAILED: could not record the pending restart of ${formula}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  if (restart.guard) {
    const g = await exec(restart.guard, { timeoutMs: DEFAULT_TIMEOUT_SEC * 1000, soft: true, ...LOG_ONLY });
    if (g.rc !== 0 || g.timedOut) {
      log.push(`  ${formula}: restart guard says busy (${g.timedOut ? "timed out" : `exit ${g.rc}`}) — restarts pending`);
      // What the guard printed is the host's own word on why (also a start error, or "oupdate is stopping: not started" when the run is stopping): the last lines under the line above, and the last one in the outcome (a note and a notice carry it).
      log.push(...saidLines(g).map((l) => `    guard said: ${l}`));
      const said = saidNote(g);
      await pend("guard busy");
      return { state: "busy", ...(said ? { said } : {}), runs };
    }
  }
  for (const s of [...restart.services].sort((a, b) => a.order - b.order)) {
    const r = await exec(s.command, { timeoutMs: (s.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000, soft: true, ...LOG_ONLY });
    if (r.rc !== 0 || r.timedOut) {
      log.push(`  FAILED: restart of ${s.name} for ${formula} ${r.timedOut ? "timed out" : `exited ${r.rc}`} — restarts pending, old keg kept`);
      log.push(...saidLines(r).map((l) => `    ${s.name} said: ${l}`));
      // Likewise a service's: its output, or the start error / "oupdate is stopping: not started" in `said`.
      const said = saidNote(r);
      await pend(`restart failed: ${s.name}`);
      return { state: "failed", service: s.name, ...(said ? { said } : {}), runs };
    }
    log.push(`  restarted ${s.name} (order ${s.order})`);
  }
  await clearPendingRestart(env, formula);
  return { state: "done" };
}
