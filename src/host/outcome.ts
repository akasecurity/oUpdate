// `oupdate host --outcome-count [--previous FILE]`: this host's weekly outcome numbers, read-only, for the weekly sweep line.
// It reads <stateDir>/last-run.json, freshness.json and runs/ and the git head of this tree; it writes nothing, calls no model and
// uses no network. A source it cannot read says so (`key=unreadable` and a note line): never a made-up number.
// With --previous FILE (the output of last week's run) it adds one fixed sentence per number that moved the wrong way.

import { basename } from "node:path";
import { daysBetween, freshnessPath } from "../apply/freshness.ts";
import type { ApplyFs } from "../apply/fs.ts";
import { lastRunPath, isoZone } from "../apply/last-run.ts";
import type { Exec } from "../apply/exec.ts";

/** An entry first seen more than this many days ago is stuck behind. */
export const STUCK_DAYS = 3;
/** Run records of the last this many days (runs/<UTC date>-<time>-<pid>.json) are counted. */
export const RUN_DAYS = 7;
const UNREAD = "unreadable";
const KEYS = ["ok", "rc", "failed", "held", "ended", "version", "runs7d", "stuck3d", "app"] as const;
type Key = (typeof KEYS)[number];

/** What a wrong-way move of a number says: one fixed sentence per kind. */
const SAYS: Partial<Record<Key, string>> = {
  ok: "the last run did not end ok: read last-run.json and the log it names",
  failed: "read the failed entries in last-run.json and the run log it names",
  held: "read the held entries in last-run.json: each waits for a review or a release",
  stuck3d: `read freshness.json for the entries first seen more than ${STUCK_DAYS} days ago`,
};

export type Read = { text: string } | { why: string };
/** What a failed read says: the errno code and the file's base name only (a message can carry a home path and a user name). */
const failed = (e: unknown, path: string) => {
  const code = (e as { code?: unknown } | null)?.code;
  return `${typeof code === "string" && /^E[A-Z0-9]{1,15}$/.test(code) ? code : "error"} on ${basename(path)}`;
};
async function read(fs: ApplyFs, path: string): Promise<Read> {
  try {
    const text = await (fs.readState ?? fs.readFile)(path);
    return text === undefined ? { why: "missing" } : { text };
  } catch (e) {
    return { why: failed(e, path) };
  }
}
const json = (r: Read): { value: unknown } | { why: string } => {
  if ("why" in r) return r;
  try {
    return { value: JSON.parse(r.text) as unknown };
  } catch {
    return { why: "not JSON" };
  }
};
/** A real calendar day (2026-02-30 is not one). */
const realDay = (y: string, m: string, d: string) => {
  const t = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  return t.getUTCFullYear() === Number(y) && t.getUTCMonth() === Number(m) - 1 && t.getUTCDate() === Number(d);
};
const isDay = (v: unknown): v is string => {
  const m = typeof v === "string" && v.length <= 64 ? /^(\d{4})-(\d\d)-(\d\d)(?:$|[T ])/.exec(v) : null;
  return !!m && realDay(m[1]!, m[2]!, m[3]!);
};
/** A count read from the previous file: plain digits only (Number() would trim, accept 0x and Infinity, and read "" as 0). */
const COUNT = /^\d{1,9}$/;
/** A host name the sweep's line parser can split on. */
export const HOST_OK = /^[\w.-]{1,64}$/;

export interface OutcomeIn {
  fs: ApplyFs;
  exec: Exec;
  stateDir: string;
  host: string;
  /** Now, for the day counts. */
  now: Date;
  /** The text of last week's output; undefined: no comparison. A `why` says it could not be read. */
  previous?: Read;
  /** This tree's root, for the git head. */
  appRoot: string;
}

export async function outcomeLines(a: OutcomeIn): Promise<string[]> {
  const today = isoZone(a.now).slice(0, 10);
  const v = Object.fromEntries(KEYS.map((k) => [k, UNREAD])) as Record<Key, string>;
  const notes: string[] = [];
  const note = (src: string, why: string) => notes.push(`outcome-note: ${a.host} ${src} ${why}`);

  const lr = json(await read(a.fs, lastRunPath(a.stateDir)));
  if ("why" in lr) note("last-run.json", lr.why);
  else {
    const d = lr.value as Record<string, unknown> | null;
    if (!d || typeof d !== "object") note("last-run.json", "malformed");
    else {
      if (typeof d.ok === "boolean") v.ok = String(d.ok);
      if (typeof d.rc === "number" && Number.isInteger(d.rc)) v.rc = String(d.rc);
      if (Array.isArray(d.failed)) v.failed = String(d.failed.length);
      if (Array.isArray(d.held)) v.held = String(d.held.length);
      if (isDay(d.ended)) v.ended = d.ended.slice(0, 10);
      if (typeof d.version === "string" && /^[\w.+-]{1,32}$/.test(d.version)) v.version = d.version;
      for (const k of ["ok", "rc", "failed", "held", "ended", "version"] as const) if (v[k] === UNREAD) note("last-run.json", `has no usable ${k}`);
    }
  }

  const fr = json(await read(a.fs, freshnessPath(a.stateDir)));
  if ("why" in fr) note("freshness.json", fr.why);
  else {
    const e = (fr.value as { entries?: unknown } | null)?.entries;
    if (!Array.isArray(e)) note("freshness.json", "malformed");
    else v.stuck3d = String(e.filter((x) => isDay((x as { first?: unknown } | null)?.first) && daysBetween((x as { first: string }).first, today) > STUCK_DAYS).length);
  }

  const runsDir = `${a.stateDir}/runs`;
  try {
    // A missing runs/ is not a count of 0 (listState answers [] for it): only an existing directory counts.
    if (!(await a.fs.isDir(runsDir))) note("runs/", "missing");
    else {
      const names = await (a.fs.listState ?? a.fs.listDir)(runsDir);
      // The file names carry the UTC day: compared with the UTC day of now, a future or impossible date is not a run of the last week.
      const utc = a.now.toISOString().slice(0, 10);
      const recent = (n: string) => {
        const m = /^(\d{4})(\d\d)(\d\d)-.*\.json$/.exec(n);
        if (!m || !realDay(m[1]!, m[2]!, m[3]!)) return false;
        const day = `${m[1]}-${m[2]}-${m[3]}`;
        return day <= utc && daysBetween(day, utc) < RUN_DAYS;
      };
      v.runs7d = String(names.filter(recent).length);
    }
  } catch (e) {
    note("runs/", failed(e, runsDir));
  }

  try {
    const r = await a.exec(["git", "-C", a.appRoot, "rev-parse", "--short=7", "HEAD"], { timeoutMs: 10_000 });
    if (r.rc === 0 && /^[0-9a-f]{7,40}$/.test(r.out.trim())) v.app = r.out.trim();
    else note("app", `git head unreadable (rc ${r.rc})`);
  } catch {
    note("app", "git head unreadable");
  }

  const line = `outcome: ${a.host} ${KEYS.map((k) => `${k}=${v[k]}`).join(" ")}`;
  return [line, ...notes, ...suggestions(a.host, v, a.previous)];
}

/** One sentence per number that moved the wrong way since last week. A value of either side that is not plain (digits, true or false) is never compared or printed. */
function suggestions(host: string, now: Record<Key, string>, previous: Read | undefined): string[] {
  if (previous === undefined) return [];
  if ("why" in previous) return [`outcome-note: ${host} previous file ${previous.why}`];
  const mine = previous.text.split(/\r?\n/).map((l) => /^outcome: (\S+) (.*)$/.exec(l)).find((m) => m && m[1] === host);
  if (!mine) return [`outcome-note: ${host} no outcome line for this host in the previous file`];
  const was: Record<string, string> = {};
  for (const t of mine[2]!.split(" ")) {
    const i = t.indexOf("=");
    if (i > 0) was[t.slice(0, i)] = t.slice(i + 1);
  }
  const out: string[] = [];
  const bad: string[] = [];
  for (const k of ["ok", "failed", "held", "stuck3d"] as const) {
    const a = was[k];
    const b = now[k];
    const plain = (x: string | undefined) => (k === "ok" ? x === "true" || x === "false" : x !== undefined && COUNT.test(x));
    if (a === undefined || b === UNREAD) continue;
    if (!plain(a)) {
      bad.push(k);
      continue;
    }
    const worse = k === "ok" ? a === "true" && b === "false" : Number(b) > Number(a);
    if (worse) out.push(`suggestion: ${host} ${k} went ${a} -> ${b}: ${SAYS[k]}`);
  }
  if (bad.length) out.push(`outcome-note: ${host} previous file has no usable ${bad.join(", ")}: not compared`);
  return out;
}
