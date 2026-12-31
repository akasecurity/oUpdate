// OUP-914 point 11 and the status file's free texts. The file is readable by every local account, so a failure's line is
// never a tool's line: a cause is recognized and said in oUpdate's own words, with only values the run itself holds;
// anything else is null. Reasons, reviewer findings and claim texts are free text and go through plainLine.

import { failureTail } from "./failure-tail.ts";
import { clean } from "./freshness.ts";
import { stripTerminal } from "../review.ts";

/** What a run saw of a failure: a text to recognize a cause in, a sentence of our own, or the limit a command ran past. */
export type FailNote = string | { fixed: string } | { timedOutMs: number };

const LINES = /^\s*(?:Error\b|error[: ]|fatal:|npm (?:error|ERR!) |curl: \()|no space left|permission denied|operation not permitted/i;

/** The lines of a command's output a cause is looked for in: its error lines, stderr first. */
export function errorLines(res: { out?: string; err?: string }): string {
  return `${res.err ?? ""}\n${res.out ?? ""}`.split("\n").filter((l) => LINES.test(l)).slice(0, 20).join("\n");
}

const CAUSES: [RegExp, string][] = [
  [/no space left on device|\bENOSPC\b/i, "no space left on device"],
  [/it seems there is already an? |(?:target|file) .{0,300}already exists|\bEEXIST\b/i, "a program is already at the target"],
  [/permission denied|operation not permitted|\bEACCES\b|\bEPERM\b/i, "permission denied"],
  [/could not resolve host|\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH)\b|network is (?:unreachable|down)|failed to connect|curl: \((?:6|7|28|35|56)\)/i, "network unreachable"],
  [/sha-?256 mismatch|checksum(?: does not match| mismatch)|\bEINTEGRITY\b/i, "the download did not match its checksum"],
  [/\b(?:E)?404\b|no available formula/i, "the download or package was not found"],
  [/another active homebrew|already locked|another .{0,40}process is already/i, "another install held a lock"],
  [/a (?:terminal|password) is required|^sudo: /im, "it needs an administrator password"],
  [/\bERESOLVE\b/, "its dependencies conflict"],
];

function causeOf(said: string): string | null {
  const back = /not (?:been )?(?:rolled|put) back/i.test(said) ? " (not rolled back)" : /rolled back|put back|is back/i.test(said) ? " (rolled back)" : "";
  // The health check and the reviewed-files check come first: their notes can quote a tool.
  if (/health check failed|not healthy|unhealthy/i.test(said)) return `not healthy after restart${back}`;
  if (/installed files differ from the reviewed/i.test(said)) return `the installed files were not the reviewed ones${back}`;
  const found = CAUSES.find(([re]) => re.test(said));
  if (found) return found[1];
  return /\btimed out\b|\btimeout\b/i.test(said) ? "timed out" : null;
}

const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;

/** The one line the status file gives for a failure; null when the cause is not one we know. */
export function failureText(note: FailNote | undefined): string | null {
  if (note === undefined) return null;
  if (typeof note === "string") return causeOf(note);
  if ("fixed" in note) return note.fixed;
  return `timed out after ${note.timedOutMs < 60_000 ? count(Math.round(note.timedOutMs / 1000), "second") : count(Math.round(note.timedOutMs / 60_000), "minute")}`;
}

/** Every terminal sequence: a string one (OSC, DCS ...), a CSI (7- or 8-bit), one with intermediates (ESC ( B), and any two-byte escape. */
const SEQUENCES = /(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]+[0-~]|\x1b[0-~]/g;
/** Token prefixes, wherever they stand: a code or a letter in front must not hide one. */
const TOKENS = /(?:gh[pousr]_|github_pat_|glpat-|xox[abprs]-|AKIA|ASIA)[A-Za-z0-9_-]{8,}|(?:npm_|hf_)[A-Za-z0-9]{8,}|(?<![A-Za-z])sk-[A-Za-z0-9_-]{8,}/g;
/** A URL's user and password, a "/" in the password included. */
const USERINFO = /\/\/[^\s/@:"'<>]*:[^\s"'<>]*@/g;

/**
 * A free text as one safe line: terminal sequences and control characters are removed first (they would hide a token
 * from the masks), then tokens and URL passwords, then failureTail's strict masks, those for text a command printed.
 */
export function plainLine(text: string): string {
  const bare = stripTerminal(text.replace(SEQUENCES, "").replace(/[\t\r\n\u2028\u2029]+/g, " ").replace(/[\x00-\x1f\x7f-\x9f]/g, ""));
  return clean(failureTail(bare.replace(USERINFO, "//").replace(TOKENS, "…"))[0] ?? "");
}
