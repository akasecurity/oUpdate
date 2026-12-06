// liveRestartPid: which root restart process still running holds a release check's owner restarts, its after and the stop path's after.
import { describe, expect, test } from "bun:test";
import { liveRestartPid, noteHelper, ownerArgvKey, ownerArgvs, seedHelpers, waiterHolders, WAITER_WITHHELD_RUNS } from "../../src/apply/run-ctx.ts";
import type { PendingCheck } from "../../src/apply/release-checks.ts";

const ARGV = ["/usr/bin/sudo", "-n", "/usr/local/sbin/restart-helper", "svc"];

async function child() {
  return Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
}

describe("liveRestartPid", () => {
  test("the formula's own helper, by package name, bare or tap-qualified", async () => {
    const c = await child();
    try {
      expect(liveRestartPid(new Map([["gadget", c.pid]]), "example/tap/gadget")).toBe(c.pid);
      expect(liveRestartPid(new Map([["gadget", c.pid]]), "gadget")).toBe(c.pid);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("another package's helper does not hold this formula", async () => {
    // Mutant caught: matching every key (a helper for an unrelated package holding every check).
    const c = await child();
    try {
      expect(liveRestartPid(new Map([["other", c.pid]]), "example/tap/gadget")).toBeUndefined();
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("a running owner argv restart holds a check whose owners it covers, and no other", async () => {
    // Mutants caught: the argv scope dropped (an unrelated check's owner restart held, ended or reported with a false cause); the argv key not read.
    const c = await child();
    try {
      const running = new Map([[ownerArgvKey(ARGV), c.pid]]);
      expect(liveRestartPid(running, "example/tap/zeta", [ARGV])).toBe(c.pid);
      expect(liveRestartPid(running, "example/tap/zeta", [])).toBeUndefined();
      expect(liveRestartPid(running, "example/tap/zeta", [["/usr/bin/sudo", "-n", "/usr/local/sbin/restart-helper", "other"]])).toBeUndefined();
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("a process that has exited holds nothing", async () => {
    const c = await child();
    c.kill("SIGKILL");
    await c.exited;
    expect(liveRestartPid(new Map([["gadget", c.pid], [ownerArgvKey(ARGV), c.pid]]), "gadget", [ARGV])).toBeUndefined();
  });
});

describe("ownerArgvs", () => {
  test("the argv a glob entry gives each label, once; kickstart, bootstrap and unmatched labels give none", () => {
    const owners = [{ match: "com.example.svc-*", restart: ARGV }, { match: "org.kick", restart: "kickstart" as const }, { match: "org.boot", restart: { bootstrap: "/p.plist" } }];
    expect(ownerArgvs(owners, ["com.example.svc-a", "com.example.svc-b", "org.kick", "org.boot", "org.none"])).toEqual([ARGV]);
    expect(ownerArgvs(undefined, ["x"])).toEqual([]);
  });
});

const rec = (over: Partial<PendingCheck> = {}): PendingCheck => ({ formula: "example/tap/gadget", full: "example/tap/gadget", rack: "/c/gadget", from: "1", beforeRan: true, at: "t", ...over });
const START = "Sat Dec  5 22:00:00 2026";

describe("seedHelpers", () => {
  test("a recorded helper that is still running with the recorded start time holds the formula for this run", async () => {
    // Fails on: the `running.set` of seedHelpers (run-ctx.ts): the next run would restart beside the helper.
    const c = await child();
    try {
      const running = new Map<string, number>();
      seedHelpers([rec({ helperPid: c.pid, helperStarted: START })], running, () => START);
      expect(running.get("gadget")).toBe(c.pid);
      expect(liveRestartPid(running, "example/tap/gadget")).toBe(c.pid);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("a live pid with another start time is a reused pid, not the helper", async () => {
    // Fails on: the start time comparison in seedHelpers (`=== p.helperStarted`): a reused pid would hold the formula.
    const c = await child();
    try {
      const running = new Map<string, number>();
      seedHelpers([rec({ helperPid: c.pid, helperStarted: START })], running, () => "Sun Dec  6 01:00:00 2026");
      expect(running.size).toBe(0);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("a live group whose leader's start time cannot be read still holds; a record with no start time holds nothing", async () => {
    // Fails on: the `now === undefined` hold in seedHelpers (a leader that exited leaves its group running) and the helperStarted guard.
    const c = await child();
    try {
      const running = new Map<string, number>();
      seedHelpers([rec({ helperPid: c.pid })], running, () => undefined);
      expect(running.size).toBe(0);
      seedHelpers([rec({ helperPid: c.pid, helperStarted: START })], running, () => undefined);
      expect(running.get("gadget")).toBe(c.pid);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("a helper that has exited holds nothing", async () => {
    // Fails on: the groupAlive check in seedHelpers.
    const c = await child();
    c.kill("SIGKILL");
    await c.exited;
    const running = new Map<string, number>();
    seedHelpers([rec({ helperPid: c.pid, helperStarted: START })], running, () => START);
    expect(running.size).toBe(0);
  });
});

describe("noteHelper", () => {
  test("a running helper is put on the record with its start time; unchanged, the record is not rewritten", async () => {
    // Fails on: the field assignments in noteHelper and the `return false` for an unchanged record.
    const c = await child();
    try {
      const p = rec();
      const running = new Map([["gadget", c.pid]]);
      expect(noteHelper(p, running, () => START)).toBe(true);
      expect(p.helperPid).toBe(c.pid);
      expect(p.helperStarted).toBe(START);
      expect(noteHelper(p, running, () => START)).toBe(false);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("a live helper with no readable start time leaves the record as it is", async () => {
    // Fails on: the `started === undefined && p.helperPid === pid` return in noteHelper (the record would lose a helper whose group still runs).
    const c = await child();
    try {
      const p = rec({ helperPid: c.pid, helperStarted: START });
      expect(noteHelper(p, new Map([["gadget", c.pid]]), () => undefined)).toBe(false);
      expect(p.helperPid).toBe(c.pid);
      expect(p.helperStarted).toBe(START);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("a helper that has ended is taken off the record; a record that names none is left alone", async () => {
    // Fails on: the `delete` branch of noteHelper (a finished helper's pid would stay on the record).
    const c = await child();
    c.kill("SIGKILL");
    await c.exited;
    const p = rec({ helperPid: c.pid, helperStarted: START });
    expect(noteHelper(p, new Map([["gadget", c.pid]]), () => START)).toBe(true);
    expect(p.helperPid).toBeUndefined();
    expect(p.helperStarted).toBeUndefined();
    expect(noteHelper(p, new Map(), () => START)).toBe(false);
  });
});

describe("waiterHolders", () => {
  test("a live helper whose record has held the waiter fewer than the limit holds it; at the limit it does not", async () => {
    // Fails on: the `>= WAITER_WITHHELD_RUNS` skip in waiterHolders (a helper stuck for ever would hold the waiter every run), and on `>` (one run too many).
    const c = await child();
    try {
      const running = new Map([["gadget", c.pid]]);
      for (const n of [0, 1, WAITER_WITHHELD_RUNS - 1]) expect(waiterHolders(running, [rec({ helperPid: c.pid, waiterWithheld: n })]).map((h) => h.pid)).toEqual([c.pid]);
      expect(waiterHolders(running, [rec({ helperPid: c.pid, waiterWithheld: WAITER_WITHHELD_RUNS })])).toEqual([]);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("a live helper no record keeps holds the waiter, and a helper that has ended holds nothing", async () => {
    // Fails on: the `record &&` in the skip (an unrecorded helper would never hold), and on dropping the groupAlive test.
    const c = await child();
    const dead = await child();
    dead.kill("SIGKILL");
    await dead.exited;
    try {
      expect(waiterHolders(new Map([["gadget", c.pid]]), []).map((h) => h.pid)).toEqual([c.pid]);
      expect(waiterHolders(new Map([["gadget", dead.pid]]), [rec({ helperPid: dead.pid })])).toEqual([]);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("a count belongs to its own helper: another pid on the record starts from none", async () => {
    // Fails on: the `p.helperPid === pid` match in waiterHolders, and the `delete p.waiterWithheld` of noteHelper for a new pid.
    const c = await child();
    try {
      expect(waiterHolders(new Map([["gadget", c.pid]]), [rec({ helperPid: c.pid + 1, waiterWithheld: WAITER_WITHHELD_RUNS })]).map((h) => h.pid)).toEqual([c.pid]);
      const p = rec({ helperPid: c.pid + 1, helperStarted: START, waiterWithheld: 2 });
      noteHelper(p, new Map([["gadget", c.pid]]), () => START);
      expect(p.waiterWithheld).toBeUndefined();
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
});
