// OUP-914 point 11: the one plain line the status file gives for a failure, from what the run saw. Command output can
// quote a credential, and the file is readable by every local account, so every free text in it goes through plainLine.

import { failureTail } from "./failure-tail.ts";
import { clean } from "./freshness.ts";

/** The tool's first "Error" line, stderr first; undefined when it printed none. */
export function errorLine(res: { out?: string; err?: string }): string | undefined {
  return `${res.err ?? ""}\n${res.out ?? ""}`.split("\n").find((l) => /^\s*(?:Error\b|error[: ]|npm (?:error|ERR!) )/.test(l));
}

/**
 * A free text as one safe line: terminal codes and control characters dropped first (they would hide a token from the
 * masks), then failureTail's strict masks, those for text a command printed.
 */
export const plainLine = (text: string) => clean(failureTail(text.replace(/[\r\n]+/g, " "))[0] ?? "");
