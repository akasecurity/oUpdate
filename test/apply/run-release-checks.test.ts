// Release checks in the apply run (config releaseChecks, release-checks.ts) against the scripted host:
// before → upgrade (previous keg kept) → owner restart → check → after, the rollback and hold, a held
// release on the next run, and the dry run.
import { describe, expect, test } from "bun:test";
import type { ReleaseCheck } from "../../src/apply/config.ts";
import type { Exec } from "../../src/apply/exec.ts";
import type { ApplyFs } from "../../src/apply/fs.ts";
import { LSOF_STREAM_BYTES, isStopping, killLive, realExec, resetStopping, runStopTasks } from "../../src/apply/exec.ts";
import { psStartTime } from "../../src/apply/owner-waiter.ts";
import { applyHost, fakeHost, fakeTypeB, testConfig, type HostScript } from "./host-fixture.ts";
import { scripted } from "./helpers.ts";
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSweepList, recordPath, turnFor } from "../../src/apply/tailscale-sweep.ts";

const CHECK: ReleaseCheck = { formula: "example/tap/gadget", command: ["/opt/gate.test/check"], retries: 1, timeoutSec: 900, before: ["svcctl", "off", "--now"], after: ["svcctl", "on"] };
const PENDING = "/state.test/release-checks/pending/gadget.json";
const HOLD = "/state.test/release-checks/holds/gadget.json";
const LSOF_HEAD = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n";

interface Rc {
  /** Check exits per GATE_VERSION, in order (default 0). */
  check?: Record<string, number[]>;
  /** The version brew would install (default 1.3.0). */
  candidate?: string;
  /** Kegs on disk (default 1.2.0 and the candidate once upgraded). */
  noPrevKeg?: boolean;
  cfg?: Parameters<typeof testConfig>[0];
  script?: HostScript;
  files?: Record<string, string>;
  dryRun?: boolean;
  /** Extra answers, by exact command line. */
  answer?: (line: string, argv: string[], opt: Parameters<Exec>[1]) => { rc: number; out: string; err: string; truncated?: true } | Promise<{ rc: number; out: string; err: string; timedOut?: boolean; pid?: number } | undefined> | undefined;
  /** Keg-only: brew info says linked_keg null; the opt link is the version. */
  kegOnly?: boolean;
  /** The opt link cannot be read (and brew info names no linked keg). */
  /** The opt link and linked_keg cannot be read: always, or only once the upgrade has run (the baseline is read before it). */
  optUnreadable?: boolean | "after";
  /** The version installed at the start (default 1.2.0). */
  startLinked?: string;
  /** A signal arrives when this command line runs: oupdate is stopping from then on (as realExec, nothing starts unless forced). */
  stopAt?: string;
  /** A signal arrives while the check runs on this version (the check is killed: rc 143). */
  stopAtCheck?: string;
  /** The waiter's lock: take answers in order (then true); every take and release is recorded in calls. */
  lock?: boolean[];
  /** The owner waiter command (absent: none, as in a test run). */
  cfgArgv?: string[];
  /** Changes the scripted file system before the run. */
  onFs?: (fs: ApplyFs) => void;
  /** The waiter lock's release throws (after recording it). */
  lockReleaseThrows?: boolean;
  /** brew upgrade installs the new keg even when it exits nonzero (a postinstall failure). */
  installsOnFail?: boolean;
  /** Pids a kickstart of their job does not end (an orphaned child): still in the scripted lsof after it. */
  outlives?: string[];
  /** The faked Type B review's rc (default 0: approved; 1 holds it). */
  typeBRc?: 0 | 1;
}

/** The environment a hook of the run was started with (by its logged line). */
const hookEnv = (r: Awaited<ReturnType<typeof rcRun>>, line: string) => r.envs.find((e) => e.line === line)?.env;
/** An after that follows the README: it refuses (exit 1) on result none with a version in use other than the one before, or none read, and exits 0 on pass, fail and kept. */
const readmeAfter = (line: string, _argv: string[], opt: Parameters<Exec>[1]) => {
  if (line !== "svcctl on") return undefined;
  const e = opt?.env ?? {};
  return { rc: e.GATE_RESULT === "none" && (e.GATE_CURRENT === "" || e.GATE_CURRENT !== e.GATE_FROM) ? 1 : 0, out: "", err: "" };
};
async function rcRun(o: Rc = {}) {
  let clockT = 0;
  const candidate = o.candidate ?? "1.3.0";
  const dirs = ["/brew/Cellar", ...(o.noPrevKeg && o.startLinked ? [] : ["/brew/Cellar/gadget/1.2.0"]), ...(o.startLinked ? [`/brew/Cellar/gadget/${o.startLinked}`] : [])];
  const h = fakeHost({
    formulas: "gadget",
    verbose: `example/tap/gadget (1.2.0) < ${candidate}`,
    formulaTaps: { gadget: "example/tap" },
    lsof: [LSOF_HEAD],
    dirs: dirs.filter((d) => !(o.noPrevKeg && d.endsWith("/gadget/1.2.0"))),
    files: o.files,
    ...o.script,
  });
  let linked = o.startLinked ?? "1.2.0";
  const kegs = new Set([...(o.noPrevKeg ? [] : ["1.2.0"]), linked]);
  if (o.noPrevKeg) kegs.delete("1.2.0");
  const queue = Object.fromEntries(Object.entries(o.check ?? {}).map(([k, v]) => [k, [...v]]));
  const envs: { line: string; env?: Record<string, string>; maxBytes?: number; tail?: boolean }[] = [];
  /** A kickstart -k ends the job's process (the pid its launchctl print last named) and its children: gone from the scripted lsof. */
  const jobPid = new Map<string, string>();
  const gone = new Set<string>();
  const unreadable = () => o.optUnreadable === true || (o.optUnreadable === "after" && kegs.has(candidate));
  const exec: Exec = async (argv, opt = {}) => {
    const line = argv.join(" ");
    const kick = /launchctl kickstart -k (\S+)$/.exec(line);
    const r = await inner(argv, opt);
    const printed = /^launchctl print (\S+\/\S+)$/.exec(line);
    const pid = printed && r.rc === 0 ? /\bpid = (\d+)/.exec(r.out)?.[1] : undefined;
    if (printed && pid) jobPid.set(printed[1]!, pid);
    const was = kick ? jobPid.get(kick[1]!) : undefined;
    // Its children end with it too, unless they outlive it.
    const ended = was ? [was, ...Object.entries(o.script?.ps ?? {}).filter(([, v]) => v.ppid === was).map(([k]) => k)] : [];
    if (kick && r.rc === 0) for (const p of ended) if (!o.outlives?.includes(p)) gone.add(p);
    return r;
  };
  const inner: Exec = async (argv, opt = {}) => {
    const line = argv.join(" ");
    envs.push({ line, env: opt.env, maxBytes: opt.maxBytes, tail: opt.tail });
    if (isStopping() && !opt.force) {
      h.calls.push(`STOPPED ${line}`);
      return { rc: 143, out: "", err: "oupdate is stopping: not started" };
    }
    if (o.stopAt === line) {
      h.calls.push(line);
      await killLive(0);
      return { rc: 143, out: "", err: "" };
    }
    const extra = await o.answer?.(line, argv, opt);
    if (extra) {
      h.calls.push(line);
      return extra;
    }
    const ok = (out = "") => {
      h.calls.push(line);
      return { rc: 0, out, err: "" };
    };
    if (line === "brew info --json=v2 gadget" || line === "brew info --json=v2 example/tap/gadget") {
      return ok(JSON.stringify({ formulae: [{ name: "gadget", full_name: "example/tap/gadget", tap: "example/tap", keg_only: !!o.kegOnly, linked_keg: o.kegOnly || unreadable() ? null : linked || null, installed: [...kegs].sort().map((version) => ({ version })), versions: { stable: candidate }, revision: 0 }] }));
    }
    if (line === "/usr/bin/readlink /brew/opt/gadget") return unreadable() || !linked ? { rc: 1, out: "", err: "" } : ok(`../Cellar/gadget/${linked}\n`);
    if (line === "brew link --force example/tap/gadget") {
      linked = [...kegs].sort().at(-1) ?? "";
      return ok();
    }
    if (line === "brew unlink example/tap/gadget") return ok();
    if (line === "brew --cellar gadget") return ok("/brew/Cellar/gadget\n");
    // Dependencies: none unless a test answers otherwise.
    if (line.startsWith("brew deps ")) return ok("");
    if (line === "brew list --formula --full-name") return ok("good-a\nexample/tap/gadget\n");
    if (line === "brew list --cask") return ok("");
    if (line === "brew trust --formula --json=v1") return ok("[]");
    if (line === "brew uninstall example/tap/gadget") {
      kegs.delete(linked);
      linked = "";
      return ok();
    }
    if (line === "brew link example/tap/gadget") {
      // A keg-only formula is not linked without --force (brew warns and exits 0).
      if (!o.kegOnly) linked = [...kegs].sort().at(-1) ?? "";
      return ok();
    }
    if (line === "/opt/gate.test/check") {
      const v = opt.env?.GATE_VERSION ?? "?";
      h.calls.push(`${line} GATE_VERSION=${v}`);
      if (o.stopAtCheck === v) {
        await killLive(0);
        return { rc: 143, out: "", err: "" };
      }
      const rc = queue[v]?.shift() ?? 0;
      return { rc, out: `score ${v} 0.${rc}\n`, err: "" };
    }
    const r = await h.exec(argv, opt);
    if (argv[0]!.endsWith("lsof") && gone.size) return { ...r, out: r.out.split("\n").filter((l) => !gone.has(l.split(/\s+/)[1] ?? "")).join("\n") };
    if (argv[0] === "brew" && argv[1] === "upgrade" && (r.rc === 0 || o.installsOnFail) && argv.at(-1)!.endsWith("gadget")) {
      linked = candidate;
      kegs.add(candidate);
      dirs.push(`/brew/Cellar/gadget/${candidate}`);
      // The previous keg's directory is there for brew's view before the upgrade (a keg counts only when it is in the Cellar); noPrevKeg loses it with the upgrade.
      if (o.noPrevKeg) dirs.splice(dirs.indexOf("/brew/Cellar/gadget/1.2.0"), 1);
    }
    return r;
  };
  // The release-check state dir lists its files, as on disk; every other dir lists nothing, as in the fixture.
  const listDir = h.fs.listDir;
  h.fs.listDir = async (d) => (d.startsWith("/state.test/release-checks") ? [...h.files.keys()].filter((k) => k.startsWith(`${d}/`)).map((k) => k.slice(d.length + 1)) : listDir(d));
  const isDir = h.fs.isDir;
  h.fs.isDir = async (p) => dirs.includes(p) || isDir(p);
  o.onFs?.(h.fs);
  const locks = [...(o.lock ?? [])];
  resetStopping();
  const res = await applyHost(testConfig({ npm: null, typeBTaps: ["example/tap"], releaseChecks: [CHECK], notify: ["send-notice"], ...o.cfg }), exec, h.fs, {
    dryRun: o.dryRun ?? false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB(o.typeBRc ?? 0).typeB, now: new Date(2026, 9, 26, 4, 0),
    ownerClock: { now: () => clockT, sleep: async (ms) => void (clockT += ms), httpStatus: async () => 200 },
    ...(o.cfgArgv ? { ownerWaiterArgv: o.cfgArgv } : {}),
    ownerLock: {
      take: async (path) => {
        if (path.endsWith("brew-live.lock")) return true; // the brew marker (OUP-700) is not one of the scripted locks
        const got = locks.length ? locks.shift()! : true;
        h.calls.push(`lock ${path} ${got ? "taken" : "busy"}`);
        return got;
      },
      release: async (path) => {
        if (path.endsWith("brew-live.lock")) return;
        h.calls.push(`unlock ${path}`);
        if (o.lockReleaseThrows) throw new Error("EIO: lock release failed");
      },
    },
  });
  const brew = res.summary.find((l) => l.startsWith("  brew: ")) ?? "";
  // The release-check commands in order (before, upgrade, check, rollback, after).
  const flow = h.calls.filter((c) => c.startsWith("svcctl") || c.startsWith("brew upgrade") || c.startsWith("/opt/gate.test/check") || c.startsWith("brew uninstall") || c.startsWith("brew link ") || c.includes("kickstart"));
  return { ...h, res, brew, flow, envs, linked: () => linked, notices: () => h.calls.filter((c) => c.startsWith("send-notice")) };
}

describe("release checks in the run", () => {
  test("PASS: before, the upgrade without install cleanup, the check with GATE_VERSION, then after; cleanup skips the formula", async () => {
    const r = await rcRun();
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
    expect(r.envs.find((e) => e.line === "brew upgrade example/tap/gadget")?.env).toMatchObject({ HOMEBREW_NO_INSTALL_CLEANUP: "1" });
    expect(r.calls).toContain("brew cleanup good-a");
    expect(r.calls).not.toContain("brew cleanup");
    // The upgrade and the named cleanup only log: their last 1 MiB is kept, never a stop for size.
    for (const line of ["brew upgrade example/tap/gadget", "brew cleanup good-a"]) {
      const e = r.envs.find((x) => x.line === line);
      expect({ line, maxBytes: e?.maxBytes, tail: e?.tail }).toEqual({ line, maxBytes: 1024 * 1024, tail: true });
    }
    // A release check's own reads keep the whole answer.
    expect(r.envs.filter((x) => /^brew info --json=v2 /.test(x.line)).every((x) => x.maxBytes === undefined && x.tail === undefined)).toBe(true);
    expect(r.res.log).toContain("  gadget: release check pending — cleanup skips gadget (its previous keg is the rollback)");
    expect(r.brew).toContain("release check: gadget 1.3.0 PASS");
    expect(r.files.has(PENDING)).toBe(false);
    expect(r.writes).toContain(PENDING);
    expect(r.res.rc).toBe(0);
  });
  test("FAIL then PASS on the retry: a PASS, no rollback", async () => {
    const r = await rcRun({ check: { "1.3.0": [1, 0] } });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
    expect(r.brew).toContain("release check: gadget 1.3.0 PASS");
  });
  test("confirmed fail: rollback to the previous keg, hold, the restored version checked and passing, then after; FAILED and notified", async () => {
    const r = await rcRun({ check: { "1.3.0": [1, 1] } });
    expect(r.flow).toEqual([
      "svcctl off --now", "brew upgrade example/tap/gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "/opt/gate.test/check GATE_VERSION=1.3.0",
      "brew uninstall example/tap/gadget", "brew link example/tap/gadget", "/opt/gate.test/check GATE_VERSION=1.2.0", "svcctl on",
    ]);
    expect(r.linked()).toBe("1.2.0");
    expect(JSON.parse(r.files.get(HOLD)!)).toMatchObject({ formula: "gadget", version: "1.3.0", from: "1.2.0" });
    expect(r.brew).toContain("FAILED: release-check:gadget");
    expect(r.brew).toContain("release check: gadget 1.3.0 FAIL, rolled back to 1.2.0 (held, 1.2.0 PASS)");
    expect(r.notices().some((n) => n.includes("release check FAILED: gadget 1.3.0 — rolled back to 1.2.0") && n.includes("score 1.3.0 0.1"))).toBe(true);
    expect(r.res.rc).toBe(1);
  });
  test("the restored-version restart's helper call, past restartHelper.timeoutSec through the real wrapper and real exec, is named in the log, not a phase timeout", async () => {
    // Mutant caught: restartExec dropped from the restored-phase restartUpgraded (run-release.ts): the helper call then ends the phase ("FAILED: timeout:helper.test").
    const HELPER = "/usr/local/sbin/helper.test";
    let rolledBack = false;
    const r = await rcRun({
      check: { "1.3.0": [1, 1] },
      files: { "/Library/LaunchDaemons/sh.brew.gadget.plist": "", [HELPER]: "" },
      cfg: { restartHelper: { path: HELPER, packages: ["gadget"], timeoutSec: 1 } },
      // Only the call after the rollback runs past its bound: the restored restart.
      answer: (line, _argv, opt) => {
        if (line === "brew uninstall example/tap/gadget") rolledBack = true;
        return rolledBack && line === `sudo -n ${HELPER} gadget` ? realExec(["/bin/sh", "-c", "sleep 30"], opt) : undefined;
      },
    });
    expect(rolledBack).toBe(true);
    expect(r.brew).not.toContain("timeout:");
    expect(r.res.log).toContain(`  TIMEOUT after 1000 ms: sudo -n ${HELPER} gadget — restart helper killed (a root process may not be signalled)`);
  }, 20_000);
  test("the restored version fails too: after is not run, loud notice", async () => {
    const r = await rcRun({ check: { "1.3.0": [1, 1], "1.2.0": [1, 1] } });
    expect(r.flow.includes("svcctl on")).toBe(false);
    expect(r.res.log).toContain("  release check gadget: after not run — the host stays as before left it");
    expect(r.notices().some((n) => n.includes("🚨") && n.includes("FAILED too"))).toBe(true);
    expect(r.files.has(HOLD)).toBe(true);
  });
  test("previous keg missing at rollback: no rollback, the new version stays (held), after not run", async () => {
    const r = await rcRun({ check: { "1.3.0": [1, 1] }, noPrevKeg: true });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "/opt/gate.test/check GATE_VERSION=1.3.0"]);
    expect(r.linked()).toBe("1.3.0");
    expect(JSON.parse(r.files.get(HOLD)!)).toMatchObject({ version: "1.3.0" });
    expect(r.notices().some((n) => n.includes("rollback impossible") && n.includes("previous keg /brew/Cellar/gadget/1.2.0 is missing"))).toBe(true);
    expect(r.brew).toContain("FAILED: release-check:gadget");
  });
  test("exit 2 (could not run): no rollback, the new version stays, notified, after runs, no FAILED entry", async () => {
    const r = await rcRun({ check: { "1.3.0": [2] } });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
    expect(r.notices().some((n) => n.includes("release check gadget 1.3.0: could not run (rc 2)"))).toBe(true);
    expect(r.brew).toContain("gadget 1.3.0 check could not run (rc 2), kept");
    expect(r.brew).not.toContain("FAILED");
    expect(r.files.has(HOLD)).toBe(false);
  });
  test("an upgrade that fails after before ran: no check, after still runs", async () => {
    const r = await rcRun({ script: { upgradeRc: { "example/tap/gadget": 1 } } });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "svcctl on"]);
    expect(r.brew).toContain("gadget not upgraded, no check");
    expect(r.files.has(PENDING)).toBe(false);
  });
  test("an upgrade that hits the per-package time box stays FAILED with its after step owed", async () => {
    const r = await rcRun({ script: { timeout: ["brew upgrade example/tap/gadget"] } });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "svcctl on"]);
    expect(r.brew).toContain("FAILED: gadget");
    expect(r.res.log.some((l) => l.includes("TIMEOUT after 500 ms: brew upgrade example/tap/gadget"))).toBe(true);
    expect(r.files.has(PENDING)).toBe(false);
  });
  test("a brew upgrade that exits 0 without changing the version: no check, no rollback, notified, after runs, the record removed", async () => {
    const r = await rcRun({ check: { "1.2.0": [1, 1] }, answer: (l) => (l === "brew upgrade example/tap/gadget" ? { rc: 0, out: "", err: "" } : undefined) });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "svcctl on"]);
    expect(r.linked()).toBe("1.2.0");
    expect(r.res.log).toContain("  release check gadget: brew upgrade exited 0 but gadget is still 1.2.0 — no upgrade, no check");
    expect(r.brew).toContain("gadget upgrade changed nothing (still 1.2.0), no check");
    expect(r.notices().some((n) => n.includes("brew upgrade exited 0 but the version in use is still 1.2.0"))).toBe(true);
    expect(r.files.has(PENDING)).toBe(false);
    expect(r.files.has(HOLD)).toBe(false);
  });
  test("another updater installed the candidate (its only keg) before the gated upgrade read the version: no check, the only keg kept", async () => {
    const r = await rcRun({ startLinked: "1.3.0", noPrevKeg: true, check: { "1.3.0": [1, 1] } });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "svcctl on"]);
    expect(r.calls.some((c) => c.startsWith("brew uninstall"))).toBe(false);
    expect(r.linked()).toBe("1.3.0");
    expect(r.files.has(HOLD)).toBe(false);
  });
  test("a record an earlier run wrote with to === from (no version change) is no upgrade: no check, after runs", async () => {
    const left = JSON.stringify({ formula: "gadget", full: "example/tap/gadget", rack: "/brew/Cellar/gadget", from: "1.2.0", to: "1.2.0", upgraded: true, upgradeStarted: true, beforeRan: true, at: "2026-10-25 04:00" });
    const r = await rcRun({ check: { "1.2.0": [1, 1] }, script: { formulas: "", verbose: "" }, files: { [PENDING]: left } });
    expect(r.flow).toEqual(["svcctl on"]);
    expect(r.files.has(PENDING)).toBe(false);
  });
  test("before failing: not upgraded, after still runs", async () => {
    const r = await rcRun({ answer: (l) => (l === "svcctl off --now" ? { rc: 3, out: "", err: "" } : undefined) });
    expect(r.flow).toEqual(["svcctl off --now", "svcctl on"]);
    expect(r.brew).toContain("FAILED: gadget");
  });
  test("runAs: before, the check and after run through sudo -n -u <user> -H", async () => {
    const SUDO = "/usr/bin/sudo -n -u gate -H --preserve-env=GATE_VERSION --";
    const r = await rcRun({ cfg: { releaseChecks: [{ ...CHECK, command: ["/opt/gate.test/run"], runAs: "gate" }] } });
    expect(r.calls).toContain(`${SUDO} /opt/gate.test/run`);
    expect(r.envs.find((e) => e.line === `${SUDO} /opt/gate.test/run`)?.env).toEqual({ GATE_VERSION: "1.3.0" });
    // The hooks name the variables they get (before, after), the check keeps its one.
    const HOOK = "/usr/bin/sudo -n -u gate -H --preserve-env=GATE_FORMULA,GATE_FROM,GATE_VERSION,GATE_RESULT,GATE_CURRENT --";
    expect(r.calls).toContain(`${HOOK} svcctl off --now`);
    expect(r.calls).toContain(`${HOOK} svcctl on`);
    expect(r.envs.find((e) => e.line === `${HOOK} svcctl on`)?.env).toEqual({ GATE_FORMULA: "gadget", GATE_FROM: "1.2.0", GATE_VERSION: "1.3.0", GATE_RESULT: "pass", GATE_CURRENT: "1.3.0" });
  });
  test("next run: the held version is not upgraded to (logged HELD by release check), neither before nor after runs", async () => {
    const r = await rcRun({ files: { [HOLD]: JSON.stringify({ formula: "gadget", version: "1.3.0", from: "1.2.0", at: "2026-10-25 04:00" }) } });
    expect(r.flow).toEqual([]);
    expect(r.res.log.some((l) => l.includes("holding gadget 1.3.0 (HELD by release check"))).toBe(true);
    expect(r.brew).toContain("HELD by release check: gadget 1.3.0");
    expect(r.res.plan.holds).toEqual({ "formula:gadget": "held by release check: 1.3.0" });
  });
  test("the held release is in the result file's held list once, as a bare name", async () => {
    const r = await rcRun({ files: { [HOLD]: JSON.stringify({ formula: "gadget", version: "1.3.0", from: "1.2.0", at: "2026-10-25 04:00" }) } });
    expect(JSON.parse(r.files.get("/state.test/last-run.json")!).held).toEqual(["gadget"]);
  });
  test("a newer version than the held one is tried normally", async () => {
    const r = await rcRun({ candidate: "1.4.0", files: { [HOLD]: JSON.stringify({ formula: "gadget", version: "1.3.0", from: "1.2.0", at: "2026-10-25 04:00" }) } });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "/opt/gate.test/check GATE_VERSION=1.4.0", "svcctl on"]);
    expect(r.brew).toContain("release check: gadget 1.4.0 PASS");
    expect(r.files.has(HOLD)).toBe(false);
  });
  test("not outdated: neither before nor after", async () => {
    const r = await rcRun({ script: { formulas: "", verbose: "" } });
    expect(r.flow).toEqual([]);
  });
  test("dry run: says what it would run, runs none of it and writes nothing", async () => {
    const r = await rcRun({ dryRun: true });
    expect(r.flow).toEqual([]);
    expect(r.writes).toEqual(["/state.test/freshness.json"]); // only the freshness record
    expect(r.res.log).toContain("  dry-run: release check gadget: would run before [svcctl off --now], the upgrade to 1.3.0 keeping the previous keg 1.2.0, the owner restart, the check [/opt/gate.test/check] with GATE_VERSION=1.3.0, then after [svcctl on]");
  });
  describe("one restart per service per run (OUP-702)", () => {
    const LBL = "org.example.gadget";
    const AGENT = `/home.test/Library/LaunchAgents/${LBL}.plist`;
    const KICK = `launchctl kickstart -k gui/501/${LBL}`;
    const OLD = `${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`;
    /** A named owner with a custom label and no staleOwners entry, running from the previous keg: the stale-keg step restarts it, then the check names it again. */
    const scene = (o: { failFirst?: "rc" | "timeout"; keepOld?: boolean; samePidNewKeg?: boolean } = {}) => {
      let kicked = 0;
      let tried = 0;
      return {
        script: { lsof: [OLD], ps: { "77": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
        onFs: (fs: ApplyFs) => {
          const exists = fs.exists;
          fs.exists = async (p: string) => p === AGENT || exists(p);
        },
        answer: (line: string, argv: string[]) => {
          if (line === KICK) {
            tried++;
            if (tried === 1 && o.failFirst === "timeout") return { rc: 143, out: "", err: "", timedOut: true };
            if (tried === 1 && o.failFirst === "rc") return { rc: 1, out: "", err: "" };
            kicked++;
            return { rc: 0, out: "", err: "" };
          }
          if (line === "launchctl print gui/501") return { rc: 0, out: `gui/501 = {\n\tservices = {\n\t\t      77      - \t${LBL}\n\t}\n}\n`, err: "" };
          if (line === `launchctl print gui/501/${LBL}`) {
            return { rc: 0, out: `\tstate = running\n\tpid = ${kicked && !o.keepOld && !o.samePidNewKeg ? 77 + 11 * kicked : 77}\n\tpath = ${AGENT}\n`, err: "" };
          }
          if (argv[0]!.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
          if (argv[0]!.endsWith("lsof") && argv.includes("-p")) {
            const pid = argv[argv.indexOf("-p") + 1];
            return { rc: 0, out: `${LSOF_HEAD}gadget ${pid} u txt REG 1,4 1 2 /brew/Cellar/gadget/${pid === "77" && !(o.samePidNewKeg && kicked) ? "1.2.0" : "1.3.0"}/bin/gadget\n`, err: "" };
          }
          return undefined;
        },
      };
    };
    const OWNED = { releaseChecks: [{ ...CHECK, owners: [LBL] }] };
    const kicks = (r: { calls: string[] }) => r.calls.filter((c) => c === KICK).length;

    test("reproduction: a named owner the stale-keg step restarted is restarted only once; the check still verifies it", async () => {
      // Fails on: kegs.ts recording nothing in restartedTargets (two kickstarts of one target before the fix); the check must still run on the verified owner.
      const r = await rcRun({ cfg: OWNED, ...scene() });
      expect(kicks(r)).toBe(1);
      expect(r.flow).toContain("/opt/gate.test/check GATE_VERSION=1.3.0");
      expect(r.res.log).toContain(`  release check owner: ${LBL} restarted this run after the upgrade, healthy — not restarted again`);
    });
    test("a restart that answered 0 while the process stays on the old keg never lets the check pass: it is verified, not trusted", async () => {
      // Fails on: the recorded target skipping the verification (the check would run against a process still on the retired keg).
      const r = await rcRun({ cfg: OWNED, ...scene({ keepOld: true }) });
      expect(kicks(r)).toBe(1);
      expect(r.flow).not.toContain("/opt/gate.test/check GATE_VERSION=1.3.0");
      expect(r.res.log.some((l) => l.includes("release check owner:") && /FAILED|not healthy|still on/.test(l))).toBe(true);
    });
    test("the pid the stale-keg step saw is carried to the check: a restart that answered 0 but left the same pid is not taken for a new process", async () => {
      // Fails on: the recorded owner keeping the pid "?" of a named owner, for which "a new pid" proved nothing.
      const r = await rcRun({ cfg: OWNED, ...scene({ samePidNewKeg: true }) });
      expect(kicks(r)).toBe(1);
      expect(r.flow).not.toContain("/opt/gate.test/check GATE_VERSION=1.3.0");
    });
    test("a rollback voids the recorded restarts: the log says so, and the rollback's own restart still happens (OUP-702)", async () => {
      // Fails on: no kegsChanged call in rollback (release-checks.ts): a later check would trust a restart made before the keg it ran on was rejected.
      const r = await rcRun({ cfg: OWNED, ...scene(), check: { "1.3.0": [1, 1], "1.2.0": [0] } });
      expect(r.res.log).toContain("  release check gadget: a rollback changes a keg, so the restarts recorded earlier this run are void and the next check restarts its owners itself");
    });
    test("no rollback, no voiding line", async () => {
      const r = await rcRun({ cfg: OWNED, ...scene() });
      expect(r.res.log.some((l) => l.includes("the restarts recorded earlier this run are void"))).toBe(false);
    });
    test("a pid saved by an earlier run does not override the pid the stale-keg step saw this run (OUP-707)", async () => {
      // Fails on: `old && q.pid === "?"` in run-release.ts (the saved pid 55 kept): a restart that answered 0 and left the same pid 77 then counted as a new process (77 is not 55).
      const saved = { formula: "gadget", full: "example/tap/gadget", rack: "/brew/Cellar/gadget", from: "1.2.0", to: "1.3.0", beforeRan: true, upgradeStarted: true, upgraded: true, at: "x", owners: [{ label: LBL, target: `gui/501/${LBL}`, pid: "55", keg: "/brew/Cellar/gadget/1.2.0", named: true }] };
      // Past its restart the process (same pid number) maps the new keg only, so the scan no longer lists pid 77 on the old one: what decides is the pid.
      const mk = () => {
        const sc = scene({ samePidNewKeg: true });
        let kicked = false;
        return { ...sc, answer: (line: string, argv: string[]) => {
          if (line === KICK) kicked = true;
          if (kicked && argv[0]!.endsWith("lsof") && !argv.includes("-p") && !argv.includes("-iTCP")) return { rc: 0, out: LSOF_HEAD, err: "" };
          return sc.answer(line, argv);
        } };
      };
      const sc = mk();
      // The upgrade was made by the earlier run: gadget is installed on 1.3.0 and nothing is outdated now.
      const r = await rcRun({ cfg: OWNED, ...sc, script: { ...sc.script, formulas: "", verbose: "" }, startLinked: "1.3.0", files: { [PENDING]: JSON.stringify(saved) } });
      expect(kicks(r)).toBe(1);
      expect(r.flow).not.toContain("/opt/gate.test/check GATE_VERSION=1.3.0");
      // The control: with no saved pid the same scene fails the same way (pid 77 recorded this run), so the saved one changes nothing.
      const sc2 = mk();
      const r2 = await rcRun({ cfg: OWNED, ...sc2, script: { ...sc2.script, formulas: "", verbose: "" }, startLinked: "1.3.0", files: { [PENDING]: JSON.stringify({ ...saved, owners: [] }) } });
      expect(kicks(r2)).toBe(1);
      expect(r2.flow).not.toContain("/opt/gate.test/check GATE_VERSION=1.3.0");
    });
    for (const how of ["rc", "timeout"] as const) {
      test(`a restart that ${how === "rc" ? "failed" : "timed out"} in the stale-keg step is not recorded: the check restarts the owner itself`, async () => {
        const r = await rcRun({ cfg: OWNED, ...scene({ failFirst: how }) });
        expect(kicks(r)).toBe(2);
        expect(r.flow).toContain("/opt/gate.test/check GATE_VERSION=1.3.0");
      });
    }
    test("a rollback of one check voids the record for the next: the service that mapped the rejected keg is restarted again, then the next check runs (two formulas)", async () => {
      // Fails on: both clear() lines of rcEnv.kegsChanged (run.ts) deleted: S stays recorded, is only verified, maps the deleted gadget keg and fails the next check's owner step.
      // gadget (A) fails and rolls back; widget (B) names the owner S only; S maps A's old keg, so the stale-keg step restarted it once and recorded it.
      const widgetKegs = new Set(["1.0.0"]);
      let widgetLinked = "1.0.0";
      // The rollback's uninstall removes gadget's new keg from the disk too, so a service still mapping it is not healthy (the reason the clear() lines exist).
      let gadgetNewGone = false;
      const base = scene();
      const WCHECK = { ...CHECK, formula: "example/tap/widget", command: ["/opt/gate.test/check-w"], owners: [LBL] };
      const r = await rcRun({
        cfg: { releaseChecks: [CHECK, WCHECK] },
        script: { ...base.script, formulas: "gadget\nwidget", verbose: "example/tap/gadget (1.2.0) < 1.3.0\nexample/tap/widget (1.0.0) < 2.0.0", formulaTaps: { gadget: "example/tap", widget: "example/tap" } },
        onFs: (fs) => {
          base.onFs(fs);
          const isDir = fs.isDir;
          fs.isDir = async (p2) => (p2.startsWith("/brew/Cellar/widget/") ? widgetKegs.has(p2.split("/").at(-1)!) : gadgetNewGone && p2 === "/brew/Cellar/gadget/1.3.0" ? false : isDir(p2));
        },
        check: { "1.3.0": [1, 1] },
        answer: (line, argv, opt) => {
          const ok = (out = "") => ({ rc: 0, out, err: "" });
          if (line === "brew uninstall example/tap/gadget") gadgetNewGone = true;
          // S's first restart (pid 88) mapped the new gadget keg; the restart after the rollback (pid 99) maps the restored one.
          if (gadgetNewGone && argv[0]!.endsWith("lsof") && argv.includes("-p") && Number(argv[argv.indexOf("-p") + 1]) > 88) return ok(`${LSOF_HEAD}gadget ${argv[argv.indexOf("-p") + 1]} u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`);
          if (line === "/opt/gate.test/check-w") return ok("score\n");
          if (/^brew info --json=v2 (example\/tap\/)?widget$/.test(line)) return ok(JSON.stringify({ formulae: [{ name: "widget", full_name: "example/tap/widget", tap: "example/tap", keg_only: false, linked_keg: widgetLinked, installed: [...widgetKegs].sort().map((version) => ({ version })), versions: { stable: "2.0.0" }, revision: 0 }] }));
          if (line === "/usr/bin/readlink /brew/opt/widget") return ok(`../Cellar/widget/${widgetLinked}\n`);
          if (line === "brew --cellar widget") return ok("/brew/Cellar/widget\n");
          if (line === "brew upgrade example/tap/widget") {
            widgetKegs.add("2.0.0");
            widgetLinked = "2.0.0";
            return ok();
          }
          return base.answer(line, argv);
        },
      });
      const link = r.calls.indexOf("brew link example/tap/gadget");
      const widgetCheck = r.calls.indexOf("/opt/gate.test/check-w");
      expect(link).toBeGreaterThan(-1);
      expect(widgetCheck).toBeGreaterThan(link);
      expect(r.calls.slice(link, widgetCheck).filter((c) => c === KICK).length).toBe(1);
      expect(kicks(r)).toBe(2);
      expect(gadgetNewGone).toBe(true);
      expect(r.res.log.some((l) => l.includes("not healthy after restart") || l.includes("deleted keg"))).toBe(false);
    });
    test("the rollback's restart still happens after a failed check (the recorded set is not used there)", async () => {
      // Fails only when both are lost: the `phase === "new"` condition of the skip (run-release.ts) and the clearing of the records by the rollback (run.ts kegsChanged): the restored
      // version's owner would then not be restarted. Each alone leaves this test green (the other still empties or ignores the record).
      const r = await rcRun({ cfg: OWNED, ...scene(), check: { "1.3.0": [1, 1], "1.2.0": [0] } });
      const rolled = r.calls.indexOf("brew link example/tap/gadget");
      expect(rolled).toBeGreaterThan(-1);
      expect(r.calls.lastIndexOf(KICK)).toBeGreaterThan(rolled);
      expect(kicks(r)).toBe(2);
    });
    test("a dry run restarts nothing", async () => {
      const r = await rcRun({ cfg: OWNED, ...scene(), dryRun: true });
      expect(kicks(r)).toBe(0);
      expect(r.flow).toEqual([]);
    });
    describe("a label that is also the formula's own service, restarted by the run's restart step (cases not changed here)", () => {
      const HELPER = "/usr/local/sbin/helper.test";
      const SVC_LABEL = "sh.brew.gadget";
      const SVC_PLIST = `/Library/LaunchDaemons/${SVC_LABEL}.plist`;
      const sys = () => {
        let kicked = 0;
        return {
          onFs: (fs: ApplyFs) => {
            const exists = fs.exists;
            fs.exists = async (p: string) => p === SVC_PLIST || p === HELPER || exists(p);
          },
          answer: (line: string, argv: string[]) => {
            if (line === `sudo -n launchctl kickstart -k system/${SVC_LABEL}` || line === `sudo -n ${HELPER} gadget`) {
              kicked++;
              return { rc: 0, out: "", err: "" };
            }
            if (line === `launchctl print system/${SVC_LABEL}`) return { rc: 0, out: `\tstate = running\n\tpid = ${77 + 11 * kicked}\n\tpath = ${SVC_PLIST}\n`, err: "" };
            if (argv[0]!.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
            if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: `${LSOF_HEAD}gadget ${argv[argv.indexOf("-p") + 1]} u txt REG 1,4 1 2 /brew/Cellar/gadget/1.3.0/bin/gadget\n`, err: "" };
            return undefined;
          },
        };
      };
      const NAMED = { releaseChecks: [{ ...CHECK, owners: [SVC_LABEL] }] };
      /** Every restart of the one service in the run: the detached starts, the helper runs and the kickstarts. */
      const restartsOf = (r: { calls: string[]; spawned: string[][] }) => ({
        detached: r.spawned.length,
        inline: r.calls.filter((c) => c === `sudo -n ${HELPER} gadget` || c === `sudo -n launchctl kickstart -k system/${SVC_LABEL}`).length,
      });
      test("a target the restart step recorded is voided by a rollback too (the older gap)", async () => {
        // Fails on: no kegsChanged on the rollback path: the restart step's record stayed trusted after the keg it restarted onto was rejected.
        const r = await rcRun({ cfg: NAMED, ...sys(), check: { "1.3.0": [1, 1], "1.2.0": [0] } });
        expect(r.res.log).toContain("  release check gadget: a rollback changes a keg, so the restarts recorded earlier this run are void and the next check restarts its owners itself");
      });
      test("(b) a detached restart helper for the package, the label also named in owners: the step schedules a deferred restart and the check starts a second detached one, and does not run its command this run (pinned as it is today, not changed by OUP-702)", async () => {
        const r = await rcRun({ cfg: { ...NAMED, restartHelper: { path: HELPER, packages: ["gadget"], detached: ["gadget"] } }, ...sys() });
        expect(restartsOf(r)).toEqual({ detached: 2, inline: 0 });
        expect(r.flow).not.toContain("/opt/gate.test/check GATE_VERSION=1.3.0");
      });
      test("(b) with a stale process the scan sees: the stale-keg step's kickstart is not recorded, the check does what it did before (OUP-702)", async () => {
        // Fails on: recording the stale-keg step's restart of a package in restartHelper.detached: the check then ran across the scheduled restart.
        const scene = sys();
        const answer = scene.answer;
        const r = await rcRun({
          cfg: { ...NAMED, restartHelper: { path: HELPER, packages: ["gadget"], detached: ["gadget"] } },
          ...scene,
          script: { lsof: [`${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`], ps: { "77": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
          answer: (line, argv) => (line === "launchctl print system" ? { rc: 0, out: `system = {\n\tservices = {\n\t\t      77      - \t${SVC_LABEL}\n\t}\n}\n`, err: "" } : answer(line, argv)),
        });
        expect(r.calls).toContain(`sudo -n launchctl kickstart -k system/${SVC_LABEL}`);
        expect(r.res.log.some((l) => l.includes("restarted this run after the upgrade"))).toBe(false);
        expect(r.spawned.length).toBe(2);
      });
      test("(c) a labelRestart command for the label, also named in owners: the step hands it to the command and the check restarts it too, then runs (pinned as it is today, not changed by OUP-702)", async () => {
        const r = await rcRun({ cfg: { ...NAMED, labelRestart: { [SVC_LABEL]: ["/opt/handoff.test/restart"] } }, ...sys() });
        expect(restartsOf(r)).toEqual({ detached: 1, inline: 1 });
        expect(r.flow).toContain("/opt/gate.test/check GATE_VERSION=1.3.0");
      });
    });
  });
  test("a staleOwners job on the previous keg is restarted inline before the check, never queued for the waiter", async () => {
    const gui = "gui/501 = {\n\tservices = {\n\t\t      77      - \torg.example.gadget\n\t}\n}\n";
    let prints = 0;
    const r = await rcRun({
      cfg: { staleOwners: [{ match: "org.example.gadget", probe: ["/opt/svc.test/idle"] }] },
      script: { lsof: [`${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`], ps: { "77": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
      answer: (line, argv) => {
        if (line === "launchctl print gui/501") return { rc: 0, out: gui, err: "" };
        if (line === "launchctl print gui/501/org.example.gadget") {
          prints++;
          return { rc: 0, out: `\tstate = running\n\tpid = ${prints <= 2 ? 77 : 88}\n\tpath = /home.test/Library/LaunchAgents/org.example.gadget.plist\n`, err: "" };
        }
        if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: `${LSOF_HEAD}gadget ${argv[argv.indexOf("-p") + 1]} u txt REG 1,4 1 2 /brew/Cellar/gadget/1.3.0/bin/gadget\n`, err: "" };
        return undefined;
      },
    });
    expect(r.spawned).toEqual([]);
    expect([...r.files.keys()].some((k) => k.includes("/queue/"))).toBe(false);
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "launchctl kickstart -k gui/501/org.example.gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
    expect(r.res.log).toContain("  release check owner: restarted org.example.gadget");
  });
});

describe("release checks: review fixes (OUP review of feat/release-checks)", () => {
  const SVC = { staleOwners: [{ match: "org.example.gadget", probe: ["/opt/svc.test/idle"] }] };
  const gui = "gui/501 = {\n\tservices = {\n\t\t      77      - \torg.example.gadget\n\t}\n}\n";
  /** An owner on the previous keg (pid 77), restarted onto pid 88; `print` overrides launchctl print of the job. */
  const owner = (print?: (n: number) => string | undefined) => {
    let prints = 0;
    return {
      script: { lsof: [`${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`], ps: { "77": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
      answer: (line: string, argv: string[]) => {
        if (line === "launchctl print gui/501") return { rc: 0, out: gui, err: "" };
        if (line === "launchctl print gui/501/org.example.gadget") {
          prints++;
          const custom = print?.(prints);
          if (custom === "") return { rc: 113, out: "", err: "not found" };
          return { rc: 0, out: custom ?? `\tstate = running\n\tpid = ${prints <= 2 ? 77 : 88}\n\tpath = /home.test/Library/LaunchAgents/org.example.gadget.plist\n`, err: "" };
        }
        if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: `${LSOF_HEAD}gadget ${argv[argv.indexOf("-p") + 1]} u txt REG 1,4 1 2 /brew/Cellar/gadget/1.3.0/bin/gadget\n`, err: "" };
        return undefined;
      },
    };
  };

  test("1: a signal after before: after still runs (forced past the stop) from the stop tasks, and only then is the record changed", async () => {
    const r = await rcRun({ stopAt: "brew upgrade example/tap/gadget" });
    expect(r.flow.filter((c) => c.startsWith("svcctl"))).toEqual(["svcctl off --now"]);
    expect(r.files.has(PENDING)).toBe(true);
    await runStopTasks(() => {});
    expect(r.calls.filter((c) => c.startsWith("svcctl"))).toEqual(["svcctl off --now", "svcctl on"]);
    expect(r.envs.find((e) => e.line === "svcctl on")).toBeDefined();
    // after ran, the check never did: the record stays for the next run's check, with no after owed.
    expect(JSON.parse(r.files.get(PENDING)!)).toMatchObject({ beforeRan: true, afterRan: true });
    expect(JSON.parse(r.files.get(PENDING)!).ended).toBeUndefined();
    resetStopping();
  });
  test("1: an after that does not run (it fails) keeps the record, so the next run owes it", async () => {
    const r = await rcRun({ answer: (l) => (l === "svcctl on" ? { rc: 1, out: "", err: "" } : undefined) });
    expect(JSON.parse(r.files.get(PENDING)!)).toMatchObject({ ended: true, beforeRan: true, verdict: "pass" });
    expect(JSON.parse(r.files.get(PENDING)!).afterRan).toBeUndefined();
    const next = await rcRun({ startLinked: "1.3.0", script: { formulas: "", verbose: "" }, files: { [PENDING]: r.files.get(PENDING)! } });
    expect(next.flow).toEqual(["svcctl on"]);
    expect(next.files.has(PENDING)).toBe(false);
  });

  test("2: a planned upgrade that depends on an outdated gated formula waits; the gated one upgrades as its own checked step", async () => {
    const r = await rcRun({
      script: { formulas: "good-a gadget", verbose: "good-a (1.0) < 1.1\nexample/tap/gadget (1.2.0) < 1.3.0", formulaTaps: { "good-a": "homebrew/core", gadget: "example/tap" } },
      answer: (l) => (l === "brew deps --include-build --include-optional good-a" ? { rc: 0, out: "zlib\ngadget\n", err: "" } : undefined),
    });
    expect(r.calls).not.toContain("brew upgrade good-a");
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
    expect(r.res.log).toContain("  good-a: not upgraded this run — it depends on gadget, which a release check gates; retried next run");
  });
  test("2: a dependent of a held gated formula is not upgraded either (it would pull the held release in)", async () => {
    const r = await rcRun({
      script: { formulas: "good-a gadget", verbose: "good-a (1.0) < 1.1\nexample/tap/gadget (1.2.0) < 1.3.0", formulaTaps: { "good-a": "homebrew/core", gadget: "example/tap" } },
      files: { [HOLD]: JSON.stringify({ formula: "gadget", version: "1.3.0", from: "1.2.0", at: "2026-10-25 04:00" }) },
      answer: (l) => (l === "brew deps --include-build --include-optional good-a" ? { rc: 0, out: "gadget\n", err: "" } : undefined),
    });
    expect(r.calls.some((c) => c.startsWith("brew upgrade"))).toBe(false);
    expect(r.res.log).toContain("  good-a: not upgraded this run — it depends on gadget, which a release check gates; retried next run");
  });
  test("2: two dependency reads that time out are not two upgrades that hit the time box: the gated upgrade still runs", async () => {
    // Fails at src/apply/run.ts (`if (res.timedOut && o.soft) { b.capHits++`): every soft timeout counted, so two slow `brew deps` reads opened the breaker and the gated formula's upgrade was skipped.
    const r = await rcRun({
      script: { formulas: "good-a good-b gadget", verbose: "good-a (1.0) < 1.1\ngood-b (1.0) < 1.1\nexample/tap/gadget (1.2.0) < 1.3.0", formulaTaps: { "good-a": "homebrew/core", "good-b": "homebrew/core", gadget: "example/tap" } },
      answer: (l) => (l.startsWith("brew deps ") && (l.endsWith(" good-a") || l.endsWith(" good-b")) ? { rc: 124, out: "", err: "", timedOut: true } : undefined),
    });
    expect(r.calls).toContain("brew upgrade example/tap/gadget");
    expect(r.res.log.join("\n")).not.toContain("in a row hit the");
  });
  test("2: unreadable dependencies of a planned upgrade: held (fail closed) while a gated formula is outdated", async () => {
    const r = await rcRun({
      script: { formulas: "good-a gadget", verbose: "good-a (1.0) < 1.1\nexample/tap/gadget (1.2.0) < 1.3.0", formulaTaps: { "good-a": "homebrew/core", gadget: "example/tap" } },
      answer: (l) => (l === "brew deps --include-build --include-optional good-a" ? { rc: 1, out: "", err: "" } : undefined),
    });
    expect(r.calls).not.toContain("brew upgrade good-a");
    expect(r.res.log).toContain("  good-a: not upgraded this run — its dependencies could not be read while gadget is gated by a release check");
  });
  // brew as it answers: a plain `brew deps` of an installed formula lists its installed keg's runtime
  // dependencies; any include flag lists the candidate's declared ones (build ones with --include-build).
  const declaredDeps = (adds: "runtime" | "build-only") => (l: string) => {
    if (!l.startsWith("brew deps ") || !l.endsWith(" good-a")) return undefined;
    const flags = l.split(" ").slice(2, -1);
    const declared = flags.some((f) => f.startsWith("--include-"));
    return { rc: 0, out: declared && (adds === "runtime" || flags.includes("--include-build")) ? "zlib\ngadget\n" : "zlib\n", err: "" };
  };
  for (const adds of ["runtime", "build-only"] as const) {
    test(`2: another formula's new release adds a held gated formula as a ${adds} dependency (its installed release does not): it waits, read from the candidate's declared dependencies`, async () => {
      const r = await rcRun({
        script: { formulas: "good-a gadget", verbose: "good-a (1.0) < 1.1\nexample/tap/gadget (1.2.0) < 1.3.0", formulaTaps: { "good-a": "homebrew/core", gadget: "example/tap" } },
        files: { [HOLD]: JSON.stringify({ formula: "gadget", version: "1.3.0", from: "1.2.0", at: "2026-10-25 04:00" }) },
        answer: declaredDeps(adds),
      });
      expect(r.calls.filter((c) => c.startsWith("brew deps"))).toEqual(["brew deps --include-build --include-optional good-a"]);
      expect(r.calls.some((c) => c.startsWith("brew upgrade"))).toBe(false);
      expect(r.res.log).toContain("  good-a: not upgraded this run — it depends on gadget, which a release check gates; retried next run");
    });
  }
  test("2: dependencies listed in a form that is not package names: held (fail closed)", async () => {
    const r = await rcRun({
      script: { formulas: "good-a gadget", verbose: "good-a (1.0) < 1.1\nexample/tap/gadget (1.2.0) < 1.3.0", formulaTaps: { "good-a": "homebrew/core", gadget: "example/tap" } },
      answer: (l) => (l === "brew deps --include-build --include-optional good-a" ? { rc: 0, out: "{garbage\x00", err: "" } : undefined),
    });
    expect(r.calls).not.toContain("brew upgrade good-a");
    expect(r.res.log).toContain("  good-a: not upgraded this run — its dependencies could not be read while gadget is gated by a release check");
  });
  test("2: no gated formula outdated: dependencies are not queried", async () => {
    const r = await rcRun({ script: { formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" } } });
    expect(r.calls).toContain("brew upgrade good-a");
    expect(r.calls.some((c) => c.startsWith("brew deps"))).toBe(false);
  });
  for (const held of [true, false]) {
    test(`2: a gated formula not installed${held ? " (its release held)" : ""} gates a dependent too: brew would install it fresh, unchecked`, async () => {
      const r = await rcRun({
        script: { formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" } },
        ...(held ? { files: { [HOLD]: JSON.stringify({ formula: "gadget", version: "1.3.0", from: "1.2.0", at: "2026-10-25 04:00" }) } } : {}),
        answer: (l) => (l === "brew list --formula --full-name" ? { rc: 0, out: "good-a\n", err: "" } : l === "brew deps --include-build --include-optional good-a" ? { rc: 0, out: "zlib\ngadget\n", err: "" } : undefined),
      });
      expect(r.calls.some((c) => c.startsWith("brew upgrade"))).toBe(false);
      expect(r.res.log).toContain("  good-a: not upgraded this run — it depends on gadget, which a release check gates; retried next run");
    });
  }
  test("2: the installed list cannot be read: every gated formula gates its dependents (fail closed)", async () => {
    const r = await rcRun({
      script: { formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" } },
      answer: (l) => (l === "brew list --formula --full-name" ? { rc: 1, out: "", err: "" } : l === "brew deps --include-build --include-optional good-a" ? { rc: 0, out: "gadget\n", err: "" } : undefined),
    });
    expect(r.calls).not.toContain("brew upgrade good-a");
  });
  test("2: a gated formula not installed does not hold an upgrade that does not depend on it", async () => {
    const r = await rcRun({
      script: { formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" } },
      answer: (l) => (l === "brew list --formula --full-name" ? { rc: 0, out: "good-a\n", err: "" } : undefined),
    });
    expect(r.calls).toContain("brew deps --include-build --include-optional good-a");
    expect(r.calls).toContain("brew upgrade good-a");
  });

  test("3: a record a killed run left without its installed version: inferred before the stale-keg scan, so the owner restarts before the check", async () => {
    const o = owner();
    const left = JSON.stringify({ formula: "gadget", full: "example/tap/gadget", rack: "/brew/Cellar/gadget", from: "1.2.0", beforeRan: true, at: "2026-10-25 04:00" });
    const r = await rcRun({ ...o, cfg: SVC, startLinked: "1.3.0", script: { ...o.script, formulas: "", verbose: "" }, files: { [PENDING]: left } });
    expect(r.flow).toEqual(["launchctl kickstart -k gui/501/org.example.gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
  });

  test("an earlier run's owner restart, its check not run: the owner respawned on the previous keg since is restarted again before the check", async () => {
    const o = owner();
    const left = JSON.stringify({ formula: "gadget", full: "example/tap/gadget", rack: "/brew/Cellar/gadget", from: "1.2.0", to: "1.3.0", upgraded: true, upgradeStarted: true, ownerRestarted: true, beforeRan: true, at: "2026-10-25 04:00" });
    const r = await rcRun({ ...o, cfg: SVC, startLinked: "1.3.0", script: { ...o.script, formulas: "", verbose: "" }, files: { [PENDING]: left } });
    expect(r.flow).toEqual(["launchctl kickstart -k gui/501/org.example.gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
    expect(r.res.log).toContain("  release check gadget: pid 77 maps /brew/Cellar/gadget/1.2.0 before the check — its owners are restarted first");
    expect(r.res.log).toContain("  release check gadget: no process maps a gadget keg other than /brew/Cellar/gadget/1.3.0 after its owners restarted");
  });
  test("an earlier run's owner restart, its check not run, the previous keg still free: the check runs without another restart", async () => {
    const o = owner();
    const left = JSON.stringify({ formula: "gadget", full: "example/tap/gadget", rack: "/brew/Cellar/gadget", from: "1.2.0", to: "1.3.0", upgraded: true, upgradeStarted: true, ownerRestarted: true, beforeRan: true, at: "2026-10-25 04:00" });
    const r = await rcRun({ ...o, cfg: SVC, startLinked: "1.3.0", script: { ...o.script, lsof: [LSOF_HEAD], formulas: "", verbose: "" }, files: { [PENDING]: left } });
    expect(r.flow).toEqual(["/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
  });
  test("an earlier run's owner restart, its check not run, the processes unreadable now: no check this run (the wait counted), after runs", async () => {
    const o = owner();
    const left = JSON.stringify({ formula: "gadget", full: "example/tap/gadget", rack: "/brew/Cellar/gadget", from: "1.2.0", to: "1.3.0", upgraded: true, upgradeStarted: true, ownerRestarted: true, beforeRan: true, at: "2026-10-25 04:00" });
    const r = await rcRun({ ...o, cfg: SVC, startLinked: "1.3.0", script: { ...o.script, formulas: "", verbose: "" }, files: { [PENDING]: left },
      answer: (line, argv) => (argv[0]!.endsWith("lsof") && !argv.includes("-p") ? { rc: 1, out: "", err: "" } : o.answer(line, argv)) });
    expect(r.flow.some((c) => c.startsWith("/opt/gate.test/check"))).toBe(false);
    expect(r.res.log).toContain("  release check gadget: the gadget processes could not be read before the check");
    expect(JSON.parse(r.files.get(PENDING)!)).toMatchObject({ unresolvedWaits: 1 });
    expect(r.flow.at(-1)).toBe("svcctl on");
  });

  test("4: a failed owner restart is appended to the failed file (never rewritten), so a live waiter's entry is not lost", async () => {
    const o = owner((n) => (n <= 2 ? undefined : "\tstate = exited\n"));
    const appends: string[] = [];
    const r = await rcRun({ ...o, cfg: { ...SVC }, script: o.script, files: { "/state.test/owner-restarts/failed": "org.example.other\n" }, onFs: (fs) => {
      fs.appendFile = async (p, text) => void appends.push(`${p}:${text}`);
    } });
    expect(appends).toEqual(["/state.test/owner-restarts/failed:org.example.gadget\n"]);
    expect(r.writes).not.toContain("/state.test/owner-restarts/failed");
    expect(r.flow.some((c) => c.startsWith("/opt/gate.test/check"))).toBe(false);
  });

  test("5: keg-only: from and to come from the opt link; the check runs", async () => {
    const r = await rcRun({ kegOnly: true });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
  });
  test("5: keg-only rollback: link --force then unlink, so the opt link is the previous keg and nothing is linked into the prefix", async () => {
    const r = await rcRun({ kegOnly: true, check: { "1.3.0": [1, 1] } });
    expect(r.calls).toContain("brew link --force example/tap/gadget");
    expect(r.calls).toContain("brew unlink example/tap/gadget");
    expect(r.linked()).toBe("1.2.0");
    expect(r.flow.at(-1)).toBe("svcctl on");
  });
  test("5: the installed version cannot be read after the upgrade: no verdict, notified and logged, after runs", async () => {
    const r = await rcRun({ optUnreadable: true });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "svcctl on"]);
    expect(r.notices().some((n) => n.includes("release check gadget: not run — the installed version could not be read"))).toBe(true);
    expect(r.brew).toContain("FAILED: release-check:gadget");
  });
  test("review 8 (I1): with after and no before, the installed version unreadable after the upgrade (no verdict) runs after", async () => {
    const { before: _, ...afterOnly } = CHECK;
    const r = await rcRun({ optUnreadable: true, cfg: { releaseChecks: [afterOnly] } });
    expect(r.flow).toEqual(["brew upgrade example/tap/gadget", "svcctl on"]);
  });

  test("6: an owner gone before its restart is a restart failure: no check, notified, after runs (no verdict)", async () => {
    const o = owner(() => "");
    const r = await rcRun({ ...o, cfg: SVC, script: o.script });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "svcctl on"]);
    expect(r.notices().some((n) => n.includes("not run, the owner restart failed"))).toBe(true);
    expect(r.brew).toContain("FAILED: release-check:gadget");
  });
  test("exit 75 and an owner restart onto the restored version that fails: held, after not run", async () => {
    const o = owner((n) => (n >= 5 ? "" : undefined));
    const r = await rcRun({ ...o, cfg: SVC, script: o.script, check: { "1.3.0": [75] } });
    expect(r.flow.includes("svcctl on")).toBe(false);
    expect(r.files.has(HOLD)).toBe(true);
  });
  test("6: an owner gone during the rollback restart: the restored version is not checked and after is not run", async () => {
    const o = owner((n) => (n >= 5 ? "" : undefined));
    const r = await rcRun({ ...o, cfg: SVC, script: o.script, check: { "1.3.0": [1, 1] } });
    expect(r.flow.filter((c) => c.startsWith("/opt/gate.test/check"))).toEqual(["/opt/gate.test/check GATE_VERSION=1.3.0", "/opt/gate.test/check GATE_VERSION=1.3.0"]);
    expect(r.flow.includes("svcctl on")).toBe(false);
    expect(r.notices().some((n) => n.includes("owner restart failed"))).toBe(true);
  });
  test("restored phase: the formula's helper still running as root: no owner restart (kickstart) races it, the restored version is not checked", async () => {
    // Mutant caught: the restored phase running its owner jobs although the helper it just started is still running.
    const HELPER = "/usr/local/sbin/helper.test";
    const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const o = owner();
      let rolledBack = false;
      const r = await rcRun({
        ...o, cfg: { ...SVC, restartHelper: { path: HELPER, packages: ["gadget"] } }, script: o.script, check: { "1.3.0": [1, 1] },
        files: { "/Library/LaunchDaemons/sh.brew.gadget.plist": "", [HELPER]: "" },
        answer: (line, argv, opt) => {
          if (line === "brew uninstall example/tap/gadget") rolledBack = true;
          if (rolledBack && line === `sudo -n ${HELPER} gadget`) return Promise.resolve({ rc: 143, out: "", err: "", timedOut: true, pid: child.pid });
          return o.answer(line, argv);
        },
      });
      expect(rolledBack).toBe(true);
      expect(r.calls.filter((c) => c === `sudo -n ${HELPER} gadget`).length).toBeGreaterThanOrEqual(1);
      // Only the restart before the check; none after the rollback.
      expect(r.flow.filter((c) => c.includes("kickstart")).length).toBe(1);
      expect(r.flow.filter((c) => c.startsWith("/opt/gate.test/check"))).toEqual(["/opt/gate.test/check GATE_VERSION=1.3.0", "/opt/gate.test/check GATE_VERSION=1.3.0"]);
      expect(r.res.log.some((l) => l.includes("owner restarts not made: a root restart process") || l.includes("still running"))).toBe(true);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  }, 20_000);
  test("restored phase: the helper it left running is on the record as soon as the restart returns, not only at the end of the run", async () => {
    // Fails on: the noteHelper call after the restored-phase restartUpgraded (run-release.ts): the record read right after the helper call carries no pid.
    const HELPER = "/usr/local/sbin/helper.test";
    const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const o = owner();
      let rolledBack = false;
      let helped = false;
      let seen: string | undefined;
      let fsRef: ApplyFs | undefined;
      await rcRun({
        ...o, cfg: { ...SVC, restartHelper: { path: HELPER, packages: ["gadget"] } }, script: o.script, check: { "1.3.0": [1, 1] },
        files: { "/Library/LaunchDaemons/sh.brew.gadget.plist": "", [HELPER]: "" },
        onFs: (fs: ApplyFs) => { fsRef = fs; },
        answer: async (line, argv, opt) => {
          if (line === "brew uninstall example/tap/gadget") rolledBack = true;
          if (rolledBack && line === `sudo -n ${HELPER} gadget`) {
            helped = true;
            return { rc: 143, out: "", err: "", timedOut: true, pid: child.pid };
          }
          if (helped && seen === undefined) seen = (await fsRef!.readFile(PENDING)) ?? "";
          return o.answer(line, argv);
        },
      });
      expect(helped).toBe(true);
      expect(typeof JSON.parse(seen || "{}").helperPid).toBe("number");
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  }, 20_000);
});

describe("release checks: review round 2 (b8c02f7)", () => {
  const SVC = { staleOwners: [{ match: "org.example.gadget", probe: ["/opt/svc.test/idle"] }] };
  const RERANK: ReleaseCheck = { formula: "example/tap/rerank", command: ["/opt/gate.test/rerank"], retries: 0, timeoutSec: 60 };
  const LOCK = "/state.test/owner-restarts/lock";
  const gui = "gui/501 = {\n\tservices = {\n\t\t      77      - \torg.example.gadget\n\t}\n}\n";
  const owner = (print?: (n: number) => string | undefined) => {
    let prints = 0;
    return {
      script: { lsof: [`${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`], ps: { "77": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
      answer: (line: string, argv: string[]) => {
        if (line === "launchctl print gui/501") return { rc: 0, out: gui, err: "" };
        if (line === "launchctl print gui/501/org.example.gadget") {
          prints++;
          const custom = print?.(prints);
          if (custom === "") return { rc: 113, out: "", err: "not found" };
          return { rc: 0, out: custom ?? `\tstate = running\n\tpid = ${prints <= 2 ? 77 : 88}\n\tpath = /home.test/Library/LaunchAgents/org.example.gadget.plist\n`, err: "" };
        }
        if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: `${LSOF_HEAD}gadget ${argv[argv.indexOf("-p") + 1]} u txt REG 1,4 1 2 /brew/Cellar/gadget/1.3.0/bin/gadget\n`, err: "" };
        return undefined;
      },
    };
  };
  const rerankInfo = (candidate: string) => ({ rc: 0, out: JSON.stringify({ formulae: [{ name: "rerank", full_name: "example/tap/rerank", tap: "example/tap", linked_keg: "1.0", installed: [{ version: "1.0" }], versions: { stable: candidate }, revision: 0 }] }), err: "" });

  test("1: a gated formula that depends on another outdated, held gated formula is skipped this run", async () => {
    const r = await rcRun({
      cfg: { releaseChecks: [CHECK, RERANK] },
      script: { formulas: "gadget rerank", verbose: "example/tap/gadget (1.2.0) < 1.3.0\nexample/tap/rerank (1.0) < 2.0", formulaTaps: { gadget: "example/tap", rerank: "example/tap" } },
      files: { "/state.test/release-checks/holds/rerank.json": JSON.stringify({ formula: "rerank", version: "2.0", from: "1.0", at: "2026-10-25 04:00" }) },
      answer: (l) => (l === "brew info --json=v2 rerank" || l === "brew info --json=v2 example/tap/rerank" ? rerankInfo("2.0") : l === "brew deps --include-build --include-optional example/tap/gadget" ? { rc: 0, out: "rerank\n", err: "" } : l === "brew deps --include-build --include-optional example/tap/rerank" ? { rc: 0, out: "", err: "" } : undefined),
    });
    expect(r.calls.some((c) => c.startsWith("brew upgrade") || c.startsWith("svcctl"))).toBe(false);
    expect(r.res.log).toContain("  gadget: not upgraded this run — it depends on rerank, which a release check gates; retried next run");
  });
  test("1: a cask whose formula dependencies include an outdated gated formula is not upgraded", async () => {
    const r = await rcRun({
      script: { formulas: "gadget", casks: "tfapp", caskTaps: { tfapp: "homebrew/cask" } },
      answer: (l) => (l === "brew deps --include-build --include-optional --cask tfapp" ? { rc: 0, out: "gadget\n", err: "" } : l === "brew deps --include-build --include-optional example/tap/gadget" ? { rc: 0, out: "", err: "" } : undefined),
    });
    expect(r.calls.some((c) => c.startsWith("brew upgrade --cask"))).toBe(false);
    expect(r.res.log).toContain("  tfapp: not upgraded this run — it depends on gadget, which a release check gates; retried next run");
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
  });

  test("2: a signal during the restored-version check keeps the confirmed fail: no after, and recovery checks the restored version", async () => {
    const r = await rcRun({ check: { "1.3.0": [1, 1] }, stopAtCheck: "1.2.0" });
    await runStopTasks(() => {});
    expect(r.calls.filter((c) => c.startsWith("svcctl"))).toEqual(["svcctl off --now"]);
    const rec = JSON.parse(r.files.get(PENDING)!);
    expect(rec).toMatchObject({ verdict: "fail", rolledBack: true, after: "skip" });
    expect(rec.restoredVerdict).toBeUndefined();
    resetStopping();
    const next = await rcRun({ startLinked: "1.2.0", candidate: "1.2.0", script: { formulas: "", verbose: "" }, files: { [PENDING]: r.files.get(PENDING)!, [HOLD]: r.files.get(HOLD)! }, check: { "1.2.0": [2] } });
    expect(next.flow).toEqual(["/opt/gate.test/check GATE_VERSION=1.2.0"]);
    expect(next.notices().some((n) => n.includes("restored 1.2.0 could not be checked"))).toBe(true);
    expect(next.files.has(PENDING)).toBe(false);
  });

  test("3: an owner whose restart failed in an earlier run is still restarted inline before the check", async () => {
    const o = owner();
    const r = await rcRun({ ...o, cfg: SVC, script: o.script, files: { "/state.test/owner-restarts/failed": "org.example.gadget\n" } });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "launchctl kickstart -k gui/501/org.example.gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
  });
  test("3: no owner process found, but the formula's service matches staleOwners: its restart is required (gone: a restart failure, no check)", async () => {
    const r = await rcRun({
      cfg: { staleOwners: [{ match: "sh.brew.gadget" }] },
      onFs: (fs) => {
        const exists = fs.exists;
        fs.exists = async (p) => p === "/home.test/Library/LaunchAgents/sh.brew.gadget.plist" || exists(p);
      },
      answer: (l) => (l === "launchctl print gui/501/sh.brew.gadget" ? { rc: 113, out: "", err: "not found" } : undefined),
    });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "svcctl on"]);
    expect(r.notices().some((n) => n.includes("not run, the owner restart failed"))).toBe(true);
  });

  test("4: an unfinished record is finished first: no new upgrade of that formula while it is pending", async () => {
    const left = JSON.stringify({ formula: "gadget", full: "example/tap/gadget", rack: "/brew/Cellar/gadget", from: "1.2.0", to: "1.3.0", upgraded: true, beforeRan: false, afterRan: true, at: "2026-10-25 04:00" });
    // A run that waited for the owner: its after already ran, so the verdict owes none.
    const r = await rcRun({ startLinked: "1.3.0", candidate: "1.4.0", script: { verbose: "example/tap/gadget (1.3.0) < 1.4.0" }, files: { [PENDING]: left } });
    expect(r.calls.some((c) => c.startsWith("brew upgrade"))).toBe(false);
    expect(r.flow).toEqual(["/opt/gate.test/check GATE_VERSION=1.3.0"]);
    expect(r.res.log).toContain("  holding gadget (its release check of 1.2.0 → 1.3.0 is not finished — finished first)");
    expect(r.res.plan.holds).toEqual({ "formula:gadget": "its release check is not finished" });
  });

  test("5: the inline restart, check and re-check hold the waiter's lock (waited for, bounded); the label's queued waiter job is removed", async () => {
    const o = owner();
    const Q = "/state.test/owner-restarts/queue/gui%2F501%2Forg.example.gadget.json";
    const r = await rcRun({ ...o, cfg: SVC, script: o.script, lock: [false, false, true], files: { [Q]: JSON.stringify({ label: "org.example.gadget", target: "gui/501/org.example.gadget", pid: "77", keg: "/brew/Cellar/gadget/1.2.0" }) } });
    const seq = r.calls.filter((c) => c.startsWith("lock") || c.startsWith("unlock") || c.includes("kickstart") || c.startsWith("/opt/gate.test/check"));
    expect(seq).toEqual([`lock ${LOCK} busy`, `lock ${LOCK} busy`, `lock ${LOCK} taken`, "launchctl kickstart -k gui/501/org.example.gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", `unlock ${LOCK}`]);
    expect(r.files.has(Q)).toBe(false);
  });
  test("5: the waiter's lock not free within the bound: the check waits (record kept), after runs", async () => {
    const o = owner();
    const r = await rcRun({ ...o, cfg: SVC, script: o.script, lock: Array(1000).fill(false) });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "svcctl on"]);
    expect(r.brew).toContain("gadget 1.3.0 check waits for its owner (the owner restart waiter holds its lock)");
    expect(r.files.has(PENDING)).toBe(true);
  });
  test("a check given up after the owner waits: after (README's test) is refused in the runs that wait and passes with kept in the run that gives up", async () => {
    // Fails on: p.ended in the kept test of hookEnv (every waiting run was called kept, and after exited 0 at once).
    const o = owner();
    let files: Record<string, string> | undefined;
    const seen: (string | undefined)[] = [];
    const runs = [];
    for (let i = 0; i < 3; i++) {
      const r = await rcRun({ ...o, cfg: SVC, script: o.script, lock: Array(1000).fill(false), files, answer: readmeAfter, ...(i > 0 ? { startLinked: "1.3.0" } : {}) });
      seen.push(hookEnv(r, "svcctl on")?.GATE_RESULT);
      runs.push(r);
      files = Object.fromEntries(r.files);
    }
    expect(seen).toEqual(["none", "none", "kept"]);
    expect(runs.map((r) => r.files.has(PENDING))).toEqual([true, true, false]);
    // A newer release is upgraded to in the next run (an open record would hold the formula).
    const next = await rcRun({ startLinked: "1.3.0", candidate: "1.4.0", files });
    expect(next.res.log.join("\n")).not.toContain("is not finished");
    expect(next.flow).toContain("brew upgrade example/tap/gadget");
  });
  test("5: with a release check pending, other owners' waiter starts only after the release checks", async () => {
    const o = owner();
    const r = await rcRun({ ...o, cfg: { staleOwners: [{ match: "org.example.*", probe: ["/opt/svc.test/idle"] }] }, script: { ...o.script, lsof: [`${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\nother 66 u txt REG 1,4 1 2 /brew/Cellar/other/0.9/bin/other\n`], ps: { ...o.script.ps, "66": { comm: "other", command: "other", ppid: "1" } } },
      answer: (l, a) => (l === "launchctl print gui/501" ? { rc: 0, out: "gui/501 = {\n\tservices = {\n\t\t      77      - \torg.example.gadget\n\t\t      66      - \torg.example.other\n\t}\n}\n", err: "" } : o.answer(l, a)),
      cfgArgv: ["/brew/bin/bun", "/app.test/src/cli.ts", "host", "--stale-owners-waiter"] });
    const i = r.calls.findIndex((c) => c.startsWith("spawn "));
    const j = r.calls.findIndex((c) => c.startsWith("/opt/gate.test/check"));
    expect(j).toBeGreaterThanOrEqual(0);
    expect(i).toBeGreaterThan(j);
    expect(r.files.has("/state.test/owner-restarts/queue/gui%2F501%2Forg.example.other.json")).toBe(true);
  });
});

describe("release checks: owners (custom launchd labels)", () => {
  const LABEL = "com.example.gadget-server";
  const PLIST = `/Library/LaunchDaemons/${LABEL}.plist`;
  const OWNED = { releaseChecks: [{ ...CHECK, owners: [LABEL] }] };
  const daemon = (o: { gone?: boolean; shell?: boolean } = {}) => {
    let prints = 0;
    return {
      onFs: (fs: ApplyFs) => {
        const exists = fs.exists;
        fs.exists = async (p: string) => p === PLIST || exists(p);
      },
      answer: (line: string, argv: string[]) => {
        if (line === `launchctl print system/${LABEL}`) {
          if (o.gone) return { rc: 113, out: "", err: "not found" };
          prints++;
          return { rc: 0, out: `\tstate = running\n\tpid = ${prints <= 3 ? 77 : 88}\n\tpath = ${PLIST}\n`, err: "" };
        }
        if (argv[0]!.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
        if (argv[0]!.endsWith("lsof") && argv.includes("-p")) {
          const pid = argv[argv.indexOf("-p") + 1];
          // A shell or supervisor: its own process maps no keg (its child runs the release).
          if (o.shell) return { rc: 0, out: LSOF_HEAD, err: "" };
          return { rc: 0, out: `${LSOF_HEAD}gadget ${pid} u txt REG 1,4 1 2 /brew/Cellar/gadget/${pid === "77" ? "1.2.0" : "1.3.0"}/bin/gadget\n`, err: "" };
        }
        return undefined;
      },
    };
  };
  test("a named owner is restarted (system domain, sudo -n) before the check, though the stale-keg scan found nothing", async () => {
    const r = await rcRun({ cfg: OWNED, ...daemon() });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", `sudo -n launchctl kickstart -k system/${LABEL}`, "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
  });
  test("new phase: step 2's helper still running as root: the named owner's restart (kickstart) does not race it, the check does not run", async () => {
    // Mutant caught: the owner-job skip limited to the restored phase (the new-phase restart then ran `sudo -n launchctl kickstart -k` beside the root helper).
    const HELPER = "/usr/local/sbin/helper.test";
    const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const d = daemon();
      const r = await rcRun({
        cfg: { ...OWNED, restartHelper: { path: HELPER, packages: ["gadget"] } }, onFs: d.onFs,
        files: { "/Library/LaunchDaemons/sh.brew.gadget.plist": "", [HELPER]: "" },
        answer: (line, argv) => (line === `sudo -n ${HELPER} gadget` ? Promise.resolve({ rc: 143, out: "", err: "", timedOut: true, pid: child.pid }) : d.answer(line, argv)),
      });
      expect(r.calls.filter((c) => c === `sudo -n ${HELPER} gadget`).length).toBeGreaterThanOrEqual(1);
      expect(r.flow.filter((c) => c.includes("kickstart"))).toEqual([]);
      expect(r.flow.some((c) => c.startsWith("/opt/gate.test/check"))).toBe(false);
      // The root helper still runs: `after` is not run (the host is not put back in rotation) and stays owed on the kept record; the lock is released as usual.
      expect(r.flow).not.toContain("svcctl on");
      expect(r.res.log.some((l) => l.includes("after not run — a restart process"))).toBe(true);
      expect(r.files.has(PENDING)).toBe(true);
      expect(r.calls.some((c) => c.startsWith("unlock "))).toBe(true);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  }, 20_000);
  for (const [alive, exitsLate] of [[true, false], [false, false], [true, true]] as const) {
    test(`the owner restart waiter ${alive && !exitsLate ? "is not started" : "is started"} after the release checks ${alive && !exitsLate ? "while a restart process still runs as root" : exitsLate ? "once the root restart process has exited by then" : "when no restart process ever ran past its bound"}`, async () => {
      // Mutants caught: the waiter-start gate forced off, or without groupAlive; the owner argv restart's pid not recorded for the gate.
      const HELPER = "/usr/local/sbin/helper.test";
      const WAITER = ["/brew/bin/bun", "/app.test/src/cli.ts", "host", "--stale-owners-waiter", "--config", "/conf.test/config.json"];
      const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
      if (!alive) {
        child.kill("SIGKILL");
        await child.exited;
      }
      try {
        const d = daemon();
        const guiOther = "gui/501 = {\n\tservices = {\n\t\t      66      - \torg.example.serving\n\t}\n}\n";
        const r = await rcRun({
          cfg: { ...OWNED, restartHelper: { path: HELPER, packages: ["gadget"] }, staleOwners: [{ match: "org.example.serv*", probe: ["/opt/svc.test/idle"] }] }, cfgArgv: WAITER, onFs: d.onFs,
          script: { lsof: [`${LSOF_HEAD}bun 66 u txt REG 1,4 1 2 /brew/Cellar/bun/1.0_old/bin/bun\n`], ps: { "66": { comm: "bun", command: "bun serve.ts", ppid: "1" } } },
          files: { "/Library/LaunchDaemons/sh.brew.gadget.plist": "", [HELPER]: "" },
          answer: async (line, argv) => {
            if (line === `sudo -n ${HELPER} gadget`) return { rc: alive ? 143 : 0, out: "", err: "", ...(alive ? { timedOut: true, pid: child.pid } : {}) };
            if (line === "launchctl print gui/501") return { rc: 0, out: guiOther, err: "" };
            // exitsLate: the root process finishes after the owner step and before the waiter gate (the gate rechecks the pid).
            if (exitsLate && /^send-notice/.test(line) && !child.killed) {
              child.kill("SIGKILL");
              await child.exited;
            }
            return d.answer(line, argv);
          },
        });
        const started = r.spawned.some((s) => s.join(" ") === WAITER.join(" "));
        expect(started).toBe(!alive || exitsLate);
        // The summary says "deferred", never that a start is certain (the deferred start may be withheld).
        expect(`${r.res.log.join("\n")}\n${r.res.summary.join("\n")}`).toContain("owner restart waiter deferred to the end of the release checks for org.example.serving (started there unless a restart process is still running as root)");
        if (alive && !exitsLate) expect(r.res.log.some((l) => l.includes("owner restart waiter not started") && l.includes("still running as root"))).toBe(true);
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
    }, 20_000);
  }
  test("a root helper kept only in the seed file holds an unrelated owner's waiter for WAITER_WITHHELD_RUNS runs, then the waiter starts", async () => {
    // Fails on: the count written in startDeferredWaiter for a holder with no record (run-release.ts): the waiter would never start while the helper lives.
    const WAITER = ["/brew/bin/bun", "/app.test/src/cli.ts", "host", "--stale-owners-waiter", "--config", "/conf.test/config.json"];
    const child = Bun.spawn(["/bin/sleep", "120"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const d = daemon();
      const guiOther = "gui/501 = {\n\tservices = {\n\t\t      66      - \torg.example.serving\n\t}\n}\n";
      const started = psStartTime(child.pid);
      expect(started).toBeDefined();
      let files: Record<string, string> = { "/state.test/helper-seeds.json": JSON.stringify({ other: { pid: child.pid, started } }) };
      const ran: boolean[] = [];
      for (let run = 1; run <= 6; run++) {
        const r = await rcRun({
          cfg: { ...OWNED, staleOwners: [{ match: "org.example.serv*", probe: ["/opt/svc.test/idle"] }] }, cfgArgv: WAITER, onFs: d.onFs, candidate: "1.2.0",
          script: { lsof: [`${LSOF_HEAD}bun 66 u txt REG 1,4 1 2 /brew/Cellar/bun/1.0_old/bin/bun\n`], ps: { "66": { comm: "bun", command: "bun serve.ts", ppid: "1" } } },
          files,
          answer: async (line, argv) => (line === "launchctl print gui/501" ? { rc: 0, out: guiOther, err: "" } : d.answer(line, argv)),
        });
        ran.push(r.spawned.some((s) => s.join(" ") === WAITER.join(" ")));
        files = Object.fromEntries([...r.files.entries()].map(([k, v]) => [k, typeof v === "string" ? v : new TextDecoder().decode(v as Uint8Array)]));
      }
      expect(ran.slice(0, 3)).toEqual([false, false, false]);
      expect(ran.slice(3).some(Boolean)).toBe(true);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  }, 60_000);
  test("a queue left by an earlier run, with a seed-only helper running: the hold is counted each run, and at WAITER_WITHHELD_RUNS the waiter starts", async () => {
    // Fails on: the `heldPid === undefined` term of startDeferredWaiter's queue-directory check (run-release.ts): a held run never read the left queue, so the hold was never counted and never ended.
    const WAITER = ["/brew/bin/bun", "/app.test/src/cli.ts", "host", "--stale-owners-waiter", "--config", "/conf.test/config.json"];
    const LEFT = "/state.test/owner-restarts/queue/gui%2F501%2Forg.example.left.json";
    const child = Bun.spawn(["/bin/sleep", "120"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const d = daemon();
      const started = psStartTime(child.pid);
      expect(started).toBeDefined();
      let files: Record<string, string> = { "/state.test/helper-seeds.json": JSON.stringify({ other: { pid: child.pid, started } }), [LEFT]: JSON.stringify({ label: "org.example.left", target: "gui/501/org.example.left", pid: "66" }) };
      const ran: boolean[] = [];
      for (let run = 1; run <= 6; run++) {
        const r = await rcRun({ cfg: { ...OWNED, staleOwners: [{ match: "org.example.left", probe: ["/opt/svc.test/idle"] }] }, cfgArgv: WAITER, onFs: (fs) => {
          d.onFs(fs);
          // The shared fake lists only the release-check records; the queue directory is listed from the files this run starts with.
          const listDir = fs.listDir;
          fs.listDir = async (dir) => (dir === "/state.test/owner-restarts/queue" ? Object.keys(files).filter((k) => k.startsWith(`${dir}/`)).map((k) => k.slice(dir.length + 1)) : listDir(dir));
        }, candidate: "1.2.0", files, answer: d.answer });
        ran.push(r.spawned.some((s) => s.join(" ") === WAITER.join(" ")));
        files = Object.fromEntries([...r.files.entries()].map(([k, v]) => [k, typeof v === "string" ? v : new TextDecoder().decode(v as Uint8Array)]));
      }
      expect(ran.slice(0, 3)).toEqual([false, false, false]);
      expect(ran.slice(3).some(Boolean)).toBe(true);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  }, 60_000);
  for (const held of [true, false]) {
    test(`a queue left by an earlier run, ${held ? "while a root restart process holds the waiter: no sweep lock is taken and no stay-queued line is logged" : "with no restart process and the sweep lock busy: the stay-queued line is logged and the waiter is not started"}`, async () => {
      // Fails on: the `heldPid === undefined` term of the lock-take guard in startDeferredWaiter (run-release.ts) dropped or flipped (the lock is taken while held), and the `heldPid === undefined` term of the queue-left log guard flipped (no line when nothing holds). Dropping that last term changes nothing: while held, the defer branch before it always fires.
      const WAITER = ["/brew/bin/bun", "/app.test/src/cli.ts", "host", "--stale-owners-waiter", "--config", "/conf.test/config.json"];
      const QDIR = "/state.test/owner-restarts/queue";
      const LEFT = `${QDIR}/gui%2F501%2Forg.example.left.json`;
      const child = Bun.spawn(["/bin/sleep", "120"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
      try {
        const d = daemon();
        const started = psStartTime(child.pid);
        expect(started).toBeDefined();
        const files: Record<string, string> = { [LEFT]: JSON.stringify({ label: "org.example.left", target: "gui/501/org.example.left", pid: "66" }) };
        if (held) files["/state.test/helper-seeds.json"] = JSON.stringify({ other: { pid: child.pid, started } });
        const r = await rcRun({
          cfg: { ...OWNED, staleOwners: [{ match: "org.example.left", probe: ["/opt/svc.test/idle"] }] }, cfgArgv: WAITER, candidate: "1.2.0", files, answer: d.answer, lock: [false],
          onFs: (fs) => {
            d.onFs(fs);
            const listDir = fs.listDir;
            fs.listDir = async (dir) => (dir === QDIR ? [...Object.keys(files)].filter((k) => k.startsWith(`${dir}/`)).map((k) => k.slice(dir.length + 1)) : listDir(dir));
          },
        });
        const stayQueued = r.res.log.some((l) => l.includes("owner restart queue left by an earlier run") && l.includes("stay queued"));
        expect(r.calls.filter((c) => c.startsWith("lock ")).length).toBe(held ? 0 : 1);
        expect(stayQueued).toBe(!held);
        expect(r.spawned.some((s) => s.join(" ") === WAITER.join(" "))).toBe(false);
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
    }, 20_000);
  }
  test("a root helper recorded across runs holds an unrelated owner's waiter for AFTER_WITHHELD_RUNS runs, then the waiter starts", async () => {
    // Fails on: the waiter gate in startDeferredWaiter (run-release.ts), which defers on any live recorded helper with no count: the waiter would never start while the helper lives.
    const HELPER = "/usr/local/sbin/helper.test";
    const WAITER = ["/brew/bin/bun", "/app.test/src/cli.ts", "host", "--stale-owners-waiter", "--config", "/conf.test/config.json"];
    const child = Bun.spawn(["/bin/sleep", "120"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const d = daemon();
      const guiOther = "gui/501 = {\n\tservices = {\n\t\t      66      - \torg.example.serving\n\t}\n}\n";
      let files: Record<string, string> = { "/Library/LaunchDaemons/sh.brew.gadget.plist": "", [HELPER]: "" };
      const started: boolean[] = [];
      const counts: (number | undefined)[] = [];
      for (let run = 1; run <= 6; run++) {
        const r = await rcRun({
          cfg: { ...OWNED, restartHelper: { path: HELPER, packages: ["gadget"] }, staleOwners: [{ match: "org.example.serv*", probe: ["/opt/svc.test/idle"] }] }, cfgArgv: WAITER, onFs: d.onFs,
          script: { lsof: [`${LSOF_HEAD}bun 66 u txt REG 1,4 1 2 /brew/Cellar/bun/1.0_old/bin/bun\n`], ps: { "66": { comm: "bun", command: "bun serve.ts", ppid: "1" } } },
          files,
          answer: async (line, argv) => {
            if (line === `sudo -n ${HELPER} gadget`) return { rc: 143, out: "", err: "", timedOut: true, pid: child.pid };
            if (line === "launchctl print gui/501") return { rc: 0, out: guiOther, err: "" };
            return d.answer(line, argv);
          },
        });
        started.push(r.spawned.some((s) => s.join(" ") === WAITER.join(" ")));
        counts.push(r.files.has(PENDING) ? JSON.parse(r.files.get(PENDING)!).waiterWithheld : undefined);
        files = Object.fromEntries([...r.files.entries()].map(([k, v]) => [k, typeof v === "string" ? v : new TextDecoder().decode(v as Uint8Array)]));
      }
      // The helper lives through every run: the waiter is withheld in the first runs, then starts, and a later run does not withhold it again.
      expect(started.slice(0, 3)).toEqual([false, false, false]);
      expect(started.slice(3).some(Boolean)).toBe(true);
      expect(counts.slice(0, 3)).toEqual([1, 2, 3]);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  }, 60_000);
  test("a stop signal while step 2's helper still runs as root: the stop path does not run after (the host stays out of rotation), after stays owed on the record", async () => {
    // Mutant caught: oweAfter running after without checking the root restart process (the host back in rotation while it runs).
    const HELPER = "/usr/local/sbin/helper.test";
    const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const d = daemon();
      let seen = false;
      let signalled = false;
      const r = await rcRun({
        cfg: { ...OWNED, restartHelper: { path: HELPER, packages: ["gadget"] } }, onFs: d.onFs,
        files: { "/Library/LaunchDaemons/sh.brew.gadget.plist": "", [HELPER]: "" },
        answer: async (line, argv) => {
          if (line === `sudo -n ${HELPER} gadget`) {
            seen = true;
            return { rc: 143, out: "", err: "", timedOut: true, pid: child.pid };
          }
          // The signal arrives once the helper has run past its bound (as stopAt does for a command line).
          if (seen && !signalled && /^send-notice/.test(line)) {
            signalled = true;
            await killLive(0);
            return { rc: 143, out: "", err: "" };
          }
          return d.answer(line, argv);
        },
      });
      expect(signalled).toBe(true);
      const lines: string[] = [];
      await runStopTasks((l) => lines.push(l));
      expect(r.calls.filter((c) => c === "svcctl on")).toEqual([]);
      expect(lines.some((l) => l.includes("after not run: a restart process") && l.includes("still running as root"))).toBe(true);
      expect(JSON.parse(r.files.get(PENDING)!).afterRan).not.toBe(true);
    } finally {
      resetStopping();
      child.kill("SIGKILL");
      await child.exited;
    }
  }, 20_000);
  test("two owners one glob entry restarts with the same root argv: the second is not run while the first still runs", async () => {
    // Mutant caught: the owner loop going on after a restart process still running (the same root helper argv invoked a second time).
    const A = "com.example.gadget-a";
    const B = "com.example.gadget-b";
    const ARGV = ["/usr/bin/sudo", "-n", "/usr/local/sbin/restart-helper", "gadget"];
    const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const pids = new Map<string, number>();
      const r = await rcRun({
        cfg: { releaseChecks: [{ ...CHECK, owners: [A, B] }], staleOwners: [{ match: "com.example.gadget-*", restart: ARGV }] },
        onFs: (fs: ApplyFs) => {
          const exists = fs.exists;
          fs.exists = async (p: string) => p === `/Library/LaunchDaemons/${A}.plist` || p === `/Library/LaunchDaemons/${B}.plist` || exists(p);
        },
        answer: (line, argv) => {
          const m = /^launchctl print system\/(com\.example\.gadget-[ab])$/.exec(line);
          if (m) {
            const n = (pids.get(m[1]!) ?? 0) + 1;
            pids.set(m[1]!, n);
            return { rc: 0, out: `\tstate = running\n\tpid = ${n <= 3 ? 77 : 88}\n\tpath = /Library/LaunchDaemons/${m[1]}.plist\n`, err: "" };
          }
          if (line === ARGV.join(" ")) return Promise.resolve({ rc: 143, out: "", err: "", timedOut: true, pid: child.pid });
          if (argv[0]!.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
          if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: `${LSOF_HEAD}gadget ${argv[argv.indexOf("-p") + 1]} u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`, err: "" };
          return undefined;
        },
      });
      expect(r.calls.filter((c) => c === ARGV.join(" ")).length).toBe(1);
      expect(r.res.log.some((l) => l.includes("not tried: com.example.gadget-b") && l.includes("is still running"))).toBe(true);
      // The note the release check's notice carries names the owner left untried.
      expect(r.notices().some((n) => n.includes("not tried: com.example.gadget-b"))).toBe(true);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  }, 20_000);
  test("a named owner not running or not found is held before the upgrade (OUP-78): no before, no upgrade, notified", async () => {
    const r = await rcRun({ cfg: OWNED, ...daemon({ gone: true }) });
    expect(r.flow).toEqual([]);
    expect(r.notices().some((n) => n.includes("held, not upgraded"))).toBe(true);
    expect(r.brew).toContain("FAILED: release-check:gadget");
  });
  test("review 8 (I1): with after and no before, a named owner that is not running is held too (OUP-78)", async () => {
    const { before: _, ...afterOnly } = OWNED.releaseChecks[0]!;
    const r = await rcRun({ cfg: { ...OWNED, releaseChecks: [afterOnly] }, ...daemon({ gone: true }) });
    expect(r.flow).toEqual([]);
  });
});

describe("release checks: review round 3 (3b26f7e)", () => {
  const LABEL = "com.example.gadget-server";
  const PLIST = `/Library/LaunchDaemons/${LABEL}.plist`;
  test("1: a named owner whose own process maps no keg (a shell or supervisor) is still restarted and health-checked", async () => {
    let prints = 0;
    const r = await rcRun({
      cfg: { releaseChecks: [{ ...CHECK, owners: [LABEL] }] },
      onFs: (fs) => {
        const exists = fs.exists;
        fs.exists = async (p: string) => p === PLIST || exists(p);
      },
      answer: (line, argv) => {
        if (line === `launchctl print system/${LABEL}`) {
          prints++;
          return { rc: 0, out: `\tstate = running\n\tpid = ${prints <= 3 ? 77 : 88}\n\tpath = ${PLIST}\n`, err: "" };
        }
        if (argv[0]!.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
        if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: LSOF_HEAD, err: "" };
        return undefined;
      },
    });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", `sudo -n launchctl kickstart -k system/${LABEL}`, "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
    expect(r.res.log).toContain(`  release check owner: restarted ${LABEL}`);
  });
  test("an owner whose staleOwners entry restarts by argv: the inline restart runs the argv (no launchctl kickstart), then health and the check", async () => {
    const ARGV = ["/usr/bin/sudo", "-n", "/usr/local/sbin/restart-helper", "gadget-server"];
    let restarted = false;
    const r = await rcRun({
      cfg: { releaseChecks: [{ ...CHECK, owners: [LABEL] }], staleOwners: [{ match: LABEL, restart: ARGV }] },
      onFs: (fs) => {
        const exists = fs.exists;
        fs.exists = async (p: string) => p === PLIST || exists(p);
      },
      answer: (line, argv) => {
        if (line === ARGV.join(" ")) {
          restarted = true;
          return { rc: 0, out: "", err: "" };
        }
        if (line === `launchctl print system/${LABEL}`) return { rc: 0, out: `\tstate = running\n\tpid = ${restarted ? 88 : 77}\n\tpath = ${PLIST}\n`, err: "" };
        if (argv[0]!.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
        if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: LSOF_HEAD, err: "" };
        return undefined;
      },
    });
    expect(r.calls).toContain(ARGV.join(" "));
    expect(r.calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(r.flow).toContain("/opt/gate.test/check GATE_VERSION=1.3.0");
    expect(r.res.log).toContain(`  release check owner: restarted ${LABEL}`);
  });
  test("a pending record's owner restart is taken from the config now: a changed staleOwners argv runs, never the one the record kept", async () => {
    const OLD_HELPER = "/opt/restart.test/old-helper";
    const NEW_HELPER = "/opt/restart.test/new-helper";
    const OLD = [OLD_HELPER];
    const NEW = [NEW_HELPER];
    const fx = (ran: string[], ok: boolean) => ({
      onFs: (fs: ApplyFs) => {
        const exists = fs.exists;
        fs.exists = async (p: string) => p === PLIST || exists(p);
      },
      answer: (line: string, argv: string[]) => {
        if (argv[0]!.startsWith("/opt/restart.test/")) {
          ran.push(line);
          return { rc: ok ? 0 : 1, out: "", err: "" };
        }
        if (line === `launchctl print system/${LABEL}`) return { rc: 0, out: `\tstate = running\n\tpid = ${ok && ran.length ? 88 : 77}\n\tpath = ${PLIST}\n`, err: "" };
        if (argv[0]!.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
        if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: LSOF_HEAD, err: "" };
        return undefined;
      },
    });
    // First run: the owner restarts by the old argv, which fails: the record keeps the owner (and its old argv).
    const ran1: string[] = [];
    const first = await rcRun({ cfg: { releaseChecks: [{ ...CHECK, owners: [LABEL] }], staleOwners: [{ match: LABEL, restart: OLD }] }, ...fx(ran1, false) });
    expect(ran1).toContain(OLD_HELPER);
    expect(first.files.get(PENDING)).toContain(OLD_HELPER);
    // Next run: the config now names the new argv.
    const ran2: string[] = [];
    await rcRun({ cfg: { releaseChecks: [{ ...CHECK, owners: [LABEL] }], staleOwners: [{ match: LABEL, restart: NEW }] }, ...fx(ran2, true), startLinked: "1.3.0", candidate: "1.3.0", script: { formulas: "", verbose: "" }, files: { [PENDING]: first.files.get(PENDING)! } });
    expect(ran2).toContain(NEW_HELPER);
    expect(ran2.some((l) => l.includes("old-helper"))).toBe(false);
  });
  test("a recorded owner the check no longer names, its staleOwners entry since removed: its recorded bootstrap runs (as on main), never a kickstart, though the record says named", async () => {
    const fx = (ran: string[], bootRc: number) => ({
      onFs: (fs: ApplyFs) => {
        const exists = fs.exists;
        fs.exists = async (p: string) => p === PLIST || exists(p);
      },
      answer: (line: string, argv: string[]) => {
        if (line.includes("launchctl bootout") || line.includes("launchctl bootstrap") || line.includes("kickstart")) {
          ran.push(line);
          return { rc: line.includes("bootstrap") ? bootRc : 0, out: "", err: "" };
        }
        if (line === `launchctl print system/${LABEL}`) return { rc: 0, out: `\tstate = running\n\tpid = ${bootRc === 0 && ran.length ? 88 : 77}\n\tpath = ${PLIST}\n`, err: "" };
        if (argv[0]!.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
        if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: LSOF_HEAD, err: "" };
        return undefined;
      },
    });
    const ran1: string[] = [];
    const first = await rcRun({ cfg: { releaseChecks: [{ ...CHECK, owners: [LABEL] }], staleOwners: [{ match: LABEL, restart: { bootstrap: PLIST } }] }, ...fx(ran1, 5) });
    expect(ran1.some((l) => l.includes("launchctl bootstrap"))).toBe(true);
    // The record exactly as written (it saved named: true); the config now names no owner and has no entry for it.
    expect(JSON.parse(first.files.get(PENDING)!).owners.some((q: { named?: boolean }) => q.named)).toBe(true);
    const ran2: string[] = [];
    await rcRun({ cfg: { releaseChecks: [{ ...CHECK }], staleOwners: [] }, ...fx(ran2, 0), startLinked: "1.3.0", candidate: "1.3.0", script: { formulas: "", verbose: "" }, files: { [PENDING]: first.files.get(PENDING)! } });
    expect(ran2).toContain(`sudo -n launchctl bootstrap system ${PLIST}`);
    expect(ran2.some((l) => l.includes("kickstart"))).toBe(false);
    // The same record while the check still names the owner, with no entry: named by the config now, so kickstarted.
    const ran3: string[] = [];
    await rcRun({ cfg: { releaseChecks: [{ ...CHECK, owners: [LABEL] }], staleOwners: [] }, ...fx(ran3, 0), startLinked: "1.3.0", candidate: "1.3.0", script: { formulas: "", verbose: "" }, files: { [PENDING]: first.files.get(PENDING)! } });
    expect(ran3).toContain(`sudo -n launchctl kickstart -k system/${LABEL}`);
    expect(ran3.some((l) => l.includes("bootstrap"))).toBe(false);
  });
  test("3: a tap-qualified formula's own service is restarted after the rollback by its short-name label", async () => {
    const AGENT = "/home.test/Library/LaunchAgents/sh.brew.gadget.plist";
    const r = await rcRun({
      check: { "1.3.0": [1, 1], "1.2.0": [0] },
      onFs: (fs) => {
        const exists = fs.exists;
        fs.exists = async (p: string) => p === AGENT || exists(p);
      },
      answer: (line) => (line === "launchctl kickstart -k gui/501/sh.brew.gadget" ? { rc: 0, out: "", err: "" } : undefined),
    });
    const kicks = r.calls.filter((c) => c === "launchctl kickstart -k gui/501/sh.brew.gadget");
    expect(kicks.length).toBe(2);
    const rolled = r.calls.indexOf("brew link example/tap/gadget");
    expect(r.calls.lastIndexOf("launchctl kickstart -k gui/501/sh.brew.gadget")).toBeGreaterThan(rolled);
    expect(r.calls.lastIndexOf("launchctl kickstart -k gui/501/sh.brew.gadget")).toBeLessThan(r.calls.indexOf("/opt/gate.test/check GATE_VERSION=1.2.0"));
  });
  test("4: an after owed by a check with no before: recovery runs it (the record says PASS, after not yet run)", async () => {
    const NOBEFORE: ReleaseCheck = { ...CHECK, before: undefined };
    const rec = { formula: "gadget", full: "example/tap/gadget", rack: "/brew/Cellar/gadget", from: "1.2.0", to: "1.3.0", beforeRan: false, upgraded: true, ownerRestarted: true, verdict: "pass", after: "run", ended: true, at: "2026-10-26 03:00" };
    const r = await rcRun({ cfg: { releaseChecks: [NOBEFORE] }, startLinked: "1.3.0", script: { formulas: "", verbose: "" }, files: { [PENDING]: `${JSON.stringify(rec)}\n` } });
    expect(r.flow).toEqual(["svcctl on"]);
    expect(r.files.has(PENDING)).toBe(false);
  });
  test("4: with no before, an after that fails is owed by the next run", async () => {
    const NOBEFORE: ReleaseCheck = { ...CHECK, before: undefined };
    const r = await rcRun({ cfg: { releaseChecks: [NOBEFORE] }, answer: (l) => (l === "svcctl on" ? { rc: 1, out: "", err: "" } : undefined) });
    expect(r.flow.filter((c) => c.startsWith("svcctl"))).toEqual(["svcctl on"]);
    expect(r.files.has(PENDING)).toBe(true);
    const next = await rcRun({ cfg: { releaseChecks: [NOBEFORE] }, startLinked: "1.3.0", script: { formulas: "", verbose: "" }, files: { [PENDING]: r.files.get(PENDING)! } });
    expect(next.flow).toEqual(["svcctl on"]);
    expect(next.files.has(PENDING)).toBe(false);
  });
});

describe("release checks: review round 4 (85dd0da)", () => {
  const SVC = { staleOwners: [{ match: "org.example.gadget", probe: ["/opt/svc.test/idle"] }] };
  /** A custom staleOwners job: `pids` answers launchctl print of it in order (the last repeats); `keg` maps a pid to its keg version. */
  const svc = (pids: string[], keg: (pid: string) => string, listed: string) => {
    let prints = 0;
    return (line: string, argv: string[]) => {
      if (line === "launchctl print gui/501") return { rc: 0, out: `gui/501 = {\n\tservices = {\n\t\t      ${listed}      - \torg.example.gadget\n\t}\n}\n`, err: "" };
      if (line === "launchctl print gui/501/org.example.gadget") {
        const pid = pids[Math.min(prints++, pids.length - 1)]!;
        return { rc: 0, out: `\tstate = running\n\tpid = ${pid}\n\tpath = /home.test/Library/LaunchAgents/org.example.gadget.plist\n`, err: "" };
      }
      if (argv[0]!.endsWith("lsof") && argv.includes("-p")) {
        const pid = argv[argv.indexOf("-p") + 1]!;
        return { rc: 0, out: `${LSOF_HEAD}gadget ${pid} u txt REG 1,4 1 2 /brew/Cellar/gadget/${keg(pid)}/bin/gadget\n`, err: "" };
      }
      return undefined;
    };
  };

  test("1: an owner the stale-keg scan found is on the record, so a rollback resumed by a later run restarts it", async () => {
    const r = await rcRun({
      cfg: SVC, check: { "1.3.0": [1, 1] }, stopAt: "brew uninstall example/tap/gadget",
      script: { lsof: [`${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`], ps: { "77": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
      answer: svc(["77", "77", "88"], (p) => (p === "77" ? "1.2.0" : "1.3.0"), "77"),
    });
    await runStopTasks(() => {});
    resetStopping();
    const rec = JSON.parse(r.files.get(PENDING)!);
    expect(rec).toMatchObject({ verdict: "fail", ownerRestarted: true });
    expect(rec.rolledBack).toBeUndefined();
    expect(rec.owners?.map((q: { target: string }) => q.target)).toEqual(["gui/501/org.example.gadget"]);
    // The owner now runs the failed 1.3.0, which the scan does not retire: only the record names it.
    const next = await rcRun({
      cfg: SVC, startLinked: "1.3.0", check: { "1.2.0": [0] }, files: { [PENDING]: r.files.get(PENDING)! },
      // The scan before the restart sees 88 on the failed 1.3.0; the re-scan after the restored restart, only 99 on 1.2.0.
      script: { formulas: "", verbose: "", lsof: [`${LSOF_HEAD}gadget 88 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.3.0/bin/gadget\n`, `${LSOF_HEAD}gadget 99 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`], ps: { "88": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
      answer: svc(["88", "88", "99"], (p) => (p === "99" ? "1.2.0" : "1.3.0"), "88"),
    });
    const kick = next.calls.indexOf("launchctl kickstart -k gui/501/org.example.gadget");
    expect(kick).toBeGreaterThan(next.calls.indexOf("brew link example/tap/gadget"));
    expect(kick).toBeLessThan(next.calls.indexOf("/opt/gate.test/check GATE_VERSION=1.2.0"));
  });

  test("1b: a process still mapping the rejected keg after the restored restart (an orphaned child): the restored check does not run, no after, the wait counted", async () => {
    const r = await rcRun({
      cfg: SVC, check: { "1.3.0": [1, 1] }, stopAt: "brew uninstall example/tap/gadget",
      script: { lsof: [`${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`], ps: { "77": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
      answer: svc(["77", "77", "88"], (p) => (p === "77" ? "1.2.0" : "1.3.0"), "77"),
    });
    await runStopTasks(() => {});
    resetStopping();
    // The new pid 99 runs 1.2.0, but 88 survived the restart on the uninstalled 1.3.0 (its files deleted, still mapped).
    const next = await rcRun({
      cfg: SVC, startLinked: "1.3.0", check: { "1.2.0": [0] }, files: { [PENDING]: r.files.get(PENDING)! },
      script: { formulas: "", verbose: "", lsof: [`${LSOF_HEAD}gadget 88 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.3.0/bin/gadget\n`], ps: { "88": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
      answer: svc(["88", "88", "99"], (p) => (p === "99" ? "1.2.0" : "1.3.0"), "88"),
      outlives: ["88"],
    });
    expect(next.calls).toContain("launchctl kickstart -k gui/501/org.example.gadget");
    expect(next.flow.some((c) => c === "/opt/gate.test/check GATE_VERSION=1.2.0" || c.startsWith("svcctl on"))).toBe(false);
    expect(next.res.log).toContain("  release check gadget: pid 88 still maps /brew/Cellar/gadget/1.3.0 after its owners restarted");
    expect(JSON.parse(next.files.get(PENDING)!)).toMatchObject({ verdict: "fail", rolledBack: true, after: "skip", unresolvedWaits: 1 });
  });

  test("2: the formula's own service (pid unknown) is required: restarted though its own process (a shell) maps no keg", async () => {
    let prints = 0;
    const r = await rcRun({
      cfg: { staleOwners: [{ match: "sh.brew.gadget" }] },
      onFs: (fs) => {
        const exists = fs.exists;
        fs.exists = async (p) => p === "/home.test/Library/LaunchAgents/sh.brew.gadget.plist" || exists(p);
      },
      answer: (line, argv) => {
        if (line === "launchctl print gui/501/sh.brew.gadget") {
          prints++;
          return { rc: 0, out: `\tstate = running\n\tpid = ${prints <= 2 ? 77 : 88}\n\tpath = /home.test/Library/LaunchAgents/sh.brew.gadget.plist\n`, err: "" };
        }
        if (argv[0]!.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
        if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: LSOF_HEAD, err: "" };
        return undefined;
      },
    });
    expect(r.res.log).toContain("  release check owner: restarted sh.brew.gadget");
    const kick = r.calls.lastIndexOf("launchctl kickstart -k gui/501/sh.brew.gadget");
    expect(kick).toBeGreaterThan(r.calls.indexOf("brew upgrade example/tap/gadget"));
    expect(kick).toBeLessThan(r.calls.indexOf("/opt/gate.test/check GATE_VERSION=1.3.0"));
  });

  test("3: a repo-pinned outdated gated formula still gates its dependents (it would be pulled in unchecked)", async () => {
    const r = await rcRun({
      script: { formulas: "good-a gadget", verbose: "good-a (1.0) < 1.1\nexample/tap/gadget (1.2.0) < 1.3.0", formulaTaps: { "good-a": "homebrew/core", gadget: "example/tap" },
        pinFiles: [{ repo: "example-repo", path: "/repos.test/example-repo/pins.json", text: '{"brew":{"gadget":"1.2.0"}}' }] },
      answer: (l) => (l === "brew deps --include-build --include-optional good-a" ? { rc: 0, out: "gadget\n", err: "" } : undefined),
    });
    expect(r.calls.some((c) => c.startsWith("brew upgrade"))).toBe(false);
    expect(r.res.log).toContain("  good-a: not upgraded this run — it depends on gadget, which a release check gates; retried next run");
  });
  test("3: a brew-pinned outdated gated formula gates its dependents too", async () => {
    const r = await rcRun({
      script: { formulas: "good-a gadget", pinned: "gadget\n", verbose: "good-a (1.0) < 1.1\nexample/tap/gadget (1.2.0) < 1.3.0", formulaTaps: { "good-a": "homebrew/core", gadget: "example/tap" } },
      answer: (l) => (l === "brew deps --include-build --include-optional good-a" ? { rc: 0, out: "gadget\n", err: "" } : undefined),
    });
    expect(r.calls.some((c) => c.startsWith("brew upgrade"))).toBe(false);
  });

  test("plan record: an unreadable release check record holds the formula and says why", async () => {
    const r = await rcRun({ files: { [PENDING]: "{not json" } });
    expect(r.res.log.some((l) => l.startsWith("  holding gadget (its release check record "))).toBe(true);
    expect(r.res.plan.holds).toEqual({ "formula:gadget": "its release check record is unreadable" });
  });
  test("plan record: an unreadable release check hold holds the formula and says why", async () => {
    const r = await rcRun({ files: { [HOLD]: "{not json" } });
    expect(r.res.log.some((l) => l.startsWith("  holding gadget (its release check hold "))).toBe(true);
    expect(r.res.plan.holds).toEqual({ "formula:gadget": "its release check hold is unreadable" });
  });
  test("4: a held formula whose candidate cannot be read is not upgraded this run", async () => {
    let infos = 0;
    const r = await rcRun({
      files: { [HOLD]: JSON.stringify({ formula: "gadget", version: "1.3.0", from: "1.2.0", at: "2026-10-25 04:00" }) },
      answer: (l) => (l === "brew info --json=v2 gadget" && infos++ === 0 ? { rc: 1, out: "", err: "" } : undefined),
    });
    expect(r.flow).toEqual([]);
    expect(r.res.log).toContain("  holding gadget (release check: its candidate version could not be read — not upgraded this run)");
    expect(r.res.plan.holds).toEqual({ "formula:gadget": "release check: its candidate version could not be read" });
  });
  test("4: any gated formula whose candidate cannot be read is not upgraded this run", async () => {
    let infos = 0;
    const r = await rcRun({ answer: (l) => (l === "brew info --json=v2 gadget" && infos++ === 0 ? { rc: 1, out: "", err: "" } : undefined) });
    expect(r.flow).toEqual([]);
  });

  test("5: the trust state cannot be read: the gated formula is not upgraded (neither before nor the upgrade)", async () => {
    const r = await rcRun({ answer: (l) => (l === "brew trust --formula --json=v1" ? { rc: 1, out: "", err: "" } : undefined) });
    expect(r.flow).toEqual([]);
    expect(r.files.has(PENDING)).toBe(false);
  });
  test("5: a malformed trust answer is unknown, never untrusted", async () => {
    const r = await rcRun({ answer: (l) => (l === "brew trust --formula --json=v1" ? { rc: 0, out: "{}", err: "" } : undefined) });
    expect(r.flow).toEqual([]);
  });
  test("5: the trust state read before the upgrade is the one the rollback restores", async () => {
    let trusts = 0;
    const r = await rcRun({
      check: { "1.3.0": [1, 1] },
      answer: (l) => (l === "brew trust --formula --json=v1" ? (trusts++ === 0 ? { rc: 0, out: '["example/tap/gadget"]', err: "" } : { rc: 1, out: "", err: "" }) : l === "brew trust --formula example/tap/gadget" ? { rc: 0, out: "", err: "" } : undefined),
    });
    expect(r.calls).toContain("brew trust --formula example/tap/gadget");
    expect(r.linked()).toBe("1.2.0");
    expect(r.flow.at(-1)).toBe("svcctl on");
  });

  test("sibling: the formula outdated query failed: a cask that depends on a gated formula is not upgraded", async () => {
    const r = await rcRun({
      script: { formulas: "", casks: "tfapp", caskTaps: { tfapp: "homebrew/cask" }, rc: { "brew outdated --formula": 1 } },
      answer: (l) => (l === "brew deps --include-build --include-optional --cask tfapp" ? { rc: 0, out: "gadget\n", err: "" } : l === "brew outdated --fetch-HEAD --formula" ? { rc: 1, out: "", err: "" } : undefined),
    });
    expect(r.calls.some((c) => c.startsWith("brew upgrade --cask"))).toBe(false);
  });
  test("sibling: the version in use cannot be read right before the upgrade: not upgraded, no before", async () => {
    let infos = 0;
    const r = await rcRun({ answer: (l) => (l === "brew info --json=v2 example/tap/gadget" && infos++ === 0 ? { rc: 1, out: "", err: "" } : undefined) });
    expect(r.flow).toEqual([]);
    expect(r.files.has(PENDING)).toBe(false);
  });
  test("sibling: the formula's cellar cannot be read: not upgraded, no before", async () => {
    const r = await rcRun({ answer: (l) => (l === "brew --cellar gadget" ? { rc: 1, out: "", err: "" } : undefined) });
    expect(r.flow).toEqual([]);
  });
  test("sibling: a hold file that cannot be read holds the formula (never an absent hold)", async () => {
    const r = await rcRun({ files: { [HOLD]: "{not json" } });
    expect(r.flow).toEqual([]);
    expect(r.res.log.some((l) => l.includes("holding gadget") && l.includes("unreadable"))).toBe(true);
  });
  test("sibling: an unreadable pending record holds its formula and keeps its previous keg from cleanup", async () => {
    const r = await rcRun({ files: { [PENDING]: "{not json" } });
    expect(r.flow).toEqual([]);
    expect(r.calls).not.toContain("brew cleanup");
    expect(r.calls).toContain("brew cleanup good-a");
  });
  test("sibling: the stale-keg scan failed: a check whose owner must restart waits (record kept), after runs", async () => {
    const r = await rcRun({
      cfg: SVC,
      answer: (_l, argv) => (argv[0]!.endsWith("lsof") && argv.includes("-d") ? { rc: 1, out: "", err: "" } : undefined),
    });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "svcctl on"]);
    expect(r.files.has(PENDING)).toBe(true);
    expect(r.brew).toContain("gadget 1.3.0 check waits for its owner (the stale-keg scan did not run)");
  });
});

describe("release checks: review round 10", () => {
  // A staleOwners job (pid 77) and its child (78) both on the previous keg, the parent listed first:
  // the scan queues the parent and takes the child as covered by its restart.
  const run = (outlives: string[]) => {
    const gui = "gui/501 = {\n\tservices = {\n\t\t      77      - \torg.example.gadget\n\t}\n}\n";
    let prints = 0;
    return rcRun({
      cfg: { staleOwners: [{ match: "org.example.gadget", probe: ["/opt/svc.test/idle"] }] },
      outlives,
      script: {
        lsof: [`${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\ngadget 78 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`],
        ps: { "77": { comm: "gadget", command: "gadget serve", ppid: "1" }, "78": { comm: "gadget", command: "gadget worker", ppid: "77" } },
      },
      answer: (line, argv) => {
        if (line === "launchctl print gui/501") return { rc: 0, out: gui, err: "" };
        if (line === "launchctl print gui/501/org.example.gadget") {
          prints++;
          return { rc: 0, out: `\tstate = running\n\tpid = ${prints <= 2 ? 77 : 88}\n\tpath = /home.test/Library/LaunchAgents/org.example.gadget.plist\n`, err: "" };
        }
        if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: `${LSOF_HEAD}gadget ${argv[argv.indexOf("-p") + 1]} u txt REG 1,4 1 2 /brew/Cellar/gadget/1.3.0/bin/gadget\n`, err: "" };
        return undefined;
      },
    });
  };
  test("1: the parent's child outliving the inline restart on the previous keg: the check waits (record kept, the wait counted), after runs", async () => {
    const r = await run(["78"]);
    expect(r.calls).toContain("launchctl kickstart -k gui/501/org.example.gadget");
    expect(r.flow).not.toContain("/opt/gate.test/check GATE_VERSION=1.3.0");
    expect(r.res.log).toContain("  release check gadget: pid 78 still maps /brew/Cellar/gadget/1.2.0 after its owners restarted");
    expect(JSON.parse(r.files.get(PENDING)!)).toMatchObject({ unresolvedWaits: 1 });
    expect(r.flow.at(-1)).toBe("svcctl on");
  });
  test("1: the child ended with its parent's restart: the re-scan finds the previous keg free and the check runs", async () => {
    const r = await run([]);
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "launchctl kickstart -k gui/501/org.example.gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
    expect(r.res.log).toContain("  release check gadget: no process maps a gadget keg other than /brew/Cellar/gadget/1.3.0 after its owners restarted");
  });
});

describe("release checks: review round 5 (4b24ca6)", () => {
  const SVC = { staleOwners: [{ match: "org.example.gadget", probe: ["/opt/svc.test/idle"] }] };
  const QUEUED = "/state.test/owner-restarts/queue/gui%2F501%2Forg.example.gadget.json";
  /** pid 77 under org.example.gadget maps an ungated deleted keg (bun/1.0) and the gated gadget/1.2.0; restarted onto 88. */
  const shared = () => {
    let prints = 0;
    return {
      script: {
        lsof: [`${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 /brew/Cellar/bun/1.0/lib/libbun.dylib\ngadget 77 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`],
        ps: { "77": { comm: "gadget", command: "gadget serve", ppid: "1" } },
      },
      answer: (line: string, argv: string[]) => {
        if (line === "launchctl print gui/501") return { rc: 0, out: "gui/501 = {\n\tservices = {\n\t\t      77      - \torg.example.gadget\n\t}\n}\n", err: "" };
        if (line === "launchctl print gui/501/org.example.gadget") {
          prints++;
          return { rc: 0, out: `\tstate = running\n\tpid = ${prints <= 2 ? 77 : 88}\n\tpath = /home.test/Library/LaunchAgents/org.example.gadget.plist\n`, err: "" };
        }
        if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: `${LSOF_HEAD}gadget ${argv[argv.indexOf("-p") + 1]} u txt REG 1,4 1 2 /brew/Cellar/gadget/1.3.0/bin/gadget\n`, err: "" };
        return undefined;
      },
    };
  };

  test("1: an owner mapping an ungated deleted keg first and the gated previous keg too is restarted inline before the check, never by the waiter", async () => {
    const r = await rcRun({ cfg: SVC, ...shared() });
    expect(r.writes).not.toContain(QUEUED);
    expect(r.spawned).toEqual([]);
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "launchctl kickstart -k gui/501/org.example.gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
    expect(r.res.log).toContain("  release check owner: restarted org.example.gadget");
  });
  test("1: the same, when the waiter failed that label earlier (the ungated keg is not retried, the gated one is)", async () => {
    const r = await rcRun({ cfg: SVC, ...shared(), files: { "/state.test/owner-restarts/failed": "org.example.gadget\n" } });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "launchctl kickstart -k gui/501/org.example.gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
  });

  test("2: a stale process on the previous keg whose owner cannot be found (launchctl queries fail): the check waits, record kept", async () => {
    const r = await rcRun({
      cfg: { staleOwners: [{ match: "org.example.custom" }] },
      script: { lsof: [`${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`], ps: { "77": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
      answer: (line) => (line === "launchctl print system" || line === "launchctl print gui/501" ? { rc: 1, out: "", err: "" } : undefined),
    });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "svcctl on"]);
    expect(r.calls.some((c) => c.startsWith("/opt/gate.test/check"))).toBe(false);
    expect(r.files.has(PENDING)).toBe(true);
    expect(r.brew).toContain("gadget 1.3.0 check waits for its owner");
  });

  test("3: a hold file that is there but cannot be read holds the formula", async () => {
    const r = await rcRun({
      files: { [HOLD]: JSON.stringify({ formula: "gadget", version: "1.3.0", from: "1.2.0", at: "2026-10-25 04:00" }) },
      onFs: (fs) => {
        const read = fs.readFile;
        fs.readFile = async (p) => (p === HOLD ? undefined : read(p));
      },
    });
    expect(r.flow).toEqual([]);
    expect(r.res.log.some((l) => l.includes("holding gadget") && l.includes("unreadable"))).toBe(true);
  });
  test("3: a pending record that is there but cannot be read holds its formula and keeps its keg from cleanup", async () => {
    const r = await rcRun({
      files: { [PENDING]: "{}" },
      onFs: (fs) => {
        const read = fs.readFile;
        fs.readFile = async (p) => (p === PENDING ? undefined : read(p));
      },
    });
    expect(r.flow).toEqual([]);
    expect(r.calls).not.toContain("brew cleanup");
  });
  test("3: the pending directory cannot be listed: every gated formula is held and kept from cleanup", async () => {
    const r = await rcRun({
      onFs: (fs) => {
        fs.listState = async (d) => {
          if (d === "/state.test/release-checks/pending") throw new Error("EACCES");
          return fs.listDir(d);
        };
      },
    });
    expect(r.flow).toEqual([]);
    expect(r.calls).not.toContain("brew cleanup");
    expect(r.calls).toContain("brew cleanup good-a");
  });
});

describe("release checks: review round 6 (2eeb039)", () => {
  const LABEL = "com.example.gadget-server";
  const PLIST = `/Library/LaunchDaemons/${LABEL}.plist`;
  const STALE = `${LSOF_HEAD}gadget 78 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`;
  const FRESH = `${LSOF_HEAD}gadget 79 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.3.0/bin/gadget\n`;
  const NAMED = { staleOwners: [{ match: "org.example.custom" }], releaseChecks: [{ ...CHECK, owners: [LABEL] }] };
  /**
   * A named owner (a shell, pid 77, mapping no keg) whose child pid 78 maps the previous keg: the
   * scan marks the keg unresolved (child of the job). `clears`: its restart moves the child off.
   */
  const wrapper = (clears: boolean) => {
    let prints = 0;
    let kicked = false;
    return {
      script: { ps: { "78": { comm: "gadget", command: "gadget serve", ppid: "77" }, "77": { comm: "sh", command: "sh -c gadget serve", ppid: "1" } } },
      onFs: (fs: ApplyFs) => {
        const exists = fs.exists;
        fs.exists = async (p: string) => p === PLIST || exists(p);
      },
      answer: (line: string, argv: string[]) => {
        if (line === "launchctl print system") return { rc: 0, out: `system = {\n\tservices = {\n\t\t      77      - \t${LABEL}\n\t}\n}\n`, err: "" };
        if (line === "launchctl print gui/501") return { rc: 0, out: "gui/501 = {\n\tservices = {\n\t}\n}\n", err: "" };
        if (line === `sudo -n launchctl kickstart -k system/${LABEL}`) kicked = true;
        if (line === `launchctl print system/${LABEL}`) {
          prints++;
          return { rc: 0, out: `\tstate = running\n\tpid = ${prints <= 3 ? 77 : 88}\n\tpath = ${PLIST}\n`, err: "" };
        }
        if (argv[0]!.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
        if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: LSOF_HEAD, err: "" };
        if (argv[0]!.endsWith("lsof") && argv.includes("-d")) return { rc: 0, out: kicked && clears ? FRESH : STALE, err: "" };
        return undefined;
      },
    };
  };
  const waited = (n: number) => ({ formula: "gadget", full: "example/tap/gadget", rack: "/brew/Cellar/gadget", from: "1.2.0", to: "1.3.0", beforeRan: false, upgraded: true, afterRan: true, unresolvedWaits: n, at: "2026-10-25 04:00" });

  test("1: a named owner whose child maps the previous keg (unresolved by the scan) is restarted; the re-scan finds the keg free, so the check runs", async () => {
    const r = await rcRun({ cfg: NAMED, ...wrapper(true) });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", `sudo -n launchctl kickstart -k system/${LABEL}`, "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
    expect(r.brew).toContain("release check: gadget 1.3.0 PASS");
    expect(r.files.has(PENDING)).toBe(false);
  });
  test("1: a stale process still on the previous keg after the named owners restarted: the check waits (record kept, the wait counted), after runs", async () => {
    const r = await rcRun({ cfg: NAMED, ...wrapper(false) });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", `sudo -n launchctl kickstart -k system/${LABEL}`, "svcctl on"]);
    expect(r.files.has(PENDING)).toBe(true);
    expect(JSON.parse(r.files.get(PENDING)!).unresolvedWaits).toBe(1);
    expect(r.brew).toContain("gadget 1.3.0 check waits for its owner");
  });
  test("review 8 #1: with no staleOwners set, a named wrapper owner whose child stays on the previous keg still holds the check back", async () => {
    const r = await rcRun({ cfg: { releaseChecks: [{ ...CHECK, owners: [LABEL] }] }, ...wrapper(false) });
    expect(r.calls.some((c) => c.startsWith("/opt/gate.test/check"))).toBe(false);
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", `sudo -n launchctl kickstart -k system/${LABEL}`, "svcctl on"]);
    expect(JSON.parse(r.files.get(PENDING)!).unresolvedWaits).toBe(1);
  });
  test("review 8 #1: with no staleOwners set and the stale-keg scan failed, the named owners' restart is followed by a scan of the previous keg", async () => {
    for (const clears of [false, true]) {
      const w = wrapper(clears);
      let scans = 0;
      const r = await rcRun({
        cfg: { releaseChecks: [{ ...CHECK, owners: [LABEL] }] },
        ...w,
        answer: (line, argv) => (argv[0]!.endsWith("lsof") && argv.includes("-d") && !argv.includes("-p") && !argv.includes("-iTCP") && scans++ === 0 ? { rc: 1, out: "", err: "" } : w.answer(line, argv)),
      });
      expect(r.calls.some((c) => c.startsWith("/opt/gate.test/check"))).toBe(clears);
      expect(r.files.has(PENDING)).toBe(!clears);
    }
  });
  for (const [how, bad] of [["fails", { rc: 1, out: "", err: "" }], ["prints no services block", { rc: 0, out: "{garbage\n", err: "" }]] as const) {
    test(`review 8 (I6): launchctl print system ${how} in the stale-keg scan: a wrapper's child on the previous keg is unresolved, never left alone, so the check waits`, async () => {
      const w = wrapper(false);
      const r = await rcRun({ cfg: { releaseChecks: [{ ...CHECK, owners: [LABEL] }] }, ...w, answer: (line, argv) => (line === "launchctl print system" ? bad : w.answer(line, argv)) });
      expect(r.calls.some((c) => c.startsWith("/opt/gate.test/check"))).toBe(false);
      expect(r.files.has(PENDING)).toBe(true);
    });
  }
  test("review 8 (I1): with after and no before, an unresolved stale process ending the record with no verdict at the limit runs after", async () => {
    const { before: _, ...afterOnly } = CHECK;
    const r = await rcRun({
      cfg: { staleOwners: [{ match: "org.example.custom" }], releaseChecks: [afterOnly] },
      startLinked: "1.3.0",
      script: { formulas: "", verbose: "", lsof: [STALE], ps: { "78": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
      answer: (line) => (line === "launchctl print system" || line === "launchctl print gui/501" ? { rc: 1, out: "", err: "" } : undefined),
      files: { [PENDING]: `${JSON.stringify({ ...waited(2), afterRan: false })}\n` },
    });
    expect(r.calls.some((c) => c.startsWith("/opt/gate.test/check"))).toBe(false);
    expect(r.flow).toEqual(["svcctl on"]);
    expect(r.files.has(PENDING)).toBe(false);
  });
  test("review 8 #1: with no staleOwners set, the re-scan finding the keg free lets the check run", async () => {
    const r = await rcRun({ cfg: { releaseChecks: [{ ...CHECK, owners: [LABEL] }] }, ...wrapper(true) });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", `sudo -n launchctl kickstart -k system/${LABEL}`, "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
    expect(r.files.has(PENDING)).toBe(false);
  });
  test("route (a): a pending check resumed (step 2 skipped): the stale-keg step's own hung helper is seen by the release check: no owner restart, no after, the helper is not run a second time", async () => {
    // Mutant caught: the stale-keg step keeping its hung helper in a local flag (the release check then ran its owner jobs and after beside it).
    const HELPER = "/usr/local/sbin/helper.test";
    const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      let helperCalls = 0;
      const r = await rcRun({
        cfg: { restartHelper: { path: HELPER, packages: ["gadget"] }, staleOwners: [{ match: "org.example.custom" }], releaseChecks: [{ ...CHECK, owners: [LABEL] }] },
        startLinked: "1.3.0", script: { formulas: "", verbose: "", lsof: [STALE], ps: { "78": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
        files: { [PENDING]: `${JSON.stringify({ ...waited(0), afterRan: false })}\n`, "/Library/LaunchDaemons/sh.brew.gadget.plist": "", [HELPER]: "" },
        onFs: (fs: ApplyFs) => {
          const listDir = fs.listDir;
          fs.listDir = async (d) => (d === "/Library/LaunchDaemons" ? ["sh.brew.gadget.plist"] : listDir(d));
        },
        answer: async (line) => {
          if (line === "launchctl print system/sh.brew.gadget") return { rc: 0, out: "\tstate = running\n\tpid = 78\n", err: "" };
          if (line === `sudo -n ${HELPER} gadget`) {
            helperCalls++;
            return { rc: 143, out: "", err: "", timedOut: true, pid: child.pid };
          }
          return undefined;
        },
      });
      expect(helperCalls).toBe(1);
      expect(r.flow.filter((c) => c.includes("kickstart"))).toEqual([]);
      expect(r.flow).not.toContain("svcctl on");
      expect(r.files.has(PENDING)).toBe(true);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  }, 20_000);
  const hungRun = async (record: object, check: ReleaseCheck, hook?: (line: string) => Promise<void>) => {
    const HELPER = "/usr/local/sbin/helper.test";
    const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      return await rcRun({
        cfg: { restartHelper: { path: HELPER, packages: ["gadget"] }, staleOwners: [{ match: "org.example.custom" }], releaseChecks: [check] }, noPrevKeg: true,
        startLinked: "1.3.0", script: { formulas: "", verbose: "", lsof: [STALE], ps: { "78": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
        files: { [PENDING]: `${JSON.stringify(record)}\n`, "/Library/LaunchDaemons/sh.brew.gadget.plist": "", [HELPER]: "" },
        onFs: (fs: ApplyFs) => {
          const listDir = fs.listDir;
          fs.listDir = async (d) => (d === "/Library/LaunchDaemons" ? ["sh.brew.gadget.plist"] : listDir(d));
        },
        answer: async (line) => {
          await hook?.(line);
          if (line === "launchctl print system/sh.brew.gadget") return { rc: 0, out: "\tstate = running\n\tpid = 78\n", err: "" };
          if (line === `sudo -n ${HELPER} gadget`) return { rc: 143, out: "", err: "", timedOut: true, pid: child.pid };
          return undefined;
        },
      });
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  };
  test("a stop during the withheld notice keeps this run's count on the record", async () => {
    // Mutant caught: the count saved only when not stopping (the notice said 1/3, the record kept none).
    let stopped = false;
    const r = await hungRun({ ...waited(0), afterRan: false, ended: true, after: "run" }, CHECK, async (line) => {
      if (!stopped && line.includes("after withheld (1/3)")) {
        stopped = true;
        await killLive(0);
      }
    });
    try {
      expect(stopped).toBe(true);
      expect(JSON.parse(r.files.get(PENDING)!).afterWithheld).toBe(1);
    } finally {
      resetStopping();
    }
  }, 20_000);
  test("a helper still running as root is kept on the record with its start time, for the next run", async () => {
    // Fails on: the noteHelper call in the release phase (run-release.ts): the record would carry no pid, and the next run would restart beside the helper.
    const r = await hungRun({ ...waited(0), afterRan: false, ended: true, after: "run" }, CHECK);
    const saved = JSON.parse(r.files.get(PENDING)!);
    expect(typeof saved.helperPid).toBe("number");
    expect(saved.helperPid).toBeGreaterThan(1);
    expect(typeof saved.helperStarted).toBe("string");
    expect(saved.helperStarted).toMatch(/^\w{3} \w{3} +\d+ [\d:]{8} \d{4} UTC$/);
  }, 20_000);
  test("a dropped check's record with a live helper holds the waiter this run, and is not written back after its removal", async () => {
    // Fails on: the `findCheck` filter in startDeferredWaiter's count (run-release.ts): the removed record would be saved again, outside the sweep lock.
    const HELPER = "/usr/local/sbin/helper.test";
    const WAITER = ["/brew/bin/bun", "/app.test/src/cli.ts", "host", "--stale-owners-waiter", "--config", "/conf.test/config.json"];
    const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const guiOther = "gui/501 = {\n\tservices = {\n\t\t      66      - \torg.example.serving\n\t}\n}\n";
      const record = { ...waited(0), ended: true, after: "run", helperPid: child.pid, helperStarted: psStartTime(child.pid) };
      const r = await rcRun({
        cfg: { releaseChecks: [], staleOwners: [{ match: "org.example.serv*", probe: ["/opt/svc.test/idle"] }] }, cfgArgv: WAITER,
        script: { lsof: [`${LSOF_HEAD}bun 66 u txt REG 1,4 1 2 /brew/Cellar/bun/1.0_old/bin/bun\n`], ps: { "66": { comm: "bun", command: "bun serve.ts", ppid: "1" } } },
        files: { [PENDING]: `${JSON.stringify(record)}\n`, "/Library/LaunchDaemons/sh.brew.gadget.plist": "", [HELPER]: "" },
        answer: async (line) => (line === "launchctl print gui/501" ? { rc: 0, out: guiOther, err: "" } : undefined),
      });
      // The helper still holds the waiter this run, and the dropped record stays dropped.
      expect(r.spawned.some((s) => s.join(" ") === WAITER.join(" "))).toBe(false);
      expect(r.res.log.some((l) => l.includes("owner restart waiter not started") && l.includes("still running as root"))).toBe(true);
      expect(r.files.has(PENDING)).toBe(false);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  }, 20_000);
  /** A fresh upgrade of gadget whose old keg (pid 78, plist-named job) the stale-keg step restarts through a root helper that hangs; `helper` answers its calls in order. */
  const routeRun = async (o: { plist: string; helper: (n: number, pid: number) => { rc: number; timedOut?: boolean; pid?: number }; timeoutPrefix?: boolean }) => {
    const HELPER = "/usr/local/sbin/helper.test";
    const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      let helperCalls = 0;
      let upgraded = false;
      let prefixAfterUpgrade = 0;
      const r = await rcRun({
        cfg: { restartHelper: { path: HELPER, packages: ["gadget"] }, staleOwners: [{ match: "org.example.custom" }], releaseChecks: [CHECK] },
        script: { lsof: [STALE], ps: { "78": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
        files: { [`/Library/LaunchDaemons/${o.plist}.plist`]: "", [HELPER]: "" },
        onFs: (fs: ApplyFs) => {
          const listDir = fs.listDir;
          fs.listDir = async (d) => (d === "/Library/LaunchDaemons" ? [`${o.plist}.plist`] : listDir(d));
        },
        answer: async (line) => {
          if (line === `launchctl print system/${o.plist}`) return { rc: 0, out: "\tstate = running\n\tpid = 78\n", err: "" };
          if (line === `sudo -n ${HELPER} gadget`) {
            helperCalls++;
            const a = o.helper(helperCalls, child.pid);
            return { out: "", err: "", ...a };
          }
          if (line === "brew upgrade example/tap/gadget") upgraded = true;
          // Only the relink step's `brew --prefix` runs through the phase-stopping exec: its timeout is a phase timeout there.
          // The first one after the upgrade is brew's view of the installed keg (it needs the prefix to count a keg as installed); the later ones are the relink step's.
          if (o.timeoutPrefix && upgraded && line === "brew --prefix" && ++prefixAfterUpgrade > 1) return { rc: 124, out: "", err: "", timedOut: true };
          return undefined;
        },
      });
      return { r, helperCalls: () => helperCalls };
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  };
  const heldChecks = (r: Awaited<ReturnType<typeof routeRun>>["r"]) => {
    expect(r.flow.filter((c) => c.includes("kickstart"))).toEqual([]);
    expect(r.flow.some((c) => c.startsWith("/opt/gate.test/check"))).toBe(false);
    expect(r.flow).not.toContain("svcctl on");
  };
  test("route (b): a daemon plist named com.acme.gadget (step 2 checks only sh.brew / homebrew.mxcl): the stale-keg step's hung helper holds the check", async () => {
    // Mutant caught: the stale-keg step's hung helper kept in a local flag only.
    const { r, helperCalls } = await routeRun({ plist: "com.acme.gadget", helper: (_n, pid) => ({ rc: 143, timedOut: true, pid }) });
    expect(helperCalls()).toBe(1);
    heldChecks(r);
  }, 20_000);
  test("route (d): step 2's helper failed fast (rc 1), the stale-keg step falls back to the plist name and its helper hangs: the second call is the last, the check is held", async () => {
    const { r, helperCalls } = await routeRun({ plist: "sh.brew.gadget", helper: (n, pid) => (n === 1 ? { rc: 1 } : { rc: 143, timedOut: true, pid }) });
    expect(helperCalls()).toBe(2);
    heldChecks(r);
  }, 20_000);
  test("route (c): the relink step timed out before step 2's restart (a phase timeout): the stale-keg step's hung helper still holds the check", async () => {
    const { r, helperCalls } = await routeRun({ plist: "sh.brew.gadget", timeoutPrefix: true, helper: (_n, pid) => ({ rc: 143, timedOut: true, pid }) });
    expect(helperCalls()).toBe(1);
    heldChecks(r);
  }, 20_000);
  for (const decided of [false, true]) {
    test(`PB (${decided ? "ii" : "i"}): two pending checks sharing an owner label${decided ? ", the second already decided" : ", the second undecided"}: while the first's root argv restart still runs, the second runs neither the argv again nor its ${decided ? "after" : "owner restart"}`, async () => {
      // Mutants caught: the hold read per formula only (the second check re-ran the glob argv / ran its after beside the first's root restart).
      const L = "com.example.svc-a";
      const ARGV = ["/usr/bin/sudo", "-n", "/usr/local/sbin/restart-helper", "svc"];
      const ZETA: ReleaseCheck = { formula: "example/tap/zeta", command: ["/opt/gate.test/zeta"], retries: 0, timeoutSec: 60, after: ["svcctl", "on-zeta"], owners: [L] };
      const zetaRec = { formula: "zeta", full: "example/tap/zeta", rack: "/brew/Cellar/zeta", from: "1.0.0", to: "1.1.0", beforeRan: true, upgraded: true, afterRan: false, unresolvedWaits: 0, at: "2026-10-25 04:00", ...(decided ? { verdict: "pass", ownerRestarted: true, ended: false, after: "run" } : {}) };
      const gadgetRec = { ...waited(0), afterRan: false, beforeRan: true };
      const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
      try {
        let prints = 0;
        const r = await rcRun({
          cfg: { releaseChecks: [{ ...CHECK, owners: [L] }, ZETA], staleOwners: [{ match: L, restart: ARGV }] }, startLinked: "1.3.0", script: { formulas: "", verbose: "", lsof: [LSOF_HEAD] },
          files: { [PENDING]: `${JSON.stringify(gadgetRec)}\n`, "/state.test/release-checks/pending/zeta.json": `${JSON.stringify(zetaRec)}\n` },
          onFs: (fs: ApplyFs) => {
            const exists = fs.exists;
            fs.exists = async (p: string) => p === `/Library/LaunchDaemons/${L}.plist` || exists(p);
            const isDir = fs.isDir;
            fs.isDir = async (p: string) => p.startsWith("/brew/Cellar/zeta") || isDir(p);
          },
          answer: async (line, argv) => {
            if (line === ARGV.join(" ")) return { rc: 143, out: "", err: "", timedOut: true, pid: child.pid };
            if (line === `launchctl print system/${L}`) {
              prints++;
              return { rc: 0, out: `\tstate = running\n\tpid = ${prints <= 3 ? 77 : 88}\n\tpath = /Library/LaunchDaemons/${L}.plist\n`, err: "" };
            }
            if (argv[0]!.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
            if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: `${LSOF_HEAD}svc ${argv[argv.indexOf("-p") + 1]} u txt REG 1,4 1 2 /brew/Cellar/gadget/1.3.0/bin/gadget\n`, err: "" };
            if (argv[0]!.endsWith("lsof")) return { rc: 0, out: LSOF_HEAD, err: "" };
            return undefined;
          },
        });
        expect(r.calls.filter((c) => c === ARGV.join(" ")).length).toBe(1);
        expect(r.calls).not.toContain("svcctl on-zeta");
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
    }, 20_000);
  }
  test("PB (next run): a root argv owner restart that outlived its run still holds the owner's restart in the next run: the argv is not run again", async () => {
    // Fails on: the owner-argv key in the seed file (helper-seeds.ts parse, run.ts save's covered closure): run 2 finds no live restart for the owner and runs the argv beside the live process.
    const L = "com.example.svc-a";
    const ARGV = ["/usr/bin/sudo", "-n", "/usr/local/sbin/restart-helper", "svc"];
    const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      let files: Record<string, string> = { [PENDING]: `${JSON.stringify({ ...waited(0), afterRan: false, beforeRan: true })}\n` };
      const runs: { argvCalls: number; held: boolean }[] = [];
      for (let run = 1; run <= 2; run++) {
        let prints = 0;
        const r = await rcRun({
          cfg: { releaseChecks: [{ ...CHECK, owners: [L] }], staleOwners: [{ match: L, restart: ARGV }] }, startLinked: "1.3.0", script: { formulas: "", verbose: "", lsof: [LSOF_HEAD] }, files,
          onFs: (fs: ApplyFs) => {
            const exists = fs.exists;
            fs.exists = async (p: string) => p === `/Library/LaunchDaemons/${L}.plist` || exists(p);
          },
          answer: async (line, argv) => {
            if (line === ARGV.join(" ")) return { rc: 143, out: "", err: "", timedOut: true, pid: child.pid };
            if (line === `launchctl print system/${L}`) {
              prints++;
              return { rc: 0, out: `\tstate = running\n\tpid = ${prints <= 3 ? 77 : 88}\n\tpath = /Library/LaunchDaemons/${L}.plist\n`, err: "" };
            }
            if (argv[0]!.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
            if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: `${LSOF_HEAD}svc ${argv[argv.indexOf("-p") + 1]} u txt REG 1,4 1 2 /brew/Cellar/gadget/1.3.0/bin/gadget\n`, err: "" };
            if (argv[0]!.endsWith("lsof")) return { rc: 0, out: LSOF_HEAD, err: "" };
            return undefined;
          },
        });
        runs.push({ argvCalls: r.calls.filter((c) => c === ARGV.join(" ")).length, held: r.res.log.some((l) => l.includes("root restart process")) });
        files = Object.fromEntries([...r.files.entries()].map(([k, v]) => [k, typeof v === "string" ? v : new TextDecoder().decode(v as Uint8Array)]));
      }
      expect(runs[0]!.argvCalls).toBe(1);
      expect(runs[1]).toEqual({ argvCalls: 0, held: true });
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  }, 30_000);
  for (const decided of [true]) {
    test(`PB (record only): zeta's owner is only on its record (not in its config): two pending checks sharing an owner label${decided ? ", the second already decided" : ", the second undecided"}: while the first's root argv restart still runs, the second runs neither the argv again nor its ${decided ? "after" : "owner restart"}`, async () => {
      // Mutant caught: the hold reading the config's owners only, not the record's (also: the hold read per formula only (the second check re-ran the glob argv / ran its after beside the first's root restart)).
      const L = "com.example.svc-a";
      const ARGV = ["/usr/bin/sudo", "-n", "/usr/local/sbin/restart-helper", "svc"];
      const ZETA: ReleaseCheck = { formula: "example/tap/zeta", command: ["/opt/gate.test/zeta"], retries: 0, timeoutSec: 60, after: ["svcctl", "on-zeta"], };
      const zetaRec = { formula: "zeta", full: "example/tap/zeta", rack: "/brew/Cellar/zeta", from: "1.0.0", to: "1.1.0", beforeRan: true, upgraded: true, afterRan: false, unresolvedWaits: 0, at: "2026-10-25 04:00", owners: [{ label: L, target: `system/${L}`, pid: "77", keg: "/brew/Cellar/zeta/1.0.0" }], ...(decided ? { verdict: "pass", ownerRestarted: true, ended: false, after: "run" } : {}) };
      const gadgetRec = { ...waited(0), afterRan: false, beforeRan: true };
      const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
      try {
        let prints = 0;
        const r = await rcRun({
          cfg: { releaseChecks: [{ ...CHECK, owners: [L] }, ZETA], staleOwners: [{ match: L, restart: ARGV }] }, startLinked: "1.3.0", script: { formulas: "", verbose: "", lsof: [LSOF_HEAD] },
          files: { [PENDING]: `${JSON.stringify(gadgetRec)}\n`, "/state.test/release-checks/pending/zeta.json": `${JSON.stringify(zetaRec)}\n` },
          onFs: (fs: ApplyFs) => {
            const exists = fs.exists;
            fs.exists = async (p: string) => p === `/Library/LaunchDaemons/${L}.plist` || exists(p);
            const isDir = fs.isDir;
            fs.isDir = async (p: string) => p.startsWith("/brew/Cellar/zeta") || isDir(p);
          },
          answer: async (line, argv) => {
            if (line === ARGV.join(" ")) return { rc: 143, out: "", err: "", timedOut: true, pid: child.pid };
            if (line === `launchctl print system/${L}`) {
              prints++;
              return { rc: 0, out: `\tstate = running\n\tpid = ${prints <= 3 ? 77 : 88}\n\tpath = /Library/LaunchDaemons/${L}.plist\n`, err: "" };
            }
            if (argv[0]!.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
            if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: `${LSOF_HEAD}svc ${argv[argv.indexOf("-p") + 1]} u txt REG 1,4 1 2 /brew/Cellar/gadget/1.3.0/bin/gadget\n`, err: "" };
            if (argv[0]!.endsWith("lsof")) return { rc: 0, out: LSOF_HEAD, err: "" };
            return undefined;
          },
        });
        expect(r.calls.filter((c) => c === ARGV.join(" ")).length).toBe(1);
        expect(r.calls).not.toContain("svcctl on-zeta");
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
    }, 20_000);
  }
  for (const phase of ["restored", "new"] as const) {
    test(`an unrelated check (own owner label, plain kickstart, no shared argv) in its ${phase} phase is not held, ended or misreported by gadget's hung owner argv restart`, async () => {
      // Mutant caught: the hold scan over every check's owner argv (zeta's kickstart never tried, its record ended with "owner restart failed" naming gadget's pid).
      const L = "com.example.svc-a";
      const LZ = "com.example.zeta-server";
      const ARGV = ["/usr/bin/sudo", "-n", "/usr/local/sbin/restart-helper", "svc"];
      const ZETA: ReleaseCheck = { formula: "example/tap/zeta", command: ["/opt/gate.test/zeta"], retries: 0, timeoutSec: 60, owners: [LZ] };
      const base = { formula: "zeta", full: "example/tap/zeta", rack: "/brew/Cellar/zeta", from: "1.0.0", to: "1.1.0", beforeRan: true, upgraded: true, afterRan: false, unresolvedWaits: 0, at: "2026-10-25 04:00" };
      const zetaRec = phase === "restored" ? { ...base, verdict: "fail", rolledBack: true, ownerRestarted: true, after: "skip", tail: [], restoredOwnerRestarted: false } : base;
      const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
      try {
        const pr = new Map<string, number>();
        const r = await rcRun({
          cfg: { releaseChecks: [{ ...CHECK, owners: [L] }, ZETA], staleOwners: [{ match: L, restart: ARGV }] }, startLinked: "1.3.0", script: { formulas: "", verbose: "", lsof: [LSOF_HEAD] },
          files: { [PENDING]: `${JSON.stringify({ ...waited(0), afterRan: false, beforeRan: true })}\n`, "/state.test/release-checks/pending/zeta.json": `${JSON.stringify(zetaRec)}\n` },
          onFs: (fs: ApplyFs) => {
            const exists = fs.exists;
            fs.exists = async (p: string) => p === `/Library/LaunchDaemons/${L}.plist` || p === `/Library/LaunchDaemons/${LZ}.plist` || exists(p);
            const isDir = fs.isDir;
            fs.isDir = async (p: string) => p.startsWith("/brew/Cellar/zeta") || isDir(p);
          },
          answer: async (line, argv) => {
            if (line === ARGV.join(" ")) return { rc: 143, out: "", err: "", timedOut: true, pid: child.pid };
            const m = /^launchctl print system\/(com\.example\.[a-z-]+)$/.exec(line);
            if (m) {
              const n = (pr.get(m[1]!) ?? 0) + 1;
              pr.set(m[1]!, n);
              return { rc: 0, out: `\tstate = running\n\tpid = ${n <= 3 ? 77 : 88}\n\tpath = /Library/LaunchDaemons/${m[1]}.plist\n`, err: "" };
            }
            if (argv[0]!.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
            if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: `${LSOF_HEAD}svc ${argv[argv.indexOf("-p") + 1]} u txt REG 1,4 1 2 /brew/Cellar/${phase === "restored" ? "zeta/1.0.0" : "zeta/1.1.0"}/bin/svc\n`, err: "" };
            if (argv[0]!.endsWith("lsof")) return { rc: 0, out: LSOF_HEAD, err: "" };
            return undefined;
          },
        });
        expect(r.calls).toContain(`sudo -n launchctl kickstart -k system/${LZ}`);
        expect(r.notices().some((n) => /release check (FAILED: )?zeta [^\n]*(owner restart failed|not run, the owner restart failed)/.test(n))).toBe(false);
        expect(r.res.log.some((l) => l.includes("owner restarts not made: a root restart process") && l.includes("zeta"))).toBe(false);
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
    }, 20_000);
  }
  test("s2: a stop signal while gadget's glob owner argv restart still runs: the stop path does not run another check's after (zeta shares the argv, decided, after owed)", async () => {
    // Mutant caught: the stop path checking only the formula's own helper (zeta's after run beside gadget's root restart).
    const L = "com.example.svc-a";
    const ARGV = ["/usr/bin/sudo", "-n", "/usr/local/sbin/restart-helper", "svc"];
    const ZETA: ReleaseCheck = { formula: "example/tap/zeta", command: ["/opt/gate.test/zeta"], retries: 0, timeoutSec: 60, after: ["svcctl", "on-zeta"], owners: [L] };
    const zetaRec = { formula: "zeta", full: "example/tap/zeta", rack: "/brew/Cellar/zeta", from: "1.0.0", to: "1.1.0", beforeRan: true, upgraded: true, afterRan: false, unresolvedWaits: 0, at: "2026-10-25 04:00", verdict: "pass", ownerRestarted: true, ended: false, after: "run" };
    const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      let prints = 0;
      let seen = false;
      let signalled = false;
      const r = await rcRun({
        cfg: { releaseChecks: [{ ...CHECK, owners: [L] }, ZETA], staleOwners: [{ match: L, restart: ARGV }] }, startLinked: "1.3.0", script: { formulas: "", verbose: "", lsof: [LSOF_HEAD] },
        files: { [PENDING]: `${JSON.stringify({ ...waited(0), afterRan: false, beforeRan: true })}\n`, "/state.test/release-checks/pending/zeta.json": `${JSON.stringify(zetaRec)}\n` },
        onFs: (fs: ApplyFs) => {
          const exists = fs.exists;
          fs.exists = async (p: string) => p === `/Library/LaunchDaemons/${L}.plist` || exists(p);
          const isDir = fs.isDir;
          fs.isDir = async (p: string) => p.startsWith("/brew/Cellar/zeta") || isDir(p);
        },
        answer: async (line, argv) => {
          if (line === ARGV.join(" ")) {
            seen = true;
            return { rc: 143, out: "", err: "", timedOut: true, pid: child.pid };
          }
          // The signal arrives once gadget's root restart has run past its bound, before zeta's record is finished.
          if (seen && !signalled && /^send-notice/.test(line)) {
            signalled = true;
            await killLive(0);
            return { rc: 143, out: "", err: "" };
          }
          if (line === `launchctl print system/${L}`) {
            prints++;
            return { rc: 0, out: `\tstate = running\n\tpid = ${prints <= 3 ? 77 : 88}\n\tpath = /Library/LaunchDaemons/${L}.plist\n`, err: "" };
          }
          if (argv[0]!.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
          if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: `${LSOF_HEAD}svc ${argv[argv.indexOf("-p") + 1]} u txt REG 1,4 1 2 /brew/Cellar/gadget/1.3.0/bin/gadget\n`, err: "" };
          if (argv[0]!.endsWith("lsof")) return { rc: 0, out: LSOF_HEAD, err: "" };
          return undefined;
        },
      });
      expect(signalled).toBe(true);
      await runStopTasks(() => {});
      expect(r.calls).not.toContain("svcctl on-zeta");
    } finally {
      resetStopping();
      child.kill("SIGKILL");
      await child.exited;
    }
  }, 20_000);
  test("s2 (record only): a stop signal while gadget's glob owner argv restart still runs: zeta's owner is only on its record (not in its config): the stop path still does not run zeta's after", async () => {
    // Mutant caught: the stop path reading the config's owners only, not the record's (zeta's after run beside gadget's root restart).
    const L = "com.example.svc-a";
    const ARGV = ["/usr/bin/sudo", "-n", "/usr/local/sbin/restart-helper", "svc"];
    const ZETA: ReleaseCheck = { formula: "example/tap/zeta", command: ["/opt/gate.test/zeta"], retries: 0, timeoutSec: 60, after: ["svcctl", "on-zeta"] };
    const zetaRec = { formula: "zeta", full: "example/tap/zeta", rack: "/brew/Cellar/zeta", from: "1.0.0", to: "1.1.0", beforeRan: true, upgraded: true, afterRan: false, unresolvedWaits: 0, at: "2026-10-25 04:00", owners: [{ label: L, target: `system/${L}`, pid: "77", keg: "/brew/Cellar/zeta/1.0.0" }], verdict: "pass", ownerRestarted: true, ended: false, after: "run" };
    const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      let prints = 0;
      let seen = false;
      let signalled = false;
      const r = await rcRun({
        cfg: { releaseChecks: [{ ...CHECK, owners: [L] }, ZETA], staleOwners: [{ match: L, restart: ARGV }] }, startLinked: "1.3.0", script: { formulas: "", verbose: "", lsof: [LSOF_HEAD] },
        files: { [PENDING]: `${JSON.stringify({ ...waited(0), afterRan: false, beforeRan: true })}\n`, "/state.test/release-checks/pending/zeta.json": `${JSON.stringify(zetaRec)}\n` },
        onFs: (fs: ApplyFs) => {
          const exists = fs.exists;
          fs.exists = async (p: string) => p === `/Library/LaunchDaemons/${L}.plist` || exists(p);
          const isDir = fs.isDir;
          fs.isDir = async (p: string) => p.startsWith("/brew/Cellar/zeta") || isDir(p);
        },
        answer: async (line, argv) => {
          if (line === ARGV.join(" ")) {
            seen = true;
            return { rc: 143, out: "", err: "", timedOut: true, pid: child.pid };
          }
          // The signal arrives once gadget's root restart has run past its bound, before zeta's record is finished.
          if (seen && !signalled && /^send-notice/.test(line)) {
            signalled = true;
            await killLive(0);
            return { rc: 143, out: "", err: "" };
          }
          if (line === `launchctl print system/${L}`) {
            prints++;
            return { rc: 0, out: `\tstate = running\n\tpid = ${prints <= 3 ? 77 : 88}\n\tpath = /Library/LaunchDaemons/${L}.plist\n`, err: "" };
          }
          if (argv[0]!.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
          if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: `${LSOF_HEAD}svc ${argv[argv.indexOf("-p") + 1]} u txt REG 1,4 1 2 /brew/Cellar/gadget/1.3.0/bin/gadget\n`, err: "" };
          if (argv[0]!.endsWith("lsof")) return { rc: 0, out: LSOF_HEAD, err: "" };
          return undefined;
        },
      });
      expect(signalled).toBe(true);
      await runStopTasks(() => {});
      expect(r.calls).not.toContain("svcctl on-zeta");
    } finally {
      resetStopping();
      child.kill("SIGKILL");
      await child.exited;
    }
  }, 20_000);
  test("M4: a helper held but no after owed (it already ran): nothing is withheld, counted or marked FAILED, the ended record stays only for the helper's pid", async () => {
    // Mutant caught: the withhold test without `wanted &&` (the record kept one more run, "after stays owed" said wrongly); the `p.helperPid === undefined` condition on the record's removal (run-release.ts): the record, and the pid with it, would go while the helper runs.
    const r = await hungRun({ ...waited(0), afterRan: true, ended: true, after: "run" }, CHECK);
    expect(typeof JSON.parse(r.files.get(PENDING)!).helperPid).toBe("number");
    expect(typeof JSON.parse(r.files.get(PENDING)!).helperStarted).toBe("string");
    expect(JSON.parse(r.files.get(PENDING)!).afterWithheld).toBeUndefined();
    expect(r.res.log.some((l) => l.includes("after not run — a restart process"))).toBe(false);
    expect(r.brew).not.toContain("release-check-after");
  }, 20_000);
  test("M8: a check with no after configured and a helper held: no withhold, no count, no FAILED, no hook call", async () => {
    // Mutant caught: `!!rc.after` removed from `wanted` (a check without after counted as owing one).
    const { after: _after, ...noAfter } = CHECK;
    const r = await hungRun({ ...waited(0), afterRan: false, ended: true, after: "run" }, noAfter);
    expect(JSON.parse(r.files.get(PENDING)!).afterWithheld).toBeUndefined();
    expect(r.res.log.some((l) => l.includes("after not run — a restart process"))).toBe(false);
    expect(r.brew).not.toContain("release-check-after");
    expect(r.flow.filter((c) => c.startsWith("svcctl on"))).toEqual([]);
  }, 20_000);
  test("PC: an ended record with after owed and a stale-keg helper that hangs every run: after withheld with FAILED and a notice in runs 1 and 2, run in run 3 (the record stays only for the helper)", async () => {
    // Mutant caught: no counter on the record (after withheld for ever, the host out of rotation).
    const HELPER = "/usr/local/sbin/helper.test";
    const child = Bun.spawn(["/bin/sleep", "120"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      let record = `${JSON.stringify({ ...waited(0), afterRan: false, ended: true, after: "run" })}\n`;
      const results = [];
      for (let run = 1; run <= 3; run++) {
        const r = await rcRun({
          cfg: { restartHelper: { path: HELPER, packages: ["gadget"] }, staleOwners: [{ match: "org.example.custom" }], releaseChecks: [CHECK] }, noPrevKeg: true,
          startLinked: "1.3.0", script: { formulas: "", verbose: "", lsof: [STALE], ps: { "78": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
          files: { [PENDING]: record, "/Library/LaunchDaemons/sh.brew.gadget.plist": "", [HELPER]: "" },
          onFs: (fs: ApplyFs) => {
            const listDir = fs.listDir;
            fs.listDir = async (d) => (d === "/Library/LaunchDaemons" ? ["sh.brew.gadget.plist"] : listDir(d));
          },
          answer: async (line) => {
            if (line === "launchctl print system/sh.brew.gadget") return { rc: 0, out: "\tstate = running\n\tpid = 78\n", err: "" };
            if (line === `sudo -n ${HELPER} gadget`) return { rc: 143, out: "", err: "", timedOut: true, pid: child.pid };
            return undefined;
          },
        });
        results.push(r);
        if (r.files.has(PENDING)) record = r.files.get(PENDING)!;
      }
      const [r1, r2, r3] = results as [typeof results[0], typeof results[0], typeof results[0]];
      for (const [r, n] of [[r1, 1], [r2, 2]] as const) {
        expect(r.flow).not.toContain("svcctl on");
        expect(r.res.log.some((l) => l.includes(`after stays owed to a later run (${n}/3)`))).toBe(true);
        expect(r.brew).toContain("FAILED: release-check-after:gadget");
        expect(r.notices().some((m) => m.includes(`after withheld (${n}/3)`) && m.includes("pid"))).toBe(true);
        expect(JSON.parse(r.files.get(PENDING)!).afterWithheld).toBe(n);
      }
      expect(r3.flow).toContain("svcctl on");
      expect(r3.res.log.some((l) => l.includes("after run anyway — withheld 3 runs"))).toBe(true);
      // Mutant caught: the notice dropped (an operator would never be told the host went back in rotation beside a root process).
      expect(r3.notices().some((m) => m.includes("after runs anyway after 3 withheld runs") && m.includes("pid"))).toBe(true);
      // The helper still runs: the record stays for its pid, with the count of withheld runs.
      expect(typeof JSON.parse(r3.files.get(PENDING)!).helperPid).toBe("number");
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  }, 60_000);
  test("a check ended at the wait limit while an owner's root restart still runs: after is withheld, never lost: the record stays with after owed (the next run runs it)", async () => {
    // Mutant caught: the record removed although after was withheld (the host would stay out of rotation for good).
    const ARGV = ["/usr/bin/sudo", "-n", "/usr/local/sbin/restart-helper", "gadget"];
    const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const w = wrapper(false);
      const r = await rcRun({
        cfg: { staleOwners: [{ match: LABEL, restart: ARGV }], releaseChecks: [{ ...CHECK, owners: [LABEL] }] }, ...w, startLinked: "1.3.0", script: { formulas: "", verbose: "", ...w.script },
        files: { [PENDING]: `${JSON.stringify({ ...waited(2), afterRan: false })}\n` },
        answer: (line, argv) => (line === ARGV.join(" ") ? Promise.resolve({ rc: 143, out: "", err: "", timedOut: true, pid: child.pid }) : w.answer(line, argv)),
      });
      expect(r.calls).toContain(ARGV.join(" "));
      expect(r.flow).not.toContain("svcctl on");
      expect(r.res.log.some((l) => l.includes("after not run — a restart process") && l.includes("after stays owed to a later run"))).toBe(true);
      expect(r.files.has(PENDING)).toBe(true);
      expect(JSON.parse(r.files.get(PENDING)!)).toMatchObject({ ended: true, after: "run" });
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  }, 20_000);
  test("an owner's root restart that exited before after: it does not withhold after: it runs and the record goes", async () => {
    // Mutant caught: helperHeld without the groupAlive check (a helper long gone would still withhold after).
    const ARGV = ["/usr/bin/sudo", "-n", "/usr/local/sbin/restart-helper", "gadget"];
    const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    let seen = false;
    let killed = false;
    try {
      const w = wrapper(false);
      const r = await rcRun({
        cfg: { staleOwners: [{ match: LABEL, restart: ARGV }], releaseChecks: [{ ...CHECK, owners: [LABEL] }] }, ...w, startLinked: "1.3.0", script: { formulas: "", verbose: "", ...w.script },
        files: { [PENDING]: `${JSON.stringify({ ...waited(2), afterRan: false })}\n` },
        answer: async (line, argv) => {
          if (line === ARGV.join(" ")) {
            seen = true;
            return { rc: 143, out: "", err: "", timedOut: true, pid: child.pid };
          }
          // The root process finishes by itself right after the owner step (the grace wait has already read it alive), before the check's end.
          if (seen && /^send-notice/.test(line) && !killed) {
            killed = true;
            child.kill("SIGKILL");
            await child.exited;
          }
          return w.answer(line, argv);
        },
      });
      expect(r.flow).toContain("svcctl on");
      expect(r.files.has(PENDING)).toBe(false);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  }, 20_000);
  test("1: bounded: the run that reaches the wait limit notifies and ends the record (no verdict, the new version kept), never waiting forever", async () => {
    const w = wrapper(false);
    const r = await rcRun({ cfg: NAMED, ...w, startLinked: "1.3.0", script: { formulas: "", verbose: "", ...w.script }, files: { [PENDING]: `${JSON.stringify(waited(2))}\n` } });
    expect(r.calls.some((c) => c.startsWith("/opt/gate.test/check"))).toBe(false);
    expect(r.notices().some((n) => n.includes("gadget 1.3.0") && n.includes("not run"))).toBe(true);
    expect(r.brew).toContain("FAILED: release-check:gadget");
    expect(r.files.has(PENDING)).toBe(false);
  });
  test("1: bounded with no named owner too: an unresolved stale process ends the record with a notice at the limit", async () => {
    const r = await rcRun({
      cfg: { staleOwners: [{ match: "org.example.custom" }] },
      startLinked: "1.3.0",
      script: { formulas: "", verbose: "", lsof: [STALE], ps: { "78": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
      answer: (line) => (line === "launchctl print system" || line === "launchctl print gui/501" ? { rc: 1, out: "", err: "" } : undefined),
      files: { [PENDING]: `${JSON.stringify(waited(2))}\n` },
    });
    expect(r.calls.some((c) => c.startsWith("/opt/gate.test/check"))).toBe(false);
    expect(r.notices().some((n) => n.includes("gadget 1.3.0") && n.includes("not run"))).toBe(true);
    expect(r.files.has(PENDING)).toBe(false);
  });

  const ALPHA = "/state.test/release-checks/pending/alpha.json";
  const alphaRec = { formula: "alpha", full: "alpha", rack: "/brew/Cellar/alpha", from: "1.0", to: "1.1", beforeRan: false, upgraded: true, verdict: "pass", after: "run", afterRan: true, ended: true, at: "2026-10-25 04:00" };
  const eacces = (fs: ApplyFs) => {
    const remove = fs.remove;
    fs.remove = async (p) => {
      if (p === ALPHA) throw new Error("EACCES: permission denied");
      return remove(p);
    };
  };
  test("2: an earlier completed record whose removal fails (EACCES) does not keep a later record from its check and owed after", async () => {
    const r = await rcRun({ cfg: { releaseChecks: [CHECK, { ...CHECK, formula: "alpha", before: undefined, after: undefined }] }, files: { [ALPHA]: `${JSON.stringify(alphaRec)}\n` }, onFs: eacces });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
    expect(r.brew).toContain("gadget 1.3.0 PASS");
    expect(r.brew).toContain("FAILED: release-check:alpha");
    expect(r.res.log.some((l) => l.includes("alpha") && l.includes("EACCES"))).toBe(true);
    expect(r.notices().some((n) => n.includes("alpha") && n.includes("EACCES"))).toBe(true);
  });
  test("2: an earlier record no longer configured whose removal fails does not keep a later record from its owed after", async () => {
    const r = await rcRun({ files: { [ALPHA]: `${JSON.stringify(alphaRec)}\n` }, onFs: eacces });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
  });
  test("2: the owner lock's release throwing still runs the record's owed after", async () => {
    const r = await rcRun({ cfg: { staleOwners: [{ match: "org.example.custom" }] }, lockReleaseThrows: true });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
  });
});

describe("release checks: review round 7 (5912cdf)", () => {
  const SVC = { staleOwners: [{ match: "org.example.gadget", probe: ["/opt/svc.test/idle"] }] };
  /** A custom staleOwners job found only through its keg mappings: pid 77 on the previous keg, restarted onto 88. */
  const owner = () => {
    let prints = 0;
    return {
      script: { lsof: [`${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`], ps: { "77": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
      answer: (line: string, argv: string[]) => {
        if (line === "launchctl print gui/501") return { rc: 0, out: "gui/501 = {\n\tservices = {\n\t\t      77      - \torg.example.gadget\n\t}\n}\n", err: "" };
        if (line === "launchctl print gui/501/org.example.gadget") {
          prints++;
          return { rc: 0, out: `\tstate = running\n\tpid = ${prints <= 2 ? 77 : 88}\n\tpath = /home.test/Library/LaunchAgents/org.example.gadget.plist\n`, err: "" };
        }
        if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: `${LSOF_HEAD}gadget ${argv[argv.indexOf("-p") + 1]} u txt REG 1,4 1 2 /brew/Cellar/gadget/1.3.0/bin/gadget\n`, err: "" };
        return undefined;
      },
    };
  };

  test("1: brew upgrade exits nonzero after installing the new keg: the version is recovered before the stale-keg scan, so the keg-mapped owner restarts before the check", async () => {
    const o = owner();
    const r = await rcRun({ ...o, cfg: SVC, script: { ...o.script, upgradeRc: { "example/tap/gadget": 1 } }, installsOnFail: true });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "launchctl kickstart -k gui/501/org.example.gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
  });
  test("1: the post-upgrade version query fails once: recovered before the stale-keg scan, the owner restarts before the check", async () => {
    const o = owner();
    let infos = 0;
    const r = await rcRun({ ...o, cfg: SVC, answer: (l, a) => (l === "brew info --json=v2 example/tap/gadget" && ++infos === 2 ? { rc: 1, out: "", err: "" } : o.answer(l, a)) });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "launchctl kickstart -k gui/501/org.example.gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
  });
  test("1: a version recovered only after the stale-keg scan is not checked against an unscanned keg: the check waits (record kept), after runs", async () => {
    const o = owner();
    let infos = 0;
    // Every version read fails until the release checks section: the scan never saw the previous keg as retired.
    const r = await rcRun({ ...o, cfg: SVC, answer: (l, a) => (l === "brew info --json=v2 example/tap/gadget" && ++infos >= 2 && infos <= 3 ? { rc: 1, out: "", err: "" } : o.answer(l, a)) });
    expect(r.calls.some((c) => c.startsWith("/opt/gate.test/check"))).toBe(false);
    expect(r.flow.at(-1)).toBe("svcctl on");
    expect(r.files.has(PENDING)).toBe(true);
    expect(JSON.parse(r.files.get(PENDING)!).to).toBe("1.3.0");
  });

  test("2: a persisted FAIL is rolled back and held though a stale process on the previous keg is unresolved at the wait limit (never ended as no verdict)", async () => {
    const rec = { formula: "gadget", full: "example/tap/gadget", rack: "/brew/Cellar/gadget", from: "1.2.0", to: "1.3.0", trusted: false, beforeRan: true, upgraded: true, ownerRestarted: true, verdict: "fail", after: "skip", unresolvedWaits: 2, at: "2026-10-25 04:00" };
    const r = await rcRun({
      cfg: { staleOwners: [{ match: "org.example.custom" }] },
      startLinked: "1.3.0",
      script: { formulas: "", verbose: "", lsof: [`${LSOF_HEAD}gadget 78 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`], ps: { "78": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
      answer: (line) => (line === "launchctl print system" || line === "launchctl print gui/501" ? { rc: 1, out: "", err: "" } : undefined),
      files: { [PENDING]: `${JSON.stringify(rec)}\n` },
    });
    expect(r.calls).toContain("brew uninstall example/tap/gadget");
    expect(r.linked()).toBe("1.2.0");
    expect(JSON.parse(r.files.get(HOLD)!)).toMatchObject({ version: "1.3.0" });
    expect(r.notices().some((n) => n.includes("No verdict"))).toBe(false);
  });
  test("2: a persisted FAIL is rolled back though the stale-keg scan did not run", async () => {
    const rec = { formula: "gadget", full: "example/tap/gadget", rack: "/brew/Cellar/gadget", from: "1.2.0", to: "1.3.0", trusted: false, beforeRan: true, upgraded: true, ownerRestarted: true, verdict: "fail", after: "skip", at: "2026-10-25 04:00" };
    const r = await rcRun({
      cfg: { staleOwners: [{ match: "org.example.custom" }] },
      startLinked: "1.3.0",
      script: { formulas: "", verbose: "" },
      answer: (_l, argv) => (argv[0]!.endsWith("lsof") && argv.includes("-d") ? { rc: 1, out: "", err: "" } : undefined),
      files: { [PENDING]: `${JSON.stringify(rec)}\n` },
    });
    expect(r.calls).toContain("brew uninstall example/tap/gadget");
    expect(JSON.parse(r.files.get(HOLD)!)).toMatchObject({ version: "1.3.0" });
  });

  test("3: a cask named like a held gated formula and depending on it is not upgraded (the self-name exemption is for formulae only)", async () => {
    const r = await rcRun({
      script: { formulas: "gadget", casks: "gadget", caskTaps: { gadget: "homebrew/cask" } },
      files: { [HOLD]: JSON.stringify({ formula: "gadget", version: "1.3.0", from: "1.2.0", at: "2026-10-25 04:00" }) },
      answer: (l) => (l === "brew deps --include-build --include-optional --cask gadget" ? { rc: 0, out: "gadget\n", err: "" } : undefined),
    });
    expect(r.calls.some((c) => c.startsWith("brew upgrade --cask"))).toBe(false);
    expect(r.res.log).toContain("  gadget: not upgraded this run — it depends on gadget, which a release check gates; retried next run");
  });
});

describe("release checks: an older retained keg (Codex review of 3ee8ffa)", () => {
  const LABEL = "com.example.gadget-server";
  const PLIST = `/Library/LaunchDaemons/${LABEL}.plist`;
  const OLD = "/brew/Cellar/gadget/1.1.0";
  const line = (pid: string, v: string) => `gadget ${pid} u txt REG 1,4 1 2 /brew/Cellar/gadget/${v}/bin/gadget\n`;
  /**
   * A named owner (pid 77) whose restarts start pids 88, 99, …; `onKeg(n)`: the keg the n-th
   * restart's process maps (its own pid, or with `wrapper` a child the system-wide scan sees).
   */
  const retained = (onKeg: (n: number) => string, wrapper = false) => {
    let prints = 0;
    let kicks = 0;
    const pidOf = (n: number) => String(77 + 11 * n);
    return {
      cfg: { releaseChecks: [{ ...CHECK, owners: [LABEL] }] },
      onFs: (fs: ApplyFs) => {
        const exists = fs.exists;
        fs.exists = async (p: string) => p === PLIST || exists(p);
        const isDir = fs.isDir;
        fs.isDir = async (p: string) => p === OLD || isDir(p);
      },
      answer: (l: string, argv: string[]) => {
        if (l.includes(`kickstart -k system/${LABEL}`)) {
          kicks++;
          return undefined;
        }
        if (l === `launchctl print system/${LABEL}`) {
          prints++;
          return { rc: 0, out: `\tstate = running\n\tpid = ${pidOf(kicks)}\n\tpath = ${PLIST}\n`, err: "" };
        }
        if (argv[0]!.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
        if (argv[0]!.endsWith("lsof") && argv.includes("-p")) {
          const pid = argv[argv.indexOf("-p") + 1]!;
          return { rc: 0, out: LSOF_HEAD + (!wrapper && kicks && pid === pidOf(kicks) ? line(pid, onKeg(kicks)) : ""), err: "" };
        }
        if (argv[0]!.endsWith("lsof") && kicks) return { rc: 0, out: LSOF_HEAD + line(wrapper ? "500" : pidOf(kicks), onKeg(kicks)), err: "" };
        return undefined;
      },
    };
  };

  test("an owner restarted onto an older retained keg (neither the previous nor a deleted one) fails its health: the candidate is not checked", async () => {
    const r = await rcRun(retained(() => "1.1.0"));
    expect(r.calls.some((c) => c.startsWith("/opt/gate.test/check"))).toBe(false);
    expect(r.res.log.some((l) => l.includes(`not healthy after restart (pid 88 still maps a keg other than /brew/Cellar/gadget/1.3.0)`))).toBe(true);
    expect(r.brew).toContain("gadget 1.3.0 not checked, owner restart failed");
  });
  test("a wrapper owner whose child comes up on an older retained keg: the re-scan finds it, the check waits", async () => {
    const r = await rcRun(retained(() => "1.1.0", true));
    expect(r.calls.some((c) => c.startsWith("/opt/gate.test/check"))).toBe(false);
    expect(r.res.log).toContain(`  release check gadget: pid 500 still maps ${OLD} after its owners restarted`);
    expect(r.files.has(PENDING)).toBe(true);
  });
  test("the owner on the candidate keg: the check runs", async () => {
    const r = await rcRun(retained(() => "1.3.0"));
    expect(r.calls).toContain("/opt/gate.test/check GATE_VERSION=1.3.0");
  });
  test("after a rollback, an owner restarted onto an older retained keg: the restored version is not checked, after not run", async () => {
    const r = await rcRun({ ...retained((n) => (n === 1 ? "1.3.0" : "1.1.0")), check: { "1.3.0": [1, 1] } });
    expect(r.calls).toContain("brew uninstall example/tap/gadget");
    expect(r.calls).toContain("/opt/gate.test/check GATE_VERSION=1.3.0");
    expect(r.calls).not.toContain("/opt/gate.test/check GATE_VERSION=1.2.0");
    expect(r.calls).not.toContain("svcctl on");
    expect(r.res.log.some((l) => l.includes("still maps a keg other than /brew/Cellar/gadget/1.2.0"))).toBe(true);
  });
  test("an earlier run's owner restart, its check not run: an owner process on an older retained keg since puts the restart ahead again", async () => {
    const rec = { formula: "gadget", full: "example/tap/gadget", rack: "/brew/Cellar/gadget", from: "1.2.0", to: "1.3.0", trusted: false, beforeRan: false, upgraded: true, upgradeStarted: true, ownerRestarted: true, at: "2026-10-25 04:00" };
    const o = retained(() => "1.3.0");
    const r = await rcRun({
      ...o,
      startLinked: "1.3.0",
      script: { formulas: "", verbose: "", lsof: [LSOF_HEAD + line("77", "1.1.0")] },
      files: { [PENDING]: `${JSON.stringify(rec)}\n` },
    });
    expect(r.res.log).toContain(`  release check gadget: pid 77 maps ${OLD} before the check — its owners are restarted first`);
    expect(r.flow).toEqual([`sudo -n launchctl kickstart -k system/${LABEL}`, "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
  });
});

describe("release checks: owners on any keg of the formula but the expected one (Codex review of c32a13b)", () => {
  const OLD = "/brew/Cellar/gadget/1.1.0";
  const gui = "gui/501 = {\n\tservices = {\n\t\t      77      - \torg.example.gadget\n\t}\n}\n";
  /** A custom staleOwners job (no named owner, no service of the formula's own) already on the older retained 1.1.0. */
  const onOld = () => {
    let prints = 0;
    return {
      cfg: { staleOwners: [{ match: "org.example.gadget", probe: ["/opt/svc.test/idle"] }] },
      onFs: (fs: ApplyFs) => {
        const isDir = fs.isDir;
        fs.isDir = async (p: string) => p === OLD || isDir(p);
      },
      script: { lsof: [`${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 ${OLD}/bin/gadget\n`], ps: { "77": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
      answer: (line: string, argv: string[]) => {
        if (line === "launchctl print gui/501") return { rc: 0, out: gui, err: "" };
        if (line === "launchctl print gui/501/org.example.gadget") {
          prints++;
          return { rc: 0, out: `\tstate = running\n\tpid = ${prints <= 2 ? 77 : 88}\n\tpath = /home.test/Library/LaunchAgents/org.example.gadget.plist\n`, err: "" };
        }
        if (argv[0]!.endsWith("lsof") && argv.includes("-p")) {
          const pid = argv[argv.indexOf("-p") + 1]!;
          return { rc: 0, out: `${LSOF_HEAD}gadget ${pid} u txt REG 1,4 1 2 /brew/Cellar/gadget/${pid === "77" ? "1.1.0" : "1.3.0"}/bin/gadget\n`, err: "" };
        }
        return undefined;
      },
    };
  };
  test("an owner already on an older retained keg before the upgrade is found by the stale-keg scan and restarted before the check", async () => {
    const r = await rcRun(onOld());
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "launchctl kickstart -k gui/501/org.example.gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
    expect(r.res.log).toContain("  release check gadget: no process maps a gadget keg other than /brew/Cellar/gadget/1.3.0 after its owners restarted");
  });
  test("the same owner outliving its restart there: no check, the wait counted, after runs", async () => {
    const r = await rcRun({ ...onOld(), outlives: ["77"] });
    expect(r.flow.some((c) => c.startsWith("/opt/gate.test/check"))).toBe(false);
    expect(r.res.log).toContain(`  release check gadget: pid 77 still maps ${OLD} after its owners restarted`);
    expect(JSON.parse(r.files.get(PENDING)!)).toMatchObject({ unresolvedWaits: 1 });
    expect(r.flow.at(-1)).toBe("svcctl on");
  });
});

describe("OUP-78: a formula whose check owner is not running is held, and an unfinished check keeps its keg", () => {
  const LABEL = "com.example.gadget-server";
  const PLIST = `/Library/LaunchDaemons/${LABEL}.plist`;
  const OWNED = { releaseChecks: [{ ...CHECK, owners: [LABEL] }] };
  /** The owner's launchd job: running for its first `upFor` prints, then not loaded. */
  const daemon = (upFor: number) => {
    let prints = 0;
    return {
      onFs: (fs: ApplyFs) => {
        const exists = fs.exists;
        fs.exists = async (p: string) => p === PLIST || exists(p);
      },
      answer: (line: string, argv: string[]) => {
        if (line === `launchctl print system/${LABEL}`) {
          prints++;
          return prints <= upFor ? { rc: 0, out: `\tstate = running\n\tpid = 77\n\tpath = ${PLIST}\n`, err: "" } : { rc: 113, out: "", err: "not found" };
        }
        if (argv[0]!.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
        return undefined;
      },
    };
  };

  test("a: the owner is not running before the upgrade: held, no before, no upgrade, no cleanup of its keg, a held line in the summary", async () => {
    const r = await rcRun({ cfg: OWNED, ...daemon(0) });
    expect(r.calls.some((c) => c.startsWith("brew upgrade"))).toBe(false);
    expect(r.flow).toEqual([]);
    expect(r.res.log).toContain(`  holding gadget (release check: its owner ${LABEL} is not running — not upgraded, its keg is untouched)`);
    expect(r.res.plan.holds).toEqual({ "formula:gadget": `release check: its owner ${LABEL} is not running` });
    expect(r.brew).toContain(`gadget not upgraded, owner ${LABEL} not running`);
    expect(r.brew).toContain("FAILED: release-check:gadget");
    expect(r.files.has(PENDING)).toBe(false);
  });

  test("b: an owner restart that fails keeps the record and the previous keg, in the run and in the next run", async () => {
    // Running at the pre-upgrade probe, gone at the restart.
    const first = await rcRun({ cfg: OWNED, ...daemon(1) });
    expect(first.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "svcctl on"]);
    expect(first.notices().some((n) => n.includes("not run, the owner restart failed"))).toBe(true);
    expect(first.files.has(PENDING)).toBe(true);
    expect(first.calls).not.toContain("brew cleanup");
    expect(first.calls).toContain("brew cleanup good-a");
    // The next run: the owner is still gone.
    const second = await rcRun({ cfg: OWNED, ...daemon(0), startLinked: "1.3.0", candidate: "1.3.0", script: { formulas: "", verbose: "" }, files: { [PENDING]: first.files.get(PENDING)! } });
    expect(second.files.has(PENDING)).toBe(true);
    expect(second.calls).not.toContain("brew cleanup");
    expect(second.calls.some((c) => c.startsWith("brew cleanup") && c.includes("gadget"))).toBe(false);
    expect(second.calls.some((c) => c.startsWith("brew uninstall"))).toBe(false);
  });
});

describe("a check whose owner is left unloaded on purpose (ownerUnloaded: upgrade) upgrades with no check; anything short of a positive no-such-job holds", () => {
  const A = "com.example.gadget-server";
  const B = "com.example.gadget-worker";
  const daemonPlist = (l: string) => `/Library/LaunchDaemons/${l}.plist`;
  const agentPlist = (l: string) => `/home.test/Library/LaunchAgents/${l}.plist`;
  type State = "unloaded" | "loaded" | "running" | "denied" | "system-running" | "user-idle" | "rc113-other" | "notfound-rc1" | "no-gui-domain" | "no-system-domain";
  const NOJOB = (l: string, d: string) => ({ rc: 113, out: "Bad request.\n", err: `Could not find service "${l}" in domain for ${d}\n` });
  /** A complete lsof: its header and one unrelated process, ended. */
  const CLEAN = `${LSOF_HEAD}launchd 1 root txt REG 1,4 1 2 /sbin/launchd\n`;
  interface Owner {
    state: State;
    /** Where its plist is (default /Library/LaunchDaemons); "none": no plist anywhere. */
    plist?: "daemon" | "agent" | "none";
    /** The Label its plist names (default the owner label). */
    plistLabel?: string;
    /** After this many prints of the label (any domain), it runs. */
    loadsAfter?: number;
    /** The answer to the label's first print only. */
    firstPrint?: { rc: number; out: string; err: string };
    /** What it becomes after loadsAfter prints (default running). */
    becomes?: State;
  }
  /**
   * Owners by label, and launchd's answers. "running" names pid 77 for its first 3 running prints, then 88 (restarted).
   * `lsof`: the full-scan answer (default CLEAN). `timeouts`: command lines that time out.
   */
  /** Every user's processes as `ps -axww -o pid=,ppid=,command=` prints them (default: launchd only). */
  const PS = "    1     0 /sbin/launchd\n";
  type Answer = { rc: number; out: string };
  /** `ps`: one answer for every read, or successive answers (the last repeats). */
  const owners = (o: Record<string, Owner>, x: { lsof?: { rc: number; out: string; err?: string }; ps?: Answer | Answer[]; timeouts?: string[] } = {}) => {
    const psAnswers = x.ps === undefined ? [{ rc: 0, out: PS }] : Array.isArray(x.ps) ? [...x.ps] : [x.ps];
    const prints = new Map<string, number>();
    const running = new Map<string, number>();
    const plistOf = (l: string) => ((o[l]!.plist ?? "daemon") === "none" ? "" : o[l]!.plist === "agent" ? agentPlist(l) : daemonPlist(l));
    const plists = Object.keys(o).map(plistOf).filter(Boolean);
    return {
      onFs: (fs: ApplyFs) => {
        const exists = fs.exists;
        fs.exists = async (p: string) => plists.includes(p) || exists(p);
      },
      script: x.timeouts ? { timeout: x.timeouts } : {},
      answer: (line: string, argv: string[]) => {
        if (x.timeouts?.includes(line)) return undefined;
        const pl = line.match(/^plutil -extract Label raw -o - (\S+)$/);
        if (pl) {
          const l = Object.keys(o).find((k) => plistOf(k) === pl[1]);
          return l ? { rc: 0, out: `${o[l]!.plistLabel ?? l}\n`, err: "" } : { rc: 1, out: "", err: "No such file\n" };
        }
        const m = line.match(/^launchctl print (system|gui\/501|user\/501)\/(\S+)$/);
        if (m && o[m[2]!]) {
          const l = m[2]!;
          const n = (prints.get(l) ?? 0) + 1;
          prints.set(l, n);
          if (n === 1 && o[l]!.firstPrint) return o[l]!.firstPrint!;
          const st = o[l]!.loadsAfter !== undefined && n > o[l]!.loadsAfter! ? (o[l]!.becomes ?? "running") : o[l]!.state;
          const domain = m[1] === "system" ? "system" : m[1] === "user/501" ? "uid: 501" : "user gui: 501";
          if (st === "denied") return { rc: 1, out: "", err: "Operation not permitted\n" };
          if (st === "rc113-other") return { rc: 113, out: "Bad request.\n", err: "" };
          if (st === "notfound-rc1") return { ...NOJOB(l, domain), rc: 1 };
          if (st === "no-system-domain") return m[1] === "system" ? { rc: 112, out: "Bad request.\n", err: "Could not find domain for system\n" } : NOJOB(l, domain);
          if (st === "no-gui-domain") return m[1] === "gui/501" ? { rc: 112, out: "Bad request.\n", err: "Could not find domain for user gui: 501\n" } : NOJOB(l, domain);
          if (st === "unloaded" || ((st === "system-running" || st === "running") && m[1] !== "system") || (st === "user-idle" && m[1] !== "user/501")) return NOJOB(l, domain);
          if (st === "loaded" || st === "user-idle") return { rc: 0, out: `\tstate = not running\n\tpath = ${daemonPlist(l)}\n`, err: "" };
          const k = (running.get(l) ?? 0) + 1;
          running.set(l, k);
          return { rc: 0, out: `\tstate = running\n\tpid = ${k <= 3 ? 77 : 88}\n\tpath = ${daemonPlist(l)}\n`, err: "" };
        }
        if (argv[0]!.endsWith("lsof") && argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
        if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: LSOF_HEAD, err: "" };
        if (argv[0]!.endsWith("lsof") && argv.some((a) => a.endsWith("txt,mem"))) return { err: "", ...(x.lsof ?? { rc: 0, out: CLEAN }) };
        if (line === "ps -axww -o pid=,ppid=,command=") return { err: "", ...(psAnswers.length > 1 ? psAnswers.shift()! : psAnswers[0]!) };
        return undefined;
      },
    };
  };
  const cfgOf = (labels: string[], mode: "upgrade" | "none" = "upgrade") => ({ releaseChecks: [{ ...CHECK, owners: labels, ...(mode === "upgrade" ? { ownerUnloaded: mode } : {}) }] });
  const held = (r: Awaited<ReturnType<typeof rcRun>>) => {
    expect(r.calls.some((c) => c.startsWith("brew upgrade"))).toBe(false);
    expect(r.brew).toContain("FAILED: release-check:gadget");
    expect(r.notices().some((n) => n.includes("release check gadget: held, not upgraded"))).toBe(true);
    expect(r.res.log.some((l) => l.includes("upgraded unchecked"))).toBe(false);
  };

  test("ordered: a candidate that moved after the turn is not installed unchecked either", async () => {
    const o = owners({ [A]: { state: "unloaded" } });
    let turned = false;
    const answer = (line: string, argv: string[]) => {
      if (line === "/r gadget 1.3.0") {
        turned = true;
        return { rc: 0, out: "a 1.3.0\n", err: "" };
      }
      if (turned && line === "brew info --json=v2 example/tap/gadget")
        return { rc: 0, out: JSON.stringify({ formulae: [{ name: "gadget", full_name: "example/tap/gadget", tap: "example/tap", linked_keg: "1.2.0", installed: [{ version: "1.2.0" }], versions: { stable: "1.4.0" }, revision: 0 }] }), err: "" };
      return o.answer(line, argv);
    };
    const r = await rcRun({ cfg: { releaseChecks: [{ ...CHECK, owners: [A], ownerUnloaded: "upgrade" as const, canaryOrder: ["a", testConfig().host], sweepRead: ["/r", "gadget"] }] }, onFs: o.onFs, script: o.script, answer });
    expect(r.calls.some((c) => c.startsWith("brew upgrade"))).toBe(false);
  });
  test("unloaded (plist naming the label, rc 113 'Could not find service' in system, gui and user), nothing on its kegs: upgraded with no before, check or after, said after the upgrade, no FAILED, no warning, no record", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }) });
    expect(r.flow).toEqual(["brew upgrade example/tap/gadget"]);
    for (const d of ["system", "gui/501", "user/501"]) expect(r.calls).toContain(`launchctl print ${d}/${A}`);
    expect(r.calls).toContain(`plutil -extract Label raw -o - ${daemonPlist(A)}`);
    expect(r.res.log).toContain(`  release check gadget: its owner ${A} is not loaded and nothing runs from it (ownerUnloaded: upgrade) — no check this run, asked again right before the upgrade`);
    expect(r.res.log).toContain(`  release check gadget: brew upgrade done with no check — its owner ${A} is not loaded; not restarted`);
    expect(r.res.log).toContain("restart: gadget not restarted — upgraded unchecked, its owner is not loaded");
    expect(r.brew).toContain("release check: gadget upgraded unchecked, owner not loaded");
    expect(r.brew).not.toContain("release-check:gadget");
    expect(r.notices().some((n) => n.includes("⚠️"))).toBe(false);
    expect(r.files.has(PENDING)).toBe(false);
  });
  test("ordered and unloaded: brew installs another version than the turn was decided on, and the result names both", async () => {
    // Fails on: the unloaded-owner upgrade path never reading what brew installed (run-brew.ts upgradeFormula).
    const o = owners({ [A]: { state: "unloaded" } });
    let upgradedNow = false;
    const answer = (line: string, argv: string[]) => {
      if (line === "/r gadget 1.3.0") return { rc: 0, out: "a 1.3.0\n", err: "" };
      if (line === "brew upgrade example/tap/gadget") upgradedNow = true;
      else if (upgradedNow && line === "/usr/bin/readlink /brew/opt/gadget") return { rc: 0, out: "../Cellar/gadget/1.4.0\n", err: "" };
      else if (upgradedNow && line === "brew info --json=v2 example/tap/gadget")
        return { rc: 0, out: JSON.stringify({ formulae: [{ name: "gadget", full_name: "example/tap/gadget", tap: "example/tap", linked_keg: "1.4.0", installed: [{ version: "1.4.0" }], versions: { stable: "1.4.0" }, revision: 0 }] }), err: "" };
      return o.answer(line, argv);
    };
    const onFs: typeof o.onFs = (fs) => {
      o.onFs?.(fs);
      const isDir = fs.isDir;
      fs.isDir = async (p) => p === "/brew/Cellar/gadget/1.4.0" || isDir(p);
    };
    const r = await rcRun({ cfg: { releaseChecks: [{ ...CHECK, owners: [A], ownerUnloaded: "upgrade" as const, canaryOrder: ["a", testConfig().host], sweepRead: ["/r", "gadget"] }] }, onFs, script: o.script, answer });
    expect(upgradedNow).toBe(true);
    expect(r.res.summary.join("\n")).toContain("gadget 1.4.0 is installed with no check, the sweep decided on 1.3.0");
  });
  /** An ordered follower whose owner is unloaded; after the upgrade line, `seen` answers what brew reads (or nothing: the harness answers). */
  const followUpgrade = async (seen: (line: string) => { rc: number; out: string; err: string } | undefined, o2: Partial<Rc> = {}) => {
    const o = owners({ [A]: { state: "unloaded" } });
    let upgradedNow = false;
    const answer = (line: string, argv: string[]) => {
      if (line === "/r gadget 1.3.0") return { rc: 0, out: "a 1.3.0\n", err: "" };
      if (line === "brew upgrade example/tap/gadget") upgradedNow = true;
      const a = upgradedNow ? seen(line) : undefined;
      return a ?? o.answer(line, argv);
    };
    const r = await rcRun({ cfg: { releaseChecks: [{ ...CHECK, owners: [A], ownerUnloaded: "upgrade" as const, canaryOrder: ["a", testConfig().host], sweepRead: ["/r", "gadget"] }] }, onFs: o.onFs, script: o.script, answer, ...o2 });
    return { ...r, said: r.res.summary.join("\n") };
  };
  const failedUpgrade = { rc: 1, out: "", err: "boom" };
  test("ordered and unloaded: a failed upgrade, and one that changes nothing, report no unchecked install", async () => {
    // Fails on: run-brew.ts reporting an unread or unchanged version as installed.
    const unread = await followUpgrade((l) => (l === "brew upgrade example/tap/gadget" || l === "brew info --json=v2 example/tap/gadget" ? failedUpgrade : undefined));
    expect(unread.said).not.toContain("the sweep decided on");
    const same = await followUpgrade((l) => (l === "brew upgrade example/tap/gadget" ? { rc: 0, out: "", err: "" } : undefined));
    expect(same.said).not.toContain("the sweep decided on");
    const stopped = await followUpgrade(() => undefined, { stopAt: "brew upgrade example/tap/gadget" });
    expect(stopped.said).not.toContain("the sweep decided on");
  });
  test("ordered and unloaded: an upgrade that exited 0 whose version cannot be read says so, not that it is installed", async () => {
    const r = await followUpgrade((l) => (l === "brew info --json=v2 example/tap/gadget" ? failedUpgrade : undefined));
    expect(r.said).toContain("gadget: brew upgrade exited 0 with no check and the installed version could not be read, the sweep decided on 1.3.0");
  });
  test("a formula upgraded unchecked keeps its old keg: the run's cleanup leaves it out, since a process may still run from it", async () => {
    // Fails on: `rcUnchecked.has(k)` in the keepKegs loop (run.ts): the unchecked formula was not restarted, yet the cleanup deleted its old keg.
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }) });
    const cleanups = r.calls.filter((c) => c.startsWith("brew cleanup"));
    expect(cleanups.length).toBeGreaterThan(0);
    expect(cleanups.every((c) => !c.split(" ").includes("gadget"))).toBe(true);
    expect(r.res.log.some((l) => l.includes("cleanup skips gadget"))).toBe(true);
  });
  test("right before the upgrade the owner probes are the last calls: nothing runs between the last print and brew upgrade", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }) });
    const up = r.calls.indexOf("brew upgrade example/tap/gadget");
    expect(up).toBeGreaterThan(0);
    // Its plist is a LaunchDaemon's: the system print is the last, after gui and user.
    expect(r.calls.slice(up - 3, up)).toEqual([`launchctl print gui/501/${A}`, `launchctl print user/501/${A}`, `launchctl print system/${A}`]);
    // The recheck: the scan (cellar, lsof, ps), then the probes, then the upgrade.
    const recheck = r.calls.slice(0, up);
    const lastScan = Math.max(recheck.lastIndexOf("ps -axww -o pid=,ppid=,command="), recheck.lastIndexOf("brew --cellar gadget"));
    const firstProbeAfter = recheck.findIndex((c, i) => i > lastScan && c.startsWith("launchctl print"));
    expect(firstProbeAfter).toBeGreaterThan(lastScan);
    expect(recheck.slice(lastScan + 1).every((c) => c.startsWith("launchctl print") || c.startsWith("plutil "))).toBe(true);
  });
  test("the owner starts (in system) while gui is asked: the system print, last, sees it running: the checked path, never unchecked", async () => {
    // A LaunchDaemon: gui, user, then system. It starts after the first print, in system only.
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded", loadsAfter: 1, becomes: "system-running" } }) });
    expect(r.flow[0]).toBe("svcctl off --now");
    expect(r.res.log.some((l) => l.includes("no check this run") || l.includes("upgraded unchecked"))).toBe(false);
  });
  test("two owners: every owner's own-domain print comes after every other probe, the last calls before brew upgrade", async () => {
    const r = await rcRun({ cfg: cfgOf([A, B]), ...owners({ [A]: { state: "unloaded" }, [B]: { state: "unloaded" } }) });
    const up = r.calls.indexOf("brew upgrade example/tap/gadget");
    expect(up).toBeGreaterThan(0);
    expect(r.calls.slice(up - 3, up)).toEqual([`launchctl print user/501/${B}`, `launchctl print system/${A}`, `launchctl print system/${B}`]);
  });
  test("an agent (its plist in ~/Library/LaunchAgents): system first, then gui and user last (user holds it with no gui session)", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "no-gui-domain", plist: "agent" } }) });
    const up = r.calls.indexOf("brew upgrade example/tap/gadget");
    expect(up).toBeGreaterThan(0);
    expect(r.calls.slice(up - 3, up)).toEqual([`launchctl print system/${A}`, `launchctl print gui/501/${A}`, `launchctl print user/501/${A}`]);
  });
  test("a headless host (gui/<uid> answers 'Could not find domain', exit 112): no job there, upgraded unchecked", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "no-gui-domain" } }) });
    expect(r.flow).toEqual(["brew upgrade example/tap/gadget"]);
  });
  test("unloaded but another user's process runs from its keg (ps, which lsof as this user cannot see): held", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { ps: { rc: 0, out: `${PS}  4242     1 /brew/Cellar/gadget/1.2.0/libexec/bin/python3 -m server\n` } }) });
    held(r);
    expect(r.res.log).toContain(`  holding gadget (release check: its owner ${A} is not loaded, but pid 4242 runs from it — not upgraded, its keg is untouched)`);
  });
  test("unloaded but a process runs from its opt link: held", async () => {
    held(await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { ps: { rc: 0, out: `${PS}  4243     1 /brew/opt/gadget/bin/gadget serve\n` } }) }));
  });
  test("unloaded but ps fails: held", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { ps: { rc: 1, out: "" } }) });
    held(r);
    expect(r.res.log).toContain(`  holding gadget (release check: its owner ${A} is not loaded, but the processes running from it could not be read completely — not upgraded, its keg is untouched)`);
  });
  // The same formula as Type A (its tap official here).
  const typeA = (labels: string[]) => ({ ...cfgOf(labels), typeBTaps: [], officialTaps: ["homebrew/core", "example/tap"] });
  test("Type A: unloaded, upgraded unchecked", async () => {
    const r = await rcRun({ cfg: typeA([A]), ...owners({ [A]: { state: "unloaded" } }) });
    expect(r.res.log.some((l) => l.startsWith("--- Type A review"))).toBe(true);
    expect(r.flow).toEqual(["brew upgrade gadget"]);
    expect(r.brew).toContain("release check: gadget upgraded unchecked, owner not loaded");
    const up = r.envs.find((x) => x.line === "brew upgrade gadget");
    expect({ maxBytes: up?.maxBytes, tail: up?.tail }).toEqual({ maxBytes: 1024 * 1024, tail: true });
  });
  test("Type A: the owner loads before the recheck: held, not upgraded, not an upgrade failure", async () => {
    const r = await rcRun({ cfg: typeA([A]), ...owners({ [A]: { state: "unloaded", loadsAfter: 3 } }) });
    expect(r.calls.some((c) => c.startsWith("brew upgrade"))).toBe(false);
    expect(r.brew).toContain("FAILED: release-check:gadget;");
    expect(r.brew).not.toMatch(/FAILED: [^;]*(^| )(example\/tap\/)?gadget( |;)/);
  });
  test("Type A: upgraded to a version other than the reviewed one: flagged, and no 'upgraded unchecked' note", async () => {
    const r = await rcRun({ cfg: typeA([A]), ...owners({ [A]: { state: "unloaded" } }), script: { verbose: "example/tap/gadget (1.2.0) < 1.4.0" } });
    expect(r.calls).toContain("brew upgrade gadget");
    expect(r.res.log.some((l) => l.includes("Type A:") && l.includes("FLAGGED"))).toBe(true);
    expect(r.brew).not.toContain("upgraded unchecked");
  });
  /**
   * A whole run where pid 66 sits on a deleted keg of gadget after the upgrade, run by launchd under the
   * formula's own label (the stale-keg step would restart it). `o`: the run's other options; `fromStart`: there from
   * the start of the run.
   */
  const leftover = async (o: Partial<Rc> = {}, ownerState: Owner = { state: "unloaded" }, fromStart = false) => {
    const SVC = "sh.brew.gadget";
    const AGENT = `/home.test/Library/LaunchAgents/${SVC}.plist`;
    const base = owners({ [A]: ownerState });
    let upgraded = false;
    return rcRun({
      cfg: cfgOf([A]),
      ...o,
      onFs: (fs) => {
        base.onFs(fs);
        const exists = fs.exists;
        fs.exists = async (p: string) => p === AGENT || exists(p);
      },
      script: { ...o.script, ps: { "66": { comm: "gadget", command: "/brew/Cellar/gadget/1.1.9/bin/gadget serve", ppid: "1" } } },
      answer: (line, argv) => {
        // From the upgrade on (or from the start: a run after the one that upgraded).
        if (fromStart || line.startsWith("brew upgrade")) upgraded = true;
        if (upgraded && argv[0]!.endsWith("lsof") && argv.some((a) => a.endsWith("txt,mem"))) return { rc: 0, out: `${CLEAN}gadget 66 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.1.9/bin/gadget\n`, err: "" };
        if (line === `launchctl print gui/501/${SVC}`) return { rc: 0, out: `\tstate = running\n\tpid = 66\n\tpath = ${AGENT}\n`, err: "" };
        if (line === "launchctl print gui/501") return { rc: 0, out: `services = {\n\t66\t-\t${SVC}\n}\n`, err: "" };
        return base.answer(line, argv);
      },
    });
  };
  test("a whole run: a process on a deleted keg of the formula after an unchecked upgrade is reported by the stale-keg check, never restarted", async () => {
    const r = await leftover();
    expect(r.calls).toContain("brew upgrade example/tap/gadget");
    expect(r.calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(r.res.log).toContain("    gadget: upgraded with no release check (its owner is not loaded) — pid 66 is reported, never restarted here");
  });
  test("a whole run: planned unchecked but its upgrade failed: not left alone, the stale-keg step handles it as any package", async () => {
    const r = await leftover({ script: { upgradeRc: { "example/tap/gadget": 1 } } });
    expect(r.res.log.some((l) => l.includes("upgraded with no release check"))).toBe(false);
    expect(r.calls).toContain(`launchctl kickstart -k gui/501/sh.brew.gadget`);
  });
  test("a whole run, Type A: brew upgraded it unchecked, then a version mismatch flagged it: its leftover process is still left alone", async () => {
    const r = await leftover({ cfg: { ...cfgOf([A]), typeBTaps: [], officialTaps: ["homebrew/core", "example/tap"] }, script: { verbose: "example/tap/gadget (1.2.0) < 1.4.0" } });
    expect(r.calls).toContain("brew upgrade gadget");
    expect(r.res.log.some((l) => l.includes("Type A:") && l.includes("FLAGGED"))).toBe(true);
    expect(r.calls.some((c) => c.includes("kickstart"))).toBe(false);
  });
  test("the next run (no unchecked upgrade in it): a leftover process on the unchecked formula's deleted keg is restarted as any stale process (documented: oUpdate keeps no record of it)", async () => {
    const r = await leftover({ script: { formulas: "", verbose: "" } }, { state: "unloaded" }, true);
    expect(r.calls.some((c) => c.startsWith("brew upgrade"))).toBe(false);
    expect(r.calls).toContain(`launchctl kickstart -k gui/501/sh.brew.gadget`);
  });
  test("the first print denied (exit 1), every later print 'no such job', scans clean: held (the first answer must say no job too)", async () => {
    held(await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded", firstPrint: { rc: 1, out: "", err: "Operation not permitted\n" } } }) }));
  });
  test.each([["daemon", "the first print"], ["agent", "a later print"]] as const)("the system domain answering 'Could not find domain' (exit 112), %s plist (%s): held (only a gui or user domain may be absent)", async (plist) => {
    held(await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "no-system-domain", plist } }) }));
  });
  test.each([
    ["a script under a keg's share/", "/usr/bin/python3 /brew/opt/gadget/share/server.py"],
    ["a path after --opt=", "/usr/bin/java --opt=/brew/Cellar/gadget/1.2.0/lib/x.jar"],
    ["a path inside a -cp list", "/usr/bin/java -cp /a.jar:/brew/opt/gadget/lib/b.jar:/c.jar Main"],
    ["a program that only reads a file there (tail -f of a log; held, the safe side)", "tail -f /brew/opt/gadget/share/status.log"],
    ["an attached -r option", "/usr/bin/ruby -r/brew/opt/gadget/libexec/server.rb -e sleep"],
    ["an attached -I option", "/usr/bin/ruby -I/brew/Cellar/gadget/1.2.0/lib -e sleep"],
    ["a file:// url", "/usr/bin/java -Dx=1 file:///brew/opt/gadget/share/app.jar"],
    ["a quoted path", "/bin/sh -c '/brew/opt/gadget/bin/gadget serve'"],
    ["a path after a comma", "/usr/bin/tool --paths=/a,/brew/opt/gadget/lib"],
    ["the opt folder itself, no trailing slash", "/usr/bin/java -Dhome=/brew/opt/gadget -jar x.jar"],
    ["an argument file (@<path>)", "/usr/bin/javac @/brew/opt/gadget/share/args.txt"],
    ["a path after a semicolon", "/bin/sh -c true;/brew/opt/gadget/bin/gadget"],
    ["the opt folder before &&", "/bin/sh -c 'cd /brew/opt/gadget&&./run'"],
    ["the opt folder before a pipe", "/bin/sh -c 'ls /brew/opt/gadget|cat'"],
    ["the opt folder before )", "/bin/sh -c '(cd /brew/opt/gadget)'"],
    ["the opt folder before a backtick", "/bin/sh -c 'echo `ls /brew/opt/gadget`'"],
    ["the opt folder at the end of the line", "/usr/bin/tool --home /brew/opt/gadget"],
  ])("a process naming a path under its keg or opt link (%s): held", async (_n, cmd) => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { ps: { rc: 0, out: `${PS}  4244     1 ${cmd}\n` } }) });
    held(r);
    expect(r.res.log).toContain(`  holding gadget (release check: its owner ${A} is not loaded, but pid 4244 runs from it — not upgraded, its keg is untouched)`);
  });
  test("a path that only shares a prefix (/brew/opt/gadget-extra/): not a holder, upgraded unchecked", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { ps: { rc: 0, out: `${PS}  4248     1 /brew/opt/gadget-extra/bin/x\n` } }) });
    expect(r.flow).toEqual(["brew upgrade example/tap/gadget"]);
  });
  test("a path that only ends like its opt link (/tmp/brew/opt/gadget/): not a holder, upgraded unchecked", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { ps: { rc: 0, out: `${PS}  4250     1 /tmp/brew/opt/gadget/bin/x\n` } }) });
    expect(r.flow).toEqual(["brew upgrade example/tap/gadget"]);
  });
  test("this run's own process and its ps name the formula's paths: not holders, upgraded unchecked", async () => {
    const self = String(process.pid);
    const ps = `${PS}  ${self}     1 bun oupdate host --apply /brew/opt/gadget/bin/gadget\n  4251  ${self} ps -axww -o pid=,ppid=,command= /brew/opt/gadget/\n`;
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { ps: { rc: 0, out: ps } }) });
    expect(r.flow).toEqual(["brew upgrade example/tap/gadget"]);
  });
  test("a child of this run running a keg script (an interpreter: not in lsof's txt maps): held", async () => {
    const self = String(process.pid);
    const ps = `${PS}  ${self}     1 bun oupdate host --apply\n  4252  ${self} /usr/bin/ruby /brew/Cellar/gadget/1.2.0/libexec/worker.rb\n`;
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { ps: { rc: 0, out: ps } }) });
    held(r);
    expect(r.res.log).toContain(`  holding gadget (release check: its owner ${A} is not loaded, but pid 4252 runs from it — not upgraded, its keg is untouched)`);
  });
  test("an interpreter running a script from its keg's libexec: a holder, held", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { ps: { rc: 0, out: `${PS}  4245     1 /usr/bin/python3 -u /brew/opt/gadget/libexec/server.py\n` } }) });
    held(r);
    expect(r.res.log).toContain(`  holding gadget (release check: its owner ${A} is not loaded, but pid 4245 runs from it — not upgraded, its keg is untouched)`);
  });
  test("a process ps cannot show (\"(name)\") on both reads: held", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { ps: { rc: 0, out: `${PS}  4246     1 (server)\n` } }) });
    held(r);
    expect(r.res.log).toContain(`  holding gadget (release check: its owner ${A} is not loaded, but a process command is unreadable (pid 4246) — not upgraded, its keg is untouched)`);
  });
  test("a process ps cannot show on one read only (mid-exec): read again (2 reads per scan), readable and unrelated, upgraded unchecked", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { ps: [{ rc: 0, out: `${PS}  4247     1 (bash)\n` }, { rc: 0, out: `${PS}  4247     1 /bin/bash -c true\n` }] }) });
    expect(r.flow).toEqual(["brew upgrade example/tap/gadget"]);
    // The plan and the recheck: 2 reads, then 1 (the second scan's first read is readable).
    expect(r.calls.filter((c) => c === "ps -axww -o pid=,ppid=,command=")).toHaveLength(3);
  });
  test("mid-exec on the first read, the second shows it running from the keg: held", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { ps: [{ rc: 0, out: `${PS}  4247     1 (gadget)\n` }, { rc: 0, out: `${PS}  4247     1 /brew/Cellar/gadget/1.2.0/bin/gadget serve\n` }] }) });
    held(r);
    expect(r.res.log).toContain(`  holding gadget (release check: its owner ${A} is not loaded, but pid 4247 runs from it — not upgraded, its keg is untouched)`);
  });
  test("lsof finds a holder while a ps row stays unreadable: the hold names the holder, not the unreadable row", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { lsof: { rc: 0, out: `${CLEAN}gadget 66 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n` }, ps: { rc: 0, out: `${PS}  4253     1 (x)\n` } }) });
    held(r);
    expect(r.res.log).toContain(`  holding gadget (release check: its owner ${A} is not loaded, but pid 66 runs from it — not upgraded, its keg is untouched)`);
  });
  test("a holder in the first read that reads \"(name)\" in the second is still a holder (both reads count)", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { ps: [
      { rc: 0, out: `${PS}    41     1 (bash)\n    42     1 /usr/bin/python3 /brew/opt/gadget/libexec/server.py\n` },
      { rc: 0, out: `${PS}    41     1 /bin/bash -c true\n    42     1 (python3)\n` },
    ] }) });
    held(r);
    expect(r.res.log).toContain(`  holding gadget (release check: its owner ${A} is not loaded, but pid 42 runs from it — not upgraded, its keg is untouched)`);
  });
  test.each([["prints nothing", { rc: 0, out: "" }], ["exits 1 though it printed a list", { rc: 1, out: "    1     0 /sbin/launchd\n" }], ["times out", "timeout"]] as const)("unloaded but ps %s: held", async (_n, ps) => {
    held(await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, ps === "timeout" ? { timeouts: ["ps -axww -o pid=,ppid=,command="] } : { ps: { ...ps } }) }));
  });
  test("unloaded, its plist in ~/Library/LaunchAgents: upgraded unchecked", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded", plist: "agent" } }) });
    expect(r.flow).toEqual(["brew upgrade example/tap/gadget"]);
    expect(r.calls).toContain(`plutil -extract Label raw -o - ${agentPlist(A)}`);
  });
  test("unloaded, dry run: says it would upgrade unchecked and runs nothing", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }), dryRun: true });
    expect(r.flow).toEqual([]);
    expect(r.res.log).toContain(`  dry-run: release check gadget: its owner ${A} is not loaded and nothing runs from it (ownerUnloaded: upgrade) — would upgrade with no before, check or after`);
  });
  test("the owner loads between the plan and the upgrade (a review takes minutes): asked again, held as before, not upgraded", async () => {
    // The plan prints 3 times (gui, user, then system); from the next print on it runs (in system).
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded", loadsAfter: 3 } }) });
    expect(r.res.log).toContain(`  release check gadget: its owner ${A} is not loaded and nothing runs from it (ownerUnloaded: upgrade) — no check this run, asked again right before the upgrade`);
    expect(r.calls.some((c) => c.startsWith("brew upgrade"))).toBe(false);
    expect(r.brew).toContain("FAILED: release-check:gadget");
    expect(r.res.log.some((l) => l.includes("upgraded unchecked"))).toBe(false);
    expect(r.brew).toContain("FAILED: release-check:gadget;");
    expect(r.brew).not.toContain("STUCK");
    expect(r.res.log).toContain(`  holding gadget (release check: its owner ${A} runs now, though it was not loaded when this run planned — not upgraded, its keg is untouched)`);
  });
  test("the formula's own service label, unloaded with its plist present and default restart settings: no kickstart, no restart FAILED", async () => {
    const OWN = "homebrew.mxcl.gadget";
    const r = await rcRun({ cfg: cfgOf([OWN]), ...owners({ [OWN]: { state: "unloaded" } }) });
    expect(r.calls).toContain("brew upgrade example/tap/gadget");
    expect(r.calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(r.brew).not.toContain("FAILED");
    expect(r.res.log).toContain("restart: gadget not restarted — upgraded unchecked, its owner is not loaded");
  });
  test("a failed upgrade: no 'upgraded unchecked', FAILED as for any upgrade", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }), script: { upgradeRc: { "example/tap/gadget": 1 } } });
    expect(r.res.log.some((l) => l.includes("upgraded unchecked"))).toBe(false);
    expect(r.brew).not.toContain("upgraded unchecked");
    expect(r.brew).toMatch(/FAILED: .*gadget/);
  });
  test("a review hold after the owner probe: not upgraded, no 'upgraded unchecked'", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }), typeBRc: 1 });
    expect(r.calls.some((c) => c.startsWith("brew upgrade"))).toBe(false);
    expect(r.brew).not.toContain("upgraded unchecked");
  });
  test("same user, working directory inside a keg (a relative script maps nothing from it): the lsof cwd row holds it", async () => {
    const cwd = `${CLEAN}python3 66 u cwd DIR 1,4 736 2 /brew/Cellar/gadget/1.2.0/libexec\n`;
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { lsof: { rc: 0, out: cwd } }) });
    held(r);
    expect(r.res.log).toContain(`  holding gadget (release check: its owner ${A} is not loaded, but pid 66 runs from it — not upgraded, its keg is untouched)`);
    expect(r.calls).toContain("/usr/sbin/lsof -nP -w -d cwd,txt,mem");
    // The holder scan goes straight to exec (rawExec): it asks for the lsof bound too, not the 32 MiB default.
    expect(r.envs.find((e) => e.line === "/usr/sbin/lsof -nP -w -d cwd,txt,mem")?.maxBytes).toBe(LSOF_STREAM_BYTES);
  });
  test("the holder scan over its bound is no scan: held, and the log names the stopped command", async () => {
    const LSOF = "/usr/sbin/lsof -nP -w -d cwd,txt,mem";
    const ow = owners({ [A]: { state: "unloaded" } });
    const cut = { rc: 125, out: "", err: "output over 134217728 bytes: the command was stopped", truncated: true as const };
    const r = await rcRun({ cfg: cfgOf([A]), ...ow, answer: (l, a) => (l === LSOF ? cut : ow.answer(l, a)) });
    held(r);
    expect(r.res.log).toContain(`  ${LSOF}: ${cut.err}`);
  });
  test("a release check's own read that is stopped over its bound is named in the log (the release-check exec)", async () => {
    const cut = { rc: 125, out: "", err: "output over 1000 bytes: the command was stopped", truncated: true as const };
    const r = await rcRun({ answer: (l) => (l === "brew info --json=v2 gadget" || l === "brew info --json=v2 example/tap/gadget" ? cut : undefined) });
    expect(r.res.log).toContain(`  brew info --json=v2 gadget: ${cut.err}`);
  });
  test("same user, working directory at a keg's root (no file under it): the lsof cwd row holds it", async () => {
    const cwd = `${CLEAN}python3 66 u cwd DIR 1,4 736 2 /brew/Cellar/gadget/1.2.0\n`;
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { lsof: { rc: 0, out: cwd } }) });
    held(r);
  });
  test("a working directory elsewhere: not a holder, upgraded unchecked", async () => {
    const cwd = `${CLEAN}python3 66 u cwd DIR 1,4 736 2 /home.test/project\n`;
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { lsof: { rc: 0, out: cwd } }) });
    expect(r.flow).toEqual(["brew upgrade example/tap/gadget"]);
  });
  test("unloaded but a process maps a keg of the formula: held", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { lsof: { rc: 0, out: `${CLEAN}gadget 66 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n` } }) });
    held(r);
    expect(r.res.log).toContain(`  holding gadget (release check: its owner ${A} is not loaded, but pid 66 runs from it — not upgraded, its keg is untouched)`);
  });
  test.each([
    ["lsof fails", { rc: 1, out: "" }],
    ["lsof warns on stderr (a partial scan)", { rc: 0, out: CLEAN, err: "lsof: WARNING: can't stat() nfs file system /mnt/x\n" }],
    ["lsof's last row is cut off", { rc: 0, out: `${CLEAN}gadget 66 u txt REG` }],
    ["lsof prints only its header", { rc: 0, out: LSOF_HEAD }],
  ] as const)("unloaded but %s: held", async (_n, lsof) => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { lsof: { ...lsof } }) });
    held(r);
    expect(r.res.log).toContain(`  holding gadget (release check: its owner ${A} is not loaded, but the processes running from it could not be read completely — not upgraded, its keg is untouched)`);
  });
  test("a print that fails for another reason (permission denied): held", async () => {
    held(await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "denied" } }) }));
  });
  test.each([["rc 113 with no 'Could not find service'", "rc113-other"], ["'Could not find service' with another rc", "notfound-rc1"]] as const)("an odd print answer (%s): held", async (_n, state) => {
    held(await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state } }) }));
  });
  test("a mistyped label (no plist in either place, no job in any domain): held", async () => {
    held(await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded", plist: "none" } }) }));
  });
  test("a plist whose Label is another job's: held", async () => {
    held(await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded", plistLabel: "com.example.other" } }) }));
  });
  test("another domain: plist in ~/Library/LaunchAgents, no job in gui/<uid>, but the job runs in system: held", async () => {
    held(await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "system-running", plist: "agent" } }) }));
  });
  test("loaded idle in user/<uid> (no job in system or gui): held", async () => {
    held(await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "user-idle" } }) }));
  });
  test("a probe that times out (ownerUnloaded: upgrade): held, the run goes on", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { timeouts: [`launchctl print user/501/${A}`] }) });
    held(r);
    expect(r.brew).not.toContain("timeout:");
  });
  test("the first print times out (ownerUnloaded: upgrade): held, no phase stop, the run goes on", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "unloaded" } }, { timeouts: [`launchctl print system/${A}`] }) });
    held(r);
    expect(r.brew).not.toContain("timeout:");
  });
  test("the default (no ownerUnloaded): only the one print runs, as before, so a would-be second probe timing out changes nothing", async () => {
    const r = await rcRun({ cfg: cfgOf([A], "none"), ...owners({ [A]: { state: "unloaded" } }, { timeouts: [`launchctl print gui/501/${A}`, `launchctl print user/501/${A}`] }) });
    held(r);
    expect(r.calls.filter((c) => c.startsWith("launchctl print") && c.endsWith(A))).toEqual([`launchctl print system/${A}`]);
    expect(r.calls.some((c) => c.startsWith("plutil"))).toBe(false);
    expect(r.brew).not.toContain("timeout:");
    expect(r.res.log).toContain(`  holding gadget (release check: its owner ${A} is not running — not upgraded, its keg is untouched)`);
    expect(r.brew).toContain(`gadget not upgraded, owner ${A} not running`);
  });
  test("loaded with no pid: held, as with no ownerUnloaded", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "loaded" } }) });
    held(r);
    expect(r.res.log).toContain(`  holding gadget (release check: its owner ${A} is not running — not upgraded, its keg is untouched)`);
  });
  test("two owners, one unloaded and one loaded with no pid: held, each named as found", async () => {
    const r = await rcRun({ cfg: cfgOf([A, B]), ...owners({ [A]: { state: "unloaded" }, [B]: { state: "loaded" } }) });
    held(r);
    expect(r.res.log).toContain(`  holding gadget (release check: its owner ${A} is not loaded, ${B} is not running — not upgraded, its keg is untouched)`);
  });
  test("two owners, one unloaded and one running: not unchecked; held as for an owner not running", async () => {
    const r = await rcRun({ cfg: cfgOf([A, B]), ...owners({ [A]: { state: "unloaded" }, [B]: { state: "running" } }) });
    held(r);
    expect(r.res.log).toContain(`  holding gadget (release check: its owner ${A} is not loaded (the others run) — not upgraded, its keg is untouched)`);
  });
  test("running: the full checked path (before, upgrade, owner restart, check, after), never the unchecked one", async () => {
    const r = await rcRun({ cfg: cfgOf([A]), ...owners({ [A]: { state: "running" } }) });
    expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", `sudo -n launchctl kickstart -k system/${A}`, "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
    expect(r.res.log.some((l) => l.includes("upgraded unchecked"))).toBe(false);
  });
});

// The case the Tailscale sweep exists for (OUP-325): an upgrade whose verify fails is rolled back, the host's record says failed, and the next host holds.
// The scripted host is the fake brew; the stub tailscale is a shell script; the verifier is the real tailscale-verify.ts run as a subprocess.
describe("a tailscale-shaped check: upgrade, failed verify, rollback, failed record, the next host holds", () => {
  const VERIFY = join(import.meta.dir, "../../src/apply/tailscale-verify.ts");
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "tsroll-"));
    const state = join(dir, "state");
    const mark = join(dir, "pingfail");
    writeFileSync(mark, "");
    const bin = join(dir, "tailscale");
    writeFileSync(bin, `#!/bin/sh\ncase "$1" in\n status) echo "{\\"BackendState\\":\\"Running\\",\\"Version\\":\\"$GATE_VERSION\\",\\"Self\\":{\\"Online\\":true}}";;\n ping) [ -f "${mark}" ] && exit 1; exit 0;;\nesac\n`);
    chmodSync(bin, 0o755);
    const check: ReleaseCheck = { formula: "example/tap/gadget", command: [process.execPath, VERIFY, "--host", "host-b", "--state", state, "--peers", "host-c"], retries: 0, timeoutSec: 60, builtin: true };
    const ran: string[] = [];
    // The real verifier for the candidate's check; a restored version is checked with the ping working again (the marker is gone).
    const answer = (_line: string, argv: string[], opt: Parameters<Exec>[1]) => {
      if (argv[0] !== process.execPath) return undefined;
      const version = opt?.env?.GATE_VERSION ?? "";
      ran.push(version);
      if (version === "1.2.0") rmSync(mark, { force: true });
      return new Promise<{ rc: number; out: string; err: string }>((resolve) => {
        execFile(argv[0]!, argv.slice(1), { env: { ...process.env, GATE_VERSION: version, ...(opt?.env?.GATE_PHASE ? { GATE_PHASE: opt.env.GATE_PHASE } : {}), TAILSCALE_BIN: bin, TAILSCALE_VERIFY_TEST: "1", TAILSCALE_VERIFY_RETRY_MS: "0", TAILSCALE_VERIFY_SETTLE_MS: "0" }, timeout: 60_000 }, (e, out, err) => {
          const code = e ? (typeof (e as NodeJS.ErrnoException).code === "number" ? ((e as NodeJS.ErrnoException).code as unknown as number) : 125) : 0;
          resolve({ rc: code, out: String(out), err: String(err) });
        });
      });
    };
    return { dir, state, check, answer, ran };
  };
  test("verify exit 1: the new keg is uninstalled, the previous relinked, the release held, the record on disk says failed, and the next host holds", async () => {
    const t = setup();
    const r = await rcRun({ cfg: { releaseChecks: [t.check] }, answer: t.answer });
    expect(t.ran).toEqual(["1.3.0", "1.2.0"]);
    expect(r.calls).toContain("brew uninstall example/tap/gadget");
    expect(r.calls).toContain("brew link example/tap/gadget");
    expect(r.linked()).toBe("1.2.0");
    expect(r.files.has(HOLD)).toBe(true);
    expect(JSON.parse(readFileSync(recordPath(t.state, "1.3.0"), "utf8"))).toMatchObject({ host: "host-b", version: "1.3.0", status: "failed" });
    // The restored version's check answers but writes nothing: the failed record of 1.3.0 is the only one, and 1.2.0 (which passed) has none.
    expect(readdirSync(join(t.state, "tailscale-sweep"))).toEqual(["1.3.0.json"]);
    // What a reader prints from the records: the next host, asked for 1.3.0, holds at host-b.
    const printed = readdirSync(join(t.state, "tailscale-sweep")).map((n) => JSON.parse(readFileSync(join(t.state, "tailscale-sweep", n), "utf8")) as { host: string; version: string; status: string }).map((x) => `${x.host} ${x.version}${x.status === "failed" ? " failed" : ""}`).join("\n");
    expect(turnFor("host-c", ["host-b", "host-c"], parseSweepList(printed, "1.3.0"), true)).toEqual({ go: false, why: "the sweep stopped at host-b: its verify failed" });
    rmSync(t.dir, { recursive: true, force: true });
  });
  test("an owner that cannot be restarted onto the candidate is a failed verify: rolled back, held and recorded failed, the verifier never run", async () => {
    const t = setup();
    const gui = "gui/501 = {\n\tservices = {\n\t\t      77      - \torg.example.gadget\n\t}\n}\n";
    const gone = (line: string) => (line === "launchctl print gui/501" ? { rc: 0, out: gui, err: "" } : line === "launchctl print gui/501/org.example.gadget" ? { rc: 113, out: "", err: "not found" } : undefined);
    const r = await rcRun({
      cfg: { releaseChecks: [t.check], staleOwners: [{ match: "org.example.gadget", probe: ["/opt/svc.test/idle"] }] },
      script: { lsof: [`${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`], ps: { "77": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
      answer: (line, argv, opt) => gone(line) ?? t.answer(line, argv, opt),
    });
    expect(t.ran).toEqual([]);
    expect(r.calls).toContain("brew uninstall example/tap/gadget");
    expect(r.calls).toContain("brew link example/tap/gadget");
    expect(r.files.has(HOLD)).toBe(true);
    expect(JSON.parse(r.files.get("/state.test/tailscale-sweep/1.3.0.json")!)).toMatchObject({ version: "1.3.0", status: "failed" });
    expect(existsSync(recordPath(t.state, "1.3.0"))).toBe(false);
    rmSync(t.dir, { recursive: true, force: true });
  });
});

describe("a tailscale-shaped check that cannot decide, or has no sweep lock", () => {
  const check: ReleaseCheck = { formula: "example/tap/gadget", command: ["/opt/gate.test/check"], retries: 0, timeoutSec: 60, builtin: true };
  test("could not run (an exit other than 0 or 1): the pending record and the previous keg stay, nothing is uninstalled, the next run asks again", async () => {
    const r = await rcRun({ cfg: { releaseChecks: [check] }, check: { "1.3.0": [3] } });
    expect(r.files.has(PENDING)).toBe(true);
    expect(r.calls).not.toContain("brew uninstall example/tap/gadget");
    expect(r.calls.filter((c) => c.startsWith("/opt/gate.test/check"))).toEqual(["/opt/gate.test/check GATE_VERSION=1.3.0"]);
    expect(JSON.parse(r.files.get(PENDING)!).verdict).toBeUndefined();
    // Other formulas keep the end: a check that cannot run is no verdict and the record goes.
    const other = await rcRun({ cfg: { releaseChecks: [{ ...check, builtin: undefined }] }, check: { "1.3.0": [3] } });
    expect(other.files.has(PENDING)).toBe(false);
  });
  test("a check that keeps failing to decide is never ended by the wait limit", async () => {
    const first = await rcRun({ cfg: { releaseChecks: [check] }, check: { "1.3.0": [3] } });
    const pending = { ...JSON.parse(first.files.get(PENDING)!), unresolvedWaits: 99 };
    const second = await rcRun({
      cfg: { releaseChecks: [check] }, check: { "1.3.0": [3] }, files: { [PENDING]: JSON.stringify(pending) },
      script: { formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "example/tap" } }, startLinked: "1.3.0",
    });
    expect(second.files.has(PENDING)).toBe(true);
    expect(second.res.log.some((l) => l.includes("not run —") && l.includes("runs"))).toBe(false);
  });
  test("recovery: a pending record that authorized another version than the one installed is a confirmed fail: rolled back and held, the check never run on it", async () => {
    const first = await rcRun({ cfg: { releaseChecks: [check] }, check: { "1.3.0": [3] } });
    const pending = { ...JSON.parse(first.files.get(PENDING)!), gated: "1.2.5" };
    const r = await rcRun({ cfg: { releaseChecks: [check] }, files: { [PENDING]: JSON.stringify(pending) }, startLinked: "1.3.0" });
    expect(r.calls.some((c) => c === "/opt/gate.test/check GATE_VERSION=1.3.0")).toBe(false);
    expect(r.calls).toContain("brew uninstall example/tap/gadget");
    expect(r.files.has(HOLD)).toBe(true);
    // The same record with the authorized version (the exact spelling) installed is checked as usual; `1.3.0_1` would not be.
    const ok = await rcRun({ cfg: { releaseChecks: [check] }, files: { [PENDING]: JSON.stringify({ ...pending, gated: "1.3.0" }) }, startLinked: "1.3.0" });
    expect(ok.calls).toContain("/opt/gate.test/check GATE_VERSION=1.3.0");
  });
  test("a failed sweep record that cannot be written never turns the fail into no verdict: the verdict is saved first and the rollback goes on", async () => {
    const gui = "gui/501 = {\n\tservices = {\n\t\t      77      - \torg.example.gadget\n\t}\n}\n";
    const gone = (line: string) => (line === "launchctl print gui/501" ? { rc: 0, out: gui, err: "" } : line === "launchctl print gui/501/org.example.gadget" ? { rc: 113, out: "", err: "not found" } : undefined);
    const r = await rcRun({
      cfg: { releaseChecks: [check], staleOwners: [{ match: "org.example.gadget", probe: ["/opt/svc.test/idle"] }] },
      script: { lsof: [`${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`], ps: { "77": { comm: "gadget", command: "gadget serve", ppid: "1" } }, failWrite: ["/state.test/tailscale-sweep/1.3.0.json"] },
      answer: gone,
    });
    expect(r.res.log.some((l) => l.includes("the failed sweep record for 1.3.0 could not be written"))).toBe(true);
    expect(r.calls).toContain("brew uninstall example/tap/gadget");
    expect(r.files.has(HOLD)).toBe(true);
  });
  test("recovery: an installed version other than the authorized one is rolled back and held, with no sweep record for a release never tested", async () => {
    const first = await rcRun({ cfg: { releaseChecks: [check] }, check: { "1.3.0": [3] } });
    const r = await rcRun({ cfg: { releaseChecks: [check] }, files: { [PENDING]: JSON.stringify({ ...JSON.parse(first.files.get(PENDING)!), gated: "1.2.5" }) }, startLinked: "1.3.0" });
    expect([...r.files.keys()].filter((k) => k.includes("tailscale-sweep"))).toEqual([]);
  });
  test("a failing gate (the owner restart the gate makes fails on recovery) is a failed verify too: rolled back, held and recorded failed, never waiting for ever", async () => {
    const first = await rcRun({ cfg: { releaseChecks: [check] }, check: { "1.3.0": [3] } });
    const saved = JSON.parse(first.files.get(PENDING)!);
    expect(saved.ownerRestarted).toBe(true);
    const gui = "gui/501 = {\n\tservices = {\n\t\t      77      - \torg.example.gadget\n\t}\n}\n";
    const gone = (line: string) => (line === "launchctl print gui/501" ? { rc: 0, out: gui, err: "" } : line === "launchctl print gui/501/org.example.gadget" ? { rc: 113, out: "", err: "not found" } : undefined);
    const r = await rcRun({
      cfg: { releaseChecks: [check], staleOwners: [{ match: "org.example.gadget", probe: ["/opt/svc.test/idle"] }] },
      script: { lsof: [`${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`, `${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`], ps: { "77": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
      files: { [PENDING]: JSON.stringify(saved) }, startLinked: "1.3.0", answer: gone,
    });
    expect(r.calls.some((c) => c === "/opt/gate.test/check GATE_VERSION=1.3.0")).toBe(false);
    expect(r.calls).toContain("brew uninstall example/tap/gadget");
    expect(r.files.has(HOLD)).toBe(true);
    expect(JSON.parse(r.files.get("/state.test/tailscale-sweep/1.3.0.json")!)).toMatchObject({ version: "1.3.0", status: "failed" });
  });
  test("the authorization compare is exact: a revision of the authorized version (1.3.0_1 for 1.3.0) is another release", async () => {
    const first = await rcRun({ cfg: { releaseChecks: [check] }, check: { "1.3.0": [3] } });
    const r = await rcRun({ cfg: { releaseChecks: [check] }, files: { [PENDING]: JSON.stringify(JSON.parse(first.files.get(PENDING)!)) }, startLinked: "1.3.0_1", script: { dirs: ["/brew/Cellar/gadget/1.3.0_1"] } });
    expect(r.calls.some((c) => c.startsWith("/opt/gate.test/check GATE_VERSION=1.3.0"))).toBe(false);
    expect(r.files.has(HOLD)).toBe(true);
  });
  test("a pending record with no authorized version (written before it was kept) authorizes nothing: the installed version is rolled back and held, never checked or published", async () => {
    const first = await rcRun({ cfg: { releaseChecks: [check] }, check: { "1.3.0": [3] } });
    const { gated: _g, ...legacy } = JSON.parse(first.files.get(PENDING)!);
    const r = await rcRun({ cfg: { releaseChecks: [check] }, files: { [PENDING]: JSON.stringify(legacy) }, startLinked: "1.3.0" });
    expect(r.calls.some((c) => c === "/opt/gate.test/check GATE_VERSION=1.3.0")).toBe(false);
    expect(r.calls).toContain("brew uninstall example/tap/gadget");
    expect(r.files.has(HOLD)).toBe(true);
    expect([...r.files.keys()].filter((k) => k.includes("tailscale-sweep"))).toEqual([]);
  });
  test("a saved verdict whose sweep record is missing (a run that died between the two writes) is published again, once", async () => {
    const first = await rcRun({ cfg: { releaseChecks: [check] }, check: { "1.3.0": [3] } });
    for (const [verdict, status] of [["pass", "verified"], ["fail", "failed"]] as const) {
      const r = await rcRun({ cfg: { releaseChecks: [check] }, files: { [PENDING]: JSON.stringify({ ...JSON.parse(first.files.get(PENDING)!), verdict, after: verdict === "pass" ? "run" : "skip" }) }, startLinked: "1.3.0" });
      expect(JSON.parse(r.files.get("/state.test/tailscale-sweep/1.3.0.json")!)).toMatchObject({ version: "1.3.0", status });
    }
    const present = await rcRun({ cfg: { releaseChecks: [check] }, files: { [PENDING]: JSON.stringify({ ...JSON.parse(first.files.get(PENDING)!), verdict: "pass", after: "run" }), "/state.test/tailscale-sweep/1.3.0.json": '{"host":"hosta","version":"1.3.0","status":"verified","at":"y"}\n' }, startLinked: "1.3.0" });
    expect(JSON.parse(present.files.get("/state.test/tailscale-sweep/1.3.0.json")!).at).toBe("y");
    // A file that is there but says another version or status is not the verdict: written again.
    for (const wrong of ['{"host":"hosta","version":"1.3.0","status":"failed","at":"y"}\n', '{"host":"hosta","version":"1.2.9","status":"verified","at":"y"}\n', "not json"]) {
      const w = await rcRun({ cfg: { releaseChecks: [check] }, files: { [PENDING]: JSON.stringify({ ...JSON.parse(first.files.get(PENDING)!), verdict: "pass", after: "run" }), "/state.test/tailscale-sweep/1.3.0.json": wrong }, startLinked: "1.3.0" });
      expect(JSON.parse(w.files.get("/state.test/tailscale-sweep/1.3.0.json")!)).toMatchObject({ version: "1.3.0", status: "verified" });
    }
  });
  test("a passed verify keeps the previous keg for good: older kegs are replaced by it, the verified and the previous stay, and the run's cleanup never names a risky package", async () => {
    const r = await rcRun({
      cfg: { releaseChecks: [check], riskyKeepPrevious: ["gadget"] },
      onFs: (fs) => {
        const list = fs.listDir;
        fs.listDir = async (d) => (d === "/brew/Cellar/gadget" ? ["1.0.0", "1.1.0", ".DS_Store", "a b", "1.2.0", "1.3.0"] : list(d));
      },
    });
    expect(r.brew).toContain("release check: gadget 1.3.0 PASS");
    const rm = r.calls.filter((c) => c.startsWith("/bin/rm"));
    expect(rm).toEqual(["/bin/rm -rf /brew/Cellar/gadget/1.0.0", "/bin/rm -rf /brew/Cellar/gadget/1.1.0"]);
    expect(r.calls.filter((c) => c.startsWith("brew cleanup")).every((c) => !c.split(" ").includes("gadget"))).toBe(true);
    expect(r.calls.some((c) => c.startsWith("brew cleanup"))).toBe(true);
    // A failed check that rolls back removes nothing: both kegs stay.
    const failed = await rcRun({ cfg: { releaseChecks: [check] }, check: { "1.3.0": [1] }, onFs: (fs) => { const list = fs.listDir; fs.listDir = async (d) => (d === "/brew/Cellar/gadget" ? ["1.0.0", "1.2.0", "1.3.0"] : list(d)); } });
    expect(failed.calls.some((c) => c.startsWith("/bin/rm"))).toBe(false);
  });
  test("a risky package with its own (not the built-in) check is pruned after a pass too, and one that is not risky is not", async () => {
    const list = (fs: { listDir: (d: string) => Promise<string[]> }) => {
      const l = fs.listDir;
      fs.listDir = async (d) => (d === "/brew/Cellar/gadget" ? ["1.0.0", "1.2.0", "1.3.0"] : l(d));
    };
    const own = { ...check, builtin: undefined };
    const risky = await rcRun({ cfg: { releaseChecks: [own], riskyKeepPrevious: ["gadget"] }, onFs: list });
    expect(risky.calls.filter((c) => c.startsWith("/bin/rm"))).toEqual(["/bin/rm -rf /brew/Cellar/gadget/1.0.0"]);
    const plain = await rcRun({ cfg: { releaseChecks: [own], riskyKeepPrevious: [] }, onFs: list });
    expect(plain.calls.some((c) => c.startsWith("/bin/rm"))).toBe(false);
  });
  test("a rollback is refused before anything is uninstalled when a keg newer than the previous one is in the rack (brew link would pick it)", async () => {
    const list = (names: string[]) => (fs: { listDir: (d: string) => Promise<string[]> }) => {
      const l = fs.listDir;
      fs.listDir = async (d) => (d === "/brew/Cellar/gadget" ? names : l(d));
    };
    const refused = await rcRun({ cfg: { releaseChecks: [check] }, check: { "1.3.0": [1] }, onFs: list(["1.2.0", "1.2.5", "1.3.0"]) });
    expect(refused.calls).not.toContain("brew uninstall example/tap/gadget");
    expect(refused.res.log.join("\n")).toContain("1.2.5 in /brew/Cellar/gadget is newer than 1.2.0 (or not told apart from it), so brew link would pick it");
    const fine = await rcRun({ cfg: { releaseChecks: [check] }, check: { "1.3.0": [1] }, onFs: list(["1.1.0", "1.2.0", "1.3.0"]) });
    expect(fine.calls).toContain("brew uninstall example/tap/gadget");
  });
  test("the rollback check fails closed: a rack that cannot be read, or a keg directory that cannot be ordered, refuses before anything is uninstalled", async () => {
    const unreadable = await rcRun({ cfg: { releaseChecks: [check] }, check: { "1.3.0": [1] }, onFs: (fs) => { const l = fs.listDir; fs.listDir = async (d) => { if (d === "/brew/Cellar/gadget") throw new Error("EIO"); return l(d); }; } });
    expect(unreadable.calls).not.toContain("brew uninstall example/tap/gadget");
    expect(unreadable.res.log.join("\n")).toContain("/brew/Cellar/gadget could not be read (EIO); nothing is uninstalled");
    const odd = await rcRun({ cfg: { releaseChecks: [check] }, check: { "1.3.0": [1] }, script: { dirs: ["/brew/Cellar/gadget/9.9-rc1"] }, onFs: (fs) => { const l = fs.listDir; fs.listDir = async (d) => (d === "/brew/Cellar/gadget" ? ["1.2.0", "1.3.0", "9.9-rc1"] : l(d)); } });
    expect(odd.calls).not.toContain("brew uninstall example/tap/gadget");
    expect(odd.res.log.join("\n")).toContain("9.9-rc1 in /brew/Cellar/gadget cannot be ordered against 1.2.0");
  });
  test("a rack entry that cannot be statted refuses the rollback before anything is uninstalled (nothing is guessed about what brew link would pick)", async () => {
    const r = await rcRun({ cfg: { releaseChecks: [check] }, check: { "1.3.0": [1] }, script: { failStat: ["/brew/Cellar/gadget/odd"] }, onFs: (fs) => { const l = fs.listDir; fs.listDir = async (d) => (d === "/brew/Cellar/gadget" ? ["1.2.0", "1.3.0", "odd"] : l(d)); } });
    expect(r.calls).not.toContain("brew uninstall example/tap/gadget");
    expect(r.res.log.join("\n")).toContain("odd in /brew/Cellar/gadget could not be statted; nothing is uninstalled");
  });
  test("the candidate itself listed but not statted refuses the rollback (it is not taken for uninstalled); a keg that ties the previous one in another spelling counts as newer", async () => {
    const list = (names: string[]) => (fs: { listDir: (d: string) => Promise<string[]> }) => {
      const l = fs.listDir;
      fs.listDir = async (d) => (d === "/brew/Cellar/gadget" ? names : l(d));
    };
    const toStat = await rcRun({ cfg: { releaseChecks: [check] }, check: { "1.3.0": [1] }, script: { failStat: ["/brew/Cellar/gadget/1.3.0"] }, onFs: list(["1.2.0", "1.3.0"]) });
    expect(toStat.calls).not.toContain("brew uninstall example/tap/gadget");
    expect(toStat.res.log.join("\n")).toContain("1.3.0 in /brew/Cellar/gadget could not be statted — not guessing whether it is installed; nothing is uninstalled");
    const tie = await rcRun({ cfg: { releaseChecks: [check] }, check: { "1.3.0": [1] }, onFs: list(["1.2.0", "1.2_0", "1.3.0"]) });
    expect(tie.calls).not.toContain("brew uninstall example/tap/gadget");
    expect(tie.res.log.join("\n")).toContain("1.2_0 in /brew/Cellar/gadget is newer than 1.2.0 (or not told apart from it)");
  });
  test("a keg view that cannot be read after the relink does not skip the restart and the check of the restored version: it goes on, flagged", async () => {
    let linkedBack = false;
    const r = await rcRun({
      cfg: { releaseChecks: [check] }, check: { "1.3.0": [1] },
      answer: async (line) => {
        if (line === "brew link example/tap/gadget") linkedBack = true;
        // After the relink brew's opt link cannot be read (brew --prefix fails).
        if (linkedBack && line === "brew --prefix") return { rc: 1, out: "", err: "" };
        return undefined;
      },
    });
    expect(r.calls).toContain("brew link example/tap/gadget");
    expect(r.calls).toContain("/opt/gate.test/check GATE_VERSION=1.2.0");
    expect(r.res.log.join("\n")).toContain("the opt link could not be read after the relink");
    expect(r.res.log.join("\n")).not.toContain("ROLLBACK FAILED");
  });
  test("after the relink, a link that is read as missing or dangling is a failed rollback (never a restart onto nothing); a link that could not be read at all goes on, and the restored check can still fail", async () => {
    const missing = async (target: string | undefined) => {
      let linkedBack = false;
      return rcRun({
        cfg: { releaseChecks: [check] }, check: { "1.3.0": [1], "1.2.0": [1] },
        answer: async (line) => {
          if (line === "brew link example/tap/gadget") linkedBack = true;
          if (linkedBack && line === "/usr/bin/readlink /brew/opt/gadget") return target === undefined ? { rc: 1, out: "", err: "" } : { rc: 0, out: `${target}\n`, err: "" };
          return undefined;
        },
      });
    };
    for (const target of [undefined, "../Cellar/gadget/9.9.9"]) {
      const r = await missing(target);
      expect(r.res.log.join("\n")).toContain("ROLLBACK FAILED — brew link example/tap/gadget left the opt link missing or not on a keg, not on 1.2.0");
      expect(r.calls).not.toContain("/opt/gate.test/check GATE_VERSION=1.2.0");
    }
    // Read failures only: the restored version is checked, and its failure is reported as such.
    let linkedBack = false;
    const unread = await rcRun({
      cfg: { releaseChecks: [check] }, check: { "1.3.0": [1], "1.2.0": [1] },
      answer: async (line) => {
        if (line === "brew link example/tap/gadget") linkedBack = true;
        if (linkedBack && line === "brew --prefix") return { rc: 1, out: "", err: "" };
        return undefined;
      },
    });
    expect(unread.calls).toContain("/opt/gate.test/check GATE_VERSION=1.2.0");
    expect(unread.notices().some((n) => n.includes("FAILED and the restored 1.2.0 FAILED too"))).toBe(true);
  });
  test("a rollback recorded by an earlier run is checked against the link again before the owners are restarted onto it", async () => {
    const rec = { formula: "gadget", full: "example/tap/gadget", rack: "/brew/Cellar/gadget", from: "1.2.0", to: "1.3.0", gated: "1.3.0", verdict: "fail", rolledBack: true, after: "skip", trusted: false, beforeRan: false, at: "x", upgraded: true, upgradeStarted: true };
    const r = await rcRun({
      cfg: { releaseChecks: [check] }, files: { [PENDING]: JSON.stringify(rec) }, startLinked: "1.2.0",
      answer: async (line) => (line === "/usr/bin/readlink /brew/opt/gadget" ? { rc: 1, out: "", err: "" } : undefined),
    });
    expect(r.res.log.join("\n")).toContain("ROLLBACK FAILED — the opt link is missing or not on a keg, not on 1.2.0, though the rollback was recorded");
    expect(r.calls).not.toContain("/opt/gate.test/check GATE_VERSION=1.2.0");
  });
  test("a PASS whose older kegs cannot be pruned because the opt link cannot be read is flagged in the result, not silent", async () => {
    let checked = false;
    const r = await rcRun({
      cfg: { releaseChecks: [check], riskyKeepPrevious: ["gadget"] },
      onFs: (fs) => { const l = fs.listDir; fs.listDir = async (d) => (d === "/brew/Cellar/gadget" ? ["1.0.0", "1.2.0", "1.3.0"] : l(d)); },
      answer: async (line) => {
        if (line.startsWith("/opt/gate.test/check")) checked = true;
        if (checked && line === "/usr/bin/readlink /brew/opt/gadget") return { rc: 124, out: "", err: "" };
        return undefined;
      },
    });
    expect(r.calls.some((c) => c.startsWith("/bin/rm"))).toBe(false);
    expect(r.res.summary.join("\n")).toContain("older kegs not pruned (its opt link could not be read");
  });
  test("the tailscale check never adopts a version it could not read: with the installed version unreadable after the upgrade the record stays pending", async () => {
    const r = await rcRun({ cfg: { releaseChecks: [check] }, optUnreadable: "after" });
    expect(r.files.has(PENDING)).toBe(true);
    const other = await rcRun({ cfg: { releaseChecks: [{ ...check, builtin: undefined }] }, optUnreadable: "after" });
    expect(other.files.has(PENDING)).toBe(false);
  });
  /** An owner of gadget that still maps the removed keg: the process gate restarts it before the restored check. */
  const staleOwner = () => {
    let prints = 0;
    return {
      cfg: { releaseChecks: [check], staleOwners: [{ match: "org.example.gadget", probe: ["/opt/svc.test/idle"] }] },
      script: { lsof: [`${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.3.0/bin/gadget\n`], ps: { "77": { comm: "gadget", command: "gadget serve", ppid: "1" } } },
      answer: (line: string, argv: string[]) => {
        if (line === "launchctl print gui/501") return { rc: 0, out: "gui/501 = {\n\tservices = {\n\t\t      77      - \torg.example.gadget\n\t}\n}\n", err: "" };
        if (line === "launchctl print gui/501/org.example.gadget") {
          prints++;
          return { rc: 0, out: `\tstate = running\n\tpid = ${prints <= 2 ? 77 : 88}\n\tpath = /home.test/Library/LaunchAgents/org.example.gadget.plist\n`, err: "" };
        }
        if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: `${LSOF_HEAD}gadget ${argv[argv.indexOf("-p") + 1]} u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`, err: "" };
        return undefined;
      },
    };
  };
  const rolled = { formula: "gadget", full: "example/tap/gadget", rack: "/brew/Cellar/gadget", from: "1.2.0", to: "1.3.0", gated: "1.3.0", verdict: "fail", rolledBack: true, ownerRestarted: true, after: "skip", trusted: false, beforeRan: false, at: "x", upgraded: true, upgradeStarted: true };
  test("a resumed restored check with the restart flag already saved reads the link again first: a link that is gone ends it with no owner restart and no check", async () => {
    const o = staleOwner();
    const r = await rcRun({ cfg: o.cfg, script: o.script, files: { [PENDING]: JSON.stringify({ ...rolled, restoredOwnerRestarted: true }) }, startLinked: "1.2.0", answer: (line, argv) => (line === "/usr/bin/readlink /brew/opt/gadget" ? { rc: 1, out: "", err: "" } : o.answer(line, argv)) });
    expect(r.res.log.join("\n")).toContain("ROLLBACK FAILED — the opt link is missing or not on a keg, not on 1.2.0, though the rollback was recorded");
    expect(r.calls.filter((c) => c.includes("kickstart"))).toEqual([]);
    expect(r.calls).not.toContain("/opt/gate.test/check GATE_VERSION=1.2.0");
  });
  test("the same resume with the link unread says so as the first run does, notifies, and goes on to the restart and the restored check", async () => {
    for (const restarted of [false, true]) {
      const o = staleOwner();
      const r = await rcRun({ cfg: o.cfg, script: o.script, files: { [PENDING]: JSON.stringify({ ...rolled, restoredOwnerRestarted: restarted }) }, startLinked: "1.2.0", answer: (line, argv) => (line === "brew --prefix" ? { rc: 1, out: "", err: "" } : o.answer(line, argv)) });
      expect(r.res.log.join("\n")).toContain("the opt link could not be read after the relink — 1.2.0 is not confirmed linked; its restart and check go on");
      expect(r.notices().some((n) => n.includes("rolled back, the opt link could not be read after the relink"))).toBe(true);
      expect(r.res.log.join("\n")).not.toContain("ROLLBACK FAILED");
      expect(r.calls).toContain("/opt/gate.test/check GATE_VERSION=1.2.0");
      // The owner is restarted onto the restored version (by the restart step, or by the gate when the flag was saved), then the check runs.
      expect(r.calls.some((c) => c.includes("kickstart -k gui/501/org.example.gadget"))).toBe(true);
    }
  });
  test("a realpath that fails for access or I/O after the relink is an unread link: the rollback goes on to the restart and the restored check; a path that is not there is a failed rollback", async () => {
    const run = async (real: (p: string) => Promise<string | undefined>) => {
      let linkedBack = false;
      return rcRun({
        cfg: { releaseChecks: [check] }, check: { "1.3.0": [1], "1.2.0": [0] },
        answer: async (line) => (line === "brew link example/tap/gadget" ? ((linkedBack = true), undefined) : undefined),
        onFs: (fs) => { fs.realPath = async (p) => (linkedBack && p === "/brew/Cellar/gadget/1.2.0" ? real(p) : p); },
      });
    };
    const denied = await run(async () => { throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }); });
    expect(denied.res.log.join("\n")).toContain("the opt link could not be read after the relink");
    expect(denied.res.log.join("\n")).not.toContain("ROLLBACK FAILED");
    expect(denied.calls).toContain("/opt/gate.test/check GATE_VERSION=1.2.0");
    const absent = await run(async () => undefined);
    expect(absent.res.log.join("\n")).toContain("ROLLBACK FAILED — brew link example/tap/gadget left the opt link missing or not on a keg, not on 1.2.0");
    expect(absent.calls).not.toContain("/opt/gate.test/check GATE_VERSION=1.2.0");
  });
  test("a resumed restored check whose brew info cannot be read says so and notifies as the unread branch does, and goes on", async () => {
    const o = staleOwner();
    const r = await rcRun({ cfg: o.cfg, script: o.script, files: { [PENDING]: JSON.stringify({ ...rolled, restoredOwnerRestarted: false }) }, startLinked: "1.2.0", answer: (line, argv) => (line.startsWith("brew info --json=v2") ? { rc: 1, out: "", err: "" } : o.answer(line, argv)) });
    expect(r.res.log.join("\n")).toContain("the opt link could not be read after the relink (brew info failed) — 1.2.0 is not confirmed linked; its restart and check go on");
    expect(r.notices().some((n) => n.includes("(brew info failed)"))).toBe(true);
  });
});

describe("a dry run names the owner restart a live run would make (OUP-695)", () => {
  const LABEL = "sh.brew.gadget";
  const PLIST = `/Library/LaunchDaemons/${LABEL}.plist`;
  const HELPER = "/usr/local/sbin/helper.test";
  const OWNED = { releaseChecks: [{ ...CHECK, owners: [LABEL] }] };
  const HEADER = "  dry-run: release check gadget: owner restart: as known before the upgrade, the release check would restart the owners below, each only if it has to; a live run may find more with its stale-keg scan, and its other steps may restart services too, one of these included";
  const NONE = "  dry-run: release check gadget: owner restart: none known before the upgrade; a live run may find some with its stale-keg scan, and its other steps may restart services too";
  const json = (a: string[]) => JSON.stringify(a);
  /** The named owner is running (so the check is not held) and its plist exists; `files` says which other files exist. */
  const dry = async (o: { cfg?: Parameters<typeof testConfig>[0]; files?: Record<string, string>; plist?: boolean; owned?: boolean; answer?: Rc["answer"]; script?: HostScript } = {}) => {
    const r = await rcRun({
      dryRun: true,
      cfg: { ...(o.owned === false ? { releaseChecks: [CHECK] } : OWNED), ...o.cfg },
      files: { ...(o.plist === false ? {} : { [PLIST]: "" }), ...o.files },
      ...(o.script ? { script: o.script } : {}),
      answer: (line, argv, opt) => {
        const own = o.answer?.(line, argv, opt);
        if (own) return own;
        if (line === `launchctl print system/${LABEL}`) return { rc: 0, out: `\tstate = running\n\tpid = 77\n\tpath = ${PLIST}\n`, err: "" };
        if (argv[0]!.endsWith("lsof") && argv.includes("-p")) return { rc: 0, out: `${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`, err: "" };
        return undefined;
      },
    });
    return { ...r, owner: r.res.log.filter((l) => l.startsWith("  dry-run: release check gadget: owner restart")) };
  };
  const nothingRun = (r: Awaited<ReturnType<typeof dry>>) => {
    // A dry run only reads: no restart, no sudo, no launchctl call that changes anything, nothing started.
    expect(r.flow).toEqual([]);
    expect(r.calls.filter((c) => /^sudo\b|launchctl (kickstart|bootout|bootstrap)|helper\.test/.test(c))).toEqual([]);
  };
  test("a restartHelper that covers the package: the owner, its target, the helper's argv, and not detached", async () => {
    // Fails on: the dry-run line (run-brew.ts) saying only "the owner restart".
    const r = await dry({ cfg: { restartHelper: { path: HELPER, packages: ["gadget"] } }, files: { [HELPER]: "" } });
    expect(r.owner).toEqual([HEADER, `  dry-run: release check gadget: owner restart ${LABEL} (system/${LABEL}): via the restart helper: ${json(["/usr/bin/sudo", "-n", HELPER, "gadget"])}; not detached`]);
    nothingRun(r);
  });
  test("a helper listed as detached for the package says so", async () => {
    const r = await dry({ cfg: { restartHelper: { path: HELPER, packages: ["gadget"], detached: ["gadget"] } }, files: { [HELPER]: "" } });
    expect(r.owner).toEqual([HEADER, `  dry-run: release check gadget: owner restart ${LABEL} (system/${LABEL}): via the restart helper: ${json(["/usr/bin/sudo", "-n", HELPER, "gadget"])}; detached (started in the background, its output in /state.test/restart.log)`]);
    nothingRun(r);
  });
  test("a restart helper whose file is missing: the line says the kickstart fallback runs, with its argv", async () => {
    const r = await dry({ cfg: { restartHelper: { path: HELPER, packages: ["gadget"] } } });
    expect(r.owner).toEqual([HEADER, `  dry-run: release check gadget: owner restart ${LABEL} (system/${LABEL}): the restart helper ${HELPER} is not there, so the fallback runs: ${json(["sudo", "-n", "launchctl", "kickstart", "-k", `system/${LABEL}`])}; not detached`]);
    nothingRun(r);
  });
  test("an entry with its own restart: that argv, whatever the helper covers; its parts can be told apart and control characters are escaped", async () => {
    const r = await dry({ cfg: { staleOwners: [{ match: LABEL, restart: ["/opt/svc.test/restart", "a b", "x\u001by", "c\u009bd", "e;f"] }], restartHelper: { path: HELPER, packages: ["gadget"] } }, files: { [HELPER]: "" } });
    expect(r.owner).toEqual([HEADER, `  dry-run: release check gadget: owner restart ${LABEL} (system/${LABEL}): its staleOwners entry's own restart: ["/opt/svc.test/restart","a b","x\\u001by","c\\u009bd","e\\u003bf"]; not detached`]);
    nothingRun(r);
  });
  test("no helper and no entry: the plain kickstart, as the live run's default", async () => {
    const r = await dry();
    expect(r.owner).toEqual([HEADER, `  dry-run: release check gadget: owner restart ${LABEL} (system/${LABEL}): ${json(["sudo", "-n", "launchctl", "kickstart", "-k", `system/${LABEL}`])}; not detached`]);
    nothingRun(r);
  });
  test("a LaunchAgent owner: the user domain, no sudo", async () => {
    const AGENT = "/home.test/Library/LaunchAgents/sh.brew.gadget.plist";
    const r = await dry({ plist: false, files: { [AGENT]: "" }, answer: (line) => (line === `launchctl print gui/501/${LABEL}` ? { rc: 0, out: `\tstate = running\n\tpid = 77\n\tpath = ${AGENT}\n`, err: "" } : undefined) });
    expect(r.owner).toEqual([HEADER, `  dry-run: release check gadget: owner restart ${LABEL} (gui/501/${LABEL}): ${json(["launchctl", "kickstart", "-k", `gui/501/${LABEL}`])}; not detached`]);
    nothingRun(r);
  });
  test("no owner of the check and none matched, with or without the formula's own service plist: only 'none known', and nothing about the restart step", async () => {
    // Fails on: describeOwnerRestarts retelling the restart step's rules, or claiming the check restarts no owner (a live run's stale-keg scan can add one).
    const withPlist = await dry({ owned: false });
    const without = await dry({ owned: false, plist: false });
    const detachedMissing = await dry({ owned: false, cfg: { restartHelper: { path: HELPER, packages: ["gadget"], detached: ["gadget"] } } });
    const command = await dry({ owned: false, cfg: { labelRestart: { [LABEL]: ["/opt/handoff.test/restart"] } } });
    const agent = await dry({ owned: false, plist: false, files: { "/home.test/Library/LaunchAgents/sh.brew.gadget.plist": "" } });
    for (const r of [withPlist, without, detachedMissing, command, agent]) {
      expect(r.owner).toEqual([NONE]);
      nothingRun(r);
    }
  });
  test("an own service matched by a staleOwners entry is listed like any known owner, with no condition text", async () => {
    const matched = await dry({ owned: false, cfg: { staleOwners: [{ match: LABEL, probe: ["/opt/svc.test/idle"] }] } });
    expect(matched.owner).toEqual([HEADER, `  dry-run: release check gadget: owner restart ${LABEL} (system/${LABEL}): ${json(["sudo", "-n", "launchctl", "kickstart", "-k", `system/${LABEL}`])}; not detached`]);
  });
  test("a brew --cellar that times out is a 'not named' line, never an error: the formulas after it are still named and the run is ok", async () => {
    // Fails on: the cellar read (run-brew.ts) going through the throwing x(): a timeout ended the brew section before any later formula was named.
    const r = await dry({
      script: { formulas: "gadget good-a", verbose: "example/tap/gadget (1.2.0) < 1.3.0\ngood-a (1.0) < 1.1", formulaTaps: { gadget: "example/tap", "good-a": "homebrew/core" } },
      answer: (line) => (line === "brew --cellar gadget" ? Promise.resolve({ rc: 143, out: "", err: "", timedOut: true }) : undefined),
    });
    expect(r.owner).toEqual(["  dry-run: release check gadget: owner restart: not named (the cellar or the version in use could not be read)"]);
    expect(r.res.log).toContain("dry-run: would upgrade good-a 1.0 -> 1.1");
    expect(r.res.rc).toBe(0);
    nothingRun(r);
  });
  test("the line the readers saw before is unchanged", async () => {
    const r = await dry();
    expect(r.res.log.some((l) => l.startsWith("  dry-run: release check gadget: would run ") && l.includes("the owner restart, the check [/opt/gate.test/check]"))).toBe(true);
  });
  // Not reachable from a dry run, so not tested here: describeOwnerRestarts' "not tried: no staleOwners entry matches it" (releaseOwnerOps uses keepUnmatched, and every job a dry run
  // lists is a named or own-service owner, which derive keeps) and "cannot run: no restart argv" (only a command job, which the stale-keg scan makes after the upgrade). Both
  // come from ownerOps' restartPlan and derive, which waiter.test.ts covers directly.
});

describe("before says not now (exit 75), couldNotRun, and the hooks' environment (OUP-747)", () => {
  test("75 from before: nothing changed, no brew upgrade, no after, no record, no notice, no stop task; one log line and one note; the next run upgrades", async () => {
    // Fails on: the NOT_NOW_RC branch of runHookEnd / the `typeof hook === "object"` branch in upgradeFormula (75 was a failure: after ran, FAILED, a notice).
    const r = await rcRun({ answer: (l) => (l === "svcctl off --now" ? { rc: 75, out: "", err: "" } : undefined) });
    expect(r.flow).toEqual(["svcctl off --now"]);
    expect(r.files.has(PENDING)).toBe(false);
    // No notice of its own (the run's closing summary is not one).
    expect(r.notices().filter((n) => /FAILED|release check|before/.test(n.replace(/^send-notice .*\n?brew:.*$/m, "")) && n.includes("⚠️"))).toEqual([]);
    expect(r.res.log.filter((l) => l.includes("— not now"))).toEqual(["  release check gadget: before svcctl off --now — not now (rc 75): nothing changed; gadget is not upgraded this run, the next run asks again"]);
    expect(r.brew).toContain("gadget waits: before says not now");
    expect(r.brew).not.toContain("FAILED");
    expect(r.res.rc).toBe(0);
    const lines: string[] = [];
    await runStopTasks((l) => lines.push(l));
    expect(r.calls.filter((c) => c.startsWith("svcctl"))).toEqual(["svcctl off --now"]);
    expect(lines).toEqual([]);
    resetStopping();
    const next = await rcRun();
    expect(next.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
  });
  test("75 with a line printed: the log line and the note end with its last non-empty line; stdout wins over stderr, control characters and \"; \" are cleaned, no other exit code gets one", async () => {
    // Fails on: saidNote(r) in runHookEnd and the note's `hook.notNow` in upgradeFormula (the reason was not said).
    const said = async (out: string, err = "") => rcRun({ answer: (l) => (l === "svcctl off --now" ? { rc: 75, out, err } : undefined) });
    const one = await said("checking\n\nanother host has the turn\n\n");
    expect(one.brew).toContain("gadget waits: before says not now: another host has the turn");
    expect(one.res.log.filter((l) => l.includes("— not now"))).toHaveLength(1);
    expect(one.res.log.find((l) => l.includes("— not now"))!.endsWith("the next run asks again: another host has the turn")).toBe(true);
    const err = await said("stdout line\n", "1.9.2 failed on another host\n");
    expect(err.brew).toContain("before says not now: stdout line");
    const dirty = await said("a\u001b[31m red\u0007; b (c)\n");
    const note = dirty.brew.match(/gadget waits: before says not now: ([^,]*)/)?.[1] ?? "";
    expect(note).not.toMatch(/[\u0000-\u001f;()]/);
    expect(note).toContain("red");
    expect(dirty.res.log.find((l) => l.includes("— not now"))).not.toMatch(/[\u0000-\u001f]/);
  });
  test("75 with nothing printed: the text as without a reason", async () => {
    const r = await rcRun({ answer: (l) => (l === "svcctl off --now" ? { rc: 75, out: "\n  \n", err: "" } : undefined) });
    expect(r.brew).toContain("gadget waits: before says not now");
    expect(r.brew).not.toContain("before says not now:");
    expect(r.res.log.find((l) => l.includes("— not now"))!.endsWith("the next run asks again")).toBe(true);
  });
  test("75 on the first of two formulas: the second goes on", async () => {
    // Fails on: a return code other than "held" for not now (counted the formula failed, so rc 1). The ungated formula is upgraded in its own earlier step: only a second gated formula would follow the first in order, and the rig has one.
    const r = await rcRun({
      script: { formulas: "gadget zeta-b", verbose: "example/tap/gadget (1.2.0) < 1.3.0\nzeta-b (1.0) < 1.1", formulaTaps: { gadget: "example/tap", "zeta-b": "homebrew/core" } },
      answer: (l) => (l === "svcctl off --now" ? { rc: 75, out: "", err: "" } : undefined),
    });
    expect(r.calls).not.toContain("brew upgrade example/tap/gadget");
    expect(r.calls).toContain("brew upgrade zeta-b");
    expect(r.calls).toContain("svcctl off --now");
    expect(r.res.rc).toBe(0);
    expect(r.brew).toContain("gadget waits: before says not now");
  });
  test.each([74, 76, 1, 124])("exit %i of before is a failure as today: not upgraded, after owed and run, FAILED, notified", async (rc) => {
    // Fails on: a not-now test that matches more than 75 (the equality in runHookEnd).
    const r = await rcRun({ answer: (l) => (l === "svcctl off --now" ? { rc, out: "", err: "" } : undefined) });
    expect(r.flow).toEqual(["svcctl off --now", "svcctl on"]);
    expect(r.brew).toContain("FAILED: gadget");
    expect(r.notices().some((n) => n.includes(`before FAILED (rc ${rc})`))).toBe(true);
  });
  test("a before that times out is a failure, not a not now", async () => {
    const r = await rcRun({ answer: (l) => (l === "svcctl off --now" ? { rc: 75, out: "", err: "", timedOut: true } : undefined) });
    expect(r.flow).toEqual(["svcctl off --now", "svcctl on"]);
    expect(r.notices().some((n) => n.includes("before FAILED (timeout)"))).toBe(true);
  });
  test("exit 75 of the check or of after has no new meaning", async () => {
    // Fails on: the `which === "before"` term of the not-now test (after 75 was read as not now, hiding a failed after).
    const a = await rcRun({ answer: (l) => (l === "svcctl on" ? { rc: 75, out: "", err: "" } : undefined) });
    expect(a.brew).toContain("FAILED: release-check-after:gadget");
    expect(a.res.log.some((l) => l.includes("— not now"))).toBe(false);
  });
  test("exit 75 of the check is 'not judged' (OUP-744): it was no could-not-run, and no attempt is retried", async () => {
    const c = await rcRun({ check: { "1.3.0": [75] } });
    expect(c.brew).not.toContain("could not run");
    expect(c.flow.filter((x) => x === "/opt/gate.test/check GATE_VERSION=1.3.0")).toHaveLength(1);
  });
  test("a signal during before: the record and the stop task stay, after is owed and runs from the stop path", async () => {
    // Fails on: removing the record or the stop task for a before that was killed (only an exit of 75 does that).
    const r = await rcRun({ stopAt: "svcctl off --now" });
    expect(r.calls).not.toContain("brew upgrade example/tap/gadget");
    expect(r.files.has(PENDING)).toBe(true);
    await runStopTasks(() => {});
    expect(r.calls.filter((c) => c.startsWith("svcctl"))).toEqual(["svcctl off --now", "svcctl on"]);
    resetStopping();
  });

  const UNJ = "/state.test/release-checks/unjudged/gadget.json";
  const FAIL = { ...CHECK, couldNotRun: "fail" as const };
  const UNJUDGED_FLOW = ["svcctl off --now", "brew upgrade example/tap/gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "brew uninstall example/tap/gadget", "brew link example/tap/gadget", "/opt/gate.test/check GATE_VERSION=1.2.0", "svcctl on"];
  test.each([["the default", CHECK], ["couldNotRun fail", FAIL], ["couldNotRun keep", { ...CHECK, couldNotRun: "keep" as const }]] as [string, ReleaseCheck][])("exit 75 of the check (%s): the old version goes back and is proven, after gets unjudged, no hold, no failure, one note, a count of one", async (_n, rc) => {
    const r = await rcRun({ cfg: { releaseChecks: [rc] }, check: { "1.3.0": [75] } });
    expect(r.flow.join("\n")).toBe(UNJUDGED_FLOW.join("\n"));
    expect(r.files.has(HOLD)).toBe(false);
    expect(r.res.rc).toBe(0);
    expect(r.brew).not.toContain("FAILED");
    expect(r.brew).toContain("gadget: 1.3.0 not judged, tried again later");
    expect(hookEnv(r, "svcctl on")).toMatchObject({ GATE_RESULT: "unjudged", GATE_CURRENT: "1.2.0", GATE_VERSION: "1.3.0" });
    expect(JSON.parse(r.files.get(UNJ)!)).toMatchObject({ version: "1.3.0", tries: 1 });
  });
  test("exit 75 while the old version is proven is no proof: held, after not run, the loud notice", async () => {
    const r = await rcRun({ check: { "1.3.0": [75], "1.2.0": [75] } });
    expect(r.flow.includes("svcctl on")).toBe(false);
    expect(r.files.has(HOLD)).toBe(true);
    expect(r.notices().some((n) => n.includes("🚨") && n.includes("FAILED"))).toBe(true);
  });
  test("the third try without a verdict holds the version with a notice that says it was never judged; a newer version starts at zero", async () => {
    const old = { version: "1.3.0", tries: 2, last: 0 };
    const r = await rcRun({ check: { "1.3.0": [75] }, files: { [UNJ]: JSON.stringify(old) } });
    expect(JSON.parse(r.files.get(HOLD)!)).toMatchObject({ version: "1.3.0" });
    expect(r.notices().some((n) => n.includes("never judged") && !n.includes("FAILED"))).toBe(true);
    const next = await rcRun({ candidate: "1.4.0", files: { [UNJ]: JSON.stringify({ version: "1.3.0", tries: 2, last: Date.now() }) } });
    expect(next.calls).toContain("brew upgrade example/tap/gadget");
  });
  test("exit 75 and an old version that cannot be linked back: held, after not run", async () => {
    const r = await rcRun({ check: { "1.3.0": [75] }, answer: (l) => (l === "brew link example/tap/gadget" ? { rc: 1, out: "", err: "no link" } : undefined) });
    expect(r.flow.includes("svcctl on")).toBe(false);
    expect(r.files.has(HOLD)).toBe(true);
    expect(JSON.parse(r.files.get(UNJ) ?? "{}")).toEqual({});
  });
  test("the last line of a version not judged is cleaned: no semicolon, no comma, no bracket, no escape code", async () => {
    const say = (l: string, _a: string[], o: { env?: Record<string, string> } | undefined) => (l === "/opt/gate.test/check" && o?.env?.GATE_VERSION === "1.3.0" ? { rc: 75, out: "waiting; for, data (soon)\n", err: "" } : undefined);
    const once = await rcRun({ check: { "1.3.0": [75] }, answer: say as never });
    expect(once.brew).toContain("gadget: 1.3.0 not judged, tried again later: waiting / for / data soon");
    const third = await rcRun({ check: { "1.3.0": [75] }, files: { [UNJ]: JSON.stringify({ version: "1.3.0", tries: 2, last: 0 }) } });
    expect(third.brew).toContain("gadget 1.3.0 never judged (3 tries), held, 1.2.0 PASS");
  });
  test("the last line of a version not judged keeps no secret", async () => {
    const say = (l: string, _a: string[], o: { env?: Record<string, string> } | undefined) => (l === "/opt/gate.test/check" && o?.env?.GATE_VERSION === "1.3.0" ? { rc: 75, out: "token ghp_ABCDEFGHIJKLMNOPQRSTUV not ready yet", err: "" } : undefined);
    const r = await rcRun({ check: { "1.3.0": [75] }, answer: say as never });
    expect(r.brew).toContain("gadget: 1.3.0 not judged, tried again later");
    expect(r.brew).not.toContain("ghp_");
  });
  test("a version held after three tries without a verdict says it was never judged, not that it failed", async () => {
    const third = await rcRun({ check: { "1.3.0": [75] }, files: { [UNJ]: JSON.stringify({ version: "1.3.0", tries: 2, last: 0 }) } });
    expect(JSON.parse(third.files.get(HOLD)!)).toMatchObject({ version: "1.3.0", kind: "unjudged" });
    const next = await rcRun({ files: { [HOLD]: third.files.get(HOLD)! } });
    expect(next.res.log.some((l) => l.includes("holding") && l.includes("never judged"))).toBe(true);
    expect(next.res.log.some((l) => l.includes("holding") && l.includes("failed"))).toBe(false);
    expect(next.brew).toContain("(never judged 1.3.0)");
  });
  test("a version that was not judged is asked again only after 20 hours", async () => {
    const recent = await rcRun({ files: { [UNJ]: JSON.stringify({ version: "1.3.0", tries: 1, last: Date.now() - 19 * 3600_000 }) } });
    expect(recent.calls).not.toContain("brew upgrade example/tap/gadget");
    expect(recent.brew).toContain("gadget: 1.3.0 not judged, tried again later");
    const later = await rcRun({ files: { [UNJ]: JSON.stringify({ version: "1.3.0", tries: 1, last: Date.now() - 21 * 3600_000 }) } });
    expect(later.calls).toContain("brew upgrade example/tap/gadget");
  });
  const FAILED_FLOW = ["svcctl off --now", "brew upgrade example/tap/gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "brew uninstall example/tap/gadget", "brew link example/tap/gadget", "/opt/gate.test/check GATE_VERSION=1.2.0", "svcctl on"];
  test("couldNotRun fail, exit 2: one attempt (no retry), rollback, hold, the restored version passes, after runs with result fail; the log and the notice say what happened", async () => {
    // Fails on: the asFail branch of runCheck (a kept version, no rollback).
    const r = await rcRun({ cfg: { releaseChecks: [FAIL] }, check: { "1.3.0": [2] } });
    expect(r.flow).toEqual(FAILED_FLOW);
    expect(r.res.log).toContain("  release check gadget 1.3.0: attempt 1/2 could not run (rc 2), counted as a fail");
    expect(JSON.parse(r.files.get(HOLD)!)).toMatchObject({ version: "1.3.0", from: "1.2.0" });
    expect(r.brew).toContain("FAILED: release-check:gadget");
    expect(r.notices().some((n) => n.includes("release check FAILED: gadget 1.3.0") && n.includes("could not run (rc 2), counted as a fail"))).toBe(true);
    expect(hookEnv(r, "svcctl on")).toMatchObject({ GATE_RESULT: "fail", GATE_CURRENT: "1.2.0", GATE_VERSION: "1.3.0" });
  });
  test("couldNotRun fail, a timeout and a killed child (rc 137) are confirmed fails too", async () => {
    // Fails on: the `r.timedOut ||` term (a timeout stayed a kept version) and the `rc !== 0 && rc !== 1` term.
    const timeout = await rcRun({ cfg: { releaseChecks: [FAIL] }, answer: (l, _a, o) => (l === "/opt/gate.test/check" && o?.env?.GATE_VERSION === "1.3.0" ? { rc: 0, out: "", err: "", timedOut: true } : undefined) });
    expect(timeout.flow.includes("brew uninstall example/tap/gadget")).toBe(true);
    expect(timeout.res.log).toContain("  release check gadget 1.3.0: attempt 1/2 timeout after 900 s, counted as a fail");
    expect(timeout.notices().some((n) => n.includes("could not run (timeout), counted as a fail"))).toBe(true);
    expect(hookEnv(timeout, "svcctl on")?.GATE_RESULT).toBe("fail");
    const killed = await rcRun({ cfg: { releaseChecks: [FAIL] }, check: { "1.3.0": [137] } });
    expect(killed.flow).toEqual(FAILED_FLOW);
    expect(killed.files.has(HOLD)).toBe(true);
  });
  test("couldNotRun fail: exit 1 is still retried; a could-not-run after a FAIL ends it as a fail", async () => {
    const r = await rcRun({ cfg: { releaseChecks: [FAIL] }, check: { "1.3.0": [1, 0] } });
    expect(r.brew).toContain("release check: gadget 1.3.0 PASS");
    const s = await rcRun({ cfg: { releaseChecks: [{ ...FAIL, retries: 3 }] }, check: { "1.3.0": [1, 2] } });
    expect(s.flow.filter((c) => c === "/opt/gate.test/check GATE_VERSION=1.3.0")).toHaveLength(2);
    expect(s.files.has(HOLD)).toBe(true);
  });
  test("couldNotRun fail on the restored version: not a pass, after is not run, the loud notice says it", async () => {
    // Fails on: the same asFail branch for phase "restored" (a could-not-run restored version let after run).
    const r = await rcRun({ cfg: { releaseChecks: [FAIL] }, check: { "1.3.0": [1, 1], "1.2.0": [2] } });
    expect(r.flow.includes("svcctl on")).toBe(false);
    expect(r.res.log).toContain("  release check gadget: after not run — the host stays as before left it");
    expect(r.notices().some((n) => n.includes("🚨") && n.includes("FAILED too") && n.includes("could not run (rc 2), counted as a fail"))).toBe(true);
  });
  test("the default (and an explicit keep) with exit 2: kept, as today", async () => {
    for (const rc of [CHECK, { ...CHECK, couldNotRun: undefined }]) {
      const r = await rcRun({ cfg: { releaseChecks: [rc] }, check: { "1.3.0": [2] } });
      expect(r.flow).toEqual(["svcctl off --now", "brew upgrade example/tap/gadget", "/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
      expect(r.res.log).toContain("  release check gadget 1.3.0: attempt 1/2 could not run (rc 2)");
      expect(hookEnv(r, "svcctl on")).toMatchObject({ GATE_RESULT: "kept", GATE_CURRENT: "1.3.0" });
    }
  });
  test("exit 2 with the default and a script that applies the documented test: after gets kept and exits 0, the record goes, and the next run does not hold the formula", async () => {
    // Fails on: the kept value of hookEnv (after was called with none and the new version: the script refused in every run and the formula was held for good).
    const r = await rcRun({ check: { "1.3.0": [2] }, answer: readmeAfter });
    const e = hookEnv(r, "svcctl on")!;
    expect(e).toEqual({ GATE_FORMULA: "gadget", GATE_FROM: "1.2.0", GATE_VERSION: "1.3.0", GATE_RESULT: "kept", GATE_CURRENT: "1.3.0" });
    expect(!(e.GATE_RESULT === "none" && (e.GATE_CURRENT === "" || e.GATE_CURRENT !== e.GATE_FROM))).toBe(true); // the documented test lets it through
    expect(r.files.has(PENDING)).toBe(false);
    // A newer release is upgraded to in the next run (an open record would hold the formula).
    const next = await rcRun({ startLinked: "1.3.0", candidate: "1.4.0", files: Object.fromEntries(r.files) });
    expect(next.res.log.join("\n")).not.toContain("is not finished");
    expect(next.flow).toContain("brew upgrade example/tap/gadget");
  });
  test("kept needs a version other than the one before: a record ended with the version unchanged gives none", async () => {
    // Fails on: the `cur !== p.from` guard of kept in hookEnv (a version that did not change was called kept).
    const rec = { formula: "gadget", full: "example/tap/gadget", rack: "/brew/Cellar/gadget", from: "1.2.0", to: "1.3.0", beforeRan: true, upgraded: true, ownerRestarted: true, after: "run", ended: true, at: "2026-10-26 03:00" };
    const r = await rcRun({ startLinked: "1.2.0", candidate: "1.2.0", script: { formulas: "", verbose: "" }, files: { [PENDING]: `${JSON.stringify(rec)}\n` } });
    expect(hookEnv(r, "svcctl on")).toMatchObject({ GATE_RESULT: "none", GATE_CURRENT: "1.2.0" });
  });
  test("couldNotRun fail with oupdate stopping during the check: no verdict, nothing rolled back, the record stays", async () => {
    // Fails on: a verdict taken from a check killed by the stop (resume reads o.stopping() before any verdict).
    const r = await rcRun({ cfg: { releaseChecks: [FAIL] }, stopAtCheck: "1.3.0" });
    expect(r.calls.some((c) => c.startsWith("brew uninstall"))).toBe(false);
    expect(r.files.has(HOLD)).toBe(false);
    expect(JSON.parse(r.files.get(PENDING)!).verdict).toBeUndefined();
    resetStopping();
  });

  test("the environment of before: formula, the version in use and the candidate; no result", async () => {
    const r = await rcRun();
    expect(hookEnv(r, "svcctl off --now")).toEqual({ GATE_FORMULA: "gadget", GATE_FROM: "1.2.0", GATE_VERSION: "1.3.0" });
  });
  test("the environment of after: PASS gives result pass; the version in use is read fresh", async () => {
    const r = await rcRun();
    expect(hookEnv(r, "svcctl on")).toEqual({ GATE_FORMULA: "gadget", GATE_FROM: "1.2.0", GATE_VERSION: "1.3.0", GATE_RESULT: "pass", GATE_CURRENT: "1.3.0" });
  });
  test("the environment of after: no verdict (the installed version cannot be read) gives result none and an empty GATE_CURRENT", async () => {
    // Fails on: the `?? ""` of hookEnv (an unread version was passed as "undefined").
    const { before: _, ...afterOnly } = CHECK;
    const r = await rcRun({ optUnreadable: true, cfg: { releaseChecks: [afterOnly] } });
    expect(hookEnv(r, "svcctl on")).toEqual({ GATE_FORMULA: "gadget", GATE_FROM: "1.2.0", GATE_RESULT: "none", GATE_CURRENT: "" });
  });
  test("after on the stop path before the check runs with result none and the new version; its refusal keeps it owed, and the next run finishes the check and calls it with pass", async () => {
    // Fails on: GATE_RESULT / GATE_CURRENT missing on the stop path, or an after that is not kept owed when it exits non-zero.
    let upgraded = false;
    let fired = false;
    let afterRc = 1;
    const answer = (l: string) => {
      if (l === "svcctl on") return { rc: afterRc, out: "", err: "" };
      if (l === "brew upgrade example/tap/gadget") upgraded = true;
      else if (upgraded && !fired && l.includes("lsof")) {
        fired = true;
        return killLive(0).then(() => undefined);
      }
      return undefined;
    };
    const first = await rcRun({ answer });
    expect(first.calls.some((c) => c.startsWith("/opt/gate.test/check"))).toBe(false);
    await runStopTasks(() => {});
    resetStopping();
    const stopEnv = first.envs.filter((e) => e.line === "svcctl on").at(-1)?.env;
    expect(stopEnv).toEqual({ GATE_FORMULA: "gadget", GATE_FROM: "1.2.0", GATE_VERSION: "1.3.0", GATE_RESULT: "none", GATE_CURRENT: "1.3.0" });
    expect(JSON.parse(first.files.get(PENDING)!).afterRan).toBeUndefined();
    afterRc = 0;
    const next = await rcRun({ startLinked: "1.3.0", script: { formulas: "", verbose: "" }, files: { [PENDING]: first.files.get(PENDING)! } });
    expect(next.flow).toEqual(["/opt/gate.test/check GATE_VERSION=1.3.0", "svcctl on"]);
    expect(hookEnv(next, "svcctl on")).toMatchObject({ GATE_RESULT: "pass", GATE_VERSION: "1.3.0", GATE_CURRENT: "1.3.0" });
    expect(next.files.has(PENDING)).toBe(false);
  });
  test("a stop inside the brew upgrade (the new keg linked): after is called with GATE_VERSION the new version, as GATE_CURRENT is", async () => {
    // Fails on: the GATE_VERSION fill from GATE_CURRENT in hookEnv (a script comparing the two put the host back unproven).
    const r = await rcRun({ answer: (l) => (l === "brew upgrade example/tap/gadget" ? killLive(0).then(() => undefined) : l === "svcctl on" ? { rc: 1, out: "", err: "" } : undefined) });
    await runStopTasks(() => {});
    resetStopping();
    expect(JSON.parse(r.files.get(PENDING)!).to).toBeUndefined();
    expect(r.envs.filter((e) => e.line === "svcctl on").at(-1)?.env).toEqual({ GATE_FORMULA: "gadget", GATE_FROM: "1.2.0", GATE_VERSION: "1.3.0", GATE_RESULT: "none", GATE_CURRENT: "1.3.0" });
  });
  test("a stop in the read after the upgrade: the same", async () => {
    let upgraded = false;
    let fired = false;
    const r = await rcRun({
      answer: (l) => {
        if (l === "svcctl on") return { rc: 1, out: "", err: "" };
        if (l === "brew upgrade example/tap/gadget") upgraded = true;
        else if (upgraded && !fired && l.startsWith("brew info --json=v2")) {
          fired = true;
          return killLive(0).then(() => ({ rc: 143, out: "", err: "" }));
        }
        return undefined;
      },
    });
    await runStopTasks(() => {});
    resetStopping();
    expect(JSON.parse(r.files.get(PENDING)!).to).toBeUndefined();
    expect(r.envs.filter((e) => e.line === "svcctl on").at(-1)?.env).toMatchObject({ GATE_VERSION: "1.3.0", GATE_CURRENT: "1.3.0", GATE_RESULT: "none" });
  });
  test("GATE_VERSION is not made up when the version in use is still the one before", async () => {
    const { before: _, ...afterOnly } = CHECK;
    const r = await rcRun({ optUnreadable: false, cfg: { releaseChecks: [afterOnly] }, answer: (l) => (l === "brew upgrade example/tap/gadget" ? { rc: 1, out: "", err: "" } : undefined) });
    const e = r.envs.find((x) => x.line === "svcctl on")?.env;
    expect(e?.GATE_CURRENT).toBe("1.2.0");
    expect(e && "GATE_VERSION" in e).toBe(false);
  });
  test("not now waits like a busy host: never stuck, over three runs in a row, with a neutral line", async () => {
    // Fails on: `b.notNowHeld.push` in the not-now branch of upgradeFormula (the formula counted as stuck from the first run).
    let files: Record<string, string> | undefined;
    for (let i = 0; i < 3; i++) {
      const r = await rcRun({ files, answer: (l) => (l === "svcctl off --now" ? { rc: 75, out: "", err: "" } : undefined) });
      expect(r.brew).not.toContain("STUCK");
      expect(r.res.log.some((l) => l.startsWith("  waiting, not stuck (its before said not now): gadget="))).toBe(true);
      expect(r.res.log.some((l) => l.includes("this host is busy"))).toBe(false);
      files = Object.fromEntries(r.files);
    }
  });
  test("the reason is the last non-empty line of stdout; stderr only when stdout has none", async () => {
    // Fails on: the order of the two saidNote calls in runHookEnd (a client's warning on stderr hid the reason).
    const said = (out: string, err: string) => rcRun({ answer: (l) => (l === "svcctl off --now" ? { rc: 75, out, err } : undefined) });
    expect((await said("another host has the turn\n", "warning: slow\n")).brew).toContain("before says not now: another host has the turn");
    expect((await said("\n", "warning: slow\n")).brew).toContain("before says not now: warning: slow");
  });
  test("a dry run with a pending record and runAs names the same variables for its after", async () => {
    // Fails on: HOOK_VARS in the dry-run line of a pending record (run-release.ts).
    const rec = { formula: "gadget", full: "example/tap/gadget", rack: "/brew/Cellar/gadget", from: "1.2.0", to: "1.3.0", beforeRan: true, upgraded: true, after: "run", at: "2026-10-26 03:00" };
    const r = await rcRun({ dryRun: true, startLinked: "1.3.0", script: { formulas: "", verbose: "" }, cfg: { releaseChecks: [{ ...CHECK, runAs: "gate" }] }, files: { [PENDING]: `${JSON.stringify(rec)}\n` } });
    const HOOK = "/usr/bin/sudo -n -u gate -H --preserve-env=GATE_FORMULA,GATE_FROM,GATE_VERSION,GATE_RESULT,GATE_CURRENT --";
    expect(r.res.log.some((l) => l.includes("1.3.0 pending — would restart its owner") && l.includes(`then after [${HOOK} svcctl on]`))).toBe(true);
  });
  test("the dry-run lines name the same variables as the live hooks", async () => {
    // Fails on: HOOK_VARS in the dry-run asUser calls (the line named --preserve-env=GATE_VERSION only).
    const r = await rcRun({ dryRun: true, cfg: { releaseChecks: [{ ...CHECK, runAs: "gate" }] } });
    const HOOK = "/usr/bin/sudo -n -u gate -H --preserve-env=GATE_FORMULA,GATE_FROM,GATE_VERSION,GATE_RESULT,GATE_CURRENT --";
    expect(r.res.log.some((l) => l.includes(`before [${HOOK} svcctl off --now]`) && l.includes(`then after [${HOOK} svcctl on]`))).toBe(true);
  });

});

const ORDERED = { ...CHECK, canaryOrder: [testConfig().host, "z"], sweepRead: ["/r", "gadget"] };
const REC = "/state.test/sweep/gadget/1.3.0.json";
describe("ordered release check: records", () => {
  const rec = (r: Awaited<ReturnType<typeof rcRun>>) => (r.files.has(REC) ? JSON.parse(r.files.get(REC)!).status : undefined);
  test("PASS writes verified, confirmed fail writes failed, no verdict writes nothing", async () => {
    expect(rec(await rcRun({ cfg: { releaseChecks: [ORDERED] } }))).toBe("verified");
    expect(rec(await rcRun({ cfg: { releaseChecks: [ORDERED] }, check: { "1.3.0": [1, 1] } }))).toBe("failed");
    expect(rec(await rcRun({ cfg: { releaseChecks: [ORDERED] }, check: { "1.3.0": [2] } }))).toBeUndefined();
    expect(rec(await rcRun({ cfg: { releaseChecks: [ORDERED] }, check: { "1.3.0": [75] } }))).toBeUndefined();
  });
  test("a revision keg is recorded under its own name, and a check without an order writes none", async () => {
    const r = await rcRun({ cfg: { releaseChecks: [ORDERED] }, candidate: "1.3.0_1" });
    expect(r.files.has("/state.test/sweep/gadget/1.3.0_5f1.json")).toBe(true);
    expect([...(await rcRun()).files.keys()].filter((k) => k.includes("/sweep/"))).toEqual([]);
  });
});

describe("ordered release check: turns", () => {
  const FOLLOW = { ...CHECK, canaryOrder: ["a", testConfig().host], sweepRead: ["/r", "gadget"] };
  const reader = (out: string, rc = 0) => (line: string) => (line === "/r gadget 1.3.0" ? { rc, out, err: "" } : undefined);
  const upgraded = (r: Awaited<ReturnType<typeof rcRun>>) => r.flow.includes("brew upgrade example/tap/gadget");
  test("a follower waits for a verified record, then upgrades", async () => {
    const held = await rcRun({ cfg: { releaseChecks: [FOLLOW] }, answer: reader("") });
    expect(upgraded(held)).toBe(false);
    expect(held.res.log).toContain("  holding gadget (sweep: waiting for a)");
    expect(upgraded(await rcRun({ cfg: { releaseChecks: [FOLLOW] }, answer: reader("a 1.3.0\n") }))).toBe(true);
  });
  test("a failed record, a dead reader and a host outside the order all hold", async () => {
    for (const o of [{ c: FOLLOW, a: reader("a 1.3.0 failed\n") }, { c: FOLLOW, a: reader("", 1) }, { c: { ...FOLLOW, canaryOrder: ["a"] }, a: reader("a 1.3.0\n") }])
      expect(upgraded(await rcRun({ cfg: { releaseChecks: [o.c] }, answer: o.a }))).toBe(false);
  });
  test("a dry run on a follower says it holds and writes nothing", async () => {
    const r = await rcRun({ cfg: { releaseChecks: [FOLLOW] }, answer: reader(""), dryRun: true });
    expect(r.res.log).toContain("  holding gadget (sweep: waiting for a)");
    expect(r.writes).toEqual(["/state.test/freshness.json"]);
  });
  test("a run without the sweep lock holds an ordered formula", async () => {
    const r = await rcRun({ cfg: { releaseChecks: [FOLLOW] }, answer: reader("a 1.3.0\n"), lock: [false] });
    expect(upgraded(r)).toBe(false);
  });
  test("an upgrade of an ordered formula leaves the tailscale records alone", async () => {
    const other = "/state.test/tailscale-sweep/9.9.9.json";
    const r = await rcRun({ cfg: { releaseChecks: [FOLLOW] }, answer: reader("a 1.3.0\n"), files: { [other]: JSON.stringify({ host: testConfig().host, version: "9.9.9", status: "verified" }) } });
    expect(upgraded(r)).toBe(true);
    expect(r.files.has(other)).toBe(true);
  });
});

test("ordered check: a version in use with no record is checked once and recorded on PASS only", async () => {
  const inUse = (check: number[]) => rcRun({ cfg: { releaseChecks: [ORDERED] }, startLinked: "1.3.0", script: { formulas: "", verbose: "" }, check: { "1.3.0": check } });
  const pass = await inUse([0]);
  expect(JSON.parse(pass.files.get(REC)!).status).toBe("verified");
  const fail = await inUse([1]);
  expect(fail.files.has(REC)).toBe(false);
  expect(fail.res.log.join("\n")).toContain("gadget 1.3.0 is in use but its check did not pass");
});

describe("ordered release check: review fixes", () => {
  const pending = JSON.stringify({ formula: "gadget", full: "example/tap/gadget", rack: "/brew/Cellar/gadget", from: "1.2.0", to: "1.3.0", upgraded: true, upgradeStarted: true, beforeRan: false, at: "2026-10-25 04:00" });
  const inUse = (o: Partial<Rc> = {}) => rcRun({ cfg: { releaseChecks: [ORDERED] }, startLinked: "1.3.0", script: { formulas: "", verbose: "" }, ...o });
  test("a process still on another keg: the version in use is not checked or recorded", async () => {
    const r = await inUse({ script: { formulas: "", verbose: "", lsof: [`${LSOF_HEAD}gadget 77 u txt REG 1,4 1 2 /brew/Cellar/gadget/1.2.0/bin/gadget\n`] } });
    expect(r.files.has(REC)).toBe(false);
    expect(r.flow).toEqual([]);
    expect(r.res.log.join("\n")).toContain("a process still runs another version");
  });
  test("an unreadable hold or a foreign record at the path: named, not checked", async () => {
    const hold = await inUse({ files: { [HOLD]: "not json" } });
    expect(hold.files.has(REC)).toBe(false);
    expect(hold.res.log.join("\n")).toContain("cannot be recorded");
    const foreign = await inUse({ files: { [REC]: JSON.stringify({ host: "other", version: "1.3.0", status: "verified" }) } });
    expect(foreign.res.log.join("\n")).toContain("is not this host's record");
  });
  test("a busy sweep lock leaves an own check's pending record to the other run, and keeps its previous keg", async () => {
    const r = await rcRun({ cfg: { releaseChecks: [ORDERED] }, startLinked: "1.3.0", script: { formulas: "", verbose: "" }, files: { [PENDING]: pending }, lock: [false] });
    expect(r.flow).toEqual([]);
    expect(r.files.get(PENDING)).toBe(pending);
    expect(r.files.has(REC)).toBe(false);
    expect(r.calls).not.toContain("brew cleanup");
    expect(r.calls.filter((c) => c.startsWith("brew cleanup") && c.split(" ").includes("gadget"))).toEqual([]);
  });
  test("an undecided ordered check whose version was changed by hand gives no verdict", async () => {
    const own = JSON.stringify({ ...JSON.parse(pending), gated: "1.3.0", folder: "gadget" });
    const r = await rcRun({ cfg: { releaseChecks: [ORDERED] }, startLinked: "1.4.0", candidate: "1.4.0", script: { formulas: "", verbose: "" }, files: { [PENDING]: own } });
    expect(r.flow.filter((c) => c.includes("GATE_VERSION=1.3.0"))).toEqual([]);
    expect(r.files.has(REC)).toBe(false);
    expect(r.files.has(PENDING)).toBe(false);
    expect(r.res.log.join("\n")).toContain("no verdict on 1.3.0");
  });
  test("a pending record from before the order existed never writes into tailscale's folder", async () => {
    const r = await rcRun({ cfg: { releaseChecks: [ORDERED] }, startLinked: "1.3.0", script: { formulas: "", verbose: "" }, files: { [PENDING]: pending } });
    expect([...r.files.keys()].filter((k) => k.includes("/tailscale-sweep/"))).toEqual([]);
  });
});

describe("ordered release check: what it reads and says", () => {
  test("a version in use is recorded when its check prints much and exits 0", async () => {
    // As realExec: without the log-only option a command over the output bound is stopped, rc 125.
    const answer = (line: string, _argv: string[], opt: Parameters<Exec>[1]) => (line === "/opt/gate.test/check" ? { rc: opt?.tail ? 0 : 125, out: "x\n", err: "" } : undefined);
    const r = await rcRun({ cfg: { releaseChecks: [ORDERED] }, startLinked: "1.3.0", script: { formulas: "", verbose: "" }, answer });
    expect(r.files.has(REC)).toBe(true);
  });
  test("a hold of an ordered formula names its own keys, never tailscale's", async () => {
    const follow = { ...CHECK, canaryOrder: ["a", testConfig().host], sweepRead: ["/r", "gadget"] };
    const said = async (c: typeof follow, rc: number) => {
      const r = await rcRun({ cfg: { releaseChecks: [c] }, answer: (line: string) => (line === "/r gadget 1.3.0" ? { rc, out: "", err: "" } : undefined) });
      return r.res.log.filter((l) => l.includes("holding gadget")).join("\n");
    };
    expect(await said({ ...follow, canaryOrder: ["a"] }, 0)).toContain(`host ${testConfig().host} is not in canaryOrder (refused)`);
    expect(await said(follow, 1)).toContain("sweepRead gave no answer");
    for (const s of [await said({ ...follow, canaryOrder: ["a"] }, 0), await said(follow, 1)]) expect(s).not.toContain("tailscale");
  });
});

test("ordered check: a PASS whose sweep record could not be written is published by the next run without a second check", async () => {
  // Fails on: run-release.ts dropping an ended record with a saved PASS before it republishes it.
  const first = await rcRun({
    cfg: { releaseChecks: [ORDERED] },
    onFs: (fs) => {
      const write = fs.writeFile;
      fs.writeFile = async (p, t) => {
        if (p === REC) throw new Error("ENOSPC");
        return write(p, t);
      };
    },
  });
  expect(first.files.has(REC)).toBe(false);
  expect(JSON.parse(first.files.get(PENDING)!).verdict).toBe("pass");
  const next = await rcRun({ cfg: { releaseChecks: [ORDERED] }, startLinked: "1.3.0", script: { formulas: "", verbose: "" }, files: { [PENDING]: first.files.get(PENDING)! } });
  expect(JSON.parse(next.files.get(REC) ?? "{}").status).toBe("verified");
  expect(next.flow.filter((c) => c.includes("GATE_VERSION"))).toEqual([]);
});

test("ordered check: one formula whose in-use check cannot run does not skip the next one", async () => {
  // Fails on: recordOrderedInUse letting a throw leave its loop (run-release.ts).
  const widget = { ...ORDERED, formula: "example/tap/widget" };
  const answer = (line: string) => {
    if (/^brew info --json=v2 (example\/tap\/)?widget$/.test(line))
      return { rc: 0, out: JSON.stringify({ formulae: [{ name: "widget", full_name: "example/tap/widget", tap: "example/tap", linked_keg: "1.3.0", installed: [{ version: "1.3.0" }], versions: { stable: "1.3.0" }, revision: 0 }] }), err: "" };
    if (line === "brew --cellar widget") throw new Error("brew --cellar timed out");
    return undefined;
  };
  const r = await rcRun({
    cfg: { releaseChecks: [widget, ORDERED] }, startLinked: "1.3.0", script: { formulas: "", verbose: "" }, answer,
    onFs: (fs) => {
      const isDir = fs.isDir;
      fs.isDir = async (p) => p === "/brew/Cellar/widget/1.3.0" || isDir(p);
    },
  });
  expect(JSON.parse(r.files.get(REC) ?? "{}").status).toBe("verified");
  expect(r.res.summary.join("\n")).toContain("widget 1.3.0 is in use and cannot be recorded: brew --cellar timed out");
});

test("ordered check: a verified record that cannot be written for a version in use fails the run", async () => {
  // Fails on: recordOrderedInUse's catch only noting a write that threw.
  const r = await rcRun({
    cfg: { releaseChecks: [ORDERED] }, startLinked: "1.3.0", script: { formulas: "", verbose: "" },
    onFs: (fs) => {
      fs.writeFile = async (p) => {
        if (p === REC) throw new Error("ENOSPC");
      };
    },
  });
  expect(r.res.rc).toBe(1);
  expect(r.res.summary.join("\n")).toContain("release-check:gadget");
});

test("ordered check: a timed out command in the in-use check is named as a timeout", async () => {
  // Fails on: the empty message of PhaseTimeout being printed as the reason.
  const r = await rcRun({
    cfg: { releaseChecks: [ORDERED] }, startLinked: "1.3.0", script: { formulas: "", verbose: "" },
    answer: (line) => (line === "brew --cellar gadget" ? { rc: 124, out: "", err: "", timedOut: true } : undefined),
  });
  expect(r.res.summary.join("\n")).toContain("cannot be recorded: a command timed out, later hosts wait");
});

test("ordered check: a saved PASS is not published for a version that was put back by hand", async () => {
  // Fails on: publishing an ended record's PASS without reading the version in use.
  const saved = JSON.stringify({ formula: "gadget", full: "example/tap/gadget", rack: "/brew/Cellar/gadget", from: "1.2.0", to: "1.3.0", gated: "1.3.0", folder: "gadget", upgraded: true, upgradeStarted: true, beforeRan: false, verdict: "pass", ended: true, at: "2026-10-25 04:00" });
  const r = await rcRun({ cfg: { releaseChecks: [ORDERED] }, startLinked: "1.2.0", candidate: "1.2.0", script: { formulas: "", verbose: "" }, files: { [PENDING]: saved } });
  expect(r.files.has(REC)).toBe(false);
});
