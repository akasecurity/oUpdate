import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dropAllowed, ScanListingError, scanTracked, loadLocalPatterns, localPatternsPath, ossScanText, parseAllow, parseLocalPatterns, rulesFor, scanHosts } from "../scripts/oss-scan.ts";
import { checkOpenSource } from "../scripts/eval.ts";

const HOSTS = rulesFor(["host-a", "host-b", "gitserver"]);
const rules = (t: string) => ossScanText("f", t, [], HOSTS).map((f) => f.rule);

test("flags your host names, git server addresses, tailnet names and secrets", () => {
  expect(rules("ssh host-a")).toContain("host-value");
  expect(rules('const h = ["host-a", "host-b"]')).toContain("host-quoted");
  expect(rules("url = foo.example-tailnet.ts.net")).toContain("tailnet-domain");
  expect(rules("git@gitserver:org/repo.git")).toContain("git-host");
  expect(rules("-----BEGIN OPENSSH PRIVATE KEY-----")).toContain("private-key");
  expect(rules(`t = "ghp_${"a".repeat(36)}"`)).toContain("github-token");
  expect(rules("mail me@gmail.com")).toContain("email");
});

test("leaves ordinary words, placeholders and reserved emails alone", () => {
  expect(rules("no brew on this host-a-like box: nothing to check")).toEqual([]);
  expect(rules('x ?? "host-k"')).toEqual([]);
  expect(rules('apiKey = "your-key-goes-here-1234"')).toEqual([]);
  expect(rules("me@example.com")).toEqual([]);
});

test("without host names the host rules are off", () => {
  const none = (t: string) => ossScanText("f", t, [], rulesFor([])).map((f) => f.rule);
  expect(none("ssh host-a")).toEqual([]);
  expect(none("url = foo.example-tailnet.ts.net")).toContain("tailnet-domain");
  expect(scanHosts("host-a, host-b,bad name")).toEqual(["host-a", "host-b"]);
  expect(scanHosts(undefined, "/nonexistent/.publish-hosts")).toEqual([]);
});

test(".publish-allow drops only a matching rule and exact path", () => {
  const allow = parseAllow("# fixtures\nemail\ttest/a.json\n*\tdata/b.txt\n");
  const f = (file: string, rule: string) => ({ file, line: 1, rule });
  const kept = dropAllowed([f("test/a.json", "email"), f("test/a.json", "github-token"), f("data/b.txt", "host-quoted"), f("test/c.json", "email")], allow);
  expect(kept.map((k) => `${k.file} ${k.rule}`)).toEqual(["test/a.json github-token", "test/c.json email"]);
});

const LOCAL = "# fleet names, one regex per line\n\n\\bzz-host-[0-9]+\\b\n  qq-gitbox:\\d+  # not a comment: part of the regex\n";

test("a local patterns file is one regex per line: comments and blank lines skipped, each rule named by its line number", () => {
  const rules = parseLocalPatterns(LOCAL);
  expect(rules.map((r) => r.rule)).toEqual(["local-3", "local-4"]);
  const hit = (t: string) => ossScanText("f", t, [], rules).map((f) => f.rule);
  expect(hit("ssh ZZ-HOST-12")).toEqual(["local-3"]);
  expect(hit("zz-host-x")).toEqual([]);
});

test("an invalid or empty-matching pattern fails with its line number and never the pattern", () => {
  const msg = (text: string) => {
    try {
      parseLocalPatterns(text);
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  };
  expect(msg("# c\nzz-secret(\n")).toBe("local patterns line 2 is not a valid regular expression");
  expect(msg("ok\n(zz-secret)*\n")).toBe("local patterns line 2 matches the empty string");
  expect(msg("ok\nzz-secret\n")).toBe("");
});

test("the local file path is OUPDATE_SCAN_PATTERNS, else one outside the repo under the home directory", () => {
  expect(localPatternsPath({ OUPDATE_SCAN_PATTERNS: "/p/x.txt" })).toBe("/p/x.txt");
  expect(localPatternsPath({ HOME: "/h" })).toBe("/h/.config/oupdate/scan-patterns.txt");
  // An empty variable is not a path, and an empty HOME does not make a relative one.
  expect(localPatternsPath({ OUPDATE_SCAN_PATTERNS: "", HOME: "/h" })).toBe("/h/.config/oupdate/scan-patterns.txt");
  expect(localPatternsPath({ HOME: "" }).startsWith("/")).toBe(true);
});

test("a missing local file is no rules and said once; an unreadable one throws", () => {
  const said: string[] = [];
  expect(loadLocalPatterns("/p/none.txt", () => undefined, (l) => said.push(l))).toEqual([]);
  expect(said).toEqual(["oss-scan: no local patterns loaded (/p/none.txt not found)"]);
  expect(loadLocalPatterns("/p/none.txt", () => undefined, (l) => said.push(l))).toEqual([]);
  expect(said).toHaveLength(1);
  expect(loadLocalPatterns("/p/ok.txt", () => LOCAL, (l) => said.push(l)).map((r) => r.rule)).toEqual(["local-3", "local-4"]);
  expect(said).toHaveLength(1);
  expect(() => loadLocalPatterns("/p/x.txt", () => { throw new Error("EACCES: permission denied"); })).toThrow("local patterns /p/x.txt cannot be read");
});

test("the scan CLI: local patterns flag a tracked file without printing the pattern; a bad file exits 2; none says so", () => {
  const dir = mkdtempSync(join(tmpdir(), "oss-scan-"));
  const sh = (args: string[], env: Record<string, string> = {}) => spawnSync(args[0]!, args.slice(1), { cwd: dir, env: { PATH: process.env.PATH!, HOME: dir, ...env }, encoding: "utf8" });
  sh(["git", "init", "-q"]);
  writeFileSync(join(dir, "f.txt"), "connect to zz-host-7 now\n");
  sh(["git", "add", "f.txt"]);
  const run = (env: Record<string, string>) => sh(["bun", join(import.meta.dir, "..", "scripts", "oss-scan.ts")], env);
  const good = join(dir, "good.txt");
  writeFileSync(good, "# local\n\\bzz-host-[0-9]+\\b\n");
  const hit = run({ OUPDATE_SCAN_PATTERNS: good });
  expect(hit.status).toBe(1);
  expect(hit.stdout).toContain("f.txt:1 local-2");
  expect(hit.stdout).toContain("1 local patterns");
  expect(hit.stdout + hit.stderr).not.toContain("zz-host");
  const bad = join(dir, "bad.txt");
  writeFileSync(bad, "# local\nzz-host-(\n");
  const broke = run({ OUPDATE_SCAN_PATTERNS: bad });
  expect(broke.status).toBe(2);
  expect(broke.stderr).toContain("local patterns line 2 is not a valid regular expression");
  expect(broke.stdout + broke.stderr).not.toContain("zz-host");
  const none = run({});
  expect(none.status).toBe(0);
  expect(none.stderr).toContain("oss-scan: no local patterns loaded (~/.config/oupdate/scan-patterns.txt not found)");
  // A path that exists but cannot be read as a file (here a directory) is loud, never skipped.
  const dirErr = run({ OUPDATE_SCAN_PATTERNS: dir });
  expect(dirErr.status).toBe(2);
  expect(dirErr.stderr).toContain("cannot be read (EISDIR)");
});

// A listing that fails or lists nothing, or a tracked file the worktree lacks, scanned nothing (or less than it says):
// that exits 2 and never reads as a clean tree. eval check 6 reads the same as a failed check, never a pass.
test("the scan CLI exits 2 when git ls-files fails, lists nothing, or names a file the worktree lacks", () => {
  const script = join(import.meta.dir, "..", "scripts", "oss-scan.ts");
  const dirs: string[] = [];
  const mk = () => (dirs.push(mkdtempSync(join(tmpdir(), "oss-scan-list-"))), dirs.at(-1)!);
  try {
    const sh = (dir: string, args: string[], env: Record<string, string> = {}) =>
      spawnSync(args[0]!, args.slice(1), { cwd: dir, env: { PATH: process.env.PATH!, HOME: dir, ...env }, encoding: "utf8" });
    const nogit = mk();
    writeFileSync(join(nogit, "a.txt"), "hello\n");
    const failed = sh(nogit, ["bun", script], { GIT_DIR: join(nogit, "no-such-git-dir") });
    expect(failed.status).toBe(2);
    expect(failed.stderr).toContain("nothing was scanned");
    const empty = mk();
    sh(empty, ["git", "init", "-q"]);
    const none = sh(empty, ["bun", script]);
    expect(none.status).toBe(2);
    expect(none.stderr).toContain("nothing was scanned");
    const gone = mk();
    sh(gone, ["git", "init", "-q"]);
    writeFileSync(join(gone, "a.txt"), "hello\n");
    writeFileSync(join(gone, "b.txt"), "hello\n");
    sh(gone, ["git", "add", "a.txt", "b.txt"]);
    expect(sh(gone, ["bun", script]).status).toBe(0);
    rmSync(join(gone, "b.txt"));
    const missing = sh(gone, ["bun", script]);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain("b.txt");
  } finally {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }
});

test("eval check 6 fails, not passes, on a failed listing, and still reads a normal tree", () => {
  const nogit = mkdtempSync(join(tmpdir(), "oss-scan-eval-"));
  const prev = process.env.GIT_DIR;
  process.env.GIT_DIR = join(nogit, "no-such-git-dir");
  try {
    const r = checkOpenSource(undefined, undefined, nogit);
    expect(r.status).toBe("fail");
    expect(r.detail).toContain("nothing was scanned");
  } finally {
    if (prev === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prev;
  }
  const ok = mkdtempSync(join(tmpdir(), "oss-scan-eval-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: ok });
    writeFileSync(join(ok, "a.txt"), "hello\n");
    spawnSync("git", ["add", "a.txt"], { cwd: ok });
    const r = checkOpenSource(undefined, undefined, ok);
    expect(r.status).toBe("not run");
    expect(r.detail).toStartWith("1 files, 0 findings");
  } finally {
    rmSync(nogit, { recursive: true, force: true });
    rmSync(ok, { recursive: true, force: true });
  }
});

test("the scan CLI exits 2 below the repository root, with no git to run, or for a file replaced by a link to nothing", () => {
  const script = join(import.meta.dir, "..", "scripts", "oss-scan.ts");
  const dir = mkdtempSync(join(tmpdir(), "oss-scan-root-"));
  try {
    const sh = (cwd: string, args: string[], env: Record<string, string> = {}) =>
      spawnSync(args[0]!, args.slice(1), { cwd, env: { PATH: process.env.PATH!, HOME: dir, ...env }, encoding: "utf8" });
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "a.txt"), "hello\n");
    writeFileSync(join(dir, "b.txt"), "hello\n");
    symlinkSync("no-such-target", join(dir, "link"));
    sh(dir, ["git", "init", "-q"]);
    sh(dir, ["git", "add", "-A"]);
    const ok = sh(dir, ["bun", script]);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("3 files, 1 link to nothing skipped");
    const sub = sh(join(dir, "sub"), ["bun", script]);
    expect(sub.status).toBe(2);
    expect(sub.stderr).toContain("repository root");
    mkdirSync(join(dir, "bin"));
    symlinkSync(process.execPath, join(dir, "bin", "bun"));
    const nogit = sh(dir, [join(dir, "bin", "bun"), script], { PATH: join(dir, "bin") });
    expect(nogit.status).toBe(2);
    expect(nogit.stderr).toContain("nothing was scanned");
    rmSync(join(dir, "b.txt"));
    symlinkSync("no-such-target", join(dir, "b.txt"));
    const relinked = sh(dir, ["bun", script]);
    expect(relinked.status).toBe(2);
    expect(relinked.stderr).toContain("b.txt");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scanTracked on another directory reads that checkout's .publish-hosts; eval check 6 passes a clean tree", () => {
  const dir = mkdtempSync(join(tmpdir(), "oss-scan-hosts-"));
  const prev = process.env.OUPDATE_SCAN_HOSTS;
  delete process.env.OUPDATE_SCAN_HOSTS;
  try {
    spawnSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(join(dir, ".publish-hosts"), "zz-box\n");
    writeFileSync(join(dir, "a.txt"), "ssh zz-box uptime\n");
    spawnSync("git", ["add", "a.txt"], { cwd: dir });
    expect(scanTracked([], dir).findings.map((f) => `${f.file}:${f.rule}`)).toEqual(["a.txt:host-value"]);
    writeFileSync(join(dir, "a.txt"), "hello\n");
    const pass = [{ n: 1, name: "x", status: "pass" as const, detail: "" }];
    expect(checkOpenSource(pass, undefined, dir).status).toBe("pass");
    expect(() => scanTracked([], join(dir, "no-such-dir"))).toThrow(ScanListingError);
    const links = mkdtempSync(join(tmpdir(), "oss-scan-links-"));
    try {
      symlinkSync("no-such-target", join(links, "link"));
      spawnSync("git", ["init", "-q"], { cwd: links });
      spawnSync("git", ["add", "-A"], { cwd: links });
      expect(() => scanTracked([], links)).toThrow("read no file");
    } finally {
      rmSync(links, { recursive: true, force: true });
    }
  } finally {
    if (prev !== undefined) process.env.OUPDATE_SCAN_HOSTS = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

// A git that fails after printing part of a listing, or prints names that are not UTF-8 (two raw names could decode to
// one), gives no listing to trust; a deleted tracked link is missing like any tracked path; a tree with only files the
// scan excludes read nothing. Each throws, never a clean pass.
test("scanTracked throws on a failing or non-UTF-8 listing, a deleted tracked link, or only excluded files", () => {
  const dir = mkdtempSync(join(tmpdir(), "oss-scan-fakegit-"));
  const mod = join(import.meta.dir, "..", "scripts", "oss-scan.ts");
  try {
    writeFileSync(join(dir, "a.txt"), "hello\n");
    writeFileSync(join(dir, "bun.lock"), "{}\n");
    mkdirSync(join(dir, "bin"));
    // In a child process, so the fake git leads PATH from its start.
    const fake = (ls: string) => {
      writeFileSync(join(dir, "bin", "git"), `#!/bin/sh\ncase "$1" in rev-parse) exit 0;; ls-files) ${ls};; esac\nexit 1\n`, { mode: 0o755 });
      const code = `const { scanTracked } = await import(${JSON.stringify(mod)}); try { const r = scanTracked([], ${JSON.stringify(dir)}); console.log("files " + r.files + (r.skipped ? " skipped " + r.skipped : "")); } catch (e) { console.log("threw " + e.constructor.name + ": " + e.message); }`;
      return spawnSync(process.execPath, ["-e", code], { cwd: dir, env: { PATH: `${join(dir, "bin")}:${process.env.PATH}`, HOME: dir }, encoding: "utf8" }).stdout.trim();
    };
    expect(fake(String.raw`printf '100644 0 0\ta.txt\000'; exit 0`)).toBe("files 1");
    expect(fake(String.raw`printf '100644 0 0\ta.txt\000'; exit 1`)).toStartWith("threw ScanListingError: git ls-files failed");
    expect(fake(String.raw`printf '100644 0 0\ta.txt\000100644 0 0\tb\377.txt\000'; exit 0`)).toContain("ScanListingError: git ls-files listed a name that is not UTF-8");
    expect(fake(String.raw`printf '100644 0 0\tbun.lock\000'; exit 0`)).toContain("ScanListingError: read no file");
    // A record that does not read "<mode> <object> <stage>\t<path>" is a listing not to trust, never a path to drop.
    expect(fake(String.raw`printf '100644 0 0\ta.txt\000b.txt\000'; exit 0`)).toContain("ScanListingError: git ls-files printed a malformed record");
    // A submodule (mode 160000) is another repository's tree: skipped and counted, not read as a file.
    mkdirSync(join(dir, "mod"));
    expect(fake(String.raw`printf '100644 0 0\ta.txt\000160000 0 0\tmod\000'; exit 0`)).toBe("files 2 skipped 1");
    symlinkSync("a.txt", join(dir, "link"));
    expect(fake(String.raw`printf '100644 0 0\ta.txt\000120000 0 0\tlink\000'; exit 0`)).toBe("files 2");
    rmSync(join(dir, "link"));
    expect(fake(String.raw`printf '100644 0 0\ta.txt\000120000 0 0\tlink\000'; exit 0`)).toContain("missing from the worktree, not scanned: link");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
