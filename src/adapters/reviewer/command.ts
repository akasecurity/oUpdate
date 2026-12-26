// Reviewer that runs a configured command (argv, no shell) with the prompt on
// stdin and takes stdout as the review. Every review in one oupdate process starts
// in the same private directory, made once with mkdtemp (0700, unguessable, empty),
// so an agent CLI picks up no project files from wherever oupdate was started and
// nothing another user or an earlier process left behind. Sharing the cwd matters:
// an agent CLI puts the cwd in its system prompt, so a per-run directory would give
// each run its own prompt prefix and its own cache entry. The directory is never
// cleaned between runs (reviews can overlap) and is removed when the process exits.
// It runs through realExec: its own process group, which a stop (killLive) kills
// with everything else, and nothing starts once oupdate is stopping. Reviews run one
// at a time; a caller's time cap (opts.timeoutMs, a review budget) starts when review()
// is called, so time spent waiting behind another review counts against it, and a call
// whose cap runs out while it waits never starts its command.

import { noLocalLine } from "../../ident.ts";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ReviewerError, type Reviewer } from "../../review.ts";
import { checkReviewerName } from "./config-rules.ts";
import { isStopping, realExec } from "../../apply/exec.ts";

export const DEFAULT_TIMEOUT_MS = 600_000;

export interface CommandReviewerConfig {
  name: string;
  argv: string[];
  timeoutMs?: number;
  workRoot?: string;
}

const dirs = new Map<string, string>();

function reviewDir(root: string): string {
  let dir = dirs.get(root);
  if (!dir) {
    dir = mkdtempSync(join(root, "oupdate-review-"));
    dirs.set(root, dir);
    const d = dir;
    process.on("exit", () => {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {}
    });
  }
  return dir;
}

function empty(dir: string): void {
  for (const e of readdirSync(dir)) rmSync(join(dir, e), { recursive: true, force: true });
}

let turn: Promise<unknown> = Promise.resolve();

export function commandReviewer(cfg: CommandReviewerConfig): Reviewer {
  checkReviewerName(cfg.name);
  return {
    name: cfg.name,
    review(prompt, opts) {
      const deadline = opts?.timeoutMs !== undefined ? performance.now() + opts.timeoutMs : undefined; // monotonic, as in reviewUpdate
      const spent = () => new ReviewerError(`reviewer ${cfg.name}: time cap (${opts?.timeoutMs} ms) spent`, true, true);
      let gaveUp = false;
      const run = turn.then(async () => {
        if (isStopping()) throw new Error(`reviewer ${cfg.name} not started: oupdate is stopping`);
        if (gaveUp || (deadline !== undefined && deadline - performance.now() <= 0)) throw spent();
        const dir = reviewDir(cfg.workRoot ?? tmpdir());
        empty(dir);
        // The setup above is synchronous and can use up the cap: what is left is read after it, and none left, no spawn.
        const left = deadline === undefined ? undefined : deadline - performance.now();
        if (gaveUp || (left !== undefined && left <= 0)) throw spent();
        const own = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const capped = left !== undefined && left < own;
        try {
          const r = await realExec(cfg.argv, { cwd: dir, stdin: prompt, timeoutMs: capped ? left : own });
          if (r.timedOut) throw capped ? spent() : new ReviewerError(`reviewer ${cfg.name} timed out`, false, false, "timeout");
          if (r.rc !== 0) throw new Error(`reviewer ${cfg.name} exit ${r.rc}: ${noLocalLine(r.err.trim()).slice(0, 300)}`);
          return r.out;
        } finally {
          // Best effort: a reviewer still writing during its kill grace can make this throw, which must not mask the result.
          try {
            empty(dir);
          } catch {}
        }
      });
      turn = run.catch(() => {});
      if (deadline === undefined) return run;
      // The cap also bounds the wait in the queue: when it fires first the caller gets the capped error now.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cap = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          gaveUp = true;
          reject(spent());
        }, Math.ceil(Math.max(0, deadline - performance.now()))); // rounded up: the timer truncates a fraction
      });
      return Promise.race([run, cap]).finally(() => clearTimeout(timer));
    },
  };
}
