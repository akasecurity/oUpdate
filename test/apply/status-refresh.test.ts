// OUP-914: `oupdate status --refresh` (apply/status-refresh.ts): the status file from the records, and nothing else changed.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countLostHolds, refreshMain, type RefreshDeps } from "../../src/apply/status-refresh.ts";
import { STATUS_MAX_BYTES, STATUS_USAGE, statusText, type Status } from "../../src/apply/status.ts";
import type { Exec } from "../../src/apply/exec.ts";
import { realFs, type ApplyFs } from "../../src/apply/fs.ts";

const root = mkdtempSync(join(tmpdir(), "oupdate-refresh-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

const NOW = new Date(2026, 9, 22, 12, 0, 0);
const STARTED = "2026-10-22T07:00:00-07:00";
const LAST = { host: "hosta", pid: 1, started: STARTED, ended: "2026-10-22T07:05:00-07:00", ok: false, rc: 1, failed: ["bad-a"], upgraded: ["good-a"], held: ["duckdb", "mystery"], linkage: "", log: "", version: "0.0.9", freshness: { behind: [{ name: "slow", days: 2, unchecked: true }], daysSinceRun: 0 } };
const FRESH = {
  checked: { formula: "2026-10-22", cask: "2026-10-20" },
  entries: [
    { kind: "formula", name: "duckdb", from: "1.0", to: "2.0", first: "2026-10-19" },
    { kind: "formula", name: "slow", from: "1", to: "2", first: "2026-10-20" },
    { kind: "formula", name: "plain", from: "1", to: "2", first: "2026-10-21" },
    { kind: "cask", name: "old-app", from: "3", to: "4", first: "2026-10-22" },
  ],
};

/** Every file under a folder with its text. */
const snapshot = (dir: string) => Object.fromEntries((readdirSync(dir, { recursive: true }) as string[]).sort().map((f) => [f, statSync(join(dir, f)).isFile() ? readFileSync(join(dir, f), "utf8") : "<dir>"]));

function setup(o: { last?: unknown; fresh?: unknown; previous?: unknown; held?: string; launchd?: { rc: number; out: string }; plist?: string } = {}) {
  const at = join(root, `d${++n}`);
  const state = join(at, "state");
  const dir = join(at, "status");
  const models = join(at, "models");
  for (const p of [at, state, dir, models, join(models, "acme"), join(models, "acme", "tiny")]) mkdirSync(p);
  chmodSync(dir, 0o755);
  writeFileSync(join(models, "acme", "tiny", "config.json"), "{}");
  const put = (path: string, v: unknown) => {
    if (v !== undefined) writeFileSync(path, typeof v === "string" ? v : JSON.stringify(v));
  };
  put(join(state, "last-run.json"), o.last);
  put(join(state, "freshness.json"), o.fresh);
  put(join(dir, "status.json"), o.previous);
  const config = join(at, "config.json");
  writeFileSync(config, JSON.stringify({ apply: { host: "hosta", stateDir: state, models: { dirs: [models] } } }));
  const calls: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const exec: Exec = async (argv) => {
    calls.push(argv.join(" "));
    return { err: "", ...(argv[1] === "print" && o.launchd ? o.launchd : { rc: 0, out: "" }) };
  };
  const reads = ["home", "readFile", "readState"];
  // Every other member of the file system throws: a write, a removal or a spawn is a failed test.
  const fs = new Proxy(realFs, {
    get(t, k) {
      if (!reads.includes(String(k))) throw new Error(`refresh used fs.${String(k)}`);
      if (k === "readFile" && o.plist !== undefined) return async (p: string) => (p.endsWith(".plist") ? o.plist : t.readFile(p));
      return t[k as keyof ApplyFs];
    },
  });
  const deps: RefreshDeps = { dir, out: (l) => out.push(l), err: (l) => err.push(l), fs, exec, now: NOW, held: async (p) => o.held !== undefined && p === join(state, o.held) };
  const run = () => refreshMain(["--refresh", "--config", config], deps);
  const doc = () => JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
  return { run, doc, deps, calls, out, err, state, dir, models };
}

const previous = (started: string) => ({
  format: "oupdate.status",
  version: 1,
  now: "idle",
  lastRun: { started },
  held: [{ id: "cask:mystery", kind: "cask", name: "mystery", reason: { code: "review", text: "review FLAG" }, findings: "reads a key", undo: "yes", canAllow: true }],
  failed: [{ name: "bad-a", text: "permission denied" }],
});

describe("status --refresh", () => {
  test("keeps a hold of the same run that last-run.json does not name", async () => {
    // A third-party tap hold is in the status file of its run, but not among last-run.json's held names.
    const tap = { id: "formula:plain", kind: "formula", name: "plain", from: "1", to: "2", reason: { code: "review", text: "review FLAG" }, findings: "opens a socket", undo: "yes", canAllow: true };
    // One the freshness record does not list (a tailscale sweep hold) keeps its versions too.
    const sweep = { ...tap, id: "formula:tailscale", name: "tailscale", from: "1.0", to: "1.1" };
    const s = setup({ last: LAST, fresh: FRESH, previous: { ...previous(STARTED), held: [tap, sweep] } });
    expect(await s.run()).toBe(0);
    const d = s.doc();
    expect(d.held.find((h: { name: string }) => h.name === "plain")).toEqual(tap);
    expect(d.held.find((h: { name: string }) => h.name === "tailscale")).toEqual(sweep);
    expect(d.behind.map((b: { name: string }) => b.name)).not.toContain("plain");
  });

  test("writes and prints the file from the records and the model folders", async () => {
    const s = setup({ last: LAST, fresh: FRESH });
    expect(await s.run()).toBe(0);
    const d = s.doc();
    expect(s.out.join("\n") + "\n").toBe(readFileSync(join(s.dir, "status.json"), "utf8"));
    expect(d).toMatchObject({ computer: "hosta", now: "idle", nextRun: null });
    expect(d.lastRun).toEqual({ started: STARTED, ended: LAST.ended, rc: 1, ok: false, settled: false, appVersion: "0.0.9", upgraded: ["good-a"], failed: ["bad-a"] });
    expect(d.failed).toEqual([{ name: "bad-a", text: null }]);
    expect(d.held).toEqual([
      { id: "formula:duckdb", kind: "formula", name: "duckdb", from: "1.0", to: "2.0", reason: null, findings: null, undo: null, canAllow: false },
      { id: "mystery", kind: null, name: "mystery", from: null, to: null, reason: null, findings: null, undo: null, canAllow: null },
    ]);
    // Days to today; a kind the latest merge did not ask for, and a name the last run marked, are not checked.
    expect(d.behind.map((b: { name: string; days: number; checked: boolean }) => [b.name, b.days, b.checked])).toEqual([["slow", 2, false], ["plain", 1, true], ["old-app", 0, false]]);
    expect(d.models.entries.map((e: { id: string }) => e.id)).toEqual([join(s.models, "acme", "tiny")]);
    expect(d.disk.totalBytes).toBeGreaterThan(0);
  });

  test("runs only the two launchctl reads and changes no file of the state folder", async () => {
    const plist = "<string>--apply</string><key>StartCalendarInterval</key><dict><key>Hour</key><integer>23</integer><key>Minute</key><integer>0</integer></dict>";
    const s = setup({ last: LAST, fresh: FRESH, plist });
    const before = snapshot(s.state);
    // The real lock probe: it must neither make a lock file nor touch one.
    delete s.deps.held;
    expect(await s.run()).toBe(0);
    const job = "/bin/launchctl print system/local.oupdate.apply";
    expect(s.calls).toEqual([job, job, "/bin/launchctl print-disabled system", job]);
    expect(s.doc().nextRun).toStartWith("2026-10-22T23:00:00");
    expect(snapshot(s.state)).toEqual(before);
    expect(readdirSync(s.dir)).toEqual(["status.json"]);
  });

  test("with no records: no last run, nothing behind known", async () => {
    const s = setup();
    expect(await s.run()).toBe(0);
    expect(s.doc()).toMatchObject({ lastRun: null, behind: null, held: [], failed: [] });
    expect(snapshot(s.state)).toEqual({});
  });

  test("keeps the reasons and failure texts of a previous file of the same run", async () => {
    const s = setup({ last: LAST, fresh: FRESH, previous: previous(STARTED) });
    expect(await s.run()).toBe(0);
    expect(s.doc().held[1]).toMatchObject({ id: "cask:mystery", reason: { code: "review", text: "review FLAG" }, findings: "reads a key", undo: "yes", canAllow: true });
    expect(s.doc().failed).toEqual([{ name: "bad-a", text: "permission denied" }]);
  });

  test("keeps none of another run's", async () => {
    const s = setup({ last: LAST, fresh: FRESH, previous: previous("2026-10-21T07:00:00-07:00") });
    expect(await s.run()).toBe(0);
    expect(s.doc().held[1]).toMatchObject({ kind: null, reason: null, findings: null });
    expect(s.doc().failed).toEqual([{ name: "bad-a", text: null }]);
  });

  test("a carried hold shows the versions its own run judged, not a later dry run's", async () => {
    // Fails on: the from/to merge of a known hold in buildRefresh (status-refresh.ts): the freshness record's versions won, so a
    // later dry run's 3.0 was printed beside the reason the run had given for 2.0, which that run never judged.
    const duck = { id: "formula:duckdb", kind: "formula", name: "duckdb", from: "1.0", to: "2.0", reason: { code: "review", text: "review FLAG" }, findings: "opens a socket", undo: "yes", canAllow: false };
    const fresh = { ...FRESH, entries: FRESH.entries.map((e) => (e.name === "duckdb" ? { ...e, to: "3.0" } : e)) };
    const s = setup({ last: LAST, fresh, previous: { ...previous(STARTED), held: [duck] } });
    expect(await s.run()).toBe(0);
    expect(s.doc().held.find((h: { name: string }) => h.name === "duckdb")).toMatchObject({ from: "1.0", to: "2.0", reason: { code: "review", text: "review FLAG" } });
  });

  test("holds cut from the previous file of the same run stay counted in left.held", async () => {
    // Fails on: buildRefresh (status-refresh.ts): it never read the previous file's left.held, and statusText recounts from the
    // list that the earlier write had already cut, so a third-party tap hold was gone from the file and its count alike. The two
    // cut holds are ones no record names: both of last-run.json's named holds stand in the previous file, so nothing recovers them.
    const duck = { id: "formula:duckdb", kind: "formula", name: "duckdb", from: "1.0", to: "2.0", reason: { code: "review", text: "review FLAG" }, findings: null, undo: null, canAllow: false };
    const prev = { ...previous(STARTED), held: [duck, ...previous(STARTED).held], left: { held: 2, behind: 0, failed: 0, upgraded: 0 } };
    const s = setup({ last: LAST, fresh: FRESH, previous: prev });
    expect(await s.run()).toBe(0);
    const d = s.doc();
    expect(d.held.map((h: { name: string }) => h.name)).toEqual(["duckdb", "mystery"]);
    expect(d.left).toEqual({ held: 2, behind: 0, failed: 0, upgraded: 0 });
  });

  test("a hold the previous file cut but last-run.json names is shown, not counted as left, and a second refresh stays so", async () => {
    // Fails on: the lostHeld carry in buildRefresh (status-refresh.ts): it added the previous file's whole left.held, but this
    // refresh rebuilds a cut hold that last-run.json names by name, so that hold stood in the listing and in left.held at once,
    // and every refit of the file added the same holds to left.held again.
    const s = setup({ last: LAST, fresh: FRESH, previous: { ...previous(STARTED), left: { held: 1, behind: 0, failed: 0, upgraded: 0 } } });
    expect(await s.run()).toBe(0);
    const d = s.doc();
    expect(d.held.map((h: { name: string }) => h.name)).toEqual(["duckdb", "mystery"]);
    expect(d.left).toEqual({ held: 0, behind: 0, failed: 0, upgraded: 0 });
    // The case the carry is for: this run's file gets cut again — mystery leaves the listing and its count goes into left.held.
    // Refresh that file: last-run.json names mystery, so the refresh shows it again and takes it off the count: nothing grew.
    const cut = { ...d, held: d.held.filter((h: { name: string }) => h.name !== "mystery"), left: { ...d.left, held: 1 } };
    const s2 = setup({ last: LAST, fresh: FRESH, previous: cut });
    expect(await s2.run()).toBe(0);
    expect(s2.doc().held.map((h: { name: string }) => h.name)).toEqual(["duckdb", "mystery"]);
    expect(s2.doc().left).toEqual({ held: 0, behind: 0, failed: 0, upgraded: 0 });
    // And a third refresh of that file, whole again, stays zero.
    const s3 = setup({ last: LAST, fresh: FRESH, previous: s2.doc() });
    expect(await s3.run()).toBe(0);
    expect(s3.doc().left).toEqual({ held: 0, behind: 0, failed: 0, upgraded: 0 });
  });

  // countLostHolds directly: the file is built to end within 14 bytes of the 256 KiB bound (the carried count is sixteen
  // digits over the "0": fifteen bytes, so the digits alone cross it). No temp path, no fixture luck: the bound is the only size.
  const lost = 10 ** 15 + 5; // sixteen digits.
  const skel = { computer: "hosta", generatedAt: STARTED, now: "idle", run: { started: STARTED, ended: "", rc: 0, stopped: false, settled: false, upgraded: [], failed: [] }, held: [] as unknown[], behind: [] as unknown[], failed: [] as unknown[], models: { entries: [] as unknown[] }, disk: null, nextRun: null, lastRun: null };
  /** The same text padded with nextRun so its length lands in [bound - 14, bound] — bytes a listed cut cannot reach. */
  const padTo = (base: object): Status => {
    let pad = "";
    for (let k = 0; ; k++) {
      const text = statusText({ ...base, nextRun: `x ${pad}` } as unknown as Status);
      const at = Buffer.byteLength(text);
      if (at >= STATUS_MAX_BYTES - 14 && at <= STATUS_MAX_BYTES) return { ...base, nextRun: `x ${pad}` } as unknown as Status;
      if (k > 3) throw new Error(`the bound could not be approached (${at})`);
      pad = "y".repeat(Math.max(0, pad.length + STATUS_MAX_BYTES - 14 - at));
    }
  };

  test("count digits that do not fit make the listing pay, hold by hold (OUP-924 7)", () => {
    // Fails on: countLostHolds (status-refresh.ts): without the fit loop the digits go on and the file crosses the bound, which
    // readStatusText then refuses; the loop drops the last hold and the carry grows by that one.
    const held = [
      { id: "formula:duckdb", kind: "formula", name: "duckdb", from: null, to: null, reason: null, findings: null, undo: null, canAllow: null },
      { id: "cask:mystery", kind: "cask", name: "mystery", from: null, to: null, reason: null, findings: null, undo: null, canAllow: null },
    ];
    const s = countLostHolds(padTo({ ...skel, held }), lost);
    expect(Buffer.byteLength(s)).toBeLessThanOrEqual(STATUS_MAX_BYTES);
    const d = JSON.parse(s) as { held: unknown[]; left: { held: number } };
    expect(d.left.held).toBe(lost + 1);
    expect(d.held).toHaveLength(1);
  });

  test("with the hold listing empty the count pays with a model entry and is never silently dropped (OUP-924 5)", () => {
    // Fails on: countLostHolds (status-refresh.ts): when the listing was already empty it returned the text without the carried
    // count — a hold cut earlier left uncounted for good. The model entries are what the writer itself cuts first, so one of
    // them pays for the digits and its own left counts it.
    const models = { entries: [{ dir: "acme", name: "tiny", files: 1, bytes: 1024, mtime: STARTED }] };
    const s = countLostHolds(padTo({ ...skel, models }), lost);
    expect(Buffer.byteLength(s)).toBeLessThanOrEqual(STATUS_MAX_BYTES);
    const d = JSON.parse(s) as { models: { entries: unknown[]; left: number }; left: { held: number } };
    expect(d.left.held).toBe(lost);
    expect(d.models.entries).toHaveLength(0);
    expect(d.models.left).toBe(1);
  });

  test.each([
    ["a held brew marker", { held: "brew-live.lock" }],
    ["the scheduled job running", { launchd: { rc: 0, out: "\tstate = running\n" } }],
    ["a scheduled job that cannot be read", { launchd: { rc: 1, out: "Operation not permitted" } }],
    ["a file that says running", { previous: { format: "oupdate.status", now: "running", lastRun: null } }],
    ["a last-run record that cannot be read as one", { last: "{" }],
  ])("refuses with %s and writes nothing", async (_, o) => {
    const s = setup({ last: LAST, fresh: FRESH, previous: previous(STARTED), ...o });
    const before = [snapshot(s.dir), snapshot(s.state)];
    expect(await s.run()).toBe(1);
    expect(s.err[0]).toStartWith("oupdate status: not written: ");
    expect([snapshot(s.dir), snapshot(s.state)]).toEqual(before);
    expect(s.calls.filter((c) => !c.startsWith("/bin/launchctl print"))).toEqual([]);
    expect(s.out).toEqual([]);
  });

  test("a run with no freshness reading of its own (a stopped one): what is behind is not known", async () => {
    const { freshness: _, ...stopped } = LAST;
    const s = setup({ last: { ...stopped, stopped: true }, fresh: FRESH });
    expect(await s.run()).toBe(0);
    expect(s.doc().behind).toBeNull();
    expect(s.doc().held[0]).toMatchObject({ name: "duckdb", from: null, to: null });
  });

  test("the same run's behind: null is not replaced from the record", async () => {
    const s = setup({ last: LAST, fresh: FRESH, previous: { ...previous(STARTED), behind: null } });
    expect(await s.run()).toBe(0);
    expect(s.doc().behind).toBeNull();
  });

  test("what the last run upgraded is not behind", async () => {
    const s = setup({ last: { ...LAST, upgraded: ["plain"] }, fresh: FRESH });
    expect(await s.run()).toBe(0);
    expect(s.doc().behind.map((b: { name: string }) => b.name)).toEqual(["slow", "old-app"]);
  });

  test("a run that writes its record during the listing keeps its file", async () => {
    const s = setup({ last: LAST });
    const fs = s.deps.fs;
    let reads = 0;
    s.deps.fs = new Proxy(fs, {
      get(t, k) {
        if (k !== "readState") return t[k as keyof ApplyFs];
        return async (p: string) => (p.endsWith("last-run.json") && ++reads > 1 ? JSON.stringify({ ...LAST, rc: 0 }) : t.readState!(p));
      },
    });
    expect(await s.run()).toBe(1);
    expect(s.err[0]).toContain("meanwhile");
    expect(existsSync(join(s.dir, "status.json"))).toBe(false);
  });

  test("probes no lock a run takes only once: just the brew marker", async () => {
    const s = setup({ last: LAST });
    const probed: string[] = [];
    s.deps.held = async (p) => (probed.push(p), false);
    expect(await s.run()).toBe(0);
    expect([...new Set(probed)]).toEqual([join(s.state, "brew-live.lock")]);
  });

  test("asks about the scheduled job before it reads any record", async () => {
    const s = setup({ last: LAST, launchd: { rc: 0, out: "\tstate = running\n" } });
    const fs = s.deps.fs;
    s.deps.fs = new Proxy(fs, {
      get(t, k) {
        if (k === "readState") return async () => Promise.reject(new Error("a record was read"));
        return t[k as keyof ApplyFs];
      },
    });
    expect(await s.run()).toBe(1);
    expect(s.err[0]).toContain("is running");
  });

  test("a record written during the last launchctl call is seen", async () => {
    const s = setup({ last: LAST });
    const exec = s.deps.exec;
    let prints = 0;
    s.deps.exec = async (argv, opts) => {
      if (argv[1] === "print" && ++prints === 2) writeFileSync(join(s.state, "last-run.json"), JSON.stringify({ ...LAST, rc: 0 }));
      return exec(argv, opts);
    };
    expect(await s.run()).toBe(1);
    expect(s.err[0]).toContain("meanwhile");
    expect(existsSync(join(s.dir, "status.json"))).toBe(false);
  });

  test("an upgrade the run record names by kind leaves the other kind of that name behind", async () => {
    const fresh = { ...FRESH, entries: [...FRESH.entries, { kind: "cask", name: "plain", from: "5", to: "6", first: "2026-10-22" }] };
    const s = setup({ last: { ...LAST, upgraded: ["plain"] }, fresh });
    mkdirSync(join(s.state, "runs"));
    writeFileSync(join(s.state, "runs", "20261022-140000Z-1.json"), JSON.stringify({ entries: [{ manager: "brew-formula", name: "plain", from: "1", to: "2" }] }));
    expect(await s.run()).toBe(0);
    expect(s.doc().behind.filter((b: { name: string }) => b.name === "plain")).toMatchObject([{ from: "5", to: "6" }]);
  });

  test("needs --config", async () => {
    const s = setup();
    expect(await refreshMain(["--refresh"], s.deps)).toBe(2);
    expect(s.err).toEqual([STATUS_USAGE]);
  });
});
