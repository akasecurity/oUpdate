// The freshness record: per package, the day it was first seen outdated, kept in <stateDir>/freshness.json and shown in
// the summary (behind: rows, FRESHNESS: lines), the digest and last-run.json. Only the clock (`now`) and the process edge are stubbed.
import { describe, expect, test } from "bun:test";
import { applyHost } from "../../src/apply/run.ts";
import { parseApplyConfig } from "../../src/apply/config.ts";
import { fakeHost, fakeTypeB, testConfig, type HostScript } from "./host-fixture.ts";
import { freshnessRows, recordFreshness, type FreshKind } from "../../src/apply/freshness.ts";
import { scripted } from "./helpers.ts";
import { renderDigest } from "../../src/host/digest.ts";

const NOW = new Date(2026, 9, 22, 7, 0); // 2026-10-22 local
const FILE = "/state.test/freshness.json";
const entry = (name: string, first: string, from = "1.0", to = "1.1", kind: FreshKind = "formula") => ({ kind, name, from, to, first });
const seed = (...e: ReturnType<typeof entry>[]) => JSON.stringify({ entries: e });
// pkgx upgrades fail here (rc 1), so it is still outdated when the run ends.
const STUCK: HostScript = { formulas: "pkgx", verbose: "pkgx (1.0) < 1.1", formulaTaps: { pkgx: "homebrew/core" }, upgradeRc: { pkgx: 1 } };

async function run(script: HostScript, o: { cfg?: Parameters<typeof testConfig>[0]; dryRun?: boolean } = {}) {
  const h = fakeHost(script);
  // As src/apply/fs.ts listDirStrict: a directory that does not exist lists as empty (the managed-settings.d of the plugins lane).
  const fs = { ...h.fs, listDirStrict: async () => [] };
  const res = await applyHost(testConfig({ logFile: "/log.test/h.log", ...o.cfg }), h.exec, fs, { dryRun: o.dryRun ?? false, reviewer: scripted([], "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(0).typeB, now: NOW });
  const read = (p: string) => {
    try {
      return h.files.get(p) === undefined ? undefined : JSON.parse(h.files.get(p)!);
    } catch {
      return undefined;
    }
  };
  return { ...res, ...h, text: [...res.log, ...res.summary].join("\n"), fresh: read(FILE) as { entries: ReturnType<typeof entry>[] } | undefined, lastRun: read("/state.test/last-run.json") };
}

describe("freshness record", () => {
  test("first seen 2 days ago is '2 days behind': one behind row, no loud line", async () => {
    // Fails on: daysBetween / behindText (freshness.ts): the row carried no count.
    const r = await run({ ...STUCK, files: { [FILE]: seed(entry("pkgx", "2026-10-20")) } });
    expect(r.summary).toContain("  behind: pkgx: 1.0 -> 1.1, 2 days behind");
    expect(r.summary.some((l) => l.includes("FRESHNESS"))).toBe(false);
  });
  test("4 days behind is over the limit: the loud line names the package", async () => {
    // Fails on: the `days > maxDaysBehind` test in freshnessRows (freshness.ts).
    const r = await run({ ...STUCK, files: { [FILE]: seed(entry("pkgx", "2026-10-18")) } });
    expect(r.summary).toContain("  FRESHNESS: 1 package more than 3 days behind: pkgx");
    expect(r.summary).toContain("  behind: pkgx: 1.0 -> 1.1, 4 days behind");
  });
  test("the loud line names at most 10 packages and counts the rest", () => {
    // Fails on: namesText in freshnessRows (freshness.ts): all 12 names were listed.
    const behind = Array.from({ length: 12 }, (_, i) => ({ ...entry(`p${i}`, "2026-10-01"), days: 20 }));
    const loud = freshnessRows(behind, undefined, { maxDaysBehind: 3, maxDaysSinceRun: 2 }).loud;
    expect(loud).toEqual(["FRESHNESS: 12 packages more than 3 days behind: p0, p1, p2, p3, p4, p5, p6, p7, p8, p9 +2 more"]);
  });
  test("a formula and a cask of the same name count once in the loud line", () => {
    // Fails on: the count in freshnessRows (freshness.ts): it counted rows, not the names it lists.
    const behind = [{ ...entry("wm", "2026-10-01"), days: 21 }, { ...entry("wm", "2026-10-01", "1.0", "1.1", "cask"), days: 21 }];
    expect(freshnessRows(behind, undefined, { maxDaysBehind: 3, maxDaysSinceRun: 2 }).loud).toEqual(["FRESHNESS: 1 package more than 3 days behind: wm"]);
  });
  test("exactly 3 days is not over the limit", async () => {
    // Fails on: the behind row (freshnessRows, freshness.ts): the 3-day package is listed.
    const r = await run({ ...STUCK, files: { [FILE]: seed(entry("pkgx", "2026-10-19")) } });
    expect(r.summary).toContain("  behind: pkgx: 1.0 -> 1.1, 3 days behind");
    expect(r.summary.some((l) => l.includes("FRESHNESS"))).toBe(false);
  });
  test("a package first seen now is recorded with today's day, in a dry run too", async () => {
    // Fails on: recordFreshness (freshness.ts): a dry run wrote nothing.
    const r = await run(STUCK, { dryRun: true });
    expect(r.fresh?.entries).toEqual([entry("pkgx", "2026-10-22")]);
    expect(r.summary).toContain("  behind: pkgx: 1.0 -> 1.1, 0 days behind");
  });
  test("a package that is current again is pruned; a new available version keeps the first-seen day", async () => {
    // Fails on: the key in mergeFreshness (freshness.ts): it held the target version, so each upstream release restarted the count and a held package never alarmed.
    const r = await run({ ...STUCK, files: { [FILE]: seed(entry("gone", "2026-10-01"), entry("pkgx", "2026-10-01", "0.9", "1.0")) } });
    expect(r.fresh?.entries).toEqual([entry("pkgx", "2026-10-01", "1.0", "1.1")]);
    expect(r.summary).toContain("  FRESHNESS: 1 package more than 3 days behind: pkgx");
    expect(r.summary).toContain("  behind: pkgx: 1.0 -> 1.1, 21 days behind");
  });
  test("an entry of a kind this run did not check is kept, marked, logged and left out of the loud line", async () => {
    // Fails on: the unchecked mark in behindList and the filter in freshnessRows (freshness.ts): a failed npm query left the entry alarming every run.
    const r = await run({ ...STUCK, rc: { "npm outdated -g --json": 2 }, files: { [FILE]: seed(entry("tool", "2026-10-01", "1.0", "1.1", "npm")) } });
    expect(r.fresh?.entries).toContainEqual(entry("tool", "2026-10-01", "1.0", "1.1", "npm"));
    expect(r.summary).toContain("  behind: tool: 1.0 -> 1.1, 21 days behind, not checked this run");
    expect(r.summary.some((l) => l.includes("FRESHNESS"))).toBe(false);
    expect(r.text).toContain("freshness: 1 entry of npm not checked this run: kept with its first-seen day, left out of the FRESHNESS line");
    expect(r.lastRun.freshness.behind).toContainEqual({ name: "tool", days: 21, unchecked: true });
  });
  test("the plugins lane: a plugin behind is a summary row, a behind row and a plugin freshness entry; a failed update fails the run", async () => {
    // Fails on: rt.fresh.note in pluginsStep (run-steps.ts): the plugin never reached the freshness record.
    const PROF = "/prof.test/profile-a";
    const files = {
      [`${PROF}/plugins/installed_plugins.json`]: JSON.stringify({ version: 2, plugins: { "tool@own-mkt": [{ scope: "user", version: "1.0.0", installPath: `${PROF}/plugins/cache/own-mkt/tool/1.0.0` }] } }),
      [`${PROF}/plugins/known_marketplaces.json`]: JSON.stringify({ "own-mkt": { source: { source: "directory", path: "/srv.test/own" }, installLocation: "/srv.test/own" } }),
      "/srv.test/own/.claude-plugin/marketplace.json": JSON.stringify({ plugins: [{ name: "tool", source: "./tool", version: "1.1.0" }] }),
    };
    const cfg = { claudeCode: "/bin.test/claude", claudePlugins: { profiles: [PROF], ownOwners: [], ownDirs: ["/srv.test/own"], review: true } };
    const dry = await run({ files, executables: ["/bin.test/claude"] }, { cfg, dryRun: true });
    expect(dry.summary).toContain("  plugins: profile-a: 0 current; tool@own-mkt 1.0.0 -> 1.1.0 behind (dry run)");
    expect(dry.summary).toContain("  behind: profile-a:tool@own-mkt: 1.0.0 -> 1.1.0, 0 days behind");
    expect(dry.fresh?.entries).toContainEqual(entry("profile-a:tool@own-mkt", "2026-10-22", "1.0.0", "1.1.0", "plugin"));
    expect((dry.fresh as unknown as { checked: Record<string, string> }).checked.plugin).toBe("2026-10-22");
    // The fake claude reports success but changes nothing: the update left the version.
    // Fails on: `plugins?.failed.length` in finishRun's rc (run-steps.ts): a failed plugin update exited 0.
    const answers = { "/bin.test/claude plugin marketplace update own-mkt": { rc: 0, out: "" }, "/bin.test/claude plugin update tool@own-mkt --scope user": { rc: 0, out: "updated\n" } };
    const real = await run({ files, executables: ["/bin.test/claude"], answers }, { cfg });
    expect(real.summary.filter((l) => l.startsWith("  plugins:"))).toEqual(["  plugins: profile-a: 0 current; tool@own-mkt FAILED (update left 1.0.0)"]);
    expect(real.rc).toBe(1);
    expect(real.lastRun.failed).toContain("plugin:profile-a:tool@own-mkt");
    expect(real.calls).toContain("/bin.test/claude plugin update tool@own-mkt --scope user");
  });

  test("the plugins lane with a claude that is not executable is one FAILED row and fails the run", async () => {
    // Fails on: the isExecutable check in pluginsStep (run-steps.ts): the lane ran a missing binary for every profile.
    const r = await run({}, { cfg: { claudeCode: "/bin.test/claude", claudePlugins: { profiles: ["/prof.test/p"], ownOwners: [], review: true } } });
    expect(r.summary).toContain("  plugins: FAILED (the claude binary is not executable)");
    expect(r.rc).toBe(1);
  });

  test("an entry of a kind not checked for more than 14 days is pruned, logged once; 14 days is kept", async () => {
    // Fails on: the unchecked-age prune in recordFreshness (freshness.ts): a host that dropped npm showed its entries forever.
    const failNpm = { rc: { "npm outdated -g --json": 2 } };
    const doc = (checked: string) => JSON.stringify({ checked: { npm: checked }, entries: [entry("tool", "2026-10-01", "1.0", "1.1", "npm")] });
    const old = await run({ ...STUCK, ...failNpm, files: { [FILE]: doc("2026-10-07") } });
    expect(old.fresh?.entries.some((e) => e.kind === "npm")).toBe(false);
    expect(old.text.split("\n").filter((l) => l.includes("not checked for more than 14 days"))).toEqual(["  freshness: pruned 1 entry of npm: not checked for more than 14 days"]);
    const kept = await run({ ...STUCK, ...failNpm, files: { [FILE]: doc("2026-10-08") } });
    expect(kept.fresh?.entries).toContainEqual(entry("tool", "2026-10-01", "1.0", "1.1", "npm"));
    expect((kept.fresh as unknown as { checked: Record<string, string> }).checked).toEqual({ formula: "2026-10-22", cask: "2026-10-22", npm: "2026-10-08" });
    // A record written before the checked days existed starts the clock today.
    const legacy = await run({ ...STUCK, ...failNpm, files: { [FILE]: seed(entry("tool", "2026-10-01", "1.0", "1.1", "npm")) } });
    expect((legacy.fresh as unknown as { checked: Record<string, string> }).checked.npm).toBe("2026-10-22");
  });
  test("an npm query that finds nothing outdated prunes the npm entries", async () => {
    // Fails on: the empty record call in npm.ts (the "nothing to update" branch): without it npm was never marked checked.
    const r = await run({ formulas: "", casks: "", files: { [FILE]: seed(entry("tool", "2026-10-10", "1.0", "1.1", "npm")) } });
    expect(r.fresh?.entries).toEqual([]);
  });
  test("a failed formula query with a working cask query prunes no formula entry", async () => {
    // Fails on: the brewOk guard before noteRows in run-brew.ts: the cask-only rows marked formulas checked and pruned them.
    const r = await run({ rc: { "brew outdated --fetch-HEAD --formula": 1, "brew outdated --formula": 1 }, casks: "some-cask", verbose: "some-cask (4.0) != 4.1", files: { [FILE]: seed(entry("pkgx", "2026-10-10")) } });
    expect(r.fresh?.entries).toContainEqual(entry("pkgx", "2026-10-10"));
  });
  test("a package this run upgraded is not behind", async () => {
    const r = await run({ formulas: "pkgx", verbose: "pkgx (1.0) < 1.1", formulaTaps: { pkgx: "homebrew/core" }, files: { [FILE]: seed(entry("pkgx", "2026-10-10")) } });
    expect(r.text).toContain("upgraded: pkgx");
    expect(r.fresh?.entries).toEqual([]);
    expect(r.summary.some((l) => l.startsWith("  behind:"))).toBe(false);
  });
  test("pinned and held packages are behind too, most behind first", async () => {
    // Fails on: the unfiltered row read in run-brew.ts: pins and holds were left out of the record.
    const r = await run({
      formulas: "good-a wm", verbose: ["good-a (1.0) < 1.1", "example/wm/wm (0.1.0) < 0.2.0 [pinned at 0.1.0]"].join("\n"),
      formulaTaps: { "good-a": "homebrew/core", wm: "example/wm" }, upgradeRc: { "good-a": 1 },
      files: { [FILE]: seed(entry("wm", "2026-10-15", "0.1.0", "0.2.0"), entry("good-a", "2026-10-20")) },
    });
    const rows = r.summary.filter((l) => l.startsWith("  behind:"));
    expect(rows).toEqual(["  behind: wm: 0.1.0 -> 0.2.0, 7 days behind", "  behind: good-a: 1.0 -> 1.1, 2 days behind"]);
  });
  test("everything outdated is held or excluded: the entries keep their first-seen day", async () => {
    // Fails on: the empty note in the "nothing to update" branch (run-brew.ts): it pruned the held kinds every run.
    const files = { [FILE]: seed(entry("some-cask", "2026-10-10", "4.0", "4.1", "cask")) };
    const r = await run({ formulas: "", casks: "some-cask", verbose: "some-cask (4.0) != 4.1", files }, { cfg: { caskExclude: ["some-cask"] } });
    expect(r.fresh?.entries).toEqual([entry("some-cask", "2026-10-10", "4.0", "4.1", "cask")]);
    expect(r.summary).toContain("  behind: some-cask: 4.0 -> 4.1, 12 days behind");
  });
  test("an error whose text spans lines cannot forge a log line: the warning is one line", async () => {
    // Fails on: oneLine in recordFreshness (freshness.ts). A JSON parse error on some engines quotes the file's own text.
    const log: string[] = [];
    const boom = async () => { throw new Error('Unexpected token in "x\n=== ABORTED: y\u2028z"'); };
    const fs = { readFile: boom, readState: boom, writeFile: async () => {} } as unknown as Parameters<typeof recordFreshness>[0]["fs"];
    const r = await recordFreshness({ fs, stateDir: "/state.test", c: { seen: [], queried: new Set() }, today: "2026-10-22", log });
    expect(r).toBeUndefined();
    expect(log).toHaveLength(1);
    expect(log[0]).toContain('"x === ABORTED: y z"');
    expect(log[0]).not.toMatch(/[\n\u2028]/);
  });
  test("an fs without readState is a warning and nothing is written: readFile would read an unreadable record as missing", async () => {
    // Fails on: the readState read in recordFreshness (freshness.ts): the readFile fallback gave an empty record for a file it could not read, and the next write replaced it.
    const log: string[] = [];
    const wrote: string[] = [];
    const fs = { readFile: async () => undefined, writeFile: async (_p: string, t: string) => void wrote.push(t) } as unknown as Parameters<typeof recordFreshness>[0]["fs"];
    const r = await recordFreshness({ fs, stateDir: "/state.test", c: { seen: [{ kind: "formula", name: "pkgx", from: "1", to: "2" }], queried: new Set() }, today: "2026-10-22", log });
    expect(r).toBeUndefined();
    expect(log).toEqual(["  WARNING: could not read the freshness record /state.test/freshness.json (the fs has no readState); not updated this run"]);
    expect(wrote).toEqual([]);
  });
  test("an unreadable record is read through readState: its EACCES is a warning and nothing is written, where readFile would say missing", async () => {
    // Fails on: the readState call in recordFreshness (freshness.ts): reading with readFile (which hides the failure as undefined) gave an empty record and a write over it.
    const log: string[] = [];
    const wrote: string[] = [];
    const fs = { readFile: async () => undefined, readState: async () => { throw new Error("EACCES: permission denied"); }, writeFile: async (_p: string, t: string) => void wrote.push(t) } as unknown as Parameters<typeof recordFreshness>[0]["fs"];
    const r = await recordFreshness({ fs, stateDir: "/state.test", c: { seen: [{ kind: "formula", name: "pkgx", from: "1", to: "2" }], queried: new Set() }, today: "2026-10-22", log });
    expect(r).toBeUndefined();
    expect(log).toEqual(["  WARNING: could not read the freshness record /state.test/freshness.json (EACCES: permission denied); not updated this run"]);
    expect(wrote).toEqual([]);
  });
  // recordFreshness over a stub file: what is read back from `text` and what is written.
  const record = async (text: string, seen: { kind: "formula" | "cask" | "npm"; name: string; from: string; to: string }[] = [], today = "2026-10-22") => {
    let wrote = "";
    const fs = { readFile: async () => text, readState: async () => text, writeFile: async (_p: string, t: string) => { wrote = t; } } as unknown as Parameters<typeof recordFreshness>[0]["fs"];
    const entries = await recordFreshness({ fs, stateDir: "/state.test", c: { seen, queried: new Set() }, today, log: [] });
    return { entries, wrote };
  };
  test("an entry is read only with a known kind, a real past day and safe fields; unknown keys are dropped", async () => {
    // Fails on: readEntry (freshness.ts): each of these was kept (the day check had no end anchor and no range or future check).
    const good = entry("good", "2026-10-22");
    const bad = [
      { ...entry("odd", "2026-10-10"), kind: "bogus" }, entry("a\nb", "2026-10-10"), entry("long".repeat(60), "2026-10-10"),
      entry("d1", "2026-99-99"), entry("d2", "2026-10-10junk"), entry("d3", "2026-02-30"), entry("future", "2026-10-23"), entry("d4", "later"),
      { ...entry("f1", "2026-10-10"), from: "1\n2" }, { ...entry("f2", "2026-10-10"), from: 7 },
    ];
    const r = await record(JSON.stringify({ entries: [{ ...good, extra: "x".repeat(5000) }, ...bad] }));
    expect(r.entries).toEqual([good]);
    expect(r.wrote).not.toContain("extra");
  });
  test("a version with a control character or over 200 characters is cleaned, so the first-seen day holds from run to run", async () => {
    // Fails on: the field cleaning in mergeFreshness (freshness.ts): the written entry was dropped on the next read and `first` restarted every run.
    const seen = [{ kind: "formula" as const, name: "pkgx", from: "1.0", to: "2\n" + "9".repeat(300) }];
    const one = await record('{"entries":[]}', seen, "2026-10-10");
    expect(one.entries?.[0]?.to).toBe(("2 " + "9".repeat(300)).slice(0, 200));
    const two = await record(one.wrote, seen, "2026-10-14");
    expect(two.entries?.[0]?.first).toBe("2026-10-10");
  });
  test("a record file over the byte limit is a warning and nothing is written", async () => {
    // Fails on: the size check in recordFreshness (freshness.ts): the whole text was parsed.
    const r = await record(`{"entries":[],"pad":"${" ".repeat(2_000_001)}"}`);
    expect(r.entries).toBeUndefined();
    expect(r.wrote).toBe("");
  });
  test("a record with more than 2000 entries is read up to 2000", async () => {
    // Fails on: the read cap in recordFreshness (freshness.ts).
    const many = Array.from({ length: 2100 }, (_, i) => entry(`pkg${i}`, "2026-10-20"));
    const r = await run({ rc: { "brew outdated --fetch-HEAD --formula": 1, "brew outdated --formula": 1 }, files: { [FILE]: seed(...many) } });
    expect(r.fresh?.entries).toHaveLength(2000);
  });
  test("a run that sees more than 2000 packages writes at most 2000 entries", async () => {
    // Fails on: the write cap in recordFreshness (freshness.ts): the file grew past what the next read takes.
    const seen = Array.from({ length: 2100 }, (_, i) => ({ kind: "formula" as const, name: `pkg${i}`, from: "1.0", to: "1.1" }));
    const r = await record('{"entries":[]}', seen);
    expect(JSON.parse(r.wrote).entries).toHaveLength(2000);
  });
  test("nothing outdated at all: every entry is pruned", async () => {
    // Fails on: the empty note in the "nothing to update" branch (run-brew.ts:325 region).
    const r = await run({ formulas: "", casks: "", files: { [FILE]: seed(entry("pkgx", "2026-10-10"), entry("some-cask", "2026-10-10", "4.0", "4.1", "cask")) } });
    expect(r.fresh?.entries).toEqual([]);
    expect(r.summary.some((l) => l.startsWith("  behind:"))).toBe(false);
  });
  test("everything outdated is held: a package not on record yet is recorded with today's day", async () => {
    // Fails on: the verbose read in the held-only path (run-brew.ts).
    const r = await run({ formulas: "", casks: "some-cask", verbose: "some-cask (4.0) != 4.1" }, { cfg: { caskExclude: ["some-cask"] } });
    expect(r.fresh?.entries).toEqual([entry("some-cask", "2026-10-22", "4.0", "4.1", "cask")]);
  });
  test("an upgrade of a tap-qualified formula drops its entry; a cask of the same name stays", async () => {
    // Fails on: the kind and last-segment match in freshnessOf (run-steps.ts).
    const r = await run({
      formulas: "homebrew/core/wm", casks: "wm", verbose: "homebrew/core/wm (0.1.0) < 0.2.0\nwm (1.0) != 1.1", formulaTaps: { "homebrew/core/wm": "homebrew/core", wm: "homebrew/core" },
      files: { [FILE]: seed(entry("wm", "2026-10-10", "0.1.0", "0.2.0"), entry("wm", "2026-10-10", "1.0", "1.1", "cask")) },
    }, { cfg: { caskExclude: ["wm"] } });
    expect(r.fresh?.entries).toEqual([entry("wm", "2026-10-10", "1.0", "1.1", "cask")]);
  });
  test("a failed outdated query prunes nothing", async () => {
    // Fails on: the `queried` guard in mergeFreshness (freshness.ts): an outage emptied the record.
    const r = await run({ rc: { "brew outdated --fetch-HEAD --formula": 1, "brew outdated --formula": 1 }, files: { [FILE]: seed(entry("pkgx", "2026-10-10")) } });
    expect(r.fresh?.entries).toEqual([entry("pkgx", "2026-10-10")]);
    expect(r.summary).toContain("  behind: pkgx: 1.0 -> 1.1, 12 days behind, not checked this run"); // kept, shown, not alarmed
  });
  test("npm packages are recorded and shown", async () => {
    const r = await run({ npmOutdated: JSON.stringify({ tool: { current: "1.0.0", wanted: "1.0.1", latest: "1.2.0" } }), formulas: "", files: {}, rc: { "npm install -g tool@1.2.0": 1 } });
    // Fails on: the npm record wrapper (run-steps.ts) that notes npm entries.
    expect(r.fresh?.entries).toEqual([entry("tool", "2026-10-22", "1.0.0", "1.2.0", "npm")]);
    expect(r.summary).toContain("  behind: tool: 1.0.0 -> 1.2.0, 0 days behind");
  });
  test("the last successful run 3 days ago gives the stale-run line; 2 days does not", async () => {
    // Fails on: the `sinceRun > maxDaysSinceRun` test in freshnessRows (freshness.ts).
    const old = await run({ ...STUCK, files: { "/state.test/last-run.json": JSON.stringify({ ended: "2026-10-19T07:00:00-07:00", ok: true }) } });
    expect(old.summary).toContain("  FRESHNESS: no successful run for 3 days");
    const recent = await run({ ...STUCK, files: { "/state.test/last-run.json": JSON.stringify({ ended: "2026-10-20T23:59:00-07:00", ok: true }) } });
    expect(recent.summary.some((l) => l.includes("no successful run"))).toBe(false);
  });
  test("failed runs do not reset the stale-run count: it runs from the last ok run, carried in lastOk", async () => {
    // Fails on: the lastOk read in freshnessOf (run-steps.ts) and its carry in writeLastRun (last-run.ts): a failed run's `ended` hid the alarm.
    const prev = { ended: "2026-10-21T07:00:00-07:00", ok: false, rc: 1, lastOk: "2026-10-18T07:00:00-07:00" };
    const r = await run({ ...STUCK, files: { "/state.test/last-run.json": JSON.stringify(prev) } });
    expect(r.summary).toContain("  FRESHNESS: no successful run for 4 days");
    expect(r.lastRun.ok).toBe(false); // pkgx's upgrade fails
    expect(r.lastRun.lastOk).toBe("2026-10-18T07:00:00-07:00");
    const okRun = await run({ formulas: "", casks: "", files: { "/state.test/last-run.json": JSON.stringify(prev) } });
    expect(okRun.lastRun.ok).toBe(true);
    expect(okRun.lastRun.lastOk).toBe(okRun.lastRun.ended);
  });
  test("a lastOk that is not a day is not carried: an ok file falls back to its ended, a failed one is unknown and logged", async () => {
    // Fails on: the day check in lastOkOf (last-run.ts): any string was carried and kept the alarm silent.
    const okPrev = await run({ ...STUCK, files: { "/state.test/last-run.json": JSON.stringify({ lastOk: "x", ok: true, ended: "2026-10-18T07:00:00-07:00" }) } });
    expect(okPrev.summary).toContain("  FRESHNESS: no successful run for 4 days");
    const badPrev = await run({ ...STUCK, files: { "/state.test/last-run.json": JSON.stringify({ lastOk: "x", ok: false, ended: "2026-10-21T07:00:00-07:00" }) } });
    expect(badPrev.lastRun.lastOk).toBeUndefined();
    expect(badPrev.text).toContain("freshness: no successful run known, so no stale-run count");
  });
  test("a last ok time after today is unknown: no stale-run line and no day count", async () => {
    // Fails on: the day check on lastOk in freshnessOf (run-steps.ts): a wrong clock gave 0 days and silenced the alarm.
    const r = await run({ ...STUCK, files: { "/state.test/last-run.json": JSON.stringify({ ended: "2026-10-30T07:00:00-07:00", ok: true }) } });
    expect(r.lastRun.freshness.daysSinceRun).toBeNull();
  });
  test("thresholds come from the config", async () => {
    const files = { [FILE]: seed(entry("pkgx", "2026-10-18")), "/state.test/last-run.json": JSON.stringify({ ended: "2026-10-19T07:00:00-07:00", ok: true }) };
    const r = await run({ ...STUCK, files }, { cfg: { freshness: { maxDaysBehind: 4, maxDaysSinceRun: 3 } } });
    expect(r.summary.some((l) => l.includes("FRESHNESS"))).toBe(false);
    const t = await run({ ...STUCK, files }, { cfg: { freshness: { maxDaysBehind: 3, maxDaysSinceRun: 2 } } });
    expect(t.summary.filter((l) => l.includes("FRESHNESS"))).toHaveLength(2);
  });
  test("last-run.json carries the machine line: days per package and days since the previous run", async () => {
    // Fails on: the freshness field written by finishRun (run-steps.ts).
    const r = await run({ ...STUCK, files: { [FILE]: seed(entry("pkgx", "2026-10-20")), "/state.test/last-run.json": JSON.stringify({ ended: "2026-10-21T07:00:00-07:00", ok: true }) } });
    expect(r.lastRun.freshness).toEqual({ behind: [{ name: "pkgx", days: 2 }], daysSinceRun: 1 });
  });
  test("an unreadable record is a warning and nothing is written; the run goes on", async () => {
    const r = await run({ ...STUCK, files: { [FILE]: "{not json" } });
    expect(r.text).toContain("WARNING: could not read the freshness record");
    expect(r.files.get(FILE)).toBe("{not json");
    expect(r.rc).toBe(1); // pkgx's own upgrade failure, not the record
  });
});

describe("freshness config", () => {
  const parse = (extra: string) => parseApplyConfig(`{ "apply": { "stateDir": "/state.test"${extra ? ", " + extra : ""} } }`, "hosta");
  test("defaults 3 and 2 when the keys are left out; the given values otherwise", () => {
    expect(parse(`"freshness": {}`).freshness).toEqual({ maxDaysBehind: 3, maxDaysSinceRun: 2 });
    expect(parse(`"freshness": { "maxDaysBehind": 5, "maxDaysSinceRun": 0 }`).freshness).toEqual({ maxDaysBehind: 5, maxDaysSinceRun: 0 });
    expect(parse("").freshness).toBeUndefined();
  });
  test("an unknown key, a negative or a non-integer value is an error", () => {
    expect(() => parse(`"freshness": { "maxDays": 3 }`)).toThrow("unknown key maxDays");
    expect(() => parse(`"freshness": { "maxDaysBehind": -1 }`)).toThrow("non-negative integer");
    expect(() => parse(`"freshness": { "maxDaysSinceRun": 1.5 }`)).toThrow("non-negative integer");
    expect(() => parse(`"freshnes": {}`)).toThrow();
  });
});

describe("freshness in the digest", () => {
  const block = (rows: string[]) => ["=== hosta summary ===", "  brew: nothing to update", "  npm:  nothing to update", "  mas:  not checked — the App Store phase is not in oupdate", ...rows].join("\n");
  const digest = (rows: string[]) => renderDigest({ host: "hosta", date: "2026-10-22", log: block(rows) });
  test("the loud lines come right under the title and a Behind block lists the rows in order", () => {
    // Fails on: the freshness read in readRunBlock (prev-log.ts) and the Behind list in renderDigest (digest.ts): the rows were 'unrecognized'.
    const d = digest(["  FRESHNESS: 1 package more than 3 days behind: pkgx", "  behind: pkgx: 1.0 -> 1.1, 4 days behind", "  behind: other: 2 -> 3, 1 day behind"]);
    expect(d.split("\n").slice(0, 3)).toEqual(["# hosta: 2026-10-22", "", "FRESHNESS: 1 package more than 3 days behind: pkgx"]);
    expect(d).toContain("## Behind\n- pkgx: 1.0 -> 1.1, 4 days behind\n- other: 2 -> 3, 1 day behind");
    expect(d).not.toContain("unrecognized");
  });
  test("a long Behind list is cut at 20 rows with a +N more tail", () => {
    // Fails on: the cap in renderDigest (digest.ts).
    const rows = Array.from({ length: 25 }, (_, i) => `  behind: p${i}: 1 -> 2, ${30 - i} days behind`);
    const d = digest(rows);
    expect(d).toContain("- p19: 1 -> 2, 11 days behind\n- +5 more");
    expect(d).not.toContain("p20:");
  });
  test("nothing behind: the digest is what it was", () => {
    expect(digest([])).toBe(["# hosta: 2026-10-22", "", "## Updated", "Nothing updated.", "", "## Held", "Nothing is held.", "", "## Waiting on you", "Nothing waits on you.", ""].join("\n"));
  });
});

describe("an auto-updating cask with a prefixed bundle version", () => {
  const INFO = "brew info --installed --cask --json=v2";
  const answer = (short: string) => ({ rc: 0, out: JSON.stringify({ formulae: [], casks: [{ token: "browser-x", version: "1.101.63.0,201.63", installed: "1.100.62.0,200.62", bundle_short_version: short, bundle_version: "200.62", auto_updates: true, outdated: false }] }) });
  test("brew calls it current: the run shows it behind with both versions, and does not ask brew to upgrade it", async () => {
    // Fails on: the prefixedCasks note in run-brew.ts: the cask never reached the freshness record.
    const r = await run({ formulas: "", casks: "", answers: { [INFO]: answer("158.1.100.62") } });
    expect(r.summary).toContain("  behind: browser-x: bundle 158.1.100.62 -> 1.101.63.0,201.63, 0 days behind");
    expect(r.text).toContain("browser-x: bundle 158.1.100.62 is behind the cask's 1.101.63.0,201.63 (a version prefix hides it from brew outdated, and brew will not upgrade it)");
    expect(r.calls.filter((c) => c.startsWith("brew upgrade") && c.includes("browser-x"))).toEqual([]);
  });
  test("at the cask version it is current, and the log shows both versions", async () => {
    const r = await run({ formulas: "", casks: "", answers: { [INFO]: answer("158.1.101.63") } });
    expect(r.summary.some((l) => l.includes("browser-x"))).toBe(false);
    expect(r.text).toContain("browser-x: bundle 158.1.101.63 is at the cask's 1.101.63.0,201.63 (prefixed version read past brew)");
  });
  test("a failed brew info read with both outdated queries working keeps the prefixed cask's entry and first-seen day", async () => {
    // Fails on: the keep for a failed prefixed read in run-brew.ts: the cask list marked casks checked, and the entry only that read finds was pruned.
    const browser = entry("browser-x", "2026-10-10", "bundle 158.1.100.62", "1.101.63.0,201.63", "cask");
    const r = await run({ formulas: "", casks: "", answers: { [INFO]: { rc: 1, out: "" } }, files: { [FILE]: seed(browser, entry("plain-cask", "2026-10-10", "4.0", "4.1", "cask")) } });
    expect(r.fresh?.entries).toEqual([browser]);
  });
  test("a kept entry is shown as not checked and stays out of the FRESHNESS line", async () => {
    // Fails on: the `kept` test in behindList (freshness.ts): the entry only the failed read finds showed as checked and alarmed.
    const browser = entry("browser-x", "2026-10-10", "bundle 158.1.100.62", "1.101.63.0,201.63", "cask");
    const r = await run({ formulas: "", casks: "", answers: { [INFO]: { rc: 1, out: "" } }, files: { [FILE]: seed(browser) } });
    expect(r.summary).toContain("  behind: browser-x: bundle 158.1.100.62 -> 1.101.63.0,201.63, 12 days behind, not checked this run");
    expect(r.summary.some((l) => l.includes("FRESHNESS"))).toBe(false);
    expect(r.lastRun?.freshness.behind).toEqual([{ name: "browser-x", days: 12, unchecked: true, unread: true }]);
  });
  test("a kept entry does not survive an upgrade of its cask in the same run", async () => {
    // Fails on: `upgraded` in mergeFreshness (freshness.ts): the old entry was kept though the run had just upgraded the cask.
    const browser = entry("browser-x", "2026-10-10", "bundle 158.1.100.62", "1.101.63.0,201.63", "cask");
    const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nlaunchd 1 root txt REG 1,4 1 2 /sbin/launchd\n";
    const r = await run({ formulas: "", casks: "browser-x", caskTaps: { "browser-x": "homebrew/cask" }, verbose: "browser-x (1.100.62.0,200.62) != 1.101.63.0,201.63", lsof: [lsof], installedVersion: { "browser-x": "1.101.63.0,201.63" }, answers: { [INFO]: { rc: 1, out: "" } }, files: { [FILE]: seed(browser) } });
    expect(r.calls).toContain("brew upgrade --cask --greedy browser-x");
    expect(r.fresh?.entries).toEqual([]);
  });
  test("only a cask entry marked as a bundle version is kept by a failed read", async () => {
    // Fails on: `e.kind === "cask"` and `e.from.startsWith(BUNDLE_MARK)` in the keep of run-brew.ts: a formula entry, or a cask whose versions only look prefixed, was kept though its own query had worked.
    const formula = entry("tool", "2026-10-10", "bundle 158.1.100.62", "1.101.63.0,201.63", "formula");
    const plain = entry("plain-cask", "2026-10-10", "158.1.100.62", "1.101.63.0,201.63", "cask");
    const r = await run({ formulas: "", casks: "", answers: { [INFO]: { rc: 1, out: "" } }, files: { [FILE]: seed(formula, plain) } });
    expect(r.fresh?.entries).toEqual([]);
  });
  test("an entry whose from only ends like a bundle version, behind a seven-character prefix other than the marker, is not kept", async () => {
    // Fails on: `e.from.startsWith(BUNDLE_MARK)` in the keep of run-brew.ts: slicing "bundle:158.1.100.62" by the marker's length reads as a prefixed bundle, so it was kept.
    const lookalike = entry("plain-cask", "2026-10-10", "bundle:158.1.100.62", "1.101.63.0,201.63", "cask");
    const r = await run({ formulas: "", casks: "", answers: { [INFO]: { rc: 1, out: "" } }, files: { [FILE]: seed(lookalike) } });
    expect(r.fresh?.entries).toEqual([]);
  });
  test("a kept entry behind for more than the unchecked limit goes loud, one at the limit stays quiet", async () => {
    // Fails on: `daysBetween(e.first, today) <= UNCHECKED_DAYS` in behindList (freshness.ts): a persistent brew info failure kept the entry silent forever.
    const at = entry("browser-x", "2026-10-08", "bundle 158.1.100.62", "1.101.63.0,201.63", "cask");
    const over = entry("browser-x", "2026-10-07", "bundle 158.1.100.62", "1.101.63.0,201.63", "cask");
    const quiet = await run({ formulas: "", casks: "", answers: { [INFO]: { rc: 1, out: "" } }, files: { [FILE]: seed(at) } });
    expect(quiet.summary).toContain("  behind: browser-x: bundle 158.1.100.62 -> 1.101.63.0,201.63, 14 days behind, not checked this run");
    expect(quiet.summary.some((l) => l.includes("FRESHNESS"))).toBe(false);
    const loud = await run({ formulas: "", casks: "", answers: { [INFO]: { rc: 1, out: "" } }, files: { [FILE]: seed(over) } });
    // Fails on: the `unread` text of behindText and the unread field of last-run.json (freshness.ts, run-steps.ts): past the limit the row and the record read as a fresh check though brew info failed.
    expect(loud.summary).toContain("  behind: browser-x: bundle 158.1.100.62 -> 1.101.63.0,201.63, 15 days behind, not checked this run (the read that finds it failed), counted past 14 days");
    expect(loud.summary).toContain("  FRESHNESS: 1 package more than 3 days behind: browser-x");
    // Fails on: `!over.includes(b.name)` in freshnessRows: the entry was named in a second line.
    expect(loud.summary.filter((l) => l.includes("FRESHNESS"))).toHaveLength(1);
    expect(loud.lastRun?.freshness.behind).toEqual([{ name: "browser-x", days: 15, unread: true }]);
  });
  test("two kept entries past the limit are named together in the plural line", async () => {
    // Fails on: the plural forms and namesText in the `unread` line of freshnessRows (freshness.ts): "package"/"it" for two, or only the first name.
    const one = entry("browser-x", "2026-10-07", "bundle 158.1.100.62", "1.101.63.0,201.63", "cask");
    const two = entry("browser-y", "2026-10-06", "bundle 159.1.100.62", "1.101.63.0,201.63", "cask");
    const r = await run({ formulas: "", casks: "", answers: { [INFO]: { rc: 1, out: "" } }, files: { [FILE]: seed(one, two) } }, { cfg: { freshness: { maxDaysBehind: 30, maxDaysSinceRun: 2 } } });
    expect(r.summary.filter((l) => l.includes("FRESHNESS"))).toEqual(["  FRESHNESS: 2 packages behind more than 14 days with the read that finds them failing: browser-y, browser-x"]);
  });
  test("a kept entry past the limit is loud whatever maxDaysBehind is, in a line that names the failing read", async () => {
    // Fails on: the `unread` line in freshnessRows (freshness.ts): with maxDaysBehind above 14 the entry read as checked and stayed quiet.
    const over = entry("browser-x", "2026-10-07", "bundle 158.1.100.62", "1.101.63.0,201.63", "cask");
    const r = await run({ formulas: "", casks: "", answers: { [INFO]: { rc: 1, out: "" } }, files: { [FILE]: seed(over) } }, { cfg: { freshness: { maxDaysBehind: 30, maxDaysSinceRun: 2 } } });
    expect(r.summary.filter((l) => l.includes("FRESHNESS"))).toEqual(["  FRESHNESS: 1 package behind more than 14 days with the read that finds it failing: browser-x"]);
    // At the limit it is still quiet.
    const at = entry("browser-x", "2026-10-08", "bundle 158.1.100.62", "1.101.63.0,201.63", "cask");
    const q = await run({ formulas: "", casks: "", answers: { [INFO]: { rc: 1, out: "" } }, files: { [FILE]: seed(at) } }, { cfg: { freshness: { maxDaysBehind: 30, maxDaysSinceRun: 2 } } });
    expect(q.summary.some((l) => l.includes("FRESHNESS"))).toBe(false);
  });
  test("a failed formula query: no cask entry loses its first-seen day", async () => {
    // Fails on: the kinds passed with the prefixed rows in run-brew.ts: ["cask"] marked casks checked though no cask list was recorded, so every other cask entry was pruned.
    const r = await run({ rc: { "brew outdated --fetch-HEAD --formula": 1, "brew outdated --formula": 1 }, formulas: "", casks: "", answers: { [INFO]: answer("158.1.100.62") }, files: { [FILE]: seed(entry("other-cask", "2026-10-10", "4.0", "4.1", "cask")) } });
    expect(r.fresh?.entries).toContainEqual(entry("other-cask", "2026-10-10", "4.0", "4.1", "cask"));
    // The prefixed cask joins the cask list, which is recorded only when both queries worked: like any cask, it is not noted.
    expect(r.fresh?.entries).toEqual([entry("other-cask", "2026-10-10", "4.0", "4.1", "cask")]);
  });
});
