// OUP-914: `oupdate status --refresh --config FILE`: writes the status file from what earlier runs recorded on this computer
// (last-run.json, freshness.json, the previous status file of the same run) and a live read of the model folders, the disk
// and the next scheduled start, then prints it. Its one write is the status file. The only commands it runs are
// `launchctl print` reads: is the scheduled job running, and when does it start next. What no record holds is null.

import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { probeJob } from "../host/schedule.ts";
import { parseApplyConfig, type ApplyConfig } from "./config.ts";
import type { Exec } from "./exec.ts";
import { behindList, clean, FRESH_KINDS, freshnessPath, isDay, MAX_ENTRIES, oneLine, readEntry, type Behind, type FreshKind } from "./freshness.ts";
import type { ApplyFs } from "./fs.ts";
import { isoZone, lastRunPath, okToday, type LastRun } from "./last-run.ts";
import { realHeldLock } from "./owner-waiter.ts";
import { brewMarkerPath } from "./run-ctx.ts";
import { runRecordPath, type RunRecordEntry } from "./run-record.ts";
import { DEFAULT_SCHEDULE_LABEL } from "./schedule-setting.ts";
import { diskOf, nextRun } from "./status-machine.ts";
import { modelsStatus } from "./status-models.ts";
import { buildStatus, readStatusText, STATUS_MAX_BYTES, STATUS_USAGE, statusText, writeStatusFile, type Status } from "./status.ts";

export interface RefreshDeps {
  dir: string | undefined;
  out: (text: string) => void;
  err: (text: string) => void;
  fs: ApplyFs;
  exec: Exec;
  now?: Date;
  /** Whether a lock is held (owner-waiter.ts); reads only. */
  held?: (path: string) => Promise<boolean>;
}

/** Why nothing is written; the message is the whole of what is said. */
class Refused extends Error {}

const texts = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** last-run.json: undefined when there is none; a file that is there and is not one is refused, never read as "no run". */
function lastRunOf(text: string | undefined, path: string): LastRun | undefined {
  if (text === undefined) return undefined;
  let d: Partial<LastRun> | null = null;
  try {
    d = JSON.parse(text) as Partial<LastRun> | null;
  } catch {
    // refused below
  }
  if (!d || typeof d.started !== "string" || typeof d.ended !== "string" || typeof d.rc !== "number" || !texts(d.failed) || !texts(d.upgraded) || !texts(d.held)) {
    throw new Refused(`the last-run record ${path} is not readable as one`);
  }
  return d as LastRun;
}

/** What the freshness record says is behind, counted to today; undefined when there is no record or it cannot be read. */
async function behindOf(fs: ApplyFs, stateDir: string, today: string, last: LastRun | undefined): Promise<Behind[] | undefined> {
  try {
    const text = await fs.readState!(freshnessPath(stateDir));
    if (text === undefined) return undefined;
    const doc = JSON.parse(text) as { entries: unknown[]; checked?: Partial<Record<FreshKind, unknown>> };
    const entries = doc.entries.slice(0, MAX_ENTRIES).flatMap((e) => readEntry(e, today) ?? []);
    // A kind counts as checked when the latest merge into the record asked for it.
    const days = FRESH_KINDS.flatMap((k) => {
      const d = doc.checked?.[k];
      return typeof d === "string" && isDay(d) && d <= today ? [{ k, d }] : [];
    });
    const newest = days.map((x) => x.d).sort().at(-1);
    // A name the last run marked as not checked stays so.
    const marked = new Set((last?.freshness?.behind ?? []).filter((b) => b.unchecked || b.unread).map((b) => b.name));
    const queried = new Set(days.filter((x) => x.d === newest).map((x) => x.k));
    return behindList(entries, today, queried).map((b) => (marked.has(b.name) ? { ...b, unchecked: true as const } : b));
  } catch {
    return undefined;
  }
}

const KIND_OF: Record<RunRecordEntry["manager"], FreshKind> = { "brew-formula": "formula", "brew-cask": "cask", npm: "npm", bun: "bun", "claude-plugin": "plugin", "pi-package": "pi-package" };

/** The kinds the run's own record (run-record.ts) has for each name; empty when there is no record to read. */
async function movedKinds(fs: ApplyFs, stateDir: string, last: LastRun): Promise<Map<string, Set<FreshKind>>> {
  const kinds = new Map<string, Set<FreshKind>>();
  try {
    const text = await fs.readState!(runRecordPath(stateDir, new Date(last.started), last.pid));
    for (const e of text === undefined ? [] : (JSON.parse(text) as { entries: RunRecordEntry[] }).entries) {
      const name = clean(e.name);
      kinds.set(name, (kinds.get(name) ?? new Set()).add(KIND_OF[e.manager]));
    }
  } catch {
    // no kind known: the name alone counts
  }
  return kinds;
}

/** The previous status file, only when it is of the same run. `left` counts what that file's own write had already lost to the size bound. */
function sameRun(text: string | undefined, started: string | undefined): (Status & { left?: { held?: unknown } }) | undefined {
  if (text === undefined || started === undefined) return undefined;
  const doc = JSON.parse(text) as Status & { left?: { held?: unknown } };
  return doc.lastRun?.started === started && Array.isArray(doc.held) && Array.isArray(doc.failed) ? doc : undefined;
}

async function buildRefresh(cfg: ApplyConfig, d: Pick<RefreshDeps, "fs" | "exec" | "now">, previous: string | undefined, lastText: string | undefined): Promise<{ status: Status; lostHeld: number }> {
  const now = d.now ?? new Date();
  const today = isoZone(now).slice(0, 10);
  const last = lastRunOf(lastText, lastRunPath(cfg.stateDir));
  const before = sameRun(previous, last?.started);
  // A run that recorded no reading of what is behind (a stopped one) keeps it unknown: the freshness record is then older than the run.
  const noReading = !!last && (!last.freshness || before?.behind === null);
  const upgraded = new Set((last?.upgraded ?? []).map(clean));
  const moved = last ? await movedKinds(d.fs, cfg.stateDir, last) : undefined;
  // last-run.json has upgraded names only: where the run record has the kind, another package of that name stays.
  const behind = noReading ? undefined : (await behindOf(d.fs, cfg.stateDir, today, last))?.filter((b) => !(upgraded.has(b.name) && (moved?.get(b.name)?.has(b.kind) ?? true)));
  // last-run.json has names only: the kind is the previous file's for this run, else the freshness record's when it has exactly one.
  const named = (last?.held ?? []).flatMap((raw): { name: string; kind: string | null; known: Status["held"][number] | undefined }[] => {
    const name = clean(raw);
    const known = before?.held.filter((h) => h.name === name) ?? [];
    if (known.length) return known.map((h) => ({ name, kind: h.kind, known: h }));
    const kinds = (behind ?? []).filter((b) => b.name === name).map((b) => b.kind);
    return [{ name, kind: kinds.length === 1 ? kinds[0]! : null, known: undefined }];
  });
  // A run's own file also lists holds that last-run.json does not name (third-party taps, the tailscale sweep): they stay.
  const names = new Set(named.map((h) => h.name));
  const held = [...named, ...(before?.held ?? []).filter((h) => !names.has(h.name)).map((h) => ({ name: h.name, kind: h.kind, known: h }))];
  const built = buildStatus({
    computer: cfg.host,
    generatedAt: isoZone(now),
    now: "idle",
    run: { started: last?.started ?? "", ended: last?.ended ?? "", rc: last?.rc ?? 0, stopped: !!last?.stopped, settled: !!last && last.settled === last.started, upgraded: last?.upgraded ?? [], failed: last?.failed ?? [] },
    held: held.map((h) => ({ kind: h.kind ?? "", name: h.name })),
    behind,
    models: await modelsStatus(cfg.models, { home: d.fs.home }),
    disk: await diskOf(cfg.models?.dirs ?? [], d.fs.home),
    nextRun: await nextRun({ label: cfg.schedule?.label, fs: d.fs, exec: d.exec, now, settled: await okToday(d.fs, cfg.stateDir, now) }),
  });
  // A file cut to the size bound left holds it never named, and only its own list carries over: those holds stay lost,
  // but stay counted. A cut hold that last-run.json names is no loss: this refresh shows it by name, so it comes off the
  // count, and only what no record can name anymore stays counted (adding the whole number double-counts a named hold and
  // grows on every refit).
  const carried = before?.left?.held;
  const cut = typeof carried === "number" && Number.isInteger(carried) && carried > 0 ? carried : 0;
  const prevNames = new Set((before?.held ?? []).map((h) => h.name));
  const recovered = [...new Set((last?.held ?? []).map(clean))].filter((n) => !prevNames.has(n)).length;
  return {
    status: {
      ...built,
      lastRun: last ? { ...built.lastRun, ok: last.ok === true, appVersion: last.version ?? null } : null,
      held: built.held.map((h, i) => {
        const { kind, known } = held[i]!;
        const own = kind === null ? { ...h, id: h.name, kind, canAllow: null } : h;
        // A known hold is the run's own: the versions it judged go with the reason, not the versions a later dry run wrote.
        return known ? { ...own, from: known.from ?? own.from, to: known.to ?? own.to, reason: known.reason, findings: known.findings, undo: known.undo, canAllow: known.canAllow } : own;
      }),
      failed: built.failed.map((f) => ({ ...f, text: before?.failed.find((p) => p.name === f.name)?.text ?? null })),
    },
    lostHeld: Math.max(0, cut - recovered),
  };
}

/**
 * The holds that this run's own earlier file had already cut to fit the size bound stay counted in `left.held`: no record
 * names them anymore, so their count is all that is left of them. The count keeps the writer's own bound: when its digits
 * would take the file past it, the listing loses its last hold to pay for them, and that hold joins the counted losses.
 * With no hold left to pay, a model entry does and its own `left` counts it (the writer cuts models first); only when
 * nothing is left to cut does the count stay uncarried — the file must stay within the bound (OUP-924 5).
 * Exported for the tests that build a text one step off the bound; the run reaches it only through refreshMain.
 */
export function countLostHolds(status: Status, lostHeld: number): string {
  for (;;) {
    const text = statusText(status);
    if (lostHeld <= 0) return text;
    const doc = JSON.parse(text) as { left: { held: number }; models: { entries: unknown[]; left: number } };
    doc.left.held += lostHeld;
    let bumped = JSON.stringify(doc, null, 2) + "\n";
    for (;;) {
      if (Buffer.byteLength(bumped) <= STATUS_MAX_BYTES) return bumped;
      if (status.held.length > 0) break;
      if (doc.models.entries.length === 0) return text;
      doc.models.entries.pop();
      doc.models.left += 1;
      bumped = JSON.stringify(doc, null, 2) + "\n";
    }
    status = { ...status, held: status.held.slice(0, -1) };
    lostHeld += 1;
  }
}

/**
 * Refuses while the scheduled job runs or a run holds the brew marker. No other lock of a run is probed: a probe holds the
 * lock for an instant, and a run takes those once, so it would skip work.
 */
async function noRun(cfg: ApplyConfig, d: RefreshDeps): Promise<void> {
  const label = cfg.schedule?.label ?? DEFAULT_SCHEDULE_LABEL;
  const job = await probeJob(d.exec, label);
  if (job.running) throw new Refused(`a run is under way (${label} is running); try again when it has finished`);
  if (job.kind === "unreadable") throw new Refused(`cannot tell whether a run is under way (launchctl print system/${label}: ${job.note})`);
  let marker: boolean;
  try {
    marker = await (d.held ?? realHeldLock)(brewMarkerPath(cfg.stateDir));
  } catch (e) {
    throw new Refused(`cannot tell whether a run is under way (${oneLine(e)})`);
  }
  if (marker) throw new Refused("a run is under way; try again when it has finished");
}

export async function refreshMain(argv: string[], d: RefreshDeps): Promise<number> {
  const at = argv.indexOf("--config");
  const config = argv[at + 1];
  if (argv.length !== 3 || !argv.includes("--refresh") || at < 0 || config === undefined || config.startsWith("--")) {
    d.err(STATUS_USAGE);
    return 2;
  }
  if (d.dir === undefined) {
    d.err("oupdate status: there is no status file on this system yet (macOS only)");
    return 1;
  }
  const dir = d.dir;
  let cfg: ApplyConfig;
  try {
    cfg = parseApplyConfig(readFileSync(config, "utf8"), hostname().split(".")[0]!);
  } catch (e) {
    d.err(`oupdate status: cannot use config ${config}: ${oneLine(e)}`);
    return 2;
  }
  try {
    const records = async () => ({ status: readStatusText(dir), last: await d.fs.readState!(lastRunPath(cfg.stateDir)) });
    await noRun(cfg, d);
    const read = await records();
    if (read.status !== undefined && (JSON.parse(read.status) as { now?: unknown }).now === "running") {
      throw new Refused("the status file says a run is under way (if that run was killed, the next run clears this)");
    }
    const built = await buildRefresh(cfg, d, read.status, read.last);
    const text = countLostHolds(built.status, built.lostHeld);
    // The listing can take a while: a run that started, or finished, meanwhile keeps its own file.
    await noRun(cfg, d);
    // Read last, after the last command: nothing but the write follows.
    const again = await records();
    if (again.status !== read.status || again.last !== read.last) throw new Refused("a run wrote its records meanwhile; run this again");
    const why = writeStatusFile(dir, text);
    if (why !== undefined) throw new Refused(why);
    d.out(text.trimEnd());
    return 0;
  } catch (e) {
    d.err(`oupdate status: not written: ${e instanceof Refused ? e.message : oneLine(e)}`);
    return 1;
  }
}
