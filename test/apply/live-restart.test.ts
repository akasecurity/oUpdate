// liveRestartPid: which root restart process still running holds a release check's owner restarts, its after and the stop path's after.
import { describe, expect, test } from "bun:test";
import { liveRestartPid, noteHelper, ownerArgvKey, ownerArgvs, seedHelpers, waiterHolders, WAITER_WITHHELD_RUNS } from "../../src/apply/run-ctx.ts";
import { loadHelperSeeds, saveHelperSeeds, type SeedFs, type SeedWithheld } from "../../src/apply/helper-seeds.ts";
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

describe("helper seeds: a helper of a package with no pending record, kept between runs", () => {
  const FILE = "/state/helper-seeds.json";
  const memory = (init: Record<string, string> = {}) => {
    const files = new Map(Object.entries(init));
    const fs: SeedFs = {
      exists: async (p) => files.has(p),
      readFile: async (p) => files.get(p),
      writeFile: async (p, t) => void files.set(p, t),
      remove: async (p) => void files.delete(p),
    };
    return { files, fs };
  };
  const never = () => false;
  test("saved with its start time, then loaded by the next run's map", async () => {
    // Fails on: the `running.set` of loadHelperSeeds (helper-seeds.ts): the next run would start a second helper.
    const c = await child();
    try {
      const m = memory();
      expect(await saveHelperSeeds(m.fs, FILE, new Map([["gadget", c.pid]]), () => START, never)).toBe(true);
      expect(JSON.parse(m.files.get(FILE)!)).toEqual({ gadget: { pid: c.pid, started: START } });
      const next = new Map<string, number>();
      await loadHelperSeeds(m.fs, FILE, next, () => START);
      expect(next.get("gadget")).toBe(c.pid);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("a reused pid (another start time) holds nothing", async () => {
    // Fails on: the start time comparison in loadHelperSeeds (`now === s.started`).
    const c = await child();
    try {
      const m = memory({ [FILE]: JSON.stringify({ gadget: { pid: c.pid, started: START } }) });
      const next = new Map<string, number>();
      await loadHelperSeeds(m.fs, FILE, next, () => "Sun Dec  6 01:00:00 2026");
      expect(next.size).toBe(0);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("a package whose pending record carries its helper, and a helper that has ended, are not saved; the file goes when none is left", async () => {
    // Fails on: the `covered(key)` and `groupAlive(pid)` skips of saveHelperSeeds, and the remove of an empty file.
    const live = await child();
    const dead = await child();
    dead.kill("SIGKILL");
    await dead.exited;
    try {
      const m = memory({ [FILE]: JSON.stringify({ old: { pid: dead.pid, started: START } }) });
      await saveHelperSeeds(m.fs, FILE, new Map([["gadget", live.pid], ["covered", live.pid], ["gone", dead.pid]]), () => START, (k) => k === "covered");
      expect(Object.keys(JSON.parse(m.files.get(FILE)!))).toEqual(["gadget"]);
      await saveHelperSeeds(m.fs, FILE, new Map([["gone", dead.pid]]), () => START, never);
      expect(m.files.has(FILE)).toBe(false);
    } finally {
      live.kill("SIGKILL");
      await live.exited;
    }
  });
  test("an alive helper whose start time cannot be read keeps the entry the file has", async () => {
    // Fails on: the `had[key]?.pid === pid` keep in saveHelperSeeds.
    const c = await child();
    try {
      const m = memory({ [FILE]: JSON.stringify({ gadget: { pid: c.pid, started: START } }) });
      expect(await saveHelperSeeds(m.fs, FILE, new Map([["gadget", c.pid]]), () => undefined, never)).toBe(false);
      expect(JSON.parse(m.files.get(FILE)!).gadget.started).toBe(START);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("a seed-only helper holds the waiter for WAITER_WITHHELD_RUNS counted runs, then no more; a new pid starts again", async () => {
    // Fails on: the `seedWithheld(...) >= WAITER_WITHHELD_RUNS` skip in waiterHolders (a hung seed-only helper would hold the waiter every run), and on the pid match in seedWithheld.
    const c = await child();
    try {
      const running = new Map([["gadget", c.pid]]);
      for (const n of [0, 1, WAITER_WITHHELD_RUNS - 1]) expect(waiterHolders(running, [], new Map([["gadget", { pid: c.pid, n }]])).map((h) => h.pid)).toEqual([c.pid]);
      expect(waiterHolders(running, [], new Map([["gadget", { pid: c.pid, n: WAITER_WITHHELD_RUNS }]]))).toEqual([]);
      expect(waiterHolders(running, [], new Map([["gadget", { pid: c.pid + 1, n: WAITER_WITHHELD_RUNS }]])).map((h) => h.pid)).toEqual([c.pid]);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("the count is saved with the seed and loaded back for the same process only", async () => {
    // Fails on: the `withheld` written by saveHelperSeeds and read by loadHelperSeeds (the count would restart at 0 every run).
    const c = await child();
    try {
      const m = memory();
      await saveHelperSeeds(m.fs, FILE, new Map([["gadget", c.pid]]), () => START, never, new Map([["gadget", { pid: c.pid, n: 2 }]]));
      expect(JSON.parse(m.files.get(FILE)!).gadget.withheld).toBe(2);
      const counts: SeedWithheld = new Map();
      await loadHelperSeeds(m.fs, FILE, new Map(), () => START, counts);
      expect(counts.get("gadget")).toEqual({ pid: c.pid, n: 2 });
      // Another process under the same key: the old count is not its count.
      await saveHelperSeeds(m.fs, FILE, new Map([["gadget", c.pid]]), () => START, never, new Map([["gadget", { pid: c.pid + 1, n: 2 }]]));
      expect(JSON.parse(m.files.get(FILE)!).gadget.withheld).toBeUndefined();
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("an unreadable file is named in the log and replaced by the next save, or removed when nothing is left", async () => {
    // Fails on: the log line in loadHelperSeeds, and the `parsed !== undefined` keep-as-is in saveHelperSeeds (the file stayed garbage for ever).
    const c = await child();
    try {
      const m = memory({ [FILE]: "{not json" });
      const log: string[] = [];
      await loadHelperSeeds(m.fs, FILE, new Map(), () => START, undefined, log);
      expect(log.length).toBe(1);
      expect(log[0]).toContain(FILE);
      expect(await saveHelperSeeds(m.fs, FILE, new Map([["gadget", c.pid]]), () => START, never)).toBe(true);
      expect(JSON.parse(m.files.get(FILE)!)).toEqual({ gadget: { pid: c.pid, started: START } });
      const gone = memory({ [FILE]: "{not json" });
      await saveHelperSeeds(gone.fs, FILE, new Map(), () => START, never);
      expect(gone.files.has(FILE)).toBe(false);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
});

