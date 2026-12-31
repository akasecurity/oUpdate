// `oupdate host --schedule`: the user-side command (what it refuses, what it writes, the one root command it prints) and the root scripts, run with /bin/sh
// against a fake launchctl, install, chown and plutil in temp folders. The real launchctl is never called; one real `plutil -lint` row runs where plutil exists.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSchedule } from "../src/apply/schedule-setting.ts";
import type { Exec, ExecResult } from "../src/apply/exec.ts";
import { parseHostCommand } from "../src/host/cli.ts";
import { launchdPlist, parseLaunchdArgs, type LaunchdArgs } from "../src/host/launchd.ts";
import { ROW_TIMEOUT_MS } from "./machine-speed.ts";
import {
  installScript, lineDiff, minutesApart, parseScheduleArgs, plistTimes, removeScript, rootCommand, scheduleMain, SCHEDULE_MARKER, SYSTEM_TOOLS,
  type ScheduleArgs, type ScheduleDeps, type Tools,
} from "../src/host/schedule.ts";

const base = mkdtempSync(join(tmpdir(), "oup-schedule-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let seq = 0;
const sha = (t: string) => createHash("sha256").update(t).digest("hex");

// ───────────────────────── the user-side command ─────────────────────────

const STATE = "/srv/svc/.oupdate/state";
const CONFIG = "/srv/svc/.config/oupdate/config.json";
const TARGET = "/Library/LaunchDaemons/org.example.oupdate.plist";
const ROOT = "/var/db/oupdate-schedule/org.example.oupdate";
const configText = (schedule?: Record<string, unknown>, apply: Record<string, unknown> = {}) =>
  JSON.stringify({ apply: { stateDir: STATE, logFile: "/srv/svc/.oupdate/logs/{date}.log", brew: "/opt/homebrew/bin/brew", npm: "/opt/homebrew/bin/npm", ...(schedule ? { schedule } : {}), ...apply } });

interface Rig {
  out: string[];
  files: Map<string, string>;
  written: string[];
  calls: string[][];
  jobs: Map<string, { path?: string; running?: boolean; unreadable?: boolean }>;
  made: string[];
  held: Set<string>;
  /** Labels print-disabled lists as disabled; null: print-disabled cannot be read. */
  disabled: Set<string> | null;
  uids: Map<string, string>;
  deps: ScheduleDeps;
}
/** A fake host: files in memory, launchd jobs in a map, a clock at 12:00 unless given. */
function rig(o: { schedule?: Record<string, unknown> | null; at?: [number, number]; config?: string; deps?: Partial<ScheduleDeps> } = {}): Rig {
  const files = new Map<string, string>([[CONFIG, o.config ?? configText(o.schedule === null ? undefined : (o.schedule ?? { at: "03:30", label: "org.example.oupdate" }))]]);
  const r: Rig = { out: [], files, written: [], calls: [], jobs: new Map(), made: [], held: new Set(), disabled: new Set(), uids: new Map(), deps: {} as ScheduleDeps };
  const exec: Exec = async (argv): Promise<ExecResult> => {
    r.calls.push(argv);
    if (argv[0] === "/bin/launchctl" && argv[1] === "print") {
      const label = argv[2]!.replace("system/", "");
      const j = r.jobs.get(label);
      if (!j) return { rc: 113, out: "", err: `Could not find service "${label}" in domain for system\n` };
      if (j.unreadable) return { rc: 1, out: "", err: "Operation not permitted while System Integrity Protection is engaged\n" };
      return { rc: 0, out: `system/${label} = {\n\tpath = ${j.path ?? `/Library/LaunchDaemons/${label}.plist`}\n\tstate = ${j.running ? "running" : "waiting"}\n}\n`, err: "" };
    }
    if (argv[0] === "/bin/launchctl" && argv[1] === "print-disabled") {
      if (r.disabled === null) return { rc: 1, out: "", err: "Operation not permitted\n" };
      return { rc: 0, out: `disabled services = {\n\t"org.example.decoy" => enabled\n${[...r.disabled].map((l) => `\t"${l}" => disabled\n`).join("")}}\n`, err: "" };
    }
    if (argv[0] === "/usr/bin/id") return { rc: 0, out: `${r.uids.get(argv[2]!) ?? "501"}\n`, err: "" };
    if (argv[0] === "/usr/bin/plutil") return { rc: 0, out: "OK\n", err: "" };
    throw new Error(`unexpected command ${argv.join(" ")}`);
  };
  r.deps = {
    exec,
    out: (l) => r.out.push(l),
    readText: (p) => r.files.get(p),
    writeText: (p, t) => {
      r.files.set(p, t);
      r.written.push(p);
    },
    mkdirp: (p) => void r.made.push(p),
    listDir: (p) => [...r.files.keys()].filter((k) => k.startsWith(`${p}/`)).map((k) => k.slice(p.length + 1)),
    removeFile: (p) => void r.files.delete(p),
    held: async (p) => r.held.has(p),
    now: () => new Date(2026, 11, 23, o.at?.[0] ?? 12, o.at?.[1] ?? 0),
    uid: () => 501,
    platform: "darwin",
    invoker: { username: "svc", homedir: "/srv/svc" },
    launchd: { which: () => "/opt/homebrew/bin/bun", executable: () => true, isFile: () => true, dir: "/srv/oupdate/src/host" },
    tmp: "/tmp",
    canMake: () => true,
    folder: () => ({ dir: true, uid: 501, mode: 0o40755 }),
    host: "testhost",
    ...o.deps,
  };
  return r;
}
const args = (a: Partial<ScheduleArgs> = {}): ScheduleArgs => ({ config: CONFIG, remove: false, dryRun: false, force: false, ...a });
const run = (r: Rig, a: Partial<ScheduleArgs> = {}) => scheduleMain(args(a), r.deps);
const wrote = (r: Rig) => r.written.filter((p) => p.startsWith(STATE));
const scheduleDir = `${STATE}/schedule`;

describe("scheduleMain: what it writes", () => {
  test("no schedule key: nothing is written or asked of the host", async () => {
    // Fails on: the `!a.remove && !sched` return.
    const r = rig({ schedule: null });
    expect(await run(r)).toBe(0);
    expect(r.out.join("\n")).toMatch(/no apply\.schedule in .*nothing to do/);
    expect(wrote(r)).toEqual([]);
    expect(r.calls).toEqual([]);
  });

  test("a fresh install writes the plist and the script, and prints one root command that carries the script's hash", async () => {
    // Fails on: `rootCommand` (the hash), or the plist hash inside the script.
    const r = rig();
    expect(await run(r)).toBe(0);
    expect(wrote(r)).toEqual([`${scheduleDir}/schedule.plist`, `${scheduleDir}/schedule.sh`]);
    const plist = r.files.get(`${scheduleDir}/schedule.plist`)!;
    const script = r.files.get(`${scheduleDir}/schedule.sh`)!;
    expect(script).toContain(`'${sha(plist)}'`);
    const cmd = r.out.find((l) => l.startsWith("--- run this"))!;
    expect(cmd).toContain(
      `sudo /bin/sh -c 'umask 077; /bin/mkdir -p ${ROOT} && /bin/cp ${scheduleDir}/schedule.sh ${ROOT}/schedule.sh && echo "${sha(script)}  ${ROOT}/schedule.sh" | /usr/bin/shasum -a 256 -c - && /bin/sh ${ROOT}/schedule.sh'`,
    );
    expect(r.out.filter((l) => l.startsWith("sudo ")).length + r.out.filter((l) => l.includes("\nsudo ")).length).toBe(1);
  });

  test("the plist carries the marker after the XML declaration and before the DOCTYPE, runs the config's time, and names the config", async () => {
    // Fails on: the marker splice in launchdPlist (a comment before the declaration is not valid XML), or the argv of the job.
    const r = rig();
    await run(r);
    const lines = r.files.get(`${scheduleDir}/schedule.plist`)!.split("\n");
    expect(lines[0]).toBe('<?xml version="1.0" encoding="UTF-8"?>');
    expect(lines[1]).toBe(`<!-- ${SCHEDULE_MARKER} -->`);
    expect(lines[2]).toStartWith("<!DOCTYPE plist");
    const text = lines.join("\n");
    expect(text).toContain("<string>org.example.oupdate</string>");
    expect(text).toMatch(/<key>Hour<\/key>\s*<integer>3<\/integer>\s*<key>Minute<\/key>\s*<integer>30<\/integer>/);
    expect(text).toContain(`<string>${CONFIG}</string>`);
    expect(text).toContain("<string>/srv/svc/.oupdate/logs/launchd-oupdate.log</string>");
  });

  test("the script holds nothing of the user's: no bun, no app tree", async () => {
    // Fails on: a script that runs or names the user's program.
    const r = rig();
    await run(r);
    const script = r.files.get(`${scheduleDir}/schedule.sh`)!;
    expect(script).not.toContain("/opt/homebrew/bin/bun");
    expect(script).not.toContain("/srv/oupdate");
    expect(script).not.toMatch(/\beval\b|\bsource\b|^\. /m);
    // The only sudo is root handing a folder to the job's own user.
    expect(script.match(/\/usr\/bin\/sudo/g)).toHaveLength(1);
    expect(script).toContain("/usr/bin/sudo -n -u 'svc' /bin/mkdir -p");
    expect(script.replace(/(echo|w=)\s*"[^"]*"/g, "")).not.toMatch(/chown|chmod/);
  });

  test("same bytes and loaded: nothing is written", async () => {
    // Fails on: the `same` test.
    const first = rig();
    await run(first);
    const plist = first.files.get(`${scheduleDir}/schedule.plist`)!;
    const r = rig();
    r.files.set(TARGET, plist);
    r.jobs.set("org.example.oupdate", { path: TARGET });
    expect(await run(r)).toBe(0);
    expect(wrote(r)).toEqual([]);
    expect(r.out.join("\n")).toContain("already in place");
  });

  test("same bytes but not loaded: the script is prepared (it bootstraps)", async () => {
    // Fails on: `mine.kind === "loaded"` in `same`.
    const first = rig();
    await run(first);
    const r = rig();
    r.files.set(TARGET, first.files.get(`${scheduleDir}/schedule.plist`)!);
    expect(await run(r)).toBe(0);
    expect(wrote(r)).toHaveLength(2);
  });

  test("a changed plist with the marker is replaced, and the script keeps the old one", async () => {
    // Fails on: the marker test.
    const r = rig();
    r.files.set(TARGET, `<?xml version="1.0"?>\n<!-- ${SCHEDULE_MARKER} -->\n<plist><dict><key>Hour</key><integer>1</integer></dict></plist>\n`);
    r.jobs.set("org.example.oupdate", { path: TARGET });
    expect(await run(r)).toBe(0);
    expect(r.files.get(`${scheduleDir}/schedule.sh`)).toContain("journal");
  });

  test("a changed plist without the marker is refused with a diff, and --force allows it", async () => {
    // Fails on: the marker check before the write.
    const r = rig();
    r.files.set(TARGET, "<plist>\n<dict>\n<key>Label</key>\n<string>mine</string>\n</dict>\n</plist>\n");
    expect(await run(r)).toBe(1);
    expect(r.out.join("\n")).toMatch(/was not written by oupdate host --schedule/);
    expect(r.out.join("\n")).toContain("- <string>mine</string>");
    expect(wrote(r)).toEqual([]);
    const f = rig();
    f.files.set(TARGET, r.files.get(TARGET)!);
    expect(await run(f, { force: true })).toBe(0);
    expect(wrote(f)).toHaveLength(2);
  });

  test("the label loaded from another file is refused, nothing is bootstrapped over it", async () => {
    // Fails on: the `mine.path !== target` refusal.
    const r = rig();
    r.jobs.set("org.example.oupdate", { path: "/srv/svc/Library/other.plist" });
    expect(await run(r)).toBe(1);
    expect(r.out.join("\n")).toContain("is loaded from /srv/svc/Library/other.plist");
    expect(wrote(r)).toEqual([]);
  });

  test("an unreadable launchctl print is a note, and the plan goes on", async () => {
    // Fails on: the `unreadable` branch.
    const r = rig();
    r.jobs.set("org.example.oupdate", { unreadable: true });
    expect(await run(r)).toBe(0);
    expect(r.out.join("\n")).toContain("cannot be read without root");
  });
});

describe("scheduleMain: refusals", () => {
  const none = (r: Rig) => expect(wrote(r)).toEqual([]);
  test("the label's own job is running", async () => {
    // Fails on: `mine.running` in the run-in-progress refusal.
    const r = rig();
    r.jobs.set("org.example.oupdate", { running: true, path: TARGET });
    expect(await run(r)).toBe(1);
    expect(r.out.join("\n")).toContain("a run is in progress");
    none(r);
  });
  test("an apply holds the brew marker", async () => {
    // Fails on: the `held(brewMarkerPath)` read.
    const r = rig();
    r.held.add(`${STATE}/brew-live.lock`);
    expect(await run(r)).toBe(1);
    expect(r.out.join("\n")).toContain("holds the brew marker");
    none(r);
  });
  test.each([
    ["within ten minutes before the new time", [3, 21], 1],
    ["within ten minutes after the new time", [3, 40], 1],
    ["eleven minutes after the new time", [3, 41], 0],
    ["eleven minutes before the new time", [3, 19], 0],
  ] as const)("the clock %s", async (_n, at, rc) => {
    // Fails on: NEAR_MINUTES or the `<=` in the near test.
    const r = rig({ at: [at[0], at[1]] });
    expect(await run(r)).toBe(rc);
    if (rc) none(r);
  });
  test("near the new time across midnight", async () => {
    // Fails on: `minutesApart` taking the short way round.
    const r = rig({ schedule: { at: "00:05", label: "org.example.oupdate" }, at: [23, 58] });
    expect(await run(r)).toBe(1);
  });
  test("near the time of the installed plist", async () => {
    // Fails on: `plistTimes(installed)` in the near list.
    const plist = (h: number, m: number) => `<!-- ${SCHEDULE_MARKER} -->\n<dict><key>Hour</key><integer>${h}</integer><key>Minute</key><integer>${m}</integer></dict>`;
    const a = rig({ at: [3, 5] });
    a.files.set(TARGET, plist(3, 0));
    expect(await run(a)).toBe(1);
    });
  test("every --launchd-plist refusal refuses here too", async () => {
    // Fails on: reusing parseLaunchdArgs.
    await expect(run(rig({ deps: { launchd: { which: () => "/opt/homebrew/bin/bun", executable: () => false, isFile: () => true, dir: "/srv/oupdate/src/host" } } }))).rejects.toThrow(/does not exist or is not executable/);
    await expect(run(rig({ deps: { launchd: { which: () => "/opt/homebrew/bin/bun", executable: () => true, isFile: () => false, dir: "/srv/oupdate/src/host" } } }))).rejects.toThrow(/no src\/cli\.ts/);
    await expect(run(rig({ deps: { launchd: { which: () => "/opt/homebrew/Cellar/bun/1.2.3/bin/bun", executable: () => true, isFile: () => true, dir: "/srv/oupdate/src/host" } } }))).rejects.toThrow(/Cellar keg/);
    await expect(run(rig({ schedule: { at: "03:30", label: "org.example.oupdate", user: "other" } }))).rejects.toThrow(/--home DIR for user other/);
    await expect(run(rig({ config: configText({ at: "03:30" }, { logFile: undefined }) }))).rejects.toThrow(/--stdout FILE/);
    // Fails on: the wrapper's last line.
    await expect(run(rig({ deps: { launchd: { which: () => "/opt/homebrew/Cellar/bun/1.2.3/bin/bun", executable: () => true, isFile: () => true, dir: "/srv/oupdate/src/host" } } }))).rejects.toThrow(/--schedule has no --bun or --stdout: put the bun you want first on PATH/);
  });
  test("a plist that does not lint writes nothing", async () => {
    // Fails on: the plutil -lint of the copy.
    const r = rig();
    const exec = r.deps.exec;
    r.deps.exec = async (argv, o) => (argv[0] === "/usr/bin/plutil" ? { rc: 1, out: "Invalid plist\n", err: "" } : exec(argv, o));
    await expect(run(r)).rejects.toThrow(/does not lint: Invalid plist/);
    none(r);
  });
  test("root, a non-Mac and an unreadable config are errors", async () => {
    // Fails on: the uid check (root would run oUpdate's own code), the platform check, the config read.
    await expect(run(rig({ deps: { uid: () => 0 } }))).rejects.toThrow(/never as root/);
    await expect(run(rig({ deps: { platform: "linux" } }))).rejects.toThrow(/macOS/);
    await expect(scheduleMain(args({ config: "/nowhere.json" }), rig().deps)).rejects.toThrow(/cannot read config/);
  });
  test("--remove refuses a state folder the root command cannot carry too", async () => {
    // Fails on: `need("apply.stateDir")`.
    await expect(run(rig({ config: configText({ at: "03:30" }, { stateDir: "/srv/svc/it's here" }) }), { remove: true })).rejects.toThrow(/cannot carry/);
  });
  test("a state folder the root command cannot carry is an error", async () => {
    // Fails on: `need(apply.stateDir)`.
    await expect(run(rig({ config: configText({ at: "03:30" }, { stateDir: "/srv/svc/it's here" }) }))).rejects.toThrow(/cannot carry/);
  });
});

describe("scheduleMain: the dry run", () => {
  test("writes nothing, prints the script, and says the real run would be allowed", async () => {
    // Fails on: the `a.dryRun` branch.
    const r = rig();
    expect(await run(r, { dryRun: true })).toBe(0);
    expect(wrote(r)).toEqual([]);
    expect(r.out.join("\n")).toContain("#!/bin/sh");
    expect(r.out.join("\n")).toContain("dry run: the real run would be allowed");
  });
  test("its exit code says the real run is refused", async () => {
    // Fails on: the refusal branch ending a dry run with 0.
    const r = rig({ at: [3, 28] });
    expect(await run(r, { dryRun: true })).toBe(1);
    expect(r.out.join("\n")).toContain("dry run: the real run would be refused");
  });
});

describe("scheduleMain: other jobs in the folder", () => {
  const DAEMONS = "/Library/LaunchDaemons";
  const applyPlist = (label: string, marked: boolean) => `<?xml version="1.0"?>\n${marked ? `<!-- ${SCHEDULE_MARKER} -->\n` : ""}<plist><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>/x/bun</string><string>/x/src/cli.ts</string><string>host</string><string>--apply</string></array></dict></plist>\n`;
  test("a plist this command wrote under another label is refused, with the way out named", async () => {
    // Fails on: the marker scan of the folder.
    const r = rig();
    r.files.set(`${DAEMONS}/org.example.first.plist`, applyPlist("org.example.first", true));
    expect(await run(r)).toBe(1);
    const out = r.out.join("\n");
    expect(out).toContain("org.example.first.plist was written by oupdate host --schedule under another label");
    expect(out).toContain("oupdate host --schedule --remove --label org.example.first");
    expect(wrote(r)).toEqual([]);
  });
  test("a loaded job that runs host --apply is refused and named, with the hand step", async () => {
    // Fails on: the host --apply test on unmarked plists.
    const r = rig();
    r.files.set(`${DAEMONS}/org.example.old.plist`, applyPlist("org.example.old", false));
    r.jobs.set("org.example.old", {});
    expect(await run(r)).toBe(1);
    expect(r.out.join("\n")).toContain("org.example.old.plist is loaded and runs host --apply");
    expect(r.out.join("\n")).toContain("sudo launchctl disable system/org.example.old, then sudo launchctl bootout system/org.example.old");
    expect(wrote(r)).toEqual([]);
  });
  test("a plist that runs host --apply, is not loaded and is disabled, and a loaded job that does something else, are left alone", async () => {
    // Fails on: the loaded and disabled tests.
    const r = rig();
    r.disabled!.add("org.example.off");
    r.files.set(`${DAEMONS}/org.example.off.plist`, applyPlist("org.example.off", false));
    r.files.set(`${DAEMONS}/org.example.other.plist`, "<plist><dict><key>Label</key><string>org.example.other</string><key>ProgramArguments</key><array><string>/bin/echo</string></array></dict></plist>");
    r.jobs.set("org.example.other", {});
    expect(await run(r)).toBe(0);
  });
  test("our own plist in the folder is not another job", async () => {
    // Fails on: the `n !== label.plist` filter.
    const first = rig();
    await run(first);
    const r = rig();
    r.files.set(TARGET, first.files.get(`${scheduleDir}/schedule.plist`)!);
    r.jobs.set("org.example.oupdate", { path: TARGET });
    expect(await run(r)).toBe(0);
  });
  test("the label's job loaded with its plist gone is refused, install and remove", async () => {
    // Fails on: the loaded-without-a-file refusal.
    const r = rig();
    r.jobs.set("org.example.oupdate", { path: TARGET });
    expect(await run(r)).toBe(1);
    expect(r.out.join("\n")).toContain("is loaded but");
    const q = rig();
    q.jobs.set("org.example.oupdate", { path: TARGET });
    expect(await run(q, { remove: true })).toBe(1);
  });
  test("a plist of the job's older form (bun started directly) differs: said with its diff, the new one is printed and not 'already in place'", async () => {
    // Fails on: the note for an installed plist that this command wrote and that differs (schedule.ts): the old form was taken for the current one or went unsaid.
    const first = rig();
    await run(first);
    const wanted = first.files.get(`${scheduleDir}/schedule.plist`)!;
    const old = wanted.replace(/    <string>\/bin\/sh<\/string>\n    <string>-c<\/string>\n    <string>[^\n]*<\/string>\n/, "");
    expect(old).not.toBe(wanted);
    const r = rig();
    r.files.set(TARGET, old);
    r.jobs.set("org.example.oupdate", { path: TARGET });
    expect(await run(r)).toBe(0);
    const text = r.out.join("\n");
    expect(text).toContain("differs from the plist this config describes");
    expect(text).toContain("+     <string>/bin/sh</string>");
    expect(text).not.toContain("already in place");
    expect(r.files.get(`${scheduleDir}/schedule.plist`)).toBe(wanted);
  });
  test("a plist that differs only in its time (05:10 installed, 10:05 wanted) names both times and never prints an empty diff", async () => {
    // Fails on: the `timeDiffers` part of the note and the `diff.length` guard (schedule.ts): lineDiff compares lines as a set, so the swapped hour and minute give no line, and the note said nothing about what differs.
    const other = rig({ schedule: { at: "05:10", label: "org.example.oupdate" } });
    await run(other);
    const installed = other.files.get(`${scheduleDir}/schedule.plist`)!;
    const r = rig({ schedule: { at: "10:05", label: "org.example.oupdate" } });
    r.files.set(TARGET, installed);
    r.jobs.set("org.example.oupdate", { path: TARGET });
    expect(await run(r)).toBe(0);
    expect(lineDiff(installed, r.files.get(`${scheduleDir}/schedule.plist`)!), "the premise: the two plists differ and the line diff is empty").toEqual([]);
    const note = r.out.find((l) => l.includes("differs from the plist this config describes"))!;
    expect(note).toContain("it runs at 05:10, the config says 10:05");
    expect(note).not.toContain("diff (");
    expect(note).not.toContain("script below");
  });
  test("a refused run says only that the plist differs, and does not promise a script", async () => {
    // Fails on: the words "the script below installs the new one" in the note (schedule.ts): the same run is refused and prints no script.
    const first = rig();
    await run(first);
    const wanted = first.files.get(`${scheduleDir}/schedule.plist`)!;
    const old = wanted.replace(/    <string>\/bin\/sh<\/string>\n    <string>-c<\/string>\n    <string>[^\n]*<\/string>\n/, "");
    const r = rig({ at: [3, 28] });
    r.files.set(TARGET, old);
    r.jobs.set("org.example.oupdate", { path: TARGET });
    expect(await run(r)).toBe(1);
    const text = r.out.join("\n");
    expect(text).toContain("differs from the plist this config describes");
    expect(text).toContain("diff (- installed, + new):");
    expect(text).not.toContain("script below");
  });
  test("a time that cannot be read from the installed plist is a note", async () => {
    // Fails on: the note.
    const r = rig();
    r.files.set(TARGET, `<!-- ${SCHEDULE_MARKER} -->\n<plist><dict><key>StartInterval</key><integer>3600</integer></dict></plist>`);
    expect(await run(r)).toBe(0);
    expect(r.out.join("\n")).toContain("the run time of the installed");
  });
  test("the log folder is made by the person when the job runs as them, and left to the root script for another account", async () => {
    // Fails on: the `jobUser === invoker` test.
    const a = rig();
    await run(a);
    expect(a.made).toContain("/srv/svc/.oupdate/logs");
    const b = rig({ schedule: { at: "03:30", label: "org.example.oupdate", user: "other" }, deps: { launchd: { which: () => "/opt/homebrew/bin/bun", executable: () => true, isFile: () => true, dir: "/srv/oupdate/src/host" } } });
    expect(await run(b, { home: "/srv/other" })).toBe(0);
    expect(b.made).toEqual([scheduleDir]);
  });
  test("apply.schedule.replaces is a load error that names the hand step", async () => {
    // Fails on: the replaces check in parseSchedule.
    await expect(run(rig({ schedule: { at: "03:30", label: "org.example.oupdate", replaces: ["org.example.old"] } }))).rejects.toThrow(/replaces is not in this version: turn the old job off by hand first \(sudo launchctl disable system\/<its label>, then sudo launchctl bootout/);
  });
});

describe("scheduleMain: --remove", () => {
  test("prepares remove.sh only, from the default label when the key is gone from the config", async () => {
    // Fails on: `a.label ?? sched?.label ?? DEFAULT_SCHEDULE_LABEL`.
    const r = rig({ schedule: null });
    r.files.set("/Library/LaunchDaemons/local.oupdate.apply.plist", `<!-- ${SCHEDULE_MARKER} -->\n<plist/>`);
    expect(await run(r, { remove: true })).toBe(0);
    expect(wrote(r)).toEqual([`${scheduleDir}/remove.sh`]);
    expect(r.files.get(`${scheduleDir}/remove.sh`)).toContain("L='local.oupdate.apply'");
  });
  test("--label names the job to remove", async () => {
    // Fails on: `a.label` taking second place to the config.
    const r = rig();
    r.files.set("/Library/LaunchDaemons/org.example.other.plist", `<!-- ${SCHEDULE_MARKER} -->\n<plist/>`);
    await run(r, { remove: true, label: "org.example.other" });
    expect(r.files.get(`${scheduleDir}/remove.sh`)).toContain("L='org.example.other'");
  });
  test("refuses a plist that is not ours, and a run in progress", async () => {
    // Fails on: the marker test on remove, or the running refusal.
    const a = rig();
    a.files.set(TARGET, "<plist>hand written</plist>");
    expect(await run(a, { remove: true })).toBe(1);
    expect(a.out.join("\n")).toContain("nothing is removed");
    const b = rig();
    b.jobs.set("org.example.oupdate", { running: true, path: TARGET });
    expect(await run(b, { remove: true })).toBe(1);
    expect(wrote(a)).toEqual([]);
    expect(wrote(b)).toEqual([]);
  });
  test("removing does not depend on the clock: it is refused only while a run is on", async () => {
    // Fails on: the near-time refusal applied to --remove.
    const r = rig({ at: [3, 30] });
    r.files.set(TARGET, `<!-- ${SCHEDULE_MARKER} -->\n<plist/>`);
    expect(await run(r, { remove: true })).toBe(0);
  });
  test("a label that was never there is said, not 'removed': the marked plists found are listed", async () => {
    // Fails on: the nothing-to-remove refusal.
    const r = rig({ schedule: null });
    r.files.set("/Library/LaunchDaemons/org.example.custom.plist", `<!-- ${SCHEDULE_MARKER} -->\n<plist/>`);
    expect(await run(r, { remove: true })).toBe(1);
    expect(r.out.join("\n")).toContain("there is no local.oupdate.apply to remove");
    expect(r.out.join("\n")).toContain("written by this command: org.example.custom (--remove --label <one of them>)");
    expect(wrote(r)).toEqual([]);
  });
});

describe("arguments and the setting", () => {
  test("parseScheduleArgs", () => {
    // Fails on: the flag table.
    expect(parseScheduleArgs(["--schedule"], "/c.json")).toEqual({ config: "/c.json", remove: false, dryRun: false, force: false });
    expect(parseScheduleArgs(["--schedule", "--remove", "--dry-run", "--config", "/x.json", "--label", "a.b"], "/c.json")).toMatchObject({ config: "/x.json", remove: true, dryRun: true, label: "a.b" });
    expect(() => parseScheduleArgs(["--schedule", "--label", "a.b"], "/c")).toThrow(/goes with --remove/);
    expect(() => parseScheduleArgs(["--schedule", "--remove", "--force"], "/c")).toThrow(/--force goes with the install/);
    expect(() => parseScheduleArgs(["--schedule", "--bogus"], "/c")).toThrow(/unknown flag --bogus/);
    expect(() => parseScheduleArgs(["--schedule", "--config"], "/c")).toThrow(/needs a value/);
    expect(() => parseScheduleArgs(["--schedule", "--remove", "--label", "a/b"], "/c")).toThrow(/letters, digits/);
  });
  test("host --schedule is one mode", () => {
    // Fails on: the mode list in parseHostCommand.
    expect(parseHostCommand(["--schedule", "--dry-run"])).toMatchObject({ mode: "schedule", args: { dryRun: true } });
    expect(() => parseHostCommand(["--schedule", "--apply"])).toThrow(/host takes one of/);
  });
  test("parseSchedule: the defaults and every refusal", () => {
    // Fails on: each check of parseSchedule.
    expect(parseSchedule(undefined, "apply.schedule")).toBeUndefined();
    expect(parseSchedule({ at: "03:30" }, "s")).toEqual({ at: "03:30", label: "local.oupdate.apply" });
    expect(parseSchedule({ at: "23:59", label: "a.b-c", user: "svc" }, "s")).toEqual({ at: "23:59", label: "a.b-c", user: "svc" });
    expect(() => parseSchedule({}, "s")).toThrow(/s\.at is required/);
    expect(() => parseSchedule({ at: "24:00" }, "s")).toThrow(/HH:MM/);
    expect(() => parseSchedule({ at: "3:30" }, "s")).toThrow(/HH:MM/);
    expect(() => parseSchedule({ at: "03:30", extra: 1 }, "s")).toThrow(/unknown key extra/);
    expect(() => parseSchedule({ at: "03:30", label: "a b" }, "s")).toThrow(/label takes letters/);
    expect(() => parseSchedule({ at: "03:30", user: "-x" }, "s")).toThrow(/user must be one account name/);
    expect(() => parseSchedule({ at: "03:30", replaces: [] }, "s")).toThrow(/replaces is not in this version/);
    // Fails on: LABEL_RE's first character.
    for (const bad of ["..", ".", ".x", "-x"]) expect(() => parseSchedule({ at: "03:30", label: bad }, "s")).toThrow(/a letter or digit first/);
    expect(parseSchedule({ at: "03:30", label: "a..b" }, "s")?.label).toBe("a..b");
    // Fails on: the root check.
    expect(() => parseSchedule({ at: "03:30", user: "root" }, "s")).toThrow(/user cannot be root/);
    expect(() => parseSchedule([], "s")).toThrow(/must be an object/);
  });
  test("plistTimes, minutesApart, lineDiff", () => {
    // Fails on: each helper.
    expect(plistTimes("<dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>5</integer></dict><dict><key>Minute</key><integer>1</integer><key>Hour</key><integer>20</integer></dict>")).toEqual([185, 1201]);
    expect(plistTimes(undefined)).toEqual([]);
    expect(minutesApart(5, 1435)).toBe(10);
    expect(minutesApart(0, 720)).toBe(720);
    expect(lineDiff("a\nb", "a\nc")).toEqual(["- b", "+ c"]);
    expect(lineDiff(Array.from({ length: 60 }, (_, i) => `o${i}`).join("\n"), "x").at(-1)).toMatch(/more lines/);
  });
  test("launchdPlist without a marker is the old text", () => {
    // Fails on: the marker splice leaking into --launchd-plist.
    const a = { label: "a.b", user: "u", hour: 1, minute: 2, home: "/h", bun: "/b", app: "/a", stdout: "/o.log", path: [] } as LaunchdArgs;
    expect(launchdPlist(a)).not.toContain("<!--");
    expect(launchdPlist(a, { marker: "m -- n" }).split("\n")[1]).toBe("<!-- m - - n -->");
  });
  test.skipIf(!existsSync("/usr/bin/plutil"))("a real plist with the marker lints with the real plutil", () => {
    // Fails on: a marker splice that makes the plist invalid.
    const a = { label: "a.b", user: "u", hour: 1, minute: 2, home: "/h", bun: "/b", app: "/a", stdout: "/o.log", path: [] } as LaunchdArgs;
    const f = join(base, `real-${++seq}.plist`);
    writeFileSync(f, launchdPlist(a, { marker: SCHEDULE_MARKER }));
    const r = Bun.spawnSync(["/usr/bin/plutil", "-lint", f]);
    expect(r.exitCode).toBe(0);
  });
  test("the printed root command runs the script it checked, and not a changed one", () => {
    // Fails on: the `shasum -c` leg.
    const dir = mkdtempSync(join(base, "rc-"));
    const script = join(dir, "x.sh");
    const body = `#!/bin/sh\n: > "${join(dir, "ran")}"\n`;
    writeFileSync(script, body);
    const cmd = rootCommand({ script, root: join(dir, "root"), name: "x.sh", scriptSha: sha(body) });
    expect(cmd.startsWith("sudo ")).toBe(true);
    const run = () => Bun.spawnSync(["/bin/sh", "-c", cmd.slice("sudo ".length)]);
    expect(run().exitCode).toBe(0);
    expect(existsSync(join(dir, "ran"))).toBe(true);
    rmSync(join(dir, "ran"));
    writeFileSync(script, `${body}: changed\n`);
    expect(run().exitCode).not.toBe(0);
    expect(existsSync(join(dir, "ran"))).toBe(false);
  });
});

// ───────────────────────── the root scripts, run with sh against fakes ─────────────────────────

// The fake launchctl is as strict as the real one where it matters here: a bootstrap of a disabled label fails, and so does one of a label that is
// already loaded (error 5); print-disabled prints every form the real one has (disabled/enabled on newer macOS, true/false on older).
// Mutating calls (and the install and plutil fakes) count as steps: with fake/killat = N the script is killed (signal in fake/killsig) before step 2N-1
// and after step 2N, so a kill lands between any two steps. A -9 before a step stops the step too.
const FAKE_STEPS = `
inject() { f="$FAKE/fail/$1"; [ -e "$f" ] || return 1; n=$(cat "$f"); if [ "$n" -le 1 ]; then rm -f "$f"; else echo $((n-1)) > "$f"; fi; return 0; }
tick() {
  n=$(cat "$FAKE/count" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$FAKE/count"
  if [ -e "$FAKE/killat" ] && [ "$(cat "$FAKE/killat")" = "$((($n+1)/2))" ]; then
    : > "$FAKE/fired"; echo "$n" > "$FAKE/firedn"; kill "-$(cat "$FAKE/killsig")" "$(cat "$FAKE/pid")"
    if [ "$(cat "$FAKE/killsig")" = 9 ] && [ $((n % 2)) = 1 ]; then exit 137; fi
  fi
  # With fake/killall every later step is hit by the same signal again (a second TERM while the script restores).
  if [ -e "$FAKE/killall" ] && [ -e "$FAKE/firedn" ] && [ "$n" -gt "$(cat "$FAKE/firedn")" ]; then s2=$(cat "$FAKE/killall"); kill "-\${s2:-$(cat "$FAKE/killsig")}" "$(cat "$FAKE/pid")"; fi
}
`;
const FAKE_LAUNCHCTL = `#!/bin/sh
F="$FAKE"
echo "launchctl $*" >> "$F/log"
${FAKE_STEPS}
verb=$1; shift
lab() { echo "\${1#system/}"; }
case "$verb" in
  print)
    l=$(lab "$1")
    if [ -e "$F/loaded/$l" ]; then
      echo "system/$l = {"; printf '\\tpath = %s\\n' "$(cat "$F/loaded/$l")"
      if [ -e "$F/running/$l" ]; then printf '\\tstate = running\\n'; else printf '\\tstate = waiting\\n'; fi
      echo "}"; exit 0
    fi
    echo "Could not find service \\"$l\\" in domain for system" >&2; exit 113;;
  print-disabled)
    if [ -e "$F/form" ]; then on=true; off=false; else on=disabled; off=enabled; fi
    echo "disabled services = {"
    printf '\\t"org.example.decoy" => %s\\n' "$on"
    for f in "$F"/disabled/*; do [ -e "$f" ] && printf '\\t"%s" => %s\\n' "\${f##*/}" "$on"; done
    for f in "$F"/enabled/*; do [ -e "$f" ] && printf '\\t"%s" => %s\\n' "\${f##*/}" "$off"; done
    echo "}"; exit 0;;
esac
tick
l=$(lab "$1")
case "$verb" in
  disable) inject "disable-$l" && exit 1; : > "$F/disabled/$l"; rm -f "$F/enabled/$l";;
  enable) inject "enable-$l" && exit 1; rm -f "$F/disabled/$l"; : > "$F/enabled/$l";;
  bootout) inject "bootout-$l" && exit 1; rm -f "$F/loaded/$l";;
  bootstrap)
    p=$2; l=$(basename "$p" .plist)
    inject "bootstrap-$l" && exit 1
    if [ -e "$F/disabled/$l" ]; then echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; fi
    if [ -e "$F/loaded/$l" ] || [ ! -e "$p" ]; then echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; fi
    if inject "noload-$l"; then tick; exit 0; fi
    printf '%s' "$p" > "$F/loaded/$l";;
esac
tick
exit 0
`;
const FAKE_INSTALL = `#!/bin/sh
echo "install $*" >> "$FAKE/log"
# The status folder's own call (-d -o USER -m MODE DIR): no step of the sweeps, and its own failure switch.
if [ "$1" = -d ]; then [ -e "$FAKE/fail/installdir" ] && exit 1; /bin/mkdir -p "$6" && /bin/chmod "$5" "$6"; exit; fi
${FAKE_STEPS}
tick
inject install && exit 1
shift 6
cp "$1" "$2"
tick
`;
const FAKE_PLUTIL = `#!/bin/sh
echo "plutil $*" >> "$FAKE/log"
${FAKE_STEPS}
tick
inject plutil && exit 1
tick
exit 0
`;
// sudo -n -u USER CMD...: the same program as the person who runs the test, which is the point (it never has more power than that).
const FAKE_SUDO = `#!/bin/sh
echo "sudo $*" >> "$FAKE/log"
${FAKE_STEPS}
inject sudo && exit 1
shift 3
exec "$@"
`;
// stat answers "<uid> <mode>" from fake/stat (root, 644 unless a test says otherwise); cp and mv are steps like the others.
const FAKE_STAT = `#!/bin/sh
echo "stat $*" >> "$FAKE/log"
if [ -e "$FAKE/stat" ]; then cat "$FAKE/stat"; else echo "0 644"; fi
`;
const FAKE_CP = `#!/bin/sh
echo "cp $*" >> "$FAKE/log"
${FAKE_STEPS}
tick
/bin/cp "$@" || exit 1
tick
`;
const FAKE_MV = FAKE_CP.replace('echo "cp $*"', 'echo "mv $*"').replace('/bin/cp "$@"', '/bin/mv "$@"');
const FAKE_RM = FAKE_CP.replace('echo "cp $*"', 'echo "rm $*"').replace('/bin/cp "$@"', '/bin/rm "$@"');
const FAKE_SLEEP = `#!/bin/sh
echo "sleep $*" >> "$FAKE/log"
`;

const L0 = "org.example.oupdate";
const OURS_OLD = `<!-- ${SCHEDULE_MARKER} -->\n<plist>old</plist>\n`;
const HAND = "<plist>hand written</plist>\n";
interface Box {
  dir: string;
  fake: string;
  daemons: string;
  root: string;
  state: string;
  stdout: string;
  target: string;
  tools: Tools;
  plist: string;
  load(label: string, path?: string): void;
  fail(key: string, times?: number): void;
  killAt(n: number, sig: 9 | "TERM" | "QUIT", again?: boolean | "TERM" | "QUIT" | "PIPE"): void;
  noKill(): void;
  /** What stat says of the plist: "<uid> <mode>". */
  stat(text: string): void;
  fired(): boolean;
  log(): string[];
  disabled(): string[];
  isLoaded(label: string): boolean;
  loadedFrom(label: string): string;
  put(path: string, text: string): void;
  runScript(text: string): { rc: number; err: string };
}
/** A host in a folder: a fake launchd, a daemons folder, a root folder and the state folder, each its own. */
function box(plist = `<!-- ${SCHEDULE_MARKER} -->\n<plist>new</plist>\n`): Box {
  const dir = join(base, `box${++seq}`);
  const fake = join(dir, "fake");
  for (const d of ["loaded", "running", "disabled", "enabled", "fail", "bin"]) mkdirSync(join(fake, d), { recursive: true });
  const bin = (n: string, t: string) => {
    writeFileSync(join(fake, "bin", n), t);
    chmodSync(join(fake, "bin", n), 0o755);
    return join(fake, "bin", n);
  };
  const tools: Tools = { launchctl: bin("launchctl", FAKE_LAUNCHCTL), install: bin("install", FAKE_INSTALL), plutil: bin("plutil", FAKE_PLUTIL), sudo: bin("sudo", FAKE_SUDO), sleep: bin("sleep", FAKE_SLEEP), stat: bin("stat", FAKE_STAT), cp: bin("cp", FAKE_CP), mv: bin("mv", FAKE_MV), rm: bin("rm", FAKE_RM) };
  const daemons = join(dir, "daemons");
  const state = join(dir, "state", "schedule");
  mkdirSync(daemons, { recursive: true });
  mkdirSync(state, { recursive: true });
  mkdirSync(join(dir, "root"), { recursive: true });
  writeFileSync(join(state, "schedule.plist"), plist);
  const b: Box = {
    dir, fake, daemons, root: join(dir, "root", L0), state, stdout: join(dir, "logs"), target: join(daemons, `${L0}.plist`), tools, plist,
    load: (label, path) => writeFileSync(join(fake, "loaded", label), path ?? join(daemons, `${label}.plist`)),
    fail: (key, times = 1) => writeFileSync(join(fake, "fail", key), String(times)),
    killAt: (n, sig, again = false) => {
      writeFileSync(join(fake, "killat"), String(n));
      writeFileSync(join(fake, "killsig"), String(sig));
      for (const x of ["fired", "firedn", "count", "killall"]) rmSync(join(fake, x), { force: true });
      if (again) writeFileSync(join(fake, "killall"), again === true ? "" : again);
    },
    stat: (text) => writeFileSync(join(fake, "stat"), text),
    noKill: () => rmSync(join(fake, "killat"), { force: true }),
    fired: () => existsSync(join(fake, "fired")),
    log: () => (existsSync(join(fake, "log")) ? readFileSync(join(fake, "log"), "utf8").split("\n").filter(Boolean) : []),
    disabled: () => readdirSync(join(fake, "disabled")),
    isLoaded: (label) => existsSync(join(fake, "loaded", label)),
    loadedFrom: (label) => readFileSync(join(fake, "loaded", label), "utf8"),
    put: (path, text) => writeFileSync(path, text),
    runScript(text) {
      const f = join(dir, `script${++seq}.sh`);
      writeFileSync(f, text);
      // The script's own pid is written first, so a fake can kill exactly it.
      const r = Bun.spawnSync(["/bin/sh", "-c", 'echo $$ > "$FAKE/pid"; exec /bin/sh "$0"', f], { env: { PATH: "/usr/bin:/bin", FAKE: fake } });
      return { rc: r.exitCode ?? 128 + 9, err: r.stderr.toString() };
    },
  };
  return b;
}
const installText = (b: Box, over: { plistSha?: string; user?: string } = {}) =>
  installScript({ label: L0, user: over.user ?? "svc", root: b.root, target: b.target, state: b.state, plistSha: over.plistSha ?? sha(b.plist), stdoutDir: b.stdout, statusDir: join(b.dir, "status"), tools: b.tools });
const removeText = (b: Box) => removeScript({ label: L0, root: b.root, target: b.target, tools: b.tools });
/** The steps a sweep cuts at, in PARTS tests: part k takes steps k + 1, k + 1 + PARTS, ... so a busy machine finishes each part inside its limit. Counts the parts add to are summed in one last test. */
const PARTS = 3;
// EFF-99: titles of rows dropped as proven redundant (each is covered by a kept row of the same state, seen red with the same fault). A parts() title drops all its parts and its count row.
const DROPPED = new Set<string>([
  "a fresh host: a failure at the bootout of the loaded job puts everything back",
  "ours, not loaded: a failure at the bootout of the loaded job puts everything back",
  "a fresh host: a QUIT at any step goes through the failure path: the old state is back and the record is gone",
  "ours, loaded and disabled: a QUIT at any step goes through the failure path: the old state is back and the record is gone",
  "ours, not loaded: a QUIT at any step goes through the failure path: the old state is back and the record is gone",
  "a hand-written job, loaded: a QUIT at any step goes through the failure path: the old state is back and the record is gone",
  "ours, loaded: a QUIT at any step of --remove leaves the job as it was",
  "ours, loaded and disabled: a hard kill between any two steps, then --remove again, ends as an uninterrupted --remove",
  "install on a loaded job, QUIT twice",
  "ours, loaded: a hard kill at any step, then a run that fails, goes back to the state before the first run",
  "ours, loaded: a TERM at any step goes through the failure path: the old state is back and the record is gone",
  "install > a plain file of root with mode 0 644 is read and goes on",
  "--remove > a plain file of root with mode 0 644 is read and goes on",
  "install on a loaded job",
  "a fresh host: a failure at the enable of a disabled label puts everything back",
  "a fresh host: a failure at the lint puts everything back",
  "a fresh host: a failure at the bootstrap puts everything back",
  "ours, loaded and disabled: a failure at the bootout of the loaded job puts everything back",
  "ours, loaded and disabled: a failure at the enable of a disabled label puts everything back",
  "ours, loaded and disabled: a failure at the install of the new plist puts everything back",
  "ours, loaded and disabled: a failure at the lint puts everything back",
  "ours, loaded and disabled: a failure at the bootstrap puts everything back",
  "ours, not loaded: a failure at the enable of a disabled label puts everything back",
  "ours, not loaded: a failure at the install of the new plist puts everything back",
  "ours, not loaded: a failure at the lint puts everything back",
  "ours, not loaded: a failure at the bootstrap puts everything back",
  "a hand-written job, loaded: a failure at the bootout of the loaded job puts everything back",
  "a hand-written job, loaded: a failure at the enable of a disabled label puts everything back",
  "a hand-written job, loaded: a failure at the install of the new plist puts everything back",
  "a hand-written job, loaded: a failure at the lint puts everything back",
  "a hand-written job, loaded: a failure at the bootstrap puts everything back",
  "a fresh host: a bootstrap that exits 0 and leaves no job loaded is a failure that puts everything back",
  "ours, loaded and disabled: a bootstrap that exits 0 and leaves no job loaded is a failure that puts everything back",
  "ours, not loaded: a bootstrap that exits 0 and leaves no job loaded is a failure that puts everything back",
  "a hand-written job, loaded: a bootstrap that exits 0 and leaves no job loaded is a failure that puts everything back",
  "ours, loaded: a TERM at any step of --remove leaves the job as it was",
  "--remove > a link to nothing: it stops, says what is wrong and what to do, and changes nothing",
  "--remove > a folder: it stops, says what is wrong and what to do, and changes nothing",
  "--remove > a file of another owner: it stops, says what is wrong and what to do, and changes nothing",
  "--remove > a file its group can write: it stops, says what is wrong and what to do, and changes nothing",
  "--remove > a file others can write: it stops, says what is wrong and what to do, and changes nothing",
]);
const dropped = (title: string): boolean => DROPPED.has(title);
type Acc = { reached: number; afterRecord: number; inside: number; leaving: number };
function parts(title: string, body: (part: number, acc: Acc) => void | Promise<void>, ms = ROW_TIMEOUT_MS, check?: (acc: Acc) => void): void {
  if (dropped(title)) return;
  const acc: Acc = { reached: 0, afterRecord: 0, inside: 0, leaving: 0 };
  for (let k = 0; k < PARTS; k++) test(`${title} [part ${k + 1} of ${PARTS}]`, () => body(k, acc), ms);
  if (check) test(`${title}: counted over all its parts`, () => check(acc));
}
const go = (b: Box, over: { plistSha?: string; user?: string } = {}) => b.runScript(installText(b, over));
// The printed root command makes the root folder before it runs the script.
const goRemove = (b: Box) => (mkdirSync(b.root, { recursive: true }), b.runScript(removeText(b)));
const names = (l: string[], verb: string) => l.filter((x) => x.startsWith(`launchctl ${verb}`));
/** Everything a person could see of the label: the plist, whether it is loaded and from where, whether it is disabled, and what the script leaves behind. */
const snap = (b: Box) => ({
  plist: existsSync(b.target) ? readFileSync(b.target, "utf8") : null,
  // The path is in the box's own folder: "target" when it is the label's plist, so snapshots of two boxes compare.
  loaded: b.isLoaded(L0) ? (b.loadedFrom(L0) === b.target ? "target" : b.loadedFrom(L0)) : null,
  disabled: b.disabled().includes(L0),
  journal: existsSync(join(b.root, "journal")),
  leftover: existsSync(`${b.target}.new`) || existsSync(join(b.root, "journal.new")) || existsSync(join(b.root, "journal.done")),
});

type Prep = (b: Box) => void;
const STATES: [string, Prep][] = [
  ["a fresh host", () => undefined],
  ["ours, loaded", (b) => { b.put(b.target, OURS_OLD); b.load(L0); }],
  ["ours, loaded and disabled", (b) => { b.put(b.target, OURS_OLD); b.load(L0); b.put(join(b.fake, "disabled", L0), ""); }],
  ["ours, not loaded", (b) => b.put(b.target, OURS_OLD)],
  ["a hand-written job, loaded", (b) => { b.put(b.target, HAND); b.load(L0); }],
];
const fresh = (prep: Prep, over?: (b: Box) => void) => {
  const b = box();
  prep(b);
  over?.(b);
  return b;
};

describe("the install script", () => {
  test("a fresh install: the plist is in place and loaded, the folder is made as the job's user, nothing is chowned, nothing is left behind", () => {
    // Fails on: any step of the main sequence (copy, install, mv, bootstrap, the loaded check) or the folder step.
    const b = box();
    const r = go(b);
    expect(r.err).toBe("");
    expect(r.rc).toBe(0);
    expect(readFileSync(b.target, "utf8")).toBe(b.plist);
    expect(b.loadedFrom(L0)).toBe(b.target);
    expect(b.log()).toContain(`sudo -n -u svc /bin/mkdir -p ${b.stdout}`);
    expect(b.log().filter((x) => /chown|chmod/.test(x))).toEqual([]);
    expect(existsSync(b.stdout)).toBe(true);
    expect(snap(b)).toMatchObject({ journal: false, leftover: false });
    expect(existsSync(join(b.root, "new.plist"))).toBe(false);
  });

  test("the status folder is made for the job's user with mode 0755", () => {
    // Fails on: the `install -d` line of the status folder.
    const b = box();
    expect(go(b).rc).toBe(0);
    expect(b.log()).toContain(`install -d -o svc -m 755 ${join(b.dir, "status")}`);
    expect(statSync(join(b.dir, "status")).mode & 0o777).toBe(0o755);
  });

  test("a link at the status folder is refused and nothing changes", () => {
    // Fails on: the `-L "$F"` line.
    const b = box();
    mkdirSync(join(b.dir, "elsewhere"));
    symlinkSync(join(b.dir, "elsewhere"), join(b.dir, "status"));
    const r = go(b);
    expect(r.rc).toBe(1);
    expect(r.err).toContain(`${join(b.dir, "status")} is a link; nothing changed`);
    expect(existsSync(b.target)).toBe(false);
    expect(b.log().filter((x) => x.startsWith("install"))).toEqual([]);
    expect(existsSync(join(b.root, "new.plist"))).toBe(false);
  });

  test("a status folder that cannot be made stops the script before the job is touched", () => {
    // Fails on: the `|| { ...; exit 1; }` of the install -d line.
    const b = box();
    b.fail("installdir");
    const r = go(b);
    expect(r.rc).toBe(1);
    expect(r.err).toContain("could not make the folder");
    // The next step, the log folder, is not reached.
    expect(b.log().filter((x) => x.startsWith("sudo"))).toEqual([]);
    expect(existsSync(b.target)).toBe(false);
    expect(names(b.log(), "bootstrap")).toEqual([]);
  });

  test("a plist whose hash differs from the script's stops it before any change, and its copy is removed", () => {
    // Fails on: the sha256 compare line.
    const b = box();
    const r = go(b, { plistSha: "0".repeat(64) });
    expect(r.rc).toBe(1);
    expect(r.err).toContain("not the one that was printed");
    expect(existsSync(b.target)).toBe(false);
    expect(names(b.log(), "bootstrap")).toEqual([]);
    expect(existsSync(join(b.root, "new.plist"))).toBe(false);
  });

  test("the label running stops it, nothing changed", () => {
    // Fails on: `idle "$L"` in the script.
    const b = fresh(STATES[1]![1], (x) => x.put(join(x.fake, "running", L0), ""));
    const before = snap(b);
    const r = go(b);
    expect(r.rc).toBe(1);
    expect(r.err).toContain("is running; nothing changed");
    expect(snap(b)).toEqual(before);
    expect(existsSync(join(b.root, "journal"))).toBe(false);
  });

  test("the label loaded from another file, or loaded with its plist gone, stops it", () => {
    // Fails on: the two checks at the top of the prelude.
    const a = box();
    a.put(a.target, OURS_OLD);
    a.load(L0, "/srv/svc/Library/other.plist");
    expect(go(a).err).toContain("is loaded from /srv/svc/Library/other.plist");
    expect(names(a.log(), "boot")).toEqual([]);
    const b = box();
    b.load(L0);
    const r = go(b);
    expect(r.rc).toBe(1);
    expect(r.err).toContain("is loaded but");
    expect(names(b.log(), "boot")).toEqual([]);
  });

  test("a folder the job's user cannot make stops it with a clear text, nothing changed", () => {
    // Fails on: the `|| { echo ...; exit 1 }` after the sudo step.
    const b = box();
    b.fail("sudo");
    const r = go(b);
    expect(r.rc).toBe(1);
    expect(r.err).toContain(`could not make ${b.stdout} as svc; make it by hand`);
    expect(snap(b)).toEqual({ plist: null, loaded: null, disabled: false, journal: false, leftover: false });
  });

  test("a folder that is there is not touched: no sudo, no chown, and a link in its path is not followed by root", () => {
    // Fails on: the `[ ! -d "$D" ]` test.
    const b = box();
    const outside = join(b.dir, "outside");
    mkdirSync(join(outside, "logs"), { recursive: true });
    symlinkSync(outside, join(b.dir, "link"));
    const same = box();
    const modeBefore = statSync(join(outside, "logs")).mode;
    const text = installScript({ label: L0, user: "svc", root: b.root, target: b.target, state: b.state, plistSha: sha(b.plist), stdoutDir: join(b.dir, "link", "logs"), statusDir: join(b.dir, "status"), tools: b.tools });
    expect(b.runScript(text).rc).toBe(0);
    expect(b.log().filter((x) => x.startsWith("sudo"))).toEqual([]);
    expect(b.log().filter((x) => /chown|chmod/.test(x))).toEqual([]);
    expect(statSync(join(outside, "logs")).mode).toBe(modeBefore);
    void same;
  });

  test("a label that is loaded and disabled is enabled for the bootstrap, and is installed", () => {
    // Fails on: the `enable` step.
    const b = fresh(STATES[2]![1]);
    const r = go(b);
    expect(r.err).toBe("");
    expect(r.rc).toBe(0);
    expect(b.loadedFrom(L0)).toBe(b.target);
    expect(b.disabled()).not.toContain(L0);
    expect(readFileSync(b.target, "utf8")).toBe(b.plist);
  });

  test.each([["disabled/enabled", false], ["true/false", true]] as const)("print-disabled in the %s form is read", (_n, tf) => {
    // Fails on: the regex of `disabled()` for one of the forms.
    const b = fresh(STATES[2]![1], (x) => tf && x.put(join(x.fake, "form"), ""));
    expect(go(b).rc).toBe(0);
    expect(names(b.log(), "enable")).toEqual([`launchctl enable system/${L0}`]);
    // A label shown as enabled is enabled once more: the enable comes before every bootstrap.
    const c = fresh(STATES[1]![1], (x) => { tf && x.put(join(x.fake, "form"), ""); x.put(join(x.fake, "enabled", L0), ""); });
    expect(go(c).rc).toBe(0);
    expect(names(c.log(), "enable")).toEqual([`launchctl enable system/${L0}`]);
    // The record holds that the label was disabled: a run that fails puts the disable back.
    const d = fresh(STATES[2]![1], (x) => tf && x.put(join(x.fake, "form"), ""));
    d.fail("plutil");
    expect(go(d).rc).toBe(1);
    expect(d.disabled()).toContain(L0);
  });

  test("a bootstrap that fails with 5 right after the bootout is tried again and succeeds", () => {
    // Fails on: the retry in `boot`.
    const b = fresh(STATES[1]![1]);
    b.fail(`bootstrap-${L0}`, 2);
    const r = go(b);
    expect(r.rc).toBe(0);
    expect(names(b.log(), "bootstrap")).toHaveLength(3);
    expect(b.log().filter((x) => x === "sleep 1")).toHaveLength(2);
    expect(readFileSync(b.target, "utf8")).toBe(b.plist);
  });

  // Every step that can fail, on each state the host can be in: the host ends as it was before, and the record is gone.
  const steps: [string, string, boolean][] = [
    ["the bootout of the loaded job", `bootout-${L0}`, true],
    ["the enable of a disabled label", `enable-${L0}`, true],
    ["the install of the new plist", "install", false],
    ["the lint", "plutil", false],
    ["the bootstrap", `bootstrap-${L0}`, false],
  ];
  for (const [state, prep] of STATES) {
    test.each(steps.filter(([n]) => !dropped(`${state}: a failure at ${n} puts everything back`)))(`${state}: a failure at %s puts everything back`, (_n, key) => {
      // Fails on: the matching `|| fail` of the install script, or `put_back`.
      const b = fresh(prep);
      const before = snap(b);
      b.fail(key, key.startsWith("bootstrap") ? 4 : 1);
      const r = go(b);
      const reached = b.log().some((x) => (key === "install" ? x.startsWith("install ") : key === "plutil" ? x.startsWith("plutil") : x.startsWith(`launchctl ${key.split("-")[0]} `)));
      if (!reached) {
        // The step does not exist on this state (no loaded job to boot out, no disabled label to enable): the run goes through.
        expect(r.rc).toBe(0);
        return;
      }
      expect(r.rc).toBe(1);
      expect(snap(b)).toEqual(before);
      expect(r.err).not.toContain("NO update job");
    });
  }

  test("the restore's own bootstrap fails too: it is tried again, and when no job comes back the last line says so with what to run, and the record is kept", () => {
    // Fails on: `if [ -e "$1/loaded" ]; then boot || b=1; fi` in `put_back`.
    const b = fresh(STATES[1]![1]);
    b.fail(`bootstrap-${L0}`, 99);
    const r = go(b);
    expect(r.rc).toBe(1);
    expect(b.isLoaded(L0)).toBe(false);
    const lines = r.err.trim().split("\n");
    expect(lines.at(-1)).toContain("NO update job is loaded");
    expect(r.err).toContain("the old state is not completely back; its record is kept in");
    expect(r.err).toContain(`NO update job is loaded. To load it: sudo ${b.tools.launchctl} enable system/${L0}; sudo ${b.tools.launchctl} bootstrap system ${b.target}`);
    expect(existsSync(join(b.root, "journal", "plist"))).toBe(true);
  });

  test("a restore whose bootstrap exits 0 and loads nothing is not a job that came back: the record is kept and the last line says no job is loaded", () => {
    // Fails on: the check at the end of `put_back`.
    const b = fresh(STATES[1]![1]);
    b.fail(`noload-${L0}`, 2);
    const r = go(b);
    expect(r.rc).toBe(1);
    expect(b.isLoaded(L0)).toBe(false);
    expect(existsSync(join(b.root, "journal"))).toBe(true);
    expect(r.err.trim().split("\n").at(-1)).toContain("NO update job is loaded");
  });

  test("the restore's bootstrap is tried again and comes back on its third try: no complaint", () => {
    // Fails on: the retry inside `put_back`.
    const b = fresh(STATES[1]![1]);
    const before = snap(b);
    b.fail(`bootstrap-${L0}`, 6);
    const r = go(b);
    expect(r.rc).toBe(1);
    expect(snap(b)).toEqual(before);
    expect(r.err).not.toContain("NO update job");
  });

  test("a label that was loaded and disabled is disabled again after a failure, and still loaded (the put-back enables it only to bootstrap)", () => {
    // Fails on: the enable-bootstrap-disable order in `put_back`.
    const b = fresh(STATES[2]![1]);
    b.fail("plutil");
    expect(go(b).rc).toBe(1);
    expect(snap(b)).toMatchObject({ loaded: "target", disabled: true, plist: OURS_OLD });
    expect(b.log().indexOf(`launchctl disable system/${L0}`)).toBeGreaterThan(b.log().lastIndexOf(`launchctl bootstrap system ${b.target}`));
  });

  test("a run that was cut off hard leaves a record; the next run keeps it, so a failure of that run goes back to the first state, not the half state", () => {
    // Fails on: the `[ -e "$R/journal" ]` guard in `keep`.
    const b = fresh(STATES[1]![1]);
    b.killAt(4, 9);
    go(b);
    expect(b.fired()).toBe(true);
    const half = snap(b);
    expect(half.journal).toBe(true);
    expect(half.plist === OURS_OLD && half.loaded === "target").toBe(false); // the first run had changed something
    b.noKill();
    b.fail(`bootstrap-${L0}`, 4);
    const r = go(b);
    expect(r.rc).toBe(1);
    expect(snap(b)).toEqual({ plist: OURS_OLD, loaded: "target", disabled: false, journal: false, leftover: false });
  });

  test("a record that is found is left alone: a run cut off after it holds the record's two files and nothing else", () => {
    // Fails on: the `[ -e "$R/journal" ]` early return in `keep`.
    const b = fresh(STATES[1]![1]);
    mkdirSync(join(b.root, "journal"), { recursive: true });
    writeFileSync(join(b.root, "journal", "plist"), "<plist>first</plist>\n");
    writeFileSync(join(b.root, "journal", "loaded"), "");
    b.killAt(3, 9);
    go(b);
    expect(b.fired()).toBe(true);
    expect(readdirSync(join(b.root, "journal")).sort()).toEqual(["loaded", "plist"]);
    expect(readFileSync(join(b.root, "journal", "plist"), "utf8")).toBe("<plist>first</plist>\n");
    expect(existsSync(join(b.root, "journal.new"))).toBe(false);
  });

  const KEPT = "<plist>first original</plist>\n";
  const withOriginal = (b: Box, text: string) => {
    mkdirSync(join(b.root, "original"), { recursive: true });
    writeFileSync(join(b.root, "original", "plist"), text);
  };
  test("an original is already kept and another plist stands there now: it stops before any change, both files as they were", () => {
    // Fails on: the `! /usr/bin/cmp -s "$T" "$R/original/plist"` test before `keep`.
    const b = fresh(STATES[4]![1]);
    withOriginal(b, KEPT);
    const before = snap(b);
    const r = go(b);
    expect(r.rc).toBe(1);
    expect(r.err).toContain("look at");
    expect(r.err).toContain("move it out of");
    expect(r.err).toContain(", then run the command again; nothing changed");
    expect(snap(b)).toEqual(before);
    expect(readFileSync(join(b.root, "original", "plist"), "utf8")).toBe(KEPT);
    expect(readdirSync(join(b.root, "original"))).toEqual(["plist"]);
    expect(b.log().filter((x) => /^launchctl (bootout|bootstrap|enable|disable)|^install|^mv|^cp|^sudo/.test(x))).toEqual([]);
  });
  test("the plist there is the kept original: the run goes on and the original stays as it is", () => {
    // Fails on: the `cmp -s` test before `keep` refusing a plist that equals the original.
    const b = fresh(STATES[4]![1]);
    withOriginal(b, HAND);
    expect(go(b).rc).toBe(0);
    expect(readFileSync(join(b.root, "original", "plist"), "utf8")).toBe(HAND);
    expect(readdirSync(join(b.root, "original"))).toEqual(["plist"]);
    expect(existsSync(join(b.root, "original.new"))).toBe(false);
  });
  test("a record is found: the check of the kept original is not made, the run goes on with the record and the original stays", () => {
    // Fails on: the `[ ! -e "$R/journal" ]` part of the test before `keep`.
    const b = fresh(STATES[4]![1]);
    withOriginal(b, KEPT);
    mkdirSync(join(b.root, "journal"), { recursive: true });
    writeFileSync(join(b.root, "journal", "plist"), HAND);
    writeFileSync(join(b.root, "journal", "loaded"), "");
    expect(go(b).rc).toBe(0);
    expect(readFileSync(join(b.root, "original", "plist"), "utf8")).toBe(KEPT);
    expect(readdirSync(join(b.root, "original"))).toEqual(["plist"]);
    expect(existsSync(join(b.root, "original.new"))).toBe(false);
  });
  test("an original is kept and no plist stands at the target: the check is not made, the install goes on and the original stays", () => {
    // Fails on: the `[ -e "$T" ]` part of the test before `keep`.
    const b = fresh(STATES[0]![1]);
    withOriginal(b, KEPT);
    expect(go(b).rc).toBe(0);
    expect(readFileSync(b.target, "utf8")).toBe(b.plist);
    expect(readFileSync(join(b.root, "original", "plist"), "utf8")).toBe(KEPT);
  });
  parts("an original made by a run is gone when a signal comes at any step of the run and the failure puts everything back", (part, acc) => {
    // Fails on: the `made=1` that comes before the `mv` of the original.
    for (let n = 1 + part; n < 100; n += PARTS) {
      const b = fresh(STATES[4]![1]);
      b.killAt(n, "TERM");
      const r = go(b);
      if (!b.fired()) break;
      acc.reached++;
      if (r.rc === 0) continue;
      expect([n, existsSync(join(b.root, "original")), existsSync(join(b.root, "original.new"))]).toEqual([n, false, false]);
    }
  }, ROW_TIMEOUT_MS, (acc) => expect(acc.reached).toBeGreaterThan(4));

  for (const [state, prep] of STATES) {
    if (dropped(`${state}: a bootstrap that exits 0 and leaves no job loaded is a failure that puts everything back`)) continue;
    test(`${state}: a bootstrap that exits 0 and leaves no job loaded is a failure that puts everything back`, () => {
      // Fails on: the `loaded "$L" || fail` check after the bootstrap in the install script.
      const b = fresh(prep);
      const before = snap(b);
      b.fail(`noload-${L0}`, 1);
      const r = go(b);
      expect(r.rc).toBe(1);
      expect(r.err).toContain("is not loaded after the bootstrap");
      expect(snap(b)).toEqual(before);
    });
  }

  test("a plist that is not ours is kept once as the original, and a later install does not replace the original with ours", () => {
    // Fails on: `keep`'s original step (--remove had nothing to put back), or its `[ ! -e "$R/original" ]` guard.
    const b = fresh(STATES[4]![1]);
    expect(go(b).rc).toBe(0);
    expect(readFileSync(join(b.root, "original", "plist"), "utf8")).toBe(HAND);
    expect(existsSync(join(b.root, "original", "loaded"))).toBe(true);
    expect(go(b).rc).toBe(0);
    expect(readFileSync(join(b.root, "original", "plist"), "utf8")).toBe(HAND);
  });

  test("a plist of ours is not kept as an original", () => {
    // Fails on: the marker test in `keep`.
    const b = fresh(STATES[1]![1]);
    expect(go(b).rc).toBe(0);
    expect(existsSync(join(b.root, "original"))).toBe(false);
  });

  for (const [state, prep] of STATES) {
    parts(`${state}: a hard kill between any two steps, then a clean run, ends as an uninterrupted run does`, (part) => {
      // Fails on: the record and the retry of the script.
      const ref = fresh(prep);
      expect(go(ref).rc).toBe(0);
      const want = snap(ref);
      for (let n = 1 + part; n < 100; n += PARTS) {
        const b = fresh(prep);
        b.killAt(n, 9);
        go(b);
        if (!b.fired()) {
          expect(n).toBeGreaterThan(2);
          expect(snap(b)).toEqual(want);
          return;
        }
        b.noKill();
        const r = go(b);
        expect([n, r.rc, snap(b)]).toEqual([n, 0, want]);
      }
      throw new Error("the sweep never reached the end of the script");
    }, ROW_TIMEOUT_MS);

    parts(`${state}: a hard kill at any step, then a run that fails, goes back to the state before the first run`, (part) => {
      // Fails on: the record being read by the second run's restore.
      const before = snap(fresh(prep));
      const ref = fresh(prep);
      go(ref);
      const done = { ...snap(ref), journal: false, leftover: false };
      for (let n = 1 + part; n < 100; n += PARTS) {
        const b = fresh(prep);
        b.killAt(n, 9);
        go(b);
        if (!b.fired()) return;
        // A kill after the job is in place (while the record leaves) cut off a run that had finished: a later run that fails goes back to that state.
        const finished = !snap(b).journal && JSON.stringify({ ...snap(b), journal: false, leftover: false }) === JSON.stringify(done);
        b.noKill();
        b.fail(`bootstrap-${L0}`, 4);
        const r = go(b);
        // A kill before the first change leaves nothing to restore and the run goes on to fail its own way.
        expect([n, r.rc, { ...snap(b), journal: false, leftover: false }]).toEqual([n, 1, finished ? done : { ...before, journal: false, leftover: false }]);
      }
      throw new Error("the sweep never reached the end of the script");
    }, ROW_TIMEOUT_MS);

    for (const sig of ["TERM", "QUIT"] as const) parts(`${state}: a ${sig} at any step goes through the failure path: the old state is back and the record is gone`, (part) => {
      // Fails on: the trap line of the install script.
      const before = snap(fresh(prep));
      const ref = fresh(prep);
      go(ref);
      const done = snap(ref);
      for (let n = 1 + part; n < 100; n += PARTS) {
        const b = fresh(prep);
        b.killAt(n, sig);
        const r = go(b);
        if (!b.fired()) return;
        // A signal that comes once the job is in place (while the record leaves) is ignored: the run ends well.
        if (r.rc === 0) {
          expect([n, snap(b)]).toEqual([n, done]);
          continue;
        }
        expect([n, r.rc, snap(b)]).toEqual([n, 1, before]);
        expect(r.err).toContain("interrupted");
      }
      throw new Error("the sweep never reached the end of the script");
    }, ROW_TIMEOUT_MS);
  }
});

describe("the remove script", () => {
  test("removes the job, the plist and the root folder", () => {
    // Fails on: the bootout, the `rm` of the plist or of the root folder.
    const b = fresh(STATES[1]![1]);
    const r = goRemove(b);
    expect(r.err).toBe("");
    expect(r.rc).toBe(0);
    expect(snap(b)).toEqual({ plist: null, loaded: null, disabled: false, journal: false, leftover: false });
    expect(existsSync(b.root)).toBe(false);
  });

  test("a plist that was there before ours comes back, loaded, as it was (with --force then --remove nothing is lost)", () => {
    // Fails on: the `original` step of the remove script.
    const b = fresh(STATES[4]![1]);
    expect(go(b).rc).toBe(0);
    expect(goRemove(b).rc).toBe(0);
    expect(snap(b)).toEqual({ plist: HAND, loaded: "target", disabled: false, journal: false, leftover: false });
    expect(existsSync(b.root)).toBe(false);
  });

  test("an original that was disabled and loaded comes back loaded and disabled", () => {
    // Fails on: the enable-bootstrap-disable order for the original.
    const b = box();
    b.put(b.target, HAND);
    b.load(L0);
    b.put(join(b.fake, "disabled", L0), "");
    expect(go(b).rc).toBe(0);
    expect(goRemove(b).rc).toBe(0);
    expect(snap(b)).toMatchObject({ plist: HAND, loaded: "target", disabled: true });
  });

  test("the original does not come back: the root folder is kept, the text names the plist, exit 1", () => {
    // Fails on: `put_back`'s return value in the remove script.
    const b = fresh(STATES[4]![1]);
    expect(go(b).rc).toBe(0);
    b.fail(`bootstrap-${L0}`, 99);
    const r = goRemove(b);
    expect(r.rc).toBe(1);
    expect(r.err).toContain("is removed, but the job that was there before is not back");
    expect(r.err).toContain(join(b.root, "original", "plist"));
    expect(r.err.trim().split("\n").at(-1)).toContain("NO update job is loaded");
    expect(existsSync(join(b.root, "original", "plist"))).toBe(true);
    expect(existsSync(join(b.root, "journal"))).toBe(false);
  });

  test("the original's bootstrap exits 0 and loads nothing: the folder is kept, the text names the plist, the last line says no job is loaded", () => {
    // Fails on: the check at the end of `put_back`.
    const b = fresh(STATES[4]![1]);
    expect(go(b).rc).toBe(0);
    b.fail(`noload-${L0}`, 99);
    const r = goRemove(b);
    expect(r.rc).toBe(1);
    expect(r.err).toContain("is removed, but the job that was there before is not back");
    expect(r.err.trim().split("\n").at(-1)).toContain("NO update job is loaded");
    expect(existsSync(join(b.root, "original", "plist"))).toBe(true);
  });

  test("a plist that is not ours is left alone, and a run in progress stops it", () => {
    // Fails on: the marker test and `idle` of the remove script.
    const a = fresh(STATES[4]![1]);
    expect(goRemove(a).rc).toBe(1);
    expect(readFileSync(a.target, "utf8")).toBe(HAND);
    const b = fresh(STATES[1]![1], (x) => x.put(join(x.fake, "running", L0), ""));
    const r = goRemove(b);
    expect(r.rc).toBe(1);
    expect(r.err).toContain("is running; nothing changed");
    expect(b.isLoaded(L0)).toBe(true);
  });

  test("a failed bootout puts the job back and keeps the folder", () => {
    // Fails on: the `|| fail` after the bootout of the remove script.
    const b = fresh(STATES[1]![1]);
    b.fail(`bootout-${L0}`);
    const r = goRemove(b);
    expect(r.rc).toBe(1);
    expect(snap(b)).toEqual({ plist: OURS_OLD, loaded: "target", disabled: false, journal: false, leftover: false });
  });

  for (const [state, prep] of [STATES[1]!, STATES[2]!] as const) {
    parts(`${state}: a hard kill between any two steps, then --remove again, ends as an uninterrupted --remove`, (part) => {
      // Fails on: the record of the remove script.
      const ref = fresh(prep);
      goRemove(ref);
      const want = snap(ref);
      for (let n = 1 + part; n < 100; n += PARTS) {
        const b = fresh(prep);
        b.killAt(n, 9);
        goRemove(b);
        if (!b.fired()) return;
        b.noKill();
        expect([n, goRemove(b).rc, snap(b), existsSync(b.root)]).toEqual([n, 0, want, false]);
      }
      throw new Error("the sweep never reached the end of the script");
    }, ROW_TIMEOUT_MS);
    for (const sig of ["TERM", "QUIT"] as const) parts(`${state}: a ${sig} at any step of --remove leaves the job as it was`, (part) => {
      // Fails on: the trap line of the remove script.
      const before = snap(fresh(prep));
      const ref = fresh(prep);
      goRemove(ref);
      const done = snap(ref);
      for (let n = 1 + part; n < 100; n += PARTS) {
        const b = fresh(prep);
        b.killAt(n, sig);
        const r = goRemove(b);
        if (!b.fired()) return;
        // A signal that comes once the job is removed (while the record leaves and the folder goes) is ignored: the run ends well.
        if (r.rc === 0) {
          expect([n, snap(b)]).toEqual([n, done]);
          continue;
        }
        expect([n, r.rc, snap(b)]).toEqual([n, 1, before]);
      }
      throw new Error("the sweep never reached the end of the script");
    }, ROW_TIMEOUT_MS);
  }

  test("with nothing installed the label's own checks pass and it is a no-op that succeeds", () => {
    // Fails on: a bootout or a failure when there is no job.
    const b = box();
    expect(goRemove(b).rc).toBe(0);
  });

  test("SYSTEM_TOOLS are the absolute system paths", () => {
    // Fails on: a bare tool name.
    for (const v of Object.values(SYSTEM_TOOLS)) expect(v).toMatch(/^\/(bin|usr\/bin|usr\/sbin)\/[a-z]+$/);
  });
});

// ───────────────────────── what the command cannot read or trust ─────────────────────────

describe("scheduleMain: a file or a job it cannot read", () => {
  const DAEMONS = "/Library/LaunchDaemons";
  const eacces = () => Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  const denying = (r: Rig, path: string) => {
    const read = r.deps.readText!;
    r.deps.readText = (p) => {
      if (p === path) throw eacces();
      return read(p);
    };
  };
  const applyJob = (label: string) => `<plist><dict><key>Label</key>\n<string>${label}</string><key>ProgramArguments</key><array><string>/x/bun</string><string>host</string><string>--apply</string></array></dict></plist>`;
  const SECRET = `${DAEMONS}/org.example.secret.plist`;

  test.each([["the install", {}], ["the dry run", { dryRun: true }], ["--remove", { remove: true }]] as const)("a plist in the folder that cannot be read without root is a note, not the end of %s", async (_n, over) => {
    // Fails on: the try/catch around the read in the scan of the folder.
    const r = rig();
    r.files.set(SECRET, "x");
    r.files.set(TARGET, `<!-- ${SCHEDULE_MARKER} -->\n<plist>old</plist>`);
    r.jobs.set("org.example.oupdate", { path: TARGET });
    denying(r, SECRET);
    expect(await run(r, over)).toBe(0);
    expect(r.out).toContain(`note: ${SECRET} cannot be read without root: check that it is not another update job`);
  });

  test.each([["the install", {}], ["the dry run", { dryRun: true }], ["--remove", { remove: true }]] as const)("the label's own plist that cannot be read without root refuses %s with a text", async (_n, over) => {
    // Fails on: the try/catch around the read of the label's own plist.
    const r = rig();
    r.files.set(TARGET, "x");
    denying(r, TARGET);
    expect(await run(r, over)).toBe(1);
    expect(r.out.join("\n")).toContain(`refused: ${TARGET} cannot be read without root (EACCES)`);
    expect(r.out.at(-1)).toBe("dryRun" in over ? "dry run: the real run would be refused" : "nothing was written");
    expect(wrote(r)).toEqual([]);
  });

  test("a host --apply job that is not loaded is refused unless it is disabled; its own Label is the one named", async () => {
    // Fails on: the not-loaded branch of the scan.
    const r = rig();
    r.files.set(`${DAEMONS}/org.example.old.plist`, applyJob("org.example.old.job"));
    expect(await run(r)).toBe(1);
    const out = r.out.join("\n");
    expect(out).toContain(`${DAEMONS}/org.example.old.plist runs host --apply and is not disabled`);
    expect(out).toContain("sudo launchctl disable system/org.example.old.job");
    expect(out).not.toContain("bootout");
    expect(wrote(r)).toEqual([]);
    const ok = rig();
    ok.files.set(`${DAEMONS}/org.example.old.plist`, applyJob("org.example.old.job"));
    ok.disabled!.add("org.example.old.job");
    expect(await run(ok)).toBe(0);
    expect(ok.out.join("\n")).not.toContain("refused");
  });

  test("print-disabled that cannot be read is a note; --remove does not look at the other jobs", async () => {
    // Fails on: the `d === undefined` note (the folder was passed in silence), or the `!a.remove` test.
    const r = rig();
    r.files.set(`${DAEMONS}/org.example.old.plist`, applyJob("org.example.old"));
    r.disabled = null;
    expect(await run(r)).toBe(0);
    expect(r.out.join("\n")).toContain("launchctl print-disabled cannot be read without root: check that org.example.old is disabled");
    const q = rig();
    q.files.set(TARGET, `<!-- ${SCHEDULE_MARKER} -->\n<plist>old</plist>`);
    q.jobs.set("org.example.oupdate", { path: TARGET });
    q.files.set(`${DAEMONS}/org.example.old.plist`, applyJob("org.example.old"));
    expect(await run(q, { remove: true })).toBe(0);
  });

  test("the hand step of a loaded job names the Label the plist holds, not its file name", async () => {
    // Fails on: the Label in the text.
    const r = rig();
    r.files.set(`${DAEMONS}/org.example.old.plist`, applyJob("org.example.old.job"));
    r.jobs.set("org.example.old.job", {});
    expect(await run(r)).toBe(1);
    expect(r.out.join("\n")).toContain("sudo launchctl disable system/org.example.old.job, then sudo launchctl bootout system/org.example.old.job");
  });

  test("same bytes and loaded, but disabled (or not known to be enabled): not 'already in place', the script is prepared", async () => {
    // Fails on: the disabled test after `same`.
    const first = rig();
    await run(first);
    const plist = first.files.get(`${scheduleDir}/schedule.plist`)!;
    const mk = () => {
      const r = rig();
      r.files.set(TARGET, plist);
      r.jobs.set("org.example.oupdate", { path: TARGET });
      return r;
    };
    const a = mk();
    a.disabled!.add("org.example.oupdate");
    expect(await run(a)).toBe(0);
    expect(a.out.join("\n")).not.toContain("already in place");
    expect(a.out.join("\n")).toContain("org.example.oupdate is disabled: the script enables it");
    expect(wrote(a)).toContain(`${scheduleDir}/schedule.sh`);
    const b = mk();
    b.disabled = null;
    expect(await run(b)).toBe(0);
    expect(b.out.join("\n")).not.toContain("already in place");
    expect(b.out.join("\n")).toContain("launchctl print-disabled cannot be read without root: the script enables org.example.oupdate if it is disabled");
    const c = mk();
    expect(await run(c)).toBe(0);
    expect(c.out.join("\n")).toContain("already in place");
  });

  test("a log folder that is not there and cannot be made is refused, the dry run says so too, and nothing is written", async () => {
    // Fails on: the canMake test.
    const real = rig({ deps: { canMake: () => false } });
    expect(await run(real)).toBe(1);
    expect(real.out.join("\n")).toContain("refused: the log folder /srv/svc/.oupdate/logs is not there and cannot be made by svc: make it by hand, owned by svc");
    expect(wrote(real)).toEqual([]);
    expect(real.made).toEqual([]);
    const dry = rig({ deps: { canMake: () => false } });
    expect(await run(dry, { dryRun: true })).toBe(1);
    expect(dry.out.at(-1)).toBe("dry run: the real run would be refused");
    // A job that runs as another account: the root script has that account make it, so this person's rights do not matter.
    const other = rig({ schedule: { at: "03:30", label: "org.example.oupdate", user: "other" }, deps: { canMake: () => false } });
    expect(await run(other, { home: "/srv/other" })).toBe(0);
  });

  test("a job user whose id is 0 is refused, read when the command runs", async () => {
    // Fails on: the id -u read.
    const r = rig();
    r.uids.set("svc", "0");
    expect(await run(r)).toBe(1);
    expect(r.out.join("\n")).toContain("the job's user svc has the id 0 (root)");
    expect(wrote(r)).toEqual([]);
    expect(r.calls.some((c) => c[0] === "/usr/bin/id" && c[1] === "-u" && c[2] === "svc")).toBe(true);
  });

  test("--remove of a plist that is not ours says what to do when a --remove was cut off", async () => {
    // Fails on: the sentence in the refusal.
    const r = rig();
    r.files.set(TARGET, "<plist>hand</plist>");
    expect(await run(r, { remove: true })).toBe(1);
    expect(r.out.join("\n")).toContain(`If a --remove was cut off, run its printed command again (its state is in ${ROOT}); if the plist there is the one you had before, the removal is done and ${ROOT} can be deleted by hand`);
  });
});

// ───────────────────────── the scripts: what they will not trust, a second signal, the record ─────────────────────────

describe("the scripts: a plist root would put back", () => {
  // The last item: a link or a folder can only be moved away; a plain file can be given the owner and the mode too.
  const rows: [string, (b: Box) => void, boolean][] = [
    ["a link to a plain file", (b) => { writeFileSync(join(b.dir, "elsewhere.plist"), OURS_OLD); symlinkSync(join(b.dir, "elsewhere.plist"), b.target); }, true],
    ["a link to nothing", (b) => symlinkSync(join(b.dir, "nowhere.plist"), b.target), true],
    ["a folder", (b) => mkdirSync(b.target), true],
    ["a file of another owner", (b) => { b.put(b.target, OURS_OLD); b.stat("501 644"); }, false],
    ["a file its group can write", (b) => { b.put(b.target, OURS_OLD); b.stat("0 664"); }, false],
    ["a file others can write", (b) => { b.put(b.target, OURS_OLD); b.stat("0 646"); }, false],
  ];
  const untouched = (b: Box) => b.log().filter((x) => /^launchctl (bootout|bootstrap|enable|disable)|^install|^mv|^cp/.test(x));
  describe.each([["install", go], ["--remove", goRemove]] as const)("%s", (_w, runIt) => {
    test.each(rows.filter(([n]) => !dropped(`${_w} > ${n}: it stops, says what is wrong and what to do, and changes nothing`)))("%s: it stops, says what is wrong and what to do, and changes nothing", (_n, prep, onlyAway) => {
      // Fails on: the stat block of the prelude.
      const b = box();
      prep(b);
      const r = runIt(b);
      expect(r.rc).toBe(1);
      expect(r.err).toContain("is not a plain file owned by root that only root can write");
      expect(r.err).toContain(onlyAway ? "After you have read it: move it away" : "After you have read it: chown root:wheel and chmod 644 it, or move it away");
      expect(untouched(b)).toEqual([]);
      expect(existsSync(join(b.root, "journal"))).toBe(false);
    });
    test.each([["0 644"], ["0 600"], ["0 755"]].filter(([m]) => !dropped(`${_w} > a plain file of root with mode ${m} is read and goes on`)))("a plain file of root with mode %s is read and goes on", (st) => {
      // Fails on: the mode mask.
      const b = box();
      b.put(b.target, OURS_OLD);
      b.stat(st);
      expect(runIt(b).rc).toBe(0);
    });
  });
});

describe("the scripts: a second signal while the old state is put back", () => {
  const sweep = (label: string, prep: Prep, runIt: (b: Box) => { rc: number; err: string }, base?: (b: Box) => void, first: "TERM" | "QUIT" = "TERM", second: true | "QUIT" | "PIPE" = true) =>
    parts(label, (part, acc) => {
      // Fails on: `trap '' HUP INT TERM QUIT PIPE` in `fail`.
      for (let n = 1 + part; n < 100; n += PARTS) {
        const b = fresh(prep);
        base?.(b);
        const before = snap(b);
        b.killAt(n, first, second);
        const r = runIt(b);
        if (!b.fired()) break;
        acc.reached++;
        if (r.rc === 0) continue; // the signals came after the job was in place
        expect([n, r.rc, snap(b)]).toEqual([n, 1, before]);
        // The second signal does not start the failure path again.
        expect([n, r.err.split("schedule: interrupted").length - 1]).toEqual([n, 1]);
      }
    }, ROW_TIMEOUT_MS, (acc) => expect(acc.reached).toBeGreaterThan(4));
  sweep("install on a loaded job", STATES[1]![1], go);
  sweep("install on a loaded and disabled job", STATES[2]![1], go);
  sweep("--remove with an original that comes back", STATES[4]![1], goRemove, (b) => void go(b));
  sweep("install on a loaded job, QUIT twice", STATES[1]![1], go, undefined, "QUIT", "QUIT");
  sweep("install on a loaded job, a TERM and then a QUIT while the old state is put back", STATES[1]![1], go, undefined, "TERM", "QUIT");
  sweep("install on a loaded job, a closed output pipe during the restore", STATES[1]![1], go, undefined, "TERM", "PIPE");
  sweep("--remove with an original that comes back, a closed output pipe during the restore", STATES[4]![1], goRemove, (b) => void go(b), "TERM", "PIPE");
});

describe("the scripts: the record", () => {
  test("a --remove that was cut off is finished by the same command, whatever stands at the target; without a record the refusal says how", () => {
    // Fails on: the `[ ! -e "$R/journal" ]` in the marker check of the remove script.
    const none = fresh(STATES[4]![1]);
    const r0 = goRemove(none);
    expect(r0.rc).toBe(1);
    expect(r0.err).toContain(`If a --remove was cut off, run its command again (${none.root} holds what it was doing); if the plist there is the one you had before, the removal is done and ${none.root} can be deleted by hand`);
    const b = fresh(STATES[4]![1]);
    mkdirSync(join(b.root, "journal"), { recursive: true });
    writeFileSync(join(b.root, "journal", "plist"), OURS_OLD);
    writeFileSync(join(b.root, "journal", "loaded"), "");
    const r = goRemove(b);
    expect(r.rc).toBe(0);
    expect(snap(b)).toMatchObject({ plist: null, loaded: null });
    expect(existsSync(b.root)).toBe(false);
  });

  test("a record that left half way (journal.done) is cleared by the next run", () => {
    // Fails on: `rm -rf "$R/journal.done"` at the top of `keep`.
    const b = fresh(STATES[1]![1]);
    mkdirSync(join(b.root, "journal.done", "journal"), { recursive: true });
    writeFileSync(join(b.root, "journal.done", "journal", "plist"), "x");
    expect(go(b).rc).toBe(0);
    expect(existsSync(join(b.root, "journal.done"))).toBe(false);
    expect(existsSync(join(b.root, "journal"))).toBe(false);
  });

  test("a record that is found still gets its original: a hand-written plist in it is kept for --remove", () => {
    // Fails on: the original step inside the `[ ! -e "$R/journal" ]` branch of `keep`.
    const b = fresh(STATES[4]![1]);
    mkdirSync(join(b.root, "journal"), { recursive: true });
    writeFileSync(join(b.root, "journal", "plist"), HAND);
    writeFileSync(join(b.root, "journal", "loaded"), "");
    expect(go(b).rc).toBe(0);
    expect(readFileSync(join(b.root, "original", "plist"), "utf8")).toBe(HAND);
  });

  test("an original that this run made goes when a failure has put everything back", () => {
    // Fails on: `made` in `fail`.
    const b = fresh(STATES[4]![1]);
    const before = snap(b);
    b.fail(`bootstrap-${L0}`, 4);
    expect(go(b).rc).toBe(1);
    expect(snap(b)).toEqual(before);
    expect(existsSync(join(b.root, "original"))).toBe(false);
  });

  test("a run that fails always ends with whether the job is loaded now, read fresh", () => {
    // Fails on: `state_line` at the end of `fail`.
    const a = fresh(STATES[1]![1]);
    a.fail("plutil");
    expect(go(a).err.trim().split("\n").at(-1)).toBe(`schedule: ${L0} is loaded now`);
    const b = fresh(STATES[0]![1]);
    b.fail("plutil");
    expect(go(b).err.trim().split("\n").at(-1)).toBe(`schedule: ${L0} is not loaded now`);
  });

  test("the hand step names the Label the plist holds", () => {
    // Fails on: the Label read in `state_line`.
    const b = box();
    b.put(b.target, `<plist><dict><key>Label</key>\n\t<string>org.example.hand</string></dict></plist>\n`);
    b.load(L0);
    expect(go(b).rc).toBe(0);
    b.fail(`bootstrap-${L0}`, 99);
    const r = goRemove(b);
    expect(r.rc).toBe(1);
    expect(r.err).toContain(`sudo ${b.tools.launchctl} enable system/org.example.hand; sudo ${b.tools.launchctl} bootstrap system ${b.target}`);
  });

  test("the enable comes before every bootstrap, on a label that was not disabled too, and the label stays enabled", () => {
    // Fails on: `enable` in `boot`.
    const b = fresh(STATES[1]![1]);
    b.fail("plutil");
    expect(go(b).rc).toBe(1);
    const l = b.log();
    expect(names(l, "enable")).toEqual([`launchctl enable system/${L0}`]);
    expect(l.indexOf(`launchctl enable system/${L0}`)).toBeLessThan(l.lastIndexOf(`launchctl bootstrap system ${b.target}`));
    expect(b.disabled()).toEqual([]);
  });
});

// ───────────────────────── a hard kill between any two steps, in more places ─────────────────────────

/** The files under a folder, relative, sorted: what a script leaves behind. */
function tree(dir: string, rel = ""): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [`${rel}${e.name}/`, ...tree(join(dir, e.name), `${rel}${e.name}/`)] : [`${rel}${e.name}`])).sort();
}
/** The user-side command, run against a box: its launchctl is the box's fake, its folders are the box's. */
async function userSide(b: Box, a: Partial<ScheduleArgs>) {
  const r = rig({
    deps: {
      daemonsDir: b.daemons,
      rootBase: join(b.dir, "root"),
      exec: async (argv) => {
        if (argv[0] === "/usr/bin/plutil") return { rc: 0, out: "OK\n", err: "" };
        if (argv[0] === "/usr/bin/id") return { rc: 0, out: "501\n", err: "" };
        const p = Bun.spawnSync([b.tools.launchctl, ...argv.slice(1)], { env: { PATH: "/usr/bin:/bin", FAKE: b.fake } });
        return { rc: p.exitCode ?? 1, out: p.stdout.toString(), err: p.stderr.toString() };
      },
      readText: (p) => (p === CONFIG ? configText({ at: "03:30", label: L0 }) : existsSync(p) ? readFileSync(p, "utf8") : undefined),
      listDir: (p) => (existsSync(p) ? readdirSync(p) : []),
    },
  });
  const rc = await run(r, a);
  return { rc, out: r.out.join("\n") };
}

describe("a hard kill between any two steps of --remove, then --remove again through the command", () => {
  for (const [state, prep, first] of [
    ["ours, loaded", STATES[1]![1], undefined],
    ["a hand-written job that --force replaced (the original comes back)", STATES[4]![1], (b: Box) => void go(b)],
  ] as const) {
    parts(`${state}`, async (part, acc) => {
      // Fails on: the order of the steps of the remove script, or the record.
      const ref = fresh(prep);
      first?.(ref);
      goRemove(ref);
      const want = [snap(ref), tree(ref.root)];
      for (let n = 1 + part; n < 100; n += PARTS) {
        const b = fresh(prep);
        first?.(b);
        b.killAt(n, 9);
        goRemove(b);
        if (!b.fired()) break;
        acc.reached++;
        b.noKill();
        // The job is back as it was and the record is gone: a rerun stops at the marker check and leaves the job alone.
        const put = first !== undefined && snap(b).plist === HAND && !snap(b).journal;
        if (put && existsSync(b.root)) acc.afterRecord++;
        const u = await userSide(b, { remove: true });
        // The user side cannot read the root folder: it either lets the script finish, or says to run the printed command again.
        if (u.rc !== 0) expect([n, u.out]).toEqual([n, expect.stringMatching(/[Ii]f a --remove was cut off/)]);
        const r = goRemove(b);
        if (put) expect([n, r.rc, { ...snap(b), leftover: false }]).toEqual([n, 1, want[0] as ReturnType<typeof snap>]);
        else expect([n, r.rc, snap(b), tree(b.root)]).toEqual([n, 0, ...want]);
      }
    }, ROW_TIMEOUT_MS, (acc) => {
      expect(acc.reached).toBeGreaterThan(2);
      // With an original: a cut between the two steps of the record leaving, and one right before the `rm` that removes the folder (a step of its own).
      if (first) expect(acc.afterRecord).toBeGreaterThan(1);
    });
  }
});

describe("a hard kill between the single steps of the record", () => {
  for (const [state, prep] of [STATES[1]!, STATES[4]!] as const) {
    parts(`${state}: a kill inside keep, then a clean run, ends as an uninterrupted run and leaves no half record`, (part, acc) => {
      // Fails on: any step of `keep` or `drop` that is not safe to cut.
      const ref = fresh(prep);
      go(ref);
      const want = [snap(ref), tree(ref.root)];
      for (let n = 1 + part; n < 100; n += PARTS) {
        const b = fresh(prep);
        b.killAt(n, 9);
        go(b);
        if (!b.fired()) break;
        // The record leaves in two steps: a kill between them leaves the whole record under another name, never a half one under its own.
        if (existsSync(join(b.root, "journal.done")) && !existsSync(join(b.root, "journal"))) acc.leaving++;
        if (existsSync(join(b.root, "journal.new")) || existsSync(join(b.root, "journal")) || existsSync(join(b.root, "original.new"))) acc.inside++;
        b.noKill();
        expect([n, go(b).rc, snap(b), tree(b.root)]).toEqual([n, 0, ...want]);
      }
    }, ROW_TIMEOUT_MS, (acc) => {
      expect(acc.inside).toBeGreaterThan(2);
      expect(acc.leaving).toBeGreaterThan(0);
    });
  }
});

describe("a second daily start (OUP-906)", () => {
  test("the config's again time is validated", () => {
    expect(parseSchedule({ at: "07:00", again: "19:00" }, "schedule")).toMatchObject({ at: "07:00", again: "19:00" });
    expect(() => parseSchedule({ at: "07:00", again: "7pm" }, "schedule")).toThrow(/schedule\.again takes HH:MM/);
    expect(() => parseSchedule({ at: "07:00", again: "07:00" }, "schedule")).toThrow(/schedule\.again must differ/);
  });
  test.each([
    ["missing", undefined, "is missing"],
    ["a link", { dir: false, uid: 501, mode: 0o755 }, "is a link or a file"],
    ["another user's", { dir: true, uid: 0, mode: 0o755 }, "is not owned by the job's user"],
    ["group writable", { dir: true, uid: 501, mode: 0o775 }, "is writable by its group or others"],
  ])("a job in place whose status folder is %s is not 'nothing to do': the script and the command are given", async (_n, folder, why) => {
    // Fails on: the folder check before the "already in place" return.
    const one = rig({ schedule: { at: "07:00", label: "org.example.oupdate" } });
    await scheduleMain(parseScheduleArgs(["--schedule", "--config", CONFIG, "--home", "/srv/svc"], CONFIG), one.deps);
    const two = rig({ schedule: { at: "07:00", label: "org.example.oupdate" }, deps: { folder: () => folder } });
    two.files.set(TARGET, one.files.get(`${STATE}/schedule/schedule.plist`)!);
    two.jobs.set("org.example.oupdate", {});
    expect(await scheduleMain(parseScheduleArgs(["--schedule", "--config", CONFIG, "--home", "/srv/svc"], CONFIG), two.deps)).toBe(0);
    const text = two.out.join("\n");
    expect(text).not.toContain("nothing to do");
    expect(text).toContain(`the status folder /Library/Application Support/oupdate ${why}`);
    expect(text).toContain("sudo /usr/bin/install -d -o svc -m 755 '/Library/Application Support/oupdate'");
    expect(two.files.has(`${STATE}/schedule/schedule.sh`)).toBe(true);
  });
  test("a job in place with its folder is still nothing to do", async () => {
    const one = rig({ schedule: { at: "07:00", label: "org.example.oupdate" } });
    await scheduleMain(parseScheduleArgs(["--schedule", "--config", CONFIG, "--home", "/srv/svc"], CONFIG), one.deps);
    const two = rig({ schedule: { at: "07:00", label: "org.example.oupdate" } });
    two.files.set(TARGET, one.files.get(`${STATE}/schedule/schedule.plist`)!);
    two.jobs.set("org.example.oupdate", {});
    await scheduleMain(parseScheduleArgs(["--schedule", "--config", CONFIG, "--home", "/srv/svc"], CONFIG), two.deps);
    expect(two.out.join("\n")).toContain("nothing to do");
  });
  test("with no apply.schedule, a missing folder is still said, with the command", async () => {
    const r = rig({ schedule: null, deps: { folder: () => undefined } });
    await scheduleMain(parseScheduleArgs(["--schedule", "--config", CONFIG], CONFIG), r.deps);
    expect(r.out.join("\n")).toContain("is missing, so a run writes no status file. To make it for a job that runs as svc: sudo /usr/bin/install -d -o svc");
  });
  test("with no apply.schedule, a folder that is another user's is said too", async () => {
    // Fails on: the uid passed to the folder check where there is no schedule.
    const r = rig({ schedule: null, deps: { folder: () => ({ dir: true, uid: 0, mode: 0o755 }) } });
    await scheduleMain(parseScheduleArgs(["--schedule", "--config", CONFIG], CONFIG), r.deps);
    expect(r.out.join("\n")).toContain("is not owned by the job's user");
  });
  test("the prepared script makes the status folder oupdate writes to", async () => {
    // Fails on: the statusDir scheduleMain passes to installScript.
    const r = rig({ schedule: { at: "07:00", label: "org.example.oupdate" } });
    await scheduleMain(parseScheduleArgs(["--schedule", "--config", CONFIG, "--home", "/srv/svc"], CONFIG), r.deps);
    expect(r.files.get(`${STATE}/schedule/schedule.sh`)).toContain("F='/Library/Application Support/oupdate'\n");
  });
  test("the plist of --schedule has both times and passes --skip-if-ok-today", async () => {
    const r = rig({ schedule: { at: "07:00", again: "19:00", label: "org.example.oupdate" } });
    await scheduleMain(parseScheduleArgs(["--schedule", "--config", CONFIG, "--home", "/srv/svc"], CONFIG), r.deps);
    const plist = r.files.get(`${STATE}/schedule/schedule.plist`)!;
    expect(plistTimes(plist)).toEqual([420, 1140]);
    expect(plist).toContain("<string>--skip-if-ok-today</string>");
    expect(plist).toContain("<array>\n    <dict>\n      <key>Hour</key>");
  });
  test("an installed one-time plist: the note names both of the config's times", async () => {
    const one = rig({ schedule: { at: "07:00", label: "org.example.oupdate" } });
    await scheduleMain(parseScheduleArgs(["--schedule", "--config", CONFIG, "--home", "/srv/svc"], CONFIG), one.deps);
    const two = rig({ schedule: { at: "07:00", again: "19:00", label: "org.example.oupdate" } });
    two.files.set(TARGET, one.files.get(`${STATE}/schedule/schedule.plist`)!);
    await scheduleMain(parseScheduleArgs(["--schedule", "--config", CONFIG, "--home", "/srv/svc"], CONFIG), two.deps);
    expect(two.out.join("\n")).toContain("it runs at 07:00, the config says 07:00, 19:00");
  });
  test("a run within ten minutes of the second time is refused", async () => {
    const r = rig({ schedule: { at: "07:00", again: "19:00", label: "org.example.oupdate" }, at: [18, 55] });
    await scheduleMain(parseScheduleArgs(["--schedule", "--config", CONFIG, "--home", "/srv/svc"], CONFIG), r.deps).catch(() => undefined);
    expect(r.out.join("\n")).toContain("within 10 minutes of a run (19:00)");
  });
  test("--launchd-plist refuses a second time that is no time or equals the first", () => {
    const argv = (again: string) => ["--launchd-plist", "--label", "org.example.oupdate", "--user", "svc", "--at", "07:00", "--again", again];
    expect(() => parseLaunchdArgs(argv("24:00"))).toThrow("--again takes HH:MM");
    expect(() => parseLaunchdArgs(argv("07:00"))).toThrow("--again must differ from --at");
  });
});
