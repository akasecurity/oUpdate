// The release sequence of an app bundle (apply.appBundles[].release): the swap, restart and proof oUpdate does itself, on a file system that really moves names.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { backupsBeside, appBundleUpgrade, realAppNet, releaseDeps, type AppBundle, type AppEnv, type AppOptions } from "../../src/apply/appbundle.ts";
import { holdFile, orphanRecords, parseRecord, recordPath, Release, UNJUDGED_TRIES, UNJUDGED_WAIT_MS, type RelDeps, type RelOut } from "../../src/apply/appbundle-release.ts";
import { isStopping, killLive, onStop, realExec, resetStopping, runStopTasks, STOPPING_NOT_STARTED, type Exec } from "../../src/apply/exec.ts";
import * as fs from "node:fs";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyHost, fakeHost, fakeTypeB, testConfig } from "./host-fixture.ts";
import { scripted } from "./helpers.ts";
import { parseApplyConfig } from "../../src/apply/config.ts";

const APP = "/srv/apps/Example.app";
const STATE = "/srv/state";
const BAK = `${APP}.bak-oupdate-1.0.0`;
const STAGED = `${APP}.staged-oupdate-1.1.0`;
const FAILED = `${APP}.failed-oupdate-1.1.0`;
const REC = recordPath(STATE, "example");
const HOLD = holdFile(STATE, "example");
const UNJ = `${STATE}/appbundle/example/release-unjudged.json`;

class Cut extends Error {}
type Node = { kind: "dir"; ver: string } | { kind: "link" } | { kind: "file"; text: string };
type Which = "before" | "restart" | "command" | "after";
interface Call {
  which: Which;
  env: Record<string, string>;
  force: boolean;
  noOutput: boolean;
  appVer: string;
  /** What the call answered (a timeout is 124). */
  rc?: number;
  /** The version the serving process runs when the call starts ("?" when a restart of it failed and nothing says which). */
  serving: string;
  /** The call was killed by the stop's own killLive (a forced hook started while a stop task was still to run). */
  killed?: boolean;
  /** The call ended while the stop was under way (the release acts on no answer then). */
  endedStopping?: boolean;
}
interface Sc {
  /** No before / no after configured. */
  noBefore?: boolean;
  noAfter?: boolean;
  /** What before answers (default 0), with its stdout. */
  beforeRc?: number | "timeout";
  /** The exit codes of before, one per call (the rest answer beforeRc): 75 is "not now". */
  beforeRcs?: number[];
  beforeOut?: string;
  /** What the command answers for the new version (default 0; a number or "timeout" or "killed"). */
  newRc?: number | "timeout" | "killed";
  /** What the command answers for the old version (default 0). */
  oldRc?: number | "timeout";
  /** The command of the new version throws (an error out of the release, so only rescue goes back). */
  newThrow?: boolean;
  restartRc?: number | "timeout";
  /** The restart of the old version (default: restartRc is not applied to it, 0). */
  oldRestartRc?: number;
  /** The exit codes of the restarts of the old version, one per call (the rest answer oldRestartRc). */
  oldRestartRcs?: number[];
  /** The exit codes of after, one per call (default 0; "timeout" is a call that ran out of time). */
  afterRcs?: (number | "timeout")[];
  /** Files whose read fails (not "not there": an error). */
  readFails?: string[];
  /** A rename that fails. */
  mvFail?: (from: string, to: string) => boolean;
  /** A write that fails (a full disk): the path and the number of the write in this world, from 1. */
  writeFail?: (path: string, n: number, text: string) => boolean;
  /** A rename that is made, and then ends by a signal (rc 143). */
  mvLate?: (from: string, to: string) => boolean;
  /** A notice that is not delivered: the number of the sending, from 1. */
  notifyFail?: (n: number) => boolean;
  /** The stop ends a rename: the stop starts at that rename, the command is killed (rc 143), and the rename is made ("made") or not made ("unmade"). */
  mvStop?: (from: string, to: string) => "made" | "unmade" | undefined;
  /** The stop ends a write: the stop starts at that write (the number of the write in this world, from 1), which is made ("made") or not made ("unmade", it throws). */
  writeStop?: (path: string, n: number, text: string) => "made" | "unmade" | undefined;
}

const bundle = (sc: Sc = {}): AppBundle & { release: NonNullable<AppBundle["release"]> } => ({
  name: "example",
  app: APP,
  repo: "owner/example",
  asset: "x",
  stageOnly: true,
  release: { ...(sc.noBefore ? {} : { before: ["/b/before"] }), restart: ["/b/restart"], command: ["/b/command"], ...(sc.noAfter ? {} : { after: ["/b/after"] }), timeoutSec: 30 },
});

const cmp = (a: string, b: string) => {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};

/** Every world of a test: after the test the faults that endCheck found in any of its runs are asserted (every row, every table). */
const allWorlds: { endBad: string[] }[] = [];
afterEach(() => {
  const bad = allWorlds.flatMap((x) => x.endBad);
  allWorlds.length = 0;
  expect(bad).toEqual([]);
});

function world(sc: Sc = {}, init?: (nodes: Map<string, Node>) => void) {
  const nodes = new Map<string, Node>([[APP, { kind: "dir", ver: "1.0.0" }], [STAGED, { kind: "dir", ver: "1.1.0" }]]);
  init?.(nodes);
  const w = {
    nodes,
    ops: 0,
    cutAt: Infinity,
    stopAt: Infinity,
    /** Cut right after the n-th call of this command (instead of by operation count). */
    cutOnCall: undefined as undefined | { which: Which; n: number },
    _stopping: false,
    /** A stop comes during every command of this version. */
    stopOnCommand: undefined as undefined | string,
    get stopping() {
      return this._stopping;
    },
    set stopping(v: boolean) {
      this._stopping = v;
      if (v) startStop();
      else {
        this.stopRun = undefined;
        this.killDone = false;
      }
    },
    /** The stop as the real program runs it: killLive first (a little time), then the stop tasks; the entry goes on meanwhile. */
    stopRun: undefined as undefined | Promise<void>,
    killDone: false,
    /** The version the process that serves runs: only a restart changes it. */
    _serving: "1.0.0",
    /** The new version ever served (a row that sets a debt sets serving to it by hand): "?" after that may still be the new one. */
    everNew: false,
    get serving(): string {
      return this._serving;
    },
    set serving(v: string) {
      if (v === "1.1.0") this.everNew = true;
      this._serving = v;
    },
    /** The injected failures that really happened. */
    fired: 0,
    clock: 1_000_000,
    calls: [] as Call[],
    notices: [] as string[],
    /** The number of calls made when each notice was sent. */
    noticeAt: [] as number[],
    says: [] as string[],
    log: [] as string[],
    stopTasks: [] as ((lg: (l: string) => void) => Promise<void>)[],
    callOps: [] as number[],
    dryRun: false,
    writes: 0,
    tells: 0,
    /** After a hard cut the process is dead: nothing it holds runs any more, whatever it catches. */
    dead: false,
    /** The process ended because the stop tasks ended (process.exit follows them at once). */
    exitedByStop: false,
    /** The number of operations when the stop tasks of the first stop had ended. */
    stopEndOps: 0,
    /** What was wrong about the process at the end of each stopped run. */
    endBad: [] as string[],
    /** A write of the owed file failed: nothing could be kept of what the run had to tell (the record on disk is what the next run composes from). */
    owedWriteFailed: false,
  };
  allWorlds.push(w);
  const startStop = () => {
    if (w.stopRun) return;
    w.stopRun = (async () => {
      await new Promise((r) => setTimeout(r, 0));
      w.killDone = true;
      let ran = false;
      for (const task of [...w.stopTasks]) {
        w.stopTasks.splice(w.stopTasks.indexOf(task), 1);
        ran = true;
        try {
          await task((l) => w.says.push(l));
        } catch {
          /* a stop task that throws does not stop the rest, as runStopTasks */
        }
      }
      // As the real program: process.exit follows the stop tasks at once, and nothing of the entry runs after it.
      // A process that a hard kill took in the middle of the stop work is not one that exited after it.
      if (ran && !w.dead) {
        w.exitedByStop = true;
        w.stopEndOps ||= w.ops;
        w.dead = true;
      }
    })();
  };
  const alive = () => {
    if (w.dead) throw new Cut();
  };
  const tick = () => {
    w.ops++;
    alive();
    if (w.ops === w.cutAt) {
      w.dead = true;
      throw new Cut();
    }
    if (w.ops === w.stopAt) w.stopping = true;
  };
  const appVer = () => {
    const n = nodes.get(APP);
    return n?.kind === "dir" ? n.ver : "";
  };
  const answer = (which: Which, env: Record<string, string>) => {
    const out = (rc: number, text = ""): { rc: number; out: string; err: string; timedOut?: boolean } => ({ rc, out: text, err: "" });
    if (which === "before") {
      const rc = sc.beforeRcs?.[w.calls.filter((c) => c.which === "before").length - 1] ?? sc.beforeRc;
      return rc === "timeout" ? { ...out(1), timedOut: true } : out(rc ?? 0, sc.beforeOut ?? "");
    }
    if (which === "after") {
      const n = w.calls.filter((c) => c.which === "after").length - 1;
      const rc = sc.afterRcs?.[n] ?? 0;
      return rc === "timeout" ? { ...out(1), timedOut: true } : out(rc);
    }
    const v = env.GATE_VERSION;
    const isNew = v === "1.1.0";
    if (which === "restart") {
      const rc = isNew ? sc.restartRc : (sc.oldRestartRcs?.[w.calls.filter((c) => c.which === "restart" && c.env.GATE_VERSION === "1.0.0").length - 1] ?? sc.oldRestartRc);
      return rc === "timeout" ? { ...out(1), timedOut: true } : out(rc ?? 0);
    }
    if (appVer() !== v) return out(1);
    if (isNew && sc.newThrow) throw new Error("the command could not be run");
    const rc = isNew ? (sc.newRc ?? 0) : (sc.oldRc ?? 0);
    if (rc === "timeout") return { ...out(1), timedOut: true };
    if (rc === "killed") return out(137);
    return out(rc, `command said rc ${rc}`);
  };
  const exec: Exec = async (argv, o = {}) => {
    alive();
    const [cmd, ...a] = argv;
    if (w.stopping && !o.force) return { rc: 127, out: "", err: STOPPING_NOT_STARTED };
    if (cmd === "/bin/mv") {
      const [from, to] = a as [string, string];
      const n = nodes.get(from);
      // mv over a file replaces it (the record's temp name); over a directory it would move into it, which the lane never asks for.
      const refused = !n || (nodes.has(to) && !(n.kind === "file" && nodes.get(to)!.kind === "file"));
      if (!refused && sc.mvFail?.(from, to)) w.fired++;
      if (refused || sc.mvFail?.(from, to)) return { rc: 1, out: "", err: "" };
      const stopHere = sc.mvStop?.(from, to);
      if (stopHere) {
        w.fired++;
        w.stopping = true;
        if (stopHere === "unmade") return { rc: 143, out: "", err: "" };
      }
      nodes.delete(from);
      nodes.set(to, n);
      tick();
      if (sc.mvLate?.(from, to) || stopHere) return { rc: 143, out: "", err: "" };
      return { rc: 0, out: "", err: "" };
    }
    if (cmd === "/usr/bin/plutil") {
      tick();
      const app = a.at(-1)!.slice(0, -"/Contents/Info.plist".length);
      const n = nodes.get(app);
      if (n?.kind !== "dir") return { rc: 1, out: "", err: "" };
      return { rc: 0, out: a[1] === "CFBundleIdentifier" ? "app.example\n" : `${n.ver}\n`, err: "" };
    }
    if (cmd === "codesign") return { rc: 0, out: "", err: "TeamIdentifier=TEAMAAAAA1\n" };
    if (cmd === "/usr/bin/codesign") return { rc: 0, out: "", err: "" };
    if (cmd === "/usr/sbin/spctl") return { rc: 0, out: "", err: `${a.at(-1)}: accepted\nsource=Notarized Developer ID\norigin=Developer ID Application: X (TEAMAAAAA1)\n` };
    if (cmd === "/usr/bin/find" && a.includes("release.json")) {
      const root = a[0]!.replace(/\/$/, "");
      return { rc: 0, out: [...nodes].filter(([p, n]) => n.kind === "file" && p.startsWith(`${root}/`) && p.endsWith("/release.json") && (!a.includes("-maxdepth") || p.split("/").length === root.split("/").length + 2)).map(([p]) => `${a[0]}/${p.slice(root.length + 1)}`).join("\0"), err: "" };
    }
    if (cmd === "/usr/bin/find") {
      // The listing as find prints it: the directories under the operand whose name matches one of the -name globs.
      const dir = a[0]!.replace(/\/$/, "");
      const globs = a.flatMap((x, i) => (a[i - 1] === "-name" ? [new RegExp(`^${x.replace(/\\(.)/g, "$1").replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`)] : []));
      return { rc: 0, out: [...nodes].filter(([p, n]) => n.kind === "dir" && p.slice(0, p.lastIndexOf("/")) === dir && globs.some((g) => g.test(p.slice(p.lastIndexOf("/") + 1)))).map(([p]) => p).join("\0"), err: "" };
    }
    const which = cmd!.slice(3) as Which;
    const call: Call = { which, env: o.env ?? {}, force: !!o.force, noOutput: !!o.noOutput, appVer: appVer(), serving: w.serving };
    w.calls.push(call);
    w.callOps.push(w.ops);
    // killLive's second round kills every group still live, also one started after the flag: a forced hook started while a stop task is still to run does not finish.
    const killed = w.stopping && !!o.force && !w.killDone && w.stopTasks.length > 0;
    const r = killed ? { rc: 137, out: "", err: "" } : answer(which, call.env);
    if (killed) call.killed = true;
    call.rc = r.timedOut ? 124 : r.rc;
    if (which === "restart" && !killed) {
      // Only a restart changes what serves: the new version is serving as soon as its restart started; a restart of the old one that did not work leaves it unknown.
      const v = call.env.GATE_VERSION!;
      w.serving = v === "1.1.0" ? v : r.rc === 0 && !r.timedOut ? v : "?";
    }
    if (w.cutOnCall && w.cutOnCall.which === which && w.calls.filter((c) => c.which === which).length === w.cutOnCall.n) {
      w.dead = true;
      throw new Cut();
    }
    if (which === "command" && w.stopOnCommand === call.env.GATE_VERSION) w.stopping = true;
    tick();
    // A call that ended while the stop was under way is no answer to the release: the entry does not act on it.
    call.endedStopping = w.stopping;
    return r;
  };
  // The environment of the lane as the real run has it: the exec is the run's own wrapper (a timeout that is not soft throws out of the step), and the reads are
  // the lane's own (a file that is not there reads as undefined, one that cannot be read throws).
  const x: Exec = async (argv, o = {}) => {
    const r = await exec(argv, o);
    if (r.timedOut && !o.soft) throw new Error("PhaseTimeout");
    return r;
  };
  const text = (p: string): string | undefined => {
    if (sc.readFails?.includes(p)) throw new Error("EIO");
    const n = nodes.get(p);
    return n?.kind === "file" ? n.text : undefined;
  };
  const removeCopy = async (p: string): Promise<boolean> => {
    if (nodes.get(p)?.kind !== "dir") return false;
    nodes.delete(p);
    tick();
    return true;
  };
  const env: AppEnv = {
    exec: x,
    git: async () => ({ rc: 0, out: "" }),
    releases: async () => [{ tag_name: "v1.1.0", prerelease: false, draft: false, assets: [{ name: "x", browser_download_url: "https://github.com/owner/example/releases/download/v1.1.0/x", digest: `sha256:${"a".repeat(64)}` }] }],
    download: async () => {},
    sha256: async () => "",
    exists: async () => false,
    mkdir: async () => {},
    remove: async (p) => {
      alive();
      if (nodes.delete(p)) tick();
    },
    lstat: async (p) => (alive(), nodes.get(p)?.kind ?? "none"),
    realpath: async (p) => p,
    read: async (p) => {
      alive();
      try {
        return text(p);
      } catch {
        return undefined;
      }
    },
    readStore: async (p) => (alive(), text(p)),
    write: async (p, t) => {
      alive();
      w.writes++;
      if (sc.writeFail?.(p, w.writes, t)) {
        w.fired++;
        if (p.endsWith("release-owed.json")) w.owedWriteFailed = true;
        throw new Error("ENOSPC: no space left on device");
      }
      const stopHere = sc.writeStop?.(p, w.writes, t);
      if (stopHere) {
        w.fired++;
        w.stopping = true;
        if (stopHere === "unmade") throw new Error("the stop ended the write");
      }
      nodes.set(p, { kind: "file", text: t });
      tick();
    },
    spawnDetached: async () => 0,
  };
  const opts = (): AppOptions => ({
    dryRun: w.dryRun,
    host: "host-a",
    stateDir: STATE,
    notify: async (t) => void w.notices.push(t),
    isStopping: () => w.stopping,
    detachedLog: "/dev/null",
    onStop: (f) => {
      w.stopTasks.push(f);
      return () => void w.stopTasks.splice(w.stopTasks.indexOf(f), 1);
    },
    now: () => w.clock,
  });
  const deps = (b = bundle(sc)): RelDeps =>
    releaseDeps(env, b, opts(), {
      say: (l) => void w.says.push(l),
      tell: async (t) => {
        alive();
        // As the real sending (makeNotify): it is refused while the run stops.
        if (w.stopping) {
          w.fired++;
          return false;
        }
        if (sc.notifyFail?.(++w.tells)) {
          w.fired++;
          return false;
        }
        sentCheck(t);
        w.notices.push(t);
        w.noticeAt.push(w.calls.length);
        return true;
      },
      removeCopy,
      // The lane records that the sequence told a bad copy; the test reads the record to see the next run's listing is owed nothing. No tick: its place in the cut grid is not interesting.
      markFailed: async (ver: string) => void nodes.set(`${STATE}/appbundle/example/failed-noticed-${ver}`, { kind: "file", text: "told\n" }),
      log: w.log,
    });
  /**
   * The text of every notice really sent is compared with the disk and the process at the moment it is sent: it says a bundle is "back at" or "live at" a path only
   * where that version is; it says the app is missing only when no app lies there; it says where a bundle lies only where a directory is; it says the new version may still
   * run exactly when the process may run it; and it does not say both that the old bundle is back and that the app is missing.
   */
  const sentCheck = (t: string) => {
    const ver = appVer();
    const at = `sent "${t.split("\n").slice(0, 2).join(" / ").slice(0, 120)}" (serving ${w.serving}, app ${ver || "missing"})`;
    const verAt = (p: string) => {
      const n = nodes.get(p);
      return n?.kind === "dir" ? n.ver : "";
    };
    for (const m of t.matchAll(/(\d+\.\d+\.\d+) is (?:back|live) at ([^\s,;]+?)(?=[,;]|\.(?:\s|$)|\s|$)/g)) if (verAt(m[2]!) !== m[1]) w.endBad.push(`${at}: says "${m[0]}"`);
    for (const m of t.matchAll(/ lies? at ([^\s,;]+?)(?=[,;]|\.(?:\s|$)|\s|$)/g)) if (!nodes.has(m[1]!) || nodes.get(m[1]!)!.kind !== "dir") w.endBad.push(`${at}: says a bundle lies at ${m[1]}`);
    if (/APP MISSING/.test(t) && ver) w.endBad.push(`${at}: says the app is missing`);
    for (const m of t.matchAll(/[Tt]he app (\S+) is missing/g)) if (nodes.get(m[1]!)?.kind === "dir") w.endBad.push(`${at}: says the app ${m[1]} is missing`);
    if (/is back at/.test(t) && /APP MISSING|app \S+ is missing/.test(t)) w.endBad.push(`${at}: says the old bundle is back and the app is missing`);
    const cmds = w.calls.filter((c) => c.which === "command" && c.rc === 0 && !c.killed && !c.endedStopping && c.appVer === c.env.GATE_VERSION);
    const provenNow = cmds.some((c) => c.env.GATE_VERSION === w.serving && w.serving === ver);
    const mayRun = (w.serving === "1.1.0" || (w.serving === "?" && w.everNew)) && !provenNow;
    // Only the missing sentence is a lie the lane could know at the moment of sending; a sentence the process no longer earns (a restart that worked, its record not written yet) is not knowable.
    if (mayRun && !/may still run 1\.1\.0/.test(t)) w.endBad.push(`${at}: does not say that 1.1.0 may still run`);
  };
  /** One run of the entry as appBundleUpgrade makes it: the open record first, then the gate, then the release of the staged copy. */
  const cycle = async (to = "1.1.0"): Promise<RelOut> => {
    w.dead = false; // each cycle is a new process
    w.exitedByStop = false;
    let out: RelOut | undefined;
    let err: unknown;
    let threw = false;
    try {
      out = await cycleInner(to);
    } catch (e) {
      threw = true;
      err = e;
    }
    // The stop, as the real program runs it, ends before the process exits.
    if (w.stopRun) await w.stopRun;
    // After EVERY run that did not end in a hard kill: the last notice the person has or will get is compared with the truth of that moment.
    endCheck();
    if (threw) throw err;
    // A process that was cut ran nothing more, whatever its code caught on the way: the cycle ends as the cut.
    if (w.dead) throw new Cut();
    return out!;
  };
  const cycleInner = async (to: string): Promise<RelOut> => {
    const rel = new Release(deps());
    const o = await rel.open();
    if (o.kind === "result") return o;
    if (appVer() !== "1.0.0") return { kind: "result", status: "current", note: "" };
    const g = await rel.gate(to);
    if (g) return g;
    if (nodes.get(STAGED)?.kind !== "dir") return { kind: "result", status: "unchecked", note: "no staged copy" };
    return rel.start("1.0.0", to, STAGED);
  };
  /** Runs cycles as separate processes until one ends without a cut or a stop. A cut kills the process (its stop tasks are gone); a stop runs them. */
  /**
   * After every run that did not end in a hard kill (a killed process told nothing more; the next run tells): the LAST notice the person has or will get (the owed ones
   * first, else the last one sent, and a sent one only if no proof of the serving version came after it) is compared with the truth of that moment, both ways: it says
   * "may still run 1.1.0" exactly when the process serves 1.1.0 and it is not proven; what it says of the disk (old back, new live, app missing) is so; and a state that is
   * not good (the new version serving unproven, the old one back with a failed proof, the app missing, a hold at step unproven) has such a notice.
   */
  const endCheck = () => {
    if (w.dead && !w.exitedByStop) return;
    const ver = appVer();
    const cmds = w.calls.map((c, i) => ({ c, i })).filter(({ c }) => c.which === "command");
    // A command that the stop's own killLive ended is no proof, whatever its code says.
    const passed = (v: string) => cmds.filter(({ c }) => c.rc === 0 && !c.killed && !c.endedStopping && c.env.GATE_VERSION === v && c.appVer === v);
    const provenNow = w.serving === ver && passed(w.serving).length > 0;
    const lr = w.calls.map((c, i) => ({ c, i })).filter(({ c }) => c.which === "restart" && c.env.GATE_VERSION === "1.1.0").at(-1)?.i ?? -1;
    // "?" is a process that a failed restart left in an unknown state: it may still run the new version only if the new version's restart was ever started.
    const mayRun = (w.serving === "1.1.0" || (w.serving === "?" && w.everNew)) && !provenNow;
    const failedOld = cmds.filter(({ c, i }) => i > lr && lr >= 0 && c.env.GATE_VERSION === "1.0.0" && c.rc !== 0).at(-1)?.i ?? -1;
    const oldBad = w.serving === "1.0.0" && failedOld >= 0 && !(passed("1.0.0").at(-1)?.i ?? -1 > failedOld);
    const rec = nodes.get(REC);
    const parsed = (text: string) => {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        return undefined; // a record or an owed file that cannot be read says nothing (some rows write one on purpose)
      }
    };
    const unproven = rec?.kind === "file" && (parsed(rec.text) as { step?: string } | undefined)?.step === "unproven";
    const required = mayRun || oldBad || !ver || unproven;
    const owedNodes = [...nodes].filter(([p, n]) => p.endsWith("release-owed.json") && n.kind === "file").flatMap(([, n]) => {
      const list = parsed((n as { text: string }).text);
      return Array.isArray(list) ? (list as { text: string }[]) : [];
    });
    // The owed file holds reasons (events), not a finished text: a notice is owed, its text is made when it is sent.
    const owedCount = owedNodes.length;
    const lastProof = Math.max(-1, ...passed(w.serving).map(({ i }) => i), ...(ver ? passed(ver).map(({ i }) => i) : []));
    const sentIdx = w.notices.length - 1;
    const sentCurrent = sentIdx >= 0 && !(provenNow && (w.noticeAt[sentIdx] ?? 0) <= lastProof);
    const last = owedCount ? "(owed: the text is made when it is sent)" : sentCurrent ? w.notices[sentIdx]! : undefined;
    const why = `serving ${w.serving}, app ${ver || "missing"} (last notice: ${JSON.stringify((last ?? "none").split("\n").slice(0, 3).join(" / ").slice(0, 80))}, record ${rec?.kind === "file" ? rec.text.slice(rec.text.indexOf('"step"')) : "none"}, calls ${w.calls.map((c) => `${c.which}${c.env.GATE_VERSION ?? ""}${c.rc ? "!" : ""}`).join(" ")})`;
    if (required && last === undefined && !w.owedWriteFailed) w.endBad.push(`${why}: the state is not good (new unproven ${mayRun}, old failed proof ${oldBad}, app missing ${!ver}, hold ${unproven}) and no notice is sent or owed`);
    if (last === undefined || owedCount) return;
    const says = last.includes("may still run 1.1.0");
    // The record is the lane's knowledge: a restart of the old version that worked and whose clearing write failed leaves "served" on it, and the notice says so.
    const recServed = rec?.kind === "file" && (parsed(rec.text) as { served?: boolean } | undefined)?.served === true;
    if (says !== mayRun && !(says && recServed)) w.endBad.push(`${why}: the last notice ${says ? "says" : "does not say"} that 1.1.0 may still run, and the process ${mayRun ? "may" : "may not"}`);
    for (const m of last.matchAll(/(\d+\.\d+\.\d+) is (back at|live at|back and proven)/g)) if (m[1] !== ver) w.endBad.push(`${why}: the last notice says "${m[0]}"`);
    if (/APP MISSING/.test(last) && ver) w.endBad.push(`${why}: the last notice says the app is missing`);
    for (const m of last.matchAll(/[Tt]he app (\S+) is missing/g)) if (nodes.get(m[1]!)?.kind === "dir") w.endBad.push(`${why}: the last notice says the app ${m[1]} is missing`);
    if (!ver && !/missing/.test(last)) w.endBad.push(`${why}: the app is missing and the last notice does not say so`);
  };
  const finish = async (): Promise<RelOut> => {
    for (let i = 0; i < 12; i++) {
      try {
        const r = await cycle();
        if (w.stopping) {
          w.stopTasks.length = 0;
          w.stopping = false;
          continue;
        }
        return r;
      } catch (e) {
        if (!(e instanceof Cut)) throw e;
        w.stopTasks.length = 0;
        w.stopping = false;
        w.cutAt = Infinity;
        w.cutOnCall = undefined;
      }
    }
    throw new Error("the entry did not finish in 12 processes");
  };
  const snap = () => {
    const dirs = [...nodes].filter(([, n]) => n.kind === "dir").map(([p, n]) => `${p}=${(n as { ver: string }).ver}`).sort();
    const hold = nodes.get(HOLD);
    const unj = nodes.get(UNJ);
    const afters = w.calls.filter((c) => c.which === "after");
    return {
      dirs,
      hold: hold?.kind === "file" ? (JSON.parse(hold.text) as { version: string; kind: string }) : undefined,
      unjudged: unj?.kind === "file" ? (({ version, tries }) => ({ version, tries }))(JSON.parse(unj.text) as { version: string; tries: number }) : undefined,
      record: nodes.has(REC),
      lastAfter: afters.at(-1)?.env.GATE_RESULT ?? "-",
    };
  };
  return { w, nodes, exec, deps, cycle, finish, snap, appVer, env, opts };
}

/** The expected directory rows, in the order snap() sorts them. */
const D = (...x: string[]) => x.sort();
const calls = (w: ReturnType<typeof world>, which: Which) => w.w.calls.filter((c) => c.which === which);

describe("a release that runs to its end", () => {
  test("the good path: before, swap, restart, command, after with pass, the newest backup stays", async () => {
    const w = world({}, (n) => {
      n.set(`${APP}.bak-oupdate-0.9.0`, { kind: "dir", ver: "0.9.0" });
      n.set(`${APP}.bak-oupdate-0.8.0`, { kind: "dir", ver: "0.8.0" });
    });
    const r = await w.cycle();
    expect(r).toMatchObject({ status: "upgraded" });
    expect(w.w.calls.map((c) => c.which)).toEqual(["before", "restart", "command", "after"]);
    expect(w.snap()).toEqual({ dirs: D(`${APP}=1.1.0`, `${BAK}=1.0.0`), hold: undefined, unjudged: undefined, record: false, lastAfter: "pass" });
    expect(calls(w, "after")[0]!.env).toMatchObject({ GATE_FORMULA: "example", GATE_FROM: "1.0.0", GATE_VERSION: "1.1.0", GATE_RESULT: "pass", GATE_CURRENT: "1.1.0" });
  });

  test("the bad path: hold first, the new one to the failed name, the old one back and proven, after with fail, one notice", async () => {
    const w = world({ newRc: 1 });
    const r = await w.cycle();
    expect(r).toMatchObject({ status: "failed" });
    expect(w.snap()).toEqual({ dirs: D(`${APP}=1.0.0`, `${FAILED}=1.1.0`), hold: { version: "1.1.0", kind: "bad", why: "the command exited 1" } as never, unjudged: undefined, record: false, lastAfter: "fail" });
    expect(calls(w, "command").map((c) => [c.env.GATE_VERSION, c.env.GATE_PHASE])).toEqual([["1.1.0", undefined], ["1.0.0", "restored"]]);
    expect(calls(w, "after")[0]!.env.GATE_CURRENT).toBe("1.0.0");
    expect(w.w.notices).toHaveLength(1);
  });
});

/** The end state of the uninterrupted run of a scenario, and the number of its writes and commands. */
async function reference(sc: Sc) {
  const w = world(sc);
  await w.finish();
  return { snap: w.snap(), ops: w.w.ops };
}

describe("a hard cut or a stop after every single write and every single command ends where the uninterrupted run does", () => {
  const scenarios: [string, Sc][] = [
    ["the good path", {}],
    ["the good path without before and after", { noBefore: true, noAfter: true }],
    ["the bad path (command exit 1)", { newRc: 1 }],
    ["the bad path (restart fails)", { restartRc: 1 }],
    ["a command that answers 75", { newRc: 75 }],
    ["the good path without after", { noAfter: true }],
    ["the good path without before", { noBefore: true }],
    ["the bad path without before and after", { newRc: 1, noBefore: true, noAfter: true }],
    ["the bad path without after", { newRc: 1, noAfter: true }],
    ["a command that answers 75 without before and after", { newRc: 75, noBefore: true, noAfter: true }],
  ];
  for (const [name, sc] of scenarios) {
    test(`${name}: cut`, async () => {
      const ref = await reference(sc);
      expect(ref.ops).toBeGreaterThan(5);
      for (let k = 1; k <= ref.ops; k++) {
        const w = world(sc);
        w.w.cutAt = k;
        await w.finish();
        expect({ k, ...w.snap() }).toEqual({ k, ...ref.snap });
        expect({ k, audit: audit(w, sc) }).toEqual({ k, audit: [] });
        if (sc.newRc === 1) expect({ k, notices: w.w.notices.length >= 1 }).toEqual({ k, notices: true });
      }
    });
    test(`${name}: stop signal`, async () => {
      const ref = await reference(sc);
      for (let k = 1; k <= ref.ops; k++) {
        const w = world(sc);
        w.w.stopAt = k;
        await w.finish();
        expect({ k, ...w.snap() }).toEqual({ k, ...ref.snap });
        expect({ k, audit: audit(w, sc) }).toEqual({ k, audit: [] });
        // After a stop no command started without force while stopping was set.
        // The one forced command that is not after is the stop task's restart of the old version.
        for (const c of w.w.calls) if (c.which !== "after" && !(c.which === "restart" && c.env.GATE_VERSION === "1.0.0")) expect(c.force).toBe(false);
      }
    });
  }

  for (const [name, sc] of scenarios) {
    test(`${name}: a hard kill at every step of the stop work, then two more runs`, async () => {
      const ref = await reference(sc);
      let cuts = 0;
      for (let k = 1; k <= ref.ops; k++) {
        const probe = world(sc);
        probe.w.stopAt = k;
        await probe.finish();
        // The operations from the stop signal to the end of the stop tasks: the process is killed at each of them in turn.
        for (let c = k + 1; c <= probe.w.stopEndOps; c++) {
          const w = world(sc);
          w.w.stopAt = k;
          w.w.cutAt = c;
          await w.finish();
          // Two more runs: whatever the cut left, the end state is the uninterrupted one.
          for (let more = 0; more < 2; more++) await w.cycle().catch(() => undefined);
          cuts++;
          expect({ k, c, ...w.snap() }).toEqual({ k, c, ...ref.snap });
          expect({ k, c, audit: audit(w, sc) }).toEqual({ k, c, audit: [] });
        }
      }
      expect(cuts).toBeGreaterThan(0);
    });
  }

  test("the same attempt cut off three times is not judged, never bad (its own end state)", async () => {
    const w = world({});
    w.w.cutOnCall = { which: "command", n: 1 };
    await w.finish().catch(() => {});
    // The first process was cut at its command; the second is cut at its command too; the third finds the attempt used twice.
    const w2 = world({});
    for (const n of [1, 2, 3]) {
      w2.w.cutOnCall = { which: "command", n };
      await expect(w2.cycle()).rejects.toBeInstanceOf(Cut);
      w2.w.stopTasks.length = 0;
    }
    w2.w.cutOnCall = undefined;
    const r = await w2.cycle();
    expect(r).toMatchObject({ status: "unchecked" });
    expect(calls(w2, "command").map((c) => c.env.GATE_VERSION)).toEqual(["1.1.0", "1.1.0", "1.1.0", "1.0.0"]);
    expect(w2.snap()).toMatchObject({ dirs: D(`${APP}=1.0.0`, `${STAGED}=1.1.0`), hold: undefined, record: false, lastAfter: "unjudged" });
    expect(audit(w2, {})).toEqual([]);
  });
});

describe("before", () => {
  test("exit 75: the record is removed, nothing is owed, the copy stays, the note says why, the next run asks again", async () => {
    const w = world({ beforeRc: 75, beforeOut: "a backup is running\n" });
    const r = await w.cycle();
    expect(r).toEqual({ kind: "result", status: "unchecked", note: "example waits: before says not now: a backup is running" });
    expect(w.snap()).toEqual({ dirs: D(`${APP}=1.0.0`, `${STAGED}=1.1.0`), hold: undefined, unjudged: undefined, record: false, lastAfter: "-" });
    expect(calls(w, "after")).toHaveLength(0);
    await w.cycle();
    expect(calls(w, "before")).toHaveLength(2);
  });
  test.each([[1], [2], [74], [76], [127]])("exit %i is a failure: after with none, nothing swapped", async (rc) => {
    const w = world({ beforeRc: rc });
    const r = await w.cycle();
    expect(r).toMatchObject({ status: "failed" });
    expect(calls(w, "after").map((c) => c.env.GATE_RESULT)).toEqual(["none"]);
    expect(w.snap().dirs).toEqual(D(`${APP}=1.0.0`, `${STAGED}=1.1.0`));
    expect(w.snap().record).toBe(false);
  });
  test("the backup name taken: held, nothing moved, before not called", async () => {
    for (const kind of ["dir", "link", "file"] as const) {
      const w = world({}, (n) => n.set(BAK, kind === "dir" ? { kind, ver: "0.0.1" } : kind === "file" ? { kind, text: "" } : { kind }));
      const r = await w.cycle();
      expect(r).toMatchObject({ status: "held" });
      expect(calls(w, "before")).toHaveLength(0);
      expect(w.nodes.has(REC)).toBe(false);
      expect(w.nodes.get(APP)).toEqual({ kind: "dir", ver: "1.0.0" });
    }
  });
  test("a link in place of the staged copy: held, nothing moved, before not called", async () => {
    const w = world({}, (n) => n.set(STAGED, { kind: "link" }));
    const r = await new Release(w.deps()).start("1.0.0", "1.1.0", STAGED);
    expect(r).toMatchObject({ status: "held" });
    expect(calls(w, "before")).toHaveLength(0);
    expect(w.nodes.get(STAGED)).toEqual({ kind: "link" });
  });
  test("a link in place of the installed app: held, nothing moved, before not called", async () => {
    const w = world({}, (n) => n.set(APP, { kind: "link" }));
    const r = await new Release(w.deps()).start("1.0.0", "1.1.0", STAGED);
    expect(r).toMatchObject({ status: "held" });
    expect(calls(w, "before")).toHaveLength(0);
    expect(w.nodes.get(APP)).toEqual({ kind: "link" });
    expect(w.nodes.has(BAK)).toBe(false);
    // The record is not opened: the check in start is what keeps one from being written (the loop-top version check would hold the case, but with a record on disk).
    expect(w.nodes.has(REC)).toBe(false);
  });
});

describe("the swap", () => {
  test("the second rename fails: the first is undone at once, after with none", async () => {
    const w = world({ mvFail: (f, t) => f === STAGED && t === APP });
    const r = await w.cycle();
    expect(r).toMatchObject({ status: "failed" });
    expect(w.snap().dirs).toEqual(D(`${APP}=1.0.0`, `${STAGED}=1.1.0`));
    expect(calls(w, "after").map((c) => c.env.GATE_RESULT)).toEqual(["none"]);
    expect(calls(w, "restart")).toHaveLength(0);
  });
  test("the installed version is a person's own: nothing moved, after not called, one notice", async () => {
    const w = world({ newRc: 1 });
    w.w.cutOnCall = { which: "restart", n: 1 };
    await expect(w.cycle()).rejects.toBeInstanceOf(Cut);
    (w.nodes.get(APP) as { ver: string }).ver = "9.9.9";
    w.w.cutOnCall = undefined;
    const r = await w.cycle();
    expect(r).toMatchObject({ status: "held" });
    const before = [...w.nodes.keys()].sort();
    await w.cycle();
    expect([...w.nodes.keys()].sort()).toEqual(before);
    expect(calls(w, "after")).toHaveLength(0);
    expect(w.w.notices).toHaveLength(1);
  });
});

describe("the proof", () => {
  test.each([
    ["restart exits 1", { restartRc: 1 }],
    ["restart times out", { restartRc: "timeout" }],
    ["command exits 1", { newRc: 1 }],
    ["command exits 2", { newRc: 2 }],
    ["command exits 74", { newRc: 74 }],
    ["command exits 76", { newRc: 76 }],
    ["command times out", { newRc: "timeout" }],
    ["command is killed", { newRc: "killed" }],
  ] as [string, Sc][])("%s: bad, held, back, after with fail", async (_n, sc) => {
    const w = world(sc);
    const r = await w.cycle();
    expect(r).toMatchObject({ status: "failed" });
    expect(w.snap()).toMatchObject({ dirs: D(`${APP}=1.0.0`, `${FAILED}=1.1.0`), hold: { version: "1.1.0", kind: "bad" }, record: false, lastAfter: "fail" });
    expect(w.nodes.get(HOLD)).toBeDefined();
  });
  test("the hold is written before the new version leaves the app's name", async () => {
    const w = world({ newRc: 1 });
    w.w.cutOnCall = undefined;
    // Cut at the first rename after the verdict: the hold must already be on disk.
    const ref = await reference({ newRc: 1 });
    let seen = false;
    for (let k = 1; k <= ref.ops && !seen; k++) {
      const x = world({ newRc: 1 });
      x.w.cutAt = k;
      try {
        await x.cycle();
      } catch {
        if (x.nodes.get(FAILED)) {
          expect(x.nodes.has(HOLD)).toBe(true);
          seen = true;
        }
      }
    }
    expect(seen).toBe(true);
    expect(w.nodes.has(HOLD)).toBe(false);
  });
  test("the old version is not proven: after is NOT called, one loud notice, the host stays out; a rerun says nothing more", async () => {
    const w = world({ newRc: 1, oldRc: 1 });
    const r = await w.cycle();
    expect(r).toMatchObject({ status: "failed" });
    expect(calls(w, "after")).toHaveLength(0);
    expect(w.w.notices).toHaveLength(1);
    expect(w.w.notices[0]).toContain("NOT PROVEN");
    const again = await w.cycle();
    expect(again).toMatchObject({ status: "held" });
    expect(w.w.notices).toHaveLength(1);
    expect(calls(w, "after")).toHaveLength(0);
    expect(w.nodes.has(REC)).toBe(true);
  });
  test("the old version's restart fails: not proven, after not called", async () => {
    const w = world({ newRc: 1, oldRestartRc: 1 });
    await w.cycle();
    expect(calls(w, "after")).toHaveLength(0);
    expect(w.w.notices).toHaveLength(1);
  });
  test("the stop task after a bad verdict whose old version is not proven does not call after", async () => {
    const w = world({ newRc: 1, oldRc: 1 });
    await w.cycle();
    const before = calls(w, "after").length;
    for (const t of w.w.stopTasks) await t(() => {});
    expect(calls(w, "after")).toHaveLength(before);
  });
  test("after fails: no version changes, the record stays with after owed, one notice, the next run calls it again", async () => {
    const w = world({ afterRcs: [1, 1, 0] });
    const first = await w.cycle();
    expect(first).toMatchObject({ status: "failed" });
    expect(w.snap().dirs).toEqual(D(`${APP}=1.1.0`, `${BAK}=1.0.0`));
    expect(w.nodes.has(REC)).toBe(true);
    expect(parseRecord((w.nodes.get(REC) as { text: string }).text)).toMatchObject({ afterOwed: true });
    expect(w.w.notices).toHaveLength(1);
    const second = await w.cycle();
    expect(second).toMatchObject({ status: "failed" });
    expect(w.w.notices).toHaveLength(1);
    const third = await w.cycle();
    expect(third).toMatchObject({ status: "upgraded" });
    expect(calls(w, "after")).toHaveLength(3);
    expect(w.nodes.has(REC)).toBe(false);
  });
});

describe("the next run", () => {
  test("the app is missing: the backup goes back first, also with no release block; with an unreadable record nothing is moved and the notice names the backup", async () => {
    const w = world({}, (n) => {
      n.delete(APP);
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.set(STAGED, { kind: "dir", ver: "1.1.0" });
    });
    // The block is gone from the config: the old bundle still goes back.
    const rec = { v: 1, entry: "example", app: APP, from: "1.0.0", to: "1.1.0", backup: BAK, staged: STAGED, failed: FAILED, step: "run", attempts: 1, afterOwed: true };
    w.nodes.set(REC, { kind: "file", text: JSON.stringify(rec) });
    const gone = await new Release(w.deps()).openGone();
    expect(gone).toMatchObject({ kind: "result", status: "held" });
    expect(w.nodes.get(APP)).toEqual({ kind: "dir", ver: "1.0.0" });
    expect(calls(w, "after")).toHaveLength(0);
    // An unreadable record with the app missing: nothing is moved; the notice names the backup.
    const u = world({}, (n) => {
      n.delete(APP);
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.set(REC, { kind: "file", text: "{not json" });
    });
    const r = await new Release(u.deps()).open();
    expect(r).toMatchObject({ status: "held" });
    expect(u.nodes.has(APP)).toBe(false);
    expect(u.w.notices).toHaveLength(1);
    expect(u.w.notices[0]).toContain(BAK);
    expect(calls(u, "after")).toHaveLength(0);
  });
  test("the app is missing with the releases unreachable: the old bundle is back before the network is asked", async () => {
    const w = world({ newRc: 1 });
    w.w.cutOnCall = { which: "restart", n: 1 };
    await expect(w.cycle()).rejects.toBeInstanceOf(Cut);
    // The cut between the two renames of a swap: the app is gone, the old bundle is at the backup name.
    const w2 = world({}, (n) => {
      n.delete(APP);
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.delete(STAGED);
      n.set(REC, { kind: "file", text: JSON.stringify({ v: 1, entry: "example", app: APP, from: "1.0.0", to: "1.1.0", backup: BAK, staged: STAGED, failed: FAILED, step: "run", attempts: 0, afterOwed: true }) });
    });
    const rel = new Release(w2.deps());
    const o = await rel.open();
    expect(w2.nodes.get(APP)).toEqual({ kind: "dir", ver: "1.0.0" });
    // The old bundle is back, no staged copy and no backup lie anywhere: the release is withdrawn (with or without a debt), the host is given back (after none) and the record closed.
    expect(o).toMatchObject({ kind: "continue" });
    expect(afterOf(w2)).toEqual(["none"]);
    expect(w2.nodes.has(REC)).toBe(false);
  });
  test("a record that names another app path, or matches no disk state: nothing moved, after not called, held", async () => {
    const base = { v: 1, entry: "example", from: "1.0.0", to: "1.1.0", backup: BAK, staged: STAGED, failed: FAILED, step: "back", attempts: 1, afterOwed: true, verdict: "bad" };
    const other = world({}, (n) => n.set(REC, { kind: "file", text: JSON.stringify({ ...base, app: "/srv/apps/Other.app" }) }));
    expect(await new Release(other.deps()).open()).toMatchObject({ status: "held" });
    // The step says the new one is in place and the backup is there, but the app is the old version and no failed copy exists.
    const odd = world({}, (n) => {
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.set(REC, { kind: "file", text: JSON.stringify({ ...base, app: APP }) });
    });
    const dirsOf = (x: typeof odd) => [...x.nodes].filter(([, n]) => n.kind !== "file").map(([p]) => p).sort();
    const before = dirsOf(odd);
    expect(await new Release(odd.deps()).open()).toMatchObject({ status: "held" });
    expect(dirsOf(odd)).toEqual(before);
    expect(calls(odd, "after")).toHaveLength(0);
  });
  test("a stop between the two renames: the second rename is finished, not left open", async () => {
    const w = world({ noBefore: true });
    // The stop arrives after the first rename of the swap (operation 3: record write, mv of the temp name, then the first rename).
    const ref = await reference({ noBefore: true });
    expect(ref.ops).toBeGreaterThan(3);
    for (let k = 1; k <= 6; k++) {
      const x = world({ noBefore: true });
      x.w.stopAt = k;
      await x.cycle().catch(() => undefined); // the process ends when the stop tasks end
      const app = x.nodes.get(APP);
      expect(app === undefined).toBe(false);
    }
    expect(w.nodes.has(REC)).toBe(false);
  });
});

describe("not judged (command exit 75)", () => {
  test("the old version goes back and is proven, after gets unjudged, no hold, no failure, the note carries the last line", async () => {
    const w = world({ newRc: 75 });
    const r = await w.cycle();
    expect(r).toEqual({ kind: "result", status: "unchecked", note: "example: 1.1.0 not judged, tried again later: command said rc 75" });
    expect(w.snap()).toEqual({ dirs: D(`${APP}=1.0.0`, `${STAGED}=1.1.0`), hold: undefined, unjudged: { version: "1.1.0", tries: 1 }, record: false, lastAfter: "unjudged" });
    expect(calls(w, "after")[0]!.env.GATE_CURRENT).toBe("1.0.0");
    expect(w.w.notices).toHaveLength(0);
    expect(calls(w, "command").map((c) => c.env.GATE_VERSION)).toEqual(["1.1.0", "1.0.0"]);
  });
  test("a new try only after 20 hours; the third try without a verdict holds it with a notice that says it was never judged", async () => {
    const w = world({ newRc: 75 });
    await w.cycle();
    // Within the 20 hours: not tried, one line.
    w.w.clock += UNJUDGED_WAIT_MS - 1;
    const early = await w.cycle();
    expect(early).toMatchObject({ status: "unchecked", note: "example: 1.1.0 not judged, tried again later" });
    expect(calls(w, "command")).toHaveLength(2);
    w.w.clock += 1;
    await w.cycle();
    expect(w.snap().unjudged).toEqual({ version: "1.1.0", tries: 2 });
    w.w.clock += UNJUDGED_WAIT_MS;
    const third = await w.cycle();
    expect(UNJUDGED_TRIES).toBe(3);
    expect(third).toMatchObject({ status: "held" });
    expect(w.snap().hold).toMatchObject({ version: "1.1.0", kind: "unjudged" });
    expect(w.w.notices).toHaveLength(1);
    expect(w.w.notices[0]).toContain("never judged");
    expect(w.w.notices[0]).not.toContain("FAILED");
    // A held version is not tried, staged or downloaded again.
    const after = await w.cycle();
    expect(after).toMatchObject({ status: "unchecked" });
    expect(calls(w, "command")).toHaveLength(6);
  });
  test("a newer version after two tries starts at zero", async () => {
    const w = world({ newRc: 75 });
    await w.cycle();
    w.w.clock += UNJUDGED_WAIT_MS;
    await w.cycle();
    expect(w.snap().unjudged).toEqual({ version: "1.1.0", tries: 2 });
    const rel = new Release(w.deps());
    expect(await rel.gate("1.2.0")).toBeUndefined();
    expect(await rel.gate("1.1.0")).toMatchObject({ status: "unchecked" });
  });
  test("75 while the old version is proven is no proof: the bad path", async () => {
    const w = world({ newRc: 75, oldRc: 75 });
    const r = await w.cycle();
    expect(r).toMatchObject({ status: "failed" });
    expect(calls(w, "after")).toHaveLength(0);
    expect(w.w.notices).toHaveLength(1);
  });
  test("a version that passes ends its count", async () => {
    const w = world({ newRc: 75 });
    await w.cycle();
    expect(w.nodes.has(UNJ)).toBe(true);
    w.w.clock += UNJUDGED_WAIT_MS;
    const ok = world({});
    ok.nodes.set(UNJ, { kind: "file", text: JSON.stringify({ version: "1.1.0", tries: 2, last: -UNJUDGED_WAIT_MS }) });
    await ok.cycle();
    expect(ok.nodes.has(UNJ)).toBe(false);
  });
});

describe("a stop signal", () => {
  test("a stop starts no new step: a run that is stopped sends at most the one notice that names where the old bundle lies", async () => {
    const ref = await reference({});
    for (let k = 1; k < ref.ops; k++) {
      const w = world({});
      w.w.stopAt = k;
      await w.cycle().catch(() => undefined); // the process ends when the stop tasks end
      // A stop that finds an unproven new version live puts the old bundle back and sends the one notice that names both paths; any other stop sends none.
      if (w.w.stopping) expect({ k, notices: w.w.notices.filter((n) => !n.includes(BAK)) }).toEqual({ k, notices: [] });
      expect({ k, count: w.w.notices.length <= 1 }).toEqual({ k, count: true });
    }
  });
  test("after before ran and there is no verdict, the stop task calls after with none and the version in use; the record stays", async () => {
    const ref = world({});
    await ref.cycle();
    const w = world({});
    w.w.stopAt = ref.w.callOps[0]! + 1;
    await w.cycle().catch(() => undefined); // the process ends when the stop tasks end
    expect(w.w.stopping).toBe(true);
    const afters = calls(w, "after");
    expect(afters.map((c) => [c.env.GATE_RESULT, c.env.GATE_CURRENT, c.force])).toEqual([["none", "1.0.0", true]]);
    expect(w.nodes.has(REC)).toBe(true);
  });
});

describe("a held version", () => {
  test("a version held on this host is not tried again; a newer one is", async () => {
    const w = world({ newRc: 1 });
    await w.cycle();
    const calls0 = w.w.calls.length;
    const again = await w.cycle();
    expect(again).toMatchObject({ status: "unchecked" });
    expect(w.w.calls.length).toBe(calls0);
    expect(await new Release(w.deps()).gate("1.2.0")).toBeUndefined();
  });
});

describe("a dry run", () => {
  test("moves nothing, runs nothing, writes no record", async () => {
    const w = world({});
    w.w.dryRun = true;
    const rel = new Release(w.deps());
    const r = await rel.start("1.0.0", "1.1.0", STAGED);
    expect(r).toMatchObject({ status: "unchecked" });
    expect(w.w.calls).toHaveLength(0);
    expect(w.w.ops).toBe(0);
    expect(w.nodes.has(REC)).toBe(false);
    expect(w.w.says.join("\n")).toContain("would release 1.1.0");
  });
  test("an open record is said, not finished", async () => {
    const w = world({}, (n) => n.set(REC, { kind: "file", text: JSON.stringify({ v: 1, entry: "example", app: APP, from: "1.0.0", to: "1.1.0", backup: BAK, staged: STAGED, failed: FAILED, step: "run", attempts: 1, afterOwed: true }) }));
    w.w.dryRun = true;
    const r = await new Release(w.deps()).open();
    expect(r).toMatchObject({ status: "unchecked" });
    expect(w.w.calls).toHaveLength(0);
    expect(w.w.ops).toBe(0);
    expect(w.w.says.join("\n")).toContain("would be finished first");
  });
});

describe("the lock and the lists beside the app", () => {
  test("a second run leaves the entry alone with one line", async () => {
    const touched: string[] = [];
    const env = new Proxy({}, { get: (_t, k) => (k === "mkdir" ? async () => void touched.push("mkdir") : () => void touched.push(String(k))) }) as unknown as AppEnv;
    const r = await appBundleUpgrade(env, undefined as never, bundle(), { dryRun: false, host: "h", stateDir: STATE, notify: () => {}, detachedLog: "/dev/null", lock: { take: async () => false, release: async () => {} } });
    expect(r.status).toBe("unchecked");
    expect(r.log).toEqual(["  example: another run holds this entry's release lock; left alone"]);
    expect(touched).toEqual(["mkdir"]);
  });
  test("only real directories named exactly <app>.bak-oupdate-<x.y.z> are backups", async () => {
    const out = [`/srv/apps/Example.app.bak-oupdate-1.0.0`, `/srv/apps/Example.app.bak-oupdate-1.0.0x`, `/srv/apps/Example.app.bak-oupdate-0.9`, `/srv/apps/Example.app.bak-oupdate-0.8.0\n`, `/srv/apps/Other.app.bak-oupdate-0.7.0`, `/srv/apps/Example.app.bak-oupdate-0.6.0`].join("\0");
    const exec: Exec = async (argv) => {
      expect(argv).toContain("-type");
      expect(argv[argv.indexOf("-type") + 1]).toBe("d");
      return { rc: 0, out, err: "" };
    };
    const list = await backupsBeside({ exec } as unknown as AppEnv, APP);
    expect(list).toEqual([
      { path: `${APP}.bak-oupdate-1.0.0`, ver: "1.0.0" },
      { path: `${APP}.bak-oupdate-0.6.0`, ver: "0.6.0" },
    ]);
    expect(await backupsBeside({ exec: async () => ({ rc: 1, out: "", err: "" }) } as unknown as AppEnv, APP)).toBeUndefined();
  });
  test("the old backups go and the newest stays; a listing that was not made removes none", async () => {
    const w = world({}, (n) => {
      n.set(`${APP}.bak-oupdate-0.9.0`, { kind: "dir", ver: "0.9.0" });
      n.set(`${APP}.bak-oupdate-0.10.0`, { kind: "dir", ver: "0.10.0" });
    });
    await w.cycle();
    expect(w.snap().dirs).toEqual(D(`${APP}=1.1.0`, `${BAK}=1.0.0`));
    const x = world({});
    const d = x.deps();
    d.backups = async () => undefined;
    x.nodes.set(`${APP}.bak-oupdate-0.9.0`, { kind: "dir", ver: "0.9.0" });
    const rel = new Release(d);
    await rel.start("1.0.0", "1.1.0", STAGED);
    expect(x.nodes.has(`${APP}.bak-oupdate-0.9.0`)).toBe(true);
  });
});

// ── the settling rows of the review: each runs on the lane's own releaseDeps, whose exec is the run's wrapper (a timeout that is not soft throws) ──

/** The record a run leaves behind, written by hand for a row that starts from one. */
const recOf = (over: Record<string, unknown> = {}) => ({ v: 1, entry: "example", app: APP, from: "1.0.0", to: "1.1.0", backup: BAK, staged: STAGED, failed: FAILED, step: "run", attempts: 0, afterOwed: true, ...over });
const put = (n: Map<string, Node>, rec: Record<string, unknown>) => n.set(REC, { kind: "file", text: JSON.stringify(rec) });
const afterOf = (w: ReturnType<typeof world>) => calls(w, "after").map((c) => c.env.GATE_RESULT);

describe("a timeout is a result of the release, not an exception out of it", () => {
  test.each([
    ["the restart", { restartRc: "timeout" }],
    ["the command", { newRc: "timeout" }],
  ] as [string, Sc][])("%s timing out: the old version goes back, held, proven, after with fail, in the same run", async (_n, sc) => {
    const w = world(sc);
    const r = await w.cycle();
    expect(r).toMatchObject({ status: "failed" });
    expect(w.snap()).toMatchObject({ dirs: D(`${APP}=1.0.0`, `${FAILED}=1.1.0`), hold: { version: "1.1.0", kind: "bad" }, record: false, lastAfter: "fail" });
    expect(audit(w, sc)).toEqual([]);
  });
  test("the old version's proof timing out: not proven, after not called, the loud notice once, the record kept", async () => {
    const w = world({ newRc: 1, oldRc: "timeout" });
    const r = await w.cycle();
    expect(r).toMatchObject({ status: "failed" });
    expect(calls(w, "after")).toHaveLength(0);
    expect(w.w.notices).toHaveLength(1);
    expect(w.w.notices[0]).toContain("NOT PROVEN");
    expect(parseRecord((w.nodes.get(REC) as { text: string }).text)).toMatchObject({ step: "unproven" });
  });
  test("after timing out is a failed after: owed, one notice, called again by the next run", async () => {
    const w = world({ afterRcs: ["timeout", "timeout", 0] });
    expect(await w.cycle()).toMatchObject({ status: "failed" });
    expect(await w.cycle()).toMatchObject({ status: "failed" });
    expect(w.w.notices).toHaveLength(1);
    expect(await w.cycle()).toMatchObject({ status: "upgraded" });
    expect(w.nodes.has(REC)).toBe(false);
  });
  test("before timing out: after with none in the same run, nothing swapped", async () => {
    const w = world({ beforeRc: "timeout" });
    expect(await w.cycle()).toMatchObject({ status: "failed" });
    expect(afterOf(w)).toEqual(["none"]);
    expect(w.snap().dirs).toEqual(D(`${APP}=1.0.0`, `${STAGED}=1.1.0`));
  });
});

describe("a record at swap with the old bundle in place asks before again", () => {
  test("after with none, the record closed, before asked again ahead of the first restart", async () => {
    const w = world({}, (n) => put(n, recOf({ step: "swap" })));
    await w.cycle();
    expect(w.w.calls.map((c) => c.which)).toEqual(["after", "before", "restart", "command", "after"]);
    expect(afterOf(w)).toEqual(["none", "pass"]);
    expect(audit(w, {})).toEqual([]);
  });
});

describe("a taken failed name does not stop the going back", () => {
  test("a failed copy of the same version that is still there is removed before the record is written", async () => {
    const w = world({ newRc: 1 }, (n) => n.set(FAILED, { kind: "dir", ver: "0.0.9" }));
    const r = await w.cycle();
    expect(r).toMatchObject({ status: "failed" });
    expect(w.snap().dirs).toEqual(D(`${APP}=1.0.0`, `${FAILED}=1.1.0`));
    expect(audit(w, { newRc: 1 })).toEqual([]);
  });
  test("one that cannot be removed holds the entry before before is called", async () => {
    const w = world({}, (n) => n.set(FAILED, { kind: "link" }));
    const r = await w.cycle();
    expect(r).toMatchObject({ status: "held" });
    expect(calls(w, "before")).toHaveLength(0);
    expect(w.nodes.has(REC)).toBe(false);
  });
});

describe("the second rename and its undo both fail", () => {
  test("the record stays at swap, after is not called, one notice names the backup, the next run puts the old bundle back", async () => {
    let broken = true;
    const w = world({ mvFail: (f, t) => broken && t === APP && (f === STAGED || f === BAK) });
    const r = await w.cycle();
    expect(r).toMatchObject({ status: "failed" });
    expect(w.nodes.has(APP)).toBe(false);
    expect(w.nodes.has(REC)).toBe(true);
    expect(calls(w, "after")).toHaveLength(0);
    expect(w.w.notices).toHaveLength(1);
    expect(w.w.notices[0]).toContain(BAK);
    broken = false;
    await w.cycle();
    expect(w.nodes.get(APP)).toBeDefined();
    expect(audit(w, {})).toEqual([]);
  });
});

describe("a failed after(none) is not dropped", () => {
  test("before fails and after(none) fails: the record stays, the next run calls after(none) again", async () => {
    const w = world({ beforeRc: 1, afterRcs: [1, 0] });
    expect(await w.cycle()).toMatchObject({ status: "failed" });
    expect(w.nodes.has(REC)).toBe(true);
    await w.cycle();
    expect(afterOf(w).slice(0, 2)).toEqual(["none", "none"]);
  });
  test("the swap is undone and after(none) fails: the record stays at swap", async () => {
    const w = world({ mvFail: (f, t) => f === STAGED && t === APP, afterRcs: [1, 0, 0, 0] });
    expect(await w.cycle()).toMatchObject({ status: "failed" });
    expect(w.nodes.has(REC)).toBe(true);
    expect(parseRecord((w.nodes.get(REC) as { text: string }).text)).toMatchObject({ step: "swap" });
  });
});

describe("the stop task", () => {
  test("a held entry disarms it: a person's own version in place is not given after(none)", async () => {
    const w = world({ newRc: 1 });
    w.w.cutOnCall = { which: "restart", n: 1 };
    await expect(w.cycle()).rejects.toBeInstanceOf(Cut);
    (w.nodes.get(APP) as { ver: string }).ver = "9.9.9";
    w.w.cutOnCall = undefined;
    w.w.stopTasks.length = 0;
    await w.cycle();
    expect(w.w.stopTasks).toHaveLength(0);
  });
  test("a stop inside the going back finishes the pair of renames even with a verdict", async () => {
    let broken = true;
    const w = world({ newRc: 1, mvFail: (f, t) => broken && f === BAK && t === APP });
    expect(await w.cycle()).toMatchObject({ status: "failed" });
    expect(w.nodes.has(APP)).toBe(false);
    broken = false;
    w.w.stopping = true;
    await new Release(w.deps()).open();
    expect(w.nodes.get(APP)).toEqual({ kind: "dir", ver: "1.0.0" });
    expect(calls(w, "after")).toHaveLength(0);
  });
  test("with a pass verdict and after owed, it calls after(pass) and the record says it is no longer owed", async () => {
    const w = world({ afterRcs: [1, 0] });
    expect(await w.cycle()).toMatchObject({ status: "failed" });
    expect(afterOf(w)).toEqual(["pass"]);
    expect(w.w.stopTasks).toHaveLength(0); // the entry has ended: its stop task is disarmed (a later signal finds the record, not a left-over task)
    w.w.stopping = true;
    await new Release(w.deps()).open();
    expect(afterOf(w)).toEqual(["pass", "pass"]);
    expect(parseRecord((w.nodes.get(REC) as { text: string }).text)).toMatchObject({ afterOwed: false });
  });
  test("a stop at step run gives the turn back; the next run asks before again ahead of the restart", async () => {
    const x = world({}, (n) => {
      n.delete(STAGED);
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.set(APP, { kind: "dir", ver: "1.1.0" });
      put(n, recOf({ step: "run" }));
    });
    x.w.stopping = true;
    expect(await new Release(x.deps()).open()).toMatchObject({ status: "unchecked" });
    for (const t of [...x.w.stopTasks]) await t(() => {});
    expect(afterOf(x)).toEqual(["none"]);
    expect(parseRecord((x.nodes.get(REC) as { text: string }).text)).toMatchObject({ turnBack: true });
    x.w.stopping = false;
    x.w.calls.length = 0;
    x.w.stopTasks.length = 0;
    await x.cycle();
    expect(x.w.calls.map((c) => c.which).slice(0, 3)).toEqual(["after", "before", "restart"]);
  });
  test("before saying not now on that run waits with the record kept; refusing holds it with after not called", async () => {
    const mk = (beforeRc: number) =>
      world({ beforeRc }, (n) => {
        n.delete(STAGED);
        n.set(BAK, { kind: "dir", ver: "1.0.0" });
        n.set(APP, { kind: "dir", ver: "1.1.0" });
        put(n, recOf({ step: "run", turnBack: true }));
      });
    const wait = mk(75);
    expect(await wait.cycle()).toMatchObject({ status: "unchecked" });
    expect(wait.nodes.has(REC)).toBe(true);
    expect(calls(wait, "restart")).toHaveLength(0);
    const refuse = mk(1);
    expect(await refuse.cycle()).toMatchObject({ status: "held" });
    expect(calls(refuse, "after")).toHaveLength(0);
    expect(refuse.w.notices).toHaveLength(1);
  });
});

describe("the one-notice memory", () => {
  test("a second release that ends unproven is told again, and the key names the versions", async () => {
    const w = world({ newRc: 1, oldRc: 1 });
    await w.cycle();
    expect(w.w.notices).toHaveLength(1);
    w.nodes.delete(REC);
    w.nodes.delete(HOLD);
    w.nodes.set(STAGED, w.nodes.get(FAILED)!);
    w.nodes.delete(FAILED);
    await w.cycle();
    expect(w.w.notices.filter((t) => t.includes("NOT PROVEN"))).toHaveLength(2);
  });
  test("a dry run sends none and records none", async () => {
    const w = world({}, (n) => n.set(REC, { kind: "file", text: "{not json" }));
    w.w.dryRun = true;
    await w.cycle();
    expect(w.w.notices).toHaveLength(0);
    expect(w.nodes.has(`${STATE}/appbundle/example/release-noticed.txt`)).toBe(false);
    expect(w.w.writes).toBe(0); // not even a file that is removed again
  });
});

describe("a record or a hold that cannot be read holds the entry", () => {
  test("the record: held, nothing moved, one notice", async () => {
    const w = world({ readFails: [REC] }, (n) => put(n, recOf({ step: "run" })));
    const before = [...w.nodes.keys()].sort();
    expect(await w.cycle()).toMatchObject({ status: "held" });
    // nothing moved; the only new file is the marker that keeps the notice to one
    expect([...w.nodes.keys()].filter((k) => !k.endsWith("/release-noticed.txt")).sort()).toEqual(before);
    expect(w.nodes.has(`${STATE}/appbundle/example/release-noticed.txt`)).toBe(true);
    expect(w.w.notices).toHaveLength(1);
    expect(w.w.calls).toHaveLength(0);
  });
  test("the hold: the version is not tried", async () => {
    const w = world({ readFails: [HOLD] });
    expect(await w.cycle()).toMatchObject({ status: "held" });
    expect(w.w.calls).toHaveLength(0);
    expect(w.w.notices).toHaveLength(1);
    expect(w.w.notices[0]).toContain("could not be read");
  });
});

describe("the entry whose block is gone", () => {
  test("a record of another app path moves nothing", async () => {
    const w = world({}, (n) => {
      n.delete(APP);
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      put(n, recOf({ app: "/srv/apps/Other.app" }));
    });
    expect(await new Release(w.deps()).openGone()).toMatchObject({ status: "held" });
    expect(w.nodes.has(APP)).toBe(false);
  });
  test("with neither the block nor stageOnly, a missing app still gets its backup back, under the entry's lock", async () => {
    const w = world({}, (n) => {
      n.delete(APP);
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.delete(STAGED);
      put(n, recOf({ step: "run" }));
    });
    const plain: AppBundle = { name: "example", app: APP, repo: "owner/example", asset: "x" };
    const taken: string[] = [];
    const lock = { take: async (p: string) => (taken.push(p), true), release: async () => {} };
    const r = await appBundleUpgrade(w.env, undefined as never, plain, { ...w.opts(), lock });
    expect(r.status).toBe("held");
    expect(w.nodes.get(APP)).toEqual({ kind: "dir", ver: "1.0.0" });
    expect(taken).toEqual([`${STATE}/appbundle/example/release.lock`]);
    const busy = world({}, (n) => {
      n.delete(APP);
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      put(n, recOf({ step: "run" }));
    });
    const left = await appBundleUpgrade(busy.env, undefined as never, plain, { ...busy.opts(), lock: { take: async () => false, release: async () => {} } });
    expect(left.status).toBe("unchecked");
    expect(busy.nodes.has(APP)).toBe(false);
  });
});

describe("a start that does not fit moves nothing", () => {
  test("an app that is a link", async () => {
    const w = world({}, (n) => n.set(APP, { kind: "link" }));
    const r = await new Release(w.deps()).start("1.0.0", "1.1.0", STAGED);
    expect(r).toMatchObject({ status: "held" });
    expect(calls(w, "before")).toHaveLength(0);
  });
});

describe("a verdict is acted on only with its version in place", () => {
  test.each([
    ["a pass with the old version in place", { step: "after", verdict: "pass", result: "pass", afterOwed: true }],
    ["a bad verdict with the new version in place", { step: "after", verdict: "bad", result: "fail", afterOwed: true }],
  ])("%s: held, after not called", async (name, over) => {
    const w = world({}, (n) => {
      if (name.startsWith("a bad")) {
        n.delete(STAGED);
        n.set(BAK, { kind: "dir", ver: "1.0.0" });
        n.set(APP, { kind: "dir", ver: "1.1.0" });
      }
      put(n, recOf(over));
    });
    expect(await w.cycle()).toMatchObject({ status: "held" });
    expect(calls(w, "after")).toHaveLength(0);
  });
});

describe("a version not judged whose old version is not proven", () => {
  test("is held like a bad one, with no count to wait on", async () => {
    const w = world({ newRc: 75, oldRc: 1 });
    await w.cycle();
    expect(w.snap().hold).toMatchObject({ version: "1.1.0", kind: "unjudged" });
    w.nodes.delete(REC);
    expect(await new Release(w.deps()).gate("1.1.0")).toMatchObject({ status: "unchecked" });
  });
});

describe("the backup of this release is never pruned", () => {
  test("a backup of a higher version beside the app leaves the one just made", async () => {
    const w = world({}, (n) => n.set(`${APP}.bak-oupdate-1.5.0`, { kind: "dir", ver: "1.5.0" }));
    await w.cycle();
    expect(w.nodes.has(BAK)).toBe(true);
  });
});

describe("the notes of the summary", () => {
  test("a held or failed note holds neither a semicolon nor a comma", async () => {
    const w = world({}, (n) => n.set(REC, { kind: "file", text: "{not json" }));
    const held = await w.cycle();
    const failed = await world({ newRc: 1 }).cycle();
    for (const r of [held, failed]) expect((r as { note: string }).note).not.toMatch(/[;,]/);
  });
});

/** What must hold of any run, whatever failed or was cut off: after is never called with an unproven version in place except with none; restart and command start only while the turn is ours; and at the end the app path holds a proven bundle or the old one, or a record is kept and a notice names where the old bundle lies. */
function audit(w: ReturnType<typeof world>, sc: Sc): string[] {
  const bad: string[] = [...w.w.endBad];
  let turn = false;
  w.w.calls.forEach((c, i) => {
    const at = `call ${i + 1} (${c.which})`;
    if (c.which === "before") turn = c.rc === 0;
    else if (c.which === "after") {
      const r = c.env.GATE_RESULT;
      if (r === "pass" && c.appVer !== c.env.GATE_VERSION) bad.push(`${at}: pass with ${c.appVer} in place`);
      if ((r === "fail" || r === "unjudged") && c.appVer !== c.env.GATE_FROM) bad.push(`${at}: ${r} with ${c.appVer} in place`);
      if (c.env.GATE_CURRENT !== c.appVer) bad.push(`${at}: GATE_CURRENT ${JSON.stringify(c.env.GATE_CURRENT)} with ${c.appVer} in place`);
      // "Live" is the bundle on the disk and the process that serves: after hands the host back only when the process runs the version the result names.
      const runs = r === "pass" ? c.env.GATE_VERSION : c.env.GATE_FROM;
      if (c.serving !== runs) bad.push(`${at}: ${r} while the process serves ${c.serving}, not ${runs}`);
      if (c.killed) bad.push(`${at}: killed by the stop's own killLive`);
      turn = false;
    } else if (!sc.noBefore && !turn) bad.push(`${at}: without the turn`);
  });
  const app = w.nodes.get(APP);
  const ver = app?.kind === "dir" ? app.ver : undefined;
  const proven = w.w.calls.some((c) => c.which === "command" && c.rc === 0 && c.env.GATE_VERSION === ver && c.appVer === ver);
  if (!(ver === "1.0.0" || (ver === "1.1.0" && proven) || (w.nodes.has(REC) && w.w.notices.some((t) => t.includes(BAK))))) bad.push(`the end: app ${ver ?? "missing"}, record ${w.nodes.has(REC)}, ${w.w.notices.length} notices`);
  return bad;
}

/**
 * The rule, read from the disk and the notices after one run (not from the record): an unproven new version is never left live while the old bundle lies beside it as a
 * directory, unless a notice names where the old bundle lies. A failure that is gone by the third run leaves the old bundle or a proven version.
 */
function rule(w: ReturnType<typeof world>): string[] {
  const bad: string[] = [];
  const app = w.nodes.get(APP);
  const ver = app?.kind === "dir" ? app.ver : undefined;
  const proven = w.w.calls.some((c) => c.which === "command" && c.rc === 0 && c.env.GATE_VERSION === ver && c.appVer === ver);
  const backupIsDir = w.nodes.get(BAK)?.kind === "dir";
  const owed = [...w.nodes].filter(([p, n]) => p.endsWith("release-owed.json") && n.kind === "file").map(([, n]) => (n as { text: string }).text);
  const told = [...w.w.notices].some((x) => x.includes(BAK)) || owed.length > 0;
  if (ver === "1.1.0" && !proven && backupIsDir && !told) bad.push("an unproven 1.1.0 is live, the old bundle lies at the backup name, and no notice names it");
  if (ver === undefined && backupIsDir && !told) bad.push("the app is missing, the old bundle lies at the backup name, and no notice names it");
  return bad;
}

/** The process of a run has ended (by its stop or a cut): what it held is gone, the next run is a new process. */
function endProcess(w: ReturnType<typeof world>) {
  w.w.stopTasks.length = 0;
  w.w.stopping = false;
  w.w.cutAt = Infinity;
  w.w.stopAt = Infinity;
  w.w.cutOnCall = undefined;
}

const TABLE_TITLE = "whatever fails, after every run the rule holds, read from the disk and the notices (one table: every step x every failure x three runs)";
// The rows that stand are found first (a row stands only when its named failure really happens in its scenario's three runs), so the tests are registered after it.
const table = await (async () => {
  const nth = (n: number, forGood: boolean) => {
    let k = 0;
    return () => (forGood ? ++k >= n : ++k === n);
  };
  const scenarios: [string, Sc][] = [
    ["good", {}],
    ["bad", { newRc: 1 }],
    ["not judged", { newRc: 75 }],
    ["old not proven", { newRc: 1, oldRestartRc: 1 }],
    // The first run is the one that is stopped or fails; the next ones are told "not now" by before, so nothing swaps again and the old version must be settled by the guard alone.
    ["good, then before says not now", { beforeRcs: [0, 75, 75, 75] }],
  ];
  type Case = [string, (sc: Sc) => Sc, boolean, ((w: ReturnType<typeof world>) => boolean)?]; // name, how the failure is added, whether it is gone by the third run, how a hook failure shows
  const cases: Case[] = [];
  for (let n = 1; n <= 18; n++)
    for (const forGood of [false, true]) {
      const label = `write ${n} ${forGood ? "fails for good" : "fails once"}`;
      cases.push([label, (sc) => ({ ...sc, writeFail: ((p: () => boolean) => (_path: string) => p())(nth(n, forGood)) }), !forGood]);
    }
  for (let n = 1; n <= 8; n++)
    for (const forGood of [false, true]) {
      const label = `rename ${n} ${forGood ? "fails for good" : "fails once"}`;
      cases.push([label, (sc) => ({ ...sc, mvFail: ((p: () => boolean) => (_f: string, to: string) => !to.endsWith(".new") && !to.endsWith("release.json") && !to.endsWith("release-hold.json") && p())(nth(n, forGood)) }), !forGood]);
    }
  // Every rename the lane makes, the record's and the hold's own included: the stop ends it, and it is made or not made.
  for (let n = 1; n <= 30; n++)
    for (const how of ["made", "unmade"] as const) {
      const label = `the stop ends rename ${n} (${how})`;
      cases.push([label, (sc) => ({ ...sc, mvStop: ((p: () => boolean) => () => (p() ? how : undefined))(nth(n, false)) }), true, (w) => w.w.fired > 0]);
    }
  for (let n = 1; n <= 18; n++)
    for (const how of ["made", "unmade"] as const) {
      const label = `the stop ends write ${n} (${how})`;
      cases.push([label, (sc) => ({ ...sc, writeStop: ((p: () => boolean) => (_path: string) => (p() ? how : undefined))(nth(n, false)) }), true, (w) => w.w.fired > 0]);
    }
  const answered = (w: ReturnType<typeof world>, which: Which, rc: number, version?: string) => w.w.calls.some((c) => c.which === which && c.rc === rc && (version === undefined || c.env.GATE_VERSION === version));
  for (const [label, over, hit] of [
    ["before exits 1", { beforeRc: 1 }, (w) => answered(w, "before", 1)],
    ["before times out", { beforeRc: "timeout" }, (w) => answered(w, "before", 124)],
    ["the restart exits 1", { restartRc: 1 }, (w) => answered(w, "restart", 1, "1.1.0")],
    ["the restart times out", { restartRc: "timeout" }, (w) => answered(w, "restart", 124, "1.1.0")],
    ["the command times out", { newRc: "timeout" }, (w) => answered(w, "command", 124, "1.1.0")],
    ["the command is killed", { newRc: "killed" }, (w) => answered(w, "command", 137, "1.1.0")],
    ["the old version's command times out", { oldRc: "timeout" }, (w) => answered(w, "command", 124, "1.0.0")],
    ["after exits 1", { afterRcs: [1, 1, 1] }, (w) => answered(w, "after", 1)],
    ["after times out", { afterRcs: ["timeout", 0] }, (w) => answered(w, "after", 124)],
  ] as [string, Sc, (w: ReturnType<typeof world>) => boolean][])
    cases.push([label, (sc) => ({ ...sc, ...over }), true, hit]);
  cases.push(["the first notice is not delivered", (sc) => ({ ...sc, notifyFail: (n) => n === 1 }), true]);
  cases.push(["no notice is delivered", (sc) => ({ ...sc, notifyFail: () => true }), false]);
  // A row stands only when its named failure really happens in the three runs of its scenario: the rows that cannot reach theirs are left out.
  const reaches = async (base: Sc, add: (sc: Sc) => Sc, hit?: (w: ReturnType<typeof world>) => boolean) => {
    const w = world(add(base));
    for (let i = 1; i <= 3; i++) {
      await w.cycle().catch(() => undefined);
      endProcess(w);
    }
    return hit ? hit(w) : w.w.fired > 0;
  };
  const standing: { sname: string; base: Sc; c: Case }[] = [];
  for (const [sname, base] of scenarios) for (const c of cases) if (await reaches(base, c[1], c[3])) standing.push({ sname, base, c });
  return { standing, nScenarios: scenarios.length, nCases: cases.length, scenarios, cases };
})();
// The worlds made while the table was found are not rows: the rows below assert their faults (audit reads them).
allWorlds.length = 0;
describe(TABLE_TITLE, () => {
  const { standing } = table;
  test("the rows of the table that stand are most of the cases (a row that cannot reach its failure is not counted)", () => {
    expect(standing.length).toBeGreaterThan(100);
    expect(standing.length).toBeLessThan(table.nScenarios * table.nCases);
  });
  for (const { sname, base, c: [cname, add, goneByThird, hit] } of standing)
      test(`${sname}: ${cname}`, async () => {
        const sc = add(base);
        const w = world(sc);
        for (let i = 1; i <= 3; i++) {
          await w.cycle().catch(() => undefined);
          endProcess(w);
          expect({ run: i, rule: rule(w) }).toEqual({ run: i, rule: [] });
          // after never hands the host back while the process serves another version than the result names.
          expect({ run: i, serving: audit(w, sc).filter((x) => /while the process serves|killed by/.test(x)) }).toEqual({ run: i, serving: [] });
        }
        // The failure the row names really happened.
        expect(hit ? hit(w) : w.w.fired > 0).toBe(true);
        const app = w.nodes.get(APP);
        const ver = app?.kind === "dir" ? app.ver : undefined;
        if (goneByThird && !sc.notifyFail && !sc.mvFail) {
          const proven = w.w.calls.some((c) => c.which === "command" && c.rc === 0 && c.env.GATE_VERSION === ver && c.appVer === ver);
          expect({ ver, ok: ver === "1.0.0" || (ver === "1.1.0" && proven) }).toEqual({ ver, ok: true });
        }
      });
});

// ── random sequences: a fixed seed, the same checks as the table (every run's last notice against the truth, every sent text against the disk at the moment it is sent) ──
describe("random sequences of up to four runs (seed 744)", () => {
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  test("5000 sequences: no run leaves a wrong notice, a wrong after or an unproven new version live without a notice", async () => {
    const { scenarios, cases } = table;
    const next = rng(744);
    const pick = <T,>(xs: T[]) => xs[Math.floor(next() * xs.length)]!;
    const found: string[] = [];
    for (let q = 0; q < 5000; q++) {
      const [sname, base] = pick(scenarios);
      const c = next() < 0.15 ? undefined : pick(cases);
      const sc0: Sc = { ...base, ...(next() < 0.25 ? { noBefore: true } : {}), ...(next() < 0.25 ? { noAfter: true } : {}) };
      const sc = c ? c[1](sc0) : sc0;
      const w = world(sc);
      const runs = 1 + Math.floor(next() * 4);
      const steps: string[] = [];
      for (let i = 0; i < runs; i++) {
        const r = next();
        if (r < 0.2) {
          w.w.stopAt = w.w.ops + 1 + Math.floor(next() * 40);
          steps.push(`stop+${w.w.stopAt - w.w.ops}`);
        } else if (r < 0.35) {
          w.w.cutAt = w.w.ops + 1 + Math.floor(next() * 40);
          steps.push(`cut+${w.w.cutAt - w.w.ops}`);
        } else steps.push("run");
        await w.cycle().catch(() => undefined);
        // A process that a hard cut killed told nothing more: the rule is read after the runs that ended by themselves or by a stop.
        const killed = w.w.dead && !w.w.exitedByStop;
        endProcess(w);
        const bad = killed ? [] : [...rule(w), ...audit(w, sc).filter((x) => /while the process serves|killed by/.test(x))];
        if (bad.length) found.push(`#${q} ${sname}${c ? ` / ${c[0]}` : ""} ${steps.join(",")}: ${bad[0]}`);
        if (w.w.endBad.length) found.push(`#${q} ${sname}${c ? ` / ${c[0]}` : ""} ${steps.join(",")}: ${w.w.endBad[0]}`);
        w.w.endBad.length = 0;
      }
    }
    allWorlds.length = 0;
    expect(found.slice(0, 5)).toEqual([]);
    expect(found.length).toBe(0);
  }, 120_000);
});

// ── through applyHost: the run's own exec wrapper (only the raw exec is the scripted one), the app-bundle step as the run makes it ──
describe("through applyHost, the run's own exec wrapper", () => {
  const through = async (w: ReturnType<typeof world>, over: { releases?: AppEnv["releases"]; sc?: Sc } = {}) => {
    const h = fakeHost({});
    const mine = (cmd: string) => ["/bin/mv", "/usr/bin/plutil", "/usr/bin/find", "/usr/bin/codesign", "codesign", "/usr/sbin/spctl"].includes(cmd) || cmd.startsWith("/b/");
    const exec: Exec = async (argv, o) => (mine(argv[0]!) ? w.exec(argv, o) : h.exec(argv, o));
    const { releases, ...net } = w.env;
    const res = await applyHost(testConfig({ stateDir: STATE, appBundles: [bundle(over.sc ?? {})] }), exec, h.fs, {
      dryRun: false,
      reviewer: scripted([], "APPROVE").r,
      typeB: fakeTypeB().typeB,
      appNet: { ...net, sha256: async () => "a".repeat(64), releases: over.releases ?? releases },
      isStopping: () => w.w.stopping,
    });
    return { res, text: res.log.join("\n") };
  };
  test("a good release: swapped, restarted, proven, no staged notice and no 'a person swaps it' note", async () => {
    const w = world({});
    const { res, text } = await through(w);
    expect(w.snap().dirs).toEqual(D(`${APP}=1.1.0`, `${BAK}=1.0.0`));
    expect(w.w.calls.map((c) => c.which)).toEqual(["before", "restart", "command", "after"]);
    expect(text).not.toContain("app bundle staged");
    expect(text).not.toContain("a person swaps it");
    expect(res.summary.join("\n")).toContain("example 1.0.0 → 1.1.0 (released by oUpdate)");
    expect(audit(w, {})).toEqual([]);
  });
  test.each([
    ["the restart", { restartRc: "timeout" }],
    ["the command", { newRc: "timeout" }],
  ] as [string, Sc][])("%s timing out goes back in the same run, held, with the old version proven", async (_n, sc) => {
    const w = world(sc);
    await through(w, { sc });
    expect(w.snap()).toMatchObject({ dirs: D(`${APP}=1.0.0`, `${FAILED}=1.1.0`), hold: { version: "1.1.0" }, record: false, lastAfter: "fail" });
  });
  test.each([
    ["before", { beforeRc: "timeout" }],
    ["after", { afterRcs: ["timeout", "timeout"] }],
  ] as [string, Sc][])("%s timing out is a result of the entry, and the run goes on", async (_n, sc) => {
    const w = world(sc);
    const { res } = await through(w, { sc });
    expect(res.rc).toBe(1);
    expect(w.nodes.has(APP)).toBe(true);
  });
  test("a missing app gets its backup back before the network is asked, with the releases unreachable", async () => {
    const w = world({}, (n) => {
      n.delete(APP);
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.delete(STAGED);
      put(n, recOf({ step: "run" }));
    });
    await through(w, { releases: async () => { throw new Error("offline"); } });
    expect(w.nodes.get(APP)).toEqual({ kind: "dir", ver: "1.0.0" });
  });
  test("a version held on this host is not downloaded again", async () => {
    const w = world({ newRc: 1 });
    await through(w, { sc: { newRc: 1 } });
    let asked = 0;
    const again = await through(w, { sc: { newRc: 1 }, releases: async () => (asked++, w.env.releases("owner/example")) });
    expect(w.w.calls.filter((c) => c.which === "command")).toHaveLength(2);
    expect(again.text).toContain("is held on this host");
  });
  test("a staged copy that no longer passes its check is not swapped in", async () => {
    const w = world({}, (n) => n.set(STAGED, { kind: "dir", ver: "1.1.1" }));
    await through(w);
    expect(calls(w, "before")).toHaveLength(0);
    expect(w.nodes.get(APP)).toEqual({ kind: "dir", ver: "1.0.0" });
  });
});

// ── the points of the second review: each row is red on the head that had them ──
describe("a failed write after the swap does not keep an unproven version live", () => {
  const rows: [string, Sc][] = [
    ["the hold cannot be written", { newRc: 1, writeFail: (p) => p.includes("release-hold.json") }],
    ["the record of the verdict cannot be written", { newRc: 1, writeFail: (_p, _n, text) => text.includes('"verdict"') }],
    ["the record of step run cannot be written", { writeFail: (_p, _n, text) => text.includes('"step":"run"') }],
  ];
  test.each(rows)("%s: the old bundle is back in the same run, one notice names both paths", async (_n, sc) => {
    const w = world(sc);
    await w.cycle().catch(() => undefined);
    expect(w.nodes.get(APP)).toEqual({ kind: "dir", ver: "1.0.0" });
    // With the hold unwritten the old bundle is back at once and there is nothing to say; with the record unwritten the new one was live and the one notice names both paths.
    if (_n.startsWith("the hold")) expect(w.w.notices.length).toBeLessThanOrEqual(1);
    else {
      expect(w.w.notices).toHaveLength(1);
      expect(w.w.notices[0]).toContain(BAK);
      expect(w.w.notices[0]).toContain(APP);
    }
    for (let i = 0; i < 2; i++) await w.cycle().catch(() => undefined);
    expect(rule(w)).toEqual([]);
  });
});

describe("a notice that names where the old bundle lies", () => {
  test("the going back's first rename fails for good", async () => {
    const w = world({ newRc: 1, mvFail: (f, t) => f === APP && t === FAILED });
    await w.cycle().catch(() => undefined);
    expect(w.w.notices.some((n) => n.includes(BAK))).toBe(true);
  });
  test("a stop at step run, then before refuses or says not now: the old bundle is put back, one notice", async () => {
    for (const beforeRc of [1, 75]) {
      const w = world({ beforeRc }, (n) => {
        n.delete(STAGED);
        n.set(BAK, { kind: "dir", ver: "1.0.0" });
        n.set(APP, { kind: "dir", ver: "1.1.0" });
        put(n, recOf({ step: "run", turnBack: true }));
      });
      await w.cycle().catch(() => undefined);
      expect({ beforeRc, app: w.nodes.get(APP) }).toEqual({ beforeRc, app: { kind: "dir", ver: "1.0.0" } });
      expect({ beforeRc, notices: w.w.notices.length, names: w.w.notices[0]?.includes(BAK) }).toEqual({ beforeRc, notices: 1, names: true });
    }
  });
  test("the block taken out of the config at step run: the old bundle is put back and the notice names it", async () => {
    const w = world({}, (n) => {
      n.delete(STAGED);
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.set(APP, { kind: "dir", ver: "1.1.0" });
      put(n, recOf({ step: "run" }));
    });
    await new Release(w.deps()).openGone();
    expect(w.nodes.get(APP)).toEqual({ kind: "dir", ver: "1.0.0" });
    expect(w.w.notices.some((n) => n.includes(BAK))).toBe(true);
  });
  test("a hold that has nothing to do with the old bundle still names where it lies", async () => {
    const w = world({}, (n) => {
      n.delete(STAGED);
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.set(APP, { kind: "dir", ver: "9.9.9" });
      put(n, recOf({ step: "run" }));
    });
    const r = await new Release(w.deps()).open();
    expect(r).toMatchObject({ status: "held" });
    expect(w.w.notices).toHaveLength(1);
    expect(w.w.notices[0]).toContain(BAK);
  });
  test("a record that cannot be parsed with an unproven version live: the notice names the backups", async () => {
    const w = world({}, (n) => {
      n.delete(STAGED);
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.set(APP, { kind: "dir", ver: "1.1.0" });
      n.set(REC, { kind: "file", text: "{not json" });
    });
    await new Release(w.deps()).open();
    expect(w.w.notices.some((n) => n.includes(BAK))).toBe(true);
  });
});

describe("the turn given back is on the record before after runs, and a rename is judged by the disk", () => {
  test("a stop at step run whose after(none) is cut off: the next run asks before again ahead of the restart", async () => {
    const w = world({}, (n) => {
      n.delete(STAGED);
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.set(APP, { kind: "dir", ver: "1.1.0" });
      put(n, recOf({ step: "run" }));
    });
    w.w.stopping = true;
    w.w.cutOnCall = { which: "after", n: 1 };
    await new Release(w.deps()).open().catch(() => undefined);
    expect(w.w.dead).toBe(true); // the process was cut at its after(none)
    expect(parseRecord((w.nodes.get(REC) as { text: string }).text)).toMatchObject({ turnBack: true });
    w.w.stopping = false;
    w.w.cutOnCall = undefined;
    w.w.calls.length = 0;
    await w.cycle();
    const order = w.w.calls.map((c) => c.which);
    expect(order.indexOf("before")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("before")).toBeLessThan(order.indexOf("restart"));
  });
  test("a stop at step swap with the old version live: the turn given back is on the record before after(none) is called", async () => {
    const w = world({}, (n) => put(n, recOf({ step: "swap" })));
    w.w.stopping = true;
    w.w.cutOnCall = { which: "after", n: 1 };
    await new Release(w.deps()).open().catch(() => undefined);
    expect(w.w.dead).toBe(true);
    expect(parseRecord((w.nodes.get(REC) as { text: string }).text)).toMatchObject({ step: "swap", turnBack: true });
  });
  test("a record at step run with the turn given back asks before again, ahead of the restart", async () => {
    const w = world({}, (n) => {
      n.delete(STAGED);
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.set(APP, { kind: "dir", ver: "1.1.0" });
      put(n, recOf({ step: "run", turnBack: true }));
    });
    await new Release(w.deps()).open();
    const order = w.w.calls.map((c) => c.which);
    expect(order.slice(0, 2)).toEqual(["before", "restart"]);
  });
  test("a record at step run after a kill, with no turn given back, asks before again, ahead of the restart (OUP-831)", async () => {
    // Fails on: the `rec.turnBack` condition of step run (appbundle-release.ts) alone: a kill after the swap never sets turnBack, so the run that resumed it restarted the app on an answer of a process that was gone.
    const mk = (beforeRc: number) =>
      world({ beforeRc }, (n) => {
        n.delete(STAGED);
        n.set(BAK, { kind: "dir", ver: "1.0.0" });
        n.set(APP, { kind: "dir", ver: "1.1.0" });
        put(n, recOf({ step: "run", attempts: 0 }));
      });
    const go = mk(0);
    await new Release(go.deps()).open();
    expect(go.w.calls.map((c) => c.which).slice(0, 2)).toEqual(["before", "restart"]);
    // Not now: the new version is not restarted; refused: held, after not called.
    const wait = mk(75);
    expect(await wait.cycle()).toMatchObject({ status: "unchecked" });
    expect(wait.nodes.has(REC)).toBe(true);
    expect(calls(wait, "restart").filter((c) => c.env.GATE_VERSION === "1.1.0")).toHaveLength(0);
    const refuse = mk(1);
    expect(await refuse.cycle()).toMatchObject({ status: "held" });
    expect(calls(refuse, "after")).toHaveLength(0);
  });
  test("a kill after the swap, the app started again on the new version, and before saying not now or refusing: the old version is restarted in that run without its command", async () => {
    // Fails on: step run asking before after a kill without marking the process as possibly running the new version: the old bundle then went back under the running 1.1.0 with no debt and no notice (the world's end check: "does not say that 1.1.0 may still run").
    for (const beforeRc of [75, 1]) {
      const w = world({ beforeRc }, (n) => {
        n.delete(STAGED);
        n.set(BAK, { kind: "dir", ver: "1.0.0" });
        n.set(APP, { kind: "dir", ver: "1.1.0" });
        put(n, recOf({ step: "run", attempts: 0 }));
      });
      w.w.serving = "1.1.0";
      await w.cycle().catch(() => undefined);
      expect(calls(w, "before")).toHaveLength(1);
      expect(calls(w, "restart").map((c) => c.env.GATE_VERSION)).toContain("1.0.0");
      expect(calls(w, "command")).toHaveLength(0);
      expect(calls(w, "after").map((c) => c.env.GATE_RESULT)).not.toContain("pass");
    }
  });
  test("the mark is on disk while before runs, and a kill during before makes the next run ask again before any restart", async () => {
    // Fails on: the resumed ask marking served without turnBack: a kill during before left a record that the next run read as already asked, and it restarted 1.1.0 unasked.
    const w = world({}, (n) => {
      n.delete(STAGED);
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.set(APP, { kind: "dir", ver: "1.1.0" });
      put(n, recOf({ step: "run", attempts: 0 }));
    });
    w.w.serving = "1.1.0";
    w.w.cutOnCall = { which: "before", n: 1 };
    await new Release(w.deps()).open().catch(() => undefined);
    const rec = JSON.parse((w.nodes.get(REC) as { text: string }).text);
    expect({ served: rec.served, turnBack: rec.turnBack, attempts: rec.attempts, step: rec.step }).toEqual({ served: true, turnBack: true, attempts: 0, step: "run" });
    expect(calls(w, "restart")).toHaveLength(0);
    w.w.cutOnCall = undefined;
    await w.cycle().catch(() => undefined);
    const order = w.w.calls.map((c) => c.which);
    expect(order.filter((x) => x === "before").length).toBe(2);
    expect(order.indexOf("restart")).toBeGreaterThan(order.lastIndexOf("before"));
  });
  test("a record whose restart was counted or marked is not asked before again on a resume", async () => {
    // Fails on: the `attempts === 0` and `!served` parts of the condition at step run (appbundle-release.ts): a record that counted an attempt, or carries the mark, was asked before that restart.
    for (const over of [{ attempts: 1 }, { served: true }]) {
      const w = world({}, (n) => {
        n.delete(STAGED);
        n.set(BAK, { kind: "dir", ver: "1.0.0" });
        n.set(APP, { kind: "dir", ver: "1.1.0" });
        put(n, recOf({ step: "run", attempts: 0, ...over }));
      });
      w.w.serving = "1.1.0";
      await new Release(w.deps()).open();
      expect(calls(w, "before")).toHaveLength(0);
    }
  });
  test("a release that runs from its start in one process asks before once", async () => {
    // Fails on: step run asking again in the process that asked at its own start: the condition must be the resume, not the step.
    const w = world({});
    await w.cycle();
    expect(calls(w, "before")).toHaveLength(1);
  });
  test("the second rename ended by a signal after it was made is not read as failed", async () => {
    const w = world({ mvLate: (f, t) => f === STAGED && t === APP });
    const r = await w.cycle();
    expect(r).toMatchObject({ status: "upgraded" });
    expect(w.w.notices).toHaveLength(0);
  });
});

describe("a notice counts as said only when sending worked", () => {
  test("a notice of the going back that was not delivered is owed: the next run sends it", async () => {
    const sc: Sc = { writeFail: (_p, _n, text) => text.includes('"verdict"'), newRc: 1, notifyFail: (n) => n === 1 };
    const w = world(sc);
    await w.cycle().catch(() => undefined);
    expect(w.w.notices).toHaveLength(0);
    expect([...w.nodes.keys()].some((k) => k.endsWith("release-owed.json"))).toBe(true);
    sc.writeFail = undefined;
    await w.cycle().catch(() => undefined);
    expect(w.w.notices.some((n) => n.includes(BAK))).toBe(true);
  });
  test("the loud notice of an old version that is not proven is sent by the next run, once", async () => {
    const w = world({ newRc: 1, oldRestartRc: 1, notifyFail: (n) => n === 1 });
    await w.cycle().catch(() => undefined);
    expect(w.w.notices).toHaveLength(0);
    await w.cycle().catch(() => undefined);
    await w.cycle().catch(() => undefined);
    expect(w.w.notices.filter((n) => n.includes("NOT PROVEN"))).toHaveLength(1);
  });
});

describe("an app that changed while the release was prepared opens no record", () => {
  test("start finds another installed version: nothing opened, before not called", async () => {
    for (const ver of ["1.1.0", "1.0.5"]) {
      const w = world({}, (n) => n.set(APP, { kind: "dir", ver }));
      const r = await new Release(w.deps()).start("1.0.0", "1.1.0", STAGED);
      expect({ ver, status: (r as { status: string }).status, rec: w.nodes.has(REC), before: calls(w, "before").length }).toEqual({ ver, status: "unchecked", rec: false, before: 0 });
    }
  });
});

describe("the stop work", () => {
  test("a stop that ends the version read does not count as a changed app: after(none) is still called", async () => {
    const w = world({}, (n) => {
      n.delete(STAGED);
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.set(APP, { kind: "dir", ver: "1.0.0" });
      put(n, recOf({ step: "swap" }));
    });
    w.w.stopping = true;
    const r = await new Release(w.deps()).open();
    expect(r).toMatchObject({ status: "unchecked" }); // not held as a changed app
    expect(w.w.notices).toHaveLength(0);
    expect(afterOf(w)).toEqual(["none"]);
  });
  test("with the renames still failing there is no app at the path: the stop calls no after", async () => {
    const w = world({ mvFail: (f, t) => (f === STAGED && t === APP) || (f === BAK && t === APP) });
    await w.cycle().catch(() => undefined);
    expect(w.nodes.has(APP)).toBe(false);
    w.w.calls.length = 0;
    w.w.stopping = true;
    await new Release(w.deps()).open();
    expect(calls(w, "after")).toHaveLength(0);
  });
  test("the going back at a stop needs only the two renames: with every write failing for good the old bundle is back", async () => {
    const w = world({ writeFail: () => true }, (n) => {
      n.delete(STAGED);
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.set(APP, { kind: "dir", ver: "1.1.0" });
      put(n, recOf({ step: "run" }));
    });
    w.w.stopping = true;
    await new Release(w.deps()).open();
    expect(w.nodes.get(APP)).toEqual({ kind: "dir", ver: "1.0.0" });
    expect(w.nodes.get(STAGED)).toEqual({ kind: "dir", ver: "1.1.0" });
    expect(w.nodes.has(BAK)).toBe(false);
  });
  test("an after(none) that fails at a stop is not dropped: the record keeps it owed and the next run calls it again", async () => {
    const w = world({ afterRcs: [1, 0] }, (n) => {
      n.delete(STAGED);
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.set(APP, { kind: "dir", ver: "1.1.0" });
      put(n, recOf({ step: "run" }));
    });
    w.w.stopping = true;
    await new Release(w.deps()).open();
    expect(afterOf(w)).toEqual(["none"]);
    expect(parseRecord((w.nodes.get(REC) as { text: string }).text)).toMatchObject({ afterOwed: true });
    w.w.stopping = false;
    await w.cycle();
    expect(afterOf(w).slice(0, 2)).toEqual(["none", "none"]);
  });
  test("a left-over stop task of an ended entry does not exist: after(pass) is not run a second time", async () => {
    const w = world({ afterRcs: [1, 0] });
    await w.cycle();
    expect(w.w.stopTasks).toHaveLength(0);
  });
});

describe("the restart does not wait for the pipes a server it started keeps open", () => {
  test("restart is started with noOutput", async () => {
    const w = world({});
    await w.cycle();
    expect(calls(w, "restart").map((c) => c.noOutput)).toEqual([true]);
    expect(calls(w, "command").map((c) => c.noOutput)).toEqual([false]);
  });
});

describe("the config", () => {
  const text = (entry: Record<string, unknown>) => JSON.stringify({ apply: { stateDir: "/state.test", appBundles: [{ name: "example", app: "/Applications/Example.app", repo: "owner/example", asset: "x", ...entry }] } });
  const cfg = (entry: Record<string, unknown>) => () => parseApplyConfig(text(entry), "hosta");
  const block = { restart: ["/b/restart"], command: ["/b/command"] };
  test("a release block needs stageOnly, and the entry's own restart stays refused with it", () => {
    expect(cfg({ release: block })).toThrow(/release needs stageOnly/);
    expect(cfg({ stageOnly: true, restart: ["/b/r"], release: block })).toThrow();
    expect(cfg({ stageOnly: true, release: block })).not.toThrow();
  });
  test("restart and command are required; each argv starts with an absolute path; an unknown key is refused", () => {
    expect(cfg({ stageOnly: true, release: { command: ["/b/command"] } })).toThrow(/restart is required/);
    expect(cfg({ stageOnly: true, release: { restart: ["/b/restart"] } })).toThrow(/command is required/);
    expect(cfg({ stageOnly: true, release: { ...block, before: ["b/before"] } })).toThrow(/absolute/);
    expect(cfg({ stageOnly: true, release: { ...block, after: ["after"] } })).toThrow(/absolute/);
    expect(cfg({ stageOnly: true, release: { ...block, extra: 1 } })).toThrow(/unknown key extra/);
    expect(cfg({ stageOnly: true, release: { ...block, timeoutSec: 0 } })).toThrow();
  });
  test("the timeout is per command and defaults to 900", () => {
    const c = parseApplyConfig(text({ stageOnly: true, release: { ...block, before: ["/b/before"], after: ["/b/after"] } }), "hosta");
    expect(c.appBundles[0]!.release).toEqual({ before: ["/b/before"], restart: ["/b/restart"], command: ["/b/command"], after: ["/b/after"], timeoutSec: 900 });
  });
});

// ── "live" is the bundle on the disk and the process that serves ──
/** The op count at which the stop is raised, right as the n-th call of a hook returns. */
async function stopAfterCall(sc: Sc, which: Which, n = 1): Promise<number> {
  const ref = world(sc);
  await ref.finish();
  const idx = ref.w.calls.flatMap((c, i) => (c.which === which ? [i] : []))[n - 1]!;
  return ref.w.callOps[idx]! + 1;
}
const trace = (w: ReturnType<typeof world>) => w.w.calls.map((c) => (c.which === "restart" || c.which === "command" ? `${c.which}:${c.env.GATE_VERSION}${c.rc ? "!" : ""}` : c.which === "after" ? `after:${c.env.GATE_RESULT}` : c.which));

describe("the process that serves is not forgotten", () => {
  test("a stop during the command: the old version is restarted, then after(none) hands the host back", async () => {
    const w = world({});
    w.w.stopAt = await stopAfterCall({}, "command");
    await w.finish();
    const first = w.w.calls.findIndex((c) => c.which === "after");
    expect(w.w.calls[first]).toMatchObject({ serving: "1.0.0", force: true });
    expect(w.w.calls.slice(0, first).filter((c) => c.which === "restart").map((c) => [c.env.GATE_VERSION, c.force])).toEqual([["1.1.0", false], ["1.0.0", true]]);
    expect(audit(w, {})).toEqual([]);
    expect(w.snap()).toMatchObject({ dirs: D(`${APP}=1.1.0`, `${BAK}=1.0.0`), record: false, lastAfter: "pass" });
  });
  test("the restart of the old version at the stop fails: after is not called; the next run restarts and proves the old version, calls after, and only then asks before", async () => {
    const sc: Sc = { oldRestartRcs: [1] };
    const w = world(sc);
    w.w.stopAt = await stopAfterCall(sc, "command");
    await w.finish();
    expect(trace(w)).toEqual(["before", "restart:1.1.0", "command:1.1.0", "restart:1.0.0!", "restart:1.0.0", "command:1.0.0", "after:none", "before", "restart:1.1.0", "command:1.1.0", "after:pass"]);
    expect(audit(w, sc)).toEqual([]);
  });
  test("the stop task writes the debt before the restart starts: a hard kill in the middle of that restart leaves it for the next run", async () => {
    const w = world({});
    w.w.stopAt = await stopAfterCall({}, "command");
    // The old version's restart is the second restart call; the process dies as it starts.
    w.w.cutOnCall = { which: "restart", n: 2 };
    await w.finish();
    const afters = w.w.calls.flatMap((c, i) => (c.which === "after" ? [i] : []));
    expect(w.w.calls[afters[0]!]!.serving).toBe("1.0.0");
    expect(audit(w, {})).toEqual([]);
  });
  const debtRec = (over: Record<string, unknown> = {}) => recOf({ step: "swap", attempts: 0, served: true, turnBack: true, ...over });
  const debtWorld = (sc: Sc = {}, init?: (n: Map<string, Node>) => void) => {
    const w = world(sc, (n) => {
      put(n, debtRec());
      init?.(n);
    });
    w.w.serving = "1.1.0";
    return w;
  };
  test("an open record that owes the restart: the old version is restarted and proven before after(none) and before the next before, also when before answers 75", async () => {
    const w = debtWorld({ beforeRc: 75 });
    await w.cycle();
    expect(trace(w)).toEqual(["restart:1.0.0", "command:1.0.0", "after:none", "before"]);
    expect(w.nodes.has(REC)).toBe(false);
    expect(audit(w, { noBefore: true })).toEqual([]);
  });
  test("the debt survives the attempt count set back to 0 (the stop path does that) and a withdrawn release (no staged copy)", async () => {
    const w = debtWorld({}, (n) => n.delete(STAGED));
    await w.cycle();
    expect(trace(w)).toEqual(["restart:1.0.0", "command:1.0.0", "after:none"]);
    expect(audit(w, { noBefore: true })).toEqual([]);
  });
  test("the debt survives a block taken out of the config, and is paid when the block is back", async () => {
    const w = debtWorld();
    const gone = await new Release(w.deps()).openGone();
    expect(gone).toMatchObject({ status: "held" });
    expect(w.w.calls).toHaveLength(0);
    expect(JSON.parse((w.nodes.get(REC) as { text: string }).text)).toMatchObject({ served: true });
    await w.cycle();
    expect(trace(w).slice(0, 3)).toEqual(["restart:1.0.0", "command:1.0.0", "after:none"]);
  });
  test("the old version's proof fails: after is not called, the host stays out, one notice", async () => {
    const w = debtWorld({ oldRc: 1 });
    const r = await w.cycle();
    expect(r).toMatchObject({ status: "failed" });
    expect(calls(w, "after")).toHaveLength(0);
    expect(w.w.notices.join("\n")).toContain("BUT NOT PROVEN");
  });
  test("a rescue without a verdict says which version the process may still run", async () => {
    const w = world({ oldRestartRc: 1 }, (n) => {
      n.delete(APP);
      n.set(APP, { kind: "dir", ver: "1.1.0" });
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.delete(STAGED);
      put(n, recOf({ step: "run", attempts: 1, served: true }));
    });
    w.w.serving = "1.1.0"; // the record owes the restart: the process that serves ran the new version
    w.w.stopping = true;
    await w.cycle().catch(() => undefined); // the process ends when the stop tasks end
    // A stop sends nothing: the reason lies in the owed file, and the next run makes the notice from what is true then.
    expect([...w.nodes].some(([p, n]) => p.endsWith("release-owed.json") && n.kind === "file")).toBe(true);
    endProcess(w);
    await w.cycle().catch(() => undefined);
    expect(w.w.notices.join("\n")).toMatch(/may still run 1\.1\.0: 1\.0\.0 was not restarted/);
  });
});

describe("only the stop task does the stop work, after killLive", () => {
  test("a stop while the command runs, with the real exec and killLive: after needs one second and it ends", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oup-stop-"));
    try {
      const started = join(dir, "started");
      const done = join(dir, "done");
      const w = world({});
      const hooks = new Set(["/bin/sh", "/usr/bin/true"]);
      const exec: Exec = (argv, o) => (hooks.has(argv[0]!) ? realExec(argv, o) : w.exec(argv, o));
      const d = w.deps({ ...bundle(), release: { before: ["/usr/bin/true"], restart: ["/usr/bin/true"], command: ["/bin/sh", "-c", `touch ${started}; exec sleep 30`], after: ["/bin/sh", "-c", `sleep 1; touch ${done}`], timeoutSec: 60 } });
      const dd: RelDeps = { ...d, exec, isStopping, onStop };
      const entry = new Release(dd).start("1.0.0", "1.1.0", STAGED);
      while (!existsSync(started)) await new Promise((r) => setTimeout(r, 20));
      await killLive(300);
      await runStopTasks();
      await entry;
      expect(existsSync(done)).toBe(true);
    } finally {
      resetStopping();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("an error without a verdict is not judged, never bad", () => {
  test("the record of step run cannot be written once: back in the same run, no hold of kind bad, no notice that says the version failed, tried again later", async () => {
    let k = 0;
    const sc: Sc = { writeFail: (_p, _n, text) => text.includes('"step":"run"') && ++k === 1 };
    const w = world(sc);
    await w.cycle().catch(() => undefined);
    expect(w.snap().hold).toBeUndefined();
    expect(w.w.notices.join("\n")).not.toMatch(/FAILED|failed its proof|could not be completed/);
    expect(w.snap().dirs).toEqual(D(`${APP}=1.0.0`, `${STAGED}=1.1.0`));
    await w.cycle().catch(() => undefined);
    expect(w.snap().hold).toBeUndefined();
    expect(w.snap().lastAfter).toBe("unjudged");
    expect(audit(w, sc)).toEqual([]);
  });
  test("a proven version whose pass cannot be written is not taken out in three runs, and no hold is written", async () => {
    const sc: Sc = { writeFail: (_p, _n, text) => text.includes('"verdict":"pass"') };
    const w = world(sc);
    for (let i = 0; i < 3; i++) await w.cycle().catch(() => undefined);
    expect(w.nodes.get(APP)).toEqual({ kind: "dir", ver: "1.1.0" });
    expect(w.snap().hold).toBeUndefined();
    expect(w.w.notices.join("\n")).not.toMatch(/FAILED|failed its proof/);
    expect(calls(w, "command").map((c) => c.env.GATE_VERSION)).toEqual(["1.1.0", "1.1.0", "1.1.0"]);
  });
});

describe("a record of another app path, and a record of no entry", () => {
  const OTHER = "/srv/apps/Other.app";
  test("the hold names the record's app path, the backup, and that the version there is not proven", async () => {
    const w = world({}, (n) => {
      n.set(OTHER, { kind: "dir", ver: "1.1.0" });
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      put(n, recOf({ app: OTHER, step: "run", attempts: 1, served: true }));
    });
    w.w.serving = "1.1.0";
    await w.cycle();
    const text = w.w.notices.join("\n");
    expect(text).toContain(OTHER);
    expect(text).toContain(BAK);
    expect(text).toContain("1.1.0 is not proven");
    expect(text).toContain("the process may still run 1.1.0");
    expect(w.w.calls).toHaveLength(0);
  });
  const gone = (n: Map<string, Node>) => {
    n.set(`${STATE}/appbundle`, { kind: "dir", ver: "" });
    n.set(`${STATE}/appbundle/gone/release.json`, { kind: "file", text: JSON.stringify(recOf({ entry: "gone", app: "/srv/apps/Gone.app", backup: "/srv/apps/Gone.app.bak-oupdate-1.0.0", step: "run", served: true })) });
    n.set("/srv/apps/Gone.app", { kind: "dir", ver: "1.1.0" });
    n.set("/srv/apps/Gone.app.bak-oupdate-1.0.0", { kind: "dir", ver: "1.0.0" });
    put(n, recOf());
  };
  const tell = (w: ReturnType<typeof world>, sent: string[], ok: () => boolean) =>
    orphanRecords({ exec: w.exec, read: async (p) => w.env.read!(p), write: async (p, x) => void (await w.env.write!(p, x)), remove: async (p) => w.env.remove(p), stateDir: STATE, host: "host-a", names: ["example"], notify: async (x) => (ok() ? (sent.push(x), true) : false), lstat: async (p) => w.env.lstat!(p), version: async (p) => (w.nodes.get(p) as { ver?: string } | undefined)?.ver ?? "" });
  test("one notice per record that belongs to no entry, naming both paths; the entry that is configured is left out; sent once", async () => {
    const w = world({}, gone);
    const sent: string[] = [];
    expect(await tell(w, sent, () => true)).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("/srv/apps/Gone.app");
    expect(sent[0]).toContain("/srv/apps/Gone.app.bak-oupdate-1.0.0");
    expect(sent[0]).toContain("is not proven");
    expect(await tell(w, sent, () => true)).toHaveLength(0);
    expect(sent).toHaveLength(1);
    expect(w.nodes.has(REC)).toBe(true);
  });
  test("a record that cannot be parsed and has no entry is told too, and a find that ends nonzero still scans what it listed", async () => {
    const w = world({}, (n) => {
      n.set(`${STATE}/appbundle`, { kind: "dir", ver: "" });
      n.set(`${STATE}/appbundle/broken/release.json`, { kind: "file", text: "{not json" });
    });
    const sent: string[] = [];
    const exec: Exec = async (argv, o) => {
      const r = await w.exec(argv, o);
      return argv[0] === "/usr/bin/find" && argv.includes("release.json") ? { ...r, rc: 1 } : r;
    };
    const said = await orphanRecords({ exec, read: async (p) => w.env.read!(p), write: async (p, x) => void (await w.env.write!(p, x)), remove: async (p) => w.env.remove(p), stateDir: STATE, host: "host-a", names: ["example"], notify: async (x) => (sent.push(x), true), lstat: async (p) => w.env.lstat!(p), version: async (p) => (w.nodes.get(p) as { ver?: string } | undefined)?.ver ?? "" });
    expect(said).toEqual(["broken: a record that cannot be read"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("cannot be read or parsed");
  });
  test("a notice that could not be sent is made again by the next run, and no finished text is written to the owed file", async () => {
    const w = world({}, gone);
    const sent: string[] = [];
    await tell(w, sent, () => false);
    expect(w.nodes.has(`${STATE}/appbundle/gone/release-owed.json`)).toBe(false);
    await tell(w, sent, () => true);
    expect(sent).toHaveLength(1);
    expect(w.nodes.has(`${STATE}/appbundle/gone/release-owed.json`)).toBe(false);
  });
  test("the notice of a record whose app is gone says the app is missing, read from the disk", async () => {
    const w = world({}, (n) => {
      gone(n);
      n.delete("/srv/apps/Gone.app");
    });
    const sent: string[] = [];
    await orphanRecords({ exec: w.exec, read: async (p) => w.env.read!(p), write: async (p, x) => void (await w.env.write!(p, x)), remove: async (p) => w.env.remove(p), stateDir: STATE, host: "host-a", names: ["example"], notify: async (x) => (sent.push(x), true), lstat: async (p) => w.env.lstat!(p), version: async (p) => (w.nodes.get(p) as { ver?: string } | undefined)?.ver ?? "" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("the app /srv/apps/Gone.app is missing");
    expect(sent[0]).not.toContain("the version live at /srv/apps/Gone.app is not proven");
  });
  test("through applyHost with no entry in the config at all, the record is told in the summary", async () => {
    const w = world({}, gone);
    const h = fakeHost({});
    const mine = (cmd: string) => ["/bin/mv", "/usr/bin/plutil", "/usr/bin/find"].includes(cmd) || cmd.startsWith("/b/");
    const exec: Exec = async (argv, o) => (mine(argv[0]!) ? w.exec(argv, o) : h.exec(argv, o));
    const { releases, ...net } = w.env;
    const res = await applyHost(testConfig({ stateDir: STATE, appBundles: [] }), exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB, appNet: { ...net, sha256: async () => "a".repeat(64), releases }, isStopping: () => false });
    expect(res.summary.join("\n")).toContain("app bundle record of no configured entry: gone");
  });
});

describe("the words of the notices say what is so", () => {
  test("a rescue keeps what the record owed: after owed stays owed when the stand-in release has no after", async () => {
    const w = world({ noAfter: true }, (n) => {
      n.set(APP, { kind: "dir", ver: "1.1.0" });
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.delete(STAGED);
      put(n, recOf({ step: "back", verdict: "bad", why: "x", result: "fail", afterOwed: true }));
    });
    await new Release(w.deps()).openGone();
    expect(JSON.parse((w.nodes.get(REC) as { text: string }).text)).toMatchObject({ afterOwed: true });
  });
});

describe("one function settles the process, for a stop, an error and a return", () => {
  const owedText = (w: ReturnType<typeof world>) => [...w.nodes].filter(([p, n]) => p.endsWith("release-owed.json") && n.kind === "file").map(([, n]) => (n as { text: string }).text).join("\n");
  const stopped = async (sc: Sc, which: Which, n = 1) => {
    const w = world(sc);
    w.w.stopAt = await stopAfterCall(sc, which, n);
    await w.cycle().catch(() => undefined); // the process ends when the stop tasks end
    return w;
  };
  test("no after in the block: a stop during the command restarts the old version, the process does not go on serving the new one", async () => {
    const w = await stopped({ noAfter: true }, "command");
    expect(w.w.serving).toBe("1.0.0");
    expect(w.w.calls.filter((c) => c.which === "restart" && c.env.GATE_VERSION === "1.0.0" && c.force)).toHaveLength(1);
    expect(audit(w, { noAfter: true })).toEqual([]);
  });
  test("the old version's restart exits 1 at a stop and no notice can be sent: the owed file holds the notice with the backup path and what may still run", async () => {
    const sc: Sc = { oldRestartRc: 1, notifyFail: () => true, noAfter: true };
    const w = await stopped(sc, "command");
    expect(owedText(w)).toContain("put back from");
    expect(owedText(w)).toContain(BAK);
  });
  test("a real stop (real exec, killLive, stop tasks), the old version's restart exits 1: when the stop tasks end, where the program exits, the owed file holds the notice", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oup-stop-"));
    try {
      const started = join(dir, "started");
      const w = world({ notifyFail: () => true });
      const exec: Exec = (argv, o) => (argv[0] === "/bin/sh" ? realExec(argv, o) : w.exec(argv, o));
      const d = w.deps({ ...bundle(), release: { restart: ["/bin/sh", "-c", `[ "$GATE_VERSION" = 1.0.0 ] && exit 1; exit 0`], command: ["/bin/sh", "-c", `touch ${started}; exec sleep 30`], timeoutSec: 60 } });
      const entry = new Release({ ...d, exec, isStopping, onStop }).start("1.0.0", "1.1.0", STAGED);
      while (!existsSync(started)) await new Promise((r) => setTimeout(r, 20));
      await killLive(300);
      await runStopTasks();
      // The program exits here: nothing of the entry runs after this line.
      const owed = owedText(w);
      await entry;
      expect(owed).toContain("the run was stopped at step");
      expect(owed).toContain(BAK);
    } finally {
      resetStopping();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("a stop while the going back cannot rename the app: the new version stays in place, after(none) is not called, one notice says what runs", async () => {
    let ww: ReturnType<typeof world> | undefined;
    const sc: Sc = { mvFail: (f) => f === APP && !!ww?.w.calls.some((c) => c.which === "restart") };
    ww = world(sc);
    ww.w.stopAt = await stopAfterCall({}, "command");
    await ww.cycle().catch(() => undefined);
    expect(calls(ww, "after")).toHaveLength(0);
    expect(owedText(ww)).toContain("stuck");
    endProcess(ww);
    await ww.cycle().catch(() => undefined);
    // The next run proves the new version, so the notice no longer says it may still run; it says what is at the app path and what happened before.
    expect(ww.w.notices.join("\n")).toContain("1.1.0 is at");
    expect(ww.w.notices.join("\n")).toContain("In an earlier run: the run was stopped at step run");
  });
  test("a going back whose record could not be written is finished by the next runs: the debt paid, the swap again, the release ends as the undisturbed one", async () => {
    let ww: ReturnType<typeof world> | undefined;
    let failing = true;
    const sc: Sc = { newRc: 1, writeFail: () => failing && !!ww?.w.calls.some((c) => c.which === "command") };
    ww = world(sc);
    await ww.cycle().catch(() => undefined);
    failing = false;
    for (let i = 0; i < 3; i++) await ww.cycle().catch(() => undefined);
    const ref = await reference({ newRc: 1 });
    expect(ww.nodes.has(REC)).toBe(false);
    expect(ww.snap().dirs).toEqual(ref.snap.dirs);
    expect(calls(ww, "after").length).toBeGreaterThan(0);
  });
  test("an after(pass) that our own stop kills is no failure: no 'after FAILED' notice, the stop task calls it again", async () => {
    const sc: Sc = { afterRcs: [1, 0] };
    const w = world(sc);
    w.w.stopAt = await stopAfterCall({}, "after");
    await w.cycle().catch(() => undefined);
    expect(w.w.notices.filter((n) => n.includes("after FAILED"))).toEqual([]);
  });
  test("an entry whose release block is gone from the config runs no command, also not the restart of the old version", async () => {
    const w = world({}, (n) => put(n, recOf({ step: "swap", attempts: 1, served: true })));
    const sc2 = new Release(w.deps({ ...bundle() }));
    expect(await sc2.openGone()).toMatchObject({ status: "held" });
    expect(w.w.calls).toHaveLength(0);
  });
});

describe("what the person is told agrees with the state of the process", () => {
  const owedText = (w: ReturnType<typeof world>) => [...w.nodes].filter(([p, n]) => p.endsWith("release-owed.json") && n.kind === "file").map(([, n]) => (n as { text: string }).text).join("\n");
  const allText = (w: ReturnType<typeof world>) => `${w.w.notices.join("\n")}\n${owedText(w)}`;
  test("the new version is bad and the old version's restart exits 1: the notice says the new one may still run, and the host stays out", async () => {
    const w = world({ newRc: 1, oldRestartRc: 1 });
    await w.cycle();
    expect(allText(w)).toContain("may still run 1.1.0");
    expect(allText(w)).toContain("the host stays out");
    expect(audit(w, { newRc: 1, oldRestartRc: 1 })).toEqual([]);
  });
  test("the old version's restart works and only its proof fails: the notice does not say the new one may still run", async () => {
    const w = world({ newRc: 1, oldRc: 1 });
    await w.cycle();
    expect(allText(w)).toContain("BUT NOT PROVEN");
    expect(allText(w)).not.toContain("may still run");
  });
  test("no before in the block: the host was never taken out, and the notice does not say it stays out", async () => {
    const w = world({ newRc: 1, oldRestartRc: 1, noBefore: true, noAfter: true });
    await w.cycle();
    expect(allText(w)).toContain("did not take the host out of service");
    expect(allText(w)).not.toContain("stays out");
  });
  test("the next run of a record at step unproven tells the same sentence and restarts nothing", async () => {
    const w = world({ newRc: 1, oldRestartRc: 1 });
    await w.cycle();
    const restarts = calls(w, "restart").length;
    w.w.notices.length = 0;
    w.nodes.delete(`${STATE}/appbundle/example/release-noticed.txt`);
    await w.cycle();
    expect(calls(w, "restart")).toHaveLength(restarts);
    expect(w.w.notices.join("\n")).toContain("may still run 1.1.0");
  });
  test("a stop while the going back cannot rename the backup to the app path: the notice says the app is missing, not that the new one is live there", async () => {
    let ww: ReturnType<typeof world> | undefined;
    const sc: Sc = { mvFail: (f, t) => f === BAK && t === APP && !!ww?.w.calls.some((c) => c.which === "restart") };
    ww = world(sc);
    ww.w.stopAt = await stopAfterCall({}, "command");
    await ww.cycle().catch(() => undefined);
    endProcess(ww);
    await ww.cycle().catch(() => undefined);
    expect(allText(ww)).toContain("missing");
    expect(allText(ww)).not.toContain("is live at");
    expect(allText(ww)).toContain(BAK);
    expect(ww.w.says.join("\n")).toContain("is missing");
    expect(ww.w.says.join("\n")).not.toContain("is live and not proven");
  });
  test("a debt paid earlier in the run does not stop the next release of the same run from restarting the old version at a stop", async () => {
    const mk = () => {
      const w = world({}, (n) => put(n, recOf({ step: "swap", attempts: 0, served: true, turnBack: true })));
      w.w.serving = "1.1.0";
      return w;
    };
    const ref = mk();
    await ref.finish();
    const idx = ref.w.calls.flatMap((c, i) => (c.which === "command" ? [i] : []))[1]!;
    const w = mk();
    w.w.stopAt = ref.w.callOps[idx]! + 1;
    await w.cycle().catch(() => undefined);
    const restarts = calls(w, "restart").map((c) => [c.env.GATE_VERSION, c.force]);
    expect(restarts.at(-1)).toEqual(["1.0.0", true]);
    expect(w.w.serving).toBe("1.0.0");
  });
  test("a stop while the old version's own command runs, after its restart worked: the owed notice does not say the new one may still run", async () => {
    const w = world({ newRc: 1 });
    w.w.stopAt = await stopAfterCall({ newRc: 1 }, "command", 2);
    await w.cycle().catch(() => undefined);
    expect(w.w.serving).toBe("1.0.0");
    expect(owedText(w)).not.toContain("may still run");
  });
  test("a version not judged, the old one not proven, and the hold cannot be written: the person is told first", async () => {
    const w = world({ newRc: 75, oldRc: 1, writeFail: (p) => p.includes("release-hold.json") });
    await w.cycle().catch(() => undefined);
    expect(w.w.notices.join("\n")).toContain("BUT NOT PROVEN");
  });
  test("before took the host out and the step swap cannot be written: a notice says after was not called", async () => {
    let ww: ReturnType<typeof world> | undefined;
    ww = world({ writeFail: (_p, _n, text) => text.includes('"step":"swap"') && !!ww?.w.calls.some((c) => c.which === "before") });
    await ww.cycle().catch(() => undefined);
    expect(ww.w.notices.join("\n")).toContain("could not be written");
  });
  test("the rename of the backup to the app path fails once, on the error path: the old bundle is back in the same run and the text says so, not that the app is missing", async () => {
    // The fake asks mvFail twice for each rename (once to count a fired failure, once to refuse), so the first rename is the first two asks.
    let asks = 0;
    let ww: ReturnType<typeof world> | undefined;
    ww = world({ newThrow: true, mvFail: (f, t) => f === BAK && t === APP && !!ww?.w.calls.some((c) => c.which === "command") && ++asks <= 2 });
    await ww.cycle().catch(() => undefined);
    expect(asks).toBe(4);
    expect(ww.nodes.get(APP)).toEqual({ kind: "dir", ver: "1.0.0" });
    expect(ww.nodes.has(BAK)).toBe(false);
    const all = allText(ww);
    expect(all).toContain("old bundle put back");
    expect(all).not.toContain("APP MISSING");
  });
  test("a going back whose first rename keeps failing is one notice, not two", async () => {
    let ww: ReturnType<typeof world> | undefined;
    ww = world({ newRc: 1, mvFail: (f) => f === APP && !!ww?.w.calls.some((c) => c.which === "command") });
    for (let i = 0; i < 4; i++) await ww.cycle().catch(() => undefined);
    expect(ww.w.notices).toHaveLength(1);
  });
});

describe("one question for the process, and a memory of what was told that carries the state", () => {
  const owedOf = (w: ReturnType<typeof world>) => [...w.nodes].filter(([p, n]) => p.endsWith("release-owed.json") && n.kind === "file").map(([, n]) => (n as { text: string }).text).join("\n");
  const told = (w: ReturnType<typeof world>) => `${w.w.notices.join("\n")}\n${owedOf(w)}`;
  test.each([
    ["exits 1", 1],
    ["times out", "timeout"],
  ] as [string, number | "timeout"][])("after(pass) %s once after a good proof: the notice says after FAILED and not that the process may still run the proven version", async (_n, rc) => {
    const w = world({ afterRcs: [rc] });
    await w.cycle();
    expect(told(w)).toContain("after FAILED");
    expect(told(w)).not.toContain("may still run");
    expect(JSON.parse((w.nodes.get(REC) as { text: string }).text)).toMatchObject({ verdict: "pass", served: false });
    expect(audit(w, {})).toEqual([]);
  });
  test("no before: the notice of a stop, the next run's failure with the new version live and the app path not movable: the person is told that the new version is live", async () => {
    const sc: Sc = { noBefore: true, noAfter: true };
    const w = world(sc);
    w.w.stopAt = await stopAfterCall(sc, "command");
    await w.cycle().catch(() => undefined);
    w.w.stopTasks.length = 0;
    w.w.stopping = false;
    w.w.stopAt = Infinity;
    const first = w.w.notices.length;
    sc.newRc = 1;
    sc.mvFail = (f, t) => f === APP && t === FAILED;
    await w.cycle().catch(() => undefined);
    expect(w.w.notices.slice(first).join("\n")).toContain("1.1.0 is at");
    expect(w.w.notices.slice(first).join("\n")).toContain("could not be put back");
  });
  test("no before: after the same stop, a failed write of the verdict and a failed restart of the old version: the person is told that the new one may still run", async () => {
    const sc: Sc = { noBefore: true, noAfter: true };
    const w = world(sc);
    w.w.stopAt = await stopAfterCall(sc, "command");
    await w.cycle().catch(() => undefined);
    w.w.stopTasks.length = 0;
    w.w.stopping = false;
    w.w.stopAt = Infinity;
    const first = w.w.notices.length;
    let once = true;
    sc.newRc = 1;
    sc.oldRestartRc = 1;
    sc.writeFail = (_p, _n, text) => text.includes('"verdict":"bad"') && once && !(once = false);
    await w.cycle().catch(() => undefined);
    expect(`${w.w.notices.slice(first).join("\n")}\n${owedOf(w)}`).toContain("may still run 1.1.0");
  });
  test("the installed version is neither of the two and the debt stands: the notice says a person restarts the old version, not that the next run does", async () => {
    const w = world({}, (n) => {
      put(n, recOf({ step: "run", attempts: 1, served: true }));
      n.set(APP, { kind: "dir", ver: "1.0.5" });
    });
    w.w.serving = "1.1.0";
    await w.cycle().catch(() => undefined);
    expect(told(w)).toContain("a person restarts 1.0.0");
    expect(told(w)).not.toContain("the next run tries to restart");
  });
  test("the same hold kind with only the disk different (old back, then new live) is told again; with only the process state different (the sentence, then none) it is told again", async () => {
    const rec = (over: Record<string, unknown>) => recOf({ step: "back", verdict: "bad", attempts: 1, afterOwed: true, ...over });
    const a = world({}, (n) => put(n, rec({ served: false })));
    await a.cycle().catch(() => undefined);
    expect(a.w.notices).toHaveLength(1);
    a.nodes.set(APP, { kind: "dir", ver: "1.1.0" });
    await a.cycle().catch(() => undefined);
    expect(a.w.notices).toHaveLength(2);
    const b = world({ oldRestartRc: 1 }, (n) => put(n, rec({ served: true })));
    b.w.serving = "1.1.0";
    await b.cycle().catch(() => undefined);
    expect(b.w.notices).toHaveLength(1);
    expect(b.w.notices[0]).toContain("may still run");
    put(b.nodes, rec({ served: false }));
    b.w.serving = "1.0.0"; // a person restarted the old version: the record and the process agree again
    await b.cycle().catch(() => undefined);
    expect(b.w.notices).toHaveLength(2);
    expect(b.w.notices[1]).not.toContain("may still run");
  });
  test("a stop before the old version's restart: the notice of the process on its own goes whole once the forced restart worked, nothing says the new one may still run", async () => {
    const w = world({ notifyFail: () => true }, (n) => put(n, recOf({ step: "swap", attempts: 0, served: true, turnBack: true })));
    w.w.serving = "1.1.0";
    w.w.stopAt = 1;
    await w.cycle().catch(() => undefined);
    expect(w.w.serving).toBe("1.0.0");
    expect(owedOf(w)).not.toContain("the process may still run the new version");
    expect(owedOf(w)).not.toContain("may still run");
  });
  test("an owed reason of an earlier run is told as one, and the notice does not say that the old bundle is back, whatever the release does after it", async () => {
    const w = world({}, (n) => {
      n.set(`${STATE}/appbundle/example/release-owed.json`, { kind: "file", text: JSON.stringify([{ text: `1.1.0 was live and not proven and was moved aside; the old bundle 1.0.0 was put back from ${BAK}`, short: "not proven, old bundle put back" }]) });
    });
    await w.cycle();
    const text = w.w.notices.join("\n");
    expect(text).toContain("In an earlier run: 1.1.0 was live and not proven");
    expect(text).not.toContain("is back at");
    expect(text).not.toContain("may still run");
    expect(w.nodes.has(`${STATE}/appbundle/example/release-owed.json`)).toBe(false);
  });
  test("a release withdrawn after the old version's restart exited 0 and before its proof was written: the next run closes it, after(none) is called", async () => {
    const w = world({}, (n) => {
      n.delete(STAGED);
      put(n, recOf({ step: "run", attempts: 1, served: false }));
    });
    await w.cycle();
    expect(afterOf(w)).toEqual(["none"]);
    expect(w.nodes.has(REC)).toBe(false);
    expect(w.nodes.has(HOLD)).toBe(false);
  });
  test("the write that clears the mark fails after a restart of the old version that worked: the owed notice does not say the new one may still run", async () => {
    const sc: Sc = { writeFail: (_p, _n, text) => text.includes('"served":false') };
    const w = world(sc);
    w.w.stopAt = await stopAfterCall({}, "command");
    await w.cycle().catch(() => undefined);
    endProcess(w);
    await w.cycle().catch(() => undefined);
    expect(w.w.notices.join("\n")).not.toContain("may still run");
  });
  test("an older owed reason does not block the notice of the process when a forced restart of the old version fails", async () => {
    let deliver = false;
    const w = world({ oldRestartRc: 1, notifyFail: () => !deliver }, (n) => {
      put(n, recOf({ step: "run", attempts: 1, served: true }));
      n.set(`${STATE}/appbundle/example/release-owed.json`, { kind: "file", text: JSON.stringify([{ text: "an older reason" }]) });
    });
    w.w.serving = "1.1.0";
    w.w.stopAt = 3;
    await w.cycle().catch(() => undefined);
    deliver = true;
    endProcess(w);
    await w.cycle().catch(() => undefined);
    expect(told(w)).toContain("may still run 1.1.0");
    expect(told(w)).toContain("In an earlier run: an older reason");
  });
  test("the old version's restart works, its command fails, and the step unproven cannot be written: the person is still told", async () => {
    const w = world({ newRc: 1, oldRc: 1, writeFail: (_p, _n, text) => text.includes('"step":"unproven"') });
    await w.cycle().catch(() => undefined);
    expect(told(w)).toContain("BUT NOT PROVEN");
  });
  test("a before that took the host out, no after in the block, and the step cannot be written: the notice does not promise a call of after", async () => {
    let ww: ReturnType<typeof world> | undefined;
    ww = world({ noAfter: true, writeFail: (_p, _n, text) => text.includes('"step":"swap"') && !!ww?.w.calls.some((c) => c.which === "before") });
    await ww.cycle().catch(() => undefined);
    expect(told(ww)).toContain("no after is configured");
    expect(told(ww)).not.toContain("until the next run calls it");
  });
});

// ── v7: the notice is made from what is true when it is sent; a pass that was cut leaves the debt; the old version's proof is owed ──
describe("the record of a pass that a stop ended keeps the debt", () => {
  const recText = (w: ReturnType<typeof world>) => JSON.parse((w.nodes.get(REC) as { text: string }).text) as { served?: boolean; verdict?: string };
  const passRename = (ww: () => ReturnType<typeof world>): Sc["mvStop"] => (f, t) => (t === REC && ((ww().nodes.get(f) as { text?: string } | undefined)?.text ?? "").includes('"verdict":"pass"') ? "unmade" : undefined);
  test.each([
    ["before says not now", [0, 75, 75, 75]],
    ["before exits 1", [0, 1, 1, 1]],
  ] as [string, number[]][])("the stop ends the rename of the record with the pass, then %s: the old version is restarted first, after(none) never runs while 1.1.0 serves", async (_n, beforeRcs) => {
    let ww: ReturnType<typeof world> | undefined;
    const sc: Sc = { beforeRcs, mvStop: passRename(() => ww!) };
    ww = world(sc);
    await ww.cycle().catch(() => undefined);
    endProcess(ww);
    expect(recText(ww).served).toBe(true);
    await ww.cycle().catch(() => undefined);
    expect(calls(ww, "restart").filter((c) => c.env.GATE_VERSION === "1.0.0").length).toBeGreaterThan(0);
    expect(audit(ww, sc).filter((x) => /while the process serves/.test(x))).toEqual([]);
  });
  test("the write of the pass fails by itself (a full disk) and a stop comes before the entry ends: the next run restarts the old version first", async () => {
    let ww: ReturnType<typeof world> | undefined;
    const sc: Sc = { beforeRcs: [0, 75, 75], writeFail: (_p, _n, text) => text.includes('"verdict":"pass"') && !!ww };
    ww = world(sc);
    await ww.cycle().catch(() => undefined);
    endProcess(ww);
    await ww.cycle().catch(() => undefined);
    expect(audit(ww, sc).filter((x) => /while the process serves/.test(x))).toEqual([]);
  });
});

describe("the old version's own proof is owed after its restart worked", () => {
  test.each([
    ["the old command exits 1 and the step unproven cannot be written", (w: ReturnType<typeof world>) => void w, { oldRc: 1, writeFail: (_p: string, _n: number, text: string) => text.includes('"step":"unproven"') }],
    ["the old command is cut by a hard kill", (w: ReturnType<typeof world>) => void (w.w.cutOnCall = { which: "command", n: 1 }), {}],
  ] as [string, (w: ReturnType<typeof world>) => void, Sc][])("a stop's restart of the old version did not work, then %s: the next run calls the old command before any after", async (_n, arm, sc) => {
    const w = world(sc, (n) => put(n, recOf({ step: "swap", attempts: 1, served: true, turnBack: true })));
    arm(w);
    await w.cycle().catch(() => undefined);
    endProcess(w);
    const cmds1 = calls(w, "command").length;
    await w.cycle().catch(() => undefined);
    expect(calls(w, "command").filter((c) => c.env.GATE_VERSION === "1.0.0").length).toBeGreaterThan(cmds1 === 0 ? 0 : 1);
    const firstAfter = w.w.calls.findIndex((c) => c.which === "after");
    const lastOldCmd = w.w.calls.map((c, i) => (c.which === "command" && c.env.GATE_VERSION === "1.0.0" ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    expect(firstAfter === -1 || lastOldCmd < firstAfter).toBe(true);
  });
  test("a record at swap whose old version served the new one and whose old command fails: no after(none), with or without a staged copy", async () => {
    for (const staged of [true, false]) {
      const w = world({ oldRc: 1 }, (n) => {
        if (!staged) n.delete(STAGED);
        put(n, recOf({ step: "swap", attempts: 1, served: false, oldProof: "owed" }));
      });
      await w.cycle().catch(() => undefined);
      expect({ staged, afters: afterOf(w) }).toEqual({ staged, afters: [] });
      expect(calls(w, "command").some((c) => c.env.GATE_VERSION === "1.0.0")).toBe(true);
    }
  });
});

describe("what is told of the disk is made when it is sent", () => {
  const sentAfter = async (ww: ReturnType<typeof world>) => {
    endProcess(ww);
    await ww.cycle().catch(() => undefined);
    return ww.w.notices.join("\n");
  };
  test("the stop ends the second rename of the going back, made or not made: no text says the app is missing or a bundle lies where it does not", async () => {
    for (const how of ["made", "unmade"] as const) {
      let ww: ReturnType<typeof world> | undefined;
      const sc: Sc = { newRc: 1, mvStop: (f, t) => (f === BAK && t === APP && !!ww?.w.calls.some((c) => c.which === "command") ? how : undefined) };
      ww = world(sc);
      await ww.cycle().catch(() => undefined);
      const text = (await sentAfter(ww)) + [...ww.nodes].filter(([p]) => p.endsWith("release-owed.json")).map(([, n]) => (n as { text: string }).text).join("");
      expect({ how, text: /is missing/.test(text) && ww.appVer() === "1.0.0" }).toEqual({ how, text: false });
    }
  });
  test.each([
    ["another version", "1.0.5"],
    ["the new version", "1.1.0"],
    ["nothing at the app path", ""],
  ] as [string, string][])("a hold at step unproven, then a person leaves %s at the app path and keeps the record: the notice says what is there, not that 1.0.0 is back", async (_n, ver) => {
    const w = world({}, (n) => {
      put(n, recOf({ step: "unproven", attempts: 1, verdict: "bad", why: "x", restored: "notproven", afterOwed: false }));
    });
    await w.cycle().catch(() => undefined);
    endProcess(w);
    w.nodes.delete(APP);
    if (ver) w.nodes.set(APP, { kind: "dir", ver });
    w.nodes.delete(`${STATE}/appbundle/example/release-noticed.txt`);
    await w.cycle().catch(() => undefined);
    const last = w.w.notices.at(-1) ?? "";
    expect(last).not.toContain("is back at");
    expect(last).toContain(ver ? `${ver} is at` : "is missing");
  });
  test("a stop, the first sending fails, 1.1.0 then passes: no notice after the pass says 1.0.0 is back", async () => {
    let n = 0;
    const w = world({ noBefore: true, notifyFail: () => ++n === 1 });
    w.w.stopAt = await stopAfterCall({ noBefore: true }, "command");
    await w.cycle().catch(() => undefined);
    endProcess(w);
    await w.cycle().catch(() => undefined);
    await w.cycle().catch(() => undefined);
    expect(w.w.notices.join("\n")).not.toContain("is back at");
  });
  test("a first rename of the going back that fails and works at the second try: no text says the record is kept and the next run puts the old bundle back", async () => {
    let asks = 0;
    const w = world({ newRc: 1, mvFail: (f, t) => f === APP && t === FAILED && ++asks <= 2 });
    await w.cycle().catch(() => undefined);
    expect(w.w.notices.join("\n")).not.toContain("the next run puts the old bundle back first");
  });
});

describe("what was told is remembered only when sending worked", () => {
  test("an owed reason whose first sending fails is sent again at the end of the same run", async () => {
    const w = world({ notifyFail: (n) => n === 1 }, (n) => {
      n.set(`${STATE}/appbundle/example/release-owed.json`, { kind: "file", text: JSON.stringify([{ text: "an owed reason" }]) });
    });
    await w.cycle();
    expect(w.w.notices.filter((t) => t.includes("an owed reason")).length).toBe(1);
  });
});

describe("a reason that is news is told even in the same state, and a new attempt empties the memory", () => {
  test("a stop during the command while the app cannot be moved aside, then before refuses the turn: the person is told that before refused, once", async () => {
    let ww: ReturnType<typeof world> | undefined;
    const sc: Sc = { beforeRcs: [0, 1, 1], mvFail: (f, t) => f === APP && t === STAGED && !!ww?.w.calls.some((c) => c.which === "command") };
    ww = world(sc);
    ww.w.stopAt = await stopAfterCall({ beforeRcs: [0, 1, 1] }, "command");
    await ww.cycle().catch(() => undefined);
    endProcess(ww);
    await ww.cycle().catch(() => undefined);
    expect(ww.w.notices.filter((t) => t.includes("before refused the turn")).length).toBe(1);
    endProcess(ww);
    await ww.cycle().catch(() => undefined);
    expect(ww.w.notices.filter((t) => t.includes("before refused the turn")).length).toBe(1);
  });
  test("no before: a notice told for an attempt that ended in an error, then a new attempt that ends the same way: the second is told too", async () => {
    const sc: Sc = { noBefore: true, noAfter: true, newThrow: true };
    const w = world(sc);
    await w.cycle().catch(() => undefined);
    // The next run finishes the record of the first attempt; the one after it, past the wait, starts the second attempt.
    await w.cycle().catch(() => undefined);
    w.w.clock += UNJUDGED_WAIT_MS + 1000;
    await w.cycle().catch(() => undefined);
    expect(w.w.notices.filter((t) => t.includes("not proven, old bundle put back")).length).toBe(2);
  });
});

describe("notices say what is so, and a new release is told on its own", () => {
  test("a release that fails like the one before it is told again (the memory of the earlier release is cleared)", async () => {
    const w = world({ beforeRc: 1, afterRcs: [1, 0, 1] });
    await w.cycle();
    expect(w.w.notices).toHaveLength(1);
    await w.cycle();
    expect(w.w.notices).toHaveLength(2);
    expect(w.w.notices[1]).toContain("after FAILED");
  });
  test("a swap that fails the same way for the next version is told again", async () => {
    const w = world({ mvFail: (f, t) => f === APP && t === BAK });
    await w.cycle();
    expect(w.w.notices.filter((t) => t.includes("swap failed"))).toHaveLength(1);
    await w.cycle("1.2.0");
    expect(w.w.notices.filter((t) => t.includes("swap failed"))).toHaveLength(2);
  });
  test("one failed rename after a bad proof: the notice does not send a person to restart a version that is not at the app path, and the next run finishes alone", async () => {
    let broken = true;
    const w = world({ newRc: 1, mvFail: (f, t) => broken && f === APP && t === FAILED });
    await w.cycle();
    expect(w.w.notices.join("\n")).toContain("may still run 1.1.0");
    expect(w.w.notices.join("\n")).not.toContain("a person restarts 1.0.0");
    broken = false;
    await w.cycle();
    expect(w.w.calls.filter((c) => c.which === "restart").map((c) => c.env.GATE_VERSION)).toContain("1.0.0");
  });
  test("a hold by before at the turn a stop gave back says what happened, not what is in place, and no line says the new version stays", async () => {
    const w = world({ beforeRc: 1 }, (n) => {
      n.set(APP, { kind: "dir", ver: "1.1.0" });
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.delete(STAGED);
      put(n, recOf({ step: "run", attempts: 1, served: true, turnBack: true }));
    });
    await w.cycle();
    const text = w.w.notices.join("\n");
    expect(text).toContain("before refused the turn");
    expect(text).not.toContain("is in place and not proven");
    const w75 = world({ beforeRc: 75 }, (n) => {
      n.set(APP, { kind: "dir", ver: "1.1.0" });
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.delete(STAGED);
      put(n, recOf({ step: "run", attempts: 1, served: true, turnBack: true }));
    });
    await w75.cycle();
    expect(w75.w.says.join("\n")).not.toContain("the new version stays in place");
  });
  test("a notice owed from an earlier run carries the state of the app now", async () => {
    const w = world({}, (n) => {
      n.set(APP, { kind: "dir", ver: "1.1.0" });
      n.delete(STAGED);
      n.set(`${STATE}/appbundle/example/release-owed.json`, { kind: "file", text: JSON.stringify([{ text: "1.1.0 was live and not proven and was moved aside; the old bundle 1.0.0 was put back", short: "not proven, old bundle put back" }]) });
    });
    await new Release(w.deps()).open();
    expect(w.w.notices).toHaveLength(1);
    expect(w.w.notices[0]).toContain(`1.1.0 is at ${APP}.`);
    expect(w.w.notices[0]).toContain("In an earlier run:");
  });
});

describe("an entry without the release block behaves as it did", () => {
  test("a plain entry whose bundle cannot be read gets the old note and no search for backups", async () => {
    const w = world({}, (n) => {
      n.delete(APP);
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
    });
    const plain: AppBundle = { name: "example", app: APP, repo: "owner/example", asset: "x", stageOnly: true };
    const r = await appBundleUpgrade(w.env, undefined as never, plain, w.opts());
    expect(JSON.stringify(r)).toContain("cannot read the installed bundle");
    expect(JSON.stringify(r)).not.toContain("a backup of this app lies at");
  });
  test("a config with two plain entries of one name or one app path still loads; with a release block it is refused", () => {
    const entry = (name: string, app: string, release?: unknown) => ({ name, app, repo: "owner/example", asset: "x", ...(release ? { stageOnly: true, release } : {}) });
    const rel = { restart: ["/b/restart"], command: ["/b/command"] };
    const parse = (...e: unknown[]) => parseApplyConfig(JSON.stringify({ apply: { appBundles: e, stateDir: "/s" } }), "h");
    expect(parse(entry("a", "/A/a.app"), entry("a", "/A/b.app")).appBundles).toHaveLength(2);
    expect(parse(entry("a", "/A/a.app"), entry("b", "/A/a.app")).appBundles).toHaveLength(2);
    expect(() => parse(entry("a", "/A/a.app", rel), entry("a", "/A/b.app"))).toThrow("the name a is used by another entry");
    expect(() => parse(entry("a", "/A/a.app"), entry("b", "/A/a.app", rel))).toThrow("the app /A/a.app is used by another entry");
  });
  test("with no entry in the config a real run does not read the waivers", async () => {
    const w = world({});
    const h = fakeHost({});
    const mine = (cmd: string) => ["/bin/mv", "/usr/bin/plutil", "/usr/bin/find"].includes(cmd) || cmd.startsWith("/b/");
    const exec: Exec = async (argv, o) => (mine(argv[0]!) ? w.exec(argv, o) : h.exec(argv, o));
    const { releases, ...net } = w.env;
    const reads: string[] = [];
    await applyHost(testConfig({ stateDir: STATE, appBundles: [] }), exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB, appNet: { ...net, readStore: async (p: string) => (reads.push(p), net.readStore!(p)), sha256: async () => "a".repeat(64), releases } as never });
    expect(reads.filter((p) => p.includes("waivers"))).toEqual([]);
  });
});

describe("the notice of a record that no entry owns, or that names another app path, says what the disk shows", () => {
  const OTHER = "/srv/apps/Other.app";
  const sides = (app: string) => ({ backup: `${app}.bak-oupdate-1.0.0`, staged: `${app}.staged-oupdate-1.1.0`, failed: `${app}.failed-oupdate-1.1.0` });
  // The record of an app at `app`, the disk given by `disk` (a path suffix to the version of the bundle that lies there).
  const orphan = async (rec: Record<string, unknown>, disk: Record<string, string>) => {
    const w = world({}, (n) => {
      n.set(`${STATE}/appbundle`, { kind: "dir", ver: "" });
      n.set(`${STATE}/appbundle/gone/release.json`, { kind: "file", text: JSON.stringify(recOf({ entry: "gone", app: "/srv/apps/Gone.app", ...sides("/srv/apps/Gone.app"), ...rec })) });
      for (const [suffix, ver] of Object.entries(disk)) n.set(`/srv/apps/Gone.app${suffix}`, { kind: "dir", ver });
    });
    const sent: string[] = [];
    await orphanRecords({ exec: w.exec, read: async (p) => w.env.read!(p), write: async (p, x) => void (await w.env.write!(p, x)), remove: async (p) => w.env.remove(p), stateDir: STATE, host: "host-a", names: ["example"], notify: async (x) => (sent.push(x), true), lstat: async (p) => w.env.lstat!(p), version: async (p) => (w.nodes.get(p) as { ver?: string } | undefined)?.ver ?? "" });
    return sent.join("\n");
  };
  test("a proof that failed twice (step unproven): 1.0.0 is at the app path, no backup is named, the failed copy is, and the process may still run 1.1.0", async () => {
    const t = await orphan({ step: "unproven", served: true, verdict: "bad", restored: "notproven" }, { "": "1.0.0", ".failed-oupdate-1.1.0": "1.1.0" });
    expect(t).toContain("1.0.0 is at /srv/apps/Gone.app");
    expect(t).not.toContain("lies at /srv/apps/Gone.app.bak-oupdate-1.0.0");
    expect(t).toContain("1.1.0 lies at /srv/apps/Gone.app.failed-oupdate-1.1.0");
    expect(t).toContain("may still run 1.1.0");
    expect(t).toContain("1.0.0 is not proven");
  });
  test("a record at step before: nothing was moved, no backup is named, nothing is said to be unproven", async () => {
    const t = await orphan({ step: "before" }, { "": "1.0.0", ".staged-oupdate-1.1.0": "1.1.0" });
    expect(t).toContain("1.0.0 is at /srv/apps/Gone.app");
    expect(t).not.toContain("bak-oupdate");
    expect(t).not.toContain("not proven");
    expect(t).not.toContain("may still run");
  });
  test("a record at step run with the old bundle at the backup path and the new one at the app path: both are said, and the new one is not proven", async () => {
    const t = await orphan({ step: "run", attempts: 1, served: true }, { "": "1.1.0", ".bak-oupdate-1.0.0": "1.0.0" });
    expect(t).toContain("1.1.0 is at /srv/apps/Gone.app");
    expect(t).toContain("the old bundle 1.0.0 lies at /srv/apps/Gone.app.bak-oupdate-1.0.0");
    expect(t).toContain("1.1.0 is not proven");
    expect(t).toContain("may still run 1.1.0");
  });
  test("a record at step after whose verdict was bad (the old version was proven): the old version is not called unproven", async () => {
    const t = await orphan({ step: "after", verdict: "bad", result: "fail", restored: "pass" }, { "": "1.0.0", ".failed-oupdate-1.1.0": "1.1.0" });
    expect(t).toContain("1.0.0 is at /srv/apps/Gone.app");
    expect(t).not.toContain("not proven");
    expect(t).not.toContain("may still run");
  });
  test("a record of another app path at step unproven says the same, from the disk, with the app path of the record read", async () => {
    const w = world({}, (n) => {
      n.set(OTHER, { kind: "dir", ver: "1.0.0" });
      n.set(`${OTHER}.failed-oupdate-1.1.0`, { kind: "dir", ver: "1.1.0" });
      put(n, recOf({ app: OTHER, ...sides(OTHER), step: "unproven", served: true, verdict: "bad", restored: "notproven" }));
    });
    w.w.serving = "1.1.0";
    await w.cycle();
    const t = w.w.notices.join("\n");
    expect(t).toContain(`1.0.0 is at ${OTHER}`);
    expect(t).not.toContain(`lies at ${OTHER}.bak-oupdate-1.0.0`);
    expect(t).toContain("may still run 1.1.0");
  });
  test("a record of another app path whose app is gone says the app is missing", async () => {
    const w = world({}, (n) => put(n, recOf({ app: OTHER, ...sides(OTHER), step: "run", attempts: 1, served: true })));
    w.w.serving = "1.1.0";
    await w.cycle();
    expect(w.w.notices.join("\n")).toContain(`the app ${OTHER} is missing`);
  });
});

describe("holds and notices that say only what is so", () => {
  test("a stop while the block is gone from the config calls no after and writes nothing", async () => {
    const w = world({}, (n) => {
      n.set(APP, { kind: "dir", ver: "1.1.0" });
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.delete(STAGED);
      put(n, recOf({ step: "after", verdict: "pass", result: "pass", afterOwed: true }));
    });
    const plain = { ...bundle(), release: undefined } as unknown as ReturnType<typeof bundle>;
    w.w.stopping = true;
    await new Release(w.deps(plain)).openGone();
    expect(calls(w, "after")).toHaveLength(0);
    expect(parseRecord((w.nodes.get(REC) as { text: string }).text)).toMatchObject({ afterOwed: true });
  });
  test("the new version in place and no backup left: a person acts, the notice does not promise a next run", async () => {
    const w = world({}, (n) => {
      n.set(APP, { kind: "dir", ver: "1.1.0" });
      n.delete(STAGED);
      put(n, recOf({ step: "run", attempts: 1, served: true }));
    });
    w.w.serving = "1.1.0";
    await w.cycle();
    const t = w.w.notices.join("\n");
    expect(t).toContain("may still run 1.1.0");
    expect(t).not.toContain("the next run tries to restart");
    expect(t).toContain("a person restarts 1.0.0");
  });
  test("a hold does not promise that nothing is moved: the guard may put the old bundle back in the same run", async () => {
    const w = world({}, (n) => {
      n.set(APP, { kind: "dir", ver: "1.1.0" });
      n.set(BAK, { kind: "dir", ver: "1.0.0" });
      n.delete(STAGED);
      put(n, recOf({ step: "run", attempts: 1, served: true }));
    });
    w.w.serving = "1.1.0";
    const plain = { ...bundle(), release: undefined } as unknown as ReturnType<typeof bundle>;
    await new Release(w.deps(plain)).openGone();
    const t = w.w.notices.join("\n");
    expect(t).not.toContain("nothing more is moved");
    expect(t).not.toContain("after was not called");
  });
  test("the reason of an unproven old version names the old version's proof", async () => {
    const w = world({ newRc: 1, oldRc: 1 });
    await w.cycle();
    const t = w.w.notices.join("\n");
    expect(t).toContain("the proof of 1.0.0 did not pass");
    expect(t).not.toContain("its own proof");
  });
  test("two entries whose app path differs only in the way it is written are one app", () => {
    const rel = { restart: ["/b/restart"], command: ["/b/command"] };
    const entry = (name: string, app: string) => ({ name, app, repo: "owner/example", asset: "x", stageOnly: true, release: rel });
    const parse = (...e: unknown[]) => parseApplyConfig(JSON.stringify({ apply: { appBundles: e, stateDir: "/s" } }), "h");
    expect(() => parse(entry("a", "/Applications/X.app"), entry("b", "/Applications//X.app"))).toThrow("is used by another entry");
  });
});

describe("tries that never end (OUP-765)", () => {
  const again = async (w: ReturnType<typeof world>) => {
    // A stopped run ends its process, which the fake world says by Cut.
    await w.cycle().catch((e) => {
      if (!(e instanceof Cut)) throw e;
    });
    w.w.stopTasks.length = 0;
    w.w.stopping = false;
    w.w.clock += UNJUDGED_WAIT_MS + 1;
  };

  // Fails on: the count of a failed swap (countSwapFailure).
  test("a swap that always fails holds the version after the third try", async () => {
    const w = world({ mvFail: (from, to) => from === APP && to === BAK });
    for (let i = 0; i < UNJUDGED_TRIES + 1; i++) await again(w);
    expect(calls(w, "before")).toHaveLength(UNJUDGED_TRIES);
    expect(w.snap().hold).toMatchObject({ version: "1.1.0" });
    expect(w.w.notices.at(-1)).toContain("1.1.0 is held on this host");
  });

  // Fails on: the limit of oldTries before the old version's proof.
  test.each([
    ["the debt of a cut run", { step: "run", attempts: 1, served: true }, {}],
    ["the going back", { step: "proof", attempts: 1, served: true, verdict: "bad", result: "fail" }, { [FAILED]: "1.1.0" }],
  ] as [string, Record<string, unknown>, Record<string, string>][])("the old version's proof cut off three times ends as not proven: %s", async (_name, rec, extra) => {
    const w = world({}, (n) => {
      for (const [p, ver] of Object.entries(extra)) n.set(p, { kind: "dir", ver });
      if (extra[FAILED]) n.delete(STAGED);
      put(n, recOf(rec));
    });
    for (let i = 1; i <= 3; i++) {
      w.w.cutOnCall = { which: "command", n: i };
      await expect(w.cycle()).rejects.toBeInstanceOf(Cut);
      w.w.stopTasks.length = 0;
    }
    w.w.cutOnCall = undefined;
    const r = await w.cycle();
    expect(r).toMatchObject({ status: "failed" });
    expect(calls(w, "command")).toHaveLength(3);
    expect(JSON.parse((w.nodes.get(REC) as { text: string }).text)).toMatchObject({ step: "unproven" });
    expect(calls(w, "after")).toHaveLength(0);
  });

  // Fails on: the count of stopped proofs in stopWork.
  test.each([false, true])("a proof stopped every time is not judged after the third stop (no before: %p)", async (noBefore) => {
    const w = world({ noBefore });
    w.w.stopOnCommand = "1.1.0";
    for (let i = 0; i < UNJUDGED_TRIES + 1; i++) await again(w);
    expect(calls(w, "restart").filter((c) => c.env.GATE_VERSION === "1.1.0")).toHaveLength(UNJUDGED_TRIES);
    expect(w.snap()).toMatchObject({ dirs: D(`${APP}=1.0.0`, `${STAGED}=1.1.0`), unjudged: { version: "1.1.0", tries: 1 }, record: false });
  });
});

describe("the record on disk (OUP-765)", () => {
  // Fails on: the fsync in realAppNet.write.
  test("a written file is flushed before the write returns, so the rename after it cannot leave it empty", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-sync-"));
    const flushed: number[] = [];
    const spy = spyOn(fs, "fsyncSync").mockImplementation((fd) => void flushed.push(fs.fstatSync(fd).size));
    try {
      await realAppNet.write!(join(dir, "release.json.new"), "12345\n");
      expect(flushed).toEqual([6]);
    } finally {
      spy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("entries and records that nearly match (OUP-765)", () => {
  const rel = { restart: ["/b/restart"], command: ["/b/command"] };
  const entry = (name: string, app: string) => ({ name, app, repo: "owner/example", asset: "x", stageOnly: true, release: rel });
  const parse = (...appBundles: unknown[]) => parseApplyConfig(JSON.stringify({ apply: { stateDir: "/s", appBundles } }), "h");

  // Fails on: the folded name and app in uniqueApps.
  test.each([
    ["example", "Example"],
    ["example", "example/"],
    ["a/example", "a//example"],
  ])("the names %s and %s are one", (a, b) => {
    expect(() => parse(entry(a, "/A/a.app"), entry(b, "/A/b.app"))).toThrow("is used by another entry");
  });
  test("two app paths that differ by case are one", () => {
    expect(() => parse(entry("a", "/A/a.app"), entry("b", "/A/A.app"))).toThrow("is used by another entry");
  });

  const scan = async (names: string[], files: Record<string, string>) => {
    const w = world({}, (n) => {
      for (const [p, text] of Object.entries(files)) n.set(p, { kind: "file", text });
    });
    const sent: string[] = [];
    const said = await orphanRecords({ exec: w.exec, read: async (p) => w.env.read!(p), write: async (p, x) => void (await w.env.write!(p, x)), remove: async (p) => w.env.remove(p), stateDir: STATE, host: "host-a", names, notify: async (x) => (sent.push(x), true), lstat: async (p) => w.env.lstat!(p), version: async () => "1.0.0" });
    return { w, sent, said };
  };
  const text = JSON.stringify(recOf());

  // Fails on: the folded name in orphanRecords.
  test("a record of an entry whose name is written with a slash at the end is that entry's", async () => {
    expect((await scan(["example/"], { [REC]: text })).said).toEqual([]);
  });
  test("a record of a name with a slash in it is still scanned", async () => {
    expect((await scan([], { [recordPath(STATE, "a/example")]: text })).said).toEqual(["a/example: record at /srv/apps/Example.app, 1.0.0 → 1.1.0"]);
  });
  // A file system that does not tell the case apart reads the same record under both names; one that does has no record under the other name.
  test("a name that differs by case is the entry's only where its record is that very file", async () => {
    expect((await scan(["Example"], { [REC]: text, [recordPath(STATE, "Example")]: text })).said).toEqual([]);
    expect((await scan(["Example"], { [REC]: text })).said).toHaveLength(1);
  });
  // Fails on: the owed reasons added to the scan's notice.
  test("what an earlier run still owed is told by the scan, not dropped", async () => {
    const owed = `${STATE}/appbundle/example/release-owed.json`;
    const s = await scan([], { [REC]: text, [owed]: JSON.stringify([{ text: "after (none) FAILED: it did not exit 0" }]) });
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toContain("after (none) FAILED: it did not exit 0");
    expect(s.w.nodes.has(owed)).toBe(false);
  });
  // Fails on: the scan telling and noticing a vendor release.json deep inside a configured entry's own folder: the flow writes the bare src.git clone and, while verifying, the
  // release's tag folder with the app inside it beside the record (appbundle.ts) — a cut run leaves them, and a vendor file named release.json inside the app was told as a broken
  // record of a name no entry has, with release-noticed.txt written beside it on every run (OUP-894).
  test("a release.json deep inside a configured entry's own folder is no record: the tag folder of a cut run and src.git are not scanned", async () => {
    const deep = `${STATE}/appbundle/example/v1.1.0/mnt/Example.app/Contents/Resources/release.json`;
    const s = await scan(["example"], { [deep]: "{not json", [`${STATE}/appbundle/example/src.git/objects/release.json`]: "{not json" });
    expect(s.said).toEqual([]);
    expect(s.sent).toHaveLength(0);
    expect(s.w.nodes.has(`${STATE}/appbundle/example/v1.1.0/mnt/Example.app/Contents/Resources/release-noticed.txt`)).toBe(false);
    // The noticed would be written beside the listed file itself: under objects, not beside src.git.
    expect(s.w.nodes.has(`${STATE}/appbundle/example/src.git/objects/release-noticed.txt`)).toBe(false);
  });
  // Fails on: the skip keyed on the configured names taking everything deeper than a configured "example/": a name may hold a slash, and the record of the removed
  // "example/extra" — its release open when the entry went out of the config — sits under that folder and was no longer told (OUP-894 review M1).
  test("the record of a removed entry whose name runs under a configured entry's folder is still told", async () => {
    expect((await scan(["example"], { [recordPath(STATE, "example/extra")]: text })).said).toEqual(["example/extra: record at /srv/apps/Example.app, 1.0.0 → 1.1.0"]);
  });
  // Fails on: the skip keyed on the configured names: the entry "gone" is not configured, so the vendor release.json inside its left-behind src.git clone and tag folder was
  // told as a broken record with a noticed file written beside it (OUP-894 review M2). The names say it — src.git and vX.Y.Z below the entry folder, whoever is configured.
  test("src.git and a version-tag folder are no records whoever is configured: a removed entry keeps them too", async () => {
    const goneTag = `${STATE}/appbundle/gone/v1.2.3/mnt/Example.app/Contents/Resources/release.json`;
    const goneGit = `${STATE}/appbundle/gone/src.git/objects/release.json`;
    const s = await scan(["example"], { [goneTag]: "{not json", [goneGit]: "{not json" });
    expect(s.said).toEqual([]);
    expect(s.sent).toHaveLength(0);
    expect(s.w.nodes.has(`${goneTag.slice(0, -"release.json".length)}release-noticed.txt`)).toBe(false);
    expect(s.w.nodes.has(`${goneGit.slice(0, -"release.json".length)}release-noticed.txt`)).toBe(false);
  });
  // Fails on: the working-folder skip reading the record's own last folder step as a left-behind tag: the open record of a removed entry named like tools/v1.2.3 sits exactly
  // under that name and was skipped without a word (OUP-926). Only a working-folder step with folders under it is a leftover.
  test("the open record of a removed entry named like tools/v1.2.3 is told", async () => {
    expect((await scan([], { [recordPath(STATE, "tools/v1.2.3")]: text })).said).toEqual(["tools/v1.2.3: record at /srv/apps/Example.app, 1.0.0 → 1.1.0"]);
  });
  // A working folder name at the record's own first step is a record of an entry of that name, not a left-behind folder.
  test("a record whose own folder is named src.git or a version is still a record", async () => {
    expect((await scan([], { [recordPath(STATE, "src.git")]: text })).said).toEqual(["src.git: record at /srv/apps/Example.app, 1.0.0 → 1.1.0"]);
    expect((await scan([], { [recordPath(STATE, "v1.2.3")]: text })).said).toEqual(["v1.2.3: record at /srv/apps/Example.app, 1.0.0 → 1.1.0"]);
  });
});

describe("what the independent read found (OUP-765)", () => {
  const next = async (w: ReturnType<typeof world>) => {
    await w.cycle().catch((e) => {
      if (!(e instanceof Cut)) throw e;
    });
    w.w.stopTasks.length = 0;
    w.w.stopping = false;
    w.w.clock += UNJUDGED_WAIT_MS + 1;
  };

  // Fails on: the normalize of a listed path in orphanRecords.
  test("a listing with a doubled slash still knows the entry and keeps what it owes", async () => {
    const owed = `${STATE}/appbundle/example/release-owed.json`;
    const w = world({}, (n) => {
      put(n, recOf());
      n.set(owed, { kind: "file", text: "[]" });
    });
    const said = await orphanRecords({ exec: w.exec, read: async (p) => w.env.read!(p), write: async (p, x) => void (await w.env.write!(p, x)), remove: async (p) => w.env.remove(p), stateDir: STATE, host: "host-a", names: ["example"], notify: async () => true, lstat: async (p) => w.env.lstat!(p), version: async () => "1.0.0" });
    expect(said).toEqual([]);
    expect(w.nodes.has(owed)).toBe(true);
  });

  // Fails on: the words of a host that a stop had given back (turnGiven).
  test("after three stops in the old proof the notice does not say the host is out when a stop had given it back", async () => {
    const w = world({}, (n) => put(n, recOf({ attempts: 1, served: true })));
    w.w.stopOnCommand = "1.0.0";
    for (let i = 0; i < 3; i++) await next(w);
    expect(afterOf(w)).toContain("none");
    w.w.stopOnCommand = undefined;
    await next(w);
    const told = w.w.notices.at(-1)!;
    expect(told).toContain("the host was given back at a stop");
    expect(told).not.toContain("the host stays out");
    expect(told).not.toContain("after was not called");
  });

  // Fails on: the count of failed swaps kept apart from the not-judged tries.
  test.each([
    ["two failed swaps and one exit 75", [true, true, false]],
    ["two exit 75 and one failed swap", [false, false, true]],
  ] as [string, boolean[]][])("%s hold nothing", async (_name, swapFails) => {
    let fail = false;
    const w = world({ newRc: 75, mvFail: (from, to) => fail && from === APP && to === BAK });
    for (const x of swapFails) {
      fail = x;
      await next(w);
    }
    expect(w.snap().hold).toBeUndefined();
  });

  // Fails on: the held check before the rename of a resumed swap.
  test("a held version is not swapped by an open record, and is told once", async () => {
    const w = world({ noBefore: true, afterRcs: Array<number>(20).fill(1), mvFail: (from, to) => from === APP && to === BAK });
    for (let i = 0; i < 4; i++) await next(w);
    const told = w.w.notices.length;
    for (let i = 0; i < 3; i++) await next(w);
    expect(w.w.fired).toBe(UNJUDGED_TRIES);
    expect(w.w.notices).toHaveLength(told);
  });

  // Fails on: the stop work that counts the third stop and writes no verdict.
  test.each([false, true])("the third stop of the new proof still gives the turn back (no before: %p)", async (noBefore) => {
    const w = world({ noBefore });
    w.w.stopOnCommand = "1.1.0";
    for (let i = 0; i < 3; i++) await next(w);
    const last = (which: Which) => w.w.calls.map((c) => c.which).lastIndexOf(which);
    expect(last("after")).toBeGreaterThan(last("restart"));
    expect(afterOf(w).at(-1)).toBe("none");
  });

  // Fails on: the stop check in countSwapFailure.
  test("a stop that ends the first rename is no failed swap", async () => {
    const w = world({ mvStop: (from, to) => (from === APP && to === BAK ? "unmade" : undefined) });
    for (let i = 0; i < UNJUDGED_TRIES; i++) await next(w);
    expect(w.snap().hold).toBeUndefined();
  });

  // Fails on: the count of a stop only while the new version is being proven.
  test("a stopped dry run counts no stop", async () => {
    const w = world({}, (n) => put(n, recOf({ attempts: 1, served: true })));
    w.w.dryRun = true;
    w.w.stopping = true;
    await w.cycle().catch(() => {});
    expect(w.nodes.has(UNJ)).toBe(false);
  });
});

describe("the run that puts the app back tells it (OUP-894)", () => {
  test("a bad proof that moves the copy aside writes the told record, so the failed copy owes no second notice (OUP-742)", async () => {
    // Fails on: the release sequence moving a bad copy to its failed name with no lane told record: the next run's copy listing read the copy as an untold failed copy and sent its "failed its check" notice a second time, for a reason that is not what happened.
    const w = world({ newRc: 1 });
    await w.cycle();
    expect(w.nodes.get(FAILED)).toEqual({ kind: "dir", ver: "1.1.0" });
    expect(w.nodes.has(`${STATE}/appbundle/example/failed-noticed-1.1.0`)).toBe(true);
  });
  // Fails on: settleRenames only logging the putting back (d.say, not a reason): the run whose third failed swap also could not restore ends with the notice "APP MISSING";
  // the next run puts the old bundle back, finds the version held and sends nothing — so the last message the person has still says the app is missing while the run log says it is back.
  test("the run that puts the old bundle back sends that as its news: the last notice says the app is back", async () => {
    let broken = true;
    const w = world({ mvFail: (from, to) => broken && ((from === STAGED && to === APP) || (from === BAK && to === APP)) }, (n) => {
      n.set(UNJ, { kind: "file", text: JSON.stringify({ version: "1.1.0", tries: 0, last: 0, swaps: 2 }) });
      put(n, recOf({ step: "swap" }));
    });
    expect(await w.cycle()).toMatchObject({ status: "failed" });
    expect(w.nodes.has(APP)).toBe(false);
    expect(w.nodes.has(REC)).toBe(true);
    expect(JSON.parse((w.nodes.get(HOLD) as { text: string }).text).version).toBe("1.1.0");
    expect(w.w.notices.at(-1)).toContain("APP MISSING");
    broken = false;
    await w.cycle();
    expect(w.nodes.get(APP)).toEqual({ kind: "dir", ver: "1.0.0" });
    const told = w.w.notices.at(-1)!;
    expect(told).toContain("was put back from");
    // (OUP-926) the sentence dropped "at the start of this run": the same settling also runs at a stop of a run that started with the app in place, where that claim is false
    expect(told).toContain("the app was found missing; the old bundle was put back from");
    expect(told).not.toContain("APP MISSING");
  });
});
