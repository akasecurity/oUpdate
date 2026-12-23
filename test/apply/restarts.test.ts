// Step 7 of the previous updater's brew phase: restart the services of upgraded packages (slice 7).
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { killLive, LOG_ONLY, resetStopping, type Exec } from "../../src/apply/exec.ts";
import { restartUpgraded, type RestartEnv } from "../../src/apply/restarts.ts";
import { ROW_TIMEOUT_MS } from "../machine-speed.ts";
import { killDone } from "./helpers.ts";

const SVC = { name: "svc", waiter: "/w.test", holdFile: "/hold.test", quarantineFile: "/q.test", outcomeFile: "/o.test", restartLog: "/r.test" };
const HELPER = "/usr/local/sbin/helper.test";

function env(files: string[], rc: Record<string, number> = {}) {
  const calls: string[] = [];
  const spawned: string[][] = [];
  const exec: Exec = async (argv) => {
    calls.push(argv.join(" "));
    return { rc: rc[argv.join(" ")] ?? 0, out: "", err: "" };
  };
  const e: RestartEnv = {
    exec, home: "/home.test", uid: 501,
    exists: async (p) => files.includes(p),
    spawnDetached: async (argv) => (spawned.push(argv), 4242),
  };
  return { e, calls, spawned };
}

describe("restartUpgraded: a deferred entry's label (OUP-710)", () => {
  test("a formula whose label the entry lists is deferred, never kickstarted, with a name that differs; the rollback calls this same function, so it is covered; another label is restarted", async () => {
    // Fails on: restarts.ts matching the entry by name only: the labeled service's formula was kickstarted at once.
    const entry = { ...SVC, name: "example", label: ["homebrew.mxcl.example-server"] };
    const files = ["/Library/LaunchDaemons/homebrew.mxcl.example-server.plist", "/Library/LaunchDaemons/sh.brew.other.plist"];
    const { e, calls } = env(files);
    expect(await restartUpgraded(e, ["example-server", "other"], { deferred: [entry], detachedLog: "/log.test" })).toEqual(["example-server(deferred to idle waiter)", "other(sys)"]);
    expect(calls).toEqual(["sudo -n launchctl kickstart -k system/sh.brew.other"]);
    // The entry's hold file shows too.
    const held = env([...files, SVC.holdFile]);
    expect(await restartUpgraded(held.e, ["example-server"], { deferred: [{ ...entry, holdFile: SVC.holdFile }], detachedLog: "/log.test" })).toEqual(["example-server(on hold, not restarted)"]);
    expect(held.calls).toEqual([]);
  });
});

describe("restartUpgraded", () => {
  test("canonical label first, legacy label after; system via sudo -n, user agents via gui/<uid>", async () => {
    const { e, calls } = env(["/Library/LaunchDaemons/sh.brew.a.plist", "/Library/LaunchDaemons/homebrew.mxcl.b.plist", "/home.test/Library/LaunchAgents/homebrew.mxcl.c.plist"]);
    const out = await restartUpgraded(e, ["a", "b", "c", "d"], { deferred: [], detachedLog: "/log.test" });
    expect(out).toEqual(["a(sys)", "b(sys)", "c(user)"]);
    expect(calls).toEqual([
      "sudo -n launchctl kickstart -k system/sh.brew.a",
      "sudo -n launchctl kickstart -k system/homebrew.mxcl.b",
      "launchctl kickstart -k gui/501/homebrew.mxcl.c",
    ]);
  });
  test("a package the helper allows restarts through it; a missing helper is FAILED", async () => {
    const files = ["/Library/LaunchDaemons/sh.brew.a.plist", HELPER];
    const { e, calls } = env(files);
    expect(await restartUpgraded(e, ["a"], { deferred: [], helper: { path: HELPER, packages: ["a"] }, detachedLog: "/log.test" })).toEqual(["a(sys)"]);
    expect(calls).toEqual([`sudo -n ${HELPER} a`]);
    const gone = env(["/Library/LaunchDaemons/sh.brew.a.plist"]);
    expect(await restartUpgraded(gone.e, ["a"], { deferred: [], helper: { path: HELPER, packages: ["a"] }, detachedLog: "/log.test" })).toEqual(["a(FAILED to restart)"]);
  });
  test("the helper call carries restartHelper.timeoutSec as its bound, none when unset, and goes through restartExec", async () => {
    // Mutant caught: the timeout removed from the helper call (step 2 then waits the run limit on a stuck helper).
    const files = ["/Library/LaunchDaemons/sh.brew.a.plist", HELPER];
    const seen: Record<string, number | undefined>[] = [];
    const mk = () => {
      const { e } = env(files);
      return { ...e, exec: (async () => { throw new Error("through exec"); }) as Exec, restartExec: (async (argv, o) => (seen.push({ [argv.join(" ")]: o?.timeoutMs }), { rc: 0, out: "", err: "" })) as Exec };
    };
    await restartUpgraded(mk(), ["a"], { deferred: [], helper: { path: HELPER, packages: ["a"], timeoutSec: 30 }, detachedLog: "/log.test" });
    await restartUpgraded(mk(), ["a"], { deferred: [], helper: { path: HELPER, packages: ["a"] }, detachedLog: "/log.test" });
    expect(seen).toEqual([{ [`sudo -n ${HELPER} a`]: 30_000 }, { [`sudo -n ${HELPER} a`]: undefined }]);
  });
  test("the helper call is log-only; a helper still running is recorded by package and not run again", async () => {
    // Mutants caught: ...LOG_ONLY removed from the helper call; helperRunning not filled (the stale-keg step then restarts it again).
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const { e } = env(["/Library/LaunchDaemons/sh.brew.a.plist", HELPER]);
      const seen: Parameters<Exec>[1][] = [];
      const running = new Map<string, number>();
      const log: string[] = [];
      const ex: RestartEnv = { ...e, sleep: async () => {}, exec: async (_a, o) => (seen.push(o), { rc: 143, out: "", err: "", timedOut: true, pid: child.pid }) };
      const o = { deferred: [], helper: { path: HELPER, packages: ["a"] }, detachedLog: "/log.test", helperRunning: running, log };
      expect(await restartUpgraded(ex, ["a"], o)).toEqual([`a(FAILED to restart, helper pid ${child.pid} still running)`]);
      expect(seen[0]).toMatchObject(LOG_ONLY);
      expect(running.get("a")).toBe(child.pid);
      // A second restart of the same package this run (the restored phase) does not run the helper again.
      expect(await restartUpgraded(ex, ["a"], o)).toEqual([`a(FAILED to restart, helper pid ${child.pid} still running)`]);
      expect(seen.length).toBe(1);
      expect(log.some((l) => l.includes("for a is still running (pid") && l.includes("not run again"))).toBe(true);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
  // The busy gate: asked only for a restart of a tailscale daemon label; detached, by the deferred script under a bound.
  const gateDir = async () => {
    const { mkdtempSync, writeFileSync: wf, chmodSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "oup-busy-"));
    // A stand-in sudo on PATH records what it would have run.
    wf(join(dir, "sudo"), `#!/bin/sh\nprintf "%s\\n" "$*" > "${dir}/ran"\n`);
    chmodSync(join(dir, "sudo"), 0o755);
    const check = (body: string) => (wf(join(dir, "busy"), `#!/bin/sh\n${body}\n`), chmodSync(join(dir, "busy"), 0o755));
    return { dir, busy: join(dir, "busy"), check };
  };
  // A random odd bound in a high range, unique to one test run: the watchdog's sleep (`sleep <bound>`) is found by its command line alone, a second run at once never sees it, and a leaked one lives for the whole bound.
  const watchdogBound = () => {
    const bound = 100001 + 2 * Math.floor(Math.random() * 400000);
    const watchdogs = () =>
      Bun.spawnSync(["/bin/ps", "-axo", "pid=,command="]).stdout.toString().split("\n")
        .map((l) => l.trim().match(new RegExp(`^(\\d+)\\s+sleep ${bound}$`)))
        .flatMap((m) => (m ? [Number(m[1])] : []));
    const killLeft = () => { for (const pid of watchdogs()) { try { process.kill(pid, "SIGKILL"); } catch {} } };
    return { bound, watchdogs, killLeft };
  };
  const TS_PLIST = "/Library/LaunchDaemons/sh.brew.tailscale.plist";
  const runScript = async (dir: string, argv: string[], pipe = false) => {
    const { existsSync, readFileSync: rf, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    rmSync(join(dir, "ran"), { force: true });
    const t0 = Date.now();
    // Output goes to files, not pipes: a sleep left running by the script would hold a pipe open and block this read until its bound.
    const of = join(dir, "stdout"), ef = join(dir, "stderr");
    const p = Bun.spawnSync(argv, { env: { PATH: `${dir}:/usr/bin:/bin` }, stdout: pipe ? Bun.file(of) : "ignore", stderr: pipe ? Bun.file(ef) : "ignore" });
    return { ms: Date.now() - t0, code: p.exitCode, out: pipe && existsSync(of) ? rf(of, "utf8") : "", err: pipe && existsSync(ef) ? rf(ef, "utf8") : "", ran: existsSync(join(dir, "ran")) ? rf(join(dir, "ran"), "utf8").trim() : undefined };
  };
  test("a detached tailscale restart asks the busy gate after its delay, right before the helper: busy, or a check that cannot run, makes no restart, said on stderr", async () => {
    // Fails on: restart-gate.ts:60, the `echo "$p: busy, deferred restart not made" >&2; exit 75` line (no notice on stderr, or a restart made after a busy answer), and restarts.ts:136-137, where the package or the check would be spliced into the script text.
    const g = await gateDir();
    const { rmSync } = await import("node:fs");
    const w = watchdogBound();
    try {
      const { e, spawned } = env([TS_PLIST, HELPER]);
      const o = { deferred: [], helper: { path: HELPER, packages: [], detached: ["tailscale"], delaySec: 0 }, detachedLog: "/log.test", busyGate: [g.busy, "--local"], busyTimeoutSec: w.bound };
      expect(await restartUpgraded(e, ["tailscale"], o)).toEqual(["tailscale(sys,deferred)"]);
      g.check('[ "$1" = --local ] || exit 9\nexit 1');
      const busy = await runScript(g.dir, spawned[0]!, true);
      expect(busy.ran).toBeUndefined();
      expect(busy.code).toBe(75);
      expect(busy.err).toContain("tailscale: busy, deferred restart not made");
      expect(busy.out).toBe("");
      rmSync(g.busy);
      expect((await runScript(g.dir, spawned[0]!)).ran).toBeUndefined();
      g.check('[ "$1" = --local ] || exit 9\nexit 0');
      expect((await runScript(g.dir, spawned[0]!)).ran).toBe(`-n ${HELPER} tailscale`);
      // Nothing of the package or the check is spliced into the script text.
      expect(spawned[0]![2]).not.toContain("tailscale");
      expect(spawned[0]![2]).not.toContain(g.busy);
      // Another package's detached restart is not gated: the plain script.
      const a = env(["/Library/LaunchDaemons/sh.brew.a.plist", HELPER]);
      await restartUpgraded(a.e, ["a"], { ...o, helper: { ...o.helper, detached: ["a"] } });
      expect(a.spawned[0]).toEqual(["/bin/sh", "-c", `sleep 0; exec sudo -n "$0" "$1"`, HELPER, "a"]);
      // No watchdog of this run is left behind by any of the runs above: the kill reaches a sleep a moment after its script returns, so wait for the process to be gone (a condition, well under bun's 5 s test timeout).
      for (let i = 0; i < 10 && w.watchdogs().length; i++) await Bun.sleep(50);
      expect(w.watchdogs()).toEqual([]);
    } finally {
      w.killLeft();
      rmSync(g.dir, { recursive: true, force: true });
    }
  });
  /**
   * The script run in its own session (detached) and held to `limitMs`: a script that outlives the limit is reported as `timedOut`, and the script's
   * process group is killed in every case, so the watchdog's sleep and everything else left in the script's group is gone when a bound is wrong. Under a
   * shell with job control the check runs in a group of its own, which this kill does not reach: a test kills the check's recorded pids (killRecorded).
   */
  /** Kills the pids a check recorded in `dir` (files `self` and `child`), for the check's own group that runBounded's group kill does not reach. */
  const killRecorded = async (dir: string) => {
    const { readFileSync: rf } = await import("node:fs");
    for (const f of ["self", "child"]) {
      try { const pid = Number(rf(`${dir}/${f}`, "utf8").trim().split(/\s+/)[0]); if (pid > 1) process.kill(pid, "SIGKILL"); } catch {}
    }
  };
  const runBounded = async (dir: string, argv: string[], limitMs: number) => {
    const { existsSync: ex, readFileSync: rf, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    rmSync(join(dir, "ran"), { force: true });
    const t0 = Date.now();
    const p = Bun.spawn(argv, { env: { PATH: `${dir}:/usr/bin:/bin` }, stdout: "ignore", stderr: "ignore", detached: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([p.exited.then(() => false), new Promise<boolean>((r) => { timer = setTimeout(() => r(true), limitMs); })]);
    clearTimeout(timer);
    const ms = Date.now() - t0;
    try { process.kill(-p.pid, "SIGKILL"); } catch {}
    return { ms, timedOut, ran: ex(join(dir, "ran")) ? rf(join(dir, "ran"), "utf8").trim() : undefined };
  };
  test("the detached busy check is bounded on its own clock: one that ignores TERM and exits 0 after the bound is busy, and no restart is made", async () => {
    // Fails on: the watchdog only sending TERM and the script trusting the exit status (a check that traps TERM and exits 0 late restarted).
    const g = await gateDir();
    const { rmSync } = await import("node:fs");
    try {
      // The check ignores TERM and answers 0 after 2 s, past the 1 s bound; 2 s keeps the run about 2 s inside a 4 s limit, so a loaded host does not flake it.
      g.check(`echo $$ > "${g.dir}/self"\ntrap '' TERM\nsleep 2 &\necho $! > "${g.dir}/child"\nwait\nexit 0`);
      const { e, spawned } = env([TS_PLIST, HELPER]);
      await restartUpgraded(e, ["tailscale"], { deferred: [], helper: { path: HELPER, packages: [], detached: ["tailscale"], delaySec: 0 }, detachedLog: "/log.test", busyGate: [g.busy], busyTimeoutSec: 1 });
      const r = await runBounded(g.dir, spawned[0]!, 4000);
      expect(r.timedOut).toBe(false);
      expect(r.ran).toBeUndefined();
    } finally {
      await killRecorded(g.dir);
      rmSync(g.dir, { recursive: true, force: true });
    }
  });
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  test("killDone: a pid that is already gone does not fail the row, any other error still does", async () => {
    // Fails on: killDone's code check (taking ESRCH as done): without it a process that ended between alive() and the kill failed the row (seen 1 in 20); a catch that swallows every error fails the EPERM line.
    const gone = Bun.spawn(["/bin/sh", "-c", "exit 0"]);
    await gone.exited;
    expect(() => killDone(gone.pid)).not.toThrow(); // ended and reaped: the kill finds no such process
    const eperm = Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    expect(() => killDone(4242, () => { throw eperm; })).toThrow("kill EPERM");
    const live = Bun.spawn(["/bin/sleep", "30"]);
    try {
      killDone(live.pid);
      expect(await live.exited).not.toBe(0); // a live pid is killed
    } finally {
      live.kill("SIGKILL");
    }
  });
  /** The gated script under `shell`, its check past a 1 s bound: the check records its pid and process group, and starts a child that outlives it unless stopped. */
  const pastBound = async (shell: string) => {
    const g = await gateDir();
    const { rmSync, readFileSync: rf } = await import("node:fs");
    const pids: number[] = [];
    try {
      g.check(`echo $$ $(ps -o pgid= -p $$) > "${g.dir}/self"\nsleep 23 &\necho $! > "${g.dir}/child"\nwait`);
      const { e, spawned } = env([TS_PLIST, HELPER]);
      await restartUpgraded(e, ["tailscale"], { deferred: [], helper: { path: HELPER, packages: [], detached: ["tailscale"], delaySec: 0 }, detachedLog: "/log.test", busyGate: [g.busy], busyTimeoutSec: 1 });
      const r = await runBounded(g.dir, [shell, ...spawned[0]!.slice(1)], 3000);
      const [self, pgid] = rf(`${g.dir}/self`, "utf8").trim().split(/\s+/).map(Number);
      const child = Number(rf(`${g.dir}/child`, "utf8").trim());
      pids.push(self!, child);
      for (let i = 0; i < 10 && (alive(self!) || (self === pgid && alive(child))); i++) await Bun.sleep(100);
      return { ran: r.ran, ms: r.ms, timedOut: r.timedOut, ownGroup: self === pgid, selfAlive: alive(self!), childAlive: alive(child) };
    } finally {
      for (const pid of pids) if (pid > 1 && alive(pid)) killDone(pid);
      rmSync(g.dir, { recursive: true, force: true });
    }
  };
  test("a detached busy check that runs past the bound is stopped with everything it started: no process of the check outlives the script", async () => {
    // Fails on: the watchdog signalling only the check's own pid (its children were left running as orphans).
    const r = await pastBound("/bin/sh");
    expect(r.timedOut).toBe(false);
    expect(r.ran).toBeUndefined();
    // Stopped by the TERM at the bound, well before the KILL after the grace.
    expect(r.ms).toBeLessThan(5000);
    expect(r.selfAlive).toBe(false);
    // The orphan part only where the shell gave the check its own process group (job control; dash without a tty does not).
    if (r.ownGroup) expect(r.childAlive).toBe(false);
  }, ROW_TIMEOUT_MS);
  const DASH = "/bin/dash";
  // Skipped where there is no dash (then the /bin/sh test above is the only cover); macOS ships /bin/dash, Ubuntu's /bin/sh is dash.
  test.skipIf(!existsSync(DASH))("under dash (no job control without a tty) the detached busy check is still bounded: stopped at the bound, no restart", async () => {
    // Fails on: the watchdog signalling only the check's process group (dash leaves the check in the script's group, so the kill fails and nothing is stopped),
    // and on the TERM with no fallback to the pid (then only the KILL after the grace stops it).
    const r = await pastBound(DASH);
    expect(r.timedOut).toBe(false);
    expect(r.ran).toBeUndefined();
    // Stopped by the TERM at the bound, well before the KILL after the grace.
    expect(r.ms).toBeLessThan(5000);
    expect(r.selfAlive).toBe(false);
  });
  test("a quick answer leaves no watchdog behind: the script ends with the check, its sleep killed", async () => {
    // Fails on: the kill of the watchdog's sleep in gatedDeferredScript (restart-gate.ts): the sleep stayed running after the check answered (it held the script's output open until the bound).
    const g = await gateDir();
    const { rmSync } = await import("node:fs");
    const { bound: BOUND, watchdogs, killLeft } = watchdogBound();
    try {
      g.check(`touch "${g.dir}/asked"\nexit 0`);
      const { e, spawned } = env([TS_PLIST, HELPER]);
      await restartUpgraded(e, ["tailscale"], { deferred: [], helper: { path: HELPER, packages: [], detached: ["tailscale"], delaySec: 0 }, detachedLog: "/log.test", busyGate: [g.busy], busyTimeoutSec: BOUND });
      expect(watchdogs()).toEqual([]);
      const r = await runScript(g.dir, spawned[0]!);
      expect(r.ran).toBe(`-n ${HELPER} tailscale`);
      // The check ran under the watchdog.
      expect((await import("node:fs")).existsSync(`${g.dir}/asked`)).toBe(true);
      // The kill reaches the sleep a moment after the script returns: wait for the process to be gone (a condition, not a clock), then it must be.
      // Well under bun's 5 s default test timeout, so a failure is this assertion, not a timeout that skips the cleanup.
      for (let i = 0; i < 20 && watchdogs().length; i++) await Bun.sleep(100);
      expect(watchdogs()).toEqual([]);
    } finally {
      killLeft();
      rmSync(g.dir, { recursive: true, force: true });
    }
  });
  const gatedEnv = (plists: string[]) => {
    const calls: string[] = [];
    const spawned: string[][] = [];
    let busyRc = 0;
    const e: RestartEnv = {
      exec: async (argv) => {
        calls.push(argv.join(" "));
        if (argv[0] === "/x/busy") return { rc: busyRc, out: busyRc ? "1 job\n" : "", err: "" };
        // The host turns busy once b has been restarted.
        if (argv.join(" ").endsWith("sh.brew.b")) busyRc = 1;
        return { rc: 0, out: "", err: "" };
      },
      home: "/home.test", uid: 501,
      exists: async (p) => plists.includes(p),
      spawnDetached: async (argv) => (spawned.push(argv), 4242),
    };
    return { e, calls, spawned, setBusy: (rc: number) => void (busyRc = rc) };
  };
  test("a restart made now asks the busy gate right before the tailscale daemon's own restart: busy is not restarted, the others are not asked", async () => {
    // Fails on: restartUpgraded asking nothing before a synchronous restart of a tailscale label.
    const g = gatedEnv(["/Library/LaunchDaemons/sh.brew.b.plist", TS_PLIST]);
    const out = await restartUpgraded(g.e, ["b", "tailscale"], { deferred: [], detachedLog: "/log.test", busyGate: ["/x/busy"] });
    expect(out).toEqual(["b(sys)", "tailscale(busy, not restarted)"]);
    expect(g.calls).toEqual(["sudo -n launchctl kickstart -k system/sh.brew.b", "/x/busy"]);
    // ungated (the rollback's restart): restarted whatever the host is doing, nothing asked.
    const u = gatedEnv([TS_PLIST]);
    u.setBusy(1);
    expect(await restartUpgraded(u.e, ["tailscale"], { deferred: [], detachedLog: "/log.test", busyGate: ["/x/busy"], ungated: true })).toEqual(["tailscale(sys)"]);
    expect(u.calls).toEqual(["sudo -n launchctl kickstart -k system/sh.brew.tailscale"]);
  });
  test("a tailscale label handed to its owner command (labelRestart), detached or not, asks the busy gate first: busy spawns nothing", async () => {
    // Fails on: the labelRestart branch of restartUpgraded spawning the owner command at once, before any busy ask (detached included).
    for (const detached of [["tailscale"], []]) {
      const g = gatedEnv([TS_PLIST]);
      g.setBusy(1);
      const out = await restartUpgraded(g.e, ["tailscale"], { deferred: [], detachedLog: "/log.test", helper: { path: HELPER, packages: [], detached }, labelRestart: { "sh.brew.tailscale": ["/opt/owner.test/restart"] }, busyGate: ["/x/busy"] });
      expect(out).toEqual(["tailscale(busy, not restarted)"]);
      expect(g.spawned).toEqual([]);
    }
  });
  test("a detached restart is not scheduled beside a helper of the same package still running as root", async () => {
    // Fails on: the helperRunning check in the detached branch of restartUpgraded (restarts.ts); without it the deferred helper is spawned and runs beside the hung one.
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const { e, spawned } = env(["/Library/LaunchDaemons/sh.brew.a.plist", HELPER]);
      const log: string[] = [];
      const o = { deferred: [], helper: { path: HELPER, packages: [], detached: ["a"] }, detachedLog: "/log.test", helperRunning: new Map([["a", child.pid]]), log };
      expect(await restartUpgraded(e, ["a"], o)).toEqual([`a(FAILED to restart, helper pid ${child.pid} still running)`]);
      expect(spawned).toEqual([]);
      expect(log.some((l) => l.includes(`pid ${child.pid}`) && l.includes("not scheduled"))).toBe(true);
      // The same package with no helper running is scheduled as before.
      const free = await restartUpgraded(e, ["a"], { ...o, helperRunning: new Map() });
      expect(free).toEqual(["a(sys,deferred)"]);
      expect(spawned.length).toBe(1);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
  // The run's helperRunning map is keyed by the last path segment (seedHelpers, noteHelper and waiterHolders read it so): a tap-qualified restart-list name is
  // recorded and looked up under `foo`, not `user/tap/foo`.
  test("a helper still running for a tap-qualified package is recorded under its last path segment", async () => {
    // Fails on: `o.helperRunning?.set(pkg, alive)` in restartUpgraded (restarts.ts), which records the key `user/tap/foo`.
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const { e } = env(["/Library/LaunchDaemons/sh.brew.user/tap/foo.plist", HELPER]);
      const running = new Map<string, number>();
      const ex: RestartEnv = { ...e, sleep: async () => {}, exec: async () => ({ rc: 143, out: "", err: "", timedOut: true, pid: child.pid }) };
      await restartUpgraded(ex, ["user/tap/foo"], { deferred: [], helper: { path: HELPER, packages: ["user/tap/foo"] }, detachedLog: "/log.test", helperRunning: running });
      expect([...running]).toEqual([["foo", child.pid]]);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
  test("a helper recorded under the last path segment holds a tap-qualified package: no second helper, no deferred one", async () => {
    // Fails on: `o.helperRunning?.get(pkg)` in the helper branch and in the detached branch of restartUpgraded (restarts.ts): the key `user/tap/foo` finds nothing under `foo`.
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const { e, calls, spawned } = env(["/Library/LaunchDaemons/sh.brew.user/tap/foo.plist", HELPER]);
      const running = new Map([["foo", child.pid]]);
      const base = { deferred: [], detachedLog: "/log.test", helperRunning: running };
      const held = `user/tap/foo(FAILED to restart, helper pid ${child.pid} still running)`;
      expect(await restartUpgraded(e, ["user/tap/foo"], { ...base, helper: { path: HELPER, packages: ["user/tap/foo"] } })).toEqual([held]);
      expect(calls).toEqual([]);
      expect(await restartUpgraded(e, ["user/tap/foo"], { ...base, helper: { path: HELPER, packages: [], detached: ["user/tap/foo"] } })).toEqual([held]);
      expect(spawned).toEqual([]);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
  test("a helper recorded under a versioned name holds the unversioned package and the reverse: no second helper, no deferred one", async () => {
    // Fails on: `o.helperRunning?.get(hkey)` in the helper branch and in the detached branch of restartUpgraded (restarts.ts): the key `postgresql@16` finds nothing under `postgresql`.
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      for (const [pkg, key] of [["postgresql", "postgresql@16"], ["postgresql@16", "postgresql"]] as const) {
        const { e, calls, spawned } = env([`/Library/LaunchDaemons/sh.brew.${pkg}.plist`, HELPER]);
        const base = { deferred: [], detachedLog: "/log.test", helperRunning: new Map([[key, child.pid]]) };
        const held = `${pkg}(FAILED to restart, helper pid ${child.pid} still running)`;
        expect(await restartUpgraded(e, [pkg], { ...base, helper: { path: HELPER, packages: [pkg] } })).toEqual([held]);
        expect(calls).toEqual([]);
        expect(await restartUpgraded(e, [pkg], { ...base, helper: { path: HELPER, packages: [], detached: [pkg] } })).toEqual([held]);
        expect(spawned).toEqual([]);
      }
      // Another service's helper holds nothing.
      const { e, spawned } = env(["/Library/LaunchDaemons/sh.brew.postgresql.plist", HELPER]);
      expect(await restartUpgraded(e, ["postgresql"], { deferred: [], detachedLog: "/log.test", helperRunning: new Map([["postgres-tools", child.pid]]), helper: { path: HELPER, packages: [], detached: ["postgresql"] } })).toEqual(["postgresql(sys,deferred)"]);
      expect(spawned.length).toBe(1);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
  test("a helper that exits between the two lookups of the detached branch does not throw, and the log names the helper's own key", async () => {
    // Fails on: the second `liveHelperFor(o.helperRunning, hkey)!.pid` in the detached branch of restartUpgraded (restarts.ts) throws when the helper is gone by the second lookup; and `for ${pkg}` names the wrong key.
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const { e } = env(["/Library/LaunchDaemons/sh.brew.postgresql.plist", HELPER]);
      const log: string[] = [];
      // The helper is seen on the first read of the map and gone on every later one.
      let served = false;
      const running = new Map([["postgresql@16", child.pid]]);
      const flaky: Map<string, number> = Object.assign(new Map(running), {
        get: (k: string) => {
          const v = served ? undefined : running.get(k);
          if (v !== undefined) served = true;
          return v;
        },
      });
      const o = { deferred: [], helper: { path: HELPER, packages: [], detached: ["postgresql"] }, detachedLog: "/log.test", helperRunning: flaky, log };
      const out = await restartUpgraded(e, ["postgresql"], o);
      expect(out).toEqual([`postgresql(FAILED to restart, helper pid ${child.pid} still running)`]);
      expect(log.some((l) => l.includes("for postgresql@16 is still running") && l.includes(`pid ${child.pid}`))).toBe(true);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
  test("a passing helper logs no TIMEOUT line", async () => {
    // Mutant caught: `if (hr.timedOut)` -> `if (true)` in restarts.ts.
    const { e } = env(["/Library/LaunchDaemons/sh.brew.a.plist", HELPER]);
    const log: string[] = [];
    await restartUpgraded(e, ["a"], { deferred: [], helper: { path: HELPER, packages: ["a"] }, detachedLog: "/log.test", log });
    expect(log).toEqual([]);
  });
  test("a recorded helper pid that has exited is not blocking: the helper runs", async () => {
    // Mutant caught: the recorded pid not rechecked.
    const gone = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    gone.kill("SIGKILL");
    await gone.exited;
    const { e, calls } = env(["/Library/LaunchDaemons/sh.brew.a.plist", HELPER]);
    const out = await restartUpgraded(e, ["a"], { deferred: [], helper: { path: HELPER, packages: ["a"] }, detachedLog: "/log.test", helperRunning: new Map([["a", gone.pid]]) });
    expect(calls).toEqual([`sudo -n ${HELPER} a`]);
    expect(out).toEqual(["a(sys)"]);
  });
  test("a helper that timed out is FAILED to restart, even with rc 0, and its timeout is named in the log", async () => {
    const { e } = env(["/Library/LaunchDaemons/sh.brew.a.plist", HELPER]);
    const log: string[] = [];
    const out = await restartUpgraded({ ...e, exec: async () => ({ rc: 0, out: "", err: "", timedOut: true }) }, ["a"], { deferred: [], helper: { path: HELPER, packages: ["a"], timeoutSec: 7 }, detachedLog: "/log.test", log });
    expect(out).toEqual(["a(FAILED to restart)"]);
    expect(log).toEqual([`  TIMEOUT after 7000 ms: sudo -n ${HELPER} a — restart helper killed (a root process may not be signalled)`]);
  });
  test("a helper still running after its bound (a real process) is named with its pid in the token and the log", async () => {
    // Mutant caught: restarts.ts without the stillRunningAfterTimeout check (a root helper still going reads as a plain failure).
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const { e } = env(["/Library/LaunchDaemons/sh.brew.a.plist", HELPER]);
      const log: string[] = [];
      const out = await restartUpgraded({ ...e, sleep: async () => {}, exec: async () => ({ rc: 143, out: "", err: "", timedOut: true, pid: child.pid }) }, ["a"], { deferred: [], helper: { path: HELPER, packages: ["a"] }, detachedLog: "/log.test", log });
      expect(out).toEqual([`a(FAILED to restart, helper pid ${child.pid} still running)`]);
      expect(log.some((l) => l.includes(`helper.test still running after its time bound (pid ${child.pid})`))).toBe(true);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
  test("a deferred restart records its target as deferred, a failed scheduling does not (OUP-702)", async () => {
    // Fails on: the `deferredTargets?.add` removed (restarts.ts: the stale-keg step could then record a restart of a service whose delayed restart is still to come), or moved before the
    // spawn (a scheduling that failed would then count as deferred).
    const ok = env(["/Library/LaunchDaemons/sh.brew.net.plist", HELPER]);
    const set = new Set<string>();
    const restarted = new Set<string>();
    await restartUpgraded(ok.e, ["net"], { deferred: [], helper: { path: HELPER, packages: ["net"], detached: ["net"], delaySec: 5 }, detachedLog: "/log.test", deferredTargets: set, restartedTargets: restarted });
    expect([...set]).toEqual(["system/sh.brew.net"]);
    expect(restarted.size).toBe(0);
    // The scheduling itself fails (the spawn throws): nothing is deferred, so nothing is recorded as deferred. A missing plist is a refusal before the spawn: the same.
    const spawnFails = env(["/Library/LaunchDaemons/sh.brew.net.plist", HELPER]);
    spawnFails.e.spawnDetached = async () => Promise.reject(new Error("no such file"));
    const failed = new Set<string>();
    expect(await restartUpgraded(spawnFails.e, ["net"], { deferred: [], helper: { path: HELPER, packages: ["net"], detached: ["net"] }, detachedLog: "/log.test", deferredTargets: failed })).toEqual(["net(FAILED to restart)"]);
    expect(failed.size).toBe(0);
    const none = env([HELPER]);
    const empty = new Set<string>();
    await restartUpgraded(none.e, ["net"], { deferred: [], helper: { path: HELPER, packages: ["net"], detached: ["net"] }, detachedLog: "/log.test", deferredTargets: empty });
    expect(empty.size).toBe(0);
  });
  test("a detached restart runs later through the helper, its arguments positional", async () => {
    const { e, calls, spawned } = env(["/Library/LaunchDaemons/sh.brew.net.plist", HELPER]);
    const out = await restartUpgraded(e, ["net"], { deferred: [], helper: { path: HELPER, packages: ["net"], detached: ["net"], delaySec: 5 }, detachedLog: "/log.test" });
    expect(out).toEqual(["net(sys,deferred)"]);
    expect(calls).toEqual([]);
    expect(spawned).toEqual([["/bin/sh", "-c", 'sleep 5; exec sudo -n "$0" "$1"', HELPER, "net"]]);
    const noPlist = env([HELPER]);
    expect(await restartUpgraded(noPlist.e, ["net"], { deferred: [], helper: { path: HELPER, packages: ["net"], detached: ["net"] }, detachedLog: "/log.test" })).toEqual(["net(FAILED: no launchd plist for homebrew.mxcl.net)"]);
  });
  test('labelRestart "skip": no helper, no kickstart, left to its owner (label re-review D)', async () => {
    // Mutant caught: the policy not checked in restartUpgraded, or checked after the helper.
    const { e, calls, spawned } = env(["/Library/LaunchDaemons/sh.brew.a.plist", HELPER]);
    const out = await restartUpgraded(e, ["a"], { deferred: [], helper: { path: HELPER, packages: ["a"] }, labelRestart: { "sh.brew.a": "skip" }, detachedLog: "/log.test" });
    expect(out).toEqual(["a(restart left to its owner)"]);
    expect(calls).toEqual([]);
    expect(spawned).toEqual([]);
  });
  test("staleOwners: a matching label is left to the stale-keg check's idle waiter, before labelRestart and the helper", async () => {
    const { e, calls, spawned } = env(["/Library/LaunchDaemons/sh.brew.a.plist", "/home.test/Library/LaunchAgents/sh.brew.b.plist", HELPER]);
    const out = await restartUpgraded(e, ["a", "b"], {
      deferred: [], helper: { path: HELPER, packages: ["a"] }, labelRestart: { "sh.brew.a": "kickstart" }, staleKegUnlisted: "report", detachedLog: "/log.test",
      staleOwners: [{ match: "sh.brew.*" }],
    });
    expect(out).toEqual(["a(waiting for idle restart)", "b(waiting for idle restart)"]);
    expect(calls).toEqual([]);
    expect(spawned).toEqual([]);
  });
  test('staleKegUnlisted "report": an unlisted label with a plist is reported, never restarted (issue 3)', async () => {
    const { e, calls, spawned } = env(["/Library/LaunchDaemons/sh.brew.a.plist", "/Library/LaunchDaemons/sh.brew.b.plist", "/Library/LaunchDaemons/sh.brew.c.plist", HELPER]);
    const out = await restartUpgraded(e, ["a", "b", "c"], {
      deferred: [], helper: { path: HELPER, packages: ["a"], detached: ["c"] }, staleKegUnlisted: "report", detachedLog: "/log.test",
      labelRestart: { "sh.brew.b": "kickstart" },
    });
    expect(out).toEqual(["a(reported only, not on the restart list)", "b(sys)", "c(reported only, not on the restart list)"]);
    expect(calls).toEqual(["sudo -n launchctl kickstart -k system/sh.brew.b"]);
    expect(spawned).toEqual([]);
  });
  test('staleKegUnlisted "report": a label without a plist is still left alone, and kickstart mode is unchanged', async () => {
    const none = env([]);
    expect(await restartUpgraded(none.e, ["a"], { deferred: [], staleKegUnlisted: "report", detachedLog: "/log.test" })).toEqual([]);
    const k = env(["/Library/LaunchDaemons/sh.brew.a.plist"]);
    expect(await restartUpgraded(k.e, ["a"], { deferred: [], staleKegUnlisted: "kickstart", detachedLog: "/log.test" })).toEqual(["a(sys)"]);
  });
  test("labelRestart command: started detached with the label appended, before the detached helper path", async () => {
    // Mutants caught: the label not appended; the detached helper path taken first.
    const { e, calls, spawned } = env(["/Library/LaunchDaemons/sh.brew.net.plist", HELPER]);
    const out = await restartUpgraded(e, ["net"], {
      deferred: [], helper: { path: HELPER, packages: ["net"], detached: ["net"] }, labelRestart: { "sh.brew.net": ["/opt/owner.test/restart-when-quiet", "--wait"] }, detachedLog: "/log.test",
    });
    expect(out).toEqual(["net(handed to restart-when-quiet)"]);
    expect(spawned).toEqual([["/opt/owner.test/restart-when-quiet", "--wait", "sh.brew.net"]]);
    expect(calls).toEqual([]);
  });
  test('labelRestart "kickstart": the normal path, the helper then the kickstart, never a spawn', async () => {
    // Mutant caught: "kickstart" taken as an owner command (spawned as argv ["k","i",…]) or as "skip".
    const { e, calls, spawned } = env(["/Library/LaunchDaemons/sh.brew.a.plist", "/home.test/Library/LaunchAgents/sh.brew.b.plist", HELPER]);
    const out = await restartUpgraded(e, ["a", "b"], { deferred: [], helper: { path: HELPER, packages: ["a"] }, labelRestart: { "sh.brew.a": "kickstart", "sh.brew.b": "kickstart" }, detachedLog: "/log.test" });
    expect(out).toEqual(["a(sys)", "b(user)"]);
    expect(calls).toEqual([`sudo -n ${HELPER} a`, "launchctl kickstart -k gui/501/sh.brew.b"]);
    expect(spawned).toEqual([]);
  });
  test("an owner command that cannot start is FAILED, and is not reported as handed", async () => {
    // Mutant caught: the spawn failure entry dropped or read as handed.
    const { e } = env(["/Library/LaunchDaemons/sh.brew.a.plist"]);
    e.spawnDetached = async () => Promise.reject(new Error("no such file"));
    const handed = new Map<string, string>();
    const out = await restartUpgraded(e, ["a"], { deferred: [], labelRestart: { "sh.brew.a": ["/opt/owner.test/restart-when-quiet"] }, detachedLog: "/log.test", ownerHanded: handed });
    expect(out).toEqual(["a(FAILED: handoff to restart-when-quiet)"]);
    expect(handed.size).toBe(0);
  });
  test("labelRestart applies only to a label whose plist exists (label re-review 2 (6))", async () => {
    // Mutant caught: the fallback homebrew.mxcl.<pkg> handed to an owner with no service behind it.
    const { e, calls, spawned } = env([]);
    const out = await restartUpgraded(e, ["a"], { deferred: [], labelRestart: { "homebrew.mxcl.a": ["/opt/owner.test/restart-when-quiet"], "sh.brew.a": "skip" }, detachedLog: "/log.test" });
    expect(out).toEqual([]);
    expect(spawned).toEqual([]);
    expect(calls).toEqual([]);
  });
  test("a handed label is reported to the stale-keg check", async () => {
    const { e } = env(["/Library/LaunchDaemons/sh.brew.a.plist"]);
    const handed = new Map<string, string>();
    await restartUpgraded(e, ["a"], { deferred: [], labelRestart: { "sh.brew.a": ["/opt/owner.test/restart-when-quiet"] }, detachedLog: "/log.test", ownerHanded: handed });
    expect([...handed]).toEqual([["sh.brew.a", "restart-when-quiet"]]);
  });
  test("a deferred service, bare or tap-qualified, is never restarted here", async () => {
    const { e, calls } = env(["/Library/LaunchDaemons/sh.brew.svc.plist"]);
    expect(await restartUpgraded(e, ["svc", "example/svc/svc"], { deferred: [SVC], detachedLog: "/log.test" })).toEqual(["svc(deferred to idle waiter)", "example/svc/svc(deferred to idle waiter)"]);
    expect(calls).toEqual([]);
  });
  test("while stopping, nothing restarts and no delayed restart is spawned (slice 7 re-review 3)", async () => {
    // Mutant caught: restartUpgraded without the stopping check (the detached `sleep 60; sudo -n helper` started after ABORTED).
    const { e, calls, spawned } = env(["/Library/LaunchDaemons/sh.brew.net.plist", "/Library/LaunchDaemons/sh.brew.a.plist", HELPER]);
    try {
      await killLive(1);
      const out = await restartUpgraded(e, ["net", "a"], { deferred: [], helper: { path: HELPER, packages: ["net"], detached: ["net"] }, detachedLog: "/log.test" });
      expect(out).toEqual(["net(not restarted: oupdate is stopping)", "a(not restarted: oupdate is stopping)"]);
      expect(spawned).toEqual([]);
      expect(calls).toEqual([]);
    } finally {
      resetStopping();
    }
  });
});

describe("restartUpgraded on a root-copy host (OUP-701)", () => {
  test("tailscale is never restarted, whatever plist or helper is there, and another package still is", async () => {
    // Fails on: restarts.ts (the rootCopy skip): the keg's old plist was kickstarted, or the helper scheduled, on a host whose daemon is the root copy.
    const files = ["/Library/LaunchDaemons/sh.brew.tailscale.plist", "/Library/LaunchDaemons/sh.brew.other.plist", HELPER];
    const { e, calls, spawned } = env(files);
    const out = await restartUpgraded(e, ["tailscale", "homebrew/core/tailscale", "other"], { deferred: [], detachedLog: "/log.test", rootCopy: true, helper: { path: HELPER, packages: ["tailscale", "homebrew/core/tailscale"], detached: ["tailscale", "homebrew/core/tailscale"] } as never });
    expect(out).toEqual(["tailscale(not restarted: this host runs its daemon from a root copy)", "homebrew/core/tailscale(not restarted: this host runs its daemon from a root copy)", "other(sys)"]);
    expect(calls).toEqual(["sudo -n launchctl kickstart -k system/sh.brew.other"]);
    expect(spawned).toEqual([]);
    const plain = env(files);
    expect(await restartUpgraded(plain.e, ["tailscale"], { deferred: [], detachedLog: "/log.test" })).toEqual(["tailscale(sys)"]);
  });
});
