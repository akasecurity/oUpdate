// OUP-326 item 3: formulae `brew linkage --test` names are reinstalled from source once, then tested again.
import { describe, expect, test } from "bun:test";
import { applyHost } from "../../src/apply/run.ts";
import type { Exec } from "../../src/apply/exec.ts";
import { fakeHost, fakeTypeB, testConfig, type HostScript } from "./host-fixture.ts";
import { scripted } from "./helpers.ts";

const BAD = (...names: string[]) => names.map((n) => `==> Checking ${n} linkage\nMissing libraries:\n  libx.dylib\n`).join("");
const REINSTALL = (n: string) => `brew reinstall --formula --build-from-source ${n}`;

/**
 * linkage: the output of each successive `brew linkage --test` call (rc 1 with that output; "" is clean, rc 0).
 * Everything else is the scripted host.
 */
async function run(o: { names?: string[]; linkage: string[]; script?: HostScript; dryRun?: boolean; cfg?: Parameters<typeof testConfig>[0]; reinstallRc?: Record<string, number>; timeout?: string[]; bunExec?: string; linkageTimesOutOn?: number; installed?: string[]; stopping?: () => boolean; secondRc?: number; secondListRc?: number; /** Marker events (OUP-700): the owner lock records take/release here, in order with each brew reinstall. */ events?: string[] }) {
  const names = o.names ?? ["good-a"];
  const h = fakeHost({ ...o.script, answers: { ...o.script?.answers, "brew list --formula": { rc: 0, out: `${names.join("\n")}\n` }, "brew list --formula --full-name": { rc: 0, out: `${[...names, ...(o.installed ?? [])].join("\n")}\n` } }, ...(o.timeout ? { timeout: o.timeout } : {}), rc: { ...o.script?.rc, ...Object.fromEntries(Object.entries(o.reinstallRc ?? {}).map(([n, rc]) => [REINSTALL(n), rc])) } });
  let n = 0;
  let lists = 0;
  const exec: Exec = async (argv, opts) => {
    if (o.secondListRc !== undefined && argv.join(" ") === "brew list --formula --full-name") return { rc: o.secondListRc, out: "", err: "" };
    if (argv[0] === "brew" && argv[1] === "linkage") {
      if (o.linkageTimesOutOn === n + 1) return { rc: 143, out: "", err: "", timedOut: true };
      const out = o.linkage[Math.min(n++, o.linkage.length - 1)] ?? "";
      h.calls.push(argv.join(" "));
      if (o.secondRc !== undefined && n >= 2) return { rc: o.secondRc, out: "", err: "" };
      return out ? { rc: 1, out, err: "" } : { rc: 0, out: "", err: "" };
    }
    if (o.events && argv[0] === "brew" && argv[1] === "reinstall") o.events.push(`reinstall ${argv.at(-1)}`);
    return h.exec(argv, opts);
  };
  const res = await applyHost(testConfig({ logFile: "/log.test/h.log", ...o.cfg }), exec, h.fs, { dryRun: o.dryRun ?? false, reviewer: scripted([], "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(0).typeB, now: new Date(2026, 9, 22, 7, 0), ...(o.bunExec ? { bunExec: o.bunExec } : {}), ...(o.stopping ? { isStopping: o.stopping } : {}), ...(o.events ? { ownerLock: { take: async (p: string) => (o.events!.push(`take ${p}`), true), release: async (p: string) => void o.events!.push(`release ${p}`) } } : {}) });
  const lr = h.files.get("/state.test/last-run.json");
  return { ...res, ...h, text: [...res.log, ...res.summary].join("\n"), lastRun: lr === undefined ? undefined : JSON.parse(lr) };
}
describe("the brew marker covers the linkage repair's reinstall (OUP-700)", () => {
  test("a live run that reaches a linkage repair still holds the marker at the reinstall, and releases it after", async () => {
    // Fails on: the release in run.ts coming after "release checks": the linkage check's `brew reinstall --build-from-source` then ran with no marker, and a dry run's brew update could move the tap under it.
    const events: string[] = [];
    const r = await run({ linkage: [BAD("good-a"), ""], events });
    expect(reinstalls(r.calls)).toEqual([REINSTALL("good-a")]);
    const take = events.findIndex((e) => e.startsWith("take ") && e.endsWith("brew-live.lock"));
    const re = events.indexOf("reinstall good-a");
    const rel = events.findIndex((e) => e.startsWith("release ") && e.endsWith("brew-live.lock"));
    expect(take).toBeGreaterThanOrEqual(0);
    expect(re).toBeGreaterThan(take);
    expect(rel).toBeGreaterThan(re);
    expect(events.filter((e) => e.startsWith("release ") && e.endsWith("brew-live.lock"))).toHaveLength(1);
  });
});

const reinstalls = (calls: string[]) => calls.filter((c) => c.startsWith("brew reinstall"));

describe("linkage then reinstall (OUP-326)", () => {
  test("a formula the check names is reinstalled from source once and tested again; clean means repaired", async () => {
    const r = await run({ linkage: [BAD("good-a"), ""] });
    expect(reinstalls(r.calls)).toEqual([REINSTALL("good-a")]);
    expect(r.calls.filter((c) => c.startsWith("brew linkage"))).toEqual(["brew linkage --test good-a", "brew linkage --test good-a"]);
    expect(r.rc).toBe(0);
    expect(r.lastRun).toMatchObject({ ok: true, failed: [], linkage: "linkage repaired by reinstall: good-a" });
  });
  const UNDECLARED = (n: string, lib: string) => `==> Checking ${n} linkage\nUndeclared dependencies with linkage:\n  ${lib}\n`;
  test("undeclared dependencies only: nothing is reinstalled, the run is ok, its note names the formula and library", async () => {
    // Fails on run.ts `[..., l.undeclared].filter(Boolean)` (dropped: the note is lost) and on kegs.ts' undeclared-only return.
    const r = await run({ names: ["curl", "git"], linkage: [UNDECLARED("git", "curl")] });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.rc).toBe(0);
    expect(r.lastRun).toMatchObject({ ok: true, failed: [], linkage: "linkage: undeclared dependencies, not broken (formula metadata, a reinstall does not change it): git links curl" });
  });
  test("a broken formula beside an undeclared one: the broken one is reinstalled and the undeclared one is named after it", async () => {
    const r = await run({ names: ["a", "git"], linkage: [`${BAD("a")}${UNDECLARED("git", "curl")}`, ""] });
    expect(reinstalls(r.calls)).toEqual([REINSTALL("a")]);
    expect(r.lastRun.linkage).toBe("linkage repaired by reinstall: a; linkage: undeclared dependencies, not broken (formula metadata, a reinstall does not change it): git links curl");
  });
  test("the second test of one formula (brew prints no Checking line) naming only an undeclared dependency: repaired", async () => {
    // Fails on reinstall.ts' undeclared-only `repaired.push(...done)` branch (dropped: "linkage test failed, names unknown").
    const r = await run({ linkage: [BAD("good-a"), "Undeclared dependencies with linkage:\n  curl\n"] });
    expect(r.lastRun.linkage).toBe("linkage repaired by reinstall: good-a");
  });
  test("the second test naming an undeclared dependency beside an Error line is not repaired", async () => {
    // Fails on reinstall.ts `undeclaredOnly(found, again)` (back to the old undeclared-only test, which ignores the Error line: repaired).
    const r = await run({ linkage: [BAD("good-a"), "Error: Failed to read Mach-O binary: /x\nUndeclared dependencies with linkage:\n  curl\n"] });
    expect(r.lastRun.linkage).toContain("LINKAGE FAILED: good-a");
    expect(r.lastRun.linkage).not.toContain("repaired");
  });
  test("the second test of one formula (no Checking line) still missing a library names it still broken", async () => {
    // Fails on reinstall.ts `done.length === 1 ? done[0] : ""` (always "": the missing library is unattributed, "names unknown").
    const r = await run({ linkage: [BAD("good-a"), "Missing libraries:\n  libx.dylib\n"] });
    expect(r.lastRun.linkage).toContain("LINKAGE FAILED: good-a");
    expect(r.lastRun.linkage).not.toContain("names unknown");
  });
  test("still broken after the reinstall: not repaired", async () => {
    const r = await run({ linkage: [BAD("good-a"), BAD("good-a")] });
    expect(r.lastRun.linkage).toContain("LINKAGE FAILED: good-a");
    expect(r.lastRun.linkage).not.toContain("repaired");
  });
  test("a clean linkage test reinstalls nothing", async () => {
    const r = await run({ linkage: [""] });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.lastRun.linkage).toBe("");
  });
  test("a failed reinstall is a FAILED reinstall:<name> entry and the rest still run", async () => {
    const r = await run({ names: ["a", "b"], linkage: [BAD("a", "b"), ""], reinstallRc: { a: 1 } });
    expect(reinstalls(r.calls)).toEqual([REINSTALL("a"), REINSTALL("b")]);
    expect(r.rc).toBe(1);
    expect(r.lastRun.failed).toEqual(["reinstall:a"]);
    expect(r.lastRun.linkage).toContain("reinstall FAILED: a");
    expect(r.calls.filter((c) => c.startsWith("brew linkage"))).toEqual(["brew linkage --test a b", "brew linkage --test b"]);
  });
  test("a reinstall that times out is the same: a FAILED entry, the next one runs", async () => {
    const r = await run({ names: ["a", "b"], linkage: [BAD("a", "b"), ""], timeout: [REINSTALL("a")] });
    expect(reinstalls(r.calls)).toEqual([REINSTALL("a"), REINSTALL("b")]);
    expect(r.lastRun.failed).toEqual(["reinstall:a"]);
    expect(r.lastRun.ok).toBe(false);
  });
  test("a reinstall that itself ended with 143 and says 'not started' is a failed reinstall, not a stop", async () => {
    // Fails on: the stop test after the reinstall in reinstall.ts: it matched any stderr containing "not started" and counted the formula as not tried (stopped), never failed.
    const r = await run({ names: ["a", "b"], linkage: [BAD("a", "b"), ""], script: { answers: { [REINSTALL("a")]: { rc: 143, out: "", err: "formula a was not started" } } } });
    expect(r.lastRun.failed).toEqual(["reinstall:a"]);
    expect(r.text).not.toContain("not tried (stopped)");
    expect(reinstalls(r.calls)).toEqual([REINSTALL("a"), REINSTALL("b")]);
  });
  test("every reinstall failing: no second linkage test, the note says so", async () => {
    const r = await run({ linkage: [BAD("good-a")], reinstallRc: { "good-a": 1 } });
    expect(r.calls.filter((c) => c.startsWith("brew linkage"))).toEqual(["brew linkage --test good-a"]);
    expect(r.lastRun.linkage).toContain("reinstall FAILED: good-a");
  });
  test("a formula brew pins is never reinstalled: named as held", async () => {
    const r = await run({ names: ["a", "b"], linkage: [BAD("a", "b"), ""], script: { pinned: "a" } });
    expect(reinstalls(r.calls)).toEqual([REINSTALL("b")]);
    expect(r.lastRun.linkage).toContain("not reinstalled (held): a");
    expect(r.text).toContain("linkage: a not reinstalled (pinned: brew pin)");
  });
  test("a formula a repo's pins.json lists is never reinstalled, though it is not outdated", async () => {
    const r = await run({ linkage: [BAD("good-a")], script: { pinFiles: [{ repo: "example-repo", path: "/repos.test/example-repo/pins.json", text: '{"brew":{"good-a":"1.0"}}' }] } });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.lastRun.linkage).toContain("not reinstalled (held): good-a");
  });
  test("pins that cannot be read: nothing is reinstalled", async () => {
    const r = await run({ linkage: [BAD("good-a")], script: { rc: { "brew list --pinned --formula": 1 } } });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.text).toContain("linkage: brew list --pinned failed (rc 1) — pins not read, nothing is reinstalled");
  });
  test("held by design, or with a release check, is not reinstalled", async () => {
    const r = await run({ names: ["a", "b", "c"], linkage: [BAD("a", "b", "c"), ""], cfg: { heldByDesign: ["a"], releaseChecks: [{ formula: "b", command: ["/opt/gate.test/run"], before: [], after: [], timeoutMs: 1000 }] as never } });
    expect(reinstalls(r.calls)).toEqual([REINSTALL("c")]);
    expect(r.lastRun.linkage).toContain("not reinstalled (held): a b");
  });
  test("the bun this run executes under is not reinstalled", async () => {
    const r = await run({ names: ["bun", "good-a"], linkage: [BAD("bun", "good-a"), ""], bunExec: "/brew/Cellar/bun/1.2.0/bin/bun" });
    expect(reinstalls(r.calls)).toEqual([REINSTALL("good-a")]);
    expect(r.text).toContain("linkage: bun not reinstalled (runs under it)");
  });
  test("an outdated formula is never reinstalled (it would install the new version unreviewed); the note names it", async () => {
    const r = await run({ names: ["openssl@3", "good-a"], linkage: [BAD("openssl@3", "good-a"), ""], script: { formulas: "openssl@3", verbose: "openssl@3 (3.6.3) < 4.0.0", formulaTaps: { "openssl@3": "homebrew/core" } } });
    expect(reinstalls(r.calls)).toEqual([REINSTALL("good-a")]);
    expect(r.lastRun.linkage).toContain("outdated, held: openssl@3");
  });
  test("a formula that depends on an outdated one is held, naming it; one whose dependencies cannot be read too", async () => {
    const outdated = { formulas: "openssl@3", verbose: "openssl@3 (3.6.3) < 4.0.0", formulaTaps: { "openssl@3": "homebrew/core" } };
    const r = await run({ names: ["a", "b"], linkage: [BAD("a", "b"), ""], installed: ["openssl@3", "zlib"], script: { ...outdated, deps: { a: "openssl@3\n", b: "zlib\n" } } });
    expect(reinstalls(r.calls)).toEqual([REINSTALL("b")]);
    expect(r.lastRun.linkage).toContain("not reinstalled (held): a");
    expect(r.text).toContain("linkage: a not reinstalled (it depends on openssl@3, which is outdated)");
    const u = await run({ names: ["a"], linkage: [BAD("a")], script: { ...outdated, rc: { "brew deps --formula --full-name --include-implicit a": 1 } } });
    expect(reinstalls(u.calls)).toEqual([]);
    expect(u.text).toContain("linkage: a not reinstalled (its dependencies could not be read)");
  });
  test("a pins.json that warns (truncated) reinstalls nothing and logs the warning", async () => {
    const r = await run({ linkage: [BAD("good-a")], script: { pinFiles: [{ repo: "example-repo", path: "/repos.test/example-repo/pins.json", text: '{"brew":{"good-a"' }] } });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.text).toContain("linkage: WARNING: /repos.test/example-repo/pins.json: pins.json unreadable, holds nothing — nothing is reinstalled");
  });
  test("a tap-qualified pin key holds the versioned formula, and the pin query is formulae only", async () => {
    const r = await run({ names: ["foo@2", "bar"], linkage: [BAD("foo@2", "bar"), ""], script: { pinned: "acme/tools/foo@2" } });
    expect(reinstalls(r.calls)).toEqual([REINSTALL("bar")]);
    expect(r.calls).toContain("brew list --pinned --formula");
    const f = await run({ linkage: [BAD("good-a")], script: { pinFiles: [{ repo: "example-repo", path: "/repos.test/example-repo/pins.json", text: '{"brew":{"acme/tools/good-a":"1.0"}}' }] } });
    expect(reinstalls(f.calls)).toEqual([]);
  });
  test("the reinstall is bounded by the upgrade time box and is a soft timeout", async () => {
    const r = await run({ linkage: [BAD("good-a"), ""], cfg: { upgradeTimeoutMs: 12345 } });
    const call = r.callOpts.find((c) => c.line === REINSTALL("good-a"))!;
    expect(call.opts?.timeoutMs).toBe(12345);
    expect(call.opts?.soft).toBe(true);
  });
  test("a timeout in the pin query keeps the note: nothing reinstalled, the failure is named", async () => {
    const r = await run({ linkage: [BAD("good-a")], timeout: ["brew list --pinned"] });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.lastRun.linkage).toContain("LINKAGE FAILED: good-a");
    expect(r.lastRun.linkage).toContain("linkage repair timed out");
    expect(r.lastRun.failed).toEqual(["timeout:brew"]);
  });
  test("a timeout in the second linkage test keeps what was done: reinstalled, not repaired, noted", async () => {
    const r = await run({ linkage: [BAD("good-a"), ""], linkageTimesOutOn: 2 });
    expect(reinstalls(r.calls)).toEqual([REINSTALL("good-a")]);
    expect(r.lastRun.linkage).toContain("LINKAGE FAILED: good-a");
    expect(r.lastRun.linkage).toContain("linkage repair timed out");
  });
  test("the second test names only what is still broken: the others count as repaired", async () => {
    const r = await run({ names: ["a", "b"], linkage: [BAD("a", "b"), BAD("b")] });
    expect(r.lastRun.linkage).toContain("LINKAGE FAILED: b; repaired by reinstall: a");
  });
  test("a second test that fails and names nothing is 'names unknown': none counts as repaired", async () => {
    const r = await run({ names: ["a", "b"], linkage: [BAD("a", "b"), "boom\n"] });
    expect(r.lastRun.linkage).toContain("LINKAGE FAILED: a b");
    expect(r.lastRun.linkage).toContain("linkage test failed, names unknown");
    expect(r.lastRun.linkage).not.toContain("repaired by reinstall");
  });
  test("with the time box open the rest are not tried, and are not FAILED entries", async () => {
    const r = await run({ names: ["a", "b", "c"], linkage: [BAD("a", "b", "c"), ""], timeout: [REINSTALL("a"), REINSTALL("b")] });
    expect(reinstalls(r.calls)).toEqual([REINSTALL("a"), REINSTALL("b")]);
    expect(r.lastRun.linkage).toContain("not tried (time box): c");
    expect(r.lastRun.failed).toEqual(["reinstall:a", "reinstall:b"]);
  });
  test("a dependency that is not installed holds the formula (the rebuild would install it unreviewed), even with nothing outdated", async () => {
    const r = await run({ names: ["a", "b"], linkage: [BAD("a", "b"), ""], script: { deps: { a: "acme/tools/libfoo\n", b: "zlib\n" } }, installed: ["zlib"] });
    expect(reinstalls(r.calls)).toEqual([REINSTALL("b")]);
    expect(r.lastRun.linkage).toContain("missing dependency, held: a needs libfoo");
  });
  test("a missing build dependency of the stable formula still holds", async () => {
    const r = await run({ names: ["a"], linkage: [BAD("a")], script: { buildDeps: { a: ["pkgconf"] } } });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.lastRun.linkage).toContain("missing dependency, held: a needs pkgconf");
  });
  test("what a stable build never installs does not hold: the HEAD-only and optional dependencies are not asked for (the jq case)", async () => {
    // `brew deps --formula --include-build jq` prints autoconf automake libtool m4 oniguruma; the stable formula needs oniguruma only.
    const r = await run({ names: ["jq"], linkage: [BAD("jq"), ""], installed: ["oniguruma"], script: { deps: { jq: "oniguruma\n" }, buildDeps: { jq: [] } } });
    expect(reinstalls(r.calls)).toEqual([REINSTALL("jq")]);
    expect(r.calls.some((c) => c.includes("--include-build") || c.includes("--include-optional"))).toBe(false);
    expect(r.lastRun.linkage).toBe("linkage repaired by reinstall: jq");
  });
  test("an implicit dependency (unpacking the source, zstd) that is not installed holds the formula", async () => {
    const r = await run({ names: ["a"], linkage: [BAD("a")], script: { implicitDeps: { a: "zstd\n" } } });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.lastRun.linkage).toContain("missing dependency, held: a needs zstd");
  });
  test("a build dependency that is current but whose own runtime dependency is outdated holds the formula (cairo, meson, python)", async () => {
    const outdated = { formulas: "openssl@3", verbose: "openssl@3 (3.6.3) < 4.0.0", formulaTaps: { "openssl@3": "homebrew/core" } };
    const r = await run({ names: ["x"], linkage: [BAD("x")], installed: ["meson", "openssl@3"], script: { ...outdated, buildDeps: { x: ["meson"] }, deps: { meson: "openssl@3\n" } } });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.text).toContain("linkage: x not reinstalled (it depends on openssl@3, which is outdated)");
  });
  test("a build dependency's own runtime dependency that is not installed holds it", async () => {
    const r = await run({ names: ["x"], linkage: [BAD("x")], installed: ["meson"], script: { buildDeps: { x: ["meson"] }, deps: { meson: "libz\n" } } });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.lastRun.linkage).toContain("missing dependency, held: x needs libz");
    expect(r.calls).toContain("brew deps --formula --full-name --include-implicit meson");
  });
  test("a build dependency declared by an alias resolves to the installed formula it names: not held", async () => {
    const r = await run({ names: ["x"], linkage: [BAD("x"), ""], installed: ["pkgconf"], script: { buildDeps: { x: ["pkg-config"] }, aliases: { "pkg-config": "pkgconf" } } });
    expect(reinstalls(r.calls)).toEqual([REINSTALL("x")]);
    expect(r.calls).toContain("brew info --json=v2 --formula pkg-config");
  });
  test("an alias's runtime dependencies are asked of the canonical formula, not of the alias", async () => {
    const r = await run({ names: ["x"], linkage: [BAD("x")], installed: ["pkgconf"], script: { buildDeps: { x: ["pkg-config"] }, aliases: { "pkg-config": "pkgconf" }, deps: { pkgconf: "libz\n" } } });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.lastRun.linkage).toContain("missing dependency, held: x needs libz");
  });
  test("an info answer without the installed list is a bad shape: held", async () => {
    const r = await run({ names: ["a"], linkage: [BAD("a")], script: { answers: { "brew info --json=v2 --formula a": { rc: 0, out: JSON.stringify({ formulae: [{ name: "a", build_dependencies: [] }] }) } } } });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.text).toContain("linkage: a not reinstalled (its dependencies could not be read)");
  });
  test("more build dependencies than the cap (20) is not checked one by one: held", async () => {
    const many = Array.from({ length: 21 }, (_, i) => `dep${i}`);
    const r = await run({ names: ["a"], linkage: [BAD("a")], installed: many, script: { buildDeps: { a: many } } });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.text).toContain("linkage: a not reinstalled (its dependencies could not be read)");
  });
  test("an optional dependency counts only when the installed keg was built with an option (jq stays unheld)", async () => {
    const script = { deps: { x: "oniguruma\n" }, optionalDeps: { x: "libfoo\n" } };
    const without = await run({ names: ["x"], linkage: [BAD("x"), ""], installed: ["oniguruma"], script });
    expect(reinstalls(without.calls)).toEqual([REINSTALL("x")]);
    expect(without.calls.some((c) => c.includes("--include-optional"))).toBe(false);
    const withOpt = await run({ names: ["x"], linkage: [BAD("x")], installed: ["oniguruma"], script: { ...script, usedOptions: { x: ["--with-libfoo"] } } });
    expect(reinstalls(withOpt.calls)).toEqual([]);
    expect(withOpt.lastRun.linkage).toContain("missing dependency, held: x needs libfoo");
  });
  test("an option on any installed keg, not only the first listed, reads the optional dependencies", async () => {
    const script = { deps: { x: "oniguruma\n" }, optionalDeps: { x: "bar\n" }, installedKegs: { x: [{ used_options: [] }, { used_options: ["--with-bar"] }] } };
    const r = await run({ names: ["x"], linkage: [BAD("x")], installed: ["oniguruma"], script });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.lastRun.linkage).toContain("missing dependency, held: x needs bar");
  });
  test.each([
    ["a null keg entry", [null]],
    ["used_options null", [{ used_options: null }]],
    ["used_options missing", [{}]],
    ["used_options not strings", [{ used_options: [1] }]],
  ])("malformed option metadata (%s) holds the formula: dependencies not read", async (_n, kegs) => {
    const r = await run({ names: ["x"], linkage: [BAD("x")], script: { installedKegs: { x: kegs as unknown[] } } });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.text).toContain("linkage: x not reinstalled (its dependencies could not be read)");
  });
  test("the same bare name in two taps is two formulae: the build dependency is asked by its full name and compared exactly", async () => {
    const script = { buildDeps: { x: ["foo"] }, fullNames: { foo: "tapb/tools/foo" }, deps: { "tapb/tools/foo": "" } };
    const r = await run({ names: ["x"], linkage: [BAD("x")], installed: ["tapa/tools/foo"], script });
    expect(r.calls).toContain("brew deps --formula --full-name --include-implicit tapb/tools/foo");
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.lastRun.linkage).toContain("missing dependency, held: x needs foo");
    const ok = await run({ names: ["x"], linkage: [BAD("x"), ""], installed: ["tapb/tools/foo"], script });
    expect(reinstalls(ok.calls)).toEqual([REINSTALL("x")]);
  });
  describe("uses_from_macos with a since bound", () => {
    const uses = (entries: unknown, bounds?: unknown, macos = "12.6") => ({ macos, usesFromMacos: { x: { entries, bounds } } });
    test("a bounded dependency that is not installed holds the formula: an older macOS would build it unreviewed", async () => {
      const r = await run({ names: ["x"], linkage: [BAD("x")], script: uses(["bzip2"], [{ since: "ventura" }]) });
      expect(reinstalls(r.calls)).toEqual([]);
      expect(r.lastRun.linkage).toContain("missing dependency, held: x needs bzip2");
    });
    test("a bounded dependency named in an object entry (a build tag) counts the same", async () => {
      const r = await run({ names: ["x"], linkage: [BAD("x")], script: uses([{ python: "build" }], [{ since: "sonoma" }]) });
      expect(reinstalls(r.calls)).toEqual([]);
      expect(r.lastRun.linkage).toContain("missing dependency, held: x needs python");
    });
    test("a bounded dependency that is outdated holds the formula", async () => {
      const r = await run({ names: ["x"], linkage: [BAD("x")], installed: ["bzip2"], script: { ...uses(["bzip2"], [{ since: "ventura" }]), formulas: "bzip2", verbose: "bzip2 (1.0) < 1.1", formulaTaps: { bzip2: "homebrew/core" } } });
      expect(reinstalls(r.calls)).toEqual([]);
      expect(r.text).toContain("linkage: x not reinstalled (it depends on bzip2, which is outdated)");
    });
    test("control: an installed, current bounded dependency releases the reinstall", async () => {
      const r = await run({ names: ["x"], linkage: [BAD("x"), ""], installed: ["bzip2"], script: uses(["bzip2"], [{ since: "ventura" }]) });
      expect(reinstalls(r.calls)).toEqual([REINSTALL("x")]);
    });
    test("control: an unbounded uses_from_macos entry is macOS's own and holds nothing", async () => {
      const r = await run({ names: ["x"], linkage: [BAD("x"), ""], script: uses(["zlib", { python: "build" }], [{}, {}]) });
      expect(reinstalls(r.calls)).toEqual([REINSTALL("x")]);
    });
    test("a bound older than the running macOS is macOS's own: a dependency that is not installed does not hold", async () => {
      const r = await run({ names: ["x"], linkage: [BAD("x"), ""], script: uses(["zlib"], [{ since: "catalina" }], "15.1.1") });
      expect(reinstalls(r.calls)).toEqual([REINSTALL("x")]);
    });
    test("a bound equal to the running macOS is macOS's own too (10.x compared by its minor)", async () => {
      const r = await run({ names: ["x"], linkage: [BAD("x"), ""], script: uses(["zlib"], [{ since: "catalina" }], "10.15.7") });
      expect(reinstalls(r.calls)).toEqual([REINSTALL("x")]);
    });
    test("a bound newer than the running macOS holds a dependency that is not installed", async () => {
      const r = await run({ names: ["x"], linkage: [BAD("x")], script: uses(["zlib"], [{ since: "sequoia" }], "14.5") });
      expect(reinstalls(r.calls)).toEqual([]);
      expect(r.lastRun.linkage).toContain("missing dependency, held: x needs zlib");
    });
    test.each([
      ["an unknown release name", "futureos", "15.1.1"],
      ["an Object.prototype name (constructor)", "constructor", "15.1.1"],
      ["an Object.prototype name (__proto__)", "__proto__", "15.1.1"],
      ["an unreadable running macOS", "catalina", ""],
    ])("%s holds: unknown never releases", async (_n, since, macos) => {
      const r = await run({ names: ["x"], linkage: [BAD("x")], script: uses(["zlib"], [{ since }], macos) });
      expect(reinstalls(r.calls)).toEqual([]);
      expect(r.lastRun.linkage).toContain("missing dependency, held: x needs zlib");
    });
    test.each([
      ["a test tag", "test"],
      ["a symbol test tag", ":test"],
      ["a tag list of only test tags", ["test", ":test"]],
    ])("a test-only entry (%s) adds nothing: a source reinstall never installs it", async (_n, tag) => {
      const r = await run({ names: ["x"], linkage: [BAD("x"), ""], script: uses([{ foo: tag }], [{ since: "sonoma" }], "12.6") });
      expect(reinstalls(r.calls)).toEqual([REINSTALL("x")]);
    });
    test("a tag list that also names build is needed at build time: it stays in the set and holds", async () => {
      const r = await run({ names: ["x"], linkage: [BAD("x")], script: uses([{ foo: [":build", ":test"] }], [{ since: "sonoma" }], "12.6") });
      expect(reinstalls(r.calls)).toEqual([]);
      expect(r.lastRun.linkage).toContain("missing dependency, held: x needs foo");
    });
    test("control: an empty tag list is not test-only: it stays in the set and holds", async () => {
      const r = await run({ names: ["x"], linkage: [BAD("x")], script: uses([{ foo: [] }], [{ since: "sonoma" }], "12.6") });
      expect(reinstalls(r.calls)).toEqual([]);
    });
    test("control: an unknown tag on a bounded entry stays in the set and holds", async () => {
      const r = await run({ names: ["x"], linkage: [BAD("x")], script: uses([{ foo: "mystery" }], [{ since: "sonoma" }], "12.6") });
      expect(reinstalls(r.calls)).toEqual([]);
      expect(r.lastRun.linkage).toContain("missing dependency, held: x needs foo");
    });
    test("malformed uses_from_macos metadata holds the formula: dependencies not read", async () => {
      for (const sc of [uses("zlib", []), uses([1], [{}]), uses(["bzip2"], "ventura"), uses(["bzip2"], [null]), uses(["bzip2"], [{ since: "" }])]) {
        const r = await run({ names: ["x"], linkage: [BAD("x")], script: sc });
        expect(reinstalls(r.calls)).toEqual([]);
        expect(r.text).toContain("linkage: x not reinstalled (its dependencies could not be read)");
      }
    });
  });
  test("a bare dependency name is a core formula: the same name from another tap does not stand in for it", async () => {
    const r = await run({ names: ["x"], linkage: [BAD("x")], installed: ["othertap/tools/foo"], script: { deps: { x: "foo\n" } } });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.lastRun.linkage).toContain("missing dependency, held: x needs foo");
    const ok = await run({ names: ["x"], linkage: [BAD("x"), ""], installed: ["foo"], script: { deps: { x: "foo\n" } } });
    expect(reinstalls(ok.calls)).toEqual([REINSTALL("x")]);
  });
  test("a build dependency whose own query fails holds the formula (fail closed)", async () => {
    const r = await run({ names: ["x"], linkage: [BAD("x")], installed: ["meson"], script: { buildDeps: { x: ["meson"] }, rc: { "brew deps --formula --full-name --include-implicit meson": 1 } } });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.text).toContain("linkage: x not reinstalled (its dependencies could not be read)");
  });
  test("build dependencies that cannot be read (the info query fails) hold it, fail closed", async () => {
    const r = await run({ names: ["a"], linkage: [BAD("a")], script: { rc: { "brew info --json=v2 --formula a": 1 } } });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.text).toContain("linkage: a not reinstalled (its dependencies could not be read)");
  });
  test("a release-checked dependency that is not installed holds it too", async () => {
    const r = await run({ names: ["a"], linkage: [BAD("a")], script: { deps: { a: "gate\n" } }, cfg: { releaseChecks: [{ formula: "gate", command: ["/opt/gate.test/run"], retries: 1, timeoutSec: 900, before: [], after: [] }] } });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.lastRun.linkage).toContain("missing dependency, held: a needs gate");
  });
  test("the dependency query is formulae only", async () => {
    const r = await run({ names: ["a"], linkage: [BAD("a"), ""] });
    expect(r.calls).toContain("brew deps --formula --full-name --include-implicit a");
    expect(r.calls).toContain("brew info --json=v2 --formula a");
  });
  test("a pins.json whose brew section is not an object reinstalls nothing", async () => {
    const r = await run({ linkage: [BAD("good-a")], script: { pinFiles: [{ repo: "example-repo", path: "/repos.test/example-repo/pins.json", text: '{"brew":["good-a"]}' }] } });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.text).toContain('"brew" is not an object, holds nothing — nothing is reinstalled');
  });
  test("the time box counts reinstalls in a row: one that runs to its end resets it", async () => {
    const r = await run({ names: ["a", "b", "c", "d"], linkage: [BAD("a", "b", "c", "d"), ""], timeout: [REINSTALL("a"), REINSTALL("c")] });
    expect(reinstalls(r.calls)).toEqual([REINSTALL("a"), REINSTALL("b"), REINSTALL("c"), REINSTALL("d")]);
    expect(r.lastRun.linkage).not.toContain("not tried");
  });
  test("the upgrade phase's last timeout does not count: one reinstall timeout then the rest still run", async () => {
    const r = await run({ names: ["a", "b"], linkage: [BAD("a", "b"), ""], script: { formulas: "z", verbose: "z (1.0) < 1.1", formulaTaps: { z: "homebrew/core" } }, timeout: ["brew upgrade z", REINSTALL("a")] });
    expect(reinstalls(r.calls)).toEqual([REINSTALL("a"), REINSTALL("b")]);
  });
  test("a stopping run starts no reinstall: not tried (stopped), not FAILED, nothing repaired", async () => {
    const r = await run({ linkage: [BAD("good-a")], stopping: () => true });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.lastRun.linkage).toContain("not tried (stopped): good-a");
    expect(r.lastRun.linkage).toContain("linkage repair interrupted");
    expect(r.lastRun.failed).toEqual([]);
  });
  test("a reinstall that never started (stop) is not a FAILED entry", async () => {
    const r = await run({ linkage: [BAD("good-a")], script: { answers: { [REINSTALL("good-a")]: { rc: 143, out: "", err: "oupdate is stopping: not started" } } } });
    expect(r.lastRun.failed).toEqual([]);
    expect(r.lastRun.linkage).toContain("not tried (stopped): good-a");
  });
  test("a second test killed by a signal is 'interrupted': none is claimed repaired", async () => {
    const r = await run({ linkage: [BAD("good-a")], secondRc: 143 });
    expect(r.lastRun.linkage).toContain("linkage repair interrupted");
    expect(r.lastRun.linkage).not.toContain("repaired by reinstall");
  });
  test("an installed list that cannot be read (the repair's own read) reinstalls nothing", async () => {
    const r = await run({ linkage: [BAD("good-a")], secondListRc: 1 });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.text).toContain("linkage: brew list --formula failed (rc 1) — nothing is reinstalled");
  });
  test("a name that could be an option is not reinstalled", async () => {
    const r = await run({ names: ["-x"], linkage: [BAD("-x")] });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.text).toContain("linkage: -x not reinstalled (not a formula name)");
  });
  test("a dry run reinstalls nothing and says what it would do", async () => {
    const r = await run({ names: ["a", "b"], linkage: [BAD("a", "b")], dryRun: true, script: { pinned: "b" } });
    expect(reinstalls(r.calls)).toEqual([]);
    expect(r.log).toContain("dry-run: would reinstall --build-from-source: a");
    expect(r.lastRun).toBeUndefined();
  });
});
