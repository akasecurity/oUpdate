import { scrub } from "../scrub-url.ts";
import { stripTerminal } from "../review.ts";

// The cleaner for text a command printed before it reaches a log, a record or the digest (moved out of run-brew.ts so a module that run-brew.ts imports can use it).
const TAIL_LINES = 5;
const TAIL_WIDTH = 200;
/** A line is cut to this many code points before any mask runs (stderr can be 1 MiB of one line; the masks must stay cheap). Far above TAIL_WIDTH: the text cut at TAIL_WIDTH is the masked text, so a secret that starts early and runs past the cap is masked to its end. */
const LINE_CAP = 2000;
// Whole escape sequences (CSI "ESC [ ... letter", OSC "ESC ] ... BEL|ST"); stripTerminal drops the controls that are left.
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?)/g;
const SECRET_WORDS = "token|secret|passw(?:or)?d|api[_-]?key|authorization";
const SECRET_NAME = `(?:${SECRET_WORDS})`;
// Where a line that the cap cut stops: its first URL (or "//") or secret word. The cap can remove the "@" that ends a URL's credentials or the quote that closes a secret's value, which the masks need to see; nothing after these points is shown.
const CAPPED_STOP = new RegExp(`//|${SECRET_WORDS}|signature`, "i");
// A name before the secret word is at most 64 characters: an unbounded run makes the scan quadratic on "a-a-a-...".
const NAME_LEAD = "[\\w-]{0,64}";
const QUOTED = `"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'`;
/** One redrawn frame of a line, cut, with terminal escapes and control characters dropped; a line the cap cut ends at its first URL or secret word. */
function cleanFrame(f: string): string {
  const cps = [...f.slice(0, LINE_CAP * 2 + 2)];
  const capped = cps.length > LINE_CAP;
  const text = stripTerminal(cps.slice(0, LINE_CAP).join("").replace(ANSI, "").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")).trim();
  const stop = capped ? CAPPED_STOP.exec(text) : null;
  return stop ? `${text.slice(0, stop.index + stop[0].length)}…` : text;
}
/**
 * The last lines of a failed command's stderr for the log: at most TAIL_LINES non-empty lines of TAIL_WIDTH characters (cut by
 * code point). A line redrawn with carriage returns (a progress bar) keeps its last frame that has text. Terminal escapes
 * and other control characters are dropped. Masked: URL credentials, bearer and digest values, `signature=<v>`, an Authorization or cookie
 * header to the end of the line, `--token <value>` flags, JSON or key=value secrets (quoted values may hold an escaped quote)
 * and token-looking values.
 */
export function failureTail(text: string, width = TAIL_WIDTH): string[] {
  return text
    .split("\n")
    .map((l) => {
      const frames = l.split("\r");
      for (let i = frames.length - 1; i >= 0; i--) {
        const clean = cleanFrame(frames[i]!);
        if (clean) return clean;
      }
      return "";
    })
    .map((clean) => {
      const masked = scrub(clean)
        // A scheme-less "//user:pass@host" (scrub reads "://" only): the credentials before the "@" go.
        .replace(/(?<=^|[\s"'`()/\[\]{}=,;<>@|!*\\])\/\/[^\s/]*@/g, "//")
        .replace(/\b(Bearer|Basic)\s+\S+/gi, "$1 …")
        .replace(/\bDigest\s+username=.*$/i, "Digest …")
        .replace(/\b(Authorization|Set-Cookie|Cookie)\s*:.*$/i, "$1: …")
        .replace(new RegExp(`(--${NAME_LEAD}${SECRET_NAME}\\s+)\\S+`, "gi"), "$1…")
        .replace(new RegExp(`\\b(${NAME_LEAD}${SECRET_NAME}["']?\\s*[:=]\\s*)(?:${QUOTED}|\\S+)`, "gi"), "$1…")
        .replace(new RegExp(`\\b(${NAME_LEAD}signature=)[^&\\s]+`, "gi"), "$1…")
        .replace(/\b(?:gh[pousr]_|github_pat_|sk-|xox[abprs]-|glpat-|AKIA|ASIA)[A-Za-z0-9_-]{8,}/g, "…");
      return [...masked].slice(0, width).join("");
    })
    .filter(Boolean)
    .slice(-TAIL_LINES);
}

/** Free text of a command as one piece of a note: the digest splits a note at ", " and "; ", and an unclosed bracket would join the next note to it. */
export const oneNote = (t: string) => t.split(/\s*[;,]\s*/).map((x) => x.replace(/[()]/g, "").trim()).filter(Boolean).join(" / ");

/** The most characters of what a step said that a note carries. */
export const SAID_MAX = 160;

/** What a command printed, for a log: its last lines through failureTail (stderr when it has words left after cleaning, else stdout). */
export const saidLines = (r: { out: string; err: string }): string[] => {
  const e = failureTail(r.err);
  return e.length ? e : failureTail(r.out);
};

/** What a command said as one piece of a note: the last line of saidLines that still has text after oneNote, cut by code point. "" when it printed nothing. */
export const saidNote = (r: { out: string; err: string }): string => {
  const t = saidLines(r).map(oneNote).filter(Boolean).at(-1) ?? "";
  return [...t].slice(0, SAID_MAX).join("");
};
