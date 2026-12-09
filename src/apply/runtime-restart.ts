// The restarts that follow an upgrade of the formula the updater itself runs under (config `restart`). The run upgrades it with install cleanup off, so the
// old keg stays and running processes keep their old binary; the services are then restarted one at a time, lowest order first, behind an optional guard;
// when all exited 0 the old keg is cleaned. A guard that says busy, or a restart that fails, leaves a pending record under <stateDir>/pending-restarts,
// and the next run retries it before anything else. A record is a file named by the formula: its name is what counts, its text is for people.

import { join } from "node:path";
import type { RuntimeRestart } from "./config.ts";
import { LOG_ONLY, type Exec } from "./exec.ts";
import type { ApplyFs } from "./fs.ts";

export const pendingRestartDir = (stateDir: string) => join(stateDir, "pending-restarts");
const recordPath = (stateDir: string, formula: string) => join(pendingRestartDir(stateDir), `${encodeURIComponent(formula)}.json`);

export interface RestartEnv {
  exec: Exec;
  fs: Pick<ApplyFs, "writeFile" | "remove" | "listDir"> & { listState?: ApplyFs["listState"] };
  stateDir: string;
  log: string[];
}

export type RestartOutcome =
  | { state: "done" }
  /** The guard exited non-zero (or could not run): nothing was restarted. */
  | { state: "busy" }
  /** A restart exited non-zero or timed out: the services after it did not run. */
  | { state: "failed"; service: string };

/** A formula name as brew spells it: it starts with a letter or digit, so a record file can never put an option (`--prune=all`) into a brew argv. */
const FORMULA_NAME = /^[A-Za-z0-9][A-Za-z0-9@+._-]*$/;

/** Writes the record that says the formula's services still have to be restarted; throws when it cannot be written. */
export async function recordPendingRestart(env: Pick<RestartEnv, "fs" | "stateDir">, formula: string, reason: string): Promise<void> {
  await env.fs.writeFile(recordPath(env.stateDir, formula), `${JSON.stringify({ formula, reason })}\n`);
}

/** Removes the record of a formula whose upgrade did not happen; a record that cannot be removed is logged, it is retried next run. */
export async function clearPendingRestart(env: Pick<RestartEnv, "fs" | "stateDir" | "log">, formula: string): Promise<void> {
  try {
    await env.fs.remove(recordPath(env.stateDir, formula));
  } catch (e) {
    env.log.push(`  WARNING: could not remove the pending record of ${formula}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The formulae with a pending record. A directory that cannot be listed throws: an unread state is never no state. A file whose name is not a formula name is skipped (and logged when a log is given). */
export async function pendingRestarts(env: Pick<RestartEnv, "fs" | "stateDir"> & { log?: string[] }): Promise<string[]> {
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
    else env.log?.push(`  ignoring the pending restart record ${JSON.stringify(n)}: its name is not a formula name`);
  }
  return out;
}

const DEFAULT_TIMEOUT_SEC = 60;

/**
 * Runs the guard, then the services in `order` (a stable sort, so equal orders keep their listed order). Records the formula as pending unless every restart
 * exited 0, and removes the record when they did. Never throws for a command's failure: that is the outcome.
 */
export async function runRestarts(env: RestartEnv, restart: RuntimeRestart, formula: string): Promise<RestartOutcome> {
  const { exec, log } = env;
  const pend = async (reason: string): Promise<void> => {
    try {
      await recordPendingRestart(env, formula, reason);
    } catch (e) {
      log.push(`  FAILED: could not record the pending restart of ${formula}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  if (restart.guard) {
    const g = await exec(restart.guard, { timeoutMs: DEFAULT_TIMEOUT_SEC * 1000, soft: true, ...LOG_ONLY });
    if (g.rc !== 0 || g.timedOut) {
      log.push(`  ${formula}: restart guard says busy (${g.timedOut ? "timed out" : `exit ${g.rc}`}) — restarts pending`);
      await pend("guard busy");
      return { state: "busy" };
    }
  }
  for (const s of [...restart.services].sort((a, b) => a.order - b.order)) {
    const r = await exec(s.command, { timeoutMs: (s.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000, soft: true, ...LOG_ONLY });
    if (r.rc !== 0 || r.timedOut) {
      log.push(`  FAILED: restart of ${s.name} for ${formula} ${r.timedOut ? "timed out" : `exited ${r.rc}`} — restarts pending, old keg kept`);
      await pend(`restart failed: ${s.name}`);
      return { state: "failed", service: s.name };
    }
    log.push(`  restarted ${s.name} (order ${s.order})`);
  }
  await clearPendingRestart(env, formula);
  return { state: "done" };
}
