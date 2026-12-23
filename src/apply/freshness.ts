// The freshness record: how long each outdated package has been behind. A per-host state file
// <stateDir>/freshness.json holds, per (kind, name), the day it was first seen as outdated and the versions last seen.
// Every run that asks the package managers (a real run and --dry-run; `host --report-only` asks none) merges what it
// saw into the file; a package that is current again is pruned. A newer available version keeps the first-seen day, so a
// held package whose upstream keeps releasing still alarms. An entry of a kind this run did not check (its query failed
// or did not run, or a read only some entries came from failed) is kept with its day, shown as not checked, and left out of the loud line; once its kind has gone
// unchecked for more than UNCHECKED_DAYS (the record keeps the last day each kind was checked), it is pruned.
// It is evidence for the summary, the digest and last-run.json, never a gate: an unreadable or unwritable file is a
// warning line and the run goes on. Names and versions only.

import type { ApplyFs } from "./fs.ts";

export type FreshKind = "formula" | "cask" | "npm" | "bun" | "plugin" | "pi-package" | "installer";

export interface FreshSeen {
  kind: FreshKind;
  name: string;
  from: string;
  to: string;
}
export interface FreshEntry extends FreshSeen {
  /** The local day (YYYY-MM-DD) this package was first seen behind. */
  first: string;
}
export interface FreshnessConfig {
  /** More than this many days behind is a loud line. */
  maxDaysBehind: number;
  /** A last successful run older than this many days is a loud line. */
  maxDaysSinceRun: number;
}
export const DEFAULT_FRESHNESS: FreshnessConfig = { maxDaysBehind: 3, maxDaysSinceRun: 2 };

export const freshnessPath = (stateDir: string) => `${stateDir}/freshness.json`;

/** What a run saw: the outdated entries, and which kinds of query it completed (a failed query prunes nothing). */
export interface FreshCollector {
  seen: FreshSeen[];
  queried: Set<FreshKind>;
  /** A completed query of these kinds that found `found` (possibly none). */
  note(kinds: FreshKind[], found: FreshSeen[]): void;
  /** Earlier entries a failed read alone could have found: kept as they were, though their kind was queried. */
  kept: ((e: FreshEntry) => boolean)[];
}
export function makeFreshCollector(): FreshCollector {
  const c: FreshCollector = { seen: [], queried: new Set(), kept: [], note: (kinds, found) => (kinds.forEach((k) => c.queried.add(k)), c.seen.push(...found)) };
  return c;
}

const DAY = /^(\d{4})-(\d\d)-(\d\d)/;
/** Whole calendar days from `a` to `b` (both YYYY-MM-DD or an ISO time starting with one); never negative. DST-proof: it counts dates, not hours. */
export function daysBetween(a: string, b: string): number {
  const m = a.match(DAY);
  const n = b.match(DAY);
  if (!m || !n) return 0;
  const ms = (x: RegExpMatchArray) => Date.UTC(Number(x[1]), Number(x[2]) - 1, Number(x[3]));
  return Math.max(0, Math.round((ms(n) - ms(m)) / 86_400_000));
}

/** One package: kind and name, never the version (a new release must not restart the count). */
const same = (a: { kind: FreshKind; name: string }, b: { kind: FreshKind; name: string }) => a.kind === b.kind && a.name === b.name;

/** The new file's entries: seen ones keep their first-seen day and take the versions seen now, new ones get `today`, an entry of a kind this run queried but did not see is pruned, and one of a kind it did not query, or one a failed read alone could have found (`kept`), is kept as it was. */
export function mergeFreshness(prev: FreshEntry[], c: Pick<FreshCollector, "seen" | "queried"> & { kept?: FreshCollector["kept"]; upgraded?: { kind: FreshKind; name: string }[] }, today: string): FreshEntry[] {
  const out: FreshEntry[] = [];
  for (const s of c.seen) {
    const e = { kind: s.kind, name: clean(s.name), from: clean(s.from) || "?", to: clean(s.to) || "?" };
    if (!e.name || !e.to || out.some((o) => same(o, e))) continue;
    out.push({ ...e, first: prev.find((p) => same(p, e))?.first ?? today });
  }
  // A package this run upgraded is current: a failed read that could have found it must not keep its entry.
  for (const p of prev) if ((!c.queried.has(p.kind) || (c.kept?.some((k) => k(p)) && !c.upgraded?.some((u) => same(u, p)))) && !out.some((e) => same(e, p))) out.push(p);
  return out;
}

export interface Behind extends FreshEntry {
  days: number;
  /** Not counted this run: its kind was not checked, or a failed read alone could have found it and it is at most UNCHECKED_DAYS days behind (counted from first seen): shown, never in the loud line. */
  unchecked?: true;
  /** A failed read alone could have found it (`kept`): its row says so, and past UNCHECKED_DAYS it is loud whatever maxDaysBehind is. */
  unread?: true;
}
/** Every entry with its days behind, most behind first (ties by name); an entry of a kind not in `queried`, or one a failed read alone could have found (`kept`) and at most UNCHECKED_DAYS behind, is marked unchecked. */
export function behindList(entries: FreshEntry[], today: string, queried: ReadonlySet<FreshKind>, kept: FreshCollector["kept"] = []): Behind[] {
  return entries
    .map((e) => {
      const days = daysBetween(e.first, today);
      const unread = kept.some((k) => k(e));
      return { ...e, days, ...(unread ? { unread: true as const } : {}), ...(queried.has(e.kind) && !(unread && days <= UNCHECKED_DAYS) ? {} : { unchecked: true as const }) };
    })
    .sort((a, b) => b.days - a.days || a.name.localeCompare(b.name) || a.kind.localeCompare(b.kind));
}

export const behindText = (b: Behind) => `${b.name}: ${b.from} -> ${b.to}, ${b.days} ${b.days === 1 ? "day" : "days"} behind${b.kind === "installer" ? ", a person installs it (oUpdate does not)" : ""}${b.unchecked ? ", not checked this run" : b.unread ? `, not checked this run (the read that finds it failed), counted past ${UNCHECKED_DAYS} days` : ""}`;

/** The names for the loud line: at most 10, then a count of the rest. A formula and a cask of one name are one name. */
const namesText = (names: string[]) => names.slice(0, 10).join(", ") + (names.length > 10 ? ` +${names.length - 10} more` : "");

/** The summary rows' texts: each `behind:` row, then the loud lines. `sinceRun` is the days since the last successful run, undefined when none is known. */
export function freshnessRows(behind: Behind[], sinceRun: number | undefined, cfg: FreshnessConfig): { behind: string[]; loud: string[] } {
  const over = [...new Set(behind.filter((b) => !b.unchecked && b.days > cfg.maxDaysBehind).map((b) => b.name))];
  // An entry only a failed read finds, past UNCHECKED_DAYS, is loud whatever maxDaysBehind is (its row would otherwise read as checked and stay quiet).
  const unread = [...new Set(behind.filter((b) => !b.unchecked && b.unread && !over.includes(b.name)).map((b) => b.name))];
  const loud: string[] = [];
  if (over.length) loud.push(`FRESHNESS: ${over.length} ${over.length === 1 ? "package" : "packages"} more than ${cfg.maxDaysBehind} days behind: ${namesText(over)}`);
  if (unread.length) loud.push(`FRESHNESS: ${unread.length} ${unread.length === 1 ? "package" : "packages"} behind more than ${UNCHECKED_DAYS} days with the read that finds ${unread.length === 1 ? "it" : "them"} failing: ${namesText(unread)}`);
  if (sinceRun !== undefined && sinceRun > cfg.maxDaysSinceRun) loud.push(`FRESHNESS: no successful run for ${sinceRun} days`);
  return { behind: behind.map(behindText), loud };
}

const KINDS: readonly string[] = ["formula", "cask", "npm", "bun", "plugin", "pi-package", "installer"];
export const FRESH_KINDS = KINDS as readonly FreshKind[];
/** A text safe for the record and the logs as it stands (the check readEntry makes on a stored field). */
export const isSafeText = (v: unknown): v is string => typeof v === "string" && SAFE.test(v);
/** Most entries read from or written to the record; more are cut (the merge compares each seen package with each entry). */
export const MAX_ENTRIES = 2000;
/** An entry of a kind not checked for more than this many days is pruned (a host that dropped a manager for good). */
export const UNCHECKED_DAYS = 14;
/** A record file bigger than this is not parsed at all (2000 entries are far smaller). */
const MAX_BYTES = 2_000_000;
// No control character (a newline would start a log line), no line separator, a bounded length.
const CTRL = /[\u0000-\u001f\u007f\u2028\u2029]+/g;
const SAFE = /^[^\u0000-\u001f\u007f\u2028\u2029]{1,200}$/;
// Whole terminal escape sequences (CSI "ESC [ ... letter", OSC "ESC ] ... BEL|ST", a link included), dropped before the other controls.
const ESCAPES = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?)/g;
/** A text made safe for the record and the logs: control characters become a space, cut at 200. */
export const clean = (v: string) => v.replace(ESCAPES, "").replace(CTRL, " ").trim().slice(0, 200);
/** An error's text on one line: it can carry the stored file's own text (a JSON parse error does), and a newline there would forge a log line. */
export const oneLine = (e: unknown) => clean(e instanceof Error ? e.message : String(e));
const STRICT_DAY = /^(\d{4})-(\d\d)-(\d\d)$/;
/** A real calendar day (2026-02-30 is not one) of the form YYYY-MM-DD. */
export function isDay(s: string): boolean {
  const m = s.match(STRICT_DAY);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === s;
}
/** The entry read from the record, rebuilt from its five known fields, or undefined when it is not one: unknown kind, a field that is not a safe text, a first-seen day that is not a real day or is after `today` (a wrong clock must not silence the alarm). */
export function readEntry(e: unknown, today: string): FreshEntry | undefined {
  const x = e as Record<string, unknown> | null;
  if (!x || typeof x !== "object" || !KINDS.includes(x.kind as string)) return undefined;
  const { name, to, first, from } = x;
  if (![name, to, first].every((v) => typeof v === "string" && SAFE.test(v))) return undefined;
  if (!isDay(first as string) || (first as string) > today) return undefined;
  if (from !== undefined && !(typeof from === "string" && SAFE.test(from))) return undefined;
  return { kind: x.kind as FreshKind, name: name as string, from: (from as string | undefined) ?? "?", to: to as string, first: first as string };
}

/** Merges the run's findings into the state file; returns the entries now on record, or undefined when the file could not be read (nothing is written then). */
export async function recordFreshness(o: { fs: ApplyFs; stateDir: string; c: Pick<FreshCollector, "seen" | "queried"> & { kept?: FreshCollector["kept"]; upgraded?: { kind: FreshKind; name: string }[] }; today: string; log: string[] }): Promise<FreshEntry[] | undefined> {
  const path = freshnessPath(o.stateDir);
  let prev: FreshEntry[] = [];
  // The last day each kind was checked; a kind missing here (a record written before these days existed) starts its clock today.
  const checked: Partial<Record<FreshKind, string>> = {};
  try {
    // readFile cannot tell a missing file from an unreadable one, so an fs without readState is refused.
    if (!o.fs.readState) throw new Error("the fs has no readState");
    const text = await o.fs.readState(path);
    if (text !== undefined) {
      if (text.length > MAX_BYTES) throw new Error(`more than ${MAX_BYTES} bytes`);
      const doc = JSON.parse(text) as { entries?: unknown; checked?: unknown };
      if (!Array.isArray(doc.entries)) throw new Error("no entries list");
      prev = doc.entries.slice(0, MAX_ENTRIES).flatMap((e) => readEntry(e, o.today) ?? []);
      const ck = doc.checked && typeof doc.checked === "object" ? (doc.checked as Record<string, unknown>) : {};
      for (const k of KINDS as FreshKind[]) {
        const d = ck[k];
        if (typeof d === "string" && isDay(d) && d <= o.today) checked[k] = d;
      }
    }
  } catch (e) {
    o.log.push(`  WARNING: could not read the freshness record ${path} (${oneLine(e)}); not updated this run`);
    return undefined;
  }
  // A plugin, bun, pi-package or installer (apply.pkgInstallers) day is kept only on a host that has checked that lane (apply.claudePlugins; bun globals, apply.bun): a host
  // without the lane writes none.
  for (const k of KINDS as FreshKind[]) if (o.c.queried.has(k) || (!checked[k] && k !== "plugin" && k !== "bun" && k !== "pi-package" && k !== "installer")) checked[k] = o.today;
  const stale = (k: FreshKind) => !o.c.queried.has(k) && checked[k] !== undefined && daysBetween(checked[k]!, o.today) > UNCHECKED_DAYS;
  const merged = mergeFreshness(prev, o.c, o.today);
  const pruned = merged.filter((e) => stale(e.kind));
  if (pruned.length) {
    const kinds = [...new Set(pruned.map((e) => e.kind))].join(", ");
    o.log.push(`  freshness: pruned ${pruned.length} ${pruned.length === 1 ? "entry" : "entries"} of ${kinds}: not checked for more than ${UNCHECKED_DAYS} days`);
  }
  const entries = merged.filter((e) => !stale(e.kind)).slice(0, MAX_ENTRIES);
  const unchecked = entries.filter((e) => !o.c.queried.has(e.kind));
  if (unchecked.length) {
    const kinds = [...new Set(unchecked.map((e) => e.kind))].join(", ");
    const one = unchecked.length === 1;
    o.log.push(`  freshness: ${unchecked.length} ${one ? "entry" : "entries"} of ${kinds} not checked this run: kept with ${one ? "its" : "their"} first-seen day, left out of the FRESHNESS line`);
  }
  try {
    await o.fs.writeFile(path, JSON.stringify({ checked, entries }, null, 2) + "\n");
  } catch (e) {
    o.log.push(`  WARNING: could not write the freshness record ${path} (${oneLine(e)})`);
  }
  return entries;
}
