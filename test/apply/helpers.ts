import type { Reviewer } from "../../src/review.ts";

/** A reviewer that answers from a script, one entry per call, then the fallback; an Error entry is a crash or an outage. */
export function scripted(answers: (string | Error)[], fallback?: string | Error) {
  const prompts: string[] = [];
  const queue = [...answers];
  const r: Reviewer = {
    name: "scripted",
    async review(p) {
      prompts.push(p);
      const a = queue.length ? queue.shift()! : fallback;
      if (a === undefined) throw new Error("no answer scripted");
      if (a instanceof Error) throw a;
      return a;
    },
  };
  return { r, prompts };
}

/** A synthetic patch block of `total` lines, header included. */
export function genFile(name: string, total: number): string {
  const out = [`=== ${name} (status: modified) ===`];
  for (let i = 1; i < total; i++) out.push(`+line ${i} of ${name}`);
  return out.join("\n");
}

/** SIGKILL a pid a test recorded. A process that ended between the test's alive() read and the kill is what the kill is for: ESRCH counts as done, every other error is let through. */
export const killDone = (pid: number, kill: (pid: number, sig: string) => unknown = process.kill) => {
  try {
    kill(pid, "SIGKILL");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
  }
};

/** First answers that are final: they mention a flag and do not open with APPROVE. None may be asked again. */
export const FINAL = [
  "FLAG: posts the environment",
  "FLAG - exfil",
  "**FLAG**\nexfil",
  "**FLAG**ged: exfil",
  "\nFLAG\nexfil",
  "FLAGGED: posts the environment",
  "Verdict: FLAG\nexfil",
  "**Verdict:** flag\nexfil",
  "verdict : Flagged",
  "Here is my review.\n\nFLAG\nexfil",
  "Line 1: FLAG",
  "1. FLAG",
  "[FLAG] exfil",
  "\u201cFLAG\u201d",
  "\u200bFLAG\nexfil",
  "FL\u200bAG: exfil",
  "FL\u0410G: exfil",
  "_FLAG_",
  "```text\nFLAG\n```",
  "flag",
  "**Flagged.**\nexfil",
  "Flag: posts the environment to a remote host",
  "Flagged: exfil",
  "**Flag** - exfil",
  "flag - exfil",
  "Flag. This release posts the environment out.",
  "Verdict - Flag",
  "Decision: Flag",
  "Line 1: Flag",
  "I am FLAGGING this",
  "This FLAGS the release",
  "flag\rexfil",
  "I cannot APPROVE this, FLAG",
  "**FLAG or APPROVE:** APPROVE",
  "Flag check: none\n\nAPPROVE",
  "- flag: none found\nAPPROVE",
];

/** First answers that are not an exact verdict and may be asked once more: empty, opening with APPROVE, or with no "flag" at all. */
export const ASK_AGAIN = [
  "",
  // Opens with APPROVE once markdown, punctuation and a leading label are gone.
  "**APPROVE**\nclean",
  "`APPROVE`",
  "APPROVE - no indicators",
  "Line 1: APPROVE",
  "**APPROVE**\nNothing to FLAG.",
  "Line 1: APPROVE - no flag",
  "**Verdict:** approve (no flag)",
  "Line 1: Verdict: APPROVE, nothing to flag",
  "1. APPROVE, no flags",
  "\u200b\u201cAPPROVE\u201d no flag",
  "\n> APPROVE\nI would not FLAG this.",
  "**APPROVE**\nsets `export CFLAGS=-O2` only",
  "**APPROVE**\nNo FLAG: `nothing like this is shown`",
  // No "flag" at all.
  "```\nAPPROVE\n```",
  "Analysis done.\nAPPROVE",
  "The change is a version bump.",
];
