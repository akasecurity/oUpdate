// Vendor installer packages (apply.pkgInstallers, installers.ts): the installed version from the receipt against the newest stable GitHub release, reported through the
// freshness record as kind "installer". Report only. Only the clock and the process and network edges are stubbed: pkgutil answers from a script, GitHub from a function.
import { describe, expect, test } from "bun:test";
import type { AppNet, GhRelease } from "../../src/apply/appbundle.ts";
import { parseApplyConfig } from "../../src/apply/config.ts";
import { renderDigest } from "../../src/host/digest.ts";
import { scripted } from "./helpers.ts";
import { applyHost, fakeHost, fakeTypeB, testConfig, type HostScript } from "./host-fixture.ts";

const FILE = "/state.test/freshness.json";
const DAY1 = new Date(2026, 9, 22, 7, 0);
const DAY5 = new Date(2026, 9, 26, 7, 0);
const A = { name: "Example Tool", receipt: "com.example.tool", repo: "owner/tool" };
const B = { name: "Other Tool", receipt: "com.example.other", repo: "owner/other" };
const pk = (...p: [string, string][]): HostScript => ({ answers: Object.fromEntries(p.map(([id, v]) => [`/usr/sbin/pkgutil --pkg-info ${id}`, { rc: 0, out: `package-id: ${id}\nversion: ${v}\nvolume: /\nlocation: \ninstall-time: 1700000000\n` }])) });
const rel = (tag: string, o: Partial<GhRelease> = {}): GhRelease => ({ tag_name: tag, prerelease: false, draft: false, assets: [], ...o });
const entry = (name: string, first: string, from: string, to: string) => ({ kind: "installer", name, from, to, first });
const seed = (...e: ReturnType<typeof entry>[]) => JSON.stringify({ entries: e });

interface Opts {
  cfg?: Parameters<typeof testConfig>[0];
  dryRun?: boolean;
  now?: Date;
  /** The releases GitHub answers, by repo; a function may throw. */
  gh?: Record<string, GhRelease[] | (() => GhRelease[] | Promise<GhRelease[]>)>;
  files?: Record<string, string>;
  /** Wraps the process edge. */
  wrap?: (e: Parameters<typeof applyHost>[1]) => Parameters<typeof applyHost>[1];
}
async function run(script: HostScript, o: Opts = {}) {
  const h = fakeHost({ ...script, files: { ...(script.files ?? {}), ...(o.files ?? {}) } });
  const asked: string[] = [];
  const downloads: string[] = [];
  const appNet: AppNet = {
    releases: async (repo) => {
      asked.push(repo);
      const v = o.gh?.[repo];
      if (v === undefined) throw new Error("no answer scripted");
      return typeof v === "function" ? v() : v;
    },
    download: async (url) => void downloads.push(url),
    sha256: async () => "",
    exists: async () => false,
    mkdir: async () => {},
    remove: async () => {},
  };
  const res = await applyHost(testConfig(o.cfg), o.wrap ? o.wrap(h.exec) : h.exec, { ...h.fs, listDirStrict: async () => [] }, { dryRun: o.dryRun ?? false, reviewer: scripted([], "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(0).typeB, now: o.now ?? DAY1, appNet });
  const read = (p: string) => (h.files.get(p) === undefined ? undefined : JSON.parse(h.files.get(p)!));
  const fresh = read(FILE) as { entries: ReturnType<typeof entry>[] } | undefined;
  return { ...res, ...h, asked, downloads, text: [...res.log, ...res.summary].join("\n"), fresh, lastRun: read("/state.test/last-run.json") as { failed: string[]; freshness?: { behind: { name: string; days: number }[] } } };
}
const ON = { pkgInstallers: [A] };

describe("absent", () => {
  test("no setting: no pkgutil call, no GitHub call, no line, no entry", async () => {
    // Fails on: the `!cfg.pkgInstallers.length` guard in installersStep (a process or a network call without the setting).
    const r = await run(pk([A.receipt, "1.0.0"]), { gh: { [A.repo]: [rel("v2.0.0")] } });
    expect(r.calls.some((c) => c.includes("pkgutil"))).toBe(false);
    expect(r.asked).toEqual([]);
    expect(r.text).not.toContain("vendor installers");
    expect(r.fresh?.entries.some((e) => e.kind === "installer") ?? false).toBe(false);
    // The record keeps no "checked" day for a kind this host does not check.
    expect(JSON.parse(r.files.get(FILE)!).checked.installer).toBeUndefined();
  });
  test("with the setting, the record keeps the day the kind was checked", async () => {
    // Fails on: `fresh.note(["installer"], seen)` in installersStep (the kind was not queried: a host that checks the lane wrote no day; the absent test above covers the exclusion in recordFreshness).
    const r = await run(pk([A.receipt, "1.2.3"]), { cfg: ON, gh: { [A.repo]: [rel("v1.2.3")] } });
    expect(JSON.parse(r.files.get(FILE)!).checked.installer).toBe("2026-10-22");
  });
});

describe("what is reported", () => {
  test("behind: the entry is on record as kind installer, its row says a person installs it, and nothing is downloaded", async () => {
    // Fails on: the `behind` branch of installersStep (no seen entry), and behindText's installer suffix (the row did not say who installs it).
    const r = await run(pk([A.receipt, "1.2.3"]), { cfg: ON, gh: { [A.repo]: [rel("v1.3.0"), rel("v1.2.3")] } });
    expect(r.fresh?.entries).toEqual([entry("Example Tool", "2026-10-22", "1.2.3", "1.3.0")]);
    expect(r.summary).toContain("  behind: Example Tool: 1.2.3 -> 1.3.0, 0 days behind, a person installs it (oUpdate does not)");
    expect(r.text).toContain("Example Tool: installed 1.2.3, newer release 1.3.0 on GitHub (owner/tool); a person installs it, oUpdate does not");
    expect(r.downloads).toEqual([]);
    expect(r.rc).toBe(0);
  });
  test("it takes the newest stable release: a draft, a prerelease and a tag that is no plain vX.Y.Z are skipped", async () => {
    // Fails on: reading the releases with latestStable (a prerelease or draft counted as the newest).
    const gh = { [A.repo]: [rel("v9.0.0", { prerelease: true }), rel("v8.0.0", { draft: true }), rel("v7.0", {}), rel("v1.4.0"), rel("v1.3.0")] };
    const r = await run(pk([A.receipt, "1.2.3"]), { cfg: ON, gh });
    expect(r.fresh?.entries[0]!.to).toBe("1.4.0");
  });
  test("over the limit the loud FRESHNESS line names it, and last-run.json carries it", async () => {
    // Fails on: the kind reaching the existing freshness code (no days count, no loud line, nothing in last-run.json).
    const r = await run(pk([A.receipt, "1.2.3"]), { cfg: ON, now: DAY5, gh: { [A.repo]: [rel("v1.3.0")] }, files: { [FILE]: seed(entry("Example Tool", "2026-10-22", "1.2.3", "1.3.0")) } });
    expect(r.summary).toContain("  FRESHNESS: 1 package more than 3 days behind: Example Tool");
    expect(r.summary).toContain("  behind: Example Tool: 1.2.3 -> 1.3.0, 4 days behind, a person installs it (oUpdate does not)");
    expect(r.lastRun.freshness?.behind).toEqual([{ name: "Example Tool", days: 4 }]);
  });
  test("current: nothing on record, an old entry is pruned; installed newer than the release: one plain line, no entry", async () => {
    // Fails on: the status split in checkInstaller (an equal or newer installed version was reported behind, or a current entry kept).
    const files = { [FILE]: seed(entry("Example Tool", "2026-10-01", "1.0.0", "1.2.3")) };
    const cur = await run(pk([A.receipt, "1.2.3"]), { cfg: ON, gh: { [A.repo]: [rel("v1.2.3")] }, files });
    expect(cur.fresh?.entries).toEqual([]);
    expect(cur.summary.some((l) => l.includes("behind:"))).toBe(false);
    const ahead = await run(pk([A.receipt, "2.0.0"]), { cfg: ON, gh: { [A.repo]: [rel("v1.9.0")] } });
    expect(ahead.fresh?.entries ?? []).toEqual([]);
    expect(ahead.text.match(/Example Tool: installed 2\.0\.0 is newer than the newest stable release 1\.9\.0; nothing to report/g)).toHaveLength(1);
  });
  test("a dry run checks and records too, and downloads nothing", async () => {
    // Fails on: a dry-run guard in installersStep (a dry run skipped the lane).
    const r = await run(pk([A.receipt, "1.2.3"]), { cfg: ON, dryRun: true, gh: { [A.repo]: [rel("v1.3.0")] } });
    expect(r.fresh?.entries).toEqual([entry("Example Tool", "2026-10-22", "1.2.3", "1.3.0")]);
    expect(r.asked).toEqual([A.repo]);
    expect(r.downloads).toEqual([]);
  });
});

describe("an entry that cannot be checked: one log line and one summary row, not checked, never current, never a failure", () => {
  const unchecked = async (script: HostScript, gh: Opts["gh"], why: RegExp) => {
    const r = await run(script, { cfg: ON, gh });
    const lines = r.log.filter((l) => l.startsWith("  Example Tool: not checked — "));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(why);
    // One summary row for the entry, with no earlier record: what the digest and a fleet reader see.
    const rows = r.summary.filter((l) => l.startsWith("  installers: Example Tool: not checked — "));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatch(why);
    expect(r.fresh?.entries ?? []).toEqual([]);
    expect(r.lastRun.failed).toEqual([]);
    expect(r.rc).toBe(0);
  };
  test("a receipt that is not there", async () => {
    // Fails on: the rc check of the pkgutil call in checkInstaller (a missing receipt was read as a version).
    await unchecked({ answers: { "/usr/sbin/pkgutil --pkg-info com.example.tool": { rc: 1, out: "", err: "No receipt for 'com.example.tool' found at '/'.\n" } } }, { [A.repo]: [rel("v1.3.0")] }, /no receipt com\.example\.tool on this Mac/);
  });
  test("a pkgutil that times out", async () => {
    // Fails on: the timedOut check (a timeout was read as an answer).
    await unchecked({ timeout: ["/usr/sbin/pkgutil"] }, { [A.repo]: [rel("v1.3.0")] }, /pkgutil timed out/);
  });
  test("a pkgutil that cannot start: the cause is the reason, not an exit code", async () => {
    // Fails on: the `r.spawnFailed` check in checkInstaller (the line read "pkgutil exited 127" and dropped the cause).
    const r = await run({}, { cfg: ON, gh: { [A.repo]: [rel("v1.3.0")] }, wrap: (e) => async (argv, o) => (argv[0] === "/usr/sbin/pkgutil" ? { rc: 127, out: "", err: "spawn /usr/sbin/pkgutil ENOENT", spawnFailed: true } : e(argv, o)) });
    expect(r.log.filter((l) => l.startsWith("  Example Tool: not checked — pkgutil could not run (spawn /usr/sbin/pkgutil ENOENT)"))).toHaveLength(1);
    expect(r.summary).toContain("  installers: Example Tool: not checked — pkgutil could not run (spawn /usr/sbin/pkgutil ENOENT)");
    expect(r.rc).toBe(0);
  });
  test.each([["1.2"], ["1.2.3.4"], ["1.2.3-beta"], ["v1.2.3"], ["1.2.x"], [""]])("a version that is no plain X.Y.Z: %p", async (v) => {
    // Fails on: PLAIN in receiptVersion (an odd version was compared as if it were a triple).
    await unchecked(pk([A.receipt, v]), { [A.repo]: [rel("v9.0.0")] }, /is not a plain X\.Y\.Z|no single version line/);
  });
  test("an answer for another receipt, or with two version lines", async () => {
    // Fails on: the package-id and single-version checks of receiptVersion (a stray line decided the version).
    await unchecked({ answers: { "/usr/sbin/pkgutil --pkg-info com.example.tool": { rc: 0, out: "package-id: com.example.evil\nversion: 1.0.0\n" } } }, { [A.repo]: [rel("v9.0.0")] }, /another receipt than com\.example\.tool/);
    await unchecked({ answers: { "/usr/sbin/pkgutil --pkg-info com.example.tool": { rc: 0, out: "package-id: com.example.tool\nversion: 1.0.0\nversion: 9.9.9\n" } } }, { [A.repo]: [rel("v9.0.0")] }, /no single version line/);
  });
  test("GitHub fails, answers no list, or has no stable release", async () => {
    // Fails on: the catch, the Array.isArray check and the latestStable check in checkInstaller.
    await unchecked(pk([A.receipt, "1.2.3"]), { [A.repo]: () => { throw new Error("GitHub releases HTTP 403"); } }, /GitHub failed for owner\/tool \(GitHub releases HTTP 403\)/);
    await unchecked(pk([A.receipt, "1.2.3"]), { [A.repo]: (() => ({ message: "rate limited" })) as never }, /not a release list/);
    await unchecked(pk([A.receipt, "1.2.3"]), { [A.repo]: [rel("v2.0.0", { prerelease: true })] }, /no stable release/);
  });
  test("an error text with a line break stays on one line", async () => {
    // Fails on: oneLine in checkInstaller (an error message forged a second log line).
    const r = await run(pk([A.receipt, "1.2.3"]), { cfg: ON, gh: { [A.repo]: () => { throw new Error("boom\n  Forged: line"); } } });
    const line = r.log.filter((l) => l.includes("Example Tool: not checked"));
    expect(line).toHaveLength(1);
    expect(line[0]).not.toContain("\n"); // one log entry, one line: a line break in the error text would forge a second line when the log is written
    expect(line[0]).toContain("boom");
  });
});

describe("one failed entry beside a good one, both ways round", () => {
  const script = (): HostScript => pk([A.receipt, "1.2.3"], [B.receipt, "2.0.0"]);
  for (const [label, cfgList, gh] of [
    ["the failing one first", [B, A], { [B.repo]: () => { throw new Error("HTTP 500"); }, [A.repo]: [rel("v1.3.0")] }],
    ["the failing one last", [A, B], { [A.repo]: [rel("v1.3.0")], [B.repo]: () => { throw new Error("HTTP 500"); } }],
  ] as const) {
    test(`${label}: the good entry is reported, the failed one is named, and neither hides the other`, async () => {
      // Fails on: installersStep's per-entry isolation (a failed entry stopped the lane or dropped the others).
      const r = await run(script(), { cfg: { pkgInstallers: [...cfgList] }, gh: gh as Opts["gh"] });
      expect(r.fresh?.entries).toEqual([entry("Example Tool", "2026-10-22", "1.2.3", "1.3.0")]);
      expect(r.log.filter((l) => l.startsWith("  Other Tool: not checked — GitHub failed for owner/other (HTTP 500)"))).toHaveLength(1);
      expect(r.lastRun.failed).toEqual([]);
      expect(r.rc).toBe(0);
    });
    test(`${label}: the failed one's earlier day is kept and shown as not checked; the good one's current entry is still pruned`, async () => {
      // Fails on: `fresh.kept` in installersStep (the queried kind pruned the failed entry), and on a kept predicate that matches by kind alone (the good, current entry was kept too).
      const files = { [FILE]: seed(entry("Other Tool", "2026-10-10", "1.0.0", "2.1.0"), entry("Example Tool", "2026-10-12", "1.0.0", "1.2.3")) };
      const sc = pk([A.receipt, "1.2.3"], [B.receipt, "2.0.0"]);
      const r = await run(sc, { cfg: { pkgInstallers: [...cfgList] }, gh: { [A.repo]: [rel("v1.2.3")], [B.repo]: () => { throw new Error("HTTP 500"); } }, files });
      expect(r.fresh?.entries).toEqual([entry("Other Tool", "2026-10-10", "1.0.0", "2.1.0")]);
      expect(r.summary).toContain("  behind: Other Tool: 1.0.0 -> 2.1.0, 12 days behind, a person installs it (oUpdate does not), not checked this run");
    });
  }
  test("a failure does not make the entry current: its day is kept across runs, and a later good read counts from it", async () => {
    // Fails on: the same \`kept\` (the day restarted after a failed read).
    const sc = pk([A.receipt, "1.2.3"]);
    const first = await run(sc, { cfg: ON, now: DAY1, gh: { [A.repo]: [rel("v1.3.0")] } });
    const failed = await run(sc, { cfg: ON, now: DAY5, gh: { [A.repo]: () => { throw new Error("HTTP 500"); } }, files: { [FILE]: JSON.stringify(first.fresh) } });
    expect(failed.fresh?.entries).toEqual([entry("Example Tool", "2026-10-22", "1.2.3", "1.3.0")]);
    const later = await run(sc, { cfg: ON, now: new Date(2026, 9, 27, 7, 0), gh: { [A.repo]: [rel("v1.3.0")] }, files: { [FILE]: JSON.stringify(failed.fresh) } });
    expect(later.summary).toContain("  behind: Example Tool: 1.2.3 -> 1.3.0, 5 days behind, a person installs it (oUpdate does not)");
  });
});

describe("the setting", () => {
  const cfg = (extra: unknown) => JSON.stringify({ apply: { stateDir: "/state.test", ...(extra === undefined ? {} : { pkgInstallers: extra }) } });
  test("empty by default; good entries are kept; a bad value, an unknown key or a repeat is a config error", () => {
    // Fails on: pkgInstaller and its duplicate checks in config.ts.
    expect(parseApplyConfig(cfg(undefined), "hosta").pkgInstallers).toEqual([]);
    expect(parseApplyConfig(cfg([A, B]), "hosta").pkgInstallers).toEqual([A, B]);
    const bad = (v: unknown, msg: string) => expect(() => parseApplyConfig(cfg(v), "hosta")).toThrow(msg);
    bad("x", "pkgInstallers must be an array");
    bad([1], "pkgInstallers[0] must be an object");
    bad([{ ...A, extra: 1 }], "unknown key extra");
    bad([{ name: A.name, receipt: A.receipt }], "name, receipt and repo are required");
    bad([{ ...A, name: " lead" }], "name must be");
    bad([{ ...A, name: "a\nb" }], "name must be");
    bad([{ ...A, receipt: "com.example tool" }], "receipt must be a package receipt id");
    bad([{ ...A, receipt: "-rf" }], "receipt must be a package receipt id");
    bad([{ ...A, repo: "owner" }], "repo must be owner/name");
    bad([{ ...A, repo: "https://github.com/owner/tool" }], "repo must be owner/name");
    bad([A, { ...B, name: "example tool" }], "duplicate name");
    bad([A, { ...B, receipt: A.receipt }], "duplicate receipt");
  });
});

describe("the digest, from a real run", () => {
  // The log and summary of a real fixture run (one entry behind, one never checked, no earlier record) are what is rendered, so a changed row text or a new lane line shows here.
  const digestOf = async (script: HostScript, gh: Opts["gh"], files?: Opts["files"]) => {
    const r = await run(script, { cfg: { pkgInstallers: [A, B] }, now: DAY5, gh, ...(files ? { files } : {}) });
    const host = /^=== (.*) summary ===$/m.exec(r.summary.join("\n"))![1]!;
    return { r, text: renderDigest({ host, date: "2026-10-26", log: [...r.log, ...r.summary].join("\n") }) };
  };
  /** One section of the digest, by its heading. */
  const part = (text: string, heading: string) => text.split(new RegExp(`^#+ ${heading}.*$`, "m"))[1]?.split(/^#+ /m)[0] ?? "";
  const GH = { [A.repo]: [rel("v1.3.0")], [B.repo]: () => { throw new Error("HTTP 500"); } };
  test("a behind entry sits under Behind and an entry never checked is a note, with no earlier record for it", async () => {
    // Fails on: the `installers` row of summaryLines, its reader in prev-log.ts or its note in digest.ts (an entry that was never checked was invisible in the digest).
    const { r, text } = await digestOf(pk([A.receipt, "1.2.3"], [B.receipt, "2.0.0"]), GH as Opts["gh"], { [FILE]: seed(entry("Example Tool", "2026-10-22", "1.2.3", "1.3.0")) });
    expect(r.fresh?.entries.map((e) => e.name)).toEqual(["Example Tool"]); // nothing on record for Other Tool
    expect(text).not.toContain("unrecognized");
    expect(part(text, "Behind")).toContain("Example Tool: 1.2.3 -> 1.3.0, 4 days behind, a person installs it (oUpdate does not)");
    expect(part(text, "Notes")).toContain("installers: Other Tool: not checked — GitHub failed for owner/other (HTTP 500)");
    expect(text.split("installers: Other Tool").length).toBe(2); // once
    expect(r.rc).toBe(0);
    expect(r.lastRun.failed).toEqual([]);
  });
  test("two entries that could not be checked have a row and a note each, the one with an earlier record too, and its behind row stays", async () => {
    // Fails on: `rows.push` in installersStep (only the first failed entry had a row, or an entry with an earlier record had none).
    const { r, text } = await digestOf(pk([A.receipt, "1.2.3"]), { [A.repo]: () => { throw new Error("HTTP 500"); } }, { [FILE]: seed(entry("Example Tool", "2026-10-22", "1.2.3", "1.3.0")) });
    expect(r.summary.filter((l) => l.startsWith("  installers:"))).toEqual(["  installers: Example Tool: not checked — GitHub failed for owner/tool (HTTP 500)", expect.stringMatching(/^  installers: Other Tool: not checked — /)]);
    expect(part(text, "Notes").split("installers: ").length).toBe(3);
    expect(r.summary).toContain("  behind: Example Tool: 1.2.3 -> 1.3.0, 4 days behind, a person installs it (oUpdate does not), not checked this run");
  });
  test("with the setting but nothing wrong there is no installers row and no note", async () => {
    // Fails on: a row written for a clean lane.
    const { r, text } = await digestOf(pk([A.receipt, "1.2.3"], [B.receipt, "2.0.0"]), { [A.repo]: [rel("v1.3.0")], [B.repo]: [rel("v2.0.0")] });
    expect(r.summary.some((l) => l.startsWith("  installers:"))).toBe(false);
    expect(text).not.toContain("installers:");
  });
});

describe("with newVersionsCommand", () => {
  test("a newer installer release is in the command's list as kind installer, and is not sent again", async () => {
    // Fails on: "installer" in KINDS of freshness.ts (readState dropped the reported entry, so the same version was sent every run).
    const CMD = ["/usr/local/bin/new-versions.test"];
    const lists: unknown[] = [];
    const wrap: Opts["wrap"] = (e) => async (argv, o) => (argv[0] === CMD[0] ? (lists.push(JSON.parse(String(o?.stdin))), { rc: 0, out: "", err: "" }) : e(argv, o));
    const go = (files?: Record<string, string>) => run(pk([A.receipt, "1.2.3"]), { cfg: { ...ON, newVersionsCommand: CMD }, gh: { [A.repo]: [rel("v1.3.0")] }, wrap, ...(files ? { files } : {}) });
    const first = await go();
    expect(lists).toEqual([[{ kind: "installer", name: "Example Tool", from: "1.2.3", to: "1.3.0" }]]);
    const STATE = "/state.test/new-versions-reported.json";
    await go({ [STATE]: first.files.get(STATE)! });
    expect(lists).toHaveLength(1);
  });
});
