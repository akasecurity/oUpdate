// OUP-914: the status file (apply/status.ts) and `oupdate status --json`.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildStatus, heldItems, statusDirFor, statusMain, statusText, STATUS_MAX_BYTES, STATUS_USAGE, writeStatus, writeStatusFile, type StatusInput } from "../../src/apply/status.ts";
import { isoZone } from "../../src/apply/last-run.ts";
import { newBrewState } from "../../src/apply/run-ctx.ts";
import type { Behind } from "../../src/apply/freshness.ts";
import { applyMain } from "../../src/host/cli.ts";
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
    expect(doc.models).toEqual({ state: "not-configured", readAt: null, roots: [], claimSources: [], entries: [], left: 0 });
    expect(r.log.join("\n")).not.toContain("status file");
  });
  test("a held formula has its versions and the reason the run had, and is not under behind", async () => {
    const doc = read((await run(PINNED)).dir);
    expect(doc.held).toEqual([{ id: "formula:duckdb", kind: "formula", name: "duckdb", from: "1.5.5", to: "2.0.0", reason: { code: "pinned", text: "pinned: example-repo" } }]);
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

const behind = (kind: Behind["kind"], name: string, days: number, over: Partial<Behind> = {}): Behind => ({ kind, name, from: "1", to: "2", first: "2026-10-01", days, ...over });
const input = (over: Partial<StatusInput> = {}): StatusInput => ({ computer: "hosta", generatedAt: "g", run: { started: "s", ended: "e", rc: 0, stopped: false, settled: true, upgraded: [], failed: [] }, held: [], behind: [], ...over });

describe("buildStatus", () => {
  test("behind leaves out what is held, by kind and name, and marks what was not checked", () => {
    const doc = buildStatus(input({ held: [{ kind: "cask", name: "twin" }], behind: [behind("cask", "twin", 5), behind("formula", "twin", 4), behind("npm", "@scope/tool", 3, { unchecked: true, from: "?" })] }));
    expect(doc.behind).toEqual([
      { name: "twin", days: 4, checked: true, from: "1", to: "2" },
      { name: "@scope/tool", days: 3, checked: false, from: null, to: "2" },
    ]);
    expect(doc.held).toEqual([{ id: "cask:twin", kind: "cask", name: "twin", from: "1", to: "2", reason: null }]);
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
  b.rcHeldNames.push("acme/tools/checked");
  b.unreadable.push("unread");
  b.casksRunning.push("running");
  b.casksIdleWait.push("busy");
  b.casksBack.push("back");
  b.casksMarked.push("marked");
  b.casksUnfinished.push("unfinished");
  b.appHeld.push("App", "tool");
  const got = heldItems(b, { npm: ["@scope/pkg"], bun: ["bunpkg"], plugins: ["root:plug"], pi: ["root:pi"], releaseBinaries: ["tool"] });
  expect(got.map((h) => `${h.kind}:${h.name}`)).toEqual(["formula:pinned-a", "cask:major", "formula:bun", "formula:checked", "formula:unread", "cask:running", "cask:busy", "cask:back", "cask:marked", "cask:unfinished", "app:App", "bin:tool", "npm:@scope/pkg", "bun:bunpkg", "plugin:root:plug", "pi-package:root:pi"]);
  expect(got[0]!.why).toBe("pinned: repo");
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
