// OUP-326 item 2: the result of a real run, written to <stateDir>/last-run.json for a person or a Pilot to read
// (by ssh) without parsing the log. Whole file each run, written to a temporary name beside it and renamed
// (ApplyFs.writeFile). It holds host, times, rc, the FAILED tokens, what was upgraded and held, the linkage
// note, the log path and the oUpdate version: names and numbers only, nothing from the config or any secret.
// A dry run writes nothing. A file that cannot be written is a warning line, never a change of the run's rc.

import pkg from "../../package.json";
import { isDay } from "./freshness.ts";
import type { ApplyFs } from "./fs.ts";
import type { ComposeCheck } from "./compose-local.ts";
import { PENDING_FILE } from "./osupdate.ts";

export interface LastRun {
  host: string;
  /** This process, to tie the file to runs/<stamp>-<pid>.json. */
  pid: number;
  started: string;
  ended: string;
  ok: boolean;
  rc: number;
  /** Present (true) only for a run a signal stopped: never ok. */
  stopped?: true;
  failed: string[];
  upgraded: string[];
  held: string[];
  linkage: string;
  log: string;
  version: string;
  /** `ended` of the last ok run: this one when ok, else carried from the previous file (absent: no ok run is known). */
  lastOk?: string;
  /**
   * `started` of the last run that settled its day for --skip-if-ok-today: ok, with the registry read and every review answered. A hold on what
   * a package is (install script, FLAG) settles it; an outage does not. Carried from the previous file otherwise.
   */
  settled?: string;
  /** Per package days behind (freshness.ts; unchecked: not counted this run; unread: a failed read alone could have found it) and the days since the last ok run (null: none is known), so a fleet reader can alarm without parsing text. */
  freshness?: { behind: { name: string; days: number; unchecked?: true; unread?: true }[]; daysSinceRun: number | null };
  /** Compose updates that ran a post-update check (compose-local.ts): both image ids, the check's result and the rollback's. Absent: none ran. */
  compose?: ComposeCheck[];
}

const p2 = (n: number) => String(n).padStart(2, "0");

/** ISO 8601 in the host's own zone ("2026-11-24T09:10:00-08:00"), never UTC. */
export function isoZone(d: Date): string {
  const off = -d.getTimezoneOffset();
  const a = Math.abs(off);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}${off < 0 ? "-" : "+"}${p2(Math.floor(a / 60))}:${p2(a % 60)}`;
}

export const lastRunPath = (stateDir: string) => `${stateDir}/last-run.json`;

/** A time that starts with a real day (YYYY-MM-DD...), and is a short text. */
const dated = (v: unknown): v is string => typeof v === "string" && v.length <= 64 && isDay(v.slice(0, 10));
/** The last ok run's end time a last-run.json document records: its lastOk, else its own `ended` when it was ok (a file written before lastOk existed); a value that does not start with a real day is not one. */
export function lastOkOf(doc: unknown): string | undefined {
  const d = doc as { lastOk?: unknown; ok?: unknown; ended?: unknown } | null;
  if (!d || typeof d !== "object") return undefined;
  if (dated(d.lastOk)) return d.lastOk;
  return d.ok === true && dated(d.ended) ? d.ended : undefined;
}

const readDoc = async (fs: ApplyFs, path: string): Promise<unknown> => {
  try {
    return JSON.parse((await fs.readFile(path)) ?? "null");
  } catch {
    return null;
  }
};
const settledOf = (doc: unknown): string | undefined => {
  const v = (doc as { settled?: unknown } | null)?.settled;
  return dated(v) ? v : undefined;
};

/**
 * True when a run that started today (local day) settled it (LastRun.settled) and no OS update is pending: a second start would only do the same
 * again, and a pending marker's follow-up is owed to the next run. A missing or unreadable file is false.
 */
export async function okToday(fs: ApplyFs, stateDir: string, now: Date): Promise<boolean> {
  try {
    // readState, where there is one, throws on a marker that is there and cannot be read (readFile answers undefined).
    const marker = `${stateDir}/${PENDING_FILE}`;
    if ((await (fs.readState ? fs.readState(marker) : fs.readFile(marker))) != null) return false;
  } catch {
    return false;
  }
  const today = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`;
  return settledOf(await readDoc(fs, lastRunPath(stateDir)))?.slice(0, 10) === today;
}

/** Rewrites the file for a run that failed after it was written (the OS-update step): not ok, and nothing this run would have set is kept. */
export type AmendLastRun = (rc: number, failed: string[]) => Promise<void>;

export async function writeLastRun(o: { fs: ApplyFs; stateDir: string; dryRun: boolean; log: string[]; run: Omit<LastRun, "version" | "ok" | "stopped" | "lastOk" | "settled"> & { stopped: boolean; outage: boolean } }): Promise<AmendLastRun | undefined> {
  if (o.dryRun) return undefined;
  const path = lastRunPath(o.stateDir);
  const { stopped, outage, ...rest } = o.run;
  const prev = await readDoc(o.fs, path);
  const prevOk = lastOkOf(prev);
  const prevSettled = settledOf(prev);
  const write = async (rc: number, failed: string[], lastOk: string | undefined, settled: string | undefined) => {
    try {
      const doc: LastRun = { ...rest, rc, failed, ...(stopped ? { stopped: true as const } : {}), ok: rc === 0 && !stopped, ...(lastOk ? { lastOk } : {}), ...(settled ? { settled } : {}), version: pkg.version };
      await o.fs.writeFile(path, JSON.stringify(doc, null, 2) + "\n");
    } catch (e) {
      o.log.push(`  WARNING: could not write the last-run file ${path} (${e instanceof Error ? e.message : String(e)})`);
    }
  };
  const ok = rest.rc === 0 && !stopped;
  await write(rest.rc, rest.failed, ok ? rest.ended : prevOk, ok && !outage ? rest.started : prevSettled);
  return (rc, failed) => write(rc, failed, prevOk, prevSettled);
}
