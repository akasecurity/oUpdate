// OUP-914: the status file, version 1: what the last real run knows about this computer, as JSON any local account can read
// (`oupdate status --json` prints it). Written at the end of each real run into a folder an install step makes; this code
// never makes the folder. A folder that is missing, a symlink, another user's or writable by others gets no file: one log
// line, never a change of the run's rc. Names, versions and hold reasons only.

import { closeSync, fchmodSync, fsyncSync, lstatSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../../package.json";
import { clean, oneLine, type Behind } from "./freshness.ts";
import { realFs } from "./fs.ts";
import { last, type BrewState } from "./run-ctx.ts";

export const STATUS_FILE = "status.json";
/** The folder of the status file; undefined where version 1 has none (Linux comes later). */
export const statusDirFor = (platform: string): string | undefined => (platform === "darwin" ? "/Library/Application Support/oupdate" : undefined);
/** The largest file written; lists are cut until it fits. */
export const STATUS_MAX_BYTES = 256 * 1024;

export interface HeldItem {
  kind: string;
  name: string;
  /** The hold's reason, where the run has it as data. */
  why?: string;
}

/**
 * Every package the run held, once per kind and name. b.plan.holds comes first: it is the one source with a reason
 * (pins, release checks and the like). The other lists name what was held without one.
 */
export function heldItems(
  b: Pick<BrewState, "plan" | "selfBun" | "rcHeldNames" | "unreadable" | "casksRunning" | "casksIdleWait" | "casksBack" | "casksMarked" | "casksUnfinished" | "appHeld">,
  lanes: { npm: string[]; bun: string[]; plugins: string[]; pi: string[]; releaseBinaries: string[] },
): HeldItem[] {
  const keyed = (key: string, why?: string): HeldItem => {
    const i = key.indexOf(":");
    return { kind: key.slice(0, i), name: last(key.slice(i + 1)), ...(why === undefined ? {} : { why }) };
  };
  const of = (kind: string, names: string[]): HeldItem[] => names.map((name) => ({ kind, name }));
  const all = [
    ...[...b.plan.holds].map(([key, why]) => keyed(key, why)),
    ...[...b.plan.typeAHeld].map((key) => keyed(key)),
    ...of("formula", [...b.selfBun, ...b.rcHeldNames, ...b.unreadable].map(last)),
    ...of("cask", [...b.casksRunning, ...b.casksIdleWait, ...b.casksBack, ...b.casksMarked, ...b.casksUnfinished].map(last)),
    ...b.appHeld.map((name) => ({ kind: lanes.releaseBinaries.includes(name) ? "bin" : "app", name })),
    ...of("npm", lanes.npm),
    ...of("bun", lanes.bun),
    ...of("plugin", lanes.plugins),
    ...of("pi-package", lanes.pi),
  ];
  const seen = new Map<string, HeldItem>();
  for (const h of all) if (!seen.has(`${h.kind}:${h.name}`)) seen.set(`${h.kind}:${h.name}`, h);
  return [...seen.values()];
}

export interface StatusInput {
  computer: string;
  generatedAt: string;
  run: { started: string; ended: string; rc: number; stopped: boolean; settled: boolean; upgraded: string[]; failed: string[] };
  held: HeldItem[];
  /** Every package behind, held ones included; undefined: the run has no reading (stopped, or the freshness record could not be read). */
  behind: Behind[] | undefined;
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
      reason: h.why === undefined ? null : { code: h.why.startsWith("pinned: ") ? "pinned" : "held", text: clean(h.why) },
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
    failed: failed.map((name) => ({ name, text: null })),
    // The file is written as the run ends.
    now: "idle",
    models: { state: "not-configured", readAt: null, roots: [], claimSources: [], entries: [], left: 0 },
  };
}
export type Status = ReturnType<typeof buildStatus>;

/** The file's text: at most STATUS_MAX_BYTES, every list cut to one length until it fits; `left` counts what each one lost. */
export function statusText(s: Status): string {
  let cap = Math.max(s.held.length, s.behind?.length ?? 0, s.failed.length, s.lastRun.upgraded.length);
  for (;;) {
    const lost = (list: unknown[] | null) => Math.max(0, (list?.length ?? 0) - cap);
    const doc = {
      ...s,
      lastRun: { ...s.lastRun, upgraded: s.lastRun.upgraded.slice(0, cap), failed: s.lastRun.failed.slice(0, cap) },
      held: s.held.slice(0, cap),
      behind: s.behind?.slice(0, cap) ?? null,
      failed: s.failed.slice(0, cap),
      left: { held: lost(s.held), behind: lost(s.behind), failed: lost(s.failed), upgraded: lost(s.lastRun.upgraded) },
    };
    const text = JSON.stringify(doc, null, 2) + "\n";
    if (Buffer.byteLength(text) <= STATUS_MAX_BYTES || cap === 0) return text;
    cap = Math.floor(cap / 2);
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

export const STATUS_USAGE = "usage: oupdate status --json";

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
  const path = join(d.dir, STATUS_FILE);
  // One byte over the bound, so a larger file shows as one. A link at the path is not followed.
  const text = await realFs.readHead!(path, STATUS_MAX_BYTES + 1, { noFollow: true });
  try {
    if (Buffer.byteLength(text ?? "") > STATUS_MAX_BYTES) throw new Error("too large");
    if ((JSON.parse(text ?? "") as { format?: unknown }).format !== "oupdate.status") throw new Error("not a status file");
  } catch {
    d.err(`oupdate status: no readable status file at ${path}`);
    return 1;
  }
  d.out(text!.trimEnd());
  return 0;
}
