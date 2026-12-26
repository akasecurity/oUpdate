// A prefixed cask a failed `brew reinstall --cask` left uninstalled (OUP-524). The reinstall uninstalls the old app and purges
// its Caskroom before it stages the new one, and unlike `brew upgrade` it has no rollback, so a failure after that point (disk
// full, permissions, xattr) leaves no app and no record: `brew info --installed` no longer lists the cask, and nothing would
// track, retry or count it. Such a cask is kept in <stateDir>/removed-casks.json and fails every run, with the command that
// fixes it (or, while brew's list cannot be read, as unread), until `brew list --cask --versions <cask>` lists it again.

import type { RunCtx } from "./run-ctx.ts";

export const removedCasksPath = (stateDir: string) => `${stateDir}/removed-casks.json`;

/** The recorded names; undefined when the record cannot be read (logged): nothing may be written over it then. */
async function readRemoved(rt: RunCtx): Promise<string[] | undefined> {
  const path = removedCasksPath(rt.cfg.stateDir);
  try {
    // readFile cannot tell a missing file from an unreadable one, so an fs without readState is refused.
    if (!rt.fs.readState) throw new Error(`${path} cannot be read: the fs has no readState`);
    const text = await rt.fs.readState(path);
    if (text === undefined) return [];
    const casks = (JSON.parse(text) as { casks?: unknown } | null)?.casks;
    // Valid JSON of another shape is no record: reading it as empty would let the next write replace it.
    if (!Array.isArray(casks) || !casks.every((c) => typeof c === "string" && /^[\w@.+/-]+$/.test(c))) throw new Error("not a record of cask names");
    return casks as string[];
  } catch (e) {
    rt.log.push(`  FAILED: could not read ${path} (${e instanceof Error ? e.message : String(e)}); removed casks not checked, the record is left as it is`);
    if (!rt.b.failed.includes("removed-casks-read")) rt.b.failed.push("removed-casks-read");
    rt.b.flagged = true;
    return undefined;
  }
}

async function writeRemoved(rt: RunCtx, casks: string[]): Promise<void> {
  const path = removedCasksPath(rt.cfg.stateDir);
  try {
    await rt.fs.writeFile(path, JSON.stringify({ casks }) + "\n");
  } catch (e) {
    // A cask that does not get into the record is not looked for by a later run (a full disk can fail the reinstall and this write together): the run fails, as for a record that cannot be read.
    rt.log.push(`  FAILED: could not write ${path} (${e instanceof Error ? e.message : String(e)}); the record is not updated, and a cask removed by this run may be missing from it`);
    if (!rt.b.failed.includes("removed-casks-write")) rt.b.failed.push("removed-casks-write");
    rt.b.flagged = true;
  }
}

/** Is the cask installed, as brew's Caskroom says: "no" only when brew says so (rc 0 with no row, or "not installed" on stderr); any other failure is "unread". */
async function listed(rt: RunCtx, cask: string): Promise<"yes" | "no" | "unread"> {
  const l = await rt.x([rt.cfg.brew, "list", "--cask", "--versions", cask]);
  if (l.rc === 0) return l.out.trim() !== "" ? "yes" : "no";
  if (/not installed/i.test(l.err)) return "no";
  rt.log.push(`  ${cask}: brew list --cask --versions exited ${l.rc} without saying it is not installed — FAILED (cask-list-unread)`);
  rt.b.failed.push(`cask-list-unread:${cask}`);
  rt.b.flagged = true;
  return "unread";
}

async function report(rt: RunCtx, cask: string): Promise<void> {
  const fix = `brew install --cask ${cask}`;
  // The record cannot tell a cask the reinstall removed from one later uninstalled by hand, so the way out of the latter is named (OUP-824).
  const drop = `uninstalled on purpose? take it out of ${removedCasksPath(rt.cfg.stateDir)}`;
  rt.log.push(`  ${cask}: REMOVED, not reinstalled — ${fix} (${drop})`);
  rt.b.failed.push(`cask-removed:${cask}`);
  rt.b.flagged = true;
  await rt.notify(`⚠️ <b>${rt.host} ${cask} REMOVED, not reinstalled</b>\nA failed brew reinstall left it uninstalled. Fix: ${fix} (${drop})\nLog: ${rt.cfg.logFile ?? "-"}`);
}

/** After a failed reinstall: a cask brew no longer lists is reported and recorded. One whose list cannot be read is recorded too: the app may be gone, and no later run would look. */
export async function checkRemovedAfterReinstall(rt: RunCtx, cask: string): Promise<void> {
  const l = await listed(rt, cask);
  if (l === "yes") return;
  if (l === "no") await report(rt, cask);
  const now = await readRemoved(rt);
  if (now && !now.includes(cask)) await writeRemoved(rt, [...now, cask]);
}

/** At the start of the brew phase: each recorded cask still not listed is reported again; one listed again is dropped. */
export async function checkRecordedRemoved(rt: RunCtx): Promise<void> {
  const rec = await readRemoved(rt);
  if (!rec?.length) return;
  const left: string[] = [];
  for (const cask of rec) {
    const l = await listed(rt, cask);
    if (l === "yes") rt.log.push(`  ${cask}: installed again, no longer recorded as removed`);
    else {
      left.push(cask);
      if (l === "no") await report(rt, cask);
    }
  }
  if (left.length !== rec.length && !rt.dryRun) await writeRemoved(rt, left);
}
