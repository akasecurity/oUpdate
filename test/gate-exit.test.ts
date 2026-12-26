// `oupdate gate` must not exit 0 when every gated PR ended pending for a reason that is not an ordinary wait (the reviewer was down the whole run, a forge error).
import { describe, expect, test } from "bun:test";
import { gateExitCode, gatePendingLine, runGate, type GatePull } from "../src/gate.ts";
import type { Forge, Pull } from "../src/adapters/forge/types.ts";
import type { ReviewResult } from "../src/review.ts";

const SRI = `sha512-${"X".repeat(86)}==`;
const LOCK = (v: string) => `{"lockfileVersion":1,"packages":{"yaml":["yaml@${v}","",{},"${SRI}"],}}`;
const FILES: Record<string, string> = { "b:bun.lock": LOCK("2.8.1"), "h1:bun.lock": LOCK("2.8.3") };

/** One bot PR with no verdict yet, so the gate reviews it. */
function forge(): Forge {
  const pr: Pull = { number: 1, headRef: "renovate/yaml", headSha: "h1", baseRef: "main", baseSha: "b", author: "renovate[bot]", headRepo: "o/r", baseRepo: "o/r" };
  return {
    self: async () => "gate",
    openPulls: async () => [pr],
    readFile: async (_r, sha, path) => FILES[`${sha}:${path}`],
    changedFiles: async () => ["bun.lock"],
    mergeBase: async (_r, p) => p.baseSha,
    branchSha: async () => "b",
    statusOf: async () => undefined,
    setStatus: async () => {},
    ownComment: async () => undefined,
    upsertComment: async () => {},
  };
}
const layerResult = (layer: string, verdict: "stop" | "error" | "pass"): ReviewResult => ({ eco: "npm", name: "yaml", from: "2.8.1", to: "2.8.3", decision: verdict === "pass" ? "land" : "hold", layers: [{ layer, verdict, detail: "x" }] }) as ReviewResult;
const pull = (state: GatePull["state"], results: ReviewResult[] = []): GatePull => ({ number: 7, state, results });

describe("gateExitCode", () => {
  test("a run whose reviewer threw for every PR ends pending and exits nonzero", async () => {
    // Fails on: gateExitCode (cli.ts exited 0 on `pulls.some(failure) ? 1 : 0`, so a reviewer that was down all run was a green run).
    const out = await runGate({ forge: forge(), repo: "o/r", review: async () => { throw new Error("reviewer down"); } });
    expect(out.map((p) => p.state)).toEqual(["pending"]);
    expect(gateExitCode(out)).toBe(3);
  });
  test("a forge error on a PR (pending, no results) counts the same", () => {
    expect(gateExitCode([pull("pending")])).toBe(3);
  });
  test("a PR held only by the cooldown is an ordinary wait: exit 0", () => {
    expect(gateExitCode([pull("pending", [layerResult("cooldown", "stop")])])).toBe(0);
  });
  test("a layer that errored makes it nonzero even beside a cooldown hold, when nothing else decided", () => {
    expect(gateExitCode([pull("pending", [layerResult("cooldown", "stop")]), pull("pending", [layerResult("reviewer", "error")])])).toBe(3);
  });
  test("a skipped PR (a verdict kept from an earlier run) beside a reviewer-error PR still exits 3: only the gated PRs count", () => {
    // Fails on: gateExitCode taking `pulls` instead of the gated list (a skipped PR is not pending, so `every` was false and the run exited 0).
    expect(gateExitCode([pull("skipped"), pull("pending", [layerResult("reviewer", "error")])])).toBe(3);
  });
  test("a PR whose lockfile cannot be read is pending with nothing decided, and says why instead of a forge error", async () => {
    // Fails on: the `undecided` mark on the unreadable-lockfile return in gate.ts (it was labeled a forge error).
    const f = forge();
    const bad: Forge = { ...f, readFile: async (_r, sha, path) => (sha === "h1" ? "{ not a lockfile" : FILES[`${sha}:${path}`]) };
    const out = await runGate({ forge: bad, repo: "o/r", review: async () => { throw new Error("must not be reached"); } });
    expect(out.map((p) => p.state)).toEqual(["pending"]);
    expect(gateExitCode(out)).toBe(3);
    expect(gatePendingLine(out)).toContain("nothing decided on #1 (lockfile unreadable)");
    expect(gatePendingLine(out)).not.toContain("forge error");
  });
  test("with --private-registry list and every change private, nothing is reviewed: nothing decided, named so", async () => {
    // Fails on: the `undecided` mark on the final return in gate.ts when only unreviewed (private) changes were found.
    const priv = (v: string) => `{"lockfileVersion":1,"packages":{"yaml":["yaml@${v}","https://registry.example.test/",{},"${SRI}"],}}`;
    const f = forge();
    const files: Record<string, string> = { "b:bun.lock": priv("2.8.1"), "h1:bun.lock": priv("2.8.3") };
    const out = await runGate({ forge: { ...f, readFile: async (_r, sha, path) => files[`${sha}:${path}`] }, repo: "o/r", privateRegistry: "list", review: async () => { throw new Error("must not be reached"); } });
    expect(out.map((p) => [p.state, p.results.length])).toEqual([["pending", 0]]);
    expect(gatePendingLine(out)).toContain("nothing decided on #1 (private registry list)");
  });
  test("a failure still exits 1, and beats a pending one", () => {
    expect(gateExitCode([pull("failure", [layerResult("scan", "stop")])])).toBe(1);
    expect(gateExitCode([pull("pending", [layerResult("reviewer", "error")]), pull("failure", [layerResult("scan", "stop")])])).toBe(1);
  });
  test("any PR that landed, or none gated, exits 0", () => {
    expect(gateExitCode([pull("success", [layerResult("scan", "pass")]), pull("pending", [layerResult("reviewer", "error")])])).toBe(0);
    expect(gateExitCode([])).toBe(0);
    expect(gateExitCode([pull("skipped")])).toBe(0);
  });
});

describe("gatePendingLine", () => {
  test("names how many PRs ended pending and why, so the run log says it", () => {
    const line = gatePendingLine([pull("pending", [layerResult("reviewer", "error")]), { number: 9, state: "pending", results: [] }]);
    expect(line).toBe("GATE PENDING: all 2 gated PRs ended pending and nothing was decided (reviewer error on #7, forge error on #9); exit 3");
  });
  test("one PR is singular", () => {
    expect(gatePendingLine([pull("pending")])).toBe("GATE PENDING: all 1 gated PR ended pending and nothing was decided (forge error on #7); exit 3");
  });
});
