// The reviewer health check: one tiny real request before any review, so a reviewer config that cannot answer (a model the
// router no longer serves, no worker eligible, every base down) is said once, loudly, instead of every review ending
// "[reviewer unavailable]" with nothing naming the config as the cause. It blocks nothing: a hold stays a hold.

import type { Reviewer } from "../review.ts";

/** The summary row and notice text, or undefined when the reviewer answered (silent) or has no check (assumed healthy). */
export async function reviewerHealthLine(r: Reviewer): Promise<string | undefined> {
  if (!r.health) return undefined;
  let h: { model: string; status: string } | undefined;
  try {
    h = await r.health();
  } catch {
    h = { model: r.name, status: "health check failed" };
  }
  if (h) return reviewerUnavailableLine(h.model, h.status);
  const d = r.degraded?.();
  return d && reviewerDegradedLine(d.failed, d.answers);
}

/** A listed reviewer failed its check but a later one answers: reviews go on, the config still needs a fix. */
export const reviewerDegradedLine = (failed: { model: string; status: string }[], answers: string) =>
  `${failed.map((f) => `model ${f.model} failed the check (${f.status})`).join(", ")}: reviewer ${answers} answers instead; fix the reviewer config`;

/** The one line the run summary, the done notice and the digest share; the digest reads it by this exact shape. */
export const reviewerUnavailableLine = (model: string, status: string) =>
  `model ${model} unavailable (${status}): reviews will hold; fix the reviewer config`;

/**
 * The configured reviewers in order, as one reviewer: the first that passes its health check is the one every review uses; none
 * healthy means every review is unavailable (a hold), said by the same loud line. A list of one is that reviewer itself. A
 * reviewer with no check (a command) counts as healthy. The check runs once, at the start of the run (reviewerHealthLine), or on
 * the first review when nothing ran it.
 */
export function reviewerChain(list: Reviewer[]): Reviewer {
  if (list.length === 1) return list[0]!;
  let chosen: Reviewer | undefined;
  let down: { model: string; status: string } | undefined;
  let failed: { model: string; status: string }[] = [];
  let checked: Promise<void> | undefined;
  const check = () =>
    (checked ??= (async () => {
      const bad: { model: string; status: string }[] = [];
      for (const r of list) {
        let h: { model: string; status: string } | undefined;
        try {
          h = await r.health?.();
        } catch {
          h = { model: r.name, status: "health check failed" };
        }
        if (!h) {
          chosen = r;
          failed = bad;
          return;
        }
        bad.push(h);
      }
      down = { model: bad.map((b) => b.model).join(", "), status: [...new Set(bad.map((b) => b.status))].join(", ") };
    })());
  let answered: Reviewer | undefined;
  return {
    get name() {
      return (answered ?? chosen ?? list[0]!).name;
    },
    answeredBy: () => answered?.name,
    degraded: () => (chosen && failed.length ? { failed, answers: chosen.name } : undefined),
    async health() {
      await check();
      return down;
    },
    async review(prompt, opts) {
      answered = undefined;
      await check();
      if (!chosen) throw new Error(`no reviewer passed its health check: ${down?.status ?? "none"}`);
      const text = await chosen.review(prompt, opts);
      answered = chosen;
      return text;
    },
    ready: () => (chosen ?? list[0]!).ready?.() ?? Promise.resolve(undefined),
    lastServedBy: () => answered?.lastServedBy?.(),
    lastUnverified: () => answered?.lastUnverified?.() ?? false,
  };
}
