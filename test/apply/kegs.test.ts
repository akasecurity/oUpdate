// Ported from the previous updater's stale-keg, linkage and relink cases. The label
// resolution and restart paths had no source tests; the "restart" block below is new.
import { describe, expect, test } from "bun:test";
import { killLive, LOG_ONLY, LSOF_STREAM_BYTES, realExec, resetStopping, type Exec } from "../../src/apply/exec.ts";
import { HELD_STATE_WORDS, trackStuck, type HeldState } from "../../src/apply/stuck.ts";
import { renderDigest } from "../../src/host/digest.ts";
import { caskRunning, kegHolders, linkageCheck, lsofMaps, relinkUpgraded, staleKegCheck, type KegEnv, type KegOptions } from "../../src/apply/kegs.ts";
import type { QueuedOwner } from "../../src/apply/owner-waiter.ts";
import { handoff as realHandoff, handoffResult, type DeferredService, type WaiterEnv } from "../../src/apply/waiter.ts";

const CELLAR = "/brew/Cellar";
// A status reader's trouble words: a note that must alarm has to contain one of them.
const TROUBLE_RE = /flag|block|cve|error|fail|abort|no status|stuck|stale|divergent/i;
const lsofLine = (pid: string, path: string) => `python ${pid} u txt REG 1,4 100 200 ${path}`;

interface Fake {
  lsof?: (string | number | { out: string; err: string })[]; // successive answers: text, an rc for a failure, or text with stderr
  /** Kegs reported as on disk the first time they are asked about and missing after (removed between the scan and the clear). */
  vanish?: string[];
  dirs?: string[];
  files?: string[];
  plists?: Record<string, string[]>;
  /** uid: `ps -o uid=` (default "501", the fake run's own). */
  ps?: Record<string, { comm?: string; command?: string; ppid?: string; uid?: string }>;
  rc?: Record<string, number>; // exit code for a command line (default 0)
  out?: Record<string, string>;
  timeout?: readonly string[]; // command lines that time out
  /** With timeout: the pid of the timed-out command's group, as realExec reports it. */
  timeoutPid?: number;
  selfPid?: number;
  /** The pid `launchctl print <domain>/<label>` shows for every plist in plists (default "20"); null: none. */
  plistPid?: string | null;
  /** The answer of the all-process listing `ps -axww -o pid=,uid=,command=` (default: rc 1). */
  psAll?: string;
  /** `readlink <prefix>/opt/<pkg>`: the version the opt link names. Default: the first keg of the package in dirs (the one in use); a package not in dirs: the link cannot be read. */
  opt?: Record<string, string | null>;
}

function fakeEnv(f: Fake) {
  const calls: string[] = [];
  const lsof = [...(f.lsof ?? [])];
  // A plist's job runs the stale pid unless told otherwise: the name path confirms it before a restart.
  const runs = new Map<string, string>();
  const pid = f.plistPid === undefined ? "20" : f.plistPid;
  for (const [dir, names] of Object.entries(f.plists ?? {})) {
    for (const n of names) {
      const target = `${dir === "/Library/LaunchDaemons" ? "system" : "gui/501"}/${n.replace(/\.plist$/, "")}`;
      if (pid !== null) runs.set(`launchctl print ${target}`, `${target} = {\n\tstate = running\n\tpid = ${pid}\n}\n`);
    }
  }
  const timeouts: Record<string, number | undefined> = {};
  const seen: Record<string, Parameters<Exec>[1]> = {};
  const exec: Exec = async (argv, eo) => {
    const line = argv.join(" ");
    calls.push(line);
    timeouts[line] = eo?.timeoutMs;
    seen[line] = eo;
    if (argv[0]!.endsWith("lsof")) {
      const a = lsof.length > 1 ? lsof.shift()! : lsof[0];
      if (a === undefined) return { rc: 127, out: "", err: "" };
      if (typeof a === "number") return { rc: a, out: "", err: "" };
      return typeof a === "string" ? { rc: 0, out: a, err: "" } : { rc: 0, out: a.out, err: a.err };
    }
    if (line === "ps -axww -o pid=,uid=,command=") return f.psAll === undefined ? { rc: 1, out: "", err: "" } : { rc: 0, out: f.psAll, err: "" };
    if (argv[0] === "ps") {
      const p = f.ps?.[argv[4]!] ?? {};
      const v = argv[2] === "comm=" ? p.comm : argv[2] === "command=" ? p.command : argv[2] === "uid=" ? (p.uid ?? "501") : p.ppid;
      return { rc: v === undefined ? 1 : 0, out: v === undefined ? "" : `${v}\n`, err: "" };
    }
    if (line === "brew --cellar") return { rc: 0, out: `${CELLAR}\n`, err: "" };
    if (line === "brew --prefix") return { rc: 0, out: "/brew\n", err: "" };
    if (f.timeout?.includes(line)) return { rc: 124, out: "", err: "", timedOut: true, ...(f.timeoutPid !== undefined ? { pid: f.timeoutPid } : {}) };
    if (argv[0] === "/usr/bin/readlink" && argv[1]!.startsWith("/brew/opt/")) {
      const pkg = argv[1]!.slice("/brew/opt/".length);
      const v = f.opt && pkg in f.opt ? f.opt[pkg] : (f.dirs ?? []).find((d) => d.startsWith(`${CELLAR}/${pkg}/`))?.slice(`${CELLAR}/${pkg}/`.length);
      return v ? { rc: 0, out: `../Cellar/${pkg}/${v}\n`, err: "" } : { rc: 1, out: "", err: "" };
    }
    return { rc: f.rc?.[line] ?? 0, out: f.out?.[line] ?? runs.get(line) ?? "", err: "" };
  };
  const dirs = new Set([CELLAR, ...(f.dirs ?? [])]);
  const files = new Set(f.files ?? []);
  const spawned: string[] = [];
  const env: KegEnv = {
    exec,
    isDir: async (p) => {
      const was = dirs.has(p);
      if (f.vanish?.includes(p) && was) dirs.delete(p);
      return was;
    },
    exists: async (p) => files.has(p) || dirs.has(p),
    listDir: async (p) => f.plists?.[p] ?? [],
    home: "/home.test",
    uid: 501,
    selfPid: f.selfPid ?? 999999,
    spawnDetached: async (argv, err) => (spawned.push(`${argv.join(" ")} 2>${err}`), 4242),
    sleep: async () => {},
  };
  return { env, calls, files, spawned, timeouts, seen };
}

function opts(over: Partial<KegOptions> = {}) {
  const notices: string[] = [];
  const handoffs: string[] = [];
  const o: KegOptions = {
    brew: "brew", lsof: "/usr/sbin/lsof", dryRun: false, host: "fixture",
    notify: (t) => void notices.push(t),
    deferred: ["model-svc"],
    handoff: async (keg) => (handoffs.push(keg), "restart handed to waiter (pid 4242)"),
    trackStuck: () => [],
    ...over,
  };
  return { o, notices, handoffs };
}

describe("kegHolders", () => {
  test("pid, package and keg dir for files under the Cellar, deduplicated; other paths ignored", () => {
    const out = [
      "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME",
      lsofLine("10", `${CELLAR}/fakepkg/1.0_old/bin/python`),
      lsofLine("10", `${CELLAR}/fakepkg/1.0_old/lib/x.dylib`),
      lsofLine("11", `${CELLAR}/other/2.0/lib/y.dylib`),
      lsofLine("12", "/usr/lib/libSystem.B.dylib"),
      lsofLine("13", `${CELLAR}/toplevel`),
    ].join("\n");
    expect(kegHolders(out, CELLAR)).toEqual([
      { pid: "10", pkg: "fakepkg", keg: `${CELLAR}/fakepkg/1.0_old` },
      { pid: "11", pkg: "other", keg: `${CELLAR}/other/2.0` },
    ]);
  });
  test("pids in numeric order (label review 1)", () => {
    // Mutant caught: pids sorted as strings (12345 before 9876).
    const out = [lsofLine("12345", `${CELLAR}/bun/1.0_old/bin/bun`), lsofLine("9876", `${CELLAR}/bun/1.0_old/bin/bun`)].join("\n");
    expect(kegHolders(out, CELLAR).map((h) => h.pid)).toEqual(["9876", "12345"]);
  });
});

describe.if(process.platform === "darwin")("real lsof", () => {
  test("works by its absolute path (the LaunchDaemon PATH has no /usr/sbin)", async () => {
    const env = { ...fakeEnv({}).env, exec: realExec };
    const out = await lsofMaps(env, "/usr/sbin/lsof", []);
    expect(out?.split("\n").length ?? 0).toBeGreaterThan(10);
  });
});

describe("lsofMaps bound", () => {
  test("the all-process lsof scan asks for the 128 MiB bound, not the default", async () => {
    const seen: (number | undefined)[] = [];
    const exec = (async (_argv: string[], o?: { maxBytes?: number }) => {
      seen.push(o?.maxBytes);
      return { rc: 0, out: `COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\n${lsofLine("10", `${CELLAR}/p/1/bin/x`)}\n`, err: "" };
    }) as never;
    await lsofMaps({ ...fakeEnv({}).env, exec } as KegEnv, "/usr/sbin/lsof", []);
    expect(seen).toEqual([LSOF_STREAM_BYTES]);
  });
});

describe("staleKegCheck: detection", () => {
  test("another user's process on a kept old keg that is still on disk is a holder: the kept record is not dropped on a scan that cannot see it through lsof", async () => {
    // Fails on: the isKept test in otherUsersStale (kegs.ts): the keg is on disk, so the ps fallback skipped the process of a root daemon and the kept record was dropped.
    const psAll = `  30   502 ${CELLAR}/svc/1.0/bin/svc serve`;
    const { env } = fakeEnv({ lsof: [lsofLine("5", "/usr/lib/libSystem.B.dylib")], dirs: [`${CELLAR}/svc/1.0`, `${CELLAR}/svc/2.0`], psAll });
    const v = await staleKegCheck(env, { ...opts().o, keptRacks: new Map([[`${CELLAR}/svc`, `${CELLAR}/svc/2.0`]]) });
    expect(v.holders?.has("svc")).toBe(true);
    expect(v.log).toContain("  STALE KEG: svc — pid 30 (uid 502) still running from 1.0, the old keg kept because its restart was not made cleanly; another user's process: not restarted here, restart it as that user");
    const plain = await staleKegCheck(fakeEnv({ lsof: [lsofLine("5", "/usr/lib/libSystem.B.dylib")], dirs: [`${CELLAR}/svc/1.0`, `${CELLAR}/svc/2.0`], psAll }).env, opts().o);
    expect(plain.holders?.has("svc")).toBe(false);
  });
  test("a root daemon started from the opt path of a kept package is a holder though its command names no keg", async () => {
    // Fails on: the opt-path match in otherUsersStale (kegs.ts): launchd starts <prefix>/opt/<pkg>/bin/..., which after the upgrade is the new keg; the command never named the kept one and the record was dropped under the daemon.
    const psAll = "  30     0 /brew/opt/svc/bin/svc serve\n  31     0 /brew/opt/other/bin/other run";
    const dirs = [`${CELLAR}/svc/1.0`, `${CELLAR}/svc/2.0`, `${CELLAR}/other/1.0`];
    const kept = { ...opts().o, keptRacks: new Map([[`${CELLAR}/svc`, `${CELLAR}/svc/2.0`]]) };
    const v = await staleKegCheck(fakeEnv({ lsof: [lsofLine("5", "/usr/lib/libSystem.B.dylib")], dirs, psAll }).env, kept);
    expect([...(v.holders ?? [])]).toEqual(["svc"]);
    expect(v.note).toBe("");
    expect(v.log.join("\n")).toContain("kept keg: svc — pid 30 (uid 0) runs from /brew/opt/svc");
    // no kept rack: the same ps line holds nothing
    expect([...((await staleKegCheck(fakeEnv({ lsof: [lsofLine("5", "/usr/lib/libSystem.B.dylib")], dirs, psAll }).env, opts().o)).holders ?? [])]).toEqual([]);
  });
  test("a scan that could not read other users' processes says so (blind), and one that read them does not", async () => {
    // Fails on: the blind flag from otherUsersStale (kegs.ts): a failed ps read as no other user's process.
    const lsof = [lsofLine("5", "/usr/lib/libSystem.B.dylib")];
    expect((await staleKegCheck(fakeEnv({ lsof, dirs: [] }).env, opts().o)).blind).toBe(true);
    expect((await staleKegCheck(fakeEnv({ lsof, dirs: [], psAll: "" }).env, opts().o)).blind).toBeUndefined();
  });
  test("another user's old daemon of a package this host leaves alone (a root-copy host's tailscale) gets the unload advice, in the log and in the note (OUP-711)", async () => {
    // Fails on: otherUsersStale / the note ignoring leftAlonePkgs (kegs.ts): the digest then told the operator to restart the old daemon, which brings it up beside the root copy.
    const psAll = `  30   0 ${CELLAR}/tailscale/1.0_old/bin/tailscaled --state=/x`;
    const { env, calls } = fakeEnv({ lsof: [lsofLine("5", "/usr/lib/libSystem.B.dylib")], dirs: [], psAll });
    const v = await staleKegCheck(env, opts({ leftAlonePkgs: new Set(["tailscale"]) }).o);
    expect(v.note).toBe("STALE KEG: tailscale(another user's pid 30, this host runs its daemon from a root copy and leaves tailscale alone, unload the old job by hand) still running from a deleted keg");
    expect(v.log.join("\n")).toContain("this host leaves tailscale alone (root copy): unload that old job by hand");
    expect(v.log.join("\n")).not.toContain("restart it as that user");
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
  });
  test("another user's process on a deleted keg (lsof cannot list it) is named in the note, never restarted", async () => {
    // Fails on: staleKegCheck reading only lsof's maps, which list no process of another user: the note stayed empty.
    const psAll = [
      `  30   502 ${CELLAR}/svc/1.0_old/libexec/bin/python3 -m server --binary ${CELLAR}/svc/1.0_old/bin/svc`,
      `  31   502 ${CELLAR}/svc/1.0_old/bin/svc serve-native /data/model`,
      `  32   502 ${CELLAR}/kept/2.0/bin/kept`,
      `  33   501 ${CELLAR}/mine/1.0_old/bin/mine`,
      `  34   502 /usr/bin/true`,
    ].join("\n");
    const { env, calls } = fakeEnv({ lsof: [lsofLine("5", "/usr/lib/libSystem.B.dylib")], dirs: [`${CELLAR}/kept/2.0`], psAll });
    const v = await staleKegCheck(env, opts().o);
    expect(v.note).toBe("STALE KEG: svc(another user's pid 30 31) still running from a deleted keg");
    expect(v.log).toContain("  STALE KEG: svc — pid 30 (uid 502) still running from 1.0_old, which no longer exists; another user's process: not restarted here, restart it as that user");
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
  });
  test("another user's stale process comes before the lsof note, so a stuck tail stays last", async () => {
    const { env } = fakeEnv({
      lsof: [lsofLine("10", `${CELLAR}/fakepkg/1.0_old/bin/python`)],
      ps: { "10": { comm: "python", command: "python x" } },
      psAll: `  30   502 ${CELLAR}/svc/1.0_old/bin/svc`,
    });
    const v = await staleKegCheck(env, opts().o);
    expect(v.note).toMatch(/^STALE KEG: svc\(another user's pid 30\) still running from a deleted keg; STALE KEG: fakepkg/);
  });
  test("run as root, lsof already sees every user: no all-process listing", async () => {
    const { env, calls } = fakeEnv({ lsof: [lsofLine("5", "/usr/lib/libSystem.B.dylib")], psAll: `  30   502 ${CELLAR}/svc/1.0_old/bin/svc` });
    const v = await staleKegCheck({ ...env, uid: 0 }, opts().o);
    expect(v.note).toBe("");
    expect(calls).not.toContain("ps -axww -o pid=,uid=,command=");
  });
  test("a stale keg is found and logged", async () => {
    const { env } = fakeEnv({ lsof: [lsofLine("10", `${CELLAR}/fakepkg/1.0_old/bin/python`)], ps: { "10": { comm: "python", command: "python x", ppid: "99" } } });
    const v = await staleKegCheck(env, opts().o);
    expect(v.log.join("\n")).toContain("STALE KEG: fakepkg — pid 10 (python x) still running from 1.0_old, which no longer exists");
    expect(v.note).toBe(""); // a user process resolves itself
  });
  test("a holder whose parent ps could not read is unresolved, never left alone as an interactive process", async () => {
    // ps answers rc 1 for the ppid field: the old read took the empty text as "a parent that is not launchd" and kept the holder out of the count.
    const { env } = fakeEnv({ lsof: [lsofLine("10", `${CELLAR}/fakepkg/1.0_old/bin/python`)], ps: { "10": { comm: "python", command: "python x" } } });
    const { o, notices } = opts();
    const v = await staleKegCheck(env, o);
    expect(v.log).toContain("    parent of pid 10 could not be read — not resolved");
    expect(v.note).toMatch(/^STALE KEG: fakepkg/);
    expect(notices.join("\n")).toContain("Needs an operator: fakepkg(parent unreadable)");
  });
  test("a non-retired holder that ended before ps read its parent is not unresolved (the scan raced its exit)", async () => {
    // No ps entry at all: every ps field answers rc 1, as for a pid that is gone.
    const { env } = fakeEnv({ lsof: [lsofLine("10", `${CELLAR}/fakepkg/1.0_old/bin/python`)] });
    const { o, notices } = opts();
    const v = await staleKegCheck(env, o);
    expect(v.log).toContain("    pid 10 ended before its parent was read");
    expect(notices.join("\n")).not.toContain("parent unreadable");
    expect(v.note).toBe("");
    expect(v.unresolved.size).toBe(0);
  });
  for (const [what, ans] of [["times out", { rc: 124, out: "", err: "", timedOut: true }], ["cannot be spawned", { rc: 127, out: "", err: "" }], ["exits 1 with text on stderr", { rc: 1, out: "", err: "ps: Operation not permitted\n" }], ["exits 1 with text on stdout", { rc: 1, out: "python\n", err: "" }]] as const) {
    test(`a non-retired holder whose second ps read ${what} is unresolved, never taken as ended`, async () => {
      const f = fakeEnv({ lsof: [lsofLine("10", `${CELLAR}/fakepkg/1.0_old/bin/python`)] });
      const exec = f.env.exec;
      f.env.exec = async (argv) => (argv[0] === "ps" && argv[2] === "comm=" && argv[4] === "10" && f.calls.filter((c) => c === "ps -o comm= -p 10").length >= 1 ? { ...ans } : exec(argv));
      const { o, notices } = opts();
      const v = await staleKegCheck(f.env, o);
      expect(v.log).not.toContain("    pid 10 ended before its parent was read");
      expect(notices.join("\n")).toContain("fakepkg(parent unreadable)");
    });
  }
  test("a holder on a release check's retired keg whose parent is unread stays unresolved, even when ps knows nothing of the pid", async () => {
    const OLD = `${CELLAR}/fakepkg/1.0_old`;
    const { env } = fakeEnv({ lsof: [`COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\n${lsofLine("10", `${OLD}/bin/python`)}\n`], dirs: [OLD] });
    const { o, notices } = opts({ releaseRacks: new Map([[`${CELLAR}/fakepkg`, `${CELLAR}/fakepkg/1.1`]]) });
    await staleKegCheck(env, o);
    expect(notices.join("\n")).toContain("Needs an operator: fakepkg(parent unreadable)");
  });
  test("ps exiting non-zero is no answer even when it printed a number: the parent is unresolved, not launchd", async () => {
    const f = fakeEnv({ lsof: [lsofLine("10", `${CELLAR}/fakepkg/1.0_old/bin/python`)], ps: { "10": { comm: "python", command: "python x", ppid: "99" } } });
    const exec = f.env.exec;
    f.env.exec = async (argv) => (argv[0] === "ps" && argv[2] === "ppid=" ? { rc: 1, out: "1\n", err: "" } : exec(argv));
    const { o, notices } = opts();
    const v = await staleKegCheck(f.env, o);
    expect(v.log).toContain("    parent of pid 10 could not be read — not resolved");
    expect(notices.join("\n")).toContain("fakepkg(parent unreadable)");
  });
  test("a keg still on disk is not stale", async () => {
    const { env } = fakeEnv({ lsof: [lsofLine("10", `${CELLAR}/fakepkg/1.1/bin/python`)], dirs: [`${CELLAR}/fakepkg/1.1`] });
    const v = await staleKegCheck(env, opts().o);
    expect(v.note).toBe("");
    expect(v.log.join("\n")).not.toContain("STALE KEG");
  });
  describe("the stuck lane is cleared only by a complete clean scan", () => {
    const KEG = `${CELLAR}/fakepkg/1.1`;
    const OLD = `${CELLAR}/fakepkg/1.0_old`;
    const HEADER = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME";
    const scanOf = (...rows: string[]) => `${HEADER}\n${rows.join("\n")}\n`;
    const other = scanOf(lsofLine("10", "/usr/bin/other"));
    const onKeg = scanOf(lsofLine("10", `${KEG}/bin/python`));
    const onOld = scanOf(lsofLine("10", `${OLD}/bin/python`));
    /** The real lane state after the check, seeded with one earlier row: the row is kept or gone. */
    const lane = async (f: Fake, over: Partial<KegOptions> = {}) => {
      let state = "stale-keg\tredis\t3\t2026-10-20\n";
      const { env } = fakeEnv({ dirs: [KEG], ...f });
      await staleKegCheck(env, opts({ trackStuck: (s) => { const t = trackStuck(state, "stale-keg", s, { today: "2026-11-13", after: 3 }); state = t.state; return t.stuck; }, ...over }).o);
      return state;
    };
    const KEPT = "stale-keg\tredis\t3\t2026-10-20\n";
    test("exit 1, no process maps a keg: the row clears", async () => expect(await lane({ lsof: [other] })).toBe(""));
    test("exit 2, processes map only kegs that are still on disk: the row clears", async () => expect(await lane({ lsof: [onKeg] })).toBe(""));
    test("a dry run keeps the row at both exits", async () => {
      expect(await lane({ lsof: [other] }, { dryRun: true })).toBe(KEPT);
      expect(await lane({ lsof: [onKeg] }, { dryRun: true })).toBe(KEPT);
    });
    test("lsof wrote to stderr: keep, at both exits", async () => {
      expect(await lane({ lsof: [{ out: other, err: "lsof: WARNING: can't stat() fuse file system" }] })).toBe(KEPT);
      expect(await lane({ lsof: [{ out: onKeg, err: "lsof: permission denied" }] })).toBe(KEPT);
    });
    test("an answer that is not a whole scan keeps the row: header only, no header, a row cut short, a last line cut off", async () => {
      for (const out of [`${HEADER}\n`, `${lsofLine("10", "/usr/bin/other")}\n`, `${HEADER}\npython 10 u txt REG\n`, `${HEADER}\n${lsofLine("10", "/brew/Cell")}`]) {
        expect(await lane({ lsof: [out] })).toBe(KEPT);
      }
    });
    test("lsof failed or printed nothing: keep", async () => {
      for (const answer of [127, 1, ""]) expect(await lane({ lsof: [answer] })).toBe(KEPT);
    });
    test("a holder on a removed keg that was left alone (an interactive process): keep", async () => {
      expect(await lane({ lsof: [onOld], ps: { "10": { comm: "python", command: "python x", ppid: "500" }, "500": { comm: "zsh", ppid: "1" } } })).toBe(KEPT);
    });
    test("a holder on a removed keg that is this run: keep", async () => {
      expect(await lane({ lsof: [onOld], selfPid: 10, ps: { "10": { comm: "bun", command: "bun run", ppid: "1" } } })).toBe(KEPT);
    });
    test("a keg removed between the scan and the clear: keep", async () => {
      expect(await lane({ lsof: [onKeg], vanish: [KEG] })).toBe(KEPT);
    });
    test("a real stale holder is tracked as before: the row is counted again with the package", async () => {
      const state = await lane({ lsof: [onOld, onOld], ps: { "10": { comm: "python", command: "python x", ppid: "1" } } });
      expect(state).toBe("stale-keg\tfakepkg\t1\t2026-11-13\n");
    });
  });
  for (const [label, answer] of [["missing", 127], ["empty output", ""], ["a non-zero exit", 1]] as const) {
    test(`lsof ${label} is a reported failure, never "nothing stale"`, async () => {
      const { env } = fakeEnv({ lsof: [answer] });
      const v = await staleKegCheck(env, opts().o);
      expect(v.note).toBe("STALE-KEG CHECK FAILED: lsof unusable (/usr/sbin/lsof)");
      expect(v.note).toMatch(TROUBLE_RE);
    });
  }
});

/** A package with a stale process (pid 20, its old keg) and a fresh one, and the plists in the given folders. */
function stalePkg(pkg: string, plists: Record<string, string[]>): Fake {
  return {
    lsof: [lsofLine("20", `${CELLAR}/${pkg}/1.0_old/bin/${pkg}`), lsofLine("21", `${CELLAR}/${pkg}/1.1/bin/${pkg}`)], dirs: [`${CELLAR}/${pkg}/1.1`], plists, ps: { "20": { comm: pkg, command: pkg, ppid: "1" } },
  };
}

describe("staleKegCheck: restart", () => {
  const stale = (pkg: string, pid = "20") => lsofLine(pid, `${CELLAR}/${pkg}/1.0_old/bin/${pkg}`);
  const fresh = (pkg: string, pid = "21") => lsofLine(pid, `${CELLAR}/${pkg}/1.1/bin/${pkg}`);
  const base = (pkg: string, plists: Record<string, string[]>, extra: Partial<Fake> = {}): Fake => ({
    lsof: [stale(pkg), fresh(pkg)], dirs: [`${CELLAR}/${pkg}/1.1`], plists, ps: { "20": { comm: pkg, command: pkg, ppid: "1" } }, ...extra,
  });
  test("a package upgraded with no release check (leavePkgs) is reported, never restarted, though its label matches", async () => {
    // Not restarted, so the re-scan still finds it.
    const { env, calls } = fakeEnv(base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }, { lsof: [stale("redis"), stale("redis")] }));
    const v = await staleKegCheck(env, opts({ leavePkgs: new Set(["redis"]) }).o);
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(v.log).toContain("    redis: upgraded with no release check (its owner is not loaded) — pid 20 is reported, never restarted here");
    expect(v.note).toContain("redis");
    expect(v.note).toMatch(TROUBLE_RE);
  });
  test("a daemon with one matching label is kickstarted, and the re-scan confirms it", async () => {
    const { env, calls } = fakeEnv(base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }));
    const v = await staleKegCheck(env, opts().o);
    expect(calls).toContain("sudo -n launchctl kickstart -k system/sh.brew.redis");
    expect(v.note).toBe("restarted onto new keg: redis");
  });
  test("the restart helper is used for the packages it allows", async () => {
    const { env, calls } = fakeEnv({ ...base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }), files: ["/usr/local/sbin/restart-helper"] });
    const v = await staleKegCheck(env, opts({ restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["redis"] } }).o);
    expect(calls).toContain("sudo -n /usr/local/sbin/restart-helper redis");
    expect(calls.some((c) => c.includes("launchctl kickstart"))).toBe(false);
    expect(v.log).toContain("    restarted system/sh.brew.redis (via restart-helper)");
  });
  test("a helper that fails is not followed by the fallback kickstart on a host that turned busy meanwhile: the busy gate is asked again right before it", async () => {
    // Fails at src/apply/kegs.ts (restartOnce's fallback kickstart after a failed helper): it used the answer read before the helper ran.
    const { env, calls } = fakeEnv({ ...base("tailscale", { "/Library/LaunchDaemons": ["sh.brew.tailscale.plist"] }), files: ["/usr/local/sbin/restart-helper"], rc: { "sudo -n /usr/local/sbin/restart-helper tailscale": 1 } });
    const inner = env.exec;
    let asked = 0;
    env.exec = async (argv, eo) => (argv[0] === "/x/busy" ? (calls.push("/x/busy"), { rc: asked++ === 0 ? 0 : 1, out: "", err: "" }) : inner(argv, eo));
    const v = await staleKegCheck(env, opts({ restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["tailscale"] }, busyGate: ["/x/busy"] }).o);
    expect(calls).toContain("sudo -n /usr/local/sbin/restart-helper tailscale");
    expect(calls.filter((c) => c === "/x/busy").length).toBe(2);
    expect(calls.some((c) => c.includes("launchctl kickstart"))).toBe(false);
    expect(v.log.some((l) => l.includes("host busy") && l.includes("after the failed helper"))).toBe(true);
  });
  test("an incomplete lsof scan counts as a pid running Tailscale: a custom-label daemon is held on a busy host; the same daemon on a complete scan is not asked", async () => {
    // Fails at src/apply/kegs.ts runsTailscale (`!scan.clean` dropped): a daemon whose tailscale map the cut scan missed was kickstarted on a busy host.
    const head = "COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\n";
    const run = async (first: string | { out: string; err: string }) => {
      const f = fakeEnv(base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }, { lsof: [first, `${head}${fresh("redis")}\n`] }));
      const inner = f.env.exec;
      f.env.exec = async (argv, eo) => (argv[0] === "/x/busy" ? (f.calls.push("/x/busy"), { rc: 1, out: "1 job\n", err: "" }) : inner(argv, eo));
      await staleKegCheck(f.env, opts({ busyGate: ["/x/busy"] }).o);
      return f.calls;
    };
    const dirty = await run({ out: `${head}${stale("redis")}\n`, err: "lsof: WARNING: can't stat() nfs file system\n" });
    expect(dirty).toContain("/x/busy");
    expect(dirty.some((c) => c.includes("launchctl kickstart"))).toBe(false);
    const clean = await run(`${head}${stale("redis")}\n`);
    expect(clean).not.toContain("/x/busy");
    expect(clean).toContain("sudo -n launchctl kickstart -k system/sh.brew.redis");
  });
  test("the restart helper call is bounded by restartHelper.timeoutSec; unset, it carries no bound of its own (the run limit applies)", async () => {
    const mk = () => fakeEnv({ ...base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }), files: ["/usr/local/sbin/restart-helper"] });
    const a = mk();
    await staleKegCheck(a.env, opts({ restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["redis"] } }).o);
    expect(a.timeouts["sudo -n /usr/local/sbin/restart-helper redis"]).toBeUndefined();
    const b = mk();
    await staleKegCheck(b.env, opts({ restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["redis"], timeoutSec: 30 } }).o);
    expect(b.timeouts["sudo -n /usr/local/sbin/restart-helper redis"]).toBe(30_000);
  });
  test("a helper that timed out and is still running is not followed by a second restart; reported unresolved", async () => {
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      // Not restarted, so the re-scan still finds it (the title's "unresolved" is asserted below).
      const { env, calls } = fakeEnv({ ...base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }, { lsof: [stale("redis"), stale("redis")] }), files: ["/usr/local/sbin/restart-helper"], timeout: ["sudo -n /usr/local/sbin/restart-helper redis"], timeoutPid: child.pid });
      const running = new Map<string, number>();
      const { o, notices } = opts({ restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["redis"] }, helperRunning: running });
      const v = await staleKegCheck(env, o);
      // Mutant caught: the pid kept in a local flag only (a release check and the waiter gate never see this helper).
      expect(running.get("redis")).toBe(child.pid);
      expect(calls.some((c) => c.includes("launchctl kickstart"))).toBe(false);
      expect(v.log.join("\n")).toContain(`restart-helper still running after its time bound (pid ${child.pid})`);
      expect(v.unresolved.size).toBeGreaterThan(0);
      expect(notices.join("\n")).toContain(`Needs an operator: redis(restart helper pid ${child.pid} still running)`);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
  test("a helper with no timeoutSec that timed out names the run's command limit; one that returns rc 0 yet timed out is not a restart; a passing helper logs no TIMEOUT", async () => {
    // Mutants caught: the "the run's command limit" text; `&& !hr.timedOut` removed; `if (hr.timedOut)` -> `if (true)`.
    const HP = "sudo -n /usr/local/sbin/restart-helper redis";
    const mk = () => fakeEnv({ ...base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }), files: ["/usr/local/sbin/restart-helper"] });
    const h = { restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["redis"] } };
    const timed = fakeEnv({ ...base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }), files: ["/usr/local/sbin/restart-helper"], timeout: [HP] });
    const v1 = await staleKegCheck(timed.env, opts(h).o);
    expect(v1.log).toContain(`  TIMEOUT after the run's command limit: ${HP} — restart helper killed (a root process may not be signalled)`);
    const a = mk();
    const real = a.env.exec;
    const v2 = await staleKegCheck({ ...a.env, exec: async (argv, o) => (argv.join(" ") === HP ? { rc: 0, out: "", err: "", timedOut: true } : real(argv, o)) }, opts(h).o);
    expect(v2.log.some((l) => l.includes("restarted system/sh.brew.redis (via restart-helper)"))).toBe(false);
    const ok = mk();
    const v3 = await staleKegCheck(ok.env, opts(h).o);
    expect(v3.log.some((l) => l.includes("TIMEOUT after"))).toBe(false);
  });
  test("a helper that timed out and is gone by the grace: its timeout is named in the log, then the kickstart fallback as before", async () => {
    const { env, calls } = fakeEnv({ ...base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }), files: ["/usr/local/sbin/restart-helper"], timeout: ["sudo -n /usr/local/sbin/restart-helper redis"] });
    const v = await staleKegCheck(env, opts({ restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["redis"], timeoutSec: 30 } }).o);
    expect(v.log).toContain("  TIMEOUT after 30000 ms: sudo -n /usr/local/sbin/restart-helper redis — restart helper killed (a root process may not be signalled)");
    expect(calls).toContain("sudo -n launchctl kickstart -k system/sh.brew.redis");
  });
  test("the helper call is log-only (its output is never read): a bounded tail, never a failure for a chatty helper", async () => {
    // Mutant caught: ...LOG_ONLY removed from the helper call.
    const { env, seen } = fakeEnv({ ...base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }), files: ["/usr/local/sbin/restart-helper"] });
    await staleKegCheck(env, opts({ restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["redis"] } }).o);
    expect(seen["sudo -n /usr/local/sbin/restart-helper redis"]).toMatchObject(LOG_ONLY);
  });
  test("a helper still running (a real process): no operator line telling them to kickstart while it runs", async () => {
    // Mutant caught: "cannot restart unattended — run: sudo launchctl kickstart" logged while the helper still runs.
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const { env } = fakeEnv({ ...base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }), files: ["/usr/local/sbin/restart-helper"], timeout: ["sudo -n /usr/local/sbin/restart-helper redis"], timeoutPid: child.pid });
      const v = await staleKegCheck(env, opts({ restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["redis"] } }).o);
      expect(v.log.some((l) => l.includes("cannot restart unattended"))).toBe(false);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
  test("a package whose step-2 helper is still running: no helper, no kickstart, no owner restart; named, unresolved, noticed", async () => {
    // Mutants caught: helperRunning not read by the stale-keg step; its record `() => {}` (no unresolved mark, no notice).
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      // Not restarted, so the re-scan still finds it.
      const { env, calls } = fakeEnv({ ...base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }, { lsof: [stale("redis"), stale("redis")] }), files: ["/usr/local/sbin/restart-helper"] });
      const { o, notices } = opts({ restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["redis"] }, helperRunning: new Map([["redis", child.pid]]) });
      const v = await staleKegCheck(env, o);
      expect(calls.some((c) => c.includes("restart-helper") || c.includes("kickstart"))).toBe(false);
      expect(v.log.some((l) => l.includes(`redis: its restart helper (pid ${child.pid}) is still running from the restart step`))).toBe(true);
      expect(v.note).toContain("redis");
      expect(notices.join("\n")).toContain(`Needs an operator: redis(restart helper pid ${child.pid} still running)`);
      expect(v.unresolved.size).toBeGreaterThan(0);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
  test("a step-2 helper that has exited since: not blocking, the stale-keg step restarts as usual and says nothing false", async () => {
    // Mutant caught: the recorded pid not rechecked (a false "still running" and a restart missed until the next run).
    const gone = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    gone.kill("SIGKILL");
    await gone.exited;
    const { env, calls } = fakeEnv({ ...base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }), files: ["/usr/local/sbin/restart-helper"] });
    const v = await staleKegCheck(env, opts({ restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["redis"] }, helperRunning: new Map([["redis", gone.pid]]) }).o);
    expect(calls).toContain("sudo -n /usr/local/sbin/restart-helper redis");
    expect(v.log.some((l) => l.includes("still running from the restart step"))).toBe(false);
  });
  test("the helper call goes through restartExec (which returns a timeout), never the phase-stopping exec", async () => {
    const { env, calls } = fakeEnv({ ...base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }), files: ["/usr/local/sbin/restart-helper"] });
    const via: string[] = [];
    const plain = env.exec;
    const stopping: Exec = async (argv, o) => {
      if (argv.includes("/usr/local/sbin/restart-helper")) throw new Error("the helper went through the phase-stopping exec");
      return plain(argv, o);
    };
    await staleKegCheck({ ...env, exec: stopping, restartExec: async (argv, o) => (via.push(argv.join(" ")), plain(argv, o)) }, opts({ restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["redis"] } }).o);
    expect(via).toEqual(["sudo -n /usr/local/sbin/restart-helper redis"]);
    expect(calls).toContain("sudo -n /usr/local/sbin/restart-helper redis");
  });
  test("the restart helper is never asked for a package it does not allow", async () => {
    const { env, calls } = fakeEnv({ ...base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }), files: ["/usr/local/sbin/restart-helper"] });
    await staleKegCheck(env, opts({ restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["other"] } }).o);
    expect(calls.some((c) => c.includes("restart-helper"))).toBe(false);
    expect(calls).toContain("sudo -n launchctl kickstart -k system/sh.brew.redis");
  });
  test("a restart helper that fails falls back to the kickstart", async () => {
    const { env, calls } = fakeEnv({ ...base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }), files: ["/usr/local/sbin/restart-helper"], rc: { "sudo -n /usr/local/sbin/restart-helper redis": 1 } });
    const v = await staleKegCheck(env, opts({ restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["redis"] } }).o);
    expect(calls).toContain("sudo -n /usr/local/sbin/restart-helper redis");
    expect(calls).toContain("sudo -n launchctl kickstart -k system/sh.brew.redis");
    expect(v.note).toBe("restarted onto new keg: redis");
  });
  test("a label is the package as its whole last dotted part, never a name that contains it", async () => {
    const f = base("list", { "/Library/LaunchDaemons": ["com.x.other.plist", "com.x.list-server.plist", "com.x.playlist.plist", "com.x.list.plist"] });
    f.ps = { "20": { comm: "", command: "list", ppid: "1" } };
    const { env, calls } = fakeEnv(f);
    await staleKegCheck(env, opts().o);
    expect(calls.filter((c) => c.includes("kickstart"))).toEqual(["sudo -n launchctl kickstart -k system/com.x.list"]);
  });
  // Audit 0.2.2: a plist name that only contains the package, a label launchd does not run this pid
  // under, or a pid whose executable is outside the keg is reported, never restarted.
  const shown = (target: string, pid = "20") => ({ [`launchctl print ${target}`]: `${target} = {\n\tstate = running\n\tpid = ${pid}\n}\n` });
  test("a plist that only contains the package name is not its label: reported, not restarted", async () => {
    const f = base("go", { "/Library/LaunchDaemons": ["com.example.gofer.plist"] }, { lsof: [stale("go")], out: shown("system/com.example.gofer") });
    const { env, calls } = fakeEnv(f);
    const { o, notices } = opts();
    const v = await staleKegCheck(env, o);
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(notices[0]).toContain("go(no label found)");
    expect(v.note).toMatch(TROUBLE_RE);
  });
  test("an exact label that launchd does not run this pid under is reported, not restarted", async () => {
    const f = base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }, { lsof: [stale("redis")], out: shown("system/sh.brew.redis", "77") });
    const { env, calls } = fakeEnv(f);
    const v = await staleKegCheck(env, opts().o);
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(v.log).toContain("    sh.brew.redis matched by plist name, but launchd does not run pid 20 under it — reported as an orphan");
    expect(v.note).toMatch(TROUBLE_RE);
  });
  test("an exact label running this pid, but the pid's executable is outside the keg: reported, not restarted", async () => {
    // pid 20 runs another program and only maps a library from the deleted redis keg.
    const lsof = [lsofLine("20", "/opt/other/bin/daemon"), lsofLine("20", `${CELLAR}/redis/1.0_old/lib/libx.dylib`)].join("\n");
    const f = base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }, { lsof: [lsof], out: shown("system/sh.brew.redis") });
    const { env, calls } = fakeEnv(f);
    const v = await staleKegCheck(env, opts().o);
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(v.log).toContain("    sh.brew.redis matched by plist name, but pid 20 runs /opt/other/bin/daemon, not a file of 1.0_old — reported as an orphan");
  });
  test("a kickstart that fails leaves an operator one-liner, an alarm and a notice", async () => {
    const { env } = fakeEnv({ ...base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }), lsof: [stale("redis")], rc: { "sudo -n launchctl kickstart -k system/sh.brew.redis": 1 } });
    const { o, notices } = opts();
    const v = await staleKegCheck(env, o);
    expect(v.log).toContain("    cannot restart unattended — run: sudo launchctl kickstart -k system/sh.brew.redis");
    // Fails on kegs.ts' second line after "cannot restart unattended" (dropped: only the manual sudo line is named).
    expect(v.log).toContain('    to restart it unattended: an apply.staleOwners entry {"match": "sh.brew.redis", "restart": ["/usr/bin/sudo", "-n", "<root restart helper>", ...]} (a helper sudo lets this user run without a password)');
    expect(v.note).toBe("STALE KEG: redis still running from a deleted keg");
    expect(v.note).toMatch(TROUBLE_RE);
    expect(notices[0]).toContain("Needs an operator: redis(system/sh.brew.redis)");
  });
  test("a user agent is kickstarted in the gui domain", async () => {
    const { env, calls } = fakeEnv(base("tool", { "/home.test/Library/LaunchAgents": ["homebrew.mxcl.tool.plist"] }));
    await staleKegCheck(env, opts().o);
    expect(calls).toContain("launchctl kickstart -k gui/501/homebrew.mxcl.tool");
  });
  test("labels are narrowed by the process name, so a sibling service is not bounced", async () => {
    const f = base("svc", { "/Library/LaunchDaemons": ["com.x.svc-server.plist", "com.x.svc-scheduler.plist"] });
    f.ps = { "20": { comm: "svc-server", command: "svc-server", ppid: "1" } };
    const { env, calls } = fakeEnv(f);
    await staleKegCheck(env, opts().o);
    expect(calls).toContain("sudo -n launchctl kickstart -k system/com.x.svc-server");
    expect(calls).not.toContain("sudo -n launchctl kickstart -k system/com.x.svc-scheduler");
  });
  test("a label for the package and another for the process name → ambiguous, named, never guessed", async () => {
    const f = base("svc", { "/Library/LaunchDaemons": ["com.x.svc.plist", "com.x.other.plist"] });
    f.ps = { "20": { comm: "other", command: "other", ppid: "1" } };
    f.lsof = [stale("svc")];
    const { env, calls } = fakeEnv(f);
    const { o, notices } = opts();
    const v = await staleKegCheck(env, o);
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(v.log).toContain("    ambiguous — com.x.svc.plist com.x.other.plist all match; not guessing");
    expect(notices[0]).toContain("svc(ambiguous label)");
  });
  test("launchd-owned with no matching label → named for the operator", async () => {
    const f = base("svc", {});
    f.lsof = [stale("svc")];
    const { env } = fakeEnv(f);
    const { o, notices } = opts();
    const v = await staleKegCheck(env, o);
    expect(v.log).toContain("    launchd-owned (ppid 1) but no matching plist — label needs a look");
    expect(notices[0]).toContain("svc(no label found)");
  });
  test("dry-run says what it would kickstart and runs nothing", async () => {
    const { env, calls } = fakeEnv(base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }));
    const v = await staleKegCheck(env, opts({ dryRun: true }).o);
    expect(v.log).toContain("    dry-run: would kickstart system/sh.brew.redis");
    expect(calls.some((c) => c.includes("kickstart") || c.startsWith("sudo"))).toBe(false);
    expect(v.note).toBe("");
  });
  test("an lsof failure on the re-scan is reported", async () => {
    const { env } = fakeEnv({ ...base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }), lsof: [stale("redis"), 1] });
    expect((await staleKegCheck(env, opts().o)).note).toBe("STALE-KEG CHECK FAILED: lsof unusable on re-scan (/usr/sbin/lsof)");
  });
  test("still-stale packages are counted toward stuck, and the stuck entries ride on the note", async () => {
    const { env } = fakeEnv({ ...base("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }), lsof: [stale("redis")], rc: { "sudo -n launchctl kickstart -k system/sh.brew.redis": 1 } });
    const seen: string[][] = [];
    const v = await staleKegCheck(env, opts({ trackStuck: (s) => (seen.push(s), ["redis(3 runs, since 2026-10-20)"]) }).o);
    expect(seen).toEqual([["redis"]]);
    expect(v.note).toBe("STALE KEG: redis still running from a deleted keg [redis(3 runs, since 2026-10-20) ]");
  });
});

describe("staleKegCheck: the label from launchd, by pid", () => {
  const GUI = "launchctl print gui/501";
  const PRINT = "launchctl print system";
  const svcRows = (domain: string, ...rows: [string, string][]) =>
    [`${domain} = {`, `\ttype = ${domain === "system" ? "system" : "gui"}`, "\tservices = {", ...rows.map(([pid, label]) => `\t\t${pid.padStart(8)}      - \t${label}`), "\t}", "", "\tdisabled services = {", "\t\t\"org.example.off\" => disabled", "\t}", "}"].join("\n") + "\n";
  const gui = (...rows: [string, string][]) => svcRows("gui/501", ...rows);
  const print = (...rows: [string, string][]) => svcRows("system", ...rows);
  // A bun process run by a job whose label and plist name never say "bun".
  const stale = (pid = "20") => lsofLine(pid, `${CELLAR}/bun/1.0_old/bin/bun`);
  const base = (extra: Partial<Fake> = {}, pid = "20"): Fake => ({
    lsof: [stale(pid), lsofLine("21", `${CELLAR}/bun/1.1/bin/bun`)], dirs: [`${CELLAR}/bun/1.1`], ps: { [pid]: { comm: "bun", command: "bun run watch.ts", ppid: "1" } }, ...extra,
  });

  test("a user agent is found by its pid in launchctl print gui/<uid> and kickstarted there", async () => {
    // Mutants caught: name matching only; `launchctl list` (its user/<uid> labels fail as gui/<uid>/…) (label review 4).
    const { env, calls } = fakeEnv(base({ out: { [GUI]: gui(["0", "org.example.idle"], ["20", "org.example.serving-watch"]), "launchctl list": "PID\tStatus\tLabel\n20\t0\torg.example.user-domain\n" } }));
    const v = await staleKegCheck(env, opts().o);
    expect(v.log).toContain("    label org.example.serving-watch (from launchctl, pid 20)");
    expect(calls).toContain("launchctl kickstart -k gui/501/org.example.serving-watch");
    expect(calls).not.toContain("launchctl list");
    expect(calls.some((c) => c.startsWith("sudo"))).toBe(false);
    expect(v.note).toBe("restarted onto new keg: bun");
  });
  test("a system daemon is found by its pid in launchctl print system and kickstarted in system/", async () => {
    // Mutant caught: a launchd label always taken as gui (the daemon kickstarted in gui/501).
    const { env, calls } = fakeEnv(base({ out: { [GUI]: gui(["0", "org.example.idle"]), [PRINT]: print(["0", "org.example.x"], ["20", "org.example.agent-daemon"]) } }));
    const v = await staleKegCheck(env, opts().o);
    expect(v.log).toContain("    label org.example.agent-daemon (from launchctl, pid 20)");
    expect(calls).toContain("sudo -n launchctl kickstart -k system/org.example.agent-daemon");
    expect(calls.some((c) => c.includes("gui/501/"))).toBe(false);
  });
  test("a system label found by pid never goes through the restart helper (label review 2)", async () => {
    // Mutant caught: the helper (it takes a package and restarts that package's own service) used for a pid-found label.
    const { env, calls } = fakeEnv(base({ files: ["/usr/local/sbin/restart-helper"], out: { [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
    const v = await staleKegCheck(env, opts({ restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["bun"] } }).o);
    expect(calls.some((c) => c.includes("restart-helper"))).toBe(false);
    expect(calls).toContain("sudo -n launchctl kickstart -k system/org.example.agent-daemon");
    expect(v.log).toContain("    restarted system/org.example.agent-daemon");
  });
  test("a restart that answered 0 is recorded by its target, in the form the restart step records (system/<label>, gui/<uid>/<label>) (OUP-702)", async () => {
    // Fails on: the stale-keg step recording nothing in restartedTargets: a release check then restarted the same service a second time.
    const sys = fakeEnv(base({ out: { [GUI]: gui(["0", "org.example.idle"]), [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
    const sysSet = new Set<string>();
    await staleKegCheck(sys.env, { ...opts().o, restartedTargets: sysSet });
    expect([...sysSet]).toEqual(["system/org.example.agent-daemon"]);
    const user = fakeEnv(base({ out: { [GUI]: gui(["20", "org.example.serving-watch"]) } }));
    const userSet = new Set<string>();
    await staleKegCheck(user.env, { ...opts().o, restartedTargets: userSet });
    expect([...userSet]).toEqual(["gui/501/org.example.serving-watch"]);
  });
  test("the old pid the step saw is recorded with the target, so a later check can tell a replaced process from the same one (OUP-702)", async () => {
    // Fails on: kegs.ts recording the target with no pid: a named owner's pid is "?" in the check, so "a new pid" proved nothing.
    const { env } = fakeEnv(base({ out: { [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
    const pids = new Map<string, string>();
    await staleKegCheck(env, { ...opts().o, restartedTargets: new Set<string>(), restartedPids: pids });
    expect([...pids]).toEqual([["system/org.example.agent-daemon", "20"]]);
  });
  test("a restart through the helper is recorded only for the package's own service label (OUP-702)", async () => {
    // Fails on: recording the label found by process name when the helper restarted the package's own service, another job.
    const files = ["/usr/local/sbin/restart-helper"];
    const own = fakeEnv({ ...stalePkg("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }), files });
    const ownSet = new Set<string>();
    await staleKegCheck(own.env, { ...opts({ restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["redis"] } }).o, restartedTargets: ownSet });
    expect([...ownSet]).toEqual(["system/sh.brew.redis"]);
    const other = fakeEnv({ ...stalePkg("redis", { "/Library/LaunchDaemons": ["org.example.redis.plist"] }), files });
    const otherSet = new Set<string>();
    await staleKegCheck(other.env, { ...opts({ restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["redis"] } }).o, restartedTargets: otherSet });
    expect(other.calls).toContain("sudo -n /usr/local/sbin/restart-helper redis");
    expect([...otherSet]).toEqual([]);
  });
  test("a process that maps another package's stale keg first is not recorded either when the service it is restarted for has a delayed restart to come (OUP-702)", async () => {
    // Fails on: deciding the detached rule on the package of the keg met first (aaa-lib sorts before redis): the target was recorded though redis' delayed helper restart was still to come.
    const mk = () => ({
      lsof: [`${lsofLine("20", `${CELLAR}/aaa-lib/1.0_old/lib/liba.dylib`)}\n${lsofLine("20", `${CELLAR}/redis/1.0_old/bin/redis`)}`, lsofLine("21", `${CELLAR}/redis/1.1/bin/redis`)],
      dirs: [`${CELLAR}/aaa-lib/1.1`, `${CELLAR}/redis/1.1`], out: { [PRINT]: print(["20", "sh.brew.redis"]) }, ps: { "20": { comm: "redis", command: "redis", ppid: "1" } }, files: ["/usr/local/sbin/restart-helper"],
    });
    const rh = { path: "/usr/local/sbin/restart-helper", packages: [], detached: ["redis"] };
    // The package test alone (the aaa-lib keg first) misses it: the label is the detached package's own service.
    const a1 = fakeEnv(mk());
    const s1 = new Set<string>();
    await staleKegCheck(a1.env, { ...opts({ restartHelper: rh }).o, restartedTargets: s1 });
    expect(a1.calls).toContain("sudo -n launchctl kickstart -k system/sh.brew.redis");
    expect(s1.size).toBe(0);
    // A target the restart step scheduled this run, whatever its label.
    const a2 = fakeEnv({ ...mk(), out: { [PRINT]: print(["20", "org.example.redis"]) } });
    const s2 = new Set<string>();
    await staleKegCheck(a2.env, { ...opts().o, restartedTargets: s2, deferredTargets: new Set(["system/org.example.redis"]) });
    expect(a2.calls).toContain("sudo -n launchctl kickstart -k system/org.example.redis");
    expect(s2.size).toBe(0);
    // Neither applies: recorded (the control, so the two above prove the rule and not a scene that never records).
    const a3 = fakeEnv({ ...mk(), out: { [PRINT]: print(["20", "org.example.redis"]) } });
    const s3 = new Set<string>();
    await staleKegCheck(a3.env, { ...opts().o, restartedTargets: s3 });
    expect([...s3]).toEqual(["system/org.example.redis"]);
  });
  test("a package whose helper restart is detached is never recorded: its own delayed restart is still to come (OUP-702)", async () => {
    // Fails on: recording the stale-keg step's kickstart for a package in restartHelper.detached: the check then ran across the scheduled restart.
    const { env, calls } = fakeEnv({ ...stalePkg("redis", { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }), files: ["/usr/local/sbin/restart-helper"] });
    const set = new Set<string>();
    await staleKegCheck(env, { ...opts({ restartHelper: { path: "/usr/local/sbin/restart-helper", packages: [], detached: ["redis"] } }).o, restartedTargets: set });
    expect(calls).toContain("sudo -n launchctl kickstart -k system/sh.brew.redis");
    expect(set.size).toBe(0);
  });
  describe("a deferred service is decided per pid, before any row acts (OUP-710)", () => {
    // Fails on each: deferredOf (kegs.ts) deciding by the row met first or by the process name alone, or not at all: the service is kickstarted, live requests and all.
    const KICK = "sudo -n launchctl kickstart -k system/org.example.cache";
    const kicks = (calls: string[]) => calls.filter((c) => c.includes("kickstart"));
    /** pid 20 runs under launchd's job `label`, comm node; it maps these (keg, stale?) rows. */
    const scene = (rows: [string, string][], label: string | null = "sh.brew.redis", extra: Partial<Fake> = {}): Fake => ({
      lsof: [rows.map(([path, pid]) => lsofLine(pid, path)).join("\n"), lsofLine("99", `${CELLAR}/other/1.1/bin/other`)],
      dirs: [`${CELLAR}/aaa-lib/1.1`, `${CELLAR}/redis/1.1`, `${CELLAR}/zzz-lib/1.1`, `${CELLAR}/aaa-svc/1.1`],
      out: { [PRINT]: label === null ? print(["98", "org.example.y"]) : print(["20", label]) }, ps: { "20": { comm: "node", command: "node cache.js", ppid: "1" } }, ...extra,
    });
    const LIB = `${CELLAR}/aaa-lib/1.0_old/lib/liba.dylib`;
    const SVC = `${CELLAR}/redis/1.0_old/bin/redis`;
    const run = async (f: Fake, over: Partial<KegOptions> = {}) => {
      const e = fakeEnv(f);
      const { o, handoffs } = opts({ deferred: ["redis"], ...over });
      const v = await staleKegCheck(e.env, o);
      return { ...e, v, handoffs };
    };
    const CURRENT = `${CELLAR}/redis/1.1/bin/redis`;
    test("only the library's keg is stale (the service's own is current): handed over, never kickstarted, under the service's brew label and with no label at all", async () => {
      const byLabel = await run(scene([[LIB, "20"], [CURRENT, "20"]]));
      expect(kicks(byLabel.calls)).toEqual([]);
      expect(byLabel.handoffs).toEqual([`${CELLAR}/aaa-lib/1.0_old`]);
      // No launchd label for the pid: a CURRENT keg of the package alone never makes it the service (OUP-710 rule: only an old keg, a label or the process name does), so it is not handed over.
      const noLabel = await run(scene([[LIB, "20"], [CURRENT, "20"]], null));
      expect(noLabel.handoffs).toEqual([]);
    });
    test("a different job that maps a CURRENT keg of the service's package and a stale library is restarted, never handed over (a daemon that links the service's library) (OUP-710)", async () => {
      // Fails on: deferredOf taking any pid that maps any keg of the package: the batch job lost its restart and the live service was drained for it.
      const r = await run(scene([[LIB, "30"], [CURRENT, "30"]], "org.example.batch", { out: { [PRINT]: print(["30", "org.example.batch"]) }, ps: { "30": { comm: "python", command: "python batch.py", ppid: "1" } } }));
      expect(kicks(r.calls)).toEqual(["sudo -n launchctl kickstart -k system/org.example.batch"]);
      expect(r.handoffs).toEqual([]);
    });
    test("an interactive client that maps the service's current keg and a stale library is left alone: no kickstart, no waiter (OUP-710)", async () => {
      // Fails on: the package rule applied to a process whose parent is not launchd: an open client drained and restarted the database every run.
      const f = scene([[LIB, "30"], [CURRENT, "30"]], null, { ps: { "30": { comm: "psql", command: "psql", ppid: "500" }, "500": { comm: "zsh", command: "-zsh", ppid: "1" } } });
      const r = await run(f);
      expect(kicks(r.calls)).toEqual([]);
      expect(r.handoffs).toEqual([]);
    });
    test("a labeled service that maps another deferred package's keg goes to its OWN waiter, whatever the entries' order (OUP-710)", async () => {
      // Fails on: the package and name rules tried over all entries before the listed label: the llama.cpp waiter ran and the example service stayed on the deleted keg.
      const names: string[] = [];
      const llama = `${CELLAR}/llama.cpp/1.0_old/lib/libllama.dylib`;
      for (const deferred of [["llama.cpp", "example"], ["example", "llama.cpp"]]) {
        names.length = 0;
        const f = scene([[llama, "20"]], "com.vendor.example-server", { dirs: [`${CELLAR}/llama.cpp/1.1`] });
        const r = await run(f, { deferred, deferredLabels: { example: ["com.vendor.example-server"] }, handoff: async (_keg, name) => (names.push(name), "handed") });
        expect(names).toEqual(["example"]);
        expect(kicks(r.calls)).toEqual([]);
      }
    });
    test("the restart itself never kickstarts a deferred service's job, though the list that would have said so was unreadable: the plist-name route hands it over (OUP-710)", async () => {
      // Fails on: the label check inside restart() (kegs.ts) removed: the labeled service was kickstarted by the plist-name route.
      const names: string[] = [];
      const f: Fake = {
        lsof: [lsofLine("20", `${CELLAR}/example-server/1.0_old/bin/example-server`)], dirs: [`${CELLAR}/example-server/1.1`],
        rc: { [PRINT]: 1, [GUI]: 1 }, plists: { "/Library/LaunchDaemons": ["homebrew.mxcl.example-server.plist"] }, ps: { "20": { comm: "python", command: "python server.py", ppid: "1" } },
      };
      let st = "";
      const r = await run(f, { deferred: ["example"], deferredLabels: { example: ["homebrew.mxcl.example-server"] }, handoff: async (_keg, name) => (names.push(name), { note: `${name} stale — restart handed to waiter (pid 5)`, state: "waiting" as const }), trackStuck: (s) => { const t = trackStuck(st, "stale-keg", s, { today: "2026-12-22", after: 1 }); st = t.state; return t.stuck; } });
      expect(kicks(r.calls)).toEqual([]);
      expect(names).toEqual(["example"]);
      expect(r.v.log.join("\n")).toContain("is the job of deferred service example");
      // This route names the service in the stuck tail too (OUP-716).
      expect(r.v.note).toContain(`example-server(1 runs, since 2026-12-22, example ${HELD_STATE_WORDS.waiting}) ]`);
    });
    test("the library's stale keg is met first: handed over once, never kickstarted", async () => {
      const r = await run(scene([[LIB, "20"], [SVC, "20"]]));
      expect(kicks(r.calls)).toEqual([]);
      expect(r.handoffs.length).toBe(1);
    });
    test("the service's keg is met first (it sorts before the library): handed over once, the library's row does not kickstart it", async () => {
      const r = await run(scene([[`${CELLAR}/aaa-svc/1.0_old/bin/svc`, "20"], [`${CELLAR}/zzz-lib/1.0_old/lib/z.dylib`, "20"]], "sh.brew.aaa-svc"), { deferred: ["aaa-svc"] });
      expect(kicks(r.calls)).toEqual([]);
      expect(r.handoffs.length).toBe(1);
    });
    test("the hold file and the quarantine file count as they do: no kickstart, no waiter, the real handoff says so", async () => {
      const spawned: string[][] = [];
      const svc: DeferredService = { name: "redis", waiter: "/opt/w.test/waiter", holdFile: "/opt/w.test/hold", quarantineFile: "/opt/w.test/quarantine", outcomeFile: "/opt/w.test/outcome", restartLog: "/opt/w.test/log" };
      for (const present of ["/opt/w.test/hold", "/opt/w.test/quarantine"]) {
        const wenv: WaiterEnv = { exists: async (p: string) => p === present || p === svc.waiter, exec: async () => ({ rc: 1, out: "", err: "" }), spawnDetached: async (a: string[]) => (spawned.push(a), 1) } as unknown as WaiterEnv;
        const r = await run(scene([[LIB, "20"], [SVC, "20"]]), { handoff: async (keg) => realHandoff(wenv, svc, keg, false) });
        expect(kicks(r.calls)).toEqual([]);
        expect(spawned).toEqual([]);
        expect(r.v.log.join("\n") + r.v.note).toMatch(/redis (on hold|quarantined) — not restarting/);
      }
    });
    test("the stuck tail names the service that has each stuck package and its waiter's state, for the service itself and for a library it holds, and the digest turns each into its advice (OUP-716)", async () => {
      // Fails on: kegs.ts not writing the held state into the tail, or the digest guessing it from names: the stuck line told a held, quarantined or waiting service to be restarted by hand.
      const svc: DeferredService = { name: "redis", waiter: "/opt/w.test/waiter", holdFile: "/opt/w.test/hold", quarantineFile: "/opt/w.test/quarantine", outcomeFile: "/opt/w.test/outcome", restartLog: "/opt/w.test/log" };
      const states: { name: string; env: Partial<{ present: string[]; holder: number; spawnFails: boolean }>; state: HeldState; says: string }[] = [
        { name: "handed to a new waiter", env: {}, state: "waiting", says: "redis's waiter restarts it at an idle moment: wait; if it stays, read redis's restart log" },
        { name: "waiter already running", env: { holder: 0 }, state: "waiting", says: "redis's waiter restarts it at an idle moment: wait; if it stays, read redis's restart log" },
        { name: "on hold", env: { present: ["/opt/w.test/hold"] }, state: "hold", says: "redis is on hold: lift the hold when you want it restarted" },
        { name: "quarantined", env: { present: ["/opt/w.test/quarantine"] }, state: "quarantined", says: "redis is quarantined: review it first, don't restart it by hand" },
        { name: "waiter script missing", env: { present: [] }, state: "failed", says: "redis's waiter did not start: read the run log" },
        { name: "waiter failed to start", env: { spawnFails: true }, state: "failed", says: "redis's waiter did not start: read the run log" },
      ];
      for (const st of states) {
        for (const shape of ["service itself", "library it holds"]) {
          const wenv = { exists: async (p: string) => (st.env.present ?? [svc.waiter]).includes(p), exec: async () => ({ rc: st.env.holder ?? 1, out: "7", err: "" }), spawnDetached: async () => { if (st.env.spawnFails) throw new Error("boom"); return 1; } } as unknown as WaiterEnv;
          let state = "";
          const rows: [string, string][] = shape === "service itself" ? [[SVC, "20"]] : [[LIB, "20"], [CURRENT, "20"]];
          const again = rows.map(([path, pid]) => lsofLine(pid, path)).join("\n");
          const r = await run(scene(rows, "sh.brew.redis", { lsof: [again, again] }), { handoff: async (keg) => handoffResult(wenv, svc, keg, false), trackStuck: (s) => { const t = trackStuck(state, "stale-keg", s, { today: "2026-12-22", after: 1 }); state = t.state; return t.stuck; } });
          const pkg = shape === "service itself" ? "redis" : "aaa-lib";
          const tail = r.v.note.slice(r.v.note.indexOf("["));
          expect(tail, `${st.name} / ${shape}`).toBe(`[${pkg}(1 runs, since 2026-12-22, redis ${HELD_STATE_WORDS[st.state]}) ]`);
          const line = renderDigest({ host: "studio", date: "2026-12-22", log: `=== studio summary ===\n  brew: nothing to update; ${r.v.note}\n` });
          expect(line, `${st.name} / ${shape}`).toContain(`- ${pkg}: still on a deleted keg for 1 runs since 2026-12-22; ${st.says}`);
          expect(line, `${st.name} / ${shape}`).not.toContain("since 2026-12-22; restart it by hand");
        }
      }
      // A handoff note with no state (a dry run says "would hand"): no suffix, the tail reads as before.
      let s2 = "";
      const dry = await run(scene([[SVC, "20"]], "sh.brew.redis", { lsof: [lsofLine("20", SVC), lsofLine("20", SVC)] }), { handoff: async () => ({ note: "redis stale — not handed off: oupdate is stopping" }), trackStuck: (s) => { const t = trackStuck(s2, "stale-keg", s, { today: "2026-12-22", after: 1 }); s2 = t.state; return t.stuck; } });
      expect(dry.v.note).toContain("[redis(1 runs, since 2026-12-22) ]");
    });
    test("a library held by two services names the worst state of them (quarantined, hold, failed, waiting) in the tail (OUP-716)", async () => {
      // Fails on: heldState (kegs.ts) taking the first service or the best state: the line said "wait" for a library whose other service is on hold or quarantined.
      for (const [other, want] of [["quarantined", `valkey ${HELD_STATE_WORDS.quarantined}`], ["hold", `valkey ${HELD_STATE_WORDS.hold}`], ["failed", `valkey ${HELD_STATE_WORDS.failed}`], ["waiting", `redis ${HELD_STATE_WORDS.waiting}`]] as const) {
        const f = scene([[LIB, "20"], [LIB, "21"]], "sh.brew.redis", { ps: { "20": { comm: "node", command: "node a.js", ppid: "1" }, "21": { comm: "node", command: "node b.js", ppid: "1" } } });
        f.out = { [PRINT]: print(["20", "sh.brew.redis"], ["21", "sh.brew.valkey"]) };
        f.plistPid = null;
        const again = `${lsofLine("20", LIB)}\n${lsofLine("21", LIB)}`;
        f.lsof = [again, again];
        let st = "";
        const say = (svc: string) => ({ note: `${svc} handoff`, state: svc === "valkey" && other !== "waiting" ? other : ("waiting" as const) });
        const r = await run(f, { deferred: ["redis", "valkey"], handoff: async (_keg, svc) => say(svc), trackStuck: (s) => { const t = trackStuck(st, "stale-keg", s, { today: "2026-12-22", after: 1 }); st = t.state; return t.stuck; } });
        expect(r.v.note, other).toContain(`aaa-lib(1 runs, since 2026-12-22, ${want}) ]`);
      }
    });
    test("a pid of another job that maps the same stale library is still restarted; the deferred one is handed over once", async () => {
      const f = scene([[LIB, "20"], [SVC, "20"], [LIB, "30"]], "org.example.cache", { ps: { "20": { comm: "node", command: "node cache.js", ppid: "1" }, "30": { comm: "python", command: "python job.py", ppid: "1" } } });
      f.out = { [PRINT]: print(["20", "org.example.cache"], ["30", "org.example.batch"]) };
      f.plistPid = null;
      const r = await run(f);
      expect(kicks(r.calls)).toEqual(["sudo -n launchctl kickstart -k system/org.example.batch"]);
      expect(r.handoffs.length).toBe(1);
    });
    test("the library whose ordinary job restarted and whose only holder left is the deferred service says both in the note, and the digest asks for no hand restart (OUP-718)", async () => {
      // Fails on: the note item of a handed package carrying its restart but naming no service (kegs.ts), and the digest reading that item as a plain restart (digest.ts):
      // the note said "restart it (see the run log)" and the tail "another process also holds it", though the only process on the keg is the service's, whose waiter restarts it.
      const rows: [string, string][] = [[LIB, "20"], [SVC, "20"], [LIB, "30"]];
      // The re-scan: the kickstarted job has left the keg; only the service's pid still maps it.
      const again = `${lsofLine("20", LIB)}\n${lsofLine("20", SVC)}`;
      const f = scene(rows, "org.example.cache", { ps: { "20": { comm: "node", command: "node cache.js", ppid: "1" }, "30": { comm: "python", command: "python job.py", ppid: "1" } }, lsof: [rows.map(([path, pid]) => lsofLine(pid, path)).join("\n"), again] });
      f.out = { [PRINT]: print(["20", "org.example.cache"], ["30", "org.example.batch"]) };
      f.plistPid = null;
      let st = "";
      const r = await run(f, { handoff: async () => ({ note: "redis stale — restart handed to waiter (pid 5)", state: "waiting" as const }), trackStuck: (s) => { const t = trackStuck(st, "stale-keg", s, { today: "2026-12-22", after: 1 }); st = t.state; return t.stuck; } });
      expect(kicks(r.calls)).toEqual(["sudo -n launchctl kickstart -k system/org.example.batch"]);
      expect(r.v.note).toContain("STALE KEG: aaa-lib(restarted 1, redis waits for idle) still running from a deleted keg");
      expect(r.v.note).toContain("[aaa-lib(1 runs, since 2026-12-22, redis waits for idle) ");
      const line = renderDigest({ host: "studio", date: "2026-12-22", log: `=== studio summary ===\n  brew: nothing to update; ${r.v.note}\n` });
      expect(line).toContain("- aaa-lib: still on a deleted keg for 1 runs since 2026-12-22; redis's waiter restarts it at an idle moment: wait; if it stays, read redis's restart log");
      expect(line).not.toContain("another process also holds it");
      expect(line).not.toContain("restart it by hand");
      expect(line).not.toContain("; restart it (see the run log)");
    });
    test("the library whose ordinary job could NOT be kickstarted keeps the restart advice: the failed kickstart is no mark (OUP-718 review)", async () => {
      // Fails on: the held form of the note item (kegs.ts) not looking at unresolved: a failed kickstart records only an unresolved entry (no mark), so the item read
      // "aaa-lib(restarted 1, redis waits for idle)" and the digest said "wait" while the failed job still stood on the keg and an operator must run the kickstart itself.
      // The re-scan names ONLY pids the first scan decided are the service (20): the failed job's own pid is not in it, so the ONLY thing keeping the item bare is the unresolved clause (OUP-925).
      const rows: [string, string][] = [[LIB, "20"], [SVC, "20"], [LIB, "30"], [LIB, "40"]];
      // The re-scan: the restarted job (40) and the job whose kickstart failed (30) are gone; only the redis service (20) still maps the keg.
      const again = `${lsofLine("20", LIB)}\n${lsofLine("20", SVC)}`;
      const f = scene(rows, "org.example.cache", {
        ps: { "20": { comm: "node", command: "node cache.js", ppid: "1" }, "30": { comm: "python", command: "python job.py", ppid: "1" }, "40": { comm: "python", command: "python job2.py", ppid: "1" } },
        lsof: [rows.map(([path, pid]) => lsofLine(pid, path)).join("\n"), again],
        rc: { "sudo -n launchctl kickstart -k system/org.example.cron": 1 },
      });
      f.out = { [PRINT]: print(["20", "org.example.cache"], ["30", "org.example.cron"], ["40", "org.example.done"]) };
      f.plistPid = null;
      let st = "";
      const r = await run(f, { handoff: async () => ({ note: "redis stale — restart handed to waiter (pid 5)", state: "waiting" as const }), trackStuck: (s) => { const t = trackStuck(st, "stale-keg", s, { today: "2026-12-22", after: 1 }); st = t.state; return t.stuck; } });
      expect(kicks(r.calls)).toContain("sudo -n launchctl kickstart -k system/org.example.cron");
      expect(r.v.note).toContain("STALE KEG: aaa-lib(restarted 1) still running from a deleted keg");
      const line = renderDigest({ host: "studio", date: "2026-12-22", log: `=== studio summary ===\n  brew: nothing to update; ${r.v.note}\n` });
      expect(line).toContain("- aaa-lib(restarted 1): still running from a deleted keg; restart it (see the run log)");
      expect(line).not.toContain("aaa-lib(restarted 1, redis");
    });
    test("a kickstart that answered 0 but whose pid the re-scan still finds on the keg keeps the restart advice (OUP-718 review)", async () => {
      // Fails on: the held form of the note item not looking at the re-scan's pids: a kickstart of the wrong label is a silent no-op (the step re-scans exactly for that),
      // and with only the restarted mark and the service held the item said "wait" while the job's pid never left the old keg.
      const rows: [string, string][] = [[LIB, "20"], [SVC, "20"], [LIB, "30"]];
      const again = `${lsofLine("20", LIB)}\n${lsofLine("20", SVC)}\n${lsofLine("30", LIB)}`;
      const f = scene(rows, "org.example.cache", {
        ps: { "20": { comm: "node", command: "node cache.js", ppid: "1" }, "30": { comm: "python", command: "python job.py", ppid: "1" } },
        lsof: [rows.map(([path, pid]) => lsofLine(pid, path)).join("\n"), again],
      });
      f.out = { [PRINT]: print(["20", "org.example.cache"], ["30", "org.example.done"]) };
      f.plistPid = null;
      let st = "";
      const r = await run(f, { handoff: async () => ({ note: "redis stale — restart handed to waiter (pid 5)", state: "waiting" as const }), trackStuck: (s) => { const t = trackStuck(st, "stale-keg", s, { today: "2026-12-22", after: 1 }); st = t.state; return t.stuck; } });
      expect(kicks(r.calls)).toContain("sudo -n launchctl kickstart -k system/org.example.done");
      expect(r.v.note).toContain("STALE KEG: aaa-lib(restarted 1) still running from a deleted keg");
      // The stuck tail keeps the service part (OUP-716): there the true sentence is the waiter's AND another process, and the note now says restart.
      expect(r.v.note).toContain("[aaa-lib(1 runs, since 2026-12-22, redis waits for idle) ");
      const line = renderDigest({ host: "studio", date: "2026-12-22", log: `=== studio summary ===\n  brew: nothing to update; ${r.v.note}\n` });
      expect(line).toContain("- aaa-lib(restarted 1): still running from a deleted keg; restart it (see the run log)");
      expect(line).toContain("- aaa-lib: still on a deleted keg for 1 runs since 2026-12-22; redis's waiter restarts it at an idle moment: wait; if it stays, read redis's restart log; another process also holds it: read the run log for each process before any restart by hand");
    });
    test("a service that spawns a new worker between the two scans keeps the service form: the new pid is asked too (OUP-925)", async () => {
      // Fails on: the note item's service form only trusting pids the FIRST scan decided (kegs.ts heldPart): a service that forks a fresh worker after the first scan left the
      // new pid unasked, so the gate counted it as "not the service's" and the item fell back to bare "(restarted 1)" — the restart advice — although the only process on the keg is still the service's.
      const rows: [string, string][] = [[LIB, "20"], [SVC, "20"], [LIB, "30"]];
      // The re-scan: the service's old pid (20) and the restarted job (30) both left the keg; the service's NEW worker (50, first seen here) maps both kegs.
      const again = `${lsofLine("50", LIB)}\n${lsofLine("50", SVC)}`;
      const f = scene(rows, "org.example.cache", {
        ps: { "20": { comm: "node", command: "node cache.js", ppid: "1" }, "30": { comm: "python", command: "python job.py", ppid: "1" }, "50": { comm: "worker", command: "worker --child", ppid: "20" } },
        lsof: [rows.map(([path, pid]) => lsofLine(pid, path)).join("\n"), again],
      });
      f.out = { [PRINT]: print(["20", "org.example.cache"], ["30", "org.example.batch"]) };
      f.plistPid = null;
      let st = "";
      const r = await run(f, { handoff: async () => ({ note: "redis stale — restart handed to waiter (pid 5)", state: "waiting" as const }), trackStuck: (s) => { const t = trackStuck(st, "stale-keg", s, { today: "2026-12-22", after: 1 }); st = t.state; return t.stuck; } });
      expect(kicks(r.calls)).toContain("sudo -n launchctl kickstart -k system/org.example.batch");
      expect(r.v.note).toContain("STALE KEG: aaa-lib(restarted 1, redis waits for idle) still running from a deleted keg");
    });
    test("the link between label and service: the label is the name or ends in .<name>; any other label is not the service", async () => {
      const bySuffix = await run(scene([[LIB, "20"]], "org.example.redis"));
      expect(kicks(bySuffix.calls)).toEqual([]);
      expect(bySuffix.handoffs.length).toBe(1);
      const exact = await run(scene([[LIB, "20"]], "redis"));
      expect(kicks(exact.calls)).toEqual([]);
      expect(exact.handoffs.length).toBe(1);
      const other = await run(scene([[LIB, "20"]], "org.example.redis-proxy"));
      expect(kicks(other.calls)).toEqual(["sudo -n launchctl kickstart -k system/org.example.redis-proxy"]);
      expect(other.handoffs).toEqual([]);
    });
    test("an explicit label (apply.deferred[].label): a pid under it is the service's whatever its name and keg; without it the same pid is restarted as today", async () => {
      // Fails on: o.deferredLabels not read in deferredOf (kegs.ts): a python job under com.vendor.example-server, only the library's keg stale, was kickstarted.
      const f = () => scene([[LIB, "20"]], "com.vendor.example-server", { ps: { "20": { comm: "python", command: "python server.py", ppid: "1" } } });
      const withLabel = await run(f(), { deferred: ["example"], deferredLabels: { example: ["com.vendor.example-server"] } });
      expect(kicks(withLabel.calls)).toEqual([]);
      expect(withLabel.handoffs).toEqual([`${CELLAR}/aaa-lib/1.0_old`]);
      const other = await run(f(), { deferred: ["example"], deferredLabels: { example: ["com.vendor.other"] } });
      expect(kicks(other.calls)).toEqual(["sudo -n launchctl kickstart -k system/com.vendor.example-server"]);
      expect(other.handoffs).toEqual([]);
      const without = await run(f(), { deferred: ["example"] });
      expect(kicks(without.calls)).toEqual(["sudo -n launchctl kickstart -k system/com.vendor.example-server"]);
      expect(without.handoffs).toEqual([]);
    });
    test("a worker of the deferred job (its parent is the service's pid) is not handed over a second time and never kickstarted", async () => {
      const f = scene([[SVC, "20"], [LIB, "21"]], "org.example.cache", { ps: { "20": { comm: "node", command: "node cache.js", ppid: "1" }, "21": { comm: "node", command: "node worker.js", ppid: "20" } } });
      const r = await run(f);
      expect(kicks(r.calls)).toEqual([]);
      expect(r.handoffs.length).toBe(1);
      expect(r.v.log.join("\n")).toContain("already handed to the waiter this run");
      // The worker is not left "needing a look" (the old code's answer for a child of a job): it is handed over with its parent.
      expect(r.v.log.join("\n")).not.toContain("needs a look");
      expect(r.v.note).not.toContain("child of");
    });

    describe("the table: which pids are the service (OUP-710)", () => {
      // One row per combination of: the pid's own keg of the deferred package, the label launchd gives it, whether its process name contains the service name, which of its rows is met first, and
      // whether ANOTHER deferred entry has a label. The pid always maps a stale library (an executable of its own, so a plist-name route can prove it). Outcomes are written by hand:
      //   W waiter (handed over, never kickstarted)   K kickstarted   U untouched (no waiter, no kickstart, nothing reported)   R reported (launchd unreadable, a labeled entry: never restarted)
      // Impossible, left out: row order with no own keg (one library row only); a listed label with "another entry: no" differs from "yes" only by the other entry's presence, so both are run.
      type Out = "W" | "K" | "U" | "R";
      type Cell = Out | { labeledOther: Out; plainOther: Out };
      const OWN = ["none", "current", "old kept", "old deleted", "retired by a release check", "old on disk, no rack knows it (a later run)"] as const;
      const LABELS = ["listed", "suffix", "other", "none", "unreadable"] as const;
      // [name matches, name does not match] per label, per own keg state.
      const EXPECT: Record<(typeof OWN)[number], Record<(typeof LABELS)[number], [Cell, Cell]>> = {
        none: { listed: ["W", "W"], suffix: ["W", "W"], other: ["W", "K"], none: ["W", "U"], unreadable: ["W", "K"] },
        current: { listed: ["W", "W"], suffix: ["W", "W"], other: ["W", "K"], none: ["W", "U"], unreadable: ["W", { labeledOther: "R", plainOther: "K" }] },
        "old kept": { listed: ["W", "W"], suffix: ["W", "W"], other: ["W", "W"], none: ["W", "W"], unreadable: ["W", "W"] },
        "old deleted": { listed: ["W", "W"], suffix: ["W", "W"], other: ["W", "W"], none: ["W", "W"], unreadable: ["W", "W"] },
        "retired by a release check": { listed: ["W", "W"], suffix: ["W", "W"], other: ["W", "W"], none: ["W", "W"], unreadable: ["W", "W"] },
        "old on disk, no rack knows it (a later run)": { listed: ["W", "W"], suffix: ["W", "W"], other: ["W", "W"], none: ["W", "W"], unreadable: ["W", "W"] },
      };
      const rack = `${CELLAR}/redis`;
      const rowsOf = (own: (typeof OWN)[number], ownFirst: boolean) => {
        const lib = ownFirst ? "zzz-lib" : "aaa-lib";
        const rows: [string, string][] = [[`${CELLAR}/${lib}/1.0_old/bin/batchd`, "20"]];
        if (own === "current") rows.push([`${CELLAR}/redis/1.1/lib/libredis.dylib`, "20"]);
        else if (own !== "none") rows.push([`${CELLAR}/redis/1.0_old/lib/libredis.dylib`, "20"]);
        return { rows, lib };
      };
      for (const own of OWN) {
        for (const label of LABELS) {
          for (const [ni, nameMatches] of [true, false].entries()) {
            for (const ownFirst of own === "none" ? [false] : [true, false]) {
              for (const otherEntry of [true, false]) {
                const title = `own keg: ${own} | label: ${label} | process name ${nameMatches ? "matches" : "does not match"} | ${own === "none" ? "one library row" : ownFirst ? "own row first" : "library row first"} | another entry with a label: ${otherEntry ? "yes" : "no"}`;
                test(title, async () => {
                  const { rows, lib } = rowsOf(own, ownFirst);
                  const comm = nameMatches ? "redis-batchd" : "batchd";
                  const ldLabel = { listed: "com.vendor.cache-x", suffix: "sh.brew.redis", other: "org.example.batch", none: "", unreadable: "" }[label];
                  const dirs = [`${CELLAR}/${lib}/1.1`, `${CELLAR}/redis/1.1`, ...(own === "old kept" || own === "retired by a release check" || own.startsWith("old on disk") ? [`${CELLAR}/redis/1.0_old`] : [])];
                  const f: Fake = {
                    lsof: [`COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\n${rows.map(([path, pid]) => lsofLine(pid, path)).join("\n")}\n${lsofLine("99", `${CELLAR}/other/1.1/bin/other`)}\n`], dirs,
                    ps: { "20": { comm, command: `${comm} serve`, ppid: "1" } }, opt: { redis: "1.1" },
                    out: { [PRINT]: ldLabel ? print(["20", ldLabel]) : print(["98", "org.example.y"]), [GUI]: svcRows("gui/501", ["97", "org.example.z"]) },
                    ...(label === "unreadable" ? { rc: { [PRINT]: 1, [GUI]: 1 }, plists: { "/Library/LaunchDaemons": [`org.example.${comm}.plist`] } } : {}),
                  };
                  const deferred = otherEntry ? ["redis", "other-svc"] : ["redis"];
                  const deferredLabels: Record<string, string[]> = { ...(label === "listed" ? { redis: ["com.vendor.cache-x"] } : {}), ...(otherEntry ? { "other-svc": ["com.vendor.other"] } : {}) };
                  const racks = own === "old kept" ? { keptRacks: new Map([[rack, `${rack}/1.1`]]) } : own === "retired by a release check" ? { releaseRacks: new Map([[rack, `${rack}/1.1`]]) } : {};
                  const r = await run(f, { deferred, deferredLabels, ...racks });
                  const cell = EXPECT[own][label][ni]!;
                  const want = typeof cell === "string" ? cell : otherEntry ? cell.labeledOther : cell.plainOther;
                  const got: Out = r.handoffs.length > 0 ? "W" : kicks(r.calls).length > 0 ? "K" : (r.v.reported?.size ?? 0) > 0 ? "R" : "U";
                  expect(got).toBe(want);
                  if (want === "W") expect(kicks(r.calls)).toEqual([]);
                  if (want === "W") expect(r.handoffs.length).toBe(1);
                });
              }
            }
          }
        }
      }
    });

    describe("the table, second part: a service that maps ANOTHER deferred package's old keg (OUP-710)", () => {
      // The pid is a service by its label or process name and also maps an old keg of a second deferred package (and a stale library). What it says it is comes before what it maps:
      // the answer is the service named by label or name, and only a pid that says nothing goes to the package whose old keg it maps. Hand-written: [name matches, name does not match] per label.
      const SECOND: Record<"listed" | "suffix" | "other" | "none" | "unreadable", [string, string]> = {
        listed: ["redis", "redis"], suffix: ["redis", "redis"], other: ["redis", "other-svc"], none: ["redis", "other-svc"], unreadable: ["redis", "other-svc"],
      };
      for (const label of ["listed", "suffix", "other", "none", "unreadable"] as const) {
        for (const [ni, nameMatches] of [true, false].entries()) {
          for (const entriesOrder of [["redis", "other-svc"], ["other-svc", "redis"]]) {
            for (const lib of ["aaa-lib", "zzz-lib"]) {
              test(`label: ${label} | process name ${nameMatches ? "matches" : "does not match"} | entries ${entriesOrder.join(", ")} | library ${lib === "aaa-lib" ? "before" : "after"} the other package's row`, async () => {
                const comm = nameMatches ? "redis-batchd" : "batchd";
                const ldLabel = { listed: "com.vendor.cache-x", suffix: "sh.brew.redis", other: "org.example.batch", none: "", unreadable: "" }[label];
                const rows: [string, string][] = [[`${CELLAR}/${lib}/1.0_old/bin/batchd`, "20"], [`${CELLAR}/other-svc/1.0_old/lib/libo.dylib`, "20"]];
                const f: Fake = {
                  lsof: [`COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\n${rows.map(([path, pid]) => lsofLine(pid, path)).join("\n")}\n${lsofLine("99", `${CELLAR}/other/1.1/bin/other`)}\n`],
                  dirs: [`${CELLAR}/${lib}/1.1`, `${CELLAR}/redis/1.1`, `${CELLAR}/other-svc/1.1`], ps: { "20": { comm, command: `${comm} serve`, ppid: "1" } },
                  out: { [PRINT]: ldLabel ? print(["20", ldLabel]) : print(["98", "org.example.y"]), [GUI]: svcRows("gui/501", ["97", "org.example.z"]) },
                  ...(label === "unreadable" ? { rc: { [PRINT]: 1, [GUI]: 1 }, plists: { "/Library/LaunchDaemons": [`org.example.${comm}.plist`] } } : {}),
                };
                const names: string[] = [];
                const r = await run(f, { deferred: entriesOrder, deferredLabels: label === "listed" ? { redis: ["com.vendor.cache-x"] } : {}, handoff: async (_keg, name) => (names.push(name), "handed") });
                expect(names).toEqual([SECOND[label][ni]!]);
                expect(kicks(r.calls)).toEqual([]);
              });
            }
          }
        }
      }
    });
    describe("a list that cannot be read (OUP-710)", () => {
      const gui = svcRows("gui/501", ["97", "org.example.z"]);
      const mapsCurrent = (pid: string) => `COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\n${lsofLine(pid, `${CELLAR}/aaa-lib/1.0_old/bin/batchd`)}\n${lsofLine(pid, CURRENT)}\n${lsofLine("99", `${CELLAR}/other/1.1/bin/other`)}\n`;
      const dirs = [`${CELLAR}/aaa-lib/1.1`, `${CELLAR}/redis/1.1`];
      test("one list unreadable and this pid's label read from the other: restarted as usual, never reported", async () => {
        // Fails on: the report rule reading "a list failed" instead of "this pid's own label is unknown" (kegs.ts): a system job on a host with no login session was reported every run and never restarted.
        const f: Fake = { lsof: [mapsCurrent("30")], dirs, rc: { [GUI]: 1 }, out: { [PRINT]: print(["30", "org.example.batch"]) }, ps: { "30": { comm: "python", command: "python batch.py", ppid: "1" } } };
        const r = await run(f, { deferredLabels: { redis: ["com.vendor.cache-x"] } });
        expect(kicks(r.calls)).toEqual(["sudo -n launchctl kickstart -k system/org.example.batch"]);
        expect(r.v.reported?.size ?? 0).toBe(0);
        expect(r.handoffs).toEqual([]);
      });
      test("one list unreadable and this pid's label unknown: a job launchd started is reported, never restarted; a client in a terminal is left alone and not reported", async () => {
        // Fails on: the report rule missing the pid's own unknown label, or not leaving an interactive client alone (kegs.ts).
        const f: Fake = { lsof: [mapsCurrent("30")], dirs, rc: { [GUI]: 1 }, out: { [PRINT]: print(["98", "org.example.y"]) }, ps: { "30": { comm: "batchd", command: "batchd", ppid: "1" } } };
        const job = await run(f, { deferredLabels: { redis: ["com.vendor.cache-x"] } });
        expect(kicks(job.calls)).toEqual([]);
        expect(job.handoffs).toEqual([]);
        expect(job.v.reported?.size ?? 0).toBeGreaterThan(0);
        // The note says what to do (not "reported only, not on the restart list", which the digest would turn into "restart it").
        expect(job.v.note).toContain("launchd's lists unreadable, may be deferred");
        expect(job.v.note).not.toContain("reported only");
        const client = await run({ ...f, ps: { "30": { comm: "psql", command: "psql", ppid: "500" }, "500": { comm: "zsh", command: "-zsh", ppid: "1" } } }, { deferredLabels: { redis: ["com.vendor.cache-x"] } });
        expect(kicks(client.calls)).toEqual([]);
        expect(client.handoffs).toEqual([]);
        expect(client.v.reported?.size ?? 0).toBe(0);
      });
      test("the opt link's read times out or throws: that is an answer (every keg old), the pid is handed over and the step goes on", async () => {
        // Fails on: the readlink going through the run's plain exec (kegs.ts inUse): a timeout stopped the whole stale-keg step.
        const f: Fake = { lsof: [mapsCurrent("30")], dirs, out: { [PRINT]: print(["30", "org.example.batch"]), [GUI]: gui }, ps: { "30": { comm: "python", command: "python batch.py", ppid: "1" } }, timeout: ["/usr/bin/readlink /brew/opt/redis"] };
        const timed = await run(f);
        expect(timed.handoffs.length).toBe(1);
        expect(kicks(timed.calls)).toEqual([]);
        const e = fakeEnv({ ...f, timeout: [] });
        const plain = e.env.exec;
        e.env.exec = async (argv, eo) => (argv[0] === "/usr/bin/readlink" ? Promise.reject(new Error("phase timeout")) : plain(argv, eo));
        const { o, handoffs } = opts({ deferred: ["redis"] });
        const v = await staleKegCheck(e.env, o);
        expect(handoffs.length).toBe(1);
        expect(v.scanned).not.toBe(false);
      });
    });
    test("an opt link that cannot be read: every keg of the package counts as old, so a pid on a keg that looks current is handed over (OUP-710)", async () => {
      // Fails on: an unreadable link read as "this keg is the one in use" (kegs.ts inUse/oldKeg): the pid was kickstarted.
      const f = scene([[LIB, "30"], [CURRENT, "30"]], "org.example.batch", { out: { [PRINT]: print(["30", "org.example.batch"]), [GUI]: svcRows("gui/501", ["97", "org.example.z"]) }, ps: { "30": { comm: "python", command: "python batch.py", ppid: "1" } }, opt: { redis: null } });
      const r = await run(f);
      expect(kicks(r.calls)).toEqual([]);
      expect(r.handoffs.length).toBe(1);
      // With the link readable the same pid is another job and is restarted.
      const ok = await run({ ...f, opt: { redis: "1.1" } });
      expect(kicks(ok.calls)).toEqual(["sudo -n launchctl kickstart -k system/org.example.batch"]);
    });
    test("a staleOwners entry that names the exact label wins over the name suffix: the job is not handed to the service's waiter (OUP-710)", async () => {
      // Fails on: deferredByLabel taking ".<name>" before a staleOwners entry that names this label (kegs.ts): its probe and restart were bypassed by the waiter.
      const f = scene([[LIB, "30"], [CURRENT, "30"]], "org.vendor.redis", { out: { [PRINT]: print(["30", "org.vendor.redis"]), [GUI]: svcRows("gui/501", ["97", "org.example.z"]) }, ps: { "30": { comm: "python", command: "python x.py", ppid: "1" } } });
      const owner = { match: "org.vendor.redis", probe: ["/opt/probe.test/idle"], restart: ["/opt/restart.test/go"] };
      const named = await run(f, { staleOwners: [owner as never] });
      expect(named.handoffs).toEqual([]);
      const plain = await run(f);
      expect(plain.handoffs.length).toBe(1);
    });
    test("the dry run says what the live run does: handed over, no would-kickstart", async () => {
      const live = await run(scene([[LIB, "20"], [SVC, "20"]]));
      const dry = await run(scene([[LIB, "20"], [SVC, "20"]]), { dryRun: true });
      expect(dry.handoffs.length).toBe(live.handoffs.length);
      expect(dry.v.log.join("\n")).not.toContain("would kickstart");
      expect(kicks(dry.calls)).toEqual([]);
    });
  });
  test("a failed restart is never recorded, and neither is a dry run's would-restart (OUP-702)", async () => {
    const failed = fakeEnv(base({ out: { [PRINT]: print(["20", "org.example.agent-daemon"]) }, rc: { "sudo -n launchctl kickstart -k system/org.example.agent-daemon": 1 } }));
    const set = new Set<string>();
    await staleKegCheck(failed.env, { ...opts().o, restartedTargets: set });
    expect(set.size).toBe(0);
    const dry = fakeEnv(base({ out: { [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
    await staleKegCheck(dry.env, { ...opts({ dryRun: true }).o, restartedTargets: set });
    expect(set.size).toBe(0);
    // A user agent (the gui branch) in a dry run: nothing is restarted, so nothing is recorded; the live run of the same scene records it (the control).
    const guiOut = { [GUI]: gui(["20", "org.example.serving-watch"]) };
    const guiDry = fakeEnv(base({ out: guiOut }));
    await staleKegCheck(guiDry.env, { ...opts({ dryRun: true }).o, restartedTargets: set });
    expect(guiDry.calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(set.size).toBe(0);
    const guiLive = fakeEnv(base({ out: guiOut }));
    await staleKegCheck(guiLive.env, { ...opts().o, restartedTargets: set });
    expect([...set]).toEqual(["gui/501/org.example.serving-watch"]);
  });
  test("a system label that cannot be kickstarted leaves the operator one-liner", async () => {
    const { env } = fakeEnv(base({ lsof: [stale()], out: { [PRINT]: print(["20", "org.example.agent-daemon"]) }, rc: { "sudo -n launchctl kickstart -k system/org.example.agent-daemon": 1 } }));
    const { o, notices } = opts();
    const v = await staleKegCheck(env, o);
    expect(v.log).toContain("    cannot restart unattended — run: sudo launchctl kickstart -k system/org.example.agent-daemon");
    expect(notices[0]).toContain("bun(system/org.example.agent-daemon)");
  });
  test("a pid that maps a dependency keg sorting before the helper's keg: the helper's pid still holds the target, no kickstart", async () => {
    // Fails on: the package of the pid's executable in restartOnce (kegs.ts), which holds the target by the daemon's own package; read by the first keg's package alone (the dependency keg sorts first), the label is kickstarted under the helper.
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const { env, calls } = fakeEnv(base({
        lsof: [`${stale()}\n${lsofLine("20", `${CELLAR}/aaa-lib/1.0_old/lib/a.dylib`)}`],
        out: { [PRINT]: print(["20", "org.example.agent-daemon"]) },
      }));
      const { o, notices } = opts({ helperRunning: new Map([["bun", child.pid]]) });
      const v = await staleKegCheck(env, o);
      expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
      expect(v.log.some((l) => l.includes(`its restart helper (pid ${child.pid}) is still running from the restart step`))).toBe(true);
      expect(notices.join("\n")).toContain(`restart helper pid ${child.pid} still running`);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
  test("an interpreter daemon of a brew service label is held by the helper recorded under the package the label names", async () => {
    // Fails on: the label-named package added to the hold in restartOnce (kegs.ts): the executable is node's keg, the helper is recorded under foo, so the label would be kickstarted under it.
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const mk = () => fakeEnv(base({
        lsof: [`${lsofLine("20", `${CELLAR}/node/1.0/bin/node`)}\n${stale()}`],
        out: { [PRINT]: print(["20", "homebrew.mxcl.foo"]) },
      }));
      const held = mk();
      const v = await staleKegCheck(held.env, opts({ helperRunning: new Map([["foo", child.pid]]) }).o);
      expect(held.calls.some((c) => c.includes("kickstart"))).toBe(false);
      expect(v.log.some((l) => l.includes(`its restart helper (pid ${child.pid}) is still running from the restart step`))).toBe(true);
      // A helper recorded under another package holds nothing of this label.
      const free = mk();
      await staleKegCheck(free.env, opts({ helperRunning: new Map([["other", child.pid]]) }).o);
      expect(free.calls).toContain("sudo -n launchctl kickstart -k system/homebrew.mxcl.foo");
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
  test("an interpreter daemon under a custom label is held by the helper of the package whose keg file launchd shows in its arguments", async () => {
    // Fails on: the package read from the label's launchctl print arguments in restartOnce (kegs.ts): the label names no package, the executable is node's keg, the helper is recorded under foo, so the label was kickstarted under it.
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const label = "org.example.custom-svc";
      const shown = (args: string[]) => `system/${label} = {\n\tpath = /Library/LaunchDaemons/${label}.plist\n\tstate = running\n\tprogram = ${args[0]}\n\targuments = {\n${args.map((a) => `\t\t${a}`).join("\n")}\n\t}\n\tpid = 20\n}\n`;
      const mk = (args: string[]) => fakeEnv(base({
        lsof: [`${lsofLine("20", `${CELLAR}/node/1.0/bin/node`)}\n${stale()}`],
        out: { [PRINT]: print(["20", label]), [`launchctl print system/${label}`]: shown(args) },
      }));
      const named = [`${CELLAR}/node/1.0/bin/node`, `${CELLAR}/foo/2.0/libexec/server.js`];
      const held = mk(named);
      const v = await staleKegCheck(held.env, opts({ helperRunning: new Map([["foo", child.pid]]) }).o);
      expect(held.calls.some((c) => c.includes("kickstart"))).toBe(false);
      expect(v.log.some((l) => l.includes(`its restart helper (pid ${child.pid}) is still running from the restart step`))).toBe(true);
      // Control: a helper recorded under a package the arguments do not name holds nothing of this label.
      const other = mk(named);
      await staleKegCheck(other.env, opts({ helperRunning: new Map([["other", child.pid]]) }).o);
      expect(other.calls).toContain(`sudo -n launchctl kickstart -k system/${label}`);
      // Control: arguments that name no keg file hold nothing either.
      const none = mk([`${CELLAR}/node/1.0/bin/node`, "/srv/app/server.js"]);
      await staleKegCheck(none.env, opts({ helperRunning: new Map([["foo", child.pid]]) }).o);
      expect(none.calls).toContain(`sudo -n launchctl kickstart -k system/${label}`);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
  describe("a custom label's launchctl print arguments (kegs.ts restartOnce)", () => {
    const label = "org.example.custom-svc";
    const shown = (args: string[]) => `system/${label} = {\n\tpath = /Library/LaunchDaemons/${label}.plist\n\tstate = running\n\tprogram = ${args[0]}\n\targuments = {\n${args.map((a) => `\t\t${a}`).join("\n")}\n\t}\n\tpid = 20\n}\n`;
    const mk = (args: string[] | null, extra: Partial<Fake> = {}) => fakeEnv(base({
      lsof: [`${lsofLine("20", `${CELLAR}/node/1.0/bin/node`)}\n${stale()}`],
      out: { [PRINT]: print(["20", label]), ...(args ? { [`launchctl print system/${label}`]: shown(args) } : {}) },
      ...extra,
    }));
    const withHelper = async (run: (pid: number) => Promise<void>) => {
      const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
      try { await run(child.pid); } finally { child.kill("SIGKILL"); await child.exited; }
    };
    const node = `${CELLAR}/node/1.0/bin/node`;
    test("a link path <prefix>/opt/<pkg>/ or a `--flag=<keg path>` argument names the package, an opt path of another package holds nothing", async () => {
      // Fails on: the opt-path and `=` forms in the package read from the print arguments (kegs.ts restartOnce): only a leading <cellar>/ path was read, so the label was kickstarted under foo's helper.
      await withHelper(async (pid) => {
        for (const arg of ["/brew/opt/foo/libexec/server.js", `--script=${CELLAR}/foo/2.0/libexec/server.js`]) {
          const held = mk([node, arg]);
          await staleKegCheck(held.env, opts({ helperRunning: new Map([["foo", pid]]) }).o);
          expect(held.calls.some((c) => c.includes("kickstart"))).toBe(false);
        }
        const other = mk([node, "/brew/opt/other/libexec/server.js"]);
        await staleKegCheck(other.env, opts({ helperRunning: new Map([["foo", pid]]) }).o);
        expect(other.calls).toContain(`sudo -n launchctl kickstart -k system/${label}`);
      });
    });
    test("a print that fails or times out while a helper is running holds the label, with a log line that says so", async () => {
      // Fails on: the `unsure` hold after the print query in restartOnce (kegs.ts): an unreadable answer named no package, so the label was kickstarted under the running helper.
      await withHelper(async (pid) => {
        for (const bad of [{ rc: { [`launchctl print system/${label}`]: 1 } }, { timeout: [`launchctl print system/${label}`] }] as Partial<Fake>[]) {
          const f = mk(null, bad);
          const v = await staleKegCheck(f.env, opts({ helperRunning: new Map([["foo", pid]]) }).o);
          expect(f.calls.some((c) => c.includes("kickstart"))).toBe(false);
          expect(v.log.some((l) => l.includes(`its restart helper (pid ${pid}) is still running`))).toBe(true);
          expect(v.log.some((l) => l.includes(`launchctl print system/${label}`) && l.includes("a running helper holds it"))).toBe(true);
        }
      });
    });
    test("no helper running: no print of the label is asked and the label restarts", async () => {
      // Fails on: the `o.helperRunning?.size` guard on the query in restartOnce (kegs.ts): the label was printed although nothing could hold it.
      const f = mk([node, "/brew/opt/foo/libexec/server.js"]);
      await staleKegCheck(f.env, opts().o);
      expect(f.calls).not.toContain(`launchctl print system/${label}`);
      expect(f.calls).toContain(`sudo -n launchctl kickstart -k system/${label}`);
    });
  });
  test("a versioned and an unversioned name of one service hold each other's label, another service's helper holds nothing", async () => {
    // Fails on: the version-stripped comparison of the helper keys in restartOnce (kegs.ts): a helper recorded under `postgresql` did not hold `homebrew.mxcl.postgresql@16` (nor the reverse), so the label was kickstarted under it.
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const mk = (label: string) => fakeEnv(base({
        lsof: [`${lsofLine("20", `${CELLAR}/node/1.0/bin/node`)}\n${stale()}`],
        out: { [PRINT]: print(["20", label]) },
      }));
      for (const [label, key] of [["homebrew.mxcl.postgresql@16", "postgresql"], ["homebrew.mxcl.postgresql", "postgresql@16"], ["homebrew.mxcl.postgresql@16", "postgresql@17"]] as const) {
        const held = mk(label);
        const v = await staleKegCheck(held.env, opts({ helperRunning: new Map([[key, child.pid]]) }).o);
        expect(held.calls.some((c) => c.includes("kickstart"))).toBe(false);
        expect(v.log.some((l) => l.includes(`its restart helper (pid ${child.pid}) is still running from the restart step`))).toBe(true);
      }
      const free = mk("homebrew.mxcl.postgresql@16");
      await staleKegCheck(free.env, opts({ helperRunning: new Map([["postgres-tools", child.pid]]) }).o);
      expect(free.calls).toContain("sudo -n launchctl kickstart -k system/homebrew.mxcl.postgresql@16");
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
  test("a daemon of one package that maps another package's keg as a library is not held by that other package's helper", async () => {
    // Fails on: the package of the pid's executable in restartOnce (kegs.ts): a helper of aaa-lib, which this daemon only maps, would block the restart of the daemon's own label.
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const { env, calls } = fakeEnv(base({
        lsof: [`${stale()}\n${lsofLine("20", `${CELLAR}/aaa-lib/1.0_old/lib/a.dylib`)}`],
        out: { [PRINT]: print(["20", "org.example.agent-daemon"]) },
      }));
      const { o } = opts({ helperRunning: new Map([["aaa-lib", child.pid]]) });
      const v = await staleKegCheck(env, o);
      expect(calls).toContain("sudo -n launchctl kickstart -k system/org.example.agent-daemon");
      expect(v.log.some((l) => l.includes("is still running from the restart step"))).toBe(false);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
  test("a daemon whose executable is outside the cellar is held by the package whose keg it maps", async () => {
    // Fails on: the hold of the mapped packages when the executable is not in the cellar (restartOnce, kegs.ts): with no package of its own, the daemon would be restarted under the helper of the keg it maps.
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const { env, calls } = fakeEnv(base({
        lsof: [`${lsofLine("20", "/usr/local/opt/other/bin/other")}\n${stale()}`],
        out: { [PRINT]: print(["20", "org.example.agent-daemon"]) },
      }));
      const { o } = opts({ helperRunning: new Map([["bun", child.pid]]) });
      const v = await staleKegCheck(env, o);
      expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
      expect(v.log.some((l) => l.includes(`its restart helper (pid ${child.pid}) is still running from the restart step`))).toBe(true);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
  test("a library row listed before the executable is not taken for the executable: the daemon is not held by the library's helper", async () => {
    // Fails on: the shared-library skip in exePath (kegs.ts): the first txt row, a dylib of aaa-lib, would make aaa-lib the daemon's own package and its helper would hold the restart.
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const { env, calls } = fakeEnv(base({
        lsof: [`${lsofLine("20", `${CELLAR}/aaa-lib/1.0_old/lib/A.DYLIB`)}\n${lsofLine("20", `${CELLAR}/aaa-lib/1.0_old/lib/b.so.3`)}\n${stale()}`],
        out: { [PRINT]: print(["20", "org.example.agent-daemon"]) },
      }));
      const { o } = opts({ helperRunning: new Map([["aaa-lib", child.pid]]) });
      await staleKegCheck(env, o);
      expect(calls).toContain("sudo -n launchctl kickstart -k system/org.example.agent-daemon");
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
  test("an executable that cannot be placed in the cellar: every package the pid maps can hold it, the dependency keg sorting first included", async () => {
    // Fails on: the all-mapped-packages hold when the executable is not in the cellar (restartOnce, kegs.ts): read by the first keg's package alone, the dependency keg's lack of a helper lets the kickstart through under bun's helper.
    const child = Bun.spawn(["/bin/sleep", "30"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const { env, calls } = fakeEnv(base({
        lsof: [`${lsofLine("20", "/usr/local/opt/bun/bin/bun")}\n${lsofLine("20", `${CELLAR}/aaa-lib/1.0_old/lib/a.dylib`)}\n${stale()}`],
        out: { [PRINT]: print(["20", "org.example.agent-daemon"]) },
      }));
      const { o } = opts({ helperRunning: new Map([["bun", child.pid]]) });
      const v = await staleKegCheck(env, o);
      expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
      expect(v.log.some((l) => l.includes(`its restart helper (pid ${child.pid}) is still running from the restart step`))).toBe(true);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  });
  test("a pid in system services wins over the same pid in the gui domain", async () => {
    const { env, calls } = fakeEnv(base({ out: { [GUI]: gui(["20", "org.example.agent-daemon"]), [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
    await staleKegCheck(env, opts().o);
    expect(calls).toContain("sudo -n launchctl kickstart -k system/org.example.agent-daemon");
    expect(calls.some((c) => c.includes("gui/501/"))).toBe(false);
  });
  test("only the services block of print system is read", async () => {
    // Mutant caught: every pid-shaped line of print system taken as a service row.
    const out = print(["0", "org.example.x"]).replace("\tdisabled services = {", "\tother = {\n\t\t      20      - \torg.example.not-a-service");
    const { env, calls } = fakeEnv(base({ out: { [PRINT]: out } }));
    await staleKegCheck(env, opts().o);
    expect(calls.some((c) => c.includes("org.example.not-a-service"))).toBe(false);
  });
  test("a pid in neither domain → the plist name match still works", async () => {
    const { env, calls } = fakeEnv(base({
      out: { [GUI]: gui(["99", "org.example.other"]), [PRINT]: print(["98", "org.example.y"]) },
      plists: { "/Library/LaunchDaemons": ["sh.brew.bun.plist"] },
    }));
    const v = await staleKegCheck(env, opts().o);
    expect(calls).toContain("sudo -n launchctl kickstart -k system/sh.brew.bun");
    expect(v.log).toContain("    label sh.brew.bun (from the plist name)");
  });
  test("a pid in neither domain and no plist match → the existing note", async () => {
    const { env } = fakeEnv(base({ lsof: [stale()], out: { [GUI]: gui(["99", "org.example.other"]), [PRINT]: print(["98", "org.example.y"]) } }));
    const { o, notices } = opts();
    const v = await staleKegCheck(env, o);
    expect(v.log).toContain("    launchd-owned (ppid 1) but no matching plist — label needs a look");
    expect(notices[0]).toContain("bun(no label found)");
  });
  for (const [how, extra, said] of [
    ["exits non-zero (no GUI session)", { rc: { [GUI]: 113, [PRINT]: 1 } }, ["    launchctl print gui/501 failed (rc 113) — falling back to the plist name", "    launchctl print system failed (rc 1) — falling back to the plist name"]],
    ["times out", { timeout: [GUI, PRINT] }, ["    launchctl print gui/501 timed out — falling back to the plist name", "    launchctl print system timed out — falling back to the plist name"]],
  ] as const) {
    test(`a launchctl query that ${how} is a log note, then the plist name match`, async () => {
      // Mutant caught: a failed query read as "no row" silently, or as the end of the check.
      const { env, calls } = fakeEnv(base({ ...extra, plists: { "/home.test/Library/LaunchAgents": ["org.example.bun.plist"] } }));
      const v = await staleKegCheck(env, opts().o);
      for (const l of said) expect(v.log).toContain(l);
      expect(calls).toContain("launchctl kickstart -k gui/501/org.example.bun");
      expect(v.note).toBe("restarted onto new keg: bun");
    });
  }
  test("a launchctl query that throws is a note too, never a crash; the plist-name label then cannot be confirmed", async () => {
    const f = fakeEnv(base({ plists: { "/home.test/Library/LaunchAgents": ["org.example.bun.plist"] } }));
    const exec = f.env.exec;
    f.env.exec = async (argv, o) => (argv[0] === "launchctl" && argv[1] === "print" ? Promise.reject(new Error("spawn failed")) : exec(argv, o));
    const v = await staleKegCheck(f.env, opts().o);
    expect(v.log).toContain("    launchctl print gui/501 failed (spawn failed) — falling back to the plist name");
    expect(v.log).toContain("    org.example.bun matched by plist name, but launchd does not run pid 20 under it — reported as an orphan");
    expect(f.calls.some((c) => c.includes("kickstart"))).toBe(false);
  });
  test("the queries go through env.query when given, not env.exec", async () => {
    // Mutant caught: the queries on the step's exec, whose timeout stops the whole step in the run.
    const f = fakeEnv(base());
    const asked: string[] = [];
    f.env.query = async (argv) => (asked.push(argv.join(" ")), { rc: 0, out: argv[2] === "system" ? print() : gui(["20", "org.example.serving-watch"]), err: "" });
    await staleKegCheck(f.env, opts().o);
    expect(asked).toEqual([PRINT, GUI]);
    expect(f.calls.some((c) => c === GUI || c === PRINT)).toBe(false);
    expect(f.calls).toContain("launchctl kickstart -k gui/501/org.example.serving-watch");
  });
  test("a label with regex metacharacters is taken literally", async () => {
    const { env, calls } = fakeEnv(base({ out: { [GUI]: gui(["20", "org.example.a+b"]) } }));
    await staleKegCheck(env, opts().o);
    expect(calls).toContain("launchctl kickstart -k gui/501/org.example.a+b");
  });
  test("a pid is matched as a whole field: 331 is not 33167, 1331 or 3310", async () => {
    // Mutant caught: startsWith / includes / endsWith on the pid field.
    const { env, calls } = fakeEnv(base({ lsof: [stale("331")], out: { [GUI]: gui(["33167", "org.example.other"]), [PRINT]: print(["1331", "org.example.y"], ["3310", "org.example.z"]) } }, "331"));
    const v = await staleKegCheck(env, opts().o);
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(v.log).toContain("    launchd-owned (ppid 1) but no matching plist — label needs a look");
  });
  test("two labels for one pid in print system → stop: no gui query, no plist fallback (label review M4)", async () => {
    // Mutant caught: an ambiguous answer falling through to the next domain or the plist name.
    const { env, calls } = fakeEnv(base({
      lsof: [stale()], out: { [PRINT]: print(["20", "org.example.a"], ["20", "org.example.b"]), [GUI]: gui(["20", "org.example.c"]) },
      plists: { "/home.test/Library/LaunchAgents": ["org.example.bun-watch.plist"] },
    }));
    const { o, notices } = opts();
    const v = await staleKegCheck(env, o);
    expect(v.log).toContain("    launchctl print system: pid 20 runs under org.example.a org.example.b — not guessing");
    expect(calls).not.toContain(GUI);
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(notices[0]).toContain("bun(ambiguous label)");
  });
  test("two labels for one pid in the gui domain → stop, never the plist name", async () => {
    const { env, calls } = fakeEnv(base({ lsof: [stale()], out: { [GUI]: gui(["20", "org.example.a"], ["20", "org.example.b"]) }, plists: { "/home.test/Library/LaunchAgents": ["org.example.bun-watch.plist"] } }));
    const v = await staleKegCheck(env, opts().o);
    expect(v.log).toContain("    launchctl print gui/501: pid 20 runs under org.example.a org.example.b — not guessing");
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
  });
  test("the queries run once per check, however many holders", async () => {
    const lsof = [stale("20"), lsofLine("22", `${CELLAR}/node/1.0_old/bin/node`)].join("\n");
    const { env, calls } = fakeEnv(base({ lsof: [lsof], ps: { "20": { comm: "bun", ppid: "1" }, "22": { comm: "node", ppid: "1" } }, out: { [GUI]: gui(["20", "org.example.a"], ["22", "org.example.b"]) } }));
    await staleKegCheck(env, opts().o);
    expect(calls.filter((c) => c === GUI)).toHaveLength(1);
    expect(calls).toContain("launchctl kickstart -k gui/501/org.example.a");
    expect(calls).toContain("launchctl kickstart -k gui/501/org.example.b");
  });
  test("every stale pid is resolved: a user process holding the package first does not hide the job's process (label review 1)", async () => {
    // Mutant caught: one process per package (the interactive bun picked, the package dropped, no restart, no note).
    const lsof = [stale("4321"), stale("9876")].join("\n");
    const rescan = [stale("4321"), lsofLine("9877", `${CELLAR}/bun/1.1/bin/bun`)].join("\n");
    const { env, calls } = fakeEnv(base({
      lsof: [lsof, rescan], ps: { "4321": { comm: "bun", command: "bun repl", ppid: "700" }, "9876": { comm: "bun", command: "bun run watch.ts", ppid: "1" } },
      out: { [GUI]: gui(["9876", "org.example.serving-watch"]) },
    }));
    const { o, notices } = opts();
    const v = await staleKegCheck(env, o);
    expect(calls).toContain("launchctl kickstart -k gui/501/org.example.serving-watch");
    expect(v.note).toBe("restarted onto new keg: bun");
    expect(notices).toEqual([]);
  });
  test("this oupdate run is never restarted (label review 3)", async () => {
    // Mutant caught: no own-pid check (print system names oupdate's own LaunchDaemon; its kickstart kills the run).
    const { env, calls } = fakeEnv(base({ lsof: [stale()], out: { [PRINT]: print(["20", "org.example.oupdate"]) }, selfPid: 20 }));
    const { o, notices } = opts();
    const v = await staleKegCheck(env, o);
    expect(v.log).toContain("    bun: pid 20 is this oupdate run — restarts with its next run");
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(v.note).toBe("");
    expect(notices).toEqual([]);
  });
  test("an ancestor of this run is never restarted either", async () => {
    // Mutant caught: only process.pid checked (a bun wrapper that started this run is restarted under it).
    const { env, calls } = fakeEnv(base({ lsof: [stale()], out: { [PRINT]: print(["20", "org.example.oupdate"]) }, selfPid: 4000, ps: { "4000": { ppid: "20" }, "20": { comm: "bun", ppid: "1" } } }));
    const v = await staleKegCheck(env, opts().o);
    expect(v.log).toContain("    bun: pid 20 is this oupdate run — restarts with its next run");
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
  });
  test("a holder launchd did not start is never looked up by pid; a launchd parent is named, never restarted (label review 5)", async () => {
    // Mutants caught: a pid lookup for any ppid (pid reuse kickstarts an unrelated job); a restart through the parent chain.
    const { env, calls } = fakeEnv(base({
      lsof: [stale()], ps: { "20": { comm: "bun", command: "bun repl", ppid: "700" }, "700": { ppid: "1" } },
      out: { [GUI]: gui(["20", "org.example.reused"], ["700", "org.example.term"]) },
    }));
    const tracked: string[][] = [];
    const { o, notices } = opts({ trackStuck: (s) => (tracked.push(s), []) });
    const v = await staleKegCheck(env, o);
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(v.log).toContain("    child of org.example.term (pid 700) — needs a look");
    // label re-review 2 (1): a job's child is named, noticed and counted, never dropped.
    // Mutant caught: a child of a launchd job left alone (note "", no notice, never stuck).
    expect(v.note).toBe("STALE KEG: bun still running from a deleted keg");
    expect(notices[0]).toContain("Needs an operator: bun(child of org.example.term)");
    expect(tracked).toEqual([["bun"]]);
  });
  test("a grandchild of a job (a shell in a session under a daemon) is logged only, never counted (label review 3 M1)", async () => {
    // Mutant caught: any launchd ancestor counted (bun(child of sh.brew.redis) alarmed every run).
    const { env, calls } = fakeEnv(base({
      lsof: [stale()], ps: { "20": { comm: "bun", command: "bun repl", ppid: "800" }, "800": { ppid: "700" }, "700": { ppid: "1" } },
      out: { [PRINT]: print(["700", "sh.brew.redis"]) },
    }));
    const { o, notices } = opts();
    const v = await staleKegCheck(env, o);
    expect(v.log).toContain("    child of sh.brew.redis via pid 700 — not counted");
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(v.note).toBe("");
    expect(notices).toEqual([]);
  });
  test("a process launchd did not start, with no launchd parent, is left alone (an interactive process)", async () => {
    const { env } = fakeEnv(base({ lsof: [stale()], ps: { "20": { comm: "bun", command: "bun repl", ppid: "700" }, "700": { ppid: "650" }, "650": { ppid: "1" } }, out: { [GUI]: gui(["0", "org.example.idle"]) } }));
    const { o, notices } = opts();
    const v = await staleKegCheck(env, o);
    expect(v.note).toBe("");
    expect(notices).toEqual([]);
  });
  test("this run's own pid is left alone for its package only, never the package itself (label re-review 2 gap)", async () => {
    // Mutant caught: the own process left alone by pid alone (a pair lookup on the re-scan then misses it).
    const lsof = [stale("20"), stale("30")].join("\n");
    const { env } = fakeEnv(base({ lsof: [lsof, stale("20")], selfPid: 20, ps: { "20": { comm: "bun", ppid: "1" }, "30": { comm: "bun", ppid: "1" } }, out: { [PRINT]: print(["30", "org.example.agent-daemon"]) } }));
    const v = await staleKegCheck(env, opts().o);
    expect(v.note).toBe("restarted onto new keg: bun");
  });
  test("a label named like an Object prototype key is a label, never a policy", async () => {
    // Mutant caught: labelRestart read as o.labelRestart[label] (constructor → Object, taken as an owner command).
    const { env, calls, spawned } = fakeEnv(base({ out: { [GUI]: gui(["20", "constructor"]) } }));
    await staleKegCheck(env, opts({ labelRestart: {}, detachedLog: "/state.test/restart.log" }).o);
    expect(spawned).toEqual([]);
    expect(calls).toContain("launchctl kickstart -k gui/501/constructor");
  });
  test("one package reaching one target twice is named once (label re-review 2 (5))", async () => {
    // Mutant caught: push instead of add (bun(system/…) twice in the operator list).
    const lsof = [stale(), lsofLine("20", `${CELLAR}/bun/0.9_old/lib/x.dylib`)].join("\n");
    const { env } = fakeEnv(base({ lsof: [lsof], out: { [PRINT]: print(["20", "org.example.agent-daemon"]) }, rc: { "sudo -n launchctl kickstart -k system/org.example.agent-daemon": 1 } }));
    const { o, notices } = opts();
    await staleKegCheck(env, o);
    expect(notices[0]!.split("bun(system/org.example.agent-daemon)").length - 1).toBe(1);
  });
  test("two packages on one gui label that cannot be kickstarted: both named", async () => {
    // Mutant caught: the gui failure recorded under the first package for both.
    const lsof = [stale(), lsofLine("20", `${CELLAR}/openssl@3/3.0_old/lib/libssl.dylib`)].join("\n");
    const { env } = fakeEnv(base({ lsof: [lsof], out: { [GUI]: gui(["20", "org.example.serving-watch"]) }, rc: { "launchctl kickstart -k gui/501/org.example.serving-watch": 1 } }));
    const { o, notices } = opts();
    await staleKegCheck(env, o);
    expect(notices[0]).toContain("bun(gui/org.example.serving-watch) openssl@3(gui/org.example.serving-watch)");
  });
  test("one label is kickstarted once, however many of its packages are stale (label re-review gap)", async () => {
    // Mutant caught: the per-target dedupe deleted (node and node@20 bounce the same job twice).
    const lsof = [lsofLine("20", `${CELLAR}/node/1.0_old/bin/node`), lsofLine("20", `${CELLAR}/node@20/20.1_old/lib/libnode.dylib`)].join("\n");
    const { env, calls } = fakeEnv(base({ lsof: [lsof, ""], ps: { "20": { comm: "node", ppid: "1" } }, out: { [PRINT]: print(["20", "org.example.node-app"]) } }));
    await staleKegCheck(env, opts().o);
    expect(calls.filter((c) => c === "sudo -n launchctl kickstart -k system/org.example.node-app")).toHaveLength(1);
  });
  test("a process launchd did not start is never restarted by a plist name either (label re-review C)", async () => {
    // Mutant caught: a ppid≠1 holder kickstarted through a plist that merely names its package.
    const { env, calls } = fakeEnv(base({ lsof: [stale()], ps: { "20": { comm: "bun", command: "bun repl", ppid: "700" } }, plists: { "/Library/LaunchDaemons": ["sh.brew.bun.plist"] } }));
    const { o, notices } = opts();
    const v = await staleKegCheck(env, o);
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(v.note).toBe("");
    expect(notices).toEqual([]);
  });
  test("a pid left alone for one package still counts on the re-scan for another (label re-review B)", async () => {
    // Mutant caught: leftAlone keyed by pid only (a kickstart that did nothing reads "restarted onto new keg: node").
    const first = [lsofLine("20", `${CELLAR}/node/1.0_old/bin/node`), lsofLine("50", `${CELLAR}/icu4c/74_old/lib/libicu.dylib`)].join("\n");
    const rescan = [lsofLine("50", `${CELLAR}/node/1.0_old/bin/node`), lsofLine("50", `${CELLAR}/icu4c/74_old/lib/libicu.dylib`)].join("\n");
    const { env } = fakeEnv(base({
      lsof: [first, rescan], ps: { "20": { comm: "node", ppid: "1" }, "50": { comm: "zsh", ppid: "700" } },
      plists: { "/Library/LaunchDaemons": ["sh.brew.node.plist"] },
    }));
    const v = await staleKegCheck(env, opts().o);
    // The kickstart that did nothing is counted, the package still alarms.
    expect(v.note).toBe("STALE KEG: node(restarted 1) still running from a deleted keg");
  });
  test("a deferred service is handed off before any launchctl query", async () => {
    const { env, calls } = fakeEnv(base({ out: { [GUI]: gui(["20", "org.example.serving-watch"]) } }));
    const { o, handoffs } = opts({ deferred: ["bun"] });
    await staleKegCheck(env, o);
    expect(handoffs).toEqual([`${CELLAR}/bun/1.0_old`]);
    expect(calls.some((c) => c.startsWith("launchctl"))).toBe(false);
  });
  test("dry run: the queries run, the restart is only said", async () => {
    const { env, calls } = fakeEnv(base({ out: { [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
    const v = await staleKegCheck(env, opts({ dryRun: true }).o);
    expect(calls).toContain(PRINT);
    expect(v.log).toContain("    dry-run: would kickstart system/org.example.agent-daemon");
    expect(calls.some((c) => c.includes("kickstart") || c.startsWith("sudo"))).toBe(false);
  });

  describe("labelRestart: restarts that belong to the job's owner", () => {
    const OWNER = ["/opt/owner.test/restart-when-quiet", "--wait"];
    test('"skip" on a pid-found label: no kickstart, no helper; the STALE KEG note says the owner has it', async () => {
      // Mutant caught: the policy not checked (kickstart -k keeps the old image for this job).
      const { env, calls } = fakeEnv(base({ lsof: [stale()], files: ["/usr/local/sbin/restart-helper"], out: { [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
      const { o, notices } = opts({ labelRestart: { "org.example.agent-daemon": "skip" }, restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["bun"] } });
      const v = await staleKegCheck(env, o);
      expect(calls.some((c) => c.includes("kickstart") || c.includes("restart-helper"))).toBe(false);
      expect(v.log).toContain("    bun: org.example.agent-daemon restart left to its owner");
      expect(v.note).toBe("STALE KEG: bun(restart left to its owner) still running from a deleted keg");
      expect(notices).toHaveLength(1);
    });
    test('"skip" on a plist-name label is checked before the restart helper', async () => {
      // Mutant caught: the policy only on the pid path.
      const { env, calls } = fakeEnv(base({ files: ["/usr/local/sbin/restart-helper"], plists: { "/Library/LaunchDaemons": ["sh.brew.bun.plist"] } }));
      await staleKegCheck(env, opts({ labelRestart: { "sh.brew.bun": "skip" }, restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["bun"] } }).o);
      expect(calls.some((c) => c.includes("kickstart") || c.includes("restart-helper"))).toBe(false);
    });
    test("a label is matched literally, never as a pattern or prefix", async () => {
      const { env, calls } = fakeEnv(base({ out: { [GUI]: gui(["20", "org.example.a+b"]) } }));
      await staleKegCheck(env, opts({ labelRestart: { "org.example.a": "skip", "org.example.a.b": "skip" } }).o);
      expect(calls).toContain("launchctl kickstart -k gui/501/org.example.a+b");
    });
    test("an owner command runs once, detached, with the label appended; no kickstart; handed, not alarmed", async () => {
      // Mutants caught: the label not appended; waited on via exec; also kickstarted.
      const { env, calls, spawned } = fakeEnv(base({ lsof: [stale()], out: { [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
      const { o, notices } = opts({ labelRestart: { "org.example.agent-daemon": OWNER }, detachedLog: "/state.test/restart.log" });
      const v = await staleKegCheck(env, o);
      expect(spawned).toEqual(["/opt/owner.test/restart-when-quiet --wait org.example.agent-daemon 2>/state.test/restart.log"]);
      expect(calls.some((c) => c.includes("kickstart") || c.includes("restart-when-quiet"))).toBe(false);
      expect(v.note).toBe("STALE KEG: bun handed to restart-when-quiet (org.example.agent-daemon)");
      expect(v.note).toMatch(TROUBLE_RE); // label re-review E: counted as stale until a run finds it gone
      expect(notices).toEqual([]);
    });
    const twoKegs = (extra: Partial<Fake> = {}): Fake => {
      const lsof = [stale(), lsofLine("20", `${CELLAR}/openssl@3/3.0_old/lib/libssl.dylib`)].join("\n");
      return base({ lsof: [lsof], out: { [PRINT]: print(["20", "org.example.agent-daemon"]) }, ...extra });
    };
    test("one daemon pid on two stale kegs, handed to its owner: both packages are handed, neither alarms (label re-review A)", async () => {
      // Mutant caught: the second package stops at "already restarted this run" and never joins handed (STALE KEG: openssl@3 every run).
      const { env, spawned } = fakeEnv(twoKegs());
      const { o, notices } = opts({ labelRestart: { "org.example.agent-daemon": OWNER }, detachedLog: "/state.test/restart.log" });
      const v = await staleKegCheck(env, o);
      expect(spawned).toHaveLength(1);
      // label re-review 2 (4), mutant caught: "already restarted" whatever the outcome.
      expect(v.log).toContain("    system/org.example.agent-daemon already handed to restart-when-quiet this run");
      expect(notices).toEqual([]);
      expect(v.note).toBe("STALE KEG: bun handed to restart-when-quiet (org.example.agent-daemon); STALE KEG: openssl@3 handed to restart-when-quiet (org.example.agent-daemon)");
      expect(v.note).toMatch(TROUBLE_RE);
    });
    test("one daemon pid on two stale kegs, left to its owner: both packages say so", async () => {
      // Mutant caught: the owner-left outcome kept for the first package only.
      const { env } = fakeEnv(twoKegs());
      const v = await staleKegCheck(env, opts({ labelRestart: { "org.example.agent-daemon": "skip" } }).o);
      expect(v.note).toBe("STALE KEG: bun(restart left to its owner) openssl@3(restart left to its owner) still running from a deleted keg");
    });
    test("one daemon pid on two stale kegs that cannot be kickstarted: both are named for the operator", async () => {
      // Mutant caught: the unresolved outcome kept for the first package only.
      const { env } = fakeEnv(twoKegs({ rc: { "sudo -n launchctl kickstart -k system/org.example.agent-daemon": 1 } }));
      const { o, notices } = opts();
      await staleKegCheck(env, o);
      expect(notices[0]).toContain("Needs an operator: bun(system/org.example.agent-daemon) openssl@3(system/org.example.agent-daemon)");
    });
    test("two packages on one label whose owner command cannot start: both named for the operator", async () => {
      // Mutant caught: the failure recorded under the first package for both.
      const f = fakeEnv(twoKegs());
      f.env.spawnDetached = async () => Promise.reject(new Error("no such file"));
      const { o, notices } = opts({ labelRestart: { "org.example.agent-daemon": OWNER }, detachedLog: "/state.test/restart.log" });
      await staleKegCheck(f.env, o);
      expect(notices[0]).toContain("bun(org.example.agent-daemon handoff to restart-when-quiet failed) openssl@3(org.example.agent-daemon handoff to restart-when-quiet failed)");
    });
    test("two packages on one label while stopping: both notes name their own package", async () => {
      // Mutant caught: the stopping note recorded under the first package for both.
      const { env, spawned } = fakeEnv(twoKegs());
      try {
        await killLive(1);
        const v = await staleKegCheck(env, opts({ labelRestart: { "org.example.agent-daemon": OWNER }, detachedLog: "/state.test/restart.log" }).o);
        expect(spawned).toEqual([]);
        expect(v.note).toContain("STALE KEG: bun not handed to restart-when-quiet (org.example.agent-daemon): oupdate is stopping; STALE KEG: openssl@3 not handed to restart-when-quiet (org.example.agent-daemon): oupdate is stopping");
      } finally {
        resetStopping();
      }
    });
    test("a label the restart step already handed to its owner this run is not handed again (label re-review 2 (2))", async () => {
      // Mutant caught: ownerHanded ignored (the owner command spawned a second time in one run).
      const { env, spawned } = fakeEnv(base({ lsof: [stale()], out: { [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
      const { o, notices } = opts({ labelRestart: { "org.example.agent-daemon": OWNER }, detachedLog: "/state.test/restart.log", ownerHanded: new Map([["org.example.agent-daemon", "restart-when-quiet"]]) });
      const v = await staleKegCheck(env, o);
      expect(spawned).toEqual([]);
      expect(v.note).toBe("STALE KEG: bun handed to restart-when-quiet (org.example.agent-daemon)");
      expect(notices).toEqual([]);
    });
    test("a direct child of a label step 2 handed to its owner carries the handoff, not an alarm (label review 3 L1)", async () => {
      // Mutant caught: the child path not reading the handed labels (Needs an operator: bun(child of …) in the run that handed it).
      const { env, spawned } = fakeEnv(base({ lsof: [stale()], ps: { "20": { comm: "bun", ppid: "700" }, "700": { ppid: "1" } }, out: { [PRINT]: print(["700", "org.example.agent-daemon"]) } }));
      const { o, notices } = opts({ labelRestart: { "org.example.agent-daemon": OWNER }, detachedLog: "/state.test/restart.log", ownerHanded: new Map([["org.example.agent-daemon", "restart-when-quiet"]]) });
      const v = await staleKegCheck(env, o);
      expect(spawned).toEqual([]);
      expect(v.log).toContain("    its job system/org.example.agent-daemon was already handed to restart-when-quiet this run");
      expect(v.note).toBe("STALE KEG: bun handed to restart-when-quiet (org.example.agent-daemon)");
      expect(notices).toEqual([]);
    });
    test("a job and its direct child on one package, handed by this step: the note once (addNote dedupe)", async () => {
      // Mutants caught: addNote without its text dedupe (the note twice); the child path not carrying this step's outcome (an alarm).
      const lsof = [stale("700"), stale("900")].join("\n");
      const { env, spawned } = fakeEnv(base({ lsof: [lsof], ps: { "700": { comm: "bun", ppid: "1" }, "900": { comm: "bun", ppid: "700" } }, out: { [PRINT]: print(["700", "org.example.agent-daemon"]) } }, "700"));
      const { o, notices } = opts({ labelRestart: { "org.example.agent-daemon": OWNER }, detachedLog: "/state.test/restart.log" });
      const v = await staleKegCheck(env, o);
      expect(spawned).toHaveLength(1);
      expect(v.note).toBe("STALE KEG: bun handed to restart-when-quiet (org.example.agent-daemon)");
      expect(notices).toEqual([]);
    });
    test("an owner that finished before the re-scan: only \"restarted onto new keg\" (label re-review 2 (3))", async () => {
      // Mutant caught: the handoff note kept for a package the re-scan found gone.
      const { env } = fakeEnv(base({ out: { [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
      const v = await staleKegCheck(env, opts({ labelRestart: { "org.example.agent-daemon": OWNER }, detachedLog: "/state.test/restart.log" }).o);
      expect(v.note).toBe("restarted onto new keg: bun");
    });
    test("while stopping, the owner command is not started", async () => {
      // Mutant caught: no stopping check (a detached restart started after the run was stopped).
      const { env, spawned } = fakeEnv(base({ out: { [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
      try {
        await killLive(1);
        const v = await staleKegCheck(env, opts({ labelRestart: { "org.example.agent-daemon": OWNER }, detachedLog: "/state.test/restart.log" }).o);
        expect(spawned).toEqual([]);
        expect(v.log).toContain("    org.example.agent-daemon not handed to restart-when-quiet: oupdate is stopping");
      } finally {
        resetStopping();
      }
    });
    test("dry run: would hand / would leave, nothing spawned", async () => {
      const { env, calls, spawned } = fakeEnv(base({ out: { [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
      const v = await staleKegCheck(env, opts({ dryRun: true, labelRestart: { "org.example.agent-daemon": OWNER }, detachedLog: "/state.test/restart.log" }).o);
      expect(spawned).toEqual([]);
      expect(v.log).toContain("    dry-run: would hand org.example.agent-daemon to restart-when-quiet");
      expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
      const s = fakeEnv(base({ out: { [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
      const w = await staleKegCheck(s.env, opts({ dryRun: true, labelRestart: { "org.example.agent-daemon": "skip" } }).o);
      expect(w.log).toContain("    dry-run: would leave system/org.example.agent-daemon to its owner");
    });
  });

  describe("staleKegUnlisted: report, the labelRestart list as an allow list", () => {
    const HELPER = { path: "/usr/local/sbin/restart-helper", packages: ["bun"] };
    const NOT_LISTED = "STALE KEG: bun(reported only, not on the restart list) still running from a deleted keg";
    test("a pid-found label not on the list: no kickstart, no helper, no spawn; named in the note and counted toward stuck", async () => {
      // Mutant caught: staleKegUnlisted ignored (every unlisted label kickstarted as before).
      const { env, calls, spawned } = fakeEnv(base({ lsof: [stale()], files: [HELPER.path], out: { [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
      const tracked: string[][] = [];
      const { o, notices } = opts({ staleKegUnlisted: "report", restartHelper: HELPER, detachedLog: "/state.test/restart.log", trackStuck: (s) => (tracked.push(s), []) });
      const v = await staleKegCheck(env, o);
      expect(calls.some((c) => c.includes("kickstart") || c.includes("restart-helper"))).toBe(false);
      expect(spawned).toEqual([]);
      expect(v.log).toContain("    bun: org.example.agent-daemon not on the restart list — reported only");
      expect(v.note).toBe(NOT_LISTED);
      expect(v.note).toMatch(TROUBLE_RE);
      expect(tracked).toEqual([["bun"]]);
      expect(notices).toHaveLength(1);
      expect(notices[0]).not.toContain("Needs an operator");
    });
    test("a plist-name label not on the list: no helper, no kickstart", async () => {
      // Mutant caught: the report check only on the pid path (the name-matched label goes to the helper).
      const { env, calls, spawned } = fakeEnv(base({ lsof: [stale()], files: [HELPER.path], plists: { "/Library/LaunchDaemons": ["sh.brew.bun.plist"] } }));
      const v = await staleKegCheck(env, opts({ staleKegUnlisted: "report", restartHelper: HELPER }).o);
      expect(calls.some((c) => c.includes("kickstart") || c.includes("restart-helper"))).toBe(false);
      expect(spawned).toEqual([]);
      expect(v.log).toContain("    bun: sh.brew.bun not on the restart list — reported only");
      expect(v.note).toBe(NOT_LISTED);
    });
    test("a gui label not on the list is not kickstarted either", async () => {
      const { env, calls } = fakeEnv(base({ lsof: [stale()], out: { [GUI]: gui(["20", "org.example.serving-watch"]) } }));
      const v = await staleKegCheck(env, opts({ staleKegUnlisted: "report" }).o);
      expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
      expect(v.note).toBe(NOT_LISTED);
    });
    test('a "kickstart" entry is restarted in report mode: kickstart on the pid path, the helper on the name path', async () => {
      // Mutant caught: "kickstart" read as unlisted (the allow entry reported only), or as an owner command (spawned).
      const pid = fakeEnv(base({ out: { [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
      const v = await staleKegCheck(pid.env, opts({ staleKegUnlisted: "report", labelRestart: { "org.example.agent-daemon": "kickstart" }, detachedLog: "/state.test/restart.log" }).o);
      expect(pid.calls).toContain("sudo -n launchctl kickstart -k system/org.example.agent-daemon");
      expect(pid.spawned).toEqual([]);
      expect(v.note).toBe("restarted onto new keg: bun");
      const name = fakeEnv(base({ files: [HELPER.path], plists: { "/Library/LaunchDaemons": ["sh.brew.bun.plist"] } }));
      await staleKegCheck(name.env, opts({ staleKegUnlisted: "report", labelRestart: { "sh.brew.bun": "kickstart" }, restartHelper: HELPER }).o);
      expect(name.calls).toContain("sudo -n /usr/local/sbin/restart-helper bun");
    });
    test('"skip" and owner commands behave as before in report mode', async () => {
      const skip = fakeEnv(base({ lsof: [stale()], out: { [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
      const v = await staleKegCheck(skip.env, opts({ staleKegUnlisted: "report", labelRestart: { "org.example.agent-daemon": "skip" } }).o);
      expect(v.note).toBe("STALE KEG: bun(restart left to its owner) still running from a deleted keg");
      expect(skip.calls.some((c) => c.includes("kickstart"))).toBe(false);
      const own = fakeEnv(base({ lsof: [stale()], out: { [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
      const w = await staleKegCheck(own.env, opts({ staleKegUnlisted: "report", labelRestart: { "org.example.agent-daemon": ["/opt/owner.test/restart-when-quiet"] }, detachedLog: "/state.test/restart.log" }).o);
      expect(own.spawned).toEqual(["/opt/owner.test/restart-when-quiet org.example.agent-daemon 2>/state.test/restart.log"]);
      expect(w.note).toBe("STALE KEG: bun handed to restart-when-quiet (org.example.agent-daemon)");
    });
    test("dry run: would report only, nothing run", async () => {
      const { env, calls } = fakeEnv(base({ out: { [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
      const v = await staleKegCheck(env, opts({ dryRun: true, staleKegUnlisted: "report" }).o);
      expect(v.log).toContain("    dry-run: would report system/org.example.agent-daemon only (not on the restart list)");
      expect(calls.some((c) => c.includes("kickstart") || c.startsWith("sudo"))).toBe(false);
    });
    test("one outcome per target: two packages on one unlisted label are both reported only", async () => {
      // Mutant caught: the report outcome kept for the first package only.
      const lsof = [stale(), lsofLine("20", `${CELLAR}/openssl@3/3.0_old/lib/libssl.dylib`)].join("\n");
      const { env } = fakeEnv(base({ lsof: [lsof], out: { [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
      const v = await staleKegCheck(env, opts({ staleKegUnlisted: "report" }).o);
      expect(v.log).toContain("    system/org.example.agent-daemon already reported only this run");
      expect(v.note).toBe("STALE KEG: bun(reported only, not on the restart list) openssl@3(reported only, not on the restart list) still running from a deleted keg");
    });
    test("one package, one pid handed to its owner and one on an unlisted label: the note keeps both outcomes (slice 8 review 1)", async () => {
      // Mutant caught: a package in handed dropped from the STALE KEG note though another pid of it was reported only.
      const lsof = [stale("20"), stale("30")].join("\n");
      const { env, calls, spawned } = fakeEnv(base({ lsof: [lsof], ps: { "20": { comm: "bun", ppid: "1" }, "30": { comm: "bun", ppid: "1" } }, out: { [PRINT]: print(["20", "org.example.owned"], ["30", "org.example.other"]) } }));
      const { o, notices } = opts({ staleKegUnlisted: "report", labelRestart: { "org.example.owned": ["/opt/owner.test/restart-when-quiet"] }, detachedLog: "/state.test/restart.log" });
      const v = await staleKegCheck(env, o);
      expect(spawned).toEqual(["/opt/owner.test/restart-when-quiet org.example.owned 2>/state.test/restart.log"]);
      expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
      expect(v.note).toBe(`${NOT_LISTED}; STALE KEG: bun handed to restart-when-quiet (org.example.owned)`);
      expect(notices).toHaveLength(1);
    });
    test('one package, one pid handed to its owner and one on a "skip" label: the note keeps both outcomes', async () => {
      // Mutant caught: the same drop for a package left to its owner.
      const lsof = [stale("20"), stale("30")].join("\n");
      const { env } = fakeEnv(base({ lsof: [lsof], ps: { "20": { comm: "bun", ppid: "1" }, "30": { comm: "bun", ppid: "1" } }, out: { [PRINT]: print(["20", "org.example.owned"], ["30", "org.example.other"]) } }));
      const v = await staleKegCheck(env, opts({ labelRestart: { "org.example.owned": ["/opt/owner.test/restart-when-quiet"], "org.example.other": "skip" }, detachedLog: "/state.test/restart.log" }).o);
      expect(v.note).toBe("STALE KEG: bun(restart left to its owner) still running from a deleted keg; STALE KEG: bun handed to restart-when-quiet (org.example.owned)");
    });
    test("a direct child of an unlisted label's job is never restarted, alone or beside its stale job (slice 8 review 2)", async () => {
      // Mutant caught: the child path restarting its parent job (kickstart, helper or spawn) in report mode.
      const child = fakeEnv(base({ lsof: [stale()], files: [HELPER.path], ps: { "20": { comm: "bun", ppid: "700" }, "700": { ppid: "1" } }, out: { [PRINT]: print(["700", "org.example.agent-daemon"]) } }));
      const a = await staleKegCheck(child.env, opts({ staleKegUnlisted: "report", restartHelper: HELPER, detachedLog: "/state.test/restart.log" }).o);
      expect(child.calls.some((c) => c.includes("kickstart") || c.includes("restart-helper"))).toBe(false);
      expect(child.spawned).toEqual([]);
      expect(a.note).toBe("STALE KEG: bun still running from a deleted keg");
      const lsof = [stale("700"), stale("900")].join("\n");
      const both = fakeEnv(base({ lsof: [lsof], ps: { "700": { comm: "bun", ppid: "1" }, "900": { comm: "bun", ppid: "700" } }, out: { [PRINT]: print(["700", "org.example.agent-daemon"]) } }, "700"));
      const b = await staleKegCheck(both.env, opts({ staleKegUnlisted: "report", detachedLog: "/state.test/restart.log" }).o);
      expect(both.calls.some((c) => c.includes("kickstart"))).toBe(false);
      expect(both.spawned).toEqual([]);
      expect(b.log).toContain("    its job system/org.example.agent-daemon was already reported only this run");
      expect(b.note).toBe(NOT_LISTED);
    });
    test('"kickstart" (and absent) still kickstart an unlisted label', async () => {
      for (const mode of ["kickstart", undefined] as const) {
        const { env, calls } = fakeEnv(base({ out: { [PRINT]: print(["20", "org.example.agent-daemon"]) } }));
        await staleKegCheck(env, opts({ staleKegUnlisted: mode }).o);
        expect(calls).toContain("sudo -n launchctl kickstart -k system/org.example.agent-daemon");
      }
    });
  });
});

// Owners restarted at an idle moment, job runner jobs and orphans named, every outcome counted.
describe("staleKegCheck: stale owners, job runner jobs and orphans", () => {
  const GUI = "launchctl print gui/501";
  const PRINT = "launchctl print system";
  const rows = (domain: string, ...rs: [string, string][]) => [`${domain} = {`, "\tservices = {", ...rs.map(([pid, label]) => `\t\t${pid.padStart(8)}      - \t${label}`), "\t}", "}"].join("\n") + "\n";
  const stale = (pid: string) => lsofLine(pid, `${CELLAR}/bun/1.0_old/bin/bun`);
  const KEG = `${CELLAR}/bun/1.0_old`;
  const OWNERS = [{ match: "org.example.serv*", probe: ["/opt/svc.test/idle"], health: "http://127.0.0.1:8080/health" }];
  const ohJob = (id: string) => `/brew/Cellar/bun/1.0_old/bin/bun /home.test/.jobrunner/app/src/jobrunner/cli.ts run --notify --job ${id} --label w --message done`;
  const queueOpts = (over: Partial<KegOptions> = {}) => {
    const queued: QueuedOwner[][] = [];
    const r = opts({ jobRunners: ["jobrunner"], staleOwners: OWNERS, queueOwners: async (q) => (queued.push(q), "owner restart waiter started (pid 4242) for org.example.serving"), ...over });
    return { ...r, queued };
  };

  test("a label matching staleOwners is queued for the waiter, never kickstarted; the note says it waits", async () => {
    const { env, calls } = fakeEnv({ lsof: [stale("20")], ps: { "20": { comm: "bun", command: "bun serve.ts", ppid: "1" } }, out: { [GUI]: rows("gui/501", ["20", "org.example.serving"]) } });
    const { o, queued, notices } = queueOpts();
    const v = await staleKegCheck(env, o);
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(queued).toEqual([[{ label: "org.example.serving", target: "gui/501/org.example.serving", pid: "20", keg: KEG, probe: ["/opt/svc.test/idle"], health: "http://127.0.0.1:8080/health" }]]);
    expect(v.log).toContain("    bun: org.example.serving queued for an idle restart");
    expect(v.note).toBe("STALE KEG: bun(waiting for idle restart 1) still running from a deleted keg; owner restart waiter started (pid 4242) for org.example.serving");
    expect(v.note).toMatch(TROUBLE_RE);
    expect(notices).toHaveLength(1);
  });
  test("the queued job carries the owner's restart mode and health window", async () => {
    const { env } = fakeEnv({ lsof: [stale("20")], ps: { "20": { comm: "bun", ppid: "1" } }, out: { [PRINT]: rows("system", ["20", "org.example.model-server"]) } });
    const { o, queued } = queueOpts({ staleOwners: [{ match: "org.example.model-server", restart: { bootstrap: "/Library/LaunchDaemons/org.example.model-server.plist" }, healthWithinSec: 120 }] });
    await staleKegCheck(env, o);
    expect(queued).toEqual([[{ label: "org.example.model-server", target: "system/org.example.model-server", pid: "20", keg: KEG, restart: { bootstrap: "/Library/LaunchDaemons/org.example.model-server.plist" }, healthWithinSec: 120 }]]);
  });
  test("the queued job carries an argv restart as given", async () => {
    const { env } = fakeEnv({ lsof: [stale("20")], ps: { "20": { comm: "bun", ppid: "1" } }, out: { [PRINT]: rows("system", ["20", "org.example.model-server"]) } });
    const argv = ["/usr/bin/sudo", "-n", "/usr/local/sbin/restart-helper", "model-server"];
    const { o, queued } = queueOpts({ staleOwners: [{ match: "org.example.model-server", restart: argv }] });
    await staleKegCheck(env, o);
    expect(queued).toEqual([[{ label: "org.example.model-server", target: "system/org.example.model-server", pid: "20", keg: KEG, restart: argv }]]);
  });
  test("staleOwners comes before labelRestart skip and staleKegUnlisted report", async () => {
    const { env, calls } = fakeEnv({ lsof: [stale("20")], ps: { "20": { comm: "bun", ppid: "1" } }, out: { [PRINT]: rows("system", ["20", "org.example.serving"]) } });
    const { o, queued } = queueOpts({ labelRestart: { "org.example.serving": "skip" }, staleKegUnlisted: "report" });
    const v = await staleKegCheck(env, o);
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(queued[0]?.[0]?.target).toBe("system/org.example.serving");
    expect(v.note).toStartWith("STALE KEG: bun(waiting for idle restart 1) still");
  });
  test("a plist-name label matching staleOwners is queued only when launchd shows that label running the stale pid, before the restart helper", async () => {
    const proven = fakeEnv({
      lsof: [stale("20")], files: ["/usr/local/sbin/restart-helper"], ps: { "20": { comm: "bun", ppid: "1" } }, plists: { "/Library/LaunchDaemons": ["org.example.serving.bun.plist"] },
      out: { "launchctl print system/org.example.serving.bun": "system/org.example.serving.bun = {\n\tstate = running\n\tpid = 20\n}\n" },
    });
    const a = queueOpts({ restartHelper: { path: "/usr/local/sbin/restart-helper", packages: ["bun"] } });
    await staleKegCheck(proven.env, a.o);
    expect(proven.calls.some((c) => c.includes("kickstart") || c.includes("restart-helper"))).toBe(false);
    expect(a.queued[0]?.[0]?.target).toBe("system/org.example.serving.bun");
  });
  test("review 5: an orphan pid whose plist-name label launchd runs under another pid is never queued, only reported", async () => {
    // The plist name matched, but that service is a different process: queuing it would restart an unrelated job.
    const { env, calls } = fakeEnv({
      lsof: [stale("20")], ps: { "20": { comm: "bun", ppid: "1" } }, plists: { "/Library/LaunchDaemons": ["org.example.serving.bun.plist"] },
      out: { "launchctl print system/org.example.serving.bun": "system/org.example.serving.bun = {\n\tstate = running\n\tpid = 31\n}\n" },
    });
    const { o, queued } = queueOpts();
    const v = await staleKegCheck(env, o);
    expect(queued).toEqual([]);
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(v.log).toContain("    org.example.serving.bun matched by plist name, but launchd does not run pid 20 under it — reported as an orphan");
    expect(v.note).toBe("STALE KEG: bun(orphans 1: pid 20, add a staleOwners command entry) still running from a deleted keg");
  });
  test("dry run: says it would queue, queues nothing", async () => {
    const { env, calls } = fakeEnv({ lsof: [stale("20")], ps: { "20": { comm: "bun", ppid: "1" } }, out: { [GUI]: rows("gui/501", ["20", "org.example.serving"]) } });
    const { o, queued } = queueOpts({ dryRun: true });
    const v = await staleKegCheck(env, o);
    expect(v.log).toContain("    dry-run: would queue gui/501/org.example.serving for an idle restart");
    expect(queued).toEqual([]);
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
  });
  test("a label the waiter failed is not queued again (FAILED); one it held busy is queued again (held busy)", async () => {
    const lsof = [stale("20"), stale("22")].join("\n");
    const { env } = fakeEnv({ lsof: [lsof], ps: { "20": { comm: "bun", ppid: "1" }, "22": { comm: "bun", ppid: "1" } }, out: { [GUI]: rows("gui/501", ["20", "org.example.serving"], ["22", "org.example.server2"]) } });
    const { o, queued } = queueOpts({ ownerFailed: new Set(["org.example.serving"]), ownerBusy: new Set(["org.example.server2"]) });
    const v = await staleKegCheck(env, o);
    expect(queued.flat().map((q) => q.label)).toEqual(["org.example.server2"]);
    expect(v.log).toContain("    bun: org.example.serving restart FAILED earlier — not retried");
    expect(v.note).toStartWith("STALE KEG: bun(held busy 1, FAILED 1) still running from a deleted keg");
  });
  test("the queue failing to start is in the note", async () => {
    const { env } = fakeEnv({ lsof: [stale("20")], ps: { "20": { comm: "bun", ppid: "1" } }, out: { [GUI]: rows("gui/501", ["20", "org.example.serving"]) } });
    const v = await staleKegCheck(env, queueOpts({ queueOwners: async () => "owner restart waiter FAILED to start (EAGAIN), org.example.serving queued" }).o);
    expect(v.note).toContain("owner restart waiter FAILED to start (EAGAIN)");
  });

  test("job runner jobs on the old keg are named with their ids and pids, never restarted, not by a plist name either", async () => {
    // A ppid-1 bun with no launchd label is a `jobrunner run` job: restarting it kills live work.
    const lsof = [stale("20"), stale("22")].join("\n");
    const { env, calls } = fakeEnv({
      lsof: [lsof], ps: { "20": { comm: "bun", command: ohJob("job-a-1"), ppid: "1" }, "22": { comm: "bun", command: ohJob("job-b-2"), ppid: "1" } },
      out: { [GUI]: rows("gui/501"), [PRINT]: rows("system") }, plists: { "/Library/LaunchDaemons": ["sh.brew.bun.plist"] },
    });
    const { o, notices } = opts({ jobRunners: ["jobrunner"] });
    const v = await staleKegCheck(env, o);
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(v.log).toContain("    runner job job-a-1 (pid 20) — not restarted, it ends on its own");
    expect(v.note).toBe("STALE KEG: bun(runner jobs on old keg 2: job-a-1 (pid 20) job-b-2 (pid 22)) still running from a deleted keg");
    expect(notices).toHaveLength(1);
    expect(notices[0]).not.toContain("Needs an operator");
  });
  test("a ppid-1 holder with no label and no plist is an orphan: named with its pids, never restarted", async () => {
    const lsof = [stale("20"), stale("25")].join("\n");
    const { env, calls } = fakeEnv({ lsof: [lsof], ps: { "20": { comm: "bun", command: "bun x.ts", ppid: "1" }, "25": { comm: "bun", command: "bun y.ts", ppid: "1" } }, out: { [GUI]: rows("gui/501"), [PRINT]: rows("system") } });
    const { o, notices } = opts();
    const v = await staleKegCheck(env, o);
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(v.note).toBe("STALE KEG: bun(orphans 2: pid 20 25, add a staleOwners command entry) still running from a deleted keg");
    expect(notices[0]).toContain("bun(no label found)");
  });
  const VM = "/brew/bin/vmctl hostagent --pidfile /home.test/.vm/default/ha.pid default";
  const VM_OWNER = { command: "/brew/bin/vmctl hostagent *", restart: ["/brew/bin/vm", "restart"] };
  test("an orphan a staleOwners command glob matches is queued for the waiter by that glob, never kickstarted, not an orphan", async () => {
    // Fails on kegs.ts `if (await queueOrphan(h, cmd)) return;` (dropped: reported as an orphan, nothing queued).
    const { env, calls } = fakeEnv({ lsof: [stale("20")], ps: { "20": { comm: "vmctl", command: VM, ppid: "1" } }, out: { [GUI]: rows("gui/501"), [PRINT]: rows("system") } });
    const { o, queued } = queueOpts({ staleOwners: [VM_OWNER] });
    const v = await staleKegCheck(env, o);
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(queued).toEqual([[{ label: VM_OWNER.command, target: `command/20/${VM_OWNER.command}`, command: VM_OWNER.command, pid: "20", keg: KEG, restart: VM_OWNER.restart }]]);
    expect(v.log).toContain(`    bun: pid 20 matches staleOwners command ${VM_OWNER.command} — queued for an idle restart`);
    expect(v.note).toStartWith("STALE KEG: bun(waiting for idle restart 1) still running from a deleted keg");
    expect(v.unresolved.size).toBe(0);
  });
  test("two orphans one command glob matches are a job each, so each is health-checked on its own", async () => {
    // Fails on kegs.ts queueOrphan's `command/${h.pid}/${glob}` target (the pid dropped: the second pid shares the first's job, its health never checked).
    const lsof = [stale("20"), stale("25")].join("\n");
    const { env } = fakeEnv({ lsof: [lsof], ps: { "20": { comm: "vmctl", command: VM, ppid: "1" }, "25": { comm: "vmctl", command: `${VM} --net`, ppid: "1" } }, out: { [GUI]: rows("gui/501"), [PRINT]: rows("system") } });
    const { o, queued } = queueOpts({ staleOwners: [VM_OWNER] });
    await staleKegCheck(env, o);
    expect(queued[0]?.map((q) => [q.pid, q.target])).toEqual([["20", `command/20/${VM_OWNER.command}`], ["25", `command/25/${VM_OWNER.command}`]]);
  });
  test("one pid on two deleted kegs is one job: the second keg shares it", async () => {
    // Fails on kegs.ts queueOrphan's `const earlier = commandQueued.get(target)` (ignored: the same pid's argv queued twice).
    const lsof = [stale("20"), lsofLine("20", `${CELLAR}/libz/1.0_old/lib/libz.dylib`)].join("\n");
    const { env } = fakeEnv({ lsof: [lsof], ps: { "20": { comm: "vmctl", command: VM, ppid: "1" } }, out: { [GUI]: rows("gui/501"), [PRINT]: rows("system") } });
    const { o, queued } = queueOpts({ staleOwners: [VM_OWNER] });
    const v = await staleKegCheck(env, o);
    expect(queued[0]?.map((q) => q.pid)).toEqual(["20"]);
    expect(v.log).toContain(`    pid 20 matches staleOwners command ${VM_OWNER.command}: its job was already queued for an idle restart this run`);
  });
  test("a matching orphan that runs as another user is never queued: reported as an orphan", async () => {
    // Fails on kegs.ts queueOrphan's `uid !== String(env.uid)` (dropped: a root process's command line, which it sets itself, runs the argv).
    const { env } = fakeEnv({ lsof: [stale("20")], ps: { "20": { comm: "vmctl", command: VM, ppid: "1", uid: "0" } }, out: { [GUI]: rows("gui/501"), [PRINT]: rows("system") } });
    const { o, queued } = queueOpts({ staleOwners: [VM_OWNER] });
    const v = await staleKegCheck(env, o);
    expect(queued).toEqual([]);
    expect(v.log).toContain(`    pid 20 matches staleOwners command ${VM_OWNER.command}, but runs as uid 0, not this run's uid 501 — not queued`);
    expect(v.note).toBe("STALE KEG: bun(orphans 1: pid 20, add a staleOwners command entry) still running from a deleted keg");
  });
  test("a matching orphan whose executable is not a file of a deleted keg is never queued (argv[0] is the process's own to set)", async () => {
    // Fails on kegs.ts queueOrphan's `kegOfExe !== h.keg && !isRetired(kegOfExe) && (await env.isDir(kegOfExe))` (dropped: a live binary that only maps the keg runs the argv).
    const lsof = [lsofLine("20", `${CELLAR}/other/2.0/bin/other`), lsofLine("20", `${CELLAR}/bun/1.0_old/lib/libbun.dylib`)].join("\n");
    const { env } = fakeEnv({ lsof: [lsof], dirs: [`${CELLAR}/other/2.0`], ps: { "20": { comm: "vmctl", command: VM, ppid: "1" } }, out: { [GUI]: rows("gui/501"), [PRINT]: rows("system") } });
    const { o, queued } = queueOpts({ staleOwners: [VM_OWNER] });
    const v = await staleKegCheck(env, o);
    expect(queued).toEqual([]);
    expect(v.log).toContain(`    pid 20 matches staleOwners command ${VM_OWNER.command}, but its executable ${CELLAR}/other/2.0/bin/other is not a file of a deleted keg — not queued`);
    // Its executable outside the cellar: the same.
    // Fails on kegs.ts queueOrphan's `!kegOfExe` (dropped: a binary outside the cellar runs the argv).
    const out = fakeEnv({ lsof: [[lsofLine("20", "/usr/local/bin/vmctl"), lsofLine("20", `${CELLAR}/bun/1.0_old/lib/libbun.dylib`)].join("\n")], ps: { "20": { comm: "vmctl", command: VM, ppid: "1" } }, out: { [GUI]: rows("gui/501"), [PRINT]: rows("system") } });
    const q2 = queueOpts({ staleOwners: [VM_OWNER] });
    await staleKegCheck(out.env, q2.o);
    expect(q2.queued).toEqual([]);
  });
  test("a matching orphan running a deleted keg's binary while it holds another deleted keg is queued", async () => {
    const lsof = [lsofLine("20", `${CELLAR}/vmctl/1.0_old/bin/vmctl`), lsofLine("20", `${CELLAR}/bun/1.0_old/lib/libbun.dylib`)].join("\n");
    const { env } = fakeEnv({ lsof: [lsof], ps: { "20": { comm: "vmctl", command: VM, ppid: "1" } }, out: { [GUI]: rows("gui/501"), [PRINT]: rows("system") } });
    const { o, queued } = queueOpts({ staleOwners: [VM_OWNER] });
    await staleKegCheck(env, o);
    expect(queued[0]?.map((q) => q.pid)).toEqual(["20"]);
  });
  test("an orphan whose plist-name label launchd runs under another pid is queued by a matching command glob", async () => {
    // Fails on kegs.ts `if (await queueOrphan(h, cmd)) return;` in the unproven-plist branch (dropped: reported as an orphan, nothing queued).
    const { env } = fakeEnv({
      lsof: [stale("20")], ps: { "20": { comm: "vmctl", command: VM, ppid: "1" } }, plists: { "/Library/LaunchDaemons": ["org.example.serving.bun.plist"] },
      out: { "launchctl print system/org.example.serving.bun": "system/org.example.serving.bun = {\n\tstate = running\n\tpid = 31\n}\n" },
    });
    const { o, queued } = queueOpts({ staleOwners: [VM_OWNER] });
    const v = await staleKegCheck(env, o);
    expect(queued[0]?.map((q) => q.target)).toEqual([`command/20/${VM_OWNER.command}`]);
    expect(v.log).not.toContain("    org.example.serving.bun matched by plist name, but launchd does not run pid 20 under it — reported as an orphan");
  });
  test("a matching orphan in a dry run is said, not queued; a glob the waiter reported busy is counted busy", async () => {
    // Fails on kegs.ts queueOrphan's `else if (o.dryRun)` (dropped: a dry run queues the argv).
    const dry = fakeEnv({ lsof: [stale("20")], ps: { "20": { comm: "vmctl", command: VM, ppid: "1" } }, out: { [GUI]: rows("gui/501"), [PRINT]: rows("system") } });
    const d = queueOpts({ staleOwners: [VM_OWNER], dryRun: true });
    const dv = await staleKegCheck(dry.env, d.o);
    expect(d.queued).toEqual([]);
    expect(dv.log).toContain(`    dry-run: would queue pid 20 (staleOwners command ${VM_OWNER.command}) for an idle restart`);
    // Fails on kegs.ts queueOrphan's `o.ownerBusy?.has(glob) ? "busy"` (dropped: always waiting).
    const busy = fakeEnv({ lsof: [stale("20")], ps: { "20": { comm: "vmctl", command: VM, ppid: "1" } }, out: { [GUI]: rows("gui/501"), [PRINT]: rows("system") } });
    const b = queueOpts({ staleOwners: [VM_OWNER], ownerBusy: new Set([VM_OWNER.command]) });
    const bv = await staleKegCheck(busy.env, b.o);
    expect(bv.note).toStartWith("STALE KEG: bun(held busy 1) still running");
  });
  test("an orphan the command glob does not match stays an orphan, and its log names the config that clears it", async () => {
    const { env } = fakeEnv({ lsof: [stale("20")], ps: { "20": { comm: "bun", command: "bun serve.ts --port 4000", ppid: "1" } }, out: { [GUI]: rows("gui/501"), [PRINT]: rows("system") } });
    const { o, queued } = queueOpts({ staleOwners: [VM_OWNER] });
    const v = await staleKegCheck(env, o);
    expect(queued).toEqual([]);
    expect(v.note).toBe("STALE KEG: bun(orphans 1: pid 20, add a staleOwners command entry) still running from a deleted keg");
    expect(v.log).toContain('    to restart it at an idle moment: an apply.staleOwners entry {"command": "<glob of its command line>", "restart": ["/abs/argv", ...]}');
  });
  test("a command glob the waiter failed earlier is not queued again: FAILED", async () => {
    const { env } = fakeEnv({ lsof: [stale("20")], ps: { "20": { comm: "vmctl", command: VM, ppid: "1" } }, out: { [GUI]: rows("gui/501"), [PRINT]: rows("system") } });
    const { o, queued } = queueOpts({ staleOwners: [VM_OWNER], ownerFailed: new Set([VM_OWNER.command]) });
    const v = await staleKegCheck(env, o);
    expect(queued).toEqual([]);
    expect(v.note).toStartWith("STALE KEG: bun(FAILED 1) still running");
  });
  test("a launchd job's label is never matched by a command glob: only an orphan is", async () => {
    // Fails on owner-waiter.ts matchOwner's `o.match !== undefined` (dropped: a command entry's undefined glob throws).
    const { env } = fakeEnv({ lsof: [stale("20")], ps: { "20": { comm: "vmctl", command: VM, ppid: "1" } }, out: { [GUI]: rows("gui/501", ["20", "org.example.plain"]) } });
    const { o, queued } = queueOpts({ staleOwners: [VM_OWNER] });
    await staleKegCheck(env, o);
    expect(queued).toEqual([]);
  });
  test("line-493 masking gone: one package's every outcome is counted, left-to-owner no longer hides the rest", async () => {
    // Mutant caught: the first special outcome (left to its owner) named alone, the queued, restarted and job pids dropped.
    const lsof = [stale("20"), stale("21"), stale("22"), stale("23"), stale("25")].join("\n");
    const { env } = fakeEnv({
      lsof: [lsof],
      ps: {
        "20": { comm: "bun", ppid: "1" }, "21": { comm: "bun", ppid: "1" }, "22": { comm: "bun", ppid: "1" },
        "23": { comm: "bun", command: ohJob("job-c-3"), ppid: "1" }, "25": { comm: "bun", command: "bun z.ts", ppid: "1" },
      },
      out: { [GUI]: rows("gui/501", ["20", "org.example.owned"], ["21", "org.example.serving"], ["22", "org.example.plain"]), [PRINT]: rows("system") },
    });
    const { o } = queueOpts({ labelRestart: { "org.example.owned": "skip" } });
    const v = await staleKegCheck(env, o);
    expect(v.note).toStartWith("STALE KEG: bun(restarted 1, waiting for idle restart 1, runner jobs on old keg 1: job-c-3 (pid 23), orphans 1: pid 25, add a staleOwners command entry, restart left to its owner) still running from a deleted keg");
    // No ";" inside the package's outcomes: the summary parser splits the brew line there.
    expect(v.note.split("still running")[0]).not.toContain(";");
  });
});

describe("staleKegCheck: deferred services", () => {
  test("a deferred service is handed off once, never kickstarted or alarmed; another holder of its keg is still handled", async () => {
    const lsof = [
      lsofLine("30", `${CELLAR}/model-svc/HEAD-old/libexec/bin/python`),
      lsofLine("31", `${CELLAR}/python@3.11/3.11.15/lib/libpython.dylib`),
      lsofLine("32", `${CELLAR}/python@3.11/3.11.15/lib/libpython.dylib`),
    ].join("\n");
    const { env, calls } = fakeEnv({
      lsof: [lsof],
      ps: { "30": { comm: "model-svc-server", ppid: "1" }, "31": { comm: "model-svc-server", ppid: "1" }, "32": { comm: "bash", ppid: "99" } },
      plists: { "/Library/LaunchDaemons": ["com.x.model-svc-server.plist"] },
    });
    const tracked: string[][] = [];
    const { o, notices, handoffs } = opts({ trackStuck: (s) => (tracked.push(s), []) });
    const v = await staleKegCheck(env, o);
    expect(handoffs).toEqual([`${CELLAR}/model-svc/HEAD-old`]);
    // a handed package stays counted toward stuck even though its other holder resolved itself
    expect(tracked).toEqual([["model-svc", "python@3.11"]]);
    expect(v.log).toContain("    already handed to the waiter this run");
    expect(v.log.join("\n")).toContain("STALE KEG: python@3.11 — pid 32");
    expect(calls.some((c) => c.includes("kickstart"))).toBe(false);
    expect(notices).toEqual([]);
    expect(v.note).toBe("restart handed to waiter (pid 4242)");
  });
});

describe("staleKegCheck: deferred and unresolved", () => {
  test("a package both handed off and unresolved for another process still alarms", async () => {
    const lsof = [lsofLine("30", `${CELLAR}/libpy/3.11.15/lib/libpython.dylib`), lsofLine("31", `${CELLAR}/libpy/3.11.15/lib/libpython.dylib`)].join("\n");
    const { env } = fakeEnv({
      lsof: [lsof],
      ps: { "30": { comm: "model-svc-server", ppid: "1" }, "31": { comm: "other", ppid: "1" } },
      plists: { "/Library/LaunchDaemons": ["com.x.libpy.plist", "sh.brew.libpy.plist"] },
    });
    const { o, notices } = opts();
    const v = await staleKegCheck(env, o);
    expect(v.note).toStartWith("STALE KEG: libpy still running from a deleted keg");
    expect(notices).toHaveLength(1);
  });
  test("one deferred process stale on two kegs is handed off exactly once", async () => {
    const lsof = [lsofLine("40", `${CELLAR}/model-svc/HEAD-old/libexec/bin/python`), lsofLine("40", `${CELLAR}/python@3.11/3.11.15/lib/libpython.dylib`)].join("\n");
    const { env } = fakeEnv({ lsof: [lsof], ps: { "40": { comm: "model-svc-server", ppid: "1" } } });
    const { o, handoffs } = opts();
    await staleKegCheck(env, o);
    expect(handoffs).toHaveLength(1);
  });
  test("two deferred services: each is handed off once, told which service it is (slice 7 review)", async () => {
    // Mutant caught: one handoff per run for all services, and no service name (the run guessed deferred[0]).
    const lsof = [lsofLine("40", `${CELLAR}/libdep/1.0_old/lib/libdep.dylib`), lsofLine("41", `${CELLAR}/svc2/1.0_old/bin/svc2`)].join("\n");
    const { env } = fakeEnv({ lsof: [lsof], ps: { "40": { comm: "svc1-server", ppid: "1" }, "41": { comm: "svc2", ppid: "1" } } });
    const seen: string[] = [];
    const { o } = opts({ deferred: ["svc1", "svc2"], handoff: async (keg, svc) => (seen.push(`${svc} ${keg}`), `${svc} handed`) });
    const r = await staleKegCheck(env, o);
    expect(seen).toEqual([`svc1 ${CELLAR}/libdep/1.0_old`, `svc2 ${CELLAR}/svc2/1.0_old`]);
    expect(r.note).toContain("svc1 handed; svc2 handed");
  });
  test("an empty deferred entry never matches", async () => {
    const { env, calls } = fakeEnv({
      lsof: [lsofLine("20", `${CELLAR}/redis/1.0_old/bin/redis`), lsofLine("21", `${CELLAR}/redis/1.1/bin/redis`)],
      dirs: [`${CELLAR}/redis/1.1`], plists: { "/Library/LaunchDaemons": ["sh.brew.redis.plist"] }, ps: { "20": { comm: "redis-server", ppid: "1" } },
    });
    const { o, handoffs } = opts({ deferred: [""] });
    await staleKegCheck(env, o);
    expect(handoffs).toEqual([]);
    expect(calls).toContain("sudo -n launchctl kickstart -k system/sh.brew.redis");
  });
});

describe("linkageCheck", () => {
  test("brew linkage (a Homebrew developer command) gets HOMEBREW_DEV_CMD_RUN=1 in its own env, never HOMEBREW_DEVELOPER; brew list gets neither", async () => {
    const seen: { line: string; developer?: string; cmdRun?: string }[] = [];
    const env: KegEnv = {
      exec: async (argv, o) => {
        seen.push({ line: argv.join(" "), developer: o?.env?.HOMEBREW_DEVELOPER, cmdRun: o?.env?.HOMEBREW_DEV_CMD_RUN });
        return argv[1] === "list" ? { rc: 0, out: "zstd\n", err: "" } : { rc: 0, out: "", err: "" };
      },
    } as KegEnv;
    await linkageCheck(env, opts().o);
    expect(seen).toEqual([
      { line: "brew list --formula", developer: undefined, cmdRun: undefined },
      { line: "brew linkage --test zstd", developer: undefined, cmdRun: "1" },
    ]);
  });
  test("no brew on the host → nothing to check, no note", async () => {
    const { env } = fakeEnv({ rc: { "brew list --formula": 127 } });
    expect((await linkageCheck(env, opts().o)).note).toBe("");
  });
  test("a dependent left linking a removed dylib is named, alerted, and counts as trouble", async () => {
    const linkage = "==> Checking aws-c-s3 linkage\n==> Checking awscli linkage\nMissing libraries:\n  /brew/opt/aws-c-s3/lib/libaws-c-s3.1.2.dylib\n==> Checking zstd linkage\n";
    const { env } = fakeEnv({ out: { "brew list --formula": "aws-c-s3\nawscli\nzstd\n", "brew linkage --test aws-c-s3 awscli zstd": linkage }, rc: { "brew linkage --test aws-c-s3 awscli zstd": 1 } });
    const { o, notices } = opts();
    const v = await linkageCheck(env, o);
    expect(v.note).toBe("LINKAGE FAILED: awscli; fix: brew reinstall --build-from-source <formula>");
    expect(v.note).toMatch(TROUBLE_RE);
    expect(v.log.join("\n")).toContain("libaws-c-s3.1.2.dylib");
    expect(notices).toHaveLength(1);
  });
  // brew linkage --test exits 1 when a formula links a library its formula does not declare (git linking curl): nothing is broken.
  const UNDECLARED = "==> Checking ca-certificates linkage\n==> Checking curl linkage\n==> Checking git linkage\nUndeclared dependencies with linkage:\n  curl\n==> Checking zstd linkage\n";
  const ALL = "brew linkage --test ca-certificates curl git zstd";
  test("undeclared dependencies only: named in a note, not LINKAGE FAILED, nothing to reinstall, no notice", async () => {
    // Fails on kegs.ts `if (undeclaredOnly(found, r))` (dropped, the unparsed LINKAGE FAILED comes back) and on linkageFindings' undeclared item branch.
    const { env } = fakeEnv({ out: { "brew list --formula": "ca-certificates\ncurl\ngit\nzstd\n", [ALL]: UNDECLARED }, rc: { [ALL]: 1 } });
    const { o, notices } = opts();
    const v = await linkageCheck(env, o);
    expect(v.note).toBe("");
    expect(v.bad).toEqual([]);
    expect(v.undeclared).toBe("linkage: undeclared dependencies, not broken (formula metadata, a reinstall does not change it): git links curl");
    expect(v.undeclared).not.toMatch(TROUBLE_RE);
    expect(v.log.join("\n")).toContain("    Undeclared dependencies with linkage:");
    expect(notices).toEqual([]);
  });
  test("a broken formula beside an undeclared one: only the broken one is LINKAGE FAILED, the other is named apart", async () => {
    const out = `==> Checking awscli linkage\nMissing libraries:\n  /brew/opt/aws-c-s3/lib/libaws-c-s3.1.2.dylib\n${UNDECLARED}`;
    const line = "brew linkage --test awscli ca-certificates curl git zstd";
    const { env } = fakeEnv({ out: { "brew list --formula": "awscli\nca-certificates\ncurl\ngit\nzstd\n", [line]: out }, rc: { [line]: 1 } });
    const { o, notices } = opts();
    const v = await linkageCheck(env, o);
    expect(v.note).toBe("LINKAGE FAILED: awscli; fix: brew reinstall --build-from-source <formula>");
    expect(v.bad).toEqual(["awscli"]);
    expect(v.undeclared).toEndWith(": git links curl");
    expect(notices).toHaveLength(1);
  });
  test("another section brew failed beside the undeclared one is still the unparsed LINKAGE FAILED", async () => {
    // Fails on kegs.ts `!found.other.length` (dropped: the conflict would read as nothing broken).
    const out = `${UNDECLARED}==> Checking zz linkage\nConflicting libraries:\n  libssl.3.dylib (openssl@3)\n`;
    const line = "brew linkage --test ca-certificates curl git zstd zz";
    const { env } = fakeEnv({ out: { "brew list --formula": "ca-certificates\ncurl\ngit\nzstd\nzz\n", [line]: out }, rc: { [line]: 1 } });
    const v = await linkageCheck(env, opts().o);
    expect(v.note).toBe("LINKAGE FAILED: brew linkage --test (unparsed, see log); fix: brew reinstall --build-from-source <formula>");
    expect(v.undeclared).toEndWith(": git links curl");
  });
  const UNPARSED = "LINKAGE FAILED: brew linkage --test (unparsed, see log); fix: brew reinstall --build-from-source <formula>";
  const undeclaredRun = async (out: string, r: Partial<{ rc: number; timedOut: boolean; truncated: true }> = {}) => {
    const f = fakeEnv({ out: { "brew list --formula": "ca-certificates\ncurl\ngit\nzstd\n" } });
    const exec = f.env.exec;
    f.env.exec = async (argv, o) => (argv.join(" ") === ALL ? { rc: 1, out, err: "", ...r } : exec(argv, o));
    const { o, notices } = opts();
    return { v: await linkageCheck(f.env, o), notices };
  };
  test("an Error line beside an undeclared section is the unparsed LINKAGE FAILED, never undeclared-only", async () => {
    // Fails on kegs.ts undeclaredOnly's `!found.unparsed.length` (dropped: brew's error reads as formula metadata, no notice).
    const { v, notices } = await undeclaredRun(`Error: Failed to read Mach-O binary: /x\n${UNDECLARED}`);
    expect(v.note).toBe(UNPARSED);
    expect(v.log).toContain("    Error: Failed to read Mach-O binary: /x");
    expect(notices).toHaveLength(1);
    // An item under no section is unplaced too.
    // Fails on linkageFindings' `else if (!section) unparsed.push(line)` (dropped: a stray item is skipped).
    expect((await undeclaredRun(`  libstray.dylib\n${UNDECLARED}`)).v.note).toBe(UNPARSED);
  });
  test("a timed-out, cut or signalled linkage test after an undeclared section is a failure: the formulae after it were never tested", async () => {
    // Fails on kegs.ts undeclaredOnly's `!r.timedOut` (dropped: a test that ran out of time passes as undeclared-only).
    expect((await undeclaredRun(UNDECLARED, { timedOut: true })).v.note).toBe(UNPARSED);
    // Fails on undeclaredOnly's `!r.truncated` (dropped).
    expect((await undeclaredRun(UNDECLARED, { truncated: true })).v.note).toBe(UNPARSED);
    // Fails on undeclaredOnly's `r.rc === 1` (widened to any failure: a signal's exit reads as undeclared-only).
    expect((await undeclaredRun(UNDECLARED, { rc: 143 })).v.note).toBe(UNPARSED);
  });
  test("a section before any ==> Checking line names no formula: never read as undeclared-only", async () => {
    // Fails on kegs.ts linkageFindings' `if (!f) unparsed.push(line)` (dropped: its missing library belongs to no formula and the run passes as undeclared-only).
    const { v, notices } = await undeclaredRun(`Missing libraries:\n  /brew/opt/x/lib/libx.dylib\n${UNDECLARED}`);
    expect(v.note).toBe(UNPARSED);
    expect(v.log).toContain("    Missing libraries:");
    expect(notices).toHaveLength(1);
  });
  test("a section label with trailing spaces is still read: a missing library is never \"not broken\"", async () => {
    // Fails on linkageFindings' `raw.trimEnd()` (dropped: "Missing libraries: " is no section, its item unplaced or lost).
    const { v } = await undeclaredRun(`==> Checking curl linkage\nMissing libraries:  \n  /brew/opt/x/lib/libx.dylib\n${UNDECLARED}`);
    expect(v.note).toBe("LINKAGE FAILED: curl; fix: brew reinstall --build-from-source <formula>");
    expect(v.bad).toEqual(["curl"]);
  });
  test("an exit 1 with no section brew prints is still the unparsed LINKAGE FAILED", async () => {
    const line = "brew linkage --test zstd";
    const { env } = fakeEnv({ out: { "brew list --formula": "zstd\n", [line]: "Error: something went wrong\n" }, rc: { [line]: 1 } });
    const v = await linkageCheck(env, opts().o);
    expect(v.note).toBe("LINKAGE FAILED: brew linkage --test (unparsed, see log); fix: brew reinstall --build-from-source <formula>");
    expect(v.undeclared).toBe("");
  });
  test("all clean → no note, no notice", async () => {
    const { env } = fakeEnv({ out: { "brew list --formula": "zstd\n" } });
    const { o, notices } = opts();
    expect((await linkageCheck(env, o)).note).toBe("");
    expect(notices).toEqual([]);
  });
  test("a failing brew list is reported as unchecked, not as clean", async () => {
    const { env, calls } = fakeEnv({ rc: { "brew list --formula": 1 } });
    const v = await linkageCheck(env, opts().o);
    expect(v.note).toBe("LINKAGE CHECK FAILED: brew list --formula failed, linkage not checked");
    expect(v.note).toMatch(TROUBLE_RE);
    expect(calls.some((c) => c.startsWith("brew linkage"))).toBe(false);
  });
});

describe("relinkUpgraded", () => {
  const LINKED = "/brew/var/homebrew/linked";
  const kegOnly = (names: string[]) => JSON.stringify({ formulae: names.map((name) => ({ name, keg_only: true })) });
  test("an upgrade that left a keg unlinked is relinked", async () => {
    const f = fakeEnv({ dirs: [LINKED], out: { "brew info --json=v2 model-svc": kegOnly([]) } });
    const exec = f.env.exec;
    f.env.exec = async (argv) => {
      if (argv.join(" ") === "brew link model-svc") f.files.add(`${LINKED}/model-svc`);
      return exec(argv);
    };
    const v = await relinkUpgraded(f.env, ["model-svc"], { brew: "brew" });
    expect(v.log).toContain("  model-svc: upgraded but NOT linked — relinking before restart");
    expect(v.note).toBe("relinked after upgrade: model-svc");
  });
  test("an already-linked upgrade is silent", async () => {
    const { env } = fakeEnv({ dirs: [LINKED], files: [`${LINKED}/model-svc`], out: { "brew info --json=v2 model-svc": kegOnly([]) } });
    const v = await relinkUpgraded(env, ["model-svc"], { brew: "brew" });
    expect(v).toEqual({ note: "", log: [] });
  });
  test("formulae outside the upgraded list are never touched", async () => {
    const { env, calls } = fakeEnv({ dirs: [LINKED], files: [`${LINKED}/model-svc`] });
    await relinkUpgraded(env, ["model-svc"], { brew: "brew" });
    expect(calls.join("\n")).not.toContain("opencode");
    expect(calls.some((c) => c.startsWith("brew link") || c.startsWith("brew unlink"))).toBe(false);
  });
  test("keg-only formulae are skipped, not link-failed", async () => {
    const { env } = fakeEnv({ dirs: [LINKED], out: { "brew info --json=v2 openssl@3": kegOnly(["openssl@3"]) } });
    expect((await relinkUpgraded(env, ["openssl@3"], { brew: "brew" })).note).toBe("");
  });
  test("brew info failing (even printing a keg-only list) links nothing and says so", async () => {
    const { env, calls } = fakeEnv({ dirs: [LINKED], rc: { "brew info --json=v2 openssl@3": 1 }, out: { "brew info --json=v2 openssl@3": kegOnly(["openssl@3"]) } });
    const v = await relinkUpgraded(env, ["openssl@3"], { brew: "brew" });
    expect(v.note).toBe("UNLINKED KEG: brew info could not be read, so openssl@3 were not checked for a link");
    expect(calls.some((c) => c.startsWith("brew link"))).toBe(false);
  });
  test("brew info printing text that is not JSON links nothing and says so", async () => {
    const { env } = fakeEnv({ dirs: [LINKED], out: { "brew info --json=v2 model-svc": "Error: nope" } });
    expect((await relinkUpgraded(env, ["model-svc"], { brew: "brew" })).note).toMatch(/^UNLINKED KEG: brew info could not be read/);
  });
  test("a failed relink is reported with a word a status reader counts as trouble", async () => {
    const { env } = fakeEnv({ dirs: [LINKED], rc: { "brew link model-svc": 1, "brew unlink model-svc": 1 }, out: { "brew info --json=v2 model-svc": kegOnly([]) } });
    const v = await relinkUpgraded(env, ["model-svc"], { brew: "brew" });
    expect(v.note).toBe("UNLINKED KEG: brew link failed for model-svc");
    expect(v.note).toMatch(TROUBLE_RE);
  });
  test("a stale prefix symlink is cleared, then relinked", async () => {
    const f = fakeEnv({ dirs: [LINKED], out: { "brew info --json=v2 model-svc": kegOnly([]) } });
    let unlinked = false;
    const exec = f.env.exec;
    f.env.exec = async (argv) => {
      const line = argv.join(" ");
      if (line === "brew unlink model-svc") unlinked = true;
      if (line === "brew link model-svc") {
        if (!unlinked) return { rc: 1, out: "", err: "is a symlink belonging to model-svc" };
        f.files.add(`${LINKED}/model-svc`);
      }
      return exec(argv);
    };
    const v = await relinkUpgraded(f.env, ["model-svc"], { brew: "brew" });
    expect(v.log).toContain("    (cleared a stale prefix symlink first)");
    expect(v.note).toBe("relinked after upgrade: model-svc");
  });
});

describe("caskRunning", () => {
  const ROOM = "/brew/Caskroom";
  const out = [lsofLine("11", `${ROOM}/gcloud-cli/5.0/google-cloud-sdk/bin/gcloud`), lsofLine("12", "/Applications/X.app/Contents/MacOS/X"), lsofLine("13", `${ROOM}/gcloud-cli-extra/1/bin/y`)].join("\n");
  test("a process mapping a file under the cask's Caskroom dir or its app is running it", () => {
    expect(caskRunning(out, ROOM, "gcloud-cli", [])).toEqual(["11"]);
    expect(caskRunning(out, ROOM, "x", ["/Applications/X.app"])).toEqual(["12"]);
  });
  test("a sibling cask sharing a name prefix, or nothing running, is not a match", () => {
    expect(caskRunning(out, ROOM, "gcloud", [])).toEqual([]);
    expect(caskRunning("", ROOM, "gcloud-cli", [])).toEqual([]);
  });
  test("an app with spaces in its path (lsof's NAME has spaces): running it", () => {
    const spaced = [lsofLine("21", "/Applications/My App.app/Contents/MacOS/My App"), lsofLine("22", "/Applications/Other.app/Contents/MacOS/Other")].join("\n");
    expect(caskRunning(spaced, ROOM, "my-app", ["/Applications/My App.app"])).toEqual(["21"]);
  });
  test("a Caskroom path with a space in it: running it", () => {
    expect(caskRunning(lsofLine("23", `${ROOM}/tool/1.0/Tool Helper.app/Contents/MacOS/helper`), ROOM, "tool", [])).toEqual(["23"]);
  });
  test("an app whose name only starts like another's (My.app vs My App.app): not a match (a pin: also so on base)", () => {
    expect(caskRunning(lsofLine("24", "/Applications/My App.app/Contents/MacOS/My App"), ROOM, "my", ["/Applications/My.app"])).toEqual([]);
  });
  test("an app root is a folder: /Applications/My.app does not match a running /Applications/My.app.old (a pin: also so on base)", () => {
    expect(caskRunning(lsofLine("25", "/Applications/My.app.old/Contents/MacOS/x"), ROOM, "my", ["/Applications/My.app"])).toEqual([]);
  });
  test("NAME keeps lsof's own spacing: two spaces are another folder than one", () => {
    const two = lsofLine("26", "/Applications/My  App.app/Contents/MacOS/x");
    expect(caskRunning(two, ROOM, "my-app", ["/Applications/My App.app"])).toEqual([]);
    expect(caskRunning(two, ROOM, "my-app", ["/Applications/My  App.app"])).toEqual(["26"]);
    expect(caskRunning(lsofLine("27", "/Applications/My App.app/Contents/MacOS/x"), ROOM, "my-app", ["/Applications/My App.app"])).toEqual(["27"]);
  });
  test("a row with fewer than nine fields keeps its last word (a pin: also so on base)", () => {
    expect(caskRunning(`x 28 u txt REG 1,4 1 /Applications/X.app/Contents/MacOS/X`, ROOM, "x", ["/Applications/X.app"])).toEqual(["28"]);
  });
});
