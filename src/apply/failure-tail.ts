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
      const masked = maskLine(clean, false);
      return [...masked].slice(0, width).join("");
    })
    .filter(Boolean)
    .slice(-TAIL_LINES);
}

/**
 * The masks of failureTail on their own, line by line, for text that is not to be cut, trimmed or joined (a usage text, the indentation of a log line): URL
 * credentials, bearer and digest values, an Authorization or cookie header, `--token <value>` flags, key=value secrets and token-looking values.
 * `own` is for a line that may be one oUpdate wrote itself, mostly `<package>: <words>` or `<package>=<version>` (a formula named libsecret, a cask named cookie), and it
 * masks less: a secret word glued to letters before it is a name there, not a key (the key is the word alone, or after "_" or "."; in quotes any key); after a hyphen
 * (git-secret, wifi-password) it is a key only when its value is not plain (NAME_VALUE: a word, a short number, a count, a version stay whole);
 * a URL keeps its query and fragment (only its user:password goes); a Cookie header needs a value of its own (name=value, or a token of 12 or more characters); a bearer or basic value is masked from 12 characters on, and not after a hyphen (pdfsam-basic); a cookie value that starts with / is a path, not a token; and a token
 * prefix (sk-, ghp_ ...) does not start after a hyphen (openssh-sk-provider). Without `own` (an error's text, failureTail) none of these exceptions applies.
 */
export function maskSecrets(text: string, own = false): string {
  return text.split("\n").map((l) => maskLine(l, own)).join("\n");
}
// A value of a name that ends in a secret word after a hyphen (git-secret, wifi-password, beid-token), in a line oUpdate wrote: a plain word (letters only, and a , ; or : after it), a short number (a count or seconds), a count such as 2(3 runs, or a dotted version.
const NAME_VALUE = /^(?:[A-Za-z]+[,;:]?|\d{1,3}|\d+\(.*|\d+(?:\.\d+)+\S*)$/;
/** A line oUpdate wrote: only the user:password before a URL's host goes (a link in a policy reason keeps its query and fragment; key=value and signature= are masked by the masks after this one). */
function userinfoOut(s: string): string {
  return s.split(/(\s+)/).map((tok) => tok.replace(/(:\/\/)[^/\s]*@/g, "$1")).join("");
}
function maskLine(clean: string, own: boolean): string {
  const bare = own ? `(?<![A-Za-z0-9])(?:[\\w-]{0,64}[_.-])?` : `\\b${NAME_LEAD}`;
  const pair = new RegExp(`(${bare})(${SECRET_NAME}["']?\\s*[:=]\\s*)(${QUOTED}|\\S+)`, "gi");
  const quoted = new RegExp(`(["'])${NAME_LEAD}${SECRET_NAME}\\1\\s*[:=]\\s*(?:${QUOTED}|\\S+)`, "gi");
  const keep = (m: string) => m.replace(/(?<=[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\S+)$/, "…");
  return (own ? userinfoOut(clean) : scrub(clean))
    // A scheme-less "//user:pass@host" (scrub reads "://" only): the credentials before the "@" go.
    .replace(/(?<=^|[\s"'`()/\[\]{}=,;<>@|!*\\])\/\/[^\s/]*@/g, "//")
    .replace(own ? /(?<![\w-])(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi : /\b(Bearer|Basic)\s+\S+/gi, "$1 …")
    .replace(/\bDigest\s+username=.*$/i, "Digest …")
    .replace(own ? /\b(Authorization|Set-Cookie)\s*:.*$/i : /\b(Authorization|Set-Cookie|Cookie)\s*:.*$/i, "$1: …")
    .replace(own ? /\b(Cookie)\s*:\s*(?:\S*=.*|[A-Za-z0-9._~+-][A-Za-z0-9._~+/-]{11,}.*)$/i : /(?!)/, "$1: …")
    .replace(new RegExp(`(--${NAME_LEAD}${SECRET_NAME}\\s+)\\S+`, "gi"), "$1…")
    .replace(pair, (m, lead: string, key: string, value: string) => (own && lead.endsWith("-") && NAME_VALUE.test(value) ? m : `${lead}${key}…`))
    .replace(own ? quoted : /(?!)/, keep)
    .replace(new RegExp(`\\b(${NAME_LEAD}signature=)[^&\\s]+`, "gi"), "$1…")
    .replace(own ? /(?<![A-Za-z0-9-])(?:gh[pousr]_|github_pat_|sk-|xox[abprs]-|glpat-|AKIA|ASIA)[A-Za-z0-9_-]{8,}/g : /\b(?:gh[pousr]_|github_pat_|sk-|xox[abprs]-|glpat-|AKIA|ASIA)[A-Za-z0-9_-]{8,}/g, "…");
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
