// A review that fails the same way every time is not asked again for ever (OUP-810). The gate keeps no state of its own between runs, so the count of
// runs in a row lives in a line of its own comment, bound to the head; a new head starts over.

import type { ReviewerFailure, ReviewResult } from "./review.ts";

/** Runs in a row after which a failure that could still pass is held for a person. */
const RUNS = 3;

/**
 * "never": the same prompt ends the same way (the request is refused as it is, or the answer does not fit the output limit). "again": it might end
 * otherwise (an empty answer, a timeout). Undefined: not counted, so an outage, or a failure whose kind is not known, never holds anything.
 */
export function stuckKind(kind: ReviewerFailure | undefined): "never" | "again" | undefined {
  return kind === "cut-off" || kind === "too-large" ? "never" : kind === "empty" || kind === "timeout" ? "again" : undefined;
}

const LINE = /^<!-- oupdate-stuck: (\S+) ((?:[0-9a-f]{16}:\d{1,3},?)+) -->$/m;

/** The counts the gate's comment holds for this head. */
export function stuckCounts(comment: string | undefined, sha: string): Map<string, number> {
  const m = LINE.exec(comment ?? "");
  return new Map(m && m[1] === sha ? m[2]!.split(",").filter(Boolean).map((e) => [e.slice(0, 16), Number(e.slice(17))] as const) : []);
}

export const stuckLine = (sha: string, counts: ReadonlyMap<string, number>): string =>
  counts.size ? `<!-- oupdate-stuck: ${sha} ${[...counts].map(([k, n]) => `${k}:${n}`).join(",")} -->` : "";

/** The package change and the part that failed, as a short hash: names come from a lockfile and do not go into the line. */
const keyOf = (r: ReviewResult, part: string) =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify([r.eco, r.name, r.from, r.to, part])).digest("hex").slice(0, 16);

/**
 * Turns a reviewer error that will not pass into a hold for a person, in place, and returns the counts to keep: one for each failure still being
 * tried. A change that ended any other way this run is not in them, so its count starts again.
 */
export function holdStuck(results: ReviewResult[], before: ReadonlyMap<string, number>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const r of results) {
    for (const l of r.layers) {
      if (l.layer !== "reviewer" || l.verdict !== "error") continue;
      const kind = stuckKind(l.failure?.kind);
      if (!kind) continue;
      const key = keyOf(r, l.failure!.part);
      const runs = (before.get(key) ?? 0) + 1;
      if (kind === "again" && runs < RUNS) counts.set(key, runs);
      else {
        l.verdict = "stop";
        l.detail = `not model-reviewable: ${l.detail} (asked ${runs} time${runs === 1 ? "" : "s"}; held for a person)`;
      }
    }
  }
  return counts;
}
