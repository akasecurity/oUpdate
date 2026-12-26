// Tailscale one host at a time (OUP-325): the config keys, the turn in the canary order, the verify and its record, and the hold in the apply run.
import { describe, expect, test } from "bun:test";
import { parseApplyConfig } from "../../src/apply/config.ts";
import type { Exec } from "../../src/apply/exec.ts";
import { realFs } from "../../src/apply/fs.ts";
import { psStartTime } from "../../src/apply/owner-waiter.ts";
import { baseVersion, sameVersion } from "../../src/apply/tailscale-verify.ts";
import { busyCheck, DEFAULT_CANARY_ORDER, recordDir, isTailscaleCask, parseSweepList, readSweep, recordName, recordPath, sweepTurn, turnFor, verifyPeers } from "../../src/apply/tailscale-sweep.ts";
import { ATTEMPTS, KILL_GRACE_MS, maxVerifyMs, parseArgs, PEER_PICK, PING_TIMEOUT_MS, RETRY_WAIT_MS, runCommand, SETTLE_MS, STATUS_TIMEOUT_MS, verify, type Run } from "../../src/apply/tailscale-verify.ts";
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { ownerGate, rollbackRestartOpts } from "../../src/apply/run-release.ts";
import { brewView, failOptLink, installedAbove, invalidateRecord, loadPending, pruneOlderKegs, rollback, runCheck, staleSweepRecords, type ReleaseEnv } from "../../src/apply/release-checks.ts";
import { TAILSCALE_LABELS } from "../../src/apply/restart-gate.ts";
import { renderDigest } from "../../src/host/digest.ts";
import { applyHost, fakeHost, fakeTypeB, testConfig } from "./host-fixture.ts";
import { scripted } from "./helpers.ts";
import { ROW_TIMEOUT_MS } from "../machine-speed.ts";

const cfg = (apply: Record<string, unknown>) => JSON.stringify({ apply });
/** Canary first; host-h and host-i are not in it. */
const ORDER = ["host-a", "host-b", "host-c", "host-d", "host-e", "host-f", "host-g"];
const ok = (...hosts: string[]) => new Map(hosts.map((h) => [h, "verified" as const]));

describe("config keys", () => {
  test("defaults: tailscale is risky, no order is built in, and tailscale gets the built-in verify", () => {
    expect(DEFAULT_CANARY_ORDER).toEqual([]);
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", host: "host-b" }), "host-b").tailscaleCanaryOrder).toEqual([]);
    const c = parseApplyConfig(cfg({ stateDir: "/state.test", host: "host-b", tailscaleCanaryOrder: ORDER }), "host-b");
    expect(c.riskyKeepPrevious).toEqual(["tailscale"]);
    expect(c.tailscaleCanaryOrder).toEqual(ORDER);
    const check = c.releaseChecks!.find((r) => r.formula === "tailscale")!;
    expect(check.command.slice(2)).toEqual(["--host", "host-b", "--state", "/state.test", "--peers", "host-c,host-d"]);
    expect(check.command[1]!.endsWith("/tailscale-verify.ts")).toBe(true);
    // The verify retries inside itself, so the record is written once, from its final verdict.
    expect(check.retries).toBe(0);
    expect(check.builtin).toBe(true);
  });
  test("tailscaleVerify replaces the local ping after `--`, and an own releaseChecks entry for tailscale is refused while it is a risky package", () => {
    const c = parseApplyConfig(cfg({ stateDir: "/state.test", host: "host-a", tailscaleVerify: ["/opt/x/ping-from-peer", "host-a"] }), "host-a");
    expect(c.releaseChecks![0]!.command.slice(-3)).toEqual(["--", "/opt/x/ping-from-peer", "host-a"]);
    expect(() => parseApplyConfig(cfg({ stateDir: "/state.test", releaseChecks: [{ formula: "homebrew/core/tailscale", command: ["/opt/x/own"] }] }), "host-a")).toThrow("tailscale is a risky package, so its check is the built-in verify");
    const own = parseApplyConfig(cfg({ stateDir: "/state.test", riskyKeepPrevious: [], releaseChecks: [{ formula: "homebrew/core/tailscale", command: ["/opt/x/own"] }] }), "host-a");
    expect(own.releaseChecks!.map((r) => r.command)).toEqual([["/opt/x/own"]]);
  });
  test("bad values are refused at load with the key named", () => {
    const bad = (o: Record<string, unknown>) => () => parseApplyConfig(cfg({ stateDir: "/state.test", ...o }), "h");
    expect(bad({ tailscaleCanaryOrder: [] })).toThrow("tailscaleCanaryOrder must be a non-empty array");
    expect(bad({ tailscaleCanaryOrder: ["a", "a"] })).toThrow("tailscaleCanaryOrder lists a host twice");
    expect(bad({ tailscaleCanaryOrder: ["a b"] })).toThrow("is not a host name");
    expect(bad({ riskyKeepPrevious: ["tailscale", "tailscale"] })).toThrow("riskyKeepPrevious lists a package twice");
    expect(bad({ riskyKeepPrevious: ["tailscale", "homebrew/core/tailscale"] })).toThrow("riskyKeepPrevious lists a package twice");
    expect(bad({ riskyKeepPrevious: ["gadget"] })).toThrow("riskyKeepPrevious: gadget needs a releaseChecks entry");
    expect(bad({ tailscaleSweepRead: ["relative"] })).toThrow("tailscaleSweepRead must be an argv");
    expect(bad({ tailscaleVerify: [] })).toThrow("tailscaleVerify must be an argv");
    expect(bad({ tailscaleBusyCheck: ["relative", "--x"] })).toThrow("tailscaleBusyCheck must be an argv");
    expect(bad({ tailscaleBusyCheck: [] })).toThrow("tailscaleBusyCheck must be an argv");
    // A busy check with tailscale not a risky package would gate nothing: refused, never silently unchecked.
    expect(bad({ riskyKeepPrevious: [], tailscaleBusyCheck: ["/opt/x/busy"] })).toThrow("tailscaleBusyCheck is set but tailscale is not in riskyKeepPrevious");
    // A deferred service that would match tailscaled is handed to its own waiter, which the busy check never reaches: refused.
    const svc = (name: string) => ({ name, waiter: "/opt/x/waiter", holdFile: "/h", quarantineFile: "/q", outcomeFile: "/o", restartLog: "/r" });
    for (const name of ["tailscale", "tailscaled", "scale"]) expect(bad({ tailscaleBusyCheck: ["/opt/x/busy"], deferred: [svc(name)] })).toThrow(`deferred service ${name} would match tailscaled`);
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", tailscaleBusyCheck: ["/opt/x/busy"], deferred: [svc("ollama")] }), "h").deferred.map((d) => d.name)).toEqual(["ollama"]);
    // A listed `label` that is a Tailscale daemon's reaches the waiter the same way (OUP-710).
    // Fails on: config.ts `tsLabel` refusal removed: { name: "vpn", label: "homebrew.mxcl.tailscale" } loaded, and the daemon went to a waiter the busy check never gates.
    for (const label of ["homebrew.mxcl.tailscale", "sh.brew.tailscale", "com.tailscale.tailscaled"]) expect(bad({ tailscaleBusyCheck: ["/opt/x/busy"], deferred: [{ ...svc("vpn"), label }] })).toThrow("deferred[0].label names a Tailscale daemon's label");
    expect(bad({ tailscaleBusyCheck: ["/opt/x/busy"], deferred: [{ ...svc("ollama"), label: ["com.vendor.ok", "sh.brew.tailscale"] }] })).toThrow("deferred[0].label names a Tailscale daemon's label");
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", tailscaleBusyCheck: ["/opt/x/busy"], deferred: [{ ...svc("ollama"), label: "com.vendor.ok" }] }), "h").deferred[0]!.label).toEqual(["com.vendor.ok"]);
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", deferred: [{ ...svc("vpn"), label: "homebrew.mxcl.tailscale" }] }), "h").deferred[0]!.label).toEqual(["homebrew.mxcl.tailscale"]);
    expect(bad({ riskyKeepPrevious: 5 })).toThrow("riskyKeepPrevious must be an array");
  });
  test("tailscaleBusyCheck is kept as given; absent, the config has no busy check", () => {
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", tailscaleBusyCheck: ["/opt/x/busy", "--local"] }), "h").tailscaleBusyCheck).toEqual(["/opt/x/busy", "--local"]);
    expect(parseApplyConfig(cfg({ stateDir: "/state.test" }), "h").tailscaleBusyCheck).toBeUndefined();
  });
  test("a risky package other than tailscale needs and keeps its own check; [] turns the list off", () => {
    const c = parseApplyConfig(cfg({ stateDir: "/state.test", riskyKeepPrevious: ["gadget"], releaseChecks: [{ formula: "gadget", command: ["/opt/x/check"] }] }), "h");
    expect(c.releaseChecks!.map((r) => r.formula)).toEqual(["gadget"]);
    expect(parseApplyConfig(cfg({ stateDir: "/state.test", riskyKeepPrevious: [] }), "h").releaseChecks).toBeUndefined();
  });
});

describe("the turn in the canary order", () => {
  test("verifyPeers: the next two hosts, wrapping; none for a host not in the order", () => {
    expect(verifyPeers(ORDER, "host-a")).toEqual(["host-b", "host-c"]);
    expect(verifyPeers(ORDER, "host-f")).toEqual(["host-g", "host-a"]);
    expect(verifyPeers(ORDER, "host-g")).toEqual(["host-a", "host-b"]);
    expect(verifyPeers(ORDER, "host-h")).toEqual([]);
    expect(verifyPeers(["a", "b"], "a")).toEqual(["b"]);
  });
  test("parseSweepList: `host version` is verified, `host version failed` is failed, a line for another version is skipped, garbage is no answer", () => {
    expect(parseSweepList("host-a 1.80.2\nhost-b 1.80.2 verified\nhost-c 1.80.2 failed\n", "1.80.2")).toEqual(new Map([["host-a", "verified"], ["host-b", "verified"], ["host-c", "failed"]]));
    expect(parseSweepList("host-a 1.80.2\nhost-a 1.80.2 failed\nhost-a 1.80.2 verified", "1.80.2")!.get("host-a")).toBe("failed");
    expect(parseSweepList("", "1.80.2")).toEqual(new Map());
    // A stale line (another version) never counts for this one, and a failed one for another version never stops it.
    expect(parseSweepList("host-a 1.78.0\nhost-b 1.78.0 failed\nhost-c 1.80.2", "1.80.2")).toEqual(new Map([["host-c", "verified"]]));
    // A line with no version (the old `host-a verified`) cannot authorize anything.
    expect(parseSweepList("host-a verified", "1.80.2")).toEqual(new Map());
    expect(parseSweepList("host-a", "1.80.2")).toBeUndefined();
    expect(parseSweepList("host-a 1.80.2 maybe", "1.80.2")).toBeUndefined();
    expect(parseSweepList("<html>", "1.80.2")).toBeUndefined();
    expect(parseSweepList("host-a 1.80.2 verified extra", "1.80.2")).toBeUndefined();
  });
  test("recordName: two versions never share a file name, and the name has no separator", () => {
    const vs = ["1.80.2", "1.80/2", "1.80_2", "1.80:2", "1.80_2f2", "1.80/2", "é", "e\u0301", "..", "a b"];
    const names = vs.map(recordName);
    expect(new Set(names).size).toBe(new Set(vs).size);
    for (const n of names) expect(/^[A-Za-z0-9._+-]+\.json$/.test(n)).toBe(true);
    expect(recordName("1.80/2")).not.toBe(recordName("1.80_2"));
    expect(recordName("1.80.2")).toBe("1.80.2.json");
    // A lone low surrogate is a name of its own, not U+FFFD (fails at tailscale-sweep.ts `cp <= 0xdfff` if the range stops at 0xdbff and low surrogates take the Buffer path).
    expect(recordName("1.0\uDC00")).not.toBe(recordName("1.0\uFFFD"));
    expect(recordName("1.0\uD800")).not.toBe(recordName("1.0\uFFFD"));
  });
  test("isTailscaleCask: the app, bare or tap-qualified; nothing else", () => {
    expect(["tailscale", "tailscale-app", "homebrew/cask/tailscale-app"].map(isTailscaleCask)).toEqual([true, true, true]);
    expect(["tailscaled", "tailscale-extra"].map(isTailscaleCask)).toEqual([false, false]);
  });
  test("the first host goes with no record; a host not in the order, host-h and host-i included, is refused", () => {
    expect(turnFor("host-a", ORDER, undefined, false)).toEqual({ go: true });
    for (const h of ["host-h", "host-i", "unknown"]) expect(turnFor(h, ORDER, ok(...ORDER), true)).toEqual({ go: false, why: `host ${h} is not in tailscaleCanaryOrder (refused)` });
  });
  test("with no reader only the first host may upgrade: every other host waits for the one before it", () => {
    expect(turnFor("host-b", ORDER, undefined, false)).toEqual({ go: false, why: "waiting for host-a: tailscaleSweepRead not set" });
    expect(turnFor("host-g", ORDER, undefined, false).why).toBe("waiting for host-f: tailscaleSweepRead not set");
  });
  test("a host the reader could not reach is named in the reason; one that only has no record yet is not said to be unreachable", () => {
    // Fails on: the unanswered line of parseSweepList and the missing-host reason of turnFor (tailscale-sweep.ts).
    const read = parseSweepList(`host-a 1.80.2\nhost-b 1.80.2 unanswered\n`, "1.80.2");
    expect(read?.get("host-b")).toBe("unanswered");
    expect(turnFor("host-c", ORDER, read, true)).toEqual({ go: false, why: "cannot read host-b (no answer)", unreadable: true });
    expect(turnFor("host-c", ORDER, parseSweepList("host-a 1.80.2\n", "1.80.2"), true)).toEqual({ go: false, why: "waiting for host-b" });
    // Every such host before this one is named with its reason; one after it changes nothing.
    const two = parseSweepList("host-a 1.80.2 unanswered:timeout\nhost-b 1.80.2 unanswered:login-failed\nhost-d 1.80.2 unanswered\n", "1.80.2");
    expect(turnFor("host-c", ORDER, two, true).why).toBe("cannot read host-a (timeout) and host-b (login-failed)");
    expect(turnFor("host-b", ORDER, parseSweepList("host-a 1.80.2\nhost-c 1.80.2 unanswered:timeout\n", "1.80.2"), true)).toEqual({ go: true });
    // A record that was read says more than a line that says it was not, in either order.
    expect(turnFor("host-c", ORDER, parseSweepList("host-a 1.80.2 unanswered\nhost-a 1.80.2\nhost-b 1.80.2\nhost-b 1.80.2 unanswered\n", "1.80.2"), true)).toEqual({ go: true });
    for (const bad of ["unanswered:", "unanswered:Bad_Reason", `unanswered:${"x".repeat(33)}`]) expect(parseSweepList(`host-a 1.80.2 ${bad}\n`, "1.80.2"), bad).toBeUndefined();
    // A failed host before it still stops the sweep first.
    expect(turnFor("host-d", ORDER, parseSweepList("host-a 1.80.2 failed\nhost-b 1.80.2 unanswered\nhost-c 1.80.2\n", "1.80.2"), true).why).toBe("the sweep stopped at host-a: its verify failed");
  });
  test("a reader that gave no answer is not our turn", () => {
    expect(turnFor("host-b", ORDER, undefined, true)).toEqual({ go: false, why: "waiting for host-a: tailscaleSweepRead gave no answer" });
  });
  test("every host before it must be verified: the first missing one is named", () => {
    expect(turnFor("host-b", ORDER, ok("host-a"), true)).toEqual({ go: true });
    expect(turnFor("host-c", ORDER, ok("host-a"), true)).toEqual({ go: false, why: "waiting for host-b" });
    expect(turnFor("host-g", ORDER, ok("host-a", "host-b", "host-c", "host-d", "host-e"), true).why).toBe("waiting for host-f");
    expect(turnFor("host-g", ORDER, ok("host-a", "host-b", "host-c", "host-d", "host-e", "host-f"), true)).toEqual({ go: true });
    // A host after it being verified does not stand in for one before it.
    expect(turnFor("host-c", ORDER, ok("host-a", "host-e"), true).why).toBe("waiting for host-b");
  });
  test("a failed record stops every later host, named", () => {
    const failed = new Map([["host-a", "verified" as const], ["host-b", "failed" as const]]);
    for (const h of ["host-c", "host-d", "host-e", "host-f", "host-g"]) expect(turnFor(h, ORDER, failed, true)).toEqual({ go: false, why: "the sweep stopped at host-b: its verify failed" });
  });
  test("a failure at a host after this one does not stop it", () => {
    expect(turnFor("host-b", ORDER, new Map([["host-a", "verified" as const], ["host-c", "failed" as const]]), true)).toEqual({ go: true });
  });
  test("readSweep: a reader that fails, times out, prints too much or garbage is undefined, never a throw", async () => {
    const reader = (r: Partial<Awaited<ReturnType<Exec>>> | "throw"): Exec => async () => {
      if (r === "throw") throw new Error("spawn failed");
      return { rc: 0, out: "", err: "", ...r };
    };
    expect(await readSweep(reader({ out: "host-a 1.0\n" }), ["/x/read"], "1.0")).toEqual(ok("host-a"));
    expect(await readSweep(reader({ out: "host-a 0.9\n" }), ["/x/read"], "1.0")).toEqual(new Map());
    expect(await readSweep(reader({ rc: 1, out: "host-a 1.0\n" }), ["/x/read"], "1.0")).toBeUndefined();
    expect(await readSweep(reader({ timedOut: true, out: "host-a 1.0\n" }), ["/x/read"], "1.0")).toBeUndefined();
    expect(await readSweep(reader({ truncated: true, out: "" }), ["/x/read"], "1.0")).toBeUndefined();
    expect(await readSweep(reader({ out: "garbage line here now" }), ["/x/read"], "1.0")).toBeUndefined();
    expect(await readSweep(reader("throw"), ["/x/read"], "1.0")).toBeUndefined();
  });
  test("busyCheck: exit 0 is not busy (\"\"); a nonzero exit, a timeout or a check that cannot run is busy, with the reason, never a throw", async () => {
    const seen: Array<{ argv: string[]; timeoutMs?: number; tail?: boolean }> = [];
    const check = (r: Partial<Awaited<ReturnType<Exec>>> | "throw"): Exec => async (argv, opt) => {
      seen.push({ argv, timeoutMs: opt?.timeoutMs, tail: opt?.tail });
      if (r === "throw") throw new Error("spawn ENOENT");
      return { rc: 0, out: "", err: "", ...r };
    };
    expect(await busyCheck(check({}), ["/x/busy", "--local"])).toBe("");
    expect(seen[0]!.argv).toEqual(["/x/busy", "--local"]);
    expect(seen[0]!.timeoutMs).toBe(60_000);
    // A verbose check keeps its own exit status: the output is cut to its tail, never stopped (an untailed cut answers 125 and would hold every run).
    expect(seen[0]!.tail).toBe(true);
    expect(await busyCheck(check({ rc: 1, out: "2 jobs running\n" }), ["/x/busy"])).toBe("the busy check exited 1: 2 jobs running");
    expect(await busyCheck(check({ rc: 3 }), ["/x/busy"])).toBe("the busy check exited 3");
    expect(await busyCheck(check({ rc: 0, timedOut: true }), ["/x/busy"])).toBe("the busy check timed out");
    expect(await busyCheck(check({ rc: 127, err: "not found" }), ["/x/busy"])).toBe("the busy check exited 127: not found");
    expect(await busyCheck(check("throw"), ["/x/busy"])).toBe("the busy check could not run: spawn ENOENT");
  });
  test("sweepTurn runs the reader with the version appended, and only for a host that is not first", async () => {
    const seen: string[][] = [];
    const exec: Exec = async (argv) => (seen.push(argv), { rc: 0, out: "host-a 1.80.2\n", err: "" });
    expect(await sweepTurn({ exec, host: "host-b", order: ORDER, read: ["/x/read", "--fleet"], version: "1.80.2" })).toEqual({ go: true });
    expect(seen).toEqual([["/x/read", "--fleet", "1.80.2"]]);
    expect(await sweepTurn({ exec, host: "host-a", order: ORDER, read: ["/x/read"], version: "1.80.2" })).toEqual({ go: true });
    expect(await sweepTurn({ exec, host: "host-h", order: ORDER, read: ["/x/read"], version: "1.80.2" })).toEqual({ go: false, why: "host host-h is not in tailscaleCanaryOrder (refused)" });
    expect(seen.length).toBe(1);
  });
});

describe("the verify and its record", () => {
  // A status that names the version but did not finish, or was cut short, has not said which version runs.
  for (const [name, status] of [["exited non-zero", { rc: 1 }], ["was cut short", { rc: 0, cut: true }]] as const) {
    test(`before a custom verifier, a status that ${name} is no version: could not run, and the verifier is not asked (OUP-788)`, async () => {
      const ran: string[] = [];
      const run: Run = async (argv) => (ran.push(argv[0]!), argv[0] === "/x/custom" ? { rc: 0, out: "" } : { ...status, out: JSON.stringify({ Version: "1.80.2" }) });
      const code = await verify({ host: "host-a", state: "/state.test", peers: [], custom: ["/x/custom"] }, { run, version: "1.80.2", now: () => new Date(0), record: "pass", log: () => {}, sleep: async () => {}, write: async () => {}, remove: async () => {} });
      expect(code).toBe(2);
      expect(ran).not.toContain("/x/custom");
    });
  }
  const STATUS = (o: { BackendState?: string; Online?: boolean; Version?: string }) => JSON.stringify({ BackendState: o.BackendState ?? "Running", Version: o.Version ?? "1.80.2-t1a2b3c", Self: { Online: o.Online ?? true } });
  const harness = (answers: Record<string, { rc: number | undefined; out?: string }>, version: string | null = "1.80.2") => {
    const ran: string[] = [];
    const writes: [string, string][] = [];
    const removed: string[] = [];
    const slept: number[] = [];
    const run: Run = async (argv) => {
      ran.push(argv.join(" "));
      const a = answers[argv.slice(1).join(" ")] ?? answers[argv.join(" ")];
      return a ? { rc: a.rc, out: a.out ?? "" } : { rc: 1, out: "" };
    };
    return { ran, writes, removed, slept, deps: { run, version: version ?? undefined, now: () => new Date("2026-11-27T12:00:00Z"), write: async (_d: string, p: string, t: string) => void writes.push([p, t]), remove: async (p: string) => void removed.push(p), sleep: async (ms: number) => void slept.push(ms), log: () => {} } };
  };
  const args = { host: "host-b", state: "/state.test", peers: ["host-c", "host-d"] };
  test("running, self online and every peer answering: exit 0 and a verified record", async () => {
    const h = harness({ "status --json": { rc: 0, out: STATUS({}) }, "ping --c 3 --until-direct=false host-c": { rc: 0 }, "ping --c 3 --until-direct=false host-d": { rc: 0 } });
    expect(await verify(args, h.deps)).toBe(0);
    expect(h.writes).toEqual([[recordPath("/state.test", "1.80.2"), `${JSON.stringify({ host: "host-b", version: "1.80.2", status: "verified", at: "2026-11-27T12:00:00.000Z" })}\n`]]);
  });
  test("a stopped backend, an offline self or every peer silent: exit 1 and a failed record", async () => {
    for (const h of [
      harness({ "status --json": { rc: 0, out: STATUS({ BackendState: "Stopped" }) } }),
      harness({ "status --json": { rc: 0, out: STATUS({ Online: false }) }, "ping --c 3 --until-direct=false host-c": { rc: 0 }, "ping --c 3 --until-direct=false host-d": { rc: 0 } }),
      harness({ "status --json": { rc: 0, out: STATUS({}) }, "ping --c 3 --until-direct=false host-c": { rc: 1 }, "ping --c 3 --until-direct=false host-d": { rc: 1 } }),
    ]) {
      expect(await verify(args, h.deps)).toBe(1);
      expect(JSON.parse(h.writes[0]![1]).status).toBe("failed");
    }
  });
  test("a pong that came through a relay is an answer: the CLI exits 1 for it unless --until-direct=false is given, and the verify gives it", async () => {
    // Fails on: the ping argv of tailscale-verify.ts localReach lacking --until-direct=false (the fake CLI, like the real one, exits 1 "direct connection not established" after a relayed pong).
    const pings: string[][] = [];
    const cli: Run = async (argv) => {
      if (argv[1] === "status") return { rc: 0, out: STATUS({}) };
      pings.push(argv);
      const direct = argv.includes("--until-direct=false");
      return { rc: direct ? 0 : 1, out: "pong from host-c via DERP(example) in 41ms\n" };
    };
    const deps = { ...harness({}).deps, run: cli };
    expect(await verify(args, deps)).toBe(0);
    expect(pings[0]).toEqual([expect.any(String), "ping", "--c", "3", "--until-direct=false", "host-c"]);
    // No answer at all stays a failure, with the flag as without it.
    const silent: Run = async (argv) => (argv[1] === "status" ? { rc: 0, out: STATUS({}) } : { rc: 1, out: "no reply\n" });
    expect(await verify(args, { ...deps, run: silent })).toBe(1);
  });
  test("one peer answering is enough: the second is pinged only after the first failed, and one silent peer does not fail a healthy host", async () => {
    const first = harness({ "status --json": { rc: 0, out: STATUS({}) }, "ping --c 3 --until-direct=false host-c": { rc: 0 } });
    expect(await verify(args, first.deps)).toBe(0);
    expect(first.ran.some((l) => l.endsWith("ping --c 3 --until-direct=false host-d"))).toBe(false);
    const second = harness({ "status --json": { rc: 0, out: STATUS({}) }, "ping --c 3 --until-direct=false host-c": { rc: 1 }, "ping --c 3 --until-direct=false host-d": { rc: 0 } });
    expect(await verify(args, second.deps)).toBe(0);
    expect(JSON.parse(second.writes[0]![1]).status).toBe("verified");
  });
  test("a hung or failing local tailscale is a failed reach (exit 1, rollback); only one that cannot be started is could-not-run (exit 2)", async () => {
    const hung = harness({ "status --json": { rc: 124 } });
    expect(await verify(args, hung.deps)).toBe(1);
    expect(JSON.parse(hung.writes[0]![1]).status).toBe("failed");
    const ping = harness({ "status --json": { rc: 0, out: STATUS({}) }, "ping --c 3 --until-direct=false host-c": { rc: 124 }, "ping --c 3 --until-direct=false host-d": { rc: 124 } });
    expect(await verify(args, ping.deps)).toBe(1);
    const garbage = harness({ "status --json": { rc: 0, out: "null" } });
    expect(await verify(args, garbage.deps)).toBe(1);
    const missing = harness({ "status --json": { rc: undefined } });
    expect(await verify(args, missing.deps)).toBe(2);
    const noPing = harness({ "status --json": { rc: 0, out: STATUS({}) }, "ping --c 3 --until-direct=false host-c": { rc: undefined } });
    expect(await verify(args, noPing.deps)).toBe(2);
    expect(noPing.writes).toEqual([]);
  });
  test("the real command runner: a hang is stopped (SIGTERM, then SIGKILL) and answers 124, a crash answers 128+signal, a flood is cut, only a command that cannot start has no code; each is the verify's exit 1 or 2", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tsrun-"));
    const pidFile = join(dir, "pid");
    // Ignores SIGTERM and sleeps: only the escalation to SIGKILL ends it.
    const hung = await runCommand(["sh", "-c", `echo $$ > ${pidFile}; trap '' TERM; sleep 30`], 200, 200);
    expect(hung.rc).toBe(124);
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
    expect((await runCommand(["sh", "-c", "kill -SEGV $$"], 5000)).rc).toBe(128 + 11);
    const flood = await runCommand(["sh", "-c", "yes | head -c 12000000"], 10_000);
    expect(flood.rc).toBe(0);
    expect(flood.cut).toBe(true);
    expect(flood.out.length).toBeLessThan(9 * 1024 * 1024);
    expect((await runCommand([join(dir, "missing")], 5000)).rc).toBeUndefined();
    // Through the verify: the commands the local reach runs are replaced by each of these.
    const as = (cmd: string[]): Run => (argv) => runCommand(argv[1] === "status" ? cmd : ["true"], argv[1] === "status" ? 150 : 5000, 100);
    const base = harness({});
    for (const [cmd, want] of [[["sh", "-c", "trap '' TERM; sleep 30"], 1], [["sh", "-c", "kill -SEGV $$"], 1], [["sh", "-c", "yes | head -c 12000000"], 1], [[join(dir, "missing")], 2]] as const) {
      expect(await verify(args, { ...base.deps, run: as([...cmd]), settleMs: 0, retryMs: 0 })).toBe(want);
    }
    // A ping that floods and exits 0 is no answer (status is fine): with every peer cut the reach fails, never passes. A signal other than the table's is 128 + its number.
    const goodStatus = JSON.stringify({ BackendState: "Running", Version: "1.80.2-tabc", Self: { Online: true } });
    const pingFlood: Run = (argv) => (argv[1] === "status" ? Promise.resolve({ rc: 0, out: goodStatus }) : runCommand(["sh", "-c", "yes | head -c 12000000"], 10_000));
    expect(await verify(args, { ...base.deps, run: pingFlood, settleMs: 0, retryMs: 0 })).toBe(1);
    expect((await runCommand(["sh", "-c", "kill -USR1 $$"], 5000)).rc).toBe(128 + constants.signals.SIGUSR1);
    // The limit is counted in bytes over the whole output: one byte past it, in the only chunk there is, is cut; exactly at it is not.
    const exact = await runCommand(["sh", "-c", "head -c 8388608 /dev/zero"], 10_000);
    expect([exact.rc, exact.cut]).toEqual([0, undefined]);
    const over = await runCommand(["sh", "-c", "head -c 8388609 /dev/zero"], 10_000);
    expect([over.rc, over.cut]).toEqual([0, true]);
    // A custom verifier that floods and exits 0 has not answered: failed, never verified.
    const custom = { ...args, custom: ["/x/verify"] };
    expect(await verify(custom, { ...base.deps, run: async () => ({ rc: 0, out: "", cut: true }), settleMs: 0, retryMs: 0 })).toBe(1);
    expect(await verify(custom, { ...base.deps, run: async () => ({ rc: 0, out: "" }), settleMs: 0, retryMs: 0 })).toBe(0);
    // Cut is a failed verify whatever the exit code (a crash, a timeout), not could-not-run.
    for (const rc of [2, 124, 139]) expect(await verify(custom, { ...base.deps, run: async () => ({ rc, out: "", cut: true }), settleMs: 0, retryMs: 0 })).toBe(1);
    // A leader that dies on SIGTERM while a member of its group ignores it and no longer holds the pipe: the group is still killed before the answer.
    const memberPid = join(dir, "member");
    const hung2 = await runCommand(["sh", "-c", `sh -c 'trap "" TERM; echo $$ > ${memberPid}; exec sleep 30' >/dev/null 2>&1 & wait`], 300, 200);
    expect(hung2.rc).toBe(124);
    expect(() => process.kill(Number(readFileSync(memberPid, "utf8")), 0)).toThrow();
    rmSync(dir, { recursive: true, force: true });
  }, 30_000);
  test("the verify's own bound is below the release check's timeout of 600 s, for the peers the config gives it", () => {
    expect(maxVerifyMs(2)).toBeLessThan(600_000);
    expect(maxVerifyMs(2)).toBe(SETTLE_MS + ATTEMPTS * (STATUS_TIMEOUT_MS + 2 * PING_TIMEOUT_MS + 3 * (KILL_GRACE_MS + 1_000)) + (ATTEMPTS - 1) * RETRY_WAIT_MS);
    expect(maxVerifyMs(2)).toBe(307_000);
    expect(ATTEMPTS).toBe(3);
    expect(SETTLE_MS).toBe(10_000);
  }, ROW_TIMEOUT_MS);
  test("a tailscale that cannot be run, or no GATE_VERSION: exit 2 and no record", async () => {
    const h = harness({ "status --json": { rc: undefined } });
    expect(await verify(args, h.deps)).toBe(2);
    expect(h.writes).toEqual([]);
    const g = harness({}, null);
    expect(await verify(args, g.deps)).toBe(2);
    expect(g.ran).toEqual([]);
  });
  test("a failed status command is a failure though its stdout says Running (nonzero exit is never a pass)", async () => {
    const h = harness({ "status --json": { rc: 1, out: STATUS({}) }, "ping --c 3 --until-direct=false host-c": { rc: 0 }, "ping --c 3 --until-direct=false host-d": { rc: 0 } });
    expect(await verify(args, h.deps)).toBe(1);
    expect(JSON.parse(h.writes[0]![1]).status).toBe("failed");
  });
  test("a daemon that is not the new version (a system daemon left on the old keg) fails the verify, though status and ping pass", async () => {
    for (const Version of ["1.78.0", "1.80.20", "1.80.2x"]) {
      const h = harness({ "status --json": { rc: 0, out: STATUS({ Version }) }, "ping --c 3 --until-direct=false host-c": { rc: 0 }, "ping --c 3 --until-direct=false host-d": { rc: 0 } });
      expect(await verify(args, h.deps)).toBe(1);
      expect(JSON.parse(h.writes[0]![1]).status).toBe("failed");
    }
    expect(await verify(args, harness({ "status --json": { rc: 0, out: STATUS({ Version: "1.80.2" }) }, "ping --c 3 --until-direct=false host-c": { rc: 0 }, "ping --c 3 --until-direct=false host-d": { rc: 0 } }).deps)).toBe(0);
  });
  test("a host with no peer named and none in its status passes on the status alone (OUP-725: it was exit 2, could not run); the status is still read first", async () => {
    const h = harness({ "status --json": { rc: 0, out: STATUS({}) } });
    expect(await verify({ ...args, peers: [] }, h.deps)).toBe(0);
    expect(h.ran).toEqual([expect.stringContaining("status --json")]);
    expect(JSON.parse(h.writes[0]![1]).status).toBe("verified");
    expect(h.removed).toEqual([]);
  });
  test("could not run removes the version's record, so a stale one does not stand", async () => {
    const h = harness({ "status --json": { rc: undefined } });
    expect(await verify(args, h.deps)).toBe(2);
    expect(h.removed).toEqual([recordPath("/state.test", "1.80.2")]);
    const ok = harness({ "status --json": { rc: 0, out: STATUS({}) }, "ping --c 3 --until-direct=false host-c": { rc: 0 }, "ping --c 3 --until-direct=false host-d": { rc: 0 } });
    await verify(args, ok.deps);
    expect(ok.removed).toEqual([]);
  });
  test("a failure is tried again before it stands: a pass on the second try writes one verified record; three failures write one failed record, after the settle and two waits", async () => {
    let n = 0;
    const flaky = harness({});
    flaky.deps.run = async (argv) => {
      if (argv[1] === "status") return { rc: 0, out: STATUS({}) };
      return { rc: ++n <= 2 ? 1 : 0, out: "" };
    };
    expect(await verify(args, flaky.deps)).toBe(0);
    expect(flaky.writes.map(([, t]) => JSON.parse(t).status)).toEqual(["verified"]);
    // The settle wait before the first look, then one wait before the second attempt.
    expect(flaky.slept).toEqual([SETTLE_MS, RETRY_WAIT_MS]);
    const down = harness({ "status --json": { rc: 0, out: STATUS({ Online: false }) } });
    expect(await verify(args, down.deps)).toBe(1);
    expect(down.writes.map(([, t]) => JSON.parse(t).status)).toEqual(["failed"]);
    expect(down.slept).toEqual([SETTLE_MS, RETRY_WAIT_MS, RETRY_WAIT_MS]);
  });
  test("an error inside the verify is exit 2, never the exit 1 an uncaught error would give: a failed write, a failed removal", async () => {
    const w = harness({ "status --json": { rc: 0, out: STATUS({}) }, "ping --c 3 --until-direct=false host-c": { rc: 0 }, "ping --c 3 --until-direct=false host-d": { rc: 0 } });
    w.deps.write = async () => { throw new Error("ENOSPC"); };
    expect(await verify(args, w.deps)).toBe(2);
    const rm = harness({ "status --json": { rc: undefined } });
    rm.deps.remove = async () => { throw new Error("EACCES"); };
    expect(await verify(args, rm.deps)).toBe(2);
  });
  test("a failed record that cannot be written leaves the verdict failed (exit 1); a verified one that cannot be published is no verdict (exit 2)", async () => {
    const down = harness({ "status --json": { rc: 0, out: STATUS({ Online: false }) } });
    down.deps.write = async () => { throw new Error("ENOSPC"); };
    expect(await verify(args, down.deps)).toBe(1);
    const up = harness({ "status --json": { rc: 0, out: STATUS({}) }, "ping --c 3 --until-direct=false host-c": { rc: 0 }, "ping --c 3 --until-direct=false host-d": { rc: 0 } });
    up.deps.write = async () => { throw new Error("ENOSPC"); };
    expect(await verify(args, up.deps)).toBe(2);
  });
  test("a verify of a restored version answers and writes nothing: no record, no removal", async () => {
    const ok = harness({ "status --json": { rc: 0, out: STATUS({}) }, "ping --c 3 --until-direct=false host-c": { rc: 0 }, "ping --c 3 --until-direct=false host-d": { rc: 0 } });
    expect(await verify(args, { ...ok.deps, record: false })).toBe(0);
    const down = harness({ "status --json": { rc: 0, out: STATUS({ Online: false }) } });
    expect(await verify(args, { ...down.deps, record: false })).toBe(1);
    const none = harness({ "status --json": { rc: undefined } });
    expect(await verify(args, { ...none.deps, record: false })).toBe(2);
    expect([ok, down, none].flatMap((h) => [...h.writes, ...h.removed])).toEqual([]);
  });
  test("versions are compared without their decoration: v, +build, -tNN and brew's _N revision", () => {
    expect(["v1.80.2", "1.80.2+x", "1.80.2-t1a2b3c", "1.80.2_1", " 1.80.2 "].map(baseVersion)).toEqual(Array(5).fill("1.80.2"));
    expect(sameVersion("1.80.2-t1a2b3c", "1.80.2_1")).toBe(true);
    expect(sameVersion("v1.80.2", "1.80.2")).toBe(true);
    expect(sameVersion("1.80.20", "1.80.2")).toBe(false);
    expect(sameVersion("1.80.2x", "1.80.2")).toBe(false);
    // Only the known forms: another suffix is another release.
    expect(sameVersion("1.80.2-rc1", "1.80.2")).toBe(false);
    expect(sameVersion("1.80.2-t1a2b3c+x_1", "1.80.2")).toBe(true);
    expect(sameVersion("", "")).toBe(false);
  });
  test("a custom argv decides: 0 verified, 1 failed, anything else could not run (no record)", async () => {
    const custom = ["/opt/x/ping-from-peer"];
    for (const [rc, want, status] of [[0, 0, "verified"], [1, 1, "failed"], [3, 2, undefined], [undefined, 2, undefined]] as const) {
      const h = harness({ "/opt/x/ping-from-peer": { rc } });
      expect(await verify({ ...args, custom }, h.deps)).toBe(want);
      expect(h.writes.map(([, t]) => JSON.parse(t).status)).toEqual(status ? [status] : []);
    }
  });
  test("parseArgs reads the options and the argv after `--`; a relative state dir is refused", () => {
    expect(parseArgs(["--host", "host-b", "--state", "/s", "--peers", "host-c,host-d", "--", "/x/p", "a"])).toEqual({ host: "host-b", state: "/s", peers: ["host-c", "host-d"], custom: ["/x/p", "a"] });
    expect(parseArgs(["--host", "host-b", "--state", "s"])).toBeUndefined();
    expect(parseArgs(["--state", "/s"])).toBeUndefined();
  });
});

describe("the apply run holds tailscale until it is this host's turn", () => {
  /** A stopped job whose nested block (an endpoint) says "state = running" deeper in: the job's own line is the one tab in (OUP-668). */
  const NESTED_STOPPED = "system/sh.brew.tailscale = {\n\tactive count = 0\n\tpath = /Library/LaunchDaemons/sh.brew.tailscale.plist\n\tstate = not running\n\tendpoints = {\n\t\t\"sh.brew.tailscale\" = {\n\t\t\tstate = running\n\t\t}\n\t}\n}\n";
  async function run(o: { order?: string[]; stopping?: boolean; stopOn?: string; noOffer?: boolean; busyOut?: string; throwText?: string; reviewed?: string; host: string; read?: string[]; reader?: string; candidate?: string; candidates?: string[]; dry?: boolean; casks?: string; formulas?: string; lock?: boolean | "throws"; lockSeq?: boolean[]; stopAfterTake?: boolean; onTake?: (files: Map<string, string>) => void; onLine?: (line: string, files: Map<string, string>) => void; onRelease?: (files: Map<string, string>) => void; noCheck?: boolean; owners?: boolean; two?: boolean; ownersStray?: boolean; infoFails?: boolean; builtin?: boolean; files?: Record<string, string>; installedList?: string; installed?: string; moveAfterCellar?: string; upgradeRc?: number; risky?: string[]; deps?: Record<string, string>; daemon?: "none" | "stopped" | "old"; detached?: boolean; systemServices?: string; helperRc?: number; probeIdle?: boolean; busy?: number | "throw" | "timeout" | number[]; busyAfter?: string; request?: (n: number) => { rc: number; out?: string; err?: string; timedOut?: true; spawnFailed?: true } | "throw"; startUpgraded?: boolean; waiter?: boolean; noOpt?: boolean; optAfter?: "gone" | "unread"; optAfterUpgrade?: boolean; unreadOpt?: boolean; linkedDir?: boolean; start?: string; startUninstalled?: boolean; rackList?: string[]; startLinkedBack?: boolean; extraKegs?: string[]; plistAfterUpgrade?: string; currentAfterCellar?: string; failRead?: string[]; failRemove?: string[]; stoppedLabel?: string; statusRc?: number; failWrite?: string[]; lsof?: string[]; ps?: Record<string, { comm?: string; command?: string; ppid?: string }>; daemonAfterPid?: string; daemonAfterDead?: boolean; staleMatch?: string; rootCopy?: { label: string; program: string; result?: string }; rootAnswer?: (line: string, argv: string[]) => { rc: number; out: string; err: string } | undefined; printNested?: boolean; installedTimeout?: boolean; deferred?: NonNullable<Parameters<typeof testConfig>[0]>["deferred"] }) {
    const h = fakeHost({ formulas: o.formulas ?? "tailscale", verbose: `tailscale (${o.start ?? "1.78.0"}) < ${o.reviewed ?? "1.80.2"}\ngood-a (1.0) < 1.1`, formulaTaps: { tailscale: "homebrew/core", "good-a": "homebrew/core" }, dirs: ["/brew/Cellar", `/brew/Cellar/tailscale/${o.start ?? "1.78.0"}`, ...(o.extraKegs ?? []).map((k) => `/brew/Cellar/tailscale/${k}`), ...(o.linkedDir ? ["/brew/var/homebrew/linked"] : [])], ...(o.daemon === "none" ? { ...(o.files ? { files: o.files } : {}) } : { files: { "/Library/LaunchDaemons/sh.brew.tailscale.plist": "", ...o.files } }), ...(o.upgradeRc ? { upgradeRc: { tailscale: o.upgradeRc } } : {}), ...(o.lsof ? { lsof: o.lsof, ps: o.ps } : {}), ...(o.failWrite ? { failWrite: o.failWrite } : {}), ...(o.failRemove ? { failRemove: o.failRemove } : {}), ...(o.failRead ? { failRead: o.failRead } : {}), ...(o.deps ? { deps: o.deps } : {}), ...(o.installedList ? { answers: { "brew list --formula --full-name": { rc: 0, out: o.installedList } } } : {}), ...(o.casks ? { casks: o.casks, caskTaps: { [o.casks]: "homebrew/cask" } } : {}) });
    const listDir = h.fs.listDir;
    h.fs.listDir = async (d) => o.rackList && d === "/brew/Cellar/tailscale" ? o.rackList : (d.startsWith("/state.test/release-checks") || d === "/state.test/tailscale-sweep" || d.startsWith("/state.test/owner") ? [...h.files.keys()].filter((k) => k.startsWith(`${d}/`)).map((k) => k.slice(d.length + 1)) : listDir(d));
    // The installed keg's directory is there (brew's view only counts a keg that is in the Cellar).
    const isDir = h.fs.isDir;
    h.fs.isDir = async (d) => (o.currentAfterCellar && d === `/brew/Cellar/tailscale/${o.currentAfterCellar}`) || (/^\/brew\/Cellar\/tailscale\/[^/]+$/.test(d) && d.endsWith(`/${uninstalled ? (o.start ?? "1.78.0") : o.startUpgraded || upgradedNow() ? (o.installed ?? "1.80.2") : (o.start ?? "1.78.0")}`)) || (await isDir(d));
    const calls: string[] = [];
    const reqCalls: { argv: string[]; opts: unknown; pending: string | undefined }[] = [];
    const seen = [...(o.candidates ?? [])];
    const locks: string[] = [];
    const takeAt: number[] = [];
    let upgraded = o.startUpgraded ?? false;
    // brew uninstall of the new keg really removes it and its opt link; brew link puts the link back on the previous keg.
    let uninstalled = o.startUninstalled ?? false;
    let linkedBack = o.startLinkedBack ?? false;
    const upgradedNow = () => upgraded;
    let moved = false;
    let filesAtUpgrade: string[] = [];
    let contentsAtUpgrade = new Map<string, string>();
    let stopSeen = false;
    const exec0: Exec = async (argv, opt) => {
      const line = argv.join(" ");
      o.onLine?.(line, h.files);
      // stopOn: the run is stopping from the moment a command that starts with this has run (a stop that comes during it).
      if (o.stopOn && line.startsWith(o.stopOn)) stopSeen = true;
      // The daemon of the host (real runs ask before anything is installed): running and on the version in use, unless a test says otherwise.
      if (!upgraded && /^launchctl print system\/(sh\.brew|homebrew\.mxcl|com\.tailscale)/.test(line) && o.daemon !== "none") return o.daemon === "stopped" || (o.stoppedLabel && line.endsWith(o.stoppedLabel)) ? { rc: 113, out: "", err: "not found" } : { rc: 0, out: o.printNested ? NESTED_STOPPED : "\tstate = running\n\tpid = 99\n", err: "" };
      if (upgraded && !o.daemonAfterPid && /^launchctl print system\/(sh\.brew|homebrew\.mxcl|com\.tailscale)/.test(line) && o.daemon !== "none") return o.daemon === "stopped" || (o.stoppedLabel && line.endsWith(o.stoppedLabel)) ? { rc: 113, out: "", err: "not found" } : { rc: 0, out: "\tstate = running\n\tpid = 99\n", err: "" };
      // The daemon after the upgrade (a test that follows it past the restart): running on a new pid, with no connection open (idle).
      const rootAnswer = o.rootAnswer?.(line, argv);
      if (rootAnswer) return rootAnswer;
      if (upgraded && o.daemonAfterPid && argv[0]?.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
      // daemonAfterDead: the kickstart answered 0 but the daemon did not stay up (launchd shows it loaded, no pid).
      if (upgraded && o.daemonAfterPid && o.daemonAfterDead && line === "launchctl print system/sh.brew.tailscale") return { rc: 0, out: "\tstate = not running\n\tpath = /Library/LaunchDaemons/sh.brew.tailscale.plist\n", err: "" };
      if (upgraded && o.daemonAfterPid && line === "launchctl print system/sh.brew.tailscale") return { rc: 0, out: `\tstate = running\n\tpid = ${o.daemonAfterPid}\n\tpath = /Library/LaunchDaemons/sh.brew.tailscale.plist\n`, err: "" };
      if (o.owners && line === "launchctl print gui/501") return { rc: 0, out: `gui/501 = {\n\tservices = {\n\t\t      77      - \torg.example.tailscale\n${o.two ? "\t\t      78      - \torg.example.tailscale.two\n" : ""}\t}\n}\n`, err: "" };
      if (o.owners && o.two && line === "launchctl print gui/501/org.example.tailscale.two") return { rc: 0, out: "\tstate = running\n\tpid = 78\n\tpath = /home.test/Library/LaunchAgents/org.example.tailscale.two.plist\n", err: "" };
      if (o.owners && line === "launchctl print gui/501/org.example.tailscale") return { rc: 0, out: "\tstate = running\n\tpid = 77\n\tpath = /home.test/Library/LaunchAgents/org.example.tailscale.plist\n", err: "" };
      if (line === "tailscale status --json" && o.statusRc) return { rc: o.statusRc, out: "", err: "boom" };
      if (line === "tailscale status --json") return { rc: 0, out: JSON.stringify({ BackendState: "Running", Version: o.daemon === "old" ? "1.70.0-tabc" : `${o.start ?? "1.78.0"}-tabc`, Self: { Online: true } }), err: "" };
      if (line === "brew upgrade tailscale") { upgraded = true; filesAtUpgrade = [...h.files.keys()]; contentsAtUpgrade = new Map(h.files); }
      if (o.infoFails && line === "brew info --json=v2 tailscale") return { rc: 1, out: "", err: "boom" };
      if (line === "brew info --json=v2 tailscale") {
        const now = uninstalled ? (linkedBack ? (o.start ?? "1.78.0") : null) : upgraded ? (o.installed ?? "1.80.2") : (o.start ?? "1.78.0");
        return { rc: 0, out: JSON.stringify({ formulae: [{ name: "tailscale", full_name: "tailscale", tap: "homebrew/core", linked_keg: moved && o.currentAfterCellar !== undefined ? o.currentAfterCellar || null : now, installed: uninstalled ? [{ version: o.start ?? "1.78.0" }] : upgraded ? [{ version: o.start ?? "1.78.0" }, { version: now }] : moved && o.currentAfterCellar !== undefined ? [{ version: "1.78.0" }, { version: "1.77.0" }] : [{ version: "1.78.0" }], versions: { stable: o.noOffer ? undefined : moved && o.moveAfterCellar ? o.moveAfterCellar : seen.length > 1 ? seen.shift() : (seen[0] ?? o.candidate ?? "1.80.2") } }] }), err: "" };
      }
      if (line === "brew uninstall tailscale") return (uninstalled = true), { rc: 0, out: "", err: "" };
      // The opt link: on the keg in use (the previous one until the upgrade), or what a test says it moved to ("" = the link is gone).
      if (line === "/usr/bin/readlink /brew/opt/tailscale" && o.noOpt) return { rc: 1, out: "", err: "" };
      if (line === "/usr/bin/readlink /brew/opt/tailscale" && o.unreadOpt) return { rc: 124, out: "", err: "" };
      // The link goes (or cannot be read) after the cellar read, while brew's linked_keg still names the version in use.
      if (line === "/usr/bin/readlink /brew/opt/tailscale" && o.optAfter && moved) return o.optAfter === "gone" ? { rc: 1, out: "", err: "" } : { rc: 124, out: "", err: "" };
      if (line === "/usr/bin/readlink /brew/opt/tailscale" && o.optAfterUpgrade && upgraded) return { rc: 1, out: "", err: "" };
      if (line === "/usr/bin/readlink /brew/opt/tailscale") {
        if (uninstalled) return linkedBack ? { rc: 0, out: `../Cellar/tailscale/${o.start ?? "1.78.0"}\n`, err: "" } : { rc: 1, out: "", err: "" };
        const cur = moved && o.currentAfterCellar !== undefined ? o.currentAfterCellar : upgraded ? (o.installed ?? "1.80.2") : (o.start ?? "1.78.0");
        return cur ? { rc: 0, out: `../Cellar/tailscale/${cur}\n`, err: "" } : { rc: 1, out: "", err: "" };
      }
      if (line === "brew --cellar tailscale") moved = true;
      if (line === "brew --cellar tailscale") return { rc: 0, out: "/brew/Cellar/tailscale\n", err: "" };
      if (line.startsWith("brew trust ")) return { rc: 0, out: JSON.stringify({ formulae: [] }), err: "" };
      if (line === "brew --prefix") return { rc: 0, out: "/brew\n", err: "" };
      if (argv[0] === "/x/read") return calls.push(line), { rc: 0, out: o.reader ?? "", err: "" };
      if (o.systemServices && line === "launchctl print system") return { rc: 0, out: o.systemServices, err: "" };
      if (o.helperRc !== undefined && line === "sudo -n /x/helper tailscale") return { rc: o.helperRc, out: "", err: "" };
      if (o.probeIdle && argv[0] === "/opt/svc.test/idle") return { rc: 0, out: "", err: "" };
      // The request command (apply.tailscaleRootCopy.request): every start is kept with its options, and what it answers is the test's.
      if (argv[0] === "/x/request") {
        reqCalls.push({ argv: [...argv], opts: { ...opt }, pending: h.files.get("/state.test/release-checks/pending/tailscale.json") as string | undefined });
        const a = o.request?.(reqCalls.length) ?? { rc: 0 };
        if (a === "throw") throw new Error(o.throwText ?? "spawn ENOENT");
        return { rc: a.rc, out: a.out ?? "", err: a.err ?? "", ...(a.timedOut ? { timedOut: true } : {}), ...(a.spawnFailed ? { spawnFailed: true } : {}) };
      }
      if (argv[0] === "/opt/x/verify" && opt?.env?.GATE_PHASE === "installed") {
        calls.push(line);
        // Stopped at its limit: an exit status of 0 beside the timeout is not a pass.
        if (o.installedTimeout) return { rc: 0, out: "", err: "", timedOut: true };
        const rc = await verify({ host: o.host, state: "/state.test", peers: [] }, {
          run: async (a) => { const out = await exec0(a); return { rc: out.rc, out: out.out }; },
          version: opt?.env?.GATE_VERSION, now: () => new Date(0), record: "pass", log: () => {}, sleep: async () => {},
          write: async (_d, p, text) => void h.files.set(p, text), remove: async (p) => void h.files.delete(p),
        });
        return { rc, out: "", err: "" };
      }
      if (argv[0] === "/x/busy") {
        calls.push(line);
        if (o.busy === "throw") throw new Error("spawn ENOENT");
        if (o.busy === "timeout") return { rc: 1, out: "", err: "", timedOut: true };
        // busyAfter: busy once that call has been made (a job that starts while the run goes on); a list: one answer per call.
        const rc = o.busyAfter ? (h.calls.some((l) => l.startsWith(o.busyAfter!)) ? 1 : 0) : Array.isArray(o.busy) ? (o.busy.shift() ?? 0) : (o.busy ?? 0);
        return { rc, out: rc ? (o.busyOut ?? "1 job running\n") : "", err: "" };
      }
      return h.exec(argv, opt);
    };
    const exec: Exec = async (argv, opt) => {
      const r = await exec0(argv, opt);
      if (argv.join(" ") === "brew link tailscale" && uninstalled && r.rc === 0) linkedBack = true;
      return r;
    };
    // A plist that appears only once the upgrade has run (after the pre-check of the sweep gate).
    if (o.plistAfterUpgrade) {
      const exists = h.fs.exists;
      h.fs.exists = async (d) => (d === o.plistAfterUpgrade ? upgradedNow() || (await exists(d)) : exists(d));
    }
    const res = await applyHost(
      testConfig({ host: o.host, logFile: "/log.test/h.log", riskyKeepPrevious: o.risky ?? ["tailscale"], ...(o.rootCopy ? { tailscaleRootCopy: o.rootCopy } : {}), ...(o.deferred ? { deferred: o.deferred } : {}), tailscaleCanaryOrder: o.order ?? ORDER, ...(o.read ? { tailscaleSweepRead: o.read } : {}), ...(o.detached ? { restartHelper: { path: "/x/helper", packages: [], detached: ["tailscale"], delaySec: 0 } } : o.helperRc !== undefined ? { restartHelper: { path: "/x/helper", packages: ["tailscale"] } } : {}), ...(o.busy !== undefined || o.busyAfter ? { tailscaleBusyCheck: ["/x/busy", "--local"] } : {}), ...(o.owners ? { staleOwners: [{ match: o.ownersStray ? "org.example.other" : "org.example.tailscale", probe: ["/opt/svc.test/idle"] }] } : o.staleMatch ? { staleOwners: [{ match: o.staleMatch }] } : {}), releaseChecks: o.risky?.length === 0 || o.noCheck ? [] : [{ formula: "tailscale", command: ["/opt/x/verify"], retries: 1, timeoutSec: 60, ...(o.builtin ?? true ? { builtin: true } : {}) }] }),
      exec, h.fs, { dryRun: o.dry ?? true, ownerClock: (() => { let t = 0; return { now: () => t, sleep: async (ms: number) => void (t += ms), httpStatus: async () => 200 }; })(), ...(o.waiter ? { ownerWaiterArgv: ["/bin/waiter"] } : {}), ...(o.stopping ? { isStopping: () => true } : o.stopOn ? { isStopping: () => stopSeen } : o.stopAfterTake ? { isStopping: () => locks.some((l) => l.startsWith("take ")) } : {}), ownerLock: { take: async (p) => { if (p.endsWith("brew-live.lock")) return true; locks.push(`take ${p}`); takeAt.push(h.calls.length); o.onTake?.(h.files); if (o.lock === "throws") throw new Error("EROFS: read-only file system"); return o.lockSeq ? (o.lockSeq.shift() ?? true) : (o.lock ?? true); }, release: async (p) => { if (p.endsWith("brew-live.lock")) return; o.onRelease?.(h.files); locks.push(`release ${p}`); } }, reviewer: scripted([], "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(0).typeB },
    );
    return { ...res, reqCalls, files: h.files, filesAtUpgrade: () => filesAtUpgrade, contentsAtUpgrade: () => contentsAtUpgrade, optsOf: (prefix: string) => h.callOpts.filter((c) => c.line.startsWith(prefix)).map((c) => c.opts), calls, locks, takeAt, spawned: h.spawned, envOf: (prefix: string) => h.callOpts.filter((c) => c.line.startsWith(prefix)).map((c) => c.opts?.env), text: [...res.log, ...res.summary].join("\n"), brew: h.calls };
  }
  describe("a host that already runs the offered version records it for the hosts after it (OUP-788)", () => {
    const REC = recordPath("/state.test", "1.80.2");
    // Nothing to upgrade: tailscale is not outdated, and the keg and the daemon are on the version brew offers.
    const current = { host: "host-a", formulas: "", start: "1.80.2", candidate: "1.80.2", dry: false } as const;
    test("the health check passes: a verified record is written, nothing is upgraded or restarted, and the next host may go", async () => {
      const r = await run(current);
      expect(JSON.parse(r.files.get(REC) as string)).toMatchObject({ host: "host-a", version: "1.80.2", status: "verified" });
      expect(r.brew.filter((l) => /^brew (upgrade|uninstall|link) |kickstart/.test(l))).toEqual([]);
      expect(turnFor("host-b", ORDER, parseSweepList("host-a 1.80.2", "1.80.2"), true)).toEqual({ go: true });
    });
    test("a health check that fails writes no record at all (a failed one would stop every later host), and the run says so", async () => {
      // The daemon answers the version in use before the check and another one when the check asks.
      let asked = 0;
      const r = await run({ ...current, rootAnswer: (l) => (l === "tailscale status --json" && ++asked > 1 ? { rc: 0, out: JSON.stringify({ Version: "1.70.0" }), err: "" } : undefined) });
      expect(r.calls).toContain("/opt/x/verify");
      expect(r.files.has(REC)).toBe(false);
      expect(r.text).toContain("1.80.2 is in use but its health check did not pass");
      expect(r.summary.join("\n")).toContain("1.80.2 is in use but its health check did not pass");
    });
    // A file that is there and cannot be read, as the real fs gives it: readFile says undefined, readState throws.
    for (const [name, path] of [["hold", "/state.test/release-checks/holds/tailscale.json"], ["record of the version", REC]] as const) {
      test(`an unreadable ${name} file is never taken for none: nothing is checked or written, and the run says so`, async () => {
        const r = await run({ ...current, files: { [path]: undefined as unknown as string } });
        expect(r.calls).not.toContain("/opt/x/verify");
        expect(r.files.get(path)).toBeUndefined();
        expect(r.text).toContain("1.80.2 is in use and cannot be recorded");
      });
    }
    // What answers `tailscale status` may not be the daemon brew runs (the vendor app, one started by hand): the upgrade path's pre-check decides first.
    for (const [name, o, why] of [
      ["no daemon plist", { daemon: "none" }, "no tailscale daemon plist found"],
      ["a daemon job that is not running", { daemon: "stopped" }, "is not running"],
      ["a daemon on another version", { daemon: "old" }, "the daemon runs 1.70.0-tabc, not the 1.80.2 in use"],
    ] as const) {
      test(`${name} records nothing, whatever answers the status, and the run says so`, async () => {
        const r = await run({ ...current, ...o });
        expect(r.calls).not.toContain("/opt/x/verify");
        expect(r.files.has(REC)).toBe(false);
        expect(r.summary.join("\n")).toContain("1.80.2 is in use and cannot be recorded");
        expect(r.text).toContain(why);
      });
    }
    for (const [name, path, body] of [
      ["hold that does not parse", "/state.test/release-checks/holds/tailscale.json", "not json"],
      ["record that does not parse", REC, "x"],
      ["record that is empty", REC, ""],
      ["record that names another host", REC, JSON.stringify({ host: "host-g", version: "1.80.2", status: "verified", at: "x" })],
    ] as const) {
      test(`a ${name} stops the record, and the run says so`, async () => {
        const r = await run({ ...current, files: { [path]: body } });
        expect(r.calls).not.toContain("/opt/x/verify");
        expect(r.files.get(path)).toBe(body);
        expect(r.summary.join("\n")).toContain("1.80.2 is in use and cannot be recorded");
      });
    }
    test("this host's own record, verified, is nothing to say", async () => {
      const r = await run({ ...current, files: { [REC]: JSON.stringify({ host: "host-a", version: "1.80.2", status: "verified", at: "x" }) } });
      expect(r.text).not.toContain("cannot be recorded");
    });
    // The daemon cannot show brew's revision: one still on 1.80.2 answers like a daemon on 1.80.2_1.
    test("a revision (_N) in use is never recorded from here, and the run says so", async () => {
      const r = await run({ ...current, start: "1.80.2_1", candidate: "1.80.2_1" });
      expect(r.calls).not.toContain("/opt/x/verify");
      expect(r.files.has(recordPath("/state.test", "1.80.2_1"))).toBe(false);
      expect(r.text).toContain("1.80.2_1 is in use and cannot be recorded: the daemon cannot show a brew revision");
    });
    test("a check stopped at its time limit is no pass, whatever its exit status", async () => {
      const r = await run({ ...current, installedTimeout: true });
      expect(r.files.has(REC)).toBe(false);
      expect(r.text).toContain("did not pass (timeout)");
      expect(r.text).not.toContain("recorded verified");
    });
    test("a hold on another version does not stop the record", async () => {
      const r = await run({ ...current, files: { "/state.test/release-checks/holds/tailscale.json": JSON.stringify({ formula: "tailscale", version: "1.79.0", from: "1.78.0", at: "x" }) } });
      expect(r.files.has(REC)).toBe(true);
    });
    test("a record already there is left alone and not checked again, a failed one included", async () => {
      const failed = JSON.stringify({ host: "host-a", version: "1.80.2", status: "failed", at: "x" });
      const r = await run({ ...current, files: { [REC]: failed } });
      expect(r.files.get(REC)).toBe(failed);
      expect(r.calls).not.toContain("/opt/x/verify");
    });
    for (const [name, o] of [
      ["a dry run", { dry: true }],
      ["a host still behind the offered version", { candidate: "1.82.0" }],
      ["the last host of the order, which no host waits for", { host: "host-g" }],
      ["a host that is not in the order", { host: "host-h" }],
      ["a run without the sweep lock", { lock: false }],
      ["a stopping run", { stopping: true }],
      ["a check that is not the built-in verify", { builtin: false }],
      // The check of an earlier run is still open (no daemon to restart, so it stays pending).
      ["a host with an open check", { daemon: "none", files: { "/state.test/release-checks/pending/tailscale.json": JSON.stringify({ formula: "tailscale", full: "tailscale", rack: "/brew/Cellar/tailscale", from: "1.78.0", to: "1.80.2", gated: "1.80.2", trusted: false, upgraded: true, upgradeStarted: true, beforeRan: false, at: "x" }) } }],
      // A check from before the root copy was set up: set aside untouched, so it is neither pending nor done.
      ["a root-copy host with a check set aside", { rootCopy: { label: "com.example.tailscaled", program: "/usr/local/libexec/tailscaled-main" }, files: { "/state.test/release-checks/pending/tailscale.json": JSON.stringify({ formula: "tailscale", full: "tailscale", rack: "/brew/Cellar/tailscale", from: "1.78.0", to: "1.80.2", gated: "1.80.2", trusted: false, upgraded: true, upgradeStarted: true, beforeRan: false, at: "x" }) } }],
      ["a host whose pending record cannot be read", { files: { "/state.test/release-checks/pending/tailscale.json": "not json" } }],
      ["a host that holds the version in use (a rollback that did not land)", { files: { "/state.test/release-checks/holds/tailscale.json": JSON.stringify({ formula: "tailscale", version: "1.80.2", from: "1.78.0", at: "x" }) } }],
      ["a host whose hold cannot be read", { files: { "/state.test/release-checks/holds/tailscale.json": "not json" } }],
      ["the run that did the upgrade", { start: "1.78.0", formulas: "tailscale" }],
    ] as const) {
      test(`${name} checks and records nothing`, async () => {
        const r = await run({ ...current, ...o });
        expect(r.calls).not.toContain("/opt/x/verify");
        expect(r.files.has(REC)).toBe(false);
      });
    }
  });
  describe("a host whose daemon runs from a root-owned copy upgrades only the keg and waits for the root step (OUP-701)", () => {
    const LBL = "com.example.tailscaled";
    const PROG = "/usr/local/libexec/tailscaled-main";
    const files = { [`/Library/LaunchDaemons/${LBL}.plist`]: "" };
    /** A host where every file check is right and the daemon runs the copy; `version` is what the daemon says. */
    const root = (version = "1.78.0-tabc", extra?: (line: string) => { rc: number; out: string; err: string } | undefined) => (line: string) => {
      const more = extra?.(line);
      if (more) return more;
      if (line === `launchctl print system/${LBL}`) return { rc: 0, out: `\tstate = running\n\tprogram = ${PROG}\n`, err: "" };
      if (/^\/usr\/bin\/stat -f %u:%g:%Lp:%HT /.test(line)) return { rc: 0, out: `0:0:755:${line.endsWith(PROG) ? "Regular File" : "Directory"}\n`, err: "" };
      if (/^\/bin\/ls -lde /.test(line)) return { rc: 0, out: "drwxr-xr-x  2 root wheel 64 Jan 1 00:00 x\n", err: "" };
      if (line === "tailscale status --json") return { rc: 0, out: JSON.stringify({ Version: version }), err: "" };
      return undefined;
    };
    const RESULT = "/var/db/example/tailscale-root-result";
    const PEND = "/state.test/release-checks/pending/tailscale.json";
    const asFiles = (m: Map<string, string | Uint8Array>) => Object.fromEntries([...m.entries()].map(([k, v]) => [k, typeof v === "string" ? v : new TextDecoder().decode(v)]));
    /** A host whose daemon is on `version` and whose result file (when given) is root's, one line, and right. */
    const hostOf = (version: string, result?: { owner?: string; mode?: string; kind?: string }, o: { failCheck?: true; afterLink?: string } = {}) => {
      // The rollback's relink: brew link puts the opt link back on the previous keg.
      let relinked = false;
      return (l: string) =>
        root(relinked && o.afterLink !== undefined ? o.afterLink : version, (x) => {
          if (o.failCheck && !relinked && x.startsWith("/opt/x/verify")) return { rc: 1, out: "no route", err: "" };
          if (x === "brew link tailscale") return (relinked = true), { rc: 0, out: "", err: "" };
          if (x === "/usr/bin/readlink /brew/opt/tailscale" && relinked) return { rc: 0, out: "../Cellar/tailscale/1.78.0\n", err: "" };
          return x === `/usr/bin/stat -f %u:%g:%Lp:%HT ${RESULT}` && result ? { rc: 0, out: `${result.owner ?? "0"}:0:${result.mode ?? "644"}:${result.kind ?? "Regular File"}\n`, err: "" } : undefined;
        })(l);
    };
    const rc = { label: LBL, program: PROG, result: RESULT };
    for (const [name, down, records] of [["running its copy", false, true], ["not running", true, false]] as const) {
      test(`a host already on the offered version with its root-copy job ${name} is${records ? "" : " not"} recorded (OUP-788)`, async () => {
        const up = { rc: 0, out: JSON.stringify({ BackendState: "Running", Version: "1.80.2-tabc", Self: { Online: true } }), err: "" };
        const answer = root("1.80.2-tabc", (l) => (down && l === `launchctl print system/${LBL}` ? { rc: 113, out: "", err: "not found" } : l === "tailscale status --json" ? up : undefined));
        const r = await run({ host: "host-a", dry: false, daemon: "none", start: "1.80.2", formulas: "", files, rootCopy: rc, rootAnswer: answer });
        expect(r.files.has(recordPath("/state.test", "1.80.2"))).toBe(records);
      });
    }
    const line = (o: string, at: string, v: string, text = "") => `${o} ${at} label=${LBL} version=${v} bottle=b sha256=abc${text ? ` ${text}` : ""}\n`;
    const restarts = (r: { brew: string[] }) => r.brew.filter((c) => /kickstart|bootout|bootstrap|launchctl (stop|start|unload|load)|\/x\/helper|sudo/.test(c));
    test("a dry run installs nothing and says it would upgrade", async () => {
      const r = await run({ host: "host-a", dry: true, daemon: "none", files, rootCopy: rc, rootAnswer: (l) => hostOf("1.78.0-tabc")(l) });
      expect(r.brew.filter((c) => c.startsWith("brew upgrade"))).toEqual([]);
      expect(r.text).toContain("dry-run: would upgrade tailscale 1.78.0 -> 1.80.2");
      expect(r.text).not.toContain("cannot finish an upgrade on a root-copy host yet");
      expect([...r.files.keys()].some((k) => k.includes("release-checks"))).toBe(false);
    });
    test("a live run with everything right upgrades the keg only: the record carries the mark from before brew upgrade, nothing is restarted, the check waits for the root step", async () => {
      // Fails on: run-brew.ts without the mark in the first save; restarts.ts (rootCopy) restarting tailscale; run-release.ts restartOwner calling the ordinary restart on a marked record.
      const r = await run({ host: "host-a", dry: false, daemon: "none", files, rootCopy: rc, rootAnswer: (l) => hostOf("1.78.0-tabc")(l) });
      expect(r.brew.filter((c) => c.startsWith("brew upgrade"))).toEqual(["brew upgrade tailscale"]);
      const atUpgrade = JSON.parse(r.files.get(PEND) as string);
      expect(atUpgrade.rootCopy).toMatchObject({ label: LBL, program: PROG, result: RESULT });
      expect(Number.isNaN(Date.parse(atUpgrade.rootCopy.startedAt))).toBe(false);
      expect(restarts(r)).toEqual([]);
      expect(r.text).toContain("tailscale: waiting for the root step to 1.80.2");
      expect(r.text).not.toContain("cannot finish an upgrade on a root-copy host yet");
      expect(r.text).toContain("no time limit");
      expect(r.text).not.toContain("1/3");
      expect(JSON.parse(r.files.get(PEND) as string).ended).toBeUndefined();
    });
    test("the first save, the one before brew upgrade, already carries the mark (read when brew upgrade starts)", async () => {
      // Fails on: run-brew.ts adding the mark after the upgrade: the record a killed run leaves is then unmarked and set aside as an old one.
      const r = await run({ host: "host-a", dry: false, daemon: "none", files, rootCopy: rc, rootAnswer: (l) => hostOf("1.78.0-tabc")(l) });
      const rec = JSON.parse(r.contentsAtUpgrade().get(PEND) as string);
      expect(rec.upgradeStarted).toBe(true);
      expect(rec.rootCopy).toMatchObject({ label: LBL, program: PROG });
    });
    describe("the root-copy flow after the upgrade: waiting, the pass, the root step's own failure", () => {
      const first = () => run({ host: "host-a", dry: false, daemon: "none", files, rootCopy: rc, rootAnswer: (l) => hostOf("1.78.0-tabc")(l) });
      /** A later run over the files the first left, the keg on 1.80.2. */
      const later = (r: Awaited<ReturnType<typeof run>>, version: string, o: { result?: string; extra?: Partial<Parameters<typeof run>[0]>; dry?: boolean } = {}) =>
        run({ host: "host-a", dry: o.dry ?? false, daemon: "none", startUpgraded: true, formulas: "", lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n"], files: { ...asFiles(r.files), ...(o.result !== undefined ? { [RESULT]: o.result } : {}) }, rootCopy: rc, rootAnswer: hostOf(version, o.result !== undefined ? {} : undefined), ...o.extra });
      test("the next runs wait with no time limit and restart nothing; the run that sees the daemon on the new version verifies and ends the record", async () => {
        // Fails on: resume's wait counting runs for a marked record (a 4th run would fail it), or the ordinary restart replacing the read.
        const r1 = await first();
        let r = r1;
        for (let n = 2; n <= 6; n++) {
          r = await later(r, "1.78.0-tabc");
          expect(restarts(r)).toEqual([]);
          expect(r.text).toContain("tailscale: waiting for the root step to 1.80.2");
          expect(r.text).not.toContain("tailscale held");
          expect(r.brew.filter((c) => c.startsWith("brew upgrade"))).toEqual([]);
          expect(JSON.parse(r.files.get(PEND) as string).verdict).toBeUndefined();
        }
        const done = await later(r, "1.80.2-tabc");
        expect(restarts(done)).toEqual([]);
        expect(done.text).toContain("release check tailscale 1.80.2: attempt 1/2 PASS");
        expect(done.files.has(PEND)).toBe(false);
      });
    });
    describe("the result file and the daemon decide the waiting record", () => {
      const iso = (offsetSec: number) => new Date(Date.now() + offsetSec * 1000).toISOString().replace(/\.\d+Z$/, "+0000");
      const first = () => run({ host: "host-a", dry: false, daemon: "none", files, rootCopy: rc, rootAnswer: (l) => hostOf("1.78.0-tabc")(l) });
      const later = (r: Awaited<ReturnType<typeof run>>, version: string, o: { result?: string; stat?: { owner?: string; mode?: string; kind?: string }; extra?: Partial<Parameters<typeof run>[0]> } = {}) =>
        run({ host: "host-a", dry: false, daemon: "none", startUpgraded: true, formulas: "", lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n"], files: { ...asFiles(r.files), ...(o.result !== undefined ? { [RESULT]: o.result } : {}) }, rootCopy: rc, rootAnswer: hostOf(version, o.result !== undefined ? (o.stat ?? {}) : undefined), ...o.extra });
      const waiting = (r: { text: string }) => expect(r.text).toContain("tailscale: waiting for the root step to 1.80.2");
      const failedFor = (r: Awaited<ReturnType<typeof run>>) => {
        expect(r.text).toContain("release check tailscale: uninstall tailscale — ok");
        expect(r.files.has("/state.test/release-checks/holds/tailscale.json")).toBe(true);
        expect(JSON.parse(r.files.get("/state.test/tailscale-sweep/1.80.2.json") as string).status).toBe("failed");
        expect(restarts(r)).toEqual([]);
      };
      test("ROLLED-BACK for this version, stamped after the attempt began: the failed-verify path runs (keg back, failed record, hold), and nothing is restarted", async () => {
        // Fails on: rootStepForNew reading the file wrong (version, time cut to the second, outcome), or the restored phase restarting the daemon.
        const r1 = await first();
        const r = await later(r1, "1.78.0-tabc", { result: line("ROLLED-BACK", iso(60), "1.80.2", "bottle did not verify") });
        failedFor(r);
        expect(r.text).toContain("release check tailscale: the root step rolled back 1.80.2 (bottle did not verify)");
        expect(r.text).toContain("tailscale 1.80.2 FAIL, rolled back to 1.78.0 (held");
      });
      const failedLine = (at: string, v: string, text = "", label = LBL) => `FAILED ${at} label=${label} version=${v} bottle=- sha256=-${text ? ` ${text}` : ""}\n`;
      const flagOf = (r: { summary: string[] }) => r.summary.join("\n");
      test("FAILED for this attempt (this version or none): the check keeps waiting, flagged, with the root step's words, no rollback and no failed release", async () => {
        // Fails on: rootStepForNew not reading FAILED (no flag), or turning it into a rollback or a failed release.
        const r1 = await first();
        for (const v of ["1.80.2", "-"]) {
          const r = await later(r1, "1.78.0-tabc", { result: failedLine(iso(60), v, "no older copy; disk full") });
          waiting(r);
          expect(flagOf(r)).toContain("tailscale: the root step failed: no older copy / disk full");
          expect(r.text).not.toContain("uninstall tailscale");
          expect(r.files.has("/state.test/release-checks/holds/tailscale.json")).toBe(false);
          expect(JSON.parse(r.files.get(PEND) as string).verdict).toBeUndefined();
          expect(r.summary.join("\n")).toContain("release check:");
          const w = renderDigest({ host: "studio", date: "2026-11-03", log: `=== studio summary ===\n${r.summary.filter((l) => !l.startsWith("===")).map((l) => `  ${l}`).join("\n")}\n` });
          expect(w).toContain("the root step failed (no older copy / disk full); read the root step's log before anything else: the check keeps waiting");
          expect(w).not.toContain("unrecognized");
        }
      });
      test("the root step's words are one piece of a note: commas, semicolons and brackets do not split or join the digest notes", async () => {
        // Fails on: oneNote in tailscale-root-copy.ts (the digest splits a note at ", ", and an unclosed bracket joins the next note to it).
        const r = await later(await first(), "1.78.0-tabc", { result: failedLine(iso(60), "1.80.2", "swap refused, tailscaled: busy (retry; no older copy") });
        expect(flagOf(r)).toContain("tailscale: the root step failed: swap refused / tailscaled: busy retry / no older copy");
        expect(flagOf(r)).not.toContain("(retry");
      });
      test("FAILED from before the attempt, for another version, for another label, or no result file at all: waiting, no flag", async () => {
        // Fails on: the startedAt, version or label comparison of the FAILED branch.
        const r1 = await first();
        for (const result of [failedLine(iso(-3600), "1.80.2", "old"), failedLine(iso(60), "1.80.9", "other"), failedLine(iso(60), "1.80.2", "other label", "org.example.other")]) {
          const r = await later(r1, "1.78.0-tabc", { result });
          waiting(r);
          expect(flagOf(r)).not.toContain("the root step failed");
        }
        const none = await later(r1, "1.78.0-tabc");
        waiting(none);
        expect(flagOf(none)).not.toContain("the root step failed");
        expect(none.text).not.toContain("unreadable");
      });
      test("UNDONE with '-' for version, bottle and sha256 is a known shape: no information, no note", async () => {
        const r1 = await first();
        const r = await later(r1, "1.78.0-tabc", { result: `UNDONE ${iso(60)} label=${LBL} version=- bottle=- sha256=-\n` });
        waiting(r);
        expect(r.text).not.toContain("unreadable");
        expect(flagOf(r)).not.toContain("root step failed");
      });
      // The waiting phase with the daemon already on the new version but the job not read as running the copy: what was read is said, and the root step is not blamed.
      const withPrint = (print: { rc: number; out: string; err?: string }, daemon: string) => {
        const base = hostOf(daemon);
        return (l: string) => (l === `launchctl print system/${LBL}` ? { err: "", ...print } : base(l));
      };
      const waitDigest = (r: { summary: string[] }) => renderDigest({ host: "studio", date: "2026-11-03", log: `=== studio summary ===\n${r.summary.filter((l) => !l.startsWith("===")).map((l) => `  ${l}`).join("\n")}\n` }).split("## Waiting on you")[1] ?? "";
      test("daemon already on the new version, print timed out: waits, says the job could not be read, and the digest does not send the operator to the root step", async () => {
        // Fails on: rootStepForNew dropping what was read (the note said only "waiting for the root step to 1.80.2"), and the digest line for an unread job.
        const r = await later(await first(), "1.80.2-tabc", { extra: { rootAnswer: withPrint({ rc: 124, out: "" }, "1.80.2-tabc") } });
        expect(r.text).toContain("tailscale: waiting for the root step to 1.80.2 (the daemon answering runs 1.80.2, but the root copy job could not be read)");
        expect(r.files.has(PEND)).toBe(true);
        expect(restarts(r)).toEqual([]);
        const w = waitDigest(r);
        expect(w).toContain("the keg is on 1.80.2 and the daemon answering runs 1.80.2, but the root copy job could not be read; it is read again at the next run");
        expect(w).not.toContain("the root step has to run it");
        expect(w).not.toContain("unrecognized");
      });
      test("daemon already on the new version, job on another program or not running: both are said, with the version", async () => {
        // Fails on: the other-program and not-running words of jobWhy (and their digest line).
        const other = await later(await first(), "1.80.2-tabc", { extra: { rootAnswer: withPrint({ rc: 0, out: "\tstate = running\n\tprogram = /elsewhere/ts-copy\n" }, "1.80.2-tabc") } });
        expect(other.text).toContain(`tailscale: waiting for the root step to 1.80.2 (the daemon answering runs 1.80.2, but the root copy job runs /elsewhere/ts-copy, not ${PROG})`);
        expect(waitDigest(other)).toContain(`but the root copy job runs /elsewhere/ts-copy, not ${PROG}: check the job`);
        const down = await later(await first(), "1.80.2-tabc", { extra: { rootAnswer: withPrint({ rc: 113, out: "", err: "Could not find service" }, "1.80.2-tabc") } });
        expect(down.text).toContain("tailscale: waiting for the root step to 1.80.2 (the daemon answering runs 1.80.2, but the root copy job is not running)");
        expect(waitDigest(down)).toContain("but the root copy job is not running: check the job");
        expect(waitDigest(down)).not.toContain("the root step has to run it");
      });
      test("job unread with the daemon on another version: the wait says so, the plain wait stays the plain wait", async () => {
        // Fails on: the jobSuffix of a version that is not `to`.
        const r = await later(await first(), "1.78.0-tabc", { extra: { rootAnswer: withPrint({ rc: 124, out: "" }, "1.78.0-tabc") } });
        expect(r.text).toContain("tailscale: waiting for the root step to 1.80.2 (the root copy job could not be read)");
        expect(waitDigest(r)).toContain("but the root copy job could not be read; it is read again at the next run");
        const plain = await later(await first(), "1.78.0-tabc");
        expect(plain.text).toContain("tailscale: waiting for the root step to 1.80.2");
        expect(plain.text).not.toContain("root copy job");
        expect(waitDigest(plain)).toContain("the root step has to run it");
      });
      test("a print with rc 0 and no state line is unread, not 'not running'; the program is the job's own program line, never the arguments block", async () => {
        // Fails on: readDaemon taking a missing state as "not running", and parsePrintCommand's first word (the arguments block) as the program.
        const noState = await later(await first(), "1.80.2-tabc", { extra: { rootAnswer: withPrint({ rc: 0, out: "\tpath = /Library/LaunchDaemons/x.plist\n" }, "1.80.2-tabc") } });
        expect(noState.text).toContain("(the daemon answering runs 1.80.2, but the root copy job could not be read)");
        const argsOnly = await later(await first(), "1.80.2-tabc", { extra: { rootAnswer: withPrint({ rc: 0, out: `\tstate = running\n\targuments = {\n\t\t${PROG}\n\t}\n` }, "1.80.2-tabc") } });
        expect(argsOnly.text).toContain("(the daemon answering runs 1.80.2, but the root copy job could not be read)");
      });
      test("the same file from before the attempt (same version) is old news: the check goes on waiting", async () => {
        // Fails on: the startedAt comparison (>= the attempt's second) in rootStepForNew.
        const r1 = await first();
        const r = await later(r1, "1.78.0-tabc", { result: line("ROLLED-BACK", iso(-3600), "1.80.2") });
        waiting(r);
        expect(r.text).not.toContain("uninstall tailscale");
      });
      test("ROLLED-BACK for another version waits too, and so does any other outcome", async () => {
        // Fails on: the version or the outcome not being compared.
        const r1 = await first();
        waiting(await later(r1, "1.78.0-tabc", { result: line("ROLLED-BACK", iso(60), "1.80.9") }));
        waiting(await later(r1, "1.78.0-tabc", { result: line("APPLIED", iso(60), "1.80.2") }));
      });
      for (const [name, stat] of [["owned by another user", { owner: "501" }], ["writable by others", { mode: "666" }], ["writable by the group", { mode: "664" }], ["a link", { kind: "Symbolic Link" }]] as const) {
        test(`a result file ${name} is no information: the check waits, never fails`, async () => {
          // Fails on: readRootResult not checking the owner, the mode bits or the file type.
          const r1 = await first();
          const r = await later(r1, "1.78.0-tabc", { result: line("ROLLED-BACK", iso(60), "1.80.2"), stat });
          waiting(r);
          expect(r.text).not.toContain("uninstall tailscale");
        });
      }
      test("a result file of the wrong shape (two lines, no label, a bad time) is no information", async () => {
        const r1 = await first();
        for (const bad of [line("ROLLED-BACK", iso(60), "1.80.2") + line("ROLLED-BACK", iso(60), "1.80.2"), `ROLLED-BACK ${iso(60)} version=1.80.2\n`, line("ROLLED-BACK", "yesterday", "1.80.2"), line("UNKNOWN", iso(60), "1.80.2")]) {
          const r = await later(r1, "1.78.0-tabc", { result: bad });
          waiting(r);
        }
      });
      test("a daemon on a third version is named in the wait, never taken for success or failure", async () => {
        const r1 = await first();
        const r = await later(r1, "1.79.0-tabc");
        expect(r.text).toContain("tailscale: waiting for the root step to 1.80.2 (the daemon is on a third version 1.79.0)");
        expect(r.text).not.toContain("uninstall tailscale");
      });
      test("the digest reads each wait as one line", async () => {
        const r1 = await first();
        const third = await later(r1, "1.79.0-tabc");
        const waiting = renderDigest({ host: "studio", date: "2026-11-03", log: `=== studio summary ===\n${third.summary.filter((l) => !l.startsWith("===")).map((l) => `  ${l}`).join("\n")}\n` }).split("## Waiting on you")[1] ?? "";
        expect(waiting).toContain("tailscale: the keg is on 1.80.2, the root step has to run it (the daemon is on a third version, 1.79.0)");
        expect(waiting).not.toContain("unrecognized");
      });
    });
    const waitingOfRun = (r: { summary: string[] }) => renderDigest({ host: "studio", date: "2026-11-03", log: `=== studio summary ===\n${r.summary.filter((l) => !l.startsWith("===")).map((l) => `  ${l}`).join("\n")}\n` }).split("## Waiting on you")[1] ?? "";
    describe("asking for the root step: apply.tailscaleRootCopy.request (OUP-701)", () => {
      const rq = { ...rc, request: ["/x/request", "--ask"] };
      const ASKED = /asked for the root step to 1\.80\.2 at 20\d\d-\d\d-\d\dT\d\d:\d\dZ/;
      const digestOf = (r: { summary: string[] }) => waitingOfRun(r);
      const rec = (r: { files: Map<string, string | Uint8Array> }) => JSON.parse(r.files.get(PEND) as string);
      const first = (o: Partial<Parameters<typeof run>[0]> = {}) => run({ host: "host-a", dry: false, daemon: "none", files, rootCopy: rq, rootAnswer: hostOf("1.78.0-tabc"), ...o });
      // A later run: the record is on disk, the keg is already upgraded, the daemon answers as `answer` says.
      const later = (r: { files: Map<string, string | Uint8Array> }, answer: (l: string) => { rc: number; out: string; err: string } | undefined = hostOf("1.78.0-tabc"), o: Partial<Parameters<typeof run>[0]> = {}) =>
        run({ host: "host-a", dry: false, daemon: "none", startUpgraded: true, formulas: "", lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n"], files: asFiles(r.files), rootCopy: rq, rootAnswer: answer, ...o });
      // The record of an upgrade that waits, made by a host with no `request` (so nothing was asked), for the cases that must not ask.
      const waiting = () => first({ rootCopy: rc });
      /** A job and a daemon as the table says: `job` is what launchctl print answers, `version` what the daemon says (undefined: unread). */
      const reads = (job: "running" | "unread" | "not-running" | "other", version: string | undefined) => (l: string) =>
        root(version ?? "x", (x) => {
          if (x === `launchctl print system/${LBL}`) return job === "unread" ? { rc: 124, out: "", err: "" } : job === "not-running" ? { rc: 113, out: "", err: "Could not find service" } : job === "other" ? { rc: 0, out: "\tstate = running\n\tprogram = /usr/local/libexec/other\n", err: "" } : undefined;
          if (x === "tailscale status --json" && version === undefined) return { rc: 1, out: "", err: "" };
          return undefined;
        })(l);
      test("asked in the upgrade's own run: the keg is upgraded, the record is saved with the time BEFORE the command starts, the command gets the version as its one appended word and 120 s, and the wait says when", async () => {
        // Fails on: the request not made after the keg upgrade (run-release.ts restartOwner), the save made after the command (a crash would lose that it started), another argv, another time limit.
        const r = await first();
        expect(r.reqCalls.length).toBe(1);
        expect(r.reqCalls[0]!.argv).toEqual(["/x/request", "--ask", "1.80.2"]);
        expect(r.reqCalls[0]!.opts).toMatchObject({ timeoutMs: 120_000, soft: true });
        expect(Object.keys(r.reqCalls[0]!.opts as object)).not.toContain("env");
        // The record the command found on disk when it started: the time, and no end yet.
        const atStart = JSON.parse(r.reqCalls[0]!.pending!);
        expect(typeof atStart.rootRequest.at).toBe("string");
        expect(atStart.rootRequest.done).toBeUndefined();
        expect(rec(r).rootRequest.done).toEqual({ how: "exit", rc: 0 });
        expect(r.text).toMatch(new RegExp(`tailscale: waiting for the root step to 1\\.80\\.2 \\(${ASKED.source}\\)`));
        expect(restarts(r)).toEqual([]);
        // The digest: a line of its own under "Waiting on you", the time in it, nothing unrecognized.
        const w = digestOf(r);
        expect(w).toMatch(/the root step has to run it.*asked for the root step to 1\.80\.2 at 20\d\d-\d\d-\d\dT\d\d:\d\dZ, not asked again/);
        expect(w).not.toContain("unrecognized");
      });
      test("at most once per attempt: the next two runs ask nothing and say the same time; the daemon decides when it moves", async () => {
        // Fails on: the saved request state not read before asking (run-release.ts / rootRequestStep), or not kept on the record.
        const r1 = await first();
        const at = ASKED.exec(r1.text)![0]!;
        const r2 = await later(r1);
        const r3 = await later(r2);
        expect(r2.reqCalls.length + r3.reqCalls.length).toBe(0);
        expect(r2.text).toContain(at);
        expect(r3.text).toContain(at);
        // The command's exit never decides: the daemon on the new version passes the check, asked or not.
        const done = await later(r3, hostOf("1.80.2-tabc"));
        expect(done.reqCalls.length).toBe(0);
        expect(done.text).toMatch(/release check tailscale 1\.80\.2: attempt 1\/\d PASS/);
      });
      test("each read that must not ask asks nothing and leaves no request on the record: an unread job, a job not running, another program, an unread version, a third version, a FAILED result for this attempt", async () => {
        // Fails on: `askable` (tailscale-root-copy.ts rootStepForNew) true for any of these: the job must run the copy and the daemon's version be read and still the old one, with no FAILED result for this attempt.
        const w = await waiting();
        const cases: [string, (l: string) => { rc: number; out: string; err: string } | undefined][] = [
          ["job unread", reads("unread", "1.78.0-tabc")],
          ["job not running", reads("not-running", "1.78.0-tabc")],
          ["job runs another program", reads("other", "1.78.0-tabc")],
          ["version unread", reads("running", undefined)],
          ["a third version", reads("running", "1.79.0-tabc")],
          ["a FAILED result for this attempt", hostOf("1.78.0-tabc", { owner: "0" })],
        ];
        for (const [name, answer] of cases) {
          const stamp = new Date(Date.parse(JSON.parse(w.files.get(PEND) as string).rootCopy.startedAt) + 60_000);
          const at = stamp.toISOString().replace(/\.\d+Z$/, "+0000").replace(/Z$/, "+0000");
          const failed: Record<string, string> = name.startsWith("a FAILED") ? { [RESULT]: line("FAILED", at, "1.80.2", "swap failed") } : {};
          const r = await later(w, answer, { files: { ...asFiles(w.files), ...failed } });
          expect([name, r.reqCalls.length]).toEqual([name, 0]);
          expect([name, rec(r).rootRequest]).toEqual([name, undefined]);
          expect(r.text).not.toContain("asked for the root step");
        }
      });
      test("a record whose mark is not the configured copy's asks nothing", async () => {
        // Fails on: the mark/config comparison in run-release.ts (label and program).
        const w = await waiting();
        const other = await later(w, hostOf("1.78.0-tabc"), { rootCopy: { ...rq, program: "/usr/local/libexec/other-main" } });
        expect(other.reqCalls.length).toBe(0);
        const label = await later(w, hostOf("1.78.0-tabc"), { rootCopy: { ...rq, label: "com.example.other" } });
        expect(label.reqCalls.length).toBe(0);
        // And, as the control, the same record with the right config asks.
        expect((await later(w)).reqCalls.length).toBe(1);
      });
      test("a rolled-back or restored record asks nothing: the request is for the waiting phase", async () => {
        // Fails on: `askable` set by rootStepForRestored, or the request asked after a verdict.
        const w = await waiting();
        const failing = hostOf("1.80.2-tabc", undefined, { failCheck: true });
        const back = await later(w, failing);
        expect(back.text).toContain("FAIL");
        expect(back.text).toContain("uninstall tailscale");
        expect(back.reqCalls.length).toBe(0);
      });
      test("a superseded release asks nothing; the next release is its own record and asks once", async () => {
        // Fails on: the request made before the supersede is decided (run-release.ts), or the state carried to the next release.
        const w = await waiting();
        const sup = await later(w, hostOf("1.78.0-tabc"), { candidate: "1.80.3" });
        expect(sup.text).toContain("tailscale: 1.80.2 superseded by 1.80.3 before the root step ran");
        expect(sup.reqCalls.length).toBe(0);
        expect(sup.files.has(PEND)).toBe(false);
        const next = await run({ host: "host-a", dry: false, daemon: "none", files: asFiles(sup.files), reviewed: "1.80.3", candidate: "1.80.3", installed: "1.80.3", rootCopy: rq, rootAnswer: hostOf("1.78.0-tabc") });
        expect(next.reqCalls.length).toBe(1);
        expect(next.reqCalls[0]!.argv).toEqual(["/x/request", "--ask", "1.80.3"]);
        expect(rec(next).rootRequest.done).toEqual({ how: "exit", rc: 0 });
      });
      test("a busy host is not asked for: the wait says so, nothing is used up, and the next run asks", async () => {
        // Fails on: the busy check not asked right before the request, or the one time used up by a busy answer (rootRequestStep).
        const r1 = await first({ busyAfter: "brew upgrade tailscale" });
        expect(r1.reqCalls.length).toBe(0);
        expect(rec(r1).rootRequest).toBeUndefined();
        expect(r1.text).toMatch(/waiting for the root step to 1\.80\.2 \(not asked for the root step to 1\.80\.2 yet: the host is busy: the busy check exited 1: 1 job running: the next run asks again\)/);
        expect(digestOf(r1)).toContain("the host is busy");
        const r2 = await later(r1);
        expect(r2.reqCalls.length).toBe(1);
        expect(r2.text).toMatch(ASKED);
      });
      test("a save that fails starts nothing and leaves the record as it was; the next run asks", async () => {
        // Fails on: the command started without the save having worked (rootRequestStep), or the half-set state kept.
        const w = await waiting();
        const bad = await later(w, hostOf("1.78.0-tabc"), { failWrite: [PEND] });
        expect(bad.reqCalls.length).toBe(0);
        expect(bad.text).toContain("not asked for the root step to 1.80.2: the record could not be saved first: the next run tries again");
        expect(rec(bad).rootRequest).toBeUndefined();
        expect((await later(bad)).reqCalls.length).toBe(1);
      });
      for (const [name, answer, said] of [
        ["exit 1", { rc: 1, out: "", err: "no ticket\nboom: code 7\n" }, /it exited 1 and said boom: code 7/],
        ["a timeout", { rc: 124, timedOut: true as const }, /it timed out after 120 s/],
        ["a program that cannot start", { rc: 127, spawnFailed: true as const, err: "no such file" }, /it could not start and said no such file/],
        ["a throw", "throw" as const, /it could not start and said spawn ENOENT/],
      ] as const) {
        test(`${name}: the run is flagged, the wait says the request failed with the exit and its last line, it is not repeated, and the daemon still decides`, async () => {
          // Fails on: a failed request not saved with its end, not flagged, repeated, or letting its exit decide the check (rootRequestStep, run-release.ts).
          const r1 = await first({ request: () => answer });
          expect(r1.reqCalls.length).toBe(1);
          expect(r1.text).toMatch(new RegExp(`the request for the root step to 1\\.80\\.2 failed at 20\\d\\d-\\d\\d-\\d\\dT\\d\\d:\\d\\dZ: it is not repeated: read the root step's log and the daemon's version first: ${said.source}`));
          expect(r1.summary.join("\n")).toContain("tailscale: the request for the root step to 1.80.2 failed at");
          expect(r1.files.has(PEND)).toBe(true);
          expect(r1.text).not.toContain("uninstall tailscale");
          expect(rec(r1).verdict).toBeUndefined();
          const w = digestOf(r1);
          // The digest cuts a note at 200 characters: the advice is inside it, the command's own words may not be.
          expect(w).toContain("read the root step's log and the daemon's version first");
          expect(w).not.toContain("unrecognized");
          // The flag note repeats the wait's words: the digest says them once, on the wait line (digest.ts skips the flag note).
          expect(w.split("the request for the root step to 1.80.2 failed at").length - 1).toBe(1);
          const r2 = await later(r1, hostOf("1.78.0-tabc"), { request: () => ({ rc: 0 }) });
          expect(r2.reqCalls.length).toBe(0);
          expect(r2.text).toMatch(said);
          expect(digestOf(r2)).toMatch(said);
          // Later runs: the reads are newer than the command, so the plain advice.
          expect(r2.text).toContain("it is not repeated: run the root step by hand: it ");
          expect(r2.summary.join("\n")).toContain("tailscale: the request for the root step to 1.80.2 failed at");
          const done = await later(r2, hostOf("1.80.2-tabc"));
          expect(done.text).toMatch(/release check tailscale 1\.80\.2: attempt 1\/\d PASS/);
        });
      }
      test("a crash between the save and the end: the wait says the request may not have gone out, flags nothing as failed, and does not repeat it", async () => {
        // Fails on: a record with a time and no end asked again, or read as asked.
        const w = await waiting();
        const crashed = JSON.parse(w.files.get(PEND) as string);
        crashed.rootRequest = { at: "2026-12-22T10:05:00.000Z" };
        const r = await later(w, hostOf("1.78.0-tabc"), { files: { ...asFiles(w.files), [PEND]: JSON.stringify(crashed) } });
        expect(r.reqCalls.length).toBe(0);
        expect(r.text).toContain("the request for the root step to 1.80.2 may not have gone out: started at 2026-12-22T10:05Z with no end: it is not repeated: run the root step by hand");
        expect(digestOf(r)).toContain("may not have gone out");
      });
      test("a dry run says what a live run would do and runs nothing: ask, already asked, not asked because of a read, busy", async () => {
        // Fails on: the dry run branch of run-release.ts starting the request or changing a file, or saying nothing of it.
        const w = await waiting();
        const dry = (answer: (l: string) => { rc: number; out: string; err: string } | undefined, o: Partial<Parameters<typeof run>[0]> = {}) => later(w, answer, { dry: true, ...o });
        const ask = await dry(hostOf("1.78.0-tabc"));
        expect(ask.text).toContain("dry-run: release check tailscale 1.80.2: root step request: would ask once: /x/request --ask 1.80.2");
        const unread = await dry(reads("unread", "1.78.0-tabc"));
        expect(unread.text).toContain("root step request: would not ask: waiting for the root step to 1.80.2 (the root copy job could not be read)");
        const busy = await dry(hostOf("1.78.0-tabc"), { busy: 1 });
        expect(busy.text).toContain("root step request: would not ask yet: the host is busy (the busy check exited 1: 1 job running), the next run asks again");
        // A record already marked superseding ends in a live run before it can ask: the dry run says the same, not "would ask once".
        const sp = JSON.parse(w.files.get(PEND) as string);
        sp.rootCopy.superseding = true;
        const superseding = await later(w, hostOf("1.78.0-tabc"), { dry: true, files: { ...asFiles(w.files), [PEND]: JSON.stringify(sp) } });
        expect(superseding.text).toContain("root step request: would not ask: the release is superseded and the check would end");
        expect(superseding.text).not.toContain("would ask once");
        // An offer that cannot be read: not asked in a live run, said so in the dry run.
        const offerUnread = await dry(hostOf("1.78.0-tabc"), { noOffer: true });
        expect(offerUnread.text).toContain("root step request: would not ask: the release brew offers could not be read, the next run tries again");
        // The live order: a superseded or superseding record ends first, then the mark, then a kept request is said. A kept FAILED request must not make a dry run say "run the root step by hand" for any of these.
        const failedReq = await first({ request: () => ({ rc: 1, err: "no ticket" }) });
        const keptSuperseded = await later(failedReq, hostOf("1.78.0-tabc"), { dry: true, candidate: "1.80.3" });
        expect(keptSuperseded.text).toContain("root step request: would not ask: the release is superseded and the check would end");
        const sp2 = JSON.parse(failedReq.files.get(PEND) as string);
        sp2.rootCopy.superseding = true;
        const keptSuperseding = await later(failedReq, hostOf("1.78.0-tabc"), { dry: true, files: { ...asFiles(failedReq.files), [PEND]: JSON.stringify(sp2) } });
        expect(keptSuperseding.text).toContain("root step request: would not ask: the release is superseded and the check would end");
        const keptOtherMark = await later(failedReq, hostOf("1.78.0-tabc"), { dry: true, rootCopy: { ...rq, program: "/usr/local/libexec/other-main" } });
        expect(keptOtherMark.text).toContain("root step request: would not ask: the record's mark is not the configured root copy");
        for (const r of [keptSuperseded, keptSuperseding, keptOtherMark]) {
          expect(r.text).not.toContain("run the root step by hand");
          expect(r.reqCalls.length).toBe(0);
        }
        // An offer that is not the release waited for while the supersede's own daemon read failed (the status answers once with nothing, then as usual): not asked in a live run, said so.
        let statusCalls = 0;
        const flaky = (l: string) => (l === "tailscale status --json" && statusCalls++ === 0 ? { rc: 1, out: "", err: "" } : hostOf("1.78.0-tabc")(l));
        const changed = await later(w, flaky, { dry: true, candidate: "1.80.3" });
        expect(changed.text).toContain("root step request: would not ask: brew now offers 1.80.3");
        expect(changed.reqCalls.length).toBe(0);
        // After a FAILED result of the root step the dry run says why it would not ask.
        const stampF = new Date(Date.parse(JSON.parse(w.files.get(PEND) as string).rootCopy.startedAt) + 60_000).toISOString().replace(/\.\d+Z$/, "+0000");
        const failedStep = await dry(hostOf("1.78.0-tabc", { owner: "0" }), { files: { ...asFiles(w.files), [RESULT]: line("FAILED", stampF, "1.80.2", "swap failed") } });
        expect(failedStep.text).toContain("root step request: would not ask: the root step failed: swap failed");
        expect(failedStep.reqCalls.length).toBe(0);
        const asked = await first();
        const again = await later(asked, hostOf("1.78.0-tabc"), { dry: true });
        expect(again.text).toMatch(/root step request: the request was already made, it is not repeated: asked for the root step to 1\.80\.2 at 20/);
        for (const r of [ask, unread, busy, superseding, offerUnread, again, changed]) expect(r.reqCalls.length).toBe(0);
        // Nothing a live run would change is written (the freshness record is the dry run's own, as at the base).
        const unchanged = (r: { files: Map<string, string | Uint8Array> }) => Object.fromEntries(Object.entries(asFiles(r.files)).filter(([k]) => k !== "/state.test/freshness.json"));
        expect(unchanged(ask)).toEqual(unchanged(w));
        expect(restarts(ask)).toEqual([]);
        // The upgrade's own dry run says it too.
        const up = await run({ host: "host-a", dry: true, daemon: "none", files, rootCopy: rq, rootAnswer: hostOf("1.78.0-tabc") });
        expect(up.text).toContain("and ask for it once with the version appended (apply.tailscaleRootCopy.request) when the daemon still runs the old version");
        expect(up.reqCalls.length).toBe(0);
      });
      test("a stop that comes during the busy check starts nothing and keeps nothing; the next run asks", async () => {
        // Fails on: the stopping() question after the busy check in rootRequestStep (a stop between the first question and the start was saved as a request that ran).
        const w = await waiting();
        const stop = await later(w, hostOf("1.78.0-tabc"), { busy: 0, stopOn: "/x/busy" });
        expect(stop.reqCalls.length).toBe(0);
        expect(rec(stop).rootRequest).toBeUndefined();
        expect((await later(w, hostOf("1.78.0-tabc"), { busy: 0 })).reqCalls.length).toBe(1);
      });
      test("a command the exec refused because the run is stopping is not a request: the state comes off the record and the next run asks", async () => {
        // Fails on: the STOPPING_NOT_STARTED answer (rc 143) saved as "exited 143" and the one time used up (rootRequestStep).
        const refused = { rc: 143, out: "", err: "oupdate is stopping: not started" };
        const r1 = await first({ request: () => refused });
        expect(r1.reqCalls.length).toBe(1);
        expect(rec(r1).rootRequest).toBeUndefined();
        expect(r1.text).not.toContain("exited 143");
        expect(r1.text).not.toContain("failed at");
        const r2 = await later(r1);
        expect(r2.reqCalls.length).toBe(1);
        expect(r2.text).toMatch(ASKED);
        // A command that itself ends with 143 (not the exec's refusal) is a failed request as any other exit.
        const own = await first({ request: () => ({ rc: 143, err: "killed" }) });
        expect(own.text).toContain("it exited 143 and said killed");
      });
      test("the word appended for a release with a Homebrew suffix is the bare version", async () => {
        // Fails on: baseVersion missing on the appended word (rootRequestStep).
        const r = await run({ host: "host-a", dry: false, daemon: "none", files, reviewed: "1.80.2_1", candidate: "1.80.2_1", installed: "1.80.2_1", rootCopy: rq, rootAnswer: hostOf("1.78.0-tabc") });
        expect(r.reqCalls.length).toBe(1);
        expect(r.reqCalls[0]!.argv).toEqual(["/x/request", "--ask", "1.80.2"]);
      });
      test("a kept failed request is not said in the restored phase: the release was rolled back and is held, so the root step is not the thing to do", async () => {
        // Fails on: the phase "new" guard in run-release.ts restartOwner (the restored answer taking the request's words).
        const r1 = await first({ request: () => ({ rc: 1, err: "no ticket" }) });
        expect(r1.text).toContain("failed at");
        // The check fails and the keg goes back; the restored answer is a wait too (the job is not running after the rollback), the case in which a kept state could be said.
        const base = hostOf("1.80.2-tabc", undefined, { failCheck: true });
        let relinked = false;
        const downAfterRollback = (l: string) => {
          if (l === "brew link tailscale") relinked = true;
          return relinked && l === `launchctl print system/${LBL}` ? { rc: 113, out: "", err: "Could not find service" } : base(l);
        };
        const back = await later(r1, downAfterRollback, { request: () => ({ rc: 0 }) });
        expect(back.text).toContain("FAIL");
        expect(back.text).toContain("uninstall tailscale");
        expect(back.text).toContain("the root copy job is not running");
        expect(back.text).not.toContain("the request for the root step");
        expect(back.text).not.toContain("run the root step by hand");
        expect(back.reqCalls.length).toBe(0);
      });
      test("a kept request is said with 'run the root step by hand' only while the reads support the root step", async () => {
        // Fails on: the byHand argument of requestWords (rootRequestStep: ans.askable).
        const r1 = await first({ request: () => ({ rc: 1, err: "no ticket" }) });
        const asked = await later(r1, hostOf("1.78.0-tabc"));
        expect(asked.text).toContain("it is not repeated: run the root step by hand: it exited 1 and said no ticket");
        // The run that made the request has older reads than the command: it says to check the daemon first.
        expect(r1.text).toContain("it is not repeated: read the root step's log and the daemon's version first: it exited 1 and said no ticket");
        for (const answer of [reads("not-running", "1.78.0-tabc"), reads("running", "1.79.0-tabc"), reads("running", undefined)]) {
          const r = await later(r1, answer);
          expect(r.text).toContain("the request for the root step to 1.80.2 failed at");
          expect(r.text).toContain("it is not repeated: it exited 1 and said no ticket");
          expect(r.text).not.toContain("run the root step by hand");
        }
      });
      test("a kept request says 'by hand' unless brew's offer is known to be another release (live and dry run alike); an unread offer keeps it", async () => {
        // Fails on: byHandAdvice ignoring the offer, or the offer not shared between the live and the dry decision.
        const failedReq = await first({ request: () => ({ rc: 1, err: "no ticket" }) });
        let n = 0;
        const flaky = (l: string) => (l === "tailscale status --json" && n++ === 0 ? { rc: 1, out: "", err: "" } : hostOf("1.78.0-tabc")(l));
        const live = await later(failedReq, flaky, { candidate: "1.80.3" });
        expect(live.text).toContain("the request for the root step to 1.80.2 failed at");
        expect(live.text).not.toContain("run the root step by hand");
        n = 0;
        const dry = await later(failedReq, flaky, { dry: true, candidate: "1.80.3" });
        expect(dry.text).toContain("root step request: the request was already made, it is not repeated:");
        expect(dry.text).not.toContain("run the root step by hand");
        const unread = await later(failedReq, hostOf("1.78.0-tabc"), { noOffer: true });
        expect(unread.text).toContain("it is not repeated: run the root step by hand: it exited 1");
        const same = await later(failedReq, hostOf("1.78.0-tabc"));
        expect(same.text).toContain("it is not repeated: run the root step by hand: it exited 1");
      });
      test("brew's offer is read once for a record: a kept request adds no second read", async () => {
        // Fails on: the offer read again for the request's advice instead of shared (run-release.ts offerMemo).
        const reads = async (r: { files: Map<string, string | Uint8Array> }, rootCopy: typeof rq | typeof rc) => {
          let n = 0;
          await later(r, hostOf("1.78.0-tabc"), { rootCopy, onLine: (l: string) => void (l === "brew info --json=v2 tailscale" && n++) });
          return n;
        };
        const plain = await waiting();
        const failedReq = await first({ request: () => ({ rc: 1, err: "no ticket" }) });
        expect(await reads(failedReq, rq)).toBe(await reads(plain, rc));
      });
      test("the advice comes before what the command said, so a long last line never cuts it from the digest", async () => {
        // Fails on: the order of the advice and the command's words in requestWords (the digest cuts a note at 200 characters).
        const r = await first({ request: () => ({ rc: 1, err: "x".repeat(300) + "\n" }) });
        const w = digestOf(r);
        // The advice and the start of how it ended are inside the cut; the line's own words may be cut.
        expect(w).toContain("read the root step's log and the daemon's version first");
        expect(w).toContain("it is not repeated: read the root step's log and the daemon's version first: it exited 1");
        expect(w).toContain("the root step has to run it");
      });
      test("what the command printed is cleaned before it reaches the log, the record and the digest: control characters, redrawn frames, secrets, ';' and ', '; a '$&' stays as written", async () => {
        // Fails on: lastLine / cleaned (failureTail then oneNote), digest.ts replacing with a string ($& expanded) instead of a function.
        const token = "gh" + "p_" + "A1b2C3d4E5f6G7h8I9";
        const err = `start\nstage one\r stage two ${token}; a, b\u2028c $& end\n`;
        const r = await first({ request: () => ({ rc: 1, err }) });
        const all = [r.text, ...r.summary, r.files.get(PEND) as string, digestOf(r)].join("\n");
        expect(all).not.toContain(token);
        expect(all).not.toContain("\r");
        expect(all).not.toContain("\u2028");
        expect(rec(r).rootRequest.done.line).toBe("stage two \u2026 / a / b c $& end");
        const w = digestOf(r);
        // The whole release-check part is still there, with the advice inside the digest's cut.
        expect(w).toContain("the root step has to run it");
        expect(w).toContain("read the root step's log and the daemon's version first");
        expect(w).not.toContain("unrecognized");
        // A later run's line is short enough to show the command's words: the dollar-ampersand is the command's, not the matched text.
        const w2 = digestOf(await later(r, hostOf("1.78.0-tabc")));
        expect(w2).toContain("it exited 1 and said stage two \u2026 / a / b c $& end");
      });
      test("a command that cannot start, and a busy check's reason, are cleaned the same way", async () => {
        // Fails on: cleaned() missing on the cannot-start text (thrown or spawn failure) or on the busy reason (rootRequestStep).
        const token = "gh" + "p_" + "A1b2C3d4E5f6G7h8I9";
        const dirty = `bad\u2028path; ${token}, x`;
        const thrown = await first({ request: () => "throw", throwText: dirty });
        const spawnFail = await first({ request: () => ({ rc: 127, spawnFailed: true as const, err: dirty }) });
        for (const r of [thrown, spawnFail]) {
          const all = [r.text, ...r.summary, r.files.get(PEND) as string, digestOf(r)].join("\n");
          expect(all).not.toContain(token);
          expect(all).not.toContain("\u2028");
          expect(r.text).toContain("it could not start and said bad path / \u2026");
        }
        const busy = await first({ busyAfter: "brew upgrade tailscale", busyOut: dirty });
        const all = [busy.text, ...busy.summary, digestOf(busy)].join("\n");
        expect(all).not.toContain(token);
        expect(all).not.toContain("\u2028");
        expect(busy.text).toContain("the host is busy");
        expect(digestOf(busy)).toContain("the host is busy");
      });
      test("a request state on the record that cannot be read counts as a request that may have gone out: never asked again", async () => {
        // Fails on: rootRequestOf returning undefined for a damaged state (the command would run again).
        const w = await waiting();
        for (const bad of ["garbage", 7, null, { at: "not a time" }, { at: 5 }, []]) {
          const damaged = JSON.parse(w.files.get(PEND) as string);
          damaged.rootRequest = bad;
          const r = await later(w, hostOf("1.78.0-tabc"), { files: { ...asFiles(w.files), [PEND]: JSON.stringify(damaged) } });
          expect([JSON.stringify(bad), r.reqCalls.length]).toEqual([JSON.stringify(bad), 0]);
          expect(r.text).toContain("the request for the root step to 1.80.2 may not have gone out: started at an unknown time with no end: it is not repeated: run the root step by hand");
        }
      });
      for (const [name, outcome, version] of [["RESTORED", "RESTORED", "1.78.0"], ["UNDONE", "UNDONE", "-"]] as const) {
        test(name + " result for this attempt: somebody took the root step back on purpose, so nothing is asked and the wait says so; one from before the attempt does not stop it", async () => {
          // Fails on: takenBack in rootStepForNew (askable not stopped by it), its label or time conditions, or the wait's words (rootRequestStep).
          const w = await waiting();
          const started = Date.parse(JSON.parse(w.files.get(PEND) as string).rootCopy.startedAt);
          const stamp = (ms: number) => new Date(started + ms).toISOString().replace(/\.\d+Z$/, "+0000");
          const r = await later(w, hostOf("1.78.0-tabc", { owner: "0" }), { files: { ...asFiles(w.files), [RESULT]: line(outcome, stamp(60_000), version, "taken back") } });
          expect(r.reqCalls.length).toBe(0);
          expect(rec(r).rootRequest).toBeUndefined();
          expect(r.text).toContain("not asked for the root step to 1.80.2: its " + outcome + " result for this attempt says it was taken back on purpose");
          expect(digestOf(r)).toContain("taken back on purpose");
          // The dry run says the same, not "would ask once".
          const dry = await later(w, hostOf("1.78.0-tabc", { owner: "0" }), { dry: true, files: { ...asFiles(w.files), [RESULT]: line(outcome, stamp(60_000), version, "taken back") } });
          expect(dry.reqCalls.length).toBe(0);
          expect(dry.text).toContain("root step request: would not ask: its " + outcome + " result for this attempt says it was taken back on purpose");
          // A request that was already made and failed is still said, but no longer with "run the root step by hand": the root step was taken back on purpose.
          const failedFirst = await first({ request: () => ({ rc: 1, err: "no ticket" }) });
          const startedAt = Date.parse(rec(failedFirst).rootCopy.startedAt);
          const kept = await later(failedFirst, hostOf("1.78.0-tabc", { owner: "0" }), { files: { ...asFiles(failedFirst.files), [RESULT]: line(outcome, new Date(startedAt + 60_000).toISOString().replace(/\.\d+Z$/, "+0000"), version, "taken back") } });
          expect(kept.text).toContain("the request for the root step to 1.80.2 failed at");
          expect(kept.text).not.toContain("run the root step by hand");
          // Before the attempt began: no news, so it asks.
          const old = await later(w, hostOf("1.78.0-tabc", { owner: "0" }), { files: { ...asFiles(w.files), [RESULT]: line(outcome, stamp(-120_000), version, "taken back") } });
          expect(old.reqCalls.length).toBe(1);
          // Another label's line says nothing of this host.
          const other = await later(w, hostOf("1.78.0-tabc", { owner: "0" }), { files: { ...asFiles(w.files), [RESULT]: line(outcome, stamp(60_000), version).replace("label=" + LBL, "label=com.example.other") } });
          expect(other.reqCalls.length).toBe(1);
        });
      }
      test("brew's offer is read before asking: an unread offer asks nothing in this run and says so, the next run asks", async () => {
        // Fails on: env.offer() not asked, or an undefined answer taken for the release waited for (rootRequestStep).
        const w = await waiting();
        const r = await later(w, hostOf("1.78.0-tabc"), { noOffer: true });
        expect(r.reqCalls.length).toBe(0);
        expect(rec(r).rootRequest).toBeUndefined();
                expect(r.text).toContain("not asked for the root step to 1.80.2 in this run: the release brew offers could not be read: the next run tries again");
        expect((await later(w, hostOf("1.78.0-tabc"))).reqCalls.length).toBe(1);
      });
      test("a request that was made and then followed by a RESTORED or UNDONE result: the wait and the digest say it was taken back on purpose, not that the root step has to run", async () => {
        // Fails on: takenBack not read in the kept branch (rootRequestStep, requestWords), or digest.ts keeping "the root step has to run it".
        const stampOf = (r: { files: Map<string, string | Uint8Array> }, ms: number) => new Date(Date.parse(rec(r).rootCopy.startedAt) + ms).toISOString().replace(/\.\d+Z$/, "+0000");
        const withResult = (r: { files: Map<string, string | Uint8Array> }, o: string, v: string) => ({ files: { ...asFiles(r.files), [RESULT]: line(o, stampOf(r, 60_000), v, "taken back") } });
        const cases: [string, Awaited<ReturnType<typeof first>>, string, string][] = [
          ["asked then RESTORED", await first(), "RESTORED", "1.78.0"],
          ["failed then UNDONE", await first({ request: () => ({ rc: 1, err: "no ticket" }) }), "UNDONE", "-"],
        ];
        for (const [name, r1, outcome, version] of cases) {
          const r = await later(r1, hostOf("1.78.0-tabc", { owner: "0" }), withResult(r1, outcome, version));
          expect([name, r.reqCalls.length]).toEqual([name, 0]);
          expect(r.text).toContain("its " + outcome + " result for this attempt says it was taken back on purpose");
          expect(r.text).not.toContain("run the root step by hand");
          const w = digestOf(r);
          expect([name, w.includes("its root step was taken back on purpose: run it again only if you want this release, or give the upgrade up and pin tailscale, else the next run tries it again")]).toEqual([name, true]);
          expect(w).not.toContain("the root step has to run it");
          expect(w).not.toContain("unrecognized");
          // The dry run of a kept request says the same.
          const dry = await later(r1, hostOf("1.78.0-tabc", { owner: "0" }), { dry: true, ...withResult(r1, outcome, version) });
          expect(dry.text).toContain("root step request: the request was already made, it is not repeated:");
          expect(dry.text).toContain("its " + outcome + " result for this attempt says it was taken back on purpose");
        }
        // A request that may not have gone out (no end saved), then RESTORED: said through the digest too.
        const crashedBase = await waiting();
        const crashedRec = JSON.parse(crashedBase.files.get(PEND) as string);
        crashedRec.rootRequest = { at: "2026-12-22T10:05:00.000Z" };
        const crashed = await later(crashedBase, hostOf("1.78.0-tabc", { owner: "0" }), { files: { ...asFiles(crashedBase.files), [PEND]: JSON.stringify(crashedRec), [RESULT]: line("RESTORED", stampOf(crashedBase, 60_000), "1.78.0", "taken back") } });
        expect(crashed.text).toContain("may not have gone out");
        expect(crashed.text).toContain("its RESTORED result for this attempt says it was taken back on purpose");
        expect(digestOf(crashed)).toContain("its root step was taken back on purpose");
        expect(digestOf(crashed)).toContain("may not have gone out");
        // Nothing asked at all (no request key when the record was made), then RESTORED, with the key set now.
        const w0 = await waiting();
        const none = await later(w0, hostOf("1.78.0-tabc", { owner: "0" }), withResult(w0, "RESTORED", "1.78.0"));
        expect(none.reqCalls.length).toBe(0);
        const wd = digestOf(none);
        expect(wd).toContain("its root step was taken back on purpose: run it again only if you want this release, or give the upgrade up and pin tailscale, else the next run tries it again");
        expect(wd).not.toContain("the root step has to run it");
        // Without the request words the line stays as it is.
        const plain = await later(w0, hostOf("1.78.0-tabc", { owner: "0" }), { rootCopy: rc, ...withResult(w0, "RESTORED", "1.78.0") });
        expect(digestOf(plain)).toContain("the root step has to run it");
      });
      test("a request state whose end has no exit number is a damaged end: it may not have gone out, never 'exited undefined'", async () => {
        // Fails on: the typeof rc check of rootRequestOf.
        const w = await waiting();
        const damaged = JSON.parse(w.files.get(PEND) as string);
        damaged.rootRequest = { at: "2026-12-22T10:05:00.000Z", done: { how: "exit" } };
        const r = await later(w, hostOf("1.78.0-tabc"), { files: { ...asFiles(w.files), [PEND]: JSON.stringify(damaged) } });
        expect(r.reqCalls.length).toBe(0);
        expect(r.text).toContain("may not have gone out");
        expect(r.text).not.toContain("undefined");
      });
      test("no `request` set: every run and text as at the base, and nothing is asked", async () => {
        // Fails on: any text or call of the request path without the key.
        const r1 = await first({ rootCopy: rc });
        const r2 = await later(r1, hostOf("1.78.0-tabc"), { rootCopy: rc });
        const d = await later(r1, hostOf("1.78.0-tabc"), { rootCopy: rc, dry: true });
        for (const r of [r1, r2, d]) {
          expect(r.reqCalls.length).toBe(0);
          expect(r.text).not.toMatch(/asked for the root step|request/);
        }
        expect(r2.text).toContain("tailscale: waiting for the root step to 1.80.2");
        expect(rec(r2).rootRequest).toBeUndefined();
      });
    });
    describe("a release superseded while it waits", () => {
      const SWEEP = "/state.test/tailscale-sweep/1.80.2.json";
      const first = () => run({ host: "host-a", dry: false, daemon: "none", files, rootCopy: rc, rootAnswer: (l) => hostOf("1.78.0-tabc")(l) });
      const later = (r: Awaited<ReturnType<typeof run>>, version: string, o: { extra?: Partial<Parameters<typeof run>[0]>; files?: Record<string, string> } = {}) =>
        run({ host: "host-a", dry: false, daemon: "none", startUpgraded: true, formulas: "", lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n"], files: { ...asFiles(r.files), ...o.files }, rootCopy: rc, rootAnswer: hostOf(version), ...o.extra });
      const ended = (r: Awaited<ReturnType<typeof run>>) => {
        expect(r.text).toContain("tailscale: 1.80.2 superseded by 1.80.3 before the root step ran, keg back on 1.78.0");
        expect(r.text).toContain("release check tailscale: uninstall tailscale — ok");
        expect(r.files.has(PEND)).toBe(false);
        expect(r.files.has("/state.test/release-checks/holds/tailscale.json")).toBe(false);
        expect(r.files.has(SWEEP)).toBe(false);
        expect(r.text).not.toContain("FAILED");
        expect(r.text).not.toContain("release-check:tailscale");
        expect(restarts(r)).toEqual([]);
      };
      test("the daemon still on the old version and another release on offer: the keg goes back, the record ends, no failure, no hold, no sweep record of the superseded release", async () => {
        // Fails on: supersededNow (the daemon must still be on `from`, the offer must differ from `to`) and the supersede branch of run-release.ts.
        const r1 = await first();
        const sweep = `${JSON.stringify({ host: "host-a", version: "1.80.2", status: "verified", at: "x" })}\n`;
        ended(await later(r1, "1.78.0-tabc", { extra: { candidate: "1.80.3" }, files: { [SWEEP]: sweep } }));
      });
      test("the next attempt after a supersede is a fresh one: the new release is upgraded and waits", async () => {
        const r1 = await first();
        const r2 = await later(r1, "1.78.0-tabc", { extra: { candidate: "1.80.3" } });
        expect(r2.files.has(PEND)).toBe(false);
      });
      test("the offer is the release waited for, or the daemon is on another version: it waits", async () => {
        // Fails on: supersededNow answering true for an offer equal to `to`, or for a daemon not on `from`.
        const r1 = await first();
        const same = await later(r1, "1.78.0-tabc", { extra: { candidate: "1.80.2" } });
        expect(same.text).toContain("tailscale: waiting for the root step to 1.80.2");
        expect(same.files.has(PEND)).toBe(true);
        const third = await later(r1, "1.79.0-tabc", { extra: { candidate: "1.80.3" } });
        expect(third.text).toContain("tailscale: waiting for the root step to 1.80.2 (the daemon is on a third version 1.79.0)");
        expect(third.text).not.toContain("superseded");
      });
      test("an unread offer or an unread daemon keeps waiting", async () => {
        // Fails on: an unread value counted as a change.
        const r1 = await first();
        const noOffer = await later(r1, "1.78.0-tabc", { extra: { infoFails: true, candidate: "1.80.3" } });
        expect(noOffer.text).not.toContain("superseded");
        expect(noOffer.files.has(PEND)).toBe(true);
        const noDaemon = await later(r1, "", { extra: { candidate: "1.80.3" } });
        expect(noDaemon.text).not.toContain("superseded");
        expect(noDaemon.text).toContain("tailscale: waiting for the root step to 1.80.2");
        expect(noDaemon.files.has(PEND)).toBe(true);
      });
      test("a crash after the supersede step was saved and before the uninstall: the next run finishes the supersede, whatever the offer says now", async () => {
        // Fails on: the superseding flag not being saved before the rollback (or not being read): the next run would wait again.
        const r1 = await first();
        const rec = JSON.parse(r1.files.get(PEND) as string);
        const saved = { ...rec, rootCopy: { ...rec.rootCopy, superseding: true }, invalidate: ["1.80.2"] };
        const r = await later(r1, "1.78.0-tabc", { extra: { candidate: "1.80.2" }, files: { [PEND]: JSON.stringify(saved) } });
        expect(r.text).toContain("tailscale: 1.80.2 superseded before the root step ran, keg back on 1.78.0");
        expect(r.files.has(PEND)).toBe(false);
      });
      test("the step is saved before the uninstall: the record read when the uninstall runs already says superseding and lists the sweep record to remove", async () => {
        // Fails on: savePending after the rollback instead of before it.
        const r1 = await first();
        let seen: { rootCopy?: { superseding?: boolean }; invalidate?: string[] } | undefined;
        await later(r1, "1.78.0-tabc", { extra: { candidate: "1.80.3", onLine: (l, f) => { if (l === "brew uninstall tailscale") seen = JSON.parse(f.get(PEND) as string); } } });
        expect(seen?.rootCopy?.superseding).toBe(true);
        expect(seen?.invalidate).toEqual(["1.80.2"]);
      });
      test("a rollback that fails keeps the record, flagged with the reason: no failed record, no hold; the next run goes on", async () => {
        const r1 = await first();
        const base = hostOf("1.78.0-tabc");
        const r = await later(r1, "1.78.0-tabc", { extra: { candidate: "1.80.3", rootAnswer: (l: string) => (l === "brew link tailscale" ? { rc: 1, out: "", err: "no" } : base(l)) } });
        expect(r.files.has(PEND)).toBe(true);
        expect(r.text).toContain("tailscale: 1.80.2 superseded, not ended: brew link tailscale failed");
        expect(r.files.has("/state.test/release-checks/holds/tailscale.json")).toBe(false);
        expect(JSON.parse(r.files.get(PEND) as string).verdict).toBeUndefined();
        // The state a stopped supersede really leaves: the new keg is gone and the link is missing (brew uninstall removed both).
        const done = await later(r, "1.78.0-tabc", { extra: { candidate: "1.80.3", startUpgraded: false, startUninstalled: true } });
        expect(done.text).toContain("tailscale: 1.80.2 superseded before the root step ran, keg back on 1.78.0");
        expect(done.files.has(PEND)).toBe(false);
      });
    });
    describe("a failed reach check on a root-copy host", () => {
      const first = () => run({ host: "host-a", dry: false, daemon: "none", files, rootCopy: rc, rootAnswer: (l) => hostOf("1.78.0-tabc")(l) });
      const later = (r: Awaited<ReturnType<typeof run>>, answer: (l: string) => { rc: number; out: string; err: string } | undefined, o: { files?: Record<string, string>; extra?: Partial<Parameters<typeof run>[0]> } = {}) =>
        run({ host: "host-a", dry: false, daemon: "none", startUpgraded: true, formulas: "", lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n"], files: { ...asFiles(r.files), ...o.files }, rootCopy: rc, rootAnswer: answer, ...o.extra });
      test("the daemon on the new version and the check failing: keg back, failed record, hold; the daemon is not on the old version, so it ends flagged root restore needed, never a PASS, and nothing is restarted", async () => {
        // Fails on: restartOwner("restored") restarting the daemon, or taking a daemon still on `to` for restored.
        const r1 = await first();
        const r = await later(r1, hostOf("1.80.2-tabc", undefined, { failCheck: true }));
        expect(r.text).toContain("release check tailscale: daemon still on 1.80.2: root restore needed");
        expect(r.text).toContain("tailscale 1.80.2 FAIL, keg rolled back to 1.78.0 (held), daemon still on 1.80.2: root restore needed");
        expect(r.files.has("/state.test/release-checks/holds/tailscale.json")).toBe(true);
        expect(JSON.parse(r.files.get("/state.test/tailscale-sweep/1.80.2.json") as string).status).toBe("failed");
        expect(r.text).not.toContain("1.78.0: attempt");
        expect(r.text).not.toContain("PASS");
        expect(restarts(r)).toEqual([]);
        const w = renderDigest({ host: "studio", date: "2026-11-03", log: `=== studio summary ===\n${r.summary.filter((l) => !l.startsWith("===")).map((l) => `  ${l}`).join("\n")}\n` }).split("## Waiting on you")[1] ?? "";
        expect(w).toContain("tailscale: the keg is back on 1.78.0 and the daemon is not (daemon still on 1.80.2): the root step has to restore the copy");
      });
      test("the daemon back on the old version after the rollback: the restored check runs as for any rollback, still nothing restarted", async () => {
        // Fails on: rootStepForRestored answering failed for a daemon that is on `from`.
        const r1 = await first();
        const r = await later(r1, hostOf("1.80.2-tabc", undefined, { failCheck: true, afterLink: "1.78.0-tabc" }));
        expect(r.text).toContain("release check tailscale 1.78.0: attempt 1/2 PASS");
        expect(r.text).toContain("tailscale 1.80.2 FAIL, rolled back to 1.78.0 (held, 1.78.0 PASS)");
        expect(r.text).not.toContain("root restore needed");
        expect(restarts(r)).toEqual([]);
      });
      const waitingOf = (r: { summary: string[] }) => renderDigest({ host: "studio", date: "2026-11-03", log: `=== studio summary ===\n${r.summary.filter((l) => !l.startsWith("===")).map((l) => `  ${l}`).join("\n")}\n` }).split("## Waiting on you")[1] ?? "";
      const notices = (r: { text: string }) => r.text.split("\n").filter((l) => l.startsWith("[notify] 🚨")).length;
      /** After the rollback's relink the job and the daemon answer as given (before it the first run's ordinary host answers). */
      const afterRollback = (print: { rc: number; out: string; err?: string }, daemon: string | undefined) => {
        const base = hostOf("1.80.2-tabc", undefined, { failCheck: true, afterLink: daemon ?? "" });
        let linked = false;
        return (l: string) => {
          if (linked && l === `launchctl print system/${LBL}`) return { err: "", ...print };
          const r = base(l);
          if (l === "brew link tailscale") linked = true;
          return r;
        };
      };
      test("a print that timed out is not 'not running': the version that was read is said, the check waits flagged with no failure notice and no pointer to the restore", async () => {
        // Fails on: readDaemon turning a timed-out print into "not running" (and the notice and the restore pointer with it), or dropping the version that was read.
        const r = await later(await first(), afterRollback({ rc: 124, out: "" }, "1.80.2-tabc"));
        expect(r.text).toContain("tailscale 1.80.2 FAIL, keg rolled back to 1.78.0 (held), the root copy job could not be read (the daemon answering runs 1.80.2), waiting for it");
        expect(r.text).not.toContain("the root copy job is not running");
        expect(notices(r)).toBe(0);
        expect(JSON.parse(r.files.get(PEND) as string).restoredNotice).toBeUndefined();
        expect(r.summary.join("\n")).toContain("release-check:tailscale");
        expect(waitingOf(r)).toContain("the root copy job could not be read");
        expect(waitingOf(r)).not.toContain("root step's restore");
        expect(restarts(r)).toEqual([]);
      });
      test("a print that failed some other way is unread too, and one with no program line is unread", async () => {
        // Fails on: the rc test of the unread branch (any rc but 113 read as not running) and the missing-program branch.
        for (const print of [{ rc: 1, out: "", err: "Operation not permitted" }, { rc: 0, out: "\tstate = running\n" }]) {
          const r = await later(await first(), afterRollback(print, "1.78.0-tabc"));
          expect(r.text).toContain("the root copy job could not be read (the daemon answering runs 1.78.0), waiting for it");
          expect(notices(r)).toBe(0);
        }
      });
      test("a job that runs another program is named: with the daemon on the old version it says check the job, on another version it ends as root restore needed", async () => {
        // Fails on: the "other" branch of rootStepForRestored (waiting instead of failing, or not naming the program).
        const r = await later(await first(), afterRollback({ rc: 0, out: "\tstate = running\n\tprogram = /elsewhere/ts-copy\n" }, "1.78.0-tabc"));
        // The daemon is on the old version but not from the root copy: said so (not "the daemon is not on 1.78.0"), the job named.
        expect(r.text).toContain(`the daemon is on 1.78.0 but not from the root copy (the job runs /elsewhere/ts-copy, not ${PROG}): check the job`);
        expect(r.text).not.toContain("root restore needed");
        const third = await later(await first(), afterRollback({ rc: 0, out: "\tstate = running\n\tprogram = /elsewhere/ts-copy\n" }, "1.79.0-tabc"));
        expect(third.text).toContain(`the root copy job runs /elsewhere/ts-copy, not ${PROG}, its version 1.79.0: root restore needed`);
        expect(notices(r)).toBe(1);
        expect(r.files.has(PEND)).toBe(false);
        expect(restarts(r)).toEqual([]);
      });
      test("a job that is not running, with a daemon version that was read, says both", async () => {
        // Fails on: dropping the version read (the not-running branch of rootStepForRestored).
        const r = await later(await first(), afterRollback({ rc: 113, out: "", err: "Could not find service" }, "1.80.2-tabc"));
        expect(r.text).toContain("the root copy job is not running (the daemon answering runs 1.80.2), waiting for it");
        expect(notices(r)).toBe(1);
        expect(waitingOf(r)).toContain("run the root step's restore only if the daemon is confirmed not on 1.78.0, or remove");
        expect(waitingOf(r)).not.toContain("no daemon answers");
        // The job not running and no daemon answering at all: the restore is also right.
        const none = await later(await first(), afterRollback({ rc: 113, out: "", err: "Could not find service" }, undefined));
        expect(waitingOf(none)).toContain("the root copy job is not running and the daemon's version could not be read");
        expect(waitingOf(none)).toContain("confirmed not on 1.78.0 or if no daemon answers at all, or remove");
      });
      for (const [name, answer, why, sends] of [
        // A failed read alone (the version) sends no failure notice and sets no restoredNotice; the flag and the digest line come every run.
        ["its version cannot be read", { afterLink: "" }, "the daemon's version could not be read", false],
        ["the job is not running", { afterLink: "1.78.0-tabc", jobDown: true }, "the root copy job is not running (the daemon answering runs 1.78.0)", true],
      ] as const) {
        test(`after the rollback ${name}: the check waits but never quietly: the FAIL note and the flag every run, ${sends ? "the failure notice once" : "no failure notice for a failed read alone"}, a digest line, and a later run that reads it goes on`, async () => {
          // Fails on: release-checks.ts waiting without `failed` (quiet), without the saved notice (sent every run, or never), or the job-down case read as a version.
          const base = hostOf("1.80.2-tabc", undefined, { failCheck: true, ...answer });
          const down = (l: string) => (answer.jobDown && l === `launchctl print system/${LBL}` && relinkedSeen() ? { rc: 113, out: "", err: "not found" } : base(l));
          let linked = false;
          const relinkedSeen = () => linked;
          const wrapped = (l: string) => {
            const r = down(l);
            if (l === "brew link tailscale") linked = true;
            return r;
          };
          const r1 = await first();
          const r = await later(r1, wrapped);
          expect(r.text).toContain(`tailscale 1.80.2 FAIL, keg rolled back to 1.78.0 (held), ${why}, waiting for it`);
          expect(r.text).not.toContain("root restore needed");
          expect(r.summary.join("\n")).toContain("release-check:tailscale");
          expect(notices(r)).toBe(sends ? 1 : 0);
          const saved = JSON.parse(r.files.get(PEND) as string);
          expect(saved.verdict).toBe("fail");
          expect(saved.restoredNotice).toBe(sends ? true : undefined);
          expect(waitingOf(r)).toContain(`failed and its keg is back on 1.78.0, but ${why}`);
          expect(waitingOf(r)).toContain("remove the pending record");
          // The next run, the daemon still unread: said again, flagged again, no second notice.
          const again = await later(r, (l) => (l === `launchctl print system/${LBL}` && answer.jobDown ? { rc: 113, out: "", err: "" } : l === "tailscale status --json" ? { rc: 1, out: "", err: "" } : hostOf("1.78.0-tabc")(l)), { extra: { startUpgraded: false, startUninstalled: true, startLinkedBack: true } });
          expect(again.text).toContain(`${answer.jobDown ? "the root copy job is not running and the daemon's version could not be read" : why}, waiting for it`);
          expect(again.summary.join("\n")).toContain("release-check:tailscale");
          expect(notices(again)).toBe(0);
          const next = await later(again, hostOf("1.78.0-tabc"), { extra: { startUpgraded: false, startUninstalled: true, startLinkedBack: true } });
          expect(next.text).toContain("release check tailscale 1.78.0: attempt 1/2 PASS");
          expect(next.files.has(PEND)).toBe(false);
          expect(restarts(next)).toEqual([]);
        });
      }
    });
    describe("a restored host, and a host whose setting was removed", () => {
      const restoredResult = (v: string) => `RESTORED 2026-12-20T04:33:13+0000 label=${LBL} version=${v} bottle=b sha256=abc restored by hand\n`;
      test("RESTORED and the daemon on that version: the report and the hold say restored to 1.70.0, never root step due", async () => {
        // Fails on: pinned-daemon.ts and rootCopyNotReady ignoring a RESTORED result for the version the daemon runs.
        const r = await run({ host: "host-a", dry: false, daemon: "none", files: { ...files, [RESULT]: restoredResult("1.70.0") }, rootCopy: rc, rootAnswer: hostOf("1.70.0-tabc", {}) });
        expect(r.text).toContain("root copy was restored to 1.70.0 and runs it on purpose, the keg is on 1.78.0");
        expect(r.text).toContain("tailscale: root copy 1.70.0 (intended), restored to 1.70.0, the keg is 1.78.0");
        expect(r.text).not.toContain("root step due");
        expect(r.brew.filter((c) => c.startsWith("brew upgrade"))).toEqual([]);
        const w = renderDigest({ host: "studio", date: "2026-11-03", log: `=== studio summary ===\n${r.summary.filter((l) => !l.startsWith("===")).map((l) => `  ${l}`).join("\n")}\n` });
        expect(w).toContain("restored to 1.70.0");
        expect(w.split("## Waiting on you")[1] ?? "").not.toContain("root step due");
      });
      test("RESTORED for another version than the one the daemon runs does not excuse the daemon: root step due", async () => {
        const r = await run({ host: "host-a", dry: false, daemon: "none", files: { ...files, [RESULT]: restoredResult("1.60.0") }, rootCopy: rc, rootAnswer: hostOf("1.70.0-tabc", {}) });
        expect(r.text).toContain("the root step is due");
      });
      test("the setting removed while a marked record waits: it keeps waiting, flagged, and never takes the ordinary restart", async () => {
        // Fails on: the marked branch being skipped when the setting is gone (the ordinary restart of the daemon).
        const first = await run({ host: "host-a", dry: false, daemon: "none", files, rootCopy: rc, rootAnswer: hostOf("1.78.0-tabc") });
        const r = await run({ host: "host-a", dry: false, daemon: "none", startUpgraded: true, formulas: "", lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n"], files: asFiles(first.files), rootAnswer: hostOf("1.78.0-tabc") });
        expect(r.text).toContain("apply.tailscaleRootCopy is no longer set, the check keeps waiting and never restarts the daemon");
        expect(restarts(r)).toEqual([]);
        expect(r.files.has(PEND)).toBe(true);
        expect(r.summary.join("\n")).toContain("apply.tailscaleRootCopy is gone while its root-copy check is open");
      });
    });
    describe("what a marked record changes, and what it leaves as it was", () => {
      const lsofNone = ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n"];
      const record = { formula: "tailscale", full: "tailscale", rack: "/brew/Cellar/tailscale", from: "1.78.0", to: "1.80.2", gated: "1.80.2", beforeRan: false, at: "x", upgradeStarted: true, upgraded: true, trusted: false };
      const mark = { label: LBL, program: PROG, result: RESULT, startedAt: "2026-12-20T00:00:00.000Z" };
      const base = { host: "host-a", dry: false, daemon: "none" as const, startUpgraded: true, formulas: "", lsof: lsofNone, rootCopy: rc };
      test("a record with the mark is worked, the same record without it is set aside untouched", async () => {
        // Fails on: setsAsideOpenRecord (tailscale-root-copy.ts) ignoring the mark in either direction.
        const marked = await run({ ...base, files: { ...files, [PEND]: JSON.stringify({ ...record, rootCopy: mark }) }, rootAnswer: hostOf("1.78.0-tabc") });
        expect(marked.text).toContain("tailscale: waiting for the root step to 1.80.2");
        const old = await run({ ...base, files: { ...files, [PEND]: JSON.stringify(record) }, rootAnswer: hostOf("1.78.0-tabc") });
        expect(old.text).toContain("a check of 1.80.2 from before the root copy is open");
        expect(old.text).not.toContain("waiting for the root step");
        expect(old.files.get(PEND)).toBe(JSON.stringify(record));
      });
      test("a mark with the wrong shape is no mark: the record is set aside", async () => {
        for (const bad of [{ ...mark, startedAt: "soon" }, { ...mark, program: "relative/path" }, { ...mark, label: "" }, "yes"]) {
          const r = await run({ ...base, files: { ...files, [PEND]: JSON.stringify({ ...record, rootCopy: bad }) }, rootAnswer: hostOf("1.78.0-tabc") });
          expect(r.text).toContain("from before the root copy is open");
        }
      });
      test("a crash between the upgrade and the first wait: the record has the mark and no installed version; the next run reads it and waits", async () => {
        // Fails on: the mark missing from the record saved before brew upgrade (see the test on the first save).
        const { to: _t, upgraded: _u, ...early } = record;
        const r = await run({ ...base, files: { ...files, [PEND]: JSON.stringify({ ...early, rootCopy: mark }) }, rootAnswer: hostOf("1.78.0-tabc") });
        expect(r.text).toContain("tailscale: waiting for the root step to 1.80.2");
        expect(restarts(r)).toEqual([]);
      });
      test("a record a stopped waiter left for tailscale, with an empty queue: the run itself says it and removes it, and starts no waiter", async () => {
        // Fails on: run-release.ts not reading the leftover record (with an empty queue no waiter starts to say it): the record stayed and the digest never heard.
        const inprogress = "/state.test/owner-restarts/inprogress.json";
        const item = { label: "sh.brew.tailscale", target: "system/sh.brew.tailscale", pid: "77", keg: "/brew/Cellar/tailscale/1.78.0" };
        const started = await run({ ...base, waiter: true, files: { ...files, [inprogress]: JSON.stringify({ phase: "restarting", item, path: "/Library/LaunchDaemons/sh.brew.tailscale.plist" }) }, rootAnswer: hostOf("1.78.0-tabc") });
        expect(started.text).toContain("sh.brew.tailscale restart interrupted before this host moved to a root copy (the waiter stopped mid-restart), not retried: the job may be unloaded, check whether it is loaded");
        expect(started.files.has(inprogress)).toBe(false);
        expect([...started.files.keys()].some((k) => /owner-restarts\/outcomes\/.*-run-1\.txt$/.test(k))).toBe(true);
        expect(started.spawned.length).toBe(0);
        const never = await run({ ...base, waiter: true, files: { ...files, [inprogress]: JSON.stringify({ phase: "waiting", item }) }, rootAnswer: hostOf("1.78.0-tabc") });
        expect(never.text).not.toContain("may be unloaded");
        expect(never.files.has(inprogress)).toBe(false);
        // Another job's record is the waiter's, untouched.
        const other = JSON.stringify({ phase: "restarting", item: { label: "org.example.svc", target: "gui/501/org.example.svc", pid: "20", keg: "/brew/Cellar/bun/1.0" }, path: "/x" });
        const kept = await run({ ...base, waiter: true, files: { ...files, [inprogress]: other }, rootAnswer: hostOf("1.78.0-tabc") });
        expect(kept.files.get(inprogress)).toBe(other);
      });
      test("a dry run over a record whose setting is gone says it would keep waiting, not restart its owner (N6)", async () => {
        // Fails on: the dry-run branch of run-release.ts for p.rootCopy with no setting: it said "would restart its owner and run the check".
        const gone = await run({ host: "host-a", dry: true, daemon: "none", startUpgraded: true, formulas: "", lsof: lsofNone, files: { ...files, [PEND]: JSON.stringify({ ...record, rootCopy: mark }) }, rootAnswer: hostOf("1.78.0-tabc") });
        expect(gone.text).toContain("pending — would keep waiting and restart nothing: apply.tailscaleRootCopy is no longer set");
        expect(gone.text).not.toContain("would restart its owner");
        expect(gone.text).not.toContain("put the keg back");
        // A record with a verdict that is already rolled back (or a PASS): the daemon is read and the check ends, or waits if it cannot be read; the keg is not put back again.
        const rolled = await run({ host: "host-a", dry: true, daemon: "none", startUpgraded: true, formulas: "", lsof: lsofNone, files: { ...files, [PEND]: JSON.stringify({ ...record, rootCopy: mark, verdict: "fail", rolledBack: true }) }, rootAnswer: hostOf("1.78.0-tabc") });
        expect(rolled.text).toContain("would read the daemon and end the check, or wait if it cannot be read, and restart nothing: apply.tailscaleRootCopy is no longer set");
        expect(rolled.text).not.toContain("put the keg back");
        // A saved PASS (not rolled back): the live run ends the check on it and reads no daemon.
        const passed = await run({ host: "host-a", dry: true, daemon: "none", startUpgraded: true, formulas: "", lsof: lsofNone, files: { ...files, [PEND]: JSON.stringify({ ...record, rootCopy: mark, verdict: "pass" }) }, rootAnswer: hostOf("1.78.0-tabc") });
        expect(passed.text).toContain("would end the check on its saved PASS, read no daemon, and restart nothing: apply.tailscaleRootCopy is no longer set");
        // A saved FAIL not rolled back yet: a live run puts the keg back first (restarting nothing), and the dry run says so.
        const failed = await run({ host: "host-a", dry: true, daemon: "none", startUpgraded: true, formulas: "", lsof: lsofNone, files: { ...files, [PEND]: JSON.stringify({ ...record, rootCopy: mark, verdict: "fail" }) }, rootAnswer: hostOf("1.78.0-tabc") });
        expect(failed.text).toContain("would put the keg back (the saved FAIL), then read the daemon and end the check, or wait if it cannot be read, and restart nothing: apply.tailscaleRootCopy is no longer set");
      });
      test("a dry run over a marked record says what a live run would do and changes nothing", async () => {
        const r = await run({ ...base, dry: true, files: { ...files, [PEND]: JSON.stringify({ ...record, rootCopy: mark }) }, rootAnswer: hostOf("1.78.0-tabc") });
        expect(r.text).toContain("dry-run: release check tailscale 1.80.2 pending — would restart nothing: it reads the daemon and the root step's result");
        expect(r.files.get(PEND)).toBe(JSON.stringify({ ...record, rootCopy: mark }));
        expect(restarts(r)).toEqual([]);
      });
      test("no path restarts tailscale on this host: a restart helper, a staleOwners entry and a queued owner restart stay unused through the waiting run and the one after", async () => {
        // Fails on: any of restarts.ts (rootCopy), run-release.ts (the marked branch of restartOwner), the queue drop.
        const queued = `/state.test/owner-restarts/queue/${encodeURIComponent("system/sh.brew.tailscale")}.json`;
        const services = "system = {\n\tservices = {\n\t\t      77      - \tsh.brew.tailscale\n\t}\n}\n";
        const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ntailscaled 77 root txt REG 1,4 1 2 /brew/Cellar/tailscale/1.78.0/bin/tailscaled\n";
        const ps = { "77": { comm: "tailscaled", command: "/brew/Cellar/tailscale/1.78.0/bin/tailscaled", ppid: "1" } };
        let files2: Record<string, string> = { ...files, "/Library/LaunchDaemons/sh.brew.tailscale.plist": "", [queued]: JSON.stringify({ label: "sh.brew.tailscale", target: "system/sh.brew.tailscale", pid: "77", keg: "/brew/Cellar/tailscale/1.78.0" }) };
        for (let n = 0; n < 2; n++) {
          const r = await run({ ...base, startUpgraded: n > 0, formulas: n === 0 ? "tailscale" : "", lsof: [lsof], ps, systemServices: services, staleMatch: "sh.brew.tailscale", waiter: true, files: files2, rootAnswer: hostOf("1.78.0-tabc"), detached: true } as never);
          expect(r.brew.filter((c) => /kickstart|bootout|bootstrap|\/x\/helper|sudo/.test(c))).toEqual([]);
          expect(r.spawned.length).toBe(0);
          files2 = asFiles(r.files);
        }
      });
    });
    describe("what the independent read of the first slice found (OUP-701)", () => {
      const lsofNone = ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n"];
      const first = (o: Partial<Parameters<typeof run>[0]> = {}) => run({ host: "host-a", dry: false, daemon: "none", files, rootCopy: rc, rootAnswer: hostOf("1.78.0-tabc"), ...o });
      const later = (r: { files: Map<string, string | Uint8Array> }, answer: (l: string) => { rc: number; out: string; err: string } | undefined, o: Partial<Parameters<typeof run>[0]> = {}) =>
        run({ host: "host-a", dry: false, daemon: "none", startUpgraded: true, formulas: "", lsof: lsofNone, files: asFiles(r.files), rootCopy: rc, rootAnswer: answer, ...o });
      const digestOf = (r: { summary: string[] }) => renderDigest({ host: "studio", date: "2026-11-03", log: `=== studio summary ===\n${r.summary.filter((l) => !l.startsWith("===")).map((l) => `  ${l}`).join("\n")}\n` });
      const waitingOf = (r: { summary: string[] }) => digestOf(r).split("## Waiting on you")[1] ?? "";

      describe("a supersede that stops after the uninstall resumes (M1)", () => {
        const superseding = async () => {
          const r1 = await first();
          const rec = JSON.parse(r1.files.get(PEND) as string);
          return JSON.stringify({ ...rec, rootCopy: { ...rec.rootCopy, superseding: true }, invalidate: ["1.80.2"] });
        };
        test("the new keg gone and the opt link missing: the next run puts the link back and ends the record, no failure", async () => {
          // Fails on: run-release.ts reading the installed keg of a superseding record (the "opt link is missing" failure) instead of going straight to the rollback.
          const rec = await superseding();
          const r = await run({ host: "host-a", dry: false, daemon: "none", startUninstalled: true, formulas: "", lsof: lsofNone, files: { ...files, [PEND]: rec }, rootCopy: rc, rootAnswer: hostOf("1.78.0-tabc"), candidate: "1.80.3" });
          expect(r.text).toContain("tailscale: 1.80.2 superseded before the root step ran, keg back on 1.78.0");
          expect(r.text).not.toContain("the opt link is missing");
          expect(r.text).not.toContain("release-check:tailscale");
          expect(r.files.has(PEND)).toBe(false);
          expect(r.files.has("/state.test/release-checks/holds/tailscale.json")).toBe(false);
        });
        test("the new keg gone and the link already on the old keg: no 'changed nothing' warning, the record ends", async () => {
          // Fails on: the to === from step (run-release.ts) running for a superseding record: it said "brew upgrade exited 0 but the version in use is still 1.78.0".
          const rec = await superseding();
          const r = await run({ host: "host-a", dry: false, daemon: "none", startUninstalled: true, startLinkedBack: true, formulas: "", lsof: lsofNone, files: { ...files, [PEND]: rec }, rootCopy: rc, rootAnswer: hostOf("1.78.0-tabc"), candidate: "1.80.3" });
          expect(r.text).toContain("tailscale: 1.80.2 superseded before the root step ran, keg back on 1.78.0");
          expect(r.text).not.toContain("still 1.78.0");
          expect(r.files.has(PEND)).toBe(false);
        });
        test("a relink that cannot be confirmed is said, flagged, and has no ';' in the note", async () => {
          const rec = await superseding();
          const r = await run({ host: "host-a", dry: false, daemon: "none", startUninstalled: true, formulas: "", lsof: lsofNone, files: { ...files, [PEND]: rec }, rootCopy: rc, rootAnswer: (l) => (l === "/usr/bin/readlink /brew/opt/tailscale" ? { rc: 124, out: "", err: "" } : hostOf("1.78.0-tabc")(l)) });
          expect(r.text).toContain("the opt link could not be read after the relink");
          expect(r.summary.join("\n")).toMatch(/tailscale: the opt link could not be read after the relink — 1\.78\.0 is not confirmed linked/);
          expect(digestOf(r)).not.toContain("unrecognized");
        });
        test("a daemon that reached the new version meanwhile is flagged: root restore needed", async () => {
          // Fails on: the resumed supersede not reading the daemon again.
          const rec = await superseding();
          const r = await run({ host: "host-a", dry: false, daemon: "none", startUninstalled: true, formulas: "", lsof: lsofNone, files: { ...files, [PEND]: rec }, rootCopy: rc, rootAnswer: hostOf("1.80.2-tabc") });
          expect(r.text).toContain("the daemon runs 1.80.2, not 1.78.0: root restore needed");
          expect(waitingOf(r)).toContain("the keg is back on 1.78.0 and the daemon runs 1.80.2");
        });
      });

      describe("the end of a supersede says what it read of the daemon (OUP-727)", () => {
        const resumeWith = async (over: (l: string) => { rc: number; out: string; err: string } | undefined, hostVersion = "1.78.0-tabc") => {
          const r1 = await first();
          const rec = JSON.parse(r1.files.get(PEND) as string);
          const sup = JSON.stringify({ ...rec, rootCopy: { ...rec.rootCopy, superseding: true }, invalidate: ["1.80.2"] });
          return run({ host: "host-a", dry: false, daemon: "none", startUninstalled: true, formulas: "", lsof: lsofNone, files: { ...files, [PEND]: sup }, rootCopy: rc, rootAnswer: (l) => over(l) ?? hostOf(hostVersion)(l), candidate: "1.80.3" });
        };
        const print = `launchctl print system/${LBL}`;
        // Fails on: run-release.ts ignoring a failed version read at the end of a supersede (nothing said, no flag).
        test("the daemon's version could not be read: said, flagged, not 'root restore needed'", async () => {
          const r = await resumeWith((l) => (l === "tailscale status --json" ? { rc: 1, out: "", err: "" } : undefined));
          expect(r.text).toContain("tailscale: 1.80.2 superseded before the root step ran, keg back on 1.78.0");
          expect(r.text).toContain("release check tailscale: the keg is back on 1.78.0, but the daemon's version could not be read");
          expect(r.text).not.toContain("root restore needed");
          expect(waitingOf(r)).toContain("the keg is back on 1.78.0, but the daemon's version could not be read; check the job and the daemon");
          expect(waitingOf(r)).not.toContain("unrecognized");
        });
        // Fails on: "root restore needed" said for a job that is not running, runs another program or could not be read, without the job's state.
        test("a job that is not running, runs another program, or could not be read says so, with the version it read", async () => {
          const down = await resumeWith((l) => (l === print ? { rc: 0, out: "\tstate = not running\n\tprogram = " + PROG + "\n", err: "" } : undefined), "1.80.2-tabc");
          expect(down.text).toContain("the keg is back on 1.78.0, but the root copy job is not running (the daemon answering runs 1.80.2)");
          expect(down.text).not.toContain("root restore needed");
          const other = await resumeWith((l) => (l === print ? { rc: 0, out: "\tstate = running\n\tprogram = /elsewhere/ts-copy\n", err: "" } : undefined), "1.80.2-tabc");
          expect(other.text).toContain(`the keg is back on 1.78.0, but the root copy job runs /elsewhere/ts-copy, not ${PROG}, its version 1.80.2: root restore needed`);
          const unread = await resumeWith((l) => (l === print ? { rc: 124, out: "", err: "" } : undefined), "1.80.2-tabc");
          expect(unread.text).toContain("the keg is back on 1.78.0, but the root copy job could not be read (the daemon answering runs 1.80.2)");
          expect(waitingOf(unread)).toContain("the keg is back on 1.78.0, but the root copy job could not be read (the daemon answering runs 1.80.2); check the job and the daemon");
          expect(waitingOf(other)).toContain("the root step has to restore the copy");
          for (const x of [down, other, unread]) expect(x.files.has(PEND)).toBe(false);
        });
        // Fails on: the note joining two equal versions with "but" ("the keg is back on 1.78.0, but the daemon is on 1.78.0 but not from the root copy"), and the digest adding its own advice after "check the job".
        test("another program runs the job and the daemon is on the old version: one 'check the job', no 'but' between equal versions", async () => {
          const r = await resumeWith((l) => (l === print ? { rc: 0, out: "\tstate = running\n\tprogram = /elsewhere/ts-copy\n", err: "" } : undefined), "1.78.0-tabc");
          expect(r.text).toContain(`the keg is back on 1.78.0 and the daemon is on 1.78.0 but not from the root copy (the job runs /elsewhere/ts-copy, not ${PROG}): check the job`);
          expect(r.text).not.toContain("1.78.0, but the daemon is on");
          const w = waitingOf(r);
          expect(w).toContain(`the keg is back on 1.78.0 and the daemon is on 1.78.0 but not from the root copy (the job runs /elsewhere/ts-copy, not ${PROG}): check the job; the way out is in docs/tailscale-upgrades.md`);
          expect(w).not.toContain("check the job; check the job");
          expect(w).not.toContain("check the job and the daemon");
        });
        test("a daemon on the old version from the copy says nothing", async () => {
          const r = await resumeWith(() => undefined);
          expect(r.text).not.toContain("the keg is back on 1.78.0, but");
          expect(r.text).not.toContain("root restore needed");
        });
      });

      describe("a revision of the same release (M2)", () => {
        test("an upgrade that changes only the revision is held, with the reason", async () => {
          // Fails on: rootCopyNotReady not comparing the candidate with the keg in use.
          const r = await first({ candidate: "1.78.0_1", reviewed: "1.78.0_1", installed: "1.78.0_1" });
          expect(r.text).toContain("holding tailscale (tailscale sweep: 1.78.0 to 1.78.0_1 differs only by a revision (_N) of the same release, which the running daemon cannot show");
          expect(r.brew.filter((c) => c.startsWith("brew upgrade"))).toEqual([]);
          expect([...r.files.keys()].some((k) => k.includes("release-checks/pending"))).toBe(false);
        });
        test("a new release with a revision passes after the root step, and the release after it starts", async () => {
          // Fails on: the leftover "revision keg: not known" hold (rootCopyNotReady), which closed the host after any revision keg.
          const r1 = await first({ candidate: "1.80.2_1", reviewed: "1.80.2_1", installed: "1.80.2_1" });
          expect(r1.text).toContain("tailscale: waiting for the root step to 1.80.2_1");
          const r2 = await later(r1, hostOf("1.80.2-tabc"), { installed: "1.80.2_1" });
          expect(r2.text).toContain("release check tailscale 1.80.2_1: attempt 1/2 PASS");
          expect(r2.files.has(PEND)).toBe(false);
          const r3 = await run({ host: "host-a", dry: false, daemon: "none", start: "1.80.2_1", candidate: "1.81.0", reviewed: "1.81.0", installed: "1.81.0", files, rootCopy: rc, rootAnswer: hostOf("1.80.2-tabc") });
          expect(r3.brew.filter((c) => c.startsWith("brew upgrade"))).toEqual(["brew upgrade tailscale"]);
          expect(r3.text).toContain("tailscale: waiting for the root step to 1.81.0");
          expect(r3.text).not.toContain("a revision of the keg is not shown");
        });
      });

      describe("the setting removed, decided once (M4, L4)", () => {
        const goneNote = "apply.tailscaleRootCopy is gone while its root-copy check is open";
        const noSetting = (r: { files: Map<string, string | Uint8Array> }, answer: (l: string) => { rc: number; out: string; err: string } | undefined, o: Partial<Parameters<typeof run>[0]> = {}) =>
          run({ host: "host-a", dry: false, daemon: "none", startUpgraded: true, formulas: "", lsof: lsofNone, files: asFiles(r.files), rootAnswer: answer, ...o });
        test("waiting: one note, no ';', and the digest reads it", async () => {
          const r1 = await first();
          const r = await noSetting(r1, hostOf("1.78.0-tabc"));
          expect(r.summary.join("\n")).toContain(`tailscale: ${goneNote}`);
          expect(r.text).not.toContain("never restarts the daemon; set");
          expect(r.files.has(PEND)).toBe(true);
          expect(restarts(r)).toEqual([]);
          expect(digestOf(r)).not.toContain("unrecognized");
          expect(waitingOf(r)).toContain("a root-copy check is open but apply.tailscaleRootCopy is no longer set");
        });
        test("a newer release on offer does not supersede it: nothing is uninstalled, and it says the setting is gone", async () => {
          // Fails on: the supersede branch running before the setting-gone decision.
          const r1 = await first();
          const r = await noSetting(r1, hostOf("1.78.0-tabc"), { candidate: "1.80.3" });
          expect(r.text).not.toContain("uninstall tailscale");
          expect(r.text).not.toContain("superseded");
          expect(r.summary.join("\n")).toContain(goneNote);
          expect(r.files.has(PEND)).toBe(true);
        });
        test("a record already rolled back still gives the answer about the restored daemon, and the setting is flagged", async () => {
          // Fails on: the restored phase answering "busy: setting gone" (ended as an owner restart failed) instead of "daemon still on 1.80.2: root restore needed".
          const r1 = await first();
          const rec = JSON.parse(r1.files.get(PEND) as string);
          const rolled = { ...rec, verdict: "fail", rolledBack: true, after: "skip", why: "x", tail: ["x"] };
          const r = await noSetting({ files: new Map([...r1.files, [PEND, JSON.stringify(rolled)]]) }, hostOf("1.80.2-tabc"), { startUpgraded: false, startUninstalled: true, startLinkedBack: true });
          expect(r.text).toContain("daemon still on 1.80.2: root restore needed");
          expect(r.summary.join("\n")).toContain(goneNote);
          expect(r.text).not.toContain("owner restart failed");
          expect(restarts(r)).toEqual([]);
        });
        test("a mark that cannot be read: waiting it is flagged, and once rolled back the restored answer is not the ordinary restart", async () => {
          // Fails on: restartOwner testing the parsed mark instead of the record's own rootCopy field (L4): the ordinary restart ran for a damaged mark.
          const r1 = await first();
          const rec = JSON.parse(r1.files.get(PEND) as string);
          const waiting = await noSetting({ files: new Map([...r1.files, [PEND, JSON.stringify({ ...rec, rootCopy: { label: "" } })]]) }, hostOf("1.78.0-tabc"));
          expect(waiting.summary.join("\n")).toContain(goneNote);
          expect(waiting.files.has(PEND)).toBe(true);
          const rolled = { ...rec, rootCopy: { label: "" }, verdict: "fail", rolledBack: true, after: "skip", why: "x", tail: ["x"] };
          const r = await noSetting({ files: new Map([...r1.files, [PEND, JSON.stringify(rolled)]]) }, hostOf("1.78.0-tabc"), { startUpgraded: false, startUninstalled: true, startLinkedBack: true });
          expect(r.text).toContain("tailscale 1.80.2 FAIL, keg rolled back to 1.78.0 (held), its root-copy mark cannot be read, waiting for it");
          expect(r.summary.join("\n")).toContain("release-check:tailscale");
          expect(waitingOf(r)).toContain("failed and its keg is back on 1.78.0, but its root-copy mark cannot be read");
          // A damaged mark: fix it or remove the record, no restore words, in the digest and in the notice.
          expect(waitingOf(r)).toContain("fix the record's root-copy mark or remove the pending record");
          expect(waitingOf(r)).not.toContain("restore");

          expect(restarts(r)).toEqual([]);
          expect(r.files.has(PEND)).toBe(true);
          expect(digestOf(waiting)).not.toContain("unrecognized");
        });
      });

      test("a supersede whose rollback refuses, with ';' in its reason, reaches the digest as one line (M3)", async () => {
        // Fails on: the reason pushed raw into the note (rollback's refusals carry "; nothing is uninstalled"): the digest showed "unrecognized: nothing is uninstalled...".
        const r1 = await first();
        const r = await later(r1, hostOf("1.78.0-tabc"), { candidate: "1.80.3", rackList: ["1.78.0", "1.80.2", "1.99.0"] });
        expect(r.text).toContain("is superseded but the keg could not be put back");
        expect(r.summary.join("\n")).toContain("so brew link would pick it, nothing is uninstalled, roll back by hand (docs/tailscale-upgrades.md)");
        const w = waitingOf(r);
        expect(w).toContain("was superseded but its keg could not be put back");
        expect(digestOf(r)).not.toContain("unrecognized");
      });

      test("the dry run of a ready host says: the keg only, nothing restarted, then the wait; and names no owner restart (M5)", async () => {
        // Fails on: the dry-run branch of run-brew.ts for a root-copy host (it said "the owner restart, the check" and listed owner restarts).
        const r = await first({ dry: true });
        expect(r.text).toContain("dry-run: release check tailscale: would upgrade the keg only to 1.80.2 keeping the previous keg 1.78.0, restart nothing, then wait for the root step");
        expect(r.text).not.toContain("the owner restart, the check");
        expect(r.text).not.toContain("release check tailscale: owner restart");
      });

      describe("whole runs: no path restarts tailscale (M6)", () => {
        const record = { formula: "tailscale", full: "tailscale", rack: "/brew/Cellar/tailscale", from: "1.78.0", to: "1.80.2", gated: "1.80.2", beforeRan: false, at: "x", upgradeStarted: true, upgraded: true, trusted: false };
        const mark = { label: LBL, program: PROG, result: RESULT, startedAt: "2026-12-20T00:00:00.000Z" };
        const queued = `/state.test/owner-restarts/queue/${encodeURIComponent("system/sh.brew.tailscale")}.json`;
        const services = "system = {\n\tservices = {\n\t\t      77      - \tsh.brew.tailscale\n\t}\n}\n";
        const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ntailscaled 77 root txt REG 1,4 1 2 /brew/Cellar/tailscale/1.78.0/bin/tailscaled\n";
        const ps = { "77": { comm: "tailscaled", command: "/brew/Cellar/tailscale/1.78.0/bin/tailscaled", ppid: "1" } };
        const beside = { ...files, "/Library/LaunchDaemons/sh.brew.tailscale.plist": "", [queued]: JSON.stringify({ label: "sh.brew.tailscale", target: "system/sh.brew.tailscale", pid: "77", keg: "/brew/Cellar/tailscale/1.78.0" }), [PEND]: JSON.stringify({ ...record, rootCopy: mark }) };
        const cmds = (r: { brew: string[] }) => r.brew.filter((c) => /kickstart|bootout|bootstrap|\/x\/helper|sudo/.test(c));
        const common = { host: "host-a", dry: false, daemon: "none" as const, startUpgraded: true, formulas: "", lsof: [lsof], ps, systemServices: services, staleMatch: "sh.brew.tailscale", waiter: true, rootCopy: rc };
        test("a marked record beside the known plist, a stale holder and a queued entry: the waiting run and the failed reach check restart nothing, queue or spawn nothing", async () => {
          // Fails on: the queue drop (run-release.ts) and the marked branch of restartOwner (the restored phase restarts the plist's job). The stale holder (leftAlonePkgs) is proven by the leaves-tailscale-alone tests below.
          const waiting = await run({ ...common, files: beside, rootAnswer: hostOf("1.78.0-tabc") });
          expect(cmds(waiting)).toEqual([]);
          expect(waiting.spawned.length).toBe(0);
          expect(waiting.files.has(queued)).toBe(false);
          expect(waiting.text).toContain("tailscale: waiting for the root step to 1.80.2");
          expect(waiting.text).toMatch(/STALE KEG: tailscale — pid 77/);
          const failed = await run({ ...common, lsof: lsofNone, files: beside, rootAnswer: hostOf("1.80.2-tabc", undefined, { failCheck: true, afterLink: "1.78.0-tabc" }) });
          expect(failed.text).toContain("tailscale 1.80.2 FAIL, rolled back to 1.78.0");
          expect(cmds(failed)).toEqual([]);
          expect(failed.spawned.length).toBe(0);
        });
        test("a known plist that appears after the pre-check: the restart step is reached and still restarts nothing", async () => {
          // Fails on: run.ts passing rootCopy in restartOpts (the restart step kickstarted the job of the plist that appeared).
          const r = await first({ plistAfterUpgrade: "/Library/LaunchDaemons/sh.brew.tailscale.plist" });
          expect(r.brew.filter((c) => c.startsWith("brew upgrade"))).toEqual(["brew upgrade tailscale"]);
          expect(r.text).toContain("tailscale(not restarted: this host runs its daemon from a root copy)");
          expect(cmds(r)).toEqual([]);
        });
        test("the real attempt after a supersede: the next release is upgraded and waits", async () => {
          const r1 = await first();
          const r2 = await later(r1, hostOf("1.78.0-tabc"), { candidate: "1.80.3" });
          expect(r2.files.has(PEND)).toBe(false);
          const r3 = await run({ host: "host-a", dry: false, daemon: "none", files: asFiles(r2.files), rootCopy: rc, rootAnswer: hostOf("1.78.0-tabc"), candidate: "1.80.3", reviewed: "1.80.3", installed: "1.80.3" });
          expect(r3.brew.filter((c) => c.startsWith("brew upgrade"))).toEqual(["brew upgrade tailscale"]);
          expect(r3.text).toContain("tailscale: waiting for the root step to 1.80.3");
          expect(JSON.parse(r3.files.get(PEND) as string).to).toBe("1.80.3");
        });
      });

      test("a waiter that holds its lock keeps its in-progress record: the run does not read or remove it (L1)", async () => {
        // Fails on: run-release.ts reading inprogress.json without taking the waiter's lock.
        const inprogress = "/state.test/owner-restarts/inprogress.json";
        const item = { label: "sh.brew.tailscale", target: "system/sh.brew.tailscale", pid: "77", keg: "/brew/Cellar/tailscale/1.78.0" };
        const rec = JSON.stringify({ phase: "restarting", item, path: "/x" });
        // The sweep lock is taken first (true), then the waiter's lock (held by the waiter: false).
        const r = await run({ host: "host-a", dry: false, daemon: "none", startUpgraded: true, formulas: "", lsof: lsofNone, waiter: true, lockSeq: [true, false], files: { ...files, [inprogress]: rec }, rootCopy: rc, rootAnswer: hostOf("1.78.0-tabc") });
        expect(r.files.get(inprogress)).toBe(rec);
        expect(r.text).not.toContain("may be unloaded");
      });
    });
    test("a daemon older than the keg: the hold says the root step is due", async () => {
      const r = await run({ host: "host-a", dry: false, daemon: "none", files, rootCopy: { label: LBL, program: PROG }, rootAnswer: (l) => root("1.70.0-tabc")(l) });
      expect(r.text).toContain("holding tailscale (tailscale sweep: root copy is on 1.70.0, the keg is on 1.78.0: the root step is due; nothing is installed)");
    });
    describe("a job print with no program line (OUP-727)", () => {
      const print = `launchctl print system/${LBL}`;
      const noProgram = (l: string) => (l === print ? { rc: 0, out: `\tstate = running\n\targuments = {\n\t\t${PROG}\n\t}\n\tpid = 90\n`, err: "" } : undefined);
      const lsofOk = ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n"];
      // Fails on: rootCopyNotReady taking the first word of the arguments block as the program (the check before the upgrade passed, and the check after it waited for ever).
      test("before the upgrade it holds as 'could not be read'; after it, the wait says the same", async () => {
        const held = await run({ host: "host-a", dry: false, daemon: "none", files, rootCopy: rc, rootAnswer: (l) => noProgram(l) ?? hostOf("1.78.0-tabc")(l) });
        expect(held.brew.filter((c) => c.startsWith("brew upgrade"))).toEqual([]);
        expect(held.text).toContain(`holding tailscale (tailscale sweep: system/${LBL} could not be read (launchctl print failed, timed out or showed no state or program); nothing is installed)`);
        const r1 = await run({ host: "host-a", dry: false, daemon: "none", files, rootCopy: rc, rootAnswer: (l) => hostOf("1.78.0-tabc")(l) });
        const after = await run({ host: "host-a", dry: false, daemon: "none", startUpgraded: true, formulas: "", lsof: lsofOk, files: asFiles(r1.files), rootCopy: rc, rootAnswer: (l) => noProgram(l) ?? hostOf("1.80.2-tabc")(l) });
        expect(after.text).toContain("tailscale: waiting for the root step to 1.80.2 (the daemon answering runs 1.80.2, but the root copy job could not be read)");
        expect(after.text).not.toContain("PASS");
      });
    });
    describe("a copy newer than the keg (OUP-727)", () => {
      const upgrades = (r: { brew: string[] }) => r.brew.filter((c) => c.startsWith("brew upgrade"));
      const HOLD = "/state.test/release-checks/holds/tailscale.json";
      const go = (version: string, o: Partial<Parameters<typeof run>[0]> = {}, hostOpts: { failCheck?: true } = {}) =>
        run({ host: "host-a", dry: false, daemon: "none", lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n"], files, rootCopy: rc, rootAnswer: (l) => hostOf(version, undefined, hostOpts)(l), ...o });
      // Fails on: rootCopyNotReady holding every daemon that is newer than the keg (the copy already on the offered release was held for a hand upgrade).
      test("a copy already on the release Homebrew offers: the keg is upgraded, the daemon is found on it, the usual check runs, nothing is restarted", async () => {
        const r = await go("1.80.2-tabc");
        expect(upgrades(r)).toEqual(["brew upgrade tailscale"]);
        expect(r.text).not.toContain("holding tailscale");
        expect(r.text).toContain("release check tailscale 1.80.2: attempt 1/2 PASS");
        expect(r.text).not.toContain("waiting for the root step");
        expect(restarts(r)).toEqual([]);
      });
      // Fails on: the allowance covering a candidate with a revision (a copy on 1.80.2 may be on an older bottle of it, and no root step would run for the new one).
      test("an offer with a revision is not covered: the copy on its release is held as before", async () => {
        const r = await go("1.80.2-tabc", { candidate: "1.80.2_1" });
        expect(upgrades(r)).toEqual([]);
        expect(r.text).toContain("holding tailscale (tailscale sweep: the root copy runs 1.80.2, not the 1.78.0 in use; nothing is installed)");
      });
      // Fails on: the allowance comparing the offer with anything but the daemon's release (a copy newer than the offer, or an offer newer than the copy, stays held).
      test("a copy newer than the offer, and a copy that is not on the offer, stay held", async () => {
        const ahead = await go("1.81.0-tabc");
        expect(upgrades(ahead)).toEqual([]);
        expect(ahead.text).toContain("holding tailscale (tailscale sweep: the root copy runs 1.81.0, not the 1.78.0 in use; nothing is installed)");
        const between = await go("1.79.0-tabc");
        expect(upgrades(between)).toEqual([]);
        expect(between.text).toContain("the root copy runs 1.79.0, not the 1.78.0 in use");
      });
      // Fails on: the allowance never looking at the hold of a failed release (held, not passed to rootCopyNotReady): the turn hold and its flag vanish and the later gate says "a newer release is tried", which is false.
      test("a held release stays held at this host's turn when the copy runs it: the turn hold, flagged, no upgrade", async () => {
        const hold = JSON.stringify({ formula: "tailscale", version: "1.80.2", from: "1.78.0", at: "2026-11-01T00:00:00Z" });
        const r = await go("1.80.2-tabc", { files: { ...files, [HOLD]: hold } });
        expect(upgrades(r)).toEqual([]);
        expect(r.text).toContain("holding tailscale (tailscale sweep: the root copy runs 1.80.2, not the 1.78.0 in use; nothing is installed)");
        expect(r.text).not.toContain("a newer release is tried");
        expect(r.summary.join("\n")).toContain("tailscale held at this host's turn: the root copy runs 1.80.2, not the 1.78.0 in use");
        // Flagged: the brew line of the summary says so when something else is left to upgrade (a dry run with another formula; with nothing else left it says "nothing to update" and the flag is not shown).
        // Fails on: b.flagged = true removed from the turn hold (run-brew.ts).
        const dryHeld = await go("1.80.2-tabc", { dry: true, formulas: "tailscale\ngood-a", files: { ...files, [HOLD]: hold } });
        expect(dryHeld.summary.join("\n")).toContain("brew: FLAGGED (see notifications); would upgrade: good-a");
        // A hold of another version does not stop an offer that is not it (the allowance compares the version exactly).
        const other = JSON.stringify({ formula: "tailscale", version: "1.79.0", from: "1.78.0", at: "2026-11-01T00:00:00Z" });
        expect(upgrades(await go("1.80.2-tabc", { files: { ...files, [HOLD]: other } }))).toEqual(["brew upgrade tailscale"]);
        // An unreadable hold is left to the later gate, which says it.
        const bad = await go("1.80.2-tabc", { files: { ...files, [HOLD]: "not json" } });
        expect(upgrades(bad)).toEqual([]);
        expect(bad.text).toContain("its release check hold");
        expect(bad.text).toContain("is unreadable");
      });
      // Fails on: a failed check after the allowed upgrade not ending as any failed release (keg back, hold written), or the next run taking the allowance again.
      test("the check after the upgrade fails: the keg goes back, the hold is written, and the next run does not take the allowance again", async () => {
        const r = await go("1.80.2-tabc", {}, { failCheck: true });
        expect(upgrades(r)).toEqual(["brew upgrade tailscale"]);
        expect(r.files.has(HOLD)).toBe(true);
        expect(JSON.parse(r.files.get("/state.test/tailscale-sweep/1.80.2.json") as string).status).toBe("failed");
        expect(restarts(r)).toEqual([]);
        const next = await go("1.80.2-tabc", { files: asFiles(r.files) });
        expect(upgrades(next)).toEqual([]);
        expect(next.text).toContain("holding tailscale (tailscale sweep: the root copy runs 1.80.2, not the 1.78.0 in use; nothing is installed)");
        expect(next.text).not.toContain("a newer release is tried");
        expect(next.summary.join("\n")).toContain("tailscale held at this host's turn");
      });
      // The dry run reads the same and installs nothing.
      test("a dry run says it would upgrade, and installs nothing; its wait line is true for a copy already on the offer", async () => {
        const r = await go("1.80.2-tabc", { dry: true });
        expect(upgrades(r)).toEqual([]);
        expect(r.text).toContain("dry-run: would upgrade tailscale 1.78.0 -> 1.80.2");
        // Fails on: the dry-run line saying only "then wait for the root step" (a copy already on the offer is checked at once).
        expect(r.text).toContain("restart nothing, then wait for the root step (or check at once when the daemon already runs 1.80.2)");
      });
      // Fails on: the allowance deciding the turn: a host whose turn it is not, a busy host and an offer that changed before the install each upgrade nothing, whatever the copy runs.
      test("not this host's turn, a busy host, and an offer that changes right before the install: no upgrade", async () => {
        const notTurn = await go("1.80.2-tabc", { host: "host-b", read: ["/x/read"], reader: "" });
        expect(upgrades(notTurn)).toEqual([]);
        expect(notTurn.text).toContain("holding tailscale (tailscale sweep:");
        expect(notTurn.text).not.toContain("the root copy runs 1.80.2");
        const busy = await go("1.80.2-tabc", { busy: 1 });
        expect(upgrades(busy)).toEqual([]);
        expect(busy.text).toContain("host-a busy");
        const moved = await go("1.80.2-tabc", { candidates: ["1.80.2", "1.81.0"] });
        expect(upgrades(moved)).toEqual([]);
        expect(moved.text).toContain("brew now offers 1.81.0, the tailscale sweep decided on 1.80.2");
      });
    });
    test("a known label's plist beside it holds with that reason, and the three-label check is not the one asked", async () => {
      const r = await run({ host: "host-a", dry: false, daemon: "none", files: { ...files, "/Library/LaunchDaemons/sh.brew.tailscale.plist": "" }, rootCopy: { label: LBL, program: PROG }, rootAnswer: (l) => root()(l) });
      expect(r.text).toContain("holding tailscale (tailscale sweep: a plist of a known Tailscale label exists beside the root copy (sh.brew.tailscale): both daemons would load at boot; nothing is installed)");
      expect(r.text).not.toContain("no tailscale daemon plist found");
    });
    test("an agent-writable folder above the program holds; an unreadable owner holds too", async () => {
      const writable = await run({ host: "host-a", dry: false, daemon: "none", files, rootCopy: { label: LBL, program: PROG }, rootAnswer: (l) => root("1.78.0", (x) => (x.endsWith(" /usr/local/libexec") && x.startsWith("/usr/bin/stat") ? { rc: 0, out: "0:20:775:Directory\n", err: "" } : undefined))(l) });
      expect(writable.text).toContain("the root copy is not safe: /usr/local/libexec is writable by group or others (mode 775)");
      const unread = await run({ host: "host-a", dry: false, daemon: "none", files, rootCopy: { label: LBL, program: PROG }, rootAnswer: (l) => root("1.78.0", (x) => (x.startsWith("/usr/bin/stat") && x.endsWith(" /usr") ? { rc: 1, out: "", err: "" } : undefined))(l) });
      expect(unread.text).toContain("the root copy is not safe: /usr: its owner and mode could not be read");
      expect(unread.brew.filter((c) => c.startsWith("brew upgrade"))).toEqual([]);
    });
    test("the pinned-daemon step reports the copy in a run where nothing was upgraded (the run.ts change)", async () => {
      // Fails on: run.ts (the pinned daemon step) returning when tailscale was not upgraded this run: the host with the setting was then never reported.
      const r = await run({ host: "host-a", dry: false, daemon: "none", formulas: "", files, rootCopy: { label: LBL, program: PROG }, rootAnswer: (l) => root("1.78.0-tabc")(l) });
      expect(r.brew.filter((c) => c.startsWith("brew upgrade"))).toEqual([]);
      expect(r.text).toContain("tailscale: root copy 1.78.0 (intended)");
      expect(r.text).not.toContain("keg moved");
      const behind = await run({ host: "host-a", dry: false, daemon: "none", formulas: "", files, rootCopy: { label: LBL, program: PROG }, rootAnswer: (l) => root("1.70.0-tabc")(l) });
      expect(behind.text).toContain("tailscale: root copy 1.70.0 (intended), BEHIND the keg 1.78.0: root step due");
      const other = await run({ host: "host-a", dry: false, daemon: "none", formulas: "", files, rootCopy: { label: LBL, program: PROG }, rootAnswer: (l) => root("1.78.0", (x) => (x === `launchctl print system/${LBL}` ? { rc: 0, out: "\tstate = running\n\tprogram = /elsewhere/tailscaled\n", err: "" } : undefined))(l) });
      expect(other.text).toContain(`root copy job system/${LBL} is not running from ${PROG}`);
      expect(other.text).not.toContain("keg moved");
    });
    describe("a root-copy host leaves tailscale alone: one rule, asked by the stale-keg step, the loading of the records and the release check section", () => {
      const PENDING = "/state.test/release-checks/pending/tailscale.json";
      const open = {
        formula: "tailscale", full: "tailscale", rack: "/brew/Cellar/tailscale", from: "1.78.0", to: "1.80.2", gated: "1.80.2", beforeRan: false, at: "x", upgradeStarted: true, upgraded: true, trusted: false,
        owners: [{ label: "sh.brew.tailscale", target: "system/sh.brew.tailscale", pid: "77", keg: "/brew/Cellar/tailscale/1.78.0", named: true }],
      };
      // The old daemon (pid 77, launchd's job sh.brew.tailscale) still runs from the old keg, as in the stale-keg test of this file.
      const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ntailscaled 77 root txt REG 1,4 1 2 /brew/Cellar/tailscale/1.78.0/bin/tailscaled\n";
      const ps = { "77": { comm: "tailscaled", command: "/brew/Cellar/tailscale/1.78.0/bin/tailscaled", ppid: "1" } };
      const services = "system = {\n\tservices = {\n\t\t      77      - \tsh.brew.tailscale\n\t}\n}\n";
      const base = { host: "host-a", daemon: "none" as const, installed: "1.80.2", lsof: [lsof], ps, systemServices: services, rootCopy: { label: LBL, program: PROG }, rootAnswer: (l: string) => root("1.78.0-tabc")(l) };
      /** Nothing is restarted, queued, recovered, verified or recorded for tailscale, and the open record is the file it was. */
      const untouched = (r: Awaited<ReturnType<typeof run>>, record: unknown) => {
        expect(r.files.get(PENDING)).toBe(JSON.stringify(record));
        // r.calls holds only the sweep reader's and busy check's calls; r.brew is every command the run made.
        expect(r.brew.filter((l) => /kickstart|brew (uninstall|link|upgrade)[^\n]*tailscale/.test(l))).toEqual([]);
        expect([...r.files.keys()].some((k) => /tailscale-sweep\/.*\.json$|holds\/|owner-restarts\/queue/.test(k))).toBe(false);
        expect(r.text).not.toContain("release-check:tailscale");
        expect(r.text).not.toContain("checked this run");
      };
      for (const oldPlist of [false, true]) {
        test(`an open check with an old daemon still on its keg: reported, nothing restarted or queued, the pending file unchanged (${oldPlist ? "the old plist still there" : "no known plist"})`, async () => {
          // Fails on: the open record kept in rcPending (the loading of the records, run.ts): its previous keg counts as retired, the old daemon is kickstarted onto the new keg, and the record is rewritten.
          const files = { ...files0(oldPlist), [PENDING]: JSON.stringify(open) };
          const r = await run({ ...base, dry: false, files });
          untouched(r, open);
          // The old keg is still on disk and no record retires it any more: the process on it is no stale holder, so nothing is done to it.
          expect(r.text).toContain("release check tailscale: a check of 1.80.2 from before the root copy is open: it is kept as it is, nothing is restarted, verified, uninstalled or recorded for it");
        });
      }
      const files0 = (oldPlist: boolean) => ({ ...files, ...(oldPlist ? { "/Library/LaunchDaemons/sh.brew.tailscale.plist": "" } : {}) });
      test("with a staleOwners entry for the old label: no owner is written into the record either", async () => {
        const r = await run({ ...base, dry: false, staleMatch: "sh.brew.tailscale", files: { ...files0(true), [PENDING]: JSON.stringify({ ...open, owners: undefined }) } });
        untouched(r, { ...open, owners: undefined });
      });
      test("an open record with no installed version and a bad opt link is not recovered, saved or turned into a failed verdict", async () => {
        const rec = { ...open, to: undefined, owners: undefined };
        const r = await run({ ...base, dry: false, noOpt: true, files: { ...files0(false), [PENDING]: JSON.stringify(rec) } });
        untouched(r, rec);
        expect(r.text).toContain("a check of 1.80.2 from before the root copy is open");
      });
      test("a dry run removes nothing from the queue: the drop of a queued tailscale entry belongs to a live run (OUP-711)", async () => {
        // Fails on: the drop moved out of the `!dryRun` block (run-release.ts): a dry run deleted a queued entry.
        const ts = `/state.test/owner-restarts/queue/${encodeURIComponent("system/sh.brew.tailscale")}.json`;
        const r = await run({ ...base, dry: true, waiter: true, files: { ...files0(false), [ts]: JSON.stringify({ label: "sh.brew.tailscale", target: "system/sh.brew.tailscale", pid: "20", keg: "/brew/Cellar/tailscale/1.78.0" }) } });
        expect(r.files.has(ts)).toBe(true);
        expect(r.spawned.length).toBe(0);
      });
      test("a root restart helper still running from the set-aside record holds the waiter for another owner's queued restart for WAITER_WITHHELD_RUNS runs, then the waiter starts; the record is never written (OUP-711)", async () => {
        // Fails on: the seed file's count lost for a helper the set-aside record seeded first (helper-seeds.ts loadHelperSeeds): the count restarted at 0 every run and the waiter never started.
        const child = Bun.spawn(["/bin/sleep", "120"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
        try {
          const rec = JSON.stringify({ ...open, helperPid: child.pid, helperStarted: psStartTime(child.pid) });
          const other = `/state.test/owner-restarts/queue/${encodeURIComponent("gui/501/org.example.svc")}.json`;
          let files: Record<string, string> = { ...files0(false), [PENDING]: rec, [other]: JSON.stringify({ label: "org.example.svc", target: "gui/501/org.example.svc", pid: "20", keg: "/brew/Cellar/bun/1.0" }) };
          const started: boolean[] = [];
          for (let n = 1; n <= 6; n++) {
            const r = await run({ ...base, dry: false, waiter: true, files });
            started.push(r.spawned.length > 0);
            if (n === 1) expect(r.text).toContain("owner restart waiter not started: a restart helper");
            expect(r.files.get(PENDING)).toBe(rec);
            files = Object.fromEntries([...r.files.entries()].map(([k, v]) => [k, typeof v === "string" ? v : new TextDecoder().decode(v as Uint8Array)]));
          }
          expect(started.slice(0, 3)).toEqual([false, false, false]);
          expect(started.slice(3).some(Boolean)).toBe(true);
        } finally {
          child.kill("SIGKILL");
          await child.exited;
        }
      }, 60_000);
      test("the hold note of this host's turn has no \";\" in it: the summary line is split there, and the digest would show a broken fragment (OUP-711)", async () => {
        // Fails on: run-brew.ts writing "(later hosts wait; docs/tailscale-upgrades.md)": the digest read "docs/tailscale-upgrades.md)" as an unrecognized part.
        const r = await run({ ...base, dry: false, files: { ...files0(true), [PENDING]: JSON.stringify(open) } });
        expect(r.text).toMatch(/tailscale held at this host's turn: [^;\n]*\(later hosts wait, see docs\/tailscale-upgrades\.md\)/);
      });
      test("an ENDED record on a root-copy host stays where it is loaded (it may publish a verdict already decided): nothing is restarted, verified, uninstalled, linked, upgraded or queued for tailscale (OUP-711)", async () => {
        // Fails on: the ended record reaching a restart, a rollback or the queue (release-checks.ts / run-release.ts): the old daemon was kickstarted or the new keg uninstalled on a host that leaves tailscale alone.
        const ended = { ...open, ended: true };
        const r = await run({ ...base, dry: false, files: { ...files0(false), [PENDING]: JSON.stringify(ended) } });
        expect(r.brew.filter((l) => /kickstart|svcctl|brew (uninstall|link|upgrade)[^\n]*tailscale/.test(l))).toEqual([]);
        expect([...r.files.keys()].some((k) => /owner-restarts\/queue/.test(k))).toBe(false);
        expect(r.text).not.toContain("release-check:tailscale");
      });
      test("brew cleanup never names tailscale on such a host, with the open record set aside (OUP-711)", async () => {
        // Fails on: cleanup skipping tailscale through rcPending alone (run-brew.ts): the set-aside record is not there, so the previous keg the daemon runs from would be removed.
        const r = await run({ ...base, dry: false, installedList: "good-a\ntailscale\n", files: { ...files0(true), [PENDING]: JSON.stringify(open) } });
        const cleanups = r.brew.filter((l) => l.startsWith("brew cleanup"));
        expect(cleanups.length).toBeGreaterThan(0);
        expect(cleanups.filter((l) => l.split(" ").includes("tailscale"))).toEqual([]);
        untouched(r, open);
      });
      test("removing the setting with an open check left resumes it the old way: the record is loaded again, not set aside (OUP-711)", async () => {
        // Fails on: the set-aside applied whatever the config (run.ts `leavesTailscaleAlone` read from a stored flag): the record never reached the release check section.
        const { rootCopy: _r, rootAnswer: _a, ...without } = base;
        const r = await run({ ...without, dry: false, files: { ...files0(false), [PENDING]: JSON.stringify(open) } });
        expect(r.text).not.toContain("from before the root copy is open");
        expect(r.text).toMatch(/release check tailscale|release-check:tailscale|checked this run/);
      });
      test("a dry run says it leaves the open check alone, never that it would restart its owner", async () => {
        const r = await run({ ...base, dry: true, files: { ...files0(true), [PENDING]: JSON.stringify(open) } });
        expect(r.text).toContain("dry-run: release check tailscale: a check of 1.80.2 from before the root copy is open: a live run keeps it as it is, nothing is restarted, verified, uninstalled or recorded for it");
        expect(r.text).not.toContain("would restart its owner");
        expect(r.files.get(PENDING)).toBe(JSON.stringify(open));
      });
      test("an owner restart queued for tailscale before the setting is dropped where the run reads the queue, with a log line; another job's entry stays and starts the waiter (OUP-711)", async () => {
        // Fails on: run-release.ts startDeferredWaiter (the root-copy drop of leavesQueuedTailscaleAlone removed): the waiter this run started restarted the old daemon.
        const entry = (label: string, target: string, keg: string) => JSON.stringify({ label, target, pid: "20", keg });
        const dir = "/state.test/owner-restarts/queue";
        const ts = `${dir}/${encodeURIComponent("system/sh.brew.tailscale")}.json`;
        const other = `${dir}/${encodeURIComponent("gui/501/org.example.svc")}.json`;
        const r = await run({ ...base, dry: false, waiter: true, files: { ...files0(false), [ts]: entry("sh.brew.tailscale", "system/sh.brew.tailscale", "/brew/Cellar/tailscale/1.78.0"), [other]: entry("org.example.svc", "gui/501/org.example.svc", "/brew/Cellar/bun/1.0") } });
        expect(r.files.has(ts)).toBe(false);
        expect(r.files.has(other)).toBe(true);
        expect(r.text).toContain("owner restart queue: sh.brew.tailscale: this host runs its tailscale daemon from a root copy");
        expect(r.spawned.length).toBe(1);
        // Only tailscale's entry is in the way: a queue holding it alone starts no waiter.
        const only = await run({ ...base, dry: false, waiter: true, files: { ...files0(false), [ts]: entry("sh.brew.tailscale", "system/sh.brew.tailscale", "/brew/Cellar/tailscale/1.78.0") } });
        expect(only.files.has(ts)).toBe(false);
        expect(only.spawned.length).toBe(0);
      });
      test("a deferred service and the root copy together: the service's stale process is handed over once, the old daemon left alone, and the digest says each its own way (OUP-711)", async () => {
        // Fails on: each setting alone is covered elsewhere; together: the root-copy return before deferredOf (kegs.ts) lost, or the deferred handoff unreachable on such a host.
        const SVC = { name: "example", waiter: "/conf.test/example-waiter.sh", holdFile: "/state.test/ex-hold", quarantineFile: "/state.test/ex-q", outcomeFile: "/state.test/ex-out", restartLog: "/state.test/ex.log" };
        const gone = `COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ntailscaled 77 root txt REG 1,4 1 2 /brew/Cellar/tailscale/1.77.0/bin/tailscaled\nexample 88 u txt REG 1,4 1 2 /brew/Cellar/example/1.0_old/bin/example\n`;
        const r = await run({ ...base, dry: false, lsof: [gone], deferred: [SVC], rootAnswer: (l, argv) => (l === `/bin/bash ${SVC.waiter} --holder` ? { rc: 1, out: "", err: "" } : base.rootAnswer(l)), ps: { "77": { comm: "tailscaled", command: "/brew/Cellar/tailscale/1.77.0/bin/tailscaled", ppid: "1" }, "88": { comm: "example", command: "example serve", ppid: "1" } }, files: { ...files0(true), [SVC.waiter]: "#!/bin/bash\n" } });
        expect(r.brew.filter((c) => /kickstart/.test(c))).toEqual([]);
        expect(r.spawned.filter((a) => a.includes(SVC.waiter)).length).toBe(1);
        expect(r.text).toContain("pid 77 is reported, never restarted or queued here");
        const line = r.summary.find((l) => l.includes("STALE KEG")) ?? "";
        // The run's own note: the old daemon with the root-copy advice (the digest lines of this note are tested where the stuck tail is read from the whole line), the service handed over.
        expect(line).toContain("STALE KEG: tailscale(this host runs its daemon from a root copy and leaves tailscale alone, unload the old job by hand) still running from a deleted keg");
        expect(line).toContain("example stale — restart handed to waiter");
        expect(line).not.toContain("example(this host runs");
        // The digest of that same run: the old daemon is told to be unloaded, in the note and in the stuck tail, never restarted by hand.
        const waiting = renderDigest({ host: "studio", date: "2026-11-03", log: `=== studio summary ===\n${r.summary.map((l) => `  ${l}`).join("\n")}\n` }).split("## Waiting on you")[1] ?? "";
        const tsLines = waiting.split("\n").filter((l) => /^- tailscale.*deleted keg/.test(l));
        expect(tsLines.length).toBeGreaterThan(0);
        for (const l of tsLines) { expect(l).toContain("unload"); expect(l).not.toContain("restart it by hand"); }
        // The service the waiter has is told to wait for it, not to be restarted by hand (OUP-716).
        const exLines = waiting.split("\n").filter((l) => /^- example.*deleted keg/.test(l));
        expect(exLines.length).toBeGreaterThan(0);
        for (const l of exLines) { expect(l).toContain("example's waiter restarts it at an idle moment"); expect(l).not.toContain("restart it by hand"); }
      });
      test("no open check, but an old job on a keg that is gone (a hand upgrade): reported, never restarted or queued", async () => {
        // Fails on: leftAlonePkgs missing from the stale-keg step (run-steps.ts): the job was kickstarted or queued for the owner waiter.
        const gone = lsof.replace("1.78.0", "1.77.0");
        const r = await run({ ...base, dry: false, lsof: [gone], ps: { "77": { comm: "tailscaled", command: "/brew/Cellar/tailscale/1.77.0/bin/tailscaled", ppid: "1" } }, files: files0(true) });
        expect(r.brew.filter((c) => /kickstart/.test(c))).toEqual([]);
        expect([...r.files.keys()].some((k) => k.includes("owner-restarts/queue"))).toBe(false);
        expect(r.text).toContain("pid 77 is reported, never restarted or queued here");
        // The reason shown is this host's, not "not on the restart list", and the way out is the job's (OUP-711).
        expect(r.text).toContain("tailscale(this host runs its daemon from a root copy and leaves tailscale alone, unload the old job by hand)");
        expect(r.text).not.toContain("reported only, not on the restart list");
      });
    });
    test("without the setting the three-label check is unchanged", async () => {
      const r = await run({ host: "host-a", dry: false, daemon: "none" });
      expect(r.text).toContain("no tailscale daemon plist found (sh.brew.tailscale, homebrew.mxcl.tailscale, com.tailscale.tailscaled)");
    });
  });
  test("a host that is not first, with no reader, holds tailscale and names the host it waits for", async () => {
    const r = await run({ host: "host-b" });
    expect(r.text).toContain("holding tailscale (tailscale sweep: waiting for host-a: tailscaleSweepRead not set)");
    expect(r.text).not.toContain("release check tailscale:");
  });
  test("with no tailscaleCanaryOrder in the config every host is refused, the log says no order is set, and no reader runs", async () => {
    for (const host of ["host-a", "host-b"]) {
      const r = await run({ host, order: [], read: ["/x/read"], reader: "host-a 1.80.2\n" });
      expect(r.text).toContain("holding tailscale (tailscale sweep: no tailscaleCanaryOrder is set: no host upgrades tailscale until the config lists the hosts, canary first)");
      expect(r.calls).toEqual([]);
      expect(r.text).not.toContain("release check tailscale:");
    }
  });
  test("host-h is refused, and so is a host that is not named", async () => {
    expect((await run({ host: "host-h", read: ["/x/read"], reader: "host-a 1.80.2\nhost-b 1.80.2\nhost-c 1.80.2\nhost-d 1.80.2\nhost-e 1.80.2\nhost-f 1.80.2\nhost-g 1.80.2\n" })).text).toContain("host host-h is not in tailscaleCanaryOrder (refused)");
  });
  test("with the host before it verified the reader is asked with the version, and the host goes on to its release check", async () => {
    const r = await run({ host: "host-b", read: ["/x/read"], reader: "host-a 1.80.2\n" });
    expect(r.calls).toEqual(["/x/read 1.80.2"]);
    expect(r.text).not.toContain("tailscale sweep:");
    expect(r.text).toContain("dry-run: release check tailscale: would run");
  });
  test("a failed record before it stops it, and a reader that prints garbage is a hold, not an error", async () => {
    expect((await run({ host: "host-c", read: ["/x/read"], reader: "host-a 1.80.2\nhost-b 1.80.2 failed\n" })).text).toContain("the sweep stopped at host-b: its verify failed");
    const g = await run({ host: "host-b", read: ["/x/read"], reader: "<html>" });
    expect(g.text).toContain("tailscaleSweepRead gave no answer");
    expect(g.rc).toBe(0);
  });
  test("the first host of the order needs no reader", async () => {
    const r = await run({ host: "host-a" });
    expect(r.text).not.toContain("tailscale sweep:");
    expect(r.text).toContain("dry-run: release check tailscale: would run");
  });
  test("the dry run names the daemon a tailscale release check restarts (the vendor's daemon by its plist), and nothing runs", async () => {
    // Fails on: the dry-run line saying only "the owner restart" for tailscale.
    const r = await run({ host: "host-a", daemon: "none", files: { "/Library/LaunchDaemons/com.tailscale.tailscaled.plist": "" } });
    const line = r.log.find((l) => l.startsWith("  dry-run: release check tailscale: owner restart com.tailscale"));
    expect(line).toBe(`  dry-run: release check tailscale: owner restart com.tailscale.tailscaled (system/com.tailscale.tailscaled): ${JSON.stringify(["sudo", "-n", "launchctl", "kickstart", "-k", "system/com.tailscale.tailscaled"])}; not detached`);
    expect(r.log).toContain("  dry-run: release check tailscale: owner restart: as known before the upgrade, the release check would restart the owners below, each only if it has to; a live run may find more with its stale-keg scan, and its other steps may restart services too, one of these included");
    expect(r.calls).toEqual([]);
  });
  test("a label added to TAILSCALE_LABELS is a daemon of the release check too (OUP-701)", async () => {
    // Fails on: requiredJobs (run-release.ts) keeping its own copy of the labels: a fourth label's plist would be missed by the owner restart.
    const label = "org.example.tailscale-daemon";
    (TAILSCALE_LABELS as string[]).push(label);
    try {
      const r = await run({ host: "host-a", daemon: "none", files: { [`/Library/LaunchDaemons/${label}.plist`]: "" } });
      expect(r.log.some((l) => l.startsWith(`  dry-run: release check tailscale: owner restart ${label} (system/${label}): `))).toBe(true);
    } finally {
      (TAILSCALE_LABELS as string[]).pop();
    }
  });
  test("a built-in check whose opt link cannot be read names no restart: a live run holds the upgrade", async () => {
    // Fails on: the dry-run line naming a restart for an upgrade a live run does not make (upgradeFormula holds it when the built-in check's opt link is not ok).
    const r = await run({ host: "host-a", unreadOpt: true, daemon: "none", files: { "/Library/LaunchDaemons/com.tailscale.tailscaled.plist": "" } });
    expect(r.log).toContain("  dry-run: release check tailscale: owner restart: not named (the opt link does not give a version in use, so a live run holds this upgrade)");
    expect(r.log.some((l) => l.startsWith("  dry-run: release check tailscale: owner restart com.tailscale"))).toBe(false);
  });
  test("a stale line (another version) does not authorize this host, and a failed line for another version does not stop it", async () => {
    const stale = await run({ host: "host-b", read: ["/x/read"], reader: "host-a 1.78.0\n" });
    expect(stale.text).toContain("holding tailscale (tailscale sweep: waiting for host-a)");
    const old = await run({ host: "host-b", read: ["/x/read"], reader: "host-a 1.80.2\nhost-a 1.78.0 failed\n" });
    expect(old.text).toContain("dry-run: release check tailscale: would run");
  });
  test("an earlier host the reader could not read is named in the run result, not only in the log", async () => {
    const r = await run({ host: "host-b", read: ["/x/read"], reader: "host-a 1.80.2 unanswered:login-failed\n" });
    expect(r.text).toContain("holding tailscale (tailscale sweep: cannot read host-a (login-failed))");
    expect(r.summary.join("\n")).toContain("tailscale: cannot read host-a (login-failed) (later hosts wait, see docs/tailscale-upgrades.md)");
    const waiting = await run({ host: "host-b", read: ["/x/read"], reader: "" });
    expect(waiting.summary.join("\n")).not.toContain("later hosts wait");
  });
  test("the tailscale cask is held on every host, the first included, and another cask goes on", async () => {
    const r = await run({ host: "host-a", casks: "tailscale-app" });
    expect(r.text).toContain("holding tailscale-app (tailscale sweep: the tailscale app is updated by hand, never by the apply run)");
    expect(r.text).not.toContain("casks=[tailscale-app");
    const none = await run({ host: "host-a", casks: "other-app" });
    expect(none.text).not.toContain("holding other-app");
  });
  test("a real run takes this host's sweep lock before it reads the turn; without it tailscale is held and the reader is not asked", async () => {
    const r = await run({ host: "host-b", dry: false, read: ["/x/read"], reader: "host-a 1.80.2\n", lock: false });
    expect(r.locks).toEqual(["take /state.test/tailscale-sweep/lock"]);
    expect(r.text).toContain("holding tailscale (tailscale sweep: another run of this host holds the sweep lock)");
    expect(r.calls).toEqual([]);
    expect((await run({ host: "host-b", read: ["/x/read"], reader: "host-a 1.80.2\n" })).locks).toEqual([]);
  });
  test("the upgrade holds when brew offers another version than the one the turn was decided on, and installs nothing", async () => {
    const r = await run({ host: "host-a", dry: false, candidates: ["1.80.2", "1.81.0"] });
    expect(r.text).toContain("tailscale: not upgraded — brew now offers 1.81.0, the tailscale sweep decided on 1.80.2");
    expect(r.brew.some((l) => l.startsWith("brew upgrade"))).toBe(false);
    const same = await run({ host: "host-a", dry: false, candidates: ["1.80.2", "1.80.2"] });
    expect(same.brew.some((l) => l === "brew upgrade tailscale" || l.startsWith("brew upgrade ") && l.includes("tailscale"))).toBe(true);
  });
  test("a tailscale that is not installed is a dependency to hold: an upgrade that would pull it in waits (formula and cask), on every host", async () => {
    const f = await run({ host: "host-h", formulas: "good-a", builtin: true, deps: { "good-a": "tailscale\n" } });
    expect(f.text).toContain("good-a: not upgraded this run — it depends on tailscale, which a release check gates");
    const c = await run({ host: "host-h", formulas: "good-a", casks: "other-app", builtin: true, deps: { "other-app": "tailscale-app\n" } });
    expect(c.text).toContain("other-app: not upgraded this run — it depends on tailscale-app, which a release check gates");
    const free = await run({ host: "host-h", formulas: "good-a", casks: "other-app", builtin: true, deps: { "other-app": "libfoo\n" } });
    expect(free.text).not.toContain("not upgraded this run — it depends on");
  });
  test("the candidate is read again right before the install: a version that moved after the cellar and trust reads installs nothing and leaves no pending record", async () => {
    const r = await run({ host: "host-a", dry: false, moveAfterCellar: "1.81.0" });
    expect(r.text).toContain("tailscale: not upgraded — brew now offers 1.81.0, the tailscale sweep decided on 1.80.2");
    expect(r.brew.some((l) => l.startsWith("brew upgrade"))).toBe(false);
    expect([...r.files.keys()].filter((k) => k.includes("release-checks/pending"))).toEqual([]);
  });
  test("a host's record of the version is removed when an attempt starts, before the install", async () => {
    const path = "/state.test/tailscale-sweep/1.80.2.json";
    const r = await run({ host: "host-a", dry: false, files: { [path]: `${JSON.stringify({ host: "host-a", version: "1.80.2", status: "verified", at: "x" })}\n` } });
    expect(r.brew.some((l) => l === "brew upgrade tailscale")).toBe(true);
    // Gone by the time brew upgrade ran (order), not only at the end.
    expect(r.filesAtUpgrade()).not.toContain(path);
  });
  test("a version installed that is not the one decided on is never verified: rolled back and held here, and no sweep record is written for a release never tested", async () => {
    const r = await run({ host: "host-a", dry: false, candidates: ["1.80.2"], installed: "1.81.0" });
    expect(r.brew).toContain("brew link tailscale");
    expect([...r.files.keys()].filter((k) => k.includes("tailscale-sweep"))).toEqual([]);
    expect([...r.files.keys()].some((k) => k.includes("release-checks/holds/tailscale"))).toBe(true);
  });
  test("a release that is not the one decided on is neither relinked nor restarted by the generic step: its rollback is the only step that touches the link", async () => {
    // Fails at src/apply/run.ts (the relinkable loop of "relink and restart", which only skips a formula whose opt link is not ok): the unauthorized keg was relinked and its daemon restarted onto it.
    const r = await run({ host: "host-a", dry: false, candidates: ["1.80.2"], reviewed: "1.81.0", installed: "1.81.0", linkedDir: true });
    expect(r.text).not.toContain("upgraded but NOT linked");
    expect(r.text).toContain("tailscale: installed a release that is not the one decided on — not relinked or restarted here, left to its release check");
    expect(r.text).not.toContain("restarted: tailscale");
  });
  test("an unauthorized pending record whose release check is no longer configured does not keep its upgrade from being relinked: no check is left to relink it, and the record is dropped", async () => {
    // Fails at src/apply/run.ts (the unauthorized skip in the relinkable loop): it skipped on the record alone, so with the check removed from the config nothing relinked the keg and nothing rolled it back.
    const rec = { formula: "tailscale", full: "tailscale", rack: "/brew/Cellar/tailscale", from: "1.78.0", to: "1.81.0", gated: "1.80.2", beforeRan: false, at: "x", upgradeStarted: true, upgraded: true, verdict: "fail", unauthorized: true, after: "skip", trusted: false, why: "w", tail: ["w"] };
    const r = await run({ host: "host-a", dry: false, risky: [], formulas: "tailscale", candidates: ["1.80.2"], installed: "1.80.2", linkedDir: true, files: { "/state.test/release-checks/pending/tailscale.json": JSON.stringify(rec) } });
    // The generic step relinks the keg and restarts its daemon (no check is left to do either).
    expect(r.brew).toContain("brew link tailscale");
    expect(r.brew).toContain("sudo -n launchctl kickstart -k system/sh.brew.tailscale");
    expect(r.text).toContain("release check tailscale: no longer configured — its record is removed");
    expect(r.text).not.toContain("not the one decided on");
    expect(r.text).not.toContain("not the release decided on");
    expect(r.text).not.toContain("not relinked or restarted");
  });
  test("a pending record whose release check is no longer configured still has its unauthorized sweep record removed first (followers read it until it is gone), and is kept while that removal fails", async () => {
    // Fails at src/apply/run-release.ts (the "no longer configured" branch): the pending record was removed before invalidateRecord ran, so the marker was lost and the published record stayed.
    const rec = recordPath("/state.test", "1.81.0");
    const marked = { formula: "tailscale", full: "tailscale", rack: "/brew/Cellar/tailscale", from: "1.78.0", to: "1.81.0", gated: "1.80.2", beforeRan: false, at: "x", upgradeStarted: true, upgraded: true, verdict: "fail", unauthorized: true, invalidate: ["1.81.0"], after: "skip", trusted: false, why: "w", tail: ["w"] };
    const text = `${JSON.stringify({ host: "host-a", version: "1.81.0", status: "verified", at: "x" })}\n`;
    const r = await run({ host: "host-a", dry: false, risky: [], formulas: "good-a", startUpgraded: true, files: { [PENDING_TS]: JSON.stringify(marked), [rec]: text } });
    expect(r.files.has(rec)).toBe(false);
    expect(r.files.has(PENDING_TS)).toBe(false);
    expect(r.text).toContain("release check tailscale: no longer configured — its record is removed");
    // A record that cannot be removed is kept with its marker, and asked again next run.
    const stuck = await run({ host: "host-a", dry: false, risky: [], formulas: "good-a", startUpgraded: true, failRemove: [rec], files: { [PENDING_TS]: JSON.stringify(marked), [rec]: text } });
    expect(stuck.files.has(rec)).toBe(true);
    expect(JSON.parse(stuck.files.get(PENDING_TS)!).invalidate).toEqual(["1.81.0"]);
    expect(stuck.text).not.toContain("no longer configured — its record is removed");
  });
  describe("a pending record whose release check was removed, with its unauthorized sweep record still published", () => {
    const rec = recordPath("/state.test", "1.81.0");
    const marked = { formula: "tailscale", full: "tailscale", rack: "/brew/Cellar/tailscale", from: "1.78.0", to: "1.81.0", gated: "1.80.2", beforeRan: false, at: "x", upgradeStarted: true, upgraded: true, verdict: "fail", unauthorized: true, invalidate: ["1.81.0"], after: "skip", trusted: false, why: "w", tail: ["w"] };
    const text = `${JSON.stringify({ host: "host-a", version: "1.81.0", status: "verified", at: "x" })}\n`;
    const base = { host: "host-a", dry: false, risky: [] as string[], formulas: "good-a", startUpgraded: true };
    /** This run holds the sweep lock itself (the test seam: a real config gives tailscale a check), so the scan may restart. */
    const own = { ...base, risky: ["tailscale"], noCheck: true };
    test("a run that is stopping keeps the pending record and its marker, and removes nothing", async () => {
      // Fails at src/apply/run-release.ts (the `stoppingNow()` term of the removed-check branch): without it the stopping run removed the sweep record and the pending record.
      const r = await run({ ...base, stopping: true, files: { [PENDING_TS]: JSON.stringify(marked), [rec]: text } });
      expect(r.files.has(rec)).toBe(true);
      expect(JSON.parse(r.files.get(PENDING_TS)!).invalidate).toEqual(["1.81.0"]);
      // Kept with a marker, so flagged (the sweep record is still published): the promotion of a kept marked record sits below the lock block.
      expect(r.rc).toBe(1);
      expect(r.text).toContain("release-check:tailscale");
      expect(r.text).toContain("oupdate is stopping");
    });
    test("a removal that fails keeps the record, and the next run removes both", async () => {
      // Fails at src/apply/run-release.ts (the `invalidateRecord` term): a failed removal still dropped the pending record, so the next run had nothing to retry.
      const first = await run({ ...base, failRemove: [rec], files: { [PENDING_TS]: JSON.stringify(marked), [rec]: text } });
      expect(first.files.has(rec)).toBe(true);
      expect(first.files.has(PENDING_TS)).toBe(true);
      const second = await run({ ...base, files: Object.fromEntries(first.files) });
      expect(second.files.has(rec)).toBe(false);
      expect(second.files.has(PENDING_TS)).toBe(false);
    });
    test("the sweep record is removed under the sweep lock, taken for it when this run did not take one (tailscale left the risky list)", async () => {
      // Fails at src/apply/run-release.ts (the removed-check branch): it removed the record without the lock, racing a run of the old config that holds it.
      const held = await run({ ...base, lock: false, files: { [PENDING_TS]: JSON.stringify(marked), [rec]: text } });
      expect(held.files.has(rec)).toBe(true);
      expect(JSON.parse(held.files.get(PENDING_TS)!).invalidate).toEqual(["1.81.0"]);
      const free = await run({ ...base, files: { [PENDING_TS]: JSON.stringify(marked), [rec]: text } });
      expect(free.files.has(rec)).toBe(false);
      expect(free.locks).toEqual(["take /state.test/tailscale-sweep/lock", "release /state.test/tailscale-sweep/lock"]);
    });
    test("a run that holds the sweep lock itself (tailscale still risky, its check removed) takes it once, releases it once, and removes the record", async () => {
      // Fails at src/apply/run-release.ts (`if (!own)` around the release, and the `own` term of the take): with it flipped the run took and released the lock a second time inside the one it held.
      const r = await run({ ...base, risky: ["tailscale"], noCheck: true, files: { [PENDING_TS]: JSON.stringify(marked), [rec]: text } });
      expect(r.locks).toEqual(["take /state.test/tailscale-sweep/lock", "release /state.test/tailscale-sweep/lock"]);
      expect(r.files.has(rec)).toBe(false);
      expect(r.files.has(PENDING_TS)).toBe(false);
    });
    test("a lock that cannot be taken keeps the record and its marker, flagged, and the log says why", async () => {
      // Fails at src/apply/run-release.ts (the catch of the take): a thrown take counted as taken removed the record without the lock.
      const r = await run({ ...base, lock: "throws", files: { [PENDING_TS]: JSON.stringify(marked), [rec]: text } });
      expect(r.files.has(rec)).toBe(true);
      expect(JSON.parse(r.files.get(PENDING_TS)!).invalidate).toEqual(["1.81.0"]);
      expect(r.text).toContain("the sweep lock could not be taken (EROFS: read-only file system) — its sweep record is not removed");
      expect(r.text).toContain("release-check:tailscale");
      // No release after a take that threw: the lock was never held. The record's owners still have to leave its keg, so the run asked before the scan and the removed branch asked again.
      expect(r.locks).toEqual(["take /state.test/tailscale-sweep/lock", "take /state.test/tailscale-sweep/lock"]);
    });
    test("a lock held by another run says so, and a stop that began while the lock was being taken removes nothing", async () => {
      // Fails at src/apply/run-release.ts (the `stoppingNow()` check inside the held lock): a run that began stopping during the take still removed the record.
      const held = await run({ ...base, lock: false, files: { [PENDING_TS]: JSON.stringify(marked), [rec]: text } });
      expect(held.text).toContain("the sweep lock is held by another run — its sweep record is not removed");
      const r = await run({ ...base, stopAfterTake: true, files: { [PENDING_TS]: JSON.stringify(marked), [rec]: text } });
      expect(r.files.has(rec)).toBe(true);
      expect(JSON.parse(r.files.get(PENDING_TS)!).invalidate).toEqual(["1.81.0"]);
      expect(r.locks).toEqual(["take /state.test/tailscale-sweep/lock", "release /state.test/tailscale-sweep/lock"]);
    });
    test("a pending record replaced while the lock was being taken is not removed: it is left to the next run, and the one removed is the one read under the lock", async () => {
      // Fails at src/apply/run-release.ts (the read under the lock): the record loaded before the take was removed, taking the newer marker of the run that held the lock with it.
      // Each field alone: the version it is for, and the versions whose sweep records it still has to remove.
      for (const newer of [{ ...marked, to: "1.82.0" }, { ...marked, invalidate: ["1.81.0", "1.82.0"] }]) {
        const r = await run({ ...base, onTake: (files) => files.set(PENDING_TS, JSON.stringify(newer)), files: { [PENDING_TS]: JSON.stringify(marked), [rec]: text } });
        expect(r.files.has(rec)).toBe(true);
        expect(JSON.parse(r.files.get(PENDING_TS)!)).toEqual(newer);
        expect(r.text).toContain("its record changed since this run read it");
        // Flagged exactly as a lock held by another run is: the sweep record is still published.
        expect(r.text).toContain("release-check:tailscale");
        expect(r.rc).toBe(1);
      }
    });
    test("a pending record that is damaged, gone or replaced by a marked one while the lock was being taken is kept and flagged, and nothing is removed", async () => {
      // Fails at src/apply/run-release.ts (the read under the lock: `broken.includes(f)`, `!now` and the whole-record compare): a damaged or missing file counted as nothing to compare and the pending file was removed.
      const unmarked = { ...marked, invalidate: undefined };
      const swaps: [string, (files: Map<string, string>) => void, Record<string, string>, string][] = [
        ["damaged", (files) => files.set(PENDING_TS, "{garbage"), { [PENDING_TS]: JSON.stringify(marked), [rec]: text }, "its record cannot be read now"],
        ["gone", (files) => void files.delete(PENDING_TS), { [PENDING_TS]: JSON.stringify(marked), [rec]: text }, "its record is gone"],
        ["marked by another run, read with no marker", (files) => files.set(PENDING_TS, JSON.stringify(marked)), { [PENDING_TS]: JSON.stringify(unmarked), [rec]: text }, "its record changed since this run read it"],
        ["the same marker with another field changed", (files) => files.set(PENDING_TS, JSON.stringify({ ...marked, why: "other" })), { [PENDING_TS]: JSON.stringify(marked), [rec]: text }, "its record changed since this run read it"],
      ];
      for (const [name, onTake, files, reason] of swaps) {
        const r = await run({ ...base, onTake, files });
        expect(r.text, name).toContain(`WARNING — ${reason} — its sweep record is not removed`);
        expect(r.text, name).toContain("release-check:tailscale");
        expect(r.rc, name).toBe(1);
        expect(r.files.has(rec), name).toBe(true);
        // The early take (before the scan) finds the record changed and lets the lock go; the release phase never takes it again for a record latched as changed.
        expect(r.locks, name).toEqual(["take /state.test/tailscale-sweep/lock", "release /state.test/tailscale-sweep/lock"]);
      }
    });
    test("a take that throws is flagged for a record with no marker too, and a stopping run keeps it quietly", async () => {
      // Fails at src/apply/run-release.ts (the `outcome = "flagged"` of the catch of the take): a thrown take on an unmarked record was kept as quietly as another run's lock.
      const unmarked = { ...marked, invalidate: undefined };
      const r = await run({ ...base, lock: "throws", files: { [PENDING_TS]: JSON.stringify(unmarked), [rec]: text } });
      expect(r.files.has(PENDING_TS)).toBe(true);
      expect(r.rc).toBe(1);
      expect(r.text).toContain("release-check:tailscale");
      expect(r.locks).toEqual(["take /state.test/tailscale-sweep/lock", "take /state.test/tailscale-sweep/lock"]);
      const stopping = await run({ ...base, stopping: true, files: { [PENDING_TS]: JSON.stringify(unmarked), [rec]: text } });
      expect(stopping.files.has(PENDING_TS)).toBe(true);
      expect(stopping.rc).toBe(0);
    });
    test("a pending record whose check is no longer configured is never saved by the recovery of an upgrade before the lock is taken", async () => {
      // Fails at src/apply/run.ts (the `findCheck` guard of recoverTo): the recovery saved this run's snapshot of the record, with the installed version, before the sweep lock, over what a run of the old config may have written.
      const noVersion = { ...marked, to: undefined, invalidate: undefined, upgradeStarted: true, upgraded: false, verdict: undefined };
      const r = await run({ ...base, files: { [PENDING_TS]: JSON.stringify(noVersion), [rec]: text } });
      expect(r.text).not.toContain("checked this run");
      expect(r.files.has(PENDING_TS)).toBe(false);
    });
    test("a record with a version and a holder on a retired keg is not saved by the stale-keg step before the lock: what the file says at the take is what this run read", async () => {
      // Fails at src/apply/run-steps.ts (the `findCheck` term of the queueOwners save): the owners were merged into the record and saved before the sweep lock, over what a run of the old config may have written since.
      const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ntailscaled 77 root txt REG 1,4 1 2 /brew/Cellar/tailscale/1.77.0/bin/tailscaled\n";
      const ps = { "77": { comm: "tailscaled", command: "/brew/Cellar/tailscale/1.77.0/bin/tailscaled", ppid: "1" } };
      const original = JSON.stringify({ ...marked, invalidate: undefined });
      let atTake: string | undefined;
      const r = await run({ ...base, owners: true, lsof: [lsof], ps, onTake: (files) => { atTake = files.get(PENDING_TS); }, files: { [PENDING_TS]: original, [rec]: text } });
      expect(atTake).toBe(original);
      expect(r.locks).toEqual(["take /state.test/tailscale-sweep/lock", "release /state.test/tailscale-sweep/lock"]);
    });
    test("a killed run's record with no installed version, its check since removed: the stale-keg scan still sees the previous keg and restarts the owner on it, and the file at the take is still the text read", async () => {
      // Fails at src/apply/run.ts (the early return of recoverTo for a removed check): the installed version was never read, so the record's rack was no release rack and an owner still on the previous keg was left on it; and at src/apply/run-steps.ts (the `removed` term of queueOwners): the owner went to a restart job no removed check consumes, never to the waiter.
      const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ntailscaled 77 root txt REG 1,4 1 2 /brew/Cellar/tailscale/1.78.0/bin/tailscaled\n";
      const ps = { "77": { comm: "tailscaled", command: "/brew/Cellar/tailscale/1.78.0/bin/tailscaled", ppid: "1" } };
      const original = JSON.stringify({ ...marked, to: undefined, invalidate: undefined, upgraded: false, verdict: undefined });
      let atTake: string | undefined;
      const r = await run({ ...own, owners: true, lsof: [lsof], ps, onTake: (files) => { atTake = files.get(PENDING_TS); }, files: { [PENDING_TS]: original, [rec]: text } });
      expect(r.text).toContain("pid 77 (/brew/Cellar/tailscale/1.78.0/bin/tailscaled) still running from 1.78.0, a keg a release check retires");
      expect(r.text).toContain("org.example.tailscale queued for an idle restart");
      // The owner reaches the waiter's queue (not only the log line): a removed check has no inline restart to consume it.
      expect([...r.files.keys()].filter((k) => k.startsWith("/state.test/") && k.includes("owner") && k.includes("queue")).length).toBeGreaterThan(0);
      expect(atTake).toBe(original);
      expect(r.files.has(PENDING_TS)).toBe(false);
      expect(r.text).not.toContain("checked this run");
    });
    const lsofOld = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ntailscaled 77 root txt REG 1,4 1 2 /brew/Cellar/tailscale/1.78.0/bin/tailscaled\n";
    const psOld = { "77": { comm: "tailscaled", command: "/brew/Cellar/tailscale/1.78.0/bin/tailscaled", ppid: "1" } };
    const killed = JSON.stringify({ ...marked, to: undefined, invalidate: undefined, upgraded: false, verdict: undefined });
    const queued = (files: Map<string, string>) => [...files.keys()].filter((k) => k.startsWith("/state.test/") && k.includes("owner") && k.includes("queue"));
    test("the owner of a removed check is queued only once the record is removed under the lock: while another run holds the sweep lock, or the record changed at the take, nothing is queued", async () => {
      // Fails at src/apply/run-release.ts (the queue write placed after the lock and compare, in the removed branch): the owner was queued by the scan, before the lock, so a run that kept the record still restarted what an old-config run owns.
      const held = await run({ ...own, lock: false, owners: true, lsof: [lsofOld], ps: psOld, files: { [PENDING_TS]: killed, [rec]: text } });
      expect(held.files.has(PENDING_TS)).toBe(true);
      expect(queued(held.files)).toEqual([]);
      const changed = await run({ ...base, owners: true, lsof: [lsofOld], ps: psOld, onTake: (files) => files.set(PENDING_TS, JSON.stringify({ ...JSON.parse(killed), why: "newer" })), files: { [PENDING_TS]: killed, [rec]: text } });
      expect(changed.files.has(PENDING_TS)).toBe(true);
      expect(queued(changed.files)).toEqual([]);
      const free = await run({ ...own, owners: true, lsof: [lsofOld], ps: psOld, files: { [PENDING_TS]: killed, [rec]: text } });
      expect(free.files.has(PENDING_TS)).toBe(false);
      expect(queued(free.files).length).toBeGreaterThan(0);
    });
    test("a removed check's recovery reads the version from the opt link alone: an unread link keeps the record flagged, though brew's linked_keg names a version", async () => {
      // Fails at src/apply/run.ts (the opt-link read of recoverTo's removed branch): brew's fallback `current` (linked_keg) was taken as the installed version, the previous keg was retired, and the record was dropped after a clean scan.
      const r = await run({ ...own, owners: true, unreadOpt: true, lsof: [lsofOld], ps: psOld, files: { [PENDING_TS]: killed, [rec]: text } });
      expect(r.files.has(PENDING_TS)).toBe(true);
      expect(r.rc).toBe(1);
      expect(r.text).toContain("its installed version could not be read");
      expect(queued(r.files)).toEqual([]);
    });
    test("a record that changed between this run's read and the early take of the sweep lock is not acted on: the scan only reports its holders, and the changed record is kept", async () => {
      // Fails at src/apply/run-steps.ts (the reread after the early take in staleKegStep): a rollback finished by a run of the old config in between left the restored keg looking retired, and this run's scan queued a restart of its holder before the record was read again under the lock.
      const restored = { ...JSON.parse(killed), to: "1.80.2", ended: true, rolledBack: true };
      const r = await run({ ...base, owners: true, lsof: [lsofOld], ps: psOld, onTake: (files) => files.set(PENDING_TS, JSON.stringify(restored)), files: { [PENDING_TS]: killed, [rec]: text } });
      expect(r.text).not.toContain("queued for an idle restart");
      expect(r.text).toContain("its record changed since this run read it");
      // The latched rack is left out of the racks the scan retires from: its holder is not named as sitting on a keg a release check retires.
      expect(r.text).not.toContain("a keg a release check retires");
      expect(r.text).not.toContain("also maps a keg of a record that changed this run");
      expect(queued(r.files)).toEqual([]);
      expect(JSON.parse(r.files.get(PENDING_TS)!)).toEqual(restored);
      expect(r.rc).toBe(1);
    });
    test("a process that maps a latched rack's keg is not restarted, handed off or queued through another stale package it also maps", async () => {
      // Fails at src/apply/kegs.ts (the protected pids of the scan): the row of the other package (a deleted keg) found the process and queued its owner, restarting a holder of a record this run had found changed.
      const both = `${lsofOld}tailscaled 77 root txt REG 1,4 1 2 /brew/Cellar/good-a/0.9/lib/x.dylib\n`;
      const restored = { ...JSON.parse(killed), to: "1.80.2", ended: true, rolledBack: true };
      const r = await run({ ...base, owners: true, lsof: [both], ps: psOld, onTake: (files) => files.set(PENDING_TS, JSON.stringify(restored)), files: { [PENDING_TS]: killed, [rec]: text } });
      expect(r.text).toContain("pid 77 also maps a keg of a record that changed this run — reported, never restarted here");
      expect(r.text).not.toContain("queued for an idle restart");
      expect(queued(r.files)).toEqual([]);
    });
    test("an lsof answer cut off while a record is latched acts on no holder: the row that ties a pid to the latched rack may be the one that was lost", async () => {
      // Fails at src/apply/kegs.ts (`unreadProtected`): the answer kept the other package's row but lost the latched rack's, so the pid skipped the protected set and reached the queue.
      const cut = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ntailscaled 77 root txt REG 1,4 1 2 /brew/Cellar/good-a/0.9/lib/x.dylib";
      const restored = { ...JSON.parse(killed), to: "1.80.2", ended: true, rolledBack: true };
      const r = await run({ ...base, owners: true, lsof: [cut], ps: psOld, onTake: (files) => files.set(PENDING_TS, JSON.stringify(restored)), files: { [PENDING_TS]: killed, [rec]: text } });
      expect(r.text).toContain("lsof's answer was incomplete (printed a cut-off last line)");
      expect(r.text).not.toContain("queued for an idle restart");
      expect(queued(r.files)).toEqual([]);
      expect(r.brew.some((l) => l.includes("kickstart"))).toBe(false);
      // No header at all: with a rack latched the scan is strict, so the answer is no scan (the holders are not read).
      const headerless = await run({ ...base, owners: true, lsof: ["tailscaled 77 root txt REG 1,4 1 2 /brew/Cellar/good-a/0.9/lib/x.dylib\n"], ps: psOld, onTake: (files) => files.set(PENDING_TS, JSON.stringify(restored)), files: { [PENDING_TS]: killed, [rec]: text } });
      expect(headerless.text).toContain("STALE-KEG CHECK FAILED: lsof unusable");
      expect(queued(headerless.files)).toEqual([]);
    });
    test("a holder of a deleted keg of a removed check whose record has nothing ahead is queued on a run that took no sweep lock, as on main", async () => {
      // Fails at src/apply/run-steps.ts (`aheadOf`, the term of `lockedPkgs`): the config dropped tailscale and took no lock, and every tailscale holder was report-only though the record had no owner restart ahead.
      const gone = lsofOld.replace("1.78.0", "1.77.0");
      const psGone = { "77": { comm: "tailscaled", command: "/brew/Cellar/tailscale/1.77.0/bin/tailscaled", ppid: "1" } };
      const base2 = { ...JSON.parse(killed), invalidate: undefined };
      for (const record of [{ ...base2, ended: true }, { ...base2, unchanged: true }]) {
        const r = await run({ ...base, owners: true, lsof: [gone], ps: psGone, files: { [PENDING_TS]: JSON.stringify(record), [rec]: text } });
        expect(r.text).not.toContain("only reported its holders");
        expect(queued(r.files).length).toBe(1);
      }
      // Rolled back, its restored restart done (ownerRestarted not set): no restart is ahead either, and with the lock denied the holder of the previous keg that is gone is still queued.
      const done = { ...base2, from: "1.77.0", to: "1.80.2", rolledBack: true, restoredOwnerRestarted: true };
      const denied = await run({ ...base, lock: false, owners: true, lsof: [gone], ps: psGone, files: { [PENDING_TS]: JSON.stringify(done), [rec]: text } });
      expect(denied.text).not.toContain("only reported its holders");
      expect(queued(denied.files).length).toBe(1);
    });
    test("a holder of a retired keg of a removed check with no owner restart ahead is the inline path's, never the waiter's, as on main", async () => {
      // Fails at src/apply/run-steps.ts (the `rest` filter of queueOwners): a kept retired keg of a dropped check went to the waiter, which restarted what main leaves alone.
      const record = { ...JSON.parse(killed), invalidate: undefined, to: "1.80.2", ownerRestarted: true };
      const r = await run({ ...own, waiter: true, owners: true, lsof: [lsofOld], ps: psOld, files: { [PENDING_TS]: JSON.stringify(record), [rec]: text } });
      expect(queued(r.files)).toEqual([]);
      expect(r.spawned.length).toBe(0);
      // The inline route took it (reverting the `mine` filter alone would leave it in neither route).
      expect(r.text).toContain("owner restart for the release check: org.example.tailscale");
    });
    test("a partial scan while a record is latched leaves a second removed record's owners unqueued: it is kept, flagged, with the scan not run", async () => {
      // Fails at src/apply/run-steps.ts (the `rcScanned` term for an unclean scan with a latched rack): the partial answer counted as a scan, and a second removed record passed `unseen` and queued its named owners.
      const cut = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ntailscaled 77 root txt REG 1,4 1 2 /brew/Cellar/good-a/0.9/lib/x.dylib";
      const restored = { ...JSON.parse(killed), to: "1.80.2", ended: true, rolledBack: true };
      const named = { label: "org.example.tailscale", target: "gui/501/org.example.tailscale", pid: "77", keg: "/brew/Cellar/other/1.0" };
      const second = { ...JSON.parse(killed), formula: "other", full: "other", rack: "/brew/Cellar/other", from: "1.0", to: "1.1", invalidate: undefined, owners: [named] };
      const OTHER = PENDING_TS.replace("tailscale.json", "other.json");
      const r = await run({ ...base, owners: true, lsof: [cut], ps: psOld, onTake: (files) => files.set(PENDING_TS, JSON.stringify(restored)), files: { [PENDING_TS]: killed, [OTHER]: JSON.stringify(second), [rec]: text } });
      expect(r.files.has(OTHER)).toBe(true);
      expect(queued(r.files)).toEqual([]);
      expect(r.text).toContain("the stale-keg scan did not run");
    });
    test("a scan-only holder of a removed check is queued on the keg the record restarts and expects the installed keg, whatever keg it was found on", async () => {
      // Fails at src/apply/run-release.ts (the held owners fed through `requiredJobs`): merged after it, the entry kept the scan's own keg and no `expect`, and a holder still on the kept previous keg passed the waiter's health check.
      const elsewhere = lsofOld.replace("1.78.0", "1.77.0");
      const psElse = { "77": { comm: "tailscaled", command: "/brew/Cellar/tailscale/1.77.0/bin/tailscaled", ppid: "1" } };
      const r = await run({ ...own, owners: true, lsof: [elsewhere], ps: psElse, files: { [PENDING_TS]: killed, [rec]: text } });
      const entries = queued(r.files).map((k) => JSON.parse(r.files.get(k)!));
      expect(r.files.has(PENDING_TS)).toBe(false);
      const mine = entries.filter((e) => e.label === "org.example.tailscale");
      expect(mine.length).toBe(1);
      expect(mine[0].keg).toBe("/brew/Cellar/tailscale/1.78.0");
      expect(mine[0].expect).toBe("/brew/Cellar/tailscale/1.80.2");
      expect(mine[0].pid).toBe("?");
      expect(mine[0].required).toBe(true);
    });
    test("a pid that maps no latched rack and sits on a deleted keg of another package is still queued while another pid that maps the rack is not", async () => {
      // Fails at src/apply/kegs.ts (the `has` side of the protected pids): protecting every pid that does not map a latched rack left the one that does map it to be restarted, and this one unprotected only by accident of its rows.
      const both = `${lsofOld}tailscaled 77 root txt REG 1,4 1 2 /brew/Cellar/good-a/0.9/lib/x.dylib\nother 78 root txt REG 1,4 1 2 /brew/Cellar/good-a/0.9/lib/y.dylib\n`;
      const ps2 = { ...psOld, "78": { comm: "other", command: "/opt/other", ppid: "1" } };
      const restored = { ...JSON.parse(killed), to: "1.80.2", ended: true, rolledBack: true };
      const r = await run({ ...base, owners: true, two: true, lsof: [both], ps: ps2, onTake: (files) => files.set(PENDING_TS, JSON.stringify(restored)), files: { [PENDING_TS]: killed, [rec]: text } });
      expect(r.text).toContain("pid 77 also maps a keg of a record that changed this run — reported, never restarted here");
      expect(r.brew.some((l) => l.includes("kickstart") && l.includes("org.example.tailscale.two"))).toBe(true);
      expect(r.brew.some((l) => l.includes("kickstart") && l.endsWith("org.example.tailscale"))).toBe(false);
      expect(queued(r.files)).toEqual([]);
    });
    test("an owner of a removed check with a restart ahead stays out of the queue when the release phase keeps the record (a process on its previous keg has no owner)", async () => {
      // Fails at src/apply/run-steps.ts (the `removed` hold): an owner-pending record and a holder of a deleted keg reached the ordinary queue before the record's decision, though the record was kept.
      const pending = JSON.stringify({ ...JSON.parse(killed), to: "1.81.0", invalidate: undefined });
      // Pid 77 is on the keg the record goes to (gone from disk, so not a retired keg: the ordinary queue's); pid 78 sits on the previous keg with no launchd owner the scan can find: the record is kept, flagged.
      const gone = `${lsofOld.replace("1.78.0", "1.81.0")}stray 78 root txt REG 1,4 1 2 /brew/Cellar/tailscale/1.78.0/bin/stray\n`;
      const psGone = { "77": { comm: "tailscaled", command: "/brew/Cellar/tailscale/1.81.0/bin/tailscaled", ppid: "1" }, "78": { comm: "stray", command: "/opt/stray", ppid: "1" } };
      const r = await run({ ...base, owners: true, lsof: [gone], ps: psGone, files: { [PENDING_TS]: pending, [rec]: text } });
      expect(r.files.has(PENDING_TS)).toBe(true);
      expect(r.text).toContain("a process on its previous keg has no owner the stale-keg scan could find");
      expect(queued(r.files)).toEqual([]);
    });
    test("a record found changed at the early take is latched for the run: its original bytes visible again are never removed, queued for or started a waiter on", async () => {
      // No stale owners are configured here, so the scan's own guards do not keep the record. Fails at src/apply/run-release.ts (the `rcLatched` term of the removed branch): the release phase took the lock again, read bytes equal to the ones this run first read, and removed the record and queued its owner.
      const restored = { ...JSON.parse(killed), to: "1.80.2", ended: true, rolledBack: true };
      let taken = 0;
      let released = 0;
      const r = await run({ ...base, waiter: true, onTake: (files) => { if (taken++ === 0) files.set(PENDING_TS, JSON.stringify(restored)); }, onRelease: (files) => { if (released++ === 0) files.set(PENDING_TS, killed); }, files: { [PENDING_TS]: killed, [rec]: text } });
      expect(r.files.get(PENDING_TS)).toBe(killed);
      expect(r.files.has(rec)).toBe(true);
      expect(queued(r.files)).toEqual([]);
      expect(r.spawned.length).toBe(0);
      expect(r.rc).toBe(1);
    });
    test("an unread opt link keeps a removed check's record flagged even when the record never marked the upgrade as started", async () => {
      // Fails at src/apply/run-release.ts (the `rcReadFailed` term of `unseen` in the removed branch): the guard wanted upgradeStarted too, so a record without it was dropped after a clean scan.
      const plain = JSON.stringify({ ...JSON.parse(killed), upgradeStarted: false, upgraded: false });
      const r = await run({ ...own, owners: true, unreadOpt: true, lsof: [lsofOld], ps: psOld, files: { [PENDING_TS]: plain, [rec]: text } });
      expect(r.files.has(PENDING_TS)).toBe(true);
      expect(r.rc).toBe(1);
      expect(r.text).toContain("its installed version could not be read");
    });
    test("a queue write that fails keeps the record and flags it: a later scan could no longer find the previous keg once it is dropped", async () => {
      // Fails at src/apply/run-release.ts (the `queueFailed` term of the removed branch): the record was removed although its owner was not queued.
      const ok = await run({ ...own, owners: true, lsof: [lsofOld], ps: psOld, files: { [PENDING_TS]: killed, [rec]: text } });
      const [path] = queued(ok.files);
      const r = await run({ ...own, owners: true, lsof: [lsofOld], ps: psOld, failWrite: [path!], files: { [PENDING_TS]: killed, [rec]: text } });
      expect(r.files.has(PENDING_TS)).toBe(true);
      expect(r.rc).toBe(1);
      expect(r.text).toContain("its owner restart could not be queued");
    });
    test("a removed check's record is kept and flagged when the stale-keg scan did not run (lsof unusable): nothing is left to find its previous keg", async () => {
      // Fails at src/apply/run-release.ts (the `rcScanned` guard of the removed branch): the record was removed with an empty job list, and a later scan ignored the previous keg that is still installed.
      const r = await run({ ...base, owners: true, lsof: ["not lsof output\n"], ps: psOld, files: { [PENDING_TS]: killed, [rec]: text } });
      expect(r.files.has(PENDING_TS)).toBe(true);
      expect(r.rc).toBe(1);
      expect(r.text).toContain("the stale-keg scan did not run");
    });
    test("an ended or unchanged record of a removed check is dropped with nothing queued: no owner restart is ahead of it, so its own owners are not re-pointed at the previous keg", async () => {
      // Fails at src/apply/run-release.ts (the `restartAhead` term of the jobs in the removed branch): the record's own owners were queued from `from` whatever the record said, and a waiter restarted a process that was never upgraded, or one already restored.
      const named = { label: "org.example.tailscale", target: "gui/501/org.example.tailscale", pid: "77", keg: "/brew/Cellar/tailscale/1.78.0" };
      const base2 = { ...JSON.parse(killed), invalidate: undefined, owners: [named] };
      const records = [{ ...base2, ended: true }, { ...base2, unchanged: true }, { ...base2, ended: true, rolledBack: true }];
      for (const record of records) {
        const r = await run({ ...own, waiter: true, owners: true, lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n"], files: { [PENDING_TS]: JSON.stringify(record), [rec]: text } });
        expect(r.files.has(PENDING_TS)).toBe(false);
        expect(queued(r.files)).toEqual([]);
        expect(r.spawned.length).toBe(0);
      }
    });
    test("a rolled-back record whose restored version's owners were already restarted is dropped with nothing queued, though no owner restart of the install is recorded", async () => {
      // Fails at src/apply/run-release.ts (the `restoredOwnerRestarted` term of the jobs in the removed branch): the owners the restore had already restarted were queued again for a second restart.
      const named = { label: "org.example.tailscale", target: "gui/501/org.example.tailscale", pid: "77", keg: "/brew/Cellar/tailscale/1.78.0" };
      const record = { ...JSON.parse(killed), invalidate: undefined, to: "1.80.2", rolledBack: true, restoredOwnerRestarted: true, ownerRestarted: false, owners: [named] };
      const r = await run({ ...own, waiter: true, owners: true, lsof: [lsofOld], ps: psOld, files: { [PENDING_TS]: JSON.stringify(record), [rec]: text } });
      expect(r.files.has(PENDING_TS)).toBe(false);
      expect(queued(r.files)).toEqual([]);
      expect(r.spawned.length).toBe(0);
    });
    test("a rolled-back record that is not ended queues its owner on the new keg and expects the old version (the live restored restart's pair)", async () => {
      // Fails at src/apply/run-release.ts (the expected keg of the jobs in the removed branch): the queued entry expected the new version for a restart that goes back to the old one.
      const named = { label: "org.example.tailscale", target: "gui/501/org.example.tailscale", pid: "77", keg: "/brew/Cellar/tailscale/1.78.0" };
      const record = { ...JSON.parse(killed), invalidate: undefined, to: "1.80.2", rolledBack: true, owners: [named] };
      const r = await run({ ...own, owners: true, lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n"], files: { [PENDING_TS]: JSON.stringify(record), [rec]: text } });
      const [path] = queued(r.files);
      expect(r.files.has(PENDING_TS)).toBe(false);
      const entry = JSON.parse(r.files.get(path!)!);
      expect(entry.keg).toBe("/brew/Cellar/tailscale/1.80.2");
      expect(entry.expect).toBe("/brew/Cellar/tailscale/1.78.0");
    });
    test("a rolled-back record's queued owners are marked as the rollback's (the waiter restarts them ungated); an owner of a record not rolled back is not", async () => {
      // Fails at src/apply/run-release.ts (the rollback mark on the jobs of the removed branch): the entry carried no phase, so the waiter asked the busy gate and a busy host stayed on the failed keg.
      const named = { label: "org.example.tailscale", target: "gui/501/org.example.tailscale", pid: "77", keg: "/brew/Cellar/tailscale/1.78.0" };
      const record = { ...JSON.parse(killed), invalidate: undefined, to: "1.80.2", rolledBack: true, owners: [named] };
      const r = await run({ ...own, owners: true, lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n"], files: { [PENDING_TS]: JSON.stringify(record), [rec]: text } });
      const [path] = queued(r.files);
      expect(JSON.parse(r.files.get(path!)!).rollback).toBe(true);
      const plain = await run({ ...own, owners: true, lsof: [lsofOld], ps: psOld, files: { [PENDING_TS]: killed, [rec]: text } });
      const [p2] = queued(plain.files);
      expect(JSON.parse(plain.files.get(p2!)!).rollback).toBeUndefined();
    });
    test("a holder of a deleted keg of an ended or unchanged record of a removed check (no retired rack: such a record is no release record) is queued once by the scan, as on main, and the record is dropped with nothing more queued", async () => {
      // Fails at src/apply/run-steps.ts (the `removed` term of queueOwners): every holder of a removed check's rack was held for the release phase, and an ended or unchanged record is dropped with no queue, so the holder was never queued.
      const base2 = { ...JSON.parse(killed), invalidate: undefined };
      const gone = lsofOld.replace("1.78.0", "1.77.0");
      const psGone = { "77": { comm: "tailscaled", command: "/brew/Cellar/tailscale/1.77.0/bin/tailscaled", ppid: "1" } };
      const records = [{ ...base2, ended: true }, { ...base2, unchanged: true }];
      for (const record of records) {
        const r = await run({ ...own, owners: true, lsof: [gone], ps: psGone, files: { [PENDING_TS]: JSON.stringify(record), [rec]: text } });
        expect(r.files.has(PENDING_TS)).toBe(false);
        expect(queued(r.files).length).toBe(1);
        expect(r.text).toContain("queued for an idle restart");
      }
    });
    test("the waiter is started once a removed check's record is removed with owner jobs, and not when there are none", async () => {
      // Fails at src/apply/run-release.ts (the `waiterDeferred` labels set after the removal): the queue file was written and no waiter was started for it.
      const withJobs = await run({ ...own, waiter: true, owners: true, lsof: [lsofOld], ps: psOld, files: { [PENDING_TS]: killed, [rec]: text } });
      expect(withJobs.files.has(PENDING_TS)).toBe(false);
      expect(withJobs.spawned.length).toBe(1);
      const none = await run({ ...own, waiter: true, files: { [PENDING_TS]: killed, [rec]: text } });
      expect(none.files.has(PENDING_TS)).toBe(false);
      expect(none.spawned.length).toBe(0);
    });
    test("a queue file left behind with no pending record (a run that ended before its waiter started) gets the waiter started by the next run", async () => {
      // Fails at src/apply/run-release.ts (the queue-directory check of startDeferredWaiter): a crash between the removal and the waiter start stranded the job for good.
      const first = await run({ ...own, owners: true, lsof: [lsofOld], ps: psOld, files: { [PENDING_TS]: killed, [rec]: text } });
      const [path] = queued(first.files);
      // A host whose config lists no tailscale check holds no sweep lock at the start: the run takes it for this check alone.
      const left = await run({ host: "host-a", dry: false, risky: [], formulas: "good-a", waiter: true, files: { [path!]: first.files.get(path!)! } });
      expect(left.spawned.length).toBe(1);
      expect(left.locks).toEqual(["take /state.test/tailscale-sweep/lock", "release /state.test/tailscale-sweep/lock"]);
      const quiet = await run({ host: "host-a", dry: false, risky: [], formulas: "good-a", waiter: true });
      expect(quiet.spawned.length).toBe(0);
    });
    test("the leftover queue is listed again under the lock this run takes for it: entries gone by then start no waiter", async () => {
      // Fails at src/apply/run-release.ts (the listing under the lock in startDeferredWaiter): the listing taken before the lock started a waiter for entries another run had already worked.
      const first = await run({ ...own, owners: true, lsof: [lsofOld], ps: psOld, files: { [PENDING_TS]: killed, [rec]: text } });
      const [path] = queued(first.files);
      const r = await run({ host: "host-a", dry: false, risky: [], formulas: "good-a", waiter: true, onTake: (files) => { files.delete(path!); }, files: { [path!]: first.files.get(path!)! } });
      expect(r.spawned.length).toBe(0);
      // The lock was taken and let go, and no line says the queue stays for want of it.
      expect(r.locks).toEqual(["take /state.test/tailscale-sweep/lock", "release /state.test/tailscale-sweep/lock"]);
      expect(r.text).not.toContain("this run does not hold the sweep lock");
    });
    test("a queue left by an earlier run is worked only by a run that holds the sweep lock, and a stray file that is not a .json entry starts no waiter", async () => {
      // Fails at src/apply/run-release.ts (the sweep-lock and `.json` terms of startDeferredWaiter's queue-directory check): a run that did not hold the lock started a waiter on entries another run owned, and a stray file started an empty waiter on every run.
      const first = await run({ ...own, owners: true, lsof: [lsofOld], ps: psOld, files: { [PENDING_TS]: killed, [rec]: text } });
      const [path] = queued(first.files);
      const entry = { [path!]: first.files.get(path!)! };
      const other = await run({ ...own, lock: false, waiter: true, files: entry });
      expect(other.spawned.length).toBe(0);
      expect(other.text).toContain("stay queued, this run does not hold the sweep lock");
      const stray = await run({ ...own, waiter: true, files: { [path!.replace(/[^/]+$/, "notes.txt")]: "stray" } });
      expect(stray.spawned.length).toBe(0);
    });
    describe("the removed-check drop keeps the record whenever the live check's decision would have waited", () => {
      const stay = async (o: Parameters<typeof run>[0], why: string) => {
        const r = await run(o);
        expect(r.files.has(PENDING_TS)).toBe(true);
        expect(r.rc).toBe(1);
        expect(r.text).toContain(why);
        expect(queued(r.files)).toEqual([]);
      };
      test("the config dropped tailscale and another run of the host holds the sweep lock, and a launchd label the staleOwners list does not name is on its previous keg: the scan only reports it, nothing is kickstarted, the record is kept", async () => {
        // Fails at src/apply/run-steps.ts (the removed-record term of `lockedPkgs`): the scan, run without the lock, kickstarted the label before any sweep-lock decision, while a run of the old config may own the lock.
        const r = await run({ ...base, lock: false, owners: true, ownersStray: true, lsof: [lsofOld], ps: psOld, files: { [PENDING_TS]: killed, [rec]: text } });
        expect(r.files.has(PENDING_TS)).toBe(true);
        expect(r.rc).toBe(1);
        expect(r.text).toContain("only reported its holders");
        expect(r.brew.some((l) => l.includes("kickstart"))).toBe(false);
      });
      test("the config dropped tailscale and the sweep lock is free: the run takes it before the scan, the scan restarts the owner (a label the staleOwners list does not name is kickstarted), and the record is dropped under it", async () => {
        // Fails at src/apply/run.ts (the take before the scan for a record of a dropped check): the run held no lock, so the scan only reported the holder and the record was kept.
        const r = await run({ ...base, owners: true, ownersStray: true, lsof: [lsofOld], ps: psOld, files: { [PENDING_TS]: killed, [rec]: text } });
        expect(r.files.has(PENDING_TS)).toBe(false);
        expect(r.rc).toBe(0);
        expect(r.brew.some((l) => l.includes("kickstart") && l.includes("org.example.tailscale"))).toBe(true);
        expect(r.locks).toEqual(["take /state.test/tailscale-sweep/lock", "release /state.test/tailscale-sweep/lock"]);
      });
      test("a record of a started upgrade whose installed version this run could not read (brew info fails) is kept and flagged, as the live tailscale check keeps it", async () => {
        // Fails at src/apply/run-release.ts (the `rcReadFailed` term of `unseen`): restartAhead fails with no version, so the record was dropped unflagged while a holder only the scan could find was never retired.
        const started = JSON.stringify({ ...marked, to: undefined, invalidate: undefined, verdict: undefined, upgraded: false, upgradeStarted: true });
        const r = await run({ ...base, infoFails: true, owners: true, lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n"], files: { [PENDING_TS]: started, [rec]: text } });
        expect(r.files.has(PENDING_TS)).toBe(true);
        expect(r.rc).toBe(1);
        expect(r.text).toContain("its installed version could not be read");
        // The same record whose read works and equals from is dropped (upgradeStarted alone holds nothing).
        const fine = await run({ ...base, startUpgraded: false, owners: true, lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n"], files: { [PENDING_TS]: started, [rec]: text } });
        expect(fine.files.has(PENDING_TS)).toBe(false);
      });
      test("a record with a saved failure verdict and no owner restart still takes the early lock and is scanned: the owner on its retained previous keg is queued and the record dropped", async () => {
        // Fails at src/apply/run-steps.ts (`ownerPendingOf` of the early take): the scan only reported the holder, and the drop found no job for it and removed the record with no restart.
        const failed = JSON.stringify({ ...marked, invalidate: undefined });
        const r = await run({ ...base, owners: true, lsof: [lsofOld], ps: psOld, files: { [PENDING_TS]: failed, [rec]: text } });
        expect(r.files.has(PENDING_TS)).toBe(false);
        expect(queued(r.files).length).toBeGreaterThan(0);
      });
      test("the early sweep lock is taken only for a tailscale record whose owners still have to leave its previous keg: not for an ended one", async () => {
        // Fails at src/apply/run-steps.ts (the `ownerPendingOf` term of the early take): the lock was held through the whole run for any dropped check's record, blocking a run that still lists tailscale.
        // Where the take sits among the run's commands: before the scan's lsof for a record with a restart ahead, after it (in the release section) for an ended one.
        const scanAt = (r: { brew: string[] }) => r.brew.findIndex((l) => l.includes("lsof"));
        const ended = await run({ ...base, owners: true, lsof: [lsofOld], ps: psOld, files: { [PENDING_TS]: JSON.stringify({ ...JSON.parse(killed), ended: true }), [rec]: text } });
        expect(ended.takeAt[0]).toBeGreaterThan(scanAt(ended));
        const ahead = await run({ ...base, owners: true, lsof: [lsofOld], ps: psOld, files: { [PENDING_TS]: killed, [rec]: text } });
        expect(ahead.takeAt[0]).toBeLessThan(scanAt(ahead));
      });
      test("a record with a saved verdict whose early take was contended: the scan only reported its holder, so the record is kept and flagged though the later take is free; and the same when the scan failed", async () => {
        // Fails at src/apply/run-release.ts (`ownerPendingOf` as the gate of `unseen`, not the verdict-excluding predicate): with a verdict the scan checks were skipped and the record was dropped with the holder still on the old keg.
        const failed = JSON.stringify({ ...marked, invalidate: undefined });
        await stay({ ...base, lockSeq: [false, true], owners: true, lsof: [lsofOld], ps: psOld, files: { [PENDING_TS]: failed, [rec]: text } }, "only reported its holders");
        await stay({ ...base, owners: true, lsof: ["not lsof output\n"], ps: psOld, files: { [PENDING_TS]: failed, [rec]: text } }, "the stale-keg scan did not run");
      });
      test("a record with nothing to protect (ended, or with no from) is dropped as before, though staleOwners is configured", async () => {
        // Fails at src/apply/run-release.ts (the `restartAhead` gate of `unseen`): such a record has no keg for the scan to have looked at, and each needed a hand removal.
        for (const part of [{ ended: true }, { from: undefined }]) {
          const r = await run({ ...base, owners: true, files: { [PENDING_TS]: JSON.stringify({ ...marked, to: "1.80.2", invalidate: undefined, verdict: undefined, ...part }), [rec]: text } });
          expect(r.files.has(PENDING_TS), JSON.stringify(part)).toBe(false);
        }
      });
    });
    test("a process on its previous keg that no owner could be found for keeps the record", async () => {
      // Fails at src/apply/run-release.ts (the `rcUnresolved` term of `unseen`): the record was dropped with the process still on the previous keg and no job to restart it.
      const stray = lsofOld.replace("tailscaled 77", "tailscaled 78");
      const r = await run({ ...own, owners: true, lsof: [stray], ps: { "78": { comm: "tailscaled", command: "/brew/Cellar/tailscale/1.78.0/bin/tailscaled", ppid: "1" } }, files: { [PENDING_TS]: killed, [rec]: text } });
      expect(r.files.has(PENDING_TS)).toBe(true);
      expect(r.text).toContain("has no owner the stale-keg scan could find");
    });
    test("an owner the record itself names (an earlier run's scan: a supervisor that maps no keg) is queued with the held jobs, though this run's scan found no holder", async () => {
      // Fails at src/apply/run-release.ts (the `requiredJobs` term of the removed branch): only this run's scan was held, so the recorded owner was never queued and the record was dropped.
      const named = { label: "org.example.tailscale", target: "gui/501/org.example.tailscale", pid: "77", keg: "/brew/Cellar/tailscale/1.78.0" };
      const r = await run({ ...own, owners: true, lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n"], files: { [PENDING_TS]: JSON.stringify({ ...JSON.parse(killed), owners: [named] }), [rec]: text } });
      expect(r.files.has(PENDING_TS)).toBe(false);
      expect(queued(r.files).length).toBeGreaterThan(0);
    });
    test("a removal that fails after the owners were queued keeps the record (the next run writes the same entries again), and the queue entry is left", async () => {
      // Pins the order: the queue is written before the pending file is removed. A waiter that takes the entry at once restarts the owner onto the installed keg, which is what this run would do after the removal.
      const r = await run({ ...own, owners: true, lsof: [lsofOld], ps: psOld, failRemove: [PENDING_TS], files: { [PENDING_TS]: killed, [rec]: text } });
      expect(r.files.has(PENDING_TS)).toBe(true);
      expect(queued(r.files).length).toBeGreaterThan(0);
    });
    test("a record rewritten from a legacy string marker to the equivalent list while the lock was being taken is kept: the file text is compared, not its normalized form", async () => {
      // Fails at src/apply/release-checks.ts (pendingText reading the loaded file text): the compare used the normalized record, and the two shapes of one marker looked equal.
      const legacy = JSON.stringify({ ...marked, invalidate: "1.81.0" });
      const r = await run({ ...base, onTake: (files) => files.set(PENDING_TS, JSON.stringify({ ...marked, invalidate: ["1.81.0"] })), files: { [PENDING_TS]: legacy, [rec]: text } });
      expect(r.files.has(PENDING_TS)).toBe(true);
      expect(r.text).toContain("its record changed since this run read it");
    });
    test("a record with no sweep record to remove also takes the lock before it is removed, and waits quietly when another run holds it", async () => {
      // Fails at src/apply/run-release.ts (the take for a record with no marker): a snapshot read without a marker was removed with no lock, though a run of the old config could have saved one.
      const unmarked = { ...marked, invalidate: undefined };
      const held = await run({ ...base, lock: false, files: { [PENDING_TS]: JSON.stringify(unmarked), [rec]: text } });
      expect(held.files.has(PENDING_TS)).toBe(true);
      expect(held.rc).toBe(0);
      expect(held.text).not.toContain("release-check:tailscale");
      const free = await run({ ...base, files: { [PENDING_TS]: JSON.stringify(unmarked), [rec]: text } });
      expect(free.files.has(PENDING_TS)).toBe(false);
      expect(free.locks).toEqual(["take /state.test/tailscale-sweep/lock", "release /state.test/tailscale-sweep/lock"]);
    });
    test("the pending file is removed before the lock is released", async () => {
      // Fails at src/apply/run-release.ts (the removal inside the lock): the pending file was removed after the release, a window for a run of the old config to write its own.
      let seenAtRelease: boolean | undefined;
      const r = await run({ ...base, onRelease: (files) => { seenAtRelease = files.has(PENDING_TS); }, files: { [PENDING_TS]: JSON.stringify(marked), [rec]: text } });
      expect(seenAtRelease).toBe(false);
      expect(r.files.has(PENDING_TS)).toBe(false);
    });
  });
  test("the sweep lock is taken before anything else reads this host's tailscale state, and its real error is reported", async () => {
    const r = await run({ host: "host-a", dry: false, lock: "throws" });
    expect(r.text).toContain("holding tailscale (tailscale sweep: the sweep lock could not be taken (EROFS: read-only file system))");
    expect(r.locks[0]).toBe("take /state.test/tailscale-sweep/lock");
    expect(r.brew.some((l) => l.startsWith("brew upgrade"))).toBe(false);
    const ok = await run({ host: "host-a", dry: false });
    expect(ok.locks).toEqual(["take /state.test/tailscale-sweep/lock", "release /state.test/tailscale-sweep/lock"]);
  });
  test("brew changed the keg and exited nonzero: the installed version is compared to the decided one anyway, and another release is rolled back and held, never recorded", async () => {
    const r = await run({ host: "host-a", dry: false, installed: "1.81.0", upgradeRc: 1 });
    expect([...r.files.keys()].filter((k) => k.includes("tailscale-sweep"))).toEqual([]);
    expect([...r.files.keys()].some((k) => k.includes("release-checks/holds/tailscale"))).toBe(true);
    expect(r.brew).toContain("brew link tailscale");
  });
  test("a run that lost the sweep lock never cleans tailscale: no install cleanup, no explicit cleanup of it; an unreadable pending record protects it too", async () => {
    const lost = await run({ host: "host-a", dry: false, lock: false, formulas: "tailscale good-a" });
    expect(lost.optsOf("brew upgrade").length).toBeGreaterThan(0);
    expect(lost.optsOf("brew upgrade").every((o) => o?.env?.HOMEBREW_NO_INSTALL_CLEANUP === "1")).toBe(true);
    expect(lost.brew).not.toContain("brew cleanup");
    expect(lost.brew.filter((l) => l.startsWith("brew cleanup")).every((l) => !l.split(" ").includes("tailscale"))).toBe(true);
    const bad = await run({ host: "host-h", dry: false, formulas: "good-a", files: { "/state.test/release-checks/pending/tailscale.json": "{" } });
    expect(bad.optsOf("brew upgrade").some((o) => o?.env?.HOMEBREW_NO_INSTALL_CLEANUP === "1")).toBe(true);
  });
  test("a stopped daemon whose nested block says running is not running: the three-label check reads the job's own state line only (OUP-668)", async () => {
    // Fails on: run-brew.ts daemonNotReady testing the whole print (`/state = running/`): the stopped job read as running and tailscale was upgraded.
    const r = await run({ host: "host-a", dry: false, printNested: true });
    expect(r.text).toContain("holding tailscale (tailscale sweep: system/sh.brew.tailscale is not running");
    expect(r.brew.some((l) => l.startsWith("brew upgrade"))).toBe(false);
  });
  test("before anything is installed the daemon must be there, running, and on the version in use: otherwise tailscale is held with no record and no effect on the fleet", async () => {
    for (const [daemon, why] of [["none", "no tailscale daemon plist found (sh.brew.tailscale, homebrew.mxcl.tailscale, com.tailscale.tailscaled)"], ["stopped", "system/sh.brew.tailscale is not running"], ["old", "the daemon runs 1.70.0-tabc, not the 1.78.0 in use"]] as const) {
      const r = await run({ host: "host-a", dry: false, daemon });
      expect(r.text).toContain(`holding tailscale (tailscale sweep: ${why}`);
      expect(r.text).toContain("nothing is installed)");
      expect(r.brew.some((l) => l.startsWith("brew upgrade"))).toBe(false);
      expect([...r.files.keys()].filter((k) => k.includes("tailscale-sweep") || k.includes("release-checks/pending"))).toEqual([]);
    }
    // The vendor system daemon counts too; a dry run reports the turn only.
    const vendor = await run({ host: "host-a", dry: false, daemon: "none", files: { "/Library/LaunchDaemons/com.tailscale.tailscaled.plist": "" } });
    expect(vendor.brew).toContain("launchctl print system/com.tailscale.tailscaled");
    const dry = await run({ host: "host-a", daemon: "none" });
    expect(dry.text).not.toContain("nothing is installed");
  });
  test("a busy check that says busy, or cannot run, holds tailscale at this host's turn: nothing installed, no record, and the next run asks again", async () => {
    for (const [busy, why] of [[1, "the busy check exited 1: 1 job running"], ["throw", "the busy check could not run: spawn ENOENT"]] as const) {
      const r = await run({ host: "host-a", dry: false, busy });
      expect(r.calls).toEqual(["/x/busy --local"]);
      expect(r.text).toContain(`holding tailscale (tailscale sweep: host-a busy (${why}), held; retry next run)`);
      expect(r.summary.join("\n")).toContain("tailscale: host-a busy, held; retry next run");
      expect(r.brew.some((l) => l.startsWith("brew upgrade"))).toBe(false);
      expect([...r.files.keys()].filter((k) => k.includes("tailscale-sweep/") && !k.endsWith("/lock") || k.includes("release-checks/pending"))).toEqual([]);
      expect(r.text).not.toContain("release check tailscale:");
    }
  });
  /** The daemon after the restart step: pid 100 on the new keg, idle (so the pre-check scan finds nothing left on the previous one). */
  const daemonOnNew = {
    daemonAfterPid: "100", lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ntailscaled 100 root txt REG 1,4 1 2 /brew/Cellar/tailscale/1.80.2/bin/tailscaled\n"],
    ps: { "100": { comm: "tailscaled", command: "/brew/Cellar/tailscale/1.80.2/bin/tailscaled", ppid: "1" } },
  };
  test("a busy check that exits 0 lets the turn go on; it is not run when the turn is not this host's", async () => {
    const go = await run({ host: "host-a", dry: false, busy: 0, ...daemonOnNew });
    // Asked first right before the install (then before each restart of the daemon).
    expect(go.calls[0]).toBe("/x/busy --local");
    expect(go.brew).toContain("brew upgrade tailscale");
    expect(go.text).not.toContain("busy");
    expect(go.text).not.toContain("the check waits for a later run");
    const wait = await run({ host: "host-b", dry: false, busy: 1 });
    expect(wait.calls).toEqual([]);
    expect(wait.text).toContain("holding tailscale (tailscale sweep: waiting for host-a: tailscaleSweepRead not set)");
  });
  describe("a dry run asks the busy check and says what a live run would do with the answer (OUP-706)", () => {
    // Fails on: run-brew.ts sweepGate (the dry-run busy ask removed): the dry run listed tailscale as an upgrade that a live run holds.
    test("busy: held, with the check's own words, and not listed as an upgrade", async () => {
      const dry = await run({ host: "host-a", busy: 1 });
      expect(dry.calls).toEqual(["/x/busy --local"]);
      expect(dry.text).toContain("dry-run: a live run would hold tailscale (tailscale sweep: host-a busy (the busy check exited 1: 1 job running), held; retry next run)");
      expect(dry.text).not.toContain("dry-run: would upgrade tailscale");
      expect(dry.brew.some((l) => l.startsWith("brew upgrade"))).toBe(false);
    });
    test("a check that fails, cannot run or times out is a hold, said as the live run says it", async () => {
      const failed = await run({ host: "host-a", busy: 2 });
      expect(failed.text).toContain("a live run would hold tailscale (tailscale sweep: host-a busy (the busy check exited 2: 1 job running)");
      const threw = await run({ host: "host-a", busy: "throw" });
      expect(threw.text).toContain("a live run would hold tailscale (tailscale sweep: host-a busy (the busy check could not run: spawn ENOENT)");
      const timed = await run({ host: "host-a", busy: "timeout" });
      expect(timed.text).toContain("a live run would hold tailscale (tailscale sweep: host-a busy (the busy check timed out)");
      // The live run on the same check holds it with the same reason.
      const live = await run({ host: "host-a", dry: false, busy: "timeout" });
      expect(live.text).toContain("holding tailscale (tailscale sweep: host-a busy (the busy check timed out), held; retry next run)");
    });
    test("idle: the answer is named and tailscale stays an upgrade; the check is not asked when it is not this host's turn", async () => {
      const idle = await run({ host: "host-a", busy: 0 });
      expect(idle.calls).toEqual(["/x/busy --local"]);
      expect(idle.text).toContain("dry-run: the busy check says host-a is idle; a live run asks it again right before the install");
      expect(idle.text).toContain("dry-run: would upgrade tailscale");
      const other = await run({ host: "host-b", busy: 1 });
      expect(other.calls).toEqual([]);
    });
    test("a version held by a release check shows that hold, and the busy check is not asked (OUP-706)", async () => {
      // Fails on: the dry-run ask placed in sweepGate, before the release-check holds (run-brew.ts): a busy host named "busy" for a version a live run holds as HELD by release check, and the hold went missing from the summary.
      const hold = JSON.stringify({ formula: "tailscale", version: "1.80.2", from: "1.78.0", at: "2026-10-25 04:00" });
      const dry = await run({ host: "host-a", busy: 1, files: { "/state.test/release-checks/holds/tailscale.json": hold } });
      expect(dry.calls).toEqual([]);
      expect(dry.text).toContain("holding tailscale 1.80.2 (HELD by release check");
      expect(dry.text).not.toContain("busy");
      expect(dry.summary.join("\n")).toContain("HELD by release check: tailscale 1.80.2");
    });
    test("no busy check set: the dry run asks nothing and says nothing about one", async () => {
      const none = await run({ host: "host-a" });
      expect(none.calls).toEqual([]);
      expect(none.text).not.toContain("busy");
      expect(none.text).toContain("dry-run: would upgrade tailscale");
    });
  });
  test("a host that turns busy after the turn was decided (a job started while earlier formulae upgraded) holds tailscale right before its install: nothing upgraded, nothing written", async () => {
    // Failed on the first version of the busy check (asked during candidate filtering, before the queue): the 0 it read before good-a upgraded let tailscale upgrade.
    const r = await run({ host: "host-a", dry: false, formulas: "good-a tailscale", busyAfter: "brew upgrade good-a" });
    expect(r.brew).toContain("brew upgrade good-a");
    expect(r.brew.some((l) => l.startsWith("brew upgrade tailscale"))).toBe(false);
    expect(r.text).toContain("holding tailscale (tailscale sweep: host-a busy (the busy check exited 1: 1 job running), held; retry next run)");
    expect(r.summary.join("\n")).toContain("tailscale: host-a busy, held; retry next run");
    expect([...r.files.keys()].filter((k) => (k.includes("tailscale-sweep/") && !k.endsWith("/lock")) || k.includes("release-checks/pending"))).toEqual([]);
  });
  test("a host busy only after the install keeps its daemon: upgraded and relinked, not restarted", async () => {
    const late = await run({ host: "host-a", dry: false, busy: [0, 1, 1, 1, 1, 1] });
    expect(late.brew).toContain("brew upgrade tailscale");
    expect(late.brew.some((l) => l.includes("kickstart"))).toBe(false);
  });
  test("a daemon the restart step restarted onto the new keg this run (host not busy then) is not restarted again by its release check's owner restart: no second ask, no second kickstart, the check does not wait on a host busy since", async () => {
    // Fails at src/apply/run-release.ts (restartOwner's phase "new" jobs): the owner restart restarted the daemon the restart step had just moved onto the new keg, asking the gate again, so a host busy since kept the check waiting (and a host still free got a second kickstart).
    const after = daemonOnNew;
    const late = await run({ host: "host-a", dry: false, busy: [0, 0, 1, 1, 1, 1], ...after });
    expect(late.calls.filter((c) => c.startsWith("/x/busy"))).toEqual(["/x/busy --local", "/x/busy --local"]);
    expect(late.brew.filter((l) => l.includes("kickstart"))).toEqual(["sudo -n launchctl kickstart -k system/sh.brew.tailscale"]);
    expect(late.text).not.toContain("check waits for its owner");
    expect(late.text).toContain("release check tailscale 1.80.2: attempt 1/2 PASS");
    const free = await run({ host: "host-a", dry: false, busy: [0, 0, 0, 0, 0, 0], ...after });
    expect(free.brew.filter((l) => l.includes("kickstart"))).toEqual(["sudo -n launchctl kickstart -k system/sh.brew.tailscale"]);
  });
  test("a daemon the restart step restarted that is not running after its kickstart (rc 0) fails its release check's owner step: the skipped restart still gets the owner's health check", async () => {
    // Fails at src/apply/run-release.ts (the restartedTargets skip): the skipped job had no health check at all, so a daemon dead after the kickstart passed the owner step and only a local verify could notice.
    const r = await run({ host: "host-a", dry: false, busy: [0, 0, 0, 0, 0, 0], ...daemonOnNew, daemonAfterDead: true });
    expect(r.brew.filter((l) => l.includes("kickstart"))).toEqual(["sudo -n launchctl kickstart -k system/sh.brew.tailscale"]);
    expect(r.text).toContain("release check owner: FAILED: sh.brew.tailscale not healthy after restart (state not running, pid none)");
    expect(r.text).not.toContain("attempt 1/2 PASS");
    // The verdict is a failed check that starts the rollback (the uninstall of the new keg), not a pass.
    expect(r.text).toContain("release check: tailscale 1.80.2 FAIL");
    expect(r.text).toContain("release check tailscale: uninstall tailscale — ok");
    // A daemon that is up after the kickstart passes it, with no second restart.
    const up = await run({ host: "host-a", dry: false, busy: [0, 0, 0, 0, 0, 0], ...daemonOnNew });
    expect(up.brew.filter((l) => l.includes("kickstart"))).toEqual(["sudo -n launchctl kickstart -k system/sh.brew.tailscale"]);
    expect(up.text).toContain("release check tailscale 1.80.2: attempt 1/2 PASS");
  });
  test("the owner restart asks the busy gate onto the new version, and never for the rollback (phase restored)", () => {
    // Fails if the restored phase loses its ungated decision (run-release.ts ownerGate): the rollback's owner restart would wait on a busy host, left on a failed keg.
    expect(ownerGate({ tailscaleBusyCheck: ["/x/busy", "--local"] }, "new")).toEqual({ busyGate: ["/x/busy", "--local"] });
    expect(ownerGate({ tailscaleBusyCheck: ["/x/busy", "--local"] }, "restored")).toEqual({});
    expect(ownerGate({}, "new")).toEqual({});
  });
  test("a detached tailscale restart carries the busy check into its deferred script, asked after the delay (a host that turns busy after the run's ask is not restarted)", async () => {
    // Fails at src/apply/run.ts (the relink-and-restart call of restartUpgraded): the deferred script got no busy check and restarted the daemon after its delay whatever the host was doing by then.
    const r = await run({ host: "host-a", dry: false, busy: 0, detached: true, files: { "/x/helper": "" } });
    const script = r.spawned.find((a) => a[0] === "/bin/sh" && a.includes("tailscale"));
    expect(script).toBeDefined();
    expect(script!.slice(3)).toEqual(["/x/helper", "tailscale", "/x/busy", "--local"]);
  });
  test("the stale-keg step does not restart the daemon left on the old keg while the host is busy: it is held busy, left to the release check", async () => {
    // Fails at src/apply/kegs.ts (restart in the stale-keg check): the old tailscaled, a retired-keg holder, was kickstarted though the host was busy.
    const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ntailscaled 77 root txt REG 1,4 1 2 /brew/Cellar/tailscale/1.78.0/bin/tailscaled\n";
    const ps = { "77": { comm: "tailscaled", command: "/brew/Cellar/tailscale/1.78.0/bin/tailscaled", ppid: "1" } };
    const services = "system = {\n\tservices = {\n\t\t      77      - \tsh.brew.tailscale\n\t}\n}\n";
    const r = await run({ host: "host-a", dry: false, busy: [0, 1, 1, 1, 1], lsof: [lsof], ps, systemServices: services });
    expect(r.brew).toContain("brew upgrade tailscale");
    expect(r.brew.filter((l) => l.includes("kickstart"))).toEqual([]);
    expect(r.text).toContain("tailscale: host busy");
  });
  test("a tailscaled holder that also maps a removed dependency keg (sorted before tailscale) is not restarted while busy: the gate is keyed by the daemon's label", async () => {
    // Fails at src/apply/kegs.ts (restart in the stale-keg check keyed by the mapped package): the holder met first under the dependency's name was kickstarted with no ask.
    const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ntailscaled 77 root txt REG 1,4 1 2 /brew/Cellar/aaa-dep/1.0/lib/libdep.dylib\ntailscaled 77 root txt REG 1,4 1 2 /brew/Cellar/tailscale/1.78.0/bin/tailscaled\n";
    const ps = { "77": { comm: "tailscaled", command: "/brew/Cellar/tailscale/1.78.0/bin/tailscaled", ppid: "1" } };
    const services = "system = {\n\tservices = {\n\t\t      77      - \tsh.brew.tailscale\n\t}\n}\n";
    const r = await run({ host: "host-a", dry: false, busy: [0, 1, 1, 1, 1, 1], lsof: [lsof], ps, systemServices: services });
    expect(r.brew).toContain("brew upgrade tailscale");
    expect(r.brew.filter((l) => l.includes("kickstart"))).toEqual([]);
  });
  test("a custom label running tailscaled that also maps an earlier-sorting stale dependency is asked: ownership comes from everything the pid maps", async () => {
    // Fails at src/apply/kegs.ts (the gate given the dependency keg and the custom label): org.example.tsd was kickstarted on a busy host.
    const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ntailscaled 77 root txt REG 1,4 1 2 /brew/Cellar/tailscale/1.78.0/bin/tailscaled\ntailscaled 77 root txt REG 1,4 1 2 /brew/Cellar/aaa-dep/1.0/lib/libdep.dylib\n";
    const ps = { "77": { comm: "tailscaled", command: "/brew/Cellar/tailscale/1.78.0/bin/tailscaled", ppid: "1" } };
    const services = "system = {\n\tservices = {\n\t\t      77      - \torg.example.tsd\n\t}\n}\n";
    const r = await run({ host: "host-a", dry: false, formulas: "good-a", busy: 1, lsof: [lsof], ps, systemServices: services });
    expect(r.brew.filter((l) => l.includes("kickstart"))).toEqual([]);
    expect(r.text).toContain("host busy");
  });
  test("a resumed owner restart onto the new version asks the busy gate (the release check passes its phase): busy is not restarted; with the host not busy it is", async () => {
    // Fails at src/apply/run-release.ts (ownerJobs called with phase "restored" for the new version, or without the gate): the owner was restarted on a busy host.
    const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ntailscaled 77 root txt REG 1,4 1 2 /brew/Cellar/tailscale/1.78.0/bin/tailscaled\n";
    const ps = { "77": { comm: "tailscaled", command: "/brew/Cellar/tailscale/1.78.0/bin/tailscaled", ppid: "1" } };
    const o = { host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, owners: true, probeIdle: true, lsof: [lsof], ps };
    const free = await run({ ...o, busy: 0, files: { [PENDING_TS]: JSON.stringify(seeded) } });
    expect(free.brew).toContain("launchctl kickstart -k gui/501/org.example.tailscale");
    const held = await run({ ...o, busy: 1, files: { [PENDING_TS]: JSON.stringify(seeded) } });
    expect(held.brew.filter((l) => l.includes("kickstart"))).toEqual([]);
    expect(held.text).toContain("host busy");
  });
  test("the rollback's restart options are ungated whatever the run's options say", () => {
    // Fails if run-release.ts drops ungated: true from the restored phase's restartUpgraded options.
    expect(rollbackRestartOpts({ busyGate: ["/x/busy"] }, [])).toEqual({ busyGate: ["/x/busy"], into: [], ungated: true, restartedTargets: undefined });
    // The rollback's restarts are not this run's restarts onto the new keg: none of them is recorded for the owner restart to skip.
    // Fails at src/apply/run-release.ts rollbackRestartOpts (restartedTargets kept): a target the rollback restarted read as restarted onto the new version.
    expect(rollbackRestartOpts({ restartedTargets: new Set<string>(["system/x"]) }, []).restartedTargets).toBeUndefined();
  });
  test("a busy hold is waiting, not stuck: never counted toward stuckAfter", async () => {
    // Fails at src/apply/run.ts (the brew lane's stuck tracking): the busy plan hold was tracked like a failing upgrade and could be reported STUCK.
    const r = await run({ host: "host-a", dry: false, busy: 1 });
    expect(r.text).toContain("waiting, not stuck (this host is busy): tailscale=");
    expect(r.files.get("/state.test/pending-state.tsv") ?? "").not.toContain("tailscale");
  });
  const seeded = { formula: "tailscale", full: "tailscale", rack: "/brew/Cellar/tailscale", from: "1.78.0", to: "1.80.2", beforeRan: false, at: "x", upgradeStarted: true, upgraded: true, gated: "1.80.2", trusted: false };
  const PENDING_TS = "/state.test/release-checks/pending/tailscale.json";
  test("recovery with no daemon to restart could not run: no check, no record, the previous keg stays; a tap-qualified risky entry finds the plist", async () => {
    const none = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, daemon: "none", files: { [PENDING_TS]: JSON.stringify(seeded) } });
    expect(none.text).toContain("no tailscale daemon found to restart (no sh.brew.tailscale, homebrew.mxcl.tailscale or com.tailscale.tailscaled plist)");
    expect([...none.files.keys()].filter((k) => k.includes("tailscale-sweep"))).toEqual([]);
    expect(none.files.has(PENDING_TS)).toBe(true);
    const qualified = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, risky: ["homebrew/core/tailscale"], files: { [PENDING_TS]: JSON.stringify(seeded) } });
    expect(qualified.text).not.toContain("no tailscale daemon found to restart");
    expect(qualified.brew).toContain("sudo -n launchctl kickstart -k system/sh.brew.tailscale");
  });
  test("a run that lost the lock does not touch a pending tailscale check: no recovery, no write, nothing from the stale-keg step", async () => {
    const text = JSON.stringify(seeded);
    const r = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, lock: false, files: { [PENDING_TS]: text } });
    expect(r.files.get(PENDING_TS)).toBe(text);
    expect(r.text).not.toContain("release check tailscale");
    expect(r.brew.some((l) => l.startsWith("launchctl") || l.startsWith("brew uninstall") || l === "brew link tailscale")).toBe(false);
    expect(r.optsOf("brew upgrade").every((o) => o?.env?.HOMEBREW_NO_INSTALL_CLEANUP === "1")).toBe(true);
  });
  test("a saved PASS is recovered only for the authorized version that is installed now: no authorized version (legacy) is rolled back, a host changed since the PASS publishes nothing", async () => {
    const swept = (r: { files: Map<string, string> }) => [...r.files.keys()].filter((k) => k.includes("tailscale-sweep"));
    // Legacy: a PASS and no `gated`: nothing authorized it, so it is a confirmed fail (rollback, hold), never a verified record.
    const { gated: _g, ...legacy } = seeded;
    const old = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, files: { [PENDING_TS]: JSON.stringify({ ...legacy, verdict: "pass" }) } });
    expect(old.text).toContain("with no authorized version on the record");
    expect(old.brew).toContain("brew link tailscale");
    expect(swept(old).some((k) => (old.files.get(k) ?? "").includes("verified"))).toBe(false);
    // A PASS for 1.80.2 while 1.78.0 is installed (rolled back by hand): dropped, nothing published, nothing pruned.
    const back = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, installed: "1.78.0", files: { [PENDING_TS]: JSON.stringify({ ...seeded, verdict: "pass" }) } });
    expect(back.text).toContain("the saved PASS was for 1.80.2, the installed version is 1.78.0");
    expect(swept(back).some((k) => (back.files.get(k) ?? "").includes("verified"))).toBe(false);
    expect(back.brew).not.toContain("brew link tailscale");
  });
  test("a run that lost the lock reports a tailscaled still on a deleted keg and never restarts it: the lock holder's rollback or restart is not raced", async () => {
    const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nlaunchd 1 root txt REG 1,4 1 2 /sbin/launchd\ntailscaled 77 root txt REG 1,4 1 2 /brew/Cellar/tailscale/1.77.0/bin/tailscaled\n";
    const ps = { "77": { comm: "tailscaled", command: "/brew/Cellar/tailscale/1.77.0/bin/tailscaled", ppid: "1" } };
    const r = await run({ host: "host-a", dry: false, formulas: "good-a", lock: false, lsof: [lsof], ps, files: { [PENDING_TS]: JSON.stringify(seeded) } });
    expect(r.text).toContain("tailscale: its release check belongs to another run of this host (the sweep lock) — pid 77 is reported, never restarted here");
    expect(r.brew.some((l) => l.includes("kickstart") || l.startsWith("launchctl bootout"))).toBe(false);
  });
  test("a saved PASS whose sweep record is missing is published again; when that write fails the pending record is kept for the next run", async () => {
    const rec = recordPath("/state.test", "1.80.2");
    const ok1 = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, files: { [PENDING_TS]: JSON.stringify({ ...seeded, verdict: "pass" }) } });
    expect(ok1.files.get(rec)).toContain("verified");
    expect(ok1.files.has(PENDING_TS)).toBe(false);
    const bad = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, failWrite: [rec], files: { [PENDING_TS]: JSON.stringify({ ...seeded, verdict: "pass" }) } });
    expect(bad.text).toContain("could not be written");
    expect(bad.files.has(rec)).toBe(false);
    expect(bad.files.has(PENDING_TS)).toBe(true);
    // The SECOND run (the disk is fine again): the record is not ended, so the verdict is published and only then is the check over; no prune ran on the first.
    expect(JSON.parse(bad.files.get(PENDING_TS)!).ended).toBeUndefined();
    const again = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, files: Object.fromEntries(bad.files) });
    expect(again.files.get(rec)).toContain("verified");
    expect(again.files.has(PENDING_TS)).toBe(false);
  });
  test("a verified record already published for a version whose PASS is dropped (no longer installed) or converted (not authorized) is removed", async () => {
    const rec = recordPath("/state.test", "1.80.2");
    const verified = '{"host":"host-a","version":"1.80.2","status":"verified","at":"x"}\n';
    const back = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, installed: "1.78.0", files: { [PENDING_TS]: JSON.stringify({ ...seeded, verdict: "pass" }), [rec]: verified } });
    expect(back.files.has(rec)).toBe(false);
    const { gated: _g, ...legacy } = seeded;
    const old = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, files: { [PENDING_TS]: JSON.stringify({ ...legacy, verdict: "pass" }), [rec]: verified } });
    expect(old.files.has(rec)).toBe(false);
  });
  test("every plist the owner restart will require must be running before the install: a second, stale one holds the host, and a status that exits nonzero is no version", async () => {
    const both = { "/Library/LaunchDaemons/com.tailscale.tailscaled.plist": "" };
    const stale = await run({ host: "host-a", dry: false, files: both, stoppedLabel: "com.tailscale.tailscaled" });
    expect(stale.text).toContain("holding tailscale (tailscale sweep: system/com.tailscale.tailscaled is not running");
    expect(stale.brew.some((l) => l.startsWith("brew upgrade"))).toBe(false);
    const rc = await run({ host: "host-a", dry: false, statusRc: 1 });
    expect(rc.text).toContain("tailscale status exited 1, the daemon's version could not be read");
    expect(rc.brew.some((l) => l.startsWith("brew upgrade"))).toBe(false);
    // The hold is in the result, with the way out.
    expect(stale.text).toContain("tailscale held at this host's turn");
  });
  test("one label with a system plist and a user plist is one target, the system one, in the pre-check as in the restart", async () => {
    const r = await run({ host: "host-a", dry: false, files: { "/home.test/Library/LaunchAgents/sh.brew.tailscale.plist": "" }, ...daemonOnNew });
    // The restart step restarts the system target, and the owner restart names the same one (so it is seen as restarted this run, not asked about again).
    expect(r.brew).toContain("sudo -n launchctl kickstart -k system/sh.brew.tailscale");
    expect(r.text).toContain("release check owner: sh.brew.tailscale restarted this run after the upgrade");
    expect(r.brew.some((l) => l.includes(" gui/"))).toBe(false);
    expect(r.brew).toContain("brew upgrade tailscale");
  });
  test("a saved FAIL is rolled back and held even when its sweep record can never be written; the pending record stays until the failed record lands, then it goes", async () => {
    const rec = recordPath("/state.test", "1.80.2");
    const bad = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, failWrite: [rec], files: { [PENDING_TS]: JSON.stringify({ ...seeded, verdict: "fail", after: "skip", tail: ["x"] }) } });
    expect(bad.brew).toContain("brew link tailscale");
    expect([...bad.files.keys()].some((k) => k.includes("release-checks/holds/tailscale"))).toBe(true);
    expect(bad.files.has(rec)).toBe(false);
    expect(bad.files.has(PENDING_TS)).toBe(true);
    // The disk is fine again: the next run publishes the failed record, though the check is over, and only then drops the pending record.
    const again = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, files: Object.fromEntries(bad.files) });
    expect(again.files.get(rec)).toContain("failed");
    expect(again.files.has(PENDING_TS)).toBe(false);
  });
  test("a verified record of a version whose PASS is dropped, or that was never authorized, is removed before anything else; a removal that fails keeps the PASS or the marker for the next run", async () => {
    const rec = recordPath("/state.test", "1.80.2");
    const verified = '{"host":"host-a","version":"1.80.2","status":"verified","at":"x"}\n';
    const dropped = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, installed: "1.78.0", failRemove: [rec], files: { [PENDING_TS]: JSON.stringify({ ...seeded, verdict: "pass" }), [rec]: verified } });
    // The removal fails: the decision is not held back (the keg in use goes on), the marker keeps asking, and the run says so.
    expect(JSON.parse(dropped.files.get(PENDING_TS)!).invalidate).toEqual(["1.80.2"]);
    expect(dropped.files.has(rec)).toBe(true);
    expect(dropped.text).toContain("still to be removed");
    const { gated: _g, ...legacy } = seeded;
    const stuck = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, failRemove: [rec], files: { [PENDING_TS]: JSON.stringify({ ...legacy, verdict: "pass" }), [rec]: verified } });
    expect(JSON.parse(stuck.files.get(PENDING_TS)!).invalidate).toEqual(["1.80.2"]);
    expect(stuck.files.has(rec)).toBe(true);
    const next = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, files: Object.fromEntries(stuck.files) });
    expect(next.files.has(rec)).toBe(false);
    expect(next.files.get(PENDING_TS)).toBeUndefined();
  });
  test("a sweep record that cannot even be read (a directory at its path) never holds the rollback back: the saved FAIL is rolled back and held, the record kept, the run flagged", async () => {
    const rec = recordPath("/state.test", "1.80.2");
    // Neither readable nor replaceable (a directory at the path): reported, the record kept.
    const r = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, failRead: [rec], failWrite: [rec], files: { [PENDING_TS]: JSON.stringify({ ...seeded, verdict: "fail", after: "skip", tail: ["x"] }) } });
    expect(r.brew).toContain("brew link tailscale");
    expect([...r.files.keys()].some((k) => k.includes("release-checks/holds/tailscale"))).toBe(true);
    expect(r.files.has(PENDING_TS)).toBe(true);
    expect(r.text).toContain("could not be read (EISDIR");
    expect(r.text).toContain("sweep record /state.test/tailscale-sweep/1.80.2.json unreadable");
    // A saved PASS: nothing is decided or pruned while it cannot be checked against its record, and the check stays pending.
    const pass = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, failRead: [rec], failWrite: [rec], files: { [PENDING_TS]: JSON.stringify({ ...seeded, verdict: "pass" }) } });
    expect(pass.files.has(PENDING_TS)).toBe(true);
    expect(pass.text).toContain("could not be read (EISDIR");
    // Unreadable but replaceable (no read permission in a writable directory): the verdict is written over it and the record is healed.
    const healed = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, failRead: [rec], files: { [PENDING_TS]: JSON.stringify({ ...seeded, verdict: "fail", after: "skip", tail: ["x"] }) } });
    expect(healed.files.get(rec)).toContain("failed");
    expect(healed.text).toContain("replaced with the failed verdict");
  });
  test("a dropped PASS whose record cannot be removed does not stop the decision: another release installed is rolled back and held, and the marker keeps asking, flagged each run", async () => {
    const rec = recordPath("/state.test", "1.80.2");
    const verified = '{"host":"host-a","version":"1.80.2","status":"verified","at":"x"}\n';
    const r = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, installed: "1.81.0", failRemove: [rec], files: { [PENDING_TS]: JSON.stringify({ ...seeded, verdict: "pass" }), [rec]: verified } });
    expect(r.brew).toContain("brew link tailscale");
    expect([...r.files.keys()].some((k) => k.includes("release-checks/holds/tailscale"))).toBe(true);
    expect(JSON.parse(r.files.get(PENDING_TS)!).invalidate).toEqual(["1.80.2"]);
    // The next run: the removal still fails, and the run says so (the host is held for that reason, not silently).
    const next = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, installed: "1.81.0", failRemove: [rec], files: Object.fromEntries(r.files) });
    expect(next.text).toContain("sweep record /state.test/tailscale-sweep/1.80.2.json");
    expect(next.text).toContain("still to be removed");
    expect(next.files.has(PENDING_TS)).toBe(true);
  });
  test("an older sweep record that cannot be removed at the start of an attempt (a directory at its path) holds the upgrade, flagged, nothing installed; the record stays marked, so a later different candidate is held too until the file is gone", async () => {
    const rec = recordPath("/state.test", "1.80.2");
    const r = await run({ host: "host-a", dry: false, candidates: ["1.80.2"], failRemove: [rec] });
    expect(r.text).toContain("could not be removed (EPERM");
    expect(r.brew.some((l) => l.startsWith("brew upgrade tailscale"))).toBe(false);
    expect(JSON.parse(r.files.get(PENDING_TS)!)).toMatchObject({ ended: true, invalidate: ["1.80.2"] });
    // A later run, another candidate: the open record holds it with that reason; once the file can be removed the record goes and the next run may upgrade.
    const next = await run({ host: "host-a", dry: false, candidates: ["1.81.0"], failRemove: [rec], files: Object.fromEntries(r.files) });
    expect(next.brew.some((l) => l.startsWith("brew upgrade tailscale"))).toBe(false);
    expect(next.text).toContain("still to be removed");
    const healed = await run({ host: "host-a", dry: false, candidates: ["1.81.0"], files: Object.fromEntries(next.files) });
    expect(healed.files.has(PENDING_TS)).toBe(false);
  });
  test("the last read before the install holds it when the version in use changed or cannot be read: no install on an unreadable baseline", async () => {
    const moved = await run({ host: "host-a", dry: false, candidates: ["1.80.2"], currentAfterCellar: "" });
    expect(moved.brew.some((l) => l.startsWith("brew upgrade tailscale"))).toBe(false);
    expect(moved.text).toContain("the opt link is missing or names no keg, not the 1.78.0 it would roll back to");
    expect(moved.files.has(PENDING_TS)).toBe(false);
  });
  test("the baseline of the tailscale check is the opt link's keg: with no opt link read, linked_keg and the one installed keg are not taken for it and nothing is installed", async () => {
    const r = await run({ host: "host-a", dry: false, candidates: ["1.80.2"], noOpt: true });
    expect(r.text).toContain("not upgraded — release check: the version in use could not be read");
    expect(r.brew.some((l) => l.startsWith("brew upgrade tailscale"))).toBe(false);
  });
  test("a version in use that moved to another readable keg between the two reads before the install holds it, naming both", async () => {
    const r = await run({ host: "host-a", dry: false, candidates: ["1.80.2"], currentAfterCellar: "1.77.0" });
    expect(r.brew.some((l) => l.startsWith("brew upgrade tailscale"))).toBe(false);
    expect(r.text).toContain("the opt link names 1.77.0, not the 1.78.0 it would roll back to");
  });
  test("the opt link gone while brew's linked_keg still names the version in use holds the install, and an unreadable one says so (never the link's old keg)", async () => {
    const gone = await run({ host: "host-a", dry: false, candidates: ["1.80.2"], optAfter: "gone" });
    expect(gone.brew.some((l) => l.startsWith("brew upgrade tailscale"))).toBe(false);
    expect(gone.text).toContain("the opt link is missing or names no keg, not the 1.78.0 it would roll back to");
    const unread = await run({ host: "host-a", dry: false, candidates: ["1.80.2"], optAfter: "unread" });
    expect(unread.brew.some((l) => l.startsWith("brew upgrade tailscale"))).toBe(false);
    expect(unread.text).toContain("the opt link could not be read, not the 1.78.0 it would roll back to");
  });
  test("a stale verified record this host wrote (a hand rollback, a removal that failed with its marker) is removed and the next candidate goes on; a failing removal or another host's record holds it", async () => {
    const rec = recordPath("/state.test", "1.80.2");
    const record = (host: string) => `${JSON.stringify({ host, version: "1.80.2", status: "verified", at: "x" })}\n`;
    const first = await run({ host: "host-a", dry: false, candidates: ["1.80.2"], failRemove: [rec], failWrite: [PENDING_TS], files: { [rec]: record("host-a") } });
    expect(first.brew.some((l) => l.startsWith("brew upgrade tailscale"))).toBe(false);
    expect(first.files.has(PENDING_TS)).toBe(false);
    // The next run is offered another version; the directory is all that remembers 1.80.2, and the host is on 1.78.0: the record is removed, not held forever.
    const next = await run({ host: "host-a", dry: false, candidates: ["1.80.3"], files: Object.fromEntries(first.files) });
    expect(next.brew.some((l) => l === "brew upgrade tailscale")).toBe(true);
    expect(next.filesAtUpgrade()).not.toContain(rec);
    // The removal still failing holds, names the path and the reason.
    const stuck = await run({ host: "host-a", dry: false, candidates: ["1.80.3"], failRemove: [rec], files: Object.fromEntries(first.files) });
    expect(stuck.brew.some((l) => l.startsWith("brew upgrade tailscale"))).toBe(false);
    expect(stuck.text).toContain(`the sweep directory still holds ${rec} (verified 1.80.2, installed 1.78.0; its removal failed:`);
    expect(stuck.files.has(PENDING_TS)).toBe(false);
    // A record that names another host is not this host's to delete: held, the host named.
    const foreign = await run({ host: "host-a", dry: false, candidates: ["1.80.3"], files: { [rec]: record("host-b") } });
    expect(foreign.brew.some((l) => l.startsWith("brew upgrade tailscale"))).toBe(false);
    expect(foreign.text).toContain(`${rec} (verified 1.80.2, installed 1.78.0, written by host host-b: remove it by hand if it is not this host's)`);
    expect(foreign.files.has(rec)).toBe(true);
  });
  test("a record of the candidate that names another host is held and left alone: only this host's own record is removed at the start of an attempt", async () => {
    const rec = recordPath("/state.test", "1.80.2");
    const foreign = await run({ host: "host-a", dry: false, candidates: ["1.80.2"], files: { [rec]: `${JSON.stringify({ host: "host-b", version: "1.80.2", status: "verified", at: "x" })}\n` } });
    expect(foreign.brew.some((l) => l.startsWith("brew upgrade tailscale"))).toBe(false);
    expect(foreign.text).toContain(`the sweep record ${rec} of 1.80.2 was written by host host-b: remove it by hand if it is not this host's`);
    expect(foreign.files.has(rec)).toBe(true);
    expect(foreign.files.has(PENDING_TS)).toBe(false);
    // A record that is hostless, not a record, or has a non-string host is not this host's either: held, named, left as it is. Only one naming this host is removed.
    const cases: [string, string, string][] = [
      [JSON.stringify({ version: "1.80.2", status: "verified", at: "x" }), "names no host", "hostless"],
      [JSON.stringify({ host: 5, version: "1.80.2", status: "verified", at: "x" }), "names no host", "non-string host"],
      ["{ not json", "is not a record", "malformed"],
      ["null", "names no host", "null"],
      [JSON.stringify({ host: "", version: "1.80.2", status: "verified", at: "x" }), "names no host", "empty host"],
    ];
    for (const [text, why, label] of cases) {
      const r = await run({ host: "host-a", dry: false, candidates: ["1.80.2"], files: { [rec]: text } });
      expect({ label, installed: r.brew.some((l) => l.startsWith("brew upgrade tailscale")) }).toEqual({ label, installed: false });
      expect(r.text).toContain(`the sweep record ${rec} of 1.80.2 ${why}: remove it by hand if it is not this host's`);
      expect(r.files.get(rec)).toBe(text);
    }
    const unreadable = await run({ host: "host-a", dry: false, candidates: ["1.80.2"], failRead: [rec], files: { [rec]: "x" } });
    expect(unreadable.brew.some((l) => l.startsWith("brew upgrade tailscale"))).toBe(false);
    expect(unreadable.text).toContain(`the sweep record ${rec} of 1.80.2 cannot be read (`);
    expect(unreadable.files.has(rec)).toBe(true);
    // This host's own record is removed and the attempt goes on.
    const own = await run({ host: "host-a", dry: false, candidates: ["1.80.2"], files: { [rec]: `${JSON.stringify({ host: "host-a", version: "1.80.2", status: "verified", at: "x" })}\n` } });
    expect(own.brew.some((l) => l === "brew upgrade tailscale")).toBe(true);
  });
  test("a marker pending for a record is processed against the file that is there now: a replacement that names another host or no host is not deleted, flagged, the marker kept; this host's own is", async () => {
    const rec = recordPath("/state.test", "1.80.2");
    const marked = { formula: "tailscale", full: "tailscale", rack: "/brew/Cellar/tailscale", from: "1.78.0", beforeRan: false, at: "x", ended: true, gated: "1.80.2", invalidate: ["1.80.2"] };
    for (const text of [JSON.stringify({ host: "host-b", version: "1.80.2", status: "verified", at: "x" }), JSON.stringify({ version: "1.80.2", status: "verified", at: "x" }), "{ not json"]) {
      const r = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, files: { [PENDING_TS]: JSON.stringify(marked), [rec]: text } });
      expect(r.files.get(rec)).toBe(text);
      expect(r.text).toContain(`the sweep record ${rec} of 1.80.2`);
      expect(r.text).toContain("not removed, asked again next run");
      expect(JSON.parse(r.files.get(PENDING_TS)!).invalidate).toEqual(["1.80.2"]);
    }
    const own = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, files: { [PENDING_TS]: JSON.stringify(marked), [rec]: `${JSON.stringify({ host: "host-a", version: "1.80.2", status: "verified", at: "x" })}\n` } });
    expect(own.files.has(rec)).toBe(false);
  });
  test("a saved FAIL for a keg that is not the authorized one is uninstalled only when the opt link itself names it: with the link bad, whatever brew's fallback names, nothing is uninstalled", async () => {
    const rec = { formula: "tailscale", full: "tailscale", rack: "/brew/Cellar/tailscale", from: "1.78.0", to: "1.84.0", gated: "1.82.0", beforeRan: false, at: "x", upgradeStarted: true, upgraded: true, verdict: "fail", unauthorized: true, after: "skip", trusted: false, why: "w", tail: ["w"] };
    const bad = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, installed: "1.84.0", noOpt: true, files: { [PENDING_TS]: JSON.stringify(rec) } });
    expect(bad.text).not.toContain("uninstall tailscale");
    expect(bad.text).toContain("ROLLBACK FAILED — the opt link does not name 1.84.0 — not guessing which keg to remove; roll back by hand (docs/tailscale-upgrades.md)");
    // The opt link naming the installed keg is the evidence a rollback needs.
    const ok = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, installed: "1.84.0", files: { [PENDING_TS]: JSON.stringify(rec) } });
    expect(ok.text).toContain("uninstall tailscale — ok");
  });
  test("a rollback that finds the opt link unread uninstalls nothing and is asked again next run; the next run with the link read rolls back", async () => {
    const rec = { formula: "tailscale", full: "tailscale", rack: "/brew/Cellar/tailscale", from: "1.78.0", to: "1.80.2", gated: "1.80.2", beforeRan: false, at: "x", upgradeStarted: true, upgraded: true, verdict: "fail", after: "skip", trusted: false, why: "w", tail: ["w"] };
    const first = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, unreadOpt: true, files: { [PENDING_TS]: JSON.stringify(rec) } });
    expect(first.text).not.toContain("uninstall tailscale");
    expect(first.text).toContain("rollback waits — the opt link could not be read — nothing is uninstalled, the rollback is asked again next run");
    expect(first.text).not.toContain("ROLLBACK FAILED");
    // Fails at src/apply/run-release.ts (the ownerWait call: "its owner could not be restarted yet"): a rollback that waits is said to be a restart that waits.
    expect(first.text).toContain("release check tailscale: its rollback could not be done yet (the opt link could not be read");
    expect(first.text).not.toContain("its owner could not be restarted");
    // Fails at src/apply/run-release.ts (the rcNotes line of ownerWait): a rollback that waits was summarized as a check that waits for its owner.
    expect(first.text).toContain("tailscale 1.80.2 check waits for its rollback (the opt link could not be read");
    expect(first.text).not.toContain("check waits for its owner");
    const kept = JSON.parse(first.files.get(PENDING_TS)!);
    expect(kept.rolledBack).toBeUndefined();
    expect(kept.ended).toBeUndefined();
    const second = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, files: Object.fromEntries(first.files) });
    expect(second.text).toContain("uninstall tailscale — ok");
  });
  test("an own check whose saved FAIL has waited on its rollback for the threshold of runs says it waits for its rollback, not its owner", async () => {
    // Fails at src/apply/run-release.ts (the rcNotes line of the verdict branch of ownerWait): it said "still waits for its owner" for a rollback.
    const rec = { formula: "tailscale", full: "tailscale", rack: "/brew/Cellar/tailscale", from: "1.78.0", to: "1.80.2", gated: "1.80.2", beforeRan: false, at: "x", upgradeStarted: true, upgraded: true, verdict: "fail", unresolvedWaits: 2, after: "skip", trusted: false, why: "w", tail: ["w"] };
    const r = await run({ host: "host-a", dry: false, builtin: false, formulas: "good-a", startUpgraded: true, unreadOpt: true, files: { [PENDING_TS]: JSON.stringify(rec) } });
    expect(r.text).toContain("tailscale 1.80.2 still waits for its rollback (the opt link could not be read");
    expect(r.text).not.toContain("still waits for its owner");
  });
  test("a saved FAIL with no authorized version (a legacy record) is held to the same rule for the built-in check: linked_keg naming the keg is not enough", async () => {
    const rec = { formula: "tailscale", full: "tailscale", rack: "/brew/Cellar/tailscale", from: "1.78.0", to: "1.80.2", beforeRan: false, at: "x", upgradeStarted: true, upgraded: true, verdict: "fail", after: "skip", trusted: false, why: "w", tail: ["w"] };
    const bad = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, noOpt: true, files: { [PENDING_TS]: JSON.stringify(rec) } });
    expect(bad.text).not.toContain("uninstall tailscale");
    expect(bad.text).toContain("ROLLBACK FAILED — the opt link does not name 1.80.2");
  });
  test("a saved PASS whose opt link cannot be read has its verified record removed only if it is this host's: another host's stays, the marker, the pending check and the flag too", async () => {
    const rec = recordPath("/state.test", "1.80.2");
    const saved = { ...seeded, verdict: "pass" };
    const foreign = JSON.stringify({ host: "host-b", version: "1.80.2", status: "verified", at: "x" });
    const kept = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, unreadOpt: true, files: { [PENDING_TS]: JSON.stringify(saved), [rec]: foreign } });
    expect(kept.files.get(rec)).toBe(foreign);
    expect(JSON.parse(kept.files.get(PENDING_TS)!).invalidate).toEqual(["1.80.2"]);
    expect(kept.text).toContain("still to be removed");
    expect(kept.text).toContain("was written by host host-b");
    const own = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, unreadOpt: true, files: { [PENDING_TS]: JSON.stringify(saved), [rec]: `${JSON.stringify({ host: "host-a", version: "1.80.2", status: "verified", at: "x" })}\n` } });
    expect(own.files.has(rec)).toBe(false);
    expect(own.files.has(PENDING_TS)).toBe(true);
    expect(own.text).toContain("the installed version could not be read — the check stays pending");
  });
  test("a record that names this host but is not a record of the version (another version, no status) is not this host's to delete either", async () => {
    const rec = recordPath("/state.test", "1.80.2");
    for (const text of [JSON.stringify({ host: "host-a", version: "1.79.0", status: "verified", at: "x" }), JSON.stringify({ host: "host-a", version: "1.80.2", at: "x" }), JSON.stringify({ host: "host-a" })]) {
      const r = await run({ host: "host-a", dry: false, candidates: ["1.80.2"], files: { [rec]: text } });
      expect(r.brew.some((l) => l.startsWith("brew upgrade tailscale"))).toBe(false);
      expect(r.text).toContain("names this host but is not a record of 1.80.2");
      expect(r.files.get(rec)).toBe(text);
    }
  });
  test("a release-check formula whose opt link is bad after the upgrade is not relinked by the generic step: it would link the newest keg left, not the authorized one", async () => {
    const r = await run({ host: "host-a", dry: false, candidates: ["1.80.2"], optAfterUpgrade: true, linkedDir: true });
    expect(r.text).not.toContain("upgraded but NOT linked");
    expect(r.text).toContain("tailscale: the opt link is not read as on a keg — not relinked or restarted here, left to its release check");
    // Nor restarted by the generic step: a daemon restarted onto a bad link stays down if the rollback is refused.
    expect(r.text).not.toContain("restarted: tailscale");
  });
  test("records that are history do not hold: an older version's, the version in use, a failed one and one that is the candidate (removed at the start of the attempt)", async () => {
    const at = (v: string, status: string) => [recordPath("/state.test", v), `${JSON.stringify({ host: "host-a", version: v, status, at: "x" })}\n`] as const;
    const files = Object.fromEntries([at("1.70.0", "verified"), at("1.78.0", "verified"), at("1.79.0", "failed"), at("1.80.3", "verified")]);
    const r = await run({ host: "host-a", dry: false, candidates: ["1.80.3"], files });
    expect(r.brew.some((l) => l === "brew upgrade tailscale")).toBe(true);
    expect(r.text).not.toContain("the sweep directory still holds");
  });
  test("a record file in the sweep directory that cannot be read holds the attempt too, and is named", async () => {
    const rec = recordPath("/state.test", "1.79.0");
    const r = await run({ host: "host-a", dry: false, candidates: ["1.80.3"], files: { [rec]: "not json" } });
    expect(r.brew.some((l) => l.startsWith("brew upgrade tailscale"))).toBe(false);
    expect(r.text).toContain(`the sweep directory still holds ${rec} (unreadable:`);
  });
  test("a saved PASS is recovered only on the opt link: a link that is missing with linked_keg on the version publishes nothing and fails it, an unread one keeps the record pending", async () => {
    const swept = (r: { files: Map<string, string> }) => [...r.files.keys()].filter((k) => k.includes("tailscale-sweep") && (r.files.get(k) ?? "").includes("verified"));
    const bad = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, noOpt: true, files: { [PENDING_TS]: JSON.stringify({ ...seeded, verdict: "pass" }) } });
    expect(swept(bad)).toEqual([]);
    expect(bad.text).toContain("the opt link names no keg of the Cellar (1.80.2 is named only by brew's other links), so 1.80.2 is not verified");
    expect(bad.files.get(PENDING_TS) ?? "").not.toContain('"verdict":"pass"');
    const unread = await run({ host: "host-a", dry: false, formulas: "good-a", startUpgraded: true, unreadOpt: true, files: { [PENDING_TS]: JSON.stringify({ ...seeded, verdict: "pass" }) } });
    expect(swept(unread)).toEqual([]);
    expect(unread.text).toContain("the installed version could not be read — the check stays pending");
    expect(unread.files.has(PENDING_TS)).toBe(true);
  });
  test("the version read after the install is the opt link's: a link gone with linked_keg on the new keg is a fail of that keg, never a verify of it", async () => {
    const r = await run({ host: "host-a", dry: false, candidates: ["1.80.2"], optAfterUpgrade: true });
    expect(r.text).toContain("the opt link names no keg of the Cellar (1.80.2 is named only by brew's other links), so 1.80.2 is not verified");
    expect([...r.files.keys()].filter((k) => k.includes("tailscale-sweep") && (r.files.get(k) ?? "").includes("verified"))).toEqual([]);
  });
  test("the marker's first save failing holds the attempt without leaving a plain record: the next run holds again, and nothing is installed either time", async () => {
    const rec = recordPath("/state.test", "1.80.2");
    const first = await run({ host: "host-a", dry: false, candidates: ["1.80.2"], failRemove: [rec], failWrite: [PENDING_TS] });
    expect(first.brew.some((l) => l.startsWith("brew upgrade tailscale"))).toBe(false);
    expect(first.files.has(PENDING_TS)).toBe(false);
    expect(first.text).toContain("the marker could not be saved");
    const second = await run({ host: "host-a", dry: false, candidates: ["1.80.2"], failRemove: [rec], failWrite: [PENDING_TS], files: Object.fromEntries(first.files) });
    expect(second.brew.some((l) => l.startsWith("brew upgrade tailscale"))).toBe(false);
    expect(second.text).toContain("could not be removed (EPERM");
  });
  test("a load for one formula reads that record's file only, not every pending file", async () => {
    // Fails at src/apply/release-checks.ts (the `only` term of the name filter in loadPending): the re-read under the sweep lock read every pending file once per removed check.
    const reads: string[] = [];
    const env = { stateDir: "/s", listDir: async () => ["gadget.json", "tailscale.json", "zed%2Fx.json"], readFile: async (path: string) => (reads.push(path), JSON.stringify({ formula: path.includes("gadget") ? "gadget" : "tailscale", full: "tailscale", rack: "/r" })) };
    const one = await loadPending(env, [], [], [], "tailscale");
    expect(one.map((q) => q.formula)).toEqual(["tailscale"]);
    expect(reads).toEqual(["/s/release-checks/pending/tailscale.json"]);
    reads.length = 0;
    expect((await loadPending(env, [], [])).length).toBe(3);
    expect(reads.length).toBe(3);
  });
  test("a marker keeps every valid version of a list, a bare string is that version, `true` is the record's own candidate only, anything else is dropped", async () => {
    const load = async (rec: Record<string, unknown>) => {
      const [p] = await loadPending({ stateDir: "/s", listDir: async () => ["tailscale.json"], readFile: async () => JSON.stringify({ formula: "tailscale", full: "tailscale", rack: "/r", ...rec }) }, [], []);
      return p!.invalidate;
    };
    expect(await load({ to: "1.80.2", gated: "1.80.3", invalidate: ["1.80.1", 5] })).toEqual(["1.80.1"]);
    expect(await load({ to: "1.80.2", gated: "1.80.3", invalidate: "1.80.1" })).toEqual(["1.80.1"]);
    expect(await load({ to: "1.80.2", gated: "1.80.3", invalidate: true })).toEqual(["1.80.2"]);
    expect(await load({ gated: "1.80.3", invalidate: true })).toBeUndefined();
    expect(await load({ to: "1.80.2", invalidate: 5 })).toBeUndefined();
  });
  test("the dependency query is soft, and the legacy cask token `tailscale` is a held dependency of a cask", async () => {
    // tailscale is installed and current (not in the outdated list): only the always-held cask tokens catch the dependency.
    const r = await run({ host: "host-h", formulas: "good-a", casks: "other-app", installedList: "good-a\ntailscale\n", deps: { "other-app": "tailscale\n" } });
    expect(r.optsOf("brew deps").length).toBeGreaterThan(0);
    expect(r.optsOf("brew deps").every((o) => o?.soft === true)).toBe(true);
    expect(r.text).toContain("other-app: not upgraded this run — it depends on tailscale, which a release check gates");
  });
  test("a host with a risky list never loses the previous keg to cleanup: install cleanup is off for every upgrade and the run's own cleanup leaves tailscale out, pending check or not", async () => {
    const up = (r: Awaited<ReturnType<typeof run>>) => r.optsOf("brew upgrade").map((o) => o?.env?.HOMEBREW_NO_INSTALL_CLEANUP);
    const guarded = await run({ host: "host-h", dry: false, formulas: "good-a", installedList: "good-a\ntailscale\n" });
    expect(up(guarded)).toEqual(["1"]);
    expect(guarded.brew).not.toContain("brew cleanup");
    expect(guarded.brew.filter((l) => l.startsWith("brew cleanup")).every((l) => !l.split(" ").includes("tailscale"))).toBe(true);
    expect(guarded.brew.some((l) => l.startsWith("brew cleanup"))).toBe(true);
    // With no risky list nothing is left out of the run's own cleanup, but install cleanup is still off for every upgrade: the old keg stays until the restarts are done.
    const free = await run({ host: "host-h", dry: false, formulas: "good-a", risky: [], builtin: false });
    expect(up(free)).toEqual(["1"]);
    expect(free.brew).toContain("brew cleanup");
  });
  test("a tailscaleSweepRead that is not set upgrades nothing on a host that is not first, in a real run too; the first host goes", async () => {
    for (const host of ["host-b", "host-c", "host-g"]) {
      const r = await run({ host, dry: false });
      expect(r.text).toContain("tailscaleSweepRead not set");
      expect(r.brew.some((l) => l.startsWith("brew upgrade"))).toBe(false);
    }
    expect((await run({ host: "host-a", dry: false })).brew).toContain("brew upgrade tailscale");
  });
});

describe("the check the config makes, run as the release check runs it, against a stub tailscale", () => {
  // The stub is the process edge: a shell script printing what `tailscale status --json` and `tailscale ping` print. Everything else is the real verifier
  // (tailscale-verify.ts as a subprocess) and the real release-check runner.
  const stub = (dir: string, o: { version: string; ping?: number }) => {
    const bin = join(dir, "tailscale");
    writeFileSync(bin, `#!/bin/sh\ncase "$1" in\n status) echo '{"BackendState":"Running","Version":"${o.version}","Self":{"Online":true}}';;\n ping) exit ${o.ping ?? 0};;\nesac\n`);
    chmodSync(bin, 0o755);
    return bin;
  };
  const exec = (tailscale: string): ReleaseEnv["exec"] => (argv, o) =>
    new Promise((resolve) => {
      execFile(argv[0]!, argv.slice(1), { env: { ...process.env, ...o?.env, TAILSCALE_BIN: tailscale, TAILSCALE_VERIFY_TEST: "1", TAILSCALE_VERIFY_SETTLE_MS: "0", TAILSCALE_VERIFY_RETRY_MS: "0" }, timeout: 60_000 }, (e, out, err) => {
        const code = e ? (typeof (e as NodeJS.ErrnoException).code === "number" ? ((e as NodeJS.ErrnoException).code as unknown as number) : 125) : 0;
        resolve({ rc: code, out: String(out), err: String(err) });
      });
    });
  const built = (state: string) => parseApplyConfig(cfg({ stateDir: state, host: "host-b", tailscaleCanaryOrder: ORDER }), "host-b").releaseChecks!.find((r) => r.formula === "tailscale")!;
  const lines: string[] = [];
  const env = (e: ReleaseEnv["exec"]) => ({ exec: e, log: lines }) as unknown as ReleaseEnv;
  test("the new daemon answering: the runner's verdict is pass and the record says verified, in a file named for the version", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tsverify-"));
    const state = join(dir, "state");
    const v = await runCheck(env(exec(stub(dir, { version: "1.80.2-tabc" }))), built(state), "1.80.2", async () => ({ kind: "ok", note: "" }));
    expect(v.kind).toBe("pass");
    expect(JSON.parse(readFileSync(recordPath(state, "1.80.2"), "utf8"))).toMatchObject({ host: "host-b", version: "1.80.2", status: "verified" });
    // Written whole under a name of its own and renamed: no temp file is left.
    expect(readdirSync(join(state, "tailscale-sweep"))).toEqual(["1.80.2.json"]);
    rmSync(dir, { recursive: true, force: true });
  });
  test("the check of a version already in use (GATE_PHASE=installed) writes nothing when it fails, and leaves what is there when it cannot run (OUP-788)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tsverify-"));
    const state = join(dir, "state");
    const installed = (tailscale: string) => exec(tailscale)(built(state).command, { env: { GATE_VERSION: "1.80.2", GATE_PHASE: "installed" } });
    expect((await installed(stub(dir, { version: "1.70.0-tabc" }))).rc).toBe(1);
    expect(existsSync(recordPath(state, "1.80.2"))).toBe(false);
    mkdirSync(recordDir(state), { recursive: true });
    writeFileSync(recordPath(state, "1.80.2"), "kept");
    expect((await installed(join(dir, "missing"))).rc).toBe(2);
    expect(readFileSync(recordPath(state, "1.80.2"), "utf8")).toBe("kept");
    rmSync(dir, { recursive: true, force: true });
  });
  test("a custom verifier alone never records a version the daemon does not run (GATE_PHASE=installed, OUP-788)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tsverify-"));
    const state = join(dir, "state");
    const command = parseApplyConfig(cfg({ stateDir: state, host: "host-b", tailscaleCanaryOrder: ORDER, tailscaleVerify: ["/usr/bin/true"] }), "host-b").releaseChecks!.find((r) => r.formula === "tailscale")!.command;
    const installed = (tailscale: string) => exec(tailscale)(command, { env: { GATE_VERSION: "1.82.0", GATE_PHASE: "installed" } });
    expect((await installed(stub(dir, { version: "1.80.2-tabc" }))).rc).toBe(1);
    expect((await installed(join(dir, "missing"))).rc).toBe(2);
    expect(existsSync(recordPath(state, "1.82.0"))).toBe(false);
    expect((await installed(stub(dir, { version: "1.82.0-tabc" }))).rc).toBe(0);
    expect(JSON.parse(readFileSync(recordPath(state, "1.82.0"), "utf8"))).toMatchObject({ version: "1.82.0", status: "verified" });
    rmSync(dir, { recursive: true, force: true });
  });
  test("a tailscale that cannot be run is the runner's error verdict, with no record", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tsverify-"));
    const state = join(dir, "state");
    const v = await runCheck(env(exec(join(dir, "missing"))), built(state), "1.80.2", async () => ({ kind: "ok", note: "" }));
    expect(v.kind).toBe("error");
    expect(existsSync(recordPath(state, "1.80.2"))).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("the stale sweep records of a host", () => {
  const rec = (version: string, o: { host?: string; status?: string } = {}) => JSON.stringify({ host: o.host ?? "host-a", version, status: o.status ?? "verified", at: "x" });
  const dir = recordDir("/s");
  const at = (v: string) => recordPath("/s", v);
  function env(files: Record<string, string>, o: { list?: () => string[]; failRemove?: string[] } = {}) {
    const m = new Map(Object.entries(files));
    const log: string[] = [];
    return { m, log, e: { stateDir: "/s", host: "host-a", log, listDir: async () => (o.list ? o.list() : [...m.keys()].map((k) => k.slice(dir.length + 1))), readFile: async (p: string) => m.get(p), remove: async (p: string) => { if (o.failRemove?.includes(p)) throw new Error("EPERM"); m.delete(p); } } };
  }
  test("versions are ordered as numbers (1.80.10 is newer than 1.80.9, a revision is newer than its base), so only a newer one is stale", async () => {
    const x = env({ [at("1.80.10")]: rec("1.80.10"), [at("1.80.8")]: rec("1.80.8") });
    expect(await staleSweepRecords(x.e, "1.80.9", "1.81.0")).toEqual([]);
    expect([...x.m.keys()]).toEqual([at("1.80.8")]);
    // A revision-only bump: the record of 1.80.2 is for an older version than the installed 1.80.2_1; the record of 1.80.2_1 is newer than an installed 1.80.2.
    const older = env({ [at("1.80.2")]: rec("1.80.2") });
    expect(await staleSweepRecords(older.e, "1.80.2_1", "1.80.3")).toEqual([]);
    expect([...older.m.keys()]).toEqual([at("1.80.2")]);
    const newer = env({ [at("1.80.2_1")]: rec("1.80.2_1") });
    expect(await staleSweepRecords(newer.e, "1.80.2", "1.80.3")).toEqual([]);
    expect(newer.m.size).toBe(0);
  });
  test("a directory that is not there is no record, one that exists and cannot be listed holds, and a failed record or the version in use is history", async () => {
    expect(await staleSweepRecords(env({}, { list: () => [] }).e, "1.78.0", "1.80.2")).toEqual([]);
    const denied = await staleSweepRecords(env({}, { list: () => { throw new Error("EACCES: permission denied"); } }).e, "1.78.0", "1.80.2");
    expect(denied).toEqual([`${dir} could not be listed (EACCES: permission denied)`]);
    const x = env({ [at("1.79.0")]: rec("1.79.0", { status: "failed" }), [at("1.78.0")]: rec("1.78.0") });
    expect(await staleSweepRecords(x.e, "1.78.0", "1.80.2")).toEqual([]);
    expect(x.m.size).toBe(2);
  });
});

describe("installedAbove", () => {
  const p = { formula: "tailscale", full: "tailscale", rack: "/r", from: "1.78.0", gated: "1.82.0", beforeRan: false, at: "x", upgradeStarted: true } as unknown as Parameters<typeof installedAbove>[1];
  const env = (names: string[], dirs = names) => ({ listDir: async () => names, isDir: async (d: string) => dirs.some((n) => d === `/r/${n}`) });
  test("only the keg the record authorized counts as the install that died: a newer keg kept by hand is never taken for it", async () => {
    expect(await installedAbove(env(["1.78.0", "1.82.0", "1.84.0"]), p, undefined)).toBe("1.82.0");
    expect(await installedAbove(env(["1.78.0", "1.84.0"]), p, undefined)).toBeUndefined();
    // Listed but not a directory: nothing was installed under that name.
    expect(await installedAbove(env(["1.78.0", "1.82.0"], ["1.78.0"]), p, undefined)).toBeUndefined();
    // No authorized version on the record: no guess; no install started: none.
    expect(await installedAbove(env(["1.78.0", "1.84.0"]), { ...p, gated: undefined }, undefined)).toBeUndefined();
    // What brew's fallback links name (a bad opt link) is a keg kept by hand: never blamed, whether newer or older than the previous one; the authorized one named by brew is.
    const view = (current: string) => ({ full: "tailscale", current, kegOnly: false, optState: "bad" as const });
    expect(await installedAbove(env(["1.78.0"]), p, view("1.84.0"))).toBeUndefined();
    expect(await installedAbove(env(["1.78.0"]), p, view("1.70.0"))).toBeUndefined();
    expect(await installedAbove(env(["1.78.0"]), p, view("1.82.0"))).toBe("1.82.0");
    expect(await installedAbove(env(["1.78.0", "1.82.0"]), { ...p, upgradeStarted: undefined }, undefined)).toBeUndefined();
  });
});

describe("a bad link with no keg to blame", () => {
  test("is said as it is (the link was read), flagged, and names the by-hand recipe; the rollback refusal points at it too", async () => {
    // brew's fallback links (linked_keg) may name a keg kept by hand or the previous one while the opt link is bad: neither is blamed.
    for (const linkedKeg of [null, "1.84.0", "1.78.0"]) {
    const PENDING_TS = "/state.test/release-checks/pending/tailscale.json";
    const started = { formula: "tailscale", full: "tailscale", rack: "/brew/Cellar/tailscale", from: "1.78.0", beforeRan: false, at: "x", upgradeStarted: true, gated: "1.80.2", trusted: false };
    const h = fakeHost({ formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" }, dirs: ["/brew/Cellar", "/brew/Cellar/tailscale/1.78.0", "/brew/Cellar/tailscale/1.84.0"], files: { "/Library/LaunchDaemons/sh.brew.tailscale.plist": "", [PENDING_TS]: JSON.stringify(started) } });
    const listDir = h.fs.listDir;
    h.fs.listDir = async (d) => (d === "/brew/Cellar/tailscale" ? ["1.78.0", "1.84.0"] : d.startsWith("/state.test/release-checks") ? [...h.files.keys()].filter((k) => k.startsWith(`${d}/`)).map((k) => k.slice(d.length + 1)) : listDir(d));
    const isDir = h.fs.isDir;
    h.fs.isDir = async (d) => d.startsWith("/brew/Cellar/tailscale/") || (await isDir(d));
    const exec: Exec = async (argv, opt) => {
      const line = argv.join(" ");
      if (line === "brew info --json=v2 tailscale") return { rc: 0, out: JSON.stringify({ formulae: [{ name: "tailscale", full_name: "tailscale", tap: "homebrew/core", linked_keg: linkedKeg, installed: [{ version: "1.78.0" }, { version: "1.84.0" }], versions: { stable: "1.80.2" } }] }), err: "" };
      if (line === "/usr/bin/readlink /brew/opt/tailscale") return { rc: 1, out: "", err: "" };
      if (line === "brew --cellar tailscale") return { rc: 0, out: "/brew/Cellar/tailscale\n", err: "" };
      if (line === "brew --prefix") return { rc: 0, out: "/brew\n", err: "" };
      if (line.startsWith("brew trust ")) return { rc: 0, out: JSON.stringify({ formulae: [] }), err: "" };
      return h.exec(argv, opt);
    };
    const res = await applyHost(testConfig({ host: "host-a", logFile: "/log.test/h.log", riskyKeepPrevious: ["tailscale"], tailscaleCanaryOrder: ORDER, releaseChecks: [{ formula: "tailscale", command: ["/opt/x/verify"], retries: 1, timeoutSec: 60, builtin: true }] }), exec, h.fs, { dryRun: false, ownerLock: { take: async () => true, release: async () => {} }, reviewer: scripted([], "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(0).typeB });
    const text = [...res.log, ...res.summary].join("\n");
    // The rack holds 1.84.0 (kept by hand), not the authorized 1.80.2: nothing is blamed, nothing is held or removed for 1.84.0.
    expect(text).toContain("the opt link is missing or names no keg and no installed keg can be named — the check stays pending, nothing is rolled back");
    expect(text).not.toContain("the installed version could not be read");
    expect(text).toContain("opt link missing or on no keg, no keg to blame, check pending (manual rollback recipe in the docs)");
    expect(h.files.has(PENDING_TS)).toBe(true);
    expect([...h.files.keys()].some((k) => k.includes("holds/tailscale"))).toBe(false);
    expect(res.rc).not.toBe(0);
    expect(h.calls.filter((c) => c.startsWith("brew uninstall") || c.startsWith("brew link ") || c === "brew link")).toEqual([]);
    expect(h.files.get(PENDING_TS) ?? "").not.toContain("1.84.0");
    }
  });
  test("a version saved on the record from a fallback link is not blamed either: with the link bad and the authorized keg absent the check stays pending and records no failure for it", async () => {
    const PENDING_TS = "/state.test/release-checks/pending/tailscale.json";
    const saved = { formula: "tailscale", full: "tailscale", rack: "/brew/Cellar/tailscale", from: "1.78.0", to: "1.84.0", beforeRan: false, at: "x", upgradeStarted: true, upgraded: true, gated: "1.80.2", trusted: false };
    const h = fakeHost({ formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" }, dirs: ["/brew/Cellar", "/brew/Cellar/tailscale/1.78.0", "/brew/Cellar/tailscale/1.84.0"], files: { "/Library/LaunchDaemons/sh.brew.tailscale.plist": "", [PENDING_TS]: JSON.stringify(saved) } });
    const listDir = h.fs.listDir;
    h.fs.listDir = async (d) => (d === "/brew/Cellar/tailscale" ? ["1.78.0", "1.84.0"] : d.startsWith("/state.test/release-checks") ? [...h.files.keys()].filter((k) => k.startsWith(`${d}/`)).map((k) => k.slice(d.length + 1)) : listDir(d));
    const isDir = h.fs.isDir;
    h.fs.isDir = async (d) => d.startsWith("/brew/Cellar/tailscale/") || (await isDir(d));
    const exec: Exec = async (argv, opt) => {
      const line = argv.join(" ");
      if (line === "brew info --json=v2 tailscale") return { rc: 0, out: JSON.stringify({ formulae: [{ name: "tailscale", full_name: "tailscale", tap: "homebrew/core", linked_keg: "1.84.0", installed: [{ version: "1.78.0" }, { version: "1.84.0" }], versions: { stable: "1.80.2" } }] }), err: "" };
      if (line === "/usr/bin/readlink /brew/opt/tailscale") return { rc: 1, out: "", err: "" };
      if (line === "brew --cellar tailscale") return { rc: 0, out: "/brew/Cellar/tailscale\n", err: "" };
      if (line === "brew --prefix") return { rc: 0, out: "/brew\n", err: "" };
      if (line.startsWith("brew trust ")) return { rc: 0, out: JSON.stringify({ formulae: [] }), err: "" };
      return h.exec(argv, opt);
    };
    const res = await applyHost(testConfig({ host: "host-a", logFile: "/log.test/h.log", riskyKeepPrevious: ["tailscale"], tailscaleCanaryOrder: ORDER, releaseChecks: [{ formula: "tailscale", command: ["/opt/x/verify"], retries: 1, timeoutSec: 60, builtin: true }] }), exec, h.fs, { dryRun: false, ownerLock: { take: async () => true, release: async () => {} }, reviewer: scripted([], "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(0).typeB });
    const text = [...res.log, ...res.summary].join("\n");
    expect(text).toContain("the opt link is missing or names no keg and no installed keg can be named");
    expect(JSON.parse(h.files.get(PENDING_TS)!).verdict).toBeUndefined();
    expect([...h.files.keys()].some((k) => k.includes("holds/tailscale"))).toBe(false);
  });
  test("the rollback that does not guess names the by-hand recipe", async () => {
    const h = fakeHost({ formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" } });
    const log: string[] = [];
    const exec: Exec = async (argv) => {
      const line = argv.join(" ");
      if (line === "brew info --json=v2 tailscale") return { rc: 0, out: JSON.stringify({ formulae: [{ name: "tailscale", full_name: "tailscale", linked_keg: null, installed: [{ version: "1.78.0" }, { version: "1.80.2" }] }] }), err: "" };
      return { rc: 1, out: "", err: "" };
    };
    const r = await rollback({ exec, brew: "brew", stateDir: "/s", host: "host-a", readFile: async () => undefined, writeFile: async () => {}, remove: async () => {}, isDir: async () => true, listDir: async () => ["1.78.0", "1.80.2"], notify: async () => {}, log, stamp: "x" }, { formula: "tailscale", full: "tailscale", rack: "/r", from: "1.78.0", to: "1.80.2", beforeRan: false, at: "x" });
    expect(h.calls).toEqual([]);
    expect(r).toMatchObject({ ok: false, removed: false });
    expect((r as { why: string }).why).toBe("brew uses nothing readable, not 1.80.2 — not guessing which keg to remove; roll back by hand (docs/tailscale-upgrades.md)");
  });
});

describe("failOptLink", () => {
  const env = () => ({ writeFile: async () => {}, readFile: async () => undefined, remove: async () => {}, stateDir: "/s", host: "host-a", stamp: "x", log: [] as string[] });
  test("a record whose version is the one to roll back to is no upgrade: nothing is failed or invalidated for it", async () => {
    const p = { formula: "tailscale", full: "tailscale", rack: "/r", from: "1.78.0", to: "1.78.0", beforeRan: false, at: "x" } as unknown as Parameters<typeof failOptLink>[1];
    expect(await failOptLink(env(), p, async () => {})).toBe(false);
    expect(p.verdict).toBeUndefined();
    expect(p.invalidate).toBeUndefined();
    const up = { ...p, to: "1.80.2" } as typeof p;
    expect(await failOptLink(env(), up, async () => {})).toBe(true);
    expect(up).toMatchObject({ verdict: "fail", unauthorized: true, to: "1.80.2" });
    // The record is not there to be deleted: the removal path ran and the marker is cleared (not left by a read that failed).
    expect(up.invalidate).toBeUndefined();
  });
});

describe("an interrupted install (upgradeStarted, no version on the record)", () => {
  const PENDING_TS = "/state.test/release-checks/pending/tailscale.json";
  const started = { formula: "tailscale", full: "tailscale", rack: "/brew/Cellar/tailscale", from: "1.78.0", beforeRan: false, at: "x", upgradeStarted: true, gated: "1.80.2", trusted: false };
  test("a link that is confirmed bad with a newer keg in the rack is a fail of that keg: decided and held, the rollback reported, never waited on", async () => {
    const files = { [PENDING_TS]: JSON.stringify(started) };
    const h = fakeHost({ formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" }, dirs: ["/brew/Cellar", "/brew/Cellar/tailscale/1.78.0", "/brew/Cellar/tailscale/1.80.2"], files: { "/Library/LaunchDaemons/sh.brew.tailscale.plist": "", ...files } });
    const listDir = h.fs.listDir;
    h.fs.listDir = async (d) => (d === "/brew/Cellar/tailscale" ? ["1.78.0", "1.80.2"] : d.startsWith("/state.test/release-checks") ? [...h.files.keys()].filter((k) => k.startsWith(`${d}/`)).map((k) => k.slice(d.length + 1)) : listDir(d));
    const isDir = h.fs.isDir;
    h.fs.isDir = async (d) => d.startsWith("/brew/Cellar/tailscale/") || (await isDir(d));
    const exec: Exec = async (argv, opt) => {
      const line = argv.join(" ");
      if (line === "brew info --json=v2 tailscale") return { rc: 0, out: JSON.stringify({ formulae: [{ name: "tailscale", full_name: "tailscale", tap: "homebrew/core", linked_keg: null, installed: [{ version: "1.78.0" }, { version: "1.80.2" }], versions: { stable: "1.80.2" } }] }), err: "" };
      if (line === "/usr/bin/readlink /brew/opt/tailscale") return { rc: 1, out: "", err: "" };
      if (line === "brew --cellar tailscale") return { rc: 0, out: "/brew/Cellar/tailscale\n", err: "" };
      if (line === "brew --prefix") return { rc: 0, out: "/brew\n", err: "" };
      if (line.startsWith("brew trust ")) return { rc: 0, out: JSON.stringify({ formulae: [] }), err: "" };
      return h.exec(argv, opt);
    };
    const res = await applyHost(testConfig({ host: "host-a", logFile: "/log.test/h.log", riskyKeepPrevious: ["tailscale"], tailscaleCanaryOrder: ORDER, releaseChecks: [{ formula: "tailscale", command: ["/opt/x/verify"], retries: 1, timeoutSec: 60, builtin: true }] }), exec, h.fs, { dryRun: false, ownerLock: { take: async () => true, release: async () => {} }, reviewer: scripted([], "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(0).typeB });
    const text = [...res.log, ...res.summary].join("\n");
    expect(text).toContain("the opt link names no keg of the Cellar (1.80.2 is named only by brew's other links), so 1.80.2 is not verified");
    expect([...h.files.keys()].some((k) => k.includes("release-checks/holds/tailscale"))).toBe(true);
    // brew names no keg in use, so the rollback does not guess which keg to remove: it is reported, never waited on.
    expect(text).toContain("ROLLBACK FAILED — the opt link does not name 1.80.2 — not guessing which keg to remove");
  });
});

describe("the invalidation marker", () => {
  test("a pending record that cannot be saved after the removal does not throw: the file is gone and the marker only asks once more", async () => {
    const p = { formula: "tailscale", invalidate: ["1.80.2"] } as unknown as Parameters<typeof invalidateRecord>[1];
    const log: string[] = [];
    const removed: string[] = [];
    const ok = await invalidateRecord({ readFile: async () => undefined, host: "host-a", remove: async (x: string) => void removed.push(x), stateDir: "/state.test", log }, p, async () => { throw new Error("ENOSPC"); });
    expect(ok).toBe(true);
    expect(removed).toEqual([recordPath("/state.test", "1.80.2")]);
    expect(log.join("\n")).toContain("could not be saved after the removal (ENOSPC)");
  });
});

describe("pruning older kegs after a pass", () => {
  const P = { formula: "tailscale", full: "tailscale", rack: "/c/Cellar/tailscale", from: "1.78.0", to: "1.80.2", at: "x", beforeRan: false } as unknown as Parameters<typeof pruneOlderKegs>[1];
  /** An env over a scripted cellar: `names` listed, `links` the paths that are symlinks, `real` the realpath answers, `live` the keg brew's links name now. */
  function env(o: { names: string[]; links?: string[]; real?: Record<string, string>; live?: string; cellar?: string; opt?: string | null | "unread"; linked?: string | null; rmRc?: number }) {
    const calls: string[] = [];
    const log: string[] = [];
    const e = {
      brew: "brew", log,
      exec: (async (argv: string[]) => {
        const line = argv.join(" ");
        calls.push(line);
        if (line === "brew --cellar") return { rc: 0, out: `${o.cellar ?? "/c/Cellar"}\n`, err: "" };
        if (line === "brew info --json=v2 tailscale") return { rc: 0, out: JSON.stringify({ formulae: [{ name: "tailscale", full_name: "tailscale", ...((o.linked === undefined ? (o.live ?? "1.80.2") : o.linked) ? { linked_keg: o.linked === undefined ? (o.live ?? "1.80.2") : o.linked } : {}), installed: [{ version: "1.80.2" }, { version: "1.78.0" }] }] }), err: "" };
        if (line === "brew --prefix") return { rc: 0, out: "/c\n", err: "" };
        if (argv[0] === "/bin/rm") return { rc: o.rmRc ?? 0, out: "", err: "" };
        if (argv[0] === "/usr/bin/readlink") return o.opt === "unread" ? { rc: 124, out: "", err: "" } : o.opt === null ? { rc: 1, out: "", err: "" } : { rc: 0, out: `../Cellar/tailscale/${o.opt ?? o.live ?? "1.80.2"}\n`, err: "" };
        return { rc: 0, out: "", err: "" };
      }) as Exec,
      listDir: async () => o.names,
      isDir: async () => true,
      realPath: async (p: string) => o.real?.[p] ?? p,
      isSymlink: async (p: string) => (o.links ?? []).includes(p),
    };
    return { e, calls, log, rm: () => calls.filter((c) => c.startsWith("/bin/rm")) };
  }
  test("only version-shaped names are removed; the verified and the previous keg stay; a README or dotfile is not a keg", async () => {
    const x = env({ names: ["1.70.0", "1.78.0", "1.80.2", "README", ".DS_Store", "1.7.0_1", "x1.2", "1.2.3.bak"] });
    await pruneOlderKegs(x.e, P);
    expect(x.rm()).toEqual(["/bin/rm -rf /c/Cellar/tailscale/1.7.0_1", "/bin/rm -rf /c/Cellar/tailscale/1.70.0"]);
  });
  test("a rack that resolves outside the real Cellar, or not to the package's own directory, removes nothing", async () => {
    const out = env({ names: ["1.70.0"], real: { "/c/Cellar/tailscale": "/elsewhere/tailscale" } });
    await pruneOlderKegs(out.e, P);
    expect(out.rm()).toEqual([]);
    const other = env({ names: ["1.70.0"], real: { "/c/Cellar/tailscale": "/c/Cellar/other" } });
    await pruneOlderKegs(other.e, P);
    expect(other.rm()).toEqual([]);
  });
  test("either link keeps its keg: brew's linked_keg too, and with neither link readable nothing is pruned; a keg newer than the verified one stays and does not stop older ones being pruned", async () => {
    const linked = env({ names: ["1.60.0", "1.62.0"], opt: "1.80.2", linked: "1.62.0" });
    await pruneOlderKegs(linked.e, P);
    expect(linked.rm()).toEqual(["/bin/rm -rf /c/Cellar/tailscale/1.60.0"]);
    const opt = env({ names: ["1.60.0", "1.62.0"], opt: "1.62.0", linked: "1.80.2" });
    await pruneOlderKegs(opt.e, P);
    expect(opt.rm()).toEqual(["/bin/rm -rf /c/Cellar/tailscale/1.60.0"]);
    const none = env({ names: ["1.60.0"], opt: null, linked: null });
    // Said, not silent: the caller flags the result with it.
    expect(await pruneOlderKegs(none.e, P)).toContain("its opt link is missing or names no keg");
    expect(none.rm()).toEqual([]);
    // opt unknown (prefix or link unreadable) while linked_keg names another keg: the keg opt names is unknown, so nothing is pruned.
    const unknownOpt = env({ names: ["1.60.0", "1.62.0"], opt: null, linked: "1.62.0" });
    await pruneOlderKegs(unknownOpt.e, P);
    expect(unknownOpt.rm()).toEqual([]);
    const newer = env({ names: ["1.60.0", "1.90.0"] });
    await pruneOlderKegs(newer.e, P);
    expect(newer.rm()).toEqual(["/bin/rm -rf /c/Cellar/tailscale/1.60.0"]);
  });
  test("the text of a dangling opt link is no installed version: with the directory check the keg must be there", async () => {
    const exec: Exec = async (argv) => {
      const line = argv.join(" ");
      if (line === "brew info --json=v2 tailscale") return { rc: 0, out: JSON.stringify({ formulae: [{ name: "tailscale", full_name: "tailscale", linked_keg: "1.78.0", installed: [{ version: "1.78.0" }] }] }), err: "" };
      if (line === "brew --prefix") return { rc: 0, out: "/c\n", err: "" };
      if (line === "brew --cellar") return { rc: 0, out: "/c/Cellar\n", err: "" };
      if (argv[0] === "/usr/bin/readlink") return { rc: 0, out: "../Cellar/tailscale/1.80.2\n", err: "" };
      return { rc: 1, out: "", err: "" };
    };
    expect((await brewView(exec, "brew", "tailscale"))?.current).toBe("1.80.2");
    expect((await brewView(exec, "brew", "tailscale", { isDir: async (d) => d !== "/c/Cellar/tailscale/1.80.2" }))?.current).toBe("1.78.0");
    // An absolute link target is the path itself, not under opt; the linked_keg fallback needs its directory in the Cellar too.
    const abs: Exec = async (argv) => (argv[0] === "/usr/bin/readlink" ? { rc: 0, out: "/c/Cellar/tailscale/1.80.2\n", err: "" } : exec(argv));
    const seen: string[] = [];
    expect((await brewView(abs, "brew", "tailscale", { isDir: async (d) => (seen.push(d), d === "/c/Cellar/tailscale/1.80.2") }))?.opt).toBe("1.80.2");
    expect(seen[0]).toBe("/c/Cellar/tailscale/1.80.2");
    // A Cellar that is not <prefix>/Cellar (brew says where it is): the kegs there count, and one that brew --cellar does not name does not.
    const elsewhere: Exec = async (argv) => (argv.join(" ") === "brew --cellar" ? { rc: 0, out: "/mnt/Cellar\n", err: "" } : argv[0] === "/usr/bin/readlink" ? { rc: 0, out: "/mnt/Cellar/tailscale/1.80.2\n", err: "" } : exec(argv));
    expect((await brewView(elsewhere, "brew", "tailscale", { isDir: async (d) => d.startsWith("/mnt/Cellar/tailscale/") }))?.current).toBe("1.80.2");
    expect((await brewView(async (argv) => (argv.join(" ") === "brew --cellar" ? { rc: 1, out: "", err: "" } : exec(argv)), "brew", "tailscale", { isDir: async () => true }))?.current).toBeUndefined();
    // Containment: the keg must resolve to <real Cellar>/<package>/<version>; an unreadable prefix loses the opt link, an unreadable Cellar loses every keg.
    const real = (m: Record<string, string>) => async (d: string) => m[d] ?? d;
    expect((await brewView(exec, "brew", "tailscale", { isDir: async () => true, realPath: real({ "/c/Cellar/tailscale/1.80.2": "/elsewhere/1.80.2" }) }))?.opt).toBeUndefined();
    expect((await brewView(exec, "brew", "tailscale", { isDir: async () => true, realPath: real({ "/c/Cellar": "/mnt/Cellar", "/c/Cellar/tailscale/1.80.2": "/mnt/Cellar/tailscale/1.80.2" }) }))?.opt).toBe("1.80.2");
    const noPrefix: Exec = async (argv) => (argv.join(" ") === "brew --prefix" ? { rc: 1, out: "", err: "" } : exec(argv));
    // The opt link needs the prefix; the kegs brew names itself need only the Cellar it reports.
    const np = await brewView(noPrefix, "brew", "tailscale", { isDir: async () => true });
    expect([np?.opt, np?.current]).toEqual([undefined, "1.78.0"]);
    expect((await brewView(noPrefix, "brew", "tailscale"))?.current).toBe("1.78.0");
    const nothing = await brewView(async (argv) => (argv[0] === "/usr/bin/readlink" ? { rc: 1, out: "", err: "" } : exec(argv)), "brew", "tailscale", { isDir: async () => false });
    expect(nothing?.current).toBeUndefined();
  });
  test("a stat or realpath that fails for a reason other than the path not being there says nothing: the opt link is unread, not bad", async () => {
    const exec: Exec = async (argv) => {
      const line = argv.join(" ");
      if (line === "brew info --json=v2 tailscale") return { rc: 0, out: JSON.stringify({ formulae: [{ name: "tailscale", full_name: "tailscale", linked_keg: "1.78.0", installed: [{ version: "1.78.0" }] }] }), err: "" };
      if (line === "brew --prefix") return { rc: 0, out: "/c\n", err: "" };
      if (line === "brew --cellar") return { rc: 0, out: "/c/Cellar\n", err: "" };
      if (argv[0] === "/usr/bin/readlink") return { rc: 0, out: "../Cellar/tailscale/1.78.0\n", err: "" };
      return { rc: 1, out: "", err: "" };
    };
    const eacces = (p: string) => async (d: string) => {
      if (d === p) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return d;
    };
    const denied = await brewView(exec, "brew", "tailscale", { isDir: async () => true, realPath: eacces("/c/Cellar/tailscale/1.78.0") });
    expect(denied?.optState).toBe("unread");
    expect(denied?.opt).toBeUndefined();
    // The same path positively not there (the realpath says so) is a bad link.
    const missing = await brewView(exec, "brew", "tailscale", { isDir: async () => true, realPath: async (d) => (d === "/c/Cellar/tailscale/1.78.0" ? undefined : d) });
    expect(missing?.optState).toBe("bad");
    // A directory check that says it is not one is a bad link too.
    expect((await brewView(exec, "brew", "tailscale", { isDir: async () => false, realPath: async (d) => d }))?.optState).toBe("bad");
    expect((await brewView(exec, "brew", "tailscale", { isDir: async () => true, realPath: async (d) => d }))?.optState).toBe("ok");
  });
  test("readlink exit 1 is a missing link only when the path is looked up again and is not there: a denied parent is unread (through the real filesystem, as /usr/bin/readlink says nothing for either)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "optlink-"));
    try {
      const prefix = join(dir, "pfx");
      mkdirSync(join(prefix, "Cellar", "tailscale", "1.78.0"), { recursive: true });
      // brew's own answers; readlink exits 1 with no message, as the real one does for a missing path, a file, and a mode-000 parent alike.
      const exec: Exec = async (argv) => {
        const line = argv.join(" ");
        if (line === "brew info --json=v2 tailscale") return { rc: 0, out: JSON.stringify({ formulae: [{ name: "tailscale", full_name: "tailscale", linked_keg: "1.78.0", installed: [{ version: "1.78.0" }] }] }), err: "" };
        if (line === "brew --prefix") return { rc: 0, out: `${prefix}\n`, err: "" };
        if (line === "brew --cellar") return { rc: 0, out: `${join(prefix, "Cellar")}\n`, err: "" };
        if (argv[0] === "/usr/bin/readlink") return { rc: 1, out: "", err: "" };
        return { rc: 1, out: "", err: "" };
      };
      const keg = { isDir: realFs.isDir, realPath: realFs.realPath };
      // No opt directory at all: the link is truly missing.
      expect((await brewView(exec, "brew", "tailscale", keg))?.optState).toBe("bad");
      // An opt directory with no link in it: missing too.
      mkdirSync(join(prefix, "opt"));
      expect((await brewView(exec, "brew", "tailscale", keg))?.optState).toBe("bad");
      // A dangling link: readlink would succeed, but a failed one is looked up the same way: missing.
      symlinkSync(join(dir, "nowhere"), join(prefix, "opt", "tailscale"));
      expect((await brewView(exec, "brew", "tailscale", keg))?.optState).toBe("bad");
      rmSync(join(prefix, "opt", "tailscale"));
      // The parent that cannot be looked into: the link may well be there, nothing is known.
      if (process.getuid?.() !== 0) {
        symlinkSync(join(prefix, "Cellar", "tailscale", "1.78.0"), join(prefix, "opt", "tailscale"));
        chmodSync(join(prefix, "opt"), 0);
        const denied = await brewView(exec, "brew", "tailscale", keg);
        expect(denied?.optState).toBe("unread");
        expect(denied?.opt).toBeUndefined();
      }
    } finally {
      // Restored when it was locked; a test that failed before the directory existed must not have its failure hidden by this.
      try {
        chmodSync(join(dir, "pfx", "opt"), 0o700);
      } catch {
        // Nothing was locked.
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("the real realpath answers undefined for a path that is not there (missing, dangling, a file in the way) and throws for one it could not look at", async () => {
    const dir = mkdtempSync(join(tmpdir(), "realpath-"));
    try {
      writeFileSync(join(dir, "file"), "x");
      symlinkSync(join(dir, "nowhere"), join(dir, "dangling"));
      mkdirSync(join(dir, "locked"));
      writeFileSync(join(dir, "locked", "inner"), "x");
      expect(await realFs.realPath!(join(dir, "missing"))).toBeUndefined();
      expect(await realFs.realPath!(join(dir, "dangling"))).toBeUndefined();
      expect(await realFs.realPath!(join(dir, "file", "below"))).toBeUndefined();
      expect(await realFs.realPath!(join(dir, "file"))).toContain("file");
      // Root reads through a mode-0 directory: only a user that is not root can see the failure.
      if (process.getuid?.() !== 0) {
        chmodSync(join(dir, "locked"), 0);
        await expect(realFs.realPath!(join(dir, "locked", "inner"))).rejects.toMatchObject({ code: "EACCES" });
      }
    } finally {
      chmodSync(join(dir, "locked"), 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("a prune that left a keg is said so: an opt link that is unreadable says so, a missing one says that, and an rm that failed is named", async () => {
    expect(await pruneOlderKegs(env({ names: ["1.60.0"], opt: "unread", linked: null }).e, P)).toContain("its opt link could not be read");
    expect(await pruneOlderKegs(env({ names: ["1.60.0"], opt: null, linked: null }).e, P)).toContain("its opt link is missing or names no keg");
    const failed = env({ names: ["1.60.0"], rmRc: 1 });
    expect(await pruneOlderKegs(failed.e, P)).toBe("the older keg 1.60.0 could not be removed (rm rc 1)");
    expect(failed.log.join("\n")).toContain("the older keg 1.60.0 NOT removed (rm FAILED rc 1)");
    expect(await pruneOlderKegs(env({ names: ["1.60.0"] }).e, P)).toBeUndefined();
  });
  test("a symlink in the rack, or an entry that resolves elsewhere, is never removed; neither is the keg brew's links name now", async () => {
    const x = env({ names: ["1.60.0", "1.61.0", "1.62.0"], links: ["/c/Cellar/tailscale/1.60.0"], real: { "/c/Cellar/tailscale/1.61.0": "/etc/1.61.0" } });
    await pruneOlderKegs(x.e, P);
    expect(x.rm()).toEqual(["/bin/rm -rf /c/Cellar/tailscale/1.62.0"]);
    const live = env({ names: ["1.60.0", "1.62.0"], live: "1.62.0" });
    await pruneOlderKegs(live.e, P);
    expect(live.rm()).toEqual(["/bin/rm -rf /c/Cellar/tailscale/1.60.0"]);
  });
});

describe("brewView: a version that is not one path segment names no keg", () => {
  test("a linked_keg of ../../etc is not the keg in use, with or without the opt link", async () => {
    // Fails at src/apply/release-checks.ts inCellar (`real === join(cellar, short, version)`): join() folds the ".." away, so the path equals the Cellar's own folder for that version.
    const view = async (linked: string, installed: string[]) => {
      const exec: Exec = async (argv) => {
        const line = argv.join(" ");
        if (line === "brew info --json=v2 tailscale") return { rc: 0, out: JSON.stringify({ formulae: [{ name: "tailscale", full_name: "tailscale", linked_keg: linked, installed: installed.map((version) => ({ version })) }] }), err: "" };
        if (line === "brew --prefix") return { rc: 0, out: "/c\n", err: "" };
        if (line === "brew --cellar") return { rc: 0, out: "/c/Cellar\n", err: "" };
        return { rc: 1, out: "", err: "" };
      };
      return brewView(exec, "brew", "tailscale", { isDir: async () => true, realPath: async (p) => resolvePath(p) });
    };
    expect((await view("../../etc", ["1.78.0", "1.80.2"]))?.current).toBeUndefined();
    expect((await view("..", ["1.78.0", "1.80.2"]))?.current).toBeUndefined();
    expect((await view("1.80.2", ["1.78.0", "1.80.2"]))?.current).toBe("1.80.2");
  });
});

describe("recordName: two versions never share a file", () => {
  test("lone UTF-16 surrogates are told apart, and every other name is as before", () => {
    // Fails at src/apply/tailscale-sweep.ts recordName (Buffer.from on the whole string): each lone surrogate becomes U+FFFD, so these two names were equal.
    expect(recordName("1.0\uD800")).not.toBe(recordName("1.0\uDC00"));
    expect(recordName("1.0\uD800")).not.toBe(recordName("1.0�"));
    expect(recordName("1.0\uD800x")).not.toBe(recordName("1.0\uD801x"));
    // A pair is one character and keeps its UTF-8 bytes; ASCII and an escaped underscore are unchanged.
    expect(recordName("1.0é")).toBe("1.0_c3_a9.json");
    expect(recordName("1.0\u{1F600}")).toBe("1.0_f0_9f_98_80.json");
    expect(recordName("a_b+1.0-x")).toBe("a_5fb+1.0-x.json");
  });
});

describe("the Tailscale daemon labels are spelled in one place (OUP-701)", () => {
  test("no source file but restart-gate.ts writes one of them out", () => {
    // Fails on: a call site keeping its own copy of the list (a fourth label would then be missed there). The messages build their label names from TAILSCALE_LABELS.
    const root = join(import.meta.dir, "../../src");
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) walk(join(d, e.name));
        else if (e.name.endsWith(".ts")) files.push(join(d, e.name));
      }
    };
    walk(root);
    const own = join(root, "apply/restart-gate.ts");
    // A positive control: the walk found the one file that is allowed to spell the labels, so an empty walk cannot pass.
    expect(files).toContain(own);
    const offenders = files.filter((f) => f !== own && TAILSCALE_LABELS.some((l) => readFileSync(f, "utf8").includes(l)));
    expect(offenders).toEqual([]);
  });
});

// One Mac alone (OUP-725): with no peer named (a one-host tailscaleCanaryOrder) and no custom command, the verify reads its peers from the Peer map of its own `tailscale status --json`.
// The status shape below: Peer, HostName, DNSName, OS, Online, TailscaleIPs, Tags and ExitNodeOption were read from a real `tailscale status --json`; Location and the Mullvad tag and name are NOT in any status read so far and come from the documented form. Names and addresses are made up (documentation ranges).
describe("the verify of a host alone: peers from the status", () => {
  type P = Record<string, unknown>;
  const peer = (name: string, o: P = {}): P => ({ HostName: name, DNSName: `${name}.example.test.`, OS: "linux", Online: true, TailscaleIPs: [addr(name), `2001:db8::${addr(name).split(".").at(-1)}`], Tags: ["tag:server"], ExitNodeOption: false, ...o });
  // 192.0.2.<n>: n from the name's last character code, so every test peer has its own address.
  const addr = (name: string) => `192.0.2.${name.charCodeAt(name.length - 1) - 90}`;
  const status = (peers: unknown, o: P = {}) => JSON.stringify({ BackendState: "Running", Version: "1.80.2-t1a2b3c", Self: { Online: true }, Peer: peers, ...o });
  const mapOf = (list: [string, unknown][]) => Object.fromEntries(list.map(([k, v]) => [`nodekey:${k.padEnd(8, "0")}`, v]));
  const alone = { host: "host-a", state: "/state.test", peers: [] as string[] };
  const harness = (statusOut: string, pings: Record<string, number> = {}) => {
    const ran: string[] = [];
    const logs: string[] = [];
    const writes: [string, string][] = [];
    const removed: string[] = [];
    const run: Run = async (argv) => {
      ran.push(argv.slice(1).join(" "));
      if (argv[1] === "status") return { rc: 0, out: statusOut };
      return { rc: pings[argv.at(-1)!] ?? 1, out: "" };
    };
    return { ran, logs, writes, removed, deps: { run, version: "1.80.2", now: () => new Date("2026-11-27T12:00:00Z"), write: async (_d: string, p: string, t: string) => void writes.push([p, t]), remove: async (p: string) => void removed.push(p), sleep: async () => {}, log: (s: string) => void logs.push(s) } };
  };
  const ping = (a: string) => `ping --c 3 --until-direct=false ${a}`;
  test("an online peer answers: exit 0 and a verified record, the ping going to its Tailscale address", async () => {
    // Fails on: tailscale-verify.ts localReach returning 2 for an empty peer list before the status is read (the old "no peer to ping").
    const h = harness(status(mapOf([["k1", peer("host-x")]])), { [addr("host-x")]: 0 });
    expect(await verify(alone, h.deps)).toBe(0);
    expect(h.ran).toEqual(["status --json", ping(addr("host-x"))]);
    expect(JSON.parse(h.writes[0]![1]).status).toBe("verified");
    expect(h.removed).toEqual([]);
  });
  test("peers that do not answer fail the reach (exit 1, a failed record) after the usual attempts, and at most three are asked each time", async () => {
    // Fails on: the cap of 3 in the pick (PEER_PICK in tailscale-verify.ts), and on a missing `return 1` after the last silent peer.
    const peers = ["host-p", "host-q", "host-r", "host-s", "host-t"].map((n, i) => [`k${i}`, peer(n)] as [string, unknown]);
    const h = harness(status(mapOf(peers)));
    expect(await verify(alone, h.deps)).toBe(1);
    expect(h.ran.filter((c) => c.startsWith("ping")).length).toBe(3 * ATTEMPTS);
    expect(h.ran.filter((c) => c === "status --json").length).toBe(ATTEMPTS);
    expect(JSON.parse(h.writes[0]![1]).status).toBe("failed");
  });
  test("the pick is fixed: the same three peers in the same order whatever order the Peer map lists them in", async () => {
    // Fails on: the sort in the pick (peers ordered by address, not by the map's key order).
    const list = ["host-p", "host-q", "host-r", "host-s", "host-t"].map((n, i) => [`k${i}`, peer(n)] as [string, unknown]);
    const a = harness(status(mapOf(list)));
    const b = harness(status(mapOf([...list].reverse())));
    await verify(alone, a.deps);
    await verify(alone, b.deps);
    const asked = (h: { ran: string[] }) => h.ran.filter((c) => c.startsWith("ping")).slice(0, 3);
    expect(asked(a)).toEqual(asked(b));
    expect(asked(a)).toEqual(["host-p", "host-q", "host-r"].map((n) => ping(addr(n))));
  });
  test("addresses sort as numbers: 192.0.2.9 is taken before 192.0.2.10", async () => {
    // Fails on: `numeric: true` in the sort of pickPeers (as text, "192.0.2.10" sorts before "192.0.2.9" and the third pick would be .9, not .11).
    const ips = ["192.0.2.12", "192.0.2.10", "192.0.2.9", "192.0.2.11"];
    const h = harness(status(mapOf(ips.map((ip, i) => [`k${i}`, peer("host-x", { TailscaleIPs: [ip] })] as [string, unknown]))));
    await verify(alone, h.deps);
    expect(h.ran.filter((c) => c.startsWith("ping")).slice(0, 3)).toEqual(["192.0.2.9", "192.0.2.10", "192.0.2.11"].map(ping));
  });
  test("a peer whose only address is not an address (letters that are hex digits, a short dotted number, a lone colon) is skipped: the status alone decides", async () => {
    // Fails on: the address test of pickPeers (isIP): a character pattern lets "beef", "1.2" and ":" through, they are pinged, silent, and the host rolls back.
    for (const bad of ["beef", "1.2", ":", "1.2.3", "192.0.2.256", "::::"]) {
      const h = harness(status(mapOf([["k1", peer("host-x", { TailscaleIPs: [bad] })]])));
      expect(await verify(alone, h.deps), bad).toBe(0);
      expect(h.ran, bad).toEqual(["status --json"]);
      expect(h.logs.join("\n"), bad).toContain("no peer was asked");
    }
  });
  test("only phones, tablets and a tv online: no peer is asked, the status alone decides (exit 0) and the log says so", async () => {
    // Fails on: the OS filter of the pick (a sleeping phone looks online): with it gone a phone is pinged and, silent, the host rolls back.
    const phones = [["k1", peer("host-p", { OS: "iOS" })], ["k2", peer("host-q", { OS: "android" })], ["k3", peer("host-r", { OS: "tvOS" })], ["k4", peer("host-s", { OS: "iPadOS" })], ["k5", peer("host-t", { OS: "ANDROID" })]] as [string, unknown][];
    const h = harness(status(mapOf(phones)));
    expect(await verify(alone, h.deps)).toBe(0);
    expect(h.ran).toEqual(["status --json"]);
    expect(h.logs.join("\n")).toContain("no peer was asked");
    expect(JSON.parse(h.writes[0]![1]).status).toBe("verified");
  });
  test("no peer online, or no Peer map at all: exit 0 on the status alone with the log line", async () => {
    // Fails on: the "no peer" branch of localReach returning anything but 0 (it was 2 before).
    for (const out of [status(mapOf([["k1", peer("host-x", { Online: false })]])), status({}), status(undefined), status(null), status(["not", "a", "map"])]) {
      const h = harness(out);
      expect(await verify(alone, h.deps)).toBe(0);
      expect(h.ran).toEqual(["status --json"]);
      expect(h.logs.join("\n")).toContain("no peer was asked");
    }
  });
  test("a malformed Peer entry is skipped, never a crash: the good peer is still asked", async () => {
    // Fails on: the entry checks of the pick (a null entry, a non-array address list, a non-string address, an address that is an option such as "-x").
    const bad: [string, unknown][] = [["k0", null], ["k1", "host-z"], ["k2", 7], ["k3", []], ["k4", { OS: "linux", Online: true }], ["k5", peer("host-y", { TailscaleIPs: "192.0.2.1" })], ["k6", peer("host-y", { TailscaleIPs: [] })], ["k7", peer("host-y", { TailscaleIPs: [null, 5, ""] })], ["k8", peer("host-y", { TailscaleIPs: ["-x"] })], ["k9", peer("host-y", { Online: "true" })], ["ka", peer("host-y", { OS: 5 })]];
    const h = harness(status(mapOf([...bad, ["kz", peer("host-x")]])), { [addr("host-x")]: 0 });
    expect(await verify(alone, h.deps)).toBe(0);
    expect(h.ran).toEqual(["status --json", ping(addr("host-x"))]);
  });
  test("a Mullvad exit node is never a peer (it answers pings for anyone): by its location, its tag or its name", async () => {
    // Fails on: the Mullvad test of the pick (three spellings of it).
    const mv = [["k1", peer("host-p", { Location: { Country: "Example" } })], ["k2", peer("host-q", { Tags: ["tag:mullvad-exit-node"] })], ["k3", peer("host-r", { DNSName: "se-sto-wg-001.mullvad.example.test." })]] as [string, unknown][];
    const h = harness(status(mapOf([...mv, ["kz", peer("host-x")]])), { [addr("host-x")]: 0 });
    expect(await verify(alone, h.deps)).toBe(0);
    expect(h.ran).toEqual(["status --json", ping(addr("host-x"))]);
    const only = harness(status(mapOf(mv)));
    expect(await verify(alone, only.deps)).toBe(0);
    expect(only.ran).toEqual(["status --json"]);
  });
  test("the status checks come first and still fail a host alone: stopped backend, offline self, another daemon version, not JSON", async () => {
    // Fails on: the status checks of localReach running after the pick (an alone host with a stopped daemon passed on "no peer").
    for (const out of [status({}, { BackendState: "Stopped" }), status({}, { Self: { Online: false } }), status({}, { Version: "1.78.0" }), "not json"]) {
      const h = harness(out);
      expect(await verify(alone, h.deps)).toBe(1);
      expect(h.ran.every((c) => c === "status --json")).toBe(true);
      expect(JSON.parse(h.writes[0]![1]).status).toBe("failed");
    }
  });
  test("named peers are unchanged: the Peer map is not read, only the named hosts are pinged", async () => {
    // Fails on: the pick running when peers were given (the extra peer in the map would be pinged, or would answer for a silent named one).
    const h = harness(status(mapOf([["k1", peer("host-x")]])), { [addr("host-x")]: 0 });
    expect(await verify({ ...alone, peers: ["host-c"] }, h.deps)).toBe(1);
    expect(h.ran.filter((c) => c.startsWith("ping")).every((c) => c === ping("host-c"))).toBe(true);
    expect(h.ran.some((c) => c.includes(addr("host-x")))).toBe(false);
  });
  test("a custom command decides alone: no status, no Peer map", async () => {
    // Fails on: the pick running before the custom command (a custom verify of a host alone must not read the status).
    const h = harness(status({}));
    const deps = { ...h.deps, run: (async (argv: string[]) => (h.ran.push(argv.join(" ")), { rc: 0, out: "" })) as Run };
    expect(await verify({ ...alone, custom: ["/x/own-verify"] }, deps)).toBe(0);
    expect(h.ran).toEqual(["/x/own-verify"]);
  });
  test("the longest run with three peers stays below the release check's 600 s", () => {
    // Fails on: maxVerifyMs, or PEER_PICK above 3 (the pick's cap, which this bound is computed for).
    expect(PEER_PICK).toBe(3);
    expect(maxVerifyMs(PEER_PICK)).toBe(SETTLE_MS + ATTEMPTS * (STATUS_TIMEOUT_MS + 3 * PING_TIMEOUT_MS + 4 * (KILL_GRACE_MS + 1_000)) + (ATTEMPTS - 1) * RETRY_WAIT_MS);
    expect(maxVerifyMs(PEER_PICK)).toBe(406_000);
    expect(maxVerifyMs(PEER_PICK)).toBeLessThan(600_000);
    const c = parseApplyConfig(cfg({ stateDir: "/state.test", host: "host-a", tailscaleCanaryOrder: ["host-a"] }), "host-a");
    expect(c.releaseChecks!.find((r) => r.formula === "tailscale")!.timeoutSec).toBe(600);
  });
  test("a list of one host is valid: its built-in check is given no peer, and parses to none", () => {
    const c = parseApplyConfig(cfg({ stateDir: "/state.test", host: "host-a", tailscaleCanaryOrder: ["host-a"] }), "host-a");
    const check = c.releaseChecks!.find((r) => r.formula === "tailscale")!;
    expect(check.command.slice(2)).toEqual(["--host", "host-a", "--state", "/state.test", "--peers", ""]);
    expect(parseArgs(check.command.slice(2))).toEqual({ host: "host-a", state: "/state.test", peers: [] });
  });
});
