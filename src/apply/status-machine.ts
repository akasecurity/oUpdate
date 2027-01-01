// OUP-914 points 9 and 10: two facts of this computer for the status file, the volume of the model folders and the next
// scheduled run. Read only, bounded in time, null when not known.

import { statfs, stat } from "node:fs/promises";
import { DAEMONS_DIR, plistTimes, probeDisabled, probeJob } from "../host/schedule.ts";
import type { Exec } from "./exec.ts";
import type { ApplyFs } from "./fs.ts";
import { isoZone } from "./last-run.ts";
import { DEFAULT_SCHEDULE_LABEL } from "./schedule-setting.ts";

export interface Disk {
  totalBytes: number;
  freeBytes: number;
}
export interface DiskIo {
  stat(path: string): Promise<{ dev: number }>;
  statfs(path: string): Promise<{ blocks: number; bavail: number; bsize: number }>;
}
const realDisk: DiskIo = { stat: (p) => stat(p), statfs: (p) => statfs(p) };
const CAP_MS = 5_000;

/** The volume that holds the model folders; null with none there, when they lie on two volumes, or when it does not answer in time. */
export async function diskOf(dirs: string[], home: string, io: DiskIo = realDisk, capMs = CAP_MS): Promise<Disk | null> {
  const read = async (): Promise<Disk | null> => {
    const there: { path: string; dev: number }[] = [];
    for (const raw of dirs) {
      const path = raw.replace(/^~(?=\/|$)/, home);
      const st = await io.stat(path).catch((e) => {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw e;
      });
      if (st) there.push({ path, dev: st.dev });
    }
    if (!there.length || there.some((t) => t.dev !== there[0]!.dev)) return null;
    const v = await io.statfs(there[0]!.path);
    return { totalBytes: v.blocks * v.bsize, freeBytes: v.bavail * v.bsize };
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read(), new Promise<null>((ok) => (timer = setTimeout(() => ok(null), capMs)))]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * When the installed job starts next, from its plist and launchd; null when there is none, it is disabled or not
 * loaded, or its times are not plain daily ones. `settled`: today's run settled the day, so a start that passes
 * --skip-if-ok-today does nothing until tomorrow.
 */
export async function nextRun(a: { label: string | undefined; fs: ApplyFs; exec: Exec; now: Date; settled: boolean }): Promise<string | null> {
  try {
    const label = a.label ?? DEFAULT_SCHEDULE_LABEL;
    const plist = await a.fs.readFile(`${DAEMONS_DIR}/${label}.plist`);
    if (!plist?.includes("<string>--apply</string>") || /<key>(?:Weekday|Day|Month|StartInterval)<\/key>/.test(plist)) return null;
    const times = plistTimes(plist).sort((x, y) => x - y);
    if ((await probeJob(a.exec, label)).kind === "none" || (await probeDisabled(a.exec))?.has(label)) return null;
    const skipToday = a.settled && plist.includes("<string>--skip-if-ok-today</string>");
    for (const day of [0, 1]) {
      if (day === 0 && skipToday) continue;
      for (const t of times) {
        const at = new Date(a.now.getFullYear(), a.now.getMonth(), a.now.getDate() + day, Math.floor(t / 60), t % 60);
        if (at > a.now) return isoZone(at);
      }
    }
    return null;
  } catch {
    return null;
  }
}
