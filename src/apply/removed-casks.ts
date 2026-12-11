// A prefixed cask a failed `brew reinstall --cask` left uninstalled (OUP-524). The reinstall uninstalls the old app and purges
// its Caskroom before it stages the new one, and unlike `brew upgrade` it has no rollback, so a failure after that point (disk
// full, permissions, xattr) leaves no app and no record: `brew info --installed` no longer lists the cask, and nothing would
// track, retry or count it. Such a cask is kept in <stateDir>/removed-casks.json and fails every run, with the command that
// fixes it, until `brew list --cask --versions <cask>` lists it again.

import type { RunCtx } from "./run-ctx.ts";

export const removedCasksPath = (stateDir: string) => `${stateDir}/removed-casks.json`;

/** The recorded names; [] when there is no record, and when it cannot be read (logged). */
async function readRemoved(rt: RunCtx): Promise<string[]> {
  const path = removedCasksPath(rt.cfg.stateDir);
  try {
    const text = await (rt.fs.readState ?? rt.fs.readFile).call(rt.fs, path);
    if (text === undefined) return [];
    const casks = (JSON.parse(text) as { casks?: unknown }).casks;
    return Array.isArray(casks) ? casks.filter((c): c is string => typeof c === "string" && /^[\w@.+/-]+$/.test(c)) : [];
  } catch (e) {
    rt.log.push(`  WARNING: could not read ${path} (${e instanceof Error ? e.message : String(e)}); removed casks not checked this run`);
    return [];
  }
}

async function writeRemoved(rt: RunCtx, casks: string[]): Promise<void> {
  const path = removedCasksPath(rt.cfg.stateDir);
  try {
    await rt.fs.writeFile(path, JSON.stringify({ casks }) + "\n");
  } catch (e) {
    rt.log.push(`  WARNING: could not write ${path} (${e instanceof Error ? e.message : String(e)})`);
  }
}

/** Is the cask installed, as brew's Caskroom says: a failed or empty answer is not installed. */
async function listed(rt: RunCtx, cask: string): Promise<boolean> {
  const l = await rt.x([rt.cfg.brew, "list", "--cask", "--versions", cask]);
  return l.rc === 0 && l.out.trim() !== "";
}

async function report(rt: RunCtx, cask: string): Promise<void> {
  const fix = `brew install --cask ${cask}`;
  rt.log.push(`  ${cask}: REMOVED, not reinstalled — ${fix}`);
  rt.b.failed.push(`cask-removed:${cask}`);
  rt.b.flagged = true;
  await rt.notify(`⚠️ <b>${rt.host} ${cask} REMOVED, not reinstalled</b>\nA failed brew reinstall left it uninstalled. Fix: ${fix}\nLog: ${rt.cfg.logFile ?? "-"}`);
}

/** After a failed reinstall: a cask brew no longer lists is reported and recorded. */
export async function checkRemovedAfterReinstall(rt: RunCtx, cask: string): Promise<void> {
  if (await listed(rt, cask)) return;
  await report(rt, cask);
  const now = await readRemoved(rt);
  if (!now.includes(cask)) await writeRemoved(rt, [...now, cask]);
}

/** At the start of the brew phase: each recorded cask still not listed is reported again; one listed again is dropped. */
export async function checkRecordedRemoved(rt: RunCtx): Promise<void> {
  const rec = await readRemoved(rt);
  if (!rec.length) return;
  const left: string[] = [];
  for (const cask of rec) {
    if (await listed(rt, cask)) rt.log.push(`  ${cask}: installed again, no longer recorded as removed`);
    else {
      left.push(cask);
      await report(rt, cask);
    }
  }
  if (left.length !== rec.length && !rt.dryRun) await writeRemoved(rt, left);
}
