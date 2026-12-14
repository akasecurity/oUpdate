import { describe, expect, test } from "bun:test";
import { OS_UPDATE_DEFAULTS, osUpdateStep, parsePendingOs, runningJobs, shown, type OsUpdateConfig } from "../../src/apply/osupdate.ts";
import { killLive, liveGroups, realExec, resetStopping, runStopTasks, type Exec } from "../../src/apply/exec.ts";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseApplyConfig } from "../../src/apply/config.ts";

const LISTING = `Software Update Tool

Finding available software
Software Update found the following new or updated software:
* Label: macOS Example 27.2.1-24Z99
\tTitle: macOS Example 27.2.1, Version: 27.2.1, Size: 1234K, Recommended: YES, Action: restart,
* Label: Example Tool-1.0
\tTitle: Example Tool, Version: 1.0, Size: 12K, Recommended: YES,
* Label: Example Shutdown-2.0
\tTitle: Example Shutdown, Version: 2.0, Size: 12K, Recommended: YES, Action: shut down,
`;
const BUSY = "still running on hosta: 2\n  r1  build example\n  r2  gate other\n";
const CMD = "/opt/example/fleet";
const CFG: OsUpdateConfig = { ...OS_UPDATE_DEFAULTS, enabled: true, authrestartUser: "ops", drainCommand: [CMD, "host"] };

/** A scripted exec: records every argv; each command answers from `a`, a missing key is rc 0 with no output. */
function fake(a: Record<string, { rc?: number; out?: string }> = {}) {
  const calls: string[] = [];
  const forced: string[] = [];
  const x: Exec = async (argv, opts) => {
    const k = argv.join(" ");
    calls.push(k);
    if (opts?.force) forced.push(k);
    const key = Object.keys(a).find((p) => k.startsWith(p));
    const r = key ? a[key]! : {};
    return { rc: r.rc ?? 0, out: r.out ?? "", err: "" };
  };
  return { x, calls, forced };
}
const BASE_OTHER = { "softwareupdate -l": { out: LISTING }, "sw_vers": { out: "27.2\n" }, "/h.test/bin/drainer --flag drain": { out: "DRAINED hosta\n" } };
const BASE = { "softwareupdate -l": { out: LISTING }, "sw_vers": { out: "27.2\n" }, "/opt/example/fleet host drain": { out: "DRAINED hosta\n" } };
const run = (a: Record<string, { rc?: number; out?: string }>, cfg = CFG, o: { dryRun: boolean; platform: string; localHost?: string; bin?: string } = { dryRun: false, platform: "darwin" }, host = "hosta") => {
  const f = fake(a);
  return osUpdateStep(f.x, host, cfg, { localHost: "hosta", ...o }).then((res) => ({ res, calls: f.calls, forced: f.forced }));
};

describe("parsePendingOs", () => {
  test("reads the label, version and whether the update restarts", () => {
    // Fails on: the Action: restart test in parsePendingOs (osupdate.ts): a tool update without a restart was taken as an OS update.
    expect(parsePendingOs(LISTING)).toEqual([
      { label: "macOS Example 27.2.1-24Z99", version: "27.2.1", restart: true },
      { label: "Example Tool-1.0", version: "1.0", restart: false },
      { label: "Example Shutdown-2.0", version: "2.0", restart: false },
    ]);
    expect(parsePendingOs("No new software available.\n")).toEqual([]);
  });
  test("the Action is the field after Size: a title or a longer word does not count", () => {
    // Fails on: the anchors in parsePendingOs (osupdate.ts): Action: restartless, or a title holding Action: restart, was taken as a restart.
    const one = (detail: string) => parsePendingOs(`* Label: L\n\t${detail}\n`)[0]!;
    expect(one("Title: T, Version: 1.0, Size: 1K, Recommended: YES, Action: restartless,").restart).toBe(false);
    expect(one("Title: T, Action: restart, Version: 1.0, Size: 1K, Recommended: YES,").restart).toBe(false);
    expect(one("Title: T, Version: 1.0, Size: 1K, Recommended: YES, Action: restart").restart).toBe(true);
  });
  test("the version is the Version field before Size, not one inside the title", () => {
    // Fails on: the Version anchor in parsePendingOs (osupdate.ts): a title holding Version: 27.9 hid the real 28.0.
    expect(parsePendingOs("* Label: L\n\tTitle: macOS Version: 27.9, Version: 28.0, Size: 1K, Recommended: YES, Action: restart,\n")[0]!.version).toBe("28.0");
  });
  test("the Version is the one before the LAST ', Size:': a title that holds ', Version: 27.3, Size: 1' hides nothing", async () => {
    // Fails on: lastIndexOf (not indexOf) of ", Size:" in parsePendingOs (osupdate.ts): the title's fake field hid a real 28.0 and a major version was drained.
    const detail = "Title: x, Version: 27.3, Size: 1, Version: 28.0, Size: 1K, Recommended: YES, Action: restart,";
    expect(parsePendingOs(`* Label: macOS Example\n\t${detail}\n`)[0]!.version).toBe("28.0");
    const r = await run({ ...BASE, "softwareupdate -l": { out: `* Label: macOS Example\n\t${detail}\n` } });
    expect(r.res?.line).toContain("28.0 is a new major version");
    expect(r.calls.some((c) => c.startsWith("/opt/example/fleet"))).toBe(false);
  });
  test("shown strips control bytes and ANSI and cuts at 80 characters", () => {
    // Fails on: the strip and the cut in shown (osupdate.ts): a hostile label reached the log with its escapes and its length.
    expect(shown("a\x1b[31mred\x1b[0m\nb\x07")).toBe("ared b");
    expect(shown("x".repeat(500))).toHaveLength(80);
  });
  test("runningJobs reads the rid and label pairs after the still-running line", () => {
    // Fails on: the two-space row pattern in runningJobs (osupdate.ts): the busy report named no job.
    expect(runningJobs(BUSY)).toEqual(["r1 build example", "r2 gate other"]);
    expect(runningJobs("DRAINED hosta\n")).toEqual([]);
  });
});

describe("osUpdateStep", () => {
  test("off by default: no command runs and there is no line", async () => {
    // Fails on: the enabled check at the top of osUpdateStep (osupdate.ts): a disabled host listed updates and drained.
    const r = await run(BASE, OS_UPDATE_DEFAULTS);
    expect(r.res).toBeUndefined();
    expect(r.calls).toEqual([]);
  });
  test("not on macOS: no command runs", async () => {
    // Fails on: the platform check (osupdate.ts): a linux host ran softwareupdate.
    const r = await run(BASE, CFG, { dryRun: false, platform: "linux" });
    expect(r.res).toBeUndefined();
    expect(r.calls).toEqual([]);
  });
  test("a dry run lists and says what it would do: no drain, no undrain", async () => {
    // Fails on: the dryRun guard (osupdate.ts): a dry run drained the host.
    const r = await run(BASE, CFG, { dryRun: true, platform: "darwin" });
    expect(r.res?.line).toBe("would install macOS Example 27.2.1-24Z99 after draining hosta");
    expect(r.calls.filter((c) => c.startsWith("/opt/example/fleet"))).toEqual([]);
  });
  test("nothing pending, or only an update without a restart: none pending, no drain", async () => {
    // Fails on: the restart filter (osupdate.ts): a restart-less update started a drain.
    const none = await run({ ...BASE, "softwareupdate -l": { out: "No new software available.\n" } });
    expect(none.res?.line).toBe("none pending");
    const tool = await run({ ...BASE, "softwareupdate -l": { out: LISTING.split("* Label: Example Tool")[0]!.replace(/\* Label: macOS[^]*$/, "") + "* Label: Example Tool-1.0\n\tTitle: T, Version: 1.0, Size: 1K, Recommended: YES,\n" } });
    expect(tool.res?.line).toBe("none pending");
    expect(tool.calls.some((c) => c.startsWith("/opt/example/fleet"))).toBe(false);
  });
  test("a failed listing is os:list, nothing else runs", async () => {
    // Fails on: the listing rc check (osupdate.ts): an unreadable listing counted as nothing pending.
    const r = await run({ ...BASE, "softwareupdate -l": { rc: 1 } });
    expect(r.res?.failed).toEqual(["os:list"]);
    expect(r.calls).toEqual(["softwareupdate -l"]);
  });
  test("a new major version is held with maxMinorOnly and taken without it", async () => {
    // Fails on: the major compare (osupdate.ts): a major upgrade was installed on a minor-only host.
    const major = { ...BASE, "sw_vers": { out: "26.4\n" } };
    const held = await run(major);
    expect(held.res?.line).toContain("is a new major version");
    expect(held.res?.flagged).toBe(true);
    expect(held.calls.some((c) => c.startsWith("/opt/example/fleet"))).toBe(false);
    const open = await run(major, { ...CFG, maxMinorOnly: false });
    expect(open.res?.line).toContain("drained");
  });
  test("allowLabels keeps only the named labels", async () => {
    // Fails on: the allowLabels filter (osupdate.ts): a label outside the list was chosen.
    const r = await run(BASE, { ...CFG, allowLabels: ["something else"] });
    expect(r.res?.line).toBe("none pending");
  });
  test("no authrestart user: the update is named, the host is not drained", async () => {
    // Fails on: the authrestartUser check (osupdate.ts): the step drained a host it could not restart.
    const r = await run(BASE, { ...CFG, authrestartUser: "" });
    expect(r.res?.line).toContain("no authrestart user configured");
    expect(r.res?.flagged).toBe(true);
    expect(r.calls.some((c) => c.startsWith("/opt/example/fleet"))).toBe(false);
  });
  test("DRAINED: the drain ran with the host and the timeout, the mark is released, nothing else ran", async () => {
    // Fails on: the DRAINED check and the undrain in the finally (osupdate.ts): a drained host stayed marked, or the timeout was dropped.
    const r = await run(BASE, { ...CFG, drainTimeoutS: 90 });
    expect(r.res?.line).toBe("macOS Example 27.2.1-24Z99 pending, hosta drained; the install is not available yet");
    expect(r.calls.filter((c) => c.startsWith("/opt/example/fleet"))).toEqual(["/opt/example/fleet host drain hosta --timeout 90", "/opt/example/fleet host undrain hosta"]);
  });
  test("exit 0 without the DRAINED line is not a drain", async () => {
    // Fails on: the includes(`DRAINED host`) test (osupdate.ts): a silent exit 0 was taken as drained.
    const r = await run({ ...BASE, "/opt/example/fleet host drain": { rc: 0, out: "" } });
    expect(r.res?.line).toContain("drain failed");
    expect(r.res?.failed).toEqual(["os:drain"]);
  });
  test("busy (exit 1): the running jobs are reported, the host is flagged, the mark is released", async () => {
    // Fails on: the rc 1 branch and the finally (osupdate.ts): a busy host went on to install, or the mark stayed after the timeout.
    const r = await run({ ...BASE, "/opt/example/fleet host drain": { rc: 1, out: BUSY } });
    expect(r.res?.line).toBe("macOS Example 27.2.1-24Z99 pending, host busy (r1 build example, r2 gate other): not installed");
    expect(r.res?.flagged).toBe(true);
    expect(r.calls.filter((c) => c.startsWith("/opt/example/fleet host undrain"))).toEqual(["/opt/example/fleet host undrain hosta"]);
  });
  test("a drain that throws still releases the mark and the error propagates", async () => {
    // Fails on: the try/finally around the drain (osupdate.ts): a thrown drain left the host marked.
    const calls: string[] = [];
    const x: Exec = async (argv) => {
      const k = argv.join(" ");
      calls.push(k);
      if (k.startsWith("/opt/example/fleet host drain")) throw new Error("boom");
      return { rc: 0, out: k.startsWith("softwareupdate") ? LISTING : "27.2\n", err: "" };
    };
    await expect(osUpdateStep(x, "hosta", CFG, { dryRun: false, platform: "darwin", localHost: "hosta" })).rejects.toThrow("boom");
    expect(calls.filter((c) => c === "/opt/example/fleet host undrain hosta")).toHaveLength(1);
  });
  test("a failed undrain is os:undrain", async () => {
    // Fails on: the undrain rc check (osupdate.ts): a mark left behind went unreported.
    const r = await run({ ...BASE, "/opt/example/fleet host undrain": { rc: 1 } });
    expect(r.res?.failed).toEqual(["os:undrain"]);
    expect(r.res?.log.join("\n")).toContain("WARNING /opt/example/fleet host undrain hosta exited 1");
  });
  test("a host that is not this machine is never drained: nothing runs", async () => {
    // Fails on: the host check in osUpdateStep (osupdate.ts): --host other drained another machine.
    for (const host of ["other-host", "--timeout", "a b", "hosta;x"]) {
      const r = await run(BASE, CFG, { dryRun: false, platform: "darwin" }, host);
      expect(r.res?.line).toContain("host mismatch");
      expect(r.res?.flagged).toBe(true);
      expect(r.calls).toEqual([]);
    }
  });
  test("a label and a Version that disagree are refused, and so is a title-hidden major", async () => {
    // Fails on: the label-major compare and the Version anchor (osupdate.ts): a drain and install for a 28.x label on a 27.2 host.
    const lbl = "* Label: macOS Tahoe 28.0-1\n\tTitle: T, Version: 27.3, Size: 1K, Recommended: YES, Action: restart,\n";
    const a = await run({ ...BASE, "softwareupdate -l": { out: lbl } });
    expect(a.res?.line).toContain("its label (28) and its version (27.3) disagree");
    expect(a.calls.some((c) => c.startsWith("/opt/example/fleet"))).toBe(false);
    const hidden = "* Label: macOS 28.0-1\n\tTitle: macOS Version: 27.9, Version: 28.0, Size: 1K, Recommended: YES, Action: restart,\n";
    const b = await run({ ...BASE, "softwareupdate -l": { out: hidden } });
    expect(b.res?.line).toContain("28.0 is a new major version");
    expect(b.calls.some((c) => c.startsWith("/opt/example/fleet"))).toBe(false);
  });
  test("a later minor update is taken when the first is a major one", async () => {
    // Fails on: the loop over every restart entry (osupdate.ts): only the first entry was looked at and the host stayed unpatched.
    const both = "* Label: macOS Tahoe 28.0-1\n\tTitle: T, Version: 28.0, Size: 1K, Recommended: YES, Action: restart,\n* Label: macOS Example 27.2.1-24Z99\n\tTitle: T, Version: 27.2.1, Size: 1K, Recommended: YES, Action: restart,\n";
    const r = await run({ ...BASE, "softwareupdate -l": { out: both } });
    expect(r.res?.line).toContain("macOS Example 27.2.1-24Z99 pending");
  });
  test("an unreadable running version holds the update", async () => {
    // Fails on: the sw_vers rc check (osupdate.ts): a failed sw_vers with partial output let a major version through.
    const r = await run({ ...BASE, "sw_vers": { rc: 1, out: "27.2\n" } });
    expect(r.res?.line).toContain("the running version could not be read");
    expect(r.calls.some((c) => c.startsWith("/opt/example/fleet"))).toBe(false);
  });
  test("the dry run refuses what the real run refuses: an empty authrestart user", async () => {
    // Fails on: the order of the user check and the dryRun return (osupdate.ts): a dry run said would install for a run that would refuse.
    const r = await run(BASE, { ...CFG, authrestartUser: "" }, { dryRun: true, platform: "darwin" });
    expect(r.res?.line).toContain("no authrestart user configured");
  });
  test("a hostile label is cut and cleaned in the report", async () => {
    // Fails on: shown() on the label (osupdate.ts): the report line carried a 1 KB label with escapes.
    const evil = `* Label: macOS 27.2.1-\x1b[31m${"A".repeat(1000)}\n\tTitle: T, Version: 27.2.1, Size: 1K, Recommended: YES, Action: restart,\n`;
    const r = await run({ ...BASE, "softwareupdate -l": { out: evil } });
    expect(r.res!.line.length).toBeLessThan(200);
    expect(r.res!.line).not.toContain("\x1b");
  });
  test("the configured drain command is the one that runs, whatever its words", async () => {
    // Fails on: ...cmd in the drain and undrain argv (osupdate.ts): a fixed command ran instead of the configured one.
    const r = await run(BASE_OTHER, { ...CFG, drainCommand: ["/h.test/bin/drainer", "--flag"] });
    expect(r.calls.filter((c) => c.includes("drainer"))).toEqual(["/h.test/bin/drainer --flag drain hosta --timeout 600", "/h.test/bin/drainer --flag undrain hosta"]);
  });
  test("a busy report names exactly ten jobs and the exact count of the rest, at 10, 11 and 20,000 jobs of 80-character names", async () => {
    // Fails on: cutting each name before the join in jobsText (osupdate.ts): cutting after it showed six names and a count that hid the rest.
    for (const n of [10, 11, 20_000]) {
      const out = `still running on hosta: ${n}\n` + Array.from({ length: n }, (_, i) => `  r${i}  ${"x".repeat(80 - String(i).length - 3)}`).join("\n") + "\n";
      const r = await run({ ...BASE, "/opt/example/fleet host drain": { rc: 1, out } });
      const line = r.res!.line;
      expect(line.length).toBeLessThanOrEqual(600);
      expect(line.match(/\br\d+ x/g)).toHaveLength(10);
      expect(line.includes("r9 ")).toBe(true);
      expect(line.includes("r10 ")).toBe(false);
      if (n === 10) expect(line).not.toContain("more");
      else expect(line).toContain(`and ${n - 10} more`);
      for (const l of r.res!.log) expect(l.length).toBeLessThanOrEqual(600);
    }
  });
  test("every line the step writes is at most 600 characters, a 5,000-character host name and a long command included", async () => {
    // Fails on: shown(line, LINE_MAX) in done() and the cap in note() (osupdate.ts): a long host name equal to the local one gave a 5,452-character log line.
    const host = "a".repeat(5000);
    const long = "/opt/" + "d".repeat(900);
    const f = fake({ ...BASE, [`${long} host drain`]: { out: `DRAINED ${host}\n` } });
    const res = await osUpdateStep(f.x, host, { ...CFG, drainCommand: [long, "host"] }, { dryRun: false, platform: "darwin", localHost: host });
    // the drain ran: the long host reached the log, cut at the cap
    expect(res!.log.some((l) => l.length === 600)).toBe(true);
    expect(res!.line.length).toBeLessThanOrEqual(600);
    for (const l of res!.log) expect(l.length).toBeLessThanOrEqual(600);
    expect(res!.log.length).toBeGreaterThan(0);
    const mismatch = await osUpdateStep(fake(BASE).x, host, CFG, { dryRun: true, platform: "darwin", localHost: "hosta" });
    expect(mismatch!.line.length).toBeLessThanOrEqual(600);
    const dry = await osUpdateStep(fake(BASE).x, host, CFG, { dryRun: true, platform: "darwin", localHost: host });
    expect(dry!.line.length).toBeLessThanOrEqual(600);
  });
  test("a drain command that cannot start says why (the errno code only) and the undrain warning does not claim a mark", async () => {
    // Fails on: startFailure and notStarted (osupdate.ts): a missing command read as "drain exited 127" and the warning implied a drain had happened.
    const withCode = fake({ ...BASE });
    const x: Exec = async (argv, o) => (argv.includes("drain") ? { rc: 127, out: "", err: "ENOENT: no such file or directory, posix_spawn '/secret/path/drainer'", spawnFailed: true } : argv.includes("undrain") ? { rc: 127, out: "", err: "ENOENT", spawnFailed: true } : withCode.x(argv, o));
    const res = await osUpdateStep(x, "hosta", CFG, { dryRun: false, platform: "darwin", localHost: "hosta" });
    expect(res?.line).toBe("macOS Example 27.2.1-24Z99 pending, drain did not start (ENOENT)");
    expect(res?.line).not.toContain("secret");
    expect(res?.log.join("\n")).not.toContain("secret");
    expect(res?.log.join("\n")).toContain("the drain did not start, so no mark was set by this run");
    expect(res?.log.join("\n")).not.toContain("the mark stays");
  });
  test("a drain script that ran and exited 127 is a failed drain, not a drain that did not start", async () => {
    // Fails on: keying startFailure on spawnFailed (osupdate.ts) instead of rc 127: a started script exiting 127 (command not found inside it) was reported as no mark set.
    const r = await run({ ...BASE, "/opt/example/fleet host drain": { rc: 127, out: "" }, "/opt/example/fleet host undrain": { rc: 1 } });
    expect(r.res?.line).toBe("macOS Example 27.2.1-24Z99 pending, drain failed (rc 127)");
    expect(r.res?.log.join("\n")).toContain("the mark stays until it is undrained");
    expect(r.res?.log.join("\n")).not.toContain("did not start");
  });
  test("the host-name pattern alone refuses a host that equals the local name", async () => {
    // Fails on: !HOST_NAME.test(host) (osupdate.ts): a host argument that looks like an option reached the drain command whenever the local name matched it.
    for (const host of ["--timeout", "a b", "-x"]) {
      const r = await run(BASE, CFG, { dryRun: false, platform: "darwin", localHost: host }, host);
      expect(r.res?.line).toContain("host mismatch");
      expect(r.calls).toEqual([]);
    }
  });
  test("no drain command configured: the update is named and nothing else runs", async () => {
    // Fails on: the drainCommand check in osUpdateStep (osupdate.ts): the step ran an empty argv.
    const r = await run(BASE, { ...CFG, drainCommand: [] });
    expect(r.res?.line).toContain("no drain command configured (osUpdate.drainCommand)");
    expect(r.res?.flagged).toBe(true);
    expect(r.calls.some((c) => c.startsWith("/opt"))).toBe(false);
  });
  test("a stop signal during the drain releases the mark once, forced, and the later finally does not repeat it", async () => {
    // Fails on: onStop and force: true on the undrain (osupdate.ts): an unforced undrain is refused while oupdate stops and the host stayed drained.
    resetStopping();
    const calls: string[] = [];
    const forced: string[] = [];
    let release!: (v: { rc: number; out: string; err: string }) => void;
    const x: Exec = async (argv, opts) => {
      const k = argv.join(" ");
      calls.push(k);
      if (opts?.force) forced.push(k);
      if (k.startsWith("softwareupdate")) return { rc: 0, out: LISTING, err: "" };
      if (k.startsWith("sw_vers")) return { rc: 0, out: "27.2\n", err: "" };
      if (k.includes(" drain ")) return new Promise((res) => (release = res));
      return { rc: 0, out: "", err: "" };
    };
    const p = osUpdateStep(x, "hosta", CFG, { dryRun: false, platform: "darwin", localHost: "hosta" });
    while (!calls.some((c) => c.includes(" drain "))) await new Promise((r) => setTimeout(r, 1));
    await runStopTasks();
    expect(forced).toEqual(["/opt/example/fleet host undrain hosta"]);
    release({ rc: 143, out: "", err: "" });
    await p;
    expect(calls.filter((c) => c.includes(" undrain "))).toHaveLength(1);
    expect(forced).toEqual(["/opt/example/fleet host undrain hosta"]);
  });
  test("the normal undrain is forced too", async () => {
    // Fails on: force: true in the release call (osupdate.ts): the finally's undrain is refused once a stop begins mid-run.
    const r = await run(BASE);
    expect(r.forced).toEqual(["/opt/example/fleet host undrain hosta"]);
  });
  test("no softwareupdate -i, reboot, shutdown or sudo is ever run", async () => {
    // Fails on: any install or restart added before the install helper row is live: the argv list names it.
    const all = [await run(BASE), await run({ ...BASE, "/opt/example/fleet host drain": { rc: 1, out: BUSY } }), await run(BASE, CFG, { dryRun: true, platform: "darwin" }), await run({ ...BASE, "/opt/example/fleet host drain": { rc: 2 } }), await run(BASE, { ...CFG, maxMinorOnly: false })];
    // every call is one of the five literal commands
    for (const r of all) for (const c of r.calls) expect(/^(softwareupdate -l|sw_vers -productVersion|\/opt\/example\/fleet host drain hosta --timeout 600|\/opt\/example\/fleet host undrain hosta)$/.test(c)).toBe(true);
    for (const r of all) for (const c of r.calls) expect(/softwareupdate -i|--install|reboot|shutdown|sudo|fdesetup|credreq/.test(c)).toBe(false);
  });
});

describe("a stop signal through the real exec", () => {
  // The CLI's stop: killLive (SIGTERM, 500 ms, SIGKILL on every live command), then the stop tasks. Stub binaries stand in for the drain command.
  for (const mode of ["a drain that exits on SIGTERM", "a drain that ignores SIGTERM"]) {
    test(`${mode} and an undrain slower than the grace: one undrain runs to the end`, async () => {
      // Fails on: leaving the release to the stop task when stopping (osupdate.ts): the finally's undrain started inside killLive's grace and was SIGKILLed (rc 137), the host stayed drained.
      resetStopping();
      const dir = mkdtempSync(join(tmpdir(), "oupdate-osstop-"));
      try {
        const mark = join(dir, "undrained");
        const bin = join(dir, "drainer");
        const trap = mode.includes("ignores") ? "trap '' TERM; while :; do sleep 1; done" : "exec sleep 30";
        writeFileSync(bin, `#!/bin/sh\ncase "$2" in\n drain) ${trap} ;;\n undrain) sleep 1; echo done >> ${mark} ;;\nesac\n`);
        chmodSync(bin, 0o755);
        const x: Exec = async (argv, o) => {
          if (argv[0] === "softwareupdate") return { rc: 0, out: LISTING, err: "" };
          if (argv[0] === "sw_vers") return { rc: 0, out: "27.2\n", err: "" };
          return realExec(argv, o);
        };
        const p = osUpdateStep(x, "hosta", { ...CFG, drainCommand: [bin, "host"] }, { dryRun: false, platform: "darwin", localHost: "hosta" });
        while (liveGroups().length === 0) await new Promise((r) => setTimeout(r, 5));
        const stop = (async () => {
          await killLive();
          await runStopTasks();
        })();
        const res = await p;
        await stop;
        expect(readFileSync(mark, "utf8")).toBe("done\n");
        expect(res?.failed ?? []).not.toContain("os:undrain");
      } finally {
        resetStopping();
        rmSync(dir, { recursive: true, force: true });
      }
    }, 20_000);
  }
  test("realExec marks a command that could not be spawned, and not one that ran and exited 127", async () => {
    // Fails on: spawnFailed in realExec's catch (exec.ts): a missing command and a script that exits 127 looked the same.
    const dir = mkdtempSync(join(tmpdir(), "oupdate-spawn-"));
    try {
      const missing = await realExec([join(dir, "absent")]);
      expect(missing.rc).toBe(127);
      expect(missing.spawnFailed).toBe(true);
      const script = join(dir, "x127");
      writeFileSync(script, "#!/bin/sh\nexit 127\n");
      chmodSync(script, 0o755);
      const ran = await realExec([script]);
      expect(ran.rc).toBe(127);
      expect(ran.spawnFailed).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("an undrain that a stop killed is redone by the stop task", async () => {
    // Fails on: the killed() retry in the stop task (osupdate.ts): an undrain SIGKILLed mid-run (rc 137) was never repeated.
    resetStopping();
    let tries = 0;
    const x: Exec = async (argv) => {
      const k = argv.join(" ");
      if (k.startsWith("softwareupdate")) return { rc: 0, out: LISTING, err: "" };
      if (k.startsWith("sw_vers")) return { rc: 0, out: "27.2\n", err: "" };
      if (k.includes(" drain ")) {
        await runStopTasks();
        return { rc: 143, out: "", err: "" };
      }
      tries++;
      return { rc: tries === 1 ? 137 : 0, out: "", err: "" };
    };
    await osUpdateStep(x, "hosta", CFG, { dryRun: false, platform: "darwin", localHost: "hosta" });
    expect(tries).toBe(2);
  });
});

describe("apply.osUpdate config", () => {
  test("authrestartUser is a short user name: spaces, shell syntax, options and paths are errors", () => {
    // Fails on: the USER_NAME pattern in osUser (config.ts): a value with ; $( ) a leading - or a newline reached the helper slot.
    const parse = (u: string) => parseApplyConfig(JSON.stringify({ apply: { stateDir: "/state.test", osUpdate: { authrestartUser: u } } }), "hosta");
    for (const bad of ["a b", "a;rm -rf /", "$(id)", "-root", "root\n", "../x", "Root", "1abc", "a".repeat(33)]) expect(() => parse(bad)).toThrow("authrestartUser");
    for (const ok of ["ops", "_ops", "a-b_c9", "a".repeat(32)]) expect(parse(ok).osUpdate.authrestartUser).toBe(ok);
  });
  const parse = (osUpdate?: unknown) => parseApplyConfig(JSON.stringify({ apply: { stateDir: "/state.test", ...(osUpdate === undefined ? {} : { osUpdate }) } }), "hosta");
  test("defaults are off, minor-only, 600 s, no labels, no user", () => {
    // Fails on: a default in parseOsUpdate or OS_UPDATE_DEFAULTS (config.ts, osupdate.ts): the step turned on by itself.
    expect(parse().osUpdate).toEqual({ enabled: false, drainTimeoutS: 600, maxMinorOnly: true, allowLabels: [], authrestartUser: "", drainCommand: [] });
  });
  test("drainCommand is a list of words with an absolute path first", () => {
    // Fails on: drainCommand() in config.ts: a bare name (found on PATH), spaces in a word or an empty list reached the step.
    const parse = (c: unknown) => parseApplyConfig(JSON.stringify({ apply: { stateDir: "/state.test", osUpdate: { drainCommand: c } } }), "hosta");
    expect(parse(["/opt/example/fleet", "host"]).osUpdate.drainCommand).toEqual(["/opt/example/fleet", "host"]);
    for (const bad of [["drainer", "host"], ["/opt/example/fleet host"], ["/opt/x", "a b"], ["/opt/x", "a\u0000b"], ["/opt/x", "a\u001b[31m"], ["/opt/x", "a\u009bb"], ["/opt/x", "a\u200bb"], ["/opt/x", "a\ufeffb"], ["/opt/x", "a".repeat(4097)], ["/opt/x\n"], "/opt/x", [1], ["/opt/x", ...Array.from({ length: 64 }, () => "w")]]) expect(() => parse(bad)).toThrow("drainCommand");
    expect(parse([]).osUpdate.drainCommand).toEqual([]);
    expect(parse(["/opt/x", "a".repeat(4096)]).osUpdate.drainCommand[1]).toHaveLength(4096);
    expect(parse(["/opt/x", ...Array.from({ length: 63 }, () => "w")]).osUpdate.drainCommand).toHaveLength(64);
  });
  test("a given osUpdate keeps the other defaults, maxMinorOnly stays true", () => {
    // Fails on: the maxMinorOnly default in parseOsUpdate (config.ts): setting one key turned the major-version guard off.
    expect(parse({ enabled: true }).osUpdate).toEqual({ enabled: true, drainTimeoutS: 600, maxMinorOnly: true, allowLabels: [], authrestartUser: "", drainCommand: [] });
  });
  test("values are read, and a wrong type or an unknown key is an error that names it", () => {
    // Fails on: the key list and type checks in parseOsUpdate (config.ts): a typo'd key was ignored.
    expect(parse({ enabled: true, drainTimeoutS: 30, maxMinorOnly: false, allowLabels: ["a"], authrestartUser: "ops" }).osUpdate).toEqual({ enabled: true, drainTimeoutS: 30, maxMinorOnly: false, allowLabels: ["a"], authrestartUser: "ops", drainCommand: [] });
    expect(() => parse({ enable: true })).toThrow("apply.osUpdate: unknown key enable");
    expect(() => parse({ enabled: "yes" })).toThrow("apply.osUpdate.enabled must be true or false");
    expect(() => parse({ drainTimeoutS: 0 })).toThrow("apply.osUpdate.drainTimeoutS");
    expect(() => parse({ maxMinorOnly: 1 })).toThrow("apply.osUpdate.maxMinorOnly must be true or false");
    expect(() => parse({ drainTimeoutS: 3601 })).toThrow("apply.osUpdate.drainTimeoutS");
    expect(() => parse({ drainTimeoutS: 9 })).toThrow("must be at least 10");
    expect(parse({ drainTimeoutS: 10 }).osUpdate.drainTimeoutS).toBe(10);
    expect(parse({ drainTimeoutS: 3600 }).osUpdate.drainTimeoutS).toBe(3600);
  });
});
