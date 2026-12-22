// Stuck tracking, ported from the previous updater's stuck and pending trackers. A package
// still pending after its run is counted; once it has been pending STUCK_AFTER runs in a row it
// is reported as stuck. State is one line per item: "<lane>\t<item>\t<runs>\t<first seen>", where
// an item is "<name>=<target version>", so a new target starts a fresh count. Each call rebuilds
// only its own lane and carries the others through untouched. Pure: the caller reads and writes
// the state file, and skips tracking in a dry run.

export interface Tracked {
  state: string;
  /** "<item>(<runs> runs, since <date>)" for every item at or past the threshold. */
  stuck: string[];
}

/**
 * The "(<runs> runs, since <date>)" tail of one stuck entry, for log readers: runs and date are
 * captured. Bounded and free of "(" and ")", so a line with an unclosed "(" is read in linear time.
 */
export const STUCK_SINCE = String.raw`\((\d{1,9}) runs, since ([^\s()]{1,40})\)`;

/**
 * What a stuck stale-keg package says of the deferred service that has it, as the tail writes it inside the item's bracket: "(3 runs, since 2026-12-22, redis waits for idle)". One list for the writer (kegs.ts) and
 * the reader (digest.ts), so a state added here without its digest text fails the typecheck.
 */
export const HELD_STATE_WORDS = { waiting: "waits for idle", hold: "on hold", quarantined: "quarantined", failed: "waiter not started" } as const;
export type HeldState = keyof typeof HELD_STATE_WORDS;
/** The stale-keg tail's item bracket: STUCK_SINCE with the optional ", <service> <state words>" before the closing bracket. Captures: runs, date, service, words. */
export const STUCK_TAIL_SINCE = String.raw`\((\d{1,9}) runs, since ([^\s()]{1,40})(?:, ([^\s,()]{1,80}) (${Object.values(HELD_STATE_WORDS).join("|")}))?\)`;

export function trackStuck(state: string, lane: string, pending: string[], o: { today: string; after: number; exclude?: string[] }): Tracked {
  const rows = state.split("\n").filter(Boolean).map((l) => l.split("\t"));
  const kept = rows.filter((r) => r[0] !== lane);
  const mine = new Map(rows.filter((r) => r[0] === lane).map((r) => [r[1] ?? "", r] as const));
  const exclude = new Set(o.exclude ?? []);
  const out = kept.map((r) => r.join("\t"));
  const stuck: string[] = [];
  for (const item of pending) {
    if (exclude.has(item)) continue;
    const prev = mine.get(item);
    const runs = (Number.parseInt(prev?.[2] ?? "", 10) || 0) + 1;
    const first = prev?.[3] || o.today;
    out.push([lane, item, String(runs), first].join("\t"));
    if (runs >= o.after) stuck.push(`${item}(${runs} runs, since ${first})`);
  }
  return { state: out.length ? `${out.join("\n")}\n` : "", stuck };
}

/**
 * The brew lane's pending items from `brew outdated --json=v2`: "<name>=<current version>" for
 * every formula and cask not held (excluded casks and pinned tools are outdated by design). Names
 * match held entries in full or by their last segment. Anything malformed is a failed query
 * (undefined), never an empty list: the caller keeps the previous state and marks the phase failed.
 */
export function pendingFromOutdated(json: string, held: string[], only?: "formulae" | "casks"): string[] | undefined {
  let data: { formulae?: unknown; casks?: unknown };
  try {
    data = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!data || !Array.isArray(data.formulae) || !Array.isArray(data.casks)) return undefined;
  const skip = new Set(held);
  const out: string[] = [];
  for (const item of [...(only === "casks" ? [] : data.formulae), ...(only === "formulae" ? [] : data.casks)] as Record<string, unknown>[]) {
    const name = item?.name ?? item?.token;
    if (typeof name !== "string" || /\s/.test(name) || !name) return undefined;
    if (skip.has(name) || skip.has(name.split("/").at(-1)!)) continue;
    const target = item.current_version;
    if (typeof target !== "string" || !target || /\s/.test(target)) return undefined;
    out.push(`${name}=${target}`);
  }
  return out;
}
