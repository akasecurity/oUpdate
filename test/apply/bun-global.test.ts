// The bun globals lane (bun-global.ts): inventory from the global package.json and `bun pm ls -g`, the latest from the
// npm registry, then the npm lane's own review and verify path with `bun add -g <name>@<version>` as the install.
import { describe, expect, test } from "bun:test";
import type { Exec } from "../../src/apply/exec.ts";
import { bunGlobalSection, lockVersion, parseBunLs, type BunGlobalOptions } from "../../src/apply/bun-global.ts";
import type { NpmRun } from "../../src/apply/npm.ts";
import { applyHost, fakeHost, fakeTypeB, testConfig } from "./host-fixture.ts";
import { scripted } from "./helpers.ts";

const APPROVE = "APPROVE\nno attack indicators found";
const DIR = "/home.test/.bun/install/global";
const PKG = JSON.stringify({ dependencies: { "@example/cli": "^0.166.0", plain: "^1.0.0" } });
const LS = (cli = "0.166.0", plain = "1.0.0") => `${DIR} node_modules (5 installed)\n├── @example/cli@${cli}\n└── plain@${plain}\n`;

function host(o: { pkg?: string; dir?: string; ls?: string[]; lsRc?: number; latest?: Record<string, string | undefined>; addRc?: number; lands?: Record<string, string>; scripts?: string; review?: string; lockIntegrity?: string; budgetMs?: number; integrity?: Record<string, string>; viewRc?: number; viewErr?: string; noLock?: boolean; lock?: string; scriptsRc?: number; newDeps?: string; days?: number; daysNote?: string; nested?: Record<string, string>; nestedIntegrity?: string; lockLines?: string[]; dep?: string; readFresh?: boolean; failLockRead?: number; scriptsFor?: Record<string, string> } = {}) {
  const calls: string[] = [];
  const ls = [...(o.ls ?? [LS(), LS("0.174.0", "1.0.0")])];
  // bun.lock follows the tree bun last printed: one top-level entry per package with its integrity.
  let lastLs = "";
  // Entries by lock key: a nested one is "<parent>/<name>", a hoisted one is "<name>"; the package of an entry is the last name of its key, a scoped one
  // (@scope/name) included. A nested entry's integrity is the registry's default unless nestedIntegrity says otherwise; lockLines are added as they are.
  const keyName = (k: string) => k.match(/(@[^/]+\/)?[^/]+$/)![0];
  const lock = () => [...parseBunLs(lastLs)].map(([n, v]) => `    "${n}": ["${n}@${v}", "", {}, "${o.lockIntegrity ?? "sha512-good"}"],`).concat(Object.entries(o.nested ?? {}).map(([k, v]) => `    "${k}": ["${keyName(k)}@${v}", "", {}, "${o.nestedIntegrity ?? "sha512-good"}"],`), o.lockLines ?? []).join("\n");
  const dep = o.dep ?? "fresh";
  const exec: Exec = async (argv) => {
    const line = argv.join(" ");
    calls.push(line);
    if (line === "bun pm ls -g") {
      lastLs = o.lsRc ? "" : ls.length > 1 ? ls.shift()! : ls[0]!;
      return { rc: o.lsRc ?? 0, out: lastLs, err: o.lsRc === 127 ? "not found" : "" };
    }
    if (argv[0] === "bun" && argv[1] === "add") {
      if (o.lands) ls.splice(0, ls.length, LS(o.lands["@example/cli"] ?? "0.166.0"));
      return { rc: o.addRc ?? 0, out: "", err: "" };
    }
    if (argv[1] === "view" && argv[3] === "scripts" && o.scriptsFor) return { rc: 0, out: o.scriptsFor[argv[2]!.replace(/(?!^)@[^@]*$/, "")] ?? "", err: "" };
    if (argv[1] === "view" && argv[3] === "scripts") return { rc: o.scriptsRc ?? 0, out: o.scripts ?? "", err: "" };
    if (argv[1] === "view" && argv[3] === "dependencies" && o.newDeps && argv[2] === "@example/cli@0.174.0") return { rc: 0, out: o.newDeps, err: "" };
    if (argv[1] === "install" && argv.includes("--dry-run") && o.newDeps) return { rc: 0, out: JSON.stringify({ add: [{ name: dep, version: "1.2.0", path: `/g/lib/node_modules/@example/cli/node_modules/${dep}` }], change: [] }), err: "" };
    if (argv[1] === "view" && argv[3] === "dist.tarball") return { rc: 0, out: `https://registry.npmjs.org/${argv[2]!.replace(/@[^@]*$/, "")}/-/x.tgz\n`, err: "" };
    // The registry's integrity is keyed by name@version, else by version: a read of the wrong version gets another value. "" is an answer with no integrity.
    if (argv[1] === "view" && argv[3] === "dist.integrity") return o.viewRc ? { rc: o.viewRc, out: "", err: o.viewErr ?? "E503" } : { rc: 0, out: `${o.integrity?.[argv[2]!] ?? o.integrity?.[argv[2]!.replace(/^.*@/, "")] ?? "sha512-good"}\n`, err: "" };
    if (argv[1] === "view") return { rc: 0, out: "", err: "" };
    return { rc: 0, out: "", err: "" };
  };
  const notices: string[] = [];
  const records: unknown[] = [];
  const reads: string[] = [];
  const into: NpmRun = { log: [], pending: [], upgraded: [], failed: [], held: [], errored: false };
  const latest = o.latest ?? { "@example/cli": "0.174.0", plain: "1.0.0" };
  const dir = o.dir ?? DIR;
  const opts = (dryRun: boolean): BunGlobalOptions => ({
    bun: "bun", npm: "npm", host: "hosta", registry: "https://registry.npmjs.org", dryRun,
    readText: async (p) => (p.endsWith("/bun.lock") && reads.push(p), p === `${dir}/package.json` ? (o.pkg === undefined ? PKG : o.pkg || undefined) : p === `${dir}/bun.lock` && !o.noLock && reads.length !== o.failLockRead ? (o.lock ?? lock()) : undefined),
    latest: async (n) => latest[n],
    notify: (t) => void notices.push(t),
    trackStuck: () => [],
    record: async (e) => void records.push(...e),
    ...(o.budgetMs !== undefined ? { reviewBudgetMs: o.budgetMs } : {}),
    ...(o.readFresh ? { newDep: async (name: string, version: string) => ({ kind: "scannable" as const, version, files: 3, paths: [`${name}/index.js`], parts: [] }) } : {}),
    ...(o.days !== undefined ? { newDepDays: o.days } : {}),
    ...(o.daysNote !== undefined ? { newDepDaysNote: o.daysNote } : {}),
    into,
  });
  // Under a budget the reviewer runs out whatever time the call is given, then fails, as a stalled upstream does.
  const r = o.budgetMs === undefined
    ? { name: "test", review: async () => o.review ?? APPROVE }
    : { name: "test", review: async (_p: string, c?: { timeoutMs?: number }) => { await Bun.sleep((c?.timeoutMs ?? 0) + 5); throw new Error("capped"); } };
  return { calls, notices, records, reads, into, go: (dryRun = false) => bunGlobalSection(exec, r, opts(dryRun)) };
}

describe("parseBunLs", () => {
  test("reads plain and scoped names with their versions from the tree lines", () => {
    // Fails on: the name@version split in parseBunLs (the last "@"): a scoped name cut at its first "@".
    expect([...parseBunLs(LS())]).toEqual([["@example/cli", "0.166.0"], ["plain", "1.0.0"]]);
  });
});

describe("lockVersion", () => {
  const LOCK = ['    "@example/cli": ["@example/cli@0.174.0", "", {}, "sha512-a"],', '    "@example/cli/fresh": ["fresh@1.2.0", "", {}, "sha512-b"],', '    "fresh": ["fresh@1.9.0", "", {}, "sha512-c"],', '    "@scope/dep": ["@scope/dep@2.0.0", "", {}, "sha512-d"],'].join("\n");
  test("reads the version of a nested key, a hoisted key and a scoped name, and nothing for a key that is not there", () => {
    // Fails on: the key and name match in lockVersion (bun-global.ts): a nested copy was read as the hoisted one, or a scoped name was cut.
    expect(lockVersion(LOCK, "@example/cli/fresh", "fresh")).toBe("1.2.0");
    expect(lockVersion(LOCK, "fresh", "fresh")).toBe("1.9.0");
    expect(lockVersion(LOCK, "@scope/dep", "@scope/dep")).toBe("2.0.0");
    expect(lockVersion(LOCK, "plain/fresh", "fresh")).toBeUndefined();
    expect(lockVersion(LOCK, "fres", "fres")).toBeUndefined();
  });
});

describe("the nested dependency read-back (OUP-609)", () => {
  const NEW = JSON.stringify({ dependencies: { fresh: "^1.0.0" } });
  const base = { newDeps: NEW, readFresh: true, lands: { "@example/cli": "0.174.0" } };
  const go = async (o: Parameters<typeof host>[0]) => {
    const h = host({ ...base, ...o });
    return { h, s: await h.go() };
  };
  test("the added dependency the review read is what bun's lock resolves under the parent: upgraded, no flag", async () => {
    // Fails on: the nested read-back not running or flagging a match (bun-global.ts, npm.ts).
    const { h, s } = await go({ nested: { "@example/cli/fresh": "1.2.0" } });
    expect(h.calls.filter((c) => c.startsWith("bun add"))).toHaveLength(1);
    expect(s.status).toBe("upgraded: @example/cli");
    expect(h.into.failed).toEqual([]);
  });
  test("a nested version that differs from the one read is FLAGGED like the npm lane's", async () => {
    // Fails on: the compare (bun-global.ts): bun's own resolver picked another version and nothing said so.
    const { h, s } = await go({ nested: { "@example/cli/fresh": "1.3.0" } });
    expect(s.status).toMatch(/FLAGGED — @example\/cli installed fresh 1\.3\.0, read 1\.2\.0/);
    expect(h.into.failed).toEqual(["@example/cli"]);
    expect(h.notices.join("\n")).toContain("fresh 1.3.0");
  });
  test("a dependency hoisted to the top of the lock is the parent's when no nested entry exists; a hoisted version that differs is FLAGGED", async () => {
    // Fails on: the hoisted fallback (bun-global.ts): a dependency bun hoisted was reported as missing, or its version was not compared.
    expect((await go({ nested: { fresh: "1.2.0" } })).s.status).toBe("upgraded: @example/cli");
    expect((await go({ nested: { fresh: "1.3.0" } })).s.status).toMatch(/FLAGGED — @example\/cli installed fresh 1\.3\.0, read 1\.2\.0/);
  });
  test("the nested entry wins over a hoisted one: the parent's own copy is what is compared", async () => {
    // Fails on: the nested level being ignored (bun-global.ts): a matching hoisted copy hid a different one under the parent.
    const { s } = await go({ nested: { fresh: "1.2.0", "@example/cli/fresh": "1.3.0" } });
    expect(s.status).toMatch(/FLAGGED — @example\/cli installed fresh 1\.3\.0, read 1\.2\.0/);
    const { s: ok } = await go({ nested: { fresh: "1.3.0", "@example/cli/fresh": "1.2.0" } });
    expect(ok.status).toBe("upgraded: @example/cli");
  });
  test("another package's nested copy is not the parent's: it is read as not found under the parent", async () => {
    // Fails on: the parent in the key (bun-global.ts): plain's own fresh 1.2.0 stood for the parent's.
    const { s } = await go({ nested: { "plain/fresh": "1.2.0" } });
    expect(s.status).toMatch(/FLAGGED — @example\/cli installed fresh unknown, read 1\.2\.0/);
  });
  test("a dependency the lock does not list, and a lock that cannot be read, are FLAGGED as unknown", async () => {
    // Fails on: an unread lock or entry passing as a match (bun-global.ts): the fail-closed side of the npm lane's depsOff.
    expect((await go({})).s.status).toMatch(/FLAGGED — @example\/cli installed fresh unknown, read 1\.2\.0/);
    // With no lock the installed-bytes check already fails first (the lock is what it reads): still FLAGGED, never upgraded.
    // One lock read that fails, whichever it is (the test does not lean on the order of the lane's reads): the run is never a clean pass, and the read that
    // is the nested read-back's own gives its dependencies as unknown, not matched.
    const whole = await go({ nested: { "@example/cli/fresh": "1.2.0" } });
    expect(whole.s.status).toBe("upgraded: @example/cli");
    const statuses: string[] = [];
    for (let k = 1; k <= whole.h.reads.length; k++) statuses.push((await go({ nested: { "@example/cli/fresh": "1.2.0" }, failLockRead: k })).s.status);
    for (const st of statuses) expect(st).not.toBe("upgraded: @example/cli");
    expect(statuses.filter((st) => /FLAGGED — @example\/cli installed fresh unknown, read 1\.2\.0/.test(st))).toHaveLength(1);
    const none = await go({ noLock: true });
    expect(none.s.status).toMatch(/FLAGGED — @example\/cli installed 0\.174\.0 \(bun\.lock integrity unread/);
    expect(none.h.into.failed).toEqual(["@example/cli"]);
  });
  test("a package with no added dependency read is not compared at all (no lock read for it, no flag)", async () => {
    // Fails on: the nested read running with nothing read (bun-global.ts): an update with no added dependency was flagged.
    const h = host({ lands: { "@example/cli": "0.174.0" } });
    const s = await h.go();
    expect(s.status).toBe("upgraded: @example/cli");
    // The same update with a dependency read reads the lock once more: that read is the read-back, and the run with nothing read makes none.
    const { h: withDep } = await go({ nested: { "@example/cli/fresh": "1.2.0" } });
    expect(withDep.reads.length).toBe(h.reads.length + 1);
    expect(h.calls.filter((c) => c.startsWith("npm view fresh@"))).toEqual([]);
  });
  test("a scoped dependency nested under a scoped parent is read under its whole name", async () => {
    // Fails on: a scoped name cut at its last "/" in the key or the entry (bun-global.ts): @scope/fresh was not found under @example/cli.
    const scoped = { dep: "@scope/fresh", newDeps: JSON.stringify({ dependencies: { "@scope/fresh": "^1.0.0" } }) };
    expect((await go({ ...scoped, nested: { "@example/cli/@scope/fresh": "1.2.0" } })).s.status).toBe("upgraded: @example/cli");
    expect((await go({ ...scoped, nested: { "@example/cli/@scope/fresh": "1.3.0", "@scope/fresh": "1.2.0" } })).s.status).toMatch(/FLAGGED — @example\/cli installed @scope\/fresh 1\.3\.0, read 1\.2\.0/);
  });
  test("a nested entry that is there but not of a shape the reader knows is unknown: the hoisted copy does not stand in for it", async () => {
    // Fails on: the hoisted fallback when the nested key is present but unread (bun-global.ts): an aliased copy under the parent (other@1.3.0) passed on a matching hoisted fresh.
    const { h, s } = await go({ nested: { fresh: "1.2.0" }, lockLines: ['    "@example/cli/fresh": ["other@1.3.0", "", {}, "sha512-good"],'] });
    expect(s.status).toMatch(/FLAGGED — @example\/cli installed fresh unknown, read 1\.2\.0/);
    expect(h.into.failed).toEqual(["@example/cli"]);
  });
  test("the dependency's bun.lock integrity is compared with the registry's for the version read: other bytes are FLAGGED", async () => {
    // Fails on: only the version being compared (bun-global.ts): bun.lock recorded other bytes for fresh 1.2.0 and nothing said so.
    const bad = await go({ nested: { "@example/cli/fresh": "1.2.0" }, nestedIntegrity: "sha512-other" });
    expect(bad.s.status).toMatch(/FLAGGED — @example\/cli installed fresh 1\.2\.0 \(bun\.lock integrity sha512-other, the registry's sha512-good\), read 1\.2\.0/);
    expect(bad.h.into.failed).toEqual(["@example/cli"]);
    expect(bad.h.calls).toContain("npm view fresh@1.2.0 dist.integrity --registry=https://registry.npmjs.org");
    // The hoisted copy's integrity is compared the same way.
    expect((await go({ nested: { fresh: "1.2.0" }, nestedIntegrity: "sha512-other" })).s.status).toMatch(/installed fresh 1\.2\.0 \(bun\.lock integrity sha512-other/);
  });
  test("a dependency integrity that cannot be read on either side is FLAGGED as unread, never a match", async () => {
    // Fails on: an unread integrity passing (bun-global.ts): the parent's own check fails closed, so the dependency's does too.
    const noReg = await go({ nested: { "@example/cli/fresh": "1.2.0" }, integrity: { "fresh@1.2.0": "" } });
    expect(noReg.s.status).toMatch(/installed fresh 1\.2\.0 \(bun\.lock integrity sha512-good, the registry's unread\), read 1\.2\.0/);
    const noLock = await go({ lockLines: ['    "@example/cli/fresh": ["fresh@1.2.0", "", {}],'] });
    expect(noLock.s.status).toMatch(/installed fresh 1\.2\.0 \(bun\.lock integrity unread, the registry's sha512-good\), read 1\.2\.0/);
  });
});

describe("bunGlobalSection", () => {
  test("an update that adds a dependency has it read through the npm view (the lane wires the reader)", async () => {
    // Fails on: the newDep option in bun-global.ts: the added dependency was only shown, never read.
    const h = host({ newDeps: JSON.stringify({ dependencies: { fresh: "^1.0.0" } }) });
    const s = await h.go();
    expect(h.calls).toContain("npm install -g --dry-run --json --ignore-scripts -- @example/cli@0.174.0");
    expect(h.calls).toContain("npm view --json -- fresh@1.2.0 version dist.tarball dist.integrity");
    expect(h.calls).toContain("npm view --json -- fresh@1.2.0 version dist.tarball dist.integrity");
    expect(s.status).toMatch(/FLAGGED.*added dependency fresh@1\.2\.0/);
    expect(h.calls.filter((c) => c.startsWith("bun add"))).toEqual([]);
  });

  test("the config's days and its note reach the shared lane's log", async () => {
    // Fails on: newDepDays / newDepDaysNote not passed from bunGlobalSection to npmSection (bun-global.ts).
    const s = await host({ days: 12, daysNote: "apply.npmNewDependencyDays must be a whole number: using the default 7" }).go(true);
    expect(s.log).toContain("  bun: an added dependency that cannot be read waits 12 days after its version was published (apply.npmNewDependencyDays)");
    expect(s.log).toContain("  bun: apply.npmNewDependencyDays must be a whole number: using the default 7");
  });

  test("a dry run lists what is outdated against the registry, records it, and installs nothing", async () => {
    // Fails on: the semver order check in bunOutdated: a current package listed as outdated, or a newer one missed.
    const h = host();
    const s = await h.go(true);
    expect(s.status).toBe("dry-run OK");
    expect(s.log).toContain("dry-run: would upgrade: @example/cli");
    expect(h.records).toEqual([{ manager: "bun", name: "@example/cli", from: "0.166.0", to: "0.174.0" }]);
    expect(h.calls.filter((c) => c.startsWith("bun add"))).toEqual([]);
  });

  test("an approved update installs the reviewed version with bun add -g and verifies it in the tree", async () => {
    // Fails on: the backend install argv in bunGlobalSection: npm would install into npm's globals, not bun's.
    const h = host();
    const s = await h.go();
    expect(s.status).toBe("upgraded: @example/cli");
    // Fails on: the --registry flag: bun would install from its own registry config, not the one the review read.
    expect(h.calls).toContain("bun add -g --registry=https://registry.npmjs.org @example/cli@0.174.0");
    // The review reads the registry the npm lane reads: the new version's scripts.
    expect(h.calls).toContain("npm view @example/cli@0.174.0 scripts --json");
    expect(h.calls.filter((c) => c.startsWith("npm install"))).toEqual([]);
  });

  test("a version that lands off the reviewed one is FLAGGED", async () => {
    // Fails on: the installed() check after the install: an unreviewed version kept as upgraded.
    const h = host({ lands: { "@example/cli": "0.175.0" } });
    const s = await h.go();
    expect(s.status).toContain("FLAGGED — @example/cli installed 0.175.0, reviewed 0.174.0");
  });

  test("a version bun cannot order, installed or from the registry, is a said failed read and never a throw out of the lane", async () => {
    // Fails on: Bun.semver.order called bare in the outdated pass: an unparseable version threw out of the whole lane.
    const installed = await host({ ls: [LS("not-a-version", "1.0.0")] }).go();
    expect(installed.status).toContain("bun globals query failed (@example/cli: installed version not-a-version is not a semantic version");
    const h = host({ latest: { "@example/cli": "garbage", plain: "1.0.0" } });
    const registry = await h.go();
    expect(registry.status).toContain("bun globals query failed (@example/cli: registry version garbage is not a semantic version");
    expect(h.calls.filter((c) => c.startsWith("bun add"))).toEqual([]);
  });

  test("a version bun cannot order does not end the pass: a later package's held mismatch is still FLAGGED", async () => {
    // Fails on: the catch of Bun.semver.order in outdated() (bun-global.ts, after c46c6cd5): if that failed read returned
    // instead of continuing, every package after it went unchecked — a held mismatch there stayed unreported every run.
    // The no-latest and not-in-tree branches have this pin already; the semver catch is what c46c6cd5 changed.
    const installed = host({ ls: [LS("not-a-version", "1.0.0")], integrity: { "1.0.0": "sha512-registry" } });
    expect((await installed.go()).status).toBe("ERROR — bun globals query failed (@example/cli: installed version not-a-version is not a semantic version); FLAGGED — plain installed 1.0.0 (bun.lock integrity sha512-good, the registry's sha512-registry)");
    expect(installed.into.failed).toEqual(["plain"]);
    const registry = host({ latest: { "@example/cli": "garbage", plain: "1.0.0" }, integrity: { "1.0.0": "sha512-registry" } });
    expect((await registry.go()).status).toBe("ERROR — bun globals query failed (@example/cli: registry version garbage is not a semantic version); FLAGGED — plain installed 1.0.0 (bun.lock integrity sha512-good, the registry's sha512-registry)");
  });

  test("a FLAG holds the batch: nothing is installed", async () => {
    // Fails on: the review verdict check before the install loop.
    const h = host({ review: "FLAG\npostinstall curl | sh" });
    const s = await h.go();
    expect(s.status).toStartWith("FLAGGED");
    expect(h.calls.filter((c) => c.startsWith("bun add"))).toEqual([]);
  });

  test("no bun binary is not managed here, not an error", async () => {
    // Fails on: the rc 127 branch of bunOutdated: a host with no bun would fail every run.
    const h = host({ lsRc: 127 });
    const s = await h.go();
    expect(s.status).toBe("not managed here (bun not found)");
    expect(s.errored).toBe(false);
  });

  test("an empty global tree with no package.json is nothing to update", async () => {
    // Fails on: the empty-tree branch of bunOutdated: no bun globals read as a failed query.
    const h = host({ pkg: "", ls: [`${DIR} node_modules (0 installed)\n`] });
    expect((await h.go()).status).toBe("nothing to update");
  });

  test("a tree that lists packages with no package.json beside it is a failed query, not nothing to update", async () => {
    // Fails on: the missing-file branch of bunOutdated: an outdated global went unseen and its freshness entry was cleared.
    const s = await host({ pkg: "" }).go();
    expect(s.status).toBe(`ERROR — bun globals query failed (${DIR}/package.json is missing, while bun pm ls -g lists 2 packages)`);
    expect(s.errored).toBe(true);
  });

  test("package.json is read from the global directory bun itself names, not one derived from BUN_INSTALL", async () => {
    // Fails on: the directory taken from the bun pm ls -g header: a bunfig globalDir or another BUN_INSTALL read the wrong file.
    const other = "/custom.test/bun-global";
    const ls = (cli: string) => `${other} node_modules (5 installed)\n├── @example/cli@${cli}\n└── plain@1.0.0\n`;
    const s = await host({ dir: other, ls: [ls("0.166.0"), ls("0.174.0")] }).go();
    expect(s.status).toBe("upgraded: @example/cli");
  });

  test("an install whose bytes differ from the reviewed version's in the registry is FLAGGED", async () => {
    // Fails on: the integrity check in installed(): a scoped registry served other bytes under the reviewed version.
    const s = await host({ lockIntegrity: "sha512-other" }).go();
    expect(s.status).toContain("FLAGGED — @example/cli installed 0.174.0 (bun.lock integrity sha512-other, the registry's sha512-good), reviewed 0.174.0");
  });

  test("the integrity read asks the installed version, from the registry the review read", async () => {
    // Fails on: the version in the npm view argv of installed() (bun-global.ts): another version's integrity was compared; and on --registry: npm's own config was read, not the reviewed registry.
    const h = host({ integrity: { "0.166.0": "sha512-old", "0.174.0": "sha512-good" } });
    const s = await h.go();
    expect(s.status).toBe("upgraded: @example/cli");
    expect(h.calls).toContain("npm view @example/cli@0.174.0 dist.integrity --registry=https://registry.npmjs.org");
  });

  test("a registry integrity that cannot be read is FLAGGED as unread, never taken as a match", async () => {
    // Fails on: the `want` read in installed() (bun-global.ts): a failed npm view was taken as a match.
    const s = await host({ viewRc: 1 }).go();
    expect(s.status).toContain("FLAGGED — @example/cli installed 0.174.0 (bun.lock integrity sha512-good, the registry's unread), reviewed 0.174.0");
  });

  test("a host with only bun.lockb has no integrity to read: an upgrade is FLAGGED as unread, a current package is left alone", async () => {
    // Fails on: the lock read in installed() (bun-global.ts): an unread lock was taken as a match; and on the `got && want` guard of the current-package check: a host with only bun.lockb was flagged every run.
    const up = await host({ noLock: true }).go();
    expect(up.status).toContain("FLAGGED — @example/cli installed 0.174.0 (bun.lock integrity unread, the registry's sha512-good), reviewed 0.174.0");
    const current = await host({ noLock: true, ls: [LS("0.174.0")] }).go(true);
    expect(current.status).toBe("nothing to update; flag: bun.lock could not be read, integrity of current packages not checked");
  });

  test("a current package whose bytes differ from the registry's is FLAGGED every run, with a notice, and never reviewed or reinstalled", async () => {
    // Fails on: the hold of a current package in outdated() (bun-global.ts): it was added as from == to, reviewed, reinstalled over the evidence and reported "upgraded".
    const h = host({ ls: [LS("0.174.0")], lockIntegrity: "sha512-other" });
    const s = await h.go();
    const what = "@example/cli installed 0.174.0 (bun.lock integrity sha512-other, the registry's sha512-good)";
    // Both packages of the fixture share the lock's integrity, so both are held.
    expect(s.status).toStartWith(`FLAGGED — ${what}, plain installed 1.0.0`);
    expect(s.log).toContain(`bun: ${what} — FLAGGED, held while it differs; reinstall it by hand to clear`);
    expect(h.notices).toHaveLength(2);
    expect(h.notices[0]).toContain(what);
    expect(h.calls.filter((c) => c.startsWith("bun add") || c.includes(" scripts "))).toEqual([]);
    expect(h.records).toEqual([]);
    // Fails on: `run.failed.push` for a held package in npmSection (npm.ts): a held mismatch alone must fail the run (rc 1 through the failed list).
    expect(h.into.failed).toEqual(["@example/cli", "plain"]);
    // The same the next run, and a package that matches is not held.
    expect((await host({ ls: [LS("0.174.0")], lockIntegrity: "sha512-other" }).go()).status).toStartWith(`FLAGGED — ${what}`);
    expect((await host({ ls: [LS("0.174.0")] }).go(true)).status).toBe("nothing to update");
  });

  test("a held current package does not hold the update of another package", async () => {
    // Fails on: the flag being treated as a failed query or a batch hold: the outdated package beside it was not updated.
    const h = host({ ls: [LS("0.166.0", "1.0.0"), LS("0.174.0", "1.0.0")], latest: { "@example/cli": "0.174.0", plain: "1.0.0" }, integrity: { "1.0.0": "sha512-registry" } });
    const s = await h.go();
    expect(s.status).toContain("upgraded: @example/cli");
    expect(s.status).toContain("FLAGGED — plain installed 1.0.0 (bun.lock integrity sha512-good, the registry's sha512-registry)");
  });

  test("a registry integrity read that fails for a current package is no evidence: not held, and said in the log", async () => {
    // Fails on: the `want &&` guard in outdated() (bun-global.ts): an unread registry value differed from the lock's and held every package during an outage.
    const h = host({ ls: [LS("0.174.0")], viewRc: 1 });
    const s = await h.go(true);
    expect(s.status).toBe("nothing to update; flag: registry integrity read failed for @example/cli, plain, integrity not checked");
    expect(s.log).toContain("  bun: npm view @example/cli@0.174.0 dist.integrity failed (rc 1) — integrity not checked");
  });

  test("that failed integrity read marks the lane unread, so it does not settle the day (OUP-906)", async () => {
    const h = host({ ls: [LS("0.174.0")], viewRc: 1 });
    await h.go(true);
    expect(h.into.unread).toBe(true);
  });

  test("a registry that says it has no such version has answered: the lane is not unread (OUP-906)", async () => {
    const h = host({ ls: [LS("0.174.0")], viewRc: 1, viewErr: "npm error code E404" });
    await h.go(true);
    expect(h.into.unread).toBeUndefined();
  });

  test("with no bun.lock entry there is no registry read for a current package, and bun.lock is read once for all packages", async () => {
    // Fails on: the `!got` skip and the single readLock in outdated() (bun-global.ts): one npm view and one lock read per package.
    const none = host({ ls: [LS("0.174.0")], noLock: true });
    await none.go(true);
    expect(none.calls.filter((c) => c.includes("dist.integrity"))).toEqual([]);
    const two = host({ ls: [LS("0.174.0", "1.0.0")] });
    await two.go(true);
    expect(two.reads).toHaveLength(1);
    expect(two.calls.filter((c) => c.includes("dist.integrity"))).toHaveLength(2);
  });

  test("a tree with neither a header nor a package line is a failed query, not nothing to update", async () => {
    // Fails on: the no-directory branch of outdated() (bun-global.ts): both formats changed and nothing was reported.
    const s = await host({ ls: ["\n"] }).go();
    expect(s.status).toBe("ERROR — bun globals query failed (bun pm ls -g printed no global directory and no package line)");
  });

  test("a bun.lock that cannot be read, or has no entry for a current package, says the integrity check is off, once", async () => {
    // Fails on: the `off` lines in outdated() (bun-global.ts): a lock whose lines do not match turned the check off with no word.
    const none = host({ ls: [LS("0.174.0")], noLock: true });
    await none.go();
    expect(none.into.log.filter((l) => l.includes("bun.lock could not be read"))).toEqual(["  bun: bun.lock could not be read — integrity not checked"]);
    const shape = host({ ls: [LS("0.174.0")], lock: "not a lockfile\n" });
    const s = await shape.go();
    expect(s.status).toBe("nothing to update; flag: bun.lock has no integrity for any listed package, integrity of current packages not checked");
    expect(s.log.filter((l) => l.includes("has no integrity in bun.lock"))).toEqual(["  bun: @example/cli@0.174.0 has no integrity in bun.lock — integrity not checked", "  bun: plain@1.0.0 has no integrity in bun.lock — integrity not checked"]);
  });

  test("a lock with an entry only for an outdated package still says the check is off for the current ones", async () => {
    // Fails on: the names examined in the whole-lock check (bun-global.ts): an outdated package's entry counted as proof the current ones are checked.
    const only = host({ ls: [LS("0.166.0", "1.0.0")], lock: `    "@example/cli": ["@example/cli@0.166.0", "", {}, "sha512-good"],\n` });
    const s = await only.go(true);
    expect(s.status).toContain("flag: bun.lock has no integrity for any listed package, integrity of current packages not checked");
  });

  test("an empty registry answer for an integrity is said once in the log, not only counted in the status", async () => {
    // Fails on: the empty answer of registryIntegrity (bun-global.ts): an rc-0 empty read switched the check off with no line.
    const empty = host({ ls: [LS("0.174.0")], integrity: { "0.174.0": "" } });
    const s = await empty.go();
    expect(s.log.filter((l) => l.includes("dist.integrity returned no integrity"))).toEqual(["  bun: npm view @example/cli@0.174.0 dist.integrity returned no integrity — integrity not checked"]);
    expect(s.status).toContain("flag: registry integrity read failed for @example/cli");
  });

  test("with several packages that have no registry latest, the first one is the failure reported", async () => {
    // Fails on: `why ??=` on the no-latest branch (bun-global.ts): the last failed package named instead of the first.
    const none = await host({ latest: { "@example/cli": undefined, plain: undefined } }).go();
    expect(none.status).toBe("ERROR — bun globals query failed (@example/cli: no latest version from the registry)");
  });

  test("a bun.lock that cannot be read says so once and adds no per-package lines, and says so in the status", async () => {
    // Fails on: the `lock !== undefined &&` of the per-package line in outdated() (bun-global.ts): an unread lock was also reported as a missing entry for each package.
    const none = host({ ls: [LS("0.174.0")], noLock: true });
    const s = await none.go();
    expect(none.into.log.filter((l) => l.includes("has no integrity in bun.lock"))).toEqual([]);
    expect(s.status).toBe("nothing to update; flag: bun.lock could not be read, integrity of current packages not checked");
    expect(s.errored).toBe(false);
    expect(none.notices).toEqual([]);
  });

  test("one package without a lock entry is a log line only; a lock that lists none of them is a flag in the status", async () => {
    // Fails on: the whole-lock test in outdated() (bun-global.ts): one missing entry flagged the whole lane, or a lock of another shape did not.
    const some = host({ ls: [LS("0.174.0")], lock: `    "plain": ["plain@1.0.0", "", {}, "sha512-good"],\n` });
    const s = await some.go(true);
    expect(s.status).toBe("nothing to update");
    expect(s.log).toContain("  bun: @example/cli@0.174.0 has no integrity in bun.lock — integrity not checked");
    // An entry without an integrity (a git or file dependency) is worded the same way.
    const noSha = host({ ls: [LS("0.174.0")], lock: `    "@example/cli": ["@example/cli@0.174.0", "", {}],\n    "plain": ["plain@1.0.0", "", {}, "sha512-good"],\n` });
    expect((await noSha.go(true)).log).toContain("  bun: @example/cli@0.174.0 has no integrity in bun.lock — integrity not checked");
  });

  test("a failed read for an earlier package does not hide a held mismatch of a later one", async () => {
    // Fails on: the early return for a failed read in outdated() (bun-global.ts): the packages after it were never checked, so the mismatch went unreported every run while the cause lasted.
    const h = host({ ls: [LS("0.174.0")], integrity: { "1.0.0": "sha512-registry" }, latest: { "@example/cli": undefined, plain: "1.0.0" } });
    const s = await h.go();
    expect(s.status).toBe("ERROR — bun globals query failed (@example/cli: no latest version from the registry); FLAGGED — plain installed 1.0.0 (bun.lock integrity sha512-good, the registry's sha512-registry)");
    expect(h.into.failed).toEqual(["plain"]);
    expect(h.notices).toHaveLength(1);
    // The first failure is the one reported, and a package missing from the tree does not stop the pass either.
    const gone = host({ ls: [`${DIR} node_modules (1 installed)\n└── plain@1.0.0\n`], integrity: { "1.0.0": "sha512-registry" }, latest: { "@example/cli": undefined, plain: "1.0.0" } });
    expect((await gone.go()).status).toStartWith("ERROR — bun globals query failed (@example/cli not in bun pm ls -g); FLAGGED — plain installed 1.0.0");
  });

  test("a read that fails after a package was held keeps it in the status, the notices and the failed list", async () => {
    // Fails on: the `flagged` handed back with `why` in outdated() (bun-global.ts) and npmSection: the held list was dropped with the query's error.
    const pkg = JSON.stringify({ dependencies: { plain: "^1.0.0", "@example/cli": "^0.166.0" } });
    const h = host({ pkg, ls: [LS("0.174.0")], integrity: { "1.0.0": "sha512-registry" }, latest: { "@example/cli": undefined, plain: "1.0.0" } });
    const s = await h.go();
    expect(s.status).toBe("ERROR — bun globals query failed (@example/cli: no latest version from the registry); FLAGGED — plain installed 1.0.0 (bun.lock integrity sha512-good, the registry's sha512-registry)");
    expect(s.errored).toBe(true);
    expect(h.into.failed).toEqual(["plain"]);
    expect(h.notices).toHaveLength(1);
    // Fails on: the `flagged` handed back with the not-in-tree `why` (bun-global.ts): the same drop for a package the tree does not list.
    const gone = host({ pkg, ls: [`${DIR} node_modules (1 installed)\n└── plain@1.0.0\n`], integrity: { "1.0.0": "sha512-registry" } });
    const g = await gone.go();
    expect(g.status).toStartWith("ERROR — bun globals query failed (@example/cli not in bun pm ls -g); FLAGGED — plain installed 1.0.0");
    expect(gone.into.failed).toEqual(["plain"]);
  });

  describe("a held current package is in every status of a run that stops or finishes early", () => {
    // plain is held (the registry's integrity for 1.0.0 differs); the CLI package is outdated, so a review runs.
    const held = { ls: [LS("0.166.0", "1.0.0")], integrity: { "1.0.0": "sha512-registry" } };
    const flag = "FLAGGED — plain installed 1.0.0 (bun.lock integrity sha512-good, the registry's sha512-registry)";
    test("an unread scripts view", async () => {
      // Fails on: withFlags on the unread-batch return in npmSection (npm.ts): the held package vanished from that status.
      const s = await host({ ...held, scriptsRc: 1 }).go();
      expect(s.status).toContain("FLAGGED — could not read @example/cli@0.174.0 scripts");
      expect(s.status).toEndWith(`; ${flag}`);
    });
    test("a review FLAG", async () => {
      // Fails on: withFlags on the review-flag return in npmSection (npm.ts).
      const s = await host({ ...held, review: "FLAG\npostinstall curl | sh" }).go();
      expect(s.status).toStartWith("FLAGGED — ");
      expect(s.status).toEndWith(`; ${flag}`);
    });
    test("a dry run", async () => {
      // Fails on: withFlags on the dry-run return in npmSection (npm.ts).
      const s = await host(held).go(true);
      expect(s.status).toBe(`dry-run OK; ${flag}`);
    });
  });

  test("a tree header that counts packages but lists none is a failed query, not nothing to update", async () => {
    // Fails on: the header count check in outdated() (bun-global.ts): a tree format bun changed read as no globals.
    const s = await host({ ls: [`${DIR} node_modules (3 installed)\n`] }).go();
    expect(s.status).toBe("ERROR — bun globals query failed (bun pm ls -g reports 3 installed but lists no package line)");
    expect(s.errored).toBe(true);
  });

  test("an empty tree beside a package.json that names a registry package is a failed query", async () => {
    // Fails on: the early return for an empty parse in outdated() (bun-global.ts): package.json was never read.
    const s = await host({ ls: [`${DIR} node_modules (0 installed)\n`] }).go();
    expect(s.status).toBe("ERROR — bun globals query failed (@example/cli not in bun pm ls -g)");
  });

  test("an alias or a git dependency is not managed here, and the registry packages beside it still are", async () => {
    // Fails on: the registry-spec filter in bunOutdated: every row was an ERROR, or a git package was compared with an unrelated registry one.
    const pkg = JSON.stringify({ dependencies: { "@example/cli": "^0.166.0", plain: "^1.0.0", foo: "npm:bar@1", tool: "github:example/tool" } });
    const s = await host({ pkg }).go();
    expect(s.status).toBe("upgraded: @example/cli");
    expect(s.log).toContain("  bun: foo is not managed here (npm:bar@1 is not a registry version)");
    expect(s.log).toContain("  bun: tool is not managed here (github:example/tool is not a registry version)");
    // Fails on: the logged set in outdated() (bun-global.ts): the re-query after the install logged each line again.
    expect(s.log.filter((l) => l.includes("foo is not managed here"))).toHaveLength(1);
  });

  test("a package in package.json missing from the tree, or with no registry latest, is a failed query", async () => {
    // Fails on: the fail-closed checks in bunOutdated: an unread package read as current.
    const gone = await host({ ls: [`${DIR} node_modules (1 installed)\n└── plain@1.0.0\n`] }).go();
    expect(gone.status).toBe("ERROR — bun globals query failed (@example/cli not in bun pm ls -g)");
    expect(gone.errored).toBe(true);
    const noLatest = await host({ latest: { "@example/cli": undefined, plain: "1.0.0" } }).go();
    expect(noLatest.status).toBe("ERROR — bun globals query failed (@example/cli: no latest version from the registry)");
  });

  test("an installed version newer than the registry latest (a prerelease) is not outdated", async () => {
    // Fails on: the order > 0 check: a prerelease would be downgraded to latest.
    const h = host({ ls: [LS("0.175.0-alpha.1")] });
    expect((await h.go(true)).status).toBe("nothing to update");
  });
});

describe("bunGlobalSection review budget", () => {
  test("the config's review budget caps the bun lane's review, and a spent budget holds with its reason", async () => {
    // Fails on: reviewBudgetMs not passed from bunGlobalSection to npmSection (bun-global.ts): the review runs uncapped.
    const h = host({ budgetMs: 50 });
    const s = await h.go();
    expect(s.status).toBe("FLAGGED — review time budget (50 ms) spent: manual review");
    expect(h.calls.filter((c) => c.startsWith("bun add"))).toEqual([]);
  }, 8000);
});

describe("bunStep in a run", () => {
  test("the run hands the lane its exec and file reads, and its status is the bun row and a failed run", async () => {
    // Fails on: the bunGlobalSection wiring in bunStep (run-steps.ts): the exec, the readText or the status passed on.
    const dir = "/wired.test/global";
    const h = fakeHost({ formulas: "", casks: "", answers: { "bun pm ls -g": { rc: 0, out: `${dir} node_modules (1 installed)\n└── plain@1.0.0\n` } } });
    const res = await applyHost(testConfig({ bun: "bun", logFile: "/log.test/h.log" }), h.exec, h.fs, { dryRun: false, reviewer: scripted([], APPROVE).r, typeB: fakeTypeB(0).typeB, now: new Date(2026, 9, 22, 7, 0) });
    expect(res.summary).toContain(`  bun:  ERROR — bun globals query failed (${dir}/package.json is missing, while bun pm ls -g lists 1 packages)`);
    expect(res.rc).toBe(1);
  });
  test("the config's reviewBudgetMs reaches the bun lane's review in a whole run: a reviewer that outlives it is held with its reason and nothing is installed", async () => {
    // Fails on: reviewBudgetMs dropped from the bunGlobalSection call in bunStep (run-steps.ts): the review ran uncapped and the stalled reviewer was waited for or read as a failure.
    const dir = "/budget.test/global";
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ "dist-tags": { latest: "1.1.0" } }) });
    try {
      const h = fakeHost({
        formulas: "", casks: "",
        answers: { "bun pm ls -g": { rc: 0, out: `${dir} node_modules (1 installed)\n└── plain@1.0.0\n` } },
        files: { [`${dir}/package.json`]: JSON.stringify({ dependencies: { plain: "^1.0.0" } }) },
      });
      const caps: (number | undefined)[] = [];
      const stalled = { name: "stalled", review: async (_p: string, c?: { timeoutMs?: number }) => { caps.push(c?.timeoutMs); await Bun.sleep((c?.timeoutMs ?? 0) + 5); throw new Error("capped"); } };
      const exec: typeof h.exec = async (argv, o) => {
        if (argv[1] === "view" && argv[3] === "dist.tarball") return { rc: 0, out: `http://127.0.0.1:${server.port}/plain/-/x.tgz\n`, err: "" };
        if (argv[1] === "view" && argv[3] === "dist.integrity") return { rc: 0, out: "sha512-good\n", err: "" };
        return h.exec(argv, o);
      };
      const res = await applyHost(testConfig({ bun: "bun", logFile: "/log.test/h.log", npmRegistry: `http://127.0.0.1:${server.port}`, reviewBudgetMs: 60 }), exec, h.fs, { dryRun: false, reviewer: stalled, typeB: fakeTypeB(0).typeB, now: new Date(2026, 9, 22, 7, 0) });
      expect(res.summary.join("\n")).toContain("bun:  FLAGGED — review time budget (60 ms) spent: manual review");
      expect(caps).toHaveLength(1);
      expect(caps[0]).toBeLessThanOrEqual(60);
      expect(h.calls.filter((c) => c.startsWith("bun add"))).toEqual([]);
    } finally {
      await server.stop(true);
    }
  }, 8000);
});

describe("a hold for one bun global (OUP-907)", () => {
  const o = { latest: { "@example/cli": "0.174.0", plain: "1.1.0" }, scriptsFor: { plain: '{"postinstall": "node postinstall.mjs"}' } };

  test("the package with the install script is held, the other is added", async () => {
    const h = host(o);
    const s = await h.go();
    expect(h.calls.filter((c) => c.startsWith("bun add"))).toEqual(["bun add -g --registry=https://registry.npmjs.org @example/cli@0.174.0"]);
    expect(h.into.held).toEqual(["plain"]);
    expect(h.into.failed).toEqual([]);
    expect(s.status).toBe("upgraded: @example/cli; FLAGGED — held plain: install script runs unreviewed package files: plain@1.1.0 postinstall: node postinstall.mjs");
  });
  test("a held package that bun moved while adding the other is FLAGGED", async () => {
    const h = host({ ...o, ls: [LS("0.166.0", "1.0.0"), LS("0.174.0", "1.1.0")] });
    const s = await h.go();
    expect(s.status).toContain("FLAGGED — plain installed 1.1.0, reviewed 1.0.0");
    expect(h.into.failed).toEqual(["plain"]);
  });
});

describe("a bun hold that must not move or false-flag (OUP-907)", () => {
  const o = { latest: { "@example/cli": "0.174.0", plain: "1.1.0" }, scriptsFor: { plain: '{"postinstall": "node postinstall.mjs"}' } };

  test("a held package installed at a tag holds all: bun would move it while adding another", async () => {
    const h = host({ ...o, pkg: JSON.stringify({ dependencies: { "@example/cli": "^0.166.0", plain: "latest" } }) });
    const s = await h.go();
    expect(h.calls.filter((c) => c.startsWith("bun add"))).toEqual([]);
    expect(h.into.held).toEqual(["@example/cli", "plain"]);
    expect(s.status).toMatch(/^FLAGGED — FLAG: install script runs unreviewed package files: plain@1\.1\.0/);
  });
  test("an unread registry integrity is no move", async () => {
    const h = host({ ...o, integrity: { "plain@1.0.0": "" } });
    const s = await h.go();
    expect(h.into.failed).toEqual([]);
    expect(s.status).not.toContain("installed");
  });
});
