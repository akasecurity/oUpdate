import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseHostArgs, hostMain, renderHost } from "../src/host/cli.ts";
import { lapTimer, ROW_TIMEOUT_MS } from "./machine-speed.ts";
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
    expect(inv.notes).toEqual(["one: 1 git, URL, file or non-semver entries not asked of OSV"]);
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
    expect(inv.notes).toEqual(["one: 1 git, URL, file or non-semver entries not asked of OSV", "one: 1 private-registry package(s) not asked of OSV"]);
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

describe("what the sweep counts and how it labels repos", () => {
  const mk = (extra: string) => `{ "lockfileVersion": 1, "workspaces": { "": { "name": "app" } }, "packages": { "ok": ["ok@1.0.0", "", {}, "${H("A")}"]${extra ? ", " + extra : ""} } }`;
  test("a version over 256 characters is not asked and is counted with the other non-semver entries", () => {
    const inv = readLockInventory(["/r/long"], () => mk(`"lv": ["lv@1.0.0-${"a".repeat(251)}", "", {}, "${H("B")}"], "fit": ["fit@1.0.0-${"a".repeat(250)}", "", {}, "${H("C")}"]`));
    expect(inv.locks[0]!.packages.map((p) => p.name)).toEqual(["ok", "fit"]);
    expect(inv.notes).toEqual(["long: 1 entries whose name or version is not a plain npm name and semver, not asked of OSV"]);
  });
  test("entries the parser cannot read at all are counted in a note", () => {
    const inv = readLockInventory(["/r/skip"], () => mk(`"a": [5], "b": ["nover"], "c": ["@nover"], "d": [{"x": 1}]`));
    expect(inv.locks[0]!.packages.map((p) => p.name)).toEqual(["ok"]);
    expect(inv.notes).toEqual(["skip: 4 entries not recognized as name@version, not asked of OSV"]);
  });
  test("a version the parser files as file (v1.0.0, 1.0) is counted under the non-semver label", () => {
    const inv = readLockInventory(["/r/v"], () => mk(`"v": ["v@v1.0.0", "", {}, "${H("B")}"], "w": ["w@1.0", "", {}, "${H("C")}"]`));
    expect(inv.notes).toEqual(["v: 2 git, URL, file or non-semver entries not asked of OSV"]);
  });
  test("the same folder name twice and a dot are labeled by folder name only, told apart", () => {
    const here = process.cwd().split("/").pop()!;
    const inv = readLockInventory(["/r/one/app", "/r/two/app", "."], () => mk(""));
    expect(inv.locks.map((l) => l.repo)).toEqual(["app", "app#2", here]);
    const fail = readLockInventory(["/r/one/app", "/r/two/app", "/x/."], () => { throw Object.assign(new Error("x"), { code: "ENOENT" }); });
    expect(fail.notes).toEqual(["app: bun.lock not read (ENOENT)", "app#2: bun.lock not read (ENOENT)", "x: bun.lock not read (ENOENT)"]);
    expect(JSON.stringify([inv, fail])).not.toContain("/r/");
    expect(readLockInventory(["/a/app", "/b/app", "/c/app#2"], () => mk("")).locks.map((l) => l.repo)).toEqual(["app", "app#2", "app#2#2"]);
  });
});

describe("bounds on what a bun.lock can cost or claim", () => {
  test("a very deep package key with many dependencies reads in well under the sweep's patience", () => {
    const key = Array.from({ length: 16000 }, () => "a").join("/");
    const deps = Array.from({ length: 20 }, (_, i) => `"d${i}": "1.0.0"`).join(", ");
    const lock = `{ "lockfileVersion": 1, "workspaces": { "": { "name": "app" } }, "packages": { "${key}": ["a@1.0.0", "", { "dependencies": { ${deps} } }, "${H("E")}"], "b": ["b@1.0.0", "", {}, "${H("F")}"] } }`;
    const t = lapTimer();
    const inv = readLockInventory(["/r/deep"], () => lock);
    expect(inv.locks[0]!.packages.map((p) => p.name)).toEqual(["a", "b"]);
    expect(t()).toBeLessThan(2000);
  }, ROW_TIMEOUT_MS);
  test("a bun.lock that is not a JSON object is not read, never an empty success", () => {
    for (const text of ["[]", "null", "42", '"x"', "true"]) {
      const inv = readLockInventory(["/r/odd"], () => text);
      expect(inv.locks).toEqual([]);
      expect(inv.notes).toEqual(["odd: bun.lock not read (NOT_AN_OBJECT)"]);
    }
  });
  test("a name over 214 characters and a version with a leading zero are not asked", () => {
    const long = "a".repeat(215);
    const lock = `{ "lockfileVersion": 1, "workspaces": { "": { "name": "app" } }, "packages": {
      "long": ["${long}@1.0.0", "", {}, "${H("A")}"], "fit": ["${"a".repeat(214)}@1.0.0", "", {}, "${H("B")}"],
      "z1": ["z1@01.2.3", "", {}, "${H("C")}"], "z2": ["z2@1.02.3", "", {}, "${H("D")}"], "z3": ["z3@1.2.03", "", {}, "${H("E")}"], "zero": ["zero@0.0.0", "", {}, "${H("F")}"] } }`;
    const inv = readLockInventory(["/r/edge"], () => lock);
    expect(inv.locks[0]!.packages.map((p) => p.name.length > 20 ? p.name.length : p.name)).toEqual([214, "zero"]);
    expect(inv.notes).toEqual(["edge: 4 entries whose name or version is not a plain npm name and semver, not asked of OSV"]);
  });
  test("a packages field that is not an object is not read; prerelease ids with leading zeros, empty ids and huge numbers are not asked", () => {
    for (const text of ['{"lockfileVersion":1,"packages":"x"}', '{"lockfileVersion":1,"packages":[]}', '{"lockfileVersion":1,"packages":null}']) {
      expect(readLockInventory(["/r/p"], () => text).notes).toEqual(["p: bun.lock not read (NOT_AN_OBJECT)"]);
    }
    const mk = (v: string) => `{ "lockfileVersion": 1, "workspaces": { "": { "name": "app" } }, "packages": { "x": ["x@${v}", "", {}, "${H("A")}"] } }`;
    for (const bad of ["1.0.0-01", "1.0.0-rc.01", "1.0.0-alpha..1", "999999999999999999999.0.0", "1.0.0-", "1.0.0+"]) expect(readLockInventory(["/r/v"], () => mk(bad)).locks[0]!.packages).toEqual([]);
    for (const good of ["0.0.1", "0.10.0", "1.0.0-0", "1.0.0-alpha.10", "1.0.0-x.7.z.92", "1.0.0-0a", "1.0.0-beta+exp.sha.5114f85"]) expect(readLockInventory(["/r/v"], () => mk(good)).locks[0]!.packages.length).toBe(1);
  });
  test("git, URL and file dependencies and userinfo tarballs are counted in a note, without the string", () => {
    const lock = `{ "lockfileVersion": 1, "workspaces": { "": { "name": "app" } }, "packages": {
      "g": ["g@github:o/r#abc", {}, "abc"], "f": ["f@file:../f", {}], "u": ["u@https://host.example/u-1.0.0.tgz", {}, "${H("A")}"],
      "t": ["t@1.0.0", "https://user:pw${"@"}registry.example/t/-/t-1.0.0.tgz", {}, "${H("B")}"], "ok": ["ok@1.0.0", "", {}, "${H("C")}"] } }`;
    const inv = readLockInventory(["/r/src"], () => lock);
    expect(inv.locks[0]!.packages).toEqual([{ name: "ok", version: "1.0.0" }]);
    expect(inv.notes).toEqual(["src: 4 git, URL, file or non-semver entries not asked of OSV"]);
    expect(inv.notes.join(" ")).not.toMatch(/user|pw|registry\.example|host\.example|github/);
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
    // A child process, so a blocking open fails this row at 2 s instead of hanging the test run.
    const script = join(d, "read.ts");
    writeFileSync(script, `import { readLockInventory, readRegularFile } from ${JSON.stringify(join(import.meta.dir, "..", "src", "host", "lock-inventory.ts"))};\nconsole.log(JSON.stringify(readLockInventory([process.argv[2]!], readRegularFile).notes));\n`);
    const p = Bun.spawnSync([process.execPath, script, repo], { timeout: 2000, stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).toBe(0);
    expect(JSON.parse(p.stdout.toString())).toEqual(["app: bun.lock not read (NOT_REGULAR)"]);
  }));
  test("a bun.lock over the size cap is refused, one at the cap is read", () => withDir((d) => {
    const repo = join(d, "app"); mkdirSync(repo);
    writeFileSync(join(repo, "bun.lock"), " ".repeat(MAX_LOCK_BYTES + 1));
    expect(readLockInventory([repo], readRegularFile).notes).toEqual(["app: bun.lock not read (TOO_LARGE)"]);
    writeFileSync(join(repo, "bun.lock"), LOCK + " ".repeat(MAX_LOCK_BYTES - LOCK.length));
    expect(readLockInventory([repo], readRegularFile).locks.length).toBe(1);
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
    expect(() => parseHostArgs(["--report-only", "--state", "s", "--repo", ""])).toThrow(/--repo needs a folder/);
    expect(() => parseHostArgs(["--report-only", "--state", "s", "--repo", "  "])).toThrow(/--repo needs a folder/);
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
