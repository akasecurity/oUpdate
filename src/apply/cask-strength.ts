// The cask change rule (OUP-563): a cask update is held when its new definition checks less than the last one approved for it: a hex sha256 that became
// `:no_check`, or an https download url that became http. Only a change for the worse is held: a cask that has always been weak is not (about a third of the
// official tap is `:no_check`, so an absolute rule would hold them all). The last approved strength of each cask is one small record in the state directory.

import { join } from "node:path";
import type { ApplyFs } from "./fs.ts";

export const CASK_APPROVED_FILE = "cask-approved.json";

/** What a definition checks: its sha256 (a hex digest, or `:no_check`) and the scheme of its url (https, or anything else, called http). */
export interface CaskStrength {
  sha256: "hex" | "no_check";
  url: "https" | "http";
}

/** The strength of a definition brew printed; undefined when either field is missing or is not a form the rule knows. */
export function strengthOf(def: { sha256?: unknown; url?: unknown } | undefined): CaskStrength | undefined {
  if (!def) return undefined;
  const sha = typeof def.sha256 === "string" ? (def.sha256 === "no_check" ? "no_check" : /^[0-9a-f]{64}$/i.test(def.sha256) ? "hex" : undefined) : undefined;
  const url = typeof def.url === "string" && /^[a-z][a-z0-9+.-]*:\/\//i.test(def.url) ? (/^https:\/\//i.test(def.url) ? "https" : "http") : undefined;
  return sha && url ? { sha256: sha, url } : undefined;
}

/** What got weaker, one phrase each ("sha256 hex -> no_check"); empty when nothing did. */
export function weakenedBy(was: CaskStrength, now: CaskStrength): string[] {
  const out: string[] = [];
  if (was.sha256 === "hex" && now.sha256 === "no_check") out.push("sha256 hex -> no_check");
  if (was.url === "https" && now.url === "http") out.push("url https -> http");
  return out;
}

const isStrength = (v: unknown): v is CaskStrength => {
  const o = v as { sha256?: unknown; url?: unknown } | null;
  return !!o && typeof o === "object" && (o.sha256 === "hex" || o.sha256 === "no_check") && (o.url === "https" || o.url === "http");
};

/**
 * The record by cask name. Only a missing file is empty: a file that cannot be read, is not JSON or is not an object of {sha256, url} entries is `undefined`, and
 * the caller holds every pending cask and never writes over it.
 */
export async function readApproved(fs: Pick<ApplyFs, "readState">, stateDir: string): Promise<Record<string, CaskStrength> | undefined> {
  try {
    if (!fs.readState) return undefined;
    const t = await fs.readState(join(stateDir, CASK_APPROVED_FILE));
    if (t === undefined) return {};
    const v = JSON.parse(t) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
    const rec = v as Record<string, unknown>;
    return Object.values(rec).every(isStrength) ? (rec as Record<string, CaskStrength>) : undefined;
  } catch {
    return undefined;
  }
}

export interface CaskRuleResult {
  /** The casks that may go on to the version policy. */
  kept: string[];
  /** Held casks with the reason, for the log. */
  held: { name: string; why: string }[];
  /** Lines for the run's log. */
  log: string[];
  /** The record to write (undefined: nothing changes). */
  next?: Record<string, CaskStrength>;
}

/**
 * Applies the rule to the pending official-tap casks. `defs` is what brew printed for each. First sight of a cask records its strength and holds nothing (there is
 * nothing for it to be weaker than). A cask whose definition could not be read is held when it has a record, and left as before when it has none.
 */
export function applyCaskRule(
  casks: string[],
  defs: Map<string, { sha256?: unknown; url?: unknown }>,
  approved: Record<string, CaskStrength> | undefined,
  o: { seeds?: Map<string, { sha256?: unknown; url?: unknown }>; dryRun?: boolean } = {},
): CaskRuleResult {
  if (!approved) return { kept: [], held: casks.map((name) => ({ name, why: "the cask approved record could not be read" })), log: casks.length ? ["  cask approved record unreadable or corrupt: every pending cask is held, the record is left as it is"] : [] };
  const kept: string[] = [];
  const held: { name: string; why: string }[] = [];
  const log: string[] = [];
  const next: Record<string, CaskStrength> = { ...approved };
  let changed = false;
  const said = o.dryRun ? "would record" : "recorded";
  // The installed casks that are not pending an update: their current strength is recorded when they have no record, so the first update of a cask is compared with
  // what it was when this rule first saw it installed. Never held, never moves an existing record.
  const seeded: string[] = [];
  for (const [name, def] of o.seeds ?? []) {
    if (casks.includes(name) || Object.hasOwn(approved, name)) continue;
    const st = strengthOf(def);
    if (!st) continue;
    next[name] = st;
    changed = true;
    seeded.push(name);
  }
  if (seeded.length) log.push(`  cask record: ${seeded.length} installed cask${seeded.length === 1 ? "" : "s"} ${said} at their current strength (${seeded.slice(0, 5).join(" ")}${seeded.length > 5 ? " ..." : ""})`);
  for (const name of casks) {
    const now = strengthOf(defs.get(name));
    const was = Object.hasOwn(approved, name) ? approved[name] : undefined;
    if (!now) {
      if (was) held.push({ name, why: "its definition could not be read from brew, and it has an approved record to compare with" });
      else kept.push(name);
      continue;
    }
    if (!was) {
      next[name] = now;
      changed = true;
      kept.push(name);
      log.push(`  cask ${name}: first seen, ${said} (sha256 ${now.sha256}, url ${now.url})`);
      continue;
    }
    const why = weakenedBy(was, now);
    if (why.length) held.push({ name, why: why.join(", ") });
    else {
      kept.push(name);
      if (was.sha256 !== now.sha256 || was.url !== now.url) {
        next[name] = now;
        changed = true;
      }
    }
  }
  return { kept, held, log, ...(changed ? { next } : {}) };
}
