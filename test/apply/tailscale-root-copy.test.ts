// A Tailscale daemon that runs from a root-owned copy under its own label (OUP-701): the config keys, the pre-check that reads the host (owner, mode, links, ACL), the report, and the hold.
// Everything is read through an injected ask/exists, so no test needs root.
import { describe, expect, test } from "bun:test";
import { parseApplyConfig } from "../../src/apply/config.ts";
import { pinnedDaemonNote } from "../../src/apply/pinned-daemon.ts";
import { leavesQueuedTailscaleAlone, pathChain, restoredLine, requestWords, rootCopyNotReady, rootRequestStep, rootStepForNew, rootStepForRestored, waitingLine, type RequestEnv, type RootCopyEnv, type RootStepAnswer } from "../../src/apply/tailscale-root-copy.ts";
import { renderDigest } from "../../src/host/digest.ts";

const LABEL = "com.example.tailscaled";
const PROGRAM = "/usr/local/libexec/tailscaled-main";
const RC = { label: LABEL, program: PROGRAM };
const cfg = (apply: Record<string, unknown>) => JSON.stringify({ apply: { stateDir: "/state.test", host: "host-a", ...apply } });
const parse = (apply: Record<string, unknown>) => parseApplyConfig(cfg(apply), "host-a");
const bad = (apply: Record<string, unknown>) => () => parse(apply);

describe("config: tailscaleRootCopy", () => {
  test("label and program are enough; result is kept; without the key nothing is added", () => {
    expect(parse({}).tailscaleRootCopy).toBeUndefined();
    expect(parse({ tailscaleRootCopy: RC }).tailscaleRootCopy).toEqual(RC);
    expect(parse({ tailscaleRootCopy: { ...RC, result: "/var/log/root-step.result" } }).tailscaleRootCopy).toEqual({ ...RC, result: "/var/log/root-step.result" });
  });
  test("a deferred entry's label that equals the root copy's label is refused, naming the key: string form, list form; another label and no setting load (OUP-710)", () => {
    // Fails on: config.ts `lab` refusal removed: the deferred waiter, handed a pid under the root copy's job, would restart the daemon outside the root step.
    const svc = { name: "first", waiter: "/opt/w.test/w", holdFile: "/opt/w.test/hold", quarantineFile: "/opt/w.test/q", outcomeFile: "/opt/w.test/o", restartLog: "/opt/w.test/l" };
    expect(bad({ deferred: [svc, { ...svc, name: "second", label: LABEL }], tailscaleRootCopy: RC })).toThrow(`apply.deferred[1].label names ${LABEL}`);
    expect(bad({ deferred: [{ ...svc, label: ["com.vendor.one", LABEL] }], tailscaleRootCopy: RC })).toThrow(`apply.deferred[0].label names ${LABEL}`);
    expect(parse({ deferred: [{ ...svc, label: ["com.vendor.one", `${LABEL}-menu`] }], tailscaleRootCopy: RC }).tailscaleRootCopy).toEqual(RC);
    expect(parse({ deferred: [{ ...svc, label: LABEL }] }).deferred[0]!.label).toEqual([LABEL]);
  });
  test("a queued entry is tailscale's by its label, by its target alone, or by its keg alone; another job is not, and nothing is dropped without the setting (OUP-711)", () => {
    // Fails on: leavesQueuedTailscaleAlone (tailscale-root-copy.ts) testing the label only, or the target only, or the keg only: a custom-label job on the tailscale rack, or a known target with another label, was still restarted.
    const on = { tailscaleRootCopy: RC };
    const q = (label: string, target: string, keg: string) => ({ label, target, keg });
    expect(leavesQueuedTailscaleAlone(on, q("sh.brew.tailscale", "gui/501/other", "/c/Cellar/other/1.0"))).toBe(true);
    expect(leavesQueuedTailscaleAlone(on, q("org.example.custom", "system/sh.brew.tailscale", "/c/Cellar/other/1.0"))).toBe(true);
    expect(leavesQueuedTailscaleAlone(on, q("org.example.custom", "gui/501/org.example.custom", "/c/Cellar/tailscale/1.0"))).toBe(true);
    expect(leavesQueuedTailscaleAlone(on, q("org.example.custom", "gui/501/org.example.custom", "/c/Cellar/tailscale-extra/1.0"))).toBe(false);
    expect(leavesQueuedTailscaleAlone(on, q("org.example.custom", "gui/501/org.example.custom", "/c/Cellar/other/1.0"))).toBe(false);
    expect(leavesQueuedTailscaleAlone({}, q("sh.brew.tailscale", "system/sh.brew.tailscale", "/c/Cellar/tailscale/1.0"))).toBe(false);
  });
  test("every config error names its key", () => {
    expect(bad({ tailscaleRootCopy: "x" })).toThrow("apply.tailscaleRootCopy must be an object");
    expect(bad({ tailscaleRootCopy: { program: PROGRAM } })).toThrow("apply.tailscaleRootCopy.label is required");
    expect(bad({ tailscaleRootCopy: { label: LABEL } })).toThrow("apply.tailscaleRootCopy.program is required");
    expect(bad({ tailscaleRootCopy: { label: "a b", program: PROGRAM } })).toThrow("apply.tailscaleRootCopy.label must be a launchd label");
    expect(bad({ tailscaleRootCopy: { label: LABEL, program: "libexec/tailscaled" } })).toThrow("apply.tailscaleRootCopy.program must be an absolute path");
    expect(bad({ tailscaleRootCopy: { ...RC, result: "var/log/x" } })).toThrow("apply.tailscaleRootCopy.result must be an absolute path");
    expect(bad({ tailscaleRootCopy: { ...RC, program: "/usr/local/libexec/../bin/tailscaled" } })).toThrow("apply.tailscaleRootCopy.program must be a plain absolute path");
    expect(bad({ tailscaleRootCopy: { ...RC, result: "/var/log//x" } })).toThrow("apply.tailscaleRootCopy.result must be a plain absolute path");
  });
  test("`request` is an argv like the others: kept whole; a relative command, an empty or long list, a non-string word and an argv that names the label are refused, with the key named (OUP-701)", () => {
    // Fails on: the `request` key missing from the allowed keys or from absArgv's rules (config.ts tailscaleRootCopy), or from the label refusal (`act`).
    const request = ["/opt/ask.test/request", "--for", "tailscale"];
    expect(parse({ tailscaleRootCopy: { ...RC, request } }).tailscaleRootCopy).toEqual({ ...RC, request });
    expect(parse({ tailscaleRootCopy: RC }).tailscaleRootCopy).toEqual(RC);
    expect(bad({ tailscaleRootCopy: { ...RC, request: ["ask"] } })).toThrow("apply.tailscaleRootCopy.request must be an argv of at most 64 non-empty strings whose first entry is an absolute path");
    expect(bad({ tailscaleRootCopy: { ...RC, request: [] } })).toThrow("apply.tailscaleRootCopy.request must be an argv");
    expect(bad({ tailscaleRootCopy: { ...RC, request: ["/opt/ask.test/request", ...Array.from({ length: 64 }, () => "x")] } })).toThrow("apply.tailscaleRootCopy.request must be an argv");
    expect(parse({ tailscaleRootCopy: { ...RC, request: ["/opt/ask.test/request", ...Array.from({ length: 63 }, () => "x")] } }).tailscaleRootCopy?.request?.length).toBe(64);
    expect(bad({ tailscaleRootCopy: { ...RC, request: ["/opt/ask.test/request", ""] } })).toThrow("apply.tailscaleRootCopy.request must be an argv");
    expect(bad({ tailscaleRootCopy: { ...RC, request: ["/opt/ask.test/request", 7] } })).toThrow("apply.tailscaleRootCopy.request must be an argv");
    // An argv naming the job (the way a restart would) is refused as the other argv keys are; a read of it is not.
    expect(bad({ tailscaleRootCopy: { ...RC, request: ["/bin/launchctl", "kickstart", "-k", `system/${LABEL}`] } })).toThrow(`apply.tailscaleRootCopy.request names ${LABEL}`);
    expect(bad({ tailscaleRootCopy: { ...RC, request: ["/opt/ask.test/request", LABEL] } })).toThrow(`apply.tailscaleRootCopy.request names ${LABEL}`);
    expect(parse({ tailscaleRootCopy: { ...RC, request: ["/bin/launchctl", "print", `system/${LABEL}`] } }).tailscaleRootCopy?.request).toBeDefined();
  });
  test("a program inside the Homebrew prefix is refused (the default prefix, and the one two folders above an absolute brew)", () => {
    expect(bad({ tailscaleRootCopy: { ...RC, program: "/opt/homebrew/bin/tailscaled" } })).toThrow("apply.tailscaleRootCopy.program /opt/homebrew/bin/tailscaled is inside the Homebrew prefix /opt/homebrew");
    expect(bad({ brew: "/srv/brew/bin/brew", tailscaleRootCopy: { ...RC, program: "/srv/brew/libexec/tailscaled" } })).toThrow("inside the Homebrew prefix /srv/brew");
    expect(parse({ brew: "/srv/brew/bin/brew", tailscaleRootCopy: RC }).tailscaleRootCopy).toEqual(RC);
  });
  test("the label cannot be one of the three known labels", () => {
    for (const label of ["sh.brew.tailscale", "homebrew.mxcl.tailscale", "com.tailscale.tailscaled"]) {
      expect(bad({ tailscaleRootCopy: { ...RC, label } })).toThrow(`apply.tailscaleRootCopy.label ${label} is one of the known Tailscale labels`);
    }
  });
  test("tailscale must be risky; the restart helper, a staleOwners entry and a named owner may not restart the daemon", () => {
    expect(bad({ riskyKeepPrevious: [], tailscaleRootCopy: RC })).toThrow("apply.tailscaleRootCopy is set but tailscale is not in riskyKeepPrevious");
    expect(bad({ restartHelper: { path: "/usr/local/sbin/helper.test", packages: ["tailscale"] }, tailscaleRootCopy: RC })).toThrow("apply.restartHelper lists tailscale");
    expect(bad({ restartHelper: { path: "/usr/local/sbin/helper.test", packages: ["x"], detached: ["homebrew/core/tailscale"] }, tailscaleRootCopy: RC })).toThrow("apply.restartHelper lists tailscale");
    expect(bad({ staleOwners: [{ match: "com.example.*" }], tailscaleRootCopy: RC })).toThrow(`apply.staleOwners[0] matches ${LABEL}`);
    expect(parse({ staleOwners: [{ match: "org.example.other" }], tailscaleRootCopy: RC }).tailscaleRootCopy).toEqual(RC);
    // The other two ways to restart it (OUP-701): a staleOwners entry by command, and a labelRestart entry for the label.
    expect(bad({ staleOwners: [{ command: `${PROGRAM} *`, restart: ["/opt/restart.test/go"] }], tailscaleRootCopy: RC })).toThrow(`apply.staleOwners[0] has a command that runs ${PROGRAM}`);
    expect(bad({ staleOwners: [{ command: `${PROGRAM} --state=*`, restart: ["/opt/restart.test/go"] }], tailscaleRootCopy: RC })).toThrow(`apply.staleOwners[0] has a command that runs ${PROGRAM}`);
    expect(parse({ staleOwners: [{ command: "/opt/other/x *", restart: ["/opt/restart.test/go"] }], tailscaleRootCopy: RC }).tailscaleRootCopy).toEqual(RC);
    expect(bad({ labelRestart: { [LABEL]: "kickstart" }, tailscaleRootCopy: RC })).toThrow(`apply.labelRestart has an entry for ${LABEL} other than "skip"`);
    expect(bad({ labelRestart: { [LABEL]: ["/opt/restart.test/go"] }, tailscaleRootCopy: RC })).toThrow(`other than "skip"`);
    expect(parse({ labelRestart: { [LABEL]: "skip" }, tailscaleRootCopy: RC }).tailscaleRootCopy).toEqual(RC);
    // A deferred service that matches the program's name or the label, and a launchd stop or start of the label.
    expect(bad({ deferred: [{ name: "tailscaled-main", waiter: "/opt/w.test/w", holdFile: "/opt/w.test/hold", quarantineFile: "/opt/w.test/q", outcomeFile: "/opt/w.test/o", restartLog: "/opt/w.test/l" }], tailscaleRootCopy: RC })).toThrow("apply.deferred service tailscaled-main would match the root copy");
    expect(bad({ runningApps: [{ cask: "example", policy: "restart", stop: { launchd: LABEL }, start: { launchd: LABEL, bootstrap: "/Library/LaunchDaemons/x.plist" } }], tailscaleRootCopy: RC })).toThrow(`apply.runningApps[0] stops or starts ${LABEL} through launchd`);
    expect(parse({ labelRestart: { "org.example.other": "skip" }, tailscaleRootCopy: RC }).tailscaleRootCopy).toEqual(RC);
    expect(bad({ riskyKeepPrevious: ["tailscale", "gadget"], releaseChecks: [{ formula: "gadget", command: ["/opt/gate.test/check"], owners: [LABEL] }], tailscaleRootCopy: RC })).toThrow(`names ${LABEL}`);
  });
  test("a deferred service is refused by the program's file name only, never by a label; a runningApps launchd entry only by the exact label (OUP-711)", () => {
    // Fails on: config.ts `label.includes(d.name)` kept (a service named "example" refused beside com.example.tailscaled) and `h.launchd.includes(label)` kept (a menu-bar app's label refused as the daemon's).
    const svc = { name: "example", waiter: "/opt/w.test/w", holdFile: "/opt/w.test/hold", quarantineFile: "/opt/w.test/q", outcomeFile: "/opt/w.test/o", restartLog: "/opt/w.test/l" };
    expect(parse({ deferred: [svc], tailscaleRootCopy: RC }).tailscaleRootCopy).toEqual(RC);
    expect(parse({ runningApps: [{ cask: "example", policy: "restart", stop: { launchd: `${LABEL}-menu` }, start: { launchd: `${LABEL}-menu`, bootstrap: "/Library/LaunchDaemons/x.plist" } }], tailscaleRootCopy: RC }).tailscaleRootCopy).toEqual(RC);
  });
  test("a deferred service whose name is the root copy's label or ends it after a dot is refused; a name only contained in the label loads (OUP-711)", () => {
    // Fails on: config.ts not testing the label with the stale-keg step's own rule (labelIsServiceName): a root copy labeled com.example.tailscaled beside a service "tailscaled" (or "com.example.tailscaled") loaded, and its process counted as the service's.
    const mk = (name: string) => ({ name, waiter: "/opt/w.test/w", holdFile: "/opt/w.test/hold", quarantineFile: "/opt/w.test/q", outcomeFile: "/opt/w.test/o", restartLog: "/opt/w.test/l" });
    expect(bad({ deferred: [mk("tailscaled")], tailscaleRootCopy: { ...RC, program: "/usr/local/libexec/daemon-main" } })).toThrow(`apply.deferred service tailscaled would match the root copy's label ${LABEL}`);
    expect(bad({ deferred: [mk(LABEL)], tailscaleRootCopy: { ...RC, program: "/usr/local/libexec/daemon-main" } })).toThrow(`apply.deferred service ${LABEL} would match the root copy's label ${LABEL}`);
    // Only contained in the label (not equal, not after a dot): loads.
    expect(parse({ deferred: [mk("example"), mk("com.example"), mk("ollama")], tailscaleRootCopy: { ...RC, program: "/usr/local/libexec/daemon-main" } }).tailscaleRootCopy).toEqual({ ...RC, program: "/usr/local/libexec/daemon-main" });
  });
  test("a deferred entry for the OLD tailscale daemon is refused with tailscaleRootCopy alone, and with tailscaleBusyCheck alone, each naming the setting that is on (OUP-711)", () => {
    // Fails on: tsDeferred and tsLabel tested only with tailscaleBusyCheck (config.ts): on a root-copy host such an entry loaded, and a child of the old daemon was handed to the waiter that restarts it beside the copy.
    const mk = (name: string, label?: string[]) => ({ name, waiter: "/opt/w.test/w", holdFile: "/opt/w.test/hold", quarantineFile: "/opt/w.test/q", outcomeFile: "/opt/w.test/o", restartLog: "/opt/w.test/l", ...(label ? { label } : {}) });
    const alone = { ...RC, program: "/usr/local/libexec/daemon-main" };
    expect(bad({ deferred: [mk("tailscale")], tailscaleRootCopy: alone })).toThrow("would match tailscaled, whose old daemon tailscaleRootCopy leaves alone");
    expect(bad({ deferred: [mk("vpn", ["homebrew.mxcl.tailscale"])], tailscaleRootCopy: alone })).toThrow("names a Tailscale daemon's label");
    expect(bad({ deferred: [mk("vpn", ["homebrew.mxcl.tailscale"])], tailscaleRootCopy: alone })).toThrow("tailscaleRootCopy leaves alone");
    expect(parse({ deferred: [mk("vpn", ["com.vendor.vpn"])], tailscaleRootCopy: alone }).tailscaleRootCopy).toEqual(alone);
  });
  test("a stopped job whose nested block says running is not running (OUP-668)", async () => {
    // Fails on: tailscale-root-copy.ts testing the whole print (`/state = running/`): the stopped root copy job read as running, and the next check went on.
    expect(await notReady({ job: { nested: true } })).toBe(`system/${LABEL} is not running`);
    // The real shape of a running job still passes this check.
    expect(await notReady({ job: {} })).toBe("");
  });
  test("every argv of an app bundle's release block is checked too: a command that names the job is refused (OUP-744)", () => {
    const kick = ["/bin/launchctl", "kickstart", "-k", `system/${LABEL}`];
    const ok = { restart: ["/opt/x.test/restart"], command: ["/opt/x.test/check"] };
    for (const k of ["before", "restart", "command", "after"]) {
      expect(bad({ appBundles: [{ name: "x", app: "/Applications/X.app", repo: "own/x", asset: "x", stageOnly: true, release: { ...ok, [k]: kick } }], tailscaleRootCopy: RC })).toThrow(`apply.appBundles[0].release.${k} names ${LABEL}`);
    }
  });
  test("a command that names the job is refused wherever it is written: a runningApps argv, a runtime restart, an app bundle's restart, a staleOwners restart argv (OUP-711)", () => {
    // Fails on: config.ts rootCopyArgvs / the `argvs` refusal removed: each of these loaded and could kickstart the copy outside the root step.
    const kick = ["/bin/launchctl", "kickstart", "-k", `system/${LABEL}`];
    expect(bad({ runningApps: [{ cask: "example", policy: "restart", stop: ["/opt/x.test/quit"], start: ["/bin/launchctl", "kickstart", `system/${LABEL}`] }], tailscaleRootCopy: RC })).toThrow(`apply.runningApps[0].start names ${LABEL}`);
    expect(bad({ restart: { services: [{ name: "svc", command: kick, order: 1 }] }, tailscaleRootCopy: RC })).toThrow(`apply.restart.services[0].command names ${LABEL}`);
    expect(bad({ appBundles: [{ name: "x", app: "/Applications/X.app", repo: "own/x", asset: "x", restart: kick }], tailscaleRootCopy: RC })).toThrow(`apply.appBundles[0].restart names ${LABEL}`);
    expect(bad({ staleOwners: [{ command: "/opt/other/x *", restart: kick }], tailscaleRootCopy: RC })).toThrow(`apply.staleOwners[0].restart names ${LABEL}`);
    // The hooks and the other owners' argvs too (OUP-711): labelRestart for ANOTHER label, a release check's command/before/after, restart.guard, a probe or health.
    // Fails on: rootCopyArgvs reading only four places (config.ts): each of these loaded and could restart the copy outside the root step.
    const kickSudo = ["/usr/bin/sudo", "-n", "/bin/launchctl", "kickstart", "-k", `system/${LABEL}`];
    const gate = { formula: "gadget", command: ["/opt/gate.test/check"] };
    expect(bad({ labelRestart: { "org.example.app": kickSudo }, tailscaleRootCopy: RC })).toThrow(`apply.labelRestart["org.example.app"] names ${LABEL}`);
    expect(bad({ riskyKeepPrevious: ["tailscale", "gadget"], releaseChecks: [{ ...gate, before: kick }], tailscaleRootCopy: RC })).toThrow(`apply.releaseChecks[0].before names ${LABEL}`);
    expect(bad({ riskyKeepPrevious: ["tailscale", "gadget"], releaseChecks: [{ ...gate, after: kick }], tailscaleRootCopy: RC })).toThrow(`apply.releaseChecks[0].after names ${LABEL}`);
    expect(bad({ riskyKeepPrevious: ["tailscale", "gadget"], releaseChecks: [{ ...gate, command: ["/bin/launchctl", "kickstart", LABEL] }], tailscaleRootCopy: RC })).toThrow(`apply.releaseChecks[0].command names ${LABEL}`);
    expect(bad({ restart: { services: [{ name: "svc", command: ["/opt/x.test/go"], order: 1 }], guard: kick }, tailscaleRootCopy: RC })).toThrow(`apply.restart.guard names ${LABEL}`);
    expect(bad({ riskyKeepPrevious: ["tailscale", "gadget"], releaseChecks: [gate], postUpgradeCheck: { gadget: kick }, tailscaleRootCopy: RC })).toThrow(`apply.postUpgradeCheck["gadget"] names ${LABEL}`);
    // A command that only PRINTS the job loads, also in a guard, a check or a post-upgrade check, with or without a wrapper (OUP-711); starting, stopping and kickstarting stay refused.
    // Fails on: any word equal to the label refused whatever the command does (config.ts reads): a host with a launchctl print check had no apply run at all.
    const show = ["/bin/launchctl", "print", `system/${LABEL}`];
    expect(parse({ restart: { services: [{ name: "svc", command: ["/opt/x.test/go"], order: 1 }], guard: show }, tailscaleRootCopy: RC }).tailscaleRootCopy).toEqual(RC);
    expect(parse({ riskyKeepPrevious: ["tailscale", "gadget"], releaseChecks: [gate], postUpgradeCheck: { gadget: ["/usr/bin/sudo", "-n", "/bin/launchctl", "print", `system/${LABEL}`] }, tailscaleRootCopy: RC }).tailscaleRootCopy).toEqual(RC);
    expect(parse({ riskyKeepPrevious: ["tailscale", "gadget"], releaseChecks: [{ ...gate, command: ["/bin/launchctl", "list", LABEL] }], tailscaleRootCopy: RC }).tailscaleRootCopy).toEqual(RC);
    // One launchctl word followed by print is no read when another command in the same argv restarts the job (ssh joins its words into one command line).
    expect(bad({ riskyKeepPrevious: ["tailscale", "gadget"], releaseChecks: [gate], postUpgradeCheck: { gadget: ["/usr/bin/ssh", "root@localhost", "launchctl", "print", `system/${LABEL}`, "||", "launchctl", "kickstart", "-k", `system/${LABEL}`] }, tailscaleRootCopy: RC })).toThrow(`apply.postUpgradeCheck["gadget"] names ${LABEL}`);
    expect(bad({ riskyKeepPrevious: ["tailscale", "gadget"], releaseChecks: [gate], postUpgradeCheck: { gadget: ["/opt/two.test/run", "launchctl", "print", `system/${LABEL}`, "--", "kickstart", `system/${LABEL}`] }, tailscaleRootCopy: RC })).toThrow(`apply.postUpgradeCheck["gadget"] names ${LABEL}`);
    // The rule is every launchctl word, not the label word alone: a second launchctl that does something else in the same argv is no read either.
    expect(bad({ riskyKeepPrevious: ["tailscale", "gadget"], releaseChecks: [gate], postUpgradeCheck: { gadget: ["/opt/two.test/run", "launchctl", "print", `system/${LABEL}`, "launchctl", "bootout", "gui/501/org.example.other"] }, tailscaleRootCopy: RC })).toThrow(`apply.postUpgradeCheck["gadget"] names ${LABEL}`);
    for (const verb of ["kickstart", "bootout", "stop", "kill"]) expect(bad({ restart: { services: [{ name: "svc", command: ["/opt/x.test/go"], order: 1 }], guard: ["/bin/launchctl", verb, `system/${LABEL}`] }, tailscaleRootCopy: RC })).toThrow(`apply.restart.guard names ${LABEL}`);
    // A probe or health check that only READS the job (launchctl print) is not refused: it cannot restart it.
    expect(parse({ staleOwners: [{ match: "org.example.*", probe: ["/bin/launchctl", "print", `system/${LABEL}`] }], tailscaleRootCopy: RC }).tailscaleRootCopy).toEqual(RC);
    // An argv that names another job loads; so does one that names it with a longer word.
    expect(parse({ restart: { services: [{ name: "svc", command: ["/bin/launchctl", "kickstart", "-k", `system/${LABEL}-menu`], order: 1 }] }, tailscaleRootCopy: RC }).tailscaleRootCopy).toEqual(RC);
  });

});

/** A host as the checks see it: the files that exist, what stat and ls say of each path, the launchd job, the daemon's version. */
interface Meta { uid?: number; gid?: number; mode?: string; kind?: string; acl?: boolean; unreadable?: boolean; noAcl?: boolean; lsOut?: string }
function host(o: { plists?: string[]; agentPlists?: string[]; job?: { rc?: number; running?: boolean; program?: string; nested?: boolean; raw?: string }; meta?: Record<string, Meta>; version?: string | null; statusRc?: number } = {}) {
  const asked: string[] = [];
  const plists = new Set([...(o.plists ?? [`/Library/LaunchDaemons/${LABEL}.plist`]), ...(o.agentPlists ?? []).map((l) => `/home.test/Library/LaunchAgents/${l}.plist`)]);
  const env: RootCopyEnv = {
    exists: async (p) => plists.has(p),
    home: "/home.test",
    uid: 501,
    tailscale: "tailscale",
    ask: async (argv) => {
      const line = argv.join(" ");
      asked.push(line);
      if (line === `launchctl print system/${LABEL}`) {
        const j = o.job ?? {};
        if (j.raw !== undefined) return { rc: j.rc ?? 0, out: j.raw };
        if (j.nested) return { rc: 0, out: `system/${LABEL} = {\n\tstate = not running\n\tprogram = ${j.program ?? PROGRAM}\n\tendpoints = {\n\t\t"x" = {\n\t\t\tstate = running\n\t\t}\n\t}\n}\n` };
        return j.rc ? { rc: j.rc, out: "" } : { rc: 0, out: `\t${j.running === false ? "state = not running" : "state = running"}\n\tprogram = ${j.program ?? PROGRAM}\n\tpid = 90\n` };
      }
      const stat = /^\/usr\/bin\/stat -f %u:%g:%Lp:%HT (\S+)$/.exec(line);
      if (stat) {
        const path = stat[1]!;
        const m = o.meta?.[path] ?? {};
        if (m.unreadable) return { rc: 1, out: "" };
        const isFile = path === PROGRAM;
        return { rc: 0, out: `${m.uid ?? 0}:${m.gid ?? 0}:${m.mode ?? (isFile ? "755" : "755")}:${m.kind ?? (isFile ? "Regular File" : "Directory")}\n` };
      }
      const ls = /^\/bin\/ls -lde (\S+)$/.exec(line);
      if (ls) {
        const m = o.meta?.[ls[1]!] ?? {};
        if (m.noAcl) return { rc: 1, out: "" };
        if (m.lsOut !== undefined) return { rc: 0, out: m.lsOut };
        return { rc: 0, out: `${ls[1] === PROGRAM ? "-" : "d"}rwxr-xr-x${m.acl ? "+" : " "} 1 root wheel 100 Jan 1 00:00 ${ls[1]}\n` };
      }
      if (line === "tailscale status --json") {
        if (o.statusRc) return { rc: o.statusRc, out: "" };
        return { rc: 0, out: o.version === null ? "not json" : JSON.stringify({ Version: o.version ?? "1.80.2-tabc" }) };
      }
      return { rc: 127, out: "" };
    },
  };
  return { env, asked };
}
const notReady = (o: Parameters<typeof host>[0] = {}, current: string | undefined = "1.80.2") => rootCopyNotReady(host(o).env, RC, current);

describe("the pre-check of a root-copy host", () => {
  test("everything right and the daemon on the keg's version: no reason", async () => {
    expect(await notReady()).toBe("");
    expect(pathChain(PROGRAM)).toEqual([PROGRAM, "/usr/local/libexec", "/usr/local", "/usr", "/"]);
  });
  test("the label's plist: missing, or a user agent instead of a system daemon", async () => {
    expect(await notReady({ plists: [] })).toBe(`no plist for the root copy's label ${LABEL} in /Library/LaunchDaemons`);
    expect(await notReady({ plists: [], agentPlists: [LABEL] })).toContain("a user LaunchAgent, not a system daemon");
  });
  test("the job must run, and from `program`", async () => {
    expect(await notReady({ job: { running: false } })).toBe(`system/${LABEL} is not running`);
    expect(await notReady({ job: { rc: 113 } })).toBe(`system/${LABEL} is not running`);
    expect(await notReady({ job: { rc: 1, raw: "Could not find service \"x\" in domain for system\n" } })).toBe(`system/${LABEL} is not running`);
    expect(await notReady({ job: { program: "/opt/homebrew/opt/tailscale/bin/tailscaled" } })).toBe(`system/${LABEL} runs /opt/homebrew/opt/tailscale/bin/tailscaled, not the root copy ${PROGRAM}`);
  });
  // Fails on: rootCopyNotReady taking the first word of the arguments block as the program, or calling a print that could not be read "not running" (OUP-727).
  test("a print that could not be read, or a running job with no program line, holds as 'could not be read', never as 'not running' or a pass", async () => {
    const why = `system/${LABEL} could not be read (launchctl print failed, timed out or showed no state or program)`;
    // A print that timed out (rc 124) or failed some other way.
    expect(await notReady({ job: { rc: 124, raw: "" } })).toBe(why);
    expect(await notReady({ job: { rc: 1, raw: "" } })).toBe(why);
    // A print with no state line.
    expect(await notReady({ job: { raw: `\tprogram = ${PROGRAM}\n\tpid = 90\n` } })).toBe(why);
    // A running job with no program line: its arguments block starts with the right program, which is the program's argv, not the job's.
    expect(await notReady({ job: { raw: `\tstate = running\n\targuments = {\n\t\t${PROGRAM}\n\t\t--state=x\n\t}\n\tpid = 90\n` } })).toBe(why);
    expect(await notReady({ job: { raw: `\tstate = running\n\tprogram = \n\tpid = 90\n` } })).toBe(why);
  });
  // Fails on: the allowance without versionBehind(current, daemon) (a keg version that cannot be ordered against the daemon's was taken for older), and without the held-version test.
  test("a copy newer than the keg: only when the keg's version can be ordered, the offer has no revision, equals the copy's release and is not the held one", async () => {
    const at = (current: string | undefined, candidate: string | undefined, held?: string, version = "1.80.2-tabc") => host({ version }).env && rootCopyNotReady(host({ version }).env, RC, current, candidate, held);
    expect(await at("1.78.0", "1.80.2")).toBe("");
    expect(await at("1.78.0", "1.80.2", "1.80.2")).toBe(`the root copy runs 1.80.2, not the 1.78.0 in use`);
    expect(await at("1.78.0", "1.80.2", "1.79.0")).toBe("");
    expect(await at("1.78.0", "1.80.2_1")).toBe(`the root copy runs 1.80.2, not the 1.78.0 in use`);
    expect(await at("1.78.0", undefined)).toBe(`the root copy runs 1.80.2, not the 1.78.0 in use`);
    expect(await at("1.78.0", "1.81.0")).toBe(`the root copy runs 1.80.2, not the 1.78.0 in use`);
    // A keg version that cannot be ordered against the copy's is not "older".
    expect(await at("1.x.0", "1.80.2")).toBe(`the root copy runs 1.80.2, not the 1.x.0 in use`);
  });
  test("a plist of any known label beside it holds, naming every one found (both daemons would load at boot)", async () => {
    expect(await notReady({ plists: [`/Library/LaunchDaemons/${LABEL}.plist`, "/Library/LaunchDaemons/com.tailscale.tailscaled.plist"], agentPlists: ["sh.brew.tailscale"] })).toBe(
      "a plist of a known Tailscale label exists beside the root copy (sh.brew.tailscale, com.tailscale.tailscaled): both daemons would load at boot",
    );
  });
  test("program and every folder above it: an owner that is not root, a group or other write bit, a link, an ACL, a wrong kind", async () => {
    expect(await notReady({ meta: { [PROGRAM]: { uid: 501 } } })).toBe(`the root copy is not safe: ${PROGRAM} is not owned by root (owner 501)`);
    expect(await notReady({ meta: { "/usr/local/libexec": { mode: "775" } } })).toBe("the root copy is not safe: /usr/local/libexec is writable by group or others (mode 775)");
    expect(await notReady({ meta: { "/usr/local": { mode: "757" } } })).toBe("the root copy is not safe: /usr/local is writable by group or others (mode 757)");
    expect(await notReady({ meta: { "/usr": { uid: 501 } } })).toBe("the root copy is not safe: /usr is not owned by root (owner 501)");
    expect(await notReady({ meta: { "/usr/local/libexec": { kind: "Symbolic Link" } } })).toBe("the root copy is not safe: /usr/local/libexec is a link");
    expect(await notReady({ meta: { [PROGRAM]: { kind: "Symbolic Link" } } })).toBe(`the root copy is not safe: ${PROGRAM} is a link`);
    expect(await notReady({ meta: { [PROGRAM]: { kind: "Directory" } } })).toBe(`the root copy is not safe: ${PROGRAM} is not a regular file`);
    expect(await notReady({ meta: { "/usr/local": { kind: "Regular File" } } })).toBe("the root copy is not safe: /usr/local is not a directory");
    expect(await notReady({ meta: { "/usr/local/libexec": { acl: true } } })).toBe("the root copy is not safe: /usr/local/libexec has an ACL");
    expect(await notReady({ meta: { [PROGRAM]: { mode: "7777" } } })).toContain("is writable by group or others");
  });
  test("the ACL is decided by the lines ls prints, not by the character after the mode (an extended attribute prints @, the ACL entries come on the next lines)", async () => {
    // Fails on: reading only the first line's "+" (an agent-writable folder with an attribute and an ACL passed as root-owned).
    const dir = "/usr/local/libexec";
    const first = (c: string) => `drwxr-xr-x${c} 5 root wheel 160 Jan  1 00:00 ${dir}\n`;
    const entry = " 0: group:everyone allow write,delete_child\n";
    const check = (lsOut: string) => notReady({ meta: { [dir]: { lsOut } } });
    expect(await check(first("@") + entry)).toBe(`the root copy is not safe: ${dir} has an ACL`);
    expect(await check(first("+") + entry)).toBe(`the root copy is not safe: ${dir} has an ACL`);
    expect(await check(first("@"))).toBe("");
    expect(await check(first(" "))).toBe("");
    expect(await check(first("+"))).toBe(`the root copy is not safe: ${dir} has an ACL`);
    expect(await check(first("%"))).toBe(`the root copy is not safe: ${dir}: its ACL could not be read`);
    expect(await check("not a listing\n")).toBe(`the root copy is not safe: ${dir}: its ACL could not be read`);
  });
  test("an owner, mode or ACL that cannot be read is a hold, never a pass", async () => {
    expect(await notReady({ meta: { "/usr": { unreadable: true } } })).toBe("the root copy is not safe: /usr: its owner and mode could not be read");
    expect(await notReady({ meta: { [PROGRAM]: { noAcl: true } } })).toBe(`the root copy is not safe: ${PROGRAM}: its ACL could not be read`);
    expect(await notReady({ meta: { "/": { mode: "zz7" } } })).toContain("could not be read");
  });
  test("the version: older than the keg says the root step is due; unreadable, newer or an unreadable keg hold", async () => {
    expect(await notReady({ version: "1.78.0-tabc" })).toBe("root copy is on 1.78.0, the keg is on 1.80.2: the root step is due");
    expect(await notReady({ version: "1.99.0" })).toBe("the root copy runs 1.99.0, not the 1.80.2 in use");
    expect(await notReady({ version: null })).toBe("the root copy's version could not be read");
    expect(await notReady({ statusRc: 1 })).toBe("tailscale status exited 1, the root copy's version could not be read");
    expect(await rootCopyNotReady(host().env, RC, undefined)).toBe("the keg's version in use could not be read");
    // A keg that carries a revision (1.80.2_1) is ready when the daemon runs its release (OUP-701: the root step can do no more for it); an upgrade that changes only the revision is held.
    expect(await rootCopyNotReady(host().env, RC, "1.80.2_1")).toBe("");
    expect(await rootCopyNotReady(host().env, RC, "1.80.2", "1.80.2_1")).toBe("1.80.2 to 1.80.2_1 differs only by a revision (_N) of the same release, which the running daemon cannot show, so the root step could not be read: held until the next release");
    expect(await rootCopyNotReady(host().env, RC, "1.80.2", "1.81.0_1")).toBe("");
  });
  test("it only reads: stat, ls, launchctl print and tailscale status", async () => {
    const h = host();
    await rootCopyNotReady(h.env, RC, "1.80.2");
    expect(h.asked.every((l) => /^(\/usr\/bin\/stat |\/bin\/ls -lde |launchctl print |tailscale status --json)/.test(l))).toBe(true);
  });
});

describe("the report: a root copy is intended, never a stale pin", () => {
  const ask = (version: string | null, program = PROGRAM) => async (argv: string[]) => {
    const line = argv.join(" ");
    if (line === `launchctl print system/${LABEL}`) return { rc: 0, out: `\tstate = running\n\tprogram = ${program}\n` };
    if (line === "tailscale status --json") return { rc: 0, out: version === null ? "x" : JSON.stringify({ Version: version }) };
    return { rc: 1, out: "" };
  };
  const note = (version: string | null, keg: string | undefined, program?: string) =>
    pinnedDaemonNote({ ask: ask(version, program), exists: async () => false, home: "/home.test", uid: 501, tailscale: "tailscale" }, { brew: "brew", keg, rootCopy: RC });
  test("on the keg's version: intended; behind it: intended and the root step is due", async () => {
    expect(await note("1.80.2-tabc", "1.80.2")).toBe("root copy 1.80.2 (intended)");
    expect(await note("1.78.0-tabc", "1.80.2")).toBe("root copy 1.78.0 (intended), BEHIND the keg 1.80.2: root step due");
    // A stopped job whose nested block says running is not running (OUP-668). Fails on: pinned-daemon.ts testing the whole print.
    const nestedAsk = async (argv: string[]) => (argv.join(" ") === `launchctl print system/${LABEL}` ? { rc: 0, out: `system/${LABEL} = {\n\tstate = not running\n\tprogram = ${PROGRAM}\n\tendpoints = {\n\t\t"x" = {\n\t\t\tstate = running\n\t\t}\n\t}\n}\n` } : { rc: 1, out: "" });
    expect(await pinnedDaemonNote({ ask: nestedAsk, exists: async () => false, home: "/home.test", uid: 501, tailscale: "tailscale" }, { brew: "brew", keg: "1.80.2", rootCopy: RC })).toBe(`root copy job system/${LABEL} is not running from ${PROGRAM}`);
    expect(await note("1.80.2-tabc", "1.80.2_1")).toBe("root copy 1.80.2 (intended), keg revision _1 not compared");
  });
  test("never intended and never 'keg moved' when the job is not the copy, the version was not read or compared, or the daemon is newer than the keg", async () => {
    // Fails on: falling back to the pinned reading ("keg moved, daemon on pinned copy") or saying "(intended)" for any of these.
    const down = (extra: string) => pinnedDaemonNote({ ask: async (a: string[]) => (a.join(" ") === `launchctl print system/${LABEL}` ? { rc: 0, out: extra } : { rc: 1, out: "" }), exists: async () => false, home: "/home.test", uid: 501, tailscale: "tailscale" }, { brew: "brew", keg: "1.80.2", rootCopy: RC });
    expect(await note("1.80.2", "1.80.2", "/somewhere/else/tailscaled")).toBe(`root copy job system/${LABEL} is not running from ${PROGRAM}`);
    // A print that showed nothing, failed or timed out is "could not be read", not "not running" (OUP-727). Fails on: pinned-daemon.ts keeping one text for every print that is not a running job.
    expect(await down("")).toBe(`root copy job system/${LABEL} could not be read`);
    expect(await down(`\tpid = 90\n`)).toBe(`root copy job system/${LABEL} could not be read`);
    const failed = (rc: number) => pinnedDaemonNote({ ask: async (a: string[]) => (a.join(" ") === `launchctl print system/${LABEL}` ? { rc, out: "" } : { rc: 1, out: "" }), exists: async () => false, home: "/home.test", uid: 501, tailscale: "tailscale" }, { brew: "brew", keg: "1.80.2", rootCopy: RC });
    expect(await failed(124)).toBe(`root copy job system/${LABEL} could not be read`);
    expect(await failed(1)).toBe(`root copy job system/${LABEL} could not be read`);
    expect(await failed(113)).toBe(`root copy job system/${LABEL} is not running from ${PROGRAM}`);
    expect(await down(`\tstate = running\n\targuments = {\n\t\t${PROGRAM}\n\t}\n`)).toBe(`root copy job system/${LABEL} could not be read`);
    expect(await down(`\tstate = not running\n\tprogram = ${PROGRAM}\n`)).toBe(`root copy job system/${LABEL} is not running from ${PROGRAM}`);
    expect(await note(null, "1.80.2")).toBe("root copy (version not read), not compared with the keg");
    expect(await note("1.80.2", undefined)).toBe("root copy 1.80.2, keg version not read, not compared");
    expect(await note("1.80.2", "HEAD-abc")).toBe("root copy 1.80.2, keg version not read, not compared");
    expect(await note("1.99.0", "1.80.2")).toBe("root copy 1.99.0, NEWER than the keg 1.80.2");
  });
});

// The rule (OUP-701): a text names the root step as the thing to do ("has to run it", "restore") only when the reads support it. A read that failed says which read failed, that it is read again at
// the next run, and names no root action. Every cell goes through the real answer, the real note line and the real digest line.
describe("what a wait names, by what was read of the job and the daemon", () => {
  const MARK = { label: LABEL, program: PROGRAM, startedAt: "2026-12-22T04:00:00Z" };
  const V = { from: "1.78.0", to: "1.80.2", third: "1.79.0" };
  const jobAnswer = {
    running: { rc: 0, out: `\tstate = running\n\tprogram = ${PROGRAM}\n` },
    unread: { rc: 124, out: "" },
    "not-running": { rc: 113, out: "", err: "Could not find service" },
    other: { rc: 0, out: "\tstate = running\n\tprogram = /elsewhere/ts-copy\n" },
  } as const;
  const verAnswer = (v: "to" | "from" | "third" | "unread") => (v === "unread" ? { rc: 1, out: "" } : { rc: 0, out: JSON.stringify({ Version: `${V[v]}-tabc` }) });
  const envOf = (job: keyof typeof jobAnswer, v: "to" | "from" | "third" | "unread"): RootCopyEnv => ({
    ask: async (argv) => (argv[0] === "launchctl" ? jobAnswer[job] : verAnswer(v)),
    exists: async () => true,
    home: "/home.test",
    uid: 501,
    tailscale: "tailscale",
  });
  /** What the digest line asks of the operator. */
  type Asks = "ROOT STEP" | "RESTORE" | "CONDITIONAL" | "CHECK JOB" | "AGAIN" | "AGAIN JOB" | "AGAIN VERSION" | "-";
  const asks = (line: string, phase: "waiting" | "restored"): Asks => (/restore only if/.test(line) ? "CONDITIONAL" : /has to run it/.test(line) ? "ROOT STEP" : /has to restore the copy|root restore needed/.test(line) ? "RESTORE" : /check the job/.test(line) ? "CHECK JOB" : phase === "restored" ? (/read the job again/.test(line) ? "AGAIN JOB" : /read the daemon's version again/.test(line) ? "AGAIN VERSION" : "-") : /is read again at the next run/.test(line) ? "AGAIN" : "-");
  const digestLine = (summaryLine: string) => {
    const w = renderDigest({ host: "studio", date: "2026-11-03", log: `=== studio summary ===\n  brew: nothing to update; release check: ${summaryLine}\n` }).split("## Waiting on you")[1] ?? "";
    expect(w).toContain("tailscale");
    expect(w).not.toContain("unrecognized");
    // A line of its own (not the generic note), with a way out or the statement that nothing is restarted.
    expect(w).toMatch(/restarts nothing|asks again every run|the way out is in docs/);
    return w;
  };
  type Cell = [job: keyof typeof jobAnswer, version: "to" | "from" | "third" | "unread", kind: "ok" | "busy" | "failed", asks: Asks, request?: true];
  const WAITING: Cell[] = [
    ["running", "to", "ok", "-"], ["running", "from", "busy", "ROOT STEP", true], ["running", "third", "busy", "ROOT STEP"], ["running", "unread", "busy", "AGAIN"],
    ["unread", "to", "busy", "AGAIN"], ["unread", "from", "busy", "AGAIN"], ["unread", "third", "busy", "AGAIN"], ["unread", "unread", "busy", "AGAIN"],
    ["not-running", "to", "busy", "CHECK JOB"], ["not-running", "from", "busy", "CHECK JOB"], ["not-running", "third", "busy", "CHECK JOB"], ["not-running", "unread", "busy", "CHECK JOB"],
    ["other", "to", "busy", "CHECK JOB"], ["other", "from", "busy", "CHECK JOB"], ["other", "third", "busy", "CHECK JOB"], ["other", "unread", "busy", "CHECK JOB"],
  ];
  const RESTORED: Cell[] = [
    ["running", "to", "failed", "RESTORE"], ["running", "from", "ok", "-"], ["running", "third", "failed", "RESTORE"], ["running", "unread", "busy", "AGAIN VERSION"],
    ["unread", "to", "busy", "AGAIN JOB"], ["unread", "from", "busy", "AGAIN JOB"], ["unread", "third", "busy", "AGAIN JOB"], ["unread", "unread", "busy", "AGAIN JOB"],
    ["not-running", "to", "busy", "CONDITIONAL"], ["not-running", "from", "busy", "CONDITIONAL"], ["not-running", "third", "busy", "CONDITIONAL"], ["not-running", "unread", "busy", "CONDITIONAL"],
    ["other", "to", "failed", "RESTORE"], ["other", "from", "failed", "CHECK JOB"], ["other", "third", "failed", "RESTORE"], ["other", "unread", "busy", "CHECK JOB"],
  ];
  /** In every cell where a read failed, the line names that read: the job, the version, or both. */
  const namesFailedReads = (w: string, job: string, version: string) => {
    if (job === "unread") expect(w).toContain("job could not be read");
    if (version === "unread") expect(w).toContain("version could not be read");
  };
  test("the waiting phase: only a job running the copy with the daemon read on another version names the root step", async () => {
    // Fails on: any cell's answer or text (jobSuffix and noVersion in rootStepForNew, the wait pattern and its lines in digest.ts).
    for (const [job, version, kind, want, request] of WAITING) {
      const ans = await rootStepForNew(envOf(job, version), MARK, { from: V.from, to: V.to });
      expect([job, version, ans.kind]).toEqual([job, version, kind]);
      // The request column: the command that asks for the root step starts in exactly one cell: the job runs the copy and the daemon was read on the old version.
      expect([job, version, ans.askable === true]).toEqual([job, version, request === true]);
      if (ans.kind === "ok") continue;
      const w = digestLine(waitingLine("tailscale", ans.note));
      expect([job, version, asks(w, "waiting")]).toEqual([job, version, want]);
      namesFailedReads(w, job, version);
    }
  });
  /** A request env that starts nothing unless a test lets it: `started` counts the starts, `reads` the offer and busy reads. */
  const requestEnv = (o: { offer?: string | undefined; busy?: string; stopping?: () => boolean } = {}) => {
    const seen = { started: 0, offered: 0, busied: 0, saves: 0 };
    const env: RequestEnv = {
      argv: ["/x/request"],
      busy: ["/x/busy"],
      busyCheck: async () => (seen.busied++, o.busy ?? ""),
      run: async () => (seen.started++, { rc: 0, out: "", err: "" }),
      now: () => new Date("2026-12-22T10:05:00Z"),
      save: async () => (seen.saves++, true),
      stopping: o.stopping ?? (() => false),
      offer: async () => (seen.offered++, "offer" in o ? o.offer : V.to),
    };
    return { env, seen };
  };
  test("a kept request says 'run the root step by hand' in exactly the cells where the root step is the thing to do", async () => {
    // Fails on: the advice added for every wait (rootRequestStep: ans.askable), or left out of the askable one.
    for (const [job, version, kind, , request] of WAITING) {
      const ans = await rootStepForNew(envOf(job, version), MARK, { from: V.from, to: V.to });
      if (ans.kind !== "busy") continue;
      for (const kept of [{ at: "2026-12-22T10:05:00.000Z", done: { how: "exit" as const, rc: 1, line: "no ticket" } }, { at: "2026-12-22T10:05:00.000Z" }]) {
        const { env, seen } = requestEnv();
        const out = await rootRequestStep(env, { to: V.to, rootRequest: kept }, ans);
        expect([job, version, kept.done !== undefined, out.note.includes("run the root step by hand")]).toEqual([job, version, kept.done !== undefined, request === true]);
        // The fact is always said.
        expect(out.note).toMatch(kept.done ? /the request for the root step to 1\.80\.2 failed at 2026-12-22T10:05Z/ : /the request for the root step to 1\.80\.2 may not have gone out/);
        expect(seen.started).toBe(0);
      }
    }
  });
  describe("rootRequestStep decides in one place", () => {
    const askable: RootStepAnswer = { kind: "busy", note: "waiting for the root step to 1.80.2", askable: true };
    const p = () => ({ to: V.to } as { to: string; rootRequest?: { at: string; done?: unknown } });
    test("an offer that cannot be read, or another release, asks nothing; the one waited for asks once", async () => {
      // Fails on: the offer not read, an undefined offer taken for the release waited for, or a different one asked for.
      const unread = requestEnv({ offer: undefined });
      const a = await rootRequestStep(unread.env, p() as never, askable);
      expect(unread.seen.started).toBe(0);
      expect(a.note).toContain("not asked for the root step to 1.80.2 in this run: the release brew offers could not be read: the next run tries again");
      const other = requestEnv({ offer: "1.80.3" });
      const q = p();
      const b = await rootRequestStep(other.env, q as never, askable);
      expect([other.seen.started, q.rootRequest]).toEqual([0, undefined]);
      expect(b.note).toContain("not asked for the root step to 1.80.2: brew now offers 1.80.3");
      const ok = requestEnv();
      await rootRequestStep(ok.env, p() as never, askable);
      expect(ok.seen.started).toBe(1);
    });
    test("a save that fails or throws starts nothing and leaves no half-set state on the record", async () => {
      // Fails on: the command started after a failed save, or the state kept on the record (rootRequestStep).
      for (const save of [async () => false, async () => { throw new Error("disk full"); }]) {
        const { env, seen } = requestEnv();
        const q = p();
        const out = await rootRequestStep({ ...env, save }, q as never, askable);
        expect([seen.started, q.rootRequest]).toEqual([0, undefined]);
        expect(out.note).toContain("the record could not be saved first: the next run tries again");
      }
    });
    test("a stop asks nothing: before anything is read, and also when it comes during the offer or busy read", async () => {
      // Fails on: the first stopping() question (nothing is read for a stopping run), or the second, after the busy check (a stop between them started the command).
      const early = requestEnv({ stopping: () => true });
      await rootRequestStep(early.env, p() as never, askable);
      expect([early.seen.started, early.seen.offered, early.seen.busied, early.seen.saves]).toEqual([0, 0, 0, 0]);
      let n = 0;
      const late = requestEnv({ stopping: () => ++n > 1 });
      const q = p();
      const out = await rootRequestStep(late.env, q as never, askable);
      expect([late.seen.started, late.seen.saves, q.rootRequest]).toEqual([0, 0, undefined]);
      expect(out.note).toBe(askable.note);
    });
    test("a RESTORED or UNDONE result for this attempt says the root step was taken back and asks nothing", async () => {
      // Fails on: takenBack not read (rootRequestStep), or its words.
      for (const outcome of ["RESTORED", "UNDONE"] as const) {
        const { env, seen } = requestEnv();
        const out = await rootRequestStep(env, p() as never, { kind: "busy", note: askable.note, takenBack: outcome });
        expect(seen.started).toBe(0);
        expect(out.note).toContain(`not asked for the root step to 1.80.2: its ${outcome} result for this attempt says it was taken back on purpose`);
      }
    });
  });
  test("a program path with a comma or a bracket is one piece of its note", async () => {
    // Fails on: oneNote on the program paths (the digest splits a note at ", " and an unclosed bracket joins the next note to it).
    const env: RootCopyEnv = { ...envOf("running", "from"), ask: async (argv) => (argv[0] === "launchctl" ? { rc: 0, out: "\tstate = running\n\tprogram = /else,where/ts (copy\n" } : verAnswer("third")) };
    const n = await rootStepForNew(env, MARK, { from: V.from, to: V.to });
    expect(n.note).toContain("the root copy job runs /else / where/ts copy, not");
    const r = await rootStepForRestored(env, MARK, { from: V.from });
    expect(r.note).toContain("the root copy job runs /else / where/ts copy, not");
    // The digest line keeps the path whole too: one line, the path in it.
    expect(digestLine(waitingLine("tailscale", n.note))).toContain("the root copy job runs /else / where/ts copy, not");
    expect(digestLine(restoredLine("tailscale", { to: V.to, from: V.from }, r))).toContain("the root copy job runs /else / where/ts copy, not");
  });
  test("the restored phase: only a daemon read on the wrong version, or another program, names the restore; a failed read names none; not running names it only as the conditional sentence", async () => {
    // Fails on: any cell's answer or text (rootStepForRestored, restoredLine, the unread and rest lines in digest.ts).
    for (const [job, version, kind, want] of RESTORED) {
      const ans = await rootStepForRestored(envOf(job, version), MARK, { from: V.from });
      expect([job, version, ans.kind]).toEqual([job, version, kind]);
      // The request is for the waiting phase: no restored answer is askable.
      expect([job, version, ans.askable]).toEqual([job, version, undefined]);
      // The flags the failure notice reads: an unread launchctl sends none, and so does an unread version.
      expect([job, version, ans.jobUnread === true, ans.versionUnread === true, ans.otherJob === true]).toEqual([job, version, job === "unread", job === "running" && version === "unread", job === "other" && version === "unread"]);
      if (ans.kind === "ok") continue;
      // No ", and" after a program name or anywhere: the digest splits a note at ", ".
      expect([job, version, /, and /.test(ans.note)]).toEqual([job, version, false]);
      const w = digestLine(restoredLine("tailscale", { to: V.to, from: V.from }, ans));
      expect([job, version, asks(w, "restored")]).toEqual([job, version, want]);
      // A failed read says which read failed (a restore needed for a version that WAS read needs no such line).
      if (ans.kind === "busy") namesFailedReads(w, job, version);
    }
  });
});

describe("the request words fit the digest's cut (OUP-727)", () => {
  // Fails on: "with no end saved" (the wait of a request with no end that was taken back on purpose was 201 characters, one over the digest's cut of 200, which lost its last word).
  test("a request with no end, taken back on purpose, is at most 200 characters", () => {
    for (const taken of ["RESTORED", "UNDONE"] as const) {
      const w = requestWords({ at: "2026-12-22T22:50:00.000Z" }, "1.80.2", "none", taken);
      expect(w.text).toContain("may not have gone out: started at");
      expect(w.text).toContain("with no end: it is not repeated: its");
      expect(w.text.length).toBeLessThanOrEqual(200);
    }
  });
});
