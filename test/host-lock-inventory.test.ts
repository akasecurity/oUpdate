import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseHostArgs, hostMain, renderHost } from "../src/host/cli.ts";
import { readLockInventory, readRegularFile, MAX_LOCK_BYTES } from "../src/host/lock-inventory.ts";
import { hostReport, type RawProbe } from "../src/host/report.ts";
import type { Advisory, PackageRef } from "../src/adapters/advisory/osv.ts";
import type { Runner } from "../src/host/probe.ts";

const dir = join(import.meta.dir, "fixtures", "host");
const fx = (f: string) => readFileSync(join(dir, f), "utf8");
const raw: RawProbe = {
  brewInfo: fx("brew-info.json"), brewOutdated: fx("brew-outdated.json"), npmLs: fx("npm-ls.json"), npmOutdated: fx("npm-outdated.json"),
  docker: fx("docker.jsonl"), swVers: fx("sw_vers.txt"), softwareUpdate: fx("softwareupdate.txt"), clis: fx("clis.txt"),
};

const LOCK = `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "app", "dependencies": { "left-pad": "1.3.0", }, }, },
  "packages": {
    "left-pad": ["left-pad@1.3.0", "", {}, "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=="],
    "yaml": ["yaml@2.8.1", "", {}, "sha512-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=="],
    "foo/yaml": ["yaml@2.8.1", "", {}, "sha512-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=="],
    "gitdep": ["gitdep@github:o/r#abc", {}, "abc"],
  },
}`;
const OTHER = LOCK.replace('"gitdep": ["gitdep@github:o/r#abc", {}, "abc"],', '"ms": ["ms@2.1.3", "", {}, "sha512-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=="],');

// A feed that flags left-pad@1.3.0 only, and records what it was asked.
const flagged = (asked: PackageRef[] = []) => ({
  query: async (pkgs: PackageRef[]): Promise<Advisory[]> => {
    asked.push(...pkgs);
    return pkgs.filter((p) => p.name === "left-pad").map((pkg) => ({ pkg, id: "GHSA-test-0001", summary: "example flaw", severity: "high", fixed: ["1.3.1"], malicious: false }));
  },
});

describe("lockfile inventory", () => {
  test("a repo's bun.lock gives its registry packages, once each (a hoisted copy is one), and skips git and file entries", () => {
    const inv = readLockInventory(["/r/one", "/r/two"], (p) => (p === "/r/one/bun.lock" ? LOCK : OTHER));
    expect(inv.notes).toEqual([]);
    expect(inv.locks.map((l) => l.repo)).toEqual(["one", "two"]);
    expect(inv.locks[0]!.packages).toEqual([{ name: "left-pad", version: "1.3.0" }, { name: "yaml", version: "2.8.1" }]);
    expect(inv.locks[1]!.packages.map((p) => p.name)).toEqual(["left-pad", "yaml", "ms"]);
  });
  test("a repo with no readable bun.lock is a note, never an empty success", () => {
    const inv = readLockInventory(["/r/none", "/r/bad"], (p) => { if (p.includes("none")) throw new Error("ENOENT"); return "not json"; });
    expect(inv.locks).toEqual([]);
    expect(inv.notes.length).toBe(2);
    expect(inv.notes[0]).toMatch(/none.*bun\.lock/);
    expect(inv.notes[1]).toMatch(/bad.*bun\.lock/);
  });
});

describe("lockfile inventory: what is not asked or not said", () => {
  test("a read failure names the error code, never the absolute path", () => {
    const inv = readLockInventory(["/srv/x/secret-dir/app"], () => { throw Object.assign(new Error("ENOENT: no such file or directory, open '/srv/x/secret-dir/app/bun.lock'"), { code: "ENOENT" }); });
    expect(inv.notes).toEqual(["app: bun.lock not read (ENOENT)"]);
  });
  test("a private-registry package is not asked of OSV and is counted in a note", () => {
    const priv = LOCK.replace('"gitdep"', '"@corp/util": ["@corp/util@1.0.0", "https://npm.corp.example/", {}, "sha512-' + "D".repeat(86) + '=="],\n    "gitdep"');
    const inv = readLockInventory(["/r/one"], () => priv);
    expect(inv.locks[0]!.packages.map((p) => p.name)).toEqual(["left-pad", "yaml"]);
    expect(inv.notes).toEqual(["one: 1 private-registry package(s) not asked of OSV"]);
  });
  test("when no named repo can be read the lockfiles line still shows", async () => {
    const run: Runner = async () => ({ code: 127, stdout: "" });
    const root = mkdtempSync(join(tmpdir(), "oup501-"));
    try {
      const r = await hostMain({ host: "hosta", state: join(root, "state"), repos: [join(root, "missing")] }, { run, feed: flagged(), now: new Date("2026-10-21T20:00:00") });
      expect(r.text).toMatch(/lockfiles: 0 of 1 repos read, 0 packages, 0 with advisories/);
      expect(r.text).toMatch(/note: missing: bun\.lock not read \(ENOENT\)/);
      expect(r.text).not.toContain(root);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

const H = (c: string) => "sha512-" + c.repeat(86) + "==";
// Entries whose spec is a path or URL that ends in @<semver>: the parser reads the part before the last "@" as the name.
const ODD = `{ "lockfileVersion": 1, "workspaces": { "": { "name": "app" } }, "packages": {
  "vend": ["vend@file:../vendor/vend@1.2.3", {}, "${H("E")}"],
  "lib": ["lib@link:/srv/someone/src/lib@1.0.0", {}],
  "lp": ["lp@./lp@1.3.0_x", {}, "${H("E")}"],
  "g": ["g@git+https://example.invalid/o/r.git#v@1.0.0", {}, "abc"],
  "tz": ["tz@1.3.0_x", "", {}, "${H("T")}"],
  "up": ["JSONStream@1.3.5", "", {}, "${H("U")}"],
  "bm": ["bm@2.0.0+build.7", "", {}, "${H("V")}"],
  "pre": ["pre@1.2.3-beta.1", "", {}, "${H("F")}"],
  "ok": ["ok@1.0.0", "", {}, "${H("G")}"],
} }`;

describe("what reaches OSV and the report", () => {
  test("a path or URL spec that ends in @semver is never sent as a package name", async () => {
    const bodies: string[] = [];
    const f = (async (_u: unknown, init?: { body?: string }) => { bodies.push(String(init?.body)); return new Response(JSON.stringify({ results: [] })); }) as unknown as typeof fetch;
    const { osvFeed } = await import("../src/adapters/advisory/osv.ts");
    const inv = readLockInventory(["/r/odd"], () => ODD);
    const r = await hostReport({ host: "hosta", raw, prevLog: "", prev: undefined, feed: osvFeed({ fetch: f }), now: new Date("2026-10-21T20:00:00Z"), lockfiles: inv.locks, lockAsked: 1, lockNotes: inv.notes });
    expect(r.lockfiles[0]!.packages).toEqual([{ name: "JSONStream", version: "1.3.5" }, { name: "bm", version: "2.0.0" }, { name: "pre", version: "1.2.3-beta.1" }, { name: "ok", version: "1.0.0" }]);
    const all = bodies.join("\n");
    for (const bad of ["file:", "link:", "git+", "example.invalid", "/srv", "../", "1.3.0_x", "tz"]) expect(all).not.toContain(bad);
    expect(inv.notes).toEqual(["odd: 5 entries whose name or version is not a plain npm name and semver, not asked of OSV"]);
    expect(JSON.stringify(r)).not.toMatch(/file:|link:|git\+|example\.invalid|\/srv\//);
  });
  test("one name@version is listed once in the report even when the lockfile has it twice with different hashes", () => {
    const two = LOCK.replace('"gitdep"', `"bar/yaml": ["yaml@2.8.1", "", {}, "${H("Z")}"],\n    "gitdep"`);
    expect(readLockInventory(["/r/one"], () => two).locks[0]!.packages.filter((p) => p.name === "yaml").length).toBe(1);
  });
  test("a repo folder with no name (the root) is named, not empty", () => {
    expect(readLockInventory(["/"], () => { throw Object.assign(new Error("x"), { code: "ENOENT" }); }).notes).toEqual(["(root): bun.lock not read (ENOENT)"]);
  });
});

describe("reading a bun.lock from disk", () => {
  const withDir = (fn: (d: string) => void) => { const d = mkdtempSync(join(tmpdir(), "oup501-")); try { fn(d); } finally { rmSync(d, { recursive: true, force: true }); } };
  test("a symlinked bun.lock is refused and nothing of the target is in the report", () => withDir((d) => {
    writeFileSync(join(d, "secret.txt"), "SECRETTOKEN123 not a lockfile\n");
    const repo = join(d, "app"); mkdirSync(repo); symlinkSync(join(d, "secret.txt"), join(repo, "bun.lock"));
    const inv = readLockInventory([repo], readRegularFile);
    expect(inv.locks).toEqual([]);
    expect(inv.notes).toEqual(["app: bun.lock not read (ELOOP)"]);
  }));
  test("a FIFO named bun.lock is refused at once, not read", () => withDir((d) => {
    const repo = join(d, "app"); mkdirSync(repo);
    expect(Bun.spawnSync(["mkfifo", join(repo, "bun.lock")]).exitCode).toBe(0);
    const t = performance.now();
    expect(readLockInventory([repo], readRegularFile).notes).toEqual(["app: bun.lock not read (NOT_REGULAR)"]);
    expect(performance.now() - t).toBeLessThan(2000);
  }));
  test("a bun.lock over the size cap is refused, one at the cap is read", () => withDir((d) => {
    const repo = join(d, "app"); mkdirSync(repo);
    writeFileSync(join(repo, "bun.lock"), " ".repeat(MAX_LOCK_BYTES + 1));
    expect(readLockInventory([repo], readRegularFile).notes).toEqual(["app: bun.lock not read (TOO_LARGE)"]);
    writeFileSync(join(repo, "bun.lock"), LOCK + " ".repeat(MAX_LOCK_BYTES - LOCK.length));
    expect(readLockInventory([repo], readRegularFile).notes).toEqual([]);
  }));
  test("a parse error names its class, never the file text", () => withDir((d) => {
    const repo = join(d, "app"); mkdirSync(repo);
    writeFileSync(join(repo, "bun.lock"), "{ SECRETTOKEN123");
    const n = readLockInventory([repo], readRegularFile).notes.join(" ");
    expect(n).toMatch(/^app: bun\.lock not read \(\w+\)$/);
    expect(n).not.toContain("SECRETTOKEN123");
  }));
});

describe("host report with lockfiles", () => {
  const now = new Date("2026-10-21T20:00:00Z");
  test("lock packages are asked of the feed with the globals, once across repos, and their advisories are listed", async () => {
    const asked: PackageRef[] = [];
    const inv = readLockInventory(["/r/one", "/r/two"], (p) => (p === "/r/one/bun.lock" ? LOCK : OTHER));
    const r = await hostReport({ host: "hosta", raw, prevLog: "", prev: undefined, feed: flagged(asked), now, lockfiles: inv.locks, lockAsked: 2 });
    expect(asked.map((p) => `${p.ecosystem}:${p.name}@${p.version}`).sort()).toEqual(["npm:left-pad@1.3.0", "npm:ms@2.1.3", "npm:npm@12.2.0", "npm:yaml@2.8.1"]);
    expect(r.advisories?.map((a) => a.pkg.name)).toEqual(["left-pad"]);
    expect(r.lockfiles.map((l) => l.repo)).toEqual(["one", "two"]);
    expect(r.inventory.some((i) => i.name === "left-pad")).toBe(false);
    const text = renderHost(r, 0);
    expect(text).toMatch(/lockfiles: 2 of 2 repos read, 3 packages, 1 with advisories/);
    expect(text).toMatch(/high left-pad@1\.3\.0: GHSA-test-0001 example flaw/);
  });
  test("a failed lookup stays unknown, never zero advisories, with lockfiles read", async () => {
    const inv = readLockInventory(["/r/one"], () => LOCK);
    const r = await hostReport({ host: "hosta", raw, prevLog: "", prev: undefined, feed: { query: async () => { throw new Error("osv 503"); } }, now, lockfiles: inv.locks, lockAsked: 1 });
    expect(r.advisories).toBeNull();
    expect(renderHost(r, 0)).toMatch(/lockfiles: 1 of 1 repos read, 2 packages, advisories unknown/);
  });
});

describe("oupdate host --repo", () => {
  test("--repo is repeatable and absent when not given", () => {
    expect(parseHostArgs(["--report-only", "--state", "s", "--host", "h", "--repo", "/a", "--repo", "/b"]).repos).toEqual(["/a", "/b"]);
    expect(parseHostArgs(["--report-only", "--state", "s", "--host", "h"])).toEqual({ host: "h", state: "s" });
    expect(() => parseHostArgs(["--report-only", "--state", "s", "--repo"])).toThrow(/--repo needs a value/);
  });
  test("hostMain reads each repo's bun.lock and lists the lockfile package with an advisory", async () => {
    const root = mkdtempSync(join(tmpdir(), "oup501-"));
    try {
      const repo = join(root, "app");
      mkdirSync(repo);
      writeFileSync(join(repo, "bun.lock"), LOCK);
      const run: Runner = async () => ({ code: 127, stdout: "" });
      const r = await hostMain({ host: "hosta", state: join(root, "state"), repos: [repo] }, { run, feed: flagged(), now: new Date("2026-10-21T20:00:00") });
      expect(r.report.lockfiles).toEqual([{ repo: "app", packages: [{ name: "left-pad", version: "1.3.0" }, { name: "yaml", version: "2.8.1" }] }]);
      expect(r.text).toMatch(/lockfiles: 1 of 1 repos read, 2 packages, 1 with advisories/);
      expect(r.text).toMatch(/high left-pad@1\.3\.0/);
      expect(JSON.stringify(r.report)).not.toContain(root);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
