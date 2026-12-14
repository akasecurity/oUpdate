// A staleOwners entry with a `command` glob: a process launchd adopted (ppid 1) with no label or plist, restarted by the
// entry's argv at an idle moment by the owner waiter. The config parse, the glob and the waiter's command job.
import { describe, expect, test } from "bun:test";
import type { Exec } from "../../src/apply/exec.ts";
import { parseApplyConfig } from "../../src/apply/config.ts";
import { matchCommand, matchOwner, queuedReadable, runOwnerWaiter, type OwnerWaiterEnv, type QueuedOwner } from "../../src/apply/owner-waiter.ts";

const cfg = (staleOwners: unknown[]) => JSON.stringify({ apply: { stateDir: "/state.test", staleOwners } });
const LSOF_HEAD = "COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\n";
const GLOB = "/brew/bin/vmctl hostagent *";
const ARGV = ["/brew/bin/vm", "restart"];

describe("config: staleOwners command", () => {
  test("a command glob with an absolute restart argv is kept, without match", () => {
    const c = parseApplyConfig(cfg([{ command: GLOB, restart: ARGV, probe: ["/opt/vm.test/idle"] }]), "hosta");
    expect(c.staleOwners).toEqual([{ command: GLOB, restart: ARGV, probe: ["/opt/vm.test/idle"] }]);
  });
  test("a command entry without an argv restart is refused (no launchd job to kickstart)", () => {
    // Fails on config.ts `if (command !== undefined && !Array.isArray(restart))` (dropped: kept, then never restartable).
    for (const restart of [undefined, "kickstart", { bootstrap: "/Library/LaunchDaemons/x.plist" }]) {
      expect(() => parseApplyConfig(cfg([{ command: GLOB, ...(restart ? { restart } : {}) }]), "hosta")).toThrow(/staleOwners\[0\]\.restart is required with command/);
    }
  });
  test("a relative restart argv is refused", () => {
    expect(() => parseApplyConfig(cfg([{ command: GLOB, restart: ["vm", "restart"] }]), "hosta")).toThrow(/staleOwners\[0\]\.restart must be/);
  });
  test("an empty or blank glob is refused, and so is match with command", () => {
    expect(() => parseApplyConfig(cfg([{ command: "", restart: ARGV }]), "hosta")).toThrow(/staleOwners\[0\]\.command must be a non-empty string/);
    // Fails on config.ts `!command.trim()` (dropped: a glob of spaces kept).
    expect(() => parseApplyConfig(cfg([{ command: "  ", restart: ARGV }]), "hosta")).toThrow(/staleOwners\[0\]\.command must be a non-empty glob/);
    // Fails on config.ts `match !== undefined && command !== undefined` (dropped: both kept, the label glob silently lost).
    expect(() => parseApplyConfig(cfg([{ match: "org.x", command: GLOB, restart: ARGV }]), "hosta")).toThrow(/match and command cannot both be set/);
  });
  test("a glob whose first word is not a whole literal absolute path is refused: a broad glob would claim another program's orphan", () => {
    // Fails on config.ts `!/^\/[^*?[\]\s]*[^/*?[\]\s](\s|$)/.test(command)` (widened back to a literal first directory: "/opt/*" kept, and entry X's argv runs for an unrelated orphan under /opt).
    for (const command of ["*", "* hostagent *", "/*/vmctl *", "vmctl hostagent *", "/opt/*", "/Users/*", "/opt/homebrew/bin/* serve", "/opt/homebrew/bin/vm* x", "/opt/homebrew/bin/ x", "/opt/[a-z]in/x"]) {
      expect(() => parseApplyConfig(cfg([{ command, restart: ARGV }]), "hosta")).toThrow(/staleOwners\[0\]\.command must start with the executable's whole absolute path/);
    }
    for (const command of ["/opt/homebrew/bin/vmctl *", "/opt/homebrew/bin/vmctl"]) expect(parseApplyConfig(cfg([{ command, restart: ARGV }]), "hosta").staleOwners).toEqual([{ command, restart: ARGV }]);
  });
  test("an entry with neither match nor command is refused as before", () => {
    expect(() => parseApplyConfig(cfg([{ restart: ARGV }]), "hosta")).toThrow(/staleOwners\[0\]\.match is required/);
  });
});

describe("matchCommand", () => {
  test("a whole-command-line glob; a label entry never matches a command, a command entry never a label", () => {
    const owners = [{ match: "org.example.*" }, { command: GLOB, restart: ARGV }];
    expect(matchCommand(owners, "/brew/bin/vmctl hostagent --pidfile /x default")).toEqual(owners[1]);
    expect(matchCommand(owners, "/usr/bin/env /brew/bin/vmctl hostagent x")).toBeUndefined();
    expect(matchCommand(owners, "org.example.svc")).toBeUndefined();
    expect(matchCommand(owners, "")).toBeUndefined();
    expect(matchOwner(owners, "/brew/bin/vmctl hostagent x")).toBeUndefined();
    expect(matchOwner(owners, "org.example.svc")).toEqual(owners[0]);
  });
});

describe("queuedReadable: a command job", () => {
  const job: QueuedOwner = { label: GLOB, target: `command/20/${GLOB}`, command: GLOB, pid: "20", keg: "/brew/Cellar/vm/1.0", restart: ARGV };
  test("named by its glob, with an argv or no restart", () => {
    expect(queuedReadable(job)).toBe(true);
    const { restart: _r, ...bare } = job;
    expect(queuedReadable(bare)).toBe(true);
  });
  test("a target, label or restart that is not the glob's is unreadable", () => {
    expect(queuedReadable({ ...job, target: `gui/501/${GLOB}` })).toBe(false);
    // Fails on owner-waiter.ts queuedReadable's `command/${o.pid}/${o.command}` (the pid dropped: a job file names another pid's target).
    expect(queuedReadable({ ...job, target: `command/${GLOB}` })).toBe(false);
    expect(queuedReadable({ ...job, target: `command/21/${GLOB}` })).toBe(false);
    expect(queuedReadable({ ...job, label: "other" })).toBe(false);
    // Fails on owner-waiter.ts' command branch `isRestartArgv(o.restart)` (dropped: a kickstart command job readable).
    expect(queuedReadable({ ...job, restart: "kickstart" })).toBe(false);
  });
});

// The waiter's command job, with every ps, lsof and argv call a fake.
describe("owner waiter: a command job", () => {
  const Q = "/state.test/owner-restarts";
  const CELLAR = "/brew/Cellar";
  const OLD = `${CELLAR}/vm/1.0`;
  const job = (over: Partial<QueuedOwner> = {}): QueuedOwner => ({ label: GLOB, target: `command/20/${GLOB}`, command: GLOB, pid: "20", keg: OLD, restart: ARGV, ...over });

  interface Script {
    /** The command line ps shows for pid 20, before and after the restart (undefined: ended). */
    cmd?: [string | undefined, string | undefined];
    /** Whether pid 20 maps the deleted keg, before and after the restart. */
    stale?: [boolean, boolean];
    argvRc?: number;
    busy?: boolean;
    /** Successive ESTABLISHED answers (true = a connection; the last repeats), in place of busy. */
    busySeq?: boolean[];
    /** ps of pid 20 fails (rc 2, or timed out) from this ps call on (1-based); undefined: never. */
    psFailsFrom?: number;
    psTimesOut?: boolean;
    /** Whether pid 20 maps the deleted keg once idle was waited for (the second lsof -d read), before the restart. */
    staleAfterIdle?: boolean;
    /** The command line ps shows for pid 20 once idle was waited for (the second ps read), before the restart. */
    cmdAfterIdle?: string;
    /** What `ps -o uid=` prints for pid 20 before and after the idle wait (default "501", this waiter's uid); null: that read fails. */
    uid?: [string | null, (string | null)?];
    /** The lsof -d txt,mem read of pid 20 fails (rc 1, nothing) from this read on (1-based), before the restart. */
    mapsFailFrom?: number;
    /** The deleted keg pid 20 maps (default OLD). */
    old?: string;
    /** What ps prints for pid 20 from its third read on (after the busy gate). */
    cmdAfterGate?: string;
    /** The busy check's exit (default 1). */
    busyRc?: number;
  }
  function env(s: Script = {}) {
    const calls: string[] = [];
    const files = new Map<string, string>();
    let restarted = false;
    let t = 0;
    const [cmdBefore, cmdAfter] = s.cmd ?? ["/brew/bin/vmctl hostagent --pidfile /x default", undefined];
    const [staleBefore, staleAfter] = s.stale ?? [true, false];
    let psCalls = 0;
    let mapsCalls = 0;
    let uidCalls = 0;
    const busySeq = [...(s.busySeq ?? [])];
    const exec: Exec = async (argv) => {
      const line = argv.join(" ");
      calls.push(line);
      if (argv[0] === "ps" && argv[2] === "uid=") {
        uidCalls++;
        const u = s.uid === undefined ? "501" : uidCalls >= 2 && s.uid.length > 1 ? s.uid[1]! : s.uid[0];
        return u === null ? { rc: 1, out: "", err: "ps: failed" } : { rc: 0, out: `  ${u}\n`, err: "" };
      }
      if (argv[0] === "ps") {
        psCalls++;
        if (s.psFailsFrom !== undefined && psCalls >= s.psFailsFrom) return s.psTimesOut ? { rc: 1, out: "", err: "", timedOut: true } : { rc: 2, out: "", err: "ps: failed" };
        const c = restarted ? cmdAfter : psCalls >= 3 && s.cmdAfterGate !== undefined ? s.cmdAfterGate : psCalls >= 2 && s.cmdAfterIdle !== undefined ? s.cmdAfterIdle : cmdBefore;
        return c === undefined ? { rc: 1, out: "", err: "" } : { rc: 0, out: `${c}\n`, err: "" };
      }
      if (argv[0] === "/usr/sbin/lsof" && !argv.includes("-iTCP") && !restarted) {
        mapsCalls++;
        if (s.mapsFailFrom !== undefined && mapsCalls >= s.mapsFailFrom) return { rc: 1, out: "", err: "lsof: failed" };
        const st = mapsCalls >= 2 && s.staleAfterIdle !== undefined ? s.staleAfterIdle : staleBefore;
        return { rc: 0, out: `${LSOF_HEAD}vmctl 20 u txt REG 1,4 1 2 ${st ? (s.old ?? OLD) : `${CELLAR}/vm/1.1`}/bin/vmctl\n`, err: "" };
      }
      if (argv[0] === "/usr/sbin/lsof" && argv.includes("-iTCP") && busySeq.length) return (busySeq.length > 1 ? busySeq.shift()! : busySeq[0]) ? { rc: 0, out: "COMMAND PID\nvmctl 20 u IPv4 TCP (ESTABLISHED)\n", err: "" } : { rc: 1, out: "", err: "" };
      if (argv[0] === "/usr/sbin/lsof" && argv.includes("-iTCP")) return s.busy ? { rc: 0, out: "COMMAND PID\nvmctl 20 u IPv4 TCP (ESTABLISHED)\n", err: "" } : { rc: 1, out: "", err: "" };
      if (argv[0] === "/usr/sbin/lsof") return { rc: 0, out: `${LSOF_HEAD}vmctl 20 u txt REG 1,4 1 2 ${(restarted ? staleAfter : staleBefore) ? (s.old ?? OLD) : `${CELLAR}/vm/1.1`}/bin/vmctl\n`, err: "" };
      if (argv[0] === "/x/busy") return { rc: s.busyRc ?? 1, out: (s.busyRc ?? 1) ? "1 job\n" : "", err: "" };
      if (line === ARGV.join(" ")) {
        if ((s.argvRc ?? 0) === 0) restarted = true;
        return { rc: s.argvRc ?? 0, out: "", err: "" };
      }
      return { rc: 99, out: "", err: `UNEXPECTED ${line}` };
    };
    const e: OwnerWaiterEnv = {
      exec,
      readFile: async (p) => files.get(p),
      writeFile: async (p, text) => void files.set(p, text),
      remove: async (p) => void files.delete(p),
      listDir: async (d) => [...files.keys()].filter((k) => k.startsWith(`${d}/`)).map((k) => k.slice(d.length + 1)),
      isDir: async (p) => p === `${CELLAR}/vm/1.1`,
      now: () => t,
      sleep: async (ms) => void (t += ms),
      takeLock: async () => true,
      releaseLock: async () => {},
      httpStatus: async () => 200,
      log: () => {},
    };
    const queue = (q: QueuedOwner) => files.set(`${Q}/queue/${encodeURIComponent(q.target)}.json`, JSON.stringify(q));
    const outcome = () => [...files.keys()].filter((k) => k.startsWith(`${Q}/outcomes/`)).sort().map((k) => files.get(k)!.trim());
    return { env: e, calls, files, queue, outcome };
  }
  const opts = { dir: Q, lsof: "/usr/sbin/lsof", idleMs: 0, healthMs: 10_000, uid: 501 };

  test("a command job off a tailscale keg asks the busy gate right before its argv: busy is held busy, the argv never runs; a job off another keg is not asked", async () => {
    // Fails on owner-waiter.ts commandJob() (no gate before hooks.restarting): an orphan of the tailscale keg was restarted by its argv on a busy host.
    const TS = `${CELLAR}/tailscale/1.0`;
    const w = env({ old: TS });
    w.queue(job({ keg: TS }));
    expect(await runOwnerWaiter(w.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }], busyGate: ["/x/busy"] })).toBe(0);
    expect(w.calls).not.toContain(ARGV.join(" "));
    expect(w.outcome()).toEqual([`held: busy ${GLOB} (host busy: the busy check exited 1: 1 job)`]);
    const other = env();
    other.queue(job());
    expect(await runOwnerWaiter(other.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }], busyGate: ["/x/busy"] })).toBe(0);
    expect(other.calls).toContain(ARGV.join(" "));
    expect(other.calls).not.toContain("/x/busy");
  });
  test("a command job is read again after a passing busy gate: a pid that changed while the check ran is not restarted", async () => {
    // Fails on owner-waiter.ts commandJob() (no check() after the gate): the up-to-60 s check ran after the last read, and a reused pid's argv would run.
    const TS = `${CELLAR}/tailscale/1.0`;
    const w = env({ old: TS, busyRc: 0, cmdAfterGate: "/usr/bin/other --flag" });
    w.queue(job({ keg: TS }));
    expect(await runOwnerWaiter(w.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }], busyGate: ["/x/busy"] })).toBe(0);
    expect(w.calls).toContain("/x/busy");
    expect(w.calls).not.toContain(ARGV.join(" "));
    expect(w.outcome()).toEqual([`no longer running: ${GLOB} (pid 20)`]);
  });
  test("a command job's last idle sample comes before its last pid read, which is the last call before the argv", async () => {
    // Fails on owner-waiter.ts commandJob() (the final check() moved ahead of the idle sample `idleNow`): the pid read ran first and a connection taken after it, or a pid that changed after it, went unseen.
    const TS = `${CELLAR}/tailscale/1.0`;
    const w = env({ old: TS, busyRc: 0 });
    w.queue(job({ keg: TS }));
    expect(await runOwnerWaiter(w.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }], busyGate: ["/x/busy"] })).toBe(0);
    const after = w.calls.slice(w.calls.indexOf("/x/busy") + 1, w.calls.indexOf(ARGV.join(" "))).map((c) => (c.includes("-iTCP") ? "idle" : c.startsWith("ps -o uid") ? "uid" : c.startsWith("ps") ? "ps" : "maps"));
    expect(after).toEqual(["idle", "ps", "uid", "maps"]);
  });
  test("a command job that took a connection while the busy check ran is waited on again before its argv", async () => {
    // Fails on owner-waiter.ts commandJob() (no idle sample after an asked gate): an orphan of the tailscale keg that went active during the check had its argv run.
    const TS = `${CELLAR}/tailscale/1.0`;
    const w = env({ old: TS, busyRc: 0, busySeq: [false, true, false, false] });
    w.queue(job({ keg: TS }));
    expect(await runOwnerWaiter(w.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }], busyGate: ["/x/busy"] })).toBe(0);
    const run = w.calls.indexOf(ARGV.join(" "));
    expect(run).toBeGreaterThan(-1);
    expect(w.calls.filter((c) => c === "/x/busy").length).toBe(2);
    expect(w.calls.slice(0, run).filter((c) => c.includes("-iTCP")).length).toBe(4);
  });
  test("a command job the gate is set for but not asked about still takes the idle sample and the pid read after the ownership lookup", async () => {
    // Fails on owner-waiter.ts commandJob() (`if (busy === undefined) break;` and the idle sample only after an asked gate): the ownership lsof ran after the last read, and an
    // active job, or a pid that changed meanwhile, had its argv run.
    const w = env({ busySeq: [false, true, false, false] });
    w.queue(job());
    expect(await runOwnerWaiter(w.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }], busyGate: ["/x/busy"] })).toBe(0);
    const run = w.calls.indexOf(ARGV.join(" "));
    expect(run).toBeGreaterThan(-1);
    expect(w.calls).not.toContain("/x/busy");
    expect(w.calls.slice(0, run).filter((c) => c.includes("-iTCP")).length).toBe(4);
    const c = env({ cmdAfterGate: "/usr/bin/other --flag" });
    c.queue(job());
    expect(await runOwnerWaiter(c.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }], busyGate: ["/x/busy"] })).toBe(0);
    expect(c.calls).not.toContain(ARGV.join(" "));
    expect(c.calls).not.toContain("/x/busy");
    expect(c.outcome()).toEqual([`no longer running: ${GLOB} (pid 20)`]);
  });
  test("a command job that goes busy again after every busy check is held after REPLACED_MAX + 1 rounds, its argv never run", async () => {
    // Fails on owner-waiter.ts commandJob() `if (tries >= REPLACED_MAX)` (flipped to false): the job kept looping past the round limit (here until its busy bound).
    const TS = `${CELLAR}/tailscale/1.0`;
    const w = env({ old: TS, busyRc: 0, busySeq: [...Array.from({ length: 6 }, () => [false, true]).flat(), false, true] });
    w.queue(job({ keg: TS }));
    expect(await runOwnerWaiter(w.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }], busyGate: ["/x/busy"] })).toBe(0);
    expect(w.calls).not.toContain(ARGV.join(" "));
    expect(w.calls.filter((c) => c === "/x/busy").length).toBe(6);
    expect(w.outcome()).toEqual([`held: busy ${GLOB} (went busy again during the busy check 6 times)`]);
  });
  test("idle, then the entry's argv runs (never launchctl), and the stale pid ending is healthy", async () => {
    const w = env();
    w.queue(job());
    expect(await runOwnerWaiter(w.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }] })).toBe(0);
    expect(w.calls).toContain(ARGV.join(" "));
    expect(w.calls.some((c) => c.startsWith("launchctl"))).toBe(false);
    expect(w.outcome()).toEqual([`restarted ${GLOB}`]);
  });
  test("the stale pid still on the deleted keg after the argv: FAILED with the argv as its rollback, the glob marked failed", async () => {
    // Fails on owner-waiter.ts commandHealth's `(await onDeletedKeg(pid, q.keg)) === false` (flipped to `!== false`: a pid still on the keg reads healthy).
    const w = env({ cmd: ["/brew/bin/vmctl hostagent x", "/brew/bin/vmctl hostagent x"], stale: [true, true] });
    w.queue(job());
    expect(await runOwnerWaiter(w.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }] })).toBe(1);
    expect(w.outcome()).toEqual([`FAILED: ${GLOB} not healthy after restart (pid 20 still maps a deleted keg) — rollback: ${JSON.stringify(ARGV)}`]);
    expect(w.files.get(`${Q}/failed`)).toBe(`${GLOB}\n`);
  });
  test("a stale pid that ended before the waiter got to it: nothing runs", async () => {
    // Fails on owner-waiter.ts commandJob's first `stillMatches` (dropped: idle is waited for on a process that is gone).
    const w = env({ cmd: [undefined, undefined] });
    w.queue(job());
    expect(await runOwnerWaiter(w.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }] })).toBe(0);
    expect(w.calls).not.toContain(ARGV.join(" "));
    expect(w.calls.some((c) => c.includes("-iTCP"))).toBe(false);
    expect(w.outcome()).toEqual([`no longer running: ${GLOB} (pid 20)`]);
  });
  test("a pid reused by another command is not restarted, whether it is reused before or after the idle wait", async () => {
    // Fails on owner-waiter.ts commandJob's `check()` before the idle wait (dropped: idle is waited for on another command, an -iTCP call).
    const w = env({ cmd: ["/usr/bin/other --flag", undefined] });
    w.queue(job());
    expect(await runOwnerWaiter(w.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }] })).toBe(0);
    expect(w.calls.some((c) => c.includes("-iTCP"))).toBe(false);
    expect(w.outcome()).toEqual([`no longer running: ${GLOB} (pid 20)`]);
    // Fails on owner-waiter.ts commandJob's `check()` after the idle wait (dropped: the reused pid's argv runs).
    const late = env({ cmdAfterIdle: "/usr/bin/other --flag" });
    late.queue(job());
    expect(await runOwnerWaiter(late.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }] })).toBe(0);
    expect(late.calls).not.toContain(ARGV.join(" "));
    expect(late.outcome()).toEqual([`no longer running: ${GLOB} (pid 20)`]);
  });
  test("a pid off the deleted keg once idle was waited for is already restarted: the argv never runs", async () => {
    // Fails on owner-waiter.ts commandJob check()'s `onDeletedKeg(q.pid, q.keg)) === false ? already` after the idle wait (dropped: an instance already healthy restarted again).
    const w = env({ staleAfterIdle: false });
    w.queue(job());
    expect(await runOwnerWaiter(w.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }] })).toBe(0);
    expect(w.calls).not.toContain(ARGV.join(" "));
    expect(w.outcome()).toEqual([`already on the new keg: ${GLOB} (pid 20)`]);
  });
  test("ps failing or timing out is unknown, never gone: held, not restarted, not counted healthy", async () => {
    // Fails on owner-waiter.ts stillMatches' `r.rc === 1 && r.out.trim() === ""` (widened to any failure: a ps failure reads as an ended pid) and its `r.timedOut` (dropped: a timed-out ps with exit 1 reads as ended).
    for (const psTimesOut of [false, true]) {
      const w = env({ psFailsFrom: 1, psTimesOut });
      w.queue(job());
      expect(await runOwnerWaiter(w.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }] })).toBe(0);
      expect(w.calls).not.toContain(ARGV.join(" "));
      expect(w.outcome()).toEqual([`held: ${GLOB} pid 20 could not be read (ps failed) — not restarted`]);
    }
    // After the argv: ps failing every poll is never health; FAILED with its reason.
    // Fails on owner-waiter.ts commandHealth's `seen === "gone"` (widened to `seen !== "matches"`: an unreadable pid counts as ended, healthy).
    const h = env({ psFailsFrom: 3, stale: [true, true], cmd: ["/brew/bin/vmctl hostagent x", "/brew/bin/vmctl hostagent x"] });
    h.queue(job());
    expect(await runOwnerWaiter(h.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }] })).toBe(1);
    expect(h.calls).toContain(ARGV.join(" "));
    expect(h.outcome()).toEqual([`FAILED: ${GLOB} not healthy after restart (ps could not read pid 20) — rollback: ${JSON.stringify(ARGV)}`]);
  });
  test("a pid that runs as another uid right before the restart is not restarted; a uid ps cannot read holds the job", async () => {
    // Fails on owner-waiter.ts commandJob check()'s `u.out.trim() !== String(uid)` (dropped: a pid reused by another user gets this entry's argv).
    for (const uid of [["0"], ["501", "502"]] as [string, string?][]) {
      const w = env({ uid });
      w.queue(job());
      expect(await runOwnerWaiter(w.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }] })).toBe(0);
      expect(w.calls).not.toContain(ARGV.join(" "));
      expect(w.outcome()).toEqual([`no longer this user's: ${GLOB} (pid 20 runs as another uid) — not restarted`]);
    }
    // Fails on check()'s `u.rc !== 0 || ... ? unread` (dropped: an unreadable uid compares as "" and reads as another user's, not held).
    const f = env({ uid: ["501", null] });
    f.queue(job());
    expect(await runOwnerWaiter(f.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }] })).toBe(0);
    expect(f.calls).not.toContain(ARGV.join(" "));
    expect(f.outcome()).toEqual([`held: ${GLOB} pid 20 could not be read (ps failed) — not restarted`]);
  });
  test("lsof failing on the pid's maps before or after the idle wait holds the job: never restarted", async () => {
    // Fails on owner-waiter.ts commandJob check()'s `on === undefined` (dropped: an unread map counts as still stale and the argv runs).
    for (const mapsFailFrom of [1, 2]) {
      const w = env({ mapsFailFrom });
      w.queue(job());
      expect(await runOwnerWaiter(w.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }] })).toBe(0);
      expect(w.calls).not.toContain(ARGV.join(" "));
      expect(w.outcome()).toEqual([`held: ${GLOB} pid 20 maps could not be read (lsof failed) — not restarted`]);
    }
  });
  test("busy past the bound: held busy, nothing runs", async () => {
    const w = env({ busy: true });
    w.queue(job());
    expect(await runOwnerWaiter(w.env, { ...opts, busyBoundMs: 10_000, staleOwners: [{ command: GLOB, restart: ARGV }] })).toBe(0);
    expect(w.calls).not.toContain(ARGV.join(" "));
    expect(w.outcome()).toEqual([`held: busy ${GLOB} (busy past 0 min)`]);
  });
  test("the entry removed from the config: not tried, never the queued argv", async () => {
    // Fails on owner-waiter.ts derive's `e.command === q.command` (flipped to `!==`: the label entry is taken, and its job FAILED with no restart argv).
    const w = env();
    w.queue(job());
    expect(await runOwnerWaiter(w.env, { ...opts, staleOwners: [{ match: "org.example.*" }] })).toBe(0);
    expect(w.calls).not.toContain(ARGV.join(" "));
    expect(w.outcome()).toEqual([`not tried: ${GLOB} (no longer in staleOwners)`]);
  });
  test("the config's argv runs, not the one in the queue file", async () => {
    // Fails on owner-waiter.ts derive's `q.command !== undefined ? ... : matchOwner(...)` (matchOwner alone: the command entry is never found, not tried).
    const w = env();
    w.queue(job({ restart: ["/opt/elsewhere/run"] }));
    await runOwnerWaiter(w.env, { ...opts, staleOwners: [{ command: GLOB, restart: ARGV }] });
    expect(w.calls).toContain(ARGV.join(" "));
    expect(w.calls).not.toContain("/opt/elsewhere/run");
  });
});
