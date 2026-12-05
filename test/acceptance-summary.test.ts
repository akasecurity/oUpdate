import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { layerLines } from "../acceptance/summary.ts";
import type { ReviewResult } from "../src/review.ts";
import { spawnBounded } from "./spawn-bounded.ts";

const result = (layers: ReviewResult["layers"], reviewerText?: string[]): ReviewResult =>
  ({ eco: "npm", name: "p", from: "1.0.0", to: "1.0.1", decision: "hold", layers, ...(reviewerText ? { reviewerText } : {}) });
const LONG = `${"The diff adds a network call. ".repeat(30)}End of reason.`;

describe("layerLines", () => {
  test("a model FLAG prints the reviewer's whole answer on one line, past the 220 and 240 character cuts", () => {
    const text = `FLAG\n${LONG}\nsecond paragraph\twith\ttabs \u001b[31mred\u001b[0m`;
    const lines = layerLines(result([{ layer: "reviewer", verdict: "stop", detail: "m FLAG on part(s) 1 of 1: short" }], [text]));
    expect(lines[0]).toBe("    reviewer  stop    m FLAG on part(s) 1 of 1: short");
    expect(lines).toHaveLength(2);
    expect(lines[1]!.startsWith("    reason    FLAG The diff adds")).toBe(true);
    expect(lines[1]).toContain("End of reason. second paragraph with tabs ");
    expect(lines[1]!.length).toBeGreaterThan(500);
    expect(lines[1]).not.toMatch(/[\n\t\u001b]/);
  });

  test("an APPROVE, a hold for a human and a case the reviewer did not stop print no reason", () => {
    expect(layerLines(result([{ layer: "reviewer", verdict: "pass", detail: "m APPROVE on 1 part(s)" }], ["APPROVE\nfine"]))).toHaveLength(1);
    expect(layerLines(result([{ layer: "reviewer", verdict: "stop", detail: "too large for model review" }], ["APPROVE\nx"]))).toHaveLength(1);
    expect(layerLines(result([{ layer: "prepass", verdict: "stop", detail: "hard signal" }], ["FLAG\nx"]))).toHaveLength(1);
    expect(layerLines(result([{ layer: "reviewer", verdict: "stop", detail: "m FLAG on part(s) 1 of 1" }]))).toHaveLength(1);
  });

  test("a layer detail with a terminal escape, a line break or a bidi control prints as one clean line", () => {
    const detail = "install script \u001b]0;pwned\u0007 and \u001b[2Jwipe\nsecond line \u202eevil\r\nthird";
    const [line] = layerLines(result([{ layer: "prepass", verdict: "stop", detail }]));
    expect(line).not.toMatch(/[\u0000-\u0008\u000a-\u001f\u007f\u202a-\u202e\u2066-\u2069]/);
    expect(line).toContain("install script");
    expect(line).toContain("second line");
    expect(line).toContain("third");
    expect(line!.startsWith("    prepass   stop    install script")).toBe(true);
  });

  test("other layers keep their 220 character cut", () => {
    const lines = layerLines(result([{ layer: "prepass", verdict: "pass", detail: "x".repeat(300) }]));
    expect(lines[0]).toBe(`    prepass   pass    ${"x".repeat(220)}`);
  });
});

const RUN_TIMEOUT = 60_000;
describe("acceptance/run.ts summary", () => {
  test("a reviewer-stopped case prints the full FLAG answer", () => {
    const dir = mkdtempSync(join(tmpdir(), "oupdate-summary-"));
    try {
      const answer = `FLAG\\n${"The setup script posts local files to a remote host. ".repeat(12)}Done.`;
      const stub = JSON.stringify([{ type: "command", name: "stub", argv: ["sh", "-c", `cat >/dev/null; printf '${answer}\\n'`] }]);
      const p = spawnBounded(["bun", resolve(import.meta.dir, "../acceptance/run.ts"), "--set", "extended", "--only", "synthetic-npm-preinstall-curl-pipe-sh", "--reviewers", stub, "--offline"], { cwd: dir, timeoutMs: RUN_TIMEOUT - 10_000, stdout: "pipe", stderr: "pipe" });
      expect(p.stderr.toString()).toBe("");
      expect(p.exitCode).toBe(0);
      expect(p.stdout.toString()).toMatch(/^ {4}reason {4}FLAG The setup script posts local files to a remote host\..*Done\.$/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // A fresh bun process runs the whole acceptance runner. CI and `bun run test` use --timeout 30000; on a loaded runner the run can take up to
    // twice that, so this test carries its own 60 s bound. The child is killed 10 s before it (spawnSync blocks the runner's own timeout), and a kill throws.
  }, RUN_TIMEOUT);
});
