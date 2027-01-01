// OUP-914 points 9 to 11: disk, what a hold allows, the next run and the line of a failure.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorLines, failureText, plainLine } from "../../src/apply/fail-text.ts";
import { isoZone } from "../../src/apply/last-run.ts";
import { buildStatus, wayBackOf } from "../../src/apply/status.ts";
import { modelsStatus } from "../../src/apply/status-models.ts";
import { diskOf, nextRun, type DiskIo } from "../../src/apply/status-machine.ts";
import type { Exec } from "../../src/apply/exec.ts";
import type { ApplyFs } from "../../src/apply/fs.ts";
import { applyHost, fakeHost, fakeTypeB, testConfig, type HostScript } from "./host-fixture.ts";
import { scripted } from "./helpers.ts";

const root = mkdtempSync(join(tmpdir(), "oupdate-status-extras-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const NOW = new Date(2026, 9, 22, 7, 0, 0);

async function run(script: HostScript, o: { cfg?: Parameters<typeof testConfig>[0]; reply?: string; tbRc?: 0 | 1 } = {}) {
  const dir = mkdtempSync(join(root, `d${++n}-`));
  chmodSync(dir, 0o755);
  const h = fakeHost(script);
  const res = await applyHost(testConfig(o.cfg), h.exec, h.fs, { dryRun: false, statusDir: dir, reviewer: scripted([], o.reply ?? "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(o.tbRc ?? 0).typeB, now: NOW });
  return { ...res, doc: JSON.parse(readFileSync(join(dir, "status.json"), "utf8")) };
}
const NPM = JSON.stringify({ tool: { current: "1.0.0", latest: "9.9.9" } });
const BREW: HostScript = { formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" } };

describe("held: findings, undo, canAllow", () => {
  test("an npm review FLAG: the reviewer's lines, no way back, no waiver that reaches it", async () => {
    const { doc } = await run({ npmOutdated: NPM }, { cfg: { npm: "npm" }, reply: "FLAG odd name" });
    expect(doc.held).toMatchObject([{ id: "npm:tool", findings: "FLAG odd name", undo: "no", canAllow: false }]);
  });
  test("findings leave out a bare verdict word", async () => {
    const { doc } = await run({ npmOutdated: NPM }, { cfg: { npm: "npm" }, reply: "FLAG\n\nthe script reads a key file\nand sends it away" });
    expect(doc.held[0].findings).toBe("the script reads a key file; and sends it away");
  });
  test("a Type B hold is under held with its findings, and not under behind", async () => {
    const { doc } = await run({ formulas: "svc", verbose: "svc (0.1) < 0.2", formulaTaps: { svc: "example/svc" } }, { tbRc: 1 });
    expect(doc.held).toMatchObject([{ id: "formula:svc", from: "0.1", to: "0.2", reason: { code: "review", text: "review FLAG" }, findings: "fixture FLAG", canAllow: false }]);
    expect(doc.behind).toEqual([]);
  });
  test("a way back is yes only where the run has one", () => {
    const back = wayBackOf({ releaseChecks: [{ formula: "acme/tap/checked" }] as never, postUpgradeCheck: { kept: ["x"] }, appBundles: [{ name: "rel", release: {} }, { name: "plain" }] as never });
    const got = [["formula", "checked"], ["formula", "kept"], ["cask", "kept"], ["cask", "checked"], ["app", "rel"], ["app", "plain"], ["bin", "b"], ["plugin", "p"], ["pi-package", "p"], ["npm", "checked"], ["bun", "kept"]].map(([k, name]) => back(k!, name!));
    expect(got).toEqual(["yes", "no", "yes", "no", "yes", "no", "yes", "yes", "yes", "no", "no"]);
  });
});

describe("failed[].text is our own wording of a cause, never a tool's line", () => {
  const failedOf = async (script: HostScript, cfg?: Parameters<typeof testConfig>[0]) => (await run(script, { cfg })).doc.failed;
  const upgrade = (err: string, out = "") => ({ ...BREW, answers: { "brew upgrade good-a": { rc: 1, out, err } } });
  test("a recognized cause of a brew upgrade", async () => {
    expect(await failedOf(upgrade("noise\nError: No space left on device @ rb_sysopen - /private/thing\n"))).toEqual([{ name: "good-a", text: "no space left on device" }]);
    expect(await failedOf(upgrade("", "cp: /opt/thing: Permission denied\n"))).toEqual([{ name: "good-a", text: "permission denied" }]);
  });
  test("an unrecognized line is null: none of it reaches the file", async () => {
    const { doc } = await run(upgrade("Error: the bottle of internal-thing needs a newer system\n"));
    expect(doc.failed).toEqual([{ name: "good-a", text: null }]);
    expect(JSON.stringify(doc)).not.toContain("internal-thing");
  });
  test("a failed brew update gives its cause", async () => {
    expect(await failedOf({ ...BREW, answers: { "brew update": { rc: 1, out: "", err: "fatal: unable to access: Could not resolve host: h.example\n" } } })).toContainEqual({ name: "update", text: "network unreachable" });
  });
  test("a timeout says the run's own limit", async () => {
    expect(await failedOf({ ...BREW, timeout: ["brew update"] })).toContainEqual({ name: "timeout:brew", text: "timed out after 1 second" });
    expect(await failedOf({ ...BREW, timeout: ["brew update"] }, { timeoutMs: 45 * 60_000 })).toContainEqual({ name: "timeout:brew", text: "timed out after 45 minutes" });
  });
  test("a failed npm install gives its cause, or null", async () => {
    const script: HostScript = { npmOutdated: NPM, answers: { "npm install -g tool@9.9.9": { rc: 7, out: "", err: "npm error code E404\n" } } };
    expect(await failedOf(script, { npm: "npm" })).toEqual([{ name: "npm:tool", text: "the download or package was not found" }]);
    expect(await failedOf({ npmOutdated: NPM, rc: { "npm install -g tool@9.9.9": 7 } }, { npm: "npm" })).toEqual([{ name: "npm:tool", text: null }]);
  });
  test("a failed post-upgrade check says whether it went back", async () => {
    expect(await failedOf({ ...BREW, rc: { "/bin/check.test": 3 } }, { postUpgradeCheck: { "good-a": ["/bin/check.test"] } })).toEqual([{ name: "check:good-a", text: "its post-upgrade check failed (not rolled back)" }]);
  });
  test.each([
    ["health check failed after restart; rolled back to 1.0", "not healthy after restart (rolled back)"],
    ["x is unhealthy, not rolled back", "not healthy after restart (not rolled back)"],
    ["the health check failed", "not healthy after restart"],
    ["Error: It seems there is already an App at '/Applications/X.app'.", "a program is already at the target"],
    ["Error: Target /opt/bin/x already exists", "a program is already at the target"],
    ["Error: SHA256 mismatch", "the download did not match its checksum"],
    ["Error: Another active Homebrew update process is already in progress.", "another install held a lock"],
    ["sudo: a terminal is required to read the password", "it needs an administrator password"],
    ["npm error code ERESOLVE", "its dependencies conflict"],
    ["x FAILED (installed files differ from the reviewed candidate, rolled back)", "the installed files were not the reviewed ones (rolled back)"],
    ["the install timed out", "timed out"],
    ["something else entirely", null],
  ])("%s", (said, want) => {
    expect(failureText(said)).toBe(want);
  });
  test("the lines taken from a command are its error lines", () => {
    expect(errorLines({ out: "Permission denied while reading\nfine", err: "warning: 404 pages\nError: x" })).toBe("Error: x\nPermission denied while reading");
    expect(failureText(undefined)).toBeNull();
  });
});

describe("disk", () => {
  const io = (devs: Record<string, number>): DiskIo => ({
    stat: async (p) => {
      if (!(p in devs)) throw Object.assign(new Error("no"), { code: "ENOENT" });
      return { dev: devs[p]! };
    },
    statfs: async () => ({ blocks: 1000, bavail: 250, bsize: 4096 }),
  });
  test("the volume of the model folders, and null when it cannot be one answer", async () => {
    expect(await diskOf(["/a", "~/b", "/gone"], "/h", io({ "/a": 1, "/h/b": 1 }))).toEqual({ totalBytes: 4_096_000, freeBytes: 1_024_000 });
    expect(await diskOf(["/a", "/b"], "/h", io({ "/a": 1, "/b": 2 }))).toBeNull();
    expect(await diskOf(["/gone"], "/h", io({}))).toBeNull();
    expect(await diskOf([], "/h", io({}))).toBeNull();
    expect(await diskOf(["/a"], "/h", { ...io({ "/a": 1 }), statfs: () => new Promise(() => {}) }, 20)).toBeNull();
  });
  test("a run with a model folder gives it, one without is null", async () => {
    expect((await run(BREW, { cfg: { models: { dirs: [root], sources: {} } } })).doc.disk.totalBytes).toBeGreaterThan(0);
    expect((await run(BREW)).doc.disk).toBeNull();
  });
});

describe("nextRun", () => {
  const plist = (times: [number, number][], extra = "") => `<string>host</string><string>--apply</string>${extra}<key>StartCalendarInterval</key>${times.map(([h, m]) => `<dict><key>Hour</key><integer>${h}</integer><key>Minute</key><integer>${m}</integer></dict>`).join("")}`;
  const next = (text: string | undefined, o: { now?: Date; settled?: boolean; rc?: number; disabled?: string } = {}) => {
    const fs = { readFile: async (p: string) => (p.endsWith("/LaunchDaemons/org.example.job.plist") ? text : undefined) } as ApplyFs;
    const exec: Exec = async (argv) => (argv[1] === "print-disabled" ? { rc: 0, out: o.disabled ? `"${o.disabled}" => disabled` : "", err: "" } : { rc: o.rc ?? 0, out: "", err: "" });
    return nextRun({ label: "org.example.job", fs, exec, now: o.now ?? new Date(2026, 9, 22, 7, 0), settled: !!o.settled });
  };
  const at = (day: number, h: number, m = 0) => isoZone(new Date(2026, 9, day, h, m));
  test("the next of the job's daily times", async () => {
    expect(await next(plist([[19, 30], [3, 0]]))).toBe(at(22, 19, 30));
    expect(await next(plist([[3, 0]]))).toBe(at(23, 3));
    expect(await next(plist([[7, 0]]))).toBe(at(23, 7));
  });
  test("a settled day skips today only for a job that skips it", async () => {
    const two = [[3, 0], [19, 0]] as [number, number][];
    expect(await next(plist(two, "<string>--skip-if-ok-today</string>"), { settled: true })).toBe(at(23, 3));
    expect(await next(plist(two, "<string>--skip-if-ok-today</string>"))).toBe(at(22, 19));
    expect(await next(plist(two), { settled: true })).toBe(at(22, 19));
  });
  test("null with no plist, another kind of job or schedule, not loaded, or disabled", async () => {
    expect(await next(undefined)).toBeNull();
    expect(await next(plist([[3, 0]]).replace("--apply", "--readiness"))).toBeNull();
    expect(await next(plist([[3, 0]], "<key>Weekday</key>"))).toBeNull();
    expect(await next(plist([[3, 0]], "<key>StartInterval</key><integer>60</integer>"))).toBeNull();
    expect(await next(plist([[3, 0]]), { rc: 113 })).toBeNull();
    expect(await next(plist([[3, 0]]), { disabled: "org.example.job" })).toBeNull();
  });
  test("a run reads the plist of its schedule's label", async () => {
    const { doc } = await run({ ...BREW, files: { "/Library/LaunchDaemons/org.example.job.plist": plist([[3, 0]]) } }, { cfg: { schedule: { at: "03:00", label: "org.example.job" } } });
    expect(doc.nextRun).toMatch(/T03:00:00/);
  });
});

describe("nothing that looks like a credential reaches the file", () => {
  // Built from parts when the test runs, so no scanner takes a line of this file for a credential.
  const value = ["Zq7", "Lm2", "Xv9", "Rt4", "Bn8"].join("");
  const ESC = String.fromCharCode(27);
  const word = (...parts: string[]) => parts.join("");
  const cases: [string, string][] = [
    ["a registry token setting", `npm error //registry.example/:${word("_auth", "Token")}=${value}`],
    ["a camel-case name", `Error: ${word("access", "Token")}=${value}`],
    ["an upper-case name", `Error: ${word("NPM", "TOKEN")}=${value}`],
    ["a glued word", `Error: ${word("my", "password")}: ${value}`],
    ["a signed link", `Error: GET https://h.example/x?${word("si", "g")}=${value} failed`],
    ["a coloured value", `Error: ${ESC}[33m${word("gh", "p_")}${value}${value}${ESC}[0m refused`],
  ];
  test.each(cases)("%s is masked in a failure, findings, a reason and a claim", async (_n, line) => {
    const claims = [{ path: join(root, "claimed"), kind: "served" as const, by: line, why: line, until: line }];
    mkdirSync(join(root, "claimed", "m"), { recursive: true });
    writeFileSync(join(root, "claimed", "m", "x"), "x");
    const models = await modelsStatus({ dirs: [join(root, "claimed")], sources: {}, claims }, { home: root });
    const doc = buildStatus({ computer: "h", generatedAt: "g", now: "idle", run: { started: "s", ended: "e", rc: 1, stopped: false, settled: false, upgraded: [], failed: ["f"] }, held: [{ kind: "npm", name: "n", why: line, findings: line }], behind: [], failText: new Map([["f", line]]), models });
    expect(doc.models.entries[0]!.claims).toHaveLength(1);
    expect(JSON.stringify(doc)).not.toContain(value);
  });
});

test("nextRun follows what the next start will do when a late failure unsettles the day", async () => {
  const label = "org.example.job";
  const plist = `<string>host</string><string>--apply</string><string>--skip-if-ok-today</string><key>StartCalendarInterval</key><dict><key>Hour</key><integer>23</integer><key>Minute</key><integer>59</integer></dict>`;
  const once = async (late: boolean) => {
    const dir = mkdtempSync(join(root, `n${++n}-`));
    chmodSync(dir, 0o755);
    const h = fakeHost({ ...BREW, files: { [`/Library/LaunchDaemons/${label}.plist`]: plist } });
    let calls = 0;
    await applyHost(testConfig({ schedule: { at: "23:59", label } }), h.exec, h.fs, { dryRun: false, statusDir: dir, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB(0).typeB, cliRc: () => (++calls > 1 && late ? 1 : undefined) });
    const doc = JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
    return [doc.lastRun.settled, new Date(doc.nextRun).getDate()];
  };
  const today = new Date().getDate();
  const tomorrow = new Date(Date.now() + 86_400_000).getDate();
  expect(await once(false)).toEqual([true, tomorrow]);
  expect(await once(true)).toEqual([false, today]);
});

describe("terminal codes are gone before the masks", () => {
  const value = ["Zq7", "Lm2", "Xv9", "Rt4", "Bn8"].join("");
  const ch = String.fromCharCode;
  const ESC = ch(27);
  const gh = ["gh", "p_"].join("") + value + value;
  test.each([
    ["a charset escape before a token", `key ${ESC}(B${gh} end`],
    ["an escape inside a token's prefix", `key gh${ESC}(Bp_${value}${value} end`],
    ["an 8-bit CSI", `key ${ch(0x9b)}33m${gh}${ch(0x9b)}0m end`],
    ["a NUL inside a token's prefix", `key gh\${ch(0)}p_\${value}\${value} end`],
    ["another C1 control", `key x${ch(0x85)}${gh}`],
    ["a title sequence", `${ESC}]0;t${ch(7)}key ${gh}`],
    ["a two-byte escape", `key ${ESC}7${gh}`],
    ["a token glued to letters", `keyabc${gh}`],
    ["an npm token", `see x${["np", "m_"].join("")}${value}${value}`],
    ["a model hub token", `see x${["h", "f_"].join("")}${value}${value}`],
    ["a password with a slash in a URL", `GET https://someone:ab/${value}@h.example/x`],
  ])("%s", (_n, line) => {
    expect(plainLine(line)).not.toContain(value);
  });
});

describe("nextRun with the OS-update step", () => {
  const label = "org.example.job";
  const dict = (h: number, m: number) => `<dict><key>Hour</key><integer>${h}</integer><key>Minute</key><integer>${m}</integer></dict>`;
  const osUpdate = { ...testConfig().osUpdate, enabled: true };
  const once = async (flag: string, on: boolean) => {
    const dir = mkdtempSync(join(root, `o${++n}-`));
    chmodSync(dir, 0o755);
    const h = fakeHost({ ...BREW, files: { [`/Library/LaunchDaemons/${label}.plist`]: `<string>host</string><string>--apply</string>${flag}<key>StartCalendarInterval</key>${dict(23, 59)}` } });
    await applyHost(testConfig({ schedule: { at: "23:59", label }, ...(on ? { osUpdate } : {}) }), h.exec, h.fs, { dryRun: false, statusDir: dir, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB(0).typeB, platform: "linux" });
    return JSON.parse(readFileSync(join(dir, "status.json"), "utf8")).nextRun;
  };
  test("is null when whether today's start is skipped is still open, and named when it cannot matter", async () => {
    expect(await once("<string>--skip-if-ok-today</string>", true)).toBeNull();
    expect(new Date(await once("", true)).getDate()).toBe(new Date().getDate());
  });
});
