// liveRestartPid: which root restart process still running holds a release check's owner restarts, its after and the stop path's after.
import { describe, expect, test } from "bun:test";
import { helperStartTime, liveRestartPid, noteHelper, ownerArgvKey, ownerArgvs, seedHelpers, waiterHolders, WAITER_WITHHELD_RUNS } from "../../src/apply/run-ctx.ts";
import { loadHelperSeeds, saveHelperSeeds, type SeedFs, type SeedWithheld } from "../../src/apply/helper-seeds.ts";
import { realReleaseLock, realTakeLock } from "../../src/apply/owner-waiter.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  test("a helper under the versioned or unversioned name of the formula holds it, another service's does not", async () => {
    // Fails on: the exact `running?.get(key)` in liveRestartPid (run-ctx.ts): the key `postgresql` finds nothing for the formula `postgresql@16`.
    const c = await child();
    try {
      expect(liveRestartPid(new Map([["postgresql", c.pid]]), "postgresql@16")).toBe(c.pid);
      expect(liveRestartPid(new Map([["postgresql@16", c.pid]]), "example/tap/postgresql")).toBe(c.pid);
      expect(liveRestartPid(new Map([["postgres-tools", c.pid]]), "postgresql@16")).toBeUndefined();
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("owner argv keys hold only their own argv: two ssh restarts to different hosts, or of postgresql@14 and @16, hold nothing of each other", async () => {
    // Fails on: the same-base match in liveHelperFor (exec.ts) applied to a key that is no formula name: the cut at the first `@` makes both ssh argv keys one base.
    const c = await child();
    try {
      const a = ["ssh", "root@hostA", "restart", "svc"];
      const b = ["ssh", "root@hostB", "restart", "svc"];
      expect(liveRestartPid(new Map([[ownerArgvKey(a), c.pid]]), "gadget", [b])).toBeUndefined();
      expect(liveRestartPid(new Map([[ownerArgvKey(a), c.pid]]), "gadget", [a])).toBe(c.pid);
      const v14 = ["/usr/local/sbin/restart-helper", "postgresql@14"];
      const v16 = ["/usr/local/sbin/restart-helper", "postgresql@16"];
      expect(liveRestartPid(new Map([[ownerArgvKey(v14), c.pid]]), "gadget", [v16])).toBeUndefined();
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
const START = "Sat Dec  5 22:00:00 2026 UTC";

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
  test("a record written in one zone still holds the live helper when the next run reads in another", async () => {
    // Fails on: the start time the callers record and compare (run-ctx.ts helperStartTime): local `ps` text differs per zone, so a zone change dropped the hold.
    const c = await child();
    const zone = process.env.TZ;
    try {
      process.env.TZ = "America/New_York";
      const p = rec();
      expect(noteHelper(p, new Map([["gadget", c.pid]]), helperStartTime)).toBe(true);
      expect(p.helperStarted).toMatch(/ UTC$/);
      process.env.TZ = "Asia/Tokyo";
      const running = new Map<string, number>();
      seedHelpers([p], running, helperStartTime);
      expect(running.get("gadget")).toBe(c.pid);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("a record in the older local form holds while its group lives, whatever zone reads it", async () => {
    // Fails on: the HELPER_UTC check in seedHelpers: an old record's local text can never equal the UTC reading, so its hold was dropped.
    const c = await child();
    try {
      const running = new Map<string, number>();
      seedHelpers([rec({ helperPid: c.pid, helperStarted: "Mon Dec  7 10:24:25 2026" })], running, helperStartTime);
      expect(running.get("gadget")).toBe(c.pid);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("a record in the older local form whose group is dead holds nothing, and a live seed under the same key still holds", async () => {
    // Fails on: the `groupAlive` guard of the older-form clause in seedHelpers (run-ctx.ts): a dead pid entered the map, so the live seed under its key was skipped and nothing held.
    const dead = await child();
    dead.kill("SIGKILL");
    await dead.exited;
    const live = await child();
    try {
      const running = new Map<string, number>();
      seedHelpers([rec({ helperPid: dead.pid, helperStarted: "Mon Dec  7 10:24:25 2026" })], running, helperStartTime);
      expect(running.size).toBe(0);
      const FILE = "/state/helper-seeds.json";
      const files = new Map([[FILE, JSON.stringify({ gadget: { pid: live.pid, startedUtc: START } })]]);
      const fs: SeedFs = { exists: async (p) => files.has(p), readFile: async (p) => files.get(p), writeFile: async (p, t) => void files.set(p, t), remove: async (p) => void files.delete(p) };
      await loadHelperSeeds(fs, FILE, running, () => START);
      expect(running.get("gadget")).toBe(live.pid);
    } finally {
      live.kill("SIGKILL");
      await live.exited;
    }
  });
  test("a live pid with another start time is a reused pid, not the helper", async () => {
    // Fails on: the start time comparison in seedHelpers (`=== p.helperStarted`): a reused pid would hold the formula.
    const c = await child();
    try {
      const running = new Map<string, number>();
      seedHelpers([rec({ helperPid: c.pid, helperStarted: START })], running, () => "Sun Dec  6 01:00:00 2026 UTC");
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
  test("a helper recorded under the other name of the formula is put on the record, and kept when it is still the one running", async () => {
    // Fails on: the exact `running.get(last(p.formula))` in noteHelper (run-ctx.ts): the key `postgresql` finds nothing for `postgresql@16`, and the record's helper is wiped.
    const c = await child();
    try {
      const p = rec({ formula: "postgresql@16" });
      const running = new Map([["postgresql", c.pid]]);
      expect(noteHelper(p, running, () => START)).toBe(true);
      expect(p.helperPid).toBe(c.pid);
      expect(noteHelper(p, running, () => START)).toBe(false);
      expect(p.helperPid).toBe(c.pid);
      expect(p.helperStarted).toBe(START);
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
  test("two saves in one read-write window keep both helpers", async () => {
    // Fails on: the lock around the read and the write in saveHelperSeeds (helper-seeds.ts): both saves read the empty file, and the second write dropped the first's entry.
    const a = await child();
    const b = await child();
    const dir = mkdtempSync(join(tmpdir(), "seeds-"));
    try {
      const file = join(dir, "helper-seeds.json");
      const m = memory();
      const slow: SeedFs = { ...m.fs, readFile: async (p) => {
        const t = await m.fs.readFile(p);
        await new Promise((r) => setTimeout(r, 20));
        return t;
      } };
      const lock = { take: realTakeLock, release: realReleaseLock };
      await Promise.all([
        saveHelperSeeds(slow, file, new Map([["gadget-a", a.pid]]), () => START, never, undefined, lock),
        saveHelperSeeds(slow, file, new Map([["gadget-b", b.pid]]), () => START, never, undefined, lock),
      ]);
      expect(Object.keys(JSON.parse(m.files.get(file)!)).sort()).toEqual(["gadget-a", "gadget-b"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      for (const c of [a, b]) {
        c.kill("SIGKILL");
        await c.exited;
      }
    }
  });
  test("saved with its start time, then loaded by the next run's map", async () => {
    // Fails on: the `running.set` of loadHelperSeeds (helper-seeds.ts): the next run would start a second helper.
    const c = await child();
    try {
      const m = memory();
      expect(await saveHelperSeeds(m.fs, FILE, new Map([["gadget", c.pid]]), () => START, never)).toBe(true);
      expect(JSON.parse(m.files.get(FILE)!)).toEqual({ gadget: { pid: c.pid, startedUtc: START } });
      const next = new Map<string, number>();
      await loadHelperSeeds(m.fs, FILE, next, () => START);
      expect(next.get("gadget")).toBe(c.pid);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("a reused pid (another start time) holds nothing", async () => {
    // Fails on: the start time comparison in loadHelperSeeds (`now === s.startedUtc`).
    const c = await child();
    try {
      const m = memory({ [FILE]: JSON.stringify({ gadget: { pid: c.pid, startedUtc: START } }) });
      const next = new Map<string, number>();
      await loadHelperSeeds(m.fs, FILE, next, () => "Sun Dec  6 01:00:00 2026");
      expect(next.size).toBe(0);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  const ARGV = ["/usr/local/sbin/restart-owner", "gui/501/org.example.serving"];
  test("an owner argv restart is saved with its start time and loaded by the next run, which then finds it for that owner's argv", async () => {
    // Fails on: the owner-argv acceptance in parse (helper-seeds.ts): the key is dropped on load, the next run holds nothing and restarts the owner beside the live process.
    const c = await child();
    try {
      const m = memory();
      const key = ownerArgvKey(ARGV);
      expect(await saveHelperSeeds(m.fs, FILE, new Map([[key, c.pid]]), () => START, never)).toBe(true);
      const next = new Map<string, number>();
      await loadHelperSeeds(m.fs, FILE, next, () => START);
      expect(next.get(key)).toBe(c.pid);
      expect(liveRestartPid(next, "gadget", [ARGV])).toBe(c.pid);
      expect(liveRestartPid(next, "gadget", [["/usr/local/sbin/restart-owner", "gui/501/org.example.other"]])).toBeUndefined();
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("the longest argv the config takes (64 entries of 4096 quote characters) is saved and loaded", async () => {
    // Fails on: MAX_OWNER_ARGV_KEY (helper-seeds.ts): a lower bound drops a long valid argv, and the next run restarts the owner beside the live process.
    const c = await child();
    try {
      const argv = ["/usr/local/sbin/restart-owner", ...Array.from({ length: 63 }, () => '"'.repeat(4096))];
      const key = ownerArgvKey(argv);
      const m = memory();
      expect(await saveHelperSeeds(m.fs, FILE, new Map([[key, c.pid]]), () => START, never)).toBe(true);
      const next = new Map<string, number>();
      await loadHelperSeeds(m.fs, FILE, next, () => START);
      expect(liveRestartPid(next, "gadget", [argv])).toBe(c.pid);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("an owner argv entry whose pid was reused (another start time), or whose process has ended, holds nothing", async () => {
    // Fails on: the start time comparison and the groupAlive check in loadHelperSeeds: a recycled or dead pid would hold the owner's restart.
    const live = await child();
    const dead = await child();
    dead.kill("SIGKILL");
    await dead.exited;
    try {
      const key = ownerArgvKey(ARGV);
      const key2 = ownerArgvKey([...ARGV, "second"]);
      const m = memory({ [FILE]: JSON.stringify({ [key]: { pid: live.pid, startedUtc: START }, [key2]: { pid: dead.pid, startedUtc: START } }) });
      const next = new Map<string, number>();
      await loadHelperSeeds(m.fs, FILE, next, () => "Sun Dec  6 01:00:00 2026");
      expect(next.size).toBe(0);
      const same = new Map<string, number>();
      await loadHelperSeeds(m.fs, FILE, same, () => START);
      expect([...same.keys()]).toEqual([key]);
    } finally {
      live.kill("SIGKILL");
      await live.exited;
    }
  });
  for (const [why, key] of [
    ["no JSON after the prefix", "owner restart argv "],
    ["JSON that is not an array", `owner restart argv ${JSON.stringify({ a: 1 })}`],
    ["a malformed array", 'owner restart argv ["/bin/x", '],
    ["an empty array", "owner restart argv []"],
    ["a non-string element", `owner restart argv ${JSON.stringify(["/bin/x", 5])}`],
    ["an oversized key", `owner restart argv ${JSON.stringify(["/bin/x", "a".repeat(1_700_000)])}`],
    ["another prefix", `owner restart argvs ${JSON.stringify(["/bin/x"])}`],
  ] as const) {
    test(`a seed key with ${why} is not loaded`, async () => {
      // Fails on: isOwnerArgvKey (helper-seeds.ts): a stale or hand-edited key would hold a restart for as long as its process lives.
      const c = await child();
      try {
        const m = memory({ [FILE]: JSON.stringify({ [key]: { pid: c.pid } }) });
        const next = new Map<string, number>();
        await loadHelperSeeds(m.fs, FILE, next, () => START);
        expect(next.size).toBe(0);
      } finally {
        c.kill("SIGKILL");
        await c.exited;
      }
    });
  }
  test("a package whose pending record carries its helper, and a helper that has ended, are not saved; the file goes when none is left", async () => {
    // Fails on: the `covered(key)` and `groupAlive(pid)` skips of saveHelperSeeds, and the remove of an empty file.
    const live = await child();
    const dead = await child();
    dead.kill("SIGKILL");
    await dead.exited;
    try {
      const m = memory({ [FILE]: JSON.stringify({ old: { pid: dead.pid, startedUtc: START } }) });
      await saveHelperSeeds(m.fs, FILE, new Map([["gadget", live.pid], ["covered", live.pid], ["gone", dead.pid]]), () => START, (k) => k === "covered");
      expect(Object.keys(JSON.parse(m.files.get(FILE)!))).toEqual(["gadget"]);
      // The helper in the file ends: nothing is left, the file goes.
      live.kill("SIGKILL");
      await live.exited;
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
      const m = memory({ [FILE]: JSON.stringify({ gadget: { pid: c.pid, startedUtc: START } }) });
      expect(await saveHelperSeeds(m.fs, FILE, new Map([["gadget", c.pid]]), () => undefined, never)).toBe(false);
      expect(JSON.parse(m.files.get(FILE)!).gadget.startedUtc).toBe(START);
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
      expect(JSON.parse(m.files.get(FILE)!)).toEqual({ gadget: { pid: c.pid, startedUtc: START } });
      const gone = memory({ [FILE]: "{not json" });
      await saveHelperSeeds(gone.fs, FILE, new Map(), () => START, never);
      expect(gone.files.has(FILE)).toBe(false);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("(a) a save keeps the entry another run wrote for a helper that still runs", async () => {
    // Fails on: saveHelperSeeds writing only this run's map (a second run's file overwrote the first's entry).
    const mine = await child();
    const theirs = await child();
    try {
      const m = memory({ [FILE]: JSON.stringify({ other: { pid: theirs.pid, startedUtc: START } }) });
      await saveHelperSeeds(m.fs, FILE, new Map([["gadget", mine.pid]]), () => START, never);
      expect(Object.keys(JSON.parse(m.files.get(FILE)!)).sort()).toEqual(["gadget", "other"]);
    } finally {
      for (const c of [mine, theirs]) {
        c.kill("SIGKILL");
        await c.exited;
      }
    }
  });
  test("(a) this run's helper for a package has ended and another run's live helper is in the file: the file's entry stays", async () => {
    // Fails on: `!running.has(key)` in the merge of saveHelperSeeds: the key is in this run's map (its own pid dead), so the other run's live entry was dropped.
    const mine = await child();
    const theirs = await child();
    try {
      const deadPid = mine.pid;
      mine.kill("SIGKILL");
      await mine.exited;
      const m = memory({ [FILE]: JSON.stringify({ gadget: { pid: theirs.pid, startedUtc: START } }) });
      await saveHelperSeeds(m.fs, FILE, new Map([["gadget", deadPid]]), () => START, never);
      expect(JSON.parse(m.files.get(FILE)!)).toEqual({ gadget: { pid: theirs.pid, startedUtc: START } });
    } finally {
      theirs.kill("SIGKILL");
      await theirs.exited;
    }
  });
  test("(a) another run's entry for a package a pending record now carries is not kept", async () => {
    // Fails on: the `!covered(key)` of the merge in saveHelperSeeds (the record and the file would both name the helper).
    const theirs = await child();
    try {
      const m = memory({ [FILE]: JSON.stringify({ other: { pid: theirs.pid, startedUtc: START } }) });
      expect(await saveHelperSeeds(m.fs, FILE, new Map(), () => START, (key) => key === "other")).toBe(true);
      expect(m.files.has(FILE)).toBe(false);
    } finally {
      theirs.kill("SIGKILL");
      await theirs.exited;
    }
  });
  test("(c) a live helper whose start time cannot be read is saved, and loaded back", async () => {
    // Fails on: the save of an entry with no start time (the helper was dropped at save).
    const c = await child();
    try {
      const m = memory();
      await saveHelperSeeds(m.fs, FILE, new Map([["gadget", c.pid]]), () => undefined, never);
      const next = new Map<string, number>();
      await loadHelperSeeds(m.fs, FILE, next, () => undefined);
      expect(next.get("gadget")).toBe(c.pid);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("(c) a saved start time that cannot be read at load still holds while the group lives", async () => {
    const c = await child();
    try {
      const m = memory({ [FILE]: JSON.stringify({ gadget: { pid: c.pid, startedUtc: START } }) });
      const next = new Map<string, number>();
      await loadHelperSeeds(m.fs, FILE, next, () => undefined);
      expect(next.get("gadget")).toBe(c.pid);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("(d) the start time read for a process is the same whatever time zone the reading run has", async () => {
    // Fails on: a start time in local time (`ps -o lstart=` follows the run's TZ): a run in another zone found the same process "reused".
    const c = await child();
    try {
      const mod = new URL("../../src/apply/owner-waiter.ts", import.meta.url).pathname;
      const read = (tz: string) =>
        Bun.spawnSync([process.execPath, "-e", `import { psStartTimeUtc as f } from ${JSON.stringify(mod)}; console.log(f(${c.pid}))`], { env: { ...process.env, TZ: tz }, stdout: "pipe" }).stdout.toString().trim();
      const a = read("Pacific/Honolulu");
      expect(a).not.toBe("");
      expect(read("Asia/Tokyo")).toBe(a);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("(e) a saved key that is no package name is not loaded", async () => {
    // Fails on: no key check in loadHelperSeeds (a key of the file is a name only run.ts's own map should hold).
    const c = await child();
    try {
      const m = memory({ [FILE]: JSON.stringify({ "bad key; x": { pid: c.pid, startedUtc: START }, "owner restart argv not-json": { pid: c.pid, startedUtc: START }, gadget: { pid: c.pid, startedUtc: START } }) });
      const next = new Map<string, number>();
      await loadHelperSeeds(m.fs, FILE, next, () => START);
      expect([...next.keys()]).toEqual(["gadget"]);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
  test("an entry an earlier version wrote (a start time in local time, under another name) holds while its group lives", async () => {
    // Fails on: reading the old `started` field as a start time to compare (a zone-dependent text would drop the helper at the first run).
    const c = await child();
    try {
      const m = memory({ [FILE]: JSON.stringify({ gadget: { pid: c.pid, started: "Sat Dec  5 22:00:00 2026" } }) });
      const next = new Map<string, number>();
      await loadHelperSeeds(m.fs, FILE, next, () => "another text");
      expect(next.get("gadget")).toBe(c.pid);
    } finally {
      c.kill("SIGKILL");
      await c.exited;
    }
  });
});

