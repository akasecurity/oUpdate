// `oupdate host --outcome-count`: this host's weekly outcome numbers from the state dir, read-only.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { realFs } from "../../src/apply/fs.ts";
import { outcomeLines } from "../../src/host/outcome.ts";
import { outcomeMain, parseHostCommand } from "../../src/host/cli.ts";
import { fakeHost } from "./host-fixture.ts";

const STATE = "/state.test";
const NOW = new Date(2026, 11, 14, 9, 0, 0); // 2026-12-14 local
const LAST = { host: "hosta", ok: true, rc: 0, failed: [], held: ["x"], upgraded: [], version: "0.2.27", ended: "2026-12-13T07:18:15-08:00" };

function run(files: Record<string, unknown | undefined>, o: { runs?: string[] | Error; noRunsDir?: boolean; now?: Date; previous?: Parameters<typeof outcomeLines>[0]["previous"]; git?: { rc: number; out: string } } = {}) {
  const fs = {
    ...fakeHost().fs,
    readState: async (p: string) => {
      const v = files[p];
      return v === undefined ? undefined : typeof v === "string" ? v : JSON.stringify(v);
    },
    isDir: async () => !o.noRunsDir,
    listState: async () => {
      if (o.runs instanceof Error) throw o.runs;
      return o.runs ?? [];
    },
  };
  const exec = (async () => ({ rc: o.git?.rc ?? 0, out: o.git?.out ?? "abc1234\n", err: "" })) as never;
  return outcomeLines({ fs, exec, stateDir: STATE, host: "hosta", now: o.now ?? NOW, appRoot: "/app", ...(o.previous ? { previous: o.previous } : {}) });
}
const F = (entries: { first: string }[]) => ({ checked: "2026-12-13", entries });
const ALL = { [`${STATE}/last-run.json`]: LAST, [`${STATE}/freshness.json`]: F([]) };

describe("outcome-count lines", () => {
  test("every number, from its own source", async () => {
    // Fails on: any key missing from the KEYS line (outcome.ts): the weekly line lost a number.
    const l = await run(
      { ...ALL, [`${STATE}/freshness.json`]: F([{ first: "2026-12-10" }, { first: "2026-12-11" }, { first: "2026-12-14" }]) },
      { runs: ["20261208-150004Z-1.json", "20261209-150004Z-2.json", "20261214-000000Z-3.json", "20261201-150004Z-4.json"] },
    );
    expect(l).toEqual(["outcome: hosta ok=true rc=0 failed=0 held=1 ended=2026-12-13 version=0.2.27 runs7d=3 stuck3d=1 app=abc1234"]);
  });
  test("stuck: exactly 3 days is not stuck, 4 is", async () => {
    // Fails on: `> STUCK_DAYS` (outcome.ts): flip it to >= and the 3-day entry counts.
    const l = await run({ ...ALL, [`${STATE}/freshness.json`]: F([{ first: "2026-12-11" }, { first: "2026-12-10" }]) });
    expect(l[0]).toContain("stuck3d=1 ");
  });
  test("runs: a record 6 days old counts, 7 days old does not", async () => {
    // Fails on: `< RUN_DAYS` (outcome.ts).
    const l = await run(ALL, { runs: ["20261208-000000Z-1.json", "20261207-000000Z-2.json"] });
    expect(l[0]).toContain("runs7d=1 ");
  });
  test("an unreadable source says so and never counts as a number", async () => {
    // Fails on: a missing source reported as 0 (outcome.ts): last-run, freshness and runs each name why.
    const l = await run({}, { runs: Object.assign(new Error("EACCES: permission denied, scandir /srv/example-user/state/runs"), { code: "EACCES" }), git: { rc: 128, out: "" } });
    expect(l[0]).toBe("outcome: hosta ok=unreadable rc=unreadable failed=unreadable held=unreadable ended=unreadable version=unreadable runs7d=unreadable stuck3d=unreadable app=unreadable");
    expect(l).toContain("outcome-note: hosta last-run.json missing");
    expect(l).toContain("outcome-note: hosta freshness.json missing");
    expect(l.some((x) => x.startsWith("outcome-note: hosta runs/ EACCES on runs"))).toBe(true);
    expect(l).toContain("outcome-note: hosta app git head unreadable (rc 128)");
  });
  test("a malformed last-run keeps the other sources", async () => {
    const l = await run({ ...ALL, [`${STATE}/last-run.json`]: "{not json" });
    expect(l[0]).toContain("ok=unreadable");
    expect(l[0]).toContain("stuck3d=0");
    expect(l).toContain("outcome-note: hosta last-run.json not JSON");
  });
  test("a field of the wrong kind is unreadable, not 0", async () => {
    const l = await run({ ...ALL, [`${STATE}/last-run.json`]: { ...LAST, failed: "none", rc: "0" } });
    expect(l[0]).toContain("rc=unreadable failed=unreadable");
    expect(l).toContain("outcome-note: hosta last-run.json has no usable failed");
  });
});

describe("outcome-count suggestions (--previous)", () => {
  const prev = (o: Record<string, string>) => ({ text: `outcome: hosta ${Object.entries({ ok: "true", rc: "0", failed: "0", held: "0", stuck3d: "0", ...o }).map(([k, v]) => `${k}=${v}`).join(" ")}\n` });
  test("no --previous: no suggestion lines", async () => {
    expect((await run({ ...ALL, [`${STATE}/last-run.json`]: { ...LAST, failed: ["a"] } })).length).toBe(1);
  });
  test("each number that went the wrong way gets its fixed sentence", async () => {
    // Fails on: the worse test per key (outcome.ts suggestions): flip `>` and an unchanged number gets a line.
    const l = await run(
      { ...ALL, [`${STATE}/last-run.json`]: { ...LAST, ok: false, failed: ["a"], held: ["x", "y"] }, [`${STATE}/freshness.json`]: F([{ first: "2026-12-01" }]) },
      { previous: prev({}) },
    );
    expect(l.slice(1)).toEqual([
      "suggestion: hosta ok went true -> false: the last run did not end ok: read last-run.json and the log it names",
      "suggestion: hosta failed went 0 -> 1: read the failed entries in last-run.json and the run log it names",
      "suggestion: hosta held went 0 -> 2: read the held entries in last-run.json: each waits for a review or a release",
      "suggestion: hosta stuck3d went 0 -> 1: read freshness.json for the entries first seen more than 3 days ago",
    ]);
  });
  test("a number that held or improved gets no line", async () => {
    const l = await run({ ...ALL, [`${STATE}/last-run.json`]: { ...LAST, held: [] } }, { previous: prev({ held: "1", failed: "0" }) });
    expect(l.length).toBe(1);
  });
  test("an unreadable number on either side is not compared", async () => {
    const a = await run({}, { previous: prev({ failed: "0" }) });
    expect(a.filter((x) => x.startsWith("suggestion")).length).toBe(0);
    const b = await run({ ...ALL, [`${STATE}/last-run.json`]: { ...LAST, failed: ["a"] } }, { previous: prev({ failed: "unreadable", held: "1" }) });
    expect(b.filter((x) => x.startsWith("suggestion")).length).toBe(0);
  });
  test("a key the previous line lacks is not a move", async () => {
    // Fails on: an absent previous value read as 0 (outcome.ts suggestions): a new key would read as a rise.
    const l = await run({ ...ALL, [`${STATE}/last-run.json`]: { ...LAST, failed: ["a", "b"] } }, { previous: { text: "outcome: hosta ok=true\n" } });
    expect(l.filter((x) => x.startsWith("suggestion")).length).toBe(0);
  });
  test("a previous file that cannot be read, or has no line for this host, says no comparison", async () => {
    expect((await run(ALL, { previous: { why: "is missing or unreadable" } }))[1]).toBe("outcome-note: hosta previous file is missing or unreadable");
    expect((await run(ALL, { previous: { text: "outcome: hostb ok=true\n" } }))[1]).toBe("outcome-note: hosta no outcome line for this host in the previous file");
  });
});

describe("outcome-count: hostile and odd inputs", () => {
  const was = (v: string) => ({ text: `outcome: hosta ok=true rc=0 failed=${v} held=1 stuck3d=0\n` });
  const bad = ["\t".repeat(100_000) + "0", "\v\f0\v", "\u00a00", "\ufeff0", "\u30000", "-Infinity", "-0x1", "", "1e3", "0x10", "12345678901"];
  test("a previous count that is not plain digits is never compared or printed: one note, no suggestion", async () => {
    // Fails on: the COUNT test in suggestions (outcome.ts): Number() trims, accepts 0x and Infinity, reads "" as 0, and the raw text was echoed.
    for (const v of bad) {
      const l = await run({ ...ALL, [`${STATE}/last-run.json`]: { ...LAST, failed: ["a", "b"] } }, { previous: was(v) });
      expect(l.filter((x) => x.startsWith("suggestion")).length).toBe(0);
      expect(l.at(-1)).toBe("outcome-note: hosta previous file has no usable failed: not compared");
      expect(l.join("\n").length).toBeLessThan(500);
    }
  });
  test("ok in the previous file is true or false only", async () => {
    const l = await run({ ...ALL, [`${STATE}/last-run.json`]: { ...LAST, ok: false } }, { previous: { text: "outcome: hosta ok=1 failed=0\n" } });
    expect(l.at(-1)).toBe("outcome-note: hosta previous file has no usable ok: not compared");
  });
  test("a note before the data line in the previous file does not stand in for it", async () => {
    // Fails on: the note prefix (outcome.ts): a note began with `outcome: <host>` and `.find` took it for the data line.
    const text = "outcome-note: hosta runs/ missing\noutcome: hosta ok=true rc=0 failed=0 held=0 stuck3d=0\n";
    const l = await run({ ...ALL, [`${STATE}/last-run.json`]: { ...LAST, failed: ["a"] } }, { previous: { text } });
    expect(l).toContain("suggestion: hosta failed went 0 -> 1: read the failed entries in last-run.json and the run log it names");
  });
  test("a previous file with CRLF line ends compares", async () => {
    const l = await run({ ...ALL, [`${STATE}/last-run.json`]: { ...LAST, held: ["a", "b"] } }, { previous: { text: "outcome: hosta ok=true rc=0 failed=0 held=1 stuck3d=0\r\n" } });
    expect(l).toContain("suggestion: hosta held went 1 -> 2: read the held entries in last-run.json: each waits for a review or a release");
  });
  test("a missing runs/ is runs7d=unreadable with a note, an existing empty one is 0", async () => {
    // Fails on: the isDir check (outcome.ts): listState answers [] for a missing directory and it printed runs7d=0.
    const m = await run(ALL, { noRunsDir: true });
    expect(m[0]).toContain("runs7d=unreadable");
    expect(m).toContain("outcome-note: hosta runs/ missing");
    const e = await run(ALL, { runs: [] });
    expect(e[0]).toContain("runs7d=0 ");
    expect(e.length).toBe(1);
  });
  test("a wrong state dir prints no zero at all", async () => {
    const l = await run({}, { noRunsDir: true });
    expect(l[0]).not.toMatch(/=0( |$)/);
  });
  test("runs count by the UTC day of the file name against the UTC day now; a future or impossible date is no run", async () => {
    // Fails on: the UTC day of `now` (outcome.ts): the local day gave 2 for these files and this instant in Los Angeles.
    const tz = process.env.TZ;
    process.env.TZ = "America/Los_Angeles"; // 2026-12-14 03:00Z is still 12-13 here
    try {
      const now = new Date("2026-12-14T03:00:00Z");
      const l = await run(ALL, { now, runs: ["20261208-000000Z-1.json", "20261207-235959Z-2.json", "20261215-000000Z-3.json", "20261399-000000Z-4.json", "20260230-000000Z-5.json", "notes.json"] });
      expect(l[0]).toContain("runs7d=1 ");
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });
  test("ended must be a real date", async () => {
    for (const ended of ["2026-99-99x", "2026-02-30T01:00:00-08:00", "2026-12-13zzz"]) {
      const l = await run({ ...ALL, [`${STATE}/last-run.json`]: { ...LAST, ended } });
      expect(l[0]).toContain("ended=unreadable");
    }
  });
  test("a failure note carries the errno code and the file name, never a path or a user name", async () => {
    // Fails on: `failed()` (outcome.ts): the error message with its home path went into the note.
    const boom = Object.assign(new Error("EACCES: permission denied, open '/srv/example-user/.oupdate/apply-state/last-run.json'"), { code: "EACCES" });
    const fs = { ...fakeHost().fs, isDir: async () => true, readState: async () => { throw boom; }, listState: async () => [] };
    const l = await outcomeLines({ fs, exec: (async () => ({ rc: 0, out: "abc1234\n", err: "" })) as never, stateDir: STATE, host: "hosta", now: NOW, appRoot: "/app" });
    expect(l).toContain("outcome-note: hosta last-run.json EACCES on last-run.json");
    expect(l.join("\n")).not.toContain("/srv/");
    expect(l.join("\n")).not.toContain("example-user");
  });
});

describe("parseHostCommand --outcome-count", () => {
  test("its own mode, with --previous", () => {
    expect(parseHostCommand(["--outcome-count", "--config", "/c.json", "--previous", "/p.txt"])).toEqual({ mode: "outcome", config: "/c.json", previous: "/p.txt" });
    expect(() => parseHostCommand(["--apply", "--previous", "/p.txt"])).toThrow(/--previous goes with --outcome-count/);
  });
});

describe("outcomeMain", () => {
  const root = mkdtempSync(join(resolve(import.meta.dir, "../.."), ".tmp-outcome-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  test("reads the configured state dir and the --previous file, prints them, writes nothing", async () => {
    // Fails on: outcomeMain (host/cli.ts) not passing cfg.stateDir or the previous file text to outcomeLines.
    const state = join(root, "state");
    mkdirSync(join(state, "runs"), { recursive: true });
    writeFileSync(join(state, "last-run.json"), JSON.stringify({ ...LAST, failed: ["a"] }));
    writeFileSync(join(state, "freshness.json"), JSON.stringify(F([])));
    writeFileSync(join(state, "runs", "20261213-150005Z-1.json"), "{}");
    const config = join(root, "config.json");
    writeFileSync(config, JSON.stringify({ apply: { stateDir: state, npm: null } }));
    const previous = join(root, "prev.txt");
    writeFileSync(previous, "outcome: hosta ok=true rc=0 failed=0 held=1\n");
    const out: string[] = [];
    const exec = (async () => ({ rc: 0, out: "def5678\n", err: "" })) as never;
    const rc = await outcomeMain({ mode: "outcome", config, host: "hosta", previous }, { fs: realFs, exec, now: NOW, out: (l) => out.push(l) });
    expect(rc).toBe(0);
    expect(out).toEqual([
      "outcome: hosta ok=true rc=0 failed=1 held=1 ended=2026-12-13 version=0.2.27 runs7d=1 stuck3d=0 app=def5678",
      "suggestion: hosta failed went 0 -> 1: read the failed entries in last-run.json and the run log it names",
    ]);
    expect(await Bun.file(join(state, "last-run.json")).text()).toBe(JSON.stringify({ ...LAST, failed: ["a"] }));
  });
  test("a --previous file that is missing says no comparison", async () => {
    const config = join(root, "config2.json");
    writeFileSync(config, JSON.stringify({ apply: { stateDir: join(root, "none"), npm: null } }));
    const out: string[] = [];
    await outcomeMain({ mode: "outcome", config, host: "hosta", previous: join(root, "nope.txt") }, { fs: realFs, exec: (async () => ({ rc: 1, out: "", err: "" })) as never, now: NOW, out: (l) => out.push(l) });
    expect(out.at(-1)).toBe("outcome-note: hosta previous file is missing or unreadable");
  });
  test("a host name the sweep cannot split on is refused with rc 2 before anything prints", async () => {
    // Fails on: HOST_OK in outcomeMain (host/cli.ts): a host with a space broke the line parser of the sweep.
    const config = join(root, "config3.json");
    writeFileSync(config, JSON.stringify({ apply: { stateDir: join(root, "none"), npm: null } }));
    const out: string[] = [];
    const rc = await outcomeMain({ mode: "outcome", config, host: "bad host", }, { fs: realFs, exec: (async () => ({ rc: 0, out: "x", err: "" })) as never, now: NOW, out: (l) => out.push(l) });
    expect(rc).toBe(2);
    expect(out).toEqual([]);
  });
});
