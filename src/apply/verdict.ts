// The host apply's verdict rule, ported from the previous updater: line 1 (the first non-blank
// line) must be exactly APPROVE, ignoring case and a trailing "." or "!". Anything else on
// that line, or an empty answer, is a FLAG. An APPROVE whose body still carries a verdict
// word is contradictory: the chunk is asked once more with CLARIFY, and a repeat is a FLAG.
// A second ask is allowed only for an answer mayAskAgain (ground.ts) names: one that opens with
// APPROVE, or one with no "flag" in it at all (an empty one included). Every other answer that
// does not approve is final at once. An allowed answer that is not an APPROVE and quotes nothing
// is asked once more with the same prompt. The two reasons share one retry, so a chunk never
// costs more than two reviewer calls. Grounding also labels the reason of a FLAG whose quotes
// are not in the chunk.
//
// Two deliberate changes from the previous updater: it also needed its reviewer's own literal
// first-line check, so a leading blank line cost a retry and "APPROVE." was a FLAG; here both
// approve on the first call. And the body is read twice, as written and folded (markdown
// emphasis, bullets and quote markers, curly apostrophes, zero-width characters and look-alike
// letters folded, NFKC applied, so a fullwidth "Verdict：" line is a second verdict too),
// a match in either reading counts. The contradiction list itself is the previous updater's.
// Line 1 is trimmed as JavaScript trims, so a BOM or no-break space around APPROVE is ignored,
// and a bare CR ends a line ("APPROVE\rClean." is APPROVE with the body "Clean.").
// A body line that starts with "Verdict:" (after markdown, bullets or quote markers) is a
// second verdict unless it is exactly "Verdict: APPROVE". Otherwise the contradiction list,
// CLARIFY and the second-verdict rule are the previous updater's, word for word.

import { ReviewerError, type Reviewer } from "../review.ts";
import { foldConfusables, mayAskAgain } from "./ground.ts";

export const CLARIFY =
  "Answer with APPROVE or FLAG alone on the first line. If you APPROVE, do not use the words flag, block, blocks, hold, reject or deny anywhere in your reply.";

// Conservative on purpose (as the previous updater's verdict reader was): even a negated hold or flag is ambiguous.
const CONTRADICTION = [
  /\b(FLAG\w*|HOLD|REJECT\w*|DENY|DENIED|BLOCK\w*)\b/i,
  /\b(not|never|cannot|don't|do not)\s+approve\b/i,
  /\b(do not|don't|never)\s+(install|upgrade|proceed|deploy)\b/i,
  /\b(is|looks|appears|seems)\s+(unsafe|malicious|suspicious|dangerous)\b/i,
];
// For a review of instructions (a skill), whose own words the answer repeats: "a .flag file", "flags/markers" and "scripts that deny rm -rf"
// held approvals (OUP-821). A bare verdict word counts in capitals only, as in the package review; in other case it counts where it is said as
// a recommendation or as a line of its own. The other lanes keep CONTRADICTION.
const CONTRADICTION_SAID = [
  /\b(FLAG\w*|HOLD|REJECT\w*|DENY|DENIED|BLOCK\w*)\b/,
  /\b(i|we)(\s+(would|should|must|recommend|suggest)|'d)\s+(to\s+)?(flag|hold|reject|deny|block)/i,
  /\brecommend\w*\s*:?\s+(to\s+)?(flag|hold|reject|deny|block)/i,
  /\b(should|must|needs? to)\s+(be\s+)?(flagged|held|rejected|denied|blocked)\b/i,
  /^\s*(flag|hold|reject|deny|block)(ged|ed)?\s*([.!]?\s*$|:|\u2014)/im,
  ...CONTRADICTION.slice(1),
];
/** How a bare verdict word in an APPROVE is read: "word" (any case is a second verdict) or "said" (capitals, or said as a verdict). */
export type VerdictWords = "word" | "said";
// At line start, after the prefixes the folded reading strips; "Overall verdict: routine" is prose.
const SECOND_VERDICT = /^\s*(?:\d+[.)]\s*)?Verdict:/i;
const SECOND_APPROVE = /^\s*(?:\d+[.)]\s*)?Verdict:\s*APPROVE\s*$/i;

export function firstVerdict(text: string, words: VerdictWords = "word"): { first: "APPROVE" | "FLAG"; contradictory: boolean } {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const at = lines.findIndex((l) => l.trim() !== "");
  if (at < 0 || !/^APPROVE[.!]?$/i.test(lines[at]!.trim())) return { first: "FLAG", contradictory: false };
  const raw = lines.slice(at + 1);
  // Folding ("**Verdict:**", "> > Verdict:", "- Verdict:", "Don’t", "FL\u200bAG") must not hide a
  // second verdict; checking the raw text too keeps what folding would join ("**HOLD**ing").
  const folded = raw.map((l) =>
    foldConfusables(l.normalize("NFKC"))
      .replace(/\p{Cf}/gu, "")
      .replace(/[\u2018\u2019\u02bc]/g, "'")
      .replace(/[*_`]/g, "")
      .replace(/^\s*(?:[#>]+\s*|[-+\u2022]\s+)+/, ""),
  );
  // Phrases are matched across line breaks ("do not\napprove"); the second-verdict check is per line.
  const contradictory = [raw, folded].some(
    (body) => (words === "said" ? CONTRADICTION_SAID : CONTRADICTION).some((re) => re.test(body.join("\n"))) || body.some((l) => SECOND_VERDICT.test(l) && !SECOND_APPROVE.test(l)),
  );
  return { first: "APPROVE", contradictory };
}

/** Whether a FLAG's quoted evidence is in the diff: GROUNDED, UNGROUNDED (quotes not found) or NOQUOTE. */
export type Grounding = (answer: string) => "GROUNDED" | "UNGROUNDED" | "NOQUOTE";

export interface ChunkVerdict {
  verdict: "APPROVE" | "FLAG" | "UNAVAILABLE";
  calls: number;
  log: string[];
  /** For a FLAG: the answer's first line and why it stood, for the notice. */
  reason?: string;
  /** For a FLAG the reviewer wrote: what it said beyond the bare word, on one line. */
  findings?: string;
  /** UNAVAILABLE because the budget ran out: none left, the call's cap ended it (a capped ReviewerError), or an APPROVE came in late. */
  spent?: boolean;
  /** A FLAG only because the answer was empty: the reviewer said nothing. */
  empty?: true;
}

/** Every answer goes into the log in a box, as the previous updater printed it, so a held update shows what the reviewer said. */
export function reviewBox(title: string, answer: string): string[] {
  // Any other control (a C1 NEL or CSI, ESC) or a line or paragraph separator is a space: the answer starts no log line of its own.
  return [`┌─ ${title}`, ...answer.replace(/\r\n?/g, "\n").split("\n").map((l) => `│ ${l.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")}`), "└─"];
}

/** The reviewer's own risk lines: the answer without blank lines and a bare verdict word. */
function riskLines(answer: string): { findings?: string } {
  const lines = answer.split(/[\r\n\u2028\u2029]+/).map((l) => l.trim()).filter((l) => l && !/^\W*FLAG\W*$/i.test(l));
  return lines.length ? { findings: lines.join("; ").slice(0, 600) } : {};
}

export async function reviewChunk(r: Reviewer, prompt: string, opts: { ground: Grounding; box?: string; chunk?: number; left?: () => number; words?: VerdictWords }): Promise<ChunkVerdict> {
  const log: string[] = [];
  const again = `re-reviewing ${opts.chunk === undefined ? "" : `chunk ${opts.chunk} `}once`;
  let ask = prompt;
  // The reason of an answer that said something other than a clean APPROVE and is being asked again.
  let held: string | undefined;
  // No usable answer to this call: a chunk already answered keeps that answer's FLAG, one nobody answered has no verdict.
  const none = (calls: number, reason: string, spent: boolean): ChunkVerdict => {
    if (held !== undefined) return { verdict: "FLAG", calls, log, reason: held };
    r.noVerdict?.();
    return { verdict: "UNAVAILABLE", calls, log, reason, ...(spent ? { spent } : {}) };
  };
  for (let calls = 1; ; calls++) {
    let text: unknown;
    // Under a budget each call gets only what is left of it; none left, no call (the update holds).
    const left = opts.left?.();
    let capped = false;
    // No time left, no call: it is not counted.
    if (left !== undefined && left <= 0) {
      log.push(...reviewBox(opts.box ?? "review", "[reviewer unavailable]"));
      return none(calls - 1, "[no review output: reviewer unavailable]", true);
    }
    try {
      text = await r.review(ask, left === undefined ? undefined : { timeoutMs: left });
    } catch (e) {
      // The adapter says when its cap ended the call: a timer can fire a fraction of a ms before the clock reads the deadline.
      capped = e instanceof ReviewerError && e.capped;
      text = undefined;
    }
    if (typeof text !== "string") {
      log.push(...reviewBox(opts.box ?? "review", "[reviewer unavailable]"));
      const spent = left !== undefined && (capped || opts.left!() <= 0);
      return none(calls, "[no review output: reviewer unavailable]", spent);
    }
    // A chain of reviewers says which one answered, so a held update shows who read it.
    const by = r.answeredBy?.();
    log.push(...reviewBox(`${opts.box ?? "review"}${by ? ` (reviewer ${by})` : ""}`, text));
    const first = text.replace(/\r\n?/g, "\n").split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
    const reason = (why = "") => (first ? first + why : "[no review output]");
    const v = firstVerdict(text, opts.words);
    const retry = calls === 1 && mayAskAgain(text);
    // An APPROVE that came in after the budget ran out cannot land (as in reviewUpdate): the update holds on the budget.
    // Not the final attempt's contradictory APPROVE: that one is a FLAG below, whatever the clock says, so its reason is kept.
    if (v.first === "APPROVE" && !(v.contradictory && !retry) && left !== undefined && opts.left!() <= 0) {
      log.push("APPROVE came in after the review time budget ran out: held");
      // Late or not, what it objected to stands: it is kept as the FLAG.
      if (v.contradictory) held ??= reason(" (contradictory APPROVE)");
      return none(calls, "[APPROVE after the review time budget ran out]", true);
    }
    if (v.first === "APPROVE" && !v.contradictory) return { verdict: "APPROVE", calls, log };
    if (v.first === "APPROVE") {
      if (!retry) return { verdict: "FLAG", calls, log, reason: reason(" (contradictory APPROVE)"), ...riskLines(text) };
      log.push(`contradictory APPROVE (verdict words in an approval): ${again}`);
      ask = `${prompt}\n\n${CLARIFY}`;
      held = reason(" (contradictory APPROVE)");
      continue;
    }
    let g: ReturnType<Grounding> | undefined;
    try {
      g = opts.ground(text);
    } catch {
      // A grounding check that fails gives no label and no retry: the FLAG stands.
    }
    if (retry && g === "NOQUOTE") {
      log.push(`neither APPROVE nor FLAG: ${again}`);
      ask = prompt;
      if (first) held = reason();
      continue;
    }
    if (!first && held !== undefined) return { verdict: "FLAG", calls, log, reason: held };
    return { verdict: "FLAG", calls, log, reason: reason(g === "UNGROUNDED" ? " (ungrounded)" : ""), ...riskLines(text), ...(first ? {} : { empty: true, ...(left !== undefined && opts.left!() <= 0 ? { spent: true } : {}) }) };
  }
}
