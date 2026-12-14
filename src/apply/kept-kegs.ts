import { join } from "node:path";
import type { ApplyFs } from "./fs.ts";

/**
 * The packages whose old keg the cleanup leaves because their restart was not made cleanly, kept across runs: a run with nothing to upgrade restarts nothing, and its plain
 * `brew cleanup` would delete the keg under a process that still runs from it. One file in the state dir; a package leaves it when a run restarts it cleanly or when the
 * stale-keg check finds no process on any other keg of its rack.
 */
const FORMULA_NAME = /^[A-Za-z0-9][A-Za-z0-9@+._-]*$/;
export const keptPath = (stateDir: string): string => join(stateDir, "kept-kegs.json");

/** The recorded names; `undefined` when the file is there and cannot be read (an unread state is never no state). */
export async function loadKept(fs: Pick<ApplyFs, "readFile" | "readState">, stateDir: string): Promise<string[] | undefined> {
  let text: string | undefined;
  try {
    // readState: undefined only for a missing file, a throw for any other failure (readFile reads every failure as no file).
    text = await (fs.readState ?? fs.readFile)(keptPath(stateDir));
  } catch {
    return undefined;
  }
  if (text === undefined || text.trim() === "") return [];
  try {
    const v = (JSON.parse(text) as { names?: unknown }).names;
    if (!Array.isArray(v)) return undefined;
    return v.filter((n): n is string => typeof n === "string" && FORMULA_NAME.test(n));
  } catch {
    return undefined;
  }
}

/** Writes the set (the file is removed when it is empty); a failure is logged and the next run reads what was there. */
export async function saveKept(fs: Pick<ApplyFs, "writeFile" | "remove">, stateDir: string, names: Iterable<string>, log: string[]): Promise<void> {
  const list = [...new Set(names)].sort();
  try {
    if (list.length) await fs.writeFile(keptPath(stateDir), `${JSON.stringify({ names: list })}\n`);
    else await fs.remove(keptPath(stateDir));
  } catch (e) {
    log.push(`  WARNING: could not update the kept-kegs record: ${e instanceof Error ? e.message : String(e)}`);
  }
}
