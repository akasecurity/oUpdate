// The bun globals lane (bun-global.ts): inventory from the global package.json and `bun pm ls -g`, the latest from the
// npm registry, then the npm lane's own review and verify path with `bun add -g <name>@<version>` as the install.
import { describe, expect, test } from "bun:test";
import type { Exec } from "../../src/apply/exec.ts";
import { bunGlobalSection, parseBunLs, type BunGlobalOptions } from "../../src/apply/bun-global.ts";
import { applyHost } from "../../src/apply/run.ts";
import { fakeHost, fakeTypeB, testConfig } from "./host-fixture.ts";
import { scripted } from "./helpers.ts";

const APPROVE = "APPROVE\nno attack indicators found";
const DIR = "/home.test/.bun/install/global";
const PKG = JSON.stringify({ dependencies: { "@example/cli": "^0.166.0", plain: "^1.0.0" } });
const LS = (cli = "0.166.0", plain = "1.0.0") => `${DIR} node_modules (5 installed)\n├── @example/cli@${cli}\n└── plain@${plain}\n`;

function host(o: { pkg?: string; dir?: string; ls?: string[]; lsRc?: number; latest?: Record<string, string | undefined>; addRc?: number; lands?: Record<string, string>; scripts?: string; review?: string; lockIntegrity?: string; budgetMs?: number } = {}) {
  const calls: string[] = [];
  const ls = [...(o.ls ?? [LS(), LS("0.174.0", "1.0.0")])];
  // bun.lock follows the tree bun last printed: one top-level entry per package with its integrity.
  let lastLs = "";
  const lock = () => [...parseBunLs(lastLs)].map(([n, v]) => `    "${n}": ["${n}@${v}", "", {}, "${o.lockIntegrity ?? "sha512-good"}"],`).join("\n");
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
    if (argv[1] === "view" && argv[3] === "scripts") return { rc: 0, out: o.scripts ?? "", err: "" };
    if (argv[1] === "view" && argv[3] === "dist.tarball") return { rc: 0, out: `https://registry.npmjs.org/${argv[2]!.replace(/@[^@]*$/, "")}/-/x.tgz\n`, err: "" };
    if (argv[1] === "view" && argv[3] === "dist.integrity") return { rc: 0, out: "sha512-good\n", err: "" };
    if (argv[1] === "view") return { rc: 0, out: "", err: "" };
    return { rc: 0, out: "", err: "" };
  };
  const notices: string[] = [];
  const records: unknown[] = [];
  const latest = o.latest ?? { "@example/cli": "0.174.0", plain: "1.0.0" };
  const dir = o.dir ?? DIR;
  const opts = (dryRun: boolean): BunGlobalOptions => ({
    bun: "bun", npm: "npm", host: "hosta", registry: "https://registry.npmjs.org", dryRun,
    readText: async (p) => (p === `${dir}/package.json` ? (o.pkg === undefined ? PKG : o.pkg || undefined) : p === `${dir}/bun.lock` ? lock() : undefined),
    latest: async (n) => latest[n],
    notify: (t) => void notices.push(t),
    trackStuck: () => [],
    record: async (e) => void records.push(...e),
    ...(o.budgetMs !== undefined ? { reviewBudgetMs: o.budgetMs } : {}),
  });
  // Under a budget the reviewer runs out whatever time the call is given, then fails, as a stalled upstream does.
  const r = o.budgetMs === undefined
    ? { name: "test", review: async () => o.review ?? APPROVE }
    : { name: "test", review: async (_p: string, c?: { timeoutMs?: number }) => { await Bun.sleep((c?.timeoutMs ?? 0) + 5); throw new Error("capped"); } };
  return { calls, notices, records, go: (dryRun = false) => bunGlobalSection(exec, r, opts(dryRun)) };
}

describe("parseBunLs", () => {
  test("reads plain and scoped names with their versions from the tree lines", () => {
    // Fails on: the name@version split in parseBunLs (the last "@"): a scoped name cut at its first "@".
    expect([...parseBunLs(LS())]).toEqual([["@example/cli", "0.166.0"], ["plain", "1.0.0"]]);
  });
});

describe("bunGlobalSection", () => {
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

  test("an alias or a git dependency is not managed here, and the registry packages beside it still are", async () => {
    // Fails on: the registry-spec filter in bunOutdated: every row was an ERROR, or a git package was compared with an unrelated registry one.
    const pkg = JSON.stringify({ dependencies: { "@example/cli": "^0.166.0", plain: "^1.0.0", foo: "npm:bar@1", tool: "github:example/tool" } });
    const s = await host({ pkg }).go();
    expect(s.status).toBe("upgraded: @example/cli");
    expect(s.log).toContain("  bun: foo is not managed here (npm:bar@1 is not a registry version)");
    expect(s.log).toContain("  bun: tool is not managed here (github:example/tool is not a registry version)");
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
});
