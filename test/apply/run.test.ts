// The apply run end to end against a scripted host (test/apply/host-fixture.ts). Ported from
// the previous updater's brew-phase cases: which formulae reach the
// upgrade, how taps are classified, the summary's notes, the cask phase's Gatekeeper order, the
// stuck state, the restart list and the phase order. New here: timeouts, the dry run's no-write
// promise and the summary read back by the host shadow parser.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realFs } from "../../src/apply/fs.ts";
import { renderDigest } from "../../src/host/digest.ts";
import type { AppNet } from "../../src/apply/appbundle.ts";
import type { ApplyConfig } from "../../src/apply/config.ts";
import { KILL_GRACE_MS, STOPPING_NOT_STARTED, isStopping, killLive, realExec, resetStopping, runStopTasks, type Exec } from "../../src/apply/exec.ts";
import { makeNotify, type GkOps } from "../../src/apply/run.ts";
import { helperStartTime, newBrewState } from "../../src/apply/run-ctx.ts";
import { appBundlesSection, assembleBrew } from "../../src/apply/run-brew.ts";
import { pendingPath } from "../../src/apply/release-checks.ts";
import type { Reviewer } from "../../src/review.ts";
import { parsePrevSummary } from "../../src/host/prev-log.ts";
import { applyHost, fakeHost, fakeTypeB, testConfig, type HostScript } from "./host-fixture.ts";
import { scripted } from "./helpers.ts";
import { LOG_STREAM_BYTES } from "../../src/apply/exec.ts";
import { checkRecordedRemoved, checkRemovedAfterReinstall } from "../../src/apply/removed-casks.ts";
import type { BinEnv } from "../../src/apply/releasebin.ts";
import { ROW_TIMEOUT_MS, lapTimer } from "../machine-speed.ts";

const T = "\t";
// As the previous updater's brew mocks: a core formula, a third-party tap formula, a third-party tap cask.
const BREW: HostScript = {
  formulas: "good-a wm",
  verbose: ["good-a (1.0) < 1.1", "example/wm/wm (0.1.0) < 0.2.0 [pinned at 0.1.0]", "example/tf/tfapp (1.5) != 1.6"].join("\n"),
  formulaTaps: { "good-a": "homebrew/core", wm: "example/wm" },
  casks: "tfapp",
  caskTaps: { tfapp: "example/tf" },
};
const APPROVED = "/conf.test/approved-taps.tsv";
const brewLine = (summary: string[]) => summary.find((l) => l.startsWith("  brew: ")) ?? "";
const npmLine = (summary: string[]) => summary.find((l) => l.startsWith("  npm:  ")) ?? "";
/** lsof with no process mapping anything: the cask phase reads it as nothing running from a cask. */
const LSOF_NONE = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nlaunchd 1 root txt REG 1,4 1 2 /sbin/launchd\n";
/** lsof's header alone: no process listed, so not a complete scan. */
const LSOF_HEADER = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n";

type HostExec = ReturnType<typeof fakeHost>["exec"];
async function run(script: HostScript, o: { cfg?: Parameters<typeof testConfig>[0]; dryRun?: boolean; tb?: ReturnType<typeof fakeTypeB>; gk?: GkOps; appNet?: AppNet; bunExec?: string; health?: NonNullable<Reviewer["health"]>; binEnv?: BinEnv; wrapExec?: (e: HostExec) => HostExec; sleeps?: number[]; ownerLock?: { take(path: string): Promise<boolean>; release(path: string): Promise<void>; held?(path: string): Promise<boolean> }; isStopping?: () => boolean } = {}) {
  const h = fakeHost(script);
  const tb = o.tb ?? fakeTypeB(0);
  const lines: string[] = [];
  const res = await applyHost(testConfig(o.cfg), o.wrapExec ? o.wrapExec(h.exec) : h.exec, h.fs, { dryRun: o.dryRun ?? false, reviewer: { ...scripted([], "APPROVE\nno attack indicators found").r, ...(o.health ? { health: o.health } : {}) }, typeB: tb.typeB, gk: o.gk, appNet: o.appNet, bunExec: o.bunExec, ...(o.binEnv ? { binEnv: o.binEnv } : {}), ownerLock: o.ownerLock ?? { take: async () => true, release: async () => {} }, ...(o.sleeps ? { ownerClock: { now: () => Date.now(), sleep: async (ms: number) => void o.sleeps!.push(ms), httpStatus: async () => 200 } } : {}), reloadOsUpdate: async () => testConfig(o.cfg).osUpdate, localHost: "hosta", onLine: (l) => void lines.push(l), now: new Date(2026, 9, 22, 7, 0), ...(o.isStopping ? { isStopping: o.isStopping } : {}) });
  const text = [...res.log, ...res.summary].join("\n");
  return { ...res, ...h, tb, text, lines, brew: brewLine(res.summary), npm: npmLine(res.summary) };
}

describe("post-upgrade check (issue 2)", () => {
  const CHECK = { "good-a": ["good-a", "--version"], wm: ["wm", "--version"] };
  test("off by default: no check command runs", async () => {
    const r = await run(BREW);
    expect(r.calls.some((c) => c.endsWith("--version") && c !== "brew --version")).toBe(false);
  });
  test("an upgraded package with a passing check is logged ok; no failure", async () => {
    const r = await run(BREW, { cfg: { postUpgradeCheck: CHECK } });
    expect(r.calls).toContain("good-a --version");
    // Only the exit code is read: log-only.
    expect(r.callOpts.find((c) => c.line === "good-a --version")?.opts).toMatchObject({ maxBytes: LOG_STREAM_BYTES, tail: true });
    expect(r.log).toContain("post-upgrade check: good-a ok");
    expect(r.rc).toBe(0);
  });
  test("a package not upgraded this run is not checked", async () => {
    const r = await run(BREW, { cfg: { postUpgradeCheck: CHECK } });
    expect(r.calls).not.toContain("wm --version");
  });
  test("a failing check is logged, notified, counted as FAILED in the brew line and rc 1; the run goes on", async () => {
    const r = await run({ ...BREW, rc: { "good-a --version": 3 } }, { cfg: { postUpgradeCheck: CHECK, notify: ["send-notice"] } });
    expect(r.log).toContain("post-upgrade check: good-a FAILED (rc=3): good-a --version");
    expect(r.calls.some((c) => c.startsWith("send-notice") && c.includes("post-upgrade check FAILED: good-a"))).toBe(true);
    expect(r.brew).toContain("FAILED: check:good-a");
    expect(r.rc).toBe(1);
    expect(r.calls).toContain("brew cleanup");
    expect(r.log.some((l) => l.startsWith("[notify] 📋"))).toBe(true);
  });
  test("a timed-out check is a failure, not an abort", async () => {
    const r = await run({ ...BREW, timeout: ["good-a --version"] }, { cfg: { postUpgradeCheck: CHECK } });
    expect(r.brew).toContain("check:good-a");
    expect(r.rc).toBe(1);
    expect(r.summary.some((l) => l.startsWith("  npm:"))).toBe(true);
  });
  test("a dry run runs no check", async () => {
    const r = await run(BREW, { dryRun: true, cfg: { postUpgradeCheck: CHECK } });
    expect(r.calls).not.toContain("good-a --version");
  });
  test("an npm package upgraded is checked too", async () => {
    const r = await run({ npmOutdated: JSON.stringify({ pkgx: { current: "1.0.0", wanted: "1.1.0", latest: "1.1.0" } }) }, { cfg: { postUpgradeCheck: { pkgx: ["pkgx", "--version"] } } });
    expect(r.calls).toContain("pkgx --version");
  });
  /** The scan of the upgraded cask's folder for files still carrying the mark; empty: none. */
  const SCAN = "find /brew/Caskroom/tfapp -name *.app -prune -o -type f -xattrname com.apple.quarantine -print0";
  const CASK: HostScript = { ...BREW, caskTaps: { tfapp: "homebrew/cask" }, lsof: [LSOF_NONE], answers: { [SCAN]: { rc: 0, out: "" } } };
  const TFAPP = { tfapp: ["/opt/x/bin/tfapp", "--version"] };
  const MARK = "xattr -p com.apple.quarantine /opt/x/bin/tfapp";
  /** As macOS answers for a file without the mark. */
  const NO_MARK = { rc: 1, out: "", err: "xattr: No such xattr: com.apple.quarantine" };
  test("an upgraded cask is checked too", async () => {
    const r = await run({ ...CASK, answers: { ...CASK.answers, [MARK]: NO_MARK } }, { cfg: { postUpgradeCheck: TFAPP } });
    expect(r.calls).toContain("/opt/x/bin/tfapp --version");
    expect(r.log).toContain("post-upgrade check: tfapp ok");
  });
  test("a check has its own limit of 60 s, not the run's", async () => {
    const r = await run(BREW, { cfg: { postUpgradeCheck: CHECK } });
    expect(r.callOpts.find((c) => c.line === "good-a --version")?.opts).toMatchObject({ timeoutMs: 60_000 });
  });
  test("a program still carrying the first-start mark is not started, and counts as failed", async () => {
    const r = await run({ ...CASK, answers: { ...CASK.answers, [MARK]: { rc: 0, out: "0181;6b2d4a11;Homebrew Cask;X\n" } } }, { cfg: { postUpgradeCheck: TFAPP } });
    expect(r.calls).not.toContain("/opt/x/bin/tfapp --version");
    expect(r.log).toContain("post-upgrade check: tfapp FAILED (not started: /opt/x/bin/tfapp still carries the first-start mark): /opt/x/bin/tfapp --version");
    expect(r.brew).toContain("check:tfapp");
    expect(r.rc).toBe(1);
  });
  test("an approved mark does not stop the check", async () => {
    const r = await run({ ...CASK, answers: { ...CASK.answers, [MARK]: { rc: 0, out: "01c1;6b2d4a11;Homebrew Cask;X\n" } } }, { cfg: { postUpgradeCheck: TFAPP } });
    expect(r.calls).toContain("/opt/x/bin/tfapp --version");
  });
  const BIN = "/brew/Caskroom/tfapp/1.6/tfapp-bin";
  test("a wrapper's marked binary stops the check although the wrapper itself has no mark", async () => {
    const r = await run({ ...CASK, answers: { [MARK]: NO_MARK, [SCAN]: { rc: 0, out: `${BIN}\0` }, [`xattr -p com.apple.quarantine ${BIN}`]: { rc: 0, out: "0181;6b2d4a11;Homebrew Cask;X\n" }, [`file -b ${BIN}`]: { rc: 0, out: "Mach-O 64-bit executable arm64\n" } } }, { cfg: { postUpgradeCheck: TFAPP } });
    expect(r.calls).not.toContain("/opt/x/bin/tfapp --version");
    expect(r.log).toContain(`post-upgrade check: tfapp FAILED (not started: ${BIN} still carries the first-start mark): /opt/x/bin/tfapp --version`);
  });
  test("a cask whose folder cannot be scanned is not started", async () => {
    const r = await run({ ...CASK, answers: { [MARK]: NO_MARK, [SCAN]: { rc: 1, out: "" } } }, { cfg: { postUpgradeCheck: TFAPP } });
    expect(r.calls).not.toContain("/opt/x/bin/tfapp --version");
    expect(r.log).toContain("post-upgrade check: tfapp FAILED (not started: the first-start marks of cask tfapp could not be read): /opt/x/bin/tfapp --version");
  });
  const CC = "/opt/x/bin/claude";
  const CC_CHECK = [CC, "doctor"];
  /** `claude --version` answers `before` until `claude update` has run, then `after` (null: it no longer answers). */
  const native = (before: string, after: string | null) => {
    let updated = false;
    return run({ executables: [CC], answers: { [`xattr -p com.apple.quarantine ${CC}`]: NO_MARK, [CC_CHECK.join(" ")]: { rc: 0, out: "" } } }, {
      cfg: { claudeCode: CC, postUpgradeCheck: { "claude-code": CC_CHECK } },
      wrapExec: (inner) => async (argv, opts) => {
        const res = await inner(argv, opts);
        const line = argv.join(" ");
        if (line === `${CC} update`) updated = true;
        if (line !== `${CC} --version`) return res;
        const v = updated ? after : before;
        return v === null ? { ...res, rc: 1, out: "" } : { ...res, rc: 0, out: `${v} (Claude Code)\n` };
      },
    });
  };
  test("a native Claude Code update that changed the version is checked", async () => {
    const r = await native("2.1.0", "2.2.0");
    expect(r.calls).toContain(`${CC} doctor`);
    expect(r.log).toContain("post-upgrade check: claude-code ok");
  });
  test("a native update that left the version as it was is not checked", async () => {
    const r = await native("2.1.0", "2.1.0");
    expect(r.calls).not.toContain(`${CC} doctor`);
  });
  test("a native Claude Code that stops answering after the update is checked", async () => {
    const r = await native("2.1.0", null);
    expect(r.calls).toContain(`${CC} doctor`);
  });
});

describe("native Claude Code: back to the old version after a failed check (OUP-776)", () => {
  const BIN = "/home.test/.local/bin/claude";
  const OLD = "/home.test/.local/share/claude/versions/2.1.0";
  const NEW = "/home.test/.local/share/claude/versions/2.2.0";
  const CHECK = [BIN, "doctor"];
  const NO_MARK = { rc: 1, out: "", err: "xattr: No such xattr: com.apple.quarantine" };
  /** The link moves to 2.2.0 on `claude update`; --version and the check answer for whatever the link points at. */
  const native = (o: { bad?: string[]; links?: Record<string, string>; gone?: boolean; stuck?: boolean; mute?: boolean; muteAfter?: boolean; cutAfter?: "stop" | "timeout"; updateRc?: number; cfg?: Parameters<typeof testConfig>[0]; files?: Record<string, string> } = {}) => {
    const links = o.links ?? { [BIN]: OLD };
    let updated = false;
    let stop = false;
    const now = () => (!o.stuck && links[BIN] === OLD ? "2.1.0" : updated || (!o.stuck && links[BIN] === NEW) ? "2.2.0" : "2.1.0");
    const script: HostScript = { executables: [BIN, NEW, ...(o.gone ? [] : [OLD])], links, files: o.files, answers: { [`xattr -p com.apple.quarantine ${BIN}`]: NO_MARK, [CHECK.join(" ")]: { rc: 0, out: "" } } };
    return run(script, {
      cfg: { claudeCode: BIN, postUpgradeCheck: { "claude-code": CHECK }, notify: ["send-notice"], ...o.cfg },
      isStopping: () => stop,
      wrapExec: (inner) => async (argv, opts) => {
        const res = await inner(argv, opts);
        const line = argv.join(" ");
        if (line === `${BIN} update`) {
          updated = true;
          if (links[BIN] === OLD) links[BIN] = NEW;
          return { ...res, rc: o.updateRc ?? 0 };
        }
        if (line === `${BIN} --version` && updated && links[BIN] === OLD && o.cutAfter) {
          stop = o.cutAfter === "stop";
          return { ...res, rc: stop ? 143 : 124, out: "", ...(stop ? {} : { timedOut: true }) };
        }
        if (line === `${BIN} --version`) return (o.mute || (o.muteAfter && updated)) && now() === "2.1.0" ? { ...res, rc: 1, out: "" } : { ...res, rc: 0, out: `${now()} (Claude Code)\n` };
        if (line === CHECK.join(" ")) return { ...res, rc: (o.bad ?? ["2.2.0"]).includes(now()) ? 1 : 0 };
        return res;
      },
    }).then((r) => ({ ...r, link: links[BIN] }));
  };
  const relinks = (r: { writes: string[] }) => r.writes.filter((w) => w.startsWith("relink "));

  test("the link is put back, the check runs again, and the run is not failed", async () => {
    const r = await native();
    expect(r.link).toBe(OLD);
    expect(r.calls.filter((c) => c === CHECK.join(" "))).toHaveLength(2);
    expect(r.npm).toContain("claude-code: ROLLED BACK to 2.1.0 (check failed on 2.2.0)");
    expect(r.brew).not.toContain("check:claude-code");
    expect(r.rc).toBe(0);
    expect(r.log).toContain("post-upgrade check: claude-code rolled back to 2.1.0, check ok");
    expect(r.calls.some((c) => c.startsWith("send-notice") && c.includes("rolled back to 2.1.0"))).toBe(true);
  });

  test("a check that fails on the old version too: put back all the same, and FAILED", async () => {
    const r = await native({ bad: ["2.1.0", "2.2.0"] });
    expect(r.link).toBe(OLD);
    expect(r.npm).toContain("claude-code: FAILED (check, on 2.1.0)");
    expect(r.brew).toContain("check:claude-code");
    expect(r.rc).toBe(1);
  });

  test("an update that failed and left a bad version stays FAILED, and says what runs after going back", async () => {
    const r = await native({ updateRc: 1 });
    expect(r.link).toBe(OLD);
    expect(r.npm).toContain("claude-code: FAILED (rc=1, on 2.1.0)");
    expect(r.rc).toBe(1);
  });

  test("an update a run ended on before its check is checked by the next run, and gone back from", async () => {
    const path = "/state.test/claude-check-pending.json";
    const r = await native({ links: { [BIN]: NEW }, files: { [path]: JSON.stringify({ link: OLD, version: "2.1.0" }) } });
    expect(r.link).toBe(OLD);
    expect(r.npm).toContain("claude-code: ROLLED BACK to 2.1.0 (check failed on 2.2.0)");
    expect(r.files.has(path)).toBe(false);
  });

  test("a passing check leaves the link alone", async () => {
    const r = await native({ bad: [] });
    expect(r.link).toBe(NEW);
    expect(relinks(r)).toEqual([]);
  });

  for (const [what, o, why] of [
    ["a claude that is no link", { links: {} }, "is not a link"],
    ["an old version that is gone", { gone: true }, "the old version is gone"],
  ] as const) {
    test(`${what}: FAILED, nothing moved, and the log says there is no way back`, async () => {
      const r = await native({ ...o });
      expect(relinks(r)).toEqual([]);
      expect(r.brew).toContain("check:claude-code");
      expect(r.npm).toContain("claude-code: 2.2.0");
      expect(r.log.join("\n")).toContain(`claude-code no way back: `);
      expect(r.log.join("\n")).toContain(why);
    });
  }

  test("a link put back that does not bring the old version back is not called ROLLED BACK", async () => {
    const r = await native({ stuck: true });
    expect(r.npm).not.toContain("ROLLED BACK");
    expect(r.brew).toContain("check:claude-code");
    expect(r.log.join("\n")).toContain("claude-code no way back: the old version answers 2.2.0, so the link is on 2.2.0 again");
    expect(r.rc).toBe(1);
  });

  test("an old version that no longer answers after the relink: the link goes back to the new one, and the npm line is true", async () => {
    const r = await native({ muteAfter: true });
    expect(r.link).toBe(NEW);
    expect(r.npm).toContain("claude-code: 2.2.0");
    expect(r.rc).toBe(1);
  });

  for (const cut of ["stop", "timeout"] as const) {
    test(`a ${cut} while the old version is asked for its version: the link stays on it, and the check is still owed`, async () => {
      const r = await native({ cutAfter: cut });
      expect(r.link).toBe(OLD);
      expect(JSON.parse(r.files.get("/state.test/claude-check-pending.json")!)).toEqual({ link: OLD, version: "2.1.0" });
    });
  }

  test("an old version that did not answer --version is not gone back to: nothing could confirm it", async () => {
    const r = await native({ mute: true });
    expect(relinks(r)).toEqual([]);
    expect(r.npm).not.toContain("ROLLED BACK");
    expect(r.log.join("\n")).toContain("claude-code no way back: the old version did not answer --version");
  });

  test("the version gone back to is not reported as new", async () => {
    const path = "/state.test/new-versions-reported.json";
    const r = await native({ cfg: { newVersionsCommand: ["report-new"] }, files: { [path]: JSON.stringify({ entries: [], claudeCode: "2.1.0" }) } });
    expect(JSON.parse(r.files.get(path)!).claudeCode).toBe("2.1.0");
    expect(r.calls.some((c) => c.startsWith("report-new") && c.includes("2.2.0"))).toBe(false);
  });

  test("both lines are read back by the host summary parser", () => {
    for (const [part, version] of [["claude-code: ROLLED BACK to 2.1.0 (check failed on 2.2.0)", "2.1.0"], ["claude-code: FAILED (check, on 2.1.0)", "2.1.0"]] as const) {
      const s = parsePrevSummary(`=== hosta summary ===\n  brew: nothing to update\n  npm:  nothing to update; ${part}\n`, "hosta", "shadow")!;
      expect([s.npm.claudeCode, s.npm.unrecognized]).toEqual([version, []]);
    }
  });

  test("the real fs reads a link and repoints it, and says a plain file is no link", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relink-"));
    try {
      writeFileSync(join(dir, "a"), "a");
      writeFileSync(join(dir, "b"), "b");
      symlinkSync("b", join(dir, "claude"));
      expect([await realFs.readLink!(join(dir, "claude")), await realFs.readLink!(join(dir, "a"))]).toEqual(["b", undefined]);
      await realFs.relink!(join(dir, "claude"), "a");
      expect([readlinkSync(join(dir, "claude")), readFileSync(join(dir, "claude"), "utf8"), readdirSync(dir).sort()]).toEqual(["a", "a", ["a", "b", "claude"]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a cask put back after a failed check (OUP-776)", () => {
  const ROOM = "/brew/Caskroom/tfapp";
  const LINK = "/brew/bin/tfapp";
  const CHECK = ["/opt/x/bin/tfapp", "--version"];
  const MARKS = "/state.test/cask-rolled-back.json";
  /** brew upgrade moves the Caskroom to 1.6; the move of the kept folder brings 1.5 back. The check answers for the version there. */
  const cask = async (o: { bad?: string[]; files?: Record<string, string>; app?: boolean; completions?: boolean; dryRun?: boolean; upgradeFails?: boolean; marked?: boolean; unsettled?: boolean; markedAfter?: boolean; name?: string; stuckAfter?: number; stopOnOld?: boolean; unlocked?: boolean} = {}) => {
    const listings: Record<string, string[]> = { [ROOM]: [".metadata", o.unsettled ? "1.6" : "1.5"], "/brew/bin": ["tfapp"], ...(o.unsettled ? { "/state.test/cask-keep": ["tfapp"] } : {}) };
    const links = { [LINK]: `${ROOM}/${o.unsettled ? "1.6" : "1.5"}/tfapp` };
    let checked = false;
    let stop = false;
    const script: HostScript = {
      ...BREW, caskTaps: { tfapp: "homebrew/cask" }, lsof: [LSOF_NONE], listings, links,
      dirs: ["/state.test/cask-keep/tfapp/version", ROOM, `${ROOM}/.metadata`], executables: [],
      files: {
        [`${ROOM}/.metadata/INSTALL_RECEIPT.json`]: JSON.stringify({ uninstall_artifacts: [{ binary: ["tfapp"] }] }),
        // A record an earlier run left: 1.5 was kept over the upgrade to 1.6, and the run ended there.
        ...(o.unsettled ? { "/state.test/cask-keep/tfapp/record.json": JSON.stringify({ old: "1.5", links: [[LINK, "tfapp"]], completions: false, to: "1.6", name: o.name }) } : {}),
        ...(o.unsettled ? { [LINK]: "" } : {}),
        ...o.files,
      },
      ...(o.upgradeFails ? { upgradeRc: { "--cask --greedy tfapp": 124 } } : {}),
      caskArtifacts: { tfapp: o.app ? [{ app: ["X.app"] }] : [{ binary: ["tfapp"], target: LINK }, ...(o.completions ? [{ generate_completions_from_executable: ["tfapp"] }] : [])] },
      answers: { "find /brew/Caskroom/tfapp -name *.app -prune -o -type f -xattrname com.apple.quarantine -print0": o.marked ? { rc: 1, out: "", err: "find: no" } : { rc: 0, out: "" },
        "/usr/bin/diff -rq /state.test/cask-keep/tfapp/version /brew/Caskroom/tfapp/1.5": { rc: o.upgradeFails || o.unsettled ? 1 : 0, out: "" }, "xattr -p com.apple.quarantine /opt/x/bin/tfapp": { rc: 1, out: "", err: "xattr: No such xattr: com.apple.quarantine" } },
    };
    return run(script, {
      ownerLock: { take: async (path) => !(o.unlocked && path.endsWith("cask-keep.lock")), release: async () => {} },
      isStopping: () => stop,
      dryRun: o.dryRun,
      cfg: { postUpgradeCheck: { tfapp: CHECK }, notify: ["send-notice"], ...(o.stuckAfter ? { stuckAfter: o.stuckAfter } : {}) },
      wrapExec: (inner) => async (argv, opts) => {
        const res = await inner(argv, opts);
        const line = argv.join(" ");
        if (line === "brew upgrade --cask --greedy tfapp") {
          listings[ROOM] = [".metadata", "1.6"];
          links[LINK] = `${ROOM}/1.6/tfapp`;
        }
        if (line === "brew upgrade --cask --greedy tfapp" && o.upgradeFails) listings[ROOM] = [".metadata"];
        // The first-start marks cannot be read once the first check has run.
        if (o.markedAfter && checked && line.startsWith("find /brew/Caskroom/tfapp ")) return { ...res, rc: 1 };
        if (o.stopOnOld && checked && line === CHECK.join(" ")) {
          stop = true;
          return { ...res, rc: 143 };
        }
        if (line === CHECK.join(" ")) checked = true;
        if (line === CHECK.join(" ")) return { ...res, rc: (o.bad ?? ["1.6"]).some((v) => links[LINK]!.includes(`/${v}/`)) ? 1 : 0 };
        if (line === "/bin/rm -rf /state.test/cask-keep/tfapp") delete listings["/state.test/cask-keep" as keyof typeof listings];
        return res;
      },
    });
  };
  const upgrades = (r: { calls: string[] }) => r.calls.filter((c) => c.startsWith("brew upgrade --cask"));

  test("a failing check: put back, checked again, said as rolled back, not failed, and the version marked", async () => {
    const r = await cask();
    expect(r.calls.filter((c) => c === CHECK.join(" "))).toHaveLength(2);
    expect(r.writes).toContain(`relink ${LINK} ${ROOM}/1.5/tfapp`);
    expect(r.brew).toContain("casks ROLLED BACK: tfapp");
    expect(r.brew).not.toContain("casks upgraded");
    expect(r.brew).not.toContain("check:tfapp");
    expect(r.rc).toBe(0);
    expect(r.log).toContain("post-upgrade check: tfapp rolled back from 1.6 to 1.5, check ok");
    expect(JSON.parse(r.files.get(MARKS)!)).toEqual({ tfapp: "1.6" });
  });

  test("with generated completions: rolled back, and the log says which version they stay from", async () => {
    const r = await cask({ completions: true });
    expect(r.brew).toContain("casks ROLLED BACK: tfapp");
    expect(r.log).toContain("post-upgrade check: tfapp rolled back from 1.6 to 1.5, check ok; its shell completion files stay from 1.6");
    expect((await cask()).log).not.toContain("completion files");
  });

  test("a brew upgrade that was stopped with the old version gone: it is put back before the kept copy is removed", async () => {
    const r = await cask({ upgradeFails: true });
    const at = (start: string) => r.calls.findIndex((c) => c.startsWith(start));
    expect(at(`/bin/cp ${process.platform === "darwin" ? "-Rc" : "-Rp"} /state.test/cask-keep/tfapp/version `)).toBeGreaterThan(at("brew upgrade --cask"));
    expect(r.log).toContain("  tfapp: 1.5 is put back");
  });

  test("a check that never started rolls nothing back and holds nothing", async () => {
    const r = await cask({ marked: true });
    expect(r.calls.filter((c) => c === CHECK.join(" "))).toEqual([]);
    expect(r.brew).not.toContain("ROLLED BACK");
    expect(r.files.get(MARKS)).toBeUndefined();
    expect(r.log).toContain("post-upgrade check: tfapp not rolled back and not held: the check never started");
  });

  test("a cask an earlier run left unsettled, its new version failing the check: put back and held", async () => {
    const r = await cask({ unsettled: true });
    expect(r.log).toContain("cask tfapp: left unsettled by an earlier run; 1.5 is put back");
    expect(JSON.parse(r.files.get(MARKS)!)).toEqual({ tfapp: "1.6" });
    expect(upgrades(r)).toEqual([]);
  });

  test("a cask an earlier run left unsettled, its new version passing: kept as it is", async () => {
    const r = await cask({ unsettled: true, bad: [] });
    expect(r.log).toContain("cask tfapp: left unsettled by an earlier run; the installed version is kept, it passes its check");
    expect(r.calls).toContain("/bin/rm -rf /state.test/cask-keep/tfapp");
    expect(r.calls.some((c) => /^\/bin\/cp -R\w \/state\.test\/cask-keep/.test(c))).toBe(false);
  });

  test("a tap-qualified cask put back by the next run is held under the name the run upgrades it by", async () => {
    const r = await cask({ unsettled: true, name: "example/tf/tfapp" });
    // This fixture offers it as bare tfapp, so the same run takes it again; only the recovery's own mark is under test.
    expect(JSON.parse(r.files.get(MARKS)!)).toHaveProperty(["example/tf/tfapp"], "1.6");
  });

  test("a cask whose rollback is not finished is not upgraded, and the summary says so", async () => {
    const r = await cask({ unsettled: true, marked: true });
    expect(upgrades(r)).toEqual([]);
    expect(r.brew).toContain("casks held (rollback not finished): tfapp");
    const d = renderDigest({ host: "studio", date: "2026-11-03", log: `=== studio summary ===\n  brew: casks held (rollback not finished): tfapp\n  npm:  nothing to update\n` });
    expect(d).toContain("tfapp: putting back its old version did not finish; read the run log");
    expect(d).not.toContain("unrecognized");
  });

  test("a check that never starts on the old version is not said to fail there", async () => {
    const r = await cask({ markedAfter: true });
    expect(r.brew).toContain("casks ROLLED BACK: tfapp");
    expect(r.brew).not.toContain("check:tfapp");
    expect(r.calls.some((c) => c.startsWith("send-notice") && c.includes("whose check did not start"))).toBe(true);
    expect(r.files.get(MARKS)).toBeUndefined();
  });

  test("a stop during the check of the put-back cask says nothing about it, and the record stays", async () => {
    const r = await cask({ stopOnOld: true });
    expect(r.log).not.toContain("still FAILED");
    expect(r.brew).not.toContain("check:tfapp");
    expect(JSON.parse(r.files.get("/state.test/cask-keep/tfapp/record.json")!)).toMatchObject({ old: "1.5", failedCheck: true });
  });

  test("a run without the lock over the kept copies leaves the held versions as they are", async () => {
    const r = await cask({ unlocked: true, bad: [], files: { [MARKS]: JSON.stringify({ tfapp: "1.5.9" }) } });
    expect(JSON.parse(r.files.get(MARKS)!)).toEqual({ tfapp: "1.5.9" });
  });

  test("a held cask is not counted toward stuck", async () => {
    const r = await cask({ files: { [MARKS]: JSON.stringify({ tfapp: "1.6" }) }, stuckAfter: 1 });
    expect(r.files.get("/state.test/pending-state.tsv") ?? "").not.toContain("tfapp");
    expect(r.brew).not.toMatch(/STUCK:[^;]*tfapp/);
  });

  test("a check that fails on the old version too: put back and FAILED", async () => {
    const r = await cask({ bad: ["1.5", "1.6"] });
    expect(r.files.get(MARKS)).toBeUndefined();
    expect(r.brew).toContain("casks ROLLED BACK: tfapp");
    expect(r.brew).toContain("check:tfapp");
    expect(r.rc).toBe(1);
  });

  test("the marked version is not upgraded to again", async () => {
    const r = await cask({ files: { [MARKS]: JSON.stringify({ tfapp: "1.6" }) } });
    expect(upgrades(r)).toEqual([]);
    expect(r.brew).toContain("casks held (failed its check): tfapp");
    expect(r.rc).toBe(0);
  });

  test("a dry run names the marked version as held, not as one it would upgrade", async () => {
    const r = await cask({ dryRun: true, files: { [MARKS]: JSON.stringify({ tfapp: "1.6" }) } });
    expect(r.brew).toContain("would hold: tfapp (failed its check)");
  });

  test("a newer version than the marked one is taken, and the mark is gone", async () => {
    const r = await cask({ bad: [], files: { [MARKS]: JSON.stringify({ tfapp: "1.5.9", other: "2" }) } });
    expect(upgrades(r)).toHaveLength(1);
    expect(r.brew).toContain("casks upgraded: tfapp");
    expect(JSON.parse(r.files.get(MARKS)!)).toEqual({ other: "2" });
  });

  test("a cask that is not only binaries: upgraded as before, FAILED on its check, and the log says there is no way back", async () => {
    const r = await cask({ app: true });
    expect(r.brew).toContain("check:tfapp");
    expect(r.brew).toContain("casks upgraded: tfapp");
    expect(r.log).toContain("post-upgrade check: tfapp no way back: it has app, and only a cask of linked binaries can be put back");
  });

  test("the digest says who has to look, and the held one as held", () => {
    const d = renderDigest({ host: "studio", date: "2026-11-03", log: "=== studio summary ===\n  brew: casks ROLLED BACK: tfapp; casks held (failed its check): other\n  npm:  nothing to update\n" });
    expect(d).toContain("tfapp: its check failed after the upgrade, so the old version is back");
    expect(d).toContain("other: the newer version failed its check here; held until a later one");
    expect(d).not.toContain("unrecognized");
  });
});

describe("tap approval in the brew phase (port 03)", () => {
  for (const [rc, verdict] of [[0, "APPROVE (formula-only, prebuilt)"], [1, "FLAG (formula-only, prebuilt)"], [2, "n/a"]] as const) {
    test(`unapproved tap → advisory review (${verdict}), awaiting-approval note in the brew summary, Type A still upgraded`, async () => {
      const r = await run(BREW, { tb: fakeTypeB(rc), cfg: { approvedTapsFile: APPROVED } });
      expect(r.tb.seen).toContain("TBREVIEW wm example/wm suppress=1");
      expect(r.brew).toMatch(/^ {2}brew: FLAGGED — awaiting tap approval: example\/wm \(wm 0\.1\.0→0\.2\.0, review: /);
      expect(r.brew).toContain(`example/wm (wm 0.1.0→0.2.0, review: ${verdict})`);
      expect(r.brew).toContain("example/tf (tfapp 1.5→1.6, review: n/a (cask))");
      expect(r.brew).toContain(`approve a tap by adding it to ${APPROVED}`);
      expect(r.calls).toContain("brew upgrade good-a");
      expect(r.calls.some((c) => /^brew upgrade (\S+\/)?wm$/.test(c))).toBe(false);
      expect(r.calls).not.toContain("brew upgrade --cask --greedy tfapp");
      expect(r.log.filter((l) => /^\[notify\] .*awaiting tap approval/.test(l))).toHaveLength(1);
      expect(r.text).not.toContain("[notify] hosta Type B FLAG");
      expect(r.brew).toContain("upgraded: good-a");
    });
  }

  test("the config's reviewBudgetMs reaches the Type B review", async () => {
    const r = await run({ ...BREW, files: { [APPROVED]: `example/wm${T}*${T}2026-09-28${T}fixture\n` } }, { cfg: { approvedTapsFile: APPROVED, reviewBudgetMs: 45_678 } });
    expect(r.tb.budgets).toEqual([45_678]);
  });

  test("approved tap → the Type B path, upgraded on APPROVE, no awaiting-approval note for it", async () => {
    const r = await run({ ...BREW, files: { [APPROVED]: `example/wm${T}*${T}2026-09-28${T}fixture\n` } }, { cfg: { approvedTapsFile: APPROVED } });
    expect(r.tb.seen).toContain("TBREVIEW wm example/wm suppress=0");
    expect(r.calls).toContain("brew upgrade example/wm/wm");
    expect(r.brew).not.toContain("example/wm (wm");
    expect(r.brew).toContain("awaiting tap approval: example/tf (tfapp");
    expect(r.brew).toContain("upgraded: good-a wm");
  });

  test("brew info exiting non-zero for the formulae, as a batch and per name: none is Type A, even when it printed a tap", async () => {
    const printed = { rc: 1, out: JSON.stringify({ formulae: [{ name: "good-a", tap: "homebrew/core" }] }) };
    const r = await run({ ...BREW, answers: { "brew info --json=v2 good-a wm": printed, "brew info --json=v2 good-a": printed, "brew info --json=v2 wm": printed } });
    expect(r.text).toContain("WARNING: could not read formula tap data from brew for: good-a wm — treating them as unverified");
    expect(r.text).toContain("good-a(tap-unresolved)");
    expect(r.calls).not.toContain("brew upgrade good-a");
  });

  // One installed formula whose tap was removed makes brew fail the whole batch (rc 1, stdout empty).
  const ORPHAN: HostScript = {
    formulas: "gh other/gone/orph",
    verbose: ["gh (2.0) < 2.1", "other/gone/orph (1.0) < 1.1"].join("\n"),
    formulaTaps: { gh: "homebrew/core" },
    answers: {
      "brew info --json=v2 gh other/gone/orph": { rc: 1, out: "", err: "Error: No available formula with the name \"other/gone/orph\". Please tap it and then try again: brew tap other/gone" },
      "brew info --json=v2 other/gone/orph": { rc: 1, out: "", err: "Error: No available formula" },
      "brew tap": { rc: 0, out: "homebrew/core\nexample/wm\n" },
    },
  };
  test("brew info failing as a batch: retried per formula, so only the orphan is held, with its untapped tap", async () => {
    const r = await run(ORPHAN);
    expect(r.calls).toContain("brew info --json=v2 gh");
    expect(r.calls).toContain("brew upgrade gh");
    expect(r.calls.some((c) => /^brew upgrade .*orph/.test(c))).toBe(false);
    expect(r.text).toContain("Unknown tap: other/gone/orph(untapped:other/gone)");
    expect(r.brew).toContain("FLAGGED — awaiting tap approval: (untapped other/gone) (other/gone/orph 1.0→1.1, review: n/a)");
    expect(r.brew).toContain("upgraded: gh");
  });
  test("brew info printing unreadable JSON for the batch takes the same per-formula path", async () => {
    const r = await run({ ...ORPHAN, answers: { ...ORPHAN.answers, "brew info --json=v2 gh other/gone/orph": { rc: 0, out: "{not json" } } });
    expect(r.calls).toContain("brew upgrade gh");
    expect(r.brew).toContain("(untapped other/gone) (other/gone/orph 1.0→1.1, review: n/a)");
  });
  test("a formula failing on its own while its tap is still tapped keeps the generic unresolved reason", async () => {
    const r = await run({ ...ORPHAN, answers: { ...ORPHAN.answers, "brew tap": { rc: 0, out: "homebrew/core\nOther/Gone\n" } } });
    expect(r.calls).toContain("brew upgrade gh");
    expect(r.brew).toContain("(unresolved tap) (other/gone/orph 1.0→1.1, review: n/a)");
  });

  test("brew info exiting non-zero for the casks: a cask is unresolved, even when its tap was printed", async () => {
    const r = await run({ ...BREW, answers: { "brew info --json=v2 --cask tfapp": { rc: 1, out: JSON.stringify({ casks: [{ token: "tfapp", tap: "example/tf" }] }) } } });
    expect(r.text).toContain("tfapp(tap-unresolved)");
    expect(r.text).not.toContain("tfapp(example/tf)");
  });

  test("approved for another host only → still awaiting approval", async () => {
    const r = await run({ ...BREW, files: { [APPROVED]: `example/wm${T}hostn${T}2026-09-28${T}fixture\n` } }, { cfg: { approvedTapsFile: APPROVED } });
    expect(r.tb.seen).toContain("TBREVIEW wm example/wm suppress=1");
    expect(r.brew).toContain("example/wm (wm 0.1.0→0.2.0");
  });

  test("D: package tap 'example/work.ux' is not treated as approved example/workmux", async () => {
    const s = { ...BREW, formulaTaps: { "good-a": "homebrew/core", wm: "example/work.ux" } };
    const r = await run(s, { cfg: { typeBTaps: ["example/svc", "example/workmux"] } });
    expect(r.tb.seen).toContain("TBREVIEW wm example/work.ux suppress=1");
    expect(r.tb.seen).not.toContain("TBREVIEW wm example/work.ux suppress=0");
    expect(r.calls.some((c) => /^brew upgrade (\S+\/)?wm$/.test(c))).toBe(false);
  });

  test("dry run: Type B FLAGs and holds are logged, never notified, and nothing is changed", async () => {
    const files = { [APPROVED]: `example/wm${T}*${T}2026-09-28${T}fixture\n` };
    const r = await run({ ...BREW, files, formulas: "good-a wm openssl@3", verbose: `${BREW.verbose}\nopenssl@3 (3.6.3) < 4.0.0`, formulaTaps: { ...BREW.formulaTaps, "openssl@3": "homebrew/core" } }, {
      dryRun: true, tb: fakeTypeB(1), cfg: { approvedTapsFile: APPROVED, notify: ["send-notice"] },
    });
    expect(r.log).toContain("[dry-run — not notified] ⚠️ hosta Type B FLAG — wm");
    expect(r.log.some((l) => l.startsWith("[dry-run — not notified] ⚠️ hosta Type A — holding 1 pkg(s)"))).toBe(true);
    expect(r.log.some((l) => l.startsWith("[dry-run — not notified] ⚠️ hosta brew FLAGGED — awaiting tap approval"))).toBe(true);
    expect(r.text).not.toContain("[notify]");
    expect(r.calls.some((c) => c.startsWith("send-notice"))).toBe(false);
    // Nothing that changes the host: no HEAD fetch, upgrade, cleanup, restart or write. The one brew update refreshes tap metadata only (OUP-694).
    expect(r.calls.filter((c) => c === "brew update")).toHaveLength(1);
    expect(r.calls.filter((c) => /^brew (upgrade|cleanup|link|unlink)\b|--fetch-HEAD|launchctl|^sudo|^npm (update|install)|^spawn/.test(c))).toEqual([]);
    expect(r.writes).toEqual(["/state.test/freshness.json"]); // the freshness record is the one write a dry run makes
    expect(r.log).toContain("dry-run: would upgrade Type A formulas=[good-a] casks=[]");
    expect(r.plan.typeAUp).toEqual(["formula:good-a"]);
    expect(r.brew).toMatch(/^ {2}brew: FLAGGED — awaiting tap approval: example\/tf/);
  });
});

describe("stuck tracking in the run (port 04)", () => {
  const STATE = "/state.test/pending-state.tsv";

  test("pending query failure preserves the state file and marks the phase failed", async () => {
    const before = `brew${T}app=1.0${T}2${T}yesterday\n`;
    const r = await run({ files: { [STATE]: before }, rc: { "brew outdated --json=v2 --greedy-auto-updates --fetch-HEAD": 9 } });
    expect(r.files.get(STATE)).toBe(before);
    expect(r.writes).not.toContain(STATE);
    expect(r.brew).toContain("FAILED: pending-query");
    expect(r.rc).toBe(1);
  });

  test("a malformed pending answer is a failed query too, the state kept", async () => {
    const before = `brew${T}app=1.0${T}2${T}yesterday\n`;
    // rc 0 with no answer: not JSON, so a failed query, not "nothing pending".
    const r = await run({ files: { [STATE]: before }, rc: { "brew outdated --json=v2 --greedy-auto-updates --fetch-HEAD": 0 } });
    expect(r.files.get(STATE)).toBe(before);
    expect(r.brew).toContain("FAILED: pending-query");
  });

  test("successfully upgraded casks are not stuck", async () => {
    const r = await run({ lsof: [LSOF_NONE], casks: "app", caskTaps: { app: "homebrew/cask" }, verbose: "app (1.0) != 1.1" });
    expect(r.calls).toContain("brew upgrade --cask --greedy app");
    expect(r.brew).toContain("casks upgraded: app");
    expect(r.text).not.toContain("STUCK");
  });

  describe("OUP-563: a cask definition weaker than the last approved one is held", () => {
    const REC = "/state.test/cask-approved.json";
    const HEX = "a".repeat(64);
    const rec = (o: Record<string, { sha256: string; url: string }>) => JSON.stringify(o);
    const cask = (def: { sha256?: string; url?: string }, files: Record<string, string> = {}, extra: Partial<HostScript> = {}) =>
      run({ lsof: [LSOF_NONE], casks: "app", caskTaps: { app: "homebrew/cask" }, verbose: "app (1.0) != 1.1", caskDefs: { app: def }, files, ...extra });
    const upgraded = (r: Awaited<ReturnType<typeof cask>>) => r.calls.includes("brew upgrade --cask --greedy app");
    test("a hex sha256 that became :no_check holds the cask: not upgraded, the record keeps the old strength, the reason is named", async () => {
      // Fails on: the sha256 comparison of the cask change rule (cask-strength.ts): a definition that stopped being checked still landed.
      const r = await cask({ sha256: "no_check", url: "https://example.test/app.dmg" }, { [REC]: rec({ app: { sha256: "hex", url: "https" } }) });
      expect(upgraded(r)).toBe(false);
      expect(r.text).toContain("cask app: sha256 hex -> no_check");
      expect(JSON.parse(r.files.get(REC)!).app).toEqual({ sha256: "hex", url: "https" });
      expect(r.brew).toContain("FLAGGED");
    });
    test("an https url that became http holds the cask", async () => {
      // Fails on: the url comparison of the cask change rule (cask-strength.ts): a download that moved off https still landed.
      const r = await cask({ sha256: HEX, url: "http://example.test/app.dmg" }, { [REC]: rec({ app: { sha256: "hex", url: "https" } }) });
      expect(upgraded(r)).toBe(false);
      expect(r.text).toContain("cask app: url https -> http");
    });
    test("the same or a stronger definition lands and the record follows it", async () => {
      // Fails on: the record update after a landing (cask-strength.ts): a strengthened definition kept the old, weaker record.
      const r = await cask({ sha256: HEX, url: "https://example.test/app.dmg" }, { [REC]: rec({ app: { sha256: "no_check", url: "http" } }) });
      expect(upgraded(r)).toBe(true);
      expect(JSON.parse(r.files.get(REC)!).app).toEqual({ sha256: "hex", url: "https" });
    });
    test.each([
      ["a strong", { sha256: HEX, url: "https://example.test/app.dmg" }, { sha256: "hex", url: "https" }],
      ["an already weak", { sha256: "no_check", url: "http://example.test/app.dmg" }, { sha256: "no_check", url: "http" }],
    ])("first sight of %s cask records it and does not hold: there is nothing to be weaker than", async (_n, def, want) => {
      // Fails on: the first-sight branch (cask-strength.ts): a cask with no record was held or went unrecorded.
      const r = await cask(def);
      expect(upgraded(r)).toBe(true);
      expect(JSON.parse(r.files.get(REC)!).app).toEqual(want);
      expect(r.text).toContain("cask app: first seen, recorded");
    });
    test.each([
      ["unreadable", { failRead: [REC], files: { [REC]: "{}" } }],
      ["not JSON", { files: { [REC]: "{not json" } }],
      ["not an object of {sha256, url}", { files: { [REC]: JSON.stringify({ app: { sha256: 1, url: "https" } }) } }],
      ["a list", { files: { [REC]: "[]" } }],
    ])("a record that is %s holds every pending cask and is never overwritten", async (_n, extra) => {
      // Fails on: the fail-closed read of the record (cask-strength.ts): an unreadable record was read as empty and overwritten.
      const files = (extra as { files: Record<string, string> }).files;
      const r = await cask({ sha256: HEX, url: "https://example.test/app.dmg" }, files, extra as Partial<HostScript>);
      expect(upgraded(r)).toBe(false);
      expect(r.text).toContain("cask approved record");
      expect(r.files.get(REC)).toBe(files[REC]);
    });
    test("a definition brew did not print holds a cask that has a record, and a cask with no record lands as before", async () => {
      // Fails on: the unknown-definition branch (cask-strength.ts): a cask whose strength could not be read passed a comparison it could not make.
      const held = await cask({}, { [REC]: rec({ app: { sha256: "hex", url: "https" } }) });
      expect(upgraded(held)).toBe(false);
      const free = await cask({});
      expect(upgraded(free)).toBe(true);
      expect(free.files.has(REC)).toBe(false);
    });
    test("a held cask does not hold another: the other lands and is recorded", async () => {
      // Fails on: the per-cask hold (run-brew.ts): one weak cask stopped the whole cask phase.
      const r = await run({ lsof: [LSOF_NONE], casks: "app other", caskTaps: { app: "homebrew/cask", other: "homebrew/cask" }, verbose: "app (1.0) != 1.1\nother (1.0) != 1.1", caskDefs: { app: { sha256: "no_check", url: "https://e.test/a" }, other: { sha256: HEX, url: "https://e.test/o" } }, files: { [REC]: rec({ app: { sha256: "hex", url: "https" } }) } });
      expect(r.calls).not.toContain("brew upgrade --cask --greedy app");
      expect(r.calls.some((c) => c.startsWith("brew upgrade --cask --greedy") && c.endsWith("other"))).toBe(true);
      expect(JSON.parse(r.files.get(REC)!).other).toEqual({ sha256: "hex", url: "https" });
      expect(JSON.parse(r.files.get(REC)!).app).toEqual({ sha256: "hex", url: "https" });
    });
    describe("installed casks that are not outdated are seeded, so the first update of a cask is compared too", () => {
      const strong = { sha256: HEX, url: "https://e.test/a" };
      const seedRun = (installed: Record<string, { tap: string; sha256?: string; url?: string }>, files: Record<string, string> = {}, o: { dryRun?: boolean } = {}, extra: Partial<HostScript> = {}) =>
        run({ lsof: [LSOF_NONE], casks: "", installedCasks: installed, files, ...extra }, o);
      test("a cask seeded in one run and outdated with a weaker definition in the next is held", async () => {
        // Fails on: the seed of installed casks (cask-strength.ts, run-brew.ts): the first update of a cask read as a first sight and landed unchecked.
        const one = await seedRun({ app: { tap: "homebrew/cask", ...strong } });
        expect(JSON.parse(one.files.get(REC)!).app).toEqual({ sha256: "hex", url: "https" });
        const two = await cask({ sha256: "no_check", url: "https://e.test/a" }, Object.fromEntries(one.files));
        expect(upgraded(two)).toBe(false);
        expect(two.text).toContain("cask app: sha256 hex -> no_check");
      });
      test("seeding never moves an existing record: a stronger record stays, and only an official-tap cask is seeded", async () => {
        // Fails on: the seed guard on an existing record or on the tap (cask-strength.ts, run-brew.ts): a weak definition lowered the record, or a third-party cask was recorded.
        const r = await seedRun({ app: { tap: "homebrew/cask", sha256: "no_check", url: "https://e.test/a" }, other: { tap: "example/tf", ...strong }, fresh: { tap: "homebrew/cask", ...strong } }, { [REC]: rec({ app: { sha256: "hex", url: "https" } }) });
        const got = JSON.parse(r.files.get(REC)!);
        expect(got.app).toEqual({ sha256: "hex", url: "https" });
        expect(got.fresh).toEqual({ sha256: "hex", url: "https" });
        expect(got.other).toBeUndefined();
      });
      test("an outdated cask with no seed still records at first sight", async () => {
        // Fails on: the first-sight branch when seeds exist (cask-strength.ts): an installed-and-outdated cask was seeded as weak or skipped.
        const r = await cask({ sha256: "no_check", url: "https://e.test/a" }, {}, { installedCasks: { app: { tap: "homebrew/cask", sha256: "no_check", url: "https://e.test/a", outdated: true } } });
        expect(upgraded(r)).toBe(true);
        expect(JSON.parse(r.files.get(REC)!).app).toEqual({ sha256: "no_check", url: "https" });
      });
      test("a dry run seeds nothing and says it would record; a bad record is not seeded over", async () => {
        // Fails on: the dry-run and fail-closed guards of the seed (cask-strength.ts, run-brew.ts): a dry run or an unreadable record was written.
        const dry = await seedRun({ app: { tap: "homebrew/cask", ...strong } }, {}, { dryRun: true });
        expect(dry.writes.filter((w) => w === REC)).toEqual([]);
        expect(dry.text).toContain("would record");
        expect(dry.text).not.toContain("recorded");
        const bad = await seedRun({ app: { tap: "homebrew/cask", ...strong } }, { [REC]: "{not json" });
        expect(bad.files.get(REC)).toBe("{not json");
      });
    });
    test("a dry run says it would hold and writes nothing", async () => {
      // Fails on: the dry-run guard on the record write (cask-strength.ts): a dry run recorded a strength.
      const r = await run({ lsof: [LSOF_NONE], casks: "app fresh", caskTaps: { app: "homebrew/cask", fresh: "homebrew/cask" }, verbose: "app (1.0) != 1.1\nfresh (1.0) != 1.1", caskDefs: { app: { sha256: "no_check", url: "https://e.test/a" }, fresh: { sha256: HEX, url: "https://e.test/f" } }, files: { [REC]: rec({ app: { sha256: "hex", url: "https" } }) } }, { dryRun: true });
      expect(r.text).toContain("cask app: sha256 hex -> no_check");
      expect(r.text).toContain("cask fresh: first seen, would record");
      expect(r.writes.filter((w) => w === REC)).toEqual([]);
    });
  });

  describe("heldByDesign matches the exact name brew prints", () => {
    const go = (names: string, entries: string[], seed: string) =>
      run({ formulas: names, verbose: names.split(" ").map((n) => `${n} (1.0) < 1.1`).join("\n"), formulaTaps: Object.fromEntries(names.split(" ").map((n) => [n, "homebrew/core"])), upgradeRc: Object.fromEntries(names.split(" ").map((n) => [n, 1])), files: { [STATE]: seed } }, { cfg: { heldByDesign: entries, stuckAfter: 3 } });
    test("a listed package is logged as held, never counted as stuck, and its old row clears; another keeps counting", async () => {
      const r = await go("example/tap/head-tool other", ["example/tap/head-tool"], `brew${T}example/tap/head-tool=9.9${T}7${T}2026-10-01\nbrew${T}other=9.9${T}2${T}2026-10-20\n`);
      expect(r.text).toContain("held by design (not counted as stuck): example/tap/head-tool=9.9");
      expect(r.brew).not.toContain("head-tool=9.9(");
      expect(r.brew).toContain("other=9.9(3 runs, since 2026-10-20)");
      expect(r.files.get(STATE)).toBe(`brew${T}other=9.9${T}3${T}2026-10-20\n`);
    });
    test("a tap-qualified entry does not drop another tap's package of the same short name", async () => {
      const r = await go("other/tap/head-tool", ["example/tap/head-tool"], "");
      expect(r.text).not.toContain("held by design");
      expect(r.files.get(STATE)).toBe(`brew${T}other/tap/head-tool=9.9${T}1${T}2026-10-22\n`);
    });
    test("a dry run tracks and logs nothing about it", async () => {
      const r = await run({ formulas: "head-tool", verbose: "head-tool (1.0) < 1.1", formulaTaps: { "head-tool": "homebrew/core" } }, { cfg: { heldByDesign: ["head-tool"] }, dryRun: true });
      expect(r.text).not.toContain("held by design");
    });
    test("a bare entry does not drop a tap-qualified package, only a bare name", async () => {
      const q = await go("example/tap/head-tool", ["head-tool"], "");
      expect(q.text).not.toContain("held by design");
      const bare = await go("head-tool", ["head-tool"], "");
      expect(bare.text).toContain("held by design (not counted as stuck): head-tool=9.9");
      expect(bare.files.get(STATE) ?? "").not.toContain("head-tool");
    });
  });
  test("a cask that fails to upgrade is FAILED and counted toward stuck", async () => {
    const r = await run({ lsof: [LSOF_NONE], casks: "app", caskTaps: { app: "homebrew/cask" }, verbose: "app (1.0) != 1.1", upgradeRc: { "--cask --greedy app": 1 } });
    expect(r.brew).toMatch(/^ {2}brew: FAILED: app; .*casks FAILED: app; STUCK: app=9\.9\(1 runs, since 2026-10-22\)/);
    expect(r.files.get(STATE)).toBe(`brew${T}app=9.9${T}1${T}2026-10-22\n`);
    expect(r.rc).toBe(1);
  });

  test("a whole run: only brew linkage gets HOMEBREW_DEV_CMD_RUN=1 (a developer command: without it brew turns its developer mode on for good); no brew call gets HOMEBREW_DEVELOPER, no other brew call either", async () => {
    const h = fakeHost({ formulas: "good-a", verbose: "good-a (1) < 2", lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nlaunchd 1 root txt REG 1,4 1 2 /sbin/launchd\n"] });
    const dev: string[] = [];
    const exec: typeof h.exec = async (argv, o) => {
      if (argv[0] === "brew") dev.push(`${argv[1]}=${o?.env?.HOMEBREW_DEVELOPER !== undefined ? "DEVELOPER" : (o?.env?.HOMEBREW_DEV_CMD_RUN ?? "-")}`);
      return h.exec(argv, o);
    };
    const parent = [process.env.HOMEBREW_DEV_CMD_RUN, process.env.HOMEBREW_DEVELOPER];
    await applyHost(testConfig(), exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB });
    expect([process.env.HOMEBREW_DEV_CMD_RUN, process.env.HOMEBREW_DEVELOPER]).toEqual(parent);
    expect(dev).toContain("linkage=1");
    expect(dev.filter((d) => !d.startsWith("linkage=")).every((d) => d.endsWith("=-"))).toBe(true);
    expect(dev.length).toBeGreaterThan(3);
  });
  test("an unreadable state file is kept and reported, never read as empty", async () => {
    const h = fakeHost({ lsof: [LSOF_NONE], casks: "app", caskTaps: { app: "homebrew/cask" }, verbose: "app (1.0) != 1.1", dirs: [STATE] });
    const res = await applyHost(testConfig(), h.exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB });
    expect(brewLine(res.summary)).toMatch(/^ {2}brew: FAILED: stuck-state-unreadable; /);
    expect(h.writes).not.toContain(STATE);
    expect(res.rc).toBe(1);
  });

  test("plan record: a Type A cask is recorded as would-upgrade, and a sensitive major cask as held, under the cask kind", async () => {
    const r = await run(
      { casks: "good-c git", verbose: "good-c (1.0) != 1.1\ngit (1.0) != 3.0", caskTaps: { "good-c": "homebrew/cask", git: "homebrew/cask" }, lsof: [LSOF_NONE] },
      { dryRun: true },
    );
    expect(r.plan.typeAUp).toEqual(["cask:good-c"]);
    expect(r.plan.typeAHeld).toEqual(["cask:git"]);
  });
  test("plan record: a cask pinned in pins.json is held under its own kind, beside a formula of the same name that upgrades", async () => {
    const r = await run({
      formulas: "twin", casks: "twin", verbose: "twin (1.0) < 1.1",
      formulaTaps: { twin: "homebrew/core" }, caskTaps: { twin: "homebrew/cask" },
      pinFiles: [{ repo: "example-repo", path: "/repos.test/example-repo/pins.json", text: '{"cask":{"twin":"1.0"}}' }],
    });
    expect(r.log).toContain("  holding twin (pinned: example-repo)");
    expect(r.plan.holds).toEqual({ "cask:twin": "pinned: example-repo" });
  });
  test("pinned and excluded packages are held, reported, and never count as stuck", async () => {
    const r = await run({
      formulas: "duckdb good-a", casks: "big", verbose: "duckdb (1.5.5) < 2.0.0\ngood-a (1.0) < 1.1\nbig (1) != 2",
      formulaTaps: { duckdb: "homebrew/core", "good-a": "homebrew/core" }, caskTaps: { big: "homebrew/cask" },
      pinFiles: [{ repo: "example-repo", path: "/repos.test/example-repo/pins.json", text: '{"brew":{"duckdb":"1.5.5"}}' }],
    }, { cfg: { caskExclude: ["big"] } });
    expect(r.calls).not.toContain("brew upgrade duckdb");
    expect(r.log).toContain("  holding duckdb (pinned: example-repo)");
    expect(r.plan.holds).toEqual({ "formula:duckdb": "pinned: example-repo" });
    expect(r.log.some((l) => l.startsWith("  excluding big (CASK_EXCLUDE"))).toBe(true);
    expect(r.brew).toContain("PINNED: duckdb(example-repo)");
    expect(r.brew).not.toContain("STUCK");
    expect(r.log.find((l) => l.includes("duckdb (1.5.5)"))).toBeUndefined();
  });
});

test("a tap-qualified excluded cask is matched on its last segment and kept out of the review table", async () => {
  const r = await run({ lsof: [LSOF_NONE], casks: "example/tf/big app", caskTaps: { app: "homebrew/cask" }, verbose: "example/tf/big (1) != 2\napp (1.0) != 1.1" }, { cfg: { caskExclude: ["big"] } });
  expect(r.log.some((l) => l.startsWith("  excluding example/tf/big (CASK_EXCLUDE"))).toBe(true);
  expect(r.log.some((l) => l.startsWith("example/tf/big ("))).toBe(false);
  expect(r.calls).toContain("brew upgrade --cask --greedy app");
});

test("a cask exclusion does not hide a formula of the same name from the review table or the version record", async () => {
  const r = await run({ formulas: "big", verbose: "big (1.0) < 1.1", formulaTaps: { big: "homebrew/core" }, upgradeRc: { big: 1 }, lsof: [LSOF_NONE] }, { cfg: { caskExclude: ["big"] } });
  expect(r.log.some((l) => l.startsWith("big (1.0) < 1.1"))).toBe(true);
  // The version record: the formula's pending row is written, the cask exclusion does not hide it.
  const rows = (r.files.get("/state.test/pending-state.tsv") ?? "").split("\n").filter(Boolean);
  expect(rows.some((l) => l.startsWith(`brew\tbig=`))).toBe(true);
});

describe("a cask exclusion reaches only the casks lane of stuck tracking", () => {
  const STATE = "/state.test/pending-state.tsv";
  const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ngood-a 77 u txt REG 1,4 1 2 /brew/Cellar/good-a/1.0/bin/good-a\n";
  const KEG: HostScript = {
    formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" },
    dirs: ["/brew/Cellar"], lsof: [lsof], ps: { "77": { comm: "good-a", ppid: "1" } },
  };
  const kegRows = (r: { files: Map<string, string> }) => (r.files.get(STATE) ?? "").split("\n").filter((l) => l.startsWith("stale-keg\tgood-a\t"));
  test("control: a stale keg of a formula is counted in the stale-keg lane", async () => {
    const r = await run(KEG, { cfg: { stuckAfter: 1 } });
    expect(kegRows(r)).toHaveLength(1);
  });
  test("a stale keg of a formula named like an excluded cask is still counted", async () => {
    const r = await run(KEG, { cfg: { stuckAfter: 1, caskExclude: ["good-a"] } });
    expect(kegRows(r)).toHaveLength(1);
  });
  test("a cask with an excluded name stays out of the brew lane", async () => {
    const r = await run({ casks: "big", caskTaps: { big: "homebrew/cask" }, verbose: "big (1) != 2", upgradeRc: { big: 1 }, lsof: [LSOF_NONE] }, { cfg: { stuckAfter: 1, caskExclude: ["big"] } });
    expect((r.files.get(STATE) ?? "").split("\n").some((l) => l.startsWith("brew\tbig="))).toBe(false);
    expect(r.brew).not.toContain("STUCK");
  });
});

describe("the cask phase and Gatekeeper (port 06)", () => {
  test("snapshot before the upgrade, release then check after it", async () => {
    const h = fakeHost({ lsof: [LSOF_NONE], casks: "app other", caskTaps: { app: "homebrew/cask", other: "homebrew/cask" }, verbose: "app (1.0) != 1.1\nother (2) != 3", sudoCasks: ["other"] });
    const prior = { prior: "ok" as const, team: "TEAMAAAAAA" };
    const gk: GkOps = {
      snapshot: async (c) => (h.calls.push(`gk snapshot ${c}`), prior),
      release: async (c, p) => (h.calls.push(`gk release ${c} ${p.prior} ${p.team}`), [`  ${c}: Gatekeeper — released 1 file(s), notarized ${p.team}`]),
      check: async (c) => (h.calls.push(`gk check ${c}`), { note: `${c}: 1 unapproved`, log: [] }),
    };
    const res = await applyHost(testConfig(), h.exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB, gk });
    const seq = h.calls.filter((c) => c.startsWith("gk ") || c.startsWith("brew upgrade --cask"));
    expect(seq).toEqual(["gk snapshot app", "brew upgrade --cask --greedy app", "gk release app ok TEAMAAAAAA", "gk check app"]);
    expect(brewLine(res.summary)).toContain("casks upgraded: app; casks need sudo: other; GATEKEEPER pending: app: 1 unapproved");
    expect(res.log).toContain("  app: Gatekeeper — released 1 file(s), notarized TEAMAAAAAA");
  });

  test("a failed cask upgrade gets no release and no check", async () => {
    const h = fakeHost({ lsof: [LSOF_NONE], casks: "app", caskTaps: { app: "homebrew/cask" }, verbose: "app (1.0) != 1.1", upgradeRc: { "--cask --greedy app": 1 } });
    const gk: GkOps = {
      snapshot: async (c) => (h.calls.push(`gk snapshot ${c}`), { prior: "ok", team: "T" }),
      release: async (c) => (h.calls.push(`gk release ${c}`), []),
      check: async (c) => (h.calls.push(`gk check ${c}`), { note: "", log: [] }),
    };
    await applyHost(testConfig(), h.exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB, gk });
    expect(h.calls.filter((c) => c.startsWith("gk "))).toEqual(["gk snapshot app"]);
  });
});

describe("waiting is not stuck: exact names, by kind (never matched by a shared short name)", () => {
  const STATE = "/state.test/pending-state.tsv";
  const UNREAD = fakeTypeB(1, "formula-only, prebuilt", true);
  const tbFiles = { [APPROVED]: `example/wm${T}*${T}2026-09-28${T}fixture\n` };
  const RUNNING = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ngcloud 55 u txt REG 1,4 1 2 /brew/Caskroom/docker/1.0/bin/gcloud\n";
  test("an unreadable Type B formula is never counted as stuck, its old row clears through the stuck step, and the summary says so", async () => {
    const seed = `brew${T}example/wm/wm=9.9${T}9${T}2026-10-01\n`;
    const r = await run({ files: { ...tbFiles, [STATE]: seed }, formulas: "example/wm/wm", verbose: "example/wm/wm (0.1.0) < 0.2.0", formulaTaps: { "example/wm/wm": "example/wm" } }, { tb: UNREAD, cfg: { approvedTapsFile: APPROVED, stuckAfter: 3 } });
    expect(r.brew).toContain("held, reviewer cannot read the formula: example/wm/wm");
    expect(r.brew).not.toContain("STUCK");
    expect(r.text).toContain("waiting, not stuck (a process is running from it, or the reviewer cannot read the formula): example/wm/wm=9.9");
    expect(r.files.get(STATE) ?? "").not.toContain("wm=9.9");
  });
  test("it exempts neither another tap's formula, a core formula, nor a cask of the same short name", async () => {
    const r = await run({
      files: tbFiles, formulas: "example/wm/wm other/tap/wm wm", casks: "wm", caskTaps: { wm: "homebrew/cask" },
      verbose: "example/wm/wm (0.1.0) < 0.2.0\nother/tap/wm (1) < 2\nwm (1) < 2\nwm (1) != 2", formulaTaps: { "example/wm/wm": "example/wm", "other/tap/wm": "homebrew/core", wm: "homebrew/core" },
      upgradeRc: { "other/tap/wm": 1, wm: 1, "--cask --greedy wm": 1 }, sudoCasks: ["wm"],
    }, { tb: UNREAD, cfg: { approvedTapsFile: APPROVED, stuckAfter: 1 } });
    const state = r.files.get(STATE) ?? "";
    expect(state).not.toContain("example/wm/wm=");
    expect(state).toContain(`brew${T}other/tap/wm=9.9${T}1`);
    expect(state).toContain(`brew${T}wm=9.9${T}1`);
    expect(state.split("\n").filter((l) => l.startsWith(`brew${T}wm=`))).toHaveLength(2);
  });
  test("a running cask exempts neither a formula nor another cask of the same name; a cask held for sudo or one that failed is tracked", async () => {
    const r = await run({
      formulas: "docker", casks: "docker sudoapp", caskTaps: { docker: "homebrew/cask", sudoapp: "homebrew/cask" }, formulaTaps: { docker: "homebrew/core" },
      verbose: "docker (1) < 2\ndocker (1) != 2\nsudoapp (1) != 2", upgradeRc: { docker: 1 }, sudoCasks: ["sudoapp"], lsof: [RUNNING, LSOF_NONE],
    }, { cfg: { stuckAfter: 1 } });
    const lines = (r.files.get(STATE) ?? "").split("\n").filter(Boolean);
    expect(lines.filter((l) => l.startsWith(`brew${T}docker=`))).toHaveLength(1);
    expect(r.brew).toContain("casks held (running): docker");
    expect(lines.some((l) => l.startsWith(`brew${T}sudoapp=`))).toBe(true);
  });
});

describe("a cask with a running process is deferred (oupdate#4)", () => {
  const RUN = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ngcloud 55 u txt REG 1,4 1 2 /brew/Caskroom/app/1.0/bin/gcloud\n";
  const base = { casks: "app other", caskTaps: { app: "homebrew/cask", other: "homebrew/cask" }, verbose: "app (1.0) != 1.1\nother (2) != 3" };
  test("it is not upgraded this run, is logged with the reason, is reported as waiting (not counted as stuck), and the rest carry on", async () => {
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE] });
    expect(r.calls).not.toContain("brew upgrade --cask --greedy app");
    expect(r.calls).toContain("brew upgrade --cask --greedy other");
    expect(r.text).toContain("app: deferred — a process is running from it (pid 55)");
    expect(r.brew).toContain("casks held (running): app");
    expect(r.brew).toContain("casks upgraded: other");
    expect(r.files.get("/state.test/pending-state.tsv") ?? "").not.toContain("app=9.9");
    expect(r.text).toContain("waiting, not stuck (a process is running from it, or the reviewer cannot read the formula): app=9.9");
  });
  test("a running app with a space in its name holds its cask (lsof's NAME read whole)", async () => {
    const spaced = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nMy 77 u txt REG 1,4 1 2 /Applications/My App.app/Contents/MacOS/My App\n";
    const r = await run({ ...base, caskApps: { app: ["My App.app"] }, lsof: [spaced, "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nlaunchd 1 root txt REG 1,4 1 2 /sbin/launchd\n"] });
    expect(r.calls).not.toContain("brew upgrade --cask --greedy app");
    expect(r.text).toContain("app: deferred — a process is running from it (pid 77)");
    expect(r.brew).toContain("casks held (running): app");
  });
  test("a cask held only because a process runs from it is never counted as stuck, and its old row clears", async () => {
    const seed = `brew${T}app=9.9${T}9${T}2026-10-01\n`;
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE], files: { "/state.test/pending-state.tsv": seed } }, { cfg: { stuckAfter: 3 } });
    expect(r.brew).toContain("casks held (running): app");
    expect(r.brew).not.toContain("STUCK");
    expect(r.files.get("/state.test/pending-state.tsv") ?? "").not.toContain("app=9.9");
  });
  test.each([["lsof fails", undefined, "lsof exited non-zero"], ["lsof prints nothing at all", [""], "lsof returned nothing"]] as const)("%s: no cask is upgraded (fail closed), each is FAILED with the reason", async (_n, lsof, why) => {
    const r = await run({ ...base, ...(lsof ? { lsof: [...lsof] } : {}) }, { cfg: { stuckAfter: 1 } });
    expect(r.calls.some((c) => c.startsWith("brew upgrade --cask"))).toBe(false);
    expect(r.text).toContain(`app: not upgraded — the processes running from it could not be read (${why}); retried next run`);
    expect(r.text).toContain(`other: not upgraded — the processes running from it could not be read (${why}); retried next run`);
    expect(r.brew).toContain("FAILED: cask-processes:app cask-processes:other");
    expect(r.brew).not.toContain("casks held (running)");
    // One notice for both (notify is not configured here: logged as its first line).
    expect(r.text.split("\n").filter((l) => l.includes("[notify] ⚠️ hosta casks not upgraded: running processes unreadable"))).toHaveLength(1);
  });
  test("brew info for a cask exiting non-zero: that cask is not upgraded (sudo need unknown), FAILED with its name, the rest carry on", async () => {
    const r = await run({ ...base, lsof: [LSOF_NONE, LSOF_NONE], answers: { "brew info --json=v2 --cask app": { rc: 1, out: "" } } });
    expect(r.calls).not.toContain("brew upgrade --cask --greedy app");
    expect(r.calls).toContain("brew upgrade --cask --greedy other");
    expect(r.text).toContain("app: not upgraded — brew info exited 1, so whether it needs sudo is unknown; retried next run");
    expect(r.brew).toContain("FAILED: cask-info:app");
  });
  test("brew info for a cask exiting 0 with output that is not JSON: that cask is not upgraded, FAILED with its name", async () => {
    const r = await run({ ...base, lsof: [LSOF_NONE, LSOF_NONE], answers: { "brew info --json=v2 --cask app": { rc: 0, out: "not json at all\n" } } });
    expect(r.calls).not.toContain("brew upgrade --cask --greedy app");
    expect(r.text).toContain("app: not upgraded — brew info printed no readable data, so whether it needs sudo is unknown; retried next run");
    expect(r.brew).toContain("FAILED: cask-info:app");
  });
  test("brew --caskroom exiting non-zero (even printing a path): no cask is upgraded, FAILED with the reason", async () => {
    const r = await run({ ...base, lsof: [LSOF_NONE], answers: { "brew --caskroom": { rc: 1, out: "/wrong/Caskroom\n" } } });
    expect(r.calls.some((c) => c.startsWith("brew upgrade --cask"))).toBe(false);
    expect(r.text).toContain("app: not upgraded — the processes running from it could not be read (brew --caskroom exited 1); retried next run");
    expect(r.brew).toContain("FAILED: cask-processes:app cask-processes:other");
  });
  test("lsof exiting 0 with output that is not lsof's (no COMMAND header): no cask is upgraded", async () => {
    const r = await run({ ...base, lsof: ["something else entirely\n"] });
    expect(r.calls.some((c) => c.startsWith("brew upgrade --cask"))).toBe(false);
    expect(r.text).toContain("app: not upgraded — the processes running from it could not be read (lsof printed no COMMAND header); retried next run");
  });
  test("lsof fails and an inPlaceCasks cask's upgrade then fails: the line before it says attempting, and FAILED follows", async () => {
    const r = await run({ ...base, upgradeRc: { "--cask --greedy app": 1 } }, { cfg: { inPlaceCasks: ["app"] } });
    expect(r.text).toContain("app: the processes running from it could not be read (lsof exited non-zero); process check skipped (inPlaceCasks), attempting the upgrade");
    expect(r.text).toContain("app: upgrade FAILED");
    expect(r.text).not.toContain("upgraded anyway");
  });
  test("lsof listing other processes and none from the cask: a complete scan, the casks upgrade", async () => {
    const r = await run({ ...base, lsof: [LSOF_NONE] });
    expect(r.calls).toContain("brew upgrade --cask --greedy app");
    expect(r.brew).not.toContain("cask-processes");
  });
  test.each([
    ["lsof listed no process (its header alone)", [LSOF_HEADER], "lsof listed no process"],
    ["lsof printed something on stderr", [{ out: LSOF_NONE, err: "lsof: WARNING: can't stat() nfs file system /mnt/x\n" }], "lsof printed something on stderr"],
    ["lsof's last line cut off", [`${LSOF_NONE}gcloud 55 u txt REG`], "lsof printed a cut-off last line"],
    ["a row that is not lsof's", [`${LSOF_NONE}not a row\n`], "lsof printed a row that is not lsof's"],
    ["a short row with a numeric pid", [`${LSOF_HEADER}worker 10 u txt REG\n`], "lsof printed a row that is not lsof's"],
    ["a whole row with a pid that is not a number", [`${LSOF_HEADER}worker bogus u txt REG 1,4 1 2 /usr/bin/worker\n`], "lsof printed a row that is not lsof's"],
  ] as const)("a partial scan (%s): no cask is upgraded, FAILED with the reason", async (_n, lsof, why) => {
    const r = await run({ ...base, lsof: [...lsof] });
    expect(r.calls.some((c) => c.startsWith("brew upgrade --cask"))).toBe(false);
    expect(r.text).toContain(`app: not upgraded — the processes running from it could not be read (${why}); retried next run`);
    expect(r.brew).toContain("FAILED: cask-processes:app cask-processes:other");
  });
  test("a partial scan and an inPlaceCasks cask: tried, its skipped check said before the attempt", async () => {
    const r = await run({ ...base, lsof: [{ out: LSOF_NONE, err: "lsof: WARNING: x\n" }] }, { cfg: { inPlaceCasks: ["app"] } });
    expect(r.calls).toContain("brew upgrade --cask --greedy app");
    expect(r.text).toContain("app: the processes running from it could not be read (lsof printed something on stderr); process check skipped (inPlaceCasks), attempting the upgrade");
  });
  test("a cask held because lsof fails is counted toward stuck run after run, and a clean run clears it", async () => {
    const STUCK = "/state.test/pending-state.tsv";
    const one = await run({ ...base }, { cfg: { stuckAfter: 3 } });
    expect(one.files.get(STUCK) ?? "").toContain(`brew${T}app=9.9${T}1`);
    const two = await run({ ...base, files: { [STUCK]: one.files.get(STUCK)! } }, { cfg: { stuckAfter: 3 } });
    expect(two.files.get(STUCK) ?? "").toContain(`brew${T}app=9.9${T}2`);
    // Still outdated, now with a clean scan: upgraded, and its row clears.
    const clean = await run({ ...base, lsof: [LSOF_NONE], files: { [STUCK]: two.files.get(STUCK)! } }, { cfg: { stuckAfter: 3 } });
    expect(clean.calls).toContain("brew upgrade --cask --greedy app");
    expect(clean.files.get(STUCK) ?? "").not.toContain("app=9.9");
  });
  test("lsof fails: a cask in inPlaceCasks still upgrades (it upgrades with processes running anyway) and says the check was skipped before it tries; an unlisted one does not", async () => {
    const r = await run(base, { cfg: { inPlaceCasks: ["app"] } });
    expect(r.calls).toContain("brew upgrade --cask --greedy app");
    expect(r.calls).not.toContain("brew upgrade --cask --greedy other");
    expect(r.text).toContain("app: the processes running from it could not be read (lsof exited non-zero); process check skipped (inPlaceCasks), attempting the upgrade");
    expect(r.brew).toContain("casks upgraded: app");
    expect(r.brew).toContain("FAILED: cask-processes:other");
  });
  test("a cask in inPlaceCasks is upgraded despite a running process, and the pids on the old build are logged", async () => {
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE] }, { cfg: { inPlaceCasks: ["app"] } });
    expect(r.calls).toContain("brew upgrade --cask --greedy app");
    expect(r.text).toContain("app: pids 55 keep running the old build (inPlaceCasks)");
    expect(r.brew).not.toContain("casks held (running): app");
    expect(r.brew).toContain("casks upgraded: app");
  });
  test("a listed cask with no running process takes the normal path: no in-place line", async () => {
    const r = await run({ ...base, lsof: [LSOF_NONE, LSOF_NONE] }, { cfg: { inPlaceCasks: ["app"] } });
    expect(r.calls).toContain("brew upgrade --cask --greedy app");
    expect(r.text).not.toContain("keep running the old build");
  });
  test("an unlisted cask stays held while another cask is listed", async () => {
    const both = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ngcloud 55 u txt REG 1,4 1 2 /brew/Caskroom/app/1.0/bin/gcloud\ngcloud 56 u txt REG 1,4 1 2 /brew/Caskroom/other/2/bin/y\n";
    const r = await run({ ...base, lsof: [both, both] }, { cfg: { inPlaceCasks: ["app"] } });
    expect(r.calls).toContain("brew upgrade --cask --greedy app");
    expect(r.calls).not.toContain("brew upgrade --cask --greedy other");
    expect(r.brew).toContain("casks held (running): other");
  });
  test('inPlaceCasks "*" upgrades every cask with a running process, and the pids on the old build are logged', async () => {
    // Fails on: the "*" test where `listed` is set (run-brew.ts): a host that opted into every cask still had a running app defer its upgrade.
    const both = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ngcloud 55 u txt REG 1,4 1 2 /brew/Caskroom/app/1.0/bin/gcloud\ngcloud 56 u txt REG 1,4 1 2 /brew/Caskroom/other/2/bin/y\n";
    const r = await run({ ...base, lsof: [both, both] }, { cfg: { inPlaceCasks: ["*"] } });
    expect(r.calls).toContain("brew upgrade --cask --greedy app");
    expect(r.calls).toContain("brew upgrade --cask --greedy other");
    expect(r.text).toContain("app: pids 55 keep running the old build (inPlaceCasks)");
    expect(r.text).toContain("other: pids 56 keep running the old build (inPlaceCasks)");
    expect(r.brew).not.toContain("casks held (running)");
    expect(r.brew).toContain("casks upgraded: app other");
  });
  test('"*" beside a name behaves as "*" alone', async () => {
    // Fails on: the "*" test being skipped when the entry is not alone (run-brew.ts).
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE] }, { cfg: { inPlaceCasks: ["other", "*"] } });
    expect(r.calls).toContain("brew upgrade --cask --greedy app");
    expect(r.text).toContain("app: pids 55 keep running the old build (inPlaceCasks)");
  });
  test('"*" never upgrades an excluded cask, running or not', async () => {
    // Fails on: the "*" test running before the exclusions (run-brew.ts): a cask in caskExclude was upgraded.
    const both = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ngcloud 55 u txt REG 1,4 1 2 /brew/Caskroom/app/1.0/bin/gcloud\ngcloud 56 u txt REG 1,4 1 2 /brew/Caskroom/other/2/bin/y\n";
    const r = await run({ ...base, lsof: [both, both] }, { cfg: { inPlaceCasks: ["*"], caskExclude: ["other"] } });
    expect(r.calls).toContain("brew upgrade --cask --greedy app");
    expect(r.calls).not.toContain("brew upgrade --cask --greedy other");
    expect(r.text).toContain("excluding other");
  });
  test('with "*", an unreadable process list: the check is skipped for every cask, said in the log, and the upgrade is attempted', async () => {
    // Fails on: `listed` for the unread branch (run-brew.ts): an unreadable scan stopped a cask a "*" host had opted in.
    const r = await run(base, { cfg: { inPlaceCasks: ["*"] } });
    expect(r.calls).toContain("brew upgrade --cask --greedy app");
    expect(r.calls).toContain("brew upgrade --cask --greedy other");
    expect(r.text).toContain("app: the processes running from it could not be read (lsof exited non-zero); process check skipped (inPlaceCasks), attempting the upgrade");
    expect(r.text).toContain("other: the processes running from it could not be read (lsof exited non-zero); process check skipped (inPlaceCasks), attempting the upgrade");
  });
  test("an empty inPlaceCasks (the default) defers a running cask, and a named list without \"*\" defers the others", async () => {
    // Fails on: the default of the list: a running cask was upgraded without the host opting in.
    const none = await run({ ...base, lsof: [RUN, LSOF_NONE] }, { cfg: { inPlaceCasks: [] } });
    expect(none.calls).not.toContain("brew upgrade --cask --greedy app");
    expect(none.text).toContain("app: deferred — a process is running from it (pid 55)");
    expect(none.brew).toContain("casks held (running): app");
    const named = await run({ ...base, lsof: [RUN, LSOF_NONE] }, { cfg: { inPlaceCasks: ["other"] } });
    expect(named.calls).not.toContain("brew upgrade --cask --greedy app");
    expect(named.brew).toContain("casks held (running): app");
  });
  const failedTail = async (err: string) => {
    const r = await run({ ...base, lsof: [LSOF_NONE], answers: { "brew upgrade --cask --greedy app": { rc: 1, out: "", err } } });
    const lines = r.text.split("\n");
    const at = lines.findIndex((l) => l === "  app: upgrade FAILED");
    expect(at).toBeGreaterThanOrEqual(0);
    return lines.slice(at + 1).filter((l) => l.startsWith("    brew: "));
  };
  test("a failed cask upgrade logs the last 5 non-empty lines of brew's stderr, each cut at 200 characters", async () => {
    // Fails on: the err tail after `upgrade FAILED` in the cask upgrade and failureTail (run-brew.ts): the log said FAILED and nothing of why, or all of a long output.
    const tail = await failedTail(["Error: first (dropped by the bound)", "", "a", "b", "", "c", "x".repeat(400), "Error: example-tool: cask upgrade failed", ""].join("\n"));
    expect(tail).toEqual(["    brew: a", "    brew: b", "    brew: c", `    brew: ${"x".repeat(200)}`, "    brew: Error: example-tool: cask upgrade failed"]);
  });
  test("the logged tail of a failed cask upgrade has credentials, bearer values and token-like values masked", async () => {
    // Fails on: the masking in failureTail (run-brew.ts): a URL password, a bearer value, a key=value secret or a bare token reached the log.
    const tail = (await failedTail(["dropped", "==> Downloading https://user:hunter2@example.test/app.dmg", "Authorization: Bearer abcdef0123456789abcdef", "password: hunter3", "env has ghp_0123456789abcdefghij set", "Error: example-tool failed"].join("\n"))).join("\n");
    expect(tail).toContain("https://example.test/app.dmg");
    expect(tail).toContain("brew: Error: example-tool failed");
    for (const secret of ["hunter2", "hunter3", "abcdef0123456789", "ghp_0123"]) expect(tail).not.toContain(secret);
  });
  test("a line redrawn with carriage returns logs the text after the last one, not the progress frames", async () => {
    // Fails on: the carriage-return split in failureTail (run-brew.ts): 60 progress frames filled the 200 characters and hid the real error.
    const frames = Array.from({ length: 60 }, (_, i) => `\r${"#".repeat(i)} ${i}%`).join("");
    expect(await failedTail(`${frames}\rError: SHA256 mismatch\r\n`)).toEqual(["    brew: Error: SHA256 mismatch"]);
  });
  test("the logged tail drops terminal escapes and control characters, trims, and cuts by code point", async () => {
    // Fails on: the ANSI and stripTerminal calls, the trim, and the code-point cut in failureTail (run-brew.ts).
    expect(await failedTail("\u001b[31mError:\u001b[0m\tbad‮ name​\n   padded   \n")).toEqual(["    brew: Error: bad name", "    brew: padded"]);
    const [cut] = await failedTail("😀".repeat(201));
    expect(cut).toBe(`    brew: ${"😀".repeat(200)}`);
  });
  test("the logged tail masks a JSON secret, a cookie, a --token flag and a bare bearer value", async () => {
    // Fails on: each mask in failureTail (run-brew.ts).
    const cases: [string, ...string[]][] = [
      ['{"access_token": "zq1x qq9y", "ok": 1}', "zq1x", "qq9y"],
      ["Cookie: session=zq2x; other=zq2y", "zq2x"],
      ["Set-Cookie: session=zq3x; Path=/", "zq3x"],
      ["curl --token zq4x https://example.test/app.dmg", "zq4x"],
      ["--api-key zq5x", "zq5x"],
      ["Bearer zq6x", "zq6x"],
      ["Authorization: Bearer zq7x", "zq7x"],
      ["client_secret='zq8x'", "zq8x"],
    ];
    for (const [line, ...secrets] of cases) {
      const [out] = await failedTail(`${line}\n`);
      expect(out).toBeDefined();
      for (const secret of secrets) expect(out).not.toContain(secret);
      expect(out).toContain("…");
    }
    expect(await failedTail("Bearer zq6x")).toEqual(["    brew: Bearer …"]);
    expect(await failedTail("curl --token zq4x https://example.test/app.dmg")).toEqual(["    brew: curl --token … https://example.test/app.dmg"]);
  });
  test("an Authorization header, a Digest value and a Signature are masked to the end of the line", async () => {
    // Fails on: the Authorization, Digest and signature masks in failureTail (run-brew.ts): `Authorization: token <v>` masked only the scheme word.
    const cases: [string, ...string[]][] = [
      ["Authorization: token zq1a rest zq1b", "zq1a", "zq1b"],
      ['Digest username="zq3a", response="zq3b"', "zq3a", "zq3b"],
      ["x-amz Signature=zq4a&other=1", "zq4a"],
    ];
    for (const [line, ...secrets] of cases) {
      const [out] = await failedTail(`${line}\n`);
      for (const secret of secrets) expect(out).not.toContain(secret);
      expect(out).toContain("…");
    }
  });
  test("a JSON secret with an escaped quote is masked whole", async () => {
    // Fails on: the QUOTED alternative in failureTail (run-brew.ts): the value stopped at the escaped quote and its rest was logged.
    const [out] = await failedTail('{"access_token": "aa\\"zq5a-rest", "ok": 1}\n');
    expect(out).not.toContain("zq5a");
    expect(out).not.toContain("rest");
  });
  test("a secret that starts before the 200-character cut and runs past it is masked, not cut open", async () => {
    // Fails on: masking after the cut in failureTail (run-brew.ts): the cut left "password=zq6x..." with its value.
    const [out] = await failedTail(`${"a".repeat(170)} password=${"zq6x".repeat(20)}\n`);
    expect(out).not.toContain("zq6x");
    expect(out).toContain("password=…");
    // A token whose first characters sit before the cut and are too few to match on their own.
    const [tok] = await failedTail(`${"a".repeat(191)} ghp_${"zq7x".repeat(5)}\n`);
    expect(tok).not.toContain("zq7x");
  });
  test("a line the cap cut shows nothing after its first URL or secret word", async () => {
    // Fails on: the capped-line stop in cleanFrame (run-brew.ts): the cap removed the "@" or the closing quote the masks look for, so the start of the secret was logged.
    const [url] = await failedTail(`${"a".repeat(150)} https://oauth2:${"P".repeat(2000)}@example.test/x\n`);
    expect(url).not.toContain("PPPP");
    expect(url).toContain("https://…");
    const [json] = await failedTail(`{"password": "${"zq8x ".repeat(600)}"}\n`);
    expect(json).not.toContain("zq8x");
    // A line under the cap keeps its text after a URL.
    expect(await failedTail("download https://example.test/app.dmg failed\n")).toEqual(["    brew: download https://example.test/app.dmg failed"]);
  });
  test("the cap boundary: 2001 code points is capped, 2000 is not", async () => {
    // Fails on: `cps.length > LINE_CAP` in cleanFrame (run-brew.ts): at 2001 the cut drops the "@" that ends the credentials, so the line must count as capped; at 2000 scrub sees the "@" and removes them.
    const [over] = await failedTail(`https://oauth2:${"P".repeat(1985)}@\n`);
    expect(`https://oauth2:${"P".repeat(1985)}@`.length).toBe(2001);
    expect(over).toBe("    brew: https://…");
    const [at] = await failedTail(`https://oauth2:${"P".repeat(1983)}@h\n`);
    expect(`https://oauth2:${"P".repeat(1983)}@h`.length).toBe(2000);
    expect(at).toBe("    brew: https://h");
  });
  test("a capped line stops after a secret word in any letter case", async () => {
    // Fails on: the "i" flag of CAPPED_STOP in run-brew.ts: `Password=` and `Authorization=` did not stop the capped line, so the rest of their value was logged.
    for (const word of ["Password", "Authorization", "TOKEN"]) {
      const [out] = await failedTail(`${word}=${"zq9x ".repeat(600)}\n`);
      expect(out).not.toContain("zq9x");
    }
  });
  test("a signature value ends at the next &, the rest of the line is kept", async () => {
    // Fails on: the `[^&\s]+` value of the signature mask in run-brew.ts: a wider value also hid the parameter after it.
    const [out] = await failedTail("x-amz Signature=zq10x&Expires=1 more\n");
    expect(out).not.toContain("zq10x");
    expect(out).toContain("&Expires=1 more");
  });
  test("a scheme-less //user:password@host drops its credentials, in a capped line too", async () => {
    // Fails on: the scheme-less credentials mask and the "//" capped stop in failureTail (run-brew.ts): scrub reads "://" only, so the credentials of "//user:pass@host" reached the log.
    expect(await failedTail("fetching //oauth2:zq11x@example.test/app.dmg\nurl=//u:zq12x@h/x and (//u2:zq13x@h2)\n")).toEqual([
      "    brew: fetching //example.test/app.dmg",
      "    brew: url=//h/x and (//h2)",
    ]);
    const [capped] = await failedTail(`${"a".repeat(150)} //user:${"P".repeat(2000)}@example.test/x\n`);
    expect(capped).toBe(`    brew: ${"a".repeat(150)} //…`);
  });
  test("a password that holds an @ is dropped to the last @ of the authority", async () => {
    // Fails on: the `[^\s/]*@` of the scheme-less mask (run-brew.ts): stopping at the first "@" left the end of the password in the log.
    expect(await failedTail("fetch //u:p@zq9x@host/x\n")).toEqual(["    brew: fetch //host/x"]);
  });
  test("the scheme-less mask is linear on uncapped lines", async () => {
    // Fails on: the bounded `[^\s/]*` of the scheme-less mask (run-brew.ts): a backtracking form such as `(?:[^\s/]|[^\s/])*` made a run of "a" with no "@" take exponential time.
    const lap = lapTimer(); // the smaller of wall and CPU time: another job's load stretches the wall time only
    await failedTail(`${` //${"a".repeat(1990)}\n`.repeat(500)} //${"a".repeat(30)}\n`);
    expect(lap()).toBeLessThan(2000);
  });
  test("chained credentials are dropped one after the other", async () => {
    // Fails on: "@" in the boundary set of the scheme-less mask (run-brew.ts): the first match used up the lead-in of the next one.
    expect(await failedTail("//a:zq15x@//b:zq16x@h\nx //a@//b:zq17x@h\nhttps://a:zq18x@//b:zq19x@h\n")).toEqual([
      "    brew: ////h",
      "    brew: x ////h",
      "    brew: https:////h",
    ]);
  });
  test.each([[" "], ['"'], ["'"], ["("], ["["], ["{"], ["="], [","], [";"], ["<"], [">"], ["`"], ["|"], [")"], ["]"], ["}"], ["!"], ["*"], ["\\"], ["/"]])("a scheme-less //user:password@host after %j drops its credentials", async (c) => {
    // Fails on: a character missing from the boundary set of the scheme-less mask (run-brew.ts): that lead-in let the credentials through.
    expect(await failedTail(`a${c}//u:zq14x@h/x\n`)).toEqual([`    brew: a${c}//h/x`]);
  });
  test("a // that carries no credentials is left as written", async () => {
    // Fails on: the boundary and `[^\s/]*@` of the scheme-less mask (run-brew.ts): a path or comment with "//" lost text it should keep.
    expect(await failedTail("see //example.test/path for details\nx//y@z kept\n// plain comment\nsee //h.test/a@b here\n")).toEqual([
      "    brew: see //example.test/path for details",
      "    brew: x//y@z kept",
      "    brew: // plain comment",
      "    brew: see //h.test/a@b here",
    ]);
  });
  test("prose about a digest or a signature is not masked, only Digest username= and signature=<v>", async () => {
    // Fails on: the Digest and signature masks in failureTail (run-brew.ts): "digest mismatch" and "invalid signature: ..." were rewritten and their reason lost.
    expect(await failedTail("SHA256 digest mismatch for /tmp/app.dmg\ninvalid signature: code object is not signed\n")).toEqual([
      "    brew: SHA256 digest mismatch for /tmp/app.dmg",
      "    brew: invalid signature: code object is not signed",
    ]);
  });
  test("a last frame that is blank after cleaning does not hide the real error", async () => {
    // Fails on: the last-non-empty-frame loop in failureTail (run-brew.ts): a progress bar that ends with a clear-line took the blank frame.
    expect(await failedTail("Error: real\r \r\n")).toEqual(["    brew: Error: real"]);
    expect(await failedTail("Error: real\r\u001b[K")).toEqual(["    brew: Error: real"]);
  });
  test("a huge line of hyphen runs is cut and masked in bounded time", async () => {
    // Fails on: the line cap and the bounded name lead in failureTail (run-brew.ts): `[\w-]*` before a secret word was quadratic on "a-a-a-..." and hung the run on 1 MiB of stderr (130 KiB took over 20 s; the bound here is generous, capped input takes milliseconds).
    for (const unit of ["a-", "-"]) {
      const lap = lapTimer();
      const tail = await failedTail(`${unit.repeat(65_536)}\nError: end\n`);
      expect(tail.at(-1)).toBe("    brew: Error: end");
      expect(lap()).toBeLessThan(5000);
    }
  }, ROW_TIMEOUT_MS);
  test("a cask upgrade that succeeds logs no brew stderr tail", async () => {
    // Fails on: the `upgrade FAILED` guard around failureTail (run-brew.ts): a warning on stderr of a good upgrade was logged as a failure's tail.
    const r = await run({ ...base, lsof: [LSOF_NONE], answers: { "brew upgrade --cask --greedy app": { rc: 0, out: "", err: "Warning: noisy but fine" } } });
    expect(r.text).not.toContain("    brew: ");
    expect(r.text).not.toContain("Warning: noisy");
  });
  test("a listed cask whose upgrade fails reports FAILED and no kept-running line", async () => {
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE], upgradeRc: { "--cask --greedy app": 1 } }, { cfg: { inPlaceCasks: ["app"] } });
    expect(r.text).toContain("app: upgrade FAILED");
    expect(r.text).not.toContain("keep running the old build");
  });
  test("a listed cask upgraded to a version other than the reviewed one is flagged, not counted, with no kept-running line", async () => {
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE], installedVersion: { app: "1.2" } }, { cfg: { inPlaceCasks: ["app"] } });
    expect(r.text).toContain("Type A: app installed 1.2, reviewed 1.1 — FLAGGED");
    expect(r.brew).not.toContain("casks upgraded: app");
    expect(r.text).not.toContain("keep running the old build");
  });
  test.each([["a case variant", "App"], ["a pattern", "ap*"], ["a tap-qualified entry", "example/tap/app"]])("%s does not match", async (_n, entry) => {
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE] }, { cfg: { inPlaceCasks: [entry] } });
    expect(r.calls).not.toContain("brew upgrade --cask --greedy app");
    expect(r.brew).toContain("casks held (running): app");
  });
});

describe("the per-package upgrade time box", () => {
  const three = { formulas: "pa pb pc", verbose: "pa (1.0) < 1.1\npb (1.0) < 1.1\npc (1.0) < 1.1", formulaTaps: { pa: "homebrew/core", pb: "homebrew/core", pc: "homebrew/core" } };
  test("each upgrade's duration is logged, so the limit can be set from measured runs", async () => {
    const r = await run({ ...three });
    expect(r.log.some((l) => /^ {2}upgrade pa: \d+ s$/.test(l))).toBe(true);
    const capped = await run({ ...three, timeout: ["brew upgrade pa"] });
    expect(capped.log.some((l) => /^ {2}upgrade pa: \d+ s$/.test(l))).toBe(false);
  });
  test("a package that hits the cap is FAILED and the next one is upgraded", async () => {
    const r = await run({ ...three, timeout: ["brew upgrade pa"] });
    expect(r.calls).toContain("brew upgrade pb");
    expect(r.calls).toContain("brew upgrade pc");
    expect(r.brew).toContain("FAILED: pa");
    expect(r.brew).toContain("upgraded: pb pc");
    expect(r.log).toContain("  TIMEOUT after 500 ms: brew upgrade pa — killed with the processes seen under it; skipped, the run goes on");
    expect(r.brew).not.toContain("time box");
  });
  test("two caps in a row stop the upgrades: the rest are waiting, reported apart from FAILED, and never tried", async () => {
    const r = await run({ ...three, timeout: ["brew upgrade pa", "brew upgrade pb"] });
    expect(r.calls).not.toContain("brew upgrade pc");
    expect(r.brew).toContain("FAILED: pa pb");
    expect(r.brew).not.toMatch(/FAILED: [^;]*pc/);
    expect(r.brew).toContain("upgrades stopped by the time box, waiting for the next run: pc");
    expect(r.log.some((l) => l.includes("2 brew upgrades in a row hit the 500 ms time box"))).toBe(true);
  });
  test("a success between two caps resets the count", async () => {
    const r = await run({ ...three, formulas: "pa pb pc pd", verbose: `${three.verbose}\npd (1.0) < 1.1`, formulaTaps: { ...three.formulaTaps, pd: "homebrew/core" }, timeout: ["brew upgrade pa", "brew upgrade pc"] });
    expect(r.calls).toContain("brew upgrade pd");
    expect(r.brew).not.toContain("time box");
  });
  describe("Type B upgrades take part in the breaker", () => {
    const mixed = { files: { [APPROVED]: `example/wm${T}*${T}2026-09-28${T}fixture\n` }, formulas: "pa wm wn", verbose: "pa (1.0) < 1.1\nexample/wm/wm (0.1.0) < 0.2.0\nexample/wm/wn (0.1.0) < 0.2.0", formulaTaps: { pa: "homebrew/core", wm: "example/wm", wn: "example/wm" } };
    test("two caps, then a Type B formula is not tried and is listed as waiting", async () => {
      const r = await run({ ...mixed, formulas: "pa pb wm", verbose: "pa (1.0) < 1.1\npb (1.0) < 1.1\nexample/wm/wm (0.1.0) < 0.2.0", formulaTaps: { pa: "homebrew/core", pb: "homebrew/core", wm: "example/wm" }, timeout: ["brew upgrade pa", "brew upgrade pb"] }, { cfg: { approvedTapsFile: APPROVED } });
      expect(r.calls.some((c) => c.startsWith("brew upgrade example/wm/wm"))).toBe(false);
      expect(r.brew).toContain("waiting for the next run: wm");
      expect(r.brew).not.toMatch(/FAILED: [^;]*wm/);
    });
    test("a Type B cap, then a success, then a cask cap does not trip the breaker: the next cask is still tried", async () => {
      // Mutant caught: no count reset after a Type B success or a cask success (the second cap would be the second in a row and cb skipped).
      const r = await run({ lsof: [LSOF_NONE], ...mixed, casks: "ca cb", caskTaps: { ca: "homebrew/cask", cb: "homebrew/cask" }, verbose: `${mixed.verbose}\nca (1) != 2\ncb (1) != 2`, timeout: ["brew upgrade example/wm/wm", "brew upgrade --cask --greedy ca"] }, { cfg: { approvedTapsFile: APPROVED } });
      expect(r.calls).toContain("brew upgrade example/wm/wn");
      expect(r.calls).toContain("brew upgrade --cask --greedy cb");
      expect(r.brew).not.toContain("time box");
    });
    test("a Type A cap, then a Type B success, then a Type B cap does not trip the breaker: the next Type B is still tried", async () => {
      const r = await run({ ...mixed, formulas: "pa wm wn wo", verbose: `${mixed.verbose}\nexample/wm/wo (0.1.0) < 0.2.0`, formulaTaps: { ...mixed.formulaTaps, wo: "example/wm" }, timeout: ["brew upgrade pa", "brew upgrade example/wm/wn"] }, { cfg: { approvedTapsFile: APPROVED } });
      expect(r.calls).toContain("brew upgrade example/wm/wm");
      expect(r.calls).toContain("brew upgrade example/wm/wo");
      expect(r.brew).not.toContain("time box");
    });
  });
  test("a cask success between two cask caps resets the count: the cask after is still tried", async () => {
    const r = await run({ lsof: [LSOF_NONE], casks: "ca cb cc cd", caskTaps: { ca: "homebrew/cask", cb: "homebrew/cask", cc: "homebrew/cask", cd: "homebrew/cask" }, verbose: "ca (1) != 2\ncb (1) != 2\ncc (1) != 2\ncd (1) != 2", timeout: ["brew upgrade --cask --greedy ca", "brew upgrade --cask --greedy cc"] });
    expect(r.calls).toContain("brew upgrade --cask --greedy cd");
    expect(r.brew).not.toContain("time box");
  });
  test("a cask upgrade that hits the cap is a cask FAILED, and the breaker skips the casks after two", async () => {
    const r = await run({ lsof: [LSOF_NONE], casks: "ca cb cc", caskTaps: { ca: "homebrew/cask", cb: "homebrew/cask", cc: "homebrew/cask" }, verbose: "ca (1) != 2\ncb (1) != 2\ncc (1) != 2", timeout: ["brew upgrade --cask --greedy ca", "brew upgrade --cask --greedy cb"] });
    expect(r.brew).toContain("casks FAILED: ca cb");
    expect(r.calls).not.toContain("brew upgrade --cask --greedy cc");
    expect(r.brew).toContain("waiting for the next run: cc");
  });
});

describe("service restarts and the phase order (port 07)", () => {
  const SVC = {
    name: "svc", waiter: "/conf.test/svc-waiter.sh", holdFile: "/state.test/svc-hold", quarantineFile: "/state.test/svc-quarantine",
    outcomeFile: "/state.test/svc-outcome", restartLog: "/state.test/svc-restart.log",
  };
  const SVC_BREW: HostScript = {
    formulas: "good-a svc", verbose: "good-a (1.0) < 1.1\nsvc (0.1) < 0.2",
    formulaTaps: { "good-a": "homebrew/core", svc: "example/svc" },
    files: { "/Library/LaunchDaemons/sh.brew.svc.plist": "", "/Library/LaunchDaemons/sh.brew.good-a.plist": "" },
  };

  test("the brew phase never restarts a deferred service; it is deferred to the idle waiter", async () => {
    const r = await run(SVC_BREW, { cfg: { deferred: [SVC] } });
    expect(r.calls).toContain("brew upgrade example/svc/svc");
    expect(r.brew).toContain("restarted: good-a(sys) svc(deferred to idle waiter)");
    expect(r.calls).toContain("sudo -n launchctl kickstart -k system/sh.brew.good-a");
    expect(r.calls.filter((c) => c.includes("svc") && /launchctl|sudo/.test(c))).toEqual([]);
  });

  test("an upgraded service whose label is in labelRestart is left to its owner, never kickstarted (label re-review D)", async () => {
    // Mutant caught: labelRestart not passed to restartUpgraded (step 2 kickstarts an owner-gated label).
    const r = await run(SVC_BREW, { cfg: { deferred: [SVC], labelRestart: { "sh.brew.good-a": "skip" } } });
    expect(r.calls).toContain("brew upgrade good-a");
    expect(r.calls.some((c) => c.includes("sh.brew.good-a"))).toBe(false);
    expect(r.brew).toContain("good-a(restart left to its owner)");
  });

  test("an owner command runs once per run: step 2 hands the label, the stale-keg check does not hand it again (label re-review 2 (2))", async () => {
    // Mutant caught: ownerHanded not passed from step 2 to the stale-keg check (two spawns of one owner command).
    const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ngood-a 77 u txt REG 1,4 1 2 /brew/Cellar/good-a/1.0/bin/good-a\n";
    const print = "system = {\n\tservices = {\n\t\t      77      - \tsh.brew.good-a\n\t}\n}\n";
    const h = fakeHost({ ...SVC_BREW, dirs: ["/brew/Cellar"], lsof: [lsof], ps: { "77": { comm: "good-a", ppid: "1" } } });
    const exec: typeof h.exec = async (argv, o) => (argv.join(" ") === "launchctl print system" ? { rc: 0, out: print, err: "" } : h.exec(argv, o));
    const res = await applyHost(testConfig({ npm: null, deferred: [SVC], labelRestart: { "sh.brew.good-a": ["/opt/owner.test/restart-when-quiet"] } }), exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB });
    expect(h.spawned.filter((a) => a[0] === "/opt/owner.test/restart-when-quiet")).toEqual([["/opt/owner.test/restart-when-quiet", "sh.brew.good-a"]]);
    expect(res.log).toContain("    sh.brew.good-a was handed to restart-when-quiet by the restart step this run");
    expect(res.summary.join("\n")).toContain("STALE KEG: good-a handed to restart-when-quiet (sh.brew.good-a)");
  });

  test("staleKegUnlisted report reaches the stale-keg check; step 2 reports the unlisted upgraded service too", async () => {
    // Mutant caught: staleKegUnlisted not passed from the run to the stale-keg check (the unlisted label kickstarted).
    const lsof = ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME", "bun 77 u txt REG 1,4 1 2 /brew/Cellar/bun/1.0_old/bin/bun"].join("\n");
    const print = "system = {\n\tservices = {\n\t\t      77      - \torg.example.agent-daemon\n\t}\n}\n";
    const h = fakeHost({ ...SVC_BREW, dirs: ["/brew/Cellar"], lsof: [lsof], ps: { "77": { comm: "bun", ppid: "1" } } });
    const exec: typeof h.exec = async (argv, o) => (argv.join(" ") === "launchctl print system" ? { rc: 0, out: print, err: "" } : h.exec(argv, o));
    const res = await applyHost(testConfig({ npm: null, deferred: [SVC], staleKegUnlisted: "report" }), exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB });
    expect(h.calls.some((c) => c.includes("sh.brew.good-a") && c.includes("kickstart"))).toBe(false);
    expect(res.summary.join("\n")).toContain("good-a(reported only, not on the restart list)");
    expect(h.calls.some((c) => c.includes("org.example.agent-daemon") && c.includes("kickstart"))).toBe(false);
    expect(res.log).toContain("    bun: org.example.agent-daemon not on the restart list — reported only");
    expect(res.summary.join("\n")).toContain("STALE KEG: bun(reported only, not on the restart list) still running from a deleted keg");
  });

  test("the armed deferred waiters are said before the brew phase, in a dry run and a real run; a hold, a quarantine and a missing waiter are said as such (OUP-654)", async () => {
    // Fails on: the waiterArmed lines at the start of the "waiter report" step in run.ts: a dry run said nothing about a deferred waiter.
    const armed = `deferred waiter: svc: armed; waiter /conf.test/svc-waiter.sh; when a stale keg is handed to it for svc it restarts that service; outcome /state.test/svc-outcome`;
    for (const dry of [true, false]) {
      const pre = dry ? "dry-run: " : "";
      const h = await run({ ...SVC_BREW, files: { ...SVC_BREW.files, [SVC.waiter]: "#!/bin/bash\n" } }, { dryRun: dry, cfg: { deferred: [SVC] } });
      const lines = h.log;
      const at = lines.indexOf(`${pre}${armed}`);
      expect(at).toBeGreaterThanOrEqual(0);
      const brew = lines.findIndex((l) => l.startsWith("--- brew"));
      expect(brew).toBeGreaterThan(-1);
      expect(at).toBeLessThan(brew);
      // In a dry run no waiter command runs at all.
      if (dry) expect(h.calls.some((c) => c.includes("svc-waiter.sh"))).toBe(false);
    }
    const missing = await run({ ...SVC_BREW }, { dryRun: true, cfg: { deferred: [SVC] } });
    expect(missing.log.join("\n")).toContain("dry-run: deferred waiter: svc: NOT ARMED: the waiter script is missing, nothing will restart it;");
    const hold = await run({ ...SVC_BREW, files: { ...SVC_BREW.files, [SVC.waiter]: "x", [SVC.holdFile]: "" } }, { dryRun: true, cfg: { deferred: [SVC] } });
    expect(hold.log.join("\n")).toContain("dry-run: deferred waiter: svc: on hold, will not restart (release: rm /state.test/svc-hold);");
    const quar = await run({ ...SVC_BREW, files: { ...SVC_BREW.files, [SVC.waiter]: "x", [SVC.quarantineFile]: "" } }, { dryRun: true, cfg: { deferred: [SVC] } });
    expect(quar.log.join("\n")).toContain("dry-run: deferred waiter: svc: quarantined, will not restart (see /state.test/svc-quarantine);");
    const none = await run({ ...SVC_BREW }, { dryRun: true });
    expect(none.log.join("\n")).not.toContain("deferred waiter:");
    // Quarantine wins over a hold, as in handoff().
    const both = await run({ ...SVC_BREW, files: { ...SVC_BREW.files, [SVC.waiter]: "x", [SVC.holdFile]: "", [SVC.quarantineFile]: "" } }, { dryRun: true, cfg: { deferred: [SVC] } });
    expect(both.log.join("\n")).toContain("dry-run: deferred waiter: svc: quarantined, will not restart");
    expect(both.log.join("\n")).not.toContain("svc: on hold, will not restart");
  });

  test("a deferred service on hold is reported, not restarted", async () => {
    const r = await run({ ...SVC_BREW, files: { ...SVC_BREW.files, [SVC.holdFile]: "" } }, { cfg: { deferred: [SVC] } });
    expect(r.brew).toContain("svc(on hold, not restarted)");
    expect(r.brew).toContain("svc on hold since 2026-10-20 — not restarted");
  });

  test("a restart that cannot be made is FAILED to restart, never dropped", async () => {
    const r = await run({ ...SVC_BREW, rc: { "sudo -n launchctl kickstart -k system/sh.brew.good-a": 1 } }, { cfg: { deferred: [SVC] } });
    expect(r.brew).toContain("good-a(FAILED to restart)");
  });

  test("a deferred package and a library upgraded together: the process on both is handed to the waiter, and the next run with nothing to upgrade, while the waiter still waits, does not kickstart it (OUP-710)", async () => {
    // Fails on: a deferred process met through a library's row kickstarted (kegs.ts deferredOf: the service's own old keg, deleted or kept, must hand the whole pid over, and the kept one stays old
    // in a later run that cleans nothing: only the opt link says which keg is in use).
    const PRINT = "system = {\n\tservices = {\n\t\t      20      - \torg.example.cache\n\t}\n}\n";
    const GUI = "gui/501 = {\n\tservices = {\n\t}\n}\n";
    const lsofOf = (rows: string[]) => `COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n${rows.map((p) => `node 20 u txt REG 1,4 1 2 ${p}`).join("\n")}\n`;
    const HOLDER = `/bin/bash ${SVC.waiter} --holder`;
    const common = {
      files: { ...SVC_BREW.files, [SVC.waiter]: "#!/bin/bash\n" },
      answers: {
        "launchctl print system": { rc: 0, out: PRINT }, "launchctl print gui/501": { rc: 0, out: GUI },
        "/usr/bin/readlink /brew/opt/svc": { rc: 0, out: "../Cellar/svc/0.2\n" }, "/usr/bin/readlink /brew/opt/aaa-lib": { rc: 0, out: "../Cellar/aaa-lib/1.1\n" },
      },
      ps: { "20": { comm: "node", command: "node cache.js", ppid: "1" } },
    };
    const kicks = (calls: string[]) => calls.filter((c) => c.includes("kickstart"));
    // Run 1: both upgraded. The library's old keg was cleaned; the service's old keg is kept (its restart is left to the waiter).
    const one = await run({
      ...common, formulas: "aaa-lib svc", verbose: "aaa-lib (1.0) < 1.1\nsvc (0.1) < 0.2", formulaTaps: { "aaa-lib": "homebrew/core", svc: "example/svc" },
      dirs: ["/brew/Cellar", "/brew/Cellar/aaa-lib/1.1", "/brew/Cellar/svc/0.2", "/brew/Cellar/svc/0.1"],
      lsof: [lsofOf(["/brew/Cellar/aaa-lib/1.0/lib/liba.dylib", "/brew/Cellar/svc/0.1/bin/svc"])], rc: { [HOLDER]: 1 },
    }, { cfg: { deferred: [SVC] } });
    expect(kicks(one.calls)).toEqual([]);
    expect(one.spawned.filter((a) => a.includes(SVC.waiter)).length).toBe(1);
    // Run 2: nothing to upgrade; the waiter is alive. The old library keg is gone and the service's old keg is still on disk, in no rack map.
    const two = await run({
      ...common, formulas: "", verbose: "", formulaTaps: {},
      dirs: ["/brew/Cellar", "/brew/Cellar/aaa-lib/1.1", "/brew/Cellar/svc/0.2", "/brew/Cellar/svc/0.1"],
      lsof: [lsofOf(["/brew/Cellar/aaa-lib/1.0/lib/liba.dylib", "/brew/Cellar/svc/0.1/bin/svc"])], rc: { [HOLDER]: 0 },
    }, { cfg: { deferred: [SVC] } });
    expect(kicks(two.calls)).toEqual([]);
    expect(two.spawned.filter((a) => a.includes(SVC.waiter))).toEqual([]);
    expect(two.text).toContain("waiter already running");
  });

  test("leftover drains are recovered before the brew build, stale-keg check after, then linkage", async () => {
    const lsofOut = LSOF_NONE;
    const r = await run({ ...SVC_BREW, files: { ...SVC_BREW.files, [SVC.waiter]: "" }, dirs: ["/brew/Cellar"], lsof: [lsofOut] }, { cfg: { deferred: [SVC] } });
    const at = (re: RegExp) => r.calls.findIndex((c) => re.test(c));
    const order = [at(/^\/bin\/bash \/conf\.test\/svc-waiter\.sh --recover$/), at(/^brew update$/), at(/^brew upgrade good-a$/), at(/lsof -nP/), at(/^brew linkage --test/)];
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe("the run: failures, timeouts and the summary", () => {
  test("individual failures keep the successes, the casks and the summary; rc 1", async () => {
    const r = await run({ lsof: [LSOF_NONE],
      formulas: "bad-a good-a", casks: "app", verbose: "bad-a (1) < 2\ngood-a (1.0) < 1.1\napp (1.0) != 1.1",
      formulaTaps: { "bad-a": "homebrew/core", "good-a": "homebrew/core" }, caskTaps: { app: "homebrew/cask" }, upgradeRc: { "bad-a": 9 },
    });
    expect(r.calls).toContain("brew upgrade good-a");
    expect(r.brew).toMatch(/^ {2}brew: FAILED: bad-a; upgraded: good-a; casks upgraded: app/);
    expect(r.calls).toContain("brew cleanup");
    expect(r.rc).toBe(1);
  });

  test("a sensitive major increase is held; the rest upgrades", async () => {
    const r = await run({ formulas: "openssl@3 good-a", verbose: "openssl@3 (3.6.3) < 4.0.0\ngood-a (1.0) < 1.1", formulaTaps: { "openssl@3": "homebrew/core", "good-a": "homebrew/core" } });
    expect(r.calls).not.toContain("brew upgrade openssl@3");
    expect(r.calls).toContain("brew upgrade good-a");
    expect(r.log).toContain("Type A: holding [openssl@3] — upgrading [good-a]");
    expect(r.plan.typeAHeld).toEqual(["formula:openssl@3"]);
    expect(r.log.some((l) => l.startsWith("[notify] ⚠️ hosta Type A — holding 1 pkg(s)"))).toBe(true);
  });

  test("a Type A formula installed at a version other than the reviewed one is flagged, not counted upgraded", async () => {
    const r = await run({ formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" }, installedVersion: { "good-a": "1.2" } });
    expect(r.log).toContain("  Type A: good-a installed 1.2, reviewed 1.1 — FLAGGED");
    expect(r.log.some((l) => l.startsWith("[notify] ⚠️ hosta Type A FLAGGED"))).toBe(true);
    expect(r.brew).toContain("FAILED: version:good-a");
    expect(r.brew).not.toContain("upgraded: good-a");
    expect(r.rc).toBe(1);
  });

  test("a Type A cask installed at a version other than the reviewed one is flagged, not counted upgraded", async () => {
    const r = await run({ lsof: [LSOF_NONE], casks: "app", verbose: "app (1.0) != 1.1", caskTaps: { app: "homebrew/cask" }, installedVersion: { app: "1.0" } });
    expect(r.log).toContain("  Type A: app installed 1.0, reviewed 1.1 — FLAGGED");
    expect(r.brew).toContain("FAILED: version:app");
    expect(r.brew).not.toContain("casks upgraded: app");
  });

  test("a Type A formula and cask at the reviewed version are counted upgraded", async () => {
    const r = await run({ lsof: [LSOF_NONE], formulas: "good-a", casks: "app", verbose: "good-a (1.0) < 1.1\napp (1.0) != 1.1", formulaTaps: { "good-a": "homebrew/core" }, caskTaps: { app: "homebrew/cask" } });
    expect(r.brew).toContain("upgraded: good-a");
    expect(r.brew).toContain("casks upgraded: app");
    expect(r.brew).not.toContain("version:");
  });

  test("an update that adds a dependency has it read through the npm view (the run wires the reader)", async () => {
    // Fails on: the newDep option in run-steps.ts: the added dependency was only shown, never read.
    const r = await run({ npmOutdated: JSON.stringify({ tool: { current: "1.0.0", latest: "9.9.9" } }), npmNewDeps: JSON.stringify({ dependencies: { fresh: "^1.0.0" } }) });
    expect(r.calls).toContain("npm install -g --dry-run --json --ignore-scripts -- tool@9.9.9");
    expect(r.calls).toContain("npm view --json -- fresh@1.2.0 version dist.tarball dist.integrity");
    expect(r.npm).toMatch(/FLAGGED.*added dependency fresh@1\.2\.0/);
    expect(r.calls.some((c) => c.startsWith("npm install") && !c.includes("--dry-run"))).toBe(false);
  });

  test("the config's npmNewDependencyDays and its note reach the npm and bun lanes' logs", async () => {
    // Fails on: newDepDays / newDepDaysNote not passed from cfg to the lanes in run-steps.ts: the wait the config sets is not the one the lane uses.
    const r = await run({ npmOutdated: JSON.stringify({ tool: { current: "1.0.0", latest: "9.9.9" } }), npmNewDeps: JSON.stringify({ dependencies: { fresh: "^1.0.0" } }) }, { cfg: { npmNewDependencyDays: 12, npmNewDependencyDaysNote: "apply.npmNewDependencyDays must be a whole number: using the default 7" } });
    const text = r.text;
    expect(text).toContain("npm: an added dependency that cannot be read waits 12 days after its version was published (apply.npmNewDependencyDays)");
    expect(text).toContain("npm: apply.npmNewDependencyDays must be a whole number: using the default 7");
    const plain = await run({ npmOutdated: JSON.stringify({ tool: { current: "1.0.0", latest: "9.9.9" } }) });
    expect(plain.text).toContain("waits 7 days");
    expect(plain.text).not.toContain("using the default");
  });

  test("a timeout marks the brew phase failed and the run goes on: later steps, npm, summary, rc 1", async () => {
    const r = await run({ ...BREW, formulas: "good-a", timeout: ["brew upgrade good-a"] });
    expect(r.brew).toMatch(/^ {2}brew: FAILED: good-a; /);
    expect(r.log).toContain("  TIMEOUT after 500 ms: brew upgrade good-a — killed with the processes seen under it; skipped, the run goes on");
    expect(r.calls.some((c) => c.startsWith("brew linkage"))).toBe(true);
    expect(r.calls).toContain("npm outdated -g --json");
    expect(r.summary).toContain("=== hosta summary ===");
    expect(r.rc).toBe(1);
  });

  test("a timeout in npm marks only npm failed", async () => {
    const r = await run({ timeout: ["npm outdated"] });
    // Mutant caught: "FAILED (timeout: …); nothing to update" (unparsed, and claims nothing to update).
    expect(r.npm).toMatch(/^ {2}npm: {2}FAILED — timeout:npm-outdated; not completed; /);
    expect(r.npm).not.toContain("nothing to update");
    expect(r.brew).toBe("  brew: nothing to update; notify: not configured — notices were logged only");
    expect(r.rc).toBe(1);
  });

  test("an outdated query that fails is FAILED, never nothing to update", async () => {
    const r = await run({ rc: { "brew outdated --fetch-HEAD --formula": 1, "brew outdated --formula": 1 } });
    expect(r.brew).toContain("FAILED: outdated-query");
    expect(r.brew).toContain("outdated --fetch-HEAD FAILED (rc 1)");
    expect(r.rc).toBe(1);
  });

  test("no reviewer configured: what needs a review is held as unavailable", async () => {
    const h = fakeHost({ npmOutdated: JSON.stringify({ tool: { current: "1.0.0", wanted: "1.1.0", latest: "1.1.0" } }) });
    const res = await applyHost(testConfig(), h.exec, h.fs, { dryRun: false });
    expect(npmLine(res.summary)).toMatch(/^ {2}npm: {2}FLAGGED — /);
    expect(h.calls.some((c) => /^npm (install|update) -g tool/.test(c))).toBe(false);
  });

  test("the summary is read back by the host shadow parser unchanged", async () => {
    const r = await run({
      ...BREW, formulas: "good-a wm bad-a duckdb", verbose: `${BREW.verbose}\nbad-a (1) < 2\nduckdb (1.5.5) < 2.0.0`,
      formulaTaps: { ...BREW.formulaTaps, "bad-a": "homebrew/core", duckdb: "homebrew/core" }, upgradeRc: { "bad-a": 9 },
      pinFiles: [{ repo: "example-repo", path: "/repos.test/example-repo/pins.json", text: '{"brew":{"duckdb":"1"}}' }],
      npmOutdated: JSON.stringify({ tool: { current: "1.0.0", latest: "1.1.0" } }),
    }, { tb: fakeTypeB(1) });
    const s = parsePrevSummary(r.text, "hosta")!;
    expect(s).not.toBeNull();
    expect(s.date).toBe("2026-10-22");
    expect(s.brew.upgraded).toEqual(["good-a"]);
    expect(s.brew.failed).toEqual(["bad-a"]);
    // Only the first awaiting item: the parser splits the brew line on ";" and the items are joined
    // with "; " (the previous updater's own format, so the same holds for its logs).
    expect(s.brew.flagged).toEqual(["wm"]);
    expect(s.brew.pinned).toEqual(["duckdb"]);
    expect(s.npm.flagged).toBe(false);
    expect(s.npm.upgraded).toEqual(["tool"]);
    expect(s.aborted).toBe(false);
  });

  test("a second run the same day carries the state through: counts go on, other lanes kept", async () => {
    const STATE = "/state.test/pending-state.tsv";
    const s: HostScript = { casks: "app", caskTaps: { app: "homebrew/cask" }, verbose: "app (1.0) != 1.1", upgradeRc: { "--cask --greedy app": 1 } };
    const h = fakeHost({ ...s, files: { [STATE]: `npm${T}tool=2${T}1${T}2026-10-21\n` } });
    const cfg = testConfig({ npm: null, stuckAfter: 2 });
    const go = () => applyHost(cfg, h.exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB, now: new Date(2026, 9, 22, 7, 0) });
    expect(brewLine((await go()).summary)).not.toContain("STUCK");
    expect(brewLine((await go()).summary)).toContain("STUCK: app=9.9(2 runs, since 2026-10-22)");
    expect(h.files.get(STATE)).toBe(`npm${T}tool=2${T}1${T}2026-10-21\nbrew${T}app=9.9${T}2${T}2026-10-22\n`);
  });
});

describe("slice 7 review", () => {
  const SVC1 = { name: "svc1", waiter: "/conf.test/svc1-waiter.sh", holdFile: "/state.test/svc1-hold", quarantineFile: "/state.test/svc1-q", outcomeFile: "/state.test/svc1-out", restartLog: "/state.test/svc1.log" };
  const SVC2 = { ...SVC1, name: "svc2", waiter: "/conf.test/svc2-waiter.sh", holdFile: "/state.test/svc2-hold", quarantineFile: "/state.test/svc2-q", outcomeFile: "/state.test/svc2-out" };

  test("5: timeouts round-trip through the shadow parser as failures", async () => {
    // Mutant caught: "FAILED (timeout: …)" text, which parseBrew/parseNpm never read as a failure.
    const r = await run({ ...BREW, formulas: "good-a", timeout: ["brew update", "npm outdated"] });
    const s = parsePrevSummary(r.text, "hosta")!;
    expect(s.brew.failed).toEqual(["timeout:brew-update"]);
    expect(s.npm.failed).toEqual(["timeout:npm-outdated"]);
    const u = await run({ ...BREW, formulas: "good-a", timeout: ["brew upgrade good-a"] });
    expect(parsePrevSummary(u.text, "hosta")!.brew.failed).toEqual(["good-a"]);
  });

  test("6: a Type A timeout part-way keeps what was done: summary, casks, relink/restart and cleanup still run", async () => {
    // Mutant caught: the old single brew step lost the casks (deferred after the loop) and skipped restart and cleanup.
    const r = await run({ lsof: [LSOF_NONE],
      formulas: "good-a slow-b", casks: "app", verbose: "good-a (1.0) < 1.1\nslow-b (1) < 1.1\napp (1.0) != 1.1",
      formulaTaps: { "good-a": "homebrew/core", "slow-b": "homebrew/core" }, caskTaps: { app: "homebrew/cask" },
      timeout: ["brew upgrade slow-b"], files: { "/Library/LaunchDaemons/sh.brew.good-a.plist": "" },
    });
    expect(r.brew).toMatch(/^ {2}brew: FAILED: slow-b; upgraded: good-a; restarted: good-a\(sys\); casks upgraded: app/);
    expect(r.calls).toContain("sudo -n launchctl kickstart -k system/sh.brew.good-a");
    expect(r.calls).toContain("brew cleanup");
  });

  test("6: a Type B timeout part-way keeps the upgrades already done", async () => {
    // Mutant caught: Type B results returned only at the end, so wm was lost when wm2 timed out.
    const r = await run({
      formulas: "wm wm2", verbose: "wm (0.1) < 0.2\nwm2 (0.1) < 0.2", formulaTaps: { wm: "example/svc", wm2: "example/svc" },
      timeout: ["brew upgrade example/svc/wm2"], files: { "/Library/LaunchDaemons/sh.brew.wm.plist": "" },
    });
    expect(r.brew).toMatch(/^ {2}brew: FAILED: wm2; upgraded: wm; restarted: wm\(sys\)/);
    expect(r.calls).toContain("brew cleanup");
  });

  test("containers lane: a configured compose project adds one summary lane, report-only (rc stays 0), read with no pull or start", async () => {
    // Fails on: the containers lane in finishRun (run-steps.ts): the summary had no containers row, so a stale image was never shown.
    const ref = "registry.example/team/app-a:1.4.0";
    const r = await run({ answers: {
      "docker compose version": { rc: 0, out: "" }, "docker info": { rc: 0, out: "" },
      "docker compose config --images": { rc: 0, out: `${ref}\n` },
      [`docker image inspect --format {{.Created}} ${ref}`]: { rc: 0, out: "2020-01-02T03:04:05.000000000Z\n" },
    } }, { cfg: { containers: { composeDir: "/srv.test/compose", staleImageDays: 21 }, notify: ["send-notice"] } });
    expect(r.summary.at(-1)).toMatch(/^ {2}containers: STALE image registry\.example\/team\/app-a:1\.4\.0 \d+d old \(created 2020-01-02, limit 21d\)$/);
    expect(r.summary.slice(0, -1).some((l) => l.includes("containers:"))).toBe(false);
    expect(r.rc).toBe(0);
    expect(r.calls.filter((c) => c.startsWith("docker") && /\b(pull|up|down|stop|rm|prune|restart)\b/.test(c))).toEqual([]);
  });
  test("containers lane: docker not reachable is a flagged skip in the summary; the run's rc is unchanged", async () => {
    const r = await run({ answers: { "docker compose version": { rc: 0, out: "" }, "docker info": { rc: 1, out: "" } } }, { cfg: { containers: { composeDir: "/srv.test/compose", staleImageDays: 21 } } });
    expect(r.summary.at(-1)).toBe("  containers: flag: images not checked, no docker daemon");
    expect(r.rc).toBe(0);
  });
  test("containers lane: a docker call that times out is a flagged skip in the lane only: no failed token, no phase FAILED line, rc unchanged", async () => {
    // Fails on: the soft exec in containersLane (containers.ts): the run's wrapper recorded timeout:docker as a phase failure.
    const r = await run({ timeout: ["docker info"], answers: { "docker compose version": { rc: 0, out: "" } } }, { cfg: { containers: { composeDir: "/srv.test/compose", staleImageDays: 21 } } });
    expect(r.summary.at(-1)).toBe("  containers: flag: images not checked, docker could not run");
    expect(r.rc).toBe(0);
    expect(r.text).not.toContain("timeout:docker");
    expect(r.log.some((l) => /phase (brew|npm) FAILED/.test(l))).toBe(false);
    expect(r.brew).not.toContain("FAILED");
  });
  const DIG = `sha256:${"d".repeat(64)}`;
  const PULL = `docker pull --quiet registry.example/team/app-a@${DIG}`;
  const composeAnswers = (up: number) => {
    const ref = "registry.example/team/app-a:1.4.0";
    const [was, now] = [`sha256:${"a".repeat(64)}`, `sha256:${"b".repeat(64)}`];
    const hist = (v: string) => ({ rc: 0, out: `${JSON.stringify("/bin/sh -c #(nop) ADD file:base in /")}\n${JSON.stringify(`RUN apk add app=${v}`)}\n` });
    // Once up has run, the container runs the pulled image (getters, as the fixture reads an answer more than once).
    let started = false;
    return {
      was, now,
      answers: {
        "docker compose version": { rc: 0, out: "" },
        "docker compose config --format json": { rc: 0, out: JSON.stringify({ services: { web: { image: ref }, db: { image: "registry.example/team/app-b:2.0" } } }) },
        "docker compose ps -q web": { rc: 0, out: "0123456789ab\n" },
        get "docker inspect --format {{.Image}} 0123456789ab"() {
          return { rc: 0, out: `${started ? now : was}\n` };
        },
        [`docker buildx imagetools inspect --format {{.Manifest.Digest}} ${ref}`]: { rc: 0, out: `${DIG}\n` },
        [`docker pull --quiet registry.example/team/app-a@${DIG}`]: { rc: 0, out: "" },
        [`docker image inspect --format {{.Id}} registry.example/team/app-a@${DIG}`]: { rc: 0, out: `${now}\n` },
        [`docker image inspect --format {{json .Config.Entrypoint}} ${was}`]: { rc: 0, out: "null\n" },
        [`docker image inspect --format {{json .Config.Cmd}} ${was}`]: { rc: 0, out: "null\n" },
        [`docker image inspect --format {{json .Config.Entrypoint}} ${now}`]: { rc: 0, out: "null\n" },
        [`docker image inspect --format {{json .Config.Cmd}} ${now}`]: { rc: 0, out: "null\n" },
        [`docker history --no-trunc --format {{json .CreatedBy}} ${was}`]: hist("1.3"),
        [`docker history --no-trunc --format {{json .CreatedBy}} ${now}`]: hist("1.4"),
        get "docker compose up -d --no-deps --pull never web"() {
          started = up === 0;
          return { rc: up, out: "" };
        },
      },
    };
  };
  const composeCfg = { containers: { composeDir: "/srv.test/compose", staleImageDays: 0, services: { web: { policy: "auto" as const } } } };
  test("compose step: an auto service with a new approved image is pulled by its digest and held, never started and no tag moved; rc stays 0", async () => {
    // Fails on: the compose step in finishRun (run-steps.ts): an approved image was started, or pulled under the service's tag.
    const { answers } = composeAnswers(0);
    const r = await run({ answers }, { cfg: composeCfg });
    expect(r.summary.at(-1)).toBe("  containers: flag: HELD service web, reviewers approved, pulled, not started: a person decides");
    expect(r.calls.filter((c) => /^docker (compose (pull|up)|pull|tag)\b/.test(c))).toEqual([PULL]);
    expect(r.rc).toBe(0);
  });
  test("compose step: a run that cannot take the compose lock skips the step: nothing pulled or started, rc 0, the other run's state left alone", async () => {
    // Fails on: the compose lock in finishRun (run-steps.ts): two runs of one host both ran the step and the last write of compose-checks.json won.
    const { answers } = composeAnswers(0);
    const events: string[] = [];
    const r = await run({ answers }, { cfg: composeCfg, ownerLock: { take: async (p) => (events.push(`take ${p}`), false), release: async (p) => void events.push(`release ${p}`) } });
    expect(events.filter((e) => !e.includes("brew-live"))).toEqual(["take /state.test/compose.lock"]);
    expect(r.summary.at(-1)).toBe("  containers: flag: compose step skipped, another run of this host holds the compose lock");
    expect(r.calls.filter((c) => c.startsWith("docker compose"))).toEqual([]);
    expect(r.rc).toBe(0);
  });
  const SKIP_ID = (c: string) => `sha256:${c.repeat(64)}`;
  const keptRecord = JSON.stringify({
    web: { was: SKIP_ID("a"), pulled: SKIP_ID("b"), image: SKIP_ID("c"), replicas: 1, check: "failed: http status 503" },
    api: { was: SKIP_ID("a"), pulled: SKIP_ID("b"), image: SKIP_ID("d"), replicas: 1, check: "failed: http status 503" },
  });
  test("compose step: a run that skips the step on the held lock still names a kept failure: FAILED (kept), the compose:<service> token, rc 1, and the file is not written", async () => {
    // Fails on: the skip result in finishRun (run-steps.ts): a skipped run reported only the flag, so its summary, notice, rc and last-run.json (last write wins) lost a failure another run had kept.
    const { answers } = composeAnswers(0);
    const r = await run({ answers, files: { "/state.test/compose-checks.json": keptRecord } }, { cfg: composeCfg, ownerLock: { take: async () => false, release: async () => {} } });
    const why = "another run of this host holds the compose lock";
    expect(r.summary.at(-1)).toBe(`  containers: FAILED (kept): service api failed its check on ${SKIP_ID("d")}; not re-checked this run, ${why}; FAILED (kept): service web failed its check on ${SKIP_ID("c")}; not re-checked this run, ${why}; flag: compose step skipped, ${why}`);
    expect(r.rc).toBe(1);
    expect(JSON.parse(r.files.get("/state.test/last-run.json")!).failed).toEqual(["compose:api", "compose:web"]);
    expect(r.files.get("/state.test/compose-checks.json")).toBe(keptRecord);
    expect(r.calls.filter((c) => c.startsWith("docker compose"))).toEqual([]);
  });
  test("compose step: a skipped run whose failed-check state cannot be read says so: FAILED, the state token, rc 1", async () => {
    // Fails on: the state read in the skip result of finishRun (run-steps.ts): an unreadable file read as no failure and the skipped run was rc 0.
    const { answers } = composeAnswers(0);
    const r = await run({ answers, files: { "/state.test/compose-checks.json": "{not json" } }, { cfg: composeCfg, ownerLock: { take: async () => false, release: async () => {} } });
    expect(r.summary.at(-1)).toMatch(/^ {2}containers: FAILED: compose failed-check state could not be read: .*; flag: compose step skipped, another run of this host holds the compose lock$/);
    expect(r.rc).toBe(1);
    expect(JSON.parse(r.files.get("/state.test/last-run.json")!).failed).toEqual(["compose-state"]);
    expect(r.files.get("/state.test/compose-checks.json")).toBe("{not json");
  });
  test("compose step: a lock that cannot be taken (the take throws) is a failure: the step is skipped, FAILED names the error, the compose:lock token and rc 1, kept failures are still named, nothing is released", async () => {
    // Fails on: the catch around the take in finishRun (run-steps.ts): a throwing take either ran the step without the lock, aborted the run, or was a quiet flag at rc 0 that skipped compose every run on a persistent lock fault.
    const { answers } = composeAnswers(0);
    const events: string[] = [];
    const ownerLock = { take: async () => { throw new Error("EACCES: no lock dir"); }, release: async (p: string) => void events.push(`release ${p}`) };
    const r = await run({ answers, files: { "/state.test/compose-checks.json": keptRecord } }, { cfg: composeCfg, ownerLock });
    const why = "the compose lock could not be taken (EACCES: no lock dir)";
    expect(r.summary.at(-1)).toBe(`  containers: FAILED (kept): service api failed its check on ${SKIP_ID("d")}; not re-checked this run, ${why}; FAILED (kept): service web failed its check on ${SKIP_ID("c")}; not re-checked this run, ${why}; FAILED: compose step skipped, ${why}`);
    expect(r.calls.filter((c) => c.startsWith("docker compose"))).toEqual([]);
    expect(events).toEqual([]);
    expect(r.rc).toBe(1);
    expect(JSON.parse(r.files.get("/state.test/last-run.json")!).failed).toEqual(["compose:api", "compose:web", "compose:lock"]);
  });
  test("compose step: the compose lock is held while the step runs and released after it; a dry run takes none", async () => {
    // Fails on: the release in finishRun (run-steps.ts): the lock stayed held and the next run of the host skipped its compose step; on a dry run the lock is not taken.
    const events: string[] = [];
    const ownerLock = { take: async (p: string) => (events.push(`take ${p}`), true), release: async (p: string) => void events.push(`release ${p}`) };
    const { answers } = composeAnswers(0);
    const r = await run({ answers }, { cfg: composeCfg, ownerLock });
    expect(r.calls).toContain(PULL);
    expect(events.filter((e) => !e.includes("brew-live"))).toEqual(["take /state.test/compose.lock", "release /state.test/compose.lock"]);
    events.length = 0;
    await run({ answers: composeAnswers(0).answers }, { cfg: composeCfg, dryRun: true, ownerLock });
    expect(events).toEqual([]);
  });
  test("compose step: the compose lock is released when the step throws, and the error still propagates", async () => {
    // Fails on: the finally around composeStep in finishRun (run-steps.ts): a release after the call was skipped by the throw, and the lock stayed held.
    const { answers } = composeAnswers(0);
    const h = fakeHost({ answers });
    const events: string[] = [];
    const ownerLock = { take: async (p: string) => (events.push(`take ${p}`), true), release: async (p: string) => void events.push(`release ${p}`) };
    const exec: typeof h.exec = (argv, o) => (argv.join(" ") === "docker compose version" ? Promise.reject(new Error("exec exploded")) : h.exec(argv, o));
    await expect(applyHost(testConfig(composeCfg), exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(0).typeB, ownerLock, now: new Date(2026, 9, 22, 7, 0) })).rejects.toThrow("exec exploded");
    expect(events.filter((e) => !e.includes("brew-live"))).toEqual(["take /state.test/compose.lock", "release /state.test/compose.lock"]);
  });
  test("compose step: a failed check kept from an earlier run stays FAILED while the service runs that image, with no pull; rc 1", async () => {
    // Fails on: the failedChecks store passed to composeStep in finishRun (run-steps.ts): without it the failure was gone next run.
    const svc = { policy: "auto" as const, check: { kind: "exec" as const, argv: ["/bin/app", "selftest"], timeoutMs: 1000 }, rollback: false };
    const cfg = { containers: { ...composeCfg.containers, services: { web: svc } } };
    const { answers, was, now } = composeAnswers(0);
    answers["docker compose exec -T web /bin/app selftest"] = { rc: 1, out: "" };
    const before = JSON.stringify({ web: { was: now, pulled: was, image: was, replicas: 1, check: "failed: exit 1" } });
    const r = await run({ answers, files: { "/state.test/compose-checks.json": before } }, { cfg });
    expect(r.summary.at(-1)).toBe(`  containers: FAILED: service web still runs ${was}, which failed its check: exit 1`);
    expect(r.calls.filter((c) => /^docker (compose (pull|up)|pull)\b/.test(c))).toEqual([]);
    expect(JSON.parse(r.files.get("/state.test/compose-checks.json")!).web.check).toBe("failed: exit 1");
    expect(JSON.parse(r.files.get("/state.test/last-run.json")!).failed).toEqual(["compose:web"]);
    expect(r.rc).toBe(1);
  });
  test("compose step: a corrupt compose-checks.json is rc 1 and a compose-state failed token, and is left as it was", async () => {
    // Fails on: stateFailed in the rc and failed tokens of finishRun (run-steps.ts): an unread state read as none, rc 0.
    const svc = { policy: "auto" as const, check: { kind: "exec" as const, argv: ["/bin/app", "selftest"], timeoutMs: 1000 }, rollback: false };
    const cfg = { containers: { ...composeCfg.containers, services: { web: svc } } };
    const { answers } = composeAnswers(0);
    answers["docker compose exec -T web /bin/app selftest"] = { rc: 0, out: "" };
    const r = await run({ answers, files: { "/state.test/compose-checks.json": "{not json" } }, { cfg });
    expect(r.rc).toBe(1);
    expect(JSON.parse(r.files.get("/state.test/last-run.json")!).failed).toEqual(["compose-state"]);
    expect(r.files.get("/state.test/compose-checks.json")).toBe("{not json");
  });
  test("compose step: a dry run pulls and starts nothing", async () => {
    const { answers } = composeAnswers(0);
    const r = await run({ answers }, { cfg: composeCfg, dryRun: true });
    expect(r.summary.at(-1)).toBe("  containers: dry run: would pull service web");
    expect(r.calls.filter((c) => /^docker compose (pull|up)\b/.test(c))).toEqual([]);
  });
  test("reviewer health: a reviewer that cannot answer is one loud summary row, the log and the notice; the run still goes on and rc is unchanged", async () => {
    // Fails on: the health check call at the start of runApply (run.ts): the summary had no reviewer row, so a retired model held reviews silently.
    const want = "model example-model unavailable (404): reviews will hold; fix the reviewer config";
    const r = await run({}, { cfg: { notify: ["send-notice"] }, health: async () => ({ model: "example-model", status: "404" }) });
    expect(r.summary.at(-1)).toBe(`  reviewer: ${want}`);
    expect(r.log).toContain(`reviewer: ${want}`);
    expect(r.calls.some((c) => c.startsWith("send-notice") && c.includes(want))).toBe(true);
    expect(r.rc).toBe(0);
    expect(r.summary.some((l) => l.includes("brew:"))).toBe(true);
    const d = await run({}, { dryRun: true, health: async () => ({ model: "example-model", status: "404" }) });
    expect(d.summary.at(-1)).toBe(`  reviewer: ${want}`);
  });
  test("reviewer health: an answering reviewer adds no row and no log line", async () => {
    const r = await run({}, { health: async () => undefined });
    expect(r.summary.some((l) => l.includes("reviewer:"))).toBe(false);
    expect(r.log.some((l) => l.startsWith("reviewer:"))).toBe(false);
  });
  test("reviewers list from the config (no injected reviewer): a down primary and a healthy backup give the degraded row, and the backup is the one asked", async () => {
    // Fails on: the `cfg.reviewers` list in runApply (run.ts): a config list was ignored, so the primary alone was checked and named unavailable.
    const seen = { primary: 0, backup: 0 };
    const down = Bun.serve({ port: 0, fetch: () => (seen.primary++, new Response("not configured", { status: 404 })) });
    const up = Bun.serve({ port: 0, fetch: () => (seen.backup++, Response.json({ choices: [{ message: { content: "ok" } }] })) });
    try {
      const mk = (name: string, model: string, s: ReturnType<typeof Bun.serve>) => ({ type: "openai" as const, name, baseUrls: [`http://127.0.0.1:${s.port}`], model, retryDelaysMs: [1] });
      const h = fakeHost({});
      const res = await applyHost(testConfig({ reviewers: [mk("primary", "retired-model", down), mk("backup", "example-model", up)] }), h.exec, h.fs, { dryRun: false, typeB: fakeTypeB(0).typeB, now: new Date(2026, 9, 22, 7, 0) });
      expect(res.summary.at(-1)).toBe("  reviewer: model retired-model failed the check (404): reviewer backup answers instead; fix the reviewer config");
      expect([seen.primary, seen.backup]).toEqual([1, 1]);
    } finally {
      down.stop(true);
      up.stop(true);
    }
  });
  test("containers lane: not configured means no lane and no docker call", async () => {
    const r = await run({});
    expect(r.summary.some((l) => l.includes("containers:"))).toBe(false);
    expect(r.calls.some((c) => c.startsWith("docker"))).toBe(false);
  });
  test("8: the end-of-run notice and the unported phases are in the summary", async () => {
    const r = await run({}, { cfg: { notify: ["send-notice"] } });
    expect(r.summary).toContain("  mas:  not checked — the App Store phase is not in oupdate");
    expect(r.npm).toMatch(/; claude-code: not configured$/);
    expect(parsePrevSummary(r.text, "hosta")!.npm.claudeCode).toBeUndefined();
    expect(r.log.at(-1)).toBe("[notify] 📋 hosta host-update done (oupdate)");
    expect(r.calls.filter((c) => c.startsWith("send-notice 📋 hosta host-update done (oupdate)"))).toHaveLength(1);
    const d = await run({}, { dryRun: true, cfg: { notify: ["send-notice"] } });
    expect(d.calls.some((c) => c.startsWith("send-notice"))).toBe(false);
  });

  test("9: no notify command configured is said once in the log and on the brew line (a line a log reader keeps)", async () => {
    // Mutant caught (re-review 6): a separate "  notify:" summary line, which a log reader's brew|npm|mas filter drops.
    const r = await run({});
    expect(r.log.filter((l) => l.startsWith("notify: not configured"))).toHaveLength(1);
    expect(r.brew).toBe("  brew: nothing to update; notify: not configured — notices were logged only");
    expect(r.summary.filter((l) => l.startsWith("  ")).map((l) => l.trim().split(":")[0])).toEqual(["brew", "npm", "mas"]);
    expect((await run({}, { cfg: { notify: ["send-notice"] } })).brew).toBe("  brew: nothing to update");
  });

  test("9b: notify [] is log-only by choice: notices are logged, nothing is sent, and no not-configured note", async () => {
    const r = await run({}, { cfg: { notify: [] } });
    expect(r.brew).toBe("  brew: nothing to update");
    expect(r.log.some((l) => l.startsWith("notify: not configured"))).toBe(false);
    expect(r.log.at(-1)).toBe("[notify] 📋 hosta host-update done (oupdate)");
    expect(r.calls.some((c) => c.includes("host-update done"))).toBe(false);
  });

  test("11: with two deferred services, a dependency keg goes to the service that holds it", async () => {
    // Mutant caught: the old fallback handed any keg not named after a service to deferred[0] (svc1).
    const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nsvc2 77 u txt REG 1,4 1 2 /brew/Cellar/libdep/1.0/lib/libdep.dylib\n";
    const r = await run({ dirs: ["/brew/Cellar"], lsof: [lsof], ps: { "77": { comm: "svc2", command: "svc2 serve", ppid: "1" } }, files: { [SVC1.waiter]: "", [SVC2.waiter]: "" } }, { cfg: { deferred: [SVC1, SVC2] } });
    expect(r.calls).toContain(`/bin/bash ${SVC2.waiter} --holder`);
    expect(r.calls).not.toContain(`/bin/bash ${SVC1.waiter} --holder`);
    expect(r.brew).toContain("svc2 stale — waiter already running");
  });

  test("12: a failed brew list --pinned is a warning in the summary; repo pins still hold", async () => {
    const r = await run({
      formulas: "duckdb", verbose: "duckdb (1) < 2", formulaTaps: { duckdb: "homebrew/core" }, rc: { "brew list --pinned": 1 },
      pinFiles: [{ repo: "example-repo", path: "/repos.test/example-repo/pins.json", text: '{"brew":{"duckdb":"1"}}' }],
    });
    expect(r.brew).toContain("WARNING: brew list --pinned failed (rc 1) — brew pins not read, repo pins still held");
    expect(r.brew).toContain("PINNED: duckdb(example-repo)");
  });

  test("13: a tap-qualified exclusion entry matches the bare cask name", async () => {
    // Mutant caught: named() looked up only the candidate's segments, never the entry's.
    const r = await run({ casks: "big app", caskTaps: { big: "homebrew/cask", app: "homebrew/cask" }, verbose: "big (1) != 2\napp (1.0) != 1.1" }, { cfg: { caskExclude: ["example/tf/big"] } });
    expect(r.calls).not.toContain("brew upgrade --cask --greedy big");
    expect(r.log.some((l) => l.startsWith("big ("))).toBe(false);
  });
});

describe("slice 7 re-review", () => {
  test("2: an npm timeout after an earlier package was updated keeps it, the pending list and the review in the log", async () => {
    // Mutant caught: npmSection's own log and status, returned only at the end (pkg1 and the review vanished).
    const r = await run({ npmOutdated: JSON.stringify({ one: { current: "1.0.0", latest: "1.1.0" }, two: { current: "1.0.0", latest: "1.1.0" } }), timeout: ["npm install -g two@"] });
    // Mutant caught (re-review 2): NpmRun.pending never read.
    expect(r.npm).toMatch(/^ {2}npm: {2}FAILED — two; upgraded: one; not completed — still pending: two; /);
    expect(r.log).toContain("Pending npm upgrades:");
    expect(r.log.some((l) => l.startsWith("┌─ review npm"))).toBe(true);
    const s = parsePrevSummary(r.text, "hosta")!;
    expect(s.npm.upgraded).toEqual(["one"]);
    expect(s.npm.failed).toEqual(["two"]);
  });

  test("2: a restart timeout keeps the relink note and the restarts already made", async () => {
    // Mutant caught: b.restarted assigned only when restartUpgraded returned.
    const r = await run({
      formulas: "good-a good-b", verbose: "good-a (1.0) < 1.1\ngood-b (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core", "good-b": "homebrew/core" },
      files: { "/Library/LaunchDaemons/sh.brew.good-a.plist": "", "/Library/LaunchDaemons/sh.brew.good-b.plist": "" },
      timeout: ["sudo -n launchctl kickstart -k system/sh.brew.good-b"],
    });
    expect(r.brew).toMatch(/^ {2}brew: FAILED: timeout:launchctl-kickstart; upgraded: good-a good-b; restarted: good-a\(sys\)/);
  });

  test("2: a restart helper that runs past its restartHelper.timeoutSec through the real wrapper and real exec is FAILED to restart, not a phase timeout; the run goes on", async () => {
    // Mutant caught: the helper call sent through the phase-stopping wrapper (PhaseTimeout: "FAILED: timeout:helper.test", cleanup never reached).
    const HELPER = "/usr/local/sbin/helper.test";
    const h = fakeHost({
      formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" },
      files: { "/Library/LaunchDaemons/sh.brew.good-a.plist": "", [HELPER]: "" },
    });
    const exec: Exec = (argv, o) => (argv.join(" ") === `sudo -n ${HELPER} good-a` ? realExec(["/bin/sh", "-c", "sleep 30"], o) : h.exec(argv, o));
    const res = await applyHost(testConfig({ restartHelper: { path: HELPER, packages: ["good-a"], timeoutSec: 1 } }), exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(0).typeB, now: new Date(2026, 9, 22, 7, 0) });
    const brew = brewLine(res.summary);
    expect(brew).not.toContain("timeout:");
    expect(brew).toContain("good-a(FAILED to restart)");
    // The package whose restart failed keeps its old keg: the run's cleanup names it as skipped (the fixture has no other package to clean).
    expect(res.log).toContain("  good-a: its restart was not made cleanly — cleanup skips good-a (its old keg stays; a process may still run from it)");
    await new Promise((r) => setTimeout(r, KILL_GRACE_MS + 200));
  }, 20_000);

  test("the stale-keg step's helper call, past restartHelper.timeoutSec through the real wrapper and real exec, is named in the log, not a phase timeout; the run goes on", async () => {
    // Mutant caught: restartExec dropped from the kegEnv in run.ts (the stale-keg helper call then ends the brew phase: "FAILED: timeout:helper.test").
    const HELPER = "/usr/local/sbin/helper.test";
    const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ngood-a 77 u txt REG 1,4 1 2 /brew/Cellar/good-a/1.0/bin/good-a\n";
    const h = fakeHost({
      formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" }, dirs: ["/brew/Cellar"], lsof: [lsof], ps: { "77": { comm: "good-a", ppid: "1" } },
      files: { "/Library/LaunchDaemons/sh.brew.good-a.plist": "", [HELPER]: "" },
    });
    const listDir = h.fs.listDir;
    h.fs.listDir = async (d) => (d === "/Library/LaunchDaemons" ? ["sh.brew.good-a.plist"] : listDir(d));
    // Step 2's helper call (the first) answers at once, so the call that runs past its bound is the stale-keg step's.
    let helperCalls = 0;
    const exec: Exec = async (argv, o) => {
      const line = argv.join(" ");
      if (line === "launchctl print system/sh.brew.good-a") return { rc: 0, out: "system/sh.brew.good-a = {\n\tstate = running\n\tpid = 77\n}\n", err: "" };
      return line === `sudo -n ${HELPER} good-a` && ++helperCalls > 1 ? realExec(["/bin/sh", "-c", "sleep 30"], o) : h.exec(argv, o);
    };
    const res = await applyHost(testConfig({ npm: null, restartHelper: { path: HELPER, packages: ["good-a"], timeoutSec: 1 } }), exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB(0).typeB, now: new Date(2026, 9, 22, 7, 0) });
    expect(helperCalls).toBe(2);
    expect(brewLine(res.summary)).not.toContain("timeout:");
    expect(res.log).toContain(`  TIMEOUT after 1000 ms: sudo -n ${HELPER} good-a — restart helper killed (a root process may not be signalled)`);
    expect(h.calls).toContain("brew cleanup");
  }, 20_000);

  describe("step 2's helper still running as root: the stale-keg step does not restart the same package again", () => {
    const HELPER = "/usr/local/sbin/helper.test";
    const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ngood-a 77 u txt REG 1,4 1 2 /brew/Cellar/good-a/1.0/bin/good-a\n";
    const probe = async (byLaunchdPid: boolean, keep?: { child: { pid: number }; files?: Record<string, string> }) => {
      // A live process in its own group stands for the root helper that outlived its bound.
      const child = keep?.child ?? Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
      try {
        const h = fakeHost({
          formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" }, dirs: ["/brew/Cellar"], lsof: [lsof], ps: { "77": { comm: "good-a", ppid: "1" } },
          files: { "/Library/LaunchDaemons/sh.brew.good-a.plist": "", [HELPER]: "", ...keep?.files },
        });
        const listDir = h.fs.listDir;
        h.fs.listDir = async (d) => (d === "/Library/LaunchDaemons" ? ["sh.brew.good-a.plist"] : listDir(d));
        const exec: Exec = async (argv, o) => {
          const line = argv.join(" ");
          if (line === `sudo -n ${HELPER} good-a`) {
            h.calls.push(line);
            return { rc: 143, out: "", err: "", timedOut: true, pid: child.pid };
          }
          if (line === "launchctl print system/sh.brew.good-a" || (byLaunchdPid && line === "launchctl print system")) {
            const out = line === "launchctl print system" ? "system = {\n\tservices = {\n\t\t      77      - \tsh.brew.good-a\n\t}\n}\n" : "system/sh.brew.good-a = {\n\tstate = running\n\tpid = 77\n}\n";
            return { rc: 0, out, err: "" };
          }
          return h.exec(argv, o);
        };
        const res = await applyHost(testConfig({ npm: null, restartHelper: { path: HELPER, packages: ["good-a"] } }), exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB(0).typeB, now: new Date(2026, 9, 22, 7, 0) });
        return { res, calls: h.calls, pid: child.pid, files: h.files };
      } finally {
        if (!keep) {
          (child as ReturnType<typeof Bun.spawn>).kill("SIGKILL");
          await (child as ReturnType<typeof Bun.spawn>).exited;
        }
      }
    };
    test("a helper of a package with no pending record is kept in a file: the next run does not start a second one", async () => {
      // Fails on: the saveHelperSeeds call after each step (run.ts keepHelpers): run 2 then runs the helper again beside the one still going.
      const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
      try {
        const first = await probe(true, { child });
        const seed = first.files.get("/state.test/helper-seeds.json");
        expect(JSON.parse(seed ?? "{}")["good-a"].pid).toBe(child.pid);
        const second = await probe(true, { child, files: { "/state.test/helper-seeds.json": seed! } });
        expect(second.calls.filter((c) => c.includes(HELPER))).toEqual([]);
        // The same run without the file starts one: the hold above is the file's.
        const bare = await probe(true, { child });
        expect(bare.calls.filter((c) => c.includes(HELPER))).toEqual([`sudo -n ${HELPER} good-a`]);
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
    }, 30_000);
    test("(b) a stop part-way through the restart step still writes the helper seed", async () => {
      // Fails on: no stop task for the seed save (run.ts): a run stopped before its step ended lost the helper, and the next run started a second one.
      const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
      try {
        const h = fakeHost({
          formulas: "good-a good-b", verbose: "good-a (1.0) < 1.1\ngood-b (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core", "good-b": "homebrew/core" }, dirs: ["/brew/Cellar"], lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n"],
          files: { "/Library/LaunchDaemons/sh.brew.good-a.plist": "", "/Library/LaunchDaemons/sh.brew.good-b.plist": "", [HELPER]: "" },
        });
        let seenAtStop: string | undefined;
        const exec: Exec = async (argv, o) => {
          const line = argv.join(" ");
          if (line === `sudo -n ${HELPER} good-a`) return { rc: 143, out: "", err: "", timedOut: true, pid: child.pid };
          // The next package's restart, in the same step: the signal arrives here.
          if (line === "sudo -n launchctl kickstart -k system/sh.brew.good-b") {
            await runStopTasks();
            seenAtStop = h.files.get("/state.test/helper-seeds.json");
          }
          return h.exec(argv, o);
        };
        await applyHost(testConfig({ npm: null, restartHelper: { path: HELPER, packages: ["good-a"] } }), exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB(0).typeB, now: new Date(2026, 9, 22, 7, 0) });
        expect(seenAtStop).toBeDefined();
        expect(JSON.parse(seenAtStop!)["good-a"].pid).toBe(child.pid);
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
    }, 30_000);
    test("a stop before the pending records are loaded writes no warning and keeps the file", async () => {
      // Fails on: the stop task of the seed save registered before `rcPending` is declared (run.ts): the covered closure threw a ReferenceError and the run logged a false warning.
      const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
      try {
        const seeds = `${JSON.stringify({ other: { pid: child.pid } })}\n`;
        const h = fakeHost({ formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" }, dirs: ["/brew/Cellar"], lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n"], files: { "/state.test/helper-seeds.json": seeds } });
        let stopped = false;
        // The first read of the stuck-state file comes after the stop task is registered and before the pending records are loaded.
        const fs = { ...h.fs, exists: async (p: string) => {
          if (!stopped && p.endsWith("pending-state.tsv")) {
            stopped = true;
            await runStopTasks();
          }
          return h.fs.exists(p);
        } };
        const res = await applyHost(testConfig({ npm: null }), h.exec, fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB(0).typeB, now: new Date(2026, 9, 22, 7, 0) });
        expect(stopped).toBe(true);
        expect(res.log.some((l) => l.includes("could not write"))).toBe(false);
        expect(JSON.parse(h.files.get("/state.test/helper-seeds.json")!).other.pid).toBe(child.pid);
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
    }, 30_000);
    test("a helper whose record another run deleted during this run is kept in the seed file", async () => {
      // Fails on: the covered closure of saveHelperSeeds in run.ts keepHelpers (a key read from this run's rcPending counts as carried by a record): the record is gone from disk, the file leaves the helper out, and the next run holds nothing for it.
      const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
      try {
        const path = pendingPath("/state.test", "example/tap/other");
        const record = { formula: "example/tap/other", full: "example/tap/other", rack: "/brew/Cellar/other", from: "1", beforeRan: true, at: "t", helperPid: child.pid, helperStarted: helperStartTime(child.pid) };
        const h = fakeHost({ formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" }, dirs: ["/brew/Cellar"], lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n"], files: { [path]: `${JSON.stringify(record)}\n` } });
        // Another run ends the check and deletes the record right after this run has read it.
        const dir = path.slice(0, path.lastIndexOf("/"));
        const listDir = h.fs.listDir;
        h.fs.listDir = async (d) => (d === dir ? ["example%2Ftap%2Fother.json"] : listDir(d));
        const readFile = h.fs.readFile;
        h.fs.readFile = async (p) => {
          const t = await readFile(p);
          if (p === path) h.files.delete(path);
          return t;
        };
        await applyHost(testConfig({ npm: null }), h.exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB(0).typeB, now: new Date(2026, 9, 22, 7, 0) });
        expect(h.files.has(path)).toBe(false);
        expect(JSON.parse(h.files.get("/state.test/helper-seeds.json") ?? "{}").other?.pid).toBe(child.pid);
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
    }, 30_000);
    test("the stale daemon found by its launchd pid: no kickstart while the helper runs", async () => {
      // Mutant caught: helperRunning not carried from step 2 to the stale-keg step (it then ran `sudo -n launchctl kickstart -k system/sh.brew.good-a`).
      const r = await probe(true);
      expect(r.calls.filter((c) => c.includes("kickstart") || c.includes(HELPER))).toEqual([`sudo -n ${HELPER} good-a`]);
      expect(r.res.log.some((l) => l.includes(`its restart helper (pid ${r.pid}) is still running from the restart step`))).toBe(true);
    }, 20_000);
    test("the stale daemon found by its plist name: no second helper alongside the first", async () => {
      // Mutant caught: as above (it then ran the helper a second time).
      const r = await probe(false);
      expect(r.calls.filter((c) => c.includes("kickstart") || c.includes(HELPER))).toEqual([`sudo -n ${HELPER} good-a`]);
    }, 20_000);
  });

  test("2: a stale-keg re-scan timeout keeps the handoff note; a linkage timeout keeps the stale-keg note", async () => {
    // Mutant caught: the handoff note only in staleKegCheck's return value (lost when its re-scan timed out).
    const SVC = { name: "svc", waiter: "/conf.test/svc-waiter.sh", holdFile: "/state.test/svc-hold", quarantineFile: "/state.test/svc-q", outcomeFile: "/state.test/svc-out", restartLog: "/state.test/svc.log" };
    const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nsvc 77 u txt REG 1,4 1 2 /brew/Cellar/svc/1.0/bin/svc\n";
    // The first lsof answers; the re-scan after the handoff times out (timeout matching is by prefix, so script it by count).
    const h = fakeHost({ dirs: ["/brew/Cellar"], lsof: [lsof], files: { [SVC.waiter]: "" }, ps: { "77": { comm: "svc", ppid: "1" } } });
    let n = 0;
    const exec: typeof h.exec = async (argv, o) => (argv[0]!.endsWith("lsof") && ++n === 2 ? { rc: 143, out: "", err: "", timedOut: true } : h.exec(argv, o));
    const res = await applyHost(testConfig({ deferred: [SVC], npm: null }), exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB });
    expect(brewLine(res.summary)).toMatch(/^ {2}brew: FAILED: timeout:lsof; .*svc stale — waiter already running/);
    const lk = await run({ dirs: ["/brew/Cellar"], lsof: [lsof], files: { [SVC.waiter]: "" }, ps: { "77": { comm: "svc", ppid: "1" } }, timeout: ["brew linkage"] }, { cfg: { deferred: [SVC] } });
    expect(lk.brew).toContain("svc stale — waiter already running");
    expect(lk.brew).toContain("FAILED: timeout:brew-linkage");
  });

  test("2: a timed-out launchctl label query falls back to the plist name and never fails the brew phase", async () => {
    // Mutant caught: kegEnv.query left on the step's exec (the timeout stopped the stale-keg step as FAILED).
    const lsof = ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME", "bun 77 u txt REG 1,4 1 2 /brew/Cellar/bun/1.0_old/bin/bun", "bun 78 u txt REG 1,4 1 2 /brew/Cellar/bun/1.1/bin/bun"].join("\n");
    const h = fakeHost({ dirs: ["/brew/Cellar", "/brew/Cellar/bun/1.1"], lsof: [lsof, lsof.split("\n").filter((l) => !l.includes(" 77 ")).join("\n")], ps: { "77": { comm: "bun", ppid: "1" } }, timeout: ["launchctl print system", "launchctl print gui/501"] });
    const fs = { ...h.fs, listDir: async (p: string) => (p === "/Library/LaunchDaemons" ? ["sh.brew.bun.plist"] : []) };
    // The plist-name label is confirmed before its restart: launchd runs pid 77 under it.
    const shown = "system/sh.brew.bun = {\n\tstate = running\n\tpid = 77\n}\n";
    const exec: typeof h.exec = async (argv, o) => (argv.join(" ") === "launchctl print system/sh.brew.bun" ? (h.calls.push(argv.join(" ")), { rc: 0, out: shown, err: "" }) : h.exec(argv, o));
    const res = await applyHost(testConfig({ npm: null }), exec, fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB });
    expect(res.log).toContain("    launchctl print gui/501 timed out — falling back to the plist name");
    expect(h.calls).toContain("sudo -n launchctl kickstart -k system/sh.brew.bun");
    expect(brewLine(res.summary)).not.toContain("FAILED");
    expect(res.summary.join("\n")).toContain("restarted onto new keg: bun");
  });

  test("a deferred entry's `label` reaches the stale-keg step from the config: a python job under it, on a stale library, goes to the waiter, never kickstarted; without the label it is restarted (OUP-710)", async () => {
    // Fails on: run-steps.ts `deferredLabels` dropped from the staleKegCheck options: the config's label never reached the check and the service was kickstarted, live requests and all.
    const lsof = ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME", "python 77 u txt REG 1,4 1 2 /brew/Cellar/openssl/1.0_old/lib/libssl.dylib"].join("\n");
    const print = "system = {\n\tservices = {\n\t\t      77      - \tcom.vendor.example-server\n\t}\n}\n";
    const entry = { name: "example", waiter: "/conf.test/svc-waiter.sh", holdFile: "/state.test/svc-hold", quarantineFile: "/state.test/svc-q", outcomeFile: "/state.test/svc-out", restartLog: "/state.test/svc.log" };
    const go = async (deferred: ApplyConfig["deferred"]) => {
      const h = fakeHost({ dirs: ["/brew/Cellar"], lsof: [lsof], ps: { "77": { comm: "python", ppid: "1" } }, files: { "/conf.test/svc-waiter.sh": "" } });
      const exec: typeof h.exec = async (argv, o) => (argv.join(" ") === "launchctl print system" ? { rc: 0, out: print, err: "" } : h.exec(argv, o));
      const res = await applyHost(testConfig({ npm: null, deferred }), exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB });
      return { h, res };
    };
    const labeled = await go([{ ...entry, label: ["com.vendor.example-server"] }]);
    expect(labeled.h.calls.filter((c) => c.includes("kickstart"))).toEqual([]);
    expect(labeled.res.summary.join("\n")).toContain("example stale");
    const plain = await go([entry]);
    expect(plain.res.summary.join("\n")).not.toContain("example stale");
    expect(plain.h.calls.some((c) => c.includes("kickstart") && c.includes("com.vendor.example-server"))).toBe(true);
  });
  test("a formula whose label a deferred entry lists is never kickstarted by the restart step, with a name that differs from the entry's (OUP-710)", async () => {
    // Fails on: restartUpgraded matching the entry by name only (restarts.ts): the labeled service's formula was kickstarted at once, live requests cut.
    const h = fakeHost({ formulas: "example-server", verbose: "example-server (0.1) < 0.2", formulaTaps: { "example-server": "homebrew/core" }, files: { "/Library/LaunchDaemons/homebrew.mxcl.example-server.plist": "" } });
    const entry = { name: "example", waiter: "/conf.test/svc-waiter.sh", holdFile: "/state.test/svc-hold", quarantineFile: "/state.test/svc-q", outcomeFile: "/state.test/svc-out", restartLog: "/state.test/svc.log", label: ["homebrew.mxcl.example-server"] };
    const res = await applyHost(testConfig({ npm: null, deferred: [entry] }), h.exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB });
    expect(h.calls).toContain("brew upgrade example-server");
    expect(h.calls.filter((c) => c.includes("kickstart"))).toEqual([]);
    expect(res.summary.join("\n")).toContain("example-server(deferred to idle waiter)");
  });

  test("2: a labelRestart owner command reaches the run's detached spawn, with the label appended", async () => {
    // Mutant caught: labelRestart or spawnDetached not passed from the run to the stale-keg check.
    const lsof = ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME", "bun 77 u txt REG 1,4 1 2 /brew/Cellar/bun/1.0_old/bin/bun"].join("\n");
    const print = "system = {\n\tservices = {\n\t\t      77      - \torg.example.agent-daemon\n\t}\n}\n";
    const h = fakeHost({ dirs: ["/brew/Cellar"], lsof: [lsof], ps: { "77": { comm: "bun", ppid: "1" } } });
    const exec: typeof h.exec = async (argv, o) => (argv.join(" ") === "launchctl print system" ? { rc: 0, out: print, err: "" } : h.exec(argv, o));
    const res = await applyHost(testConfig({ npm: null, labelRestart: { "org.example.agent-daemon": ["/opt/owner.test/restart-when-quiet"] } }), exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB });
    expect(h.spawned).toContainEqual(["/opt/owner.test/restart-when-quiet", "org.example.agent-daemon"]);
    expect(h.calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(res.summary.join("\n")).toContain("STALE KEG: bun handed to restart-when-quiet (org.example.agent-daemon)");
  });

  test("3: a failed query never reads as nothing approved", async () => {
    // Mutant caught: "FAILED: timeout:brew-update; nothing approved for upgrade".
    const r = await run({ ...BREW, timeout: ["brew update"] });
    expect(r.brew).toMatch(/^ {2}brew: FAILED: timeout:brew-update(;|$)/);
    expect(r.brew).not.toContain("nothing approved");
  });

  test("5: timeout tokens name the real command and package", async () => {
    const { timeoutToken } = await import("../../src/apply/run.ts");
    // Mutants caught: `git -C …` → timeout:-C, `sudo -n …` → timeout:-n, `@scope/b` → b.
    expect(timeoutToken(["git", "-C", "/tap.test", "rev-parse", "HEAD"])).toBe("timeout:git-rev-parse");
    expect(timeoutToken(["sudo", "-n", "launchctl", "kickstart", "-k", "system/x"])).toBe("timeout:launchctl-kickstart");
    expect(timeoutToken(["sudo", "-n", "/usr/local/sbin/helper.test", "svc"])).toBe("timeout:helper.test");
    expect(timeoutToken(["npm", "update", "-g", "@scope/b"])).toBe("@scope/b");
    expect(timeoutToken(["npm", "install", "-g", "@scope/b@3.0.0"])).toBe("@scope/b");
    expect(timeoutToken(["npm", "install", "-g", "tool@1.1.0"])).toBe("tool");
    expect(timeoutToken(["brew", "upgrade", "--cask", "--greedy", "app"])).toBe("app");
    expect(timeoutToken(["brew", "upgrade", "example/svc/svc"])).toBe("svc");
    expect(timeoutToken(["/usr/sbin/lsof", "-nP", "-w", "-d", "txt,mem"])).toBe("timeout:lsof");
    expect(timeoutToken(["/opt.test/bin/claude", "update"])).toBe("timeout:claude-update");
  });
});

describe("slice 7 re-review 2", () => {
  const SVC = { name: "svc", waiter: "/conf.test/svc-waiter.sh", holdFile: "/state.test/svc-hold", quarantineFile: "/state.test/svc-q", outcomeFile: "/state.test/svc-out", restartLog: "/state.test/svc.log" };
  const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nsvc 77 u txt REG 1,4 1 2 /brew/Cellar/svc/1.0/bin/svc\n";

  test("a re-scan lsof that fails (not a timeout) keeps the handoff note beside the failure", async () => {
    // Mutant caught: the re-scan failure note replaced the handoff note, and the run's `staleNote || handoffNotes` dropped it.
    const h = fakeHost({ dirs: ["/brew/Cellar"], lsof: [lsof], files: { [SVC.waiter]: "" }, ps: { "77": { comm: "svc", ppid: "1" } } });
    let n = 0;
    const exec: typeof h.exec = async (argv, o) => (argv[0]!.endsWith("lsof") && ++n === 2 ? { rc: 1, out: "", err: "" } : h.exec(argv, o));
    const res = await applyHost(testConfig({ deferred: [SVC], npm: null }), exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB });
    expect(brewLine(res.summary)).toContain("STALE-KEG CHECK FAILED: lsof unusable on re-scan (/usr/sbin/lsof); svc stale — waiter already running");
  });

  test("the stale-keg, relink and linkage detail lines are in the run log", async () => {
    // Mutants caught: `log` dropped from the staleKegCheck, relinkUpgraded or linkageCheck call (their lines vanished).
    const r = await run({
      formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" },
      dirs: ["/brew/Cellar", "/brew/var/homebrew/linked"], lsof: [lsof], files: { [SVC.waiter]: "" }, ps: { "77": { comm: "svc", command: "svc serve", ppid: "1" } },
      rc: { "brew linkage --test good-a": 1 },
    }, { cfg: { deferred: [SVC] } });
    expect(r.log).toContain("  STALE KEG: svc — pid 77 (svc serve) still running from 1.0, which no longer exists");
    expect(r.log).toContain("  good-a: upgraded but NOT linked — relinking before restart");
    expect(r.log).toContain("  LINKAGE FAILED: brew linkage --test (unparsed, see log); fix: brew reinstall --build-from-source <formula>");
  });
});

describe("slice 7 re-review 3", () => {
  test("no done notice once stopping, even through a notify command that would run", async () => {
    // Mutant caught: the isStopping check before the done notice removed (the fake host's notify command never short-circuits).
    const h = fakeHost({});
    const res = await applyHost(testConfig({ notify: ["send-notice"], npm: null }), h.exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB, isStopping: () => true });
    expect(h.calls.some((c) => c.startsWith("send-notice 📋"))).toBe(false);
    expect(res.log.some((l) => l.includes("host-update done"))).toBe(false);
    const go = fakeHost({});
    await applyHost(testConfig({ notify: ["send-notice"], npm: null }), go.exec, go.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB, isStopping: () => false });
    expect(go.calls.some((c) => c.startsWith("send-notice 📋"))).toBe(true);
  });
});

describe("slice 7 follow-up", () => {
  test("in the run, a timed-out holder probe hands off and the brew line says so", async () => {
    // Mutant caught: the waiter env on the run's throwing exec (a timed-out probe stopped the stale-keg step, no handoff).
    const SVC = { name: "svc", waiter: "/conf.test/svc-waiter.sh", holdFile: "/state.test/svc-hold", quarantineFile: "/state.test/svc-q", outcomeFile: "/state.test/svc-out", restartLog: "/state.test/svc.log" };
    const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nsvc 77 u txt REG 1,4 1 2 /brew/Cellar/svc/1.0/bin/svc\n";
    const r = await run({ dirs: ["/brew/Cellar"], lsof: [lsof], files: { [SVC.waiter]: "" }, ps: { "77": { comm: "svc", ppid: "1" } }, timeout: [`/bin/bash ${SVC.waiter} --holder`] }, { cfg: { deferred: [SVC] } });
    expect(r.spawned).toEqual([["/bin/bash", SVC.waiter, "/brew/Cellar/svc/1.0"]]);
    expect(r.brew).toContain("svc stale — restart handed to waiter (pid 4242) (holder check timed out)");
    expect(r.brew).not.toContain("timeout:");
  });
});

describe("Claude Code native update in the npm phase (port 12c)", () => {
  const CC = "/opt.test/claude-native/bin/claude";
  const ccCalls = (calls: string[]) => calls.filter((c) => c.startsWith(CC));
  const cc = (script: HostScript = {}, o: Parameters<typeof run>[1] = {}) => run({ executables: [CC], ...script }, { ...o, cfg: { claudeCode: CC, ...o.cfg } });

  test("an update reports the version after it on the npm line, and prev-log reads it", async () => {
    // Mutants caught: the step not run (no update call), the version read before the update, the part dropped from the npm line.
    const r = await cc({ claudeUpdateOut: "Checking for updates\nSuccessfully updated from 1.0.0 to 2.0.0\n" });
    expect(ccCalls(r.calls)).toEqual([`${CC} update`, `${CC} --version`]);
    expect(r.callOpts.find((c) => c.line === `${CC} update`)?.opts).toMatchObject({ maxBytes: LOG_STREAM_BYTES, tail: true });
    expect(r.npm).toBe("  npm:  nothing to update; claude-code: 2.0.0");
    const at = r.log.indexOf("--- claude code (native) ---");
    expect(at).toBeGreaterThan(r.log.findIndex((l) => l.startsWith("--- npm")));
    expect(r.log.slice(at + 1, at + 3)).toEqual(["  Checking for updates", "  Successfully updated from 1.0.0 to 2.0.0"]);
    expect(parsePrevSummary(r.text, "hosta")!.npm).toEqual({ upgraded: [], flagged: false, failed: [], unrecognized: [], claudeCode: "2.0.0" });
    expect(r.rc).toBe(0);
  });

  test("a failed update is FAILED with its rc and the version it is stuck on; prev-log sees a failure", async () => {
    // Mutants caught: rc ignored (reported as the version), the version left out, parseNpm reading FAILED as fine.
    const r = await cc({ rc: { [`${CC} update`]: 1 }, claudeVersion: "1.0.0" });
    expect(r.npm).toBe("  npm:  nothing to update; claude-code: FAILED (rc=1, on 1.0.0)");
    const s = parsePrevSummary(r.text, "hosta")!;
    expect(s.npm.claudeCode).toBe("1.0.0");
    expect(s.npm.claudeCodeFailed).toBe(true);
    expect(r.rc).toBe(1);
  });

  test("a wholly broken binary (update and --version fail) still reports, on unknown, and the run goes on", async () => {
    // Mutant caught: a failed --version's stdout taken as the version ("dyld:"), or the step thrown away.
    const r = await cc({ rc: { [`${CC} update`]: 1 }, claudeVersion: null }, { cfg: { notify: ["send-notice"] } });
    expect(r.npm).toBe("  npm:  nothing to update; claude-code: FAILED (rc=1, on unknown)");
    expect(r.summary).toContain("  mas:  not checked — the App Store phase is not in oupdate");
    expect(r.calls.some((c) => c.startsWith("send-notice 📋"))).toBe(true);
    const s = parsePrevSummary(r.text, "hosta")!;
    expect(s.npm.claudeCodeFailed).toBe(true);
    expect(s.npm.claudeCode).toBeUndefined();
  });

  test("--version failing after a good update reports unknown", async () => {
    const r = await cc({ claudeVersion: null });
    expect(r.npm).toBe("  npm:  nothing to update; claude-code: unknown");
  });

  test("an update that times out is FAILED (a timeout entry prev-log counts as failed); --version still runs and the run finishes", async () => {
    // Mutants caught: the timeout escaping the step (no summary), no FAILED — entry, the run's timeout not passed.
    const timeouts: (number | undefined)[] = [];
    const h = fakeHost({ executables: [CC], timeout: [`${CC} update`], claudeVersion: "1.0.0" });
    const exec: typeof h.exec = async (argv, o) => {
      if (argv[0] === CC) timeouts.push(o?.timeoutMs);
      return h.exec(argv, o);
    };
    const res = await applyHost(testConfig({ claudeCode: CC, timeoutMs: 777 }), exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB });
    expect(timeouts).toEqual([777, 777]);
    const line = npmLine(res.summary);
    expect(line).toBe("  npm:  FAILED — timeout:claude-update; nothing to update; claude-code: FAILED (timeout, on 1.0.0)");
    expect(res.log).toContain(`  TIMEOUT after 777 ms: ${CC} update — killed; npm phase FAILED (timeout:claude-update)`);
    const s = parsePrevSummary([...res.log, ...res.summary].join("\n"), "hosta")!;
    expect(s.npm.failed).toEqual(["timeout:claude-update"]);
    expect(s.npm.claudeCodeFailed).toBe(true);
    expect(s.npm.claudeCode).toBe("1.0.0");
    expect(res.rc).toBe(1);
  });

  test("with npm null the step still runs, its timeout on the npm line (never the brew line)", async () => {
    // Mutant caught: phase left at "brew" when the npm step is skipped, so the timeout landed on the brew line.
    const r = await cc({ timeout: [`${CC} update`] }, { cfg: { npm: null } });
    expect(r.npm).toBe("  npm:  FAILED — timeout:claude-update; not managed here (apply.npm is null); claude-code: FAILED (timeout, on 2.0.0)");
    expect(r.brew).not.toContain("timeout:claude");
  });

  test("not configured: no call, the npm line says so", async () => {
    // Mutant caught: a default path probed or run when apply.claudeCode is absent.
    const r = await run({ executables: [CC] });
    expect(ccCalls(r.calls)).toEqual([]);
    expect(r.calls.some((c) => c.includes("claude"))).toBe(false);
    expect(r.npm).toBe("  npm:  nothing to update; claude-code: not configured");
    expect(parsePrevSummary(r.text, "hosta")!.npm.claudeCode).toBeUndefined();
  });

  test("configured but not executable: skipped silently, as the bash, no claude-code part", async () => {
    // Mutant caught: the step run without the executable check (or a part/log line added).
    const r = await cc({ executables: [] });
    expect(ccCalls(r.calls)).toEqual([]);
    expect(r.npm).toBe("  npm:  nothing to update");
    expect(r.log).not.toContain("--- claude code (native) ---");
  });

  test("dry run: the would-run line, no calls at all, claude-code: dry-run", async () => {
    // Mutants caught: update run in a dry run; --version called in a dry run.
    const r = await cc({}, { dryRun: true });
    expect(ccCalls(r.calls)).toEqual([]);
    expect(r.log).toContain("  DRY RUN - would run: claude update");
    expect(r.npm).toBe("  npm:  nothing to update; claude-code: dry-run");
  });

  test("stopping: nothing runs; stopped during the update: no --version", async () => {
    // Mutants caught: the isStopping check before the update removed; the one before --version removed.
    const h = fakeHost({ executables: [CC] });
    const res = await applyHost(testConfig({ claudeCode: CC }), h.exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB, isStopping: () => true });
    expect(ccCalls(h.calls)).toEqual([]);
    expect(npmLine(res.summary)).toMatch(/; claude-code: not run \(oupdate is stopping\)$/);
    let stop = false;
    const g = fakeHost({ executables: [CC] });
    const exec: typeof g.exec = async (argv, o) => {
      if (argv.join(" ") === `${CC} update`) {
        stop = true;
        return { rc: 143, out: "", err: "" };
      }
      return g.exec(argv, o);
    };
    const r2 = await applyHost(testConfig({ claudeCode: CC }), exec, g.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB, isStopping: () => stop });
    expect(ccCalls(g.calls)).toEqual([]);
    expect(npmLine(r2.summary)).toMatch(/; claude-code: FAILED \(rc=143, on unknown\)$/);
  });
});

describe("app bundles", () => {
  const APP = { name: "exampleapp", app: "/Applications/Example.app", repo: "owner/exampleapp", asset: "x" };
  const net = (releases: AppNet["releases"]): AppNet => ({ releases, download: async () => {}, sha256: async () => "", exists: async () => false, mkdir: async () => {}, remove: async () => {} });
  test("none configured: the phase is silent", async () => {
    const r = await run(BREW);
    expect(r.text).not.toContain("--- app bundles ---");
  });
  test("a bundle that cannot be checked is FAILED in the brew line and fails the run", async () => {
    const r = await run(BREW, { cfg: { appBundles: [APP] }, appNet: net(async () => { throw new Error("offline"); }) });
    expect(r.text).toContain("--- app bundles ---");
    expect(r.brew).toContain("app:exampleapp");
    expect(r.rc).toBe(1);
  });
  test("an entry that throws is FAILED app:<name> and the entries after it still run", async () => {
    // Fails on: the catch around appBundleUpgrade in appBundlesSection (run-brew.ts): one throw ended the step and the run.
    const second = { ...APP, name: "exampletwo", app: "/Applications/Two.app" };
    const wrapExec = (e: HostExec): HostExec => async (argv, o) => {
      if (argv.join(" ").includes("/Applications/Example.app")) throw new Error("EACCES: plist");
      return e(argv, o);
    };
    const r = await run(BREW, { cfg: { appBundles: [APP, second] }, appNet: net(async () => { throw new Error("offline"); }), wrapExec });
    expect(r.brew).toContain("app:exampleapp");
    expect(r.brew).toContain("app:exampletwo");
    expect(r.text).toContain("exampleapp: failed: EACCES: plist");
    expect(r.rc).toBe(1);
  });
});

describe("app bundles: waivers", () => {
  const APP = { name: "exampleapp", app: "/Applications/Example.app", repo: "owner/exampleapp", asset: "x" };
  test("the waivers are read once per run, and a damaged store is one warning line, not one per entry", async () => {
    // Fails on: the read inside appBundleUpgrade instead of appBundlesSection (run-brew.ts): once per entry, and a warning per entry.
    const reads: string[] = [];
    const second = { ...APP, name: "exampletwo", app: "/Applications/Two.app" };
    const net: AppNet = {
      releases: async () => { throw new Error("offline"); }, download: async () => {}, sha256: async () => "", exists: async () => false, mkdir: async () => {}, remove: async () => {},
      readStore: async (p) => (/waivers\.json$/.test(p) && reads.push(p), "{not json"),
    };
    const r = await run(BREW, { cfg: { appBundles: [APP, second] }, appNet: net });
    // The release records of the entries are read through the same store: only the waivers file is counted.
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatch(/waivers\.json$/);
    expect(r.text.match(/WARNING: could not read the waivers/g)).toHaveLength(1);
    expect(r.text).toContain("none applied");
  });
  test("no warning when the store is simply not there", async () => {
    // Fails on: a missing file counted as damaged.
    const net: AppNet = { releases: async () => { throw new Error("offline"); }, download: async () => {}, sha256: async () => "", exists: async () => false, mkdir: async () => {}, remove: async () => {}, readStore: async () => undefined };
    const r = await run(BREW, { cfg: { appBundles: [APP] }, appNet: net });
    expect(r.text).not.toContain("could not read the waivers");
  });
});

describe("app bundles: a staged copy", () => {
  test("makeNotify tells a caller whether the notice went out: false only when the notify command failed", async () => {
    // Fails on: the `return false` after a failed notify command in makeNotify (run-ctx.ts): the staged notice was recorded as told when it was not.
    const sent: string[][] = [];
    const exec = (rc: number): Exec => async (argv) => (sent.push(argv), { rc, out: "", err: "" });
    const log: string[] = [];
    expect(await makeNotify(testConfig({ notify: ["/bin/notify"] }), exec(1), false, log)("hello")).toBe(false);
    expect(await makeNotify(testConfig({ notify: ["/bin/notify"] }), exec(0), false, log)("hello")).toBeUndefined();
    expect(sent).toEqual([["/bin/notify", "hello"], ["/bin/notify", "hello"]]);
    expect(await makeNotify(testConfig({ notify: [] }), exec(1), false, log)("hello")).toBeUndefined();
    expect(log).toContain("  the notice could not be sent");
  });
  test("its note rides the brew line beside a nothing-to-update core: no FAILED, no upgraded, no STUCK", () => {
    // Fails on: appNotes in assembleBrew (run-brew.ts): the staged note was dropped from the summary row the digest reads.
    const note = "exampleapp staged: 0.7.1 is ready at /Applications/Example.app.staged-oupdate-0.7.1, a person swaps it (move the old app aside, move this one in, restart)";
    const b = newBrewState(true);
    b.nothing = true;
    b.appNotes.push(note);
    const rt = { dryRun: false, b, notify: async () => {}, step: async () => {}, quarantined: undefined, cfg: { notify: [] } } as never;
    expect(assembleBrew(rt)).toBe(`nothing to update; ${note}`);
    expect(b.appUpgraded).toEqual([]);
    expect(b.failed).toEqual([]);
  });
  test("a staged copy and a stopped check go through the section itself: the staged row is not an upgrade, and the run's stop flag reaches the lane", async () => {
    // Fails on: the result switch and the isStopping wiring in appBundlesSection (run-brew.ts): counting staged as upgraded there, or dropping the isStopping option, turns one half red.
    const ENTRY = { name: "exampleapp", app: "/Applications/Example.app", repo: "owner/exampleapp", asset: "x", stageOnly: true };
    const rel = { tag_name: "v0.7.1", name: "v0.7.1", prerelease: false, draft: false, assets: [{ name: "example.dmg", browser_download_url: "https://github.com/owner/exampleapp/releases/download/v0.7.1/example.dmg", digest: `sha256:${"0".repeat(64)}` }] };
    const STAGED = "/Applications/Example.app.staged-oupdate-0.7.1";
    // installed 0.7.0, a passing 0.7.1 copy lies at the staged name: the lane answers without any download
    const x: HostExec = async (argv) => {
      const [cmd, ...a] = argv;
      const path = a.at(-1) ?? "";
      const vers = path.includes(".staged-oupdate-") ? "0.7.1" : "0.7.0";
      if (cmd === "/usr/bin/plutil") return { rc: 0, out: `${a[1] === "CFBundleShortVersionString" ? vers : a[1] === "CFBundleIdentifier" ? "app.exampleapp" : ""}\n`, err: "" };
      if (cmd === "codesign") return { rc: 0, out: "", err: "TeamIdentifier=TEAMAAAAA1\n" };
      if (cmd === "/usr/bin/plutil" || cmd === "/usr/bin/codesign") return { rc: 0, out: "", err: "" };
      if (cmd === "/usr/sbin/spctl") return { rc: 0, out: `${path}: accepted\nsource=Notarized Developer ID\norigin=Example (TEAMAAAAA1)\n`, err: "" };
      if (cmd === "/usr/bin/find" && a.includes("-type")) return { rc: 0, out: STAGED, err: "" };
      return { rc: 0, out: "", err: "" };
    };
    const ctx = (stopping: boolean) => {
      const log: string[] = [];
      const notices: string[] = [];
      const written = new Map<string, string>();
      const b = newBrewState(true);
      const net: AppNet = {
        releases: async () => [rel],
        download: async () => {}, sha256: async () => "", exists: async () => false, mkdir: async () => {}, remove: async () => {},
        lstat: async (p) => (p === STAGED ? "dir" : "none"), realpath: async (p) => p, read: async () => undefined, write: async (p, t) => void written.set(p, t), readStore: async () => undefined,
      };
      const rt = { opts: { isStopping: () => stopping, appNet: net }, dryRun: false, host: "fixture", r: {} as never, log, b, x, notify: async (t: string) => void notices.push(t), tbEnv: { git: async () => ({ rc: 0, out: "" }) }, cfg: { appBundles: [ENTRY], stateDir: "/s", notify: [], caps: {}, reviewBudgetMs: 1 }, fs: { spawnDetached: async () => 0 } } as never;
      return { log, notices, written, b, rt };
    };
    // everything passes: the section records a staged row, not an upgrade, and the notice is told and recorded
    const one = ctx(false);
    await appBundlesSection(one.rt);
    expect(one.b.appUpgraded).toEqual([]);
    expect(one.b.failed).toEqual([]);
    expect(one.b.flagged).toBe(false);
    expect(one.b.appNotes).toHaveLength(1);
    expect(one.b.appNotes[0]).toContain("staged: 0.7.1 is ready");
    expect(one.notices).toHaveLength(1);
    expect([...one.written.keys()].some((p) => p.endsWith("noticed"))).toBe(true);
    // oupdate is stopping: the section's flag must reach check() — without the wiring this copy would be staged from an unchecked bundle
    const two = ctx(true);
    await appBundlesSection(two.rt);
    expect(two.b.appUpgraded).toEqual([]);
    expect(two.b.failed).toEqual([]);
    expect(two.b.flagged).toBe(false);
    expect(two.b.appNotes).toEqual([]);
    expect(two.notices).toEqual([]);
    expect(two.log.join("\n")).toContain("was not checked");
    expect(two.log.join("\n")).toContain("oupdate is stopping");
  });
});

describe("os update step", () => {
  const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const os = { enabled: true, drainTimeoutS: 60, maxMinorOnly: true, allowLabels: [], authrestartUser: "ops", drainCommand: ["/opt/example/drain", "host"], passwordCommand: ["/opt/example/vault", "--stdout"], volumeOwner: "", go: [{ host: "hosta", ref: "ref-1", by: "lead", date: ymd(new Date(Date.now() - 86_400_000)), expires: ymd(new Date(Date.now() + 30 * 86_400_000)), labels: [] }], services: [], pendingMaxAgeDays: 3 };
  const LIST = "* Label: macOS Example 27.2.1-24Z99\n\tTitle: macOS Example 27.2.1, Version: 27.2.1, Size: 1K, Recommended: YES, Action: restart,\n";
  const answer = (drain: { rc: number; out: string }, seen: string[]) => (e: HostExec): HostExec => async (argv, o) => {
    const k = argv.join(" ");
    if (k === "/usr/sbin/softwareupdate -l") return { rc: 0, out: LIST, err: "" };
    if (k === "/usr/bin/sw_vers -productVersion") return { rc: 0, out: "27.2\n", err: "" };
    if (k === "fdesetup status") return { rc: 0, out: "FileVault is On.\n", err: "" };
    if (k === "fdesetup supportsauthrestart") return { rc: 0, out: "true\n", err: "" };
    if (k.startsWith("test -x ") || k.startsWith("test -f ") || k.startsWith("grep -qF ") || k.startsWith("sudo -n -l ") || k === "/usr/bin/sw_vers -buildVersion" || k.startsWith("sysctl ")) return { rc: 0, out: "x\n", err: "" };
    if (k.startsWith("sudo -n /usr/local/sbin/os-update install")) return { rc: 1, out: "", err: "" };
    if (k.startsWith("/opt/example/drain host ")) {
      seen.push(k);
      return k.includes(" drain ") ? { ...drain, err: "" } : { rc: 0, out: "", err: "" };
    }
    return e(argv, o);
  };
  test("off by default: the run never asks softwareupdate or the drain command", async () => {
    // Fails on: the enabled check in osUpdateStep (osupdate.ts) and the guard in osUpdateAfter (run.ts) together: a default config listed updates; either alone keeps it green.
    const seen: string[] = [];
    const r = await run(BREW, { wrapExec: answer({ rc: 0, out: "DRAINED hosta\n" }, seen) });
    expect(seen).toEqual([]);
    expect(r.calls.some((c) => /(^|\/)softwareupdate( |$)/.test(c))).toBe(false);
    expect(r.text).not.toContain("--- os update ---");
  });
  test.skipIf(process.platform !== "darwin")("enabled and busy: the os lines follow the summary block, the mark is released, the rc stays 0", async () => {
    // Fails on: the order in applyHost (run.ts): the step ran before the summary, or its lines never reached the log.
    const seen: string[] = [];
    const r = await run(BREW, { cfg: { osUpdate: os }, wrapExec: answer({ rc: 1, out: "still running on hosta: 1\n  r1  build example\n" }, seen) });
    const streamed = r.lines.join("\n");
    const i = streamed.indexOf("=== hosta summary ===");
    expect(i).toBeGreaterThan(0);
    expect(streamed.indexOf("--- os update ---")).toBeGreaterThan(i);
    expect(r.text).toContain("  os: macOS Example 27.2.1-24Z99 pending, host busy (r1 build example): not installed");
    expect(r.brew).not.toContain("os:");
    expect(seen).toEqual(["/opt/example/drain host drain hosta --timeout 60", "/opt/example/drain host undrain hosta"]);
    expect(r.rc).toBe(0);
  });
  test.skipIf(process.platform !== "darwin")("a drain that fails makes the rc 1", async () => {
    // Fails on: the rc from os.failed in osUpdateAfter (run.ts): a failed drain left the run green.
    const r = await run(BREW, { cfg: { osUpdate: os }, wrapExec: answer({ rc: 2, out: "" }, []) });
    expect(r.text).toContain("drain failed (rc 2)");
    expect(r.rc).toBe(1);
  });
  test.skipIf(process.platform !== "darwin")("a step that throws is os:error and rc 1, never an aborted run", async () => {
    // Fails on: the try/catch in osUpdateAfter (run.ts): a throw from the step turned a finished run into an abort (digest and cleanup skipped).
    const wrap = (e: HostExec): HostExec => async (argv, o) => {
      if (argv.join(" ") === "/usr/sbin/softwareupdate -l") throw new Error("boom ".repeat(100));
      return e(argv, o);
    };
    const r = await run(BREW, { cfg: { osUpdate: os }, wrapExec: wrap });
    expect(r.text).toContain("  os: failed: boom boom");
    expect(r.lines.join("\n")).toContain("--- os update ---");
    expect(r.rc).toBe(1);
    expect(r.text.split("\n").find((l) => l.startsWith("  os: failed"))!.length).toBeLessThan(230);
  });
  test.skipIf(process.platform !== "darwin")("a dry run only lists: no drain, no undrain", async () => {
    // Fails on: the dryRun pass-through in osUpdateAfter (run.ts): a dry run drained the host.
    const seen: string[] = [];
    const r = await run(BREW, { cfg: { osUpdate: os }, dryRun: true, wrapExec: answer({ rc: 0, out: "DRAINED hosta\n" }, seen) });
    expect(seen).toEqual([]);
    expect(r.text).toContain("  os: would install macOS Example 27.2.1-24Z99 after draining hosta");
  });
  test.skipIf(process.platform !== "darwin")("a stopping run does not start the step", async () => {
    // Fails on: the isStopping check in osUpdateAfter (run.ts): a stopped run drained the host.
    const seen: string[] = [];
    const h = fakeHost(BREW);
    const wrapped = answer({ rc: 0, out: "DRAINED hosta\n" }, seen)(h.exec);
    await applyHost(testConfig({ osUpdate: os }), wrapped, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB, localHost: "hosta", isStopping: () => true });
    expect(seen).toEqual([]);
  });
});

describe("release binaries", () => {
  const DIR = "/home.test/.example-engine/bin";
  const RB = { name: "example-engine", source: { kind: "github" as const, repo: "example-org/example-engine", asset: "^example-engine$" }, install: { shape: "versioned-dir" as const, dir: DIR, binary: "example-engine" }, sha256: { source: "asset-digest" as const }, cooldownDays: 2, maxBytes: 512 * 1024 * 1024 };
  const BYTES = "new bytes";
  const digest = `sha256:${new Bun.CryptoHasher("sha256").update(BYTES).digest("hex")}`;
  const rel = (published: string) => [{ tag_name: "v1.1.0", prerelease: false, draft: false, published_at: published, assets: [{ name: "example-engine", browser_download_url: "https://github.com/example-org/example-engine/releases/download/v1.1.0/example-engine", digest }] }];
  /** The lane's file operations are the env's: a stub that records the downloads and renames, not the run's fake fs. */
  const env = (releases: () => Promise<unknown[]>, events: string[] = []): BinEnv => ({
    releases: releases as BinEnv["releases"], download: async (u) => void events.push(`download ${u}`), sha256: async () => digest.slice(7), size: async () => BYTES.length,
    exists: async (p) => p === `${DIR}/1.0.0/example-engine`, listDir: async () => ["1.0.0"], mkdir: async () => {}, claim: async () => true, rename: async (a, b) => void events.push(`rename ${a} ${b}`),
    remove: async () => {}, writeText: async () => {}, chmod: async () => {}, mtimeMs: async () => 0, rmdir: async () => {}, unlink: async () => {}, isRealDir: async () => true,
  });
  test("none configured: the phase is silent", async () => {
    // Fails on: the empty-list return in releaseBinariesSection (run-brew.ts): a header was logged for a host with no binaries.
    expect((await run(BREW)).text).not.toContain("--- release binaries ---");
  });
  test("a newer release past its cooldown is installed beside the old one and named in the brew line; rc 0", async () => {
    // Fails on: the release-binaries step in run.ts and the upgraded branch of releaseBinariesSection (run-brew.ts): the lane never ran, or its note never reached the summary.
    const events: string[] = [];
    const r = await run(BREW, { cfg: { releaseBinaries: [RB] }, binEnv: env(async () => rel("2026-10-01T00:00:00Z"), events) });
    expect(r.text).toContain("--- release binaries ---");
    expect(r.brew).toContain("example-engine 1.0.0 -> 1.1.0 installed beside the old version");
    expect(events).toEqual(["download https://github.com/example-org/example-engine/releases/download/v1.1.0/example-engine", expect.stringMatching(/^rename .*\/\.oupdate-1\.1\.0\.[0-9a-f]{8}\.tmp .*\/1\.1\.0$/)]);
    expect(r.rc).toBe(0);
  });
  test("a release inside its cooldown is a held note, nothing downloaded, rc 0", async () => {
    // Fails on: the held branch of releaseBinariesSection (run-brew.ts): a hold was dropped from the summary or failed the run.
    const events: string[] = [];
    const r = await run(BREW, { cfg: { releaseBinaries: [RB] }, binEnv: env(async () => rel("2026-10-22T06:00:00-07:00"), events) });
    expect(r.brew).toContain("example-engine 1.1.0 held: ");
    expect(events).toEqual([]);
    expect(r.rc).toBe(0);
  });
  test("a held entry is recorded as held in last-run.json, an installed one as upgraded", async () => {
    // Fails on: the b.appHeld push in the held branch of releaseBinariesSection (run-brew.ts): last-run.json lost the held name, so the status line and the next run's report did not show it.
    const held = await run(BREW, { cfg: { releaseBinaries: [RB] }, binEnv: env(async () => rel("2026-10-22T06:00:00-07:00")) });
    expect(JSON.parse(held.files.get("/state.test/last-run.json")!).held).toContain("example-engine");
    const up = await run(BREW, { cfg: { releaseBinaries: [RB] }, binEnv: env(async () => rel("2026-10-01T00:00:00Z")) });
    const rec = JSON.parse(up.files.get("/state.test/last-run.json")!);
    expect(rec.upgraded).toContain("example-engine");
    expect(rec.held ?? []).not.toContain("example-engine");
  });
  test("a release list that cannot be read is FAILED bin:<name> and fails the run", async () => {
    // Fails on: the failed branch of releaseBinariesSection (run-brew.ts): the token was missing and rc stayed 0.
    const r = await run(BREW, { cfg: { releaseBinaries: [RB] }, binEnv: env(async () => { throw new Error("offline"); }) });
    expect(r.brew).toContain("bin:example-engine");
    expect(r.rc).toBe(1);
  });
  describe("the release-binaries lock", () => {
    const LOCK = "/state.test/release-binaries.lock";
    const lockOf = (events: string[], took = true) => ({ take: async (p: string) => (events.push(`take ${p}`), took), release: async (p: string) => void events.push(`release ${p}`) });
    test("a real run takes the lock before the lane and releases it after, even when an entry throws", async () => {
      // Fails on: the take/release around the loop in releaseBinariesSection (run-brew.ts): two runs could install into one directory, or the lock stayed held after a throw.
      const events: string[] = [];
      const base = env(async () => rel("2026-10-01T00:00:00Z"), events);
      const throwing: BinEnv = { ...base, listDir: async () => { events.push("lane"); throw new Error("EACCES"); } };
      await run(BREW, { cfg: { releaseBinaries: [RB], containers: undefined }, binEnv: throwing, ownerLock: lockOf(events) });
      const mine = events.filter((e) => e === "lane" || e.endsWith(LOCK));
      expect(mine).toEqual([`take ${LOCK}`, "lane", `release ${LOCK}`]);
    });
    test("a run that cannot take the lock skips the lane with a flag: nothing is read or downloaded, rc 0", async () => {
      // Fails on: the held branch of the lock take in releaseBinariesSection (run-brew.ts): the lane ran beside the other run.
      const events: string[] = [];
      const r = await run(BREW, { cfg: { releaseBinaries: [RB] }, binEnv: env(async () => rel("2026-10-01T00:00:00Z"), events), ownerLock: lockOf(events, false) });
      expect(r.text).toContain("release binaries skipped: another run of this host holds the release-binaries lock");
      expect(events.filter((e) => e.startsWith("download") || e.startsWith("rename") || e.startsWith("release "))).toEqual([]);
      expect(r.rc).toBe(0);
    });
    test("a lock take that throws is FAILED bin:lock, not a quiet skip", async () => {
      // Fails on: the catch around the take in releaseBinariesSection (run-brew.ts): a persistent lock fault skipped the lane every run at rc 0.
      const r = await run(BREW, { cfg: { releaseBinaries: [RB] }, binEnv: env(async () => rel("2026-10-01T00:00:00Z")), ownerLock: { take: async () => { throw new Error("EIO"); }, release: async () => {} } });
      expect(r.brew).toContain("bin:lock");
      expect(r.rc).toBe(1);
    });
    test("a dry run takes no lock", async () => {
      // Fails on: the dryRun guard on the take in releaseBinariesSection (run-brew.ts): a dry run took the lock and could block a real run.
      const events: string[] = [];
      await run(BREW, { cfg: { releaseBinaries: [RB] }, binEnv: env(async () => rel("2026-10-01T00:00:00Z")), dryRun: true, ownerLock: lockOf(events) });
      expect(events.filter((e) => e.endsWith(LOCK))).toEqual([]);
    });
  });
  test("an entry that throws is FAILED bin:<name> and the entries after it still run", async () => {
    // Fails on: the catch around releaseBinaryUpgrade in releaseBinariesSection (run-brew.ts): one throw skipped the later entries and the step.
    const events: string[] = [];
    const good = { ...RB, name: "example-two", install: { ...RB.install, dir: "/home.test/.two/bin" } };
    const base = env(async () => rel("2026-10-01T00:00:00Z"), events);
    let first = true;
    const binEnv: BinEnv = { ...base, listDir: async (d) => { if (first) { first = false; throw new Error("EACCES"); } return base.listDir(d); }, exists: async (p) => p.endsWith("/1.0.0/example-engine") };
    const r = await run(BREW, { cfg: { releaseBinaries: [RB, good] }, binEnv });
    expect(r.brew).toContain("bin:example-engine");
    expect(r.brew).toContain("example-engine failed: EACCES");
    expect(r.text).toContain("  example-engine: failed: EACCES");
    expect(r.brew).toContain("example-two 1.0.0 -> 1.1.0 installed");
    expect(r.rc).toBe(1);
  });
  test("a dry run downloads and renames nothing and says what it would do", async () => {
    // Fails on: the dryRun pass-through in releaseBinariesSection (run-brew.ts): a dry run installed.
    const events: string[] = [];
    const r = await run(BREW, { cfg: { releaseBinaries: [RB] }, binEnv: env(async () => rel("2026-10-01T00:00:00Z"), events), dryRun: true });
    expect(r.brew).toContain("example-engine: would install 1.1.0 beside 1.0.0");
    expect(events).toEqual([]);
  });
});

describe("stale owners in the run", () => {
  const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nbun 77 u txt REG 1,4 1 2 /brew/Cellar/bun/1.0_old/bin/bun\n";
  const gui = "gui/501 = {\n\tservices = {\n\t\t      77      - \torg.example.serving\n\t}\n}\n";
  const WAITER = ["/brew/bin/bun", "/app.test/src/cli.ts", "host", "--stale-owners-waiter", "--config", "/conf.test/config.json"];
  const DIR = "/state.test/owner-restarts";
  const OUT = `${DIR}/outcomes/000000000000001-1-1.txt`;
  async function ownerRun(files: Record<string, string> = {}, over: { argv?: string[] | null; dryRun?: boolean } = {}) {
    const h = fakeHost({ dirs: ["/brew/Cellar"], lsof: [lsof], ps: { "77": { comm: "bun", command: "bun serve.ts", ppid: "1" } }, files });
    // The owner dir lists its files; every other dir lists nothing, as in the fixture.
    const listDir = h.fs.listDir;
    h.fs.listDir = async (d) => (d.startsWith(DIR) ? [...h.files.keys()].filter((k) => k.startsWith(`${d}/`)).map((k) => k.slice(d.length + 1)) : listDir(d));
    const exec: typeof h.exec = async (argv, o) => (argv.join(" ") === "launchctl print gui/501" ? { rc: 0, out: gui, err: "" } : h.exec(argv, o));
    const res = await applyHost(testConfig({ npm: null, staleOwners: [{ match: "org.example.serv*", probe: ["/opt/svc.test/idle"] }] }), exec, h.fs, {
      dryRun: over.dryRun ?? false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB, ...(over.argv === null ? {} : { ownerWaiterArgv: over.argv ?? WAITER }),
    });
    return { ...h, res, summary: res.summary.join("\n") };
  }

  test("a stale job matching staleOwners is queued and the waiter started detached; never kickstarted", async () => {
    const r = await ownerRun();
    expect(r.calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(r.spawned).toEqual([WAITER]);
    const q = JSON.parse(r.files.get(`${DIR}/queue/gui%2F501%2Forg.example.serving.json`)!);
    expect(q).toEqual({ label: "org.example.serving", target: "gui/501/org.example.serving", pid: "77", keg: "/brew/Cellar/bun/1.0_old", probe: ["/opt/svc.test/idle"] });
    expect(r.summary).toContain("STALE KEG: bun(waiting for idle restart 1) still running from a deleted keg");
    expect(r.summary).toContain("owner restart waiter started (pid 4242) for org.example.serving");
  });
  for (const hung of [true, false]) {
    test(`a stale job queued while a restart helper ${hung ? "still runs as root: its waiter is not started beside it" : "returned normally: its waiter is started as before"}`, async () => {
      // Mutants caught: the waiter spawned straight from the stale-keg step beside a root helper (run-steps.ts); the deferred start run only when release checks are pending.
      const HELPER = "/usr/local/sbin/helper.test";
      const child = Bun.spawn(["/bin/sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
      try {
        const h = fakeHost({
          formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" }, dirs: ["/brew/Cellar"], lsof: [lsof], ps: { "77": { comm: "bun", command: "bun serve.ts", ppid: "1" } },
          files: { "/Library/LaunchDaemons/sh.brew.good-a.plist": "", [HELPER]: "" },
        });
        const listDir = h.fs.listDir;
        h.fs.listDir = async (d) => (d.startsWith(DIR) ? [...h.files.keys()].filter((k) => k.startsWith(`${d}/`)).map((k) => k.slice(d.length + 1)) : listDir(d));
        const exec: typeof h.exec = async (argv, o) => {
          const line = argv.join(" ");
          if (line === "launchctl print gui/501") return { rc: 0, out: gui, err: "" };
          if (line === `sudo -n ${HELPER} good-a` && hung) return { rc: 143, out: "", err: "", timedOut: true, pid: child.pid };
          return h.exec(argv, o);
        };
        const res = await applyHost(testConfig({ npm: null, restartHelper: { path: HELPER, packages: ["good-a"] }, staleOwners: [{ match: "org.example.serv*", probe: ["/opt/svc.test/idle"] }] }), exec, h.fs, {
          dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB, ownerWaiterArgv: WAITER,
        });
        expect(h.spawned).toEqual(hung ? [] : [WAITER]);
        expect(h.files.has(`${DIR}/queue/gui%2F501%2Forg.example.serving.json`)).toBe(true);
        if (hung) expect(res.log.some((l) => l.includes("owner restart waiter not started") && l.includes("still running as root"))).toBe(true);
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
    }, 20_000);
  }
  test("no waiter command (not started from the CLI): queued, and the summary says FAILED", async () => {
    const r = await ownerRun({}, { argv: null });
    expect(r.spawned).toEqual([]);
    expect(r.summary).toContain("owner restart waiter FAILED: no waiter command here");
  });
  test("the last outcome is reported and removed at the start; a failed label is not queued again", async () => {
    const r = await ownerRun({ [OUT]: "FAILED: org.example.serving not healthy after restart (no new pid) — rollback: x\n", [`${DIR}/failed`]: "org.example.serving\n" });
    expect(r.summary).toContain("owner restart waiter: FAILED: org.example.serving not healthy after restart (no new pid) — rollback: x");
    expect(r.files.has(OUT)).toBe(false);
    expect(r.spawned).toEqual([]);
    expect(r.summary).toContain("STALE KEG: bun(FAILED 1) still running from a deleted keg");
    expect(r.res.rc).toBe(0);
  });
  test("a label held busy last time is queued again and counted as held busy", async () => {
    const r = await ownerRun({ [OUT]: "held: busy org.example.serving (busy past 120 min)\n" });
    expect(r.spawned).toEqual([WAITER]);
    expect(r.summary).toContain("STALE KEG: bun(held busy 1) still running from a deleted keg");
  });
  test("dry run: nothing queued, started or removed", async () => {
    const r = await ownerRun({ [OUT]: "restarted org.example.serving\n" }, { dryRun: true });
    expect(r.spawned).toEqual([]);
    expect([...r.files.keys()].some((k) => k.includes("/queue/"))).toBe(false);
    expect(r.files.has(OUT)).toBe(true);
    expect(r.res.log).toContain("    dry-run: would queue gui/501/org.example.serving for an idle restart");
  });
});

describe("the bun this run executes", () => {
  test("Homebrew's bun is held out of the upgrade set and reported", async () => {
    const r = await run(
      { formulas: "bun good-a", verbose: "bun (1.0) < 1.1\ngood-a (1.0) < 1.1", formulaTaps: { bun: "homebrew/core", "good-a": "homebrew/core" } },
      { bunExec: "/brew/Cellar/bun/1.0/bin/bun" },
    );
    expect(r.log).toContain("  holding bun (runs under it)");
    expect(r.plan.holds).toEqual({ "formula:bun": "runs under it" });
    expect(r.calls).not.toContain("brew upgrade bun");
    expect(r.calls).toContain("brew upgrade good-a");
    expect(r.brew).toContain("HELD: bun (runs under it)");
    expect(r.brew).toContain("upgraded: good-a");
    expect(r.text).not.toContain("bun (1.0) < 1.1");
  });

  test("bun is upgraded when this run is not Homebrew's formula", async () => {
    const r = await run(
      { formulas: "bun", verbose: "bun (1.0) < 1.1", formulaTaps: { bun: "homebrew/core" } },
      { bunExec: "/nonexistent/oupdate-bun/bin/bun" },
    );
    expect(r.calls).toContain("brew upgrade bun");
    expect(r.log.some((l) => l.includes("runs under it"))).toBe(false);
  });
});

describe("brew update that fails", () => {
  test("its failure lines are the LAST five error lines of its output, one per line", async () => {
    const out = Array.from({ length: 8 }, (_, i) => `error: tap ${i} fetch failed`).join("\n");
    const r = await run({ ...BREW, answers: { "brew update": { rc: 1, out } } });
    const shown = r.log.filter((l) => /^    error: tap \d fetch failed$/.test(l));
    expect(shown).toEqual([3, 4, 5, 6, 7].map((i) => `    error: tap ${i} fetch failed`));
  });
});

describe("a dry run never moves the taps while a live apply runs on the host (OUP-700)", () => {
  const stale = { formulas: "git", formulaTaps: { git: "homebrew/core" }, verbose: "git (2.45.0) < 2.46.0\napp (1.0) != 1.1", casks: "app", caskTaps: { app: "homebrew/cask" }, lsof: [LSOF_NONE, LSOF_NONE] };
  const MARK = "/state.test/brew-live.lock";
  /** An owner lock that records who took and released what, in order with the brew calls, and answers `held` for a probe. */
  const marker = (o: { events?: string[]; heldBy?: boolean; take?: (p: string) => Promise<boolean> | boolean } = {}) => {
    const events = o.events ?? [];
    return {
      events,
      lock: {
        take: async (p: string) => (events.push(`take ${p}`), o.take ? o.take(p) : true),
        release: async (p: string) => void events.push(`release ${p}`),
        held: async (p: string) => (events.push(`probe ${p}`), o.heldBy ?? false),
      },
    };
  };
  const tracing = (events: string[]) => (e: HostExec): HostExec => async (argv, o) => {
    const line = argv.join(" ");
    if (line === "brew update") events.push("update");
    else if (/^brew (upgrade|reinstall)\b/.test(line)) events.push(`install ${line}`);
    return e(argv, o);
  };
  test("a throw out of the run between the marker's take and its release still releases it (applyHost's finally)", async () => {
    // Fails on: the release living only on the success path of runApply: a throw left the lock to the process, held until it exited.
    const m = marker();
    const h = fakeHost(stale);
    // The first line logged after the marker was taken throws, and so does every later one (the step's own "aborted" line included), so the throw leaves runApply.
    const onLine = () => {
      if (m.events.some((e) => e === `take ${MARK}`)) throw new Error("sink exploded");
    };
    await expect(applyHost(testConfig(), h.exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(0).typeB, ownerLock: m.lock, onLine, now: new Date(2026, 9, 22, 7, 0) })).rejects.toThrow("sink exploded");
    const marks = m.events.filter((e) => e.includes("brew-live"));
    expect(marks).toEqual([`take ${MARK}`, `release ${MARK}`]);
  });
  test("a live run takes the marker before brew update and releases it after the last brew install, the deferred casks included", async () => {
    // Fails on: runApply taking no marker at all.
    const m = marker();
    const r = await run(stale, { ownerLock: m.lock, wrapExec: tracing(m.events), sleeps: [] });
    const ev = m.events;
    expect(ev.indexOf(`take ${MARK}`)).toBeGreaterThanOrEqual(0);
    expect(ev.indexOf(`take ${MARK}`)).toBeLessThan(ev.indexOf("update"));
    const installs = ev.flatMap((e, i) => (e.startsWith("install ") ? [i] : []));
    expect(installs.length).toBeGreaterThan(0);
    expect(ev.some((e) => e.startsWith("install brew upgrade --cask"))).toBe(true);
    expect(ev.indexOf(`release ${MARK}`)).toBeGreaterThan(Math.max(...installs));
    expect(ev.filter((e) => e === `release ${MARK}`)).toHaveLength(1);
    expect(r.calls).toContain("brew upgrade git");
    expect(ev.some((e) => e.startsWith("probe"))).toBe(false);
  });
  test("a live run whose marker cannot be written logs that and goes on, unchanged, without waiting", async () => {
    const m = marker({ take: async () => { throw new Error("EACCES"); } });
    const sleeps: number[] = [];
    const r = await run(stale, { ownerLock: m.lock, wrapExec: tracing(m.events), sleeps });
    expect(r.log.some((l) => l.includes("brew marker: not recorded (EACCES)"))).toBe(true);
    expect(r.calls).toContain("brew upgrade git");
    expect(r.brew).not.toContain("FAILED");
    expect(sleeps).toEqual([]);
    expect(m.events.filter((e) => e.startsWith("take"))).toHaveLength(1);
    expect(m.events.some((e) => e.startsWith("release"))).toBe(false);
  });
  test("a take refused at the instant a dry run's probe held its shared lock is tried again a few times, a very short wait apart (well under a second in all), then taken", async () => {
    // Fails on: runApply taking the marker once: a probe's microsecond hold left the live run unmarked.
    let n = 0;
    const m = marker({ take: async () => ++n > 3 });
    const sleeps: number[] = [];
    const r = await run(stale, { ownerLock: m.lock, wrapExec: tracing(m.events), sleeps });
    expect(m.events.filter((e) => e.startsWith("take"))).toHaveLength(4);
    expect(sleeps).toEqual([40, 40, 40]);
    expect(r.log.some((l) => l.includes("brew marker: not recorded"))).toBe(false);
    expect(m.events.filter((e) => e.startsWith("release"))).toHaveLength(1);
  });
  test("a take refused on every try (another live run holds it) is logged as unmarked after the bounded tries, never waited for beyond them, and the run is unchanged", async () => {
    const m = marker({ take: async () => false });
    const sleeps: number[] = [];
    const r = await run(stale, { ownerLock: m.lock, wrapExec: tracing(m.events), sleeps });
    expect(m.events.filter((e) => e.startsWith("take"))).toHaveLength(5);
    expect(sleeps).toEqual([40, 40, 40, 40]);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThan(1000);
    expect(r.log.some((l) => l.includes("brew marker: not recorded (another process holds it"))).toBe(true);
    expect(r.calls).toContain("brew upgrade git");
    expect(r.brew).not.toContain("FAILED");
    expect(m.events.some((e) => e.startsWith("release"))).toBe(false);
  });
  test("a dry run that finds the marker held skips its brew update, goes on against the index as it is, and says skipped (log and summary), not failed", async () => {
    // Fails on: the dry-run update step (run-brew.ts) running brew update whatever the marker says.
    const m = marker({ heldBy: true });
    const r = await run(stale, { ownerLock: m.lock, wrapExec: tracing(m.events), dryRun: true });
    expect(m.events.filter((e) => e === "update")).toEqual([]);
    expect(m.events).toContain(`probe ${MARK}`);
    expect(r.log.some((l) => l.includes("brew update skipped: a live apply is running its brew work on this host"))).toBe(true);
    expect(r.log).toContain("dry-run: would upgrade git 2.45.0 -> 2.46.0");
    expect(r.brew).toContain("brew update skipped (a live apply is running on this host): the list is against the index as it is");
    expect(r.brew).not.toContain("failed");
    expect(r.rc).toBe(0);
    expect(m.events.some((e) => e.startsWith("take"))).toBe(false);
  });
  test("a dry run that finds no marker runs brew update as before", async () => {
    const m = marker({ heldBy: false });
    const r = await run(stale, { ownerLock: m.lock, wrapExec: tracing(m.events), dryRun: true });
    expect(m.events.filter((e) => e === "update")).toHaveLength(1);
    expect(r.brew).not.toContain("skipped");
  });
  test("a dry run whose marker probe throws (an error other than would-block) runs its brew update as today and logs that the marker could not be read", async () => {
    const m = marker();
    m.lock.held = async () => { throw new Error("flock error 22"); };
    const r = await run(stale, { ownerLock: m.lock, wrapExec: tracing(m.events), dryRun: true });
    expect(m.events.filter((e) => e === "update")).toHaveLength(1);
    expect(r.log.some((l) => l.includes("brew marker: could not be read (flock error 22); this dry run runs its brew update as it would with no live apply"))).toBe(true);
    expect(r.brew).not.toContain("skipped");
    expect(r.rc).toBe(0);
  });
  test("an empty outdated list in a dry run that skipped its update never reads as nothing to update", async () => {
    const m = marker({ heldBy: true });
    const r = await run({ formulas: "", verbose: "" }, { ownerLock: m.lock, dryRun: true });
    expect(r.log).toContain("brew: nothing to upgrade in the index as it is (this dry run's brew update was skipped)");
    expect(r.brew).toContain("nothing to upgrade in the index as it is");
  });
});

describe("a live run survives Homebrew's update lock being held (OUP-698)", () => {
  const LOCK_ERR = "Error: Another `brew update` process is already running.\nPlease wait for it to finish or terminate it to continue.\n";
  const stale = { formulas: "git", formulaTaps: { git: "homebrew/core" }, verbose: "git (2.45.0) < 2.46.0" };
  /** brew update answers the first `held` calls with the lock message (rc 1), the rest as the fixture does. */
  const lockFor = (held: number, seen: { n: number }) => (e: HostExec): HostExec => async (argv, o) => {
    if (argv.join(" ") === "brew update") {
      seen.n++;
      if (seen.n <= held) return { rc: 1, out: "", err: LOCK_ERR };
    }
    return e(argv, o);
  };
  test("the lock message, then success: it waits, retries, logs the retry, and the run upgrades as usual", async () => {
    // Fails on: the live update step (run-brew.ts) ending the brew phase at the first non-zero brew update.
    const seen = { n: 0 };
    const sleeps: number[] = [];
    const r = await run(stale, { wrapExec: lockFor(1, seen), sleeps });
    expect(seen.n).toBe(2);
    expect(sleeps).toEqual([30000]);
    expect(r.log.some((l) => l.includes("brew update: Homebrew's update lock is held by another brew update; retry 1 of 4 in 30 s"))).toBe(true);
    expect(r.calls).toContain("brew upgrade git");
    expect(r.brew).toContain("upgraded");
    expect(r.brew).not.toContain("FAILED");
  });
  test("the lock held on every try: bounded retries, then it fails exactly as before (brew phase ends, nothing upgraded)", async () => {
    const seen = { n: 0 };
    const sleeps: number[] = [];
    const r = await run(stale, { wrapExec: lockFor(99, seen), sleeps });
    expect(seen.n).toBe(5);
    expect(sleeps).toEqual([30000, 30000, 30000, 30000]);
    expect(r.log).toContain("  brew update exited 1 — a tap fetch likely failed; no formula or cask is upgraded against a stale tap:");
    expect(r.calls.filter((c) => c.startsWith("brew upgrade"))).toEqual([]);
    expect(r.brew).toContain("FAILED");
    expect(r.rc).toBe(1);
  });
  test("any other failure is not retried and does not wait", async () => {
    const seen = { n: 0 };
    const sleeps: number[] = [];
    const other = (e: HostExec): HostExec => async (argv, o) => (argv.join(" ") === "brew update" ? (seen.n++, { rc: 1, out: "", err: "Error: Failed to fetch https://example.invalid/tap\n" }) : e(argv, o));
    const r = await run(stale, { wrapExec: other, sleeps });
    expect(seen.n).toBe(1);
    expect(sleeps).toEqual([]);
    expect(r.brew).toContain("FAILED");
  });
  test("the lock message, then a timeout: the retry's timeout throws as before, no third try", async () => {
    // Fails on: the retry loop treating a timed-out retry as one more lock message (it would sleep and ask a third time).
    const seen = { n: 0 };
    const sleeps: number[] = [];
    const lockThenTimeout = (e: HostExec): HostExec => async (argv, o) => {
      if (argv.join(" ") !== "brew update") return e(argv, o);
      seen.n++;
      return seen.n === 1 ? { rc: 1, out: "", err: LOCK_ERR } : { rc: 124, out: "", err: "", timedOut: true };
    };
    const r = await run(stale, { wrapExec: lockThenTimeout, sleeps });
    expect(seen.n).toBe(2);
    expect(sleeps).toEqual([30000]);
    expect(r.brew).toContain("FAILED: timeout:brew-update");
    expect(r.calls.filter((c) => c.startsWith("brew upgrade"))).toEqual([]);
  });
  test("the lock message, then another failure: not retried again, and the phase ends as failed", async () => {
    const seen = { n: 0 };
    const sleeps: number[] = [];
    const lockThenOther = (e: HostExec): HostExec => async (argv, o) => {
      if (argv.join(" ") !== "brew update") return e(argv, o);
      seen.n++;
      return seen.n === 1 ? { rc: 1, out: "", err: LOCK_ERR } : { rc: 1, out: "", err: "Error: Failed to fetch https://example.invalid/tap\n" };
    };
    const r = await run(stale, { wrapExec: lockThenOther, sleeps });
    expect(seen.n).toBe(2);
    expect(sleeps).toEqual([30000]);
    expect(r.brew).toContain("FAILED");
    expect(r.calls.filter((c) => c.startsWith("brew upgrade"))).toEqual([]);
  });
  test("a message that only mentions another lock is not the update lock", async () => {
    const seen = { n: 0 };
    const sleeps: number[] = [];
    const other = (e: HostExec): HostExec => async (argv, o) => (argv.join(" ") === "brew update" ? (seen.n++, { rc: 1, out: "", err: "Error: Another `brew upgrade` process is already running.\n" }) : e(argv, o));
    await run(stale, { wrapExec: other, sleeps });
    expect(seen.n).toBe(1);
    expect(sleeps).toEqual([]);
  });
  test("a timeout is not retried: it throws as before", async () => {
    const sleeps: number[] = [];
    const r = await run({ ...stale, timeout: ["brew update"] }, { sleeps });
    expect(sleeps).toEqual([]);
    expect(r.brew).toContain("FAILED");
  });
  test("a dry run with the lock held goes on against the index as it is, never waits, and the log says the lock was held", async () => {
    const seen = { n: 0 };
    const sleeps: number[] = [];
    const r = await run(stale, { wrapExec: lockFor(99, seen), sleeps, dryRun: true });
    expect(seen.n).toBe(1);
    expect(sleeps).toEqual([]);
    expect(r.log.some((l) => l.includes("brew update: Homebrew's update lock is held by another brew update"))).toBe(true);
    expect(r.log).toContain("dry-run: would upgrade git 2.45.0 -> 2.46.0");
    expect(r.brew).toContain("brew update failed (rc 1)");
    expect(r.rc).toBe(0);
  });
});

describe("a dry run names what a live run would upgrade (OUP-694)", () => {
  /** A host whose tap index is stale: nothing is outdated until `brew update` has run, then git and libnghttp2 are. */
  const stale = (extra: Partial<HostScript> = {}) => {
    const script: HostScript = { formulas: "", verbose: "", formulaTaps: { git: "homebrew/core", libnghttp2: "homebrew/core" }, ...extra };
    const wrapExec = (inner: HostExec): HostExec => async (argv, opts) => {
      const res = await inner(argv, opts);
      if (argv.join(" ") === "brew update" && res.rc === 0) {
        script.formulas = "git libnghttp2";
        script.verbose = "git (2.45.0) < 2.46.0\nlibnghttp2 (1.61.0) < 1.62.0";
      }
      return res;
    };
    return { script, wrapExec };
  };
  const MUTATING = /^brew (upgrade|reinstall|cleanup|services|autoremove)\b|^(sudo|launchctl)\b/;

  test("the dry run runs brew update before it lists what is outdated, and names each Type A formula with both versions", async () => {
    // Fails on: the dry-run skip of brew update (run-brew.ts): a stale index said nothing was outdated, and the live run then upgraded git and libnghttp2.
    const { script, wrapExec } = stale();
    const r = await run(script, { dryRun: true, wrapExec });
    expect(r.calls.indexOf("brew update")).toBeGreaterThanOrEqual(0);
    expect(r.calls.indexOf("brew update")).toBeLessThan(r.calls.indexOf("brew outdated --formula"));
    expect(r.log).toContain("dry-run: would upgrade git 2.45.0 -> 2.46.0");
    expect(r.log).toContain("dry-run: would upgrade libnghttp2 1.61.0 -> 1.62.0");
    expect(r.brew).toContain("would upgrade: git 2.45.0 -> 2.46.0, libnghttp2 1.61.0 -> 1.62.0");
    expect(r.brew).not.toContain("nothing to update");
    expect(r.log.some((l) => l.includes("brew update skipped"))).toBe(false);
  });

  test("a Type A cask gets the same line", async () => {
    const strong = { sha256: "a".repeat(64), url: "https://e.test/app" };
    const r = await run({ lsof: [LSOF_NONE], casks: "app", caskTaps: { app: "homebrew/cask" }, verbose: "app (1.0) != 1.1", caskDefs: { app: strong }, installedCasks: { app: { tap: "homebrew/cask", ...strong } } }, { dryRun: true });
    expect(r.log).toContain("dry-run: would upgrade app 1.0 -> 1.1");
    expect(r.brew).toContain("would upgrade: app 1.0 -> 1.1");
  });

  test("the live run is unchanged: brew update once, upgrades after it, the summary says upgraded", async () => {
    const { script, wrapExec } = stale();
    const r = await run(script, { wrapExec });
    expect(r.calls.filter((c) => c === "brew update")).toHaveLength(1);
    expect(r.calls).toContain("brew upgrade git");
    expect(r.brew).toContain("upgraded: git libnghttp2");
    expect(r.brew).not.toContain("would upgrade");
  });

  test("a brew update that fails in a dry run: the run goes on against the index as it is, says so in the log and the summary, and never claims nothing", async () => {
    // Fails on: the failed-update handling for a dry run (run-brew.ts): the update was never tried, or its failure ended the phase.
    const out = "error: Failed to fetch tap\nfatal: could not read from remote";
    for (const [name, script] of [["index has nothing", { formulas: "", verbose: "" }], ["index has an older list", { formulas: "git", verbose: "git (2.45.0) < 2.45.1", formulaTaps: { git: "homebrew/core" } }]] as const) {
      const r = await run({ ...script, answers: { "brew update": { rc: 1, out } } }, { dryRun: true });
      expect(r.calls).toContain("brew outdated --formula");
      expect(r.log.some((l) => /brew update exited 1/.test(l) && /index as it is/.test(l))).toBe(true);
      expect(r.log).toContain("    error: Failed to fetch tap");
      expect(r.brew).toContain("brew update failed (rc 1): the list is against the index as it is");
      expect(r.brew).not.toMatch(/(^|; )nothing to update/);
      expect(r.brew).not.toContain("FAILED: update");
      expect(r.rc).toBe(0);
      if (name === "index has an older list") expect(r.brew).toContain("would upgrade: git 2.45.0 -> 2.45.1");
    }
  });

  test("a brew update that times out in a dry run is the same: the run goes on and says so", async () => {
    const r = await run({ formulas: "", verbose: "", timeout: ["brew update"] }, { dryRun: true });
    expect(r.calls).toContain("brew outdated --formula");
    expect(r.brew).toContain("brew update failed (rc timeout): the list is against the index as it is");
    expect(r.brew).not.toMatch(/(^|; )nothing to update/);
  });

  describe("a dry run lists as held what a live run would hold", () => {
    const RUN = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ngcloud 55 u txt REG 1,4 1 2 /brew/Caskroom/app/1.0/bin/gcloud\n";
    const base = { casks: "app other", caskTaps: { app: "homebrew/cask", other: "homebrew/cask" }, verbose: "app (1.0) != 1.1\nother (2) != 3" };
    test("a cask that needs sudo (pkg or kext) is would-hold with its reason, not would-upgrade, and the live run holds the same one", async () => {
      // Fails on: the dry-run cask list (run-brew.ts) taking every kept cask as would-upgrade, though casksSection holds a pkg cask.
      const script = { ...base, lsof: [LSOF_NONE], sudoCasks: ["app"] };
      const r = await run(script, { dryRun: true });
      expect(r.log.some((l) => l.startsWith("dry-run: would hold app 1.0 -> 1.1: it needs sudo"))).toBe(true);
      expect(r.log).toContain("dry-run: would upgrade other 2 -> 3");
      expect(r.log).not.toContain("dry-run: would upgrade app 1.0 -> 1.1");
      expect(r.brew).toContain("would upgrade: other 2 -> 3");
      expect(r.brew).toContain("would hold: app (needs sudo)");
      expect(r.brew).not.toContain("would upgrade: app");
      const live = await run(script);
      expect(live.brew).toContain("casks need sudo: app");
    });
    test("a cask whose brew info cannot be read is would-hold too", async () => {
      const r = await run({ ...base, lsof: [LSOF_NONE], rc: { "brew info --json=v2 --cask app": 1 } }, { dryRun: true });
      expect(r.brew).toContain("would hold: app (brew info unreadable)");
      expect(r.log.some((l) => l.startsWith("dry-run: would hold app 1.0 -> 1.1: brew info exited 1"))).toBe(true);
      expect(r.brew).toContain("would upgrade: other 2 -> 3");
    });
    test("a cask with a process running from it is would-hold (the live run defers it), and the rest are would-upgrade", async () => {
      const r = await run({ ...base, lsof: [RUN, LSOF_NONE] }, { dryRun: true });
      expect(r.log.some((l) => l.startsWith("dry-run: would hold app 1.0 -> 1.1: a process is running from it (pid 55)"))).toBe(true);
      expect(r.brew).toContain("would hold: app (running)");
      expect(r.brew).toContain("would upgrade: other 2 -> 3");
      expect(r.brew).not.toContain("would upgrade: app");
      expect(r.calls.filter((c) => /^brew (upgrade|reinstall|cleanup)/.test(c))).toEqual([]);
    });
    test("processes that cannot be read hold the cask unless inPlaceCasks lists it", async () => {
      // A scan with a header and no process is not a complete scan (a process missing from it would let its cask upgrade).
      const r = await run({ ...base, lsof: [LSOF_HEADER] }, { dryRun: true });
      expect(r.brew).toContain("would hold: app (processes unreadable), other (processes unreadable)");
      expect(r.brew).not.toContain("would upgrade: app");
    });
  });

  describe("what a dry run lists when a cask check cannot finish or is conditional", () => {
    const RUN = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ngcloud 55 u txt REG 1,4 1 2 /brew/Caskroom/app/1.0/bin/gcloud\n";
    const mixed = { formulas: "git", formulaTaps: { git: "homebrew/core" }, casks: "app other", caskTaps: { app: "homebrew/cask", other: "homebrew/cask" }, verbose: "git (2.45.0) < 2.46.0\napp (1.0) != 1.1\nother (2) != 3", lsof: [LSOF_NONE] };
    // The fixture's timeout list matches by prefix, so the per-cask info (exactly "... --cask app") is timed out through wrapExec, never the batched tier-split one ("... app other").
    const infoOnly = (e: HostExec): HostExec => async (argv, o) => (argv.join(" ") === "brew info --json=v2 --cask app" ? { rc: 143, out: "", err: "", timedOut: true } : e(argv, o));
    for (const [what, line] of [["brew info", ""], ["brew --caskroom", "brew --caskroom"]] as const) {
      test(`a ${what} that times out for one cask holds that cask ("check timed out") and the dry run goes on: formulas named, plan filled, rc unchanged`, async () => {
        // Fails on: the cask loop in the dry-run branch (run-brew.ts): x() threw on the timeout and ended the brew section before any formula was named.
        const r = await run({ ...mixed, timeout: line ? [line] : [] }, line ? { dryRun: true } : { dryRun: true, wrapExec: infoOnly });
        expect(r.log).toContain("dry-run: would upgrade git 2.45.0 -> 2.46.0");
        expect(r.brew).toContain("would upgrade: git 2.45.0 -> 2.46.0");
        expect(r.brew).toContain("app (check timed out)");
        expect(r.brew).not.toContain("timeout:");
        expect(r.plan.typeAUp).toContain("formula:git");
        expect(r.plan.typeAUp).not.toContain("cask:app");
        expect(r.rc).toBe(0);
        expect(r.calls.filter((c) => /^brew (upgrade|reinstall|cleanup)/.test(c))).toEqual([]);
      });
    }
    test("the batched cask-tap read timing out in a dry run holds every cask as check timed out, and the formulas are still named", async () => {
      const r = await run({ ...mixed, timeout: ["brew info --json=v2 --cask app other"] }, { dryRun: true });
      expect(r.log).toContain("dry-run: would upgrade git 2.45.0 -> 2.46.0");
      expect(r.log).toContain("  WARNING: the batched lookup of the casks' taps timed out — this dry run holds every pending cask as \"check timed out\"");
      expect(r.rc).toBe(0);
    });
    test("the live run keeps throwing on that timeout (its phase fails, as before)", async () => {
      // Only the per-cask command times out (the batched tier-split read, "... app other", does not), so the throw is the one in readCask.
      const r = await run({ ...mixed }, { wrapExec: infoOnly });
      // Fails on: the live readCask going soft: the timeout would read as a failed `brew info` (token cask-info:app) and the loop would go on to the next cask.
      expect(r.brew).toContain("FAILED: timeout:brew-info");
      expect(r.brew).not.toContain("cask-info:app");
      expect(r.calls).not.toContain("brew info --json=v2 --cask other");
      expect(r.rc).toBe(1);
    });
    test("a lsof scan that times out holds the cask the same way", async () => {
      const r = await run({ ...mixed, lsof: [], timeout: ["/usr/sbin/lsof"] }, { dryRun: true });
      expect(r.brew).toContain("would hold: app (check timed out), other (check timed out)");
      expect(r.brew).toContain("would upgrade: git 2.45.0 -> 2.46.0");
    });
    test("a running cask with a restart rule is would-upgrade with its condition, in the log and the summary; the rule's own commands are not run", async () => {
      const rule = { cask: "app", policy: "restart" as const, probe: ["/opt/app.test/idle"], stop: ["/opt/app.test/stop"], start: ["/opt/app.test/start"] };
      const r = await run({ ...mixed, lsof: [RUN, LSOF_NONE] }, { dryRun: true, cfg: { runningApps: [rule] } });
      expect(r.log).toContain("dry-run: would upgrade app 1.0 -> 1.1 (if its restart rule's idle check passes)");
      expect(r.brew).toContain("would upgrade: git 2.45.0 -> 2.46.0, app 1.0 -> 1.1 (if its restart rule's idle check passes), other 2 -> 3");
      expect(r.calls.some((c) => c.startsWith("/opt/app.test/"))).toBe(false);
      expect(r.plan.typeAUp).toContain("cask:app");
    });
    test("a restart rule with no probe says what it does: it quits and restarts the app (no idle check to pass)", async () => {
      // Fails on: RULE_IDLE naming an idle check that a rule with no probe does not have.
      const rule = { cask: "app", policy: "restart" as const, stop: ["/opt/app.test/stop"], start: ["/opt/app.test/start"] };
      const r = await run({ ...mixed, lsof: [RUN, LSOF_NONE] }, { dryRun: true, cfg: { runningApps: [rule] } });
      expect(r.log).toContain("dry-run: would upgrade app 1.0 -> 1.1 (its restart rule quits and restarts the app)");
      expect(r.brew).toContain("app 1.0 -> 1.1 (its restart rule quits and restarts the app)");
      expect(r.brew).not.toContain("idle check");
    });
    test("after a --caskroom or lsof that times out, the remaining casks are held as 'check timed out' without each costing a full timeout", async () => {
      // Fails on: the cask loop (run-brew.ts) reading again for every cask: each one cost its own timeout.
      const three = { ...mixed, casks: "app other third", caskTaps: { app: "homebrew/cask", other: "homebrew/cask", third: "homebrew/cask" }, verbose: "git (2.45.0) < 2.46.0\napp (1.0) != 1.1\nother (2) != 3\nthird (4) != 5" };
      for (const [what, prefix, lsof] of [["--caskroom", "brew --caskroom", [LSOF_NONE]], ["lsof", "/usr/sbin/lsof", []]] as const) {
        const r = await run({ ...three, lsof: [...lsof], timeout: [prefix] }, { dryRun: true });
        expect(r.calls.filter((c) => c.startsWith(prefix)).length).toBe(1);
        expect(r.brew).toContain("would hold: app (check timed out), other (check timed out), third (check timed out)");
        expect(r.brew).toContain("would upgrade: git 2.45.0 -> 2.46.0");
        expect(r.rc, what).toBe(0);
      }
    });
    test("a batched cask lookup that times out in a dry run lists every cask under would hold as 'check timed out', not as awaiting a tap's approval", async () => {
      // Fails on: the tier split taking an unreadable answer for an unknown tap (the casks then read as awaiting approval).
      const r = await run({ ...mixed, timeout: ["brew info --json=v2 --cask app other"] }, { dryRun: true });
      expect(r.brew).toContain("would hold: app (check timed out), other (check timed out)");
      expect(r.log.some((l) => l.startsWith("dry-run: would hold app 1.0 -> 1.1: "))).toBe(true);
      expect(r.log.join("\n")).not.toMatch(/tap-unresolved|awaiting|Unknown tap: app/);
      expect(r.brew).not.toContain("unknown tap");
      expect(r.plan.typeAUp).toContain("formula:git");
      expect(r.plan.typeAUp).not.toContain("cask:app");
    });
    test("a batched cask lookup that times out with no Type A formula pending still lists every cask under would hold (log, summary, plan)", async () => {
      // Fails on: the Type A block (run-brew.ts) being entered only for a formula or a readable cask: with neither, the held casks were never listed and the summary said dry-run OK.
      const onlyCasks = { formulas: "", verbose: "app (1.0) != 1.1\nother (2) != 3", casks: mixed.casks, caskTaps: mixed.caskTaps, lsof: [LSOF_NONE] };
      const r = await run({ ...onlyCasks, timeout: ["brew info --json=v2 --cask app other"] }, { dryRun: true });
      expect(r.brew).toContain("would hold: app (check timed out), other (check timed out)");
      expect(r.log).toContain("dry-run: would hold app 1.0 -> 1.1: the batched lookup of the casks' taps timed out, so nothing is known of it");
      expect(r.plan.holds["cask:app"]).toBe("not known whether a live run would upgrade it: check timed out");
      expect(r.plan.typeAUp).toEqual([]);
      expect(r.rc).toBe(0);
    });
    test("the same with only a Type B formula outdated", async () => {
      const APPROVED = "/state.test/approved-taps.tsv";
      const typeB = { files: { [APPROVED]: "example/wm\t*\t2026-09-28\tfixture\n" }, formulas: "wm", verbose: "example/wm/wm (0.1.0) < 0.2.0\napp (1.0) != 1.1\nother (2) != 3", formulaTaps: { wm: "example/wm" }, casks: mixed.casks, caskTaps: mixed.caskTaps, lsof: [LSOF_NONE] };
      const r = await run({ ...typeB, timeout: ["brew info --json=v2 --cask app other"] }, { dryRun: true, cfg: { approvedTapsFile: APPROVED, typeBTaps: ["example/wm"] } });
      expect(r.brew).toContain("would hold: app (check timed out), other (check timed out)");
      expect(r.plan.holds["cask:other"]).toBe("not known whether a live run would upgrade it: check timed out");
    });
    test("an in-place cask (inPlaceCasks) with a process running is plain would-upgrade", async () => {
      const r = await run({ ...mixed, lsof: [RUN, LSOF_NONE] }, { dryRun: true, cfg: { inPlaceCasks: ["app"] } });
      expect(r.log).toContain("dry-run: would upgrade app 1.0 -> 1.1");
      expect(r.brew).toContain("app 1.0 -> 1.1, other 2 -> 3");
      expect(r.brew).not.toContain("if its restart rule");
      expect(r.brew).not.toContain("would hold");
    });
    test("a held cask is left out of the readiness plan, the would-upgrade line and the reinstall line", async () => {
      const r = await run({ ...mixed, sudoCasks: ["app"] }, { dryRun: true });
      expect(r.plan.typeAUp).toEqual(expect.arrayContaining(["formula:git", "cask:other"]));
      expect(r.plan.typeAUp).not.toContain("cask:app");
      expect(r.log).toContain("dry-run: would upgrade Type A formulas=[git] casks=[other]");
    });
    test("a prefixed cask (bundle version behind the cask's) is named with its bundle as the from-version", async () => {
      const INFO = "brew info --installed --cask --json=v2";
      const info = { rc: 0, out: JSON.stringify({ formulae: [], casks: [{ token: "browser-x", version: "1.101.63.0,201.63", installed: "1.100.62.0,200.62", bundle_short_version: "158.1.100.62", auto_updates: true, outdated: false }] }) };
      const r = await run({ casks: "", caskTaps: { "browser-x": "homebrew/cask" }, answers: { [INFO]: info }, lsof: [LSOF_NONE] }, { dryRun: true });
      expect(r.log).toContain("dry-run: would upgrade browser-x bundle 158.1.100.62 -> 1.101.63.0,201.63");
      expect(r.brew).toContain("would upgrade: browser-x bundle 158.1.100.62 -> 1.101.63.0,201.63");
      expect(r.log.some((l) => l.startsWith("dry-run: would reinstall browser-x"))).toBe(true);
    });
  });

  test("a formula with several installed kegs and a prefixed cask each read as one entry", async () => {
    const r = await run({ formulas: "git", verbose: "git (2.44.0, 2.45.0) < 2.46.0", formulaTaps: { git: "homebrew/core" } }, { dryRun: true });
    expect(r.log).toContain("dry-run: would upgrade git 2.44.0,2.45.0 -> 2.46.0");
    expect(r.brew).toContain("would upgrade: git 2.44.0,2.45.0 -> 2.46.0");
  });

  test("a dry run whose brew update failed and which found nothing outdated never says nothing to update, quarantined service or not", () => {
    // Fails on: the order in assembleBrew (run-brew.ts): the quarantine prefix made the core no longer match, so "nothing to update" showed beside the quarantine note.
    const b = newBrewState(true);
    b.nothing = true;
    b.dryUpdateFailed = "1";
    const rt = { dryRun: true, b, notify: async () => {}, step: async () => {}, quarantined: { name: "example-svc", quarantineFile: "/q/example-svc" }, cfg: {} } as never;
    const line = assembleBrew(rt);
    expect(line).toContain("example-svc QUARANTINED");
    expect(line).toContain("nothing to upgrade in the index as it is");
    expect(line).not.toContain("nothing to update");
  });

  test("the log line for an empty outdated list says the same after a failed dry-run update", async () => {
    const r = await run({ formulas: "", verbose: "", answers: { "brew update": { rc: 1, out: "error: x" } } }, { dryRun: true });
    expect(r.log).toContain("brew: nothing to upgrade in the index as it is (this dry run's brew update failed)");
    expect(r.log).not.toContain("brew: nothing to update");
  });

  test("a dry run still never upgrades, reinstalls, cleans up, restarts a service or uses sudo", async () => {
    // Fails on: any mutating call added to the dry-run path along with brew update.
    const r = await run(BREW, { dryRun: true });
    const stalePlan = stale();
    const r2 = await run(stalePlan.script, { dryRun: true, wrapExec: stalePlan.wrapExec });
    expect(r2.calls.filter((c) => MUTATING.test(c))).toEqual([]);
    expect(r.calls.filter((c) => MUTATING.test(c))).toEqual([]);
    expect(r.calls.some((c) => c === "brew update")).toBe(true);
  });
});

describe("a command stopped for output over its bound", () => {
  const cut = { rc: 125, out: "", err: "output over 1000 bytes: the command was stopped", truncated: true as const };
  test("fails the outdated query, and the log says why, not only the rc (also on the plain-query fallback)", async () => {
    const r = await run({ ...BREW, answers: { "brew outdated --fetch-HEAD --formula": cut, "brew outdated --formula": cut } });
    expect(r.brew).toContain("FAILED: outdated-query");
    expect(r.log.filter((l) => /^  brew outdated .*--formula: output over 1000 bytes: the command was stopped$/.test(l)).length).toBeGreaterThan(0);
  });
});

describe("which commands keep only a tail of their output", () => {
  test("brew update, upgrade and cleanup and npm install -g are log-only (the last 1 MiB, nothing parsed); every other brew and npm call keeps the whole answer", async () => {
    const r = await run({ ...BREW, npmOutdated: JSON.stringify({ pkgx: { current: "1.0.0", wanted: "1.1.0", latest: "1.1.0" } }) });
    const logOnly = (line: string) => /^brew (update|upgrade|cleanup)\b/.test(line) || /^npm install -g /.test(line);
    const mine = r.callOpts.filter((c) => /^(\S*\/)?(brew|npm) /.test(c.line) || /^(brew|npm) /.test(c.line));
    expect(mine.some((c) => /^brew upgrade /.test(c.line))).toBe(true);
    expect(mine.some((c) => /^brew update$/.test(c.line))).toBe(true);
    expect(mine.some((c) => /^npm install -g /.test(c.line))).toBe(true);
    for (const c of mine) {
      if (logOnly(c.line)) expect({ line: c.line, maxBytes: c.opts?.maxBytes, tail: c.opts?.tail }).toEqual({ line: c.line, maxBytes: LOG_STREAM_BYTES, tail: true });
      else expect({ line: c.line, maxBytes: c.opts?.maxBytes, tail: c.opts?.tail }).toEqual({ line: c.line, maxBytes: undefined, tail: undefined });
    }
  });

  test("a cask upgrade is log-only too", async () => {
    const r = await run({ lsof: [LSOF_NONE], casks: "app", caskTaps: { app: "homebrew/cask" }, verbose: "app (1.0) != 1.1" });
    const c = r.callOpts.find((x) => x.line === "brew upgrade --cask --greedy app");
    expect({ maxBytes: c?.opts?.maxBytes, tail: c?.opts?.tail }).toEqual({ maxBytes: LOG_STREAM_BYTES, tail: true });
  });
});

describe("a failed brew update ends the brew phase (OUP-326)", () => {
  const STATE_FILE = "/state.test/pending-state.tsv";
  test("rc 1 from brew update: FAILED update, no outdated --formula or --cask query and no upgrade", async () => {
    const r = await run({ ...BREW, rc: { "brew update": 1 } });
    expect(r.calls.filter((c) => /^brew (upgrade\b|outdated .*--(formula|cask))/.test(c))).toEqual([]);
    expect(parsePrevSummary(r.text, "hosta")!.brew.failed).toEqual(["update"]);
  });
  test("rc 0 from brew update still upgrades", async () => {
    const r = await run(BREW);
    expect(r.calls).toContain("brew upgrade good-a");
  });
  test("a pinned formula is not counted stuck after a failed update: no STUCK line, the state file as it was", async () => {
    const seed = `brew${T}other=1${T}5${T}2026-10-01\n`;
    const S: HostScript = {
      formulas: "duckdb good-a", verbose: "duckdb (1.5.5) < 2.0.0\ngood-a (1.0) < 1.1", formulaTaps: { duckdb: "homebrew/core", "good-a": "homebrew/core" },
      pinFiles: [{ repo: "example-repo", path: "/repos.test/example-repo/pins.json", text: '{"brew":{"duckdb":"1.5.5"}}' }],
      files: { [STATE_FILE]: seed },
    };
    const ok = await run({ ...S, rc: { "brew update": 0 } }, { cfg: { stuckAfter: 1 } });
    expect(ok.brew).toContain("PINNED");
    const r = await run({ ...S, rc: { "brew update": 1 } }, { cfg: { stuckAfter: 1 } });
    expect(r.brew).not.toContain("STUCK");
    expect(r.files.get(STATE_FILE)).toBe(seed);
  });
  test("a cask with a running process is not counted stuck after a failed update: no STUCK line, the state file as it was", async () => {
    const RUNNING = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ngcloud 55 u txt REG 1,4 1 2 /brew/Caskroom/app/1.0/bin/gcloud\n";
    const seed = `brew${T}other=1${T}5${T}2026-10-01\n`;
    const S: HostScript = { casks: "app", caskTaps: { app: "homebrew/cask" }, verbose: "app (1.0) != 1.1", lsof: [RUNNING, LSOF_NONE], files: { [STATE_FILE]: seed } };
    const r = await run({ ...S, rc: { "brew update": 1 } }, { cfg: { stuckAfter: 1 } });
    expect(r.brew).not.toContain("STUCK");
    expect(r.files.get(STATE_FILE)).toBe(seed);
  });
  test("a timed-out brew update is not counted stuck either: no STUCK line, the state file as it was", async () => {
    const seed = `brew${T}other=1${T}5${T}2026-10-01\n`;
    const r = await run({
      formulas: "duckdb good-a", verbose: "duckdb (1.5.5) < 2.0.0\ngood-a (1.0) < 1.1", formulaTaps: { duckdb: "homebrew/core", "good-a": "homebrew/core" },
      pinFiles: [{ repo: "example-repo", path: "/repos.test/example-repo/pins.json", text: '{"brew":{"duckdb":"1.5.5"}}' }],
      files: { [STATE_FILE]: seed }, timeout: ["brew update"],
    }, { cfg: { stuckAfter: 1 } });
    expect(parsePrevSummary(r.text, "hosta")!.brew.failed).toEqual(["timeout:brew-update"]);
    expect(r.brew).not.toContain("STUCK");
    expect(r.files.get(STATE_FILE)).toBe(seed);
  });
  for (const call of ["brew outdated --cask", "brew list --pinned"]) {
    test(`a timed-out ${call} (before the holds are read) is not counted stuck: no STUCK line, the state file as it was`, async () => {
      const seed = `brew${T}other=1${T}5${T}2026-10-01\n`;
      const r = await run({
        formulas: "duckdb good-a", verbose: "duckdb (1.5.5) < 2.0.0\ngood-a (1.0) < 1.1", formulaTaps: { duckdb: "homebrew/core", "good-a": "homebrew/core" },
        pinFiles: [{ repo: "example-repo", path: "/repos.test/example-repo/pins.json", text: '{"brew":{"duckdb":"1.5.5"}}' }],
        files: { [STATE_FILE]: seed }, timeout: [call],
      }, { cfg: { stuckAfter: 1 } });
      expect(r.brew).not.toContain("STUCK");
      expect(r.files.get(STATE_FILE)).toBe(seed);
    });
  }
  test("control: holds read, a failed upgrade still counts as stuck", async () => {
    const r = await run({
      formulas: "duckdb good-a", verbose: "duckdb (1.5.5) < 2.0.0\ngood-a (1.0) < 1.1", formulaTaps: { duckdb: "homebrew/core", "good-a": "homebrew/core" },
      pinFiles: [{ repo: "example-repo", path: "/repos.test/example-repo/pins.json", text: '{"brew":{"duckdb":"1.5.5"}}' }],
      upgradeRc: { "good-a": 1 },
    }, { cfg: { stuckAfter: 1 } });
    expect(r.brew).toContain("STUCK: good-a=");
  });
  test("a failed upgrade of a package named update, after a successful brew update, still advances the streak", async () => {
    const r = await run({ formulas: "update", verbose: "update (1.0) < 1.1", formulaTaps: { update: "homebrew/core" }, upgradeRc: { update: 1 } }, { cfg: { stuckAfter: 1 } });
    expect(r.calls).toContain("brew upgrade update");
    expect(r.brew).toContain("STUCK: update=");
  });
});

describe("an auto-updating cask with a prefixed bundle version brew will not upgrade (OUP-489)", () => {
  const INFO = "brew info --installed --cask --json=v2";
  const RUN = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nbrowser 66 u txt REG 1,4 1 2 /Applications/X.app/Contents/MacOS/X\n";
  const info = { rc: 0, out: JSON.stringify({ formulae: [], casks: [{ token: "browser-x", version: "1.101.63.0,201.63", installed: "1.100.62.0,200.62", bundle_short_version: "158.1.100.62", auto_updates: true, outdated: false }] }) };
  const base: HostScript = { casks: "", caskTaps: { "browser-x": "homebrew/cask" }, answers: { [INFO]: info }, lsof: [LSOF_NONE], installedVersion: { "browser-x": "1.101.63.0,201.63" }, bundleAfter: { "browser-x": "158.1.101.63" } };

  test("not running: it is reinstalled (brew upgrade refuses it) and read back at the cask version", async () => {
    // Fails on: the reinstall argv for a b.prefixed cask in casksSection: `brew upgrade` would print "no newer app version" and change nothing.
    const r = await run(base);
    expect(r.calls).toContain("brew reinstall --cask browser-x");
    expect(r.calls).not.toContain("brew upgrade --cask --greedy browser-x");
    expect(r.brew).toContain("casks upgraded: browser-x");
  });
  test("running: held, even when inPlaceCasks lists it", async () => {
    // Fails on: `listed` ignoring inPlaceCasks for a prefixed cask: a reinstall would replace a running app.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE] }, { cfg: { inPlaceCasks: ["browser-x"] } });
    expect(r.calls.some((c) => c.startsWith("brew reinstall --cask"))).toBe(false);
    expect(r.brew).toContain("casks held (running): browser-x");
  });
  test('running: held, even when inPlaceCasks is "*"', async () => {
    // Fails on: "*" applying to a prefixed cask (run-brew.ts, `!prefixed`): a reinstall would replace a running app.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE] }, { cfg: { inPlaceCasks: ["*"] } });
    expect(r.calls.some((c) => c.startsWith("brew reinstall --cask"))).toBe(false);
    expect(r.calls.some((c) => c.startsWith("brew upgrade --cask"))).toBe(false);
    expect(r.text).toContain("browser-x: deferred — a process is running from it (pid 66); retried next run");
    expect(r.brew).toContain("casks held (running): browser-x");
    expect(r.brew).not.toContain("casks upgraded: browser-x");
  });
  test("a reinstall that exits 0 but leaves the bundle behind is FAILED, not upgraded", async () => {
    // Fails on: the bundle read-back after the reinstall: brew's exit alone was taken as the update.
    const r = await run({ ...base, bundleAfter: { "browser-x": "158.1.100.62" } });
    expect(r.brew).toContain("cask-reinstall:browser-x");
    expect(r.brew).not.toContain("casks upgraded: browser-x");
  });
  test("a dry run says it would reinstall, with both versions, and runs nothing", async () => {
    // Fails on: the dry-run line for b.prefixed casks.
    const r = await run(base, { dryRun: true });
    expect(r.text).toContain("dry-run: would reinstall browser-x (bundle 158.1.100.62 behind the cask's 1.101.63.0,201.63; brew upgrade will not take it)");
    expect(r.calls.some((c) => c.startsWith("brew reinstall"))).toBe(false);
  });
  test("caskExclude keeps it out", async () => {
    // Fails on: the prefixed casks joining the list before the exclusions.
    const r = await run(base, { cfg: { caskExclude: ["browser-x"] } });
    expect(r.calls.some((c) => c.startsWith("brew reinstall"))).toBe(false);
    expect(r.text).toContain("excluding browser-x");
  });
  const LIST = "brew list --cask --versions browser-x";
  const REMOVED = "/state.test/removed-casks.json";
  const NOT_INSTALLED = { rc: 1, out: "", err: "Error: Cask 'browser-x' is not installed." };
  const failsReinstall = { ...base, upgradeRc: { "reinstall --cask browser-x": 1 } };
  test("a reinstall that fails after brew uninstalled the cask is REMOVED: a FAILED token, the fix in the log and a record for later runs", async () => {
    // Fails on: the brew list check after a failed prefixed reinstall in casksSection: brew reinstall --cask has no rollback, and the cask vanished from every later read.
    const r = await run({ ...base, upgradeRc: { "reinstall --cask browser-x": 1 }, answers: { [INFO]: info, [LIST]: NOT_INSTALLED } });
    expect(r.brew).toContain("cask-removed:browser-x");
    expect(r.text).toContain("browser-x: REMOVED, not reinstalled — brew install --cask browser-x");
    expect(JSON.parse(r.files.get(REMOVED) ?? "{}")).toEqual({ casks: ["browser-x"] });
  });
  test("a REMOVED report names the record to edit for a cask that was uninstalled on purpose (OUP-824)", async () => {
    // Fails on: the record hint in report (removed-casks.ts): a cask uninstalled by hand failed every run with reinstalling as the only way out.
    const r = await run({ casks: "", files: { [REMOVED]: JSON.stringify({ casks: ["browser-x"] }) }, answers: { [INFO]: { rc: 0, out: JSON.stringify({ casks: [] }) }, [LIST]: NOT_INSTALLED } });
    expect(r.text).toContain(`browser-x: REMOVED, not reinstalled — brew install --cask browser-x (uninstalled on purpose? take it out of ${REMOVED})`);
  });
  test("a reinstall that fails while brew still lists the cask is a plain failure, not REMOVED", async () => {
    // Fails on: the listed check: a failed download (nothing uninstalled) would be reported as removed.
    const r = await run({ ...base, upgradeRc: { "reinstall --cask browser-x": 1 }, answers: { [INFO]: info, [LIST]: { rc: 0, out: "browser-x 1.100.62.0,200.62\n" } } });
    expect(r.brew).not.toContain("cask-removed:browser-x");
    expect(r.files.get(REMOVED)).toBeUndefined();
  });
  const RESTART = { cask: "browser-x", policy: "restart" as const, probe: ["/opt/x/idle"], stop: ["/opt/x/quit"], start: ["/opt/x/start"], health: ["/opt/x/up"], timeoutSec: 2 };
  test("restart: a prefixed cask is quit, reinstalled, started and checked, in that order, and the digest says so (OUP-625)", async () => {
    // Fails on: the restart policy wrapping the reinstall path in casksSection (run-brew.ts): a prefixed cask with a running app stayed held although its entry says restart.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE] }, { cfg: { runningApps: [RESTART] } });
    const at = (c: string) => r.calls.indexOf(c);
    expect(r.calls.some((c) => c.startsWith("brew upgrade --cask"))).toBe(false);
    expect([at("/opt/x/idle"), at("/opt/x/quit"), at("brew reinstall --cask browser-x"), at("/opt/x/start"), at("/opt/x/up")].every((n) => n >= 0)).toBe(true);
    expect(at("/opt/x/idle")).toBeLessThan(at("/opt/x/quit"));
    expect(at("/opt/x/quit")).toBeLessThan(at("brew reinstall --cask browser-x"));
    expect(at("brew reinstall --cask browser-x")).toBeLessThan(at("/opt/x/start"));
    expect(at("/opt/x/start")).toBeLessThan(at("/opt/x/up"));
    expect(r.text).toContain("browser-x: updated and restarted");
    expect(r.brew).toContain("casks upgraded: browser-x");
    expect(r.brew).not.toContain("casks held (running)");
  });
  test("restart: a failed reinstall that removed the app fires the existing alert, and the start that cannot bring it back is reported failed", async () => {
    // Fails on: start running after a failed update in casksSection (run-brew.ts), or its failure being dropped.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE], upgradeRc: { "reinstall --cask browser-x": 1 }, rc: { "/opt/x/start": 1 }, answers: { [INFO]: info, [LIST]: NOT_INSTALLED } }, { cfg: { runningApps: [RESTART] } });
    expect(r.calls).toContain("/opt/x/start");
    expect(r.brew).toContain("cask-removed:browser-x");
    expect(r.text).toContain("browser-x: REMOVED, not reinstalled — brew install --cask browser-x");
    expect(r.brew).toContain("cask-start:browser-x");
    expect(r.text).toContain("browser-x: update failed, start failed");
  });
  test('"*" in inPlaceCasks and a running prefixed cask with no restart entry: still held (the entry is what changes it)', async () => {
    // Fails on: restart being decided by "*" for a prefixed cask (run-brew.ts).
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE] }, { cfg: { inPlaceCasks: ["*"] } });
    expect(r.calls.some((c) => c.startsWith("brew reinstall"))).toBe(false);
    expect(r.brew).toContain("casks held (running): browser-x");
  });
  test("a recorded REMOVED cask fails every later run until brew lists it again, then the record is cleared", async () => {
    // Fails on: the removed-casks check at the start of brewSection: the next run no longer saw the cask at all.
    const files = { [REMOVED]: JSON.stringify({ casks: ["browser-x"] }) };
    const still = await run({ casks: "", files, answers: { [INFO]: { rc: 0, out: JSON.stringify({ casks: [] }) }, [LIST]: NOT_INSTALLED } });
    expect(still.brew).toContain("cask-removed:browser-x");
    expect(still.text).toContain("browser-x: REMOVED, not reinstalled — brew install --cask browser-x");
    const back = await run({ casks: "", files, answers: { [INFO]: { rc: 0, out: JSON.stringify({ casks: [] }) }, [LIST]: { rc: 0, out: "browser-x 1.101.63.0,201.63\n" } } });
    expect(back.brew).not.toContain("cask-removed:browser-x");
    expect(JSON.parse(back.files.get(REMOVED) ?? "{}")).toEqual({ casks: [] });
  });
  test("brew list failing with output on stdout is still not installed when stderr says so", async () => {
    // Fails on: the `l.rc === 0` test in listed (removed-casks.ts): a row on stdout beside a nonzero rc was read as installed.
    const r = await run({ ...failsReinstall, answers: { [INFO]: info, [LIST]: { ...NOT_INSTALLED, out: "browser-x 1.100.62.0,200.62\n" } } });
    expect(r.brew).toContain("cask-removed:browser-x");
  });
  test("a brew list failure that does not say not installed is cask-list-unread: not REMOVED, but kept for the next run (OUP-814)", async () => {
    // Fails on: the `not installed` match in listed (removed-casks.ts): any failed list was taken as the cask being gone.
    const r = await run({ ...failsReinstall, answers: { [INFO]: info, [LIST]: { rc: 1, out: "", err: "Error: permission denied" } } });
    expect(r.brew).toContain("cask-list-unread:browser-x");
    expect(r.brew).not.toContain("cask-removed:browser-x");
    expect(JSON.parse(r.files.get(REMOVED) ?? "{}")).toEqual({ casks: ["browser-x"] });
    // The next run, with brew answering again, reports the app that is gone.
    const next = await run({ casks: "", files: { [REMOVED]: r.files.get(REMOVED)! }, answers: { [INFO]: { rc: 0, out: JSON.stringify({ casks: [] }) }, [LIST]: NOT_INSTALLED } });
    expect(next.brew).toContain("cask-removed:browser-x");
  });
  test("an unreadable record is FAILED removed-casks-read and is not written over", async () => {
    // Fails on: the undefined return of readRemoved (removed-casks.ts): the corrupt record was replaced by one holding only this cask.
    const files = { [REMOVED]: "{not json" };
    const r = await run({ ...failsReinstall, files, answers: { [INFO]: info, [LIST]: NOT_INSTALLED } });
    expect(r.brew).toContain("removed-casks-read");
    expect(r.brew).toContain("cask-removed:browser-x");
    expect(r.files.get(REMOVED)).toBe("{not json");
  });
  test("a recorded REMOVED cask is checked even when brew update fails", async () => {
    // Fails on: the place of checkRecordedRemoved in brewSection (run-brew.ts): after the update, its failure returned before the check.
    const files = { [REMOVED]: JSON.stringify({ casks: ["browser-x"] }) };
    const r = await run({ casks: "", files, rc: { "brew update": 1 }, answers: { [LIST]: NOT_INSTALLED } });
    expect(r.brew).toContain("cask-removed:browser-x");
    expect(r.brew).toContain("update");
  });
  test("a recorded cask whose brew list fails without saying not installed stays recorded and is not reported as removed", async () => {
    // Fails on: `l === "yes"` and `l === "no"` in checkRecordedRemoved (removed-casks.ts): a transient list failure cleared the record, or was reported as REMOVED.
    const rec = JSON.stringify({ casks: ["browser-x"] });
    const r = await run({ casks: "", files: { [REMOVED]: rec }, answers: { [INFO]: { rc: 0, out: JSON.stringify({ casks: [] }) }, [LIST]: { rc: 1, out: "", err: "Error: permission denied" } } });
    expect(r.brew).toContain("cask-list-unread:browser-x");
    expect(r.brew).not.toContain("cask-removed:browser-x");
    expect(r.files.get(REMOVED)).toBe(rec);
  });
  test.each([
    ["an object with no casks", "{}"],
    ["casks that is a string", JSON.stringify({ casks: "browser-x" })],
    ["a cask entry that is not a string", JSON.stringify({ casks: ["browser-x", 5] })],
    ["a cask entry that is not a cask name", JSON.stringify({ casks: ["browser-x", "bad name"] })],
    ["null", "null"],
  ])("a record of the wrong shape (%s) is FAILED removed-casks-read and is not written over", async (_what, text) => {
    // Fails on: the shape check in readRemoved (removed-casks.ts): the record read as empty or filtered, and the next write replaced it.
    const r = await run({ ...failsReinstall, files: { [REMOVED]: text }, answers: { [INFO]: info, [LIST]: NOT_INSTALLED } });
    expect(r.brew).toContain("removed-casks-read");
    // Fails on: the Array.isArray test and the `?.` in readRemoved (removed-casks.ts): without them the same failure came from a TypeError, with another text.
    expect(r.text).toContain("could not read /state.test/removed-casks.json (not a record of cask names)");
    expect(r.files.get(REMOVED)).toBe(text);
  });
  test("an fs without readState is FAILED removed-casks-read, never a record read as empty", async () => {
    // Fails on: the readState read in readRemoved (removed-casks.ts): the readFile fallback read an unreadable record as missing, and the next write replaced it.
    const log: string[] = [];
    const b = { failed: [] as string[], flagged: false };
    const wrote: string[] = [];
    const fs = { readFile: async () => undefined, writeFile: async (_p: string, t: string) => void wrote.push(t) };
    const rt = { cfg: { stateDir: "/state.test" }, fs, log, b, dryRun: false } as unknown as Parameters<typeof checkRecordedRemoved>[0];
    await checkRecordedRemoved(rt);
    expect(log).toEqual(["  FAILED: could not read /state.test/removed-casks.json (/state.test/removed-casks.json cannot be read: the fs has no readState); removed casks not checked, the record is left as it is"]);
    expect(b).toEqual({ failed: ["removed-casks-read"], flagged: true });
    expect(wrote).toEqual([]);
  });
  test("an unreadable removed-casks record is read through readState: its EACCES is FAILED removed-casks-read and nothing is written", async () => {
    // Fails on: the readState call in readRemoved (removed-casks.ts): reading with readFile (which hides the failure as undefined) read the record as empty, and the next write replaced it.
    const log: string[] = [];
    const b = { failed: [] as string[], flagged: false };
    const wrote: string[] = [];
    const fs = { readFile: async () => undefined, readState: async () => { throw new Error("EACCES: permission denied"); }, writeFile: async (_p: string, t: string) => void wrote.push(t) };
    const rt = { cfg: { stateDir: "/state.test" }, fs, log, b, dryRun: false } as unknown as Parameters<typeof checkRecordedRemoved>[0];
    await checkRecordedRemoved(rt);
    expect(log).toEqual(["  FAILED: could not read /state.test/removed-casks.json (EACCES: permission denied); removed casks not checked, the record is left as it is"]);
    expect(b).toEqual({ failed: ["removed-casks-read"], flagged: true });
    expect(wrote).toEqual([]);
  });
  const writeFails = (listRc: number, listOut: string, listErr: string, record?: string) => {
    const log: string[] = [];
    const b = { failed: [] as string[], flagged: false };
    const notes: string[] = [];
    const fs = {
      readFile: async () => undefined,
      readState: async () => record,
      writeFile: async () => { throw new Error("ENOSPC: no space left on device"); },
    };
    const x = async () => ({ rc: listRc, out: listOut, err: listErr });
    const rt = { cfg: { stateDir: "/state.test", brew: "brew" }, fs, log, b, dryRun: false, host: "h", x, notify: async (m: string) => void notes.push(m) } as unknown as Parameters<typeof checkRecordedRemoved>[0];
    return { rt, log, b };
  };
  test("a record that cannot be written after a failed reinstall is FAILED removed-casks-write: a full disk fails the reinstall and the write together", async () => {
    // Fails on: the catch of writeRemoved (removed-casks.ts): the failure only logged a WARNING and added nothing to b.failed, so the next run read a missing record as empty.
    const { rt, log, b } = writeFails(1, "", "Error: Cask 'browser-x' is not installed.");
    await checkRemovedAfterReinstall(rt, "browser-x");
    expect(b.failed).toContain("removed-casks-write");
    expect(b.failed).toContain("cask-removed:browser-x");
    expect(b.flagged).toBe(true);
    expect(log.join("\n")).toContain("FAILED: could not write /state.test/removed-casks.json (ENOSPC: no space left on device)");
  });
  test("a record that cannot be written when a cask is dropped from it is FAILED removed-casks-write, once", async () => {
    // Fails on: the same catch of writeRemoved (removed-casks.ts), for the write that drops a cask listed again.
    const { rt, b } = writeFails(0, "browser-x 1.0\n", "", JSON.stringify({ casks: ["browser-x"] }));
    await checkRecordedRemoved(rt);
    expect(b.failed).toEqual(["removed-casks-write"]);
    expect(b.flagged).toBe(true);
  });
  test("a dry run clears no record, even for a cask listed again", async () => {
    // Fails on: the `!rt.dryRun` guard in checkRecordedRemoved (removed-casks.ts): a dry run rewrote the record.
    const rec = JSON.stringify({ casks: ["browser-x"] });
    const r = await run({ casks: "", files: { [REMOVED]: rec }, answers: { [INFO]: { rc: 0, out: JSON.stringify({ casks: [] }) }, [LIST]: { rc: 0, out: "browser-x 1.101.63.0,201.63\n" } } }, { dryRun: true });
    expect(r.files.get(REMOVED)).toBe(rec);
  });
  test("a cask already recorded is not recorded twice when its reinstall fails again", async () => {
    // Fails on: the `includes` test in checkRemovedAfterReinstall (removed-casks.ts): the cask was appended again.
    const files = { [REMOVED]: JSON.stringify({ casks: ["browser-x"] }) };
    const r = await run({ ...failsReinstall, files, answers: { [INFO]: info, [LIST]: NOT_INSTALLED } });
    expect(r.calls).toContain("brew reinstall --cask browser-x");
    expect(JSON.parse(r.files.get(REMOVED) ?? "{}")).toEqual({ casks: ["browser-x"] });
  });
  test("a reinstall's duration is logged like an upgrade's", async () => {
    // Fails on: the `reinstall` arm of `upgrading` in the exec wrapper (run.ts): only brew upgrade was timed.
    const r = await run(base);
    expect(r.log.some((l) => /^ {2}reinstall --cask browser-x: \d+ s$/.test(l))).toBe(true);
  });
  test("two reinstall time-outs in a row open the breaker like two upgrade ones", async () => {
    // Fails on: the `reinstall` arm of `upgrading` in the exec wrapper (run.ts): reinstall time-outs never counted, so the third cask was tried.
    const tok = (t: string) => ({ token: t, version: "1.101.63.0,201.63", installed: "1.100.62.0,200.62", bundle_short_version: "158.1.100.62", auto_updates: true, outdated: false });
    const three = { rc: 0, out: JSON.stringify({ formulae: [], casks: ["browser-a", "browser-b", "browser-c"].map(tok) }) };
    const listed = Object.fromEntries(["a", "b", "c"].map((k) => [`brew list --cask --versions browser-${k}`, { rc: 0, out: `browser-${k} 1.100.62.0,200.62\n` }]));
    const r = await run({ casks: "", caskTaps: { "browser-a": "homebrew/cask", "browser-b": "homebrew/cask", "browser-c": "homebrew/cask" }, lsof: [LSOF_NONE], timeout: ["brew reinstall --cask browser-a", "brew reinstall --cask browser-b"], answers: { [INFO]: three, ...listed } });
    expect(r.calls).not.toContain("brew reinstall --cask browser-c");
    expect(r.log.some((l) => l.includes("2 brew upgrades in a row hit the 500 ms time box"))).toBe(true);
  });
  test("a vendor that drops the prefix: a plain bundle at the cask version reads back as upgraded", async () => {
    // Fails on: the read-back accepting only a prefixed bundle at the cask version.
    const r = await run({ ...base, bundleAfter: { "browser-x": "1.101.63" } });
    expect(r.brew).toContain("casks upgraded: browser-x");
  });
  test("a reinstall that keeps failing counts toward stuck (brew's own pending query never lists it)", async () => {
    // Fails on: the prefixed casks in the pending items of the stuck tracking.
    const r = await run({ ...base, upgradeRc: { "reinstall --cask browser-x": 1 } }, { cfg: { stuckAfter: 1 } });
    expect(r.files.get("/state.test/pending-state.tsv") ?? "").toContain("browser-x=1.101.63.0,201.63");
  });
});

describe("the old keg stays until the restarts are done", () => {
  const PLIST = (n: string) => `/Library/LaunchDaemons/sh.brew.${n}.plist`;
  const SCRIPT: HostScript = {
    formulas: "good-a good-b good-d", verbose: "good-a (1.0) < 1.1\ngood-b (1.0) < 1.1\ngood-d (1.0) < 1.1",
    formulaTaps: { "good-a": "homebrew/core", "good-b": "homebrew/core", "good-d": "homebrew/core" },
    files: { [PLIST("good-a")]: "", [PLIST("good-b")]: "" },
    answers: { "brew list --formula --full-name": { rc: 0, out: "good-a\ngood-b\ngood-c\ngood-d\n" }, "brew list --cask": { rc: 0, out: "" }, "ps -axww -o pid=,uid=,command=": { rc: 0, out: "", err: "" } },
  };
  const FAIL_B = { "sudo -n launchctl kickstart -k system/sh.brew.good-b": 1 };

  test("every brew upgrade runs with brew's own cleanup off, whatever the config", async () => {
    // Fails on: `HOMEBREW_NO_INSTALL_CLEANUP` in installEnv (run.ts): it was set only with a quarantine, a release check or a risky package, so brew deleted the old keg at install.
    const r = await run(BREW);
    const up = r.callOpts.filter((c) => c.line.startsWith("brew upgrade "));
    expect(up.length).toBeGreaterThan(0);
    for (const c of up) expect(c.opts?.env?.HOMEBREW_NO_INSTALL_CLEANUP).toBe("1");
  });

  test("a package whose restart failed keeps its old keg, one with no service and one restarted cleanly are cleaned, after the restarts", async () => {
    // Fails on: `keepKegs` in the restart step (run.ts) and the skip list in cleanup (run-brew.ts): the cleanup took every package, or none before the restarts.
    const r = await run({ ...SCRIPT, rc: FAIL_B, lsof: [LSOF_NONE], dirs: ["/brew/Cellar"] });
    expect(r.brew).toContain("good-a(sys)");
    expect(r.brew).toContain("good-b(FAILED to restart)");
    const at = (re: RegExp) => r.calls.findIndex((c) => re.test(c));
    expect(r.calls).toContain("brew cleanup good-a good-c good-d");
    expect(at(/^brew cleanup /)).toBeGreaterThan(at(/kickstart -k system\/sh\.brew\.good-b$/));
    expect(r.log).toContain("  good-b: its restart was not made cleanly — cleanup skips good-b (its old keg stays; a process may still run from it)");
  });

  test("the next run's cleanup reaches the kept keg: nothing failed, so it is the plain cleanup of everything", async () => {
    // Fails on: the skip list keeping a package beyond the run whose restart failed (the plain `brew cleanup` ran only when nothing at all was skipped).
    const r = await run({ ...SCRIPT, lsof: [LSOF_NONE], dirs: ["/brew/Cellar"] });
    expect(r.brew).toContain("good-b(sys)");
    expect(r.calls).toContain("brew cleanup");
    expect(r.calls.some((c) => c.startsWith("brew cleanup "))).toBe(false);
  });

  test("a restart step that did not finish keeps the old keg of every upgraded package", async () => {
    // Fails on: `restartStepDone` in cleanup (run-brew.ts): a step that threw before the restarts let the cleanup delete kegs whose services were never restarted.
    const h = fakeHost({ ...SCRIPT, lsof: [LSOF_NONE], dirs: ["/brew/Cellar"] });
    const exec: Exec = (argv, o) => (argv.includes("kickstart") ? Promise.reject(new Error("kickstart exploded")) : h.exec(argv, o));
    const res = await applyHost(testConfig({ npm: null }), exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(0).typeB, now: new Date(2026, 9, 22, 7, 0) });
    expect(h.calls.filter((c) => c.startsWith("brew cleanup "))).toEqual(["brew cleanup good-c"]);
    expect(res.log.filter((l) => l.includes("its restart was not made cleanly")).length).toBe(3);
  });

  test("a process still on the kept keg of a package whose restart failed is reported by the stale-keg check, though the keg is on disk", async () => {
    // Fails on: `keptRacks` in the stale-keg check (kegs.ts isRetired): the keg is on disk, so the process read as healthy and the failed restart was hidden.
    const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ngood-b 77 u txt REG 1,4 1 2 /brew/Cellar/good-b/1.0/bin/good-b\n";
    const r = await run({ ...SCRIPT, rc: FAIL_B, lsof: [lsof], dirs: ["/brew/Cellar", "/brew/Cellar/good-b/1.0", "/brew/Cellar/good-b/1.1"], ps: { "77": { comm: "good-b", ppid: "1" } } });
    expect(r.log.join("\n")).toMatch(/STALE KEG: good-b/);
  });

  test("a process on the current keg of a kept package is not stale", async () => {
    // Fails on: isRetired comparing against the rack's current keg (kegs.ts): the new keg of a kept package read as stale.
    const lsof = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ngood-b 77 u txt REG 1,4 1 2 /brew/Cellar/good-b/1.1/bin/good-b\n";
    const r = await run({ ...SCRIPT, rc: FAIL_B, lsof: [lsof], dirs: ["/brew/Cellar", "/brew/Cellar/good-b/1.0", "/brew/Cellar/good-b/1.1"], ps: { "77": { comm: "good-b", ppid: "1" } } });
    expect(r.log.join("\n")).not.toMatch(/STALE KEG: good-b/);
  });

  const KEPT = "/state.test/kept-kegs.json";
  const two = async (first: HostScript, second: (kept: string) => HostScript, tweak?: (h: ReturnType<typeof fakeHost>) => void) => {
    const go = async (script: HostScript, t?: (h: ReturnType<typeof fakeHost>) => void) => {
      const h = fakeHost(script);
      t?.(h);
      const res = await applyHost(testConfig({ npm: null }), h.exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(0).typeB, now: new Date(2026, 9, 22, 7, 0) });
      return { h, res, kept: h.files.get(KEPT) };
    };
    const a = await go(first);
    const b = await go(second(a.kept ?? ""), tweak);
    return { a, b };
  };
  const NOTHING: HostScript = { ...SCRIPT, formulas: "", verbose: "" };

  const INFO_B = { "brew info --json=v2 good-b": { rc: 0, out: JSON.stringify({ formulae: [{ name: "good-b", tap: "homebrew/core", installed: [{ version: "1.1" }] }] }), err: "" } };
  const LSOF_B = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ngood-b 77 u txt REG 1,4 1 2 /brew/Cellar/good-b/1.0/bin/good-b\n";
  const DIRS_B = ["/brew/Cellar", "/brew/Cellar/good-b/1.0", "/brew/Cellar/good-b/1.1"];
  const PS_B = { "77": { comm: "good-b", ppid: "1" } };

  test("a kept keg survives the next run's cleanup when that run upgrades nothing, for as long as a process runs from it: the kept set is a record", async () => {
    // Fails on: the kept-kegs record (kept-kegs.ts, cleanup in run-brew.ts): the next run restarted nothing, kept nothing and ran a plain `brew cleanup` that deleted the keg under its process.
    const { a, b } = await two({ ...SCRIPT, rc: FAIL_B, lsof: [LSOF_B], dirs: DIRS_B, ps: PS_B }, (kept) => ({ ...NOTHING, answers: { ...NOTHING.answers, ...INFO_B }, lsof: [LSOF_B], dirs: DIRS_B, ps: PS_B, files: { ...NOTHING.files, [KEPT]: kept } }));
    expect(a.kept).toBe('{"names":["good-b"]}\n');
    expect(b.h.calls).not.toContain("brew cleanup");
    expect(b.h.calls).toContain("brew cleanup good-a good-c good-d");
    expect(b.res.log).toContain("  good-b: kept by an earlier run — cleanup skips good-b (its old keg stays; a process may still run from it)");
    expect(b.res.log.join("\n")).toMatch(/STALE KEG: good-b/);
    expect(b.kept).toBe('{"names":["good-b"]}\n');
  });

  test("the keeping ends when the stale-keg check finds no process on the kept rack: the run after it cleans the keg and the record is gone", async () => {
    // Fails on: the prune in the stale-keg step (run-steps.ts): the record stayed for ever and the old keg was never cleaned.
    const { a, b } = await two({ ...SCRIPT, rc: FAIL_B, lsof: [LSOF_NONE], dirs: ["/brew/Cellar"] }, (kept) => ({ ...NOTHING, lsof: [LSOF_NONE, LSOF_NONE], dirs: ["/brew/Cellar"], files: { ...NOTHING.files, [KEPT]: kept } }));
    // run a: restart failed, no process on the rack at its stale-keg check, so the record is dropped at the end of it
    expect(a.kept).toBeUndefined();
    expect(a.res.log).toContain("  kept old kegs no process runs from now: good-b — the next run's cleanup takes them");
    expect(b.h.calls).toContain("brew cleanup");
  });

  test("an unreadable kept-kegs record stops the cleanup: a keg a process runs from is never guessed at", async () => {
    // Fails on: the unread branch of cleanup (run-brew.ts): the plain cleanup ran with the record unknown.
    const { b } = await two({ ...NOTHING, lsof: [LSOF_NONE], dirs: ["/brew/Cellar"] }, () => ({ ...NOTHING, lsof: [LSOF_NONE], dirs: ["/brew/Cellar"], files: { ...NOTHING.files, [KEPT]: "{not json" } }));
    expect(b.h.calls.some((c) => c.startsWith("brew cleanup"))).toBe(false);
    expect(b.res.log.join("\n")).toContain(`the kept-kegs record ${KEPT} cannot be read`);
  });

  test("a record the real fs.readFile cannot open (it reads every failure as no file) stops the cleanup: the state read is the one that throws", async () => {
    // Fails on: `fs.readState` in loadKept (kept-kegs.ts): readFile answered undefined for an EACCES or EIO, which read as an empty record and a plain cleanup.
    const swallow = (h: ReturnType<typeof fakeHost>) => {
      const read = h.fs.readFile;
      h.fs.readFile = async (p) => (p === KEPT ? undefined : read(p));
    };
    const { b } = await two({ ...NOTHING, lsof: [LSOF_NONE], dirs: ["/brew/Cellar"] }, () => ({ ...NOTHING, lsof: [LSOF_NONE], dirs: ["/brew/Cellar"], files: { ...NOTHING.files, [KEPT]: '{"names":["good-b"]}' } }), swallow);
    expect(b.h.calls.some((c) => c.startsWith("brew cleanup"))).toBe(false);
    expect(b.res.log.join("\n")).toContain(`the kept-kegs record ${KEPT} cannot be read`);
  });

  test("a record that is JSON but not a list of names stops the cleanup", async () => {
    // Fails on: the Array.isArray check in loadKept (kept-kegs.ts): {"names": "good-b"} read as an empty record.
    const { b } = await two({ ...NOTHING, lsof: [LSOF_NONE], dirs: ["/brew/Cellar"] }, () => ({ ...NOTHING, lsof: [LSOF_NONE], dirs: ["/brew/Cellar"], files: { ...NOTHING.files, [KEPT]: '{"names":"good-b"}' } }));
    expect(b.h.calls.some((c) => c.startsWith("brew cleanup"))).toBe(false);
  });

  test("a kept package whose rack could not be recorded stays on the record: without its rack a process on its kept keg reads as healthy", async () => {
    // Fails on: `judged` in the prune (run-steps.ts): the second run could not read good-b's current keg (no brew info), saw no stale process and dropped the record under a live one.
    const { a, b } = await two({ ...SCRIPT, rc: FAIL_B, lsof: [LSOF_B], dirs: DIRS_B, ps: PS_B }, (kept) => ({ ...NOTHING, lsof: [LSOF_B], dirs: DIRS_B, ps: PS_B, files: { ...NOTHING.files, [KEPT]: kept } }));
    expect(a.kept).toBe('{"names":["good-b"]}\n');
    expect(b.res.log.join("\n")).toContain("good-b: its current keg is unreadable");
    expect(b.kept).toBe('{"names":["good-b"]}\n');
    expect(b.h.calls).not.toContain("brew cleanup");
  });

  test("a kept package brew no longer lists leaves the record, and the warning does not come back", async () => {
    // Fails on: the installed filter in cleanup (run-brew.ts): an uninstalled package stayed on the record and its warning repeated every run.
    const { a, b } = await two({ ...SCRIPT, rc: FAIL_B, lsof: [LSOF_B], dirs: DIRS_B, ps: PS_B }, (kept) => ({ ...NOTHING, answers: { ...NOTHING.answers, "brew list --formula --full-name": { rc: 0, out: "good-a\ngood-c\ngood-d\n" } }, lsof: [LSOF_B], dirs: DIRS_B, ps: PS_B, files: { ...NOTHING.files, [KEPT]: kept } }));
    expect(a.kept).toBe('{"names":["good-b"]}\n');
    expect(b.res.log).toContain("  kept old kegs of packages brew no longer lists: good-b — dropped from the record");
    expect(b.kept).toBeUndefined();
    expect(b.res.log.join("\n")).not.toContain("its current keg is unreadable");
  });

  test("a brew list that failed drops nothing from the record: a failed formula list or a failed cask list is not a package that left", async () => {
    // Fails on: `fl.rc === 0 && cl.rc === 0` in cleanup (run-brew.ts): a failed `brew list` read as an empty install set, the record was cleared and the next cleanup deleted every kept keg under its live process.
    const lists = { "brew list --formula --full-name": { rc: 0, out: "good-a\ngood-c\ngood-d\n" }, "brew list --cask": { rc: 0, out: "" } };
    for (const bad of ["brew list --formula --full-name", "brew list --cask"]) {
      const answers = { ...NOTHING.answers, ...INFO_B, ...lists, [bad]: { rc: 1, out: "", err: "" } };
      const { a, b } = await two({ ...SCRIPT, rc: FAIL_B, lsof: [LSOF_B], dirs: DIRS_B, ps: PS_B }, (kept) => ({ ...NOTHING, answers, lsof: [LSOF_B], dirs: DIRS_B, ps: PS_B, files: { ...NOTHING.files, [KEPT]: kept } }));
      expect(a.kept).toBe('{"names":["good-b"]}\n');
      expect(b.res.log.join("\n")).not.toContain("no longer lists");
      expect(b.kept).toBe('{"names":["good-b"]}\n');
    }
  });

  test("a package upgraded this run stays on the record when brew's list does not show it", async () => {
    // Fails on: `!now.includes(n)` in cleanup (run-brew.ts): a package whose restart failed this run was dropped from the record at once because the list read before its keg showed.
    const { a } = await two({ ...SCRIPT, rc: FAIL_B, answers: { ...SCRIPT.answers, "brew list --formula --full-name": { rc: 0, out: "good-a\ngood-c\ngood-d\n" } }, lsof: [LSOF_B], dirs: DIRS_B, ps: PS_B }, () => NOTHING);
    expect(a.res.log.join("\n")).not.toContain("no longer lists");
    expect(a.kept).toBe('{"names":["good-b"]}\n');
  });

  test("a scan that could not read other users' processes drops nothing from the record: a root daemon on the kept keg would not show", async () => {
    // Fails on: `!s.blind` in the prune (run-steps.ts): ps failed, lsof as this user listed no holder, and the record was dropped under a live root daemon.
    const { b } = await two({ ...SCRIPT, rc: FAIL_B, lsof: [LSOF_B], dirs: DIRS_B, ps: PS_B }, (kept) => ({ ...NOTHING, answers: { ...NOTHING.answers, ...INFO_B, "ps -axww -o pid=,uid=,command=": { rc: 1, out: "", err: "" } }, lsof: [LSOF_NONE], dirs: DIRS_B, files: { ...NOTHING.files, [KEPT]: kept } }));
    expect(b.kept).toBe('{"names":["good-b"]}\n');
    expect(b.h.calls).not.toContain("brew cleanup");
  });

  test("a scan that is not clean drops nothing from the record", async () => {
    // Fails on: the `scanOut.clean === true` gate of the prune (run-steps.ts): an lsof answer that is not lsof's read as a scan with no holder and the record was dropped.
    const { b } = await two({ ...SCRIPT, rc: FAIL_B, lsof: [LSOF_B], dirs: DIRS_B, ps: PS_B }, (kept) => ({ ...NOTHING, answers: { ...NOTHING.answers, ...INFO_B }, lsof: ["lsof: WARNING: can't stat() fuse file system\nnot a listing\n"], dirs: DIRS_B, ps: PS_B, files: { ...NOTHING.files, [KEPT]: kept } }));
    expect(b.kept).toBe('{"names":["good-b"]}\n');
  });

  test("a package a later run restarts cleanly leaves the record, and its old keg is cleaned", async () => {
    // Fails on: `keptClean` in the keepKegs loop (run.ts): the package stayed on the record after a clean restart, its old keg never cleaned while a process still read as holding it.
    const { a, b } = await two({ ...SCRIPT, rc: FAIL_B, lsof: [LSOF_B], dirs: DIRS_B, ps: PS_B }, (kept) => ({ ...SCRIPT, answers: { ...SCRIPT.answers, ...INFO_B }, lsof: [LSOF_B], dirs: DIRS_B, ps: PS_B, files: { ...SCRIPT.files, [KEPT]: kept } }));
    expect(a.kept).toBe('{"names":["good-b"]}\n');
    expect(b.h.calls).toContain("brew cleanup");
    expect(b.kept).toBeUndefined();
  });

  test("a restart left to the idle waiter keeps the old keg", async () => {
    // Fails on: the (sys)/(user) comparison in the keepKegs loop (run.ts): a restart left to the waiter read as clean and its old keg was cleaned.
    const r = await run({ ...SCRIPT, lsof: [LSOF_NONE], dirs: ["/brew/Cellar"] }, { cfg: { deferred: [{ name: "good-b", waiter: "/conf.test/b-waiter.sh", holdFile: "/state.test/b-hold", quarantineFile: "/state.test/b-quarantine", outcomeFile: "/state.test/b-outcome", restartLog: "/state.test/b-restart.log" }] } });
    expect(r.brew).toContain("good-b(deferred to idle waiter)");
    expect(r.calls).toContain("brew cleanup good-a good-c good-d");
  });

  test("a user-agent restart is a clean one: its old keg is cleaned", async () => {
    // Fails on: the (sys)/(user) comparison in the keepKegs loop (run.ts): a user restart read as unclean and its old keg stayed for ever.
    const r = await run({ ...SCRIPT, files: { [PLIST("good-a")]: "", "/home.test/Library/LaunchAgents/sh.brew.good-b.plist": "" }, lsof: [LSOF_NONE], dirs: ["/brew/Cellar"] });
    expect(r.brew).toContain("good-b(user)");
    expect(r.calls).toContain("brew cleanup");
  });
});

describe("runningApps: what happens when a cask's app is running (OUP-625)", () => {
  const RUN = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ngcloud 55 u txt REG 1,4 1 2 /brew/Caskroom/app/1.0/bin/gcloud\n";
  const base = { casks: "app", caskTaps: { app: "homebrew/cask" }, verbose: "app (1.0) != 1.1" };
  const E = { cask: "app", policy: "restart" as const, probe: ["/opt/x/idle"], stop: ["/opt/x/quit"], start: ["/opt/x/start"], health: ["/opt/x/up"], timeoutSec: 2 };
  const cfg = (e: object = {}) => ({ cfg: { runningApps: [{ ...E, ...e }] } });
  const UP = "brew upgrade --cask --greedy app";
  const RUN_APP_TOP = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nX 66 u txt REG 1,4 1 2 /Applications/X.app/Contents/MacOS/X\n";
  test("idle: probe, stop, update, start and health run in that order, once each, and the digest says updated and restarted", async () => {
    // Fails on: the restart sequence in casksSection (run-brew.ts): a step missing, repeated or out of order.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE] }, cfg());
    expect(r.calls.filter((c) => c.startsWith("/opt/x/")).concat(r.calls.filter((c) => c === UP))).toHaveLength(5);
    const order = ["/opt/x/idle", "/opt/x/quit", UP, "/opt/x/start", "/opt/x/up"].map((c) => r.calls.indexOf(c));
    expect(order.every((n) => n >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(r.text).toContain("app: updated and restarted");
    expect(r.brew).toContain("casks upgraded: app");
    expect(r.rc).toBe(0);
  });
  test("busy: a probe that exits non-zero leaves the app alone: no stop, no update, no start; waiting for idle, not stuck, rc 0", async () => {
    // Fails on: the probe check (run-brew.ts): a busy app was quit, or its wait counted as a failure.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE], rc: { "/opt/x/idle": 1 } }, { cfg: { stuckAfter: 1, runningApps: [E] } });
    expect(r.calls.some((c) => c === "/opt/x/quit" || c === UP || c === "/opt/x/start")).toBe(false);
    expect(r.text).toContain("app: busy (the idle check says the app is in use): waiting for idle, retried next run");
    expect(r.brew).toContain("casks waiting for idle: app");
    expect(r.brew).not.toMatch(/FAILED|STUCK/);
    expect(r.rc).toBe(0);
  });
  test("no probe: the app is quit at once and the log says there is no idle check", async () => {
    // Fails on: the no-probe branch (run-brew.ts): an entry without a probe was held, or the missing check was not said.
    const { probe: _p, ...noProbe } = E;
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE] }, { cfg: { runningApps: [noProbe] } });
    expect(r.text).toContain("app: no idle check (no probe set): quitting it now");
    expect(r.calls).toContain(UP);
  });
  test.each([["exits non-zero", { rc: { "/opt/x/quit": 1 } }, "stop failed (exited 1)"], ["times out", { timeout: ["/opt/x/quit"] }, "stop failed (timed out after 2 s)"]])("stop %s: nothing is updated, start runs to bring the app back, the cask is FAILED", async (_n, script, why) => {
    // Fails on: the stop check (run-brew.ts): an app whose quit failed was updated under a live process, or left down.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE], ...script }, cfg());
    expect(r.calls).not.toContain(UP);
    expect(r.calls.filter((c) => c === "/opt/x/start")).toHaveLength(1);
    expect(r.text).toContain(`app: ${why}; not updated, restarted`);
    expect(r.brew).toContain("cask-stop:app");
    expect(r.rc).toBe(1);
  });
  test("stop exits 0 but the app is still running: that is a failed stop (nothing is updated, start runs)", async () => {
    // Fails on: the check that the app is gone after stop (run-brew.ts): a quit that did nothing was taken as done.
    const r = await run({ ...base, lsof: [RUN, RUN] }, cfg());
    expect(r.calls).not.toContain(UP);
    expect(r.calls.filter((c) => c === "/opt/x/start")).toHaveLength(1);
    expect(r.text).toContain("app: stop failed (the app is still running after stop); not updated, restarted");
  });
  test("update fails: start still runs, and the digest says so", async () => {
    // Fails on: start being skipped after a failed update (run-brew.ts): an app that was running was left down.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE], upgradeRc: { "--cask --greedy app": 1 } }, cfg());
    expect(r.calls.filter((c) => c === "/opt/x/start")).toHaveLength(1);
    expect(r.text).toContain("app: update failed, restarted");
    expect(r.brew).toContain("casks FAILED: app");
  });
  test("start fails after a good update: the cask is updated and cask-start is FAILED", async () => {
    // Fails on: the start check (run-brew.ts): an app that did not come back was reported as done.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE], rc: { "/opt/x/start": 1 } }, cfg());
    expect(r.brew).toContain("casks upgraded: app");
    expect(r.brew).toContain("cask-start:app");
    expect(r.text).toContain("app: updated, start failed");
    expect(r.calls).not.toContain("/opt/x/up");
  });
  test("health fails: cask-health is FAILED with the reason", async () => {
    // Fails on: the health check (run-brew.ts): an app that started but is not healthy was reported as done.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE], rc: { "/opt/x/up": 1 } }, cfg());
    expect(r.brew).toContain("cask-health:app");
    expect(r.text).toContain("app: updated and restarted, health check failed (exited 1)");
  });
  // The app itself (the main executable of an app bundle of the cask), and a helper app nested in the bundle.
  const RUN_APP = RUN_APP_TOP;
  const RUN_HELPER = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nHelper 67 u txt REG 1,4 1 2 /Applications/X.app/Contents/Library/LoginItems/Helper.app/Contents/MacOS/Helper\n";
  const APP_FORM = { stop: { app: "X" }, start: { app: "X" } };
  const LDL = "org.example.app";
  const LD_FORM = { stop: { launchd: LDL }, start: { launchd: LDL, bootstrap: "/Library/LaunchAgents/org.example.app.plist" } };
  const PRINT = `/bin/launchctl print gui/${process.getuid?.() ?? 0}/${LDL}`;
  // launchctl print's answers in turn (the last one repeats): a loaded job that runs prints "state = running", an idle one "state = not running".
  const RUNNING = { rc: 0, out: "gui/501/org.example.app = {\n\tstate = running\n\tpid = 4242\n}\n" };
  const IDLE = { rc: 0, out: "gui/501/org.example.app = {\n\tstate = not running\n}\n" };
  const printAnswers = (seq: { rc: number; out?: string }[]) => (e: HostExec): HostExec => async (argv, o) => {
    if (argv.join(" ") !== PRINT) return e(argv, o);
    await e(argv, o);
    const a = seq.length > 1 ? seq.shift()! : seq[0]!;
    return { rc: a.rc, out: a.out ?? "", err: "" };
  };
  test.each([["only its command-line binary", RUN], ["only a helper app inside the bundle", RUN_HELPER]])("an app stop with %s running: the app is not running, so it is neither quit nor opened; deferred, not failed", async (_n, lsof) => {
    // Fails on: `restarting` counting any process from the cask (run-brew.ts): the app's quit ran, open -a started an app that was not running, and the
    // helper still running made the stop "fail" on every run.
    const r = await run({ ...base, lsof: [lsof, LSOF_NONE, LSOF_NONE] }, cfg(APP_FORM));
    expect(r.calls.some((c) => c.startsWith("/usr/bin/osascript") || c.startsWith("/usr/bin/open") || c === UP || c.startsWith("/opt/x/"))).toBe(false);
    expect(r.text).toMatch(/app: deferred — a process is running from it \(pid \d+\), but the app is not running: not stopped or started; retried next run/);
    expect(r.brew).toContain("casks held (running): app");
    expect(r.brew).not.toContain("cask-stop");
    expect(r.rc).toBe(0);
  });
  test("an app stop with the app itself running: quit, updated and opened again", async () => {
    // Fails on: the app check (run-brew.ts) missing the bundle's own executable.
    const r = await run({ ...base, lsof: [RUN_APP, LSOF_NONE, LSOF_NONE] }, cfg(APP_FORM));
    expect(r.calls).toContain('/usr/bin/osascript -e tell application "X" to quit');
    expect(r.calls).toContain(UP);
    expect(r.calls).toContain("/usr/bin/open -a X");
    expect(r.text).toContain("app: updated and restarted");
  });
  test("a launchd stop whose job is not loaded, with a binary from the cask running: no bootout, no bootstrap of a job its owner unloaded; deferred", async () => {
    // Fails on: `restarting` counting any process (run-brew.ts): bootout failed (3, not loaded), and the bootstrap start loaded a job the owner had unloaded.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE], rc: { [PRINT]: 113 } }, cfg(LD_FORM));
    expect(r.calls.some((c) => c.includes("launchctl bootout") || c.includes("launchctl bootstrap") || c.includes("launchctl kickstart") || c === UP)).toBe(false);
    expect(r.text).toContain(`app: deferred — a process is running from it (pid 55), but the launchd job ${LDL} is not loaded: not stopped or started; retried next run`);
    expect(r.rc).toBe(0);
  });
  test.each([["exits 1 (not 113)", { rc: { [PRINT]: 1 } }, "exited 1"], ["times out", { timeout: [PRINT] }, "timed out after 2 s"]])("a launchd print before the stop that %s: launchd's answer is unread, so the cask is FAILED and flagged, never deferred quietly", async (_n, script, why) => {
    // Fails on: every non-zero print read as "not loaded" (run-brew.ts): a mistyped label or a run outside the GUI session held the cask for ever, unflagged.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE], ...script }, cfg(LD_FORM));
    expect(r.calls.some((c) => c.includes("launchctl bootout") || c.includes("launchctl bootstrap") || c === UP)).toBe(false);
    expect(r.text).toContain(`app: whether launchd has the job ${LDL} could not be read (launchctl print ${why}); not touched`);
    expect(r.brew).toContain("cask-stop:app");
    expect(r.brew).not.toContain("casks held (running): app");
    expect(r.rc).toBe(1);
  });
  test("an app stop for a cask with no app artifact can never act: FAILED and flagged, not deferred for ever", async () => {
    // Fails on: caskAppRunning over an empty app list (run-brew.ts): the cask waited on every run, never flagged.
    const r = await run({ ...base, caskApps: { app: [] }, lsof: [RUN, LSOF_NONE, LSOF_NONE] }, cfg(APP_FORM));
    expect(r.calls.some((c) => c.startsWith("/usr/bin/osascript") || c.startsWith("/usr/bin/open") || c === UP)).toBe(false);
    expect(r.text).toContain("app: an app stop is set, but the cask has no app to quit; not touched");
    expect(r.brew).toContain("cask-stop:app");
    expect(r.rc).toBe(1);
  });
  test("a launchd stop whose job is loaded but not running (an on-demand agent), with a binary from the cask running: deferred, no bootout and no bootstrap", async () => {
    // Fails on: the launchd check reading "loaded" as running (run-brew.ts): the bootout ran, the binary still running made the stop fail, and the bootstrap
    // started a job that was idle, on every run.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE] }, { ...cfg(LD_FORM), wrapExec: printAnswers([IDLE]) });
    expect(r.calls.some((c) => c.includes("launchctl bootout") || c.includes("launchctl bootstrap") || c === UP)).toBe(false);
    expect(r.text).toContain(`app: deferred — a process is running from it (pid 55), but the launchd job ${LDL} is loaded and not running: not stopped or started; retried next run`);
    expect(r.rc).toBe(0);
  });
  test("a launchd stop whose job is loaded: bootout, update, bootstrap", async () => {
    // Fails on: the launchd check (run-brew.ts) reading a loaded job as not loaded.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE] }, { ...cfg(LD_FORM), wrapExec: printAnswers([RUNNING]) });
    expect(r.calls).toContain(PRINT);
    expect(r.calls).toContain(UP);
    expect(r.text).toContain("app: updated and restarted");
  });
  test("a launchd stop that fails while launchd still has the job: the start waits until launchd has let it go, then the health check runs", async () => {
    // Fails on: the stop-failed path starting at once (run-brew.ts): a bootout that returned 36 mid-unload met a bootstrap while the job was still loaded,
    // and no health check said the app was down.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE], rc: { [`/bin/launchctl bootout gui/${process.getuid?.() ?? 0}/${LDL}`]: 36 }, }, { ...cfg({ ...LD_FORM, timeoutSec: 10 }), wrapExec: printAnswers([RUNNING, RUNNING, { rc: 113 }]) });
    expect(r.calls).not.toContain(UP);
    const boot = r.calls.findIndex((c) => c.includes("launchctl bootstrap"));
    const prints = r.calls.map((c, i) => (c === PRINT ? i : -1)).filter((i) => i >= 0);
    // One print before the stop (loaded), then the reads after the failed stop until the job is gone, with a sleep between; the bootstrap after the last.
    expect(prints).toHaveLength(3);
    expect(boot).toBeGreaterThan(prints.at(-1)!);
    expect(r.calls.slice(prints[1]!, prints[2]!)).toContain("/bin/sleep 2");
    expect(r.calls.indexOf("/opt/x/up")).toBeGreaterThan(boot);
    expect(r.text).toContain("app: stop failed (exited 36); not updated, restarted");
    expect(r.brew).toContain("cask-stop:app");
  });
  test("a failed launchd stop whose job stays loaded: the wait ends at timeoutSec, then the start chain runs once", async () => {
    // Fails on: the settle loop (run-brew.ts) waiting past its bound, or never starting the app when launchd keeps the job.
    const real = Date.now;
    let t = real();
    Date.now = () => (t += 3_000);
    try {
      const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE], rc: { [`/bin/launchctl bootout gui/${process.getuid?.() ?? 0}/${LDL}`]: 36 } }, { ...cfg({ ...LD_FORM, timeoutSec: 6 }), wrapExec: printAnswers([RUNNING]) });
      expect(r.calls.filter((c) => c === PRINT).length).toBeLessThanOrEqual(4);
      expect(r.calls.filter((c) => c.includes("launchctl bootstrap"))).toHaveLength(1);
      expect(r.text).toContain("app: stop failed (exited 36); not updated");
    } finally {
      Date.now = real;
    }
  });
  test("a failed launchd stop whose print answers neither loaded nor gone: the wait ends at once and the start runs", async () => {
    // Fails on: the settle loop waiting the whole timeoutSec on a print that cannot answer (run-brew.ts).
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE], rc: { [`/bin/launchctl bootout gui/${process.getuid?.() ?? 0}/${LDL}`]: 36 }, }, { ...cfg({ ...LD_FORM, timeoutSec: 60 }), wrapExec: printAnswers([RUNNING, { rc: 5 }]) });
    expect(r.calls.filter((c) => c === "/bin/sleep 2")).toHaveLength(0);
    expect(r.calls.filter((c) => c.includes("launchctl bootstrap"))).toHaveLength(1);
  });
  test("a failed stop runs the health check after the start, and a failed health check is FAILED too", async () => {
    // Fails on: the stop-failed path skipping health (run-brew.ts): an app that did not come back after a failed stop went unseen.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE], rc: { "/opt/x/quit": 1, "/opt/x/up": 1 } }, cfg());
    expect(r.calls.indexOf("/opt/x/up")).toBeGreaterThan(r.calls.indexOf("/opt/x/start"));
    expect(r.text).toContain("app: stop failed (exited 1); not updated, restarted, health check failed (exited 1)");
    expect(r.brew).toContain("cask-health:app");
  });
  test("a probe that times out is a failure, flagged, not a busy app waiting for ever", async () => {
    // Fails on: `idle.timedOut` read as busy (run-brew.ts): a hung probe kept its cask waiting for idle on every run, never flagged.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE], timeout: ["/opt/x/idle"] }, { cfg: { stuckAfter: 1, runningApps: [E] } });
    expect(r.calls.some((c) => c === "/opt/x/quit" || c === UP || c === "/opt/x/start")).toBe(false);
    expect(r.text).toContain("app: the idle check timed out after 2 s; not touched");
    expect(r.brew).toContain("cask-probe:app");
    expect(r.brew).not.toContain("casks waiting for idle");
    expect(r.rc).toBe(1);
  });
  test("an app that was not running is just updated: no probe, no stop, no start, no health", async () => {
    // Fails on: the restart steps running without a running process (run-brew.ts): an idle cask was quit and started for nothing.
    const r = await run({ ...base, lsof: [LSOF_NONE] }, cfg());
    expect(r.calls).toContain(UP);
    expect(r.calls.some((c) => c.startsWith("/opt/x/"))).toBe(false);
  });
  test("a cask with no entry waits as today, whatever another cask's entry says", async () => {
    // Fails on: a policy applying to the wrong cask (run-brew.ts).
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE] }, cfg({ cask: "other" }));
    expect(r.calls).not.toContain(UP);
    expect(r.text).toContain("app: deferred — a process is running from it (pid 55)");
  });
  test('a wait entry beats "*": the cask is deferred', async () => {
    // Fails on: "*" overriding a more specific entry (run-brew.ts).
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE] }, { cfg: { inPlaceCasks: ["*"], runningApps: [{ cask: "app", policy: "wait" }] } });
    expect(r.calls).not.toContain(UP);
    expect(r.brew).toContain("casks held (running): app");
  });
  test("an in-place entry upgrades a running cask in place, like inPlaceCasks", async () => {
    // Fails on: the in-place policy of runningApps (run-brew.ts).
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE] }, { cfg: { runningApps: [{ cask: "app", policy: "in-place" }] } });
    expect(r.calls).toContain(UP);
    expect(r.text).toContain("app: pids 55 keep running the old build (inPlaceCasks)");
  });
  test("an unreadable process list: a restart cask is not touched (fail closed), as an unlisted cask", async () => {
    // Fails on: restart skipping the unreadable-scan refusal (run-brew.ts): an app was quit on a guess.
    const r = await run({ ...base, lsof: [] }, cfg());
    expect(r.calls.some((c) => c === UP || c.startsWith("/opt/x/"))).toBe(false);
    expect(r.brew).toContain("cask-processes:app");
  });
  const uid = process.getuid?.() ?? 0;
  test.each([
    ["an app name", { app: "Example App" }, { app: "Example App" }, ["/usr/bin/osascript -e tell application \"Example App\" to quit"], ["/usr/bin/open -a Example App"]],
    ["an app name stop and a launchd label start (kickstart, without -k)", { app: "Example App" }, { launchd: "org.example.app" }, ["/usr/bin/osascript -e tell application \"Example App\" to quit"], [`/bin/launchctl kickstart gui/${uid}/org.example.app`]],
    ["a launchd label with a plist", { launchd: "org.example.app" }, { launchd: "org.example.app", bootstrap: "/Library/LaunchAgents/org.example.app.plist" }, [`/bin/launchctl bootout gui/${uid}/org.example.app`], [`/bin/launchctl bootstrap gui/${uid} /Library/LaunchAgents/org.example.app.plist`]],
  ])("stop and start given as %s become these argvs", async (_n, stop, start, stopCalls, startCalls) => {
    // Fails on: the stop and start argv builders (running-app.ts): the wrong program, domain or quoting reached the host.
    // An app stop acts only on the app itself running (its bundle's executable), not on a command-line binary from the cask; the bundle is the one it names.
    const named = "app" in stop ? `COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nE 66 u txt REG 1,4 1 2 /Applications/${stop.app}.app/Contents/MacOS/E\n` : RUN;
    const r = await run({ ...base, ...("app" in stop ? { caskApps: { app: [`${stop.app}.app`] } } : {}), lsof: [named, LSOF_NONE, LSOF_NONE] }, { ...cfg({ stop, start }), wrapExec: printAnswers([RUNNING]) });
    for (const c of [...stopCalls, ...startCalls]) expect(r.calls).toContain(c);
  });
  test("the start and stop argvs oUpdate builds from an app or launchd form (what the fake exec saw) are not a kill, pkill, killall, launchctl kill or kickstart -k (the config refusal is tested separately; README: the exec layer ends a command that outlives its bound)", async () => {
    // Fails on: a kill argv in the restart path (run-brew.ts, running-app.ts). A command that outlives timeoutSec is ended by the exec layer, not by an argv of ours (README).
    for (const [stop, start] of [[{ launchd: "org.example.app" }, { launchd: "org.example.app", bootstrap: "/Library/LaunchAgents/org.example.app.plist" }], [{ app: "Example" }, { launchd: "org.example.app" }]] as const) {
      const named = "app" in stop ? `COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nE 66 u txt REG 1,4 1 2 /Applications/${stop.app}.app/Contents/MacOS/E\n` : RUN;
      const r = await run({ ...base, ...("app" in stop ? { caskApps: { app: [`${stop.app}.app`] } } : {}), lsof: [named, LSOF_NONE, LSOF_NONE], timeout: ["/opt/x/quit"] }, { ...cfg({ stop, start }), wrapExec: printAnswers([RUNNING]) });
      // The stop was issued (the app or the job was running): the row checks the argvs of a real stop and start, not of a deferred cask.
      expect(r.calls.some((c) => c.includes("launchctl bootout") || c.startsWith("/usr/bin/osascript"))).toBe(true);
      expect(r.calls.some((c) => /(^|\/)(kill|pkill|killall)( |$)/.test(c) || c.includes("launchctl kill") || /kickstart (-\w*k|--kill)/.test(c))).toBe(false);
    }
  });
  test("a throw after the stop (the update, the Gatekeeper steps, a re-scan) still starts the app again, and the error surfaces", async () => {
    // Fails on: start not being in a finally (run-brew.ts): a throw between stop and start left the app quit.
    const boom = (e: HostExec): HostExec => async (argv, o) => {
      if (argv.join(" ") === UP) throw new Error("exec exploded");
      return e(argv, o);
    };
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE] }, { ...cfg(), wrapExec: boom });
    expect(r.calls).toContain("/opt/x/quit");
    expect(r.calls.filter((c) => c === "/opt/x/start")).toHaveLength(1);
    // The error is not swallowed: it is in the result, and the run is not a success.
    expect(r.text).toContain("exec exploded");
    expect(r.rc).not.toBe(0);
  });
  test("a probe that cannot run (127, 126) is a failure with its own line, flagged and counted stuck, not a quiet wait", async () => {
    // Fails on: the probe result check (run-brew.ts): a missing probe binary read as "busy" forever.
    for (const rc of [127, 126]) {
      const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE], rc: { "/opt/x/idle": rc } }, { cfg: { stuckAfter: 1, runningApps: [E] } });
      expect(r.calls.some((c) => c === "/opt/x/quit" || c === UP || c === "/opt/x/start")).toBe(false);
      expect(r.text).toContain(`app: the idle check could not run (exited ${rc}); not touched`);
      expect(r.brew).toContain("cask-probe:app");
      expect(r.brew).not.toContain("casks waiting for idle");
      expect(r.rc).toBe(1);
    }
  });
  test("the wait for the app to be gone takes more than one pass, with a sleep between, and ends updated", async () => {
    // Fails on: the poll loop (run-brew.ts): a quit that takes a moment was called failed after one read.
    const r = await run({ ...base, lsof: [RUN, RUN, LSOF_NONE, LSOF_NONE] }, cfg({ timeoutSec: 4 }));
    expect(r.calls.filter((c) => c === "/bin/sleep 2")).toHaveLength(1);
    expect(r.calls).toContain(UP);
    expect(r.text).toContain("app: updated and restarted");
  });
  test("the wait for the app to be gone ends at timeoutSec by the clock, not after every pass of a slow scan", async () => {
    // Fails on: the deadline in the poll loop (run-brew.ts): slow scans made the wait several times timeoutSec.
    const real = Date.now;
    let t = real();
    Date.now = () => (t += 61_000);
    try {
      const r = await run({ ...base, lsof: [RUN, RUN, RUN, RUN, RUN, RUN, LSOF_NONE] }, cfg({ timeoutSec: 60 }));
      expect(r.calls.filter((c) => c === "/bin/sleep 2")).toHaveLength(0);
      expect(r.calls).not.toContain(UP);
      expect(r.text).toContain("app: stop failed (the app is still running after stop); not updated, restarted");
    } finally {
      Date.now = real;
    }
  });
  test("a stop signal after the stop starts the app again once, forced (the exec refuses unforced commands while stopping), and the finally does not start it twice", async () => {
    // Fails on: the stop task registered for the start (run-brew.ts): a SIGTERM between stop and start left the app quit, the start being refused as an unforced command.
    // The start must already have run when the stop tasks have finished: after them the process exits, and the finally never gets its turn.
    const stopLines: string[] = [];
    let startedByStopTask = false;
    let startSeen = false;
    // killLive sets the stopping state, and from then on the real exec refuses every command that is not forced (rc 143, not started): the wrapper does the same.
    const sig = (e: HostExec): HostExec => async (argv, o) => {
      const line = argv.join(" ");
      if (isStopping() && line !== UP && !o?.force) return { rc: 143, out: "", err: STOPPING_NOT_STARTED };
      if (line === "/opt/x/start") startSeen = true;
      if (line === UP) {
        await killLive(0);
        await runStopTasks((l) => stopLines.push(l));
        startedByStopTask = startSeen;
      }
      return e(argv, o);
    };
    let r: Awaited<ReturnType<typeof run>>;
    try {
      r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE] }, { ...cfg(), wrapExec: sig });
    } finally {
      resetStopping();
    }
    const starts = r.callOpts.filter((c) => c.line === "/opt/x/start");
    expect(starts).toHaveLength(1);
    expect(starts[0]!.opts?.force).toBe(true);
    expect(startedByStopTask).toBe(true);
    // The start was not refused: no cask-start failure (everything after the stop signal that is not forced is refused, as in a real stop).
    expect(r.brew).not.toContain("cask-start");
    // The health check after a stop signal is forced too: a refused (143) one would be a spurious cask-health.
    expect(r.brew).not.toContain("cask-health");
    expect(stopLines.join("\n")).toContain("app: oupdate was stopped after the quit was issued; start issued");
  });
  test("every start the restart policy issues is forced, the one in the normal path too", async () => {
    // Fails on: force missing from bring() (run-brew.ts): a start issued while oupdate is stopping returned 143 unrun.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE] }, cfg());
    expect(r.callOpts.filter((c) => c.line === "/opt/x/start").every((c) => c.opts?.force === true)).toBe(true);
  });
  test("a start that throws in the stop-failed path is recorded, not rethrown over the stop failure", async () => {
    // Fails on: the start of the stop-failed path being unguarded (run-brew.ts): the throw replaced the real result.
    const boomStart = (e: HostExec): HostExec => async (argv, o) => {
      if (argv.join(" ") === "/opt/x/start") throw new Error("start exploded");
      return e(argv, o);
    };
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE], rc: { "/opt/x/quit": 1 } }, { ...cfg(), wrapExec: boomStart });
    expect(r.brew).toContain("cask-stop:app");
    expect(r.brew).toContain("cask-start:app");
    expect(r.text).toContain("app: stop failed (exited 1); not updated, start failed (start exploded)");
  });
  test("something from the cask running again right before the update: not updated, cask-stop FAILED, and the start still runs once", async () => {
    // Fails on: `started = true` skipping the start on the re-read path (run-brew.ts): the app stayed quit and the next run updated it without starting it.
    for (const lsof of [[RUN, LSOF_NONE, RUN], [RUN, LSOF_NONE, { out: LSOF_NONE, err: "lsof: WARNING: x\n" }]]) {
      const r = await run({ ...base, lsof }, cfg());
      expect(r.calls).not.toContain(UP);
      expect(r.calls.filter((c) => c === "/opt/x/start")).toHaveLength(1);
      expect(r.brew).toContain("cask-stop:app");
      expect(r.rc).toBe(1);
    }
    const back = await run({ ...base, lsof: [RUN, LSOF_NONE, RUN] }, cfg());
    expect(back.text).toContain("app: something from the cask is running again before the update; not updated");
    expect(back.text).toContain("app: not updated, restarted");
    const unread = await run({ ...base, lsof: [RUN, LSOF_NONE, { out: LSOF_NONE, err: "lsof: WARNING: x\n" }] }, cfg());
    expect(unread.text).toContain("app: the processes running from the cask could not be read again before the update; not updated");
    expect(unread.text).toContain("app: not updated, restarted");
  });
  // A job as launchd keeps it: bootout unloads it (when it exits 0 and the job does not stay loaded), bootstrap fails "already loaded" while it is loaded, kickstart fails while it is not.
  const jobWrap = (o: { stayLoaded?: boolean } = {}) => {
    const label = `gui/${uid}/org.example.app`;
    return (e: HostExec): HostExec => {
      let loaded = true;
      return async (argv, o2) => {
        const line = argv.join(" ");
        const r = await e(argv, o2);
        // print: a loaded job runs (the app is up), an unloaded one is no such job.
        if (line === `/bin/launchctl print ${label}`) return loaded ? { rc: 0, out: `${label} = {\n\tstate = running\n}\n`, err: "" } : { rc: 113, out: "", err: "Could not find service" };
        if (line === `/bin/launchctl bootout ${label}` && r.rc === 0 && !o.stayLoaded) loaded = false;
        if (line.startsWith("/bin/launchctl bootstrap") && r.rc === 0) {
          if (loaded) return { rc: 37, out: "", err: "Bootstrap failed: 37: Operation already in progress (already loaded)" };
          loaded = true;
        }
        if (line.startsWith("/bin/launchctl kickstart") && r.rc === 0 && !loaded) return { rc: 113, out: "", err: "Could not find service" };
        return r;
      };
    };
  };
  const PLIST = "/Library/LaunchAgents/org.example.app.plist";
  const LD = { stop: { launchd: "org.example.app" }, start: { launchd: "org.example.app", bootstrap: PLIST } };
  const BOOT = `/bin/launchctl bootstrap gui/${uid} ${PLIST}`;
  const KICK = `/bin/launchctl kickstart gui/${uid}/org.example.app`;
  const BOUT = `/bin/launchctl bootout gui/${uid}/org.example.app`;
  test("a launchd start is one chain: the bootstrap first, and only when it fails (the job is still loaded) the plain kickstart; no start form is picked from the stop's exit code", async () => {
    // Fails on: choosing the start form from the stop's exit code (run-brew.ts): a stop killed by a signal, or returning 36, left a job unloaded that only the bootstrap brings back.
    const unloaded = await run({ ...base, lsof: [RUN, RUN] }, { ...cfg(LD), wrapExec: jobWrap() });
    expect(unloaded.calls.filter((c) => c === BOOT)).toHaveLength(1);
    expect(unloaded.calls).not.toContain(KICK);
    expect(unloaded.brew).not.toContain("cask-start");
    for (const rc of [1, 143, 36]) {
      const loaded = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE], rc: { [BOUT]: rc } }, { ...cfg(LD), wrapExec: jobWrap({ stayLoaded: true }) });
      expect(loaded.calls.filter((c) => c === BOOT)).toHaveLength(1);
      expect(loaded.calls.filter((c) => c === KICK)).toHaveLength(1);
      expect(loaded.calls.some((c) => /kickstart (-\w*k|--kill)/.test(c))).toBe(false);
      expect(loaded.brew).not.toContain("cask-start");
    }
    const both = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE], rc: { [BOUT]: 1, [KICK]: 1 } }, { ...cfg(LD), wrapExec: jobWrap({ stayLoaded: true }) });
    expect(both.calls.filter((c) => c === BOOT || c === KICK)).toHaveLength(2);
    expect(both.brew.match(/cask-start:app/g)).toHaveLength(1);
  });
  test("an app relaunched before the update while the job is still loaded: the start chain falls back to the kickstart and no false cask-start is recorded", async () => {
    // Fails on: the bootstrap failure counting as a failed start (run-brew.ts): a job that never left launchd was flagged failed.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, RUN] }, { ...cfg(LD), wrapExec: jobWrap({ stayLoaded: true }) });
    expect(r.calls).not.toContain(UP);
    expect(r.calls).toContain(KICK);
    expect(r.brew).toContain("cask-stop:app");
    expect(r.brew).not.toContain("cask-start");
  });
  test("a stop refused because oupdate is already stopping: the app was never stopped, so no start, no cask-stop flag, and the log says so", async () => {
    // Fails on: reading the refused stop as a failed one (run-brew.ts): the app was started again for nothing and the cask flagged failed.
    const refuse = (e: HostExec): HostExec => async (argv, o) => (argv.join(" ") === "/opt/x/quit" ? { rc: 143, out: "", err: STOPPING_NOT_STARTED } : e(argv, o));
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE] }, { ...cfg(), wrapExec: refuse });
    expect(r.text).toContain("app: not stopped (oupdate is stopping); not updated");
    expect(r.calls).not.toContain(UP);
    expect(r.calls).not.toContain("/opt/x/start");
    expect(r.brew).not.toContain("cask-stop");
  });
  test("the stop task is removed when the cask is done: a later stop does not run it again", async () => {
    // Fails on: offStop() missing (run-brew.ts): a finished cask's start task was still registered and ran at the next stop.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE] }, cfg());
    const lines: string[] = [];
    await runStopTasks((l) => lines.push(l));
    expect(lines.filter((l) => l.includes("app:"))).toEqual([]);
    expect(r.calls.filter((c) => c === "/opt/x/start")).toHaveLength(1);
  });  test("a busy cask is in last-run.json's held list, like a running one", async () => {
    // Fails on: casksIdleWait missing from heldNames (run-steps.ts): a cask waiting for idle was not reported as held.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE], rc: { "/opt/x/idle": 1 } }, cfg());
    expect(JSON.parse(r.files.get("/state.test/last-run.json")!).held).toContain("app");
  });
});

describe("runningApps follow-ups: the stop app's own bundle, renamed and relocated apps, a refused pre-check, the job's own state line, the settle-wait bounds", () => {
  const H = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n";
  const RUN = `${H}gcloud 55 u txt REG 1,4 1 2 /brew/Caskroom/app/1.0/bin/gcloud\n`;
  const RUN_A = `${H}A 71 u txt REG 1,4 1 2 /Applications/A.app/Contents/MacOS/A\n`;
  const RUN_B = `${H}B 72 u txt REG 1,4 1 2 /Applications/B.app/Contents/MacOS/B\n`;
  const base = { casks: "app", caskTaps: { app: "homebrew/cask" }, verbose: "app (1.0) != 1.1" };
  const E = { cask: "app", policy: "restart" as const, probe: ["/opt/x/idle"], stop: ["/opt/x/quit"], start: ["/opt/x/start"], health: ["/opt/x/up"], timeoutSec: 2 };
  const cfg = (e: object = {}) => ({ cfg: { runningApps: [{ ...E, ...e }] } });
  const UP = "brew upgrade --cask --greedy app";
  const TWO = { caskApps: { app: ["A.app", "B.app"] } };
  const STOP_A = { stop: { app: "A" }, start: { app: "A" } };
  const touched = (calls: string[]) => calls.some((c) => c.startsWith("/usr/bin/osascript") || c.startsWith("/usr/bin/open") || c === UP);
  const LDL = "org.example.app";
  const LD_FORM = { stop: { launchd: LDL }, start: { launchd: LDL, bootstrap: "/Library/LaunchAgents/org.example.app.plist" } };
  const PRINT = `/bin/launchctl print gui/${process.getuid?.() ?? 0}/${LDL}`;
  const BOOTOUT = `/bin/launchctl bootout gui/${process.getuid?.() ?? 0}/${LDL}`;
  const RUNNING = { rc: 0, out: `gui/501/${LDL} = {\n\tstate = running\n\tpid = 4242\n}\n` };
  const printAnswers = (seq: { rc: number; out?: string }[]) => (e: HostExec): HostExec => async (argv, o) => {
    if (argv.join(" ") !== PRINT) return e(argv, o);
    await e(argv, o);
    const a = seq.length > 1 ? seq.shift()! : seq[0]!;
    return { rc: a.rc, out: a.out ?? "", err: "" };
  };
  const refuse = (line: string) => (e: HostExec): HostExec => async (argv, o) => (argv.join(" ") === line ? { rc: 143, out: "", err: STOPPING_NOT_STARTED } : e(argv, o));

  // (3) A cask with two apps: the stop quits one by name, so only that app running counts.
  test("a cask with two apps, an app stop for A, only B running: A is not running, so nothing is quit or opened; deferred, not failed", async () => {
    // Fails on: the app check over every app of the cask (run-brew.ts): B running made A count as running, the quit of A did nothing, the stop failed on
    // every run and open -a A launched an app that was not running.
    const r = await run({ ...base, ...TWO, lsof: [RUN_B, RUN_B, RUN_B] }, cfg(STOP_A));
    expect(touched(r.calls)).toBe(false);
    expect(r.text).toMatch(/app: deferred — a process is running from it \(pid 72\), but the app is not running: not stopped or started; retried next run/);
    expect(r.brew).not.toContain("cask-stop");
    expect(r.rc).toBe(0);
  });
  test("a cask with two apps, an app stop for A, A running: A is quit, updated and opened", async () => {
    // Fails on: the stop app matched to the wrong bundle (run-brew.ts): the app the stop names, running, was not seen.
    const r = await run({ ...base, ...TWO, lsof: [RUN_A, LSOF_NONE, LSOF_NONE] }, cfg(STOP_A));
    expect(r.calls).toContain('/usr/bin/osascript -e tell application "A" to quit');
    expect(r.calls).toContain(UP);
    expect(r.calls).toContain("/usr/bin/open -a A");
    expect(r.text).toContain("app: updated and restarted");
  });
  test("an app stop named A.app matches the bundle A.app too", async () => {
    // Fails on: the name match (run-brew.ts) taking only the bare name: a stop written with the .app suffix never matched its bundle.
    const r = await run({ ...base, ...TWO, lsof: [RUN_A, LSOF_NONE, LSOF_NONE] }, cfg({ stop: { app: "A.app" }, start: { app: "A.app" } }));
    expect(r.calls).toContain(UP);
    expect(r.text).toContain("app: updated and restarted");
  });
  test("an app stop that names no app of the cask: FAILED and flagged with the cask's app names, nothing touched", async () => {
    // Fails on: a stop name matched to nothing (run-brew.ts): any app of the cask running made it quit an app it does not ship, on every run.
    const r = await run({ ...base, ...TWO, lsof: [RUN_A, RUN_A, RUN_A] }, cfg({ stop: { app: "C" }, start: { app: "C" } }));
    expect(touched(r.calls)).toBe(false);
    expect(r.text).toContain('app: the app stop names "C", but the cask\'s apps are A.app, B.app; not touched');
    expect(r.brew).toContain("cask-stop:app");
    expect(r.rc).toBe(1);
  });

  // (6) Where the app is installed: brew's own target (a rename, another appdir), not always /Applications/<name>.
  test.each([
    ["renamed by its target (brew's resolved target)", [{ app: ["Tg.app", { target: "Tg Desktop.app" }], target: "/Applications/Tg Desktop.app" }], "/Applications/Tg Desktop.app"],
    ["renamed by its target (an older brew without the resolved target)", [{ app: ["Tg.app", { target: "Tg Desktop.app" }] }], "/Applications/Tg Desktop.app"],
    ["installed in another appdir", [{ app: ["X.app"], target: "/Volumes/Apps/X.app" }], "/Volumes/Apps/X.app"],
  ])("an app %s that is running holds its cask: deferred, not upgraded under the live app", async (_n, arts, where) => {
    // Fails on: the app paths read as /Applications/<source name> (run-brew.ts): the running app was never seen and the cask was upgraded under it.
    const live = `${H}X 81 u txt REG 1,4 1 2 ${where}/Contents/MacOS/X\n`;
    const r = await run({ ...base, caskArtifacts: { app: arts }, lsof: [live, live, live] });
    expect(r.calls).not.toContain(UP);
    expect(r.text).toContain("app: deferred — a process is running from it (pid 81); retried next run");
    expect(r.brew).toContain("casks held (running): app");
  });
  test("an app stop matches a renamed app by its installed name", async () => {
    // Fails on: the stop name matched against the source name only (run-brew.ts): the installed app was never the one the stop quits.
    const arts = [{ app: ["Tg.app", { target: "Tg Desktop.app" }], target: "/Applications/Tg Desktop.app" }];
    const live = `${H}Tg 82 u txt REG 1,4 1 2 /Applications/Tg Desktop.app/Contents/MacOS/Tg\n`;
    const r = await run({ ...base, caskArtifacts: { app: arts }, lsof: [live, LSOF_NONE, LSOF_NONE] }, cfg({ stop: { app: "Tg Desktop" }, start: { app: "Tg Desktop" } }));
    expect(r.calls).toContain('/usr/bin/osascript -e tell application "Tg Desktop" to quit');
    expect(r.text).toContain("app: updated and restarted");
  });

  // (5) A pre-check refused because oupdate is stopping: the app was never stopped.
  test.each([["the launchd print", PRINT, LD_FORM], ["the idle probe", "/opt/x/idle", {}]])("%s refused because oupdate is stopping: not stopped, not updated, no FAILED", async (_n, line, form) => {
    // Fails on: a refused (143, not started) pre-check read as an answer (run-brew.ts): the print read as unreadable (cask-stop FAILED), the probe as busy.
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE] }, { ...cfg(form), wrapExec: refuse(line) });
    expect(r.text).toContain("app: not stopped (oupdate is stopping); not updated");
    expect(r.calls.some((c) => c === UP || c === "/opt/x/quit" || c.includes("launchctl bootout") || c === "/opt/x/start")).toBe(false);
    expect(r.brew).not.toMatch(/cask-stop|cask-probe|waiting for idle/);
  });

  // (4) The job's own state line, not one in a nested block.
  test("a launchd print whose nested block says running before the job's own state: the job's own state counts (not running: deferred)", async () => {
    // Fails on: an unanchored state match (run-brew.ts): a nested "state = running" (a coalition) was read as the job's, and an idle job was booted out.
    const out = `gui/501/${LDL} = {\n\tactive count = 0\n\tresource coalition = {\n\t\tstate = running\n\t}\n\tstate = not running\n\tjob state = exited\n}\n`;
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE] }, { ...cfg(LD_FORM), wrapExec: printAnswers([{ rc: 0, out }]) });
    expect(r.calls.some((c) => c.includes("launchctl bootout") || c === UP)).toBe(false);
    expect(r.text).toContain(`app: deferred — a process is running from it (pid 55), but the launchd job ${LDL} is loaded and not running: not stopped or started; retried next run`);
  });
  test("a launchd print with only a nested state line: the job's state is unread, FAILED", async () => {
    // Fails on: an unanchored state match (run-brew.ts): a nested line stood in for the missing job state.
    const out = `gui/501/${LDL} = {\n\tresource coalition = {\n\t\tstate = running\n\t}\n}\n`;
    const r = await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE] }, { ...cfg(LD_FORM), wrapExec: printAnswers([{ rc: 0, out }]) });
    expect(r.calls.some((c) => c.includes("launchctl bootout") || c === UP)).toBe(false);
    expect(r.text).toContain(`app: whether the launchd job ${LDL} runs could not be read (launchctl print named no state); not touched`);
    expect(r.brew).toContain("cask-stop:app");
  });

  // (2) The settle wait after a failed launchd stop has two bounds; each is shown alone.
  const settle = async (timeoutSec: number, step: number) => {
    const real = Date.now;
    let t = real();
    Date.now = () => (t += step);
    try {
      return await run({ ...base, lsof: [RUN, LSOF_NONE, LSOF_NONE], rc: { [BOOTOUT]: 36 } }, { ...cfg({ ...LD_FORM, timeoutSec }), wrapExec: printAnswers([RUNNING]) });
    } finally {
      Date.now = real;
    }
  };
  test("the settle wait ends by the clock when its passes are not used up: timeoutSec 60 (30 passes), a clock that jumps 31 s a read", async () => {
    // Fails on: the clock bound of the settle loop (run-brew.ts): without it the wait ran all 30 passes of a job that stays loaded.
    const r = await settle(60, 31_000);
    // One print before the stop, then at most two in the wait (the bound passes after the second clock read).
    expect(r.calls.filter((c) => c === PRINT).length).toBeLessThanOrEqual(3);
    expect(r.calls.filter((c) => c.includes("launchctl bootstrap"))).toHaveLength(1);
  });
  test("the settle wait ends after its passes when the clock never moves: timeoutSec 6 is three passes", async () => {
    // Fails on: the pass cap of the settle loop (run-brew.ts): without it a clock that does not advance kept it waiting on a job that stays loaded.
    const r = await settle(6, 0);
    expect(r.calls.filter((c) => c === PRINT)).toHaveLength(4);
    expect(r.calls.filter((c) => c === "/bin/sleep 2")).toHaveLength(2);
    expect(r.calls.filter((c) => c.includes("launchctl bootstrap"))).toHaveLength(1);
  }, 20_000);
});
