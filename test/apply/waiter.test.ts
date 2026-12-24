// Ported from the previous updater's waiter cases: the handoff of a deferred service to its
// idle waiter, and the waiter report. The waiter is a real script started detached.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killLive, realExec, resetStopping, type Exec } from "../../src/apply/exec.ts";
import { staleKegCheck, type KegEnv } from "../../src/apply/kegs.ts";
import { STATUS_TIMEOUT_MS } from "../../src/apply/tailscale-verify.ts";
import { matchOwner, parsePrintCommand, printedRunning, ownerOps, ownerWaiterReport, queueOwners, makeFlockLock, realFlock, EWOULDBLOCK, psStartTime, realTakeLock, runOwnerWaiter, TAILSCALE_MAPS_TIMEOUT_MS, type OwnerWaiterEnv, type QueuedOwner } from "../../src/apply/owner-waiter.ts";
import { handoff, handoffResult, mtimeDayOf, realSpawnDetached, waiterReport, type DeferredService, type WaiterEnv } from "../../src/apply/waiter.ts";
import { ROW_TIMEOUT_MS } from "../machine-speed.ts";

const root = mkdtempSync(join(tmpdir(), "oupdate-waiter-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const TROUBLE_RE = /flag|block|cve|error|fail|abort|no status|stuck|stale|divergent/i;

let n = 0;
function fixture() {
  const dir = join(root, `case-${++n}`);
  mkdirSync(dir, { recursive: true });
  const waiter = join(dir, "fake-waiter.sh");
  // --holder prints the pid in ./holder or fails; --recover logs; anything else logs the keg it got.
  // The keg run records its own process group, prints to stdout and stderr, then sleeps a little.
  writeFileSync(
    waiter,
    `#!/bin/bash\nD="${dir}"\ncase "$1" in\n  --holder) [ -f "$D/holder" ] && cat "$D/holder" && exit 0; exit 1 ;;\n  --recover) echo recovered >> "$D/calls"; [ -f "$D/recover-fails" ] && exit 1; exit 0 ;;\n  *) ps -o pgid= -p $$ | tr -d ' ' > "$D/pgid"; echo to-stdout; echo to-stderr >&2; echo "waiter $1" >> "$D/calls" ;;\nesac\n`,
  );
  chmodSync(waiter, 0o755);
  const s: DeferredService = {
    name: "svc", waiter, holdFile: join(dir, "svc-hold"), quarantineFile: join(dir, "svc-quarantine"),
    outcomeFile: join(dir, "svc-restart.outcome"), restartLog: join(dir, "svc-restart.log"),
  };
  const env: WaiterEnv = {
    exec: realExec,
    exists: async (p) => existsSync(p),
    readFile: async (p) => readFileSync(p, "utf8"),
    remove: async (p) => rmSync(p, { force: true }),
    mtimeDay: mtimeDayOf,
    spawnDetached: realSpawnDetached,
  };
  const calls = () => (existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : []);
  const waitForCalls = async () => {
    for (let i = 0; i < 50 && !calls().length; i++) await Bun.sleep(100);
    return calls();
  };
  return { dir, s, env, calls, waitForCalls };
}

describe("handoff", () => {
  test("a stale deferred service is handed to the waiter, detached, with its keg", async () => {
    const f = fixture();
    const note = await handoff(f.env, f.s, "/brew/Cellar/svc/HEAD-old", false, { holderTimeoutMs: 5000 });
    expect(note).toMatch(/^svc stale — restart handed to waiter \(pid \d+\)$/);
    expect(await f.waitForCalls()).toEqual(["waiter /brew/Cellar/svc/HEAD-old"]);
  });
  test("the waiter runs in its own process group (it survives the run), stderr appended to the restart log, stdout dropped", async () => {
    const f = fixture();
    await handoff(f.env, f.s, "/k", false);
    await f.waitForCalls();
    const mine = Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(process.pid)]).stdout.toString().trim();
    const theirs = readFileSync(join(f.dir, "pgid"), "utf8").trim();
    expect(theirs).toMatch(/^\d+$/);
    expect(mine).toMatch(/^\d+$/);
    expect(theirs).not.toBe(mine);
    const log = readFileSync(f.s.restartLog, "utf8");
    expect(log).toContain("to-stderr");
    expect(log).not.toContain("to-stdout");
  });
  test("a restart log in a folder that does not exist yet is created, not a failure", async () => {
    const f = fixture();
    const s = { ...f.s, restartLog: join(f.dir, "logs", "deep", "restart.log") };
    expect(await handoff(f.env, s, "/k", false)).toMatch(/restart handed to waiter \(pid \d+\)$/);
    await f.waitForCalls();
    expect(existsSync(s.restartLog)).toBe(true);
  });
  test("a waiter that cannot be started is a FAILED note, never a thrown error", async () => {
    const f = fixture();
    const env = { ...f.env, spawnDetached: async () => { throw new Error("spawn refused"); } };
    const note = await handoff(env, f.s, "/k", false);
    expect(note).toBe("svc stale — FAILED to start the waiter (spawn refused), nothing will restart it");
    expect(note).toMatch(TROUBLE_RE);
  });
  test("handoffResult gives the state of every outcome handoff() decides, and none for a dry run or a stop; handoff() is its note (OUP-716)", async () => {
    // Fails on: a return place of handoffResult (waiter.ts) without its state: the stuck tail then names no state and the digest says "restart it by hand" for a service its waiter has.
    const res = async (setup: (f: ReturnType<typeof fixture>) => Promise<{ note: string; state?: string }>) => (await setup(fixture())).state;
    expect(await res((f) => handoffResult(f.env, f.s, "/k", false))).toBe("waiting");
    expect(await res(async (f) => { writeFileSync(f.s.holdFile, ""); return handoffResult(f.env, f.s, "/k", false); })).toBe("hold");
    expect(await res(async (f) => { writeFileSync(f.s.quarantineFile, ""); return handoffResult(f.env, f.s, "/k", false); })).toBe("quarantined");
    expect(await res(async (f) => { writeFileSync(f.s.quarantineFile, ""); writeFileSync(f.s.holdFile, ""); return handoffResult(f.env, f.s, "/k", false); })).toBe("quarantined");
    expect(await res((f) => handoffResult(f.env, { ...f.s, waiter: join(f.s.waiter, "missing") }, "/k", false))).toBe("failed");
    expect(await res((f) => handoffResult({ ...f.env, spawnDetached: async () => { throw new Error("spawn refused"); } }, f.s, "/k", false))).toBe("failed");
    expect(await res((f) => handoffResult({ ...f.env, exec: async () => ({ rc: 0, out: "7\n", err: "", timedOut: false }) as Awaited<ReturnType<Exec>> }, f.s, "/k", false))).toBe("waiting");
    expect(await res((f) => handoffResult(f.env, f.s, "/k", true))).toBeUndefined();
    // A stop: nothing is started, and the state is none.
    killLive();
    try {
      expect(await res((f) => handoffResult(f.env, f.s, "/k", false))).toBeUndefined();
    } finally {
      resetStopping();
    }
    // handoff() is the note of handoffResult().
    const f = fixture();
    expect(await handoff(f.env, f.s, "/k", true)).toBe((await handoffResult(f.env, f.s, "/k", true)).note);
  });
  test("a dry run with a hold still says on hold (the hold is checked first)", async () => {
    const f = fixture();
    writeFileSync(f.s.holdFile, "");
    expect(await handoff(f.env, f.s, "/k", true)).toBe(`svc on hold — not restarting (see ${f.s.holdFile})`);
  });
  test("a live waiter is not duplicated", async () => {
    const f = fixture();
    writeFileSync(join(f.dir, "holder"), "4242\n");
    expect(await handoff(f.env, f.s, "/k", false)).toBe("svc stale — waiter already running (pid 4242)");
    await Bun.sleep(200);
    expect(f.calls()).toEqual([]);
  });
  test("dry-run never starts a waiter", async () => {
    const f = fixture();
    expect(await handoff(f.env, f.s, "/k", true)).toBe("svc stale — dry-run: would hand svc to fake-waiter.sh");
    await Bun.sleep(200);
    expect(f.calls()).toEqual([]);
  });
  test("a missing waiter script is a failure a status reader sees", async () => {
    const f = fixture();
    const note = await handoff(f.env, { ...f.s, waiter: join(f.dir, "nope.sh") }, "/k", false);
    expect(note).toBe(`svc stale — FAILED: ${join(f.dir, "nope.sh")} missing, nothing will restart it`);
    expect(note).toMatch(TROUBLE_RE);
  });
  test("hold: a stale service is not handed to the waiter", async () => {
    const f = fixture();
    writeFileSync(f.s.holdFile, "");
    expect(await handoff(f.env, f.s, "/k", false)).toBe(`svc on hold — not restarting (see ${f.s.holdFile})`);
    await Bun.sleep(200);
    expect(f.calls()).toEqual([]);
  });
  test("quarantine: a stale service is not handed to the waiter", async () => {
    const f = fixture();
    writeFileSync(f.s.quarantineFile, "");
    expect(await handoff(f.env, f.s, "/k", false)).toBe(`svc quarantined — not restarting (see ${f.s.quarantineFile})`);
    await Bun.sleep(200);
    expect(f.calls()).toEqual([]);
  });
  test("quarantine and hold both present: quarantine is named (it is checked first)", async () => {
    const f = fixture();
    writeFileSync(f.s.quarantineFile, "");
    writeFileSync(f.s.holdFile, "");
    expect(await handoff(f.env, f.s, "/k", false)).toBe(`svc quarantined — not restarting (see ${f.s.quarantineFile})`);
  });
  test("the --holder query is bounded at 30 s", async () => {
    const f = fixture();
    const seen: (number | undefined)[] = [];
    const exec: Exec = async (argv, opts) => {
      if (argv.includes("--holder")) seen.push(opts?.timeoutMs);
      return { rc: 0, out: "77\n", err: "" };
    };
    expect(await handoff({ ...f.env, exec }, f.s, "/k", false)).toBe("svc stale — waiter already running (pid 77)");
    expect(seen).toEqual([30_000]);
  });
  test("a spawn that fails after it returns (no pid) is a FAILED note, never pid -1", async () => {
    const f = fixture();
    const bad = join(f.dir, "no-such-binary");
    await expect(realSpawnDetached([bad], f.s.restartLog)).rejects.toThrow("no pid");
    const env = { ...f.env, spawnDetached: (argv: string[], log: string) => realSpawnDetached([bad, ...argv.slice(1)], log) };
    expect(await handoff(env, f.s, "/k", false)).toBe("svc stale — FAILED to start the waiter (no pid), nothing will restart it");
  });
});

describe("handoff while stopping (slice 7 re-review 3)", () => {
  test("after a stop began, no waiter is started (the refused holder probe is not 'no waiter')", async () => {
    // Mutant caught: handoff without the stopping check: the refused --holder probe (rc 143) read as
    // no waiter, and a new detached waiter started after ABORTED.
    const f = fixture();
    const spawned: string[][] = [];
    const env = { ...f.env, spawnDetached: async (argv: string[]) => (spawned.push(argv), 4242) };
    try {
      await killLive(1);
      expect(await handoff(env, f.s, "/k", false)).toBe("svc stale — not handed off: oupdate is stopping");
      expect(spawned).toEqual([]);
    } finally {
      resetStopping();
    }
  });
  test("realSpawnDetached itself refuses while stopping", async () => {
    // Mutant caught: realSpawnDetached unguarded (its children never enter the live set).
    const f = fixture();
    try {
      await killLive(1);
      await expect(realSpawnDetached(["/bin/bash", f.s.waiter, "/k"], f.s.restartLog)).rejects.toThrow(/stopping/);
      await Bun.sleep(200);
      expect(f.calls()).toEqual([]);
    } finally {
      resetStopping();
    }
  });
  test("a holder probe that timed out still hands off, and the note says so", async () => {
    // Mutant caught (follow-up 2): a timed-out probe (rc 124) refused as "unknown" (the previous updater hands off on
    // any non-zero; the waiter's own lock makes a duplicate start safe).
    const f = fixture();
    const spawned: string[][] = [];
    const exec: Exec = async (argv, o) => (argv.includes("--holder") ? { rc: 124, out: "", err: "", timedOut: true } : realExec(argv, o));
    const env = { ...f.env, exec, spawnDetached: async (argv: string[]) => (spawned.push(argv), 4242) };
    expect(await handoff(env, f.s, "/k", false)).toBe("svc stale — restart handed to waiter (pid 4242) (holder check timed out)");
    expect(spawned).toEqual([["/bin/bash", f.s.waiter, "/k"]]);
  });
  test("a probe killed outside a stop (rc 143) hands off too: only a stop refuses", async () => {
    const f = fixture();
    const spawned: string[][] = [];
    const exec: Exec = async (argv, o) => (argv.includes("--holder") ? { rc: 143, out: "", err: "" } : realExec(argv, o));
    const env = { ...f.env, exec, spawnDetached: async (argv: string[]) => (spawned.push(argv), 4242) };
    expect(await handoff(env, f.s, "/k", false)).toBe("svc stale — restart handed to waiter (pid 4242)");
    expect(spawned).toHaveLength(1);
  });
  test("a stop that begins during the holder probe starts nothing", async () => {
    // Mutant caught (follow-up 4): the post-probe stopping check removed (the probe killed by the stop read as
    // "no waiter", and a waiter started after ABORTED).
    const f = fixture();
    const spawned: string[][] = [];
    const exec: Exec = async (argv, o) => {
      if (!argv.includes("--holder")) return realExec(argv, o);
      await killLive(1);
      return { rc: 143, out: "", err: "" };
    };
    const env = { ...f.env, exec, spawnDetached: async (argv: string[]) => (spawned.push(argv), 4242) };
    try {
      expect(await handoff(env, f.s, "/k", false)).toBe("svc stale — not handed off: oupdate is stopping");
      expect(spawned).toEqual([]);
    } finally {
      resetStopping();
    }
  });
  test("the holder probe's timeout is injectable (default 30 s)", async () => {
    // Mutant caught: a fixed 30 s bound (the probe timeout equalled the test timeout).
    const f = fixture();
    const seen: (number | undefined)[] = [];
    const exec: Exec = async (argv, o) => (argv.includes("--holder") && seen.push(o?.timeoutMs), { rc: 0, out: "1\n", err: "" });
    await handoff({ ...f.env, exec }, f.s, "/k", false, { holderTimeoutMs: 250 });
    await handoff({ ...f.env, exec }, f.s, "/k", false);
    expect(seen).toEqual([250, 30_000]);
  });
});

describe("waiterReport", () => {
  test("recovers a leftover drain, then surfaces and clears the last outcome", async () => {
    const f = fixture();
    writeFileSync(f.s.outcomeFile, "2026-09-29 07:02 restarted onto new keg (was HEAD-old)\n");
    expect(await waiterReport(f.env, f.s, false)).toBe("svc waiter: 2026-09-29 07:02 restarted onto new keg (was HEAD-old)");
    expect(f.calls()).toEqual(["recovered"]);
    expect(existsSync(f.s.outcomeFile)).toBe(false);
  });
  test("an unreadable outcome reads as empty, is still removed, and never throws", async () => {
    const f = fixture();
    writeFileSync(f.s.outcomeFile, "x\n");
    const env = { ...f.env, readFile: async () => { throw new Error("EACCES"); } };
    expect(await waiterReport(env, f.s, false)).toBe("svc waiter: ");
    expect(existsSync(f.s.outcomeFile)).toBe(false);
  });
  test("several notes are joined with '; '", async () => {
    const f = fixture();
    writeFileSync(join(f.dir, "recover-fails"), "");
    writeFileSync(f.s.outcomeFile, "done\n");
    expect(await waiterReport(f.env, f.s, false)).toBe("svc waiter: FAILED to recover a leftover drain; svc waiter: done");
  });
  test("a recover that fails is reported", async () => {
    const f = fixture();
    writeFileSync(join(f.dir, "recover-fails"), "");
    expect(await waiterReport(f.env, f.s, false)).toBe("svc waiter: FAILED to recover a leftover drain");
  });
  test("hold: every run reports it, in words a status reader does not count as trouble", async () => {
    const f = fixture();
    writeFileSync(f.s.holdFile, "");
    const note = await waiterReport(f.env, f.s, false);
    expect(note).toMatch(/^svc on hold since \d{4}-\d{2}-\d{2} — not restarted; release: rm .*\/svc-hold$/);
    expect(note.replace(f.s.holdFile, "/home.test/Library/Logs/oupdate/svc-hold")).not.toMatch(TROUBLE_RE);
    expect("svc waiter: 2026-10-04 07:02 held: svc on hold — not restarting").not.toMatch(TROUBLE_RE);
    expect("restarted: svc(on hold, not restarted)").not.toMatch(TROUBLE_RE);
  });
  test("a hold removed between the check and its date still gets a note, never a thrown error", async () => {
    const f = fixture();
    writeFileSync(f.s.holdFile, "");
    const env = { ...f.env, mtimeDay: async () => { throw new Error("ENOENT"); } };
    expect(await waiterReport(env, f.s, false)).toBe(`svc on hold — not restarted; release: rm ${f.s.holdFile}`);
  });
  test("a dry run reports nothing and runs nothing", async () => {
    const f = fixture();
    writeFileSync(f.s.outcomeFile, "x\n");
    expect(await waiterReport(f.env, f.s, true)).toBe("");
    expect(f.calls()).toEqual([]);
    expect(existsSync(f.s.outcomeFile)).toBe(true);
  });
});

describe("staleKegCheck with the real handoff", () => {
  test("a stale deferred service is handed to the waiter, never kickstarted, sudo'd or alarmed", async () => {
    const f = fixture();
    const cellar = "/brew/Cellar";
    const calls: string[] = [];
    const exec: Exec = async (argv) => {
      calls.push(argv.join(" "));
      if (argv[0] === "/usr/sbin/lsof") return { rc: 0, out: `python 30 u txt REG 1,4 100 200 ${cellar}/svc/HEAD-old/libexec/bin/python\n`, err: "" };
      if (argv[0] === "brew") return { rc: 0, out: `${cellar}\n`, err: "" };
      if (argv[0] === "ps") return { rc: 0, out: argv[2] === "comm=" ? "svc-server\n" : "1\n", err: "" };
      return { rc: 0, out: "", err: "" };
    };
    const env: KegEnv = { exec, isDir: async (p) => p === cellar, exists: async () => false, listDir: async () => [], home: "/home.test", uid: 501 };
    const notices: string[] = [];
    const v = await staleKegCheck(env, {
      brew: "brew", lsof: "/usr/sbin/lsof", dryRun: false, host: "fixture", notify: (t) => void notices.push(t), deferred: ["svc"],
      handoff: (keg) => handoff(f.env, f.s, keg, false), trackStuck: () => [],
    });
    expect(await f.waitForCalls()).toEqual([`waiter ${cellar}/svc/HEAD-old`]);
    expect(v.note).toMatch(/^svc stale — restart handed to waiter \(pid \d+\)$/);
    expect(calls.some((c) => c.startsWith("sudo") || c.includes("launchctl"))).toBe(false);
    expect(notices).toEqual([]);
  });
});

// The stale-owner waiter (owner-waiter.ts). Every launchctl, lsof and probe call is a fake.
describe("owner waiter", () => {
  const Q = "/state.test/owner-restarts";
  const CELLAR = "/brew/Cellar";
  const KEG = `${CELLAR}/bun/1.0_old`;
  const LSOF_HEAD = "COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\n";
  const maps = (pid: string, keg: string) => `bun ${pid} u txt REG 1,4 1 2 ${keg}/bin/bun\n`;
  const printOut = (pid: string | undefined, state = "running", path = "/home.test/Library/LaunchAgents/org.example.svc.plist") =>
    `gui/501/org.example.svc = {\n\tactive count = 1\n\tpath = ${path}\n\tstate = ${state}\n${pid ? `\tpid = ${pid}\n` : ""}\tendpoints = {\n\t\tpid = 1\n\t}\n}\n`;
  const item = (over: Partial<QueuedOwner> = {}): QueuedOwner => ({ label: "org.example.svc", target: "gui/501/org.example.svc", pid: "20", keg: KEG, ...over });

  interface Script {
    /** Successive ESTABLISHED answers for the default probe: true = a connection. */
    busy?: boolean[];
    /** Per target: pid before and after the kickstart (undefined: not running). */
    pids?: Record<string, [string | undefined, string | undefined]>;
    /** pid → the keg dir its maps show (default the new keg). */
    kegOf?: Record<string, string>;
    probeRc?: number[];
    kickRc?: number;
    /** An argv restart (its first word /usr/bin/sudo or /opt/restart.test/restart): rc, a timeout; it restarts restartTarget. */
    argvRc?: number;
    argvTimedOut?: boolean;
    /** With argvTimedOut: the pid of the timed-out command's group, as realExec reports it. */
    argvTimedOutPid?: number;
    /** The argv restart throws (the waiter killed mid-restart). */
    argvThrows?: boolean;
    /** Records the timeoutMs each hang call was given. */
    hangTimeouts?: (number | undefined)[];
    /** Every call with the output bound it asked for. */
    asked?: { line: string; maxBytes?: number; tail?: boolean }[];
    restartTarget?: string;
    /** The launchd state shown for a restarted target that has a pid (default running). */
    stateAfter?: string;
    http?: number;
    lockHeld?: boolean;
    /** Successive takeLock answers (overrides lockHeld). */
    lockSeq?: boolean[];
    files?: Record<string, string>;
    /** Per target: successive pids launchd shows before the kickstart (the last repeats). */
    printSeq?: Record<string, (string | undefined)[]>;
    /** Other processes on the host: pid → the keg dir they map. lsof lists them too unless -a ANDs -p in. */
    others?: Record<string, string>;
    bootstrapRc?: number;
    /** The kickstart throws: the waiter dies mid-restart. */
    kickThrows?: boolean;
    /** Extra maps rows per pid (lsof -a -p), beside its keg's. */
    extraMaps?: Record<string, string>;
    /** Called the first time the waiter finds the queue empty (an apply run queuing right then). */
    onEmptyQueue?: () => void;
    /** `/usr/bin/readlink <path>` answers: the link's target (a path not listed: rc 1, as for a missing link). */
    links?: Record<string, string>;
    /** readlink never answers: it ends only by the caller's timeoutMs (as realExec kills on it); with none given it answers the restored link late. */
    linkHangs?: boolean;
    /** readlink answers this on every call (rc, out, timedOut), whatever the path: for a read that failed or timed out while its output still names the restored keg. */
    linkAnswer?: { rc: number; out: string; timedOut?: boolean };
  }
  function owEnv(s: Script = {}) {
    const calls: string[] = [];
    const readlinkTimeouts: (number | undefined)[] = [];
    const logs: string[] = [];
    const files = new Map(Object.entries(s.files ?? {}));
    const busy = [...(s.busy ?? [])];
    const probe = [...(s.probeRc ?? [])];
    const locks = [...(s.lockSeq ?? [])];
    const seq = Object.fromEntries(Object.entries(s.printSeq ?? {}).map(([k, v]) => [k, [...v]]));
    const kicked = new Set<string>();
    let emptyHook = s.onEmptyQueue;
    let t = 0;
    let released = false;
    const exec: Exec = async (argv, eo) => {
      const line = argv.join(" ");
      calls.push(line);
      s.asked?.push({ line, maxBytes: eo?.maxBytes, tail: eo?.tail });
      // A helper that never exits: it ends only by the caller's own timeout (as realExec kills on timeoutMs).
      if (argv[0] === "/opt/restart.test/hang") {
        s.hangTimeouts?.push(eo?.timeoutMs);
        return new Promise((done) => {
          if (eo?.timeoutMs !== undefined) setTimeout(() => done({ rc: 143, out: "", err: "", timedOut: true }), eo.timeoutMs);
          else setTimeout(() => done({ rc: 0, out: "NO TIMEOUT GIVEN", err: "" }), 1500);
        });
      }
      if (argv[0] === "launchctl" && argv[1] === "print") {
        const target = argv[2]!;
        const [before, after] = s.pids?.[target] ?? ["20", "30"];
        let pid = kicked.has(target) ? after : before;
        const q = seq[target];
        if (!kicked.has(target) && q?.length) pid = q.length > 1 ? q.shift() : q[0];
        return { rc: 0, out: printOut(pid, pid ? (kicked.has(target) && s.stateAfter) || "running" : "not running"), err: "" };
      }
      if (line.includes("launchctl bootout")) {
        kicked.add(argv.at(-1)!);
        return { rc: 0, out: "", err: "" };
      }
      if (line.includes("launchctl bootstrap")) return { rc: s.bootstrapRc ?? 0, out: "", err: "" };
      if (argv[0] === "/usr/bin/sudo" || argv[0] === "/opt/restart.test/restart") {
        if (s.argvThrows) throw new Error("waiter killed mid-restart");
        if (s.argvTimedOut) return { rc: 143, out: "", err: "", timedOut: true, ...(s.argvTimedOutPid !== undefined ? { pid: s.argvTimedOutPid } : {}) };
        if ((s.argvRc ?? 0) === 0) kicked.add(s.restartTarget ?? "gui/501/org.example.svc");
        return { rc: s.argvRc ?? 0, out: "", err: "" };
      }
      if (line.includes("kickstart -k")) {
        if (s.kickThrows) throw new Error("waiter killed mid-restart");
        kicked.add(argv.at(-1)!);
        return { rc: s.kickRc ?? 0, out: "", err: "" };
      }
      if (argv[0] === "/usr/sbin/lsof" && argv.includes("-iTCP")) {
        const b = busy.length > 1 ? busy.shift()! : (busy[0] ?? false);
        return b ? { rc: 0, out: "COMMAND PID\nbun 20 u IPv4 TCP 127.0.0.1:8080->127.0.0.1:5000 (ESTABLISHED)\n", err: "" } : { rc: 1, out: "", err: "" };
      }
      if (argv[0] === "/usr/sbin/lsof") {
        // As real lsof: without -a the -p and -d selections are ORed, so every process's maps come back.
        const pid = argv[argv.indexOf("-p") + 1]!;
        const mine = maps(pid, s.kegOf?.[pid] ?? `${CELLAR}/bun/1.1`) + (s.extraMaps?.[pid] ?? "");
        if (argv.includes("-a")) return { rc: 0, out: `${LSOF_HEAD}${mine}`, err: "" };
        return { rc: 0, out: mine + Object.entries(s.others ?? {}).map(([p, k]) => maps(p, k)).join(""), err: "" };
      }
      if (argv[0] === "/usr/bin/readlink") readlinkTimeouts.push(eo?.timeoutMs);
      if (argv[0] === "/usr/bin/readlink" && s.linkAnswer) return { ...s.linkAnswer, err: "" };
      if (argv[0] === "/usr/bin/readlink" && s.linkHangs) {
        if (eo?.timeoutMs !== undefined) return { rc: 143, out: "", err: "", timedOut: true };
        return new Promise((done) => setTimeout(() => done({ rc: 0, out: "../Cellar/tailscale/1.78.0\n", err: "" }), 300));
      }
      if (argv[0] === "/usr/bin/readlink") return s.links?.[argv[1]!] !== undefined ? { rc: 0, out: `${s.links[argv[1]!]}\n`, err: "" } : { rc: 1, out: "", err: "" };
      if (argv[0] === "/opt/svc.test/idle") return { rc: probe.length > 1 ? probe.shift()! : (probe[0] ?? 0), out: "", err: "" };
      return { rc: 99, out: "", err: `UNEXPECTED ${line}` };
    };
    const env: OwnerWaiterEnv = {
      exec,
      readFile: async (p) => files.get(p),
      writeFile: async (p, text) => void files.set(p, text),
      remove: async (p) => void files.delete(p),
      listDir: async (d) => {
        const names = [...files.keys()].filter((k) => k.startsWith(`${d}/`)).map((k) => k.slice(d.length + 1));
        if (d === `${Q}/queue` && !names.length && emptyHook) {
          const h = emptyHook;
          emptyHook = undefined;
          h();
        }
        return names;
      },
      isDir: async (p) => p === `${CELLAR}/bun/1.1`,
      now: () => t,
      sleep: async (ms) => void (t += ms),
      takeLock: async () => (locks.length ? locks.shift()! : !s.lockHeld),
      releaseLock: async () => void (released = true),
      httpStatus: async (url) => (calls.push(`GET ${url}`), s.http ?? 200),
      log: (l) => void logs.push(l),
    };
    const queue = (...qs: QueuedOwner[]) => {
      for (const q of qs) files.set(`${Q}/queue/${encodeURIComponent(q.target)}.json`, JSON.stringify(q));
    };
    const outcome = () => [...files.keys()].filter((k) => k.startsWith(`${Q}/outcomes/`)).sort().map((k) => files.get(k)!.trim());
    return { env, calls, logs, files, queue, outcome, readlinkTimeouts, released: () => released, clock: () => t };
  }
  test("a job that restarts tailscaled asks the busy gate right before its restart, after the idle wait: busy is held busy and nothing restarts; other labels are not asked", async () => {
    // Fails on owner-waiter.ts job() (no gate before hooks.restarting): the waiter, after an idle wait of up to its busy bound, restarted tailscaled on a busy host.
    const w = owEnv({});
    const inner = w.env.exec;
    w.env.exec = async (argv, eo) => (argv[0] === "/x/busy" ? (w.calls.push(argv.join(" ")), { rc: 1, out: "1 job\n", err: "" }) : inner(argv, eo));
    w.queue(item(), item({ label: "sh.brew.tailscale", target: "system/sh.brew.tailscale" }));
    await runOwnerWaiter(w.env, { dir: Q, lsof: "/usr/sbin/lsof", idleMs: 0, busyGate: ["/x/busy", "--local"] });
    expect(w.calls.filter((c) => c.includes("kickstart"))).toEqual(["launchctl kickstart -k gui/501/org.example.svc"]);
    expect(w.calls.filter((c) => c.startsWith("/x/busy"))).toEqual(["/x/busy --local"]);
    expect(w.calls.lastIndexOf("/x/busy --local")).toBeGreaterThan(w.calls.findLastIndex((c) => c.includes("-iTCP")));
    expect(w.outcome()).toContain("held: busy sh.brew.tailscale (host busy: the busy check exited 1: 1 job)");
    expect(w.files.has(`${Q}/inprogress`)).toBe(false);
  });
  const gated = (w: ReturnType<typeof owEnv>, rc: () => number) => {
    const inner = w.env.exec;
    w.env.exec = async (argv, eo) => (argv[0] === "/x/busy" ? (w.calls.push(argv.join(" ")), { rc: rc(), out: rc() ? "1 job\n" : "", err: "" }) : inner(argv, eo));
  };
  test("a rollback's owner (queued marked as the rollback's) is restarted without the busy gate on a busy host; the same job unmarked is held", async () => {
    // Fails on owner-waiter.ts gate() (no exemption for the rollback's jobs): a rolled-back owner handed to the waiter was held busy, so the host stayed on the failed keg.
    const failed = `${CELLAR}/tailscale/1.80.2`;
    const restored = `${CELLAR}/tailscale/1.78.0`;
    const job = item({ label: "sh.brew.tailscale", target: "system/sh.brew.tailscale", keg: failed, expect: restored, required: true, named: true });
    const script = { pids: { "system/sh.brew.tailscale": ["20", "21"] as [string, string] }, kegOf: { "20": failed, "21": restored }, links: { "/brew/opt/tailscale": "../Cellar/tailscale/1.78.0" } };
    const w = owEnv(script);
    gated(w, () => 1);
    w.queue({ ...job, rollback: true });
    await runOwnerWaiter(w.env, { dir: Q, lsof: "/usr/sbin/lsof", idleMs: 0, busyGate: ["/x/busy"] });
    expect(w.calls).not.toContain("/x/busy");
    expect(w.calls.filter((c) => c.includes("kickstart"))).toEqual(["sudo -n launchctl kickstart -k system/sh.brew.tailscale"]);
    expect(w.outcome().join("\n")).not.toContain("held: busy");
    const plain = owEnv(script);
    gated(plain, () => 1);
    plain.queue(job);
    await runOwnerWaiter(plain.env, { dir: Q, lsof: "/usr/sbin/lsof", idleMs: 0, busyGate: ["/x/busy"] });
    expect(plain.calls).toContain("/x/busy");
    expect(plain.outcome()).toEqual(["held: busy sh.brew.tailscale (host busy: the busy check exited 1: 1 job)"]);
  });
  const rollbackJob = () => {
    const failed = `${CELLAR}/tailscale/1.80.2`;
    const restored = `${CELLAR}/tailscale/1.78.0`;
    const job = item({ label: "sh.brew.tailscale", target: "system/sh.brew.tailscale", keg: failed, expect: restored, rollback: true });
    const script = { pids: { "system/sh.brew.tailscale": ["20", "21"] as [string, string] }, kegOf: { "20": failed, "21": restored } };
    return { job, script };
  };
  test("a rollback's owner whose formula is no longer linked to the restored keg (a newer one installed meanwhile, or the link unreadable) is gated as usual: held on a busy host", async () => {
    // Fails on owner-waiter.ts gate() (the rollback skip taken on the mark alone): the job was restarted ungated onto whatever keg the formula links now, not the rollback's.
    const { job, script } = rollbackJob();
    const cases: Record<string, string>[] = [{ "/brew/opt/tailscale": "../Cellar/tailscale/1.82.0" }, {}];
    for (const links of cases) {
      const w = owEnv({ ...script, links });
      gated(w, () => 1);
      w.queue(job);
      await runOwnerWaiter(w.env, { dir: Q, lsof: "/usr/sbin/lsof", idleMs: 0, busyGate: ["/x/busy"] });
      expect(w.calls).toContain("/usr/bin/readlink /brew/opt/tailscale");
      expect(w.calls).toContain("/x/busy");
      expect(w.calls.some((c) => c.includes("kickstart"))).toBe(false);
      expect(w.outcome()).toEqual(["held: busy sh.brew.tailscale (host busy: the busy check exited 1: 1 job)"]);
    }
  });
  test("a rollback's owner whose link read hangs is bounded: the read is given a timeout, and a timed-out read is gated as usual (held on a busy host)", async () => {
    // Fails on owner-waiter.ts restoredLinked (readlink run with no timeoutMs): a read that never answered held the waiter, and one that answered late was trusted.
    const { job, script } = rollbackJob();
    const w = owEnv({ ...script, linkHangs: true });
    gated(w, () => 1);
    w.queue(job);
    await runOwnerWaiter(w.env, { dir: Q, lsof: "/usr/sbin/lsof", idleMs: 0, busyGate: ["/x/busy"] });
    expect(w.calls).toContain("/usr/bin/readlink /brew/opt/tailscale");
    expect(w.calls).toContain("/x/busy");
    expect(w.calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(w.outcome()).toEqual(["held: busy sh.brew.tailscale (host busy: the busy check exited 1: 1 job)"]);
  });
  test("a rollback's link read that failed or timed out is gated as usual even when its output names the restored keg", async () => {
    // Fails on owner-waiter.ts restoredLinked (`r.rc === 0` and `!r.timedOut`, each alone): a read with rc 1, or one killed at its bound with rc 0 and a stale answer, was trusted and the job restarted ungated.
    const { job, script } = rollbackJob();
    const out = "../Cellar/tailscale/1.78.0\n";
    for (const linkAnswer of [{ rc: 1, out }, { rc: 0, out, timedOut: true }]) {
      const w = owEnv({ ...script, linkAnswer });
      gated(w, () => 1);
      w.queue(job);
      await runOwnerWaiter(w.env, { dir: Q, lsof: "/usr/sbin/lsof", idleMs: 0, busyGate: ["/x/busy"] });
      expect(w.calls).toContain("/x/busy");
      expect(w.calls.some((c) => c.includes("kickstart"))).toBe(false);
      expect(w.outcome()).toEqual(["held: busy sh.brew.tailscale (host busy: the busy check exited 1: 1 job)"]);
    }
  });
  test("the rollback's link read is given a bound of seconds (at least 5 s, at most 30 s)", async () => {
    // Fails on owner-waiter.ts LINK_READ_TIMEOUT_MS: a bound of 1 s cut a slow but healthy filesystem read and gated a rollback that should have gone ungated.
    const { job, script } = rollbackJob();
    const w = owEnv({ ...script, links: { "/brew/opt/tailscale": "../Cellar/tailscale/1.78.0" } });
    gated(w, () => 1);
    w.queue(job);
    await runOwnerWaiter(w.env, { dir: Q, lsof: "/usr/sbin/lsof", idleMs: 0, busyGate: ["/x/busy"] });
    expect(w.readlinkTimeouts).toHaveLength(1);
    expect(w.readlinkTimeouts[0]).toBeGreaterThanOrEqual(5_000);
    expect(w.readlinkTimeouts[0]).toBeLessThanOrEqual(30_000);
  });
  test("a rollback's owner restarted ungated runs nothing slow at the gate: no extra idle sample after it (the same samples as an unmarked job with no gate set)", async () => {
    // Fails on owner-waiter.ts gate() (`slow` of the rollback skip): an ungated rollback job took one more idle sample after a gate that ran nothing slow.
    const { job, script } = rollbackJob();
    const { rollback: _, ...unmarked } = job;
    const runs: number[] = [];
    for (const busyGate of [["/x/busy"], undefined]) {
      const w = owEnv({ ...script, links: { "/brew/opt/tailscale": "../Cellar/tailscale/1.78.0" } });
      gated(w, () => 1);
      w.queue(busyGate ? job : unmarked);
      await runOwnerWaiter(w.env, { dir: Q, lsof: "/usr/sbin/lsof", idleMs: 0, ...(busyGate ? { busyGate } : {}) });
      expect(w.calls.filter((c) => c.includes("kickstart"))).toEqual(["sudo -n launchctl kickstart -k system/sh.brew.tailscale"]);
      runs.push(w.calls.filter((c) => c.includes("-iTCP")).length);
    }
    expect(runs[0]).toBeGreaterThan(0);
    expect(runs[0]).toBe(runs[1]!);
  });
  test("a queue entry whose rollback mark is not a boolean is unreadable: dropped and said, never restarted", async () => {
    // Fails on owner-waiter.ts queuedReadable (the optBool(o.rollback) term): a damaged mark ("yes") was read as a rollback's job.
    const { job, script } = rollbackJob();
    const w = owEnv({ ...script, links: { "/brew/opt/tailscale": "../Cellar/tailscale/1.78.0" } });
    w.files.set(`${Q}/queue/${encodeURIComponent(job.target)}.json`, JSON.stringify({ ...job, rollback: "yes" }));
    await runOwnerWaiter(w.env, { dir: Q, lsof: "/usr/sbin/lsof", idleMs: 0, busyGate: ["/x/busy"] });
    expect(w.calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(w.outcome()).toEqual([`FAILED: unreadable queue entry ${encodeURIComponent(job.target)}.json`]);
  });
  test("a job under a custom label whose pid also runs from a tailscale keg asks the busy gate, though its queued keg is another package's", async () => {
    // Fails on owner-waiter.ts (ownership taken from q.keg alone): a supervisor queued for a dependency keg, running tailscaled, was restarted on a busy host.
    const w = owEnv({ kegOf: { "20": KEG }, extraMaps: { "20": `tailscaled 20 u txt REG 1,4 1 2 ${CELLAR}/tailscale/1.80.2/bin/tailscaled\n` } });
    gated(w, () => 1);
    w.queue(item());
    await runOwnerWaiter(w.env, { dir: Q, lsof: "/usr/sbin/lsof", idleMs: 0, busyGate: ["/x/busy"] });
    expect(w.calls).toContain("/x/busy");
    expect(w.calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(w.outcome()).toEqual(["held: busy org.example.svc (host busy: the busy check exited 1: 1 job)"]);
    // The same job with no tailscale map is not asked.
    const plain = owEnv({ kegOf: { "20": KEG } });
    gated(plain, () => 1);
    plain.queue(item());
    await runOwnerWaiter(plain.env, { dir: Q, lsof: "/usr/sbin/lsof", idleMs: 0, busyGate: ["/x/busy"] });
    expect(plain.calls).not.toContain("/x/busy");
  });
  test("a pid launchd replaced while the busy check ran is waited on again before the restart: the restart never goes on a pid whose idle was not checked", async () => {
    // Fails on owner-waiter.ts job() (no re-read after the gate): the up-to-60 s check ran after the last pid read, and the replacement was kickstarted with no idle wait.
    const w = owEnv({ printSeq: { "system/sh.brew.tailscale": ["20", "31"] }, kegOf: { "20": KEG, "31": KEG } });
    gated(w, () => 0);
    w.queue(item({ label: "sh.brew.tailscale", target: "system/sh.brew.tailscale" }));
    await runOwnerWaiter(w.env, { dir: Q, lsof: "/usr/sbin/lsof", idleMs: 0, busyGate: ["/x/busy"] });
    const kick = w.calls.findIndex((c) => c.includes("kickstart"));
    expect(kick).toBeGreaterThan(-1);
    const idle31 = w.calls.findIndex((c) => c.includes("-iTCP") && c.includes("-p 31"));
    expect(idle31).toBeGreaterThan(-1);
    expect(idle31).toBeLessThan(kick);
    expect(w.calls.filter((c) => c === "/x/busy").length).toBe(2);
  });
  test("a custom-label job whose maps cannot be read (lsof fails, times out, or answers rc 0 with an empty, headerless, process-less, mangled-row, cut-off or bounded scan) counts as running Tailscale: held on a busy host; the read is bounded", async () => {
    // Fails on owner-waiter.ts runsTailscale `if (lsofIncomplete(r) !== undefined) return true;` (flipped to false, or back to rc/timedOut only): a supervisor whose maps could not be read was kickstarted on a busy host.
    const row = `bun 20 u txt REG 1,4 1 2 ${KEG}/bin/bun`;
    for (const answer of [{ rc: 1, out: "", err: "lsof: failed" }, { rc: 0, out: "", err: "", timedOut: true }, { rc: 0, out: "", err: "" }, { rc: 0, out: `${row}\n`, err: "" },
      { rc: 0, out: `${LSOF_HEAD}${row}`, err: "" }, { rc: 0, out: `${LSOF_HEAD}${row}\n`, err: "", truncated: true as const }, { rc: 0, out: `${LSOF_HEAD}${row}\n`, err: "lsof: WARNING\n" },
      { rc: 0, out: LSOF_HEAD, err: "" }, { rc: 0, out: `${LSOF_HEAD}not an lsof row\n`, err: "" }, { rc: 0, out: `${LSOF_HEAD}bun 20 u txt\n`, err: "" }, { rc: 0, out: `${LSOF_HEAD}${row}\nbun x u txt REG 1,4 1 2 ${KEG}/bin/bun\n`, err: "" }]) {
      const w = owEnv({});
      const inner = w.env.exec;
      const bounds: (number | undefined)[] = [];
      w.env.exec = async (argv, eo) => {
        if (argv[0] === "/usr/sbin/lsof" && argv.includes("txt,mem")) return (w.calls.push(argv.join(" ")), bounds.push(eo?.timeoutMs), answer);
        return inner(argv, eo);
      };
      gated(w, () => 1);
      w.queue(item());
      await runOwnerWaiter(w.env, { dir: Q, lsof: "/usr/sbin/lsof", idleMs: 0, busyGate: ["/x/busy"] });
      expect(w.calls).toContain("/x/busy");
      expect(w.calls.some((c) => c.includes("kickstart"))).toBe(false);
      expect(w.outcome()).toEqual(["held: busy org.example.svc (host busy: the busy check exited 1: 1 job)"]);
      // Fails on owner-waiter.ts runsTailscale (no timeoutMs): a hung lsof held the waiter with no bound.
      expect(bounds).toEqual([TAILSCALE_MAPS_TIMEOUT_MS]);
    }
  });
  test("a job that took a connection while the busy check ran is waited on again before the restart, and held once it keeps doing so", async () => {
    // Fails on owner-waiter.ts job() (no idle sample after an asked gate): the up-to-60 s check ran after the idle wait, and an active tailscaled was kickstarted.
    const w = owEnv({ busy: [false, true, false, false] });
    gated(w, () => 0);
    w.queue(item({ label: "sh.brew.tailscale", target: "system/sh.brew.tailscale" }));
    await runOwnerWaiter(w.env, { dir: Q, lsof: "/usr/sbin/lsof", idleMs: 0, busyGate: ["/x/busy"] });
    const kick = w.calls.findIndex((c) => c.includes("kickstart"));
    expect(kick).toBeGreaterThan(-1);
    expect(w.calls.filter((c) => c === "/x/busy").length).toBe(2);
    expect(w.calls.slice(0, kick).filter((c) => c.includes("-iTCP")).length).toBe(4);
    expect(w.logs).toContain("sh.brew.tailscale: busy again after the busy check (pid 20)");
    // Busy after every check: held after REPLACED_MAX + 1 rounds, never restarted.
    const always = owEnv({ busy: [false, true] });
    let n = 0;
    const inner = always.env.exec;
    always.env.exec = async (argv, eo) => {
      if (argv[0] === "/x/busy") return (always.calls.push("/x/busy"), { rc: 0, out: "", err: "" });
      // Every sample alternates: idle for the wait, busy right after the gate.
      if (argv.includes("-iTCP")) return (always.calls.push(argv.join(" ")), n++ % 2 ? { rc: 0, out: "COMMAND PID\ntailscaled 20 u IPv4 TCP (ESTABLISHED)\n", err: "" } : { rc: 1, out: "", err: "" });
      return inner(argv, eo);
    };
    always.queue(item({ label: "sh.brew.tailscale", target: "system/sh.brew.tailscale" }));
    await runOwnerWaiter(always.env, { dir: Q, lsof: "/usr/sbin/lsof", idleMs: 0, busyGate: ["/x/busy"] });
    expect(always.calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(always.calls.filter((c) => c === "/x/busy").length).toBe(6);
    expect(always.outcome()).toEqual(["held: busy sh.brew.tailscale (went busy again during the busy check 6 times)"]);
  });
  test("a job the gate is set for but not asked about (its maps read, no tailscale) still takes the idle sample after that read, and waits again on a connection taken during it", async () => {
    // Fails on owner-waiter.ts job() (the last idle sample only after an asked gate): the ownership lsof ran after the idle wait and a job that went active during it was kickstarted.
    const w = owEnv({ kegOf: { "20": KEG }, busy: [false, true, false, false] });
    gated(w, () => 1);
    w.queue(item());
    await runOwnerWaiter(w.env, { dir: Q, lsof: "/usr/sbin/lsof", idleMs: 0, busyGate: ["/x/busy"] });
    const kick = w.calls.findIndex((c) => c.includes("kickstart"));
    expect(kick).toBeGreaterThan(-1);
    expect(w.calls).not.toContain("/x/busy");
    expect(w.calls.slice(0, kick).filter((c) => c.includes("-iTCP")).length).toBe(4);
    expect(w.logs).toContain("org.example.svc: busy again after the busy check (pid 20)");
    // No gate set: no ownership read, so no extra sample.
    const plain = owEnv({ kegOf: { "20": KEG } });
    plain.queue(item());
    await runOwnerWaiter(plain.env, { dir: Q, lsof: "/usr/sbin/lsof", idleMs: 0 });
    const k2 = plain.calls.findIndex((c) => c.includes("kickstart"));
    expect(plain.calls.slice(0, k2).filter((c) => c.includes("-iTCP")).length).toBe(1);
  });
  test("a pid launchd replaced while the last idle sample ran is waited on again: the pid is read after the gate and the idle sample, right before the restart", async () => {
    // Fails on owner-waiter.ts job() (the pid read before the gate and the idle sample): the replacement made during the idle sample was kickstarted unchecked.
    const w = owEnv({ kegOf: { "20": KEG, "31": KEG } });
    gated(w, () => 0);
    const inner = w.env.exec;
    let samples = 0;
    let kicked = false;
    w.env.exec = async (argv, eo) => {
      if (argv.includes("-iTCP")) samples++;
      if (argv.includes("kickstart")) kicked = true;
      // launchd replaces pid 20 with 31 during the second idle sample (the one after the gate).
      if (!kicked && argv[0] === "launchctl" && argv[1] === "print") return (w.calls.push(argv.join(" ")), { rc: 0, out: printOut(samples >= 2 ? "31" : "20"), err: "" });
      return inner(argv, eo);
    };
    w.queue(item({ label: "sh.brew.tailscale", target: "system/sh.brew.tailscale" }));
    await runOwnerWaiter(w.env, { dir: Q, lsof: "/usr/sbin/lsof", idleMs: 0, busyGate: ["/x/busy"] });
    const kick = w.calls.findIndex((c) => c.includes("kickstart"));
    expect(kick).toBeGreaterThan(-1);
    const idle31 = w.calls.findIndex((c) => c.includes("-iTCP") && c.includes("-p 31"));
    expect(idle31).toBeGreaterThan(-1);
    expect(idle31).toBeLessThan(kick);
    expect(w.calls.slice(0, kick).filter((c) => c === "/x/busy").length).toBe(2);
    expect(w.calls.slice(idle31, kick)).toContain("/x/busy");
  });
  /** An outcome file as the waiter writes one. */
  const outcomeFile = (n: number, text: string): [string, string] => [`${Q}/outcomes/${String(n).padStart(15, "0")}-1-${n}.txt`, `${text}\n`];
  const opts = { dir: Q, lsof: "/usr/sbin/lsof" };
  const reportEnv = (files: Map<string, string>) => ({
    readFile: async (p: string) => files.get(p),
    remove: async (p: string) => void files.delete(p),
    listDir: async (d: string) => [...files.keys()].filter((k) => k.startsWith(`${d}/`)).map((k) => k.slice(d.length + 1)),
  });

  test("matchOwner: a whole-label glob, * and ? only, dots literal", () => {
    const owners = [{ match: "org.example.*" }, { match: "com.x.svc?" }];
    expect(matchOwner(owners, "org.example.model-server")).toEqual({ match: "org.example.*" });
    expect(matchOwner(owners, "com.x.svc2")).toEqual({ match: "com.x.svc?" });
    expect(matchOwner(owners, "orgXexample.model-server")).toBeUndefined();
    expect(matchOwner(owners, "com.x.svc")).toBeUndefined();
    expect(matchOwner(owners, "a.org.example.x")).toBeUndefined();
    expect(matchOwner(undefined, "org.example.model-server")).toBeUndefined();
  });

  test("queueOwners writes one file per job and starts the waiter detached", async () => {
    const written = new Map<string, string>();
    const spawned: string[][] = [];
    const env = { readFile: async (p: string) => written.get(p), writeFile: async (p: string, t: string) => void written.set(p, t), spawnDetached: async (a: string[]) => (spawned.push(a), 4242) };
    const note = await queueOwners(env, Q, [item(), item({ label: "org.example.b", target: "system/org.example.b", pid: "40" })], ["/brew/bin/bun", "/app/src/cli.ts", "host", "--stale-owners-waiter"], "/state.test/restart.log");
    expect(note).toBe("owner restart waiter started (pid 4242) for org.example.svc org.example.b");
    expect([...written.keys()].sort()).toEqual([`${Q}/queue/gui%2F501%2Forg.example.svc.json`, `${Q}/queue/system%2Forg.example.b.json`]);
    expect(JSON.parse(written.get(`${Q}/queue/system%2Forg.example.b.json`)!)).toEqual(item({ label: "org.example.b", target: "system/org.example.b", pid: "40" }));
    expect(spawned).toEqual([["/brew/bin/bun", "/app/src/cli.ts", "host", "--stale-owners-waiter"]]);
  });
  test("queueOwners with no waiter command, or a spawn that fails, says FAILED", async () => {
    const env = { readFile: async () => undefined, writeFile: async () => {}, spawnDetached: async (): Promise<number> => Promise.reject(new Error("EAGAIN")) };
    expect(await queueOwners(env, Q, [item()], undefined, "/l")).toMatch(/^owner restart waiter FAILED: no waiter command here/);
    expect(await queueOwners(env, Q, [item()], ["/bun"], "/l")).toBe("owner restart waiter FAILED to start (EAGAIN), org.example.svc queued");
    expect(await queueOwners(env, Q, [], ["/bun"], "/l")).toBe("");
  });

  test("the report shows and removes the last outcome, reads busy labels, and names failed labels every run", async () => {
    const files = new Map([
      outcomeFile(1, "restarted org.example.a"), outcomeFile(2, "held: busy org.example.b (busy past 120 min)"), outcomeFile(3, "FAILED: org.example.c not healthy after restart (x) — rollback: y"),
      [`${Q}/failed`, "org.example.c\n"],
    ]);
    const env = reportEnv(files);
    const r = await ownerWaiterReport(env, Q, false);
    expect(r.note).toBe(`owner restart waiter: restarted org.example.a, held: busy org.example.b (busy past 120 min), FAILED: org.example.c not healthy after restart (x) — rollback: y; owner restart FAILED earlier for org.example.c — not retried, retry: rm ${Q}/failed`);
    // Split as the summary parser (prev-log.ts) splits the brew line: no part starts "FAILED:" (it would read as failed packages).
    expect(r.note.split(";").filter((p) => /^\s*FAILED:/.test(p))).toEqual([]);
    expect(r.note).not.toMatch(/stale/i);
    expect([...r.busy]).toEqual(["org.example.b"]);
    expect([...r.failed]).toEqual(["org.example.c"]);
    expect([...files.keys()].filter((k) => k.includes("/outcomes/"))).toEqual([]);
    expect(files.has(`${Q}/failed`)).toBe(true);
    const again = await ownerWaiterReport(env, Q, false);
    expect(again.note).toBe(`owner restart FAILED earlier for org.example.c — not retried, retry: rm ${Q}/failed`);
  });
  test("a clean outcome carries no trouble word; a dry run leaves the outcome in place", async () => {
    const files = new Map([outcomeFile(1, "restarted org.example.a")]);
    const r = await ownerWaiterReport(reportEnv(files), Q, true);
    expect(r.note).toBe("owner restart waiter: restarted org.example.a");
    expect(r.note).not.toMatch(TROUBLE_RE);
    expect(files.size).toBe(1);
  });
  test("review 6: an outcome the waiter writes while the report reads is kept for the next report, never lost", async () => {
    const files = new Map([outcomeFile(1, "restarted org.example.a")]);
    const env = reportEnv(files);
    const read = env.readFile;
    let wrote = false;
    env.readFile = async (p) => {
      const t = await read(p);
      // The waiter finishes its next job between the report's read and its remove.
      if (p.includes("/outcomes/") && !wrote) {
        wrote = true;
        files.set(...outcomeFile(2, "restarted org.example.b"));
      }
      return t;
    };
    expect((await ownerWaiterReport(env, Q, false)).note).toBe("owner restart waiter: restarted org.example.a");
    expect((await ownerWaiterReport(env, Q, false)).note).toBe("owner restart waiter: restarted org.example.b");
  });

  describe("re-review 1: the lock is a kernel flock, never a file to reclaim", () => {
    let k = 0;
    const fresh = () => {
      const d = join(root, `flock-${++k}`);
      mkdirSync(d, { recursive: true });
      return { d, lock: join(d, "lock") };
    };
    test("taken through the flock seam: LOCK_EX|LOCK_NB on the lock file's fd, the file created and never deleted, pid + start time in the info file", async () => {
      const { d, lock } = fresh();
      const seen: { fd: number; op: number }[] = [];
      const lk = makeFlockLock({ flock: (fd, op) => (seen.push({ fd, op }), 0), pid: 4242, startTime: () => "Mon Oct 26 07:00:00 2026" });
      expect(await lk.take(lock)).toBe(true);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.op).toBe(2 | 4);
      expect(readFileSync(`${lock}.info`, "utf8")).toBe("4242 Mon Oct 26 07:00:00 2026\n");
      await lk.release(lock);
      expect(existsSync(lock)).toBe(true);
      expect(readdirSync(d).sort()).toEqual(["lock", "lock.info"]);
    });
    test("a flock refused (another holder) is false, its fd closed, the info file untouched", async () => {
      const { lock } = fresh();
      writeFileSync(`${lock}.info`, "7 holder\n");
      const lk = makeFlockLock({ flock: () => -1, pid: 1, startTime: () => "x" });
      expect(await lk.take(lock)).toBe(false);
      expect(readFileSync(`${lock}.info`, "utf8")).toBe("7 holder\n");
    });
    // The real flock runs on the two systems the repo supports (macOS, and Linux where CI runs): the errno read is a different libc symbol on each.
    const FLOCK_OS = process.platform === "darwin" || process.platform === "linux";
    describe("held(): is another process holding the lock (OUP-700)", () => {
      test("a path that does not exist is not held, and is not created", async () => {
        const { d, lock } = fresh();
        const lk = makeFlockLock({ flock: () => EWOULDBLOCK, pid: 1, startTime: () => "x" });
        expect(await lk.held(lock)).toBe(false);
        expect(readdirSync(d)).toEqual([]);
      });
      test("only would-block is held: a refused shared non-blocking flock with EWOULDBLOCK is held; a granted one is not, and is unlocked again at once; any other error is unknown (it throws)", async () => {
        const { lock } = fresh();
        writeFileSync(lock, "");
        const seen: number[] = [];
        expect(await makeFlockLock({ flock: (_fd, op) => (seen.push(op), EWOULDBLOCK), pid: 1, startTime: () => "x" }).held(lock)).toBe(true);
        // EBADF 9, EINVAL 22, ENOLCK 77 (darwin) / 37 (linux), an unreadable errno -1: none of them says another process holds it.
        for (const err of [9, 22, 77, -1]) await expect(makeFlockLock({ flock: () => err, pid: 1, startTime: () => "x" }).held(lock)).rejects.toThrow(/flock error/);
        seen.length = 0;
        expect(await makeFlockLock({ flock: (_fd, op) => (seen.push(op), 0), pid: 1, startTime: () => "x" }).held(lock)).toBe(false);
        expect(seen).toEqual([1 | 4, 8]);
      });
      // A parent folder that cannot be searched makes the open fail with EACCES, which existsSync would have read as "no file": unknown, so it throws. Root searches any folder, so this
      // cannot be shown as root: it is skipped there, visibly (the runner lists it as skipped).
      test.skipIf(process.getuid?.() === 0)("a marker whose parent folder cannot be searched is unknown, not free and not held", async () => {
        const { d, lock } = fresh();
        const sub = join(d, "locked");
        mkdirSync(sub);
        const inner = join(sub, "brew-live.lock");
        writeFileSync(inner, "");
        chmodSync(sub, 0o000);
        try {
          await expect(makeFlockLock({ flock: () => 0, pid: 1, startTime: () => "x" }).held(inner)).rejects.toThrow(/open failed/);
        } finally {
          chmodSync(sub, 0o700);
        }
        expect(lock).toBeTruthy();
      });
      test("a path under a plain file (ENOTDIR) is unknown too, only a missing file is not held", async () => {
        const { d } = fresh();
        const file = join(d, "plain");
        writeFileSync(file, "");
        await expect(makeFlockLock({ flock: () => 0, pid: 1, startTime: () => "x" }).held(join(file, "brew-live.lock"))).rejects.toThrow(/open failed/);
      });
      test.if(FLOCK_OS)("real flock: held while another process holds it; a holder killed outright (crash) leaves no marker; a leftover info file naming a live pid is not one", async () => {
        const { d, lock } = fresh();
        const mod = join(import.meta.dir, "../../src/apply/owner-waiter.ts");
        const child = join(d, "child.ts");
        writeFileSync(child, `import { realTakeLock } from ${JSON.stringify(mod)};\nconst ok = await realTakeLock(${JSON.stringify(lock)});\nconsole.log(ok ? "took" : "refused");\nsetTimeout(() => process.exit(1), 60_000);\nawait new Promise(() => {});\n`);
        const probe = makeFlockLock({ flock: realFlock, pid: process.pid, startTime: () => "x" });
        const holder = Bun.spawn(["bun", child], { stdout: "pipe", stderr: "inherit" });
        try {
          const reader = holder.stdout.getReader();
          expect(new TextDecoder().decode((await reader.read()).value).trim()).toBe("took");
          expect(await probe.held(lock)).toBe(true);
        } finally {
          // The holder is this test's own child: killed outright whatever the probe did (a crash, not a release).
          holder.kill("SIGKILL");
          await holder.exited;
        }
        // The holder died without releasing: the kernel dropped the lock, whatever the leftover info file says. Its pid is rewritten to this live process's, as a reused pid would be.
        writeFileSync(`${lock}.info`, `${process.pid} ${psStartTime(process.pid) ?? "?"}\n`);
        expect(await probe.held(lock)).toBe(false);
        expect(await probe.take(lock)).toBe(true);
        expect(await makeFlockLock({ flock: realFlock, pid: 1, startTime: () => "x" }).held(lock)).toBe(true);
        await probe.release(lock);
      }, 30_000);
    });
    test.if(FLOCK_OS)("real flock across processes: refused while the holder lives, free once it exits without unlocking", async () => {
      const { d, lock } = fresh();
      const mod = join(import.meta.dir, "../../src/apply/owner-waiter.ts");
      const child = join(d, "child.ts");
      // Takes the lock, prints the answer; with "hold" it then waits to be killed, never releasing (a timer keeps it alive, and ends it after 60 s if the test run is itself killed: a program that only awaits a promise that never settles is ended by newer Bun).
      writeFileSync(child, `import { realTakeLock } from ${JSON.stringify(mod)};\nconst ok = await realTakeLock(${JSON.stringify(lock)});\nconsole.log(ok ? "took" : "refused");\nif (process.argv[2] === "hold") {\n  setTimeout(() => process.exit(1), 60_000);\n  await new Promise(() => {});\n}\nprocess.exit(0);\n`);
      const holder = Bun.spawn(["bun", child, "hold"], { stdout: "pipe", stderr: "inherit" });
      try {
        const reader = holder.stdout.getReader();
        const first = new TextDecoder().decode((await reader.read()).value);
        expect(first.trim()).toBe("took");
        const second = Bun.spawnSync(["bun", child]);
        expect(second.stdout.toString().trim()).toBe("refused");
      } finally {
        holder.kill("SIGKILL");
        await holder.exited;
      }
      const third = Bun.spawnSync(["bun", child]);
      expect(third.stdout.toString().trim()).toBe("took");
    }, 30_000); // three bun starts
  });
  describe("restartPlan: how an owner is restarted, decided and nothing run (OUP-695)", () => {
    const sys = () => item({ label: "sh.brew.svc", target: "system/sh.brew.svc" });
    const plan = (q: QueuedOwner, extra: Record<string, unknown> = {}, exists?: (p: string) => Promise<boolean>) => {
      const w = owEnv({});
      const env = exists ? { ...w.env, exists, spawnDetached: async () => 1 } : w.env;
      return ownerOps(env, { ...opts, ...extra } as never).restartPlan(q);
    };
    test("a user-domain job is a plain kickstart; a system one goes through sudo -n", async () => {
      expect(await plan(item())).toEqual({ how: "kickstart", steps: [["launchctl", "kickstart", "-k", "gui/501/org.example.svc"]], detached: false });
      expect((await plan(sys())).steps).toEqual([["sudo", "-n", "launchctl", "kickstart", "-k", "system/sh.brew.svc"]]);
    });
    test("the recorded bootstrap form is a bootout then a bootstrap, in order", async () => {
      const p = await plan({ ...sys(), restart: { bootstrap: "/Library/LaunchDaemons/sh.brew.svc.plist" } });
      expect(p.how).toBe("bootstrap");
      expect(p.steps).toEqual([["sudo", "-n", "launchctl", "bootout", "system/sh.brew.svc"], ["sudo", "-n", "launchctl", "bootstrap", "system", "/Library/LaunchDaemons/sh.brew.svc.plist"]]);
    });
    test("an argv restart is the entry's; a command job without one cannot run", async () => {
      expect(await plan({ ...sys(), restart: ["/opt/x/restart", "svc"] })).toEqual({ how: "entry", steps: [["/opt/x/restart", "svc"]], detached: false });
      expect(await plan({ ...item(), command: "svc*" })).toMatchObject({ how: "none", steps: [], why: "no restart argv" });
    });
    test("the helper's argv is the helper's, detached when listed so; its file missing is the kickstart fallback", async () => {
      const argv = ["/usr/bin/sudo", "-n", "/opt/h/helper", "svc"];
      const h = { restartHelper: { path: "/opt/h/helper", packages: ["svc"], detached: ["svc"] }, detachedLog: "/state.test/restart.log" };
      const present = await plan({ ...sys(), restart: argv }, h, async () => true);
      expect(present).toEqual({ how: "helper", steps: [argv], detached: true, log: "/state.test/restart.log" });
      const missing = await plan({ ...sys(), restart: argv }, h, async () => false);
      expect(missing).toMatchObject({ how: "helper-missing", helper: "/opt/h/helper", detached: false, steps: [["sudo", "-n", "launchctl", "kickstart", "-k", "system/sh.brew.svc"]] });
    });
  });
  test("review 1: launchd replaced the process during the idle wait: the new pid is checked again before the kickstart", async () => {
    const t = "gui/501/org.example.svc";
    // Still on the deleted keg: idle is waited for again, on the new pid.
    const a = owEnv({ printSeq: { [t]: ["20", "21"] }, kegOf: { "21": KEG } });
    a.queue(item());
    expect(await runOwnerWaiter(a.env, opts)).toBe(0);
    const kick = a.calls.indexOf(`launchctl kickstart -k ${t}`);
    const before = a.calls.slice(0, kick);
    expect(before.filter((c) => c.includes("-p 21 -iTCP")).length).toBeGreaterThan(0);
    expect(before.lastIndexOf(`launchctl print ${t}`)).toBeGreaterThan(before.findIndex((c) => c.includes("-p 21 -iTCP")));
    // On the new keg already: dropped, never kickstarted.
    const b = owEnv({ printSeq: { [t]: ["20", "21"] } });
    b.queue(item());
    expect(await runOwnerWaiter(b.env, opts)).toBe(0);
    expect(b.calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(b.outcome()).toEqual(["already on the new keg: org.example.svc"]);
  });
  test("an entry that expects a keg is not 'already' for a live pid on a third retained keg of the formula: it is restarted", async () => {
    // A scan-only holder of a removed check is queued with pid "?" on the record's keg and the keg the restart must reach; the live pid maps a retained keg that is neither.
    const THIRD = `${CELLAR}/bun/1.05`;
    const EXPECT = `${CELLAR}/bun/1.1`;
    const mk = (extra: Partial<QueuedOwner>) => {
      const w = owEnv({ printSeq: { "gui/501/org.example.svc": ["20", "20"] }, kegOf: { "20": THIRD, "30": EXPECT } });
      const dirs = new Set([THIRD, EXPECT]);
      w.env.isDir = async (p) => dirs.has(p);
      w.queue(item({ pid: "?", ...extra }));
      return w;
    };
    const w = mk({ expect: EXPECT });
    expect(await runOwnerWaiter(w.env, opts)).toBe(0);
    expect(w.calls.some((c) => c.includes("kickstart -k"))).toBe(true);
    expect(w.outcome().some((l) => l.startsWith("already"))).toBe(false);
    // Without an expected keg a pid on a keg still on disk is on "the new keg", as main reads it.
    const n = mk({});
    expect(await runOwnerWaiter(n.env, opts)).toBe(0);
    expect(n.outcome()).toEqual(["already on the new keg: org.example.svc"]);
  });
  test("review 2: health reads only the restarted pid's maps (lsof -a), never another process's deleted keg", async () => {
    const w = owEnv({ others: { "40": KEG } });
    w.queue(item());
    expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(0);
    expect(w.outcome()).toEqual(["restarted org.example.svc"]);
    expect(w.calls).toContain("/usr/sbin/lsof -nP -w -a -p 30 -d txt,mem");
  });
  test("a record left mid-restart for a job this host now leaves alone (the root-copy setting came after it): dropped with its own words (it had begun: the job may be unloaded), no rollback line, no failure, the queue goes on (OUP-711)", async () => {
    // Fails on: the restarting phase not asking leaveAlone (owner-waiter.ts): the next waiter printed a command that starts the old daemon and stopped the queue.
    const left = item({ label: "org.example.old", target: "gui/501/org.example.old" });
    const w = owEnv({ files: { [`${Q}/inprogress.json`]: JSON.stringify({ phase: "restarting", item: left, path: "/home.test/Library/LaunchAgents/org.example.old.plist" }) } });
    const other = item({ label: "org.example.z", target: "gui/501/org.example.z" });
    w.queue(other);
    const leaveAlone = (q: { label: string }) => (q.label === "org.example.old" ? q.label : undefined);
    expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0, leaveAlone })).toBe(0);
    expect(w.outcome()).toContain("org.example.old restart interrupted before this host moved to a root copy (the waiter stopped mid-restart), not retried: the job may be unloaded, check whether it is loaded");
    expect(w.outcome().some((l) => l.includes("rollback") || l.startsWith("FAILED"))).toBe(false);
    expect(w.files.has(`${Q}/failed`)).toBe(false);
    expect(w.files.has(`${Q}/inprogress.json`)).toBe(false);
    expect(w.calls.some((c) => c.includes("org.example.z") && c.includes("kickstart"))).toBe(true);
  });
  test("review 4: a waiter that dies mid-restart leaves a record; the next waiter marks it FAILED and never restarts it again", async () => {
    const w = owEnv({ kickThrows: true });
    w.queue(item());
    await expect(runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).rejects.toThrow("waiter killed mid-restart");
    expect(w.files.has(`${Q}/inprogress.json`)).toBe(true);
    // The next run queues it again (still stale); the next waiter finds the record first.
    const next = owEnv({ files: Object.fromEntries(w.files) });
    const other = item({ label: "org.example.z", target: "gui/501/org.example.z" });
    next.queue(item(), other);
    // re-review 2: as a failure on the normal path, the interrupted one stops the queue for this run;
    // the rest stay queued (the next run reports them waiting), nothing else is restarted.
    expect(await runOwnerWaiter(next.env, { ...opts, idleMs: 0 })).toBe(1);
    expect(next.calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(next.files.has(`${Q}/queue/${encodeURIComponent(other.target)}.json`)).toBe(true);
    expect(next.outcome()).toEqual(["FAILED: org.example.svc restart interrupted (the waiter stopped mid-restart) — rollback: launchctl bootout gui/501/org.example.svc && launchctl bootstrap gui/501 /home.test/Library/LaunchAgents/org.example.svc.plist"]);
    expect(next.files.get(`${Q}/failed`)).toBe("org.example.svc\n");
    expect(next.files.has(`${Q}/inprogress.json`)).toBe(false);
  });
  test("review 4: a waiter stopped before the restart (still waiting for idle) puts the job back, it is not a failure", async () => {
    const w = owEnv({ files: { [`${Q}/inprogress.json`]: JSON.stringify({ phase: "waiting", item: item() }) } });
    expect(await runOwnerWaiter(w.env, opts)).toBe(0);
    expect(w.files.has(`${Q}/failed`)).toBe(false);
    expect(w.outcome()).toEqual(["restarted org.example.svc"]);
  });
  test("review 7: work queued while the waiter is finding the queue empty is not stranded", async () => {
    // The apply run queues a job right as the waiter sees an empty queue; its own waiter exits on the lock.
    const hooked = owEnv({ lockSeq: [true, true], onEmptyQueue: () => hooked.queue(item()) });
    expect(await runOwnerWaiter(hooked.env, opts)).toBe(0);
    expect(hooked.calls).toContain("launchctl kickstart -k gui/501/org.example.svc");
    expect(hooked.outcome()).toEqual(["restarted org.example.svc"]);
  });
  describe("OUP-655: a root daemon's pid the update user cannot lsof is judged by tailscale status", () => {
    // Build 12-19 23:03: after a good restart through the helper, `lsof -p <root pid>` run as the update user exits 1 (lsof failed on pid 2428/53472) and the check rolled back.
    const TS_KEG = `${CELLAR}/tailscale/1.80.2`;
    const tsJob = (over: Partial<QueuedOwner> = {}) => item({ label: "sh.brew.tailscale", target: "system/sh.brew.tailscale", keg: TS_KEG, required: true, ...over });
    const rootPidEnv = (status: { rc: number; out: string; timedOut?: boolean }, keg?: string) => {
      const w = owEnv({ pids: { "system/sh.brew.tailscale": ["20", "30"] } });
      const exec = w.env.exec;
      w.env.exec = async (argv, o) => {
        if (argv[0] === "/usr/sbin/lsof" && argv.includes("-a") && argv.includes("txt,mem")) return { rc: 1, out: "", err: "" };
        if (argv[0] === "tailscale") return w.calls.push(argv.join(" ")), { ...status, err: "" };
        return exec(argv, o);
      };
      return { ...w, keg: keg ?? TS_KEG };
    };
    const status = (state: string) => ({ rc: 0, out: JSON.stringify({ BackendState: state, Self: { Online: true } }) });
    test("lsof exits 1 on the new pid, tailscale status says Running: the job is healthy", async () => {
      // Fails on: health() in owner-waiter.ts, which read an lsof that failed as "lsof failed on pid" for a root daemon and rolled the upgrade back.
      const w = rootPidEnv(status("Running"));
      const r = await ownerOps(w.env, opts).job(tsJob(), { ignoreFailed: true });
      expect(r.kind).toBe("restarted");
      expect(w.calls).toContain("tailscale status --json");
    });
    test("lsof exits 1 and tailscale does not say Running (Starting, NeedsLogin, a failed status, not JSON): the job is not healthy and says why", async () => {
      // Fails on: the status fallback accepting anything but BackendState Running with an exit 0.
      for (const st of [status("Starting"), status("NeedsLogin"), { rc: 1, out: "" }, { rc: 0, out: "not json" }, { rc: 0, out: "[]" }, { ...status("Running"), rc: 1 }, { ...status("Running"), timedOut: true }]) {
        const w = rootPidEnv(st);
        const r = await ownerOps(w.env, opts).job(tsJob(), { ignoreFailed: true });
        expect(r.kind).toBe("failed");
        expect(r.line).toContain("lsof failed on pid 30");
      }
    });
    test("a readable pid that still maps another keg is not helped by tailscale status", async () => {
      // Fails on: `stale === undefined` before the status fallback (owner-waiter.ts): an old-keg daemon was read as healthy because status said Running.
      const w = rootPidEnv(status("Running"));
      const exec = w.env.exec;
      w.env.exec = async (argv, o) => (argv[0] === "/usr/sbin/lsof" && argv.includes("-a") && argv.includes("txt,mem") ? { rc: 0, out: `COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n${`tailscaled ${argv[argv.indexOf("-p") + 1]} u txt REG 1,4 1 2 ${CELLAR}/tailscale/1.70.0/bin/tailscaled\n`}`, err: "" } : exec(argv, o));
      const r = await ownerOps(w.env, opts).job(tsJob(), { ignoreFailed: true });
      expect(r.kind).toBe("failed");
      expect(w.calls).not.toContain("tailscale status --json");
    });
    test("the status call is bounded by a timeout", async () => {
      // Fails on: the timeoutMs of the status call (owner-waiter.ts): production exec arms no timer without one, so a wedged daemon socket blocked the check for good.
      const w = rootPidEnv(status("Running"));
      const exec = w.env.exec;
      let seen: number | undefined;
      w.env.exec = async (argv, o) => {
        if (argv[0] === "tailscale") seen = o?.timeoutMs;
        return exec(argv, o);
      };
      await ownerOps(w.env, opts).job(tsJob(), { ignoreFailed: true });
      expect(seen).toBe(STATUS_TIMEOUT_MS);
    });
    // OUP-656: a queued restart (not a release check) also needs the daemon's own Version to be the release of the keg it expects.
    const OLD_KEG = `${CELLAR}/tailscale/1.79.0`;
    const NEW_KEG = `${CELLAR}/tailscale/1.80.2`;
    const queued = (over: Partial<QueuedOwner> = {}) => tsJob({ keg: OLD_KEG, expect: NEW_KEG, required: false, ...over });
    const withVersion = (v: unknown) => ({ rc: 0, out: JSON.stringify({ BackendState: "Running", Self: { Online: true }, ...(v === undefined ? {} : { Version: v }) }) });
    test("a queued restart: status Running and the expected Version (with the build suffix the daemon prints) is healthy", async () => {
      // Fails on: the version compare in tailscaleRunning (owner-waiter.ts): none, so this row pins the healthy side.
      const w = rootPidEnv(withVersion("1.80.2-t0a1b2c3d4"));
      const r = await ownerOps(w.env, opts).job(queued(), { ignoreFailed: true });
      expect(r.kind).toBe("restarted");
    });
    test("a queued restart: status Running but another Version, a missing one or one that is not a version string is not healthy", async () => {
      // Fails on: the version compare in tailscaleRunning (owner-waiter.ts): a daemon left on the old keg was read as restarted because status said Running.
      for (const st of [withVersion("1.79.0-t0a1b2c3d4"), withVersion(undefined), withVersion(""), withVersion(12), withVersion(null), withVersion("not a version")]) {
        const w = rootPidEnv(st);
        const r = await ownerOps(w.env, opts).job(queued(), { ignoreFailed: true });
        expect(r.kind).toBe("failed");
        expect(r.line).toContain("lsof failed on pid 30");
      }
    });
    test("each status call gets what is left of the health wait, and none is made once it is spent", async () => {
      // Fails on: `if (leftMs <= 0)` and the elapsed time in `left` (owner-waiter.ts): a call with a negative limit, or every call with the full limit.
      const w = rootPidEnv(status("Starting"));
      const exec = w.env.exec;
      const seen: (number | undefined)[] = [];
      w.env.exec = async (argv, o) => {
        if (argv[0] === "tailscale") seen.push(o?.timeoutMs);
        return exec(argv, o);
      };
      await ownerOps(w.env, opts).job(tsJob({ healthWithinSec: 5 }), { ignoreFailed: true });
      expect(seen.length).toBeGreaterThan(1);
      expect(seen[0]).toBe(5_000);
      for (let i = 1; i < seen.length; i++) expect(seen[i]!).toBeLessThan(seen[i - 1]!);
      expect(seen.every((t) => t! > 0 && t! <= 5_000)).toBe(true);
    });
    test("a queued restart with no expected keg, and a release check, keep the Running-only read", async () => {
      // Fails on: `!q.required && q.expect` before the version compare (owner-waiter.ts): a release check (the verify reads its version) or an entry without expect was refused.
      const a = rootPidEnv(withVersion("1.79.0"));
      expect((await ownerOps(a.env, opts).job(queued({ expect: undefined }), { ignoreFailed: true })).kind).toBe("restarted");
      const b = rootPidEnv(withVersion("1.79.0"));
      expect((await ownerOps(b.env, opts).job(queued({ required: true }), { ignoreFailed: true })).kind).toBe("restarted");
    });
    test("the status call is bounded by the time the health wait has left", async () => {
      // Fails on: the leftMs bound in tailscaleRunning (owner-waiter.ts): a 20 s status call overran healthWithinSec.
      const w = rootPidEnv(status("Running"));
      const exec = w.env.exec;
      const seen: (number | undefined)[] = [];
      w.env.exec = async (argv, o) => {
        if (argv[0] === "tailscale") seen.push(o?.timeoutMs);
        return exec(argv, o);
      };
      await ownerOps(w.env, opts).job(tsJob({ healthWithinSec: 5 }), { ignoreFailed: true });
      expect(seen).toEqual([5_000]);
    });
    test("another package whose lsof fails is not helped by tailscale status", async () => {
      // Fails on: the fallback applying to any keg, not only the tailscale rack.
      const w = rootPidEnv(status("Running"));
      const r = await ownerOps(w.env, opts).job(item({ required: true }), { ignoreFailed: true });
      expect(r.kind).toBe("failed");
      expect(w.calls).not.toContain("tailscale status --json");
    });
  });
  describe("review 8: a release check's owner health needs lsof's COMMAND header", () => {
    /** The per-pid maps lsof prints for the new pid: `out` replaces them (rc 0). */
    const perPid = (out: (pid: string) => string) => {
      const w = owEnv();
      const exec = w.env.exec;
      w.env.exec = async (argv, o) => (argv[0] === "/usr/sbin/lsof" && argv.includes("-a") && argv.includes("txt,mem") ? { rc: 0, out: out(argv[argv.indexOf("-p") + 1]!), err: "" } : exec(argv, o));
      return w;
    };
    const HEAD = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n";
    for (const [name, out] of [["malformed", () => "{garbage\n"], ["empty", () => ""]] as const) {
      test(`${name} rc-0 output is a failed scan: a required owner is never "restarted"`, async () => {
        const w = perPid(out);
        const r = await ownerOps(w.env, opts).job(item({ required: true }), { ignoreFailed: true });
        expect(r.kind).toBe("failed");
        expect(r.line).toContain("lsof failed on pid 30");
      });
    }
    test("headed output with the new keg only: a required owner restarts healthy", async () => {
      const w = perPid((pid) => `${HEAD}${maps(pid, `${CELLAR}/bun/1.1`)}`);
      expect((await ownerOps(w.env, opts).job(item({ required: true }), { ignoreFailed: true })).kind).toBe("restarted");
    });
  });
  describe("restart mode bootstrap: bootout then bootstrap, never kickstart -k", () => {
    const T = "system/org.example.model-server";
    const PLIST = "/Library/LaunchDaemons/org.example.model-server.plist";
    const svcctl = (over: Partial<QueuedOwner> = {}) => item({ label: "org.example.model-server", target: T, restart: { bootstrap: PLIST }, ...over });
    test("a system job: sudo -n launchctl bootout <target>, then sudo -n launchctl bootstrap system <plist>, then health", async () => {
      const w = owEnv({ pids: { [T]: ["20", "31"] } });
      w.queue(svcctl());
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(0);
      expect(w.calls.filter((c) => c.includes("launchctl b") || c.includes("kickstart"))).toEqual([`sudo -n launchctl bootout ${T}`, `sudo -n launchctl bootstrap system ${PLIST}`]);
      expect(w.outcome()).toEqual(["restarted org.example.model-server"]);
    });
    test("a gui job runs without sudo, in its gui domain", async () => {
      const g = "gui/501/org.example.svc";
      const w = owEnv();
      w.queue(item({ restart: { bootstrap: "/home.test/Library/LaunchAgents/org.example.svc.plist" } }));
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(0);
      expect(w.calls.filter((c) => c.includes("launchctl b"))).toEqual([`launchctl bootout ${g}`, "launchctl bootstrap gui/501 /home.test/Library/LaunchAgents/org.example.svc.plist"]);
    });
    test("a failed bootstrap is FAILED with the bootstrap-again note", async () => {
      const w = owEnv({ bootstrapRc: 5 });
      w.queue(svcctl());
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(1);
      expect(w.outcome()[0]).toBe(`FAILED: org.example.model-server restart failed (bootstrap rc 5) — bootstrap again: sudo launchctl bootstrap system ${PLIST}`);
      expect(w.files.get(`${Q}/failed`)).toBe("org.example.model-server\n");
    });
    test("with appendFile: a failed label is appended, never rewritten (a release check's inline restart shares the file)", async () => {
      const w = owEnv({ bootstrapRc: 5, files: { [`${Q}/failed`]: "org.example.other\n" } });
      const appended: string[] = [];
      w.env.appendFile = async (p, text) => void appended.push(`${p}:${text}`);
      w.queue(svcctl());
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(1);
      expect(appended).toEqual([`${Q}/failed:org.example.model-server\n`]);
      expect(w.files.get(`${Q}/failed`)).toBe("org.example.other\n");
    });
    test("healthWithinSec bounds the health wait (default 60 s)", async () => {
      const a = owEnv({ pids: { [T]: ["20", "20"] } });
      a.queue(svcctl({ healthWithinSec: 5 }));
      expect(await runOwnerWaiter(a.env, { ...opts, idleMs: 0 })).toBe(1);
      expect(a.clock()).toBeGreaterThanOrEqual(5_000);
      expect(a.clock()).toBeLessThan(10_000);
      const b = owEnv({ pids: { [T]: ["20", "20"] } });
      b.queue(svcctl());
      expect(await runOwnerWaiter(b.env, { ...opts, idleMs: 0 })).toBe(1);
      expect(b.clock()).toBeGreaterThanOrEqual(60_000);
      expect(b.clock()).toBeLessThan(65_000);
    }, ROW_TIMEOUT_MS);
  });
  describe("restart mode argv: the argv runs in place of kickstart or bootout+bootstrap, the rest unchanged", () => {
    const T = "system/org.example.host";
    const ARGV = ["/usr/bin/sudo", "-n", "/usr/local/sbin/restart-helper", "example-host"];
    const host = (over: Partial<QueuedOwner> = {}) => item({ label: "org.example.host", target: T, restart: [...ARGV], ...over });
    test("the argv runs as given (no sudo added), never launchctl kickstart, bootout or bootstrap, then health", async () => {
      const w = owEnv({ pids: { [T]: ["20", "31"] }, restartTarget: T });
      w.queue(host());
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(0);
      expect(w.calls).toContain(ARGV.join(" "));
      expect(w.calls.some((c) => c.includes("kickstart") || c.includes("launchctl boot"))).toBe(false);
      expect(w.outcome()).toEqual(["restarted org.example.host"]);
    });
    test("a non-zero exit: FAILED, its rollback line is the same argv, the label marked failed", async () => {
      const w = owEnv({ argvRc: 3, restartTarget: T });
      w.queue(host());
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(1);
      expect(w.outcome()[0]).toBe(`FAILED: org.example.host restart failed (restart rc 3) — rollback: ${JSON.stringify(ARGV)}`);
      expect(w.files.get(`${Q}/failed`)).toBe("org.example.host\n");
    });
    test("a timeout: FAILED", async () => {
      const w = owEnv({ argvTimedOut: true, restartTarget: T });
      w.queue(host());
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(1);
      expect(w.outcome()[0]).toStartWith("FAILED: org.example.host restart failed (restart timed out)");
    });
    test("a timeout whose process is still running (a root helper that ignored SIGTERM): a distinct held line naming the pid, still marked failed and the queue stopped", async () => {
      // A real process in its own group stands for the root helper oupdate could not kill.
      const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
      try {
        const w = owEnv({ argvTimedOut: true, argvTimedOutPid: child.pid, restartTarget: T });
        w.queue(host());
        expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(1);
        expect(w.outcome()[0]).toStartWith(`held: org.example.host restart still running after its time bound (pid ${child.pid})`);
        expect(w.outcome()[0]).toContain("FAILED");
        expect(w.outcome()[0]).toEndWith(`rollback: ${JSON.stringify(ARGV)}`);
        expect(w.files.get(`${Q}/failed`)).toBe("org.example.host\n");
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
    });
    test("a timeout whose process is gone by the grace: the plain restart timed out FAILED, as before", async () => {
      const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
      child.kill("SIGKILL");
      await child.exited;
      const w = owEnv({ argvTimedOut: true, argvTimedOutPid: child.pid, restartTarget: T });
      w.queue(host());
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(1);
      expect(w.outcome()[0]).toStartWith("FAILED: org.example.host restart failed (restart timed out)");
    });
    test("health is still checked after an argv restart that exits 0: the same pid is FAILED", async () => {
      const w = owEnv({ pids: { [T]: ["20", "20"] }, restartTarget: T });
      w.queue(host({ healthWithinSec: 5 }));
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(1);
      expect(w.outcome()[0]).toStartWith("FAILED: org.example.host not healthy after restart (state running, pid 20)");
    });
    test("a helper that never exits: ended by the restart bound (the waiter's own exec timeout), FAILED, the lock and record released", async () => {
      const w = owEnv({ restartTarget: T });
      w.queue(host({ restart: ["/opt/restart.test/hang"] }));
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0, restartTimeoutMs: 20 })).toBe(1);
      expect(w.outcome()[0]).toBe(`FAILED: org.example.host restart failed (restart timed out) — rollback: ["/opt/restart.test/hang"]`);
      expect(w.files.get(`${Q}/failed`)).toBe("org.example.host\n");
      expect(w.files.has(`${Q}/inprogress.json`)).toBe(false);
    });
    test("a \";\" in the argv is escaped in the rollback line (the summary parser splits on it)", async () => {
      const w = owEnv({ argvRc: 1, restartTarget: T });
      w.queue(host({ restart: ["/opt/restart.test/restart", "a;b"] }));
      await runOwnerWaiter(w.env, { ...opts, idleMs: 0 });
      expect(w.outcome()[0]).toEndWith(`rollback: ["/opt/restart.test/restart","a\\u003bb"]`);
    });
    test.each([["an empty array", []], ["a non-string entry", ["/usr/bin/sudo", 1]], ["an empty-string entry", ["/usr/bin/sudo", ""]]] as const)("a queue entry whose restart is %s is unreadable: never run", async (_n, restart) => {
      const w = owEnv({ restartTarget: T });
      w.queue(host({ restart: restart as never }));
      await runOwnerWaiter(w.env, { ...opts, idleMs: 0 });
      expect(w.calls.some((c) => c.startsWith("/usr/bin/sudo"))).toBe(false);
      expect(w.outcome()[0]).toStartWith("FAILED: unreadable queue entry");
    });
    test("with the config's staleOwners: the restart is the entry matching the label now, never the queue file's", async () => {
      const a = owEnv({ pids: { [T]: ["20", "31"] }, restartTarget: T });
      a.queue(host({ restart: ["/opt/restart.test/restart", "from-the-queue-file"] }));
      expect(await runOwnerWaiter(a.env, { ...opts, idleMs: 0, staleOwners: [{ match: "org.example.*", restart: [...ARGV] }] })).toBe(0);
      expect(a.calls).toContain(ARGV.join(" "));
      expect(a.calls.some((c) => c.includes("from-the-queue-file"))).toBe(false);
      const b = owEnv({ pids: { [T]: ["20", "31"] } });
      b.queue(host({ restart: [...ARGV] }));
      expect(await runOwnerWaiter(b.env, { ...opts, idleMs: 0, staleOwners: [{ match: "org.example.*" }] })).toBe(0);
      expect(b.calls).toContain(`sudo -n launchctl kickstart -k ${T}`);
      expect(b.calls.some((c) => c.startsWith("/usr/bin/sudo"))).toBe(false);
    });
    test("with staleOwners: a queued job no entry matches is not tried (dropped, no failed marker) and the queue goes on", async () => {
      const w = owEnv({ pids: { [T]: ["20", "31"] }, restartTarget: T });
      const kept = item();
      w.queue(host(), kept);
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0, staleOwners: [{ match: "org.example.svc" }] })).toBe(0);
      // The queue runs in file-name order (gui/... before system/...).
      expect(w.outcome()).toEqual(["restarted org.example.svc", "not tried: org.example.host (no longer in staleOwners)"]);
      expect(w.files.has(`${Q}/failed`)).toBe(false);
      expect(w.calls.some((c) => c.startsWith("/usr/bin/sudo") || c.includes(`kickstart -k ${T}`))).toBe(false);
    });
    test("with staleOwners: a release check's named owner (required) no entry matches keeps the kickstart default", async () => {
      const w = owEnv();
      // The restart method is the point here (the fixture's maps carry no lsof header, so a required job's strict health fails).
      await ownerOps(w.env, { ...opts, idleMs: 0, staleOwners: [], keepUnmatched: true }).job(host({ required: true, named: true }), { ignoreFailed: true });
      expect(w.calls).toContain(`sudo -n launchctl kickstart -k ${T}`);
      expect(w.calls.some((c) => c.startsWith("/usr/bin/sudo"))).toBe(false);
    });
    test("a release check's owner of a package apply.restartHelper lists is restarted by the helper, with its bound; an entry that says otherwise wins; another package keeps kickstart (OUP-645)", async () => {
      // Fails on: the restartHelper branch of derive in ownerOps (owner-waiter.ts): the plain sudo kickstart (no grant for the user running oupdate) used for a package the helper covers.
      const helper = { path: "/opt/helper.test/restart", packages: ["bun"], timeoutSec: 45 };
      const BREW = "system/sh.brew.bun";
      const brew = (over: Partial<QueuedOwner> = {}) => host({ label: "sh.brew.bun", target: BREW, required: true, named: true, restart: undefined, ...over });
      const w = owEnv({ pids: { [BREW]: ["20", "21"] } });
      await ownerOps(w.env, { ...opts, idleMs: 0, staleOwners: [], keepUnmatched: true, restartHelper: helper }).job(brew(), { ignoreFailed: true });
      expect(w.calls).toContain("/usr/bin/sudo -n /opt/helper.test/restart bun");
      expect(w.calls.some((c) => c.includes("kickstart"))).toBe(false);
      // Not named, no entry: the same for the formula's own label.
      const w2 = owEnv({ pids: { [BREW]: ["20", "21"] } });
      await ownerOps(w2.env, { ...opts, idleMs: 0, staleOwners: [], keepUnmatched: true, restartHelper: helper }).job(brew({ named: undefined }), { ignoreFailed: true });
      expect(w2.calls).toContain("/usr/bin/sudo -n /opt/helper.test/restart bun");
      // Another owner of the check (a label that is not the formula's own service) keeps its method: the helper restarts the formula's service, not this job.
      const wo = owEnv();
      await ownerOps(wo.env, { ...opts, idleMs: 0, staleOwners: [], keepUnmatched: true, restartHelper: helper }).job(host({ required: true, named: true }), { ignoreFailed: true });
      expect(wo.calls.some((c) => c.includes("/opt/helper.test"))).toBe(false);
      expect(wo.calls).toContain(`sudo -n launchctl kickstart -k ${T}`);
      // A staleOwners entry for the label says otherwise: its restart wins.
      const w3 = owEnv({ pids: { [BREW]: ["20", "21"] } });
      await ownerOps(w3.env, { ...opts, idleMs: 0, staleOwners: [{ match: "sh.brew.bun", restart: ["/opt/own.test/restart"] }], keepUnmatched: true, restartHelper: helper }).job(brew(), { ignoreFailed: true });
      expect(w3.calls).toContain("/opt/own.test/restart");
      expect(w3.calls.some((c) => c.startsWith("/usr/bin/sudo -n /opt/helper.test"))).toBe(false);
      // A package the helper does not list keeps the kickstart default; no helper at all too.
      const w4 = owEnv({ pids: { [BREW]: ["20", "21"] } });
      await ownerOps(w4.env, { ...opts, idleMs: 0, staleOwners: [], keepUnmatched: true, restartHelper: { ...helper, packages: ["other"] } }).job(brew(), { ignoreFailed: true });
      expect(w4.calls).toContain(`sudo -n launchctl kickstart -k ${BREW}`);
      // A job no entry matches, outside a release check (no keepUnmatched), keeps the kickstart default (the helper is not consulted for it).
      const w5 = owEnv({ pids: { [BREW]: ["20", "21"] } });
      await ownerOps(w5.env, { ...opts, idleMs: 0, staleOwners: [{ match: "other.*" }], restartHelper: helper }).job(brew(), { ignoreFailed: true });
      expect(w5.calls).toContain(`sudo -n launchctl kickstart -k ${BREW}`);
      expect(w5.calls.some((c) => c.startsWith("/usr/bin/sudo -n /opt/helper.test"))).toBe(false);
    });
    describe("the owner restart goes through apply.restartHelper when it covers the owner's package (OUP-685)", () => {
      const helper = { path: "/opt/helper.test/restart", packages: ["bun"] };
      const BREW = "system/sh.brew.bun";
      const brew = (over: Partial<QueuedOwner> = {}) => host({ label: "sh.brew.bun", target: BREW, restart: undefined, ...over });
      const withHelper = (present: boolean, s: Script = {}) => {
        const w = owEnv({ pids: { [BREW]: ["20", "21"] }, restartTarget: BREW, ...s });
        const inner = w.env.exec;
        w.env.exists = async (p) => present && p === helper.path;
        w.env.spawnDetached = async (argv) => {
          await inner(argv);
          w.calls.push(`DETACHED ${argv.join(" ")}`);
          return 1;
        };
        return w;
      };
      test("a staleOwners entry that names the label but no restart: the helper restarts it, never `sudo launchctl kickstart`", async () => {
        // Fails on: the matched-entry branch of derive in ownerOps (owner-waiter.ts): the plain sudo kickstart, which a host that allows only the helper refuses.
        const w = withHelper(true);
        await ownerOps(w.env, { ...opts, idleMs: 0, staleOwners: [{ match: "sh.brew.bun" }], restartHelper: helper }).job(brew(), { ignoreFailed: true });
        expect(w.calls).toContain("/usr/bin/sudo -n /opt/helper.test/restart bun");
        expect(w.calls.some((c) => c.includes("kickstart"))).toBe(false);
        expect(w.calls.some((c) => c.startsWith("DETACHED"))).toBe(false);
        // A health check follows the helper, as after any restart.
        expect(w.calls.findIndex((c) => c.startsWith("launchctl print"))).toBeGreaterThanOrEqual(0);
        expect(w.calls.at(-1)!.startsWith("/usr/bin/sudo")).toBe(false);
      });
      test("the helper's missing file: the kickstart stays the fallback", async () => {
        // Fails on: the exists check before the helper argv (owner-waiter.ts restartJob): a helper that is not there was run anyway.
        const w = withHelper(false);
        await ownerOps(w.env, { ...opts, idleMs: 0, staleOwners: [], keepUnmatched: true, restartHelper: helper }).job(brew({ required: true, named: true }), { ignoreFailed: true });
        expect(w.calls).toContain(`sudo -n launchctl kickstart -k ${BREW}`);
        expect(w.calls.some((c) => c.includes("/opt/helper.test"))).toBe(false);
      });
      test("a package the helper does not list: the kickstart, with the entry matched or not", async () => {
        const w = withHelper(true);
        await ownerOps(w.env, { ...opts, idleMs: 0, staleOwners: [{ match: "sh.brew.bun" }], restartHelper: { ...helper, packages: ["other"] } }).job(brew(), { ignoreFailed: true });
        expect(w.calls).toContain(`sudo -n launchctl kickstart -k ${BREW}`);
        expect(w.calls.some((c) => c.includes("/opt/helper.test"))).toBe(false);
      });
      test("a package listed in detached: the helper is started detached, then the same health check", async () => {
        // Fails on: the detached branch of restartJob (owner-waiter.ts): the helper was run in the foreground.
        const w = withHelper(true);
        await ownerOps(w.env, { ...opts, idleMs: 0, staleOwners: [{ match: "sh.brew.bun" }], restartHelper: { ...helper, detached: ["bun"] }, detachedLog: "/state.test/restart.log" }).job(brew(), { ignoreFailed: true });
        expect(w.calls).toContain("DETACHED /usr/bin/sudo -n /opt/helper.test/restart bun");
        expect(w.calls.filter((c) => c === "/usr/bin/sudo -n /opt/helper.test/restart bun")).toHaveLength(1);
        expect(w.calls.some((c) => c.includes("kickstart"))).toBe(false);
        expect(w.calls.lastIndexOf("launchctl print system/sh.brew.bun")).toBeGreaterThan(w.calls.indexOf("DETACHED /usr/bin/sudo -n /opt/helper.test/restart bun"));
      });
      test("a staleOwners entry with its own restart still wins over the helper", async () => {
        const w = withHelper(true);
        await ownerOps(w.env, { ...opts, idleMs: 0, staleOwners: [{ match: "sh.brew.bun", restart: ["/opt/own.test/restart"] }], restartHelper: helper }).job(brew(), { ignoreFailed: true });
        expect(w.calls).toContain("/opt/own.test/restart");
        expect(w.calls.some((c) => c.includes("/opt/helper.test"))).toBe(false);
      });
    });
    test("a failed restart is said as a failed restart, not as an unhealthy daemon; an unhealthy one after a good restart keeps the old words (OUP-644)", async () => {
      // Fails on: the restartFailed flag of finish (owner-waiter.ts): 'not healthy after restart (kickstart rc 1)' printed for a kickstart that never restarted anything.
      const w = owEnv({ kickRc: 1 });
      const r = await ownerOps(w.env, { ...opts, idleMs: 0, staleOwners: [], keepUnmatched: true }).job(host({ required: true, named: true, restart: undefined }), { ignoreFailed: true });
      expect(r.line).toContain("FAILED: org.example.host restart failed (kickstart rc 1)");
      expect(r.line).not.toContain("not healthy after restart");
    });
    test("a release check's other owner (found, not named) no entry matches: its recorded method runs (as on main), never kickstart, never dropped", async () => {
      const w = owEnv();
      const PL = "/Library/LaunchDaemons/org.example.host.plist";
      const r = await ownerOps(w.env, { ...opts, idleMs: 0, staleOwners: [], keepUnmatched: true }).job(host({ required: true, restart: { bootstrap: PL } }), { ignoreFailed: true });
      expect(r.line ?? "").not.toContain("not tried");
      expect(w.calls).toContain(`sudo -n launchctl bootstrap system ${PL}`);
      expect(w.calls.some((c) => c.includes("kickstart"))).toBe(false);
    });
    test("a release check's other owner no entry matches, its record holding an argv restart: the argv never runs, kickstart does (as on main)", async () => {
      const w = owEnv();
      await ownerOps(w.env, { ...opts, idleMs: 0, staleOwners: [], keepUnmatched: true }).job(host({ required: true, restart: [...ARGV] }), { ignoreFailed: true });
      expect(w.calls.some((c) => c.startsWith("/usr/bin/sudo"))).toBe(false);
      expect(w.calls).toContain(`sudo -n launchctl kickstart -k ${T}`);
    });
    test("a release check's other owner no entry matches, its record holding a relative argv0: never run (no PATH lookup), kickstart does", async () => {
      const w = owEnv();
      await ownerOps(w.env, { ...opts, idleMs: 0, staleOwners: [], keepUnmatched: true }).job(host({ required: true, restart: ["restart-helper", "x"] }), { ignoreFailed: true });
      expect(w.calls.some((c) => c.startsWith("restart-helper"))).toBe(false);
      expect(w.calls).toContain(`sudo -n launchctl kickstart -k ${T}`);
    });
    test("a release check's other owner no entry matches: a recorded restartTimeoutSec is never taken; a recorded bootstrap is", () => {
      const ops = ownerOps(owEnv().env, { ...opts, staleOwners: [], keepUnmatched: true });
      const PL = "/Library/LaunchDaemons/org.example.host.plist";
      const d = ops.derive(host({ required: true, restart: [...ARGV], restartTimeoutSec: 9 }));
      expect(d?.restart).toBeUndefined();
      expect(d?.restartTimeoutSec).toBeUndefined();
      const b = ops.derive(host({ required: true, restart: { bootstrap: PL }, restartTimeoutSec: 9 }));
      expect(b?.restart).toEqual({ bootstrap: PL });
      expect(b?.restartTimeoutSec).toBeUndefined();
    });
    test("a queue entry's named and required are never taken: a forged required job already on the new keg is not restarted", async () => {
      const w = owEnv({ pids: { [T]: ["31", "31"] }, restartTarget: T });
      w.queue(host({ required: true, named: true }));
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0, staleOwners: [{ match: "org.example.host", restart: [...ARGV] }] })).toBe(0);
      expect(w.outcome()).toEqual(["already on the new keg: org.example.host"]);
      expect(w.calls.some((c) => c.startsWith("/usr/bin/sudo"))).toBe(false);
    });
    test("a failed label with a newline and edge spaces reads back as that label and is not retried (OUP-288 1)", async () => {
      const label = "org.example.a\n b ";
      const TT = `gui/501/${label}`;
      const w = owEnv({ pids: { [TT]: ["20", "20"] } });
      w.queue(item({ label, target: TT }));
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(1);
      expect([...(await ownerWaiterReport(reportEnv(w.files), Q, true)).failed]).toContain(label);
      const again = await ownerOps(w.env, { ...opts, idleMs: 0, staleOwners: [] }).job(item({ label, target: TT }));
      expect(again.kind).toBe("skipped");
    });
    // A line is the label as written (as main read it), and a line that is a JSON string is also the label it quotes. So a raw legacy `"org.victim"`
    // is the label `"org.victim"` (as on main) and also fails `org.victim`: that restart is skipped, never one more retried.
    for (const raw of ['"abc"', '""', '"org.victim"']) {
      test(`a legacy raw failed line ${raw} still fails the label as written, and also the label it quotes (OUP-288 review)`, async () => {
        const failed = (await ownerWaiterReport(reportEnv(new Map([[`${Q}/failed`, `${raw}\n`]])), Q, true)).failed;
        expect(failed.has(raw)).toBe(true);
        expect(failed.has(JSON.parse(raw) as string)).toBe(true);
      });
    }
    // The file holds one line per label: a plain label as it is, any label a line would not read back to as a JSON string with C1 controls and U+2028/9
    // written as escapes (JSON.stringify keeps them raw). A flipped test in failedLine (empty, a control character, DEL, C1, U+2028/9, a lone surrogate,
    // an edge space or tab, a leading quote) writes the raw text and reads back wrong or not at all.
    const lines: [string, string][] = [
      ["org.example.plain", "org.example.plain"], ['"quoted', '"\\"quoted"'], ["org.\u001b[2Jx", '"org.\\u001b[2Jx"'], ["org.\u0000x", '"org.\\u0000x"'], ["org.\u007fx", '"org.\\u007fx"'],
      ["org.\u2028x", '"org.\\u2028x"'], ["org.\u2029x", '"org.\\u2029x"'], ["org.\u009dx", '"org.\\u009dx"'], ["org.\u0080x", '"org.\\u0080x"'], ["org.\ud800x", '"org.\\ud800x"'],
      ["org.\u{1F600}x", "org.\u{1F600}x"], [" lead", '" lead"'], ["trail ", '"trail "'], ["\ttab", '"\\ttab"'], ["org.a\r", '"org.a\\r"'],
    ];
    for (const [label, line] of lines) {
      test(`a failed label ${JSON.stringify(label)} is written as ${JSON.stringify(line)} and read back (OUP-288 review)`, async () => {
        // The target is made from the label (a queue entry whose target is not is unreadable); the file is written by name, as encodeURIComponent throws on a lone surrogate.
        const TT = `gui/501/${label}`;
        const w = owEnv({ pids: { [TT]: ["20", "20"] } });
        w.files.set(`${Q}/queue/q.json`, JSON.stringify(item({ label, target: TT })));
        expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(1);
        const file = w.files.get(`${Q}/failed`)!;
        expect(file).toBe(`${line}\n`);
        expect(file).not.toMatch(/[\u0080-\u009f\u2028\u2029]/);
        expect((await ownerWaiterReport(reportEnv(w.files), Q, true)).failed.has(label)).toBe(true);
        // read again by a second job: not retried (the label is found, whatever bytes the file went through)
        const again = await ownerOps(w.env, { ...opts, idleMs: 0, staleOwners: [] }).job(item({ label, target: TT }));
        expect(again.kind).toBe("skipped");
      });
    }
    test("an empty label is written as \"\" once, and read back (the empty line was dropped and appended every run) (OUP-288 review)", async () => {
      const w = owEnv();
      const ops = ownerOps(w.env, { ...opts, staleOwners: [] });
      await ops.markFailed("");
      await ops.markFailed("");
      expect(w.files.get(`${Q}/failed`)).toBe('""\n');
      expect((await ownerWaiterReport(reportEnv(w.files), Q, true)).failed.has("")).toBe(true);
    });
    // The held-busy outcome line: the label shown with the same escapes, and read back whole by the report.
    for (const label of ["org.\u2028x", "org.\u2029x", "org.\ud800x", "org.\u009dx"]) {
      test(`a busy label ${JSON.stringify(label)} is escaped in its outcome line and read back whole (OUP-288 review)`, async () => {
        const w = owEnv({ probeRc: [1] });
        w.files.set(`${Q}/queue/q.json`, JSON.stringify(item({ label, target: `gui/501/${label}`, probe: ["/opt/svc.test/idle"] })));
        expect(await runOwnerWaiter(w.env, { ...opts, busyBoundMs: 30_000, idleMs: 10_000 })).toBe(0);
        const [line] = w.outcome();
        expect(line).not.toMatch(/[\u0080-\u009f\u2028\u2029]/);
        expect(line).toStartWith("held: busy org.");
        expect((await ownerWaiterReport(w.env, Q, true)).busy.has(label)).toBe(true);
      });
    }
    test("a damaged in-progress record whose label is not a string is reported and removed, never crashing the waiter (OUP-288 review)", async () => {
      const w = owEnv({ files: { [`${Q}/inprogress.json`]: JSON.stringify({ phase: "restarting", item: { label: 1, target: "system/x" } }) } });
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(0);
      expect(w.files.has(`${Q}/inprogress.json`)).toBe(false);
      expect(w.outcome()).toEqual(["FAILED: unreadable in-progress record of a stopped owner restart waiter"]);
      expect(w.files.has(`${Q}/failed`)).toBe(false);
    });
    test("with appendFile: a label a line cannot hold is appended as its JSON string (OUP-288 review)", async () => {
      const label = "org.example.a\n b ";
      const TT = `gui/501/${label}`;
      const w = owEnv({ pids: { [TT]: ["20", "20"] } });
      const appended: string[] = [];
      w.env.appendFile = async (p, text) => void appended.push(`${p}:${text}`);
      w.queue(item({ label, target: TT }));
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(1);
      expect(appended).toEqual([`${Q}/failed:${JSON.stringify(label)}\n`]);
    });
    test("a queue entry whose recorded restart argv holds more than 64 entries is still read: the job runs the config's argv (OUP-288 review)", async () => {
      const w = owEnv({ pids: { [T]: ["31", "31"] }, restartTarget: T });
      w.queue(host({ restart: ["/usr/local/sbin/x", ...Array.from({ length: 64 }, (_, i) => `a${i}`)] }));
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0, staleOwners: [{ match: "org.example.host", restart: [...ARGV] }] })).toBe(0);
      expect(w.outcome()).toEqual(["already on the new keg: org.example.host"]);
    });
    test("a failed file written before labels were escaped is read line by line as written, a backslash included (OUP-288 4)", async () => {
      const files = new Map([[`${Q}/failed`, "org.example.old\\nname\n  org.example.sp  \n"]]);
      expect([...(await ownerWaiterReport(reportEnv(files), Q, true)).failed]).toEqual(["org.example.old\\nname", "org.example.sp"]);
    });
    test("a busy line of an older waiter with a literal backslash is read both as written and as shown (OUP-288 4)", async () => {
      const files = new Map([outcomeFile(1, "held: busy org.example.old\\nname (busy past 1 min)")]);
      const busy = [...(await ownerWaiterReport(reportEnv(files), Q, true)).busy];
      expect(busy).toContain("org.example.old\\nname");
      expect(busy).toContain("org.example.old\nname");
    });
    test("a busy label with a space is read whole, and its first word is still counted as on main (OUP-288 5)", async () => {
      const files = new Map([outcomeFile(1, "held: busy org.example.my svc (busy past 120 min)")]);
      const busy = [...(await ownerWaiterReport(reportEnv(files), Q, true)).busy];
      expect(busy).toContain("org.example.my svc");
      expect(busy).toContain("org.example.my");
    });
    test("a release check's other owner no entry matches: a recorded probe argv is dropped, as on main (OUP-288 3)", () => {
      const ops = ownerOps(owEnv().env, { ...opts, staleOwners: [], keepUnmatched: true });
      const d = ops.derive(host({ required: true, probe: ["/opt/probe.test/idle", "--x"], restart: { bootstrap: "/Library/LaunchDaemons/org.example.host.plist" } }));
      expect(d?.probe).toBeUndefined();
      expect(d?.restart).toEqual({ bootstrap: "/Library/LaunchDaemons/org.example.host.plist" });
    });
    test("a label with a newline, ESC or \";\" is escaped in its outcome line", async () => {
      const w = owEnv({ pids: { [T]: ["20", "31"] }, restartTarget: T });
      const label = "org.example.host\n\u001b[2Jx;y";
      w.queue(host({ label, target: `system/${label}` }));
      await runOwnerWaiter(w.env, { ...opts, idleMs: 0, staleOwners: [] });
      expect(w.outcome()).toEqual(["not tried: org.example.host\\n\\u001b[2Jx\\u003by (no longer in staleOwners)"]);
    });
    test("the idle probe is log-only (only its exit code is read): the last 1 MiB, never stopped for size", async () => {
      const asked: { line: string; maxBytes?: number; tail?: boolean }[] = [];
      const w = owEnv({ probeRc: [1], asked });
      w.queue(item({ label: "org.example.p", target: "gui/501/org.example.p", probe: ["/opt/svc.test/idle"] }));
      await runOwnerWaiter(w.env, { ...opts, busyBoundMs: 30_000, idleMs: 10_000 });
      const a = asked.find((x) => x.line === "/opt/svc.test/idle");
      expect({ maxBytes: a?.maxBytes, tail: a?.tail }).toEqual({ maxBytes: 1024 * 1024, tail: true });
    });
    test("a busy label with \";\" is escaped in its held line and read back raw by the report: it stays busy", async () => {
      const L = "org.example;x";
      const w = owEnv({ probeRc: [1] });
      w.queue(item({ label: L, target: `gui/501/${L}`, probe: ["/opt/svc.test/idle"] }));
      expect(await runOwnerWaiter(w.env, { ...opts, busyBoundMs: 30_000, idleMs: 10_000 })).toBe(0);
      expect(w.outcome()).toEqual(["held: busy org.example\\u003bx (busy past 1 min)"]);
      // The label as shown is also kept: a line an older waiter wrote raw reads either way (a superset of what main read).
      expect([...(await ownerWaiterReport(w.env, Q, true)).busy].sort()).toEqual([L, "org.example\\u003bx"].sort());
    });
    test("a FAILED line escapes the label and the launchctl rollback's target; the failed note escapes it too", async () => {
      const L = "org.example.h;x\n";
      const TT = `gui/501/${L}`;
      const w = owEnv({ pids: { [TT]: ["20", "20"] } });
      w.queue(item({ label: L, target: TT }));
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(1);
      const line = w.outcome()[0]!;
      expect(line).toStartWith("FAILED: org.example.h\\u003bx\\n not healthy after restart");
      expect(line).toContain("launchctl bootout gui/501/org.example.h\\u003bx\\n");
      expect(line).not.toContain(";");
      expect(line).not.toContain("\n");
      expect((await ownerWaiterReport(w.env, Q, true)).note).toContain(" org.example.h\\u003bx\\n — not retried");
    });
    test("a queue entry's forged named:true is never taken: an unmatched queued label is not tried, never kickstarted", async () => {
      const w = owEnv({ pids: { [T]: ["20", "31"] }, restartTarget: T });
      w.queue(host({ named: true, restart: "kickstart" }));
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0, staleOwners: [] })).toBe(0);
      expect(w.outcome()).toEqual(["not tried: org.example.host (no longer in staleOwners)"]);
      expect(w.calls.some((c) => c.includes("kickstart"))).toBe(false);
    });
    test("with staleOwners: every owner field comes from the matching entry (probe, health window, restart), none from the queue file", async () => {
      const w = owEnv({ pids: { [T]: ["20", "31"] }, restartTarget: T });
      w.queue(host({ probe: ["/opt/queue.test/probe"], restart: "kickstart", healthWithinSec: 999 }));
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0, staleOwners: [{ match: "org.example.host", probe: ["/opt/svc.test/idle"], restart: [...ARGV] }] })).toBe(0);
      expect(w.calls).toContain("/opt/svc.test/idle");
      expect(w.calls.some((c) => c.startsWith("/opt/queue.test/probe"))).toBe(false);
      expect(w.calls).toContain(ARGV.join(" "));
      expect(w.calls.some((c) => c.includes("kickstart"))).toBe(false);
    });
    test("a waiter killed mid-restart records the job it ran (config argv, queue kickstart): recovery names the argv", async () => {
      const w = owEnv({ argvThrows: true, restartTarget: T });
      w.queue(host({ restart: "kickstart" }));
      const so = [{ match: "org.example.host", restart: [...ARGV] }];
      await expect(runOwnerWaiter(w.env, { ...opts, idleMs: 0, staleOwners: so })).rejects.toThrow("waiter killed mid-restart");
      const next = owEnv({ files: Object.fromEntries(w.files) });
      expect(await runOwnerWaiter(next.env, { ...opts, idleMs: 0, staleOwners: so })).toBe(1);
      expect(next.outcome()).toEqual([`FAILED: org.example.host restart interrupted (the waiter stopped mid-restart) — rollback: ${JSON.stringify(ARGV)}`]);
    });
    test("the argv restart is log-only (its output is not read): the last 1 MiB, never stopped for size", async () => {
      const asked: { line: string; maxBytes?: number; tail?: boolean }[] = [];
      const w = owEnv({ pids: { [T]: ["20", "31"] }, restartTarget: T, asked });
      w.queue(host());
      await runOwnerWaiter(w.env, { ...opts, idleMs: 0 });
      const a = asked.find((x) => x.line === ARGV.join(" "));
      expect({ maxBytes: a?.maxBytes, tail: a?.tail }).toEqual({ maxBytes: 1024 * 1024, tail: true });
    });
    test("restartTimeoutSec bounds the argv restart (in place of the 120 s default)", async () => {
      const seen: (number | undefined)[] = [];
      const w = owEnv({ restartTarget: T, hangTimeouts: seen });
      w.queue(host());
      await runOwnerWaiter(w.env, { ...opts, idleMs: 0, staleOwners: [{ match: "org.example.host", restart: ["/opt/restart.test/hang"], restartTimeoutSec: 1 }] });
      expect(seen).toEqual([1000]);
      expect(w.outcome()[0]).toStartWith("FAILED: org.example.host restart failed (restart timed out)");
    });
    test("a queue entry whose argv restart is not an absolute argv is unreadable: never run", async () => {
      const w = owEnv({ restartTarget: T });
      w.queue(host({ restart: ["restart-helper", "x"] }));
      // The entry is dropped and reported; the waiter goes on (and exits 0 with nothing left), as for any unreadable entry.
      await runOwnerWaiter(w.env, { ...opts, idleMs: 0 });
      expect(w.calls.some((c) => c.startsWith("restart-helper"))).toBe(false);
      expect(w.outcome()[0]).toStartWith("FAILED: unreadable queue entry");
    });
  });
  test("another waiter holds the lock: nothing runs, the queue is kept", async () => {
    const w = owEnv({ lockHeld: true });
    w.queue(item());
    expect(await runOwnerWaiter(w.env, opts)).toBe(0);
    expect(w.calls).toEqual([]);
    expect(w.files.size).toBe(1);
  });
  test("default probe: waits for 60 s with no ESTABLISHED TCP, then kickstarts the gui job and checks it is healthy", async () => {
    const w = owEnv({ busy: [true, true, false] });
    w.queue(item());
    expect(await runOwnerWaiter(w.env, opts)).toBe(0);
    expect(w.outcome()).toEqual(["restarted org.example.svc"]);
    const kick = w.calls.indexOf("launchctl kickstart -k gui/501/org.example.svc");
    expect(kick).toBeGreaterThan(0);
    // Idle sampled for the full minute before the kickstart.
    expect(w.calls.slice(0, kick).filter((c) => c.includes("ESTABLISHED")).length).toBeGreaterThanOrEqual(2 + 60_000 / 3_000);
    expect(w.clock()).toBeGreaterThanOrEqual(60_000);
    expect(w.calls.slice(kick)).toContain("/usr/sbin/lsof -nP -w -a -p 30 -d txt,mem");
    expect(w.calls.some((c) => c.startsWith("sudo"))).toBe(false);
    expect(w.released()).toBe(true);
    expect([...w.files.keys()].filter((k) => k.includes("/queue/"))).toEqual([]);
  });
  test("a probe argv decides idle; a system job is kickstarted through sudo -n; the health URL is checked", async () => {
    const t = "system/org.example.svc";
    const w = owEnv({ probeRc: [1, 1, 0], pids: { [t]: ["20", "31"] } });
    w.queue(item({ target: t, probe: ["/opt/svc.test/idle"], health: "http://127.0.0.1:8080/health" }));
    expect(await runOwnerWaiter(w.env, opts)).toBe(0);
    expect(w.calls.filter((c) => c === "/opt/svc.test/idle")).toHaveLength(3);
    expect(w.calls.some((c) => c.includes("ESTABLISHED"))).toBe(false);
    expect(w.calls).toContain(`sudo -n launchctl kickstart -k ${t}`);
    expect(w.calls).toContain("GET http://127.0.0.1:8080/health");
    expect(w.outcome()).toEqual(["restarted org.example.svc"]);
  });
  test("busy past the bound is held, never restarted; the next job still goes", async () => {
    const w = owEnv({ probeRc: [1] });
    w.queue(item({ probe: ["/opt/svc.test/idle"] }), item({ label: "org.example.z", target: "gui/501/org.example.z" }));
    expect(await runOwnerWaiter(w.env, { ...opts, busyBoundMs: 30_000, idleMs: 10_000 })).toBe(0);
    expect(w.calls).not.toContain("launchctl kickstart -k gui/501/org.example.svc");
    expect(w.calls).toContain("launchctl kickstart -k gui/501/org.example.z");
    expect(w.outcome()).toEqual(["held: busy org.example.svc (busy past 1 min)", "restarted org.example.z"]);
  });
  test("not healthy after the restart: FAILED with the bootout/bootstrap rollback, the label marked failed, the queue stopped", async () => {
    // The pid never changes: the restart did not take.
    const w = owEnv({ pids: { "gui/501/org.example.svc": ["20", "20"] } });
    w.queue(item(), item({ label: "org.example.z", target: "gui/501/org.example.z" }));
    expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(1);
    // No ";" in an outcome: the summary's parser splits the brew line there, and a part starting "FAILED:" reads as failed packages.
    expect(w.outcome()[0]).toBe("FAILED: org.example.svc not healthy after restart (state running, pid 20) — rollback: launchctl bootout gui/501/org.example.svc && launchctl bootstrap gui/501 /home.test/Library/LaunchAgents/org.example.svc.plist");
    expect(w.outcome()[1]).toBe("not tried: org.example.z (queue stopped after org.example.svc failed)");
    expect(w.files.get(`${Q}/failed`)).toBe("org.example.svc\n");
    expect(w.calls).not.toContain("launchctl kickstart -k gui/501/org.example.z");
    expect([...w.files.keys()].filter((k) => k.includes("/queue/"))).toEqual([]);
    expect(w.released()).toBe(true);
  });
  test("a damaged queue entry (a field of the wrong type, a target that is not the label's) is an unreadable entry, never a throw or a restart", async () => {
    const bad = [
      { ...item(), label: { toString: 0 }, target: "gui/501/x" },
      item({ keg: 1 as unknown as string }),
      item({ restart: null as unknown as undefined }),
      item({ target: "gui/501/org.example.other" }),
      item({ target: "gui/501/org.example.svc/x" }),
      item({ probe: [1] as unknown as string[] }),
      item({ healthWithinSec: "9" as unknown as number }),
    ];
    for (const q of bad) {
      const w = owEnv();
      w.files.set(`${Q}/queue/a.json`, JSON.stringify(q));
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(0);
      expect(w.outcome()).toEqual(["FAILED: unreadable queue entry a.json"]);
      expect(w.calls).toEqual([]);
      expect(w.files.has(`${Q}/queue/a.json`)).toBe(false);
    }
  });
  test("a damaged in-progress record with no usable label is an unreadable record: removed, no throw, nothing restarted", async () => {
    for (const rec of [
      { phase: "restarting", item: { ...item(), label: "" } },
      { phase: "bogus", item: item() },
      { phase: "waiting", item: item(), path: 5 },
    ]) {
      const w = owEnv({ files: { [`${Q}/inprogress.json`]: JSON.stringify(rec) } });
      expect(await runOwnerWaiter(w.env, opts)).toBe(0);
      expect(w.outcome()).toEqual(["FAILED: unreadable in-progress record of a stopped owner restart waiter"]);
      expect(w.files.has(`${Q}/inprogress.json`)).toBe(false);
      expect(w.calls).toEqual([]);
    }
  });
  test("a restarting record with a good label but a damaged field stops the queue and marks the label failed, never run again", async () => {
    for (const rec of [
      { phase: "restarting", item: { ...item(), keg: 1 } },
      { phase: "restarting", item: item({ restart: null as unknown as undefined }) },
    ]) {
      const w = owEnv({ files: { [`${Q}/inprogress.json`]: JSON.stringify(rec) } });
      w.queue(item());
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(1);
      expect(w.files.get(`${Q}/failed`)).toBe("org.example.svc\n");
      expect(w.outcome()[0]).toStartWith("FAILED: org.example.svc restart interrupted");
      expect(w.outcome()[0]).not.toContain("rollback");
      expect(w.files.has(`${Q}/inprogress.json`)).toBe(false);
      expect([...w.files.keys()].filter((k) => k.includes("/queue/")).length).toBe(1);
      expect(w.calls).toEqual([]);
    }
  });
  test("a failed file whose last line has no newline keeps its labels apart (append and rewrite)", async () => {
    for (const viaAppend of [true, false]) {
      const w = owEnv({ pids: { "gui/501/org.example.svc": ["20", "20"] }, files: { [`${Q}/failed`]: "org.a" } });
      if (viaAppend) w.env.appendFile = async (p, text) => void w.files.set(p, (w.files.get(p) ?? "") + text);
      w.queue(item());
      expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(1);
      expect(w.files.get(`${Q}/failed`)).toBe("org.a\norg.example.svc\n");
    }
  });
  test("a recorded argv with C1 controls is escaped in the interrupted-restart note, and the log shows the label escaped", async () => {
    const argv = ["/opt/restart.test/restart", "a\u009d0;b\u007f"];
    const w = owEnv({ files: { [`${Q}/inprogress.json`]: JSON.stringify({ phase: "restarting", item: item({ restart: argv }) }) } });
    expect(await runOwnerWaiter(w.env, opts)).toBe(1);
    expect(w.outcome()).toEqual([`FAILED: org.example.svc restart interrupted (the waiter stopped mid-restart) — rollback: ["/opt/restart.test/restart","a\\u009d0\\u003bb\\u007f"]`]);
    const e = owEnv();
    e.queue(item({ label: "org.\u001b[2Jx", target: "gui/501/org.\u001b[2Jx" }));
    await runOwnerWaiter(e.env, { ...opts, idleMs: 0 });
    expect(e.logs.some((l) => l.includes("\u001b"))).toBe(false);
    expect(e.logs).toContain("org.\\u001b[2Jx: waiting for idle (pid 20)");
  });
  test("the report escapes raw control characters of legacy outcome lines and keeps a busy line with an empty label from naming '(busy'", async () => {
    const files = new Map([
      outcomeFile(1, "held: busy org.\u009b31mx (busy past 120 min)"),
      outcomeFile(2, "restarted a b\u001b[2J\u007f"),
      outcomeFile(3, "held: busy  (busy past 120 min)"),
    ]);
    const r = await ownerWaiterReport(reportEnv(files), Q, false);
    expect(r.note).toBe("owner restart waiter: held: busy org.\\u009b31mx (busy past 120 min), restarted a\\u2028b\\u001b[2J\\u007f, held: busy  (busy past 120 min)");
    expect(r.busy.has("(busy")).toBe(false);
    expect(r.busy.has("org.\u009b31mx")).toBe(true);
  });
  test("a long outcome set and a long failed file are read to a cap: the report keeps 200 lines, the waiter holds every restart", async () => {
    const files = new Map<string, string>();
    for (let i = 1; i <= 300; i++) files.set(...outcomeFile(i, `restarted s${i}`));
    const r = await ownerWaiterReport(reportEnv(files), Q, false);
    expect(r.note.match(/restarted s\d+/g)!.length).toBe(200);
    expect(r.note).toEndWith("(more not shown)");
    const many = Array.from({ length: 20_001 }, (_, i) => `org.l${i}`).join("\n");
    const rf = await ownerWaiterReport(reportEnv(new Map([[`${Q}/failed`, many]])), Q, true);
    expect(rf.note).toContain("failed file is over 20000 lines");
    expect(rf.failed.size).toBe(20_000);
    const w = owEnv({ files: { [`${Q}/failed`]: many } });
    w.queue(item());
    expect(await runOwnerWaiter(w.env, { ...opts, idleMs: 0 })).toBe(0);
    expect(w.outcome()).toEqual(["not tried: org.example.svc (an earlier restart of it failed)"]);
    expect(w.calls).toEqual([]);
  });
  test("a report past its line cap keeps the files it did not read, and the unread rest of a cut file", async () => {
    const files = new Map<string, string>();
    files.set(...outcomeFile(1, Array.from({ length: 150 }, (_, i) => `restarted a${i}`).join("\n")));
    files.set(...outcomeFile(2, Array.from({ length: 100 }, (_, i) => `restarted b${i}`).join("\n")));
    files.set(...outcomeFile(3, "FAILED: org.x restart interrupted — rollback: [\"/r\"]"));
    const env = { ...reportEnv(files), writeFile: async (p: string, t: string) => void files.set(p, t) };
    const r = await ownerWaiterReport(env, Q, false);
    expect(r.note.match(/restarted [ab]\d+/g)!.length).toBe(200);
    expect(r.note).toEndWith("(more not shown)");
    expect(files.has(outcomeFile(1, "")[0])).toBe(false);
    expect(files.get(outcomeFile(2, "")[0])!.split("\n").filter(Boolean)).toEqual(Array.from({ length: 50 }, (_, i) => `restarted b${50 + i}`));
    expect(files.get(outcomeFile(3, "")[0])).toContain("FAILED: org.x");
    const r2 = await ownerWaiterReport(env, Q, false);
    expect(r2.note).toContain("restarted b99, FAILED: org.x restart interrupted");
    expect(files.size).toBe(0);
    // a dry run removes and writes nothing
    const d = new Map([outcomeFile(1, Array.from({ length: 250 }, (_, i) => `restarted c${i}`).join("\n"))]);
    await ownerWaiterReport({ ...reportEnv(d), writeFile: async (p: string, t: string) => void d.set(p, t) }, Q, true);
    expect(d.get(outcomeFile(1, "")[0])!.split("\n").length).toBe(251);
  });
  test("a file over the parse cap is parsed to the cap and its rest kept; the failed-file cap ignores a trailing newline", async () => {
    const line = `restarted ${"x".repeat(990)}`;
    const files = new Map([outcomeFile(1, Array.from({ length: 100 }, () => line).join("\n"))]);
    const env = { ...reportEnv(files), writeFile: async (p: string, t: string) => void files.set(p, t) };
    const r = await ownerWaiterReport(env, Q, false);
    const shownN = r.note.match(/restarted x+/g)!.length;
    expect(shownN).toBeGreaterThan(60);
    expect(shownN).toBeLessThan(70);
    expect(files.get(outcomeFile(1, "")[0])!.split("\n").filter(Boolean).length).toBe(100 - shownN);
    const exact = Array.from({ length: 20_000 }, (_, i) => `org.l${i}`).join("\n");
    const a = await ownerWaiterReport(reportEnv(new Map([[`${Q}/failed`, `${exact}\n`]])), Q, true);
    expect(a.note).not.toContain("over 20000 lines");
    expect(a.failed.size).toBe(20_000);
    const b = await ownerWaiterReport(reportEnv(new Map([[`${Q}/failed`, `${exact}\norg.more\n`]])), Q, true);
    expect(b.note).toContain("over 20000 lines");
  });
  test("an unreadable queue entry's file name is escaped in the outcome line", async () => {
    const w = owEnv();
    w.files.set(`${Q}/queue/a\u001b[2J.json`, "{}");
    await runOwnerWaiter(w.env, { ...opts, idleMs: 0 });
    expect(w.outcome()).toEqual(["FAILED: unreadable queue entry a\\u001b[2J.json"]);
  });
  test("the launchd state, the health URL and the expected keg are escaped in the health failure", async () => {
    const a = owEnv({ stateAfter: "run\u001b[2J" });
    a.queue(item());
    expect(await runOwnerWaiter(a.env, { ...opts, idleMs: 0 })).toBe(1);
    expect(a.outcome()[0]).toStartWith("FAILED: org.example.svc not healthy after restart (state run\\u001b[2J, pid 30)");
    const b = owEnv({ http: 503 });
    b.queue(item({ health: "http://127.0.0.1:8080/h\u001b[2J" }));
    expect(await runOwnerWaiter(b.env, { ...opts, idleMs: 0 })).toBe(1);
    expect(b.outcome()[0]).toStartWith("FAILED: org.example.svc not healthy after restart (health http://127.0.0.1:8080/h\\u001b[2J answered 503)");
    const EXPECT = `${CELLAR}/bun/1.1\u001b[2J`;
    const THIRD = `${CELLAR}/bun/1.05`;
    const c = owEnv({ kegOf: { "30": THIRD } });
    c.env.isDir = async () => true;
    c.queue(item({ expect: EXPECT }));
    expect(await runOwnerWaiter(c.env, { ...opts, idleMs: 0 })).toBe(1);
    expect(c.outcome()[0]).toContain("a keg other than ");
    expect(c.outcome()[0]).toContain("\\u001b[2J");
    expect(c.outcome()[0]).not.toContain("\u001b");
  });
  test("a label that reads as the failed-file cap marker is not the cap marker", async () => {
    const r = await ownerWaiterReport(reportEnv(new Map([[`${Q}/failed`, "\u0000failed-over\n"]])), Q, true);
    expect(r.note).not.toContain("over 20000 lines");
  });
  test("a health URL that does not answer 200, or a new pid still on a deleted keg, is FAILED", async () => {
    const a = owEnv({ http: 503 });
    a.queue(item({ health: "http://127.0.0.1:8080/health" }));
    expect(await runOwnerWaiter(a.env, { ...opts, idleMs: 0 })).toBe(1);
    expect(a.outcome()[0]).toStartWith("FAILED: org.example.svc not healthy after restart (health http://127.0.0.1:8080/health answered 503)");
    const b = owEnv({ kegOf: { "30": KEG } });
    b.queue(item());
    expect(await runOwnerWaiter(b.env, { ...opts, idleMs: 0 })).toBe(1);
    expect(b.outcome()[0]).toStartWith("FAILED: org.example.svc not healthy after restart (pid 30 still maps a deleted keg)");
  });
  test("a job already on the new keg is not restarted; a failed label is skipped; an unloaded job is held", async () => {
    const t = "gui/501/org.example.svc";
    const a = owEnv({ pids: { [t]: ["25", "26"] } });
    a.queue(item());
    expect(await runOwnerWaiter(a.env, opts)).toBe(0);
    expect(a.outcome()).toEqual(["already on the new keg: org.example.svc"]);
    expect(a.calls.some((c) => c.includes("kickstart"))).toBe(false);
    const b = owEnv({ files: { [`${Q}/failed`]: "org.example.svc\n" } });
    b.queue(item());
    expect(await runOwnerWaiter(b.env, opts)).toBe(0);
    expect(b.calls).toEqual([]);
    const c = owEnv({ pids: { [t]: [undefined, undefined] } });
    c.queue(item());
    expect(await runOwnerWaiter(c.env, opts)).toBe(0);
    expect(c.outcome()).toEqual(["held: org.example.svc not running"]);
    expect(c.calls.some((x) => x.includes("kickstart"))).toBe(false);
  });
});

describe("printedRunning (OUP-668)", () => {
  const nested = "\tendpoints = {\n\t\t\"x\" = {\n\t\t\tstate = running\n\t\t}\n\t}\n";
  test("the job's own state line only: system and gui shapes run; a nested block's state never counts", () => {
    // Fails on: printedRunning testing the whole output: a stopped job whose nested block says running read as running.
    for (const t of ["system/org.example.d", "gui/501/org.example.a"]) {
      expect(printedRunning(`${t} = {\n\tactive count = 1\n\tstate = running\n\tpid = 20\n}\n`)).toBe(true);
      expect(printedRunning(`${t} = {\n\tstate = not running\n${nested}}\n`)).toBe(false);
      expect(printedRunning(`${t} = {\n\tstate = waiting\n${nested}}\n`)).toBe(false);
      expect(printedRunning(`${t} = {\n${nested}\tstate = running\n}\n`)).toBe(true);
    }
    expect(printedRunning("")).toBe(false);
  });
});

describe("parsePrintCommand", () => {
  const job = (body: string) => `system/x = {\n\tstate = running\n${body}\n\tpid = 20\n}\n`;
  test("the program and each argument of the arguments block, in order", () => {
    expect(parsePrintCommand(job("\tprogram = /bin/node\n\targuments = {\n\t\t/bin/node\n\t\t/srv/a.js\n\t}"))).toEqual(["/bin/node", "/bin/node", "/srv/a.js"]);
  });
  test("empty output, no program and no block give nothing; a program alone is read", () => {
    expect(parsePrintCommand("")).toEqual([]);
    expect(parsePrintCommand(job("\targuments = {\n\t\t/srv/a.js\n\t}"))).toEqual(["/srv/a.js"]);
    expect(parsePrintCommand(job("\tprogram = /bin/node"))).toEqual(["/bin/node"]);
  });
  test("an unterminated block keeps what it read; a nested environment block is not an argument", () => {
    expect(parsePrintCommand(job("\targuments = {\n\t\t/srv/a.js"))).toEqual(["/srv/a.js"]);
    expect(parsePrintCommand(job("\targuments = {\n\t\t/srv/a.js\n\t}\n\tenvironment = {\n\t\tPATH => /brew/opt/foo/bin\n\t}"))).toEqual(["/srv/a.js"]);
  });
});
