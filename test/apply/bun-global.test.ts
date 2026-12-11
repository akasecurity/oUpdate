// The bun globals lane (bun-global.ts): inventory from the global package.json and `bun pm ls -g`, the latest from the
// npm registry, then the npm lane's own review and verify path with `bun add -g <name>@<version>` as the install.
import { describe, expect, test } from "bun:test";
import type { Exec } from "../../src/apply/exec.ts";
import { bunGlobalSection, parseBunLs, type BunGlobalOptions } from "../../src/apply/bun-global.ts";

const APPROVE = "APPROVE\nno attack indicators found";
const DIR = "/home.test/.bun/install/global";
const PKG = JSON.stringify({ dependencies: { "@example/cli": "^0.166.0", plain: "^1.0.0" } });
const LS = (cli = "0.166.0", plain = "1.0.0") => `${DIR} node_modules (5 installed)\n├── @example/cli@${cli}\n└── plain@${plain}\n`;

function host(o: { pkg?: string; ls?: string[]; lsRc?: number; latest?: Record<string, string | undefined>; addRc?: number; lands?: Record<string, string>; scripts?: string; review?: string } = {}) {
  const calls: string[] = [];
  const ls = [...(o.ls ?? [LS(), LS("0.174.0", "1.0.0")])];
  const exec: Exec = async (argv) => {
    const line = argv.join(" ");
    calls.push(line);
    if (line === "bun pm ls -g") return { rc: o.lsRc ?? 0, out: o.lsRc ? "" : ls.length > 1 ? ls.shift()! : ls[0]!, err: o.lsRc === 127 ? "not found" : "" };
    if (argv[0] === "bun" && argv[1] === "add") {
      if (o.lands) ls.splice(0, ls.length, LS(o.lands["@example/cli"] ?? "0.166.0"));
      return { rc: o.addRc ?? 0, out: "", err: "" };
    }
    if (argv[1] === "view" && argv[3] === "scripts") return { rc: 0, out: o.scripts ?? "", err: "" };
    if (argv[1] === "view" && argv[3] === "dist.tarball") return { rc: 0, out: `https://registry.npmjs.org/${argv[2]!.replace(/@[^@]*$/, "")}/-/x.tgz\n`, err: "" };
    if (argv[1] === "view") return { rc: 0, out: "", err: "" };
    return { rc: 0, out: "", err: "" };
  };
  const notices: string[] = [];
  const records: unknown[] = [];
  const latest = o.latest ?? { "@example/cli": "0.174.0", plain: "1.0.0" };
  const opts = (dryRun: boolean): BunGlobalOptions => ({
    bun: "bun", npm: "npm", host: "hosta", registry: "https://registry.npmjs.org", dryRun, globalDir: DIR,
    readText: async (p) => (p === `${DIR}/package.json` ? (o.pkg === undefined ? PKG : o.pkg || undefined) : undefined),
    latest: async (n) => latest[n],
    notify: (t) => void notices.push(t),
    trackStuck: () => [],
    record: async (e) => void records.push(...e),
  });
  const r = { name: "test", review: async () => o.review ?? APPROVE };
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
    expect(h.calls).toContain("bun add -g @example/cli@0.174.0");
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

  test("no global package.json is nothing to update", async () => {
    // Fails on: the missing-file branch of bunOutdated: no bun globals read as a failed query.
    const h = host({ pkg: "" });
    expect((await h.go()).status).toBe("nothing to update");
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
