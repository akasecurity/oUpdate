// OUP-914: the status file (apply/status.ts) and `oupdate status --json`.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildStatus, heldItems, markStatus, statusDirFor, statusMain, statusText, STATUS_MAX_BYTES, STATUS_USAGE, writeStatus, writeStatusFile, type StatusInput } from "../../src/apply/status.ts";
import { isoZone } from "../../src/apply/last-run.ts";
import { newBrewState } from "../../src/apply/run-ctx.ts";
import type { Behind } from "../../src/apply/freshness.ts";
import { applyMain } from "../../src/host/cli.ts";
import { mergeLanes } from "../../src/apply/run-steps.ts";
import { runStopTasks } from "../../src/apply/exec.ts";
import { applyHost, fakeHost, fakeTypeB, testConfig, type HostScript } from "./host-fixture.ts";
import { scripted } from "./helpers.ts";
import pkg from "../../package.json";

const root = mkdtempSync(join(tmpdir(), "oupdate-status-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
/** A fresh folder of this run's own, mode 0755. */
function folder() {
  const dir = join(root, `d${++n}`);
  mkdirSync(dir);
  chmodSync(dir, 0o755);
  return dir;
}
const read = (dir: string) => JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));

const NOW = new Date(2026, 9, 22, 7, 0, 0);
const BREW: HostScript = { formulas: "good-a", verbose: "good-a (1.0) < 1.1", formulaTaps: { "good-a": "homebrew/core" } };
const PINNED: HostScript = { formulas: "duckdb", verbose: "duckdb (1.5.5) < 2.0.0", formulaTaps: { duckdb: "homebrew/core" }, pinFiles: [{ repo: "example-repo", path: "/repos.test/example-repo/pins.json", text: '{"brew":{"duckdb":"1.5.5"}}' }] };

async function run(script: HostScript, o: { dir?: string; dryRun?: boolean; cliRc?: () => number | undefined; isStopping?: () => boolean; reviewer?: string } = {}) {
  const dir = o.dir ?? folder();
  const h = fakeHost(script);
  const res = await applyHost(testConfig({ logFile: "/log.test/host-update.log" }), h.exec, h.fs, { dryRun: o.dryRun ?? false, statusDir: dir, reviewer: scripted([], o.reviewer ?? "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(0).typeB, now: NOW, ...(o.cliRc ? { cliRc: o.cliRc } : {}), ...(o.isStopping ? { isStopping: o.isStopping } : {}) });
  return { ...res, dir };
}

describe("a run writes the status file", () => {
  test("a clean run: its times, result and upgrades, and the fixed parts of version 1", async () => {
    const r = await run(BREW);
    const doc = read(r.dir);
    expect(doc).toMatchObject({ format: "oupdate.status", version: 1, computer: "hosta", now: "idle", held: [], behind: [], failed: [] });
    expect(doc.lastRun).toMatchObject({ started: isoZone(NOW), rc: 0, ok: true, settled: true, appVersion: pkg.version, upgraded: ["good-a"], failed: [] });
    expect(doc.lastRun.ended >= doc.lastRun.started).toBe(true);
    expect(doc.models).toEqual({ state: "not-configured", readAt: null, roots: [], claimSources: [], entries: [], left: 0, clonesDetected: false });
    expect(r.log.join("\n")).not.toContain("status file");
  });
  test("a held formula has its versions and the reason the run had, and is not under behind", async () => {
    const doc = read((await run(PINNED)).dir);
    expect(doc.held).toEqual([{ id: "formula:duckdb", kind: "formula", name: "duckdb", from: "1.5.5", to: "2.0.0", reason: { code: "pinned", text: "pinned: example-repo" }, findings: null, undo: "no", canAllow: false }]);
    expect(doc.behind).toEqual([]);
  });
  test("a failed run lists the token with no text, and is neither ok nor settled", async () => {
    const doc = read((await run({ ...BREW, rc: { "brew update": 1 } })).dir);
    expect(doc.failed).toEqual([{ name: "update", text: null }]);
    expect(doc.lastRun).toMatchObject({ rc: 1, ok: false, settled: false, failed: ["update"] });
  });
  test("a run with an unanswered registry read is ok and not settled", async () => {
    const npmOutdated = JSON.stringify({ tool: { current: "1.0.0", latest: "9.9.9" } });
    const doc = read((await run({ npmOutdated, rc: { "npm view tool@9.9.9 scripts --json": 1 } })).dir);
    expect(doc.lastRun).toMatchObject({ ok: true, settled: false });
  });
  test("a failure after the first write (the CLI's rc) rewrites the file", async () => {
    let calls = 0;
    const r = await run(BREW, { cliRc: () => (++calls === 1 ? undefined : 1) });
    expect(read(r.dir).lastRun).toMatchObject({ rc: 1, ok: false, settled: false });
  });
  test("a stopped run is not ok, and what it did not read is null", async () => {
    const doc = read((await run(BREW, { isStopping: () => true, cliRc: () => 0 })).dir);
    expect(doc.lastRun).toMatchObject({ rc: 0, ok: false, settled: false });
    expect(doc.behind).toBeNull();
  });
  test("a dry run writes nothing", async () => {
    const r = await run(BREW, { dryRun: true });
    expect(readdirSync(r.dir)).toEqual([]);
  });
  test("a missing folder is one note line, is not made, and the rc stands", async () => {
    const dir = join(root, "absent");
    let calls = 0;
    // The late rewrite runs too, and adds no second line.
    const r = await run(BREW, { dir, cliRc: () => (++calls === 1 ? undefined : 0) });
    expect(r.rc).toBe(0);
    expect(existsSync(dir)).toBe(false);
    expect(r.log.filter((l) => l.includes("status file"))).toEqual([`  note: status file not written: ${dir} is missing`]);
  });
  test("applyMain hands its statusDir to the run", async () => {
    const at = folder();
    const config = join(at, "config.json");
    writeFileSync(config, JSON.stringify({ apply: { stateDir: join(at, "state"), npm: null, bun: null } }));
    const dir = folder();
    await applyMain({ mode: "apply", config, dryRun: false, host: "hosta" }, { exec: fakeHost().exec, fs: fakeHost().fs, statusDir: dir, out: () => {}, signals: { on: () => {}, off: () => {} }, now: NOW });
    expect(read(dir).computer).toBe("hosta");
  });
});

describe("now", () => {
  test("running keeps the last run's content, and idle keeps it again", async () => {
    const { dir } = await run(BREW);
    const before = read(dir);
    expect(before.now).toBe("idle");
    markStatus(dir, "running", "other-name");
    expect(read(dir)).toEqual({ ...before, generatedAt: expect.any(String), now: "running" });
    markStatus(dir, "idle", "other-name");
    expect(read(dir)).toEqual({ ...before, generatedAt: expect.any(String) });
  });
  test("with no earlier file it writes a whole document with no last run", () => {
    const dir = folder();
    markStatus(dir, "running", "hosta");
    expect(read(dir)).toMatchObject({ format: "oupdate.status", version: 1, computer: "hosta", lastRun: null, held: [], behind: null, failed: [], now: "running", models: { state: "not-configured" } });
  });
  test("idle writes nothing unless the file says running, and no unsafe folder is written", () => {
    const dir = folder();
    markStatus(dir, "idle", "hosta");
    expect(readdirSync(dir)).toEqual([]);
    chmodSync(dir, 0o777);
    markStatus(dir, "running", "hosta");
    expect(readdirSync(dir)).toEqual([]);
  });
  /** What the file says each time the run asks brew to update. */
  async function during(dir: string, o: { throws?: boolean; dryRun?: boolean; stop?: boolean } = {}) {
    const h = fakeHost(BREW);
    const seen: (string | undefined)[] = [];
    let afterStop: string | undefined;
    const exec: typeof h.exec = async (argv, opts) => {
      if (argv.join(" ") === "brew update") {
        seen.push(existsSync(join(dir, "status.json")) ? read(dir).now : undefined);
        if (o.stop) {
          await runStopTasks();
          afterStop = read(dir).now;
        }
      }
      return h.exec(argv, opts);
    };
    const fs = o.throws ? { ...h.fs, writeFile: async () => Promise.reject(new Error("disk")), pinFiles: () => { throw new Error("boom"); } } : h.fs;
    const onLine = o.throws ? (l: string) => { if (l.startsWith("=== hosta summary")) throw new Error("boom"); } : undefined;
    let threw = false;
    await applyHost(testConfig(), exec, fs, { dryRun: o.dryRun ?? false, statusDir: dir, reviewer: scripted([], "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(0).typeB, now: NOW, ...(onLine ? { onLine } : {}) }).catch(() => (threw = true));
    return { seen, afterStop, threw };
  }
  test("a real run says running while it works and idle at its end", async () => {
    const dir = folder();
    expect((await during(dir)).seen).toEqual(["running"]);
    expect(read(dir).now).toBe("idle");
  });
  test("a run that throws ends idle", async () => {
    const dir = folder();
    const r = await during(dir, { throws: true });
    expect(r).toMatchObject({ seen: ["running"], threw: true });
    expect(read(dir).now).toBe("idle");
  });
  test("a stop writes idle at once, before the run has ended", async () => {
    const dir = folder();
    expect((await during(dir, { stop: true })).afterStop).toBe("idle");
  });
  test.each([
    ["a run still has steps to go after its own write: running", false, "running"],
    ["a run being stopped may exit right after its write: idle", true, "idle"],
  ])("%s", async (_n, stopping, want) => {
    const dir = folder();
    const seen: unknown[] = [];
    // cliRc is asked once more after the run's own write (run.ts osUpdateAfter).
    const cliRc = () => void seen.push(existsSync(join(dir, "status.json")) && read(dir).lastRun !== null ? read(dir).now : undefined);
    await run(BREW, { dir, isStopping: () => stopping, cliRc });
    expect(seen.at(-1)).toBe(want);
  });
  test("a dry run does not say running", async () => {
    const dir = folder();
    expect((await during(dir, { dryRun: true })).seen).toEqual([undefined]);
  });
  test("an error nothing caught leaves idle before the process exits", async () => {
    const at = folder();
    const config = join(at, "config.json");
    writeFileSync(config, JSON.stringify({ apply: { stateDir: join(at, "state"), npm: null, bun: null } }));
    const dir = folder();
    const handlers = new Map<string, (e: unknown) => void>();
    const atExit: string[] = [];
    const h = fakeHost();
    const exec: typeof h.exec = async (argv, opts) => {
      if (argv.join(" ") === "brew update") handlers.get("uncaughtException")!(new Error("stray"));
      return h.exec(argv, opts);
    };
    // The process's two kinds of listener take different arguments.
    const proc = { on: (event: string, f: (x: any) => void) => void handlers.set(event, f), exit: () => atExit.push(read(dir).now) };
    await applyMain({ mode: "apply", config, dryRun: false, host: "hosta" }, { exec, fs: h.fs, statusDir: dir, proc, err: () => {}, out: () => {}, signals: { on: () => {}, off: () => {} }, now: NOW });
    expect(atExit).toEqual(["idle"]);
  });
});

describe("the reason of each kind of hold reaches the file", () => {
  async function held(script: HostScript, over: Parameters<typeof testConfig>[0] = {}, reply = "APPROVE\nno attack indicators found", more: Partial<Parameters<typeof applyHost>[3]> = {}) {
    const dir = folder();
    const h = fakeHost(script);
    await applyHost(testConfig(over), h.exec, h.fs, { dryRun: false, statusDir: dir, reviewer: scripted([], reply).r, typeB: fakeTypeB(0).typeB, now: NOW, ...more });
    return read(dir).held;
  }
  test("Type A: a sensitive formula's major increase", async () => {
    const got = await held({ formulas: "openssl@3", verbose: "openssl@3 (3.6.3) < 4.0.0", formulaTaps: { "openssl@3": "homebrew/core" } });
    expect(got).toMatchObject([{ id: "formula:openssl@3", reason: { code: "type-a", text: "Sensitive major increase or unverifiable version baseline." } }]);
  });
  test("a cask definition weaker than the approved one", async () => {
    const files = { "/state.test/cask-approved.json": JSON.stringify({ app: { sha256: "hex", url: "https" } }) };
    const got = await held({ lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nlaunchd 1 root txt REG 1,4 1 2 /sbin/launchd\n"], casks: "app", caskTaps: { app: "homebrew/cask" }, verbose: "app (1.0) != 1.1", caskDefs: { app: { sha256: "no_check", url: "https://example.test/app.dmg" } }, files });
    expect(got).toMatchObject([{ id: "cask:app", reason: { code: "cask-definition", text: "sha256 hex -> no_check" } }]);
  });
  test("an app bundle the updater holds", async () => {
    const app = { name: "exampleapp", app: "/Applications/Example.app", repo: "owner/exampleapp", asset: "x" };
    const plist = (k: string) => `/usr/bin/plutil -extract ${k} raw -o - /Applications/Example.app/Contents/Info.plist`;
    const answers = { [plist("CFBundleShortVersionString")]: { rc: 0, out: "0.7.0\n" }, [plist("CFBundleIdentifier")]: { rc: 0, out: "com.example.app\n" }, "codesign -dv /Applications/Example.app": { rc: 0, out: "TeamIdentifier=ABCDE12345\n" } };
    const appNet = { releases: async () => [{ tag_name: "v0.7.1", prerelease: false, draft: false, assets: [] }], download: async () => {}, sha256: async () => "", exists: async () => false, mkdir: async () => {}, remove: async () => {} };
    const got = await held({ ...BREW, answers }, { appBundles: [app] }, undefined, { appNet });
    expect(got).toMatchObject([{ id: "app:exampleapp", reason: { code: "app" } }]);
    expect(got[0].reason.text).toStartWith("exampleapp held: 0 release assets match x");
  });
  test("a release binary inside its cooldown", async () => {
    const dir = "/home.test/.example-engine/bin";
    const rb = { name: "example-engine", source: { kind: "github" as const, repo: "example-org/example-engine", asset: "^example-engine$" }, install: { shape: "versioned-dir" as const, dir, binary: "example-engine" }, sha256: { source: "asset-digest" as const }, cooldownDays: 2, maxBytes: 1024 };
    const nothing = async () => {};
    const binEnv = { releases: async () => [{ tag_name: "v1.1.0", prerelease: false, draft: false, published_at: NOW.toISOString(), assets: [] }], download: nothing, sha256: async () => "", size: async () => 0, exists: async (p: string) => p === `${dir}/1.0.0/example-engine`, listDir: async () => ["1.0.0"], mkdir: nothing, claim: async () => true, rename: nothing, remove: nothing, writeText: nothing, chmod: nothing, mtimeMs: async () => 0, rmdir: nothing, unlink: nothing, isRealDir: async () => true };
    const got = await held(BREW, { releaseBinaries: [rb] }, undefined, { binEnv });
    expect(got).toMatchObject([{ id: "bin:example-engine", reason: { code: "app" } }]);
    expect(got[0].reason.text).toStartWith("example-engine 1.1.0 held: ");
  });
  test("the two Pi lanes keep both their reasons when joined", () => {
    const lane = (name: string) => ({ rows: [], failed: [], held: [name], why: new Map([[name, `why ${name}`]]), updated: [], seen: [], complete: true });
    expect(mergeLanes(lane("a"), lane("b")).why).toEqual(new Map([["a", "why a"], ["b", "why b"]]));
  });
  test("an npm review FLAG", async () => {
    const npmOutdated = JSON.stringify({ tool: { current: "1.0.0", latest: "9.9.9" } });
    const got = await held({ npmOutdated }, { npm: "npm" }, "FLAG odd name");
    expect(got).toMatchObject([{ id: "npm:tool", reason: { code: "review", text: "FLAG odd name" } }]);
  });
});

const behind = (kind: Behind["kind"], name: string, days: number, over: Partial<Behind> = {}): Behind => ({ kind, name, from: "1", to: "2", first: "2026-10-01", days, ...over });
const input = (over: Partial<StatusInput> = {}): StatusInput => ({ computer: "hosta", generatedAt: "g", now: "idle", run: { started: "s", ended: "e", rc: 0, stopped: false, settled: true, upgraded: [], failed: [] }, held: [], behind: [], ...over });

describe("buildStatus", () => {
  test("behind leaves out what is held, by kind and name, and marks what was not checked", () => {
    const doc = buildStatus(input({ held: [{ kind: "cask", name: "twin" }], behind: [behind("cask", "twin", 5), behind("formula", "twin", 4), behind("npm", "@scope/tool", 3, { unchecked: true, from: "?" })] }));
    expect(doc.behind).toEqual([
      { name: "twin", days: 4, checked: true, from: "1", to: "2" },
      { name: "@scope/tool", days: 3, checked: false, from: null, to: "2" },
    ]);
    expect(doc.held).toEqual([{ id: "cask:twin", kind: "cask", name: "twin", from: "1", to: "2", reason: null, findings: null, undo: null, canAllow: false }]);
  });
  test("a held item with no reading has null versions; a reason other than a pin has the code held, as plain text of bounded length", () => {
    const doc = buildStatus(input({ held: [{ kind: "formula", name: "x", why: `runs\nunder it ${"y".repeat(400)}` }] }));
    expect(doc.held[0]).toMatchObject({ from: null, to: null, reason: { code: "held" } });
    expect(doc.held[0]!.reason!.text.startsWith("runs under it yy")).toBe(true);
    expect(doc.held[0]!.reason!.text.length).toBeLessThanOrEqual(300);
  });
});

test("heldItems: one row per kind and name from every list of the run, the reason kept", () => {
  const b = newBrewState(false);
  b.plan.holds.set("formula:acme/tools/pinned-a", "pinned: repo");
  b.plan.typeAHeld.add("cask:major");
  b.plan.typeAHeld.add("formula:pinned-a");
  b.selfBun.push("bun");
  b.reasons.set("cask:major", { code: "type-a", text: "major bump" });
  b.reasons.set("formula:pinned-a", { code: "type-a", text: "not this one" });
  b.rcHeldNames.push("acme/tools/checked");
  b.unreadable.push("unread");
  b.casksRunning.push("running");
  b.casksIdleWait.push("busy");
  b.casksBack.push("back");
  b.casksMarked.push("marked");
  b.casksUnfinished.push("unfinished");
  b.appHeld.push("App", "tool");
  const got = heldItems(b, { npm: { held: ["@scope/pkg"], why: new Map([["@scope/pkg", "flagged"]]) }, bun: { held: ["bunpkg"] }, plugins: { held: ["root:plug"] }, pi: { held: ["root:pi"] }, releaseBinaries: ["tool"] });
  expect(got.map((h) => `${h.kind}:${h.name}`)).toEqual(["formula:pinned-a", "cask:major", "formula:bun", "formula:checked", "formula:unread", "cask:running", "cask:busy", "cask:back", "cask:marked", "cask:unfinished", "app:App", "bin:tool", "npm:@scope/pkg", "bun:bunpkg", "plugin:root:plug", "pi-package:root:pi"]);
  expect(got[0]).toEqual({ kind: "formula", name: "pinned-a", why: "pinned: repo" });
  expect(got[1]).toEqual({ kind: "cask", name: "major", why: "major bump", code: "type-a" });
  expect(got.find((h) => h.name === "@scope/pkg")).toEqual({ kind: "npm", name: "@scope/pkg", why: "flagged", code: "review" });
  expect(got.find((h) => h.name === "bunpkg")).toEqual({ kind: "bun", name: "bunpkg" });
});

describe("statusText", () => {
  test("a file over the bound has its lists cut until it fits, and counts what was left out", () => {
    const many = Array.from({ length: 3000 }, (_, i) => behind("formula", `package-${i}-${"n".repeat(100)}`, 3000 - i));
    const text = statusText(buildStatus(input({ behind: many })));
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(STATUS_MAX_BYTES);
    const doc = JSON.parse(text);
    expect(doc.behind.length).toBeGreaterThan(0);
    expect(doc.behind[0].days).toBe(3000);
    expect(doc.left).toEqual({ held: 0, behind: 3000 - doc.behind.length, failed: 0, upgraded: 0 });
  });
  test("a file within the bound is cut nowhere", () => {
    const doc = JSON.parse(statusText(buildStatus(input({ behind: [behind("formula", "a", 1)], held: [{ kind: "npm", name: "h" }] }))));
    expect([doc.behind.length, doc.held.length]).toEqual([1, 1]);
    expect(doc.left).toEqual({ held: 0, behind: 0, failed: 0, upgraded: 0 });
  });
});

describe("writeStatusFile", () => {
  test("writes mode 0644 whatever the umask, replaces the old file and leaves no other", () => {
    const dir = folder();
    writeFileSync(join(dir, "status.json"), "old");
    const was = process.umask(0o077);
    try {
      expect(writeStatusFile(dir, "new")).toBeUndefined();
    } finally {
      process.umask(was);
    }
    expect(readFileSync(join(dir, "status.json"), "utf8")).toBe("new");
    expect(lstatSync(join(dir, "status.json")).mode & 0o777).toBe(0o644);
    expect(readdirSync(dir)).toEqual(["status.json"]);
  });
  test("a link planted at the temporary name is not written through", () => {
    const dir = folder();
    const victim = join(folder(), "victim");
    writeFileSync(victim, "keep");
    symlinkSync(victim, join(dir, `.status.json.new.${process.pid}`));
    expect(writeStatusFile(dir, "new")).toContain("EEXIST");
    expect(readFileSync(victim, "utf8")).toBe("keep");
    expect(existsSync(join(dir, "status.json"))).toBe(false);
  });
  test("a folder that is a link, a file, another user's, or writable by group or others gets nothing", () => {
    const real = folder();
    const link = join(root, "link");
    symlinkSync(real, link);
    expect(writeStatusFile(link, "x")).toBe(`${link} is a symlink`);
    const file = join(folder(), "f");
    writeFileSync(file, "");
    expect(writeStatusFile(file, "x")).toBe(`${file} is not a folder`);
    expect(writeStatusFile(real, "x", process.getuid!() + 1)).toBe(`${real} is not owned by the running user`);
    for (const mode of [0o775, 0o757]) {
      chmodSync(real, mode);
      expect(writeStatusFile(real, "x")).toBe(`${real} is writable by group or others`);
    }
    expect(readdirSync(real)).toEqual([]);
  });
  test("a rename that fails removes the temporary file", () => {
    const dir = folder();
    mkdirSync(join(dir, "status.json"));
    expect(writeStatusFile(dir, "x")).toBeString();
    expect(readdirSync(dir)).toEqual(["status.json"]);
  });
  test("an input that throws is a note line, not a throw", () => {
    const log: string[] = [];
    writeStatus(folder(), () => {
      throw new Error("no input");
    }, log);
    expect(log).toEqual(["  note: status file not written: no input"]);
  });
});

describe("oupdate status --json", () => {
  async function status(argv: string[], dir: string | undefined) {
    const out: string[] = [];
    const err: string[] = [];
    const rc = await statusMain(argv, { dir, out: (t) => out.push(t), err: (t) => err.push(t) });
    return { rc, out, err };
  }
  test("prints the file the run wrote", async () => {
    const { dir } = await run(BREW);
    const r = await status(["--json"], dir);
    expect(r.rc).toBe(0);
    expect(r.out).toEqual([readFileSync(join(dir, "status.json"), "utf8").trimEnd()]);
  });
  test("no file, a link, another format or an oversized file is rc 1 with nothing on stdout", async () => {
    const good = '{"format":"oupdate.status"}';
    const missing = folder();
    const linked = folder();
    const target = join(folder(), "t");
    writeFileSync(target, good);
    symlinkSync(target, join(linked, "status.json"));
    const other = folder();
    writeFileSync(join(other, "status.json"), '{"format":"else"}');
    const big = folder();
    writeFileSync(join(big, "status.json"), good + " ".repeat(STATUS_MAX_BYTES) + "x");
    for (const dir of [missing, linked, other, big]) {
      const r = await status(["--json"], dir);
      expect(r).toEqual({ rc: 1, out: [], err: [`oupdate status: no readable status file at ${join(dir, "status.json")}`] });
    }
  });
  test("a system with no folder says so", async () => {
    const r = await status(["--json"], statusDirFor("linux"));
    expect(r).toEqual({ rc: 1, out: [], err: ["oupdate status: there is no status file on this system yet (macOS only)"] });
    expect(statusDirFor("darwin")).toEndWith("/Application Support/oupdate");
  });
  test("the command takes --json only, from the CLI too", async () => {
    for (const argv of [[], ["--text"], ["--json", "x"]]) expect(await status(argv, folder())).toEqual({ rc: 2, out: [], err: [STATUS_USAGE] });
    const p = Bun.spawn(["bun", join(import.meta.dir, "..", "..", "src", "cli.ts"), "status"], { stdout: "pipe", stderr: "pipe" });
    expect(await new Response(p.stderr).text()).toBe(`${STATUS_USAGE}\n`);
    expect(await p.exited).toBe(2);
  });
});
