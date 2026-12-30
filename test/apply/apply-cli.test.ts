// `oupdate host --apply | --dry-run | --gatekeeper-approve | --gatekeeper-revert` (slice 7), and the
// Exec timeout the run relies on.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeRc, groupAlive, isStopping, KILL_GRACE_MS, KILL_WAIT_MS, killLive, liveGroups, onStop, killTree, realExec, resetStopping, runStopTasks, snapshotTree, stillRunningAfterTimeout, type Exec } from "../../src/apply/exec.ts";
import { realReleaseLock, realTakeLock } from "../../src/apply/owner-waiter.ts";
import { applyMain, logPath, ownerWaiterArgv, ownerWaiterMain, parseHostCommand } from "../../src/host/cli.ts";
import { parsePrevSummary } from "../../src/host/prev-log.ts";
import { fakeHost } from "./host-fixture.ts";
import { killDone } from "./helpers.ts";

const root = mkdtempSync(join(tmpdir(), "oupdate-apply-cli-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
function config(apply: Record<string, unknown>) {
  const dir = join(root, `c${++n}`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ apply: { stateDir: join(dir, "state"), npm: null, ...apply } }));
  return { dir, path };
}

describe("parseHostCommand", () => {
  test("--report-only stays the shadow report", () => {
    expect(parseHostCommand(["--report-only", "--state", "s", "--host", "h", "--prev-log", "l"])).toEqual({ mode: "report", args: { host: "h", state: "s", prevLog: "l" } });
  });
  test("--apply, with --dry-run, --config and --host", () => {
    expect(parseHostCommand(["--apply", "--dry-run", "--config", "/c.json", "--host", "hosta"])).toEqual({ mode: "apply", config: "/c.json", dryRun: true, host: "hosta" });
    const d = parseHostCommand(["--apply"]);
    expect(d).toMatchObject({ mode: "apply", dryRun: false });
    expect((d as { config: string }).config.endsWith(join(".config", "oupdate", "config.json"))).toBe(true);
  });
  test("the CLI exposes --gatekeeper-approve and --gatekeeper-revert", () => {
    expect(parseHostCommand(["--gatekeeper-approve", "tool", "--config", "/c.json"])).toEqual({ mode: "gatekeeper", action: "approve", cask: "tool", config: "/c.json" });
    expect(parseHostCommand(["--gatekeeper-revert", "tool", "--config", "/c.json"])).toEqual({ mode: "gatekeeper", action: "revert", cask: "tool", config: "/c.json" });
  });
  test("--stale-owners-waiter runs the owner restart waiter for a config", () => {
    expect(parseHostCommand(["--stale-owners-waiter", "--config", "/c.json"])).toEqual({ mode: "owner-waiter", config: "/c.json" });
    expect(() => parseHostCommand(["--stale-owners-waiter", "--dry-run"])).toThrow(/--dry-run goes with --apply/);
    expect(() => parseHostCommand(["--stale-owners-waiter", "--apply"])).toThrow(/one of/);
  });
  test("the waiter command: the stable bun link, never a Cellar keg path, and an absolute config", () => {
    expect(ownerWaiterArgv("/conf/c.json", "/opt/homebrew/Cellar/bun/1.4.4_1/bin/bun", "/app/src/cli.ts")).toEqual(["/opt/homebrew/bin/bun", "/app/src/cli.ts", "host", "--stale-owners-waiter", "--config", "/conf/c.json"]);
    expect(ownerWaiterArgv("rel/c.json", "/usr/local/bin/bun", "/app/src/cli.ts")).toEqual(["/usr/local/bin/bun", "/app/src/cli.ts", "host", "--stale-owners-waiter", "--config", join(process.cwd(), "rel/c.json")]);
  });
  test("the waiter command names a Homebrew keg's cli.ts by its stable opt path, whatever the prefix, and leaves any other path alone (OUP-634)", () => {
    // Fails on: Bun.main reaching the waiter as the versioned keg (host/cli.ts): a waiter started before a hand upgrade ran from a keg that cleanup then removed.
    const bun = "/opt/homebrew/Cellar/bun/1.4.5/bin/bun";
    const there = () => true;
    expect(ownerWaiterArgv("/c.json", bun, "/opt/homebrew/Cellar/oupdate/0.2.30/libexec/src/cli.ts", there)).toEqual(["/opt/homebrew/bin/bun", "/opt/homebrew/opt/oupdate/libexec/src/cli.ts", "host", "--stale-owners-waiter", "--config", "/c.json"]);
    expect(ownerWaiterArgv("/c.json", "/usr/local/Cellar/bun/1.4.5/bin/bun", "/usr/local/Cellar/oupdate/0.2.30/libexec/src/cli.ts", there)).toEqual(["/usr/local/bin/bun", "/usr/local/opt/oupdate/libexec/src/cli.ts", "host", "--stale-owners-waiter", "--config", "/c.json"]);
    // The stable path is used only when it is there: without the opt link the waiter keeps the path it runs from (it would otherwise die at start, unseen).
    expect(ownerWaiterArgv("/c.json", bun, "/opt/homebrew/Cellar/oupdate/0.2.30/libexec/src/cli.ts", () => false)[1]).toBe("/opt/homebrew/Cellar/oupdate/0.2.30/libexec/src/cli.ts");
    expect(ownerWaiterArgv("/c.json", bun, "/srv/people/x/.oupdate/app/src/cli.ts")[1]).toBe("/srv/people/x/.oupdate/app/src/cli.ts");
    expect(ownerWaiterArgv("/c.json", bun, "/opt/homebrew/Cellar/src/cli.ts")[1]).toBe("/opt/homebrew/Cellar/src/cli.ts");
  });
  test("mistakes are errors", () => {
    expect(() => parseHostCommand(["--apply", "--report-only"])).toThrow(/one of/);
    expect(() => parseHostCommand(["--dry-run", "--report-only", "--state", "s"])).toThrow(/--dry-run goes with --apply/);
    expect(() => parseHostCommand(["--gatekeeper-approve"])).toThrow(/needs a value/);
    expect(() => parseHostCommand(["--gatekeeper-revert", "tool", "--dry-run"])).toThrow(/--dry-run goes with --apply/);
    expect(() => parseHostCommand(["--apply", "--bogus"])).toThrow(/unknown flag --bogus/);
  });
});

describe("ownerWaiterMain", () => {
  test("the waiter never keeps a queued job no staleOwners entry matches: not tried, nothing restarted", async () => {
    const c = config({ staleOwners: [{ match: "org.other.*" }] });
    const q = join(c.dir, "state", "owner-restarts", "queue");
    mkdirSync(q, { recursive: true });
    writeFileSync(join(q, "gui%2F501%2Forg.example.svc.json"), JSON.stringify({ label: "org.example.svc", target: "gui/501/org.example.svc", pid: "20", keg: join(c.dir, "Cellar", "bun", "1.0_old"), restart: ["/opt/restart.test/recorded"] }));
    const calls: string[] = [];
    const exec: Exec = async (argv) => (calls.push(argv.join(" ")), { rc: 1, out: "", err: "" });
    const lines: string[] = [];
    await ownerWaiterMain({ mode: "owner-waiter", config: c.path }, { exec, out: (l) => lines.push(l) });
    const outs = join(c.dir, "state", "owner-restarts", "outcomes");
    expect(readdirSync(outs).map((n) => readFileSync(join(outs, n), "utf8"))).toEqual(["not tried: org.example.svc (no longer in staleOwners)\n"]);
    expect(calls.some((x) => x.includes("recorded") || x.includes("kickstart"))).toBe(false);
  });
  test("passes the config's busy gate: a queued tailscale daemon restart on a busy host is held busy, not restarted", async () => {
    // Fails on cli.ts ownerWaiterMain (the busyGate spread dropped): the waiter process restarted tailscaled on a busy host.
    const c = config({ tailscaleBusyCheck: ["/opt/busy.test/check"], staleOwners: [{ match: "sh.brew.tailscale", probe: ["/opt/probe.test/idle"] }] });
    const q = join(c.dir, "state", "owner-restarts", "queue");
    mkdirSync(q, { recursive: true });
    writeFileSync(join(q, "system%2Fsh.brew.tailscale.json"), JSON.stringify({ label: "sh.brew.tailscale", target: "system/sh.brew.tailscale", pid: "20", keg: join(c.dir, "Cellar", "tailscale", "1.0") }));
    const calls: string[] = [];
    const exec: Exec = async (argv) => {
      calls.push(argv.join(" "));
      if (argv[0] === "launchctl" && argv[1] === "print") return { rc: 0, out: "\tstate = running\n\tpid = 20\n", err: "" };
      if (argv[0] === "/opt/probe.test/idle") return { rc: 0, out: "", err: "" };
      return { rc: 1, out: "", err: "" };
    };
    await ownerWaiterMain({ mode: "owner-waiter", config: c.path }, { exec, out: () => {} });
    const outs = join(c.dir, "state", "owner-restarts", "outcomes");
    expect(readdirSync(outs).map((n) => readFileSync(join(outs, n), "utf8"))).toEqual(["held: busy sh.brew.tailscale (host busy: the busy check exited 1)\n"]);
    expect(calls).toContain("/opt/busy.test/check");
    expect(calls.some((x) => x.includes("kickstart"))).toBe(false);
  });
  test("a root-copy host: a tailscale restart queued before the setting is dropped with an outcome line, never run; another job's entry is still worked (OUP-711)", async () => {
    // Fails on: cli.ts ownerWaiterMain (`leaveAlone` not passed) or owner-waiter.ts workQueue (the `leaveAlone` check dropped): the old daemon was kickstarted by a waiter that was queued before the setting.
    const c = config({ tailscaleRootCopy: { label: "com.example.tailscaled", program: "/usr/local/libexec/tailscaled-main" }, staleOwners: [{ match: "sh.brew.tailscale", probe: ["/opt/probe.test/idle"] }, { match: "org.example.*", probe: ["/opt/probe.test/idle"] }] });
    const q = join(c.dir, "state", "owner-restarts", "queue");
    mkdirSync(q, { recursive: true });
    const keg = join(c.dir, "Cellar", "tailscale", "1.0");
    writeFileSync(join(q, "system%2Fsh.brew.tailscale.json"), JSON.stringify({ label: "sh.brew.tailscale", target: "system/sh.brew.tailscale", pid: "20", keg }));
    writeFileSync(join(q, "gui%2F501%2Forg.example.svc.json"), JSON.stringify({ label: "org.example.svc", target: "gui/501/org.example.svc", pid: "21", keg: join(c.dir, "Cellar", "bun", "1.0_old") }));
    const calls: string[] = [];
    const exec: Exec = async (argv) => (calls.push(argv.join(" ")), { rc: 1, out: "", err: "" });
    await ownerWaiterMain({ mode: "owner-waiter", config: c.path }, { exec, out: () => {} });
    const outs = join(c.dir, "state", "owner-restarts", "outcomes");
    const lines = readdirSync(outs).map((x) => readFileSync(join(outs, x), "utf8"));
    expect(lines.some((l) => /^not tried: sh\.brew\.tailscale: .*root copy.*dropped, never run\n$/.test(l))).toBe(true);
    expect(calls.filter((x) => x.includes("sh.brew.tailscale"))).toEqual([]);
    expect(readdirSync(q)).toEqual([]);
    // The other job was looked at (its owner is asked about), so the rule drops tailscale only.
    expect(calls.some((x) => x.includes("org.example.svc"))).toBe(true);
  });
  test("a root-copy host: an in-progress record left by a waiter killed before it acted (phase waiting) goes back to the queue and is dropped, never run (OUP-711)", async () => {
    // Fails on: the in-progress record worked directly instead of through the queue read (owner-waiter.ts): the old daemon was restarted by a resumed record.
    const c = config({ tailscaleRootCopy: { label: "com.example.tailscaled", program: "/usr/local/libexec/tailscaled-main" }, staleOwners: [{ match: "sh.brew.tailscale", probe: ["/opt/probe.test/idle"] }] });
    const dir = join(c.dir, "state", "owner-restarts");
    mkdirSync(join(dir, "queue"), { recursive: true });
    const item = { label: "sh.brew.tailscale", target: "system/sh.brew.tailscale", pid: "20", keg: join(c.dir, "Cellar", "tailscale", "1.0") };
    writeFileSync(join(dir, "inprogress.json"), JSON.stringify({ phase: "waiting", item }));
    const calls: string[] = [];
    const exec: Exec = async (argv) => (calls.push(argv.join(" ")), { rc: 1, out: "", err: "" });
    await ownerWaiterMain({ mode: "owner-waiter", config: c.path }, { exec, out: () => {} });
    const outs = join(dir, "outcomes");
    expect(readdirSync(outs).map((x) => readFileSync(join(outs, x), "utf8")).some((l) => /^not tried: sh\.brew\.tailscale: .*dropped, never run\n$/.test(l))).toBe(true);
    expect(calls.filter((x) => x.includes("sh.brew.tailscale") || x.includes("kickstart"))).toEqual([]);
    expect(readdirSync(join(dir, "queue"))).toEqual([]);
  });
  test("passes the config's restartHelper: a queued job of a package it lists is restarted by the helper, never by sudo launchctl kickstart (OUP-685)", async () => {
    // Fails on cli.ts ownerWaiterMain (restartHelper not passed to the waiter): `sudo -n launchctl kickstart` ran on a host whose sudoers allows only the helper.
    const helperPath = join(root, `helper${++n}`);
    writeFileSync(helperPath, "#!/bin/sh\n");
    const c = config({ restartHelper: { path: helperPath, packages: ["tailscale"] }, staleOwners: [{ match: "sh.brew.tailscale", probe: ["/opt/probe.test/idle"] }] });
    const keg = join(c.dir, "Cellar", "tailscale", "1.0");
    mkdirSync(join(c.dir, "Cellar", "tailscale", "1.1"), { recursive: true });
    const q = join(c.dir, "state", "owner-restarts", "queue");
    mkdirSync(q, { recursive: true });
    writeFileSync(join(q, "system%2Fsh.brew.tailscale.json"), JSON.stringify({ label: "sh.brew.tailscale", target: "system/sh.brew.tailscale", pid: "20", keg }));
    const calls: string[] = [];
    let restarted = false;
    const exec: Exec = async (argv) => {
      calls.push(argv.join(" "));
      if (argv[0] === "/usr/bin/sudo" && argv[2] === helperPath) {
        restarted = true;
        return { rc: 0, out: "", err: "" };
      }
      if (argv[0] === "launchctl") return { rc: 0, out: `system/sh.brew.tailscale = {\n\tstate = running\n\tpid = ${restarted ? 27 : 20}\n}\n`, err: "" };
      if (argv[0] === "/opt/probe.test/idle") return { rc: 0, out: "", err: "" };
      if (argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
      if (argv[0] === "sudo") return { rc: 1, out: "", err: "sudo: a password is required" };
      return { rc: 0, out: `COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\ntailscaled ${restarted ? 27 : 20} u txt REG 1,4 1 2 ${join(c.dir, "Cellar", "tailscale", "1.1")}/bin/tailscaled\n`, err: "" };
    };
    await ownerWaiterMain({ mode: "owner-waiter", config: c.path }, { exec, out: () => {} });
    expect(calls).toContain(`/usr/bin/sudo -n ${helperPath} tailscale`);
    expect(calls.some((x) => x.includes("kickstart"))).toBe(false);
  });
  test("passes the config's staleOwners: a queued job's restart is the config's, never the queue file's", async () => {
    // A probe that answers idle at once (exit 0): no 60 s idle wait in a test.
    const c = config({ staleOwners: [{ match: "org.example.*", probe: ["/opt/probe.test/idle"], restart: ["/opt/restart.test/from-config"] }] });
    const cellar = join(c.dir, "Cellar");
    mkdirSync(join(cellar, "bun", "1.1"), { recursive: true });
    const q = join(c.dir, "state", "owner-restarts", "queue");
    mkdirSync(q, { recursive: true });
    writeFileSync(join(q, "gui%2F501%2Forg.example.svc.json"), JSON.stringify({ label: "org.example.svc", target: "gui/501/org.example.svc", pid: "20", keg: join(cellar, "bun", "1.0_old"), restart: ["/opt/restart.test/from-queue"] }));
    const calls: string[] = [];
    let restarted = false;
    const exec: Exec = async (argv) => {
      calls.push(argv.join(" "));
      if (argv[0]!.startsWith("/opt/restart.test/")) {
        restarted = true;
        return { rc: 0, out: "", err: "" };
      }
      if (argv[0] === "launchctl") return { rc: 0, out: `gui/501/org.example.svc = {\n\tstate = running\n\tpid = ${restarted ? 27 : 20}\n}\n`, err: "" };
      if (argv.includes("-iTCP")) return { rc: 1, out: "", err: "" };
      return { rc: 0, out: `bun ${restarted ? 27 : 20} u txt REG 1,4 1 2 ${cellar}/bun/1.1/bin/bun\n`, err: "" };
    };
    await ownerWaiterMain({ mode: "owner-waiter", config: c.path }, { exec, out: () => {} });
    expect(calls).toContain("/opt/restart.test/from-config");
    expect(calls.some((x) => x.includes("from-queue"))).toBe(false);
  });
  test("works the config's queue on real files with the given exec, writes the outcome, releases the lock", async () => {
    const c = config({ staleOwners: [{ match: "org.example.*" }] });
    const cellar = join(c.dir, "Cellar");
    mkdirSync(join(cellar, "bun", "1.1"), { recursive: true });
    const q = join(c.dir, "state", "owner-restarts", "queue");
    mkdirSync(q, { recursive: true });
    writeFileSync(join(q, "gui%2F501%2Forg.example.svc.json"), JSON.stringify({ label: "org.example.svc", target: "gui/501/org.example.svc", pid: "20", keg: join(cellar, "bun", "1.0_old") }));
    const calls: string[] = [];
    const exec: Exec = async (argv) => {
      calls.push(argv.join(" "));
      if (argv[0] === "launchctl") return { rc: 0, out: "gui/501/org.example.svc = {\n\tstate = running\n\tpid = 26\n}\n", err: "" };
      return { rc: 0, out: `bun 26 u txt REG 1,4 1 2 ${cellar}/bun/1.1/bin/bun\n`, err: "" };
    };
    const lines: string[] = [];
    expect(await ownerWaiterMain({ mode: "owner-waiter", config: c.path }, { exec, out: (l) => lines.push(l) })).toBe(0);
    const outs = join(c.dir, "state", "owner-restarts", "outcomes");
    expect(readdirSync(outs).map((n) => readFileSync(join(outs, n), "utf8"))).toEqual(["already on the new keg: org.example.svc\n"]);
    expect(existsSync(join(c.dir, "state", "owner-restarts", "inprogress.json"))).toBe(false);
    expect(readdirSync(q)).toEqual([]);
    // The flock is released on exit; the lock file stays (it is never deleted), free to take again.
    expect(await realTakeLock(join(c.dir, "state", "owner-restarts", "lock"))).toBe(true);
    await realReleaseLock(join(c.dir, "state", "owner-restarts", "lock"));
    expect(calls.some((x) => x.includes("kickstart"))).toBe(false);
    expect(lines.some((l) => l.includes("already on the new keg: org.example.svc"))).toBe(true);
  });
});

describe("applyMain", () => {
  test("--gatekeeper-revert through the real CLI: nothing restored is exit 1", () => {
    // Mutant caught (14): the one-offs always exited 0.
    const c = config({ brew: "brew-not-installed" });
    const p = Bun.spawnSync(["bun", join(import.meta.dir, "../../src/cli.ts"), "host", "--gatekeeper-revert", "tool", "--config", c.path]);
    expect(p.stdout.toString()).toContain("tool: restored quarantine on 0 file(s)");
    expect(p.exitCode).toBe(1);
  });

  test("--gatekeeper-revert that restores a file is exit 0", async () => {
    const c = config({});
    const f = join(c.dir, "tool-bin");
    writeFileSync(f, "");
    mkdirSync(join(c.dir, "state"), { recursive: true });
    writeFileSync(join(c.dir, "state", "gatekeeper-release.tsv"), `2026-10-22 07:00:00\ttool\t0181;x;Homebrew Cask;y\t${f}\n`);
    const calls: string[] = [];
    const exec: Exec = async (argv) => (calls.push(argv.join(" ")), { rc: 0, out: "", err: "" });
    const r = await applyMain({ mode: "gatekeeper", action: "revert", cask: "tool", config: c.path }, { exec, fs: fakeHost().fs, out: () => {} });
    expect(r).toEqual({ text: "  tool: restored quarantine on 1 file(s)", rc: 0 });
    expect(calls).toEqual([`xattr -w com.apple.quarantine 0181;x;Homebrew Cask;y ${f}`]);
  });

  test("--gatekeeper-approve with brew unable to name its Caskroom releases nothing", async () => {
    const c = config({});
    const calls: string[] = [];
    const exec: Exec = async (argv) => (calls.push(argv.join(" ")), { rc: 1, out: "", err: "" });
    const r = await applyMain({ mode: "gatekeeper", action: "approve", cask: "tool", config: c.path }, { exec, fs: fakeHost().fs, out: () => {} });
    expect(r).toEqual({ text: "  tool: cannot resolve brew --caskroom / --prefix — nothing released\noupdate: exit 1: tool: cannot resolve brew --caskroom / --prefix — nothing released", rc: 1 });
    expect(calls).toEqual(["brew --caskroom", "brew --prefix"]);
  });

  test("--apply prints the summary block, appends it to the log file, exits with the run's rc", async () => {
    const c = config({ logFile: join(root, "apply.log") });
    const h = fakeHost();
    const r = await applyMain({ mode: "apply", config: c.path, dryRun: false, host: "hosta" }, { exec: h.exec, fs: h.fs, out: () => {} });
    expect(r.text).toContain("=== hosta summary ===\n  brew: nothing to update; notify: not configured — notices were logged only\n  npm:  not managed here (apply.npm is null)");
    expect(r.rc).toBe(0);
    expect(readFileSync(join(root, "apply.log"), "utf8")).toContain("=== hosta summary ===");
    expect(existsSync(join(c.dir, "state"))).toBe(true);
  });

  test("--apply writes the digest beside the log and prints it after the summary, never into the log", async () => {
    const logs = join(root, "digest-logs");
    const c = config({ logFile: join(logs, "run.log") });
    const h = fakeHost();
    const printed: string[] = [];
    await applyMain({ mode: "apply", config: c.path, dryRun: false, host: "hosta" }, { exec: h.exec, fs: h.fs, out: (l) => printed.push(l) });
    const digest = readFileSync(join(logs, "run.digest.md"), "utf8");
    expect(digest).toContain("# hosta: ");
    expect(digest).toContain("Nothing waits on you.");
    expect(printed.join("\n")).toContain(digest.trimEnd());
    expect(readFileSync(join(logs, "run.log"), "utf8")).not.toContain("# hosta: ");
  });

  test("a dry run writes its own digest and leaves the real run's digest alone", async () => {
    const logs = join(root, "digest-dry-logs");
    const c = config({ logFile: join(logs, "run.log") });
    const h = fakeHost();
    await applyMain({ mode: "apply", config: c.path, dryRun: false, host: "hosta" }, { exec: h.exec, fs: h.fs, out: () => {} });
    const real = readFileSync(join(logs, "run.digest.md"), "utf8");
    await applyMain({ mode: "apply", config: c.path, dryRun: true, host: "hosta" }, { exec: h.exec, fs: h.fs, out: () => {} });
    expect(readFileSync(join(logs, "run.digest.md"), "utf8")).toBe(real);
    expect(real).not.toContain("Dry run");
    expect(readFileSync(join(logs, "dry-run-run.digest.md"), "utf8")).toContain("Dry run: nothing was applied.");
  });

  test("a digest that cannot be built warns and leaves the finished run and its rc alone", async () => {
    const logs = join(root, "digest-throw-logs");
    const c = config({ logFile: join(logs, "run.log") });
    const h = fakeHost();
    const printed: string[] = [];
    const boom = () => {
      throw new Error("bad log");
    };
    const r = await applyMain({ mode: "apply", config: c.path, dryRun: false, host: "hosta" }, { exec: h.exec, fs: h.fs, out: (l) => printed.push(l), renderDigest: boom });
    expect(r.rc).toBe(0);
    expect(printed).toContain("WARNING: could not build the digest (bad log)");
    expect(r.text).toContain("=== hosta summary ===");
    expect(r.text).not.toContain("ABORTED");
    expect(readFileSync(join(logs, "run.log"), "utf8")).not.toContain("ABORTED");
    expect(existsSync(join(logs, "run.digest.md"))).toBe(false);
  });

  test("--dry-run creates no state directory", async () => {
    const c = config({});
    const h = fakeHost();
    await applyMain({ mode: "apply", config: c.path, dryRun: true }, { exec: h.exec, fs: h.fs, out: () => {} });
    expect(existsSync(join(c.dir, "state"))).toBe(false);
  });

  test("an unreadable or invalid config is an error, not a run", async () => {
    const h = fakeHost();
    await expect(applyMain({ mode: "apply", config: join(root, "missing.json"), dryRun: true }, { exec: h.exec, fs: h.fs })).rejects.toThrow(/cannot read config/);
    const c = config({ bogus: 1 });
    await expect(applyMain({ mode: "apply", config: c.path, dryRun: true }, { exec: h.exec, fs: h.fs })).rejects.toThrow(/unknown key bogus/);
    expect(h.calls).toEqual([]);
  });
});

describe("the log file (slice 7 review)", () => {
  test("2: lines are streamed as they are made; a signal writes the ABORTED line, stops live commands and exits", async () => {
    // Mutant caught: the log written only at the end (a hung run left nothing) and no ABORTED marker.
    const log = join(root, "stream.log");
    const c = config({ logFile: log });
    let release!: () => void;
    const hang = new Promise<void>((res) => (release = res));
    let reached!: () => void;
    const atUpdate = new Promise<void>((res) => (reached = res));
    const h = fakeHost();
    const exec: Exec = async (argv, o) => {
      if (argv.join(" ") === "brew update") {
        reached();
        await hang;
        return { rc: 1, out: "", err: "" };
      }
      return h.exec(argv, o);
    };
    const handlers = new Map<string, () => void>();
    const signals = { on: (s: string, f: () => void) => handlers.set(s, f), off: (s: string) => handlers.delete(s) };
    const exits: number[] = [];
    let stopped = 0;
    const done = applyMain({ mode: "apply", config: c.path, dryRun: false, host: "hosta" }, {
      exec, fs: h.fs, out: () => {}, signals, exit: (code) => void exits.push(code), stopLive: () => void stopped++, now: new Date(2026, 9, 22, 7, 0),
    });
    await atUpdate;
    expect(readFileSync(log, "utf8")).toContain("=== oupdate-host-update hosta 2026-10-22 07:00 ===\n");
    handlers.get("SIGTERM")!();
    expect(readFileSync(log, "utf8")).toContain("=== ABORTED: oupdate-host-update on hosta got SIGTERM — this run did NOT complete ===");
    await Bun.sleep(10);
    expect(exits).toEqual([143]);
    expect(stopped).toBe(1);
    release();
    await done;
    expect(handlers.size).toBe(0);
    // The prev-log parser's aborted test: a line starting "=== ABORTED:" (in a real run, process.exit follows it).
    expect(readFileSync(log, "utf8")).toMatch(/^=== ABORTED: /m);
  });

  test("a signal runs the stop tasks (a release check's owed after) and exits only after they finish", async () => {
    const c = config({});
    let reached!: () => void;
    const atUpdate = new Promise<void>((res) => (reached = res));
    let release!: () => void;
    const hang = new Promise<void>((res) => (release = res));
    const h = fakeHost();
    const exec: Exec = async (argv, o) => {
      if (argv.join(" ") === "brew update") {
        reached();
        await hang;
        return { rc: 1, out: "", err: "" };
      }
      return h.exec(argv, o);
    };
    const handlers = new Map<string, () => void>();
    const signals = { on: (s: string, f: () => void) => handlers.set(s, f), off: (s: string) => handlers.delete(s) };
    const order: string[] = [];
    let exited!: () => void;
    const exitCalled = new Promise<void>((res) => (exited = res));
    const done = applyMain({ mode: "apply", config: c.path, dryRun: false, host: "hosta" }, {
      exec, fs: h.fs, out: () => {}, signals, exit: (code) => (order.push(`exit ${code}`), exited()), stopLive: () => void order.push("stopLive"), now: new Date(2026, 9, 22, 7, 0),
    });
    await atUpdate;
    const off = onStop(async () => {
      await Bun.sleep(5);
      order.push("task");
    });
    handlers.get("SIGTERM")!();
    // The exit itself is waited for, not a fixed time: a loaded host takes longer than any small sleep to run the stop task. The cap (inside bun's 5 s row
    // timeout) only ends a run that never exits, so that it fails on the order, not on the row timeout.
    await Promise.race([exitCalled, Bun.sleep(4_000)]);
    off();
    expect(order).toEqual(["stopLive", "task", "exit 143"]);
    release();
    await done;
    resetStopping();
  });

  test("2: a crash mid-run writes the ABORTED line too", async () => {
    const log = join(root, "crash.log");
    const c = config({ logFile: log });
    const h = fakeHost();
    const fs = { ...h.fs, exists: async () => { throw new Error("disk gone"); } };
    await expect(applyMain({ mode: "apply", config: c.path, dryRun: false, host: "hosta" }, { exec: h.exec, fs, out: () => {} })).rejects.toThrow(/disk gone/);
    expect(readFileSync(log, "utf8")).toContain("=== ABORTED: oupdate-host-update on hosta exited 2 (disk gone) — this run did NOT complete ===");
  });

  test("3: a dry run and a one-off never write the dated log; a stopped dry run says STOPPED, never ABORTED", async () => {
    // Mutants caught (re-review 1): dry runs and one-offs appended to the dated file a log reader and
    // the shadow read, and a dry run's Ctrl-C wrote the real "=== ABORTED: oupdate-host-update" line.
    const dir = join(root, "side");
    const c = config({ logFile: join(dir, "{date}.log") });
    const now = new Date(2026, 9, 22, 7, 0);
    const h = fakeHost();
    await applyMain({ mode: "apply", config: c.path, dryRun: true, host: "hosta" }, { exec: h.exec, fs: h.fs, out: () => {}, now });
    await applyMain({ mode: "gatekeeper", action: "revert", cask: "tool", config: c.path, host: "hosta" }, { exec: h.exec, fs: h.fs, out: () => {}, now });
    expect(existsSync(join(dir, "20261022.log"))).toBe(false);
    const dry = readFileSync(join(dir, "dry-run-20261022.log"), "utf8");
    expect(dry).toContain("=== hosta dry-run summary (nothing applied) ===");
    expect(dry).not.toContain("=== hosta summary ===");
    expect(dry).not.toMatch(/^=== (\S+-)?host-update /m);
    expect(parsePrevSummary(dry, "hosta")).toBeNull();
    expect(readFileSync(join(dir, "gatekeeper-20261022.log"), "utf8")).toContain("tool: restored quarantine on 0 file(s)");

    const handlers = new Map<string, () => void>();
    const signals = { on: (sg: string, f: () => void) => handlers.set(sg, f), off: (sg: string) => handlers.delete(sg) };
    const exec: Exec = async (argv, o) => {
      if (argv.join(" ") === "brew --version") handlers.get("SIGINT")!();
      return h.exec(argv, o);
    };
    const exits: number[] = [];
    await applyMain({ mode: "apply", config: c.path, dryRun: true, host: "hosta" }, { exec, fs: h.fs, out: () => {}, now, signals, exit: (code) => void exits.push(code), stopLive: () => {} });
    const after = readFileSync(join(dir, "dry-run-20261022.log"), "utf8");
    expect(after).toContain("=== STOPPED: oupdate dry run on hosta got SIGINT — not a run, nothing more was done ===");
    expect(after).not.toContain("=== ABORTED");
    expect(exits).toEqual([130]);
    expect(existsSync(join(dir, "20261022.log"))).toBe(false);
  });

  test("the result file carries the CLI's exit code: a signal stop is 143 and stopped, a broken log is 1 and not ok (OUP-326)", async () => {
    const h = fakeHost();
    const c = config({ logFile: join(root, "stop-{date}.log") });
    const file = join(c.dir, "state", "last-run.json");
    const handlers = new Map<string, () => void>();
    const signals = { on: (sg: string, f: () => void) => handlers.set(sg, f), off: (sg: string) => handlers.delete(sg) };
    const exec: Exec = async (argv, o) => {
      if (argv.join(" ") === "brew --version") handlers.get("SIGTERM")!();
      return h.exec(argv, o);
    };
    const exits: number[] = [];
    await applyMain({ mode: "apply", config: c.path, dryRun: false, host: "hosta" }, { exec, fs: h.fs, out: () => {}, signals, exit: (code) => void exits.push(code), stopLive: () => {}, now: new Date(2026, 9, 22, 7, 0) });
    expect(exits).toEqual([143]);
    expect(JSON.parse(h.files.get(file)!)).toMatchObject({ ok: false, rc: 143, stopped: true });

    const blocker = join(root, "blocker-lr");
    writeFileSync(blocker, "");
    const b = fakeHost();
    const c2 = config({ logFile: join(blocker, "sub", "{date}.log") });
    const r = await applyMain({ mode: "apply", config: c2.path, dryRun: false, host: "hosta" }, { exec: b.exec, fs: b.fs, out: () => {}, now: new Date(2026, 9, 22, 7, 0) });
    expect(r.rc).toBe(1);
    expect(JSON.parse(b.files.get(join(c2.dir, "state", "last-run.json"))!)).toMatchObject({ ok: false, rc: 1 });
  });

  test("5: a log directory that cannot be made says why; a throwing stdout still leaves the line in the file", async () => {
    // Mutants caught: a silent logBroken, and stdout written before the file (a throwing stdout lost the line).
    const blocker = join(root, "blocker");
    writeFileSync(blocker, "");
    const c1 = config({ logFile: join(blocker, "sub", "{date}.log") });
    const seen: string[] = [];
    await applyMain({ mode: "apply", config: c1.path, dryRun: false, host: "hosta" }, { exec: fakeHost().exec, fs: fakeHost().fs, out: (l) => void seen.push(l) });
    expect(seen[0]).toMatch(/^WARNING: cannot create the log directory .*blocker\/sub \(.+\) — logging to stdout only$/);
    const log = join(root, "throwing.log");
    const c2 = config({ logFile: log });
    await applyMain({ mode: "apply", config: c2.path, dryRun: false, host: "hosta" }, { exec: fakeHost().exec, fs: fakeHost().fs, out: () => { throw new Error("EPIPE"); } });
    expect(readFileSync(log, "utf8")).toContain("=== hosta summary ===");
  });

  test("4: SIGHUP on a terminal is handled like SIGTERM: ABORTED, the run stops, exit 129", async () => {
    // Mutants caught: no SIGHUP handler; a run that goes on logging (and sends its done notice) after ABORTED.
    const log = join(root, "hup.log");
    const c = config({ logFile: log, notify: ["send-notice"] });
    const handlers = new Map<string, () => void>();
    const signals = { on: (sg: string, f: () => void) => handlers.set(sg, f), off: (sg: string) => handlers.delete(sg) };
    const exits: number[] = [];
    const h = fakeHost();
    // As realExec does: nothing starts once stopping.
    const exec: Exec = async (argv, o) => {
      if (isStopping()) return { rc: 143, out: "", err: "" };
      if (argv.join(" ") === "brew --version") handlers.get("SIGHUP")!();
      return h.exec(argv, o);
    };
    try {
      const r = await applyMain({ mode: "apply", config: c.path, dryRun: false, host: "hosta" }, { exec, fs: h.fs, out: () => {}, signals, exit: (code) => void exits.push(code), handleHup: true });
      const text = readFileSync(log, "utf8");
      expect(text.trimEnd().split("\n").at(-1)).toBe("=== ABORTED: oupdate-host-update on hosta got SIGHUP — this run did NOT complete ===");
      expect(exits).toEqual([129]);
      expect(r.rc).toBe(129);
      expect(h.calls.some((l) => l.startsWith("send-notice"))).toBe(false);
    } finally {
      resetStopping();
    }
  });

  test("without a terminal (nohup, launchd) SIGHUP is left alone", async () => {
    // Mutant caught (re-review 2 MEDIUM): a SIGHUP listener always installed, overriding nohup's ignore.
    const seen: string[] = [];
    const signals = { on: (sg: string) => void seen.push(sg), off: () => {} };
    const h = fakeHost();
    await applyMain({ mode: "apply", config: config({}).path, dryRun: true, host: "hosta" }, { exec: h.exec, fs: h.fs, out: () => {}, signals, handleHup: false });
    expect(seen).toEqual(["SIGTERM", "SIGINT"]);
  });

  test("HIGH: a command started while the stop waits never runs; nothing is logged after ABORTED; exit 143", async () => {
    // Mutants caught: realExec spawning while stopping (brew upgrade b ran unsupervised after ABORTED),
    // log lines after ABORTED, the run's own rc winning.
    const log = join(root, "stop.log");
    const marker = join(root, "b-started");
    const c = config({ logFile: log, notify: ["send-notice"] });
    const handlers = new Map<string, () => void>();
    const signals = { on: (sg: string, f: () => void) => handlers.set(sg, f), off: (sg: string) => handlers.delete(sg) };
    const exits: number[] = [];
    const h = fakeHost({ formulas: "a b", verbose: "a (1) < 1.1\nb (1) < 1.1", formulaTaps: { a: "homebrew/core", b: "homebrew/core" } });
    const exec: Exec = async (argv, o) => {
      const line = argv.join(" ");
      if (line === "brew upgrade a") {
        setTimeout(() => handlers.get("SIGTERM")!(), 150);
        return realExec(["/bin/sh", "-c", "sleep 30"], o);
      }
      if (line === "brew upgrade b") return realExec(["/bin/sh", "-c", `touch ${marker}; sleep 30`], o);
      if (line.startsWith("send-notice")) return realExec(["/bin/sh", "-c", "true"], o);
      return h.exec(argv, o);
    };
    try {
      const r = await applyMain({ mode: "apply", config: c.path, dryRun: false, host: "hosta" }, { exec, fs: h.fs, out: () => {}, signals, exit: (code) => void exits.push(code) });
      expect(r.rc).toBe(143);
      expect(exits).toEqual([143]);
      expect(existsSync(marker)).toBe(false);
      const text = readFileSync(log, "utf8");
      expect(text.trimEnd().split("\n").at(-1)).toBe("=== ABORTED: oupdate-host-update on hosta got SIGTERM — this run did NOT complete ===");
      expect(liveGroups()).toEqual([]);
    } finally {
      resetStopping();
    }
  }, 10_000);

  for (const tty of [true, false]) {
    test(`the handlers are on the process by default, and removed after (stdin ${tty ? "a" : "not a"} terminal)`, async () => {
      // Mutants caught: `deps.signals ?? process` replaced by a no-op source; SIGHUP not following the terminal.
      const SIGS = ["SIGTERM", "SIGINT", "SIGHUP"];
      const before = SIGS.map((sg) => process.listenerCount(sg));
      const during: number[][] = [];
      const h = fakeHost();
      const exec: Exec = async (argv, o) => {
        during.push(SIGS.map((sg) => process.listenerCount(sg)));
        return h.exec(argv, o);
      };
      await applyMain({ mode: "apply", config: config({}).path, dryRun: true, host: "hosta" }, { exec, fs: h.fs, out: () => {}, stdinIsTTY: tty, hupIgnored: false });
      expect(during[0]).toEqual([before[0]! + 1, before[1]! + 1, before[2]! + (tty ? 1 : 0)]);
      expect(SIGS.map((sg) => process.listenerCount(sg))).toEqual(before);
    });
  }

  test("a terminal on stdin does not make SIGHUP handled when it was ignored at the start (nohup on macOS keeps the terminal)", async () => {
    // Fails on: handlesHup in src/host/cli.ts without the hupIgnored term (the run registers SIGHUP and a hangup stops a nohup run).
    const before = process.listenerCount("SIGHUP");
    const seen: number[] = [];
    const h = fakeHost();
    const exec: Exec = async (argv, o) => (seen.push(process.listenerCount("SIGHUP")), h.exec(argv, o));
    await applyMain({ mode: "apply", config: config({}).path, dryRun: true, host: "hosta" }, { exec, fs: h.fs, out: () => {}, stdinIsTTY: true, hupIgnored: true });
    expect(seen[0]).toBe(before);
    seen.length = 0;
    await applyMain({ mode: "apply", config: config({}).path, dryRun: true, host: "hosta" }, { exec, fs: h.fs, out: () => {}, stdinIsTTY: true, hupIgnored: false });
    expect(seen[0]).toBe(before + 1);
    seen.length = 0;
    await applyMain({ mode: "apply", config: config({}).path, dryRun: true, host: "hosta" }, { exec, fs: h.fs, out: () => {}, stdinIsTTY: true, hupIgnored: true, handleHup: true });
    expect(seen[0]).toBe(before + 1);
  });

  test("a second signal writes no second stop line and stops once", async () => {
    // Mutant caught: the `if (stopCode !== undefined) return` guard removed (two ABORTED lines, two stops, two exits).
    const log = join(root, "twice.log");
    const c = config({ logFile: log });
    const handlers = new Map<string, () => void>();
    const signals = { on: (sg: string, f: () => void) => handlers.set(sg, f), off: (sg: string) => handlers.delete(sg) };
    const exits: number[] = [];
    let stops = 0;
    const h = fakeHost();
    const exec: Exec = async (argv, o) => {
      if (argv.join(" ") === "brew --version") {
        handlers.get("SIGTERM")!();
        handlers.get("SIGTERM")!();
        handlers.get("SIGINT")!();
      }
      return h.exec(argv, o);
    };
    const r = await applyMain({ mode: "apply", config: c.path, dryRun: false, host: "hosta" }, { exec, fs: h.fs, out: () => {}, signals, exit: (code) => void exits.push(code), stopLive: () => void stops++ });
    expect(readFileSync(log, "utf8").match(/=== ABORTED/g)).toHaveLength(1);
    expect(stops).toBe(1);
    expect(exits).toEqual([143]);
    expect(r.rc).toBe(143);
  });

  test("a crash while a stop is under way returns the signal's code, with no second line", async () => {
    // Mutant caught: the catch path ignoring the stop (an "exited 2" ABORTED line and a rethrow).
    const log = join(root, "crash-stop.log");
    const c = config({ logFile: log });
    const handlers = new Map<string, () => void>();
    const signals = { on: (sg: string, f: () => void) => handlers.set(sg, f), off: (sg: string) => handlers.delete(sg) };
    const exits: number[] = [];
    const h = fakeHost();
    const fs = { ...h.fs, exists: async () => { handlers.get("SIGTERM")!(); throw new Error("disk gone"); } };
    const r = await applyMain({ mode: "apply", config: c.path, dryRun: false, host: "hosta" }, { exec: h.exec, fs, out: () => {}, signals, exit: (code) => void exits.push(code), stopLive: () => {} });
    expect(r.rc).toBe(143);
    expect(exits).toEqual([143]);
    const text = readFileSync(log, "utf8");
    expect(text.match(/=== ABORTED/g)).toHaveLength(1);
    expect(text).not.toContain("exited 2");
  });

  test("4: {date} in logFile is the run's local date as YYYYMMDD", async () => {
    // Mutant caught: a fixed log path (a log reader takes the newest dated file).
    expect(logPath("/logs.test/{date}.log", new Date(2026, 0, 5, 23, 59))).toBe("/logs.test/20260105.log");
    const dir = join(root, "dated");
    const c = config({ logFile: join(dir, "{date}.log") });
    const h = fakeHost();
    await applyMain({ mode: "apply", config: c.path, dryRun: false, host: "hosta" }, { exec: h.exec, fs: h.fs, out: () => {}, now: new Date(2026, 9, 22, 7, 0) });
    expect(readFileSync(join(dir, "20261022.log"), "utf8")).toContain("=== hosta summary ===");
  });
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (f: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await Bun.sleep(25);
  return f();
};

describe("realExec: a timed-out command's pid and what is left of it", () => {
  const ignoreTerm = ["/bin/sh", "-c", 'trap "" TERM; sleep 30 & wait'];
  test("stillRunningAfterTimeout waits out the kill grace: a SIGTERM-ignoring command SIGKILLed at it reads gone, an instant check would read running", async () => {
    // Mutant caught: sleep(KILL_GRACE_MS + 500) -> sleep(0).
    const r = await realExec(ignoreTerm, { timeoutMs: 200 });
    const t0 = Date.now();
    expect(await stillRunningAfterTimeout(r, (ms) => new Promise((res) => setTimeout(res, ms)))).toBeUndefined();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(KILL_GRACE_MS);
  });
  test("an over-bound result (truncated) carries the pid too, and is checked like a timeout", async () => {
    // Mutant caught: `pid` dropped from the over-bound result, or stillRunningAfterTimeout reading only timedOut.
    const r = await realExec(["/bin/sh", "-c", "yes | head -c 5000; sleep 30"], { timeoutMs: 30_000, maxBytes: 100 });
    expect(r.truncated).toBe(true);
    expect(typeof r.pid).toBe("number");
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      expect(await stillRunningAfterTimeout({ rc: 125, out: "", err: "", truncated: true, pid: child.pid }, async () => {})).toBe(child.pid);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
  test("a command that did not time out reads as not running even with a live pid; a pid of 1 or less is never probed", async () => {
    // Mutants caught: the timedOut/truncated gate removed; the `pid <= 1` guard removed (kill(-1, 0) / kill(0, 0)).
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      expect(await stillRunningAfterTimeout({ rc: 0, out: "", err: "", pid: child.pid }, async () => {})).toBeUndefined();
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
    for (const pid of [1, 0, -1]) expect(await stillRunningAfterTimeout({ rc: 124, out: "", err: "", timedOut: true, pid }, async () => {})).toBeUndefined();
  });
  test("no pid, or no timeout: nothing is running by this check", async () => {
    expect(await stillRunningAfterTimeout({ rc: 0, out: "", err: "" }, async () => {})).toBeUndefined();
    expect(await stillRunningAfterTimeout({ rc: 124, out: "", err: "", timedOut: true }, async () => {})).toBeUndefined();
  });
});

describe("realExec: process groups (slice 7 re-review)", () => {
  test("killLive stops a running command's whole group: TERM, then KILL for what ignores TERM", async () => {
    // Mutants caught: killLive's body emptied, `live.add` deleted (the command is never stopped and the call hangs).
    const pidFile = join(root, "live.pid");
    const p = realExec(["/bin/sh", "-c", `trap "" TERM; sleep 30 & echo $! > ${pidFile}; wait`]);
    expect(await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", 3000)).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(liveGroups().length).toBeGreaterThan(0);
    try {
      await killLive(200);
      const r = await p;
      expect(r.rc).toBe(137);
      expect(await until(() => !alive(pid), 1000)).toBe(true);
      expect(liveGroups()).toEqual([]);
      // Stopping: nothing new starts.
      expect(await realExec(["/bin/sh", "-c", "exit 0"])).toEqual({ rc: 143, out: "", err: "oupdate is stopping: not started" });
    } finally {
      resetStopping();
    }
  }, 10_000);

  test("a stop waits for a killed group that lingers after SIGKILL before the stop tasks run, and returns as soon as it is gone", async () => {
    // Mutants caught: the wait after the SIGKILL deleted (the stop task ran while the group was still there), a wait that always runs to its bound.
    const ready = join(root, "wait1.pid");
    const p = realExec(["/bin/sh", "-c", `trap "" TERM; sleep 30 & echo $! > ${ready}; wait`]);
    expect(await until(() => existsSync(ready) && readFileSync(ready, "utf8").trim() !== "", 3000)).toBe(true);
    expect(liveGroups().length).toBe(1);
    const pgid = liveGroups()[0]!;
    const events: string[] = [];
    let gone = false;
    const timer = setTimeout(() => {
      gone = true;
      events.push("group gone");
    }, 300);
    const off = onStop(async () => void events.push("stop task"));
    try {
      const t0 = Date.now();
      await killLive(0, { alive: (pid) => pid === pgid && !gone, waitMs: 5000 });
      events.push("killLive returned");
      // It returns once the group is gone, not at the bound.
      expect(Date.now() - t0).toBeLessThan(2000);
      await runStopTasks();
      expect(events).toEqual(["group gone", "killLive returned", "stop task"]);
      expect((await p).rc).toBe(137);
    } finally {
      clearTimeout(timer);
      off();
      resetStopping();
    }
  }, 10_000);

  test("with two killed groups the stop waits for the one that goes last", async () => {
    // Mutants caught: the wait ends once any group is gone, or looks only at the first killed group.
    const ready = [join(root, "two1.pid"), join(root, "two2.pid")];
    const ps = ready.map((f) => realExec(["/bin/sh", "-c", `trap "" TERM; sleep 30 & echo $! > ${f}; wait`]));
    expect(await until(() => ready.every((f) => existsSync(f) && readFileSync(f, "utf8").trim() !== ""), 3000)).toBe(true);
    const groups = liveGroups();
    expect(groups.length).toBe(2);
    const t0 = performance.now();
    // The first killed group goes first, the second 200 ms later.
    const goneAt = new Map(groups.map((pid, i) => [pid, i === 0 ? 100 : 300]));
    try {
      await killLive(0, { alive: (pid) => performance.now() - t0 < (goneAt.get(pid) ?? 0), waitMs: 5000 });
      const took = performance.now() - t0;
      expect(took).toBeGreaterThanOrEqual(280);
      expect(took).toBeLessThan(2000);
      await Promise.all(ps);
    } finally {
      resetStopping();
    }
  }, 10_000);

  test("a group that never goes is waited for no longer than the bound", async () => {
    const ready = join(root, "wait2.pid");
    const p = realExec(["/bin/sh", "-c", `trap "" TERM; sleep 30 & echo $! > ${ready}; wait`]);
    expect(await until(() => existsSync(ready) && readFileSync(ready, "utf8").trim() !== "", 3000)).toBe(true);
    let looks = 0;
    try {
      const t0 = Date.now();
      await killLive(0, { alive: () => (looks++, true), waitMs: 300, pollMs: 20 });
      const took = Date.now() - t0;
      expect(took).toBeGreaterThanOrEqual(280);
      expect(took).toBeLessThan(1000);
      expect(looks).toBeGreaterThan(2);
      await p;
    } finally {
      resetStopping();
    }
  }, 10_000);

  test("the default bound is 3 s, as the stopLive doc says", () => {
    expect(KILL_WAIT_MS).toBe(3000);
  });

  test("a stop with no live command is not delayed by the wait", async () => {
    let looks = 0;
    try {
      const t0 = Date.now();
      await killLive(0, { alive: () => (looks++, true), waitMs: 5000 });
      expect(Date.now() - t0).toBeLessThan(200);
      expect(looks).toBe(0);
    } finally {
      resetStopping();
    }
  });

  test("with no bound given, a group that never goes is waited for KILL_WAIT_MS, not less and not much more", async () => {
    // Mutants caught: the default bound dropped (no wait) or replaced by another number.
    const ready = join(root, "wait3.pid");
    const p = realExec(["/bin/sh", "-c", `trap "" TERM; sleep 30 & echo $! > ${ready}; wait`]);
    expect(await until(() => existsSync(ready) && readFileSync(ready, "utf8").trim() !== "", 3000)).toBe(true);
    try {
      const t0 = performance.now();
      await killLive(0, { alive: () => true });
      const took = performance.now() - t0;
      expect(took).toBeGreaterThanOrEqual(KILL_WAIT_MS - 20);
      expect(took).toBeLessThan(KILL_WAIT_MS + 1500);
      await p;
    } finally {
      resetStopping();
    }
  }, 10_000);

  test("groupAlive looks at the whole group: a member that outlives its leader keeps the group alive", async () => {
    // Mutant caught: groupAlive checking only the leader's pid (the stop would not wait for a member still running).
    const { spawn } = await import("node:child_process");
    const leader = spawn("/bin/sh", ["-c", "sleep 30 >/dev/null 2>&1 </dev/null & echo $!"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    leader.stdout!.on("data", (d) => (out += String(d)));
    await new Promise((r) => leader.on("close", r));
    const pgid = leader.pid!;
    const member = Number(out.trim());
    try {
      expect(member).toBeGreaterThan(0);
      // The leader has exited and been reaped; its member is still running in the same group.
      expect(() => process.kill(pgid, 0)).toThrow();
      expect(groupAlive(pgid)).toBe(true);
      process.kill(-pgid, "SIGKILL");
      expect(await until(() => !groupAlive(pgid), 3000)).toBe(true);
    } finally {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }, 10_000);

  test("by default killLive returns only once a killed real group is gone", async () => {
    const pidFile = join(root, "linger.pid");
    const p = realExec(["/bin/sh", "-c", `trap "" TERM; sleep 30 & echo $! > ${pidFile}; wait`]);
    expect(await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", 3000)).toBe(true);
    expect(liveGroups().length).toBe(1);
    const pgid = liveGroups()[0]!;
    try {
      await killLive(0);
      expect(groupAlive(pgid)).toBe(false);
      await p;
    } finally {
      resetStopping();
    }
  }, 10_000);

  test("a timed-out group that ignores TERM gets SIGKILL after the grace, and stays listed until then", async () => {
    // Mutant caught: the SIGKILL timer deleted (the TERM-trapping grandchild lived on), or the pid dropped from `live` at the timeout.
    const r = await realExec(["/bin/sh", "-c", 'trap "" TERM; sleep 30 & echo $!; wait'], { timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    const pid = Number(r.out.trim());
    await Bun.sleep(200);
    expect(alive(pid)).toBe(true);
    expect(liveGroups().length).toBe(1);
    expect(await until(() => !alive(pid), KILL_GRACE_MS + 1500)).toBe(true);
    expect(liveGroups()).toEqual([]);
  }, 10_000);

  test("a timed-out call closes its pipe ends even while a grandchild still holds the other ends", async () => {
    // Mutant caught: stdout/stderr destroy() deleted (our ends stayed open until the grandchild died).
    // Linux keeps a pidfd open for the child until it exits. That is not a pipe end.
    const fds = () => readdirSync("/dev/fd").filter((fd) => {
      try {
        return readlinkSync(join("/dev/fd", fd)) !== "anon_inode:[pidfd]";
      } catch {
        return true;
      }
    }).length;
    // The first Bun.spawnSync in a process (the timeout path's ps read, snapshotTree) opens a runtime fd that stays open for the life of the process. It is no
    // pipe end, and run alone this test would count it as one: open it, and the ordinary spawn's, before the count is taken.
    snapshotTree(process.pid);
    await realExec(["/bin/sh", "-c", "exit 0"]);
    // The ends of earlier tests' calls can still be closing (a count of 9 fell to 7 with nothing of this test's open): take the first count only once it has held for five reads in a row (250 ms), up to 3 s (unsettled after that, the last count is used, and only a rise fails).
    let before = fds();
    let held = 0;
    for (let i = 0; i < 60 && held < 5; i++) {
      await Bun.sleep(50);
      const now = fds();
      held = now === before ? held + 1 : 0;
      before = now;
    }
    const r = await realExec(["/bin/sh", "-c", 'trap "" TERM; sleep 30 & wait'], { timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    // Read again until the count is back, up to 1 s (the cancel is asynchronous; a loaded host takes longer than any fixed sleep), and well inside the
    // kill grace: the grandchild is only killed at KILL_GRACE_MS, so pipe ends that close then would be the regression, not the fix. Only MORE open than before fails: fewer is an
    // earlier call's end that closed meanwhile.
    await until(() => fds() <= before, Math.min(1000, KILL_GRACE_MS / 2));
    expect(fds()).toBeLessThanOrEqual(before);
    await until(() => liveGroups().length === 0, KILL_GRACE_MS + 1500);
  }, 10_000);

  test("a timed-out command also kills a descendant that left its process group", async () => {
    // Mutant caught: only the group killed (a sandbox helper that escaped it, ignoring TERM, lived on).
    const r = await realExec(["/bin/sh", "-c", `perl -e 'use POSIX; setsid(); $SIG{TERM}="IGNORE"; exec "sleep", "31"' & echo $!; wait`], { timeoutMs: 400 });
    expect(r.timedOut).toBe(true);
    const escaped = Number(r.out.trim());
    expect(escaped).toBeGreaterThan(1);
    expect(alive(escaped)).toBe(true);
    expect(await until(() => !alive(escaped), KILL_GRACE_MS + 1500)).toBe(true);
  }, 10_000);
  test("a soft timeout returns only after the kill has finished, so the next command does not meet a lock the killed one holds", async () => {
    // Mutant caught: the soft call returned at the timeout (the helper was still alive when the caller started the next brew).
    const r = await realExec(["/bin/sh", "-c", `perl -e 'use POSIX; setsid(); $SIG{TERM}="IGNORE"; exec "sleep", "32"' & echo $!; wait`], { timeoutMs: 400, soft: true });
    expect(r.timedOut).toBe(true);
    // No waiting: the kill has finished when realExec returns.
    expect(alive(Number(r.out.trim()))).toBe(false);
    expect(liveGroups()).toEqual([]);
  }, 10_000);
  describe("the process-tree snapshot", () => {
    const parentOf = async (script: string) => {
      const p = Bun.spawn(["/bin/sh", "-c", script], { stdout: "ignore" });
      await Bun.sleep(300);
      return p;
    };
    test("lists children and grandchildren with start time and the whole command line, not the root", async () => {
      const marker = "x".repeat(700);
      const p = await parentOf(`sleep 33 & sleep 34 # ${marker}\n`);
      const tree = snapshotTree(p.pid);
      p.kill();
      expect(tree.some((t) => t.cmd.includes("sleep 33"))).toBe(true);
      expect(tree.some((t) => t.pid === p.pid)).toBe(false);
      expect(tree.every((t) => /^\w{3} \w{3}\s+\d+ \d\d:\d\d:\d\d \d{4}$/.test(t.started))).toBe(true);
      expect(tree.some((t) => t.cmd.length > 600 && t.cmd.endsWith(marker))).toBe(false);
      for (const t of tree) process.kill(t.pid, "SIGKILL");
    }, 10_000);
    test("a long command line is kept whole in the snapshot", async () => {
      const long = `${"y".repeat(900)}${crypto.randomUUID()}`;
      const p = await parentOf(`exec sh -c 'sleep 35; echo ${long}' & wait`);
      const tree = snapshotTree(p.pid);
      const sh = tree.find((t) => t.cmd.includes(long));
      p.kill();
      expect(sh?.cmd.endsWith(long)).toBe(true);
      // Only the pids this test recorded, each checked against its recorded start time and command line.
      killTree(tree);
    }, 10_000);
    test("the snapshot is read in the C locale, so another locale's date names do not empty it", async () => {
      // Mutant caught: LC_ALL=C removed from the ps calls (a non-English LC_TIME gives a start time the pattern does not match).
      const saved = { all: process.env.LC_ALL, time: process.env.LC_TIME };
      process.env.LC_ALL = "de_DE.UTF-8";
      process.env.LC_TIME = "de_DE.UTF-8";
      const p = await parentOf("sleep 38 & wait");
      try {
        const tree = snapshotTree(p.pid);
        expect(tree.some((t) => t.cmd.includes("sleep 38"))).toBe(true);
        p.kill();
        killTree(tree);
      } finally {
        if (saved.all === undefined) delete process.env.LC_ALL;
        else process.env.LC_ALL = saved.all;
        if (saved.time === undefined) delete process.env.LC_TIME;
        else process.env.LC_TIME = saved.time;
      }
    }, 10_000);
    test("a root that is not our child (already reaped, its pid reused) yields nothing", async () => {
      const p = await parentOf("sleep 36 & wait");
      const grandchild = snapshotTree(p.pid)[0]!;
      expect(snapshotTree(grandchild.pid)).toEqual([]);
      expect(snapshotTree(p.pid, 1)).toEqual([]);
      expect(snapshotTree(2 ** 22 - 7)).toEqual([]);
      p.kill();
      process.kill(grandchild.pid, "SIGKILL");
    }, 10_000);
    test("a snapshotted pid is killed only while its start time and command line are unchanged", async () => {
      // Mutant caught: every snapshotted pid killed unconditionally (a reused pid, or a changed process, would die).
      const p = await parentOf("sleep 37 & wait");
      const e = snapshotTree(p.pid)[0]!;
      killTree([{ ...e, cmd: `${e.cmd} changed` }]);
      expect(alive(e.pid)).toBe(true);
      killTree([{ ...e, started: "Mon Jan  1 00:00:00 2001" }]);
      expect(alive(e.pid)).toBe(true);
      killTree([e]);
      expect(await until(() => !alive(e.pid), 1500)).toBe(true);
      p.kill();
    }, 10_000);
  });
  test("a child killed by a signal is 128 + its number", async () => {
    // Mutant caught: every signal but SIGKILL reported as 143.
    expect((await realExec(["/bin/sh", "-c", "kill -INT $$"])).rc).toBe(130);
    expect((await realExec(["/bin/sh", "-c", "kill -HUP $$"])).rc).toBe(129);
  });
});

describe("realExec: the SIGKILL outlives a quick exit (slice 7 re-review 2)", () => {
  test("a TERM-ignoring grandchild of a timed-out command is SIGKILLed even when the script would end at once", async () => {
    // Mutant caught: `.unref()` on the SIGKILL timer. Only the grandchild ignores TERM, so sh dies at
    // the timeout and nothing but that timer keeps the script up: with unref it exits at once and the
    // grandchild lives on.
    const dir = mkdtempSync(join(tmpdir(), "oupdate-unref-"));
    const pidFile = join(dir, "pid");
    const script = join(dir, "run.ts");
    writeFileSync(script, `import { realExec } from ${JSON.stringify(join(import.meta.dir, "../../src/apply/exec.ts"))};
await realExec(["/bin/sh", "-c", '(trap "" TERM; exec sleep 30) & echo $! > ${pidFile}; wait'], { timeoutMs: 1000 });
`);
    let pid = 0;
    try {
      const p = Bun.spawnSync(["bun", script]);
      expect(p.exitCode).toBe(0);
      pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(await until(() => !alive(pid), 1500)).toBe(true);
    } finally {
      if (pid > 1 && alive(pid)) killDone(pid);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("closeRc", () => {
  test("exit code, else 128 + the signal number, else 1", () => {
    // Mutant caught: neither code nor signal read as 129 (a SIGHUP).
    expect(closeRc(0, null)).toBe(0);
    expect(closeRc(3, null)).toBe(3);
    expect(closeRc(null, "SIGINT")).toBe(130);
    expect(closeRc(null, "SIGKILL")).toBe(137);
    expect(closeRc(null, null)).toBe(1);
  });
});

describe("realExec timeout", () => {
  test("force: a command still starts while oupdate is stopping (a release check's owed after); others do not", async () => {
    await killLive(0);
    expect((await realExec(["/bin/echo", "x"], { force: true })).out).toBe("x\n");
    expect((await realExec(["/bin/echo", "x"])).rc).toBe(143);
    resetStopping();
  });
  test("1: a grandchild holding the pipes does not keep the wait: the group is killed and it returns at once", async () => {
    // Mutant caught: kill of the direct child only, then waiting for pipe EOF (returned after the grandchild's 30 s).
    const t0 = Date.now();
    const r = await realExec(["/bin/sh", "-c", "sleep 30 & echo $!; wait"], { timeoutMs: 300 });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r.timedOut).toBe(true);
    const pid = Number(r.out.trim());
    expect(pid).toBeGreaterThan(1);
    await Bun.sleep(300);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });
  test("a command past its timeout is killed and reported as timed out", async () => {
    const r = await realExec(["sleep", "5"], { timeoutMs: 200 });
    expect(r.timedOut).toBe(true);
    expect(r.rc).not.toBe(0);
  });
  test("a command within its timeout is not", async () => {
    const r = await realExec(["true"], { timeoutMs: 5000 });
    expect(r).toEqual({ rc: 0, out: "", err: "" });
  });
});

describe("--skip-if-ok-today (OUP-906)", () => {
  const now = new Date("2026-12-30T19:00:00");
  const run = async (last: string | undefined, skip = true) => {
    const c = config({ logFile: join(root, `skip${n}.log`) });
    const h = fakeHost();
    if (last !== undefined) await h.fs.writeFile(join(c.dir, "state", "last-run.json"), last);
    const printed: string[] = [];
    const r = await applyMain({ mode: "apply", config: c.path, dryRun: false, host: "hosta", ...(skip ? { skipIfOkToday: true } : {}) }, { exec: h.exec, fs: h.fs, out: (l) => printed.push(l), now });
    return { r, printed };
  };
  const ok = (started: string) => JSON.stringify({ ok: true, started, ended: started, lastOk: started, settled: started });

  test("the flag is read from the command line", () => {
    expect(parseHostCommand(["--apply", "--skip-if-ok-today", "--config", "/c.json"])).toEqual({ mode: "apply", config: "/c.json", dryRun: false, skipIfOkToday: true });
    expect(() => parseHostCommand(["--readiness", "--skip-if-ok-today"])).toThrow(/--skip-if-ok-today goes with --apply/);
  });
  test("an ok run today: nothing runs, one line, rc 0", async () => {
    const { r, printed } = await run(ok("2026-12-30T07:00:31-08:00"));
    expect(r).toEqual({ text: "", rc: 0 });
    expect(printed).toEqual(["oupdate: skipped — today already has an ok run"]);
  });
  test("an ok run yesterday, a failed run today, no file or an unreadable one: it runs", async () => {
    for (const last of [ok("2026-12-29T07:00:31-08:00"), JSON.stringify({ ok: false, ended: "2026-12-30T07:00:31-08:00" }), undefined, "not json"]) {
      expect((await run(last)).r.text).toContain("=== hosta summary ===");
    }
  });
  test("the day is the day the run started: a run that ended today but started yesterday does not skip", async () => {
    const late = JSON.stringify({ ok: true, started: "2026-12-29T19:00:00-08:00", ended: "2026-12-30T00:10:00-08:00", lastOk: "2026-12-30T00:10:00-08:00", settled: "2026-12-29T19:00:00-08:00" });
    expect((await run(late)).r.text).toContain("=== hosta summary ===");
  });
  test("a pending OS-update marker: it runs, so the follow-up is not put off", async () => {
    const c = config({ logFile: join(root, `marker${n}.log`) });
    const h = fakeHost();
    await h.fs.writeFile(join(c.dir, "state", "last-run.json"), ok("2026-12-30T07:00:31-08:00"));
    await h.fs.writeFile(join(c.dir, "state", "os-update-pending.json"), "{}");
    const r = await applyMain({ mode: "apply", config: c.path, dryRun: false, host: "hosta", skipIfOkToday: true }, { exec: h.exec, fs: h.fs, out: () => {}, now });
    expect(r.text).toContain("=== hosta summary ===");
  });
  test("a marker that is there and cannot be read: it runs", async () => {
    const c = config({ logFile: join(root, `unreadable${n}.log`) });
    const h = fakeHost();
    await h.fs.writeFile(join(c.dir, "state", "last-run.json"), ok("2026-12-30T07:00:31-08:00"));
    const readState = async (p: string) => {
      if (p.endsWith("os-update-pending.json")) throw new Error("EACCES");
      return h.files.get(p);
    };
    const r = await applyMain({ mode: "apply", config: c.path, dryRun: false, host: "hosta", skipIfOkToday: true }, { exec: h.exec, fs: { ...h.fs, readState }, out: () => {}, now });
    expect(r.text).toContain("=== hosta summary ===");
  });
  test("a manual run without the flag is never skipped", async () => {
    expect((await run(ok("2026-12-30T07:00:31-08:00"), false)).r.text).toContain("=== hosta summary ===");
  });
});
