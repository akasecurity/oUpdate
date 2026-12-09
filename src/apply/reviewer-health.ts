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
  return h && reviewerUnavailableLine(h.model, h.status);
}

/** The one line the run summary, the done notice and the digest share; the digest reads it by this exact shape. */
export const reviewerUnavailableLine = (model: string, status: string) =>
  `model ${model} unavailable (${status}): reviews will hold; fix the reviewer config`;
