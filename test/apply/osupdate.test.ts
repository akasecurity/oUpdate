import { describe, expect, test } from "bun:test";
import { OS_HELPER, OS_OWNER, OS_UPDATE_DEFAULTS, goAheadFor, osUpdateStep, parsePendingOs, runningJobs, shown, type GoAhead, type OsUpdateConfig, type OsUpdateIo } from "../../src/apply/osupdate.ts";
import { killLive, liveGroups, realExec, resetStopping, runStopTasks, STOPPING_NOT_STARTED, type Exec } from "../../src/apply/exec.ts";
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
const CMD = "/opt/example/drain";
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const DAY = 86_400_000;
export const GO: GoAhead = { host: "hosta", ref: "ref-1", by: "lead", date: ymd(new Date(Date.now() - DAY)), expires: ymd(new Date(Date.now() + 30 * DAY)), labels: [] };
const PWCMD = "/opt/example/vault";
// The canary password is built at run time from parts: no file of the repo carries it whole.
const CANARY = ["can", "ary-pw-", String(process.pid), " x'\"$y"].join("");
const CFG: OsUpdateConfig = { ...OS_UPDATE_DEFAULTS, enabled: true, authrestartUser: "ops", drainCommand: [CMD, "host"], passwordCommand: [PWCMD, "--stdout"], go: [GO] };
const STATE = "/state.test";
/** An in-memory state directory; `ev` records every write and remove in order with the commands a run issues. */
function mem(ev: string[] = [], files: Record<string, string> = {}): OsUpdateIo & { files: Map<string, string>; written: string[] } {
  const m = new Map(Object.entries(files));
  const written: string[] = [];
  return {
    files: m,
    written,
    read: async (p) => m.get(p),
    write: async (p, t) => void (ev.push(`write ${p.split("/").at(-1)}`), written.push(t), m.set(p, t)),
    remove: async (p) => void (ev.push(`remove ${p.split("/").at(-1)}`), m.delete(p)),
  };
}
/** The answers every non-drain command gets in a hand-written exec: the listing, the version, FileVault on and the helper allowed. */
// The helper's armed line is read from scripts/os-update itself, so the rows below fail when the script and the step's reading of it part.
const HELPER_ARMED_TEXT = /echo "(os-update: the authenticated restart is armed[^"]*)" >&2/.exec(readFileSync(join(import.meta.dir, "../../scripts/os-update"), "utf8"))![1]!;
const HELPER_ARMED = `${HELPER_ARMED_TEXT}\n`;
const pre = (argv: string[]): { rc: number; out: string; err: string } | undefined => {
  const k = argv.join(" ");
  if (k.startsWith("/usr/sbin/softwareupdate")) return { rc: 0, out: LISTING, err: "" };
  if (k.startsWith("fdesetup status")) return { rc: 0, out: "FileVault is On.\n", err: "" };
  if (k.startsWith("fdesetup supportsauthrestart")) return { rc: 0, out: "true\n", err: "" };
  if (k.startsWith("sysctl")) return { rc: 0, out: "{ sec = 100 }\n", err: "" };
  if (k.startsWith("/usr/bin/sw_vers")) return { rc: 0, out: "27.2\n", err: "" };
  if (k.startsWith(`sudo -n ${OS_HELPER} install `)) return { rc: 0, out: HELPER_ARMED, err: "" };
  if (k.startsWith("test -x") || k.startsWith("test -f") || k.startsWith("grep -qF") || k.startsWith("sudo -n")) return { rc: 0, out: "", err: "" };
  if (k.startsWith(PWCMD)) return { rc: 0, out: CANARY, err: "" };
  return undefined;
};
/** An in-memory lock table: take is false while another holder has the path. */
function lockTable(held: Set<string> = new Set()) {
  return { held, take: async (p: string) => (held.has(p) ? false : (held.add(p), true)), release: async (p: string) => void held.delete(p) };
}
const NOINST = { "sudo -n /usr/local/sbin/os-update install": { rc: 1 } };
const opts = (io: OsUpdateIo = mem(), extra: Record<string, unknown> = {}) => ({ dryRun: false, platform: "darwin", localHost: "hosta", stateDir: STATE, io, reload: async () => CFG, lock: lockTable(), ...extra });

/** A scripted exec: records every argv; each command answers from `a`, a missing key is rc 0 with no output. */
function fake(a: Record<string, { rc?: number; out?: string; err?: string; timedOut?: boolean }> = {}, ev: string[] = []) {
  const calls: string[] = [];
  const forced: string[] = [];
  const seen: { k: string; argv: string[]; opts?: Parameters<Exec>[1] }[] = [];
  const x: Exec = async (argv, opts) => {
    const k = argv.join(" ");
    calls.push(k);
    seen.push({ k, argv, opts });
    ev.push(`run ${k}`);
    if (opts?.force) forced.push(k);
    const key = Object.keys(a).filter((p) => k.startsWith(p)).sort((m, n) => n.length - m.length)[0];
    // The helper's install, unless a row says otherwise, arms the restart and exits 0 (the real helper prints the armed line first).
    const r = key ? a[key]! : k.startsWith(`sudo -n ${OS_HELPER} install `) ? { out: HELPER_ARMED } : {};
    return { rc: r.rc ?? 0, out: r.out ?? "", err: r.err ?? "", ...(r.timedOut ? { timedOut: true } : {}) };
  };
  return { x, calls, forced, seen };
}
const READY = { "fdesetup status": { out: "FileVault is On.\n" }, "fdesetup supportsauthrestart": { out: "true\n" }, "sysctl": { out: "{ sec = 100, usec = 0 } Mon Dec 14\n" } };
const VAULT = { [PWCMD]: { out: CANARY } };
const BASE_OTHER = { ...READY, ...VAULT, "/usr/sbin/softwareupdate -l": { out: LISTING }, "/usr/bin/sw_vers": { out: "27.2\n" }, "/h.test/bin/drainer --flag drain": { out: "DRAINED hosta\n" } };
const BASE = { ...READY, ...VAULT, "/usr/sbin/softwareupdate -l": { out: LISTING }, "/usr/bin/sw_vers": { out: "27.2\n" }, "/opt/example/drain host drain": { out: "DRAINED hosta\n" } };
const run = (a: Record<string, { rc?: number; out?: string; err?: string; timedOut?: boolean }>, cfg = CFG, o: { dryRun: boolean; platform: string; localHost?: string; bin?: string } = { dryRun: false, platform: "darwin" }, host = "hosta", files: Record<string, string> = {}) => {
  const ev: string[] = [];
  const io = mem(ev, files);
  const f = fake(a, ev);
  return osUpdateStep(f.x, host, cfg, { localHost: "hosta", stateDir: STATE, io, reload: async () => cfg, lock: lockTable(), ...o }).then((res) => ({ res, calls: f.calls, forced: f.forced, seen: f.seen, ev, io }));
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
    const r = await run({ ...BASE, "/usr/sbin/softwareupdate -l": { out: `* Label: macOS Example\n\t${detail}\n` } });
    expect(r.res?.line).toContain("28.0 is a new major version");
    expect(r.calls.some((c) => c.startsWith("/opt/example/drain"))).toBe(false);
  });
  test("shown strips control bytes and ANSI and cuts at 80 characters", () => {
    // Fails on: the strip and the cut in shown (osupdate.ts): a hostile label reached the log with its escapes and its length.
    expect(shown("a\x1b[31mred\x1b[0m\nb\x07")).toBe("ared b");
    expect(shown("x".repeat(500))).toHaveLength(80);
  });
  test("shown strips C1 controls and bidi controls, and never leaves half of a surrogate pair at the cut", () => {
    // Fails on: the strip and the cut in shown (osupdate.ts): a label with NEL or a right-to-left override reordered the log line, and a cut inside an emoji left a lone surrogate.
    expect(shown("a\u0085b\u009fc\u0080d")).toBe("a b c d");
    expect(shown("a\u202eb\u2066c\u2069d\u200ee\u200ff\u061cg\u202ah")).toBe("abcdefgh");
    expect(shown("x".repeat(79) + "\u{1f600}")).toBe("x".repeat(79));
    expect(shown("x".repeat(78) + "\u{1f600}")).toBe("x".repeat(78) + "\u{1f600}");
    expect(shown("a\ud800b\udc00c")).toBe("a b c");
    // The line separators would start a new line in a renderer that breaks on them: a label cannot forge a second log line.
    expect(shown("macOS 27.2.1\u2028os update: installed\u2029more")).toBe("macOS 27.2.1 os update: installed more");
    // The 79-character case above cuts between the two halves of the pair: nothing of the pair is left.
    expect(/[\ud800-\udbff]/.test(shown("x".repeat(79) + "\u{1f600}"))).toBe(false);
  });
  test("the step calls softwareupdate and sw_vers by absolute path, never by a name found on PATH", async () => {
    // Fails on: the argv of the list and version calls in osupdate.ts: a scheduled job's PATH decided which program read the pending update.
    const r = await run(BASE);
    expect(r.calls).toContain("/usr/sbin/softwareupdate -l");
    expect(r.calls).toContain("/usr/bin/sw_vers -productVersion");
    expect(r.calls.filter((c) => /^(softwareupdate|sw_vers)\b/.test(c))).toEqual([]);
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
    expect(r.res?.line).toBe("would install macOS Example 27.2.1-24Z99 after draining hosta (go-ahead ref-1)");
    expect(r.calls.filter((c) => c.startsWith("/opt/example/drain"))).toEqual([]);
  });
  test("nothing pending, or only an update without a restart: none pending, no drain", async () => {
    // Fails on: the restart filter (osupdate.ts): a restart-less update started a drain.
    const none = await run({ ...BASE, "/usr/sbin/softwareupdate -l": { out: "No new software available.\n" } });
    expect(none.res?.line).toBe("none pending");
    const tool = await run({ ...BASE, "/usr/sbin/softwareupdate -l": { out: LISTING.split("* Label: Example Tool")[0]!.replace(/\* Label: macOS[^]*$/, "") + "* Label: Example Tool-1.0\n\tTitle: T, Version: 1.0, Size: 1K, Recommended: YES,\n" } });
    expect(tool.res?.line).toBe("none pending");
    expect(tool.calls.some((c) => c.startsWith("/opt/example/drain"))).toBe(false);
  });
  test("a failed listing is os:list, nothing else runs", async () => {
    // Fails on: the listing rc check (osupdate.ts): an unreadable listing counted as nothing pending.
    const r = await run({ ...BASE, "/usr/sbin/softwareupdate -l": { rc: 1 } });
    expect(r.res?.failed).toEqual(["os:list"]);
    expect(r.calls).toEqual(["/usr/sbin/softwareupdate -l"]);
  });
  test("a new major version is held with maxMinorOnly and taken without it", async () => {
    // Fails on: the major compare (osupdate.ts): a major upgrade was installed on a minor-only host.
    const major = { ...BASE, "/usr/bin/sw_vers": { out: "26.4\n" } };
    const held = await run(major);
    expect(held.res?.line).toContain("is a new major version");
    expect(held.res?.flagged).toBe(true);
    expect(held.calls.some((c) => c.startsWith("/opt/example/drain"))).toBe(false);
    const open = await run(major, { ...CFG, maxMinorOnly: false });
    expect(open.res?.line).toContain("installed");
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
    expect(r.calls.some((c) => c.startsWith("/opt/example/drain"))).toBe(false);
  });
  test("DRAINED: the drain ran with the host and the timeout, a failed install releases the mark", async () => {
    // Fails on: the DRAINED check and the undrain in the finally (osupdate.ts): a drained host stayed marked, or the timeout was dropped.
    const r = await run({ ...BASE, ...NOINST }, { ...CFG, drainTimeoutS: 90 });
    expect(r.res?.line).toBe("macOS Example 27.2.1-24Z99 FAILED to install (rc 1); hosta undrained");
    expect(r.calls.filter((c) => c.startsWith("/opt/example/drain"))).toEqual(["/opt/example/drain host drain hosta --timeout 90", "/opt/example/drain host undrain hosta"]);
  });
  test("exit 0 without the DRAINED line is not a drain", async () => {
    // Fails on: the includes(`DRAINED host`) test (osupdate.ts): a silent exit 0 was taken as drained.
    const r = await run({ ...BASE, "/opt/example/drain host drain": { rc: 0, out: "" } });
    expect(r.res?.line).toContain("drain command did not print DRAINED hosta");
    expect(r.res?.failed).toEqual(["os:drain"]);
  });
  test("busy (exit 1): the running jobs are reported, the host is flagged, the mark is released", async () => {
    // Fails on: the rc 1 branch and the finally (osupdate.ts): a busy host went on to install, or the mark stayed after the timeout.
    const r = await run({ ...BASE, "/opt/example/drain host drain": { rc: 1, out: BUSY } });
    expect(r.res?.line).toBe("macOS Example 27.2.1-24Z99 pending, host busy (r1 build example, r2 gate other): not installed");
    expect(r.res?.flagged).toBe(true);
    expect(r.calls.filter((c) => c.startsWith("/opt/example/drain host undrain"))).toEqual(["/opt/example/drain host undrain hosta"]);
  });
  test("a drain that throws still releases the mark and the error propagates", async () => {
    // Fails on: the try/finally around the drain (osupdate.ts): a thrown drain left the host marked.
    const calls: string[] = [];
    const x: Exec = async (argv) => {
      const k = argv.join(" ");
      calls.push(k);
      if (k.startsWith("/opt/example/drain host drain")) throw new Error("boom");
      return pre(argv) ?? { rc: 0, out: "", err: "" };
    };
    await expect(osUpdateStep(x, "hosta", CFG, opts())).rejects.toThrow("boom");
    expect(calls.filter((c) => c === "/opt/example/drain host undrain hosta")).toHaveLength(1);
  });
  test("a failed undrain is os:undrain", async () => {
    // Fails on: the undrain rc check (osupdate.ts): a mark left behind went unreported.
    const r = await run({ ...BASE, ...NOINST, "/opt/example/drain host undrain": { rc: 1 } });
    expect(r.res?.failed).toEqual(["os:install", "os:undrain"]);
    expect(r.res?.log.join("\n")).toContain("WARNING /opt/example/drain host undrain hosta exited 1");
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
    const a = await run({ ...BASE, "/usr/sbin/softwareupdate -l": { out: lbl } });
    expect(a.res?.line).toContain("its label (28) and its version (27.3) disagree");
    expect(a.calls.some((c) => c.startsWith("/opt/example/drain"))).toBe(false);
    const hidden = "* Label: macOS 28.0-1\n\tTitle: macOS Version: 27.9, Version: 28.0, Size: 1K, Recommended: YES, Action: restart,\n";
    const b = await run({ ...BASE, "/usr/sbin/softwareupdate -l": { out: hidden } });
    expect(b.res?.line).toContain("28.0 is a new major version");
    expect(b.calls.some((c) => c.startsWith("/opt/example/drain"))).toBe(false);
  });
  test("a later minor update is taken when the first is a major one", async () => {
    // Fails on: the loop over every restart entry (osupdate.ts): only the first entry was looked at and the host stayed unpatched.
    const both = "* Label: macOS Tahoe 28.0-1\n\tTitle: T, Version: 28.0, Size: 1K, Recommended: YES, Action: restart,\n* Label: macOS Example 27.2.1-24Z99\n\tTitle: T, Version: 27.2.1, Size: 1K, Recommended: YES, Action: restart,\n";
    const r = await run({ ...BASE, "/usr/sbin/softwareupdate -l": { out: both } });
    expect(r.res?.line).toContain("macOS Example 27.2.1-24Z99 installed");
  });
  test("an unreadable running version holds the update", async () => {
    // Fails on: the sw_vers rc check (osupdate.ts): a failed sw_vers with partial output let a major version through.
    const r = await run({ ...BASE, "/usr/bin/sw_vers": { rc: 1, out: "27.2\n" } });
    expect(r.res?.line).toContain("the running version could not be read");
    expect(r.calls.some((c) => c.startsWith("/opt/example/drain"))).toBe(false);
  });
  test("the dry run refuses what the real run refuses: an empty authrestart user", async () => {
    // Fails on: the order of the user check and the dryRun return (osupdate.ts): a dry run said would install for a run that would refuse.
    const r = await run(BASE, { ...CFG, authrestartUser: "" }, { dryRun: true, platform: "darwin" });
    expect(r.res?.line).toContain("no authrestart user configured");
  });
  test("a hostile label is cut and cleaned in the report", async () => {
    // Fails on: shown() on the label (osupdate.ts): the report line carried a 1 KB label with escapes.
    const evil = `* Label: macOS 27.2.1-\x1b[31m${"A".repeat(1000)}\n\tTitle: T, Version: 27.2.1, Size: 1K, Recommended: YES, Action: restart,\n`;
    const r = await run({ ...BASE, "/usr/sbin/softwareupdate -l": { out: evil } });
    expect(r.res!.line.length).toBeLessThan(200);
    expect(r.res!.line).not.toContain("\x1b");
  });
  test("the configured drain command is the one that runs, whatever its words", async () => {
    // Fails on: ...cmd in the drain and undrain argv (osupdate.ts): a fixed command ran instead of the configured one.
    const r = await run({ ...BASE_OTHER, ...NOINST }, { ...CFG, drainCommand: ["/h.test/bin/drainer", "--flag"] });
    expect(r.calls.filter((c) => c.startsWith("/h.test/bin/drainer"))).toEqual(["/h.test/bin/drainer --flag drain hosta --timeout 600", "/h.test/bin/drainer --flag undrain hosta"]);
  });
  test("a busy report names exactly ten jobs and the exact count of the rest, at 10, 11 and 20,000 jobs of 80-character names", async () => {
    // Fails on: cutting each name before the join in jobsText (osupdate.ts): cutting after it showed six names and a count that hid the rest.
    for (const n of [10, 11, 20_000]) {
      const out = `still running on hosta: ${n}\n` + Array.from({ length: n }, (_, i) => `  r${i}  ${"x".repeat(80 - String(i).length - 3)}`).join("\n") + "\n";
      const r = await run({ ...BASE, "/opt/example/drain host drain": { rc: 1, out } });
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
    const f = fake({ ...BASE, ...NOINST, [`${long} host drain`]: { out: `DRAINED ${host}\n` } });
    const res = await osUpdateStep(f.x, host, { ...CFG, go: [{ ...GO, host }], drainCommand: [long, "host"] }, opts(mem(), { localHost: host }));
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
    const res = await osUpdateStep(x, "hosta", CFG, opts());
    expect(res?.line).toBe("macOS Example 27.2.1-24Z99 pending, drain did not start (ENOENT)");
    expect(res?.line).not.toContain("secret");
    expect(res?.log.join("\n")).not.toContain("secret");
    expect(res?.log.join("\n")).toContain("the drain did not start, so no mark was set by this run");
    expect(res?.log.join("\n")).not.toContain("the mark stays");
  });
  test("a drain script that ran and exited 127 is a failed drain, not a drain that did not start", async () => {
    // Fails on: keying startFailure on spawnFailed (osupdate.ts) instead of rc 127: a started script exiting 127 (command not found inside it) was reported as no mark set.
    const r = await run({ ...BASE, "/opt/example/drain host drain": { rc: 127, out: "" }, "/opt/example/drain host undrain": { rc: 1 } });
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
      const p = pre(argv);
      if (p) return p;
      if (k.includes(" drain ")) return new Promise((res) => (release = res));
      return { rc: 0, out: "", err: "" };
    };
    const p = osUpdateStep(x, "hosta", CFG, opts());
    while (!calls.some((c) => c.includes(" drain "))) await new Promise((r) => setTimeout(r, 1));
    await runStopTasks();
    expect(forced).toEqual(["/opt/example/drain host undrain hosta"]);
    release({ rc: 143, out: "", err: "" });
    await p;
    expect(calls.filter((c) => c.includes(" undrain "))).toHaveLength(1);
    expect(forced).toEqual(["/opt/example/drain host undrain hosta"]);
  });
  test("the normal undrain is forced too", async () => {
    // Fails on: force: true in the release call (osupdate.ts): the finally's undrain is refused once a stop begins mid-run.
    const r = await run({ ...BASE, ...NOINST });
    expect(r.forced).toEqual(["/opt/example/drain host undrain hosta"]);
  });
  test("the only privileged call the step ever makes is the helper's install row (its restart is the update's): no authrestart, reboot, shutdown, --restart or direct softwareupdate -i", async () => {
    // Fails on: any other restart or install argv added to the step (osupdate.ts), the helper's old authrestart row called again, or an install before the drain: the argv list of every path names it.
    const HELPER_INSTALL = `sudo -n ${OS_HELPER} install `;
    const all = [
      await run(BASE),
      await run({ ...BASE, "/opt/example/drain host drain": { rc: 1, out: BUSY } }),
      await run(BASE, CFG, { dryRun: true, platform: "darwin" }),
      await run({ ...BASE, ...NOINST }),
      await run({ ...BASE, [HELPER_INSTALL.trim()]: { rc: 1, out: "os-update: the authenticated restart could not be armed (fdesetup exited 1): nothing installed\n" } }),
      await run({ ...BASE, "fdesetup supportsauthrestart": { out: "false\n" } }),
      await run({ ...BASE, "/opt/example/drain host drain": { rc: 2 } }),
    ];
    const seen = all.flatMap((r) => r.calls);
    expect(seen.some((c) => c.startsWith(HELPER_INSTALL))).toBe(true);
    for (const c of seen) {
      expect(/reboot|shutdown|--restart|softwareupdate -i|softwareupdate --install|\bshutdown -r|fdesetup authrestart|credreq/.test(c)).toBe(false);
      if (/authrestart/.test(c)) expect(c).toBe("fdesetup supportsauthrestart");
      if (/^sudo /.test(c)) expect(c.startsWith(HELPER_INSTALL) || c.startsWith(`sudo -n -l ${OS_HELPER} install `)).toBe(true);
    }
    // the install (which restarts the host) only ever runs after a drain
    for (const r of all) if (r.calls.some((c) => c.startsWith(HELPER_INSTALL))) expect(r.calls.some((c) => c.startsWith("/opt/example/drain host drain"))).toBe(true);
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
          const p = pre(argv);
          if (p) return p;
          return realExec(argv, o);
        };
        const p = osUpdateStep(x, "hosta", { ...CFG, drainCommand: [bin, "host"] }, opts());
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
      const p = pre(argv);
      if (p) return p;
      if (k.includes(" drain ")) {
        await runStopTasks();
        return { rc: 143, out: "", err: "" };
      }
      tries++;
      return { rc: tries === 1 ? 137 : 0, out: "", err: "" };
    };
    await osUpdateStep(x, "hosta", CFG, opts());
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
    expect(parse().osUpdate).toEqual({ enabled: false, drainTimeoutS: 600, maxMinorOnly: true, allowLabels: [], authrestartUser: "", drainCommand: [], drainVia: "", passwordCommand: [], volumeOwner: "", go: [], services: [], pendingMaxAgeDays: 3 });
  });
  test("drainCommand is a list of words with an absolute path first", () => {
    // Fails on: drainCommand() in config.ts: a bare name (found on PATH), spaces in a word or an empty list reached the step.
    const parse = (c: unknown) => parseApplyConfig(JSON.stringify({ apply: { stateDir: "/state.test", osUpdate: { drainCommand: c } } }), "hosta");
    expect(parse(["/opt/example/drain", "host"]).osUpdate.drainCommand).toEqual(["/opt/example/drain", "host"]);
    for (const bad of [["drainer", "host"], ["/opt/example/drain host"], ["/opt/x", "a b"], ["/opt/x", "a\u0000b"], ["/opt/x", "a\u001b[31m"], ["/opt/x", "a\u009bb"], ["/opt/x", "a\u200bb"], ["/opt/x", "a\ufeffb"], ["/opt/x", "a".repeat(4097)], ["/opt/x\n"], "/opt/x", [1], ["/opt/x", ...Array.from({ length: 64 }, () => "w")]]) expect(() => parse(bad)).toThrow("drainCommand");
    expect(parse([]).osUpdate.drainCommand).toEqual([]);
    expect(parse(["/opt/x", "a".repeat(4096)]).osUpdate.drainCommand[1]).toHaveLength(4096);
    expect(parse(["/opt/x", ...Array.from({ length: 63 }, () => "w")]).osUpdate.drainCommand).toHaveLength(64);
  });
  test.each(["\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2066", "\u2067", "\u2068", "\u2069", "\u200e", "\u200f", "\u061c"])("a bidi control %j in a drain or password command word is refused", (ch) => {
    // Fails on: the character class in drainCommand() and passwordCommand() (config.ts): a word that reorders what the operator reads reached the log and the step.
    const parse = (o: unknown) => parseApplyConfig(JSON.stringify({ apply: { stateDir: "/state.test", osUpdate: o } }), "hosta");
    expect(() => parse({ drainCommand: ["/opt/x", `a${ch}b`] })).toThrow("drainCommand");
    expect(() => parse({ passwordCommand: ["/opt/x", `a${ch}b`] })).toThrow("passwordCommand");
  });
  test("passwordCommand is an argv prefix with an absolute path first; words after /usr/bin/env may be NAME=value; the step's own --why is not config", () => {
    // Fails on: passwordCommand() in config.ts: a bare name, a word with whitespace or a control character, a configured --why or an empty word reached the step.
    const parse = (c: unknown) => parseApplyConfig(JSON.stringify({ apply: { stateDir: "/state.test", osUpdate: { passwordCommand: c } } }), "hosta");
    const real = ["/usr/bin/env", "EXAMPLE_BASE_URL=https://vault.example:7443", "/opt/example/bin/bun", "/opt/example/client.js", "--grant", "<grant>", "--item", "<item>", "--stdout"];
    expect(parse(real).osUpdate.passwordCommand).toEqual(real);
    expect(parse([]).osUpdate.passwordCommand).toEqual([]);
    for (const bad of [["client", "--stdout"], ["/opt/x", "a b"], ["/opt/x", "a\u0000b"], ["/opt/x", "a\u001b[31m"], ["/opt/x", "a\u009bb"], ["/opt/x", "a\u200bb"], ["/opt/x", "a\ufeffb"], ["/opt/x", ""], ["/opt/x", "a".repeat(4097)], ["/opt/x\n"], "/opt/x", [1], ["/opt/x", "--why", "x"], ["/opt/x", "--why=x"], ["/opt/x", ...Array.from({ length: 64 }, () => "w")]]) expect(() => parse(bad)).toThrow("passwordCommand");
    expect(parse(["/opt/x", ...Array.from({ length: 63 }, () => "w")]).osUpdate.passwordCommand).toHaveLength(64);
  });
  test("volumeOwner is one lower-case account name or unset", () => {
    // Fails on: volumeOwner() in config.ts: a name that could be read as anything but one account reached the grant's owner file.
    const parse = (c: unknown) => parseApplyConfig(JSON.stringify({ apply: { stateDir: "/state.test", osUpdate: { volumeOwner: c } } }), "hosta");
    expect(parse("vol").osUpdate.volumeOwner).toBe("vol");
    for (const bad of ["Root", "a b", "x;id", "-root", "", "1abc", "a".repeat(33), 5]) expect(() => parse(bad)).toThrow("volumeOwner");
  });
  test("a given osUpdate keeps the other defaults, maxMinorOnly stays true", () => {
    // Fails on: the maxMinorOnly default in parseOsUpdate (config.ts): setting one key turned the major-version guard off.
    expect(parse({ enabled: true }).osUpdate).toEqual({ enabled: true, drainTimeoutS: 600, maxMinorOnly: true, allowLabels: [], authrestartUser: "", drainCommand: [], drainVia: "", passwordCommand: [], volumeOwner: "", go: [], services: [], pendingMaxAgeDays: 3 });
  });
  test("values are read, and a wrong type or an unknown key is an error that names it", () => {
    // Fails on: the key list and type checks in parseOsUpdate (config.ts): a typo'd key was ignored.
    expect(parse({ enabled: true, drainTimeoutS: 30, maxMinorOnly: false, allowLabels: ["a"], authrestartUser: "ops" }).osUpdate).toEqual({ enabled: true, drainTimeoutS: 30, maxMinorOnly: false, allowLabels: ["a"], authrestartUser: "ops", drainCommand: [], drainVia: "", passwordCommand: [], volumeOwner: "", go: [], services: [], pendingMaxAgeDays: 3 });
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

// The install and the restart (OUP-523): one row group per step of the install.
// The helper's old authrestart row (OUP-650 removed it: the install row arms and restarts): no run may call it.
const AUTH = `sudo -n ${OS_HELPER} authrestart`;
const INSTALL = `sudo -n ${OS_HELPER} install macOS Example 27.2.1-24Z99`;
const CLIENT = `${PWCMD} --stdout --why oUpdate installs macOS Example 27.2.1-24Z99 on hosta`;
const PENDING = `${STATE}/os-update-pending.json`;
const RESULT = `${STATE}/os-update-result.json`;
const USED = `${STATE}/os-update-go-used.json`;
const UNDRAIN = "/opt/example/drain host undrain hosta";
const marker = (m: Record<string, unknown> = {}) => JSON.stringify({ label: "macOS Example 27.2.1-24Z99", version: "27.2.1", versionBefore: "27.2", buildBefore: "24A1", bootBefore: "{ sec = 100, usec = 0 } Mon Dec 14", servicesBefore: [], ref: "ref-1", started: new Date().toISOString(), installed: true, restartIssued: true, ...m });
const LAUNCH = (names: string[]) => "PID\tStatus\tLabel\n" + names.map((n, i) => `${100 + i}\t0\t${n}`).join("\n") + "\n-\t0\tcom.example.idle\n";

describe("osUpdateStep: the go-ahead gate (nothing is drained without one)", () => {
  const stop = (r: Awaited<ReturnType<typeof run>>) => {
    expect(r.calls.filter((c) => c.startsWith("/opt/example/drain") || c.startsWith("sudo") || c.startsWith("fdesetup"))).toEqual([]);
    expect(r.io.files.size).toBe(0);
  };
  test("no go-ahead: the update is named and nothing runs but the listing and the version", async () => {
    // Fails on: the go-ahead gate in osUpdateStep (osupdate.ts): a host with no go-ahead was drained and updated.
    const r = await run(BASE, { ...CFG, go: [] });
    expect(r.res?.line).toBe("macOS Example 27.2.1-24Z99 pending, no go-ahead for hosta (osUpdate.go); nothing drained");
    stop(r);
  });
  test.each([
    ["another host", [{ ...GO, host: "hostb" }], "no go-ahead for hosta"],
    ["expired", [{ ...GO, date: "2020-01-01", expires: "2020-02-01" }], "is not valid today"],
    ["not yet valid", [{ ...GO, date: ymd(new Date(Date.now() + 5 * DAY)), expires: ymd(new Date(Date.now() + 9 * DAY)) }], "is not valid today"],
    ["two valid at once", [GO, { ...GO, ref: "ref-2" }], "2 go-aheads are valid for hosta: one at a time"],
    ["no ref", [{ ...GO, ref: "" }], "ref and by are required"],
    ["no approver", [{ ...GO, by: "" }], "ref and by are required"],
    ["another label", [{ ...GO, labels: ["macOS Other 1.0"] }], "does not name macOS Example 27.2.1-24Z99"],
  ] as [string, GoAhead[], string][])("a go-ahead that is %s gives no action", async (_n, go, why) => {
    // Fails on: goAheadFor (osupdate.ts): each of its checks (host, window, one at a time, ref and by, label) is one row.
    const r = await run(BASE, { ...CFG, go });
    expect(r.res?.line).toContain(why);
    expect(r.res?.line).toContain("nothing drained");
    stop(r);
  });
  test("a go-ahead that names the label, or any label, is acted on", () => {
    // Fails on: the labels test in goAheadFor (osupdate.ts): a go-ahead that names the label was refused, or one that names none was too.
    const today = ymd(new Date());
    expect(goAheadFor({ ...CFG, go: [{ ...GO, labels: ["L"] }] }, "hosta", "L", today).go?.ref).toBe("ref-1");
    expect(goAheadFor({ ...CFG, go: [GO] }, "HOSTA", "anything", today).go?.ref).toBe("ref-1");
    expect(goAheadFor({ ...CFG, go: [{ ...GO, date: today, expires: today }] }, "hosta", "L", today).go).toBeDefined();
  });
  test("a go-ahead is single-use per label: a second run under the same ref does not install again", async () => {
    // Fails on: the used-record read and write (osupdate.ts): a failed or repeated run installed again under one approval.
    const first = await run({ ...BASE, ...NOINST });
    expect(first.res?.failed).toContain("os:install");
    expect(first.io.files.get(USED)).toBe(JSON.stringify([{ label: "macOS Example 27.2.1-24Z99", ref: "ref-1" }]));
    const again = await run(BASE, CFG, { dryRun: false, platform: "darwin" }, "hosta", { [USED]: first.io.files.get(USED)! });
    expect(again.res?.line).toContain("was already used for it");
    expect(again.calls.some((c) => c.startsWith("/opt/example/drain"))).toBe(false);
    const other = await run(BASE, { ...CFG, go: [{ ...GO, ref: "ref-2" }] }, { dryRun: false, platform: "darwin" }, "hosta", { [USED]: first.io.files.get(USED)! });
    expect(other.res?.line).toContain("installed");
  });
  test("no state directory: no go-ahead can be recorded, so nothing is drained", async () => {
    // Fails on: the state check before the drain (osupdate.ts): a run with nowhere to record the go-ahead acted anyway.
    const f = fake(BASE);
    const res = await osUpdateStep(f.x, "hosta", CFG, { dryRun: false, platform: "darwin", localHost: "hosta" });
    expect(res?.line).toContain("no state directory");
    expect(f.calls.some((c) => c.startsWith("/opt/example/drain"))).toBe(false);
  });
  test("a go-ahead that runs out while the host drains is not acted on: no install, the mark is released", async () => {
    // Fails on: the second go-ahead check after the drain (osupdate.ts): an expired approval installed.
    let late = false;
    const clock = () => new Date(late ? Date.now() + 40 * DAY : Date.now());
    const f = fake(BASE);
    const inner = f.x;
    f.x = async (argv, o) => {
      if (argv.includes("drain")) late = true;
      return inner(argv, o);
    };
    const io = mem();
    const res = await osUpdateStep(f.x, "hosta", CFG, opts(io, { now: clock }));
    expect(res?.line).toContain("drained, then its go-ahead (ref-1) is not valid today");
    expect(f.calls).not.toContain(INSTALL);
    expect(f.calls).toContain(UNDRAIN);
    expect(io.files.size).toBe(0);
  });
});

describe("osUpdateStep: the checks before the drain", () => {
  test.each([
    ["FileVault off", { "fdesetup status": { out: "FileVault is Off.\n" } }, "FileVault is not on"],
    ["authrestart unsupported", { "fdesetup supportsauthrestart": { out: "false\n" } }, "does not support an authenticated restart"],
    ["the helper missing", { [`test -x ${OS_HELPER}`]: { rc: 1 } }, "privileged helper is not installed"],
    ["the owner file missing", { [`test -f ${OS_OWNER}`]: { rc: 1 } }, "volume owner file"],
    ["an old helper that does not arm the restart before the install (it may still take --stdinpass)", { [`grep -qF -- -inputplist ${OS_HELPER}`]: { rc: 1 } }, "is an old one"],
    ["the drain command missing", { "test -x /opt/example/drain": { rc: 1 } }, "the drain command is not installed"],
    ["sudo refusing the install row", { [`sudo -n -l ${OS_HELPER} install`]: { rc: 1 } }, "install row"],
    ["the version unreadable", { "/usr/bin/sw_vers -buildVersion": { rc: 0 }, "/usr/bin/sw_vers": { rc: 1 } }, "could not be read"],
  ] as [string, Record<string, { rc?: number; out?: string }>, string][])("%s: stops before the drain, names the check, nothing was drained", async (_n, a, why) => {
    // Fails on: the matching check in the pre-flight of osUpdateStep (osupdate.ts): the host was drained for an update it could not finish.
    const r = await run({ ...BASE, ...a }, { ...CFG, maxMinorOnly: false });
    expect(r.res?.line).toContain(why);
    expect(r.res?.line).toContain("nothing drained");
    expect(r.calls.some((c) => c.startsWith("/opt/example/drain host drain"))).toBe(false);
    expect(r.calls.some((c) => c.startsWith(`sudo -n ${OS_HELPER}`))).toBe(false);
    expect(r.io.files.size).toBe(0);
  });
  test("sudo is asked about the install row only: no `sudo -n -l` of an authrestart row, and a refusal of one would not matter", async () => {
    // Fails on: an authrestart pre-flight check put back in osUpdateRun (osupdate.ts): the grant has no such row (OUP-650), so the check would refuse every host.
    const r = await run({ ...BASE, [`sudo -n -l ${OS_HELPER} authrestart`]: { rc: 1 } });
    expect(r.calls.filter((c) => c.startsWith("sudo -n -l "))).toEqual([`sudo -n -l ${OS_HELPER} install macOS Example 27.2.1-24Z99`]);
    expect(r.calls.some((c) => /authrestart/.test(c) && c.startsWith("sudo"))).toBe(false);
    expect(r.res?.line).toBe("macOS Example 27.2.1-24Z99 installed, restart issued on hosta; the next run reports the result");
  });
  test("services that cannot be read stop before the drain; none configured is said, not checked", async () => {
    // Fails on: the before-list read (osupdate.ts): an unreadable service list was taken as an empty one.
    const bad = await run({ ...BASE, launchctl: { rc: 1 } }, { ...CFG, services: ["com.example.svc"] });
    expect(bad.res?.line).toContain("the services could not be read");
    expect(bad.calls.some((c) => c.startsWith("/opt/example/drain host drain"))).toBe(false);
    const none = await run({ ...BASE, ...NOINST });
    expect(none.res?.log.join("\n")).toContain("no services configured");
  });
});

describe("osUpdateStep: drain, install, restart", () => {
  test("the whole path: drain, then the marker, then the install (which restarts the host), then the result, no restart call and no undrain after it", async () => {
    // Fails on: the order in osUpdateStep (osupdate.ts): the install (the call that restarts) issued before its marker was on disk, the install before the drain, a second restart call, or an undrain after the install.
    const r = await run({ ...BASE, launchctl: { out: LAUNCH(["com.example.svc"]) } }, { ...CFG, services: ["com.example.svc", "com.example.idle"] });
    expect(r.res?.line).toBe("macOS Example 27.2.1-24Z99 installed, restart issued on hosta; the next run reports the result");
    const ev = r.ev.filter((e) => !/^run (fdesetup|test|grep|sudo -n -l|sysctl|\/usr\/bin\/sw_vers|\/usr\/sbin\/softwareupdate|launchctl)/.test(e));
    expect(ev).toEqual([
      "run /opt/example/drain host drain hosta --timeout 600",
      `run ${CLIENT}`,
      "write os-update-go-used.json",
      "write os-update-pending.json",
      "write os-update-pending.json",
      `run ${INSTALL}`,
      "write os-update-result.json",
    ]);
    expect(r.calls.some((c) => c.split(" ").at(-1) === "authrestart")).toBe(false);
    const m = JSON.parse(r.io.files.get(PENDING)!);
    expect(m).toMatchObject({ label: "macOS Example 27.2.1-24Z99", version: "27.2.1", versionBefore: "27.2", ref: "ref-1", installed: true, restartIssued: true, servicesBefore: ["com.example.svc"] });
    expect(JSON.parse(r.io.files.get(RESULT)!).install.rc).toBe(0);
    expect(r.res?.failed).toEqual([]);
    expect(r.calls).not.toContain(UNDRAIN);
  });
  test("the marker, saying installed and restart issued, is on disk before the install call (the call the restart cuts)", async () => {
    // Fails on: setting installed/restartIssued after the install call (osupdate.ts): the session that runs the helper is cut by the update's restart and the next run read an unfinished install.
    const ev: string[] = [];
    const io = mem(ev);
    const f = fake(BASE, ev);
    let atInstall: string | undefined;
    const x: Exec = async (argv, o) => {
      if (argv.join(" ") === INSTALL) atInstall = io.files.get(PENDING);
      return f.x(argv, o);
    };
    const res = await osUpdateStep(x, "hosta", CFG, opts(io));
    expect(res?.line).toContain("restart issued");
    expect(atInstall).toBeDefined();
    expect(JSON.parse(atInstall!)).toMatchObject({ label: "macOS Example 27.2.1-24Z99", installed: true, restartIssued: true });
    expect(JSON.parse(io.files.get(PENDING)!)).toMatchObject({ installed: true, restartIssued: true });
  });
  test("an install that exits 0: no call ends in authrestart, and the calls run drain, password command, install", async () => {
    // Fails on: a restart call put back after the install in osUpdateRun (osupdate.ts), or the password asked for before the drain or after the install.
    const r = await run(BASE);
    expect(r.res?.line).toBe("macOS Example 27.2.1-24Z99 installed, restart issued on hosta; the next run reports the result");
    expect(r.calls.filter((c) => c.split(" ").at(-1) === "authrestart")).toEqual([]);
    const order = r.calls.filter((c) => c.startsWith("/opt/example/drain host drain") || c.startsWith(PWCMD) || c.startsWith(`sudo -n ${OS_HELPER}`));
    expect(order).toEqual(["/opt/example/drain host drain hosta --timeout 600", CLIENT, INSTALL]);
    expect(r.calls.at(-1)).toBe(INSTALL);
    expect(r.res?.log.join("\n")).toContain("os update: macOS Example 27.2.1-24Z99 installed, the authenticated restart was issued by the update (the host is down about 20 to 40 minutes)");
  });
  test("busy (exit 1), exit 0 without DRAINED, a failed drain and no answer: no install, no restart, the mark released", async () => {
    // Fails on: the DRAINED test (osupdate.ts): an install after a drain that did not finish.
    for (const d of [{ rc: 1, out: BUSY }, { rc: 0, out: "" }, { rc: 2, out: "" }, { rc: 127, out: "" }]) {
      const r = await run({ ...BASE, "/opt/example/drain host drain": d });
      expect(r.calls.some((c) => c.startsWith(`sudo -n ${OS_HELPER}`))).toBe(false);
      expect(r.calls).toContain(UNDRAIN);
      expect(r.io.files.size).toBe(0);
    }
  });
  test("the install fails: undrain, the marker removed, the result kept, FAILED, no restart", async () => {
    // Fails on: the install rc check (osupdate.ts): a failed install went on to a restart.
    const r = await run({ ...BASE, [INSTALL]: { rc: 3, out: "boom\n" } });
    expect(r.res?.failed).toEqual(["os:install"]);
    expect(r.res?.flagged).toBe(true);
    expect(r.calls).not.toContain(AUTH);
    expect(r.calls).toContain(UNDRAIN);
    expect(r.io.files.has(PENDING)).toBe(false);
    expect(JSON.parse(r.io.files.get(RESULT)!).install).toMatchObject({ rc: 3 });
  });
  test("the install fails after the arm: the marker written before the call is removed, undrain, the note says the authenticated restart stays armed, no restart call", async () => {
    // Fails on: the install failure branch (osupdate.ts): the pre-call marker (installed, restart issued) kept for an install that failed, a fallback restart, an unreleased mark, or the armed restart left unsaid.
    const r = await run({ ...BASE, [INSTALL]: { rc: 1, out: HELPER_ARMED_TEXT + "\nInstall failed: not enough free space\n" } });
    expect(r.res?.line).toBe("macOS Example 27.2.1-24Z99 FAILED to install (rc 1); hosta undrained");
    expect(r.res?.failed).toEqual(["os:install"]);
    expect(r.res?.flagged).toBe(true);
    expect(r.calls.filter((c) => /authrestart/.test(c) && c !== "fdesetup supportsauthrestart")).toEqual([]);
    expect(r.calls).toContain(UNDRAIN);
    expect(r.io.files.has(PENDING)).toBe(false);
    const log = r.res?.log.join("\n") ?? "";
    expect(log).toContain("os update: the authenticated restart stays armed: the next restart of the host, by anyone, is an unattended authenticated one (man fdesetup: -delayminutes -1)");
    expect(log).not.toContain("was not armed");
  });
  test("the install call ending non-zero after the arm because the restart began or the run is stopping: the marker and the drain stay; without the arm line it is a plain failure", async () => {
    // Fails on: restartRace in the install result check (osupdate.ts): the restart's own shutdown read as a failed install, the marker deleted and the host undrained as it goes down.
    const ARMED = HELPER_ARMED;
    for (const rc of [143, 137]) {
      const r = await run({ ...BASE, [INSTALL]: { rc, out: ARMED } });
      expect(r.res?.failed ?? []).toEqual([]);
      expect(r.res?.flagged).toBe(true);
      expect(r.res?.line).toContain("install running or restart owed, host left drained");
      expect(JSON.parse(r.io.files.get(PENDING)!)).toMatchObject({ installed: true, restartIssued: true });
      expect(r.calls).not.toContain(UNDRAIN);
    }
    // The 2 h timeout after the arm: the root softwareupdate may survive the kill, so the host stays drained and the marker stays.
    const to = await run({ ...BASE, [INSTALL]: { rc: 124, timedOut: true, out: ARMED } });
    expect(to.res?.failed ?? []).toEqual([]);
    expect(to.res?.line).toContain("install running or restart owed, host left drained");
    expect(JSON.parse(to.io.files.get(PENDING)!)).toMatchObject({ installed: true, restartIssued: true });
    expect(to.calls).not.toContain(UNDRAIN);
    // A timeout before the arm line was read is an ordinary failure.
    const toPlain = await run({ ...BASE, [INSTALL]: { rc: 124, timedOut: true, out: "" } });
    expect(toPlain.res?.failed).toEqual(["os:install"]);
    const plain = await run({ ...BASE, [INSTALL]: { rc: 143, out: "" } });
    expect(plain.res?.failed).toEqual(["os:install"]);
    expect(plain.io.files.has(PENDING)).toBe(false);
    expect(plain.calls).toContain(UNDRAIN);
    const other = await run({ ...BASE, [INSTALL]: { rc: 1, out: ARMED + "Install failed\n" } });
    expect(other.res?.failed).toEqual(["os:install"]);
    expect(other.io.files.has(PENDING)).toBe(false);
  });
  test("an install call that exits 0 without the armed line (an old helper installs with no restart) is a failure: marker removed, undrain, not 'restart issued'", async () => {
    // Fails on: the exit-0 branch in osUpdateRun (osupdate.ts) taking any exit 0 as an install whose restart is under way: the host stayed drained with no restart coming.
    for (const out of ["", "Installing macOS Example\nDone\n"]) {
      const r = await run({ ...BASE, [INSTALL]: { rc: 0, out } });
      expect(r.res?.line).toBe("macOS Example 27.2.1-24Z99 FAILED: the install call exited 0 with no armed restart; nothing restarted, hosta undrained");
      expect(r.res?.failed).toEqual(["os:install"]);
      expect(r.res?.flagged).toBe(true);
      expect(r.io.files.has(PENDING)).toBe(false);
      expect(r.calls).toContain(UNDRAIN);
      expect(r.res?.log.join("\n") ?? "").toContain("an old helper (install the grant again, oupdate os-update-grant)");
    }
  });
  test("a stop that came before the install call (the exec refused to start it) is 'not started', not an install under way", async () => {
    // Fails on: notStarted in osUpdateRun (osupdate.ts): the refusal (rc 143, STOPPING_NOT_STARTED) read by restartRace as an install running, the marker kept and the host reported left drained.
    const r = await run({ ...BASE, [INSTALL]: { rc: 143, err: STOPPING_NOT_STARTED } });
    expect(r.res?.line).toBe("macOS Example 27.2.1-24Z99 not installed (a stop came before the install call)");
    expect(r.res?.failed).toEqual(["os:install"]);
    expect(r.io.files.has(PENDING)).toBe(false);
    expect(r.res?.log.join("\n") ?? "").toContain("was not started: oupdate was being stopped");
  });
  test("the helper's own armed lines are not softwareupdate's text: a failure without an authentication message does not blame the password, and an exit 0 whose text says failed or invalid is still a success", async () => {
    // Fails on: swText in the install result check (osupdate.ts): "authenticated restart is armed" read as an authentication failure.
    const failed = await run({ ...BASE, [INSTALL]: { rc: 1, out: HELPER_ARMED_TEXT + "\nInstall failed: not enough free space\n" } });
    const flog = failed.res?.log.join("\n") ?? "";
    expect(flog).not.toContain("did not accept the password");
    expect(flog).toContain("stays armed");
    const ok = await run({ ...BASE, [INSTALL]: { rc: 0, out: HELPER_ARMED_TEXT + "\nSome files failed an optional check; invalid cache ignored\n" } });
    expect(ok.res?.line).toBe("macOS Example 27.2.1-24Z99 installed, restart issued on hosta; the next run reports the result");
    expect(ok.io.files.has(PENDING)).toBe(true);
    // fdesetup's own error (the arm failed, softwareupdate never ran) is never read as the password being refused.
    const fde = await run({ ...BASE, [INSTALL]: { rc: 1, out: "Error: authentication failed for the owner\nos-update: the authenticated restart could not be armed (fdesetup exited 1): nothing installed\n" } });
    expect(fde.res?.log.join("\n") ?? "").not.toContain("did not accept the password");
    const bad = await run({ ...BASE, [INSTALL]: { rc: 1, out: HELPER_ARMED_TEXT + "\nAuthentication failed\n" } });
    expect(bad.res?.log.join("\n") ?? "").toContain("did not accept the password");
  });
  test("a failed install says whether the restart was armed: 'could not be armed' in the helper text is not armed and nothing installed, any other failure stays armed", async () => {
    // Fails on: the could-not-be-armed test in osUpdateRun (osupdate.ts): an arm failure reported as a live armed restart, or a failure after the arm reported as nothing armed.
    const notArmed = await run({ ...BASE, [INSTALL]: { rc: 1, err: "os-update: the authenticated restart could not be armed (fdesetup exited 1): nothing installed\n" } });
    const nlog = notArmed.res?.log.join("\n") ?? "";
    expect(notArmed.res?.failed).toEqual(["os:install"]);
    expect(nlog).toContain("os update: the authenticated restart was not armed and nothing was installed");
    expect(nlog).not.toContain("stays armed");
    expect(notArmed.io.files.has(PENDING)).toBe(false);
    expect(notArmed.calls).toContain(UNDRAIN);
    const armed = await run({ ...BASE, [INSTALL]: { rc: 3, out: HELPER_ARMED_TEXT + "\nboom\n" } });
    const alog = armed.res?.log.join("\n") ?? "";
    expect(armed.res?.failed).toEqual(["os:install"]);
    expect(alog).toContain("os update: the authenticated restart stays armed: the next restart of the host, by anyone, is an unattended authenticated one (man fdesetup: -delayminutes -1)");
    expect(alog).not.toContain("was not armed");
    expect(armed.io.files.has(PENDING)).toBe(false);
    // The helper never said it armed (it refused earlier, or sudo refused): no claim either way, and the operator is told to look.
    const unknown = await run({ ...BASE, [INSTALL]: { rc: 2, err: "os-update: label not in the allow-list\n" } });
    const ulog = unknown.res?.log.join("\n") ?? "";
    expect(ulog).toContain("os update: the helper did not say that the authenticated restart was armed");
    expect(ulog).not.toContain("stays armed");
    expect(ulog).not.toContain("was not armed");
  });
  test("a stop while the install runs leaves the host drained (no forced undrain from the stop task)", async () => {
    // Fails on: installInFlight in the onStop task (osupdate.ts): a stop while the root helper runs undrained a host that may be restarted under its jobs.
    resetStopping();
    const calls: string[] = [];
    const forced: string[] = [];
    let free!: (v: { rc: number; out: string; err: string }) => void;
    const x: Exec = async (argv, o) => {
      const k = argv.join(" ");
      calls.push(k);
      if (o?.force) forced.push(k);
      if (k === INSTALL) return new Promise((res) => (free = res));
      const p = pre(argv);
      if (p) return p;
      if (k.includes(" drain ")) return { rc: 0, out: "DRAINED hosta\n", err: "" };
      return { rc: 0, out: "", err: "" };
    };
    const io = mem();
    const p = osUpdateStep(x, "hosta", CFG, opts(io));
    while (!calls.includes(INSTALL)) await new Promise((r) => setTimeout(r, 1));
    // The production stop order: killLive sets the stopping flag, then the stop tasks run.
    await killLive(0);
    await runStopTasks();
    // The helper may be arming, installing and restarting the host as root: a stop while it runs leaves the host drained.
    expect(forced).toEqual([]);
    free({ rc: 143, out: "", err: "" });
    await p;
    expect(calls).not.toContain(AUTH);
    expect(calls.filter((c) => c === UNDRAIN)).toHaveLength(0);
    expect(JSON.parse(io.files.get(PENDING)!)).toMatchObject({ installed: true, restartIssued: true });
    resetStopping();
  });
  test("a drain that throws releases the mark and writes nothing", async () => {
    // Fails on: the try/finally around the whole path (osupdate.ts): a throw left the host drained or a marker behind.
    const calls: string[] = [];
    const x: Exec = async (argv) => {
      calls.push(argv.join(" "));
      if (argv.join(" ").includes(" drain ")) throw new Error("boom");
      return pre(argv) ?? { rc: 0, out: "", err: "" };
    };
    const io = mem();
    await expect(osUpdateStep(x, "hosta", CFG, opts(io))).rejects.toThrow("boom");
    expect(calls).toContain(UNDRAIN);
    expect(io.files.size).toBe(0);
  });
});

describe("osUpdateStep: the next run after a restart", () => {
  const NEW_BOOT = { sysctl: { out: "{ sec = 999, usec = 0 } Tue Dec 15\n" } };
  const after = (a: Record<string, { rc?: number; out?: string }>, m: Record<string, unknown> = {}, extra: Record<string, string> = {}, cfg = CFG) =>
    run({ ...BASE, "/usr/sbin/softwareupdate -l": { out: "No new software available.\n" }, ...NEW_BOOT, ...a }, cfg, { dryRun: false, platform: "darwin" }, "hosta", { [PENDING]: marker(m), ...extra });
  test("the version moved to the update's: installed, and the marker is gone", async () => {
    // Fails on: the version compare in afterRestart (osupdate.ts): a restart that applied the update was not reported.
    const r = await after({ "/usr/bin/sw_vers -productVersion": { out: "27.2.1\n" }, "/usr/bin/sw_vers -buildVersion": { out: "24B2\n" } });
    expect(r.res?.line).toBe("macOS Example 27.2.1-24Z99 installed (27.2.1, build 24B2)");
    expect(r.res?.failed).toEqual([]);
    expect(r.io.files.size).toBe(0);
    expect(r.calls).not.toContain(UNDRAIN);
  });
  test("the version unchanged: not applied, trouble, whatever the install said, with the install's result shown", async () => {
    // Fails on: assuming success after the install (osupdate.ts): an update volume written but not applied read as done.
    const r = await after({}, {}, { [RESULT]: JSON.stringify({ install: { rc: 0, tail: "Done with macOS Example" } }) });
    expect(r.res?.line).toContain("not applied: the host reads 27.2");
    expect(r.res?.line).toContain("expected 27.2.1");
    expect(r.res?.line).toContain("the install said rc 0: Done with macOS Example");
    expect(r.res?.failed).toEqual(["os:not-applied"]);
    expect(r.res?.flagged).toBe(true);
    expect(r.io.files.size).toBe(0);
  });
  test("what an earlier run left is a log line of its own, marked as an earlier result, for the digest", async () => {
    // Fails on: the result being logged as a bare "os update: <result>" line, which the digest cannot tell from the step's other notes.
    const r = await after({}, {}, { [RESULT]: JSON.stringify({ install: { rc: 0, tail: "Done" } }) });
    expect(r.res?.log.join("\n")).toContain("os update: earlier result: " + r.res?.line);
  });
  test("a version that cannot be read is not applied too", async () => {
    // Fails on: the empty-version case in afterRestart (osupdate.ts): an unreadable version read as installed.
    const r = await after({ "/usr/bin/sw_vers": { rc: 1 } });
    expect(r.res?.failed).toEqual(["os:not-applied"]);
  });
  test("a service of the before-list that is not running is named, and trouble", async () => {
    // Fails on: the services read in afterRestart (osupdate.ts): a service that did not come back went unreported.
    const a = { "/usr/bin/sw_vers -productVersion": { out: "27.2.1\n" }, launchctl: { out: LAUNCH(["com.example.a"]) } };
    const r = await after(a, { servicesBefore: ["com.example.a", "com.example.b"] });
    expect(r.res?.line).toBe("macOS Example 27.2.1-24Z99 installed (27.2.1, build 27.2), services missing after the restart: com.example.b");
    expect(r.res?.failed).toEqual(["os:services"]);
    const ok = await after(a, { servicesBefore: ["com.example.a"] });
    expect(ok.res?.failed).toEqual([]);
    const unread = await after({ ...a, launchctl: { rc: 1 } }, { servicesBefore: ["com.example.a"] });
    expect(unread.res?.failed).toEqual(["os:services"]);
  });
  test("the same boot time after a restart that returned 0: restart did not happen, undrain, the marker kept", async () => {
    // Fails on: the boot time compare in afterRestart (osupdate.ts): a restart that never happened read as a version problem, and the drain mark stayed.
    const r = await after({ sysctl: { out: "{ sec = 100, usec = 0 } Mon Dec 14\n" }, "pgrep -x softwareupdate": { rc: 1 }, "/usr/bin/sw_vers -productVersion": { out: "27.2.1\n" } });
    expect(r.res?.line).toContain("restart did not happen");
    expect(r.res?.failed).toEqual(["os:restart"]);
    expect(r.calls).toContain(UNDRAIN);
    expect(r.io.files.has(PENDING)).toBe(true);
  });
  test("the same boot, softwareupdate still running: install running or restart owed, host left drained, marker kept, nothing read or undrained", async () => {
    // Fails on: the pgrep check in afterRestart (osupdate.ts): a running install read as a failed one, undrained under it, the marker dropped.
    const r = await after({ sysctl: { out: "{ sec = 100, usec = 0 } Mon Dec 14\n" }, "pgrep -x softwareupdate": { rc: 0, out: "123\n" } });
    expect(r.res?.line).toContain("install running or restart owed, host left drained");
    expect(r.res?.failed).toEqual([]);
    expect(r.calls).not.toContain(UNDRAIN);
    expect(r.calls).not.toContain("/usr/bin/sw_vers -productVersion");
    expect(r.io.files.has(PENDING)).toBe(true);
  });
  test("softwareupdate still running (or pgrep failing): the run stops there: no listing, no drain, no new install, the marker and the host untouched", async () => {
    // Fails on: the busy return in osUpdateRun and the pgrep rc test in afterRestart (osupdate.ts): a second run drained and overwrote the marker under a running install, or took a failed pgrep for 'not running'.
    for (const pg of [{ rc: 0, out: "123\n" }, { rc: 2 }, { rc: 3 }]) {
      const r = await run({ ...BASE, sysctl: { out: "{ sec = 100, usec = 0 } Mon Dec 14\n" }, "pgrep -x softwareupdate": pg }, CFG, { dryRun: false, platform: "darwin" }, "hosta", { [PENDING]: marker({}) });
      expect(r.res?.line).toContain("install running or restart owed, host left drained");
      expect(r.res?.flagged).toBe(true);
      expect(r.calls.some((c) => c.includes(" drain ") || c === UNDRAIN || c === INSTALL || c === "/usr/sbin/softwareupdate -l")).toBe(false);
      expect(JSON.parse(r.io.files.get(PENDING)!)).toMatchObject({ installed: true, restartIssued: true, ref: "ref-1" });
    }
  });
  test("the same boot, not running, the version unchanged: install did not apply (not a restart owed), undrain, marker and result dropped", async () => {
    // Fails on: the versionBefore compare in afterRestart (osupdate.ts): an exit 0 with no restart and no new version said 'restart owed'.
    const r = await after({ sysctl: { out: "{ sec = 100, usec = 0 } Mon Dec 14\n" }, "pgrep -x softwareupdate": { rc: 1 }, "/usr/bin/sw_vers -productVersion": { out: "27.2\n" } });
    expect(r.res?.line).toContain("install did not apply");
    expect(r.res?.line).not.toContain("restart owed");
    expect(r.res?.failed).toEqual(["os:not-applied"]);
    expect(r.calls).toContain(UNDRAIN);
    expect(r.io.files.has(PENDING)).toBe(false);
  });
  test("the same boot, not running, the new version already read: installed, restart owed (the old report)", async () => {
    // Fails on: the version-moved case staying a restart owed in afterRestart (osupdate.ts).
    const r = await after({ sysctl: { out: "{ sec = 100, usec = 0 } Mon Dec 14\n" }, "pgrep -x softwareupdate": { rc: 1 }, "/usr/bin/sw_vers -productVersion": { out: "27.2.1\n" } });
    expect(r.res?.line).toContain("the update is installed, the restart is owed");
    expect(r.io.files.has(PENDING)).toBe(true);
  });
  test("a boot time that cannot be read: the safety undrain runs and the version decides", async () => {
    // Fails on: the unread-boot branch of afterRestart (osupdate.ts): a live drain mark was left because the boot time could not be read.
    const r = await after({ sysctl: { rc: 1 }, "/usr/bin/sw_vers -productVersion": { out: "27.2.1\n" } });
    expect(r.calls).toContain(UNDRAIN);
    expect(r.res?.line).toContain("installed (27.2.1");
  });
  test("an install done and a restart never issued, host not restarted: restart owed, the Do again, the marker kept", async () => {
    // Fails on: the restartIssued branch of afterRestart (osupdate.ts): an owed restart went quiet, or its Do still named the removed `sudo fdesetup authrestart`.
    const r = await after({ sysctl: { out: "{ sec = 100, usec = 0 } Mon Dec 14\n" } }, { restartIssued: false });
    expect(r.res?.line).toBe("macOS Example 27.2.1-24Z99 installed, restart owed: restart the host (an authenticated restart may still be armed)");
    expect(r.res?.flagged).toBe(true);
    expect(r.io.files.has(PENDING)).toBe(true);
  });
  test("a marker of an install that did not finish: reported, the mark released, the marker removed", async () => {
    // Fails on: the installed:false branch of afterRestart (osupdate.ts): a stopped install left a marker for ever.
    const r = await after({}, { installed: false, restartIssued: false });
    expect(r.res?.line).toContain("did not finish the install");
    expect(r.calls).toContain(UNDRAIN);
    expect(r.io.files.has(PENDING)).toBe(false);
  });
  test("a marker older than the limit is dropped with a line; an unreadable one too", async () => {
    // Fails on: the age and parse checks of afterRestart (osupdate.ts): an old marker reported an old restart as news.
    const old = await after({}, { started: new Date(Date.now() - 4 * DAY).toISOString() });
    expect(old.res?.line).toContain("older than 3 days and was dropped");
    expect(old.io.files.has(PENDING)).toBe(false);
    const fresh = await after({ "/usr/bin/sw_vers -productVersion": { out: "27.2.1\n" } }, { started: new Date(Date.now() - 2 * DAY).toISOString() });
    expect(fresh.res?.line).toContain("installed");
    const bad = await after({}, {}, { [PENDING]: "{not json" });
    expect(bad.res?.line).toContain("unreadable os update marker was dropped");
    expect(bad.io.files.has(PENDING)).toBe(false);
  });
  test("a pending update with the marker handled: both are reported, trouble from the marker counts", async () => {
    // Fails on: finish() in osUpdateStep (osupdate.ts): the marker's failure was lost when an update was pending.
    const r = await run({ ...BASE, ...NOINST, ...NEW_BOOT }, CFG, { dryRun: false, platform: "darwin" }, "hosta", { [PENDING]: marker() });
    expect(r.res?.failed).toContain("os:not-applied");
    expect(r.res?.failed).toContain("os:install");
  });
  test("a dry run never reads or changes the marker", async () => {
    // Fails on: the dryRun guard on the marker read (osupdate.ts): a dry run removed the marker.
    const r = await run(BASE, CFG, { dryRun: true, platform: "darwin" }, "hosta", { [PENDING]: marker() });
    expect(r.io.files.has(PENDING)).toBe(true);
    expect(r.calls.some((c) => c.startsWith("sysctl"))).toBe(false);
  });
});

describe("apply.osUpdate go, services and pendingMaxAgeDays", () => {
  const parse = (osUpdate: unknown) => parseApplyConfig(JSON.stringify({ apply: { stateDir: "/state.test", osUpdate } }), "hosta");
  const G = { host: "hosta", ref: "ref-1", by: "lead", date: "2026-12-16", expires: "2027-01-15" };
  test("a go-ahead is read, labels optional", () => {
    // Fails on: goAheads in config.ts: a valid go-ahead was refused or lost its labels.
    expect(parse({ go: [G, { ...G, host: "hostb", labels: ["macOS Example 27.2.1-24Z99"] }] }).osUpdate.go).toEqual([{ ...G, labels: [] }, { ...G, host: "hostb", labels: ["macOS Example 27.2.1-24Z99"] }]);
    expect(parse({ go: [{ ...G, ref: undefined, by: undefined }] }).osUpdate.go[0]).toMatchObject({ ref: "", by: "" });
  });
  test.each([
    [{ ...G, expires: "2027-03-17" }, "at most 90 days"],
    [{ ...G, expires: "2026-12-15" }, "must not be before date"],
    [{ ...G, date: "2026-02-30" }, "go[0].date must be a date"],
    [{ ...G, expires: "tomorrow" }, "go[0].expires must be a date"],
    [{ ...G, host: "a b" }, "go[0].host"],
    [{ ...G, host: undefined }, "go[0].host"],
    [{ ...G, ref: "a\nb" }, "go[0].ref"],
    [{ ...G, by: "x".repeat(121) }, "go[0].by"],
    [{ ...G, extra: 1 }, "unknown key extra"],
    [{ ...G, labels: ["a;b"] }, "is not an update label"],
    [{ ...G, labels: ["$(x)"] }, "is not an update label"],
    ["host", "go[0] must be an object"],
  ] as [unknown, string][])("a bad go-ahead %#: %s", (g, why) => {
    // Fails on: the matching check in goAheads (config.ts): a malformed go-ahead reached the step.
    expect(() => parse({ go: [g] })).toThrow(why);
  });
  test("90 days is the longest window, and go must be a list", () => {
    // Fails on: the 90 day bound in goAheads (config.ts): an off-by-one let a 91 day window through or refused 90.
    expect(parse({ go: [{ ...G, expires: "2027-03-16" }] }).osUpdate.go).toHaveLength(1);
    expect(() => parse({ go: G })).toThrow("go must be a list");
  });
  test("services are launchd labels, at most 50; pendingMaxAgeDays is 1 to 30", () => {
    // Fails on: osServices and the pendingMaxAgeDays read in parseOsUpdate (config.ts): a label with a shell character, 51 labels or a 0 day limit were accepted.
    expect(parse({ services: ["com.example.svc", "a_b-c"] }).osUpdate.services).toEqual(["com.example.svc", "a_b-c"]);
    for (const bad of [["a b"], ["a;b"], ["-x"], [""], Array.from({ length: 51 }, (_, i) => `s${i}`)]) expect(() => parse({ services: bad })).toThrow("services");
    expect(parse({ pendingMaxAgeDays: 30 }).osUpdate.pendingMaxAgeDays).toBe(30);
    for (const bad of [0, 31, 1.5, "3"]) expect(() => parse({ pendingMaxAgeDays: bad })).toThrow("pendingMaxAgeDays");
  });
});

describe("osUpdateStep: the go-ahead is read again from the config on disk after the drain", () => {
  const midDrain = async (fresh: () => Promise<OsUpdateConfig>) => {
    const f = fake(BASE);
    const io = mem();
    const res = await osUpdateStep(f.x, "hosta", CFG, opts(io, { reload: fresh }));
    return { res, calls: f.calls, io };
  };
  test.each([
    ["revoked", async () => ({ ...CFG, go: [] }), "no go-ahead for hosta"],
    ["its ref changed", async () => ({ ...CFG, go: [{ ...GO, ref: "ref-2" }] }), "its go-ahead changed"],
    ["its labels narrowed", async () => ({ ...CFG, go: [{ ...GO, labels: ["Example Tool-1.0"] }] }), "does not name"],
    ["its expiry moved", async () => ({ ...CFG, go: [{ ...GO, expires: GO.date }, { ...GO, ref: "x", date: GO.expires, expires: GO.expires }] }), "not valid today"],
    ["the step switched off", async () => ({ ...CFG, enabled: false }), "switched off"],
    ["the config cannot be read", async () => { throw new Error("EACCES"); }, "could not be read again"],
  ])("%s while the host drains: no install, the mark is released, nothing recorded", async (_n, fresh, why) => {
    // Fails on: the reload and compare after the drain (osupdate.ts): a go-ahead revoked or edited mid-drain still installed and restarted.
    const r = await midDrain(fresh as () => Promise<OsUpdateConfig>);
    expect(r.res?.line).toContain("drained, then");
    expect(r.res?.line).toMatch(new RegExp(why.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) );
    expect(r.calls).not.toContain(INSTALL);
    expect(r.calls).toContain(UNDRAIN);
    expect(r.io.files.size).toBe(0);
  });
  test("an unchanged config on disk is acted on", async () => {
    // Fails on: a compare that refuses an identical go-ahead (osupdate.ts).
    const r = await midDrain(async () => ({ ...CFG }));
    expect(r.calls).toContain(INSTALL);
  });
});

describe("osUpdateStep: the used record fails closed", () => {
  const drained = (calls: string[]) => calls.some((c) => c.includes(" drain "));
  const mk = (read: () => Promise<string | undefined>, files: Record<string, string> = {}) => {
    const io = { ...mem(undefined, files), read: (p: string) => (p === USED ? read() : Promise.resolve(undefined)) };
    return io as OsUpdateIo & { files: Map<string, string> };
  };
  test.each([
    ["unreadable (EACCES)", async () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); }],
    ["corrupt JSON", async () => "{not json"],
    ["not an array", async () => "{}"],
    ["an entry of the wrong shape", async () => JSON.stringify([{ label: 1, ref: "r" }])],
  ])("%s: refused before the drain, nothing overwritten", async (_n, read) => {
    // Fails on: readUsed (osupdate.ts): an unreadable used record passed the single-use check and was overwritten.
    const f = fake(BASE);
    const io = mk(read as () => Promise<string | undefined>);
    const res = await osUpdateStep(f.x, "hosta", CFG, opts(io));
    expect(res?.line).toContain("unreadable");
    expect(res?.flagged).toBe(true);
    expect(drained(f.calls)).toBe(false);
    expect(f.calls).not.toContain(INSTALL);
    expect(io.files.size).toBe(0);
  });
  test("a missing record is empty, and the records of other labels are kept when one is written", async () => {
    // Fails on: the write of the used record (osupdate.ts): other labels' records wiped, or a missing file refused.
    const other = { label: "Example Tool-1.0", ref: "ref-0" };
    const r = await run(BASE, CFG, { dryRun: false, platform: "darwin" }, "hosta", { [USED]: JSON.stringify([other]) });
    expect(JSON.parse(r.io.files.get(USED)!)).toEqual([other, { label: "macOS Example 27.2.1-24Z99", ref: "ref-1" }]);
    const none = await run(BASE);
    expect(JSON.parse(none.io.files.get(USED)!)).toEqual([{ label: "macOS Example 27.2.1-24Z99", ref: "ref-1" }]);
  });
});

describe("osUpdateStep: a stop during the install call (the call that restarts), and an old marker", () => {
  test("a stop while the install call is in flight leaves the host drained and the marker, and no restart is tried", async () => {
    // Fails on: the in-process restartIssued set before the install call returned 0 (osupdate.ts): the marker's restartIssued:true, written before the call, made a stop during it leave the host drained.
    resetStopping();
    const calls: string[] = [];
    const forced: string[] = [];
    let free!: (v: { rc: number; out: string; err: string }) => void;
    const x: Exec = async (argv, o) => {
      const k = argv.join(" ");
      calls.push(k);
      if (o?.force) forced.push(k);
      if (k === INSTALL) return new Promise((res) => (free = res));
      const p = pre(argv);
      if (p) return p;
      if (k.includes(" drain ")) return { rc: 0, out: "DRAINED hosta\n", err: "" };
      return { rc: 0, out: "", err: "" };
    };
    const io = mem();
    const p = osUpdateStep(x, "hosta", CFG, opts(io));
    while (!calls.includes(INSTALL)) await new Promise((r) => setTimeout(r, 1));
    expect(JSON.parse(io.files.get(PENDING)!)).toMatchObject({ installed: true, restartIssued: true });
    // The production stop order: killLive sets the stopping flag, then the stop tasks run.
    await killLive(0);
    await runStopTasks();
    // The helper may be arming, installing and restarting the host as root: a stop while it runs leaves the host drained.
    expect(forced).toEqual([]);
    free({ rc: 143, out: "", err: "" });
    await p;
    expect(calls.filter((c) => c === INSTALL)).toHaveLength(1);
    expect(calls.filter((c) => c.split(" ").at(-1) === "authrestart")).toEqual([]);
    expect(calls.filter((c) => c === UNDRAIN)).toHaveLength(0);
    expect(JSON.parse(io.files.get(PENDING)!)).toMatchObject({ installed: true, restartIssued: true });
    resetStopping();
  });
  const NEW_BOOT = { sysctl: { out: "{ sec = 999, usec = 0 } Tue Dec 15\n" } };
  const OLD = { started: new Date(Date.now() - 4 * DAY).toISOString() };
  const stale = (a: Record<string, { rc?: number; out?: string }>) =>
    run({ ...BASE, "/usr/sbin/softwareupdate -l": { out: "No new software available.\n" }, ...NEW_BOOT, ...a }, CFG, { dryRun: false, platform: "darwin" }, "hosta", { [PENDING]: marker(OLD) });
  test("an old marker: the undrain and the version are read first, what they say is reported, then the marker is dropped", async () => {
    // Fails on: the age check of afterRestart (osupdate.ts): an old marker was dropped before the undrain and the version read, so a live mark and a failed update went unreported.
    const r = await stale({ "/usr/bin/sw_vers -productVersion": { out: "27.2\n" } });
    expect(r.calls).toContain(UNDRAIN);
    expect(r.res?.line).toContain("older than 3 days and was dropped");
    expect(r.res?.line).toContain("not applied");
    expect(r.res?.failed).toContain("os:not-applied");
    expect(r.io.files.has(PENDING)).toBe(false);
    const same = await stale({ sysctl: { out: "{ sec = 100, usec = 0 } Mon Dec 14\n" } });
    expect(same.res?.line).toContain("restart did not happen");
    expect(same.res?.failed).toContain("os:restart");
    const ok = await stale({ "/usr/bin/sw_vers -productVersion": { out: "27.2.1\n" } });
    expect(ok.res?.line).toContain("installed");
    expect(ok.res?.failed).toEqual([]);
  });
});

describe("osUpdateStep: one run at a time, and the whole config is read again", () => {
  const drainCalls = (calls: string[]) => calls.filter((c) => c.includes(" drain ") || c === INSTALL || c === AUTH);
  test("a second run while another holds the lock does nothing and drains nothing", async () => {
    // Fails on: the lock around the step (osupdate.ts): two runs sharing one go-ahead both installed and restarted.
    const lock = lockTable(new Set([`${STATE}/os-update.lock`]));
    const f = fake(BASE);
    const io = mem();
    const res = await osUpdateStep(f.x, "hosta", CFG, opts(io, { lock }));
    expect(res?.line).toContain("another OS-update run holds the lock");
    expect(res?.flagged).toBe(true);
    expect(drainCalls(f.calls)).toEqual([]);
    expect(io.files.size).toBe(0);
  });
  test("the lock is released after a run that issued no restart, on a refusal and on a throw", async () => {
    // Fails on: the release in the finally of the step (osupdate.ts): a lock kept after a run blocked every later one.
    const lock = lockTable();
    await osUpdateStep(fake({ ...BASE, ...NOINST }).x, "hosta", CFG, opts(mem(), { lock }));
    expect(lock.held.size).toBe(0);
    await osUpdateStep(fake({ ...BASE, "fdesetup status": { out: "FileVault is Off.\n" } }).x, "hosta", CFG, opts(mem(), { lock }));
    expect(lock.held.size).toBe(0);
    const boom: Exec = async (argv) => { if (argv[0] === "softwareupdate") throw new Error("boom"); return { rc: 0, out: "", err: "" }; };
    await osUpdateStep(boom, "hosta", CFG, opts(mem(), { lock })).catch(() => undefined);
    expect(lock.held.size).toBe(0);
  });
  test("once the restart is issued the lock is kept: a second run before the host is down drains and undrains nothing and reports nothing", async () => {
    // Fails on: keep.restart in the finally of osUpdateStep (osupdate.ts): a second run read the host as not restarted and undrained it while it was about to reboot.
    const lock = lockTable();
    const io = mem();
    const first = await osUpdateStep(fake(BASE).x, "hosta", CFG, opts(io, { lock }));
    expect(first?.line).toContain("restart issued");
    expect(lock.held.size).toBe(1);
    const f = fake({ ...BASE, "/usr/sbin/softwareupdate -l": { out: "No new software available.\n" }, sysctl: { out: "{ sec = 100, usec = 0 } Mon Dec 14\n" } });
    const second = await osUpdateStep(f.x, "hosta", CFG, opts(io, { lock }));
    expect(second?.line).toContain("another OS-update run holds the lock");
    expect(f.calls.filter((c) => c.includes("drain"))).toEqual([]);
    expect(io.files.has(PENDING)).toBe(true);
  });
  test("the restart is marked issued before the result is written: a result write that fails after the install call still keeps the lock", async () => {
    // Fails on: the order of restartIssued/keep.restart and the result write in the exit-0 and restartRace branches of osUpdateRun (osupdate.ts): a write that threw (or a kill between the two) released the lock of a host that was rebooting.
    for (const call of [{ rc: 0, out: HELPER_ARMED }, { rc: 143, out: HELPER_ARMED }]) {
      const lock = lockTable();
      const io = mem();
      const write = io.write;
      io.write = async (path, text) => {
        if (path.endsWith("os-update-result.json")) throw new Error("disk full");
        return write(path, text);
      };
      await osUpdateStep(fake({ ...BASE, [INSTALL]: call }).x, "hosta", CFG, opts(io, { lock })).catch(() => undefined);
      expect(lock.held.size, `rc ${call.rc}`).toBe(1);
    }
  });
  test("a stop during the install call (the call that restarts) keeps the lock until the process ends, so no run drains while the stop-time undrain runs", async () => {
    // Fails on: the isStopping() guard in the finally of osUpdateStep (osupdate.ts): the lock was released before the stop task's undrain finished.
    resetStopping();
    const calls: string[] = [];
    let free!: (v: { rc: number; out: string; err: string }) => void;
    const x: Exec = async (argv) => {
      const k = argv.join(" ");
      calls.push(k);
      if (k === INSTALL) return new Promise((res) => (free = res));
      const p = pre(argv);
      if (p) return p;
      if (k.includes(" drain ")) return { rc: 0, out: "DRAINED hosta\n", err: "" };
      return { rc: 0, out: "", err: "" };
    };
    const lock = lockTable();
    const p = osUpdateStep(x, "hosta", CFG, opts(mem(), { lock }));
    while (!calls.includes(INSTALL)) await new Promise((r) => setTimeout(r, 1));
    await killLive();
    const stopped = runStopTasks();
    free({ rc: 143, out: "", err: "" });
    await p;
    await stopped;
    expect(lock.held.size).toBe(1);
    resetStopping();
  });
  test("a dry run takes no lock; a run with no lock to hold acts on nothing", async () => {
    // Fails on: the lock guard of the step (osupdate.ts): a dry run blocked by a live run, or a run without a lock that drained.
    const lock = lockTable(new Set([`${STATE}/os-update.lock`]));
    const dry = await osUpdateStep(fake(BASE).x, "hosta", CFG, opts(mem(), { lock, dryRun: true }));
    expect(dry?.line).toContain("would install");
    const f = fake(BASE);
    const none = await osUpdateStep(f.x, "hosta", CFG, opts(mem(), { lock: undefined }));
    expect(none?.flagged).toBe(true);
    expect(drainCalls(f.calls)).toEqual([]);
  });
  test("no way to read the config again: refused before the drain", async () => {
    // Fails on: the reload check before the drain (osupdate.ts): the host was drained and only then found unable to recheck.
    const f = fake(BASE);
    const res = await osUpdateStep(f.x, "hosta", CFG, opts(mem(), { reload: undefined }));
    expect(res?.flagged).toBe(true);
    expect(drainCalls(f.calls)).toEqual([]);
  });
  test.each([
    ["allowLabels", { allowLabels: ["Other-1.0"] }],
    ["drainCommand", { drainCommand: ["/opt/other/drain", "host"] }],
    ["passwordCommand", { passwordCommand: ["/opt/other/vault", "--stdout"] }],
    ["authrestartUser", { authrestartUser: "someone" }],
    ["maxMinorOnly", { maxMinorOnly: false }],
    ["services", { services: ["com.example.new"] }],
    ["drainTimeoutS", { drainTimeoutS: 5 }],
  ])("%s edited while the host drains: no install, the mark is released", async (name, edit) => {
    // Fails on: the settings compare after the drain (osupdate.ts): an edit of what the step used at its start was ignored.
    const f = fake(BASE);
    const io = mem();
    const res = await osUpdateStep(f.x, "hosta", CFG, opts(io, { reload: async () => ({ ...CFG, ...edit }) }));
    expect(res?.line).toContain(`${name} changed`);
    expect(f.calls).not.toContain(INSTALL);
    expect(f.calls).toContain(UNDRAIN);
    expect(io.files.size).toBe(0);
  });
  test("a stale marker of an install whose restart was never issued says the restart is owed, with the Do, then is dropped", async () => {
    // Fails on: the stale branch of afterRestart (osupdate.ts): the owed restart was reported as not applied, its Do was lost, or the Do still named the removed `sudo fdesetup authrestart`.
    const r = await run({ ...BASE, "/usr/sbin/softwareupdate -l": { out: "No new software available.\n" }, sysctl: { out: "{ sec = 100, usec = 0 } Mon Dec 14\n" } }, CFG, { dryRun: false, platform: "darwin" }, "hosta", { [PENDING]: marker({ started: new Date(Date.now() - 4 * DAY).toISOString(), restartIssued: false }) });
    expect(r.res?.line).toContain("restart owed: restart the host (an authenticated restart may still be armed)");
    expect(r.res?.line).toContain("older than 3 days and was dropped");
    expect(r.calls).toContain(UNDRAIN);
    expect(r.res?.failed).not.toContain("os:not-applied");
    expect(r.io.files.has(PENDING)).toBe(false);
  });
});

// The install is authenticated as the volume owner (OUP-614): the password comes from the configured command after the drain and goes to the helper on its stdin.
describe("osUpdateStep: the install password", () => {
  const WHY = "oUpdate installs macOS Example 27.2.1-24Z99 on hosta";
  const everything = (r: Awaited<ReturnType<typeof run>>) => [...r.io.files.values(), ...r.io.written, ...r.calls, ...r.seen.map((c) => JSON.stringify({ ...(c.opts ?? {}), ...(c.k === INSTALL ? { stdin: undefined } : {}) })), r.res?.line ?? "", ...(r.res?.log ?? [])];
  // The canary holds a double quote: a JSON file would hold it escaped, so both forms are looked for.
  const ESC = JSON.stringify(CANARY).slice(1, -1);
  const leaks = (r: Awaited<ReturnType<typeof run>>) => everything(r).filter((t) => t.includes(CANARY) || t.includes(ESC));
  test("no password command: refused before the drain, nothing drained, nothing asked", async () => {
    // Fails on: the passwordCommand check in osUpdateRun (osupdate.ts): a host was drained for an install that could not be authenticated.
    const r = await run(BASE, { ...CFG, passwordCommand: [] });
    expect(r.res?.line).toContain("no way to authenticate the install (osUpdate.passwordCommand)");
    expect(r.res?.flagged).toBe(true);
    expect(r.calls.some((c) => c.includes(" drain ") || c.startsWith(PWCMD))).toBe(false);
  });
  test("a password command that is not installed is refused before the drain", async () => {
    // Fails on: the `test -x` of the password command (osupdate.ts): a drain followed by a command that cannot run.
    const r = await run({ ...BASE, [`test -x ${PWCMD}`]: { rc: 1 } });
    expect(r.res?.line).toContain("the password command is not installed");
    expect(r.calls.some((c) => c.includes(" drain "))).toBe(false);
  });
  test("the command is run once, after the drain and the config recheck, with the fixed --why, no stdin, a small output bound and the card's wait", async () => {
    // Fails on: the password call in osUpdateRun (osupdate.ts): a call before the drain, a --why that carried more than the label and the host, or an unbounded output.
    const r = await run(BASE);
    const at = r.calls.indexOf(CLIENT);
    expect(r.calls.filter((c) => c.startsWith(PWCMD))).toEqual([CLIENT]);
    expect(at).toBeGreaterThan(r.calls.indexOf("/opt/example/drain host drain hosta --timeout 600"));
    expect(at).toBeLessThan(r.calls.indexOf(INSTALL));
    const c = r.seen.find((s) => s.k === CLIENT)!;
    expect(c.argv).toEqual([PWCMD, "--stdout", "--why", WHY]);
    expect(c.opts?.stdin).toBeUndefined();
    // OUP-648: stdout must be a real FIFO, not Bun's socket (the client refuses a socket and releases nothing).
    expect(c.opts?.fifo).toBe(true);
    expect(r.seen.filter((s) => s.opts?.fifo === true).map((s) => s.k)).toEqual([CLIENT]);
    expect(c.opts?.maxBytes).toBeLessThanOrEqual(1024);
    expect(c.opts?.timeoutMs).toBeGreaterThanOrEqual(660_000);
  });
  test("the helper gets the password plus a newline on its stdin, and no other command gets any stdin", async () => {
    // Fails on: the install call in osUpdateRun (osupdate.ts): the password not delivered on stdin, or delivered to a command that should not have it.
    const r = await run(BASE);
    const withStdin = r.seen.filter((s) => s.opts?.stdin !== undefined);
    expect(withStdin.map((s) => s.k)).toEqual([INSTALL]);
    expect(withStdin[0]!.opts!.stdin).toBe(`${CANARY}\n`);
    expect(r.res?.line).toContain("restart issued");
  });
  test("the password is in no argv, no file the run wrote, no log line, no result and no error text: success and every failure", async () => {
    // Fails on: any leak path in osUpdateRun (osupdate.ts): the password in an argv, a log or note line, the marker or the result file, or the status line.
    const cases: Record<string, Record<string, { rc?: number; out?: string; err?: string }>> = {
      success: BASE,
      "wrong password, the helper echoing it": { ...BASE, [INSTALL]: { rc: 1, out: `Failed to authenticate\nPassword: ${CANARY}\n`, err: `bad ${CANARY}` } },
      "install fails": { ...BASE, [INSTALL]: { rc: 3, out: "boom\n" } },
      "the arm fails, the helper echoing it": { ...BASE, [INSTALL]: { rc: 1, out: `os-update: the authenticated restart could not be armed ${CANARY}\n` } },
      "client fails, echoing it on stderr": { ...BASE, [PWCMD]: { rc: 1, out: CANARY, err: `card refused ${CANARY}` } },
    };
    for (const [name, a] of Object.entries(cases)) {
      const r = await run(a);
      expect(leaks(r), name).toEqual([]);
      expect(r.seen.every((s) => !s.argv.some((w) => w.includes(CANARY))), name).toBe(true);
    }
  });
  test("a refused, timed out, over-bound or failed client: not installed, undrained, the go-ahead NOT used, nothing restarted, no retry", async () => {
    // Fails on: the client result check in osUpdateRun (osupdate.ts): an install after a password that was not released, or a go-ahead spent on it.
    for (const c of [{ rc: 1, out: "" }, { rc: 1, out: CANARY }, { rc: 124, out: "", timedOut: true }, { rc: 125, out: "" }, { rc: 127, out: "" }]) {
      const r = await run({ ...BASE, [PWCMD]: c });
      expect(r.res?.line).toMatch(/password was not released|install password/);
      expect(r.res?.failed).toEqual(["os:auth"]);
      expect(r.res?.flagged).toBe(true);
      expect(r.calls).not.toContain(INSTALL);
      expect(r.calls).not.toContain(AUTH);
      expect(r.calls).toContain(UNDRAIN);
      expect(r.io.files.has(USED)).toBe(false);
      expect(r.io.files.has(PENDING)).toBe(false);
      expect(r.calls.filter((c2) => c2.startsWith(PWCMD))).toHaveLength(1);
      expect(leaks(r)).toEqual([]);
    }
  });
  test("a password the helper would refuse (empty, a line break, a NUL or other control byte, over 256 bytes) is refused before the helper is run, and not shown", async () => {
    // Fails on: the password shape check in osUpdateRun (osupdate.ts): a bad line sent on, or echoed in the status.
    for (const out of ["", `${CANARY}\n`, `a${CANARY}\r`, `${CANARY}\0x`, `${CANARY}\x01x`, `a\x1fb${CANARY}`, `${CANARY}\nmore`, "p".repeat(257), "é".repeat(129)]) {
      const r = await run({ ...BASE, [PWCMD]: { out } });
      expect(r.res?.line).toContain("the password command printed something the helper would refuse");
      expect(r.res?.failed).toEqual(["os:auth"]);
      expect(r.calls).not.toContain(INSTALL);
      expect(r.io.files.has(USED)).toBe(false);
      expect(leaks(r)).toEqual([]);
    }
    for (const out of ["p".repeat(256), "é".repeat(128), CANARY]) expect((await run({ ...BASE, [PWCMD]: { out } })).calls).toContain(INSTALL);
  });
  test("a wrong password (softwareupdate says it failed to authenticate): the install failed, no restart, no second try, the go-ahead is used and the log says so", async () => {
    // Fails on: the install failure branch in osUpdateRun (osupdate.ts): a retry loop, a restart, or a log that did not say the go-ahead is spent.
    const r = await run({ ...BASE, [INSTALL]: { rc: 1, out: HELPER_ARMED_TEXT + "\nPassword:\nFailed to authenticate\n" } });
    expect(r.res?.failed).toEqual(["os:install"]);
    expect(r.res?.log.join("\n")).toContain("softwareupdate did not accept the password");
    expect(r.res?.log.join("\n")).toContain("the install did not start");
    expect(r.res?.log.join("\n")).toContain("the go-ahead is used: a new go-ahead is needed to try again");
    expect(r.calls.filter((c) => c === INSTALL)).toHaveLength(1);
    expect(r.calls.filter((c) => c.startsWith(PWCMD))).toHaveLength(1);
    expect(r.calls).not.toContain(AUTH);
    expect(JSON.parse(r.io.files.get(USED)!)).toEqual([{ label: "macOS Example 27.2.1-24Z99", ref: "ref-1" }]);
  });
  test("a short password, or one that shows twice in the text, withholds the whole helper text: no mark can point at it", async () => {
    // Fails on: clean in osUpdateRun (osupdate.ts): a password "in" turned "Installing" into "Inst***g".
    for (const [pw, text] of [["in", "Installing update\nDone\n"], ["abcdefgh", "abcdefgh and abcdefgh\n"], ["x", "Password: x\n"]] as const) {
      const r = await run({ ...BASE, [PWCMD]: { out: pw }, [INSTALL]: { rc: 1, out: text } });
      const shown = [r.res?.log.join("\n") ?? "", r.io.files.get(RESULT) ?? ""].join("\n");
      expect(shown).toContain("helper output withheld: it contains the password");
      expect(shown).not.toMatch(/Inst\*\*\*|\*\*\*g|\*\*\* and/);
      expect(shown).not.toContain(text.trim().split("\n")[0]!);
    }
    // A long password that shows once is marked as before; text without the password is kept whole.
    const once = await run({ ...BASE, [PWCMD]: { out: "abcdefgh" }, [INSTALL]: { rc: 1, out: "bad abcdefgh end\n" } });
    expect(once.res?.log.join("\n")).toContain("bad *** end");
    const none = await run({ ...BASE, [PWCMD]: { out: "in" }, [INSTALL]: { rc: 1, out: "Mount failed\n" } });
    expect(none.res?.log.join("\n")).toContain("Mount failed");
  });
  test("an install that exits 0 is a restart under way even when its text mentions a failed authentication (a note, never a failure); a plain success text is not", async () => {
    // Fails on: the exit-0 branch in osUpdateRun (osupdate.ts): an exit 0 whose text matched an authentication word was taken as a failed install (marker removed, host undrained) while the update restarts the host.
    for (const out of ["Password:\nFailed to authenticate\n", "authentication is invalid\n", "Not authorized: authentication error\n", "incorrect password, authenticate again\n", "1 item failed to verify; authenticated\n"]) {
      const r = await run({ ...BASE, [INSTALL]: { rc: 0, out: `${HELPER_ARMED_TEXT}
${out}` } });
      // The restart is part of the call: an exit 0 is a restart under way whatever the text says; the text is only a note, and the marker stays.
      expect(r.res?.failed ?? []).toEqual([]);
      expect(r.res?.line).toContain("restart issued");
      expect(r.calls).not.toContain(AUTH);
      expect(JSON.parse(r.io.files.get(PENDING)!)).toMatchObject({ installed: true, restartIssued: true });
      if (/authenticat/i.test(out) && /failed|incorrect|invalid|not authorized/i.test(out)) expect(r.res?.log.join("\n")).toContain("mentions a failed authentication but it exited 0");
    }
    const ok = await run({ ...BASE, [INSTALL]: { rc: 0, out: HELPER_ARMED_TEXT + "\nAuthenticated as the volume owner\nDownloading\nDone\n" } });
    expect(ok.res?.failed ?? []).toEqual([]);
    expect(ok.res?.line).toContain("restart issued");
    expect(ok.calls).not.toContain(AUTH);
    // A failure word without authentication in the text (a skipped download, say) with exit 0 is not an authentication failure.
    const other = await run({ ...BASE, [INSTALL]: { rc: 0, out: HELPER_ARMED_TEXT + "\nOne optional download failed, skipped\nDone\n" } });
    expect(other.res?.failed ?? []).toEqual([]);
    expect(other.res?.line).toContain("restart issued");
    expect(JSON.parse(other.io.files.get(PENDING)!)).toMatchObject({ installed: true, restartIssued: true });
  });
  test("a client that prints bytes that are not valid UTF-8 is refused before the helper, and the go-ahead is not used", async () => {
    // Fails on: the U+FFFD check in passwordShape (osupdate.ts): a password altered by the text decode was sent and spent the go-ahead.
    const r = await run({ ...BASE, [PWCMD]: { out: "pw\uFFFDbad" } });
    expect(r.res?.line).toContain("not valid UTF-8");
    expect(r.res?.failed).toEqual(["os:auth"]);
    expect(r.calls).not.toContain(INSTALL);
    expect(r.io.files.has(USED)).toBe(false);
  });
  test("a dry run never runs the password command", async () => {
    // Fails on: the dry-run return in osUpdateRun (osupdate.ts): a card requested by a run that installs nothing.
    const r = await run(BASE, CFG, { dryRun: true, platform: "darwin" });
    expect(r.calls.some((c) => c.startsWith(PWCMD))).toBe(false);
  });
  test("the drain command that exits 0 without DRAINED <host> says so", async () => {
    // Fails on: the drain contract message in osUpdateRun (osupdate.ts): the operator was told only "failed (rc 0)".
    const r = await run({ ...BASE, "/opt/example/drain host drain": { rc: 0, out: "ok\n" } });
    expect(r.res?.line).toContain("drain command did not print DRAINED hosta");
    expect(r.calls).not.toContain(INSTALL);
  });
  test("through the real exec: the command's stdout is not a tty or a file, its output reaches the helper's stdin and nothing else", async () => {
    // Fails on: the password call and the install call in osUpdateRun (osupdate.ts) with a real process on each side: a client whose fd 1 is not a pipe exits 9 here, and the helper stub sees what it is really sent.
    resetStopping();
    const dir = mkdtempSync(join(tmpdir(), "oupdate-ospw-"));
    try {
      const sh = (name: string, body: string) => {
        const f = join(dir, name);
        writeFileSync(f, `#!/bin/sh\n${body}\n`);
        chmodSync(f, 0o755);
        return f;
      };
      const drainer = sh("drainer", 'case "$2" in drain) echo "DRAINED hosta" ;; esac');
      // The client: refuses a tty or a regular file on fd 1 (either would hold the password; the real client refuses them too), prints the raw password with no newline, notes on stderr. (Bun's pipe may be a socket pair, so the check is "neither", not -p.)
      const client = sh("client", `[ -t 1 ] && exit 9\n[ -f /dev/fd/1 ] && exit 9\necho "$@" > ${join(dir, "client.argv")}\necho "a card was approved" >&2\nprintf '%s' '${CANARY.replace(/'/g, "'\\''")}'`);
      const helper = sh("helper", `echo "$@" > ${join(dir, "helper.argv")}\ncat > ${join(dir, "helper.stdin")}\necho "${HELPER_ARMED_TEXT}"\necho installed`);
      const x: Exec = async (argv, o) => {
        if (argv[0] === "sudo" && argv[2] === OS_HELPER && argv[3] === "install") return realExec([helper, ...argv.slice(3)], o);
        const p = pre(argv);
        if (p && !argv[0]!.startsWith(dir)) return p;
        return realExec(argv, o);
      };
      const cfg = { ...CFG, drainCommand: [drainer, "host"], passwordCommand: [client, "--stdout"] };
      const res = await osUpdateStep(x, "hosta", cfg, opts(mem(), { reload: async () => cfg }));
      expect(res?.line).toContain("restart issued");
      expect(readFileSync(join(dir, "helper.stdin"), "utf8")).toBe(`${CANARY}\n`);
      expect(readFileSync(join(dir, "helper.argv"), "utf8").trim()).toBe("install macOS Example 27.2.1-24Z99");
      expect(readFileSync(join(dir, "client.argv"), "utf8").trim()).toBe(`--stdout --why oUpdate installs macOS Example 27.2.1-24Z99 on hosta`);
      for (const t of [res?.line ?? "", ...(res?.log ?? []), readFileSync(join(dir, "helper.argv"), "utf8"), readFileSync(join(dir, "client.argv"), "utf8")]) expect(t).not.toContain(CANARY);
    } finally {
      resetStopping();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
  test("the exec's own failure paths (timeout, nonzero rc, a command that cannot start) never carry the stdin it was given", async () => {
    // Fails on: realExec (exec.ts): its stdin option echoed in a result, an error text or a log line on any failure path.
    resetStopping();
    const dir = mkdtempSync(join(tmpdir(), "oupdate-osfail-"));
    try {
      const sleeper = join(dir, "sleeper");
      writeFileSync(sleeper, "#!/bin/sh\ncat > /dev/null\nsleep 30\n");
      chmodSync(sleeper, 0o755);
      const loud = join(dir, "loud");
      writeFileSync(loud, "#!/bin/sh\necho failing >&2\nexit 3\n");
      chmodSync(loud, 0o755);
      const results = [
        await realExec([sleeper], { stdin: `${CANARY}\n`, timeoutMs: 300, soft: true }),
        await realExec([loud], { stdin: `${CANARY}\n` }),
        await realExec([join(dir, "absent")], { stdin: `${CANARY}\n` }),
      ];
      expect(results.map((r) => r.rc)).toEqual([124, 3, 127]);
      expect(results[0]!.timedOut).toBe(true);
      expect(results[2]!.spawnFailed).toBe(true);
      expect(JSON.stringify(results)).not.toContain(CANARY);
    } finally {
      resetStopping();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

// OUP-612: the hub drains and undrains this host (`host drain|undrain --via hub`), so the step needs no drain command run against itself.
describe("osUpdate drain through the hub", () => {
  const HUB = "/opt/example/hostctl";
  const HCFG: OsUpdateConfig = { ...CFG, drainVia: "hub", drainCommand: [HUB] };
  const DRAIN_H = `${HUB} host drain --via hub --timeout 600`;
  const UNDRAIN_H = `${HUB} host undrain --via hub`;
  const { "/opt/example/drain host drain": _unused, ...BASE_NODRAIN } = BASE;
  void _unused;
  const HBASE = { ...BASE_NODRAIN, [DRAIN_H]: { out: "DRAINED hosta\n" }, [UNDRAIN_H]: { out: "undrained hosta\n" } };
  const nothingInstalled = (calls: string[]) => !calls.some((c) => c.startsWith(`sudo -n ${OS_HELPER} install`) || c.startsWith(`sudo -n ${OS_HELPER} authrestart`));
  test("exit 0 with the DRAINED line proceeds, the host is never named and no drain argv runs on the host itself", async () => {
    // Fails on: drainArgv (osupdate.ts): the step ran `<cmd> drain <host>` against itself, the command the host lacks the role for.
    const r = await run({ ...HBASE, ...NOINST }, HCFG);
    expect(r.res?.line).toBe("macOS Example 27.2.1-24Z99 FAILED to install (rc 1); hosta undrained");
    expect(r.calls.filter((c) => c.startsWith(HUB))).toEqual([DRAIN_H, UNDRAIN_H]);
  });
  test("the drain timeout is passed to the hub command", async () => {
    // Fails on: the timeout argument of drainArgv (osupdate.ts): the hub waited its default instead of drainTimeoutS.
    const r = await run({ ...HBASE, [`${HUB} host drain --via hub --timeout 90`]: { out: "DRAINED hosta\n" }, ...NOINST }, { ...HCFG, drainTimeoutS: 90 });
    expect(r.calls.filter((c) => c.startsWith(HUB))).toEqual([`${HUB} host drain --via hub --timeout 90`, UNDRAIN_H]);
  });
  test("exit 1 (jobs still running or a refusal), 2, 3, no host daemon, no answer and exit 0 without the line each stop before the install and undrain", async () => {
    // Fails on: the DRAINED test and the finally (osupdate.ts): an install after a drain the hub did not confirm, or a mark left after it.
    const answers = [
      { rc: 1, out: BUSY },
      { rc: 1, out: "", err: "no host daemon is running on this host\n" },
      { rc: 1, out: "", err: "the hub did not answer\n" },
      { rc: 2, out: "", err: "usage\n" },
      { rc: 3, out: "", err: "command too old\n" },
      { rc: 0, out: "" },
      { rc: 0, out: "undrained hosta\n" },
      { rc: 127, out: "" },
    ];
    for (const d of answers) {
      const r = await run({ ...HBASE, [DRAIN_H]: d }, HCFG);
      expect(nothingInstalled(r.calls)).toBe(true);
      expect(r.calls.filter((c) => c === UNDRAIN_H)).toHaveLength(1);
      expect(r.io.files.size).toBe(0);
      if (d.out === BUSY) {
        expect(r.res?.line).toContain("host busy");
        expect(r.res?.failed).not.toContain("os:drain");
      } else {
        expect(r.res?.line).not.toContain("host busy");
        expect(r.res?.failed).toContain("os:drain");
      }
    }
  });
  test("an old drain command (exit 3) and a missing host daemon are named in the report", async () => {
    // Fails on: hubWhy (osupdate.ts): the report said only "failed (rc 3)".
    const old = await run({ ...HBASE, [DRAIN_H]: { rc: 3, out: "" } }, HCFG);
    expect(old.res?.line).toContain("the drain command on this host is too old and needs updating");
    const none = await run({ ...HBASE, [DRAIN_H]: { rc: 1, out: "", err: "no host daemon is running on this host" } }, HCFG);
    expect(none.res?.line).toContain("no host daemon is running on this host");
  });
  test("the undrain runs on a failed install and on a restart that cannot run", async () => {
    // Fails on: release() through drainArgv (osupdate.ts): the mark stayed after an install that did not finish.
    const a = await run({ ...HBASE, ...NOINST }, HCFG);
    expect(a.calls).toContain(UNDRAIN_H);
    // The restart is part of the install call now: one that cannot run is an install that exits 0 without the helper's armed line.
    const b = await run({ ...HBASE, [INSTALL]: { rc: 0, out: "" } }, HCFG);
    expect(b.calls).toContain(UNDRAIN_H);
  });
  test("an undrain that exits 0 without the undrained line is a failed undrain", async () => {
    // Fails on: undrainedOk (osupdate.ts): a hub that answered nothing was read as a release.
    const r = await run({ ...HBASE, [UNDRAIN_H]: { rc: 0, out: "" }, ...NOINST }, HCFG);
    expect(r.res?.failed).toContain("os:undrain");
  });
  test("an undrain that exits 1 is a failed undrain", async () => {
    // Fails on: the undrain rc check (osupdate.ts): a refused undrain was read as a release.
    const r = await run({ ...HBASE, [UNDRAIN_H]: { rc: 1, out: "" }, ...NOINST }, HCFG);
    expect(r.res?.failed).toContain("os:undrain");
  });
  test("a dry run names the hub and sends nothing", async () => {
    // Fails on: the dry-run line (osupdate.ts): the hub mode was not named.
    const r = await run(HBASE, HCFG, { dryRun: true, platform: "darwin" });
    expect(r.res?.line).toContain("after draining hosta through the hub");
    expect(r.calls.some((c) => c.startsWith(HUB))).toBe(false);
  });
  test("without the hub mode the argv is the host command as before", async () => {
    // Fails on: drainArgv (osupdate.ts): the host mode changed.
    const r = await run({ ...BASE, ...NOINST });
    expect(r.calls.filter((c) => c.startsWith("/opt/example/drain"))).toEqual(["/opt/example/drain host drain hosta --timeout 600", "/opt/example/drain host undrain hosta"]);
    expect(r.seen.find((c) => c.k === "/opt/example/drain host drain hosta --timeout 600")!.opts?.timeoutMs).toBe(660_000);
    expect(r.seen.find((c) => c.k === "/opt/example/drain host undrain hosta")!.opts?.timeoutMs).toBe(60_000);
  });
  test("an edit of drainVia after the drain aborts the install", async () => {
    // Fails on: the SETTINGS list (osupdate.ts): a config switched back to the host command after the drain still installed.
    const f = fake({ ...HBASE });
    const res = await osUpdateStep(f.x, "hosta", HCFG, { dryRun: false, platform: "darwin", localHost: "hosta", stateDir: STATE, io: mem(), reload: async () => ({ ...HCFG, drainVia: "" }), lock: lockTable() });
    expect(res?.line).toContain("drainVia changed in the config; not installed");
    expect(nothingInstalled(f.calls)).toBe(true);
    expect(f.calls).toContain(UNDRAIN_H);
  });
  test("exit 1 with no job listed is a refusal or no answer, says what the command said and is not a busy host", async () => {
    // Fails on: the hub branch of the exit 1 case (osupdate.ts): a refusal was reported as a busy host with the hub's words lost.
    const r = await run({ ...HBASE, [DRAIN_H]: { rc: 1, out: "", err: "refused: host not listed for drains\n" } }, HCFG);
    expect(r.res?.line).toContain("the hub did not drain hosta (rc 1 (refused: host not listed for drains))");
    expect(r.res?.line).not.toContain("host busy");
    expect(r.res?.failed).toContain("os:drain");
    expect(r.res?.log.join("\n")).not.toContain("not drained in 600 s");
    const two = await run({ ...HBASE, [DRAIN_H]: { rc: 2, out: "", err: "usage\n" } }, HCFG);
    expect(two.res?.line).toContain("usage error");
  });
  test("the drain word names the host's own hub id, which may differ from the short name", async () => {
    // Fails on: drainedWord (osupdate.ts): a hub id other than the short name was refused as no drain.
    const r = await run({ ...HBASE, [DRAIN_H]: { out: "DRAINED hub-7\n" }, ...NOINST }, HCFG);
    expect(r.res?.line).toContain("FAILED to install");
  });
  test("the drain waits longer than the command's own wait for the hub, and so does the undrain", async () => {
    // Fails on: the timeouts (osupdate.ts): the step killed a command that was still waiting for the hub.
    const r = await run({ ...HBASE, ...NOINST }, HCFG);
    const t = (k: string) => r.seen.find((c) => c.k === k)!.opts?.timeoutMs;
    expect(t(DRAIN_H)).toBe((600 + 180 + 60) * 1000);
    expect(t(UNDRAIN_H)).toBe(840_000);
  });
  test("the next run undrains through the hub after a restart that did not happen", async () => {
    // Fails on: undrain() (osupdate.ts): the recovery ran the host command, so the hub's mark stayed.
    // The same boot, no softwareupdate running and the version unchanged: the install did not apply (the restart is part of the install call).
    const r = await run({ ...HBASE, "/usr/sbin/softwareupdate -l": { out: "No new software available.\n" }, sysctl: { out: "{ sec = 100, usec = 0 } Mon Dec 14\n" }, "pgrep -x softwareupdate": { rc: 1 } }, HCFG, { dryRun: false, platform: "darwin" }, "hosta", { [PENDING]: marker() });
    expect(r.calls).toContain(UNDRAIN_H);
    expect(r.calls.some((c) => c.startsWith(`${HUB} undrain`))).toBe(false);
    expect(r.res?.failed).toEqual(["os:not-applied"]);
  });
  test("an undrain that says the host was not draining is a release; an empty exit 0 is not", async () => {
    // Fails on: undrainedOk (osupdate.ts): a hub that found no mark left was reported as a failed undrain, here and on the next run.
    const a = await run({ ...HBASE, [UNDRAIN_H]: { out: "hosta was not draining\n" }, ...NOINST }, HCFG);
    expect(a.res?.failed).toEqual(["os:install"]);
    const b = await run({ ...HBASE, [UNDRAIN_H]: { out: "" }, ...NOINST }, HCFG);
    expect(b.res?.failed).toContain("os:undrain");
  });
  test("the DRAINED and undrained words must start a line", async () => {
    // Fails on: the anchors of drainedWord and undrainedOk (osupdate.ts): a line that only mentions the word was read as the answer.
    const a = await run({ ...HBASE, [DRAIN_H]: { out: "not DRAINED hosta\n" } }, HCFG);
    expect(a.res?.failed).toContain("os:drain");
    const b = await run({ ...HBASE, [UNDRAIN_H]: { out: "not undrained hosta\n" }, ...NOINST }, HCFG);
    expect(b.res?.failed).toContain("os:undrain");
  });
  test("a refusal the command printed on stdout is named in the report", async () => {
    // Fails on: hubSaid (osupdate.ts): the hub's own refusal arrives on stdout and was lost.
    const r = await run({ ...HBASE, [DRAIN_H]: { rc: 1, out: "refused: host drain is not enabled for this host\n", err: "" } }, HCFG);
    expect(r.res?.line).toContain("refused: host drain is not enabled for this host");
  });
  test("an undrain that says the host has no command and no mark is a release", async () => {
    // Fails on: undrainedOk (osupdate.ts): a host the hub could not reach by its command was reported as a failed undrain.
    const r = await run({ ...HBASE, [UNDRAIN_H]: { out: "hosta has no example CLI and no drain mark\n" }, ...NOINST }, HCFG);
    expect(r.res?.failed).toEqual(["os:install"]);
  });
  test("a drain that did not start does not put the spawn error in the report", async () => {
    // Fails on: the hub note on a spawn failure (osupdate.ts): the report carried the executable's path.
    const f = fake({ ...HBASE });
    const x: Exec = async (argv, o) => (argv.join(" ") === DRAIN_H ? { rc: 127, out: "", err: "ENOENT: no such file or directory, posix_spawn '/opt/example/hostctl'", spawnFailed: true } : f.x(argv, o));
    const res = await osUpdateStep(x, "hosta", HCFG, { dryRun: false, platform: "darwin", localHost: "hosta", stateDir: STATE, io: mem(), reload: async () => HCFG, lock: lockTable() });
    expect(res?.line).toContain("did not start (ENOENT)");
    expect(res?.line).not.toContain("posix_spawn");
  });
  test("the next run's undrain through the hub also needs the undrained line, and gets the long timeout", async () => {
    // Fails on: undrain() (osupdate.ts): an empty answer or a 60 s limit on the recovery undrain.
    const r = await run({ ...HBASE, "/usr/sbin/softwareupdate -l": { out: "No new software available.\n" }, sysctl: { out: "{ sec = 100, usec = 0 } Mon Dec 14\n" }, "pgrep -x softwareupdate": { rc: 1 }, [UNDRAIN_H]: { rc: 0, out: "" } }, HCFG, { dryRun: false, platform: "darwin" }, "hosta", { [PENDING]: marker() });
    expect([...(r.res?.failed ?? [])].sort()).toEqual(["os:not-applied", "os:undrain"]);
    expect(r.seen.find((c) => c.k === UNDRAIN_H)!.opts?.timeoutMs).toBe(840_000);
  });
  test("the hub undrain may run as long as the command waits for the hub", async () => {
    // Fails on: undrainMs (osupdate.ts): the step killed an undrain still waiting for the hub's answer.
    const r = await run({ ...HBASE, ...NOINST }, HCFG);
    expect(r.seen.find((c) => c.k === UNDRAIN_H)!.opts?.timeoutMs).toBeGreaterThanOrEqual(780_000);
  });
  test("drainVia is read, defaults to empty and anything else is an error", () => {
    // Fails on: drainVia() in config.ts: a typo such as "Hub" silently kept the host command.
    const parse = (v: unknown) => parseApplyConfig(JSON.stringify({ apply: { stateDir: "/state.test", osUpdate: { drainCommand: ["/opt/x"], ...(v === undefined ? {} : { drainVia: v }) } } }), "hosta").osUpdate;
    expect(parse(undefined).drainVia).toBe("");
    expect(parse("").drainVia).toBe("");
    expect(parse("hub").drainVia).toBe("hub");
    for (const bad of ["Hub", "ssh", 1, true, null]) expect(() => parse(bad)).toThrow("drainVia");
    // Fails on: drainVia() in config.ts: "hub" with no command to run silently did nothing.
    expect(() => parseApplyConfig(JSON.stringify({ apply: { stateDir: "/state.test", osUpdate: { drainVia: "hub" } } }), "hosta")).toThrow("drainCommand");
  });
});
