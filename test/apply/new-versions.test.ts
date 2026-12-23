// The new-versions command (apply.newVersionsCommand, new-versions.ts): called once at the end of a real run with what it saw and has not reported before.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseApplyConfig } from "../../src/apply/config.ts";
import { killLive, realExec, resetStopping, type ExecResult } from "../../src/apply/exec.ts";
import { lastRunPath } from "../../src/apply/last-run.ts";
import { MAX_ENTRIES } from "../../src/apply/freshness.ts";
import { newVersionsPath, pendingVersions, reportNewVersions } from "../../src/apply/new-versions.ts";
import { scripted } from "./helpers.ts";
import { applyHost, fakeHost, fakeTypeB, testConfig, type HostScript } from "./host-fixture.ts";

const CMD = "/opt.test/bin/report";
const STATE = "/state.test";
const FILE = newVersionsPath(STATE);
const CC = "/opt.test/claude-native/bin/claude";
const GOOD: HostScript = { formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" } };

interface Opts {
  cfg?: Parameters<typeof testConfig>[0];
  dryRun?: boolean;
  /** Stopping becomes true when the run's last record is written: a stop that arrives just before the command. */
  stopAtLastRun?: boolean;
  files?: Map<string, string>;
}
/** One run of the host; `files` carries the state of an earlier run. */
async function go(script: HostScript, o: Opts = {}) {
  const h = fakeHost({ ...script, files: { ...(script.files ?? {}), ...Object.fromEntries(o.files ?? []) } });
  const seenAtCall: boolean[] = [];
  const exec: typeof h.exec = async (argv, opts) => {
    if (argv[0] === CMD) seenAtCall.push(h.files.has(lastRunPath(STATE)));
    return h.exec(argv, opts);
  };
  const res = await applyHost(testConfig(o.cfg), exec, h.fs, {
    dryRun: o.dryRun ?? false,
    reviewer: scripted([], "APPROVE\nno attack indicators found").r,
    typeB: fakeTypeB(0).typeB,
    localHost: "hosta",
    now: new Date(2026, 9, 22, 7, 0),
    ...(o.stopAtLastRun ? { isStopping: () => h.files.has(lastRunPath(STATE)) } : {}),
  });
  const sent = h.callOpts.filter((c) => c.line === CMD);
  return { ...res, ...h, sent, lists: sent.map((c) => JSON.parse(c.opts?.stdin ?? "null") as unknown[]), seenAtCall, state: h.files.get(FILE) };
}
const ON = { newVersionsCommand: [CMD] };

describe("the setting is off by default", () => {
  test("absent: no call, no state file, and the run's output is what it was", async () => {
    // Fails on: the `cfg.newVersionsCommand &&` guard in finishRun (run-steps.ts): a call or a file without the setting.
    const off = await go(GOOD);
    const on = await go(GOOD, { cfg: ON });
    expect(off.sent).toEqual([]);
    expect(off.files.has(FILE)).toBe(false);
    expect(off.writes).not.toContain(FILE);
    // With the command and its exit 0 the run's own result is the same text for text.
    expect(on.summary).toEqual(off.summary);
    expect(on.rc).toBe(off.rc);
    expect(on.log.filter((l) => !l.includes("new versions"))).toEqual(off.log);
  });
});

describe("what is sent", () => {
  test("a version the run upgraded is reported, as one list on stdin, with nothing else given to the command", async () => {
    // Fails on: a list built from something that leaves the upgraded ones out (rt.fresh.seen is read after freshnessOf, which filters a copy and leaves it whole), and on the stdin/env/argv given.
    const r = await go(GOOD, { cfg: ON });
    expect(r.calls).toContain("brew upgrade good-a");
    expect(r.lists).toEqual([[{ kind: "formula", name: "good-a", from: "1.0", to: "1.1" }]]);
    expect(r.calls.filter((c) => c === CMD)).toHaveLength(1);
    expect(r.sent[0]!.opts?.env).toBeUndefined();
    expect(r.sent[0]!.opts?.timeoutMs).toBe(60_000);
    expect(JSON.parse(r.state!)).toMatchObject({ entries: [{ kind: "formula", name: "good-a", to: "1.1" }] });
  });
  test("the command runs after the run's records are written, and the run is over for it", async () => {
    // Fails on: the call placed before writeLastRun in finishRun (the command would see no last-run.json).
    const r = await go(GOOD, { cfg: ON });
    expect(r.seenAtCall).toEqual([true]);
  });
  test("a version still behind is reported once, a newer `to` is reported again, nothing new is no call", async () => {
    // Fails on: the `to` comparison in pendingVersions (it sent every run, or never again after the first).
    const first = await go({ ...GOOD, rc: { "brew upgrade good-a": 1 } }, { cfg: ON });
    expect(first.lists).toEqual([[{ kind: "formula", name: "good-a", from: "1.0", to: "1.1" }]]);
    const second = await go({ ...GOOD, rc: { "brew upgrade good-a": 1 } }, { cfg: ON, files: first.files });
    expect(second.sent).toEqual([]); // the same `to`: reported before
    const third = await go({ ...GOOD, verbose: "good-a (1.0) < 1.2", rc: { "brew upgrade good-a": 1 } }, { cfg: ON, files: second.files });
    expect(third.lists).toEqual([[{ kind: "formula", name: "good-a", from: "1.0", to: "1.2" }]]);
  });
});

describe("a command that fails", () => {
  const NOTIFY = { ...ON, notify: ["send-notice"] };
  const sameAs = async (script: HostScript) => {
    const base = await go(GOOD, { cfg: NOTIFY });
    const bad = await go({ ...GOOD, ...script }, { cfg: NOTIFY });
    return { base, bad };
  };
  const failedOf = (r: { files: Map<string, string> }) => (JSON.parse(r.files.get(lastRunPath(STATE))!) as { failed: string[] }).failed;
  for (const [name, script, why] of [
    ["exit 1", { rc: { [CMD]: 1 } }, "rc=1"],
    ["a timeout", { timeout: [CMD] }, "timed out"],
  ] as [string, HostScript, string][]) {
    test(`${name}: one log line, the same entries next run, and rc, summary, failed and the notice are what they were`, async () => {
      // Fails on: the failure branch of reportNewVersions (it threw, wrote the state anyway, or touched the run's result).
      const { base, bad } = await sameAs(script);
      expect(bad.rc).toBe(base.rc);
      expect(bad.summary).toEqual(base.summary);
      const notices = base.calls.filter((c) => c.startsWith("send-notice"));
      expect(notices).toHaveLength(1); // the run's done notice is sent in the base run, so the comparison below is not of two empty lists
      expect(bad.calls.filter((c) => c.startsWith("send-notice"))).toEqual(notices);
      expect(failedOf(bad)).toEqual(failedOf(base));
      const line = bad.log.filter((l) => l.includes("new versions"));
      expect(line).toHaveLength(1);
      expect(line[0]).toContain(`the command failed (${why})`);
      expect(bad.files.has(FILE)).toBe(false); // nothing counts as reported
      const next = await go(GOOD, { cfg: NOTIFY, files: bad.files });
      expect(next.lists).toEqual(base.lists);
    });
  }
  test("a command that cannot start, or throws, is one log line and the entries stay owed", async () => {
    // Fails on: the spawnFailed and catch branches of reportNewVersions.
    for (const exec of [async (): Promise<ExecResult> => ({ rc: 127, out: "", err: "", spawnFailed: true }), async (): Promise<ExecResult> => Promise.reject(new Error("EACCES"))]) {
      const log: string[] = [];
      const files = new Map<string, string>();
      const fs = { writeFile: async (p: string, t: string) => void files.set(p, t), readState: async (p: string) => files.get(p) } as never;
      await reportNewVersions({ fs, stateDir: STATE, exec, argv: [CMD], seen: [{ kind: "npm", name: "tool", from: "1", to: "2" }], claudeVersion: undefined, log });
      expect(log).toHaveLength(1);
      expect(log[0]).toContain("the command failed");
      expect(files.size).toBe(0);
    }
  });
});

describe("no call", () => {
  test("a dry run makes no call and writes no state", async () => {
    // Fails on: the `!dryRun` guard in finishRun.
    const r = await go(GOOD, { cfg: ON, dryRun: true });
    expect(r.sent).toEqual([]);
    expect(r.files.has(FILE)).toBe(false);
  });
  test("a run stopped before the command makes no call and writes no state", async () => {
    // Fails on: the `isStopping` guard in finishRun.
    const r = await go(GOOD, { cfg: ON, stopAtLastRun: true });
    expect(r.sent).toEqual([]);
    expect(r.files.has(FILE)).toBe(false);
  });
});

describe("Claude Code", () => {
  const cc = (version: string | null, o: Opts = {}, script: HostScript = {}) => go({ executables: [CC], claudeVersion: version, ...script }, { ...o, cfg: { claudeCode: CC, ...ON, ...o.cfg } });
  test("the first version is only recorded; a different one is reported as native, with the last known as `from`", async () => {
    // Fails on: `firstClaude` in pendingVersions (the first version was reported, or never recorded so no later change is seen).
    const first = await cc("2.1.0");
    expect(first.sent).toEqual([]);
    expect(JSON.parse(first.state!).claudeCode).toBe("2.1.0");
    const same = await cc("2.1.0", { files: first.files });
    expect(same.sent).toEqual([]);
    const next = await cc("2.2.0", { files: same.files });
    expect(next.lists).toEqual([[{ kind: "native", name: "claude-code", from: "2.1.0", to: "2.2.0" }]]);
    expect(JSON.parse(next.state!).claudeCode).toBe("2.2.0");
  });
  test("a version that could not be read, or an update that failed, reports nothing and forgets nothing", async () => {
    // Fails on: the `ver !== "unknown"` and `rc === 0` checks in claudeCodeStep (a failed step reported "unknown" or the stuck version).
    const first = await cc("2.1.0");
    const unknown = await cc(null, { files: first.files });
    expect(unknown.sent).toEqual([]);
    const failed = await cc("2.3.0", { files: first.files }, { rc: { [`${CC} update`]: 1 } });
    expect(failed.sent).toEqual([]);
    // The state after those two runs, not the one before them.
    expect(JSON.parse(unknown.state!).claudeCode).toBe("2.1.0");
    expect(JSON.parse(failed.state!).claudeCode).toBe("2.1.0");
  });
  test("the first Claude Code version is recorded even when the call for the rest fails; the rest comes again", async () => {
    // Fails on: the `if (firstClaude) await write(recorded)` in the failure branch of reportNewVersions (the first version was forgotten and its next change never seen).
    const first = await cc("2.1.0", {}, { ...GOOD, rc: { [CMD]: 1 } });
    expect(first.lists).toHaveLength(1);
    expect(JSON.parse(first.state!)).toEqual({ entries: [], claudeCode: "2.1.0" });
    const next = await cc("2.1.0", { files: first.files }, GOOD);
    expect(next.lists).toEqual(first.lists); // the formula is owed; no Claude Code entry
    const later = await cc("2.2.0", { files: next.files }, GOOD);
    expect(later.lists.flat()).toContainEqual({ kind: "native", name: "claude-code", from: "2.1.0", to: "2.2.0" });
  });
  test("a failed command repeats the Claude Code entry next run", async () => {
    // Fails on: afterReport advancing claudeCode when the command failed.
    const first = await cc("2.1.0");
    const bad = await cc("2.2.0", { files: first.files }, { rc: { [CMD]: 1 } });
    expect(bad.lists).toHaveLength(1);
    const again = await cc("2.2.0", { files: bad.files });
    expect(again.lists).toEqual(bad.lists);
  });
});

describe("the state file", () => {
  test("a broken file is one log line and a fresh start: everything is reported and the file is made good again", async () => {
    // Fails on: the catch around readState in reportNewVersions (it aborted, or skipped the call).
    for (const text of ["{not json", JSON.stringify({ entries: "no" }), JSON.stringify({ entries: [], pad: "x".repeat(2_000_001) })]) {
      const r = await go(GOOD, { cfg: ON, files: new Map([[FILE, text]]) });
      const line = r.log.filter((l) => l.includes("new versions: could not read"));
      expect(line).toHaveLength(1);
      expect(line[0]).toContain("starting afresh");
      expect(r.lists).toHaveLength(1);
      expect(JSON.parse(r.state!).entries).toHaveLength(1);
    }
  });
  test("a valid file of more than a million characters is read (the bound is above 2000 entries at their longest)", async () => {
    // Fails on: MAX_BYTES (2000 entries at their longest are about 948,000 characters: a file of that size was refused as too large).
    const old = Array.from({ length: MAX_ENTRIES }, (_, i) => ({ kind: "npm", name: `p${i}-${"n".repeat(180)}`, to: "1" }));
    const text = JSON.stringify({ entries: old, pad: "x".repeat(1_100_000) });
    expect(text.length).toBeGreaterThan(1_000_000);
    const r = await go(GOOD, { cfg: ON, files: new Map([[FILE, text]]) });
    expect(r.log.filter((l) => l.includes("could not read"))).toEqual([]);
    expect(JSON.parse(r.state!).entries.at(-1)).toEqual({ kind: "formula", name: "good-a", to: "1.1" });
  });
  test("entries that are not safe text, or of an unknown kind, are dropped on read", async () => {
    // Fails on: the kind and field checks in readState (a forged entry was kept and written back).
    const bad = [{ kind: "nope", name: "x", to: "1" }, { kind: "npm", name: "a\nb", to: "1" }, { kind: "npm", name: "c" }, { kind: "npm", name: "d", to: "\u001b[31m\n" }, "text", null];
    const good = { kind: "npm", name: "keep", to: "1" };
    const r = await go(GOOD, { cfg: ON, files: new Map([[FILE, JSON.stringify({ entries: [...bad, good], claudeCode: "a\nb" })]]) });
    const doc = JSON.parse(r.state!) as { entries: { name: string }[]; claudeCode?: string };
    expect(doc.entries.map((e) => e.name)).toEqual(["keep", "good-a"]);
    expect(doc.claudeCode).toBeUndefined();
  });
  test("the file is cut to MAX_ENTRIES from the front when it grows past it", async () => {
    // Fails on: the slice in afterReport (a runaway file was written whole).
    const old = Array.from({ length: MAX_ENTRIES + 500 }, (_, i) => ({ kind: "npm", name: `p${i}`, to: "1" }));
    const r = await go(GOOD, { cfg: ON, files: new Map([[FILE, JSON.stringify({ entries: old })]]) });
    const entries = JSON.parse(r.state!).entries as { kind: string; name: string; to: string }[];
    expect(entries).toHaveLength(MAX_ENTRIES);
    expect(entries.at(-1)).toEqual({ kind: "formula", name: "good-a", to: "1.1" });
    expect(entries[0]!.name).toBe("p501"); // the oldest 501 are cut: 500 over the bound and one place for the new entry
  });
  test("a second row of the same kind and name is skipped even when the first was already reported", () => {
    // Fails on: the `done` set in pendingVersions (the second row's `to` was sent, then the first's again next run: 2, 3, 2, 3 for ever).
    const seen = [{ kind: "npm" as const, name: "tool", from: "1", to: "2" }, { kind: "npm" as const, name: "tool", from: "1", to: "3" }];
    expect(pendingVersions(seen, { entries: [{ kind: "npm", name: "tool", to: "2" }] }, undefined).list).toEqual([]);
    expect(pendingVersions(seen, { entries: [] }, undefined).list).toEqual([{ kind: "npm", name: "tool", from: "1", to: "2" }]);
  });
  test("names and versions from outside are cleaned like the freshness record, and an empty one is not sent", () => {
    // Fails on: the `clean` calls in pendingVersions (a newline or escape reached the list).
    const { list } = pendingVersions(
      [
        { kind: "npm", name: "ev\nil\u001b[31m", from: "1\n.0", to: "2\u0007.0" },
        { kind: "npm", name: "empty", from: "1", to: "  " },
        { kind: "npm", name: "ev\nil\u001b[31m", from: "9", to: "9" },
      ],
      { entries: [] },
      undefined,
    );
    expect(list).toEqual([{ kind: "npm", name: "ev il", from: "1 .0", to: "2 .0" }]);
  });
});

describe("the setting", () => {
  const cfg = (extra: object) => JSON.stringify({ apply: { stateDir: STATE, ...extra } });
  test("an absolute argv is kept; a relative program, an empty list, a string and an empty element are config errors", () => {
    // Fails on: the checks in parseApplyConfig (config.ts): a relative path or a bad value was accepted.
    expect(parseApplyConfig(cfg({ newVersionsCommand: [CMD, "--flag"] }), "hosta").newVersionsCommand).toEqual([CMD, "--flag"]);
    expect(parseApplyConfig(cfg({}), "hosta").newVersionsCommand).toBeUndefined();
    expect(() => parseApplyConfig(cfg({ newVersionsCommand: ["report"] }), "hosta")).toThrow("newVersionsCommand[0] must be an absolute path");
    expect(() => parseApplyConfig(cfg({ newVersionsCommand: [] }), "hosta")).toThrow("newVersionsCommand");
    expect(() => parseApplyConfig(cfg({ newVersionsCommand: CMD }), "hosta")).toThrow("newVersionsCommand");
    expect(() => parseApplyConfig(cfg({ newVersionsCommand: [CMD, ""] }), "hosta")).toThrow("newVersionsCommand");
  });
});

describe("with the real exec", () => {
  const mem = () => {
    const files = new Map<string, string>();
    return { files, fs: { writeFile: async (p: string, x: string) => void files.set(p, x), readState: async (p: string) => files.get(p) } as never };
  };
  const SEEN = [{ kind: "npm" as const, name: "tool", from: "1", to: "2" }];
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const end = (pid: number) => {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  };
  test("a command that exits 0 and leaves a background child holding its output returns at once, counts as reported, and the child lives", async () => {
    // Fails on: `noOutput: true` in reportNewVersions (the call waited until the child closed stdout and stderr, past the 10 s check below).
    const dir = mkdtempSync(join(tmpdir(), "oup-nv-"));
    const pidFile = join(dir, "pid");
    const { files, fs } = mem();
    const log: string[] = [];
    let pid = 0;
    try {
      const t0 = Date.now();
      await reportNewVersions({ fs, stateDir: STATE, exec: realExec, argv: ["/bin/sh", "-c", `sleep 30 & echo $! > ${pidFile}; exit 0`], seen: SEEN, claudeVersion: undefined, log });
      expect(Date.now() - t0).toBeLessThan(10_000);
      pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(log).toEqual([]);
      expect(JSON.parse(files.get(FILE)!).entries).toEqual([{ kind: "npm", name: "tool", to: "2" }]);
      expect(alive(pid)).toBe(true);
    } finally {
      if (pid > 1) end(pid);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
  test("a command that closes stdin at once, with a list far past the pipe buffer, does not throw and leaves at most one log line", async () => {
    // Fails on: the stdin hand-over in realExec (a write to a closed pipe threw out of reportNewVersions, or its rejection went unhandled).
    const many = Array.from({ length: 20_000 }, (_, i) => ({ kind: "npm" as const, name: `package-${i}`, from: "1.0.0", to: "2.0.0" }));
    for (const [script, rc] of [["exec 0<&-; exit 0", 0], ["exec 0<&-; exit 3", 3]] as const) {
      const { files, fs } = mem();
      const log: string[] = [];
      await reportNewVersions({ fs, stateDir: STATE, exec: realExec, argv: ["/bin/sh", "-c", script], seen: many, claudeVersion: undefined, log });
      expect(log.length).toBeLessThanOrEqual(1);
      expect(files.has(FILE)).toBe(rc === 0);
      if (rc !== 0) expect(log[0]).toContain(`rc=${rc}`);
    }
  }, 30_000);
  test("a stop while the command runs: the entries stay owed, and the stop is not held up", async () => {
    // Fails on: the `r.rc !== 0` check in reportNewVersions (a command ended by the stop's SIGTERM, rc 143, was counted as reported).
    const { files, fs } = mem();
    const log: string[] = [];
    try {
      const run = reportNewVersions({ fs, stateDir: STATE, exec: realExec, argv: ["/bin/sleep", "30"], seen: SEEN, claudeVersion: undefined, log });
      await Bun.sleep(300);
      const t0 = Date.now();
      await killLive(200);
      await run;
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(files.has(FILE)).toBe(false);
      expect(log).toHaveLength(1);
      expect(log[0]).toContain("the command failed");
      expect(log[0]).toContain("will be sent again next run");
    } finally {
      resetStopping();
    }
  }, 30_000);
});
