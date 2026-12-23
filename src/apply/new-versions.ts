// The new-versions report (apply.newVersionsCommand): a command the run calls once, after the run's records are written and before the optional OS update, with the versions it saw that it has not
// reported before. The list goes to the command's stdin as JSON, always a list: [{"kind","name","from","to"}]; nothing is put on its command
// line but the configured argv, and nothing in its environment. A version counts as reported only when the command ended with 0, so a failed
// call (non-zero, timeout, cannot start) is one log line and the same entries come again next run. It never changes rc, the summary, failed[] or the done notice.
// Reported is per kind, name and `to`: a still-behind package is reported once, a newer `to` again. One small state file in stateDir (names and
// versions only, bounded like freshness.json); an unreadable one is a log line and a fresh start.

import type { Exec } from "./exec.ts";
import { FRESH_KINDS, MAX_ENTRIES, clean, isSafeText, oneLine, type FreshKind, type FreshSeen } from "./freshness.ts";
import type { ApplyFs } from "./fs.ts";

/** The kind of an entry: a freshness kind, or "native" for the Claude Code binary updated in place. */
export type ReportKind = FreshKind | "native";
export interface NewVersion {
  kind: ReportKind;
  name: string;
  from: string;
  to: string;
}
/** What is remembered of a reported version: no `from`, it is not part of "reported before". */
interface Reported {
  kind: FreshKind;
  name: string;
  to: string;
}
interface State {
  entries: Reported[];
  /** The Claude Code version last known (reported, or recorded the first time). */
  claudeCode?: string;
}

export const newVersionsPath = (stateDir: string) => `${stateDir}/new-versions-reported.json`;
/** The command's time limit. */
export const NEW_VERSIONS_TIMEOUT_MS = 60_000;
/** The state file is not parsed at all above this many bytes: 2000 entries at their longest (MAX_ENTRIES, each field at most the safe-text bound) are about 948,000 characters. */
const MAX_BYTES = 2_000_000;

const sameKey = (a: { kind: string; name: string }, b: { kind: string; name: string }) => a.kind === b.kind && a.name === b.name;

/** The state read from the file; `undefined` when there is no file. Throws on anything unreadable or malformed. */
async function readState(fs: ApplyFs, path: string): Promise<State | undefined> {
  if (!fs.readState) throw new Error("the fs has no readState");
  const text = await fs.readState(path);
  if (text === undefined) return undefined;
  if (text.length > MAX_BYTES) throw new Error(`more than ${MAX_BYTES} bytes`);
  const doc = JSON.parse(text) as { entries?: unknown; claudeCode?: unknown };
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.entries)) throw new Error("no entries list");
  const entries = doc.entries.flatMap((e): Reported[] => {
    const x = e as Record<string, unknown> | null;
    if (!x || typeof x !== "object" || !FRESH_KINDS.includes(x.kind as FreshKind) || !isSafeText(x.name) || !isSafeText(x.to)) return [];
    return [{ kind: x.kind as FreshKind, name: x.name as string, to: x.to as string }];
  });
  return { entries, ...(isSafeText(doc.claudeCode) ? { claudeCode: doc.claudeCode as string } : {}) };
}

/**
 * The entries to send: every seen version whose `to` differs from the last one reported for that kind and name, then Claude Code when its
 * version differs from the last one known. `firstClaude` is a Claude Code version with nothing known before: recorded, never reported.
 */
export function pendingVersions(seen: readonly FreshSeen[], state: State, claudeVersion: string | undefined): { list: NewVersion[]; firstClaude: boolean } {
  const list: NewVersion[] = [];
  const done = new Set<string>();
  for (const s of seen) {
    const e = { kind: s.kind, name: clean(s.name), from: clean(s.from) || "?", to: clean(s.to) };
    // A second row of the same kind and name is skipped whether or not the first was already reported (else 2, 3, 2, 3 for ever).
    if (!e.name || !e.to || done.has(`${e.kind}\0${e.name}`)) continue;
    done.add(`${e.kind}\0${e.name}`);
    if (state.entries.some((r) => sameKey(r, e) && r.to === e.to)) continue;
    list.push(e);
  }
  const v = claudeVersion === undefined ? "" : clean(claudeVersion);
  const firstClaude = !!v && state.claudeCode === undefined;
  if (v && state.claudeCode !== undefined && state.claudeCode !== v) list.push({ kind: "native", name: "claude-code", from: state.claudeCode, to: v });
  return { list, firstClaude };
}

/** The state after a call that ended with 0: the sent entries move to the end (the file is cut from the front), and Claude Code's version is the new known one. */
function afterReport(state: State, list: readonly NewVersion[], claudeVersion: string | undefined): State {
  const entries = state.entries.filter((r) => !list.some((n) => sameKey(n, r)));
  for (const n of list) if (n.kind !== "native") entries.push({ kind: n.kind, name: n.name, to: n.to });
  const v = claudeVersion === undefined ? "" : clean(claudeVersion);
  return { entries: entries.slice(-MAX_ENTRIES), ...(v ? { claudeCode: v } : state.claudeCode !== undefined ? { claudeCode: state.claudeCode } : {}) };
}

/**
 * Calls the configured command once with what is new, after the run's records are written. Never throws and never reports anything but a log line.
 * `seen` is every outdated version the run saw, the ones it upgraded included; `claudeVersion` is what `claude --version` said after a successful update.
 */
export async function reportNewVersions(o: { fs: ApplyFs; stateDir: string; exec: Exec; argv: string[]; seen: readonly FreshSeen[]; claudeVersion: string | undefined; log: string[] }): Promise<void> {
  const path = newVersionsPath(o.stateDir);
  let state: State = { entries: [] };
  try {
    state = (await readState(o.fs, path)) ?? state;
  } catch (e) {
    o.log.push(`  new versions: could not read ${path} (${oneLine(e)}); starting afresh`);
  }
  const { list, firstClaude } = pendingVersions(o.seen, state, o.claudeVersion);
  const write = async (s: State) => {
    try {
      await o.fs.writeFile(path, JSON.stringify(s, null, 2) + "\n");
    } catch (e) {
      o.log.push(`  new versions: could not write ${path} (${oneLine(e)})`);
    }
  };
  // The first Claude Code version is only recorded, with or without a call for the rest.
  const recorded = firstClaude ? afterReport(state, [], o.claudeVersion) : state;
  if (!list.length) {
    if (firstClaude) await write(recorded);
    return;
  }
  let why: string | undefined;
  try {
    const r = await o.exec(o.argv, { stdin: JSON.stringify(list), timeoutMs: NEW_VERSIONS_TIMEOUT_MS, soft: true, noOutput: true });
    if (r.timedOut) why = "timed out";
    else if (r.spawnFailed) why = "could not start";
    else if (r.rc !== 0) why = `rc=${r.rc}`;
  } catch (e) {
    why = `could not run: ${oneLine(e)}`;
  }
  if (why) {
    o.log.push(`  new versions: the command failed (${why}); ${list.length} ${list.length === 1 ? "entry" : "entries"} will be sent again next run`);
    if (firstClaude) await write(recorded);
    return;
  }
  await write(afterReport(state, list, o.claudeVersion));
}
