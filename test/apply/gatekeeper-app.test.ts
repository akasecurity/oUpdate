// The app bundle's quarantine (apply.releaseAppQuarantine, gatekeeper.ts gkAppRelease): released after a cask upgrade only when every gate holds.
// No real app and no real quarantine: xattr, find, codesign and spctl are faked at the process edge; only the release log and the pin file are real files, in a temp folder.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseApplyConfig } from "../../src/apply/config.ts";
import { STOPPING_NOT_STARTED, isStopping, killLive, resetStopping, runStopTasks, type Exec } from "../../src/apply/exec.ts";
import { appEnv, appNotChecked, appReleaseOf, appSnapshotOf, appWaitingOf, caskApps, gkAppRelease, gkAppSnapshot, gkRevert, realGates, type AppPrior, type GkEnv, type GkOptions } from "../../src/apply/gatekeeper.ts";
import { gatekeeperAction } from "../../src/apply/run.ts";
import type { GkOps } from "../../src/apply/run-ctx.ts";
import { renderDigest } from "../../src/host/digest.ts";
import { scripted } from "./helpers.ts";
import { applyHost, fakeHost, fakeTypeB, testConfig, type HostScript } from "./host-fixture.ts";

const root = mkdtempSync(join(tmpdir(), "oup731-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const Q = "com.apple.quarantine";
const FLAG = "0181;6abd1b71;Homebrew Cask;A17BEE11-8508-47AD-AC7D-37C383401AA3";
const APP = "/Applications/Example.app";
const T = "TEAMAAAAAA";

interface Bundle {
  exists: boolean;
  /** The quarantine value on the bundle itself (undefined: none). */
  flag?: string;
  /** A flag only on an inner file (the bundle itself has none). */
  inner?: boolean;
  team: string;
  /** codesign --strict says "Finder information" until the attribute is taken off. */
  finder?: boolean;
  /** codesign --strict fails with this message whatever is done. */
  strictFail?: string;
  /** spctl says accepted as notarized (default true). */
  spctl?: boolean;
  /** The bundle path is itself a symbolic link. */
  link?: boolean;
  /** xattr -d -r leaves the flag on. */
  stuck?: boolean;
  /** the removal itself fails. */
  removeRc?: number;
}
let n = 0;
/** A scripted Mac: the bundles, the commands seen in order, and the state files in a real temp folder. */
function mac(bundles: Record<string, Bundle>, o: { noStateDir?: boolean; unreadableFlag?: string; /** Command lines (prefixes) that time out. */ timeout?: string[]; /** Command lines (prefixes) that throw. */ throwOn?: string[] } = {}) {
  const dir = join(root, `case-${++n}`);
  mkdirSync(dir, { recursive: true });
  const stateDir = o.noStateDir ? join(dir, "missing", "state") : dir;
  const calls: string[] = [];
  const logAtRemoval: string[] = [];
  const notices: string[] = [];
  const exec: Exec = async (argv) => {
    const line = argv.join(" ");
    calls.push(line);
    const [cmd, ...a] = argv;
    if (o.throwOn?.some((p) => line.startsWith(p))) throw new Error(`${line} exploded\nsecond line`);
    if (o.timeout?.some((p) => line.startsWith(p))) return { rc: 124, out: "", err: "", timedOut: true };
    if (cmd === "xattr" && a[0] === "-s") a.shift(); // the form of every recursive call: a link inside a bundle is marked itself
    const ok = (out = "", err = "") => ({ rc: 0, out, err });
    const b = (p: string) => bundles[p];
    if (cmd === "xattr" && a[0] === "-p" && a[1] === Q) {
      // An inner file of a bundle that has a flag only inside.
      if (a[2]!.endsWith("/Contents/inner")) return b(a[2]!.slice(0, -"/Contents/inner".length))?.inner ? ok(`${FLAG}\n`) : { rc: 1, out: "", err: `No such xattr: ${Q}` };
      const x = b(a[2]!);
      if (o.unreadableFlag === a[2]) return { rc: 2, out: "", err: "xattr: Permission denied" };
      return x?.flag ? ok(`${x.flag}\n`) : { rc: 1, out: "", err: `xattr: ${a[2]}: No such xattr: ${Q}` };
    }
    if (cmd === "find" && a.includes("-xattrname")) {
      const x = b(a[0]!);
      return x?.flag ? ok(`${a[0]}\n`) : x?.inner ? ok(`${a[0]}/Contents/inner\n`) : ok("");
    }
    if (cmd === "codesign" && a[0] === "-dv") return ok("", `Identifier=ex\nTeamIdentifier=${b(a[1]!)?.team ?? "not set"}\n`);
    if (cmd === "codesign" && a[0] === "--verify") {
      const x = b(a.at(-1)!)!;
      // The Finder text first, until the attribute is taken off; the other failure after it (or alone).
      if (x.finder) return { rc: 1, out: "", err: `${a.at(-1)}: resource fork, Finder information, or similar detritus not allowed` };
      return x.strictFail ? { rc: 1, out: "", err: `${a.at(-1)}: ${x.strictFail}` } : ok();
    }
    if (cmd === "xattr" && a[0] === "-d" && a[2] === "com.apple.FinderInfo") {
      b(a[3]!)!.finder = false;
      return ok();
    }
    if (cmd === "xattr" && a[0] === "-d" && a[2] === Q) {
      const x = b(a[3]!)!;
      logAtRemoval.push(existsSync(join(stateDir, "gatekeeper-release.tsv")) ? readFileSync(join(stateDir, "gatekeeper-release.tsv"), "utf8") : "");
      if (x.removeRc) return { rc: x.removeRc, out: "", err: "xattr: failed" };
      if (!x.stuck) {
        x.flag = undefined;
        x.inner = false;
      }
      return ok();
    }
    if (cmd === "xattr" && a[0] === "-w" && a[1] === "-r" && a[2] === Q) {
      b(a[4]!)!.flag = a[3];
      return ok();
    }
    if (cmd === "/usr/sbin/spctl") {
      const p = a.at(-1)!;
      const x = b(p);
      return x?.spctl === false ? { rc: 3, out: "", err: `${p}: rejected\nsource=Unnotarized Developer ID\n` } : ok(`${p}: accepted\nsource=Notarized Developer ID\norigin=Developer ID Application: Example Co (${x?.team ?? ""})\n`);
    }
    return { rc: 99, out: "", err: `unexpected ${line}` };
  };
  const env: GkEnv = { exec, caskroom: join(dir, "Caskroom"), prefix: join(dir, "prefix"), stateDir, brew: "brew", isDir: (p) => !!bundles[p]?.exists, isLink: (p) => !!bundles[p]?.link, ...realGates(exec) };
  const opts: GkOptions = { dryRun: false, host: "hosta", logFile: "/log.test", notify: (t) => void notices.push(t) };
  return { env, opts, calls, notices, logAtRemoval, stateDir, bundles, revlog: () => (existsSync(join(stateDir, "gatekeeper-release.tsv")) ? readFileSync(join(stateDir, "gatekeeper-release.tsv"), "utf8") : ""), pins: () => (existsSync(join(stateDir, "gatekeeper-teams.tsv")) ? readFileSync(join(stateDir, "gatekeeper-teams.tsv"), "utf8") : "") };
}
const fresh = (over: Partial<Bundle> = {}): Bundle => ({ exists: true, flag: FLAG, team: T, ...over });
const before = (path = APP, team = T, state: AppPrior["state"] = "ok"): AppPrior[] => [{ path, state, team }];
const removals = (calls: string[]) => calls.filter((c) => c.startsWith(`xattr -s -d -r ${Q}`));

describe("every gate holds: the flag goes, the removal is logged first, and the pin is made", () => {
  test("released: whole bundle, one log line, the row written before the removal, the pin written, the flag checked gone", async () => {
    // Fails on: gkAppRelease's order (the log row after the removal, no pin, or no check that the flag is gone) and its removal of the whole bundle (-r).
    const m = mac({ [APP]: fresh() });
    const r = await gkAppRelease(m.env, "example", [APP], m.opts, { prior: before() });
    expect(r.released).toBe(1);
    expect(r.kept).toEqual([]);
    expect(r.log).toEqual([`  example: Gatekeeper — released the app bundle ${APP}, notarized ${T}`]);
    expect(m.calls).toContain(`xattr -s -d -r ${Q} ${APP}`);
    expect(m.bundles[APP]!.flag).toBeUndefined();
    expect(m.logAtRemoval).toHaveLength(1);
    expect(m.logAtRemoval[0]).toMatch(new RegExp(`\\texample\\t${FLAG.replace(/[;]/g, "\\;")}\\t${APP.replace(/\./g, "\\.")}\\n$`));
    expect(m.pins()).toBe(`example\t${T}\n`);
    expect(m.notices).toEqual([]);
    // After the strict check and the assessment, in that order, and the assessment is the one for an app that is executed.
    const at = (s: string) => m.calls.findIndex((c) => c.startsWith(s));
    expect(at("codesign --verify --deep --strict")).toBeLessThan(at("/usr/sbin/spctl -a -vv -t exec"));
    expect(at("/usr/sbin/spctl")).toBeLessThan(at(`xattr -s -d -r ${Q}`));
  });
  test("an existing pin that equals the team is kept as it is", async () => {
    // Fails on: the `!pin` guard of the pin write (a second row for the same pin).
    const m = mac({ [APP]: fresh() });
    writeFileSync(join(m.stateDir, "gatekeeper-teams.tsv"), `example\t${T}\n`);
    const r = await gkAppRelease(m.env, "example", [APP], m.opts, { prior: before() });
    expect(r.released).toBe(1);
    expect(m.pins()).toBe(`example\t${T}\n`);
  });
  test("a new bundle that is not quarantined, or already approved, is left alone and nothing is said", async () => {
    // Fails on: the flag check before the gates (a bundle with nothing waiting was run through the gates and logged).
    for (const flag of [undefined, "01c1;6abd1b71;Homebrew Cask;X"]) {
      const m = mac({ [APP]: fresh({ flag }) });
      const r = await gkAppRelease(m.env, "example", [APP], m.opts, { prior: before() });
      expect(r).toEqual({ log: [], released: 0, kept: [] });
      expect(m.calls.some((c) => c.startsWith("codesign") || c.includes("spctl") || c.startsWith("xattr -s -d"))).toBe(false);
    }
  });
});

describe("each failed gate keeps the flag, names the gate, says the app will wait for a click, and sends the notice", () => {
  const keptFor = async (b: Bundle, prior: AppPrior[] | "approve", o: Parameters<typeof mac>[1] = {}, setup?: (dir: string) => void) => {
    const m = mac({ [APP]: b }, o);
    setup?.(m.stateDir);
    const r = await gkAppRelease(m.env, "example", [APP], m.opts, prior === "approve" ? "approve" : { prior });
    return { m, r };
  };
  const expectKept = (m: ReturnType<typeof mac>, r: Awaited<ReturnType<typeof gkAppRelease>>, gate: RegExp) => {
    expect(removals(m.calls)).toEqual([]);
    expect(m.bundles[APP]!.flag).toBe(FLAG);
    expect(r.released).toBe(0);
    expect(r.kept).toHaveLength(1);
    expect(r.kept[0]).toMatch(gate);
    expect(r.log.join("\n")).toMatch(gate);
    expect(r.log.join("\n")).toContain("the app will wait for a click at its first start");
    expect(m.notices).toHaveLength(1);
    expect(m.notices[0]).toContain("will wait for a click at its first start");
    expect(m.revlog()).toBe("");
  };
  test("the installed bundle was waiting for approval before the upgrade", async () => {
    // Fails on: the `prior.state === "pending"` gate of gkAppRelease.
    const { m, r } = await keptFor(fresh(), before(APP, T, "pending"));
    expectKept(m, r, /was waiting for approval before the upgrade/);
  });
  test("the installed bundle's flags or Team ID could not be read, or there was no installed bundle before", async () => {
    // Fails on: the `unknown` and missing-prior gates of gkAppRelease.
    for (const [prior, gate] of [[before(APP, "", "unknown"), /could not be read before the upgrade/], [[], /no installed bundle was there before/], [before(APP, "", "missing"), /no installed bundle was there before/]] as const) {
      const { m, r } = await keptFor(fresh(), prior as AppPrior[]);
      expectKept(m, r, gate);
    }
  });
  test("another Team ID than the installed bundle's", async () => {
    // Fails on: the team comparison against the snapshot (a bundle signed by another team was released).
    const { m, r } = await keptFor(fresh({ team: "TEAMBBBBBB" }), before());
    expectKept(m, r, /Team ID TEAMBBBBBB is not the installed bundle's TEAMAAAAAA/);
  });
  test("another team than the pinned one", async () => {
    // Fails on: the pin comparison (a release of a team that is not the pinned one).
    const { m, r } = await keptFor(fresh(), before(), {}, (d) => writeFileSync(join(d, "gatekeeper-teams.tsv"), "example\tTEAMCCCCCC\n"));
    expectKept(m, r, /Team ID TEAMAAAAAA is not the pinned TEAMCCCCCC/);
  });
  test("an unreadable pin file is not read as no pin", async () => {
    // Fails on: the `pinRows === undefined` check (a pin file that cannot be read let a release through).
    const { m, r } = await keptFor(fresh(), before(), {}, (d) => mkdirSync(join(d, "gatekeeper-teams.tsv")));
    expectKept(m, r, /cannot read/);
  });
  test("codesign --strict fails for a reason other than Finder information: the attribute is not touched", async () => {
    // Fails on: the Finder-information test in gkAppRelease (any strict failure had the attribute taken off) and the strict gate itself.
    const { m, r } = await keptFor(fresh({ strictFail: "a sealed resource is missing or invalid" }), before());
    expectKept(m, r, /codesign --verify --deep --strict failed: .*a sealed resource is missing or invalid/);
    expect(m.calls.some((c) => c.includes("FinderInfo"))).toBe(false);
  });
  test("spctl does not accept it as notarized Developer ID of the team", async () => {
    // Fails on: the notarizedApp gate (a rejected app was released).
    const { m, r } = await keptFor(fresh({ spctl: false }), before());
    expectKept(m, r, /does not accept it as a notarized Developer ID app of team TEAMAAAAAA/);
  });
  test("a release log that cannot be written: the removal is not made", async () => {
    // Fails on: the try around the release-log append (a removal that could not be reverted was made).
    const { m, r } = await keptFor(fresh(), before(), { noStateDir: true });
    expectKept(m, r, /the release log .* is not writable/);
  });
  test("a flag that is still on after the removal, or a removal that fails, is kept and said", async () => {
    // Fails on: the check after the removal (a flag that stayed was reported as released).
    for (const b of [fresh({ stuck: true }), fresh({ removeRc: 1 })]) {
      const m = mac({ [APP]: b });
      const r = await gkAppRelease(m.env, "example", [APP], m.opts, { prior: before() });
      expect(r.released).toBe(0);
      expect(r.kept[0]).toContain("still on after the removal");
      expect(r.kept[0]).toContain("the flag may be off in part, and --gatekeeper-revert puts it back");
      expect(r.log.join("\n")).toContain("will wait for a click");
      expect(m.pins()).toBe(""); // not pinned: nothing was released
    }
  });
  test("an unreadable quarantine flag keeps it", async () => {
    // Fails on: the `unreadable` branch of the new bundle's flag check (an unreadable flag was taken for none).
    const { m, r } = await keptFor(fresh(), before(), { unreadableFlag: APP });
    expectKept(m, r, /quarantine flags could not be read/);
  });
});

describe("Finder information", () => {
  test("strict fails only for it: that one attribute is taken off, the strict check runs again, and the bundle is released", async () => {
    // Fails on: the Finder-information repair in gkAppRelease (a bundle a vendor's disk image ships with the attribute was kept quarantined).
    const m = mac({ [APP]: fresh({ finder: true }) });
    const r = await gkAppRelease(m.env, "example", [APP], m.opts, { prior: before() });
    expect(r.released).toBe(1);
    expect(m.calls.filter((c) => c.startsWith("codesign --verify"))).toHaveLength(2);
    expect(m.calls).toContain(`xattr -s -d -r com.apple.FinderInfo ${APP}`);
    // Nothing but that attribute: no `xattr -c`, no other name, no non-recursive form; the quarantine removal comes after.
    const xs = m.calls.filter((c) => c.startsWith("xattr -s -d") || c.startsWith("xattr -c"));
    expect(xs).toEqual([`xattr -s -d -r com.apple.FinderInfo ${APP}`, `xattr -s -d -r ${Q} ${APP}`]);
    expect(r.log.join("\n")).toContain("took com.apple.FinderInfo off");
  });
  test("strict still fails after it: the second check is reached, and its failure is the gate; no quarantine removal", async () => {
    // Fails on: the result of the second strict check in gkAppRelease (`v = await strict()`: a result ignored there let a bundle that still failed be released).
    const m = mac({ [APP]: fresh({ finder: true, strictFail: "a sealed resource is missing or invalid" }) });
    const r = await gkAppRelease(m.env, "example", [APP], m.opts, { prior: before() });
    expect(m.calls.filter((c) => c.startsWith("codesign --verify"))).toHaveLength(2);
    expect(m.calls).toContain(`xattr -s -d -r com.apple.FinderInfo ${APP}`);
    expect(removals(m.calls)).toEqual([]);
    expect(r.released).toBe(0);
    expect(r.kept[0]).toContain("a sealed resource is missing or invalid");
    expect(m.bundles[APP]!.flag).toBe(FLAG);
  });
  test("the Finder words in the middle of a line, or a path, are not codesign's sentence: nothing is taken off", async () => {
    // Fails on: FINDER_SENTENCE in gkAppRelease (two words anywhere in the output had the attribute taken off).
    for (const strictFail of ["a sealed resource is missing; Finder information not allowed here", "resource fork, Finder information, or similar detritus not allowed, and more after it"]) {
      const m = mac({ [APP]: fresh({ strictFail }) });
      const r = await gkAppRelease(m.env, "example", [APP], m.opts, { prior: before() });
      expect(r.released).toBe(0);
      expect(m.calls.some((c) => c.includes("FinderInfo"))).toBe(false);
    }
  });
});

describe("a bundle that is not there", () => {
  test("missing after the upgrade: one line, no throw, no gate run", async () => {
    // Fails on: the isDir check (a missing bundle threw or was run through the gates).
    const m = mac({ [APP]: { exists: false, team: "" } });
    const r = await gkAppRelease(m.env, "example", [APP], m.opts, { prior: before() });
    expect(r.log).toEqual([`  example: no app bundle at ${APP}; nothing to release`]);
    expect(m.calls).toEqual([]);
  });
  test("a failed brew command: a missing bundle is said; a bundle waiting for a click is kept with that gate and a notice, nothing removed; one with nothing waiting is left alone", async () => {
    // Fails on: the `!upgraded` branch of gkAppRelease (a silent bundle, a release after a failed command, or no word that the bundle is gone).
    const gone = mac({ [APP]: { exists: false, team: "" } });
    expect((await gkAppRelease(gone.env, "example", [APP], gone.opts, { prior: before() }, false)).log).toEqual([`  example: no app bundle at ${APP} (the brew command failed); nothing to release`]);
    for (const over of [{}, { unreadable: true }]) {
      const there = mac({ [APP]: fresh() }, over.unreadable ? { unreadableFlag: APP } : {});
      const r = await gkAppRelease(there.env, "example", [APP], there.opts, { prior: before() }, false);
      expect(r.kept).toEqual(["example: app bundle kept quarantined (the brew command failed)"]);
      expect(r.log.join("\n")).toContain("the app will wait for a click at its first start");
      expect(there.notices).toHaveLength(1);
      expect(there.calls.some((c) => c.startsWith("xattr -s -d") || c.startsWith("xattr -s -w") || c.startsWith("codesign --verify") || c.includes("spctl"))).toBe(false);
      expect(there.bundles[APP]!.flag).toBe(FLAG);
    }
    for (const flag of [undefined, "01c1;x;y;z"]) {
      const calm = mac({ [APP]: fresh({ flag }) });
      expect(await gkAppRelease(calm.env, "example", [APP], calm.opts, { prior: before() }, false)).toEqual({ log: [], released: 0, kept: [] });
    }
  });
  test("a cask with no app in brew's artifact list says so", async () => {
    // Fails on: the empty-list line (a cask with no app was silent).
    const m = mac({});
    expect((await gkAppRelease(m.env, "example", [], m.opts, { prior: [] })).log).toEqual(["  example: no app bundle is listed for this cask; nothing to release"]);
  });
});

describe("revert", () => {
  test("puts the value back on the whole bundle", async () => {
    // Fails on: gkRevert's bundle row (it checked a file, found a folder and skipped it, or put the value back on the top entry only).
    const m = mac({ [APP]: fresh() });
    await gkAppRelease(m.env, "example", [APP], m.opts, { prior: before() });
    expect(m.bundles[APP]!.flag).toBeUndefined();
    const lines = await gkRevert(m.env, "example");
    expect(lines).toEqual(["  example: restored quarantine on 1 file(s)"]);
    expect(m.calls.at(-1)).toBe(`xattr -s -w -r ${Q} ${FLAG} ${APP}`);
    expect(m.bundles[APP]!.flag).toBe(FLAG);
  });
});

describe("the operator's approve", () => {
  test("releases the bundle with no earlier version to compare with, still under the pin and the other gates", async () => {
    // Fails on: gkAppRelease's approve branch (it demanded a snapshot, or took no team from the bundle).
    const m = mac({ [APP]: fresh() });
    const r = await gkAppRelease(m.env, "example", [APP], m.opts, "approve");
    expect(r.released).toBe(1);
    expect(m.pins()).toBe(`example\t${T}\n`);
    const pinned = mac({ [APP]: fresh() });
    writeFileSync(join(pinned.stateDir, "gatekeeper-teams.tsv"), "example\tTEAMCCCCCC\n");
    const k = await gkAppRelease(pinned.env, "example", [APP], pinned.opts, "approve");
    expect(k.released).toBe(0);
    expect(k.kept[0]).toContain("is not the pinned TEAMCCCCCC");
    const unsigned = mac({ [APP]: fresh({ team: "" }) });
    expect((await gkAppRelease(unsigned.env, "example", [APP], unsigned.opts, "approve")).kept[0]).toContain("no single Team ID");
  });
});

describe("Finder information: the removal is a gate too", () => {
  for (const [name, fault] of [["exits non-zero", { rc: 1, out: "", err: "xattr: failed" }], ["times out", { rc: 124, out: "", err: "", timedOut: true }]] as const) {
    test(`the removal of the Finder information ${name}: the bundle is kept and strict is not run again`, async () => {
      // Fails on: the `d.rc !== 0 || d.timedOut` check after the Finder-information removal in gkAppRelease (a failed removal went on to the second strict check).
      const m = mac({ [APP]: fresh({ finder: true }) });
      const inner = m.env.exec;
      const exec: Exec = async (argv, o) => (argv.join(" ") === `xattr -s -d -r com.apple.FinderInfo ${APP}` ? fault : inner(argv, o));
      const r = await gkAppRelease({ ...m.env, exec }, "example", [APP], m.opts, { prior: before() });
      expect(r.released).toBe(0);
      expect(r.kept[0]).toContain(name === "times out" ? "taking the Finder information off timed out" : "taking the Finder information off failed (rc 1)");
      expect(m.calls.filter((c) => c.startsWith("codesign --verify"))).toHaveLength(1);
      expect(removals(m.calls)).toEqual([]);
    });
  }
  test("the quarantine value read with a non-zero rc is no value: the bundle is kept", async () => {
    // Fails on: the rc check of the value read in gkAppRelease (the text of a failed xattr -p was taken as the value).
    const m = mac({ [APP]: fresh() });
    const inner = m.env.exec;
    let reads = 0;
    const exec: Exec = async (argv, o) => (argv[0] === "xattr" && argv[1] === "-p" && ++reads === 4 ? { rc: 1, out: FLAG, err: "boom" } : inner(argv, o));
    const r = await gkAppRelease({ ...m.env, exec }, "example", [APP], m.opts, { prior: before() });
    expect(r.released).toBe(0);
    expect(r.kept[0]).toContain("quarantine value could not be read");
    expect(removals(m.calls)).toEqual([]);
  });
});

describe("a real link, no seam", () => {
  test("a bundle path that is a symbolic link on disk is kept by the real lstat check", async () => {
    // Fails on: lstatSync in isLink (gatekeeper.ts): statSync follows the link and releases it.
    const dir = join(root, `reallink-${++n}`);
    mkdirSync(join(dir, "Real.app"), { recursive: true });
    const link = join(dir, "Link.app");
    symlinkSync(join(dir, "Real.app"), link);
    const m = mac({ [link]: fresh() });
    const { isDir: _d, isLink: _l, ...env } = m.env;
    const r = await gkAppRelease(env, "example", [link], m.opts, { prior: before(link) });
    expect(r.released).toBe(0);
    expect(r.kept[0]).toContain("symbolic link");
    expect(removals(m.calls)).toEqual([]);
  });
});

describe("--gatekeeper-approve CASK reaches the bundle", () => {
  test("brew info unreadable: the bundle was not looked at, and the line does not say nothing was quarantined", async () => {
    // Fails on: the `apps !== undefined` condition of the last line in gatekeeperAction (run.ts: "nothing quarantined to approve" right after "not looked at").
    const dir = join(root, `approve-${++n}`);
    mkdirSync(join(dir, "Caskroom", "example", "1.0"), { recursive: true });
    const exec: Exec = async (argv) => {
      const line = argv.join(" ");
      if (line === "brew --caskroom") return { rc: 0, out: `${dir}/Caskroom\n`, err: "" };
      if (line === "brew --prefix") return { rc: 0, out: `${dir}/prefix\n`, err: "" };
      if (line === "brew info --json=v2 --cask example") return { rc: 1, out: "", err: "boom" };
      if (argv[0]?.endsWith("find")) return { rc: 0, out: "", err: "" }; // no quarantined file outside the bundle: nothing else is said
      return { rc: 1, out: "", err: "" };
    };
    const r = await gatekeeperAction(testConfig({ stateDir: join(dir, "state") }), exec, "approve", "example");
    expect(r.lines.join("\n")).toContain("brew info could not be read; the app bundle was not looked at");
    expect(r.lines.join("\n")).not.toContain("nothing quarantined to approve");
    expect(r.rc).toBe(1);
  });
  test("a cask brew has not installed (no version folder): its bundle is left alone, with a line", async () => {
    // Fails on: the verDir check in gatekeeperAction (run.ts): approve changed a bundle brew did not install.
    const dir = join(root, `approve-${++n}`);
    const app = join(dir, "Apps", "Example.app");
    mkdirSync(app, { recursive: true });
    const m = mac({ [app]: fresh() });
    const exec: Exec = async (argv) => {
      const line = argv.join(" ");
      if (line === "brew --caskroom") return { rc: 0, out: `${dir}/Caskroom\n`, err: "" };
      if (line === "brew --prefix") return { rc: 0, out: `${dir}/prefix\n`, err: "" };
      if (line === "brew info --json=v2 --cask example") return { rc: 0, out: JSON.stringify({ casks: [{ artifacts: [{ app: ["Example.app"], target: app }] }] }), err: "" };
      return m.env.exec(argv);
    };
    const r = await gatekeeperAction(testConfig({ stateDir: m.stateDir }), exec, "approve", "example");
    expect(r.lines.join("\n")).toContain("example: not installed by brew (no version folder); its app bundle is left alone");
    expect(r.lines.join("\n")).not.toContain("nothing quarantined to approve"); // it was not looked at
    expect(removals(m.calls)).toEqual([]);
    expect(m.bundles[app]!.flag).toBe(FLAG);
    expect(r.rc).toBe(1);
  });
  test("the bundle brew names is released under the gates, rc 0; a gate that fails keeps it and the rc is 1", async () => {
    // Fails on: gatekeeperAction (run.ts) not looking at the app bundles (the approve released files only and said "nothing quarantined to approve").
    for (const spctl of [true, false]) {
      const dir = join(root, `approve-${++n}`);
      const app = join(dir, "Apps", "Example.app");
      mkdirSync(app, { recursive: true });
      mkdirSync(join(dir, "Caskroom", "example", "1.0"), { recursive: true });
      const m = mac({ [app]: fresh({ spctl }) });
      const exec: Exec = async (argv) => {
        const line = argv.join(" ");
        if (line === "brew --caskroom") return { rc: 0, out: `${dir}/Caskroom\n`, err: "" };
        if (line === "brew --prefix") return { rc: 0, out: `${dir}/prefix\n`, err: "" };
        if (line === "brew info --json=v2 --cask example") return { rc: 0, out: JSON.stringify({ casks: [{ artifacts: [{ app: ["Example.app"], target: app }] }] }), err: "" };
        return m.env.exec(argv);
      };
      const cfg = testConfig({ stateDir: m.stateDir });
      const r = await gatekeeperAction(cfg, exec, "approve", "example");
      expect(r.rc).toBe(spctl ? 0 : 1);
      expect(r.lines.join("\n")).toContain(spctl ? `released the app bundle ${app}` : "does not accept it as a notarized Developer ID app");
      expect(r.lines.join("\n")).not.toContain("nothing quarantined to approve");
      expect(m.bundles[app]!.flag).toBe(spctl ? undefined : FLAG);
    }
  });
});

describe("the snapshot", () => {
  test("ok with the team for no flag or an approved one; pending for a waiting one; unknown when unreadable or unsigned; missing when absent", async () => {
    // Fails on: gkAppSnapshot's states (a waiting bundle read as ok, or an unsigned one given a team).
    const bundles: Record<string, Bundle> = {
      "/a/None.app": fresh({ flag: undefined }),
      "/a/Approved.app": fresh({ flag: "01c1;x;y;z" }),
      "/a/Pending.app": fresh(),
      "/a/Inner.app": fresh({ flag: undefined, inner: true }),
      "/a/Unsigned.app": fresh({ flag: undefined, team: "" }),
      "/a/Gone.app": { exists: false, team: "" },
    };
    const m = mac(bundles, { unreadableFlag: "/a/Unread.app" });
    m.bundles["/a/Unread.app"] = fresh();
    const out = await gkAppSnapshot(m.env, Object.keys(m.bundles));
    const by = Object.fromEntries(out.map((p) => [p.path.split("/").pop(), `${p.state}:${p.team}`]));
    expect(by).toEqual({
      "None.app": `ok:${T}`,
      "Approved.app": `ok:${T}`,
      "Pending.app": `pending:${T}`,
      "Inner.app": "pending:" + T,
      "Unsigned.app": "unknown:",
      "Gone.app": "missing:",
      "Unread.app": "unknown:",
    });
  });
});

describe("brew's artifact list and the assessment", () => {
  test("caskApps reads the bundle paths from brew info, a rename and the configured appdir included", async () => {
    // Fails on: caskApps (the paths came from the cask name, or a failed brew info gave an empty list).
    const arts = [{ app: ["Example.app"], target: "/Apps/Example.app" }, { app: ["Old.app", { target: "New.app" }] }, { uninstall: [] }];
    const calls: string[] = [];
    const exec: Exec = async (argv) => (calls.push(argv.join(" ")), { rc: 0, out: JSON.stringify({ casks: [{ artifacts: arts }] }), err: "" });
    const env = { exec, brew: "brew" } as unknown as GkEnv;
    expect(await caskApps(env, "example")).toEqual(["/Apps/Example.app", "/Applications/New.app"]);
    expect(calls).toEqual(["brew info --json=v2 --cask example"]);
    expect(await caskApps({ ...env, exec: async () => ({ rc: 1, out: "", err: "" }) }, "example")).toBeUndefined();
    expect(await caskApps({ ...env, exec: async () => ({ rc: 0, out: "not json", err: "" }) }, "example")).toBeUndefined();
  });
  test("notarizedApp asks `spctl -t exec` and reads whole lines: source, and the origin's team", async () => {
    // Fails on: realGates.notarizedApp (the assessment type, the source line, or the team in the origin line).
    const asked: string[] = [];
    const answer = (out: string, rc = 0): Exec => async (argv) => (asked.push(argv.join(" ")), { rc, out, err: "" });
    const good = `${APP}: accepted\nsource=Notarized Developer ID\norigin=Developer ID Application: Example Co (${T})\n`;
    expect(await realGates(answer(good)).notarizedApp(APP, T)).toBe(true);
    expect(asked).toEqual([`/usr/sbin/spctl -a -vv -t exec ${APP}`]);
    expect(await realGates(answer(good)).notarizedApp(APP, "TEAMBBBBBB")).toBe(false);
    expect(await realGates(answer(good.replace("Notarized Developer ID", "Developer ID"))).notarizedApp(APP, T)).toBe(false);
    expect(await realGates(answer(good, 3)).notarizedApp(APP, T)).toBe(false);
    expect(await realGates(answer(good)).notarizedApp("/A/b\n.app", T)).toBe(false);
  });
});

describe("the setting", () => {
  const cfg = (extra: object) => JSON.stringify({ apply: { stateDir: "/state.test", ...extra } });
  test("empty by default; names are kept; a wildcard, a bad name, a non-list or a repeat is a config error", () => {
    // Fails on: releaseAppQuarantine in parseApplyConfig (a wildcard or a repeated cask was accepted).
    expect(parseApplyConfig(cfg({}), "hosta").releaseAppQuarantine).toEqual([]);
    expect(parseApplyConfig(cfg({ releaseAppQuarantine: ["example", "owner/tap/other-app"] }), "hosta").releaseAppQuarantine).toEqual(["example", "owner/tap/other-app"]);
    expect(() => parseApplyConfig(cfg({ releaseAppQuarantine: ["*"] }), "hosta")).toThrow("is not a cask name");
    expect(() => parseApplyConfig(cfg({ releaseAppQuarantine: ["Bad Name"] }), "hosta")).toThrow("is not a cask name");
    expect(() => parseApplyConfig(cfg({ releaseAppQuarantine: "example" }), "hosta")).toThrow("releaseAppQuarantine");
    expect(() => parseApplyConfig(cfg({ releaseAppQuarantine: ["example", "owner/tap/example"] }), "hosta")).toThrow('names "example" twice');
  });
});

describe("in the run: after brew returns and before any next step", () => {
  const CASK: HostScript = { lsof: ["COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nlaunchd 1 root txt REG 1,4 1 2 /sbin/launchd\n"], casks: "app other", caskTaps: { app: "homebrew/cask", other: "homebrew/cask" }, verbose: "app (1.0) != 1.1\nother (2) != 3" };
  async function go(script: HostScript, cfg: Parameters<typeof testConfig>[0], o: { ok?: boolean; kept?: string[]; released?: number } = {}) {
    const h = fakeHost(script);
    const gk: GkOps = {
      snapshot: async (c) => (h.calls.push(`gk snapshot ${c}`), { prior: "ok", team: T }),
      release: async (c) => (h.calls.push(`gk release ${c}`), []),
      check: async (c) => (h.calls.push(`gk check ${c}`), { note: "", log: [] }),
      appSnapshot: async (c) => (h.calls.push(`gk appSnapshot ${c}`), before()),
      appRelease: async (c, p, up) => (h.calls.push(`gk appRelease ${c} ${up}`), { log: [`  ${c}: Gatekeeper — released the app bundle ${APP}, notarized ${T}`], released: o.released ?? 1, kept: o.kept ?? [] }),
    };
    const res = await applyHost(testConfig(cfg), h.exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB, gk, localHost: "hosta" });
    return { ...res, ...h };
  }
  const brewLine = (s: string[]) => s.find((l) => l.startsWith("  brew: ")) ?? "";
  test("not listed: no snapshot, no release, the summary and the log as before", async () => {
    // Fails on: the `named(cfg.releaseAppQuarantine, cask)` guard in casksSection (an unlisted cask was released).
    const r = await go(CASK, {});
    expect(r.calls.filter((c) => c.startsWith("gk app"))).toEqual([]);
    expect(brewLine(r.summary)).not.toContain("app bundles released");
  });
  test("listed: the snapshot comes before brew, the release is the very next step after it, and no other cask comes between", async () => {
    // Fails on: the place of the release in casksSection (after the version read, the check or the next cask).
    const r = await go(CASK, { releaseAppQuarantine: ["app"] });
    const seq = r.calls.filter((c) => c.startsWith("gk ") || c.startsWith("brew upgrade --cask") || c.startsWith("brew info"));
    const up = r.calls.indexOf("brew upgrade --cask --greedy app");
    expect(r.calls.slice(up - 1, up + 2)).toEqual(["gk appSnapshot app", "brew upgrade --cask --greedy app", "gk appRelease app true"]);
    expect(seq.indexOf("gk snapshot app")).toBeLessThan(seq.indexOf("gk appSnapshot app"));
    expect(r.calls.indexOf("gk appRelease app true")).toBeLessThan(r.calls.indexOf("gk check app"));
    expect(r.calls.some((c) => c.startsWith("gk appSnapshot other") || c.startsWith("gk appRelease other"))).toBe(false);
    expect(brewLine(r.summary)).toContain("app bundles released: app");
  });
  test("a kept bundle is a GATEKEEPER pending part, not a failure", async () => {
    // Fails on: the kept notes reaching b.gkNotes (a kept bundle was silent in the summary) or failing the run.
    const r = await go(CASK, { releaseAppQuarantine: ["app"] }, { released: 0, kept: ["app: app bundle kept quarantined (the installed bundle was waiting for approval before the upgrade)"] });
    expect(brewLine(r.summary)).toContain("GATEKEEPER pending: app: app bundle kept quarantined (the installed bundle was waiting for approval before the upgrade)");
    expect(brewLine(r.summary)).not.toContain("app bundles released");
    expect(r.rc).toBe(0);
  });
  test("a version-prefixed cask is reinstalled, and the release follows that reinstall; a failed reinstall asks for the bundle with `upgraded` false", async () => {
    // Fails on: the release covering only `brew upgrade --cask` (the reinstall path left the new app quarantined) and on the failed-command flag.
    const INFO = "brew info --installed --cask --json=v2";
    const info = { rc: 0, out: JSON.stringify({ formulae: [], casks: [{ token: "browser-x", version: "1.101.63.0,201.63", installed: "1.100.62.0,200.62", bundle_short_version: "158.1.100.62", auto_updates: true, outdated: false }] }), err: "" };
    const base: HostScript = { casks: "", caskTaps: { "browser-x": "homebrew/cask" }, answers: { [INFO]: info }, lsof: CASK.lsof, installedVersion: { "browser-x": "1.101.63.0,201.63" }, bundleAfter: { "browser-x": "158.1.101.63" } };
    const ok = await go(base, { releaseAppQuarantine: ["browser-x"] });
    const at = ok.calls.indexOf("brew reinstall --cask browser-x");
    expect(at).toBeGreaterThan(-1);
    expect(ok.calls.slice(at - 1, at + 2)).toEqual(["gk appSnapshot browser-x", "brew reinstall --cask browser-x", "gk appRelease browser-x true"]);
    const bad = await go({ ...base, upgradeRc: { "reinstall --cask browser-x": 1 } }, { releaseAppQuarantine: ["browser-x"] });
    expect(bad.calls.filter((c) => c.startsWith("gk appRelease"))).toEqual(["gk appRelease browser-x false"]);
  });
});


describe("a command that times out is a failed gate, never a throw", () => {
  // Fails on: each gate's reading of a timed-out command as a failure in gkAppRelease and gkAppSnapshot (a timeout was read as an answer, or threw).
  for (const cmd of ["xattr -p", "codesign -dv", "codesign --verify", "/usr/sbin/spctl", "xattr -s -d -r com.apple.quarantine"]) {
    test(`${cmd}`, async () => {
      const m = mac({ [APP]: fresh() }, { timeout: [cmd] });
      const r = await gkAppRelease(m.env, "example", [APP], m.opts, { prior: before() });
      expect(r.released).toBe(0);
      expect(r.kept).toHaveLength(1);
      expect(m.notices).toHaveLength(1);
      expect(m.bundles[APP]!.flag).toBe(FLAG);
      if (cmd.startsWith("xattr -s -d")) {
        // The row was written before the removal, so a part-way removal can be put back, and the line says so.
        expect(r.kept[0]).toContain("the removal timed out");
        expect(r.kept[0]).toContain("--gatekeeper-revert puts it back");
        expect(m.revlog()).toContain(`\texample\t${FLAG}\t${APP}\n`);
      }
    });
  }
  test("a command that throws is that bundle's kept line, and the next bundle is still looked at", async () => {
    // Fails on: the per-bundle try/catch of gkAppRelease (a throw left the loop: no kept line, the next bundle never looked at).
    const OTHER = "/Applications/Other.app";
    const m = mac({ [APP]: fresh(), [OTHER]: fresh() }, { throwOn: [`codesign -dv ${APP}`] });
    const r = await gkAppRelease(m.env, "example", [APP, OTHER], m.opts, { prior: [...before(), ...before(OTHER)] });
    expect(r.kept).toHaveLength(1);
    expect(r.kept[0]).toContain("its steps failed: codesign -dv");
    expect(r.kept[0]).not.toContain("second line");
    expect(r.released).toBe(1);
    expect(m.notices).toHaveLength(1);
  });
  test("find (a bundle with a flag only inside)", async () => {
    // Fails on: the `find` failure branch of flaggedIn (a timed-out find read as no flag inside: the bundle was released).
    const m = mac({ [APP]: fresh({ flag: undefined, inner: true }) }, { timeout: ["find"] });
    const r = await gkAppRelease(m.env, "example", [APP], m.opts, { prior: before() });
    expect(r.released).toBe(0);
    expect(r.kept[0]).toContain("quarantine flags could not be read");
  });
  test("the snapshot: a timeout of the flag read or the Team ID read is unknown, and the brew info of caskApps is undefined", async () => {
    // Fails on: gkAppSnapshot's unknown state for a timed-out read, and caskApps's undefined for a timed-out brew info.
    for (const cmd of ["xattr -p", "codesign -dv"]) {
      const m = mac({ [APP]: fresh({ flag: undefined }) }, { timeout: [cmd] });
      expect((await gkAppSnapshot(m.env, [APP]))[0]!.state).toBe("unknown");
    }
    const env = { exec: async () => ({ rc: 124, out: "", err: "", timedOut: true }), brew: "brew" } as unknown as GkEnv;
    expect(await caskApps(env, "example")).toBeUndefined();
  });
  test("appEnv: every command it runs, the Team ID and assessment readers included, is soft and bounded", async () => {
    // Fails on: appEnv (a command of the app-bundle steps ran with the default, hard time limit: a timeout threw out of the cask phase).
    const seen: { line: string; opts: unknown }[] = [];
    const base: GkEnv = { exec: async (argv, opts) => (seen.push({ line: argv.join(" "), opts }), { rc: 0, out: "", err: "" }), caskroom: "/c", prefix: "/p", stateDir: "/s", team: async () => "", notarized: async () => false };
    const e = appEnv(base);
    await e.exec(["xattr", "-p", Q, APP]);
    await e.team(APP);
    await e.notarizedApp!(APP, T);
    expect(seen.length).toBeGreaterThanOrEqual(3);
    for (const s of seen) expect(s.opts).toMatchObject({ soft: true, timeoutMs: 120_000 });
  });
});

describe("a bundle path that is a link", () => {
  test("is kept with a line and nothing is read inside it or changed; the snapshot calls it unknown; revert skips it", async () => {
    // Fails on: the lstat check (isLink) in gkAppRelease, gkAppSnapshot and gkRevert (a linked bundle was released, or put back through the link).
    const m = mac({ [APP]: fresh({ link: true }) });
    const r = await gkAppRelease(m.env, "example", [APP], m.opts, { prior: before() });
    expect(r.released).toBe(0);
    expect(r.kept[0]).toContain("symbolic link");
    expect(m.calls.some((c) => c.startsWith("xattr") || c.startsWith("codesign") || c.includes("spctl") || c.startsWith("find"))).toBe(false);
    expect((await gkAppSnapshot(m.env, [APP]))[0]!.state).toBe("unknown");
    writeFileSync(join(m.stateDir, "gatekeeper-release.tsv"), `2026-01-01 00:00:00\texample\t${FLAG}\t${APP}\n`);
    await gkRevert(m.env, "example");
    expect(m.calls.some((c) => c.startsWith("xattr -s -w"))).toBe(false);
  });
});

describe("revert takes the last row of a bundle", () => {
  test("two releases of one bundle put back one value, once", async () => {
    // Fails on: gkRevert's lastOfBundle (every old row of the bundle was replayed: "restored on 2 file(s)" for one bundle, the older value last).
    const m = mac({ [APP]: fresh({ flag: undefined }) });
    const NEW = "0181;7ccc;Homebrew Cask;NEWID";
    writeFileSync(join(m.stateDir, "gatekeeper-release.tsv"), `2026-01-01 00:00:00\texample\t${FLAG}\t${APP}\n2026-02-01 00:00:00\texample\t${NEW}\t${APP}\n`);
    const lines = await gkRevert(m.env, "example");
    expect(lines).toEqual(["  example: restored quarantine on 1 file(s)"]);
    expect(m.calls.filter((c) => c.startsWith("xattr -s -w"))).toEqual([`xattr -s -w -r ${Q} ${NEW} ${APP}`]);
  });
});

describe("a step that could not check the bundles", () => {
  test("appNotChecked: the reason, the notice detail, and \"will wait\" only when a bundle is there", () => {
    // Fails on: appNotChecked (no notice text, or a "will wait for a click" claim when there is no bundle).
    const there = appNotChecked("example", "brew info could not be read after the upgrade");
    expect(there.kept).toEqual(["example: app bundle not checked (brew info could not be read after the upgrade)"]);
    expect(there.log[0]).toContain("the app will wait for a click at its first start");
    expect(there.notice).toContain("will wait for a click");
    const none = appNotChecked("example", "brew info could not be read after the upgrade (the brew command failed)", false);
    expect(none.log[0]).not.toContain("will wait");
    expect(none.notice).not.toContain("will wait");
  });
});

describe("the real ops: appSnapshotOf and appReleaseOf", () => {
  const infoRc = (rc: number, body: unknown = { casks: [{ artifacts: [{ app: ["Example.app"], target: APP }] }] }): Exec => async (argv) => ({ rc, out: JSON.stringify(body), err: "", ...(argv[0] === "brew" ? {} : {}) });
  const envWith = (m: ReturnType<typeof mac>, info: Exec): GkEnv => ({ ...m.env, exec: async (argv, opts) => (argv[0] === "brew" ? info(argv, opts) : m.env.exec(argv, opts)) });
  test("brew info unreadable before the upgrade: no snapshot, and the release gives that reason, with a notice detail; after it, its own reason; a failed brew says no wait", async () => {
    // Fails on: appSnapshotOf and appReleaseOf (the reason said "no installed bundle was there before" for a brew info that failed, or claimed a wait when there is no bundle).
    const m = mac({ [APP]: fresh() });
    const bad = envWith(m, infoRc(1));
    expect(await appSnapshotOf(bad, "example")).toBeUndefined();
    const good = envWith(m, infoRc(0));
    expect((await appSnapshotOf(good, "example"))![0]).toMatchObject({ path: APP, state: "pending" });
    const before1 = await appReleaseOf(good, m.opts, "example", undefined, true);
    expect(before1.kept[0]).toContain("brew info could not be read before the upgrade");
    expect(before1.notice).toContain("will wait for a click");
    const after = await appReleaseOf(bad, m.opts, "example", before(), true);
    expect(after.kept[0]).toContain("brew info could not be read after the upgrade");
    const failedBrew = await appReleaseOf(bad, m.opts, "example", before(), false);
    expect(failedBrew.log[0]).toContain("(the brew command failed)");
    expect(failedBrew.log[0]).not.toContain("will wait");
    expect(failedBrew.notice).not.toContain("will wait");
    expect(m.calls.some((c) => c.startsWith("xattr -s -d"))).toBe(false);
  });
  test("with a readable list it is gkAppRelease: released under the gates", async () => {
    // Fails on: appReleaseOf handing the list to gkAppRelease (a readable list was reported as not checked).
    const m = mac({ [APP]: fresh() });
    const r = await appReleaseOf(envWith(m, infoRc(0)), m.opts, "example", before(), true);
    expect(r.released).toBe(1);
  });
});

describe("the run: fixes", () => {
  const BREW = { casks: "app other", caskTaps: { app: "homebrew/cask", other: "homebrew/cask" }, verbose: "app (1.0) != 1.1\nother (2) != 3" };
  const NONE = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nlaunchd 1 root txt REG 1,4 1 2 /sbin/launchd\n";
  const brewLine = (s: string[]) => s.find((l) => l.startsWith("  brew: ")) ?? "";
  interface Seam { throwSnap?: boolean; throwRel?: boolean; kept?: string[]; released?: number; notice?: string; /** The answer of the start-time read: true, false, or the bundle paths that wait. */ waiting?: boolean | string[]; wrap?: (e: Exec) => Exec; /** Runs inside the start-time read, before it answers. */ onWaiting?: () => Promise<void> }
  async function go(script: HostScript, cfg: Parameters<typeof testConfig>[0], s: Seam = {}, dryRun = false) {
    const h = fakeHost({ lsof: [NONE], ...BREW, ...script });
    const gk: GkOps = {
      snapshot: async () => ({ prior: "ok", team: T }),
      release: async () => [],
      check: async () => ({ note: "", log: [] }),
      appSnapshot: async (c) => {
        h.calls.push(`gk appSnapshot ${c}`);
        if (s.throwSnap) throw new Error("snapshot broke");
        return before();
      },
      appRelease: async (c, p, up) => {
        h.calls.push(`gk appRelease ${c} ${up} ${p === undefined ? "noprior" : "prior"}`);
        if (s.throwRel) throw new Error("release broke\nsecond line");
        if (p === undefined) return appNotChecked(c, "the installed bundles are unknown", up); // as the real ops do
        return { log: [`  ${c}: seam`], released: s.released ?? 0, kept: s.kept ?? [], ...(s.notice ? { notice: s.notice } : {}) };
      },
      appWaiting: async (apps) => {
        h.calls.push(`gk appWaiting ${apps.join(",")}`);
        await s.onWaiting?.();
        const w = s.waiting;
        return Array.isArray(w) ? apps.some((a) => w.includes(a)) : (w ?? false);
      },
    };
    const res = await applyHost(testConfig({ notify: ["send-notice"], ...cfg }), s.wrap ? s.wrap(h.exec) : h.exec, h.fs, { dryRun, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB, gk, localHost: "hosta" });
    return { ...res, ...h, text: res.log.join("\n") };
  }
  test("a dry run says, for each listed cask it would upgrade, that its bundle would be released if the gates hold; it runs nothing of the app steps", async () => {
    // Fails on: the dry-run cask loop in brewSection (a dry run said nothing of the app bundle: the live branch's casksSection is never reached in a dry run).
    const r = await go({}, { releaseAppQuarantine: ["app"] }, {}, true);
    expect(r.text).toContain("dry-run: app: its app bundle's quarantine would be released after the upgrade if the gates hold");
    expect(r.text).not.toContain("dry-run: other: its app bundle");
    expect(r.calls.filter((c) => c.startsWith("gk app") || c.startsWith("xattr") || c.startsWith("codesign"))).toEqual([]);
    const off = await go({}, {}, {}, true);
    expect(off.text).not.toContain("its app bundle's quarantine would be released");
  });
  test("a throw in the snapshot or in the release is a kept line: the upgrade is recorded, the next cask still runs, and the notice goes out", async () => {
    // Fails on: the try/catch around appSnapshot and appRelease in casksSection (a throw aborted the cask phase: the cask was not recorded, the next one not tried).
    for (const seam of [{ throwSnap: true }, { throwRel: true }]) {
      const r = await go({}, { releaseAppQuarantine: ["app"] }, seam);
      expect(brewLine(r.summary)).toContain("casks upgraded: app other");
      expect(brewLine(r.summary)).toContain("GATEKEEPER pending: app: app bundle not checked");
      expect(r.calls.filter((c) => c.startsWith("send-notice") && c.includes("will wait for a click at its first start."))).toHaveLength(1);
      expect(r.rc).toBe(0);
      expect(r.text).not.toContain("aborted");
    }
    const snap = await go({}, { releaseAppQuarantine: ["app"] }, { throwSnap: true });
    expect(snap.calls).toContain("gk appRelease app true noprior");
  });
  test("a step that could not check sends its notice", async () => {
    // Fails on: the `ar.notice` send in casksSection (the two "not checked" exits were silent).
    const r = await go({}, { releaseAppQuarantine: ["app"] }, { notice: "brew info could not be read after the upgrade; the app will wait for a click at its first start.", kept: ["app: app bundle not checked (brew info could not be read after the upgrade)"] });
    expect(r.calls.filter((c) => c.startsWith("send-notice") && c.includes("will wait for a click at its first start."))).toHaveLength(1);
  });
  test("the real steps: every app-bundle command is soft and bounded, and a timed-out one keeps the bundle without an abort", async () => {
    // Fails on: appEnv in the real ops of casksSection (a timeout of an app-bundle command threw PhaseTimeout: the cask was not recorded and the next one not tried).
    const dir = mkdtempSync(join(tmpdir(), "oup731-run-"));
    const app = join(dir, "Example.app");
    mkdirSync(app);
    try {
      const info = JSON.stringify({ casks: [{ token: "app", installed: "1.1", artifacts: [{ app: ["Example.app"], target: app }] }] });
      const h = fakeHost({ lsof: [NONE], ...BREW, answers: { "brew info --json=v2 --cask app": { rc: 0, out: info } }, timeout: ["xattr -p"] });
      const res = await applyHost(testConfig({ releaseAppQuarantine: ["app"] }), h.exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB, localHost: "hosta" });
      expect(brewLine(res.summary)).toContain("casks upgraded: app other");
      expect(brewLine(res.summary)).toContain("GATEKEEPER pending: app: app bundle kept quarantined");
      const appCalls = h.callOpts.filter((c) => /^(xattr|find|codesign|\/usr\/sbin\/spctl) /.test(c.line));
      expect(appCalls.length).toBeGreaterThan(0);
      for (const c of appCalls) expect(c.opts).toMatchObject({ soft: true, timeoutMs: 120_000 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  describe("a restart rule and a bundle waiting for approval", () => {
    const RUN = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\ngcloud 55 u txt REG 1,4 1 2 /brew/Caskroom/app/1.0/bin/gcloud\napp 56 u txt REG 1,4 1 2 /Applications/Example.app/Contents/MacOS/app\n";
    const E = { cask: "app", policy: "restart" as const, probe: ["/opt/x/idle"], stop: ["/opt/x/quit"], start: ["/opt/x/start"], health: ["/opt/x/up"], timeoutSec: 2 };
    const arts = (apps: string[]) => ({ app: apps.map((p) => ({ app: [p.split("/").pop()], target: p })) });
    const one = { casks: "app", caskTaps: { app: "homebrew/cask" }, verbose: "app (1.0) != 1.1", lsof: [RUN, NONE, NONE], caskArtifacts: arts([APP]) };
    const NOTCHECKED = ["app: app bundle not checked (brew info could not be read after the upgrade (the brew command failed))"];
    const starts = (calls: string[]) => calls.filter((c) => c === "/opt/x/start");
    const cfgOn = { releaseAppQuarantine: ["app"], runningApps: [E] };
    test("pending after a good upgrade: not started, one line, cask-start is the failed token, rc 1", async () => {
      // Fails on: the HELD branch of startNow in casksSection (a bundle waiting for approval was started: the start nobody answers, which then holds every later one).
      const r = await go(one, cfgOn, { waiting: true });
      expect(starts(r.calls)).toEqual([]);
      expect(r.calls).not.toContain("/opt/x/up");
      expect(r.calls).toContain(`gk appWaiting ${APP}`);
      expect(r.text.match(/app: not started — its app bundle is waiting for approval/g)).toHaveLength(1);
      expect(r.text).toContain("--gatekeeper-approve app, or open it once at the screen, then start it");
      expect(brewLine(r.summary)).toContain("cask-start:app");
      expect(brewLine(r.summary)).toContain("casks upgraded: app");
      expect(r.rc).toBe(1);
    });
    test("pending after a failed upgrade: not started either, and the failed upgrade is still reported", async () => {
      // Fails on: the same branch for a failed brew command (the bundle that a failed brew left was started).
      const r = await go({ ...one, upgradeRc: { "--cask --greedy app": 1 } }, cfgOn, { waiting: true });
      expect(starts(r.calls)).toEqual([]);
      expect(r.text.match(/app: not started — its app bundle is waiting/g)).toHaveLength(1);
      expect(brewLine(r.summary)).toContain("cask-start:app");
      expect(brewLine(r.summary)).toContain("casks FAILED: app");
    });
    test("a failed brew, brew info unreadable, a calm bundle: the app is started once, as before", async () => {
      // Fails on: the hold taken from the release's kept list instead of the flag read at the start (an app that was never flagged was left down, "still quarantined").
      const r = await go({ ...one, upgradeRc: { "--cask --greedy app": 1 } }, cfgOn, { kept: NOTCHECKED, waiting: false });
      expect(starts(r.calls)).toHaveLength(1);
      expect(r.text).toContain("app: update failed, restarted");
      expect(r.text).not.toContain("not started");
      expect(brewLine(r.summary)).not.toContain("cask-start");
    });
    test("a good upgrade, 'not checked', a calm bundle: started once", async () => {
      // Fails on: the same (a "not checked" answer held the start).
      const r = await go(one, cfgOn, { kept: ["app: app bundle not checked (brew info could not be read before the upgrade)"], waiting: false });
      expect(starts(r.calls)).toHaveLength(1);
      expect(r.text).toContain("app: updated and restarted");
      expect(r.rc).toBe(0);
    });
    test("released: started once, nothing failed", async () => {
      // Fails on: the HELD branch of startNow reading a released bundle as waiting (the answer false was ignored).
      const r = await go(one, cfgOn, { released: 1, waiting: false });
      expect(starts(r.calls)).toHaveLength(1);
      expect(brewLine(r.summary)).not.toContain("cask-start");
    });
    test("a cask of two apps counts only the one that ran: the other waiting does not hold the start; the one that ran waiting does", async () => {
      // Fails on: the filter by the apps that ran in casksSection (ranApps: the app that was never quit held the start, or the one that ran was not read).
      const OTHER = "/Applications/Other.app";
      const two = { ...one, caskArtifacts: arts([APP, OTHER]) };
      const calm = await go(two, cfgOn, { waiting: [OTHER] });
      expect(calm.calls).toContain(`gk appWaiting ${APP}`);
      expect(starts(calm.calls)).toHaveLength(1);
      const held = await go(two, cfgOn, { waiting: [APP] });
      expect(starts(held.calls)).toEqual([]);
      expect(held.rc).toBe(1);
    });
    test("not listed: no read at all, started once", async () => {
      // Fails on: the listed-cask condition of ranApps (an unlisted cask was read, or held).
      const r = await go(one, { runningApps: [E] }, { waiting: true });
      expect(starts(r.calls)).toHaveLength(1);
      expect(r.calls.filter((c) => c.startsWith("gk appWaiting"))).toEqual([]);
      expect(r.rc).toBe(0);
    });
    test("a read that throws is not a hold: started as before", async () => {
      // Fails on: the try/catch around appWaiting in startNow (a throwing read left the app down and the loop aborted).
      const h = fakeHost({ ...one });
      const gk: GkOps = { snapshot: async () => ({ prior: "ok", team: T }), release: async () => [], check: async () => ({ note: "", log: [] }), appWaiting: async () => { throw new Error("read broke"); } };
      const res = await applyHost(testConfig({ ...cfgOn }), h.exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB, gk, localHost: "hosta" });
      expect(starts(h.calls)).toHaveLength(1);
      expect(res.rc).toBe(0);
    });
    describe("a signal while brew runs", () => {
      const UPCMD = "brew upgrade --cask --greedy app";
      async function signalled(waiting: boolean) {
        const stopLines: string[] = [];
        // killLive sets the stopping state; from then on the exec refuses every command that is not forced (143, not started), as the real one does.
        const wrap = (e: Exec): Exec => async (argv, o) => {
          const line = argv.join(" ");
          if (isStopping() && !o?.force) return { rc: 143, out: "", err: STOPPING_NOT_STARTED };
          if (line === UPCMD) {
            await killLive(0);
            await runStopTasks((l) => stopLines.push(l));
          }
          return e(argv, o);
        };
        try {
          const r = await go(one, cfgOn, { waiting, wrap });
          return { ...r, stopLines };
        } finally {
          resetStopping();
        }
      }
      test("a signal inside the upgrade, the stop tasks run at once: a calm bundle is started once, by the stop task", async () => {
        // Fails on: the stop task's start (onStop in casksSection: no start after a signal that came between the stop and the start).
        const r = await signalled(false);
        expect(starts(r.calls)).toHaveLength(1);
        expect(r.stopLines.join("\n")).toContain("app: oupdate was stopped after the quit was issued; start issued");
      });
      // The usual order for a signal during brew: brew ends within the grace, the finally runs first, and the stop tasks run after the run.
      async function lateSignal(waiting: boolean) {
        const stopLines: string[] = [];
        const wrap = (e: Exec): Exec => async (argv, o) => {
          if (isStopping() && !o?.force) return { rc: 143, out: "", err: STOPPING_NOT_STARTED };
          if (argv.join(" ") === UPCMD) await killLive(0);
          return e(argv, o);
        };
        try {
          const r = await go(one, cfgOn, { waiting, wrap });
          await runStopTasks((l) => stopLines.push(l));
          return { ...r, stopLines };
        } finally {
          resetStopping();
        }
      }
      test("the usual order, a pending bundle: the finally starts nothing and leaves the stop task, which says the line once after the run", async () => {
        // Fails on: `leaveTask` in the finally of casksSection (the task was removed: the line was dropped).
        const r = await lateSignal(true);
        expect(starts(r.calls)).toEqual([]);
        expect(r.text).not.toContain("its app bundle is waiting for approval");
        expect(r.stopLines.filter((l) => l.includes("oupdate was stopped; not started — its app bundle is waiting for approval"))).toHaveLength(1);
      });
      test("the usual order, a calm bundle: started once by the finally, and the stop task has nothing left to say", async () => {
        // Fails on: `offStop()` after the start in the finally (the stop task ran the start's line again).
        const r = await lateSignal(false);
        expect(starts(r.calls)).toHaveLength(1);
        expect(r.stopLines).toEqual([]);
      });
      test("the usual order, the signal ends the start command itself: the stop task is left and says start failed, once, with no second start", async () => {
        // Fails on: `if (back !== undefined && ranApps.length && isStopping()) leaveTask = true` in the finally of casksSection (the task was removed after the failed start: the app was down with no line after ABORTED).
        const stopLines: string[] = [];
        const wrap = (e: Exec): Exec => async (argv, o) => {
          const line = argv.join(" ");
          if (isStopping() && !o?.force) return { rc: 143, out: "", err: STOPPING_NOT_STARTED };
          if (line === UPCMD) await killLive(0);
          // The kill pass ends the start command that is running: it answers as a killed command does.
          const res = await e(argv, o);
          return line === "/opt/x/start" ? { rc: 137, out: "", err: "" } : res;
        };
        try {
          const r = await go(one, cfgOn, { waiting: false, wrap });
          expect(starts(r.calls)).toHaveLength(1);
          await runStopTasks((l) => stopLines.push(l));
          expect(starts(r.calls)).toHaveLength(1);
          expect(stopLines.filter((l) => l.includes("oupdate was stopped after the quit was issued; start failed (exited 137)"))).toHaveLength(1);
          expect(brewLine(r.summary)).toContain("cask-start:app");
        } finally {
          resetStopping();
        }
      });
      test("the stop failed because the signal cut the wait for the app to go, and the start is ended by the kill pass: the stop task is left and says start failed, once, with no second start", async () => {
        // Fails on: `if (back !== undefined && ranApps.length && isStopping()) leaveTask = true` in the stop-failed path of casksSection (the task was removed in the finally: the app was down with no line).
        const stopLines: string[] = [];
        const wrap = (e: Exec): Exec => async (argv, o) => {
          const line = argv.join(" ");
          if (isStopping() && !o?.force) return { rc: 143, out: "", err: STOPPING_NOT_STARTED };
          const res = await e(argv, o);
          // The quit exits 0; the signal comes in the wait for the app to go (every read after it is refused), so the app counts as still running.
          if (line === "/opt/x/quit") await killLive(0);
          return line === "/opt/x/start" ? { rc: 137, out: "", err: "" } : res;
        };
        try {
          const r = await go({ ...one, lsof: [RUN, RUN, RUN, RUN, RUN] }, cfgOn, { waiting: false, wrap });
          expect(starts(r.calls)).toHaveLength(1);
          await runStopTasks((l) => stopLines.push(l));
          expect(starts(r.calls)).toHaveLength(1);
          expect(stopLines.filter((l) => l.includes("oupdate was stopped after the quit was issued; start failed (exited 137)"))).toHaveLength(1);
        } finally {
          resetStopping();
        }
      });
      test("an unlisted cask, a signal during the health check: the stop task is already gone, as on the base", async () => {
        // Fails on: `if (!ranApps.length) offStop()` at the top of the finally (the stop task said a second, late start line).
        const stopLines: string[] = [];
        const wrap = (e: Exec): Exec => async (argv, o) => {
          if (argv.join(" ") === "/opt/x/up") {
            await killLive(0);
            await runStopTasks((l) => stopLines.push(l));
          }
          return e(argv, o);
        };
        try {
          const r = await go(one, { runningApps: [E] }, { wrap });
          expect(starts(r.calls)).toHaveLength(1);
          expect(stopLines).toEqual([]);
        } finally {
          resetStopping();
        }
      });
      test("the stop failed: a pending bundle is not started by that path either, one line, the stop failure still reported", async () => {
        // Fails on: the stop-failed path starting with bring() instead of startNow (the bundle was started and the stop task contradicted it).
        const r = await go({ ...one, lsof: [RUN, RUN, RUN, RUN, RUN] }, cfgOn, { waiting: true });
        expect(starts(r.calls)).toEqual([]);
        expect(r.text).toContain("app: stop failed (the app is still running after stop); not updated, not started (said below)");
        expect(r.text.match(/app: not started — its app bundle is waiting for approval/g)).toHaveLength(1);
        expect(brewLine(r.summary)).toContain("cask-stop:app");
        expect(brewLine(r.summary)).toContain("cask-start:app");
      });
      test("a signal that falls inside the read of the flag at the start: the stop task is still there and says the line, once", async () => {
        // Fails on: `leaveTask` in the finally of casksSection (the stop task was removed before it could say the held start: the narrow window of the signal during the read).
        const stopLines: string[] = [];
        try {
          const r = await go(one, cfgOn, { waiting: true, onWaiting: () => killLive(0) });
          expect(isStopping()).toBe(true);
          expect(starts(r.calls)).toEqual([]);
          expect(r.text).not.toContain("its app bundle is waiting for approval");
          await runStopTasks((l) => stopLines.push(l));
          expect(stopLines.filter((l) => l.includes("not started — its app bundle is waiting for approval"))).toHaveLength(1);
          expect(brewLine(r.summary)).toContain("cask-start:app");
        } finally {
          resetStopping();
        }
      });
      test("a signal inside the upgrade, the stop tasks run at once: a pending bundle is not started, and the line is said once", async () => {
        // Fails on: the HELD branch of the stop task (nothing said there: the app was left down without a line).
        const r = await signalled(true);
        expect(starts(r.calls)).toEqual([]);
        expect(r.stopLines.filter((l) => l.includes("not started — its app bundle is waiting for approval"))).toHaveLength(1);
        expect(r.stopLines.join("\n")).toContain("oupdate was stopped; not started");
        expect(r.text).not.toContain("its app bundle is waiting for approval");
        expect(brewLine(r.summary)).toContain("cask-start:app");
      });
    });
    describe("the real read", () => {
      const dir = mkdtempSync(join(tmpdir(), "oup731-start-"));
      const app = join(dir, "Example.app");
      mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
      const RUNAT = `COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\napp 56 u txt REG 1,4 1 2 ${app}/Contents/MacOS/app\n`;
      const real = (flag: string) => ({ casks: "app", caskTaps: { app: "homebrew/cask" }, verbose: "app (1.0) != 1.1", lsof: [RUNAT, NONE, NONE], caskArtifacts: arts([app]), answers: { [`xattr -p ${Q} ${app}`]: flag ? { rc: 0, out: flag } : { rc: 1, out: "", err: `No such xattr: ${Q}` } } });
      async function runReal(flag: string) {
        const h = fakeHost(real(flag));
        const res = await applyHost(testConfig({ ...cfgOn }), h.exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB, localHost: "hosta" });
        return { ...res, ...h, text: res.log.join("\n") };
      }
      afterAll(() => rmSync(dir, { recursive: true, force: true }));
      test("a flag read as pending after the upgrade holds the start, and the read is forced and bounded", async () => {
        // Fails on: the real appWaiting of casksSection (force missing: a read while oupdate is stopping was refused; or the read never made).
        const r = await runReal(FLAG);
        expect(starts(r.calls)).toEqual([]);
        const reads = r.callOpts.filter((c) => c.line === `xattr -p ${Q} ${app}`);
        expect(reads.length).toBeGreaterThan(1);
        expect(reads.at(-1)!.opts).toMatchObject({ force: true, soft: true, timeoutMs: 120_000 });
        expect(r.text).toContain("app: not started — its app bundle is waiting for approval");
      });
      // A signal inside the flag read at the start kills that command (143); the next forced read, made by the stop task after the kill pass, answers.
      async function runSignalled(answerAfter: string | undefined) {
        const h = fakeHost(real(FLAG));
        const stopLines: string[] = [];
        let forcedReads = 0;
        const wrap: Exec = async (argv, o) => {
          const line = argv.join(" ");
          if (isStopping() && !o?.force) return { rc: 143, out: "", err: STOPPING_NOT_STARTED };
          if (line === `xattr -p ${Q} ${app}` && o?.force) {
            forcedReads++;
            if (forcedReads === 1) {
              await killLive(0);
              return { rc: 143, out: "", err: "" };
            }
            if (answerAfter === undefined) return { rc: 143, out: "", err: "" };
            return answerAfter ? { rc: 0, out: answerAfter, err: "" } : { rc: 1, out: "", err: `No such xattr: ${Q}` };
          }
          return h.exec(argv, o);
        };
        try {
          const res = await applyHost(testConfig({ ...cfgOn }), wrap, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB, localHost: "hosta" });
          await runStopTasks((l) => stopLines.push(l));
          return { ...res, ...h, stopLines, text: res.log.join("\n") };
        } finally {
          resetStopping();
        }
      }
      test("a signal that kills the read: nothing is decided there, the stop task reads again, and a pending answer holds the start (one line)", async () => {
        // Fails on: the `isStopping() && !final` undecided answer in startNow (a killed read counted as calm: the waiting bundle was started).
        const r = await runSignalled(FLAG);
        expect(starts(r.calls)).toEqual([]);
        expect(r.stopLines.filter((l) => l.includes("not started — its app bundle is waiting for approval"))).toHaveLength(1);
      });
      test("a signal that kills the read, the next read calm: started once, by the stop task", async () => {
        // Fails on: the undecided answer being kept (decision memoized: the stop task could not read again).
        const r = await runSignalled("");
        expect(starts(r.calls)).toHaveLength(1);
        expect(r.stopLines.join("\n")).toContain("start issued");
      });
      test("a signal, and the flag cannot be read by the stop task either: started once, as before", async () => {
        // Fails on: `!final` in startNow (the last read decided nothing either, and the app was left down without a line).
        const r = await runSignalled(undefined);
        expect(starts(r.calls)).toHaveLength(1);
        expect(r.stopLines.join("\n")).toContain("start issued");
      });
      test("brew --prefix unreadable (the unchecked form): the flag is still read at the start, and a pending bundle is not started", async () => {
        // Fails on: appWaiting built only inside the checked form of casksSection (the unchecked form never read the flag).
        const h = fakeHost({ ...real(FLAG), answers: { ...real(FLAG).answers, "brew --prefix": { rc: 1, out: "" } } });
        const res = await applyHost(testConfig({ ...cfgOn }), h.exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB().typeB, localHost: "hosta" });
        expect(starts(h.calls)).toEqual([]);
        expect(res.log.join("\n")).toContain("app: not started — its app bundle is waiting for approval");
      });
      test("no flag: started once", async () => {
        // Fails on: the real appWaiting of casksSection reading no flag as waiting.
        const r = await runReal("");
        expect(starts(r.calls)).toHaveLength(1);
        expect(r.text).not.toContain("not started");
      });
    });
  });
  describe("a launchd rule: the app ran from the bundle by any process under it", () => {
    const LDL = "org.example.app";
    const PRINT = `/bin/launchctl print gui/${process.getuid?.() ?? 0}/${LDL}`;
    const LD = { cask: "app", policy: "restart" as const, probe: ["/opt/x/idle"], stop: { launchd: LDL }, start: { launchd: LDL, bootstrap: "/Library/LaunchAgents/org.example.app.plist" }, timeoutSec: 2 };
    const SERVER = "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME\nserver 56 u txt REG 1,4 1 2 /Applications/Example.app/Contents/Resources/server\n";
    const lone = { casks: "app", caskTaps: { app: "homebrew/cask" }, verbose: "app (1.0) != 1.1", lsof: [SERVER, NONE, NONE], caskArtifacts: { app: [{ app: ["Example.app"], target: APP }] }, answers: { [PRINT]: { rc: 0, out: "gui/501/x = {\n\tstate = running\n}\n" } } };
    test("a process only in Contents/Resources, a pending bundle: the flag is read and the job is not started", async () => {
      // Fails on: ranApps using the Contents/MacOS match for a launchd stop (caskAppAnyRunning in casksSection: no read, and the quarantined bundle was started).
      const held = await go(lone, { releaseAppQuarantine: ["app"], runningApps: [LD] }, { waiting: true });
      expect(held.calls).toContain(`gk appWaiting ${APP}`);
      expect(held.calls.some((c) => c.startsWith("/bin/launchctl bootstrap"))).toBe(false);
      expect(brewLine(held.summary)).toContain("cask-start:app");
      const calm = await go(lone, { releaseAppQuarantine: ["app"], runningApps: [LD] }, { waiting: false });
      expect(calm.calls.filter((c) => c.startsWith("/bin/launchctl bootstrap"))).toHaveLength(1);
    });
  });
  describe("appWaitingOf", () => {
    test("true only for a flag read as pending; false for none, approved or a missing bundle; undefined for a flag that cannot be read or times out", async () => {
      // Fails on: appWaitingOf (an unreadable flag read as calm or as pending; a missing bundle held the start; or a pending one did not).
      const bundles: Record<string, Bundle> = { "/a/None.app": fresh({ flag: undefined }), "/a/Approved.app": fresh({ flag: "01c1;x;y;z" }), "/a/Pending.app": fresh(), "/a/Gone.app": { exists: false, team: "" }, "/a/Unread.app": fresh() };
      const m = mac(bundles, { unreadableFlag: "/a/Unread.app" });
      for (const p of ["/a/None.app", "/a/Approved.app", "/a/Gone.app"]) expect(await appWaitingOf(m.env, [p])).toBe(false);
      expect(await appWaitingOf(m.env, ["/a/Unread.app"])).toBeUndefined();
      expect(await appWaitingOf(m.env, ["/a/Unread.app", "/a/Pending.app"])).toBe(true); // a pending one decides, whatever else could not be read
      expect(await appWaitingOf(m.env, ["/a/Pending.app"])).toBe(true);
      expect(await appWaitingOf(m.env, ["/a/None.app", "/a/Pending.app"])).toBe(true);
      expect(await appWaitingOf(mac({ [APP]: fresh() }, { timeout: ["xattr -p"] }).env, [APP])).toBeUndefined();
    });
    test("a bundle path that is a real link without a flag is not waiting (no isLink seam)", async () => {
      // Fails on: appWaitingOf reading a link path as waiting.
      const dir = join(root, `link-${++n}`);
      mkdirSync(join(dir, "Real.app"), { recursive: true });
      symlinkSync(join(dir, "Real.app"), join(dir, "Link.app"));
      const exec: Exec = async (argv) => (argv[0] === "find" ? { rc: 0, out: "", err: "" } : { rc: 1, out: "", err: `No such xattr: ${Q}` });
      const env: GkEnv = { exec, caskroom: "/c", prefix: "/p", stateDir: dir, ...realGates(exec) };
      expect(await appWaitingOf(env, [join(dir, "Link.app")])).toBe(false);
    });
    test("appEnv with force passes force to every command it runs, and without it none", async () => {
      // Fails on: the force option of appEnv (a read while oupdate is stopping was refused).
      const seen: unknown[] = [];
      const base: GkEnv = { exec: async (_a, opts) => (seen.push(opts), { rc: 0, out: "", err: "" }), caskroom: "/c", prefix: "/p", stateDir: "/s", team: async () => "", notarized: async () => false };
      await appEnv(base, 1000, true).exec(["x"]);
      await appEnv(base).exec(["x"]);
      expect(seen[0]).toMatchObject({ force: true, soft: true, timeoutMs: 1000 });
      expect((seen[1] as { force?: boolean }).force).toBeUndefined();
    });
  });
  describe("a listed cask that is not installed", () => {
    test("one line and a pending part for each; a list that cannot be read is one line and no claim; no setting, no command", async () => {
      // Fails on: appListCheck (a misspelled name was silent, or the extra command ran without the setting).
      const listed = (h: { callOpts: { line: string; opts?: { timeoutMs?: number } }[] }) => h.callOpts.filter((c) => c.line === "brew list --cask" && c.opts?.timeoutMs === 60_000);
      const r = await go({ answers: { "brew list --cask": { rc: 0, out: "app\nother\n" } } }, { releaseAppQuarantine: ["app", "typo", "owner/tap/gone"] });
      expect(r.text).toContain("typo: listed in releaseAppQuarantine but not an installed cask");
      expect(r.text).toContain("owner/tap/gone: listed in releaseAppQuarantine but not an installed cask");
      expect(r.text).not.toContain("app: listed in releaseAppQuarantine but not");
      expect(brewLine(r.summary)).toContain("GATEKEEPER pending: typo: app bundle not checked (not an installed cask); gone: app bundle not checked (not an installed cask)");
      expect(r.rc).toBe(0);
      const bad = await go({ answers: { "brew list --cask": { rc: 1, out: "" } } }, { releaseAppQuarantine: ["typo"] });
      expect(bad.text.match(/releaseAppQuarantine: brew list --cask could not be read/g)).toHaveLength(1);
      expect(bad.text).not.toContain("typo: listed in");
      expect(listed(await go({}, {}))).toEqual([]);
    });
  });
});

describe("the digest knows every new line", () => {
  test("the released part is a note and the kept part waits on the reader; neither is unrecognized", () => {
    // Fails on: the PARTS entries in digest.ts (the released part, or the kept form of the GATEKEEPER pending note).
    const log = (brew: string) => `=== studio summary ===\n  brew: ${brew}\n  npm:  nothing to update\n`;
    const released = renderDigest({ host: "studio", date: "2026-11-03", log: log("casks upgraded: app; app bundles released: app, other") });
    expect(released).not.toContain("unrecognized");
    expect(released).toContain("app bundles released from quarantine: app, other");
    expect(released.split("## Waiting on you")[1]?.split("\n\n")[0]).toContain("Nothing waits on you.");
    const kept = renderDigest({ host: "studio", date: "2026-11-03", log: log("casks upgraded: app; GATEKEEPER pending: app: app bundle kept quarantined (Team ID X is not the pinned Y); other: app bundle not checked") });
    expect(kept).not.toContain("unrecognized");
    expect(kept).toContain("Gatekeeper: app: app bundle kept quarantined (Team ID X is not the pinned Y)");
    expect(kept).toContain("Gatekeeper: other: app bundle not checked");
    const more = renderDigest({ host: "studio", date: "2026-11-03", log: log("casks upgraded: app; GATEKEEPER pending: typo: app bundle not checked (not an installed cask); app: app bundle kept quarantined (the brew command failed)") });
    expect(more).not.toContain("unrecognized");
    expect(more).toContain("Gatekeeper: typo: app bundle not checked (not an installed cask)");
    expect(more).toContain("Gatekeeper: app: app bundle kept quarantined (the brew command failed)");
  });
});
