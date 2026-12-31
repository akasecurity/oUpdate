// OUP-914 point 11: the one plain line the status file gives for a failure, from what the run saw. Command output can
// quote a credential, and the file is readable by every local account, so every line is masked.

import { maskSecrets } from "./failure-tail.ts";
import { clean } from "./freshness.ts";

/** The tool's first "Error" line, stderr first; undefined when it printed none. */
export function errorLine(res: { out: string; err: string }): string | undefined {
  return `${res.err}\n${res.out}`.split("\n").find((l) => /^\s*(?:Error\b|error[: ]|npm (?:error|ERR!) )/.test(l));
}

export const plainLine = (text: string) => clean(maskSecrets(text, true));
