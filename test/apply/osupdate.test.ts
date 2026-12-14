import { describe, expect, test } from "bun:test";
import { OS_UPDATE_DEFAULTS, osUpdateStep, parsePendingOs, runningJobs, type OsUpdateConfig } from "../../src/apply/osupdate.ts";
import type { Exec } from "../../src/apply/exec.ts";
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
const CFG: OsUpdateConfig = { ...OS_UPDATE_DEFAULTS, enabled: true, authrestartUser: "ops" };

/** A scripted exec: records every argv; each command answers from `a`, a missing key is rc 0 with no output. */
function fake(a: Record<string, { rc?: number; out?: string }> = {}) {
  const calls: string[] = [];
  const x: Exec = async (argv) => {
    const k = argv.join(" ");
    calls.push(k);
    const key = Object.keys(a).find((p) => k.startsWith(p));
    const r = key ? a[key]! : {};
    return { rc: r.rc ?? 0, out: r.out ?? "", err: "" };
  };
  return { x, calls };
}
const BASE = { "softwareupdate -l": { out: LISTING }, "sw_vers": { out: "27.2\n" }, "drain-tool host drain": { out: "DRAINED hosta\n" } };
const run = (a: Record<string, { rc?: number; out?: string }>, cfg = CFG, o = { dryRun: false, platform: "darwin" }) => {
  const f = fake(a);
  return osUpdateStep(f.x, "hosta", cfg, o).then((res) => ({ res, calls: f.calls }));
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
    expect(r.calls.filter((c) => c.startsWith("drain-tool"))).toEqual([]);
  });
  test("nothing pending, or only an update without a restart: none pending, no drain", async () => {
    // Fails on: the restart filter (osupdate.ts): a restart-less update started a drain.
    const none = await run({ ...BASE, "softwareupdate -l": { out: "No new software available.\n" } });
    expect(none.res?.line).toBe("none pending");
    const tool = await run({ ...BASE, "softwareupdate -l": { out: LISTING.split("* Label: Example Tool")[0]!.replace(/\* Label: macOS[^]*$/, "") + "* Label: Example Tool-1.0\n\tTitle: T, Version: 1.0, Size: 1K, Recommended: YES,\n" } });
    expect(tool.res?.line).toBe("none pending");
    expect(tool.calls.some((c) => c.startsWith("drain-tool"))).toBe(false);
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
    expect(held.calls.some((c) => c.startsWith("drain-tool"))).toBe(false);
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
    expect(r.calls.some((c) => c.startsWith("drain-tool"))).toBe(false);
  });
  test("DRAINED: the drain ran with the host and the timeout, the mark is released, nothing else ran", async () => {
    // Fails on: the DRAINED check and the undrain in the finally (osupdate.ts): a drained host stayed marked, or the timeout was dropped.
    const r = await run(BASE, { ...CFG, drainTimeoutS: 90 });
    expect(r.res?.line).toBe("macOS Example 27.2.1-24Z99 pending, hosta drained; the install is not available yet");
    expect(r.calls.filter((c) => c.startsWith("drain-tool"))).toEqual(["drain-tool host drain hosta --timeout 90", "drain-tool host undrain hosta"]);
  });
  test("exit 0 without the DRAINED line is not a drain", async () => {
    // Fails on: the includes(`DRAINED host`) test (osupdate.ts): a silent exit 0 was taken as drained.
    const r = await run({ ...BASE, "drain-tool host drain": { rc: 0, out: "" } });
    expect(r.res?.line).toContain("drain failed");
    expect(r.res?.failed).toEqual(["os:drain"]);
  });
  test("busy (exit 1): the running jobs are reported, the host is flagged, the mark is released", async () => {
    // Fails on: the rc 1 branch and the finally (osupdate.ts): a busy host went on to install, or the mark stayed after the timeout.
    const r = await run({ ...BASE, "drain-tool host drain": { rc: 1, out: BUSY } });
    expect(r.res?.line).toBe("macOS Example 27.2.1-24Z99 pending, host busy (r1 build example, r2 gate other): not installed");
    expect(r.res?.flagged).toBe(true);
    expect(r.calls.filter((c) => c.startsWith("drain-tool host undrain"))).toEqual(["drain-tool host undrain hosta"]);
  });
  test("a drain that throws still releases the mark and the error propagates", async () => {
    // Fails on: the try/finally around the drain (osupdate.ts): a thrown drain left the host marked.
    const calls: string[] = [];
    const x: Exec = async (argv) => {
      const k = argv.join(" ");
      calls.push(k);
      if (k.startsWith("drain-tool host drain")) throw new Error("boom");
      return { rc: 0, out: k.startsWith("softwareupdate") ? LISTING : "27.2\n", err: "" };
    };
    await expect(osUpdateStep(x, "hosta", CFG, { dryRun: false, platform: "darwin" })).rejects.toThrow("boom");
    expect(calls).toContain("drain-tool host undrain hosta");
  });
  test("a failed undrain is os:undrain", async () => {
    // Fails on: the undrain rc check (osupdate.ts): a mark left behind went unreported.
    const r = await run({ ...BASE, "drain-tool host undrain": { rc: 1 } });
    expect(r.res?.failed).toEqual(["os:undrain"]);
    expect(r.res?.log.join("\n")).toContain("WARNING drain-tool host undrain hosta exited 1");
  });
  test("no softwareupdate -i, reboot, shutdown or sudo is ever run", async () => {
    // Fails on: any install or restart added before the install helper row is live: the argv list names it.
    const all = [await run(BASE), await run({ ...BASE, "drain-tool host drain": { rc: 1, out: BUSY } }), await run(BASE, CFG, { dryRun: true, platform: "darwin" })];
    for (const r of all) for (const c of r.calls) expect(/softwareupdate -i|reboot|shutdown|sudo|fdesetup|credreq/.test(c)).toBe(false);
  });
});

describe("apply.osUpdate config", () => {
  const parse = (osUpdate?: unknown) => parseApplyConfig(JSON.stringify({ apply: { stateDir: "/state.test", ...(osUpdate === undefined ? {} : { osUpdate }) } }), "hosta");
  test("defaults are off, minor-only, 600 s, no labels, no user", () => {
    // Fails on: a default in parseOsUpdate or OS_UPDATE_DEFAULTS (config.ts, osupdate.ts): the step turned on by itself.
    expect(parse().osUpdate).toEqual({ enabled: false, drainTimeoutS: 600, maxMinorOnly: true, allowLabels: [], authrestartUser: "" });
  });
  test("a given osUpdate keeps the other defaults, maxMinorOnly stays true", () => {
    // Fails on: the maxMinorOnly default in parseOsUpdate (config.ts): setting one key turned the major-version guard off.
    expect(parse({ enabled: true }).osUpdate).toEqual({ enabled: true, drainTimeoutS: 600, maxMinorOnly: true, allowLabels: [], authrestartUser: "" });
  });
  test("values are read, and a wrong type or an unknown key is an error that names it", () => {
    // Fails on: the key list and type checks in parseOsUpdate (config.ts): a typo'd key was ignored.
    expect(parse({ enabled: true, drainTimeoutS: 30, maxMinorOnly: false, allowLabels: ["a"], authrestartUser: "ops" }).osUpdate).toEqual({ enabled: true, drainTimeoutS: 30, maxMinorOnly: false, allowLabels: ["a"], authrestartUser: "ops" });
    expect(() => parse({ enable: true })).toThrow("apply.osUpdate: unknown key enable");
    expect(() => parse({ enabled: "yes" })).toThrow("apply.osUpdate.enabled must be true or false");
    expect(() => parse({ drainTimeoutS: 0 })).toThrow("apply.osUpdate.drainTimeoutS");
    expect(() => parse({ maxMinorOnly: 1 })).toThrow("apply.osUpdate.maxMinorOnly must be true or false");
  });
});
