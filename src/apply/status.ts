// OUP-914: the status file, version 1: what the last real run knows about this computer, as JSON any local account can read
// (`oupdate status --json` prints it). Written by each real run, at its start and its end, into a folder an install step makes; this code
// never makes the folder (the --schedule install script does, host/schedule.ts). A folder that is missing, a symlink, another user's or writable by others gets no file: one log
// line, never a change of the run's rc. Names, versions and hold reasons only.

import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../../package.json";
import { clean, oneLine, type Behind } from "./freshness.ts";
import { isoZone } from "./last-run.ts";
import type { ApplyConfig } from "./config.ts";
import { failureText, plainLine, type FailNote } from "./fail-text.ts";
import type { Disk } from "./status-machine.ts";
import { last, type BrewState } from "./run-ctx.ts";
import { noModels, type ModelsStatus } from "./status-models.ts";

export const STATUS_FILE = "status.json";
/** The folder of the status file; undefined where version 1 has none (Linux comes later). */
export const STATUS_DIR = "/Library/Application Support/oupdate";
export const statusDirFor = (platform: string): string | undefined => (platform === "darwin" ? STATUS_DIR : undefined);
/** The largest file written; lists are cut until it fits. */
export const STATUS_MAX_BYTES = 256 * 1024;

export interface HeldItem {
  kind: string;
  name: string;
  /** The hold's reason, where the run has it as data, and what made the hold. */
  why?: string;
  code?: string;
  findings?: string;
  canAllow?: boolean;
}

/** A lane's held names, and the reason of each where it recorded one. */
export interface LaneHolds {
  held: string[];
  why?: Map<string, string>;
  findings?: Map<string, string>;
  canAllow?: Map<string, boolean>;
}

/** Whether the run can take an update of this package back: "yes" only where it has a way back for that kind. */
export function wayBackOf(cfg: Pick<ApplyConfig, "releaseChecks" | "postUpgradeCheck" | "appBundles">): (kind: string, name: string) => "yes" | "no" {
  return (kind, name) => {
    // A release binary is installed beside the old version; the plugin and Pi lanes keep the old tree.
    const yes =
      kind === "bin" || kind === "plugin" || kind === "pi-package" ||
      (kind === "formula" && !!cfg.releaseChecks?.some((c) => last(c.formula) === name)) ||
      (kind === "cask" && !!cfg.postUpgradeCheck && Object.hasOwn(cfg.postUpgradeCheck, name)) ||
      (kind === "app" && cfg.appBundles.some((a) => a.name === name && a.release !== undefined));
    return yes ? "yes" : "no";
  };
}

/**
 * Every package the run held, once per kind and name. A reason comes from b.plan.holds (pins, release checks and the
 * like, first), else from b.reasons or the lane that held it; a package only waiting (its app runs) has none.
 */
export function heldItems(
  b: Pick<BrewState, "plan" | "selfBun" | "rcHeldNames" | "unreadable" | "casksRunning" | "casksIdleWait" | "casksBack" | "casksMarked" | "casksUnfinished" | "appHeld" | "reasons" | "findings" | "canAllow" | "typeBHeld">,
  lanes: { npm?: LaneHolds; bun?: LaneHolds; plugins?: LaneHolds; pi?: LaneHolds; releaseBinaries: string[] },
): HeldItem[] {
  const keyed = (key: string, why?: string): HeldItem => {
    const i = key.indexOf(":");
    return { kind: key.slice(0, i), name: last(key.slice(i + 1)), ...(why === undefined ? {} : { why }) };
  };
  const of = (kind: string, names: string[]): HeldItem[] => names.map((name) => ({ kind, name }));
  const lane = (kind: string, l: LaneHolds | undefined): HeldItem[] =>
    (l?.held ?? []).map((name) => {
      const why = l!.why?.get(name);
      const findings = l!.findings?.get(name);
      const canAllow = l!.canAllow?.get(name);
      return { kind, name, ...(why === undefined ? {} : { why, code: "review" }), ...(findings === undefined ? {} : { findings }), ...(canAllow === undefined ? {} : { canAllow }) };
    });
  const all = [
    ...[...b.plan.holds].map(([key, why]) => keyed(key, why)),
    ...[...b.plan.typeAHeld].map((key) => keyed(key)),
    ...b.typeBHeld.map((h) => ({ kind: "formula", name: last(h.name), why: h.why, code: "review", ...(h.findings === undefined ? {} : { findings: h.findings }) })),
    ...of("formula", [...b.selfBun, ...b.rcHeldNames, ...b.unreadable].map(last)),
    ...of("cask", [...b.casksRunning, ...b.casksIdleWait, ...b.casksBack, ...b.casksMarked, ...b.casksUnfinished].map(last)),
    ...b.appHeld.map((name) => ({ kind: lanes.releaseBinaries.includes(name) ? "bin" : "app", name })),
    ...lane("npm", lanes.npm),
    ...lane("bun", lanes.bun),
    ...lane("plugin", lanes.plugins),
    ...lane("pi-package", lanes.pi),
  ];
  const seen = new Map<string, HeldItem>();
  for (const h of all) if (!seen.has(`${h.kind}:${h.name}`)) seen.set(`${h.kind}:${h.name}`, h);
  return [...seen].map(([key, h]) => {
    const r = h.why === undefined ? b.reasons.get(key) : undefined;
    const findings = b.findings.get(key);
    const canAllow = b.canAllow.get(key);
    return { ...h, ...(r ? { why: r.text, code: r.code } : {}), ...(findings === undefined ? {} : { findings }), ...(canAllow === undefined ? {} : { canAllow }) };
  });
}

export interface StatusInput {
  computer: string;
  generatedAt: string;
  now: "running" | "idle";
  run: { started: string; ended: string; rc: number; stopped: boolean; settled: boolean; upgraded: string[]; failed: string[] };
  held: HeldItem[];
  /** Every package behind, held ones included; undefined: the run has no reading (stopped, or the freshness record could not be read). */
  behind: Behind[] | undefined;
  /** The model listing (status-models.ts); undefined: none. */
  models?: ModelsStatus;
  disk?: Disk | null;
  nextRun?: string | null;
  /** What the run saw of a failure, by its failed name; only a recognized cause is written. */
  failText?: Map<string, FailNote>;
  wayBack?: ReturnType<typeof wayBackOf>;
}

export function buildStatus(i: StatusInput) {
  const fresh = new Map((i.behind ?? []).map((x) => [`${x.kind}:${x.name}`, x]));
  const version = (v: string | undefined) => (v === undefined || v === "?" ? null : clean(v));
  const ids = new Set<string>();
  const held = i.held.map((h) => {
    const key = `${h.kind}:${clean(h.name)}`;
    ids.add(key);
    const f = fresh.get(key);
    return {
      id: key,
      kind: h.kind,
      name: clean(h.name),
      from: version(f?.from),
      to: version(f?.to),
      reason: h.why === undefined ? null : { code: h.code ?? (h.why.startsWith("pinned: ") ? "pinned" : "held"), text: plainLine(h.why) },
      findings: h.findings === undefined ? null : plainLine(h.findings),
      undo: i.wayBack?.(h.kind, h.name) ?? null,
      // No waiver or verdict action reaches a brew, npm or bun hold, or a release binary's; for the others only the lane that held it knows.
      canAllow: h.canAllow ?? (["formula", "cask", "npm", "bun", "bin"].includes(h.kind) ? false : null),
    };
  });
  const { run } = i;
  const failed = run.failed.map((n) => clean(n));
  return {
    format: "oupdate.status",
    version: 1,
    generatedAt: i.generatedAt,
    computer: clean(i.computer),
    lastRun: {
      started: run.started,
      ended: run.ended,
      rc: run.rc,
      ok: run.rc === 0 && !run.stopped,
      settled: run.settled,
      appVersion: pkg.version,
      upgraded: run.upgraded.map((n) => clean(n)),
      failed,
    },
    held,
    behind: i.behind === undefined ? null : i.behind.filter((x) => !ids.has(`${x.kind}:${x.name}`)).map((x) => ({ name: x.name, days: x.days, checked: !x.unchecked, from: version(x.from), to: version(x.to) })),
    // Version 1's form of a failure is this list; lastRun.failed stays the bare names, as last-run.json has them.
    failed: run.failed.map((name) => ({ name: clean(name), text: failureText(i.failText?.get(name)) })),
    now: i.now,
    disk: i.disk ?? null,
    nextRun: i.nextRun ?? null,
    models: i.models ?? noModels(),
  };
}
type Built = ReturnType<typeof buildStatus>;
/** A run writes the built form; `status --refresh` can also hold no last run, and a held name whose kind no record has. */
export type Status = Omit<Built, "lastRun" | "held"> & {
  lastRun: (Omit<Built["lastRun"], "appVersion"> & { appVersion: string | null }) | null;
  held: (Omit<Built["held"][number], "kind"> & { kind: string | null })[];
};

/** The file's text: at most STATUS_MAX_BYTES. The model entries are cut first, then every other list to one length, until it fits; `left` counts what each one lost. */
export function statusText(s: Status): string {
  let cap = Math.max(s.held.length, s.behind?.length ?? 0, s.failed.length, s.lastRun?.upgraded.length ?? 0);
  let models = s.models.entries.length;
  for (;;) {
    const lost = (list: unknown[] | null) => Math.max(0, (list?.length ?? 0) - cap);
    const doc = {
      ...s,
      lastRun: s.lastRun && { ...s.lastRun, upgraded: s.lastRun.upgraded.slice(0, cap), failed: s.lastRun.failed.slice(0, cap) },
      held: s.held.slice(0, cap),
      behind: s.behind?.slice(0, cap) ?? null,
      failed: s.failed.slice(0, cap),
      models: { ...s.models, entries: s.models.entries.slice(0, models), left: s.models.entries.length - models },
      left: { held: lost(s.held), behind: lost(s.behind), failed: lost(s.failed), upgraded: lost(s.lastRun?.upgraded ?? null) },
    };
    const text = JSON.stringify(doc, null, 2) + "\n";
    if (Buffer.byteLength(text) <= STATUS_MAX_BYTES || (cap === 0 && models === 0)) return text;
    if (models > 0) models = Math.floor(models / 2);
    else cap = Math.floor(cap / 2);
  }
}

/** Writes the file into `dir`, mode 0644, beside and renamed. Returns why it was not written, or undefined when it was. */
export function writeStatusFile(dir: string, text: string, uid: number | undefined = process.getuid?.()): string | undefined {
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink()) return `${dir} is a symlink`;
    if (!st.isDirectory()) return `${dir} is not a folder`;
    if (st.uid !== uid) return `${dir} is not owned by the running user`;
    if (st.mode & 0o022) return `${dir} is writable by group or others`;
    const tmp = join(dir, `.${STATUS_FILE}.new.${process.pid}`);
    // "wx" (O_EXCL) refuses anything already at the name, a link included: nothing is ever written through one.
    const fd = openSync(tmp, "wx", 0o644);
    try {
      try {
        // The umask may have narrowed the mode given to open.
        fchmodSync(fd, 0o644);
        writeFileSync(fd, text);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, join(dir, STATUS_FILE));
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
    return undefined;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? `${dir} is missing` : oneLine(e);
  }
}

/** Builds and writes the file; a failure of either is one log line, never a throw. */
export function writeStatus(dir: string, input: () => StatusInput, log: string[]): void {
  let why: string | undefined;
  try {
    why = writeStatusFile(dir, statusText(buildStatus(input())));
  } catch (e) {
    why = oneLine(e);
  }
  if (why !== undefined) log.push(`  note: status file not written: ${why}`);
}

/** The file's text when it is a status file within the bound; undefined otherwise. A link at the path is not followed, and a FIFO there does not block. */
export function readStatusText(dir: string): string | undefined {
  try {
    const fd = openSync(join(dir, STATUS_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (fstatSync(fd).size > STATUS_MAX_BYTES) return undefined;
      const text = readFileSync(fd, "utf8");
      return (JSON.parse(text) as { format?: unknown }).format === "oupdate.status" ? text : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/**
 * Sets `now`, keeping the rest of the file: "running" as a real run starts, "idle" as it ends however it ends. "idle"
 * only replaces "running". Silent: the run's own write of the whole file says why there is none.
 */
export function markStatus(dir: string, now: "running" | "idle", computer: string): void {
  try {
    const text = readStatusText(dir);
    const prev = text === undefined ? undefined : (JSON.parse(text) as Record<string, unknown>);
    if (now === "idle" && prev?.now !== "running") return;
    const generatedAt = isoZone(new Date());
    const doc = prev ?? { format: "oupdate.status", version: 1, generatedAt, computer: clean(computer), lastRun: null, held: [], behind: null, failed: [], now, disk: null, nextRun: null, models: noModels(), left: { held: 0, behind: 0, failed: 0, upgraded: 0 } };
    writeStatusFile(dir, JSON.stringify({ ...doc, generatedAt, now }, null, 2) + "\n");
  } catch {
    // never a change of the run
  }
}

export const STATUS_USAGE = "usage: oupdate status --json | --refresh --config FILE";

/** `oupdate status --json`: prints the file the last real run wrote. Reads only. */
export async function statusMain(argv: string[], d: { dir: string | undefined; out: (text: string) => void; err: (text: string) => void }): Promise<number> {
  if (argv.length !== 1 || argv[0] !== "--json") {
    d.err(STATUS_USAGE);
    return 2;
  }
  if (d.dir === undefined) {
    d.err("oupdate status: there is no status file on this system yet (macOS only)");
    return 1;
  }
  const text = readStatusText(d.dir);
  if (text === undefined) {
    d.err(`oupdate status: no readable status file at ${join(d.dir, STATUS_FILE)}`);
    return 1;
  }
  d.out(text.trimEnd());
  return 0;
}
