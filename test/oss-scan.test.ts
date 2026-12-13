import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dropAllowed, loadLocalPatterns, localPatternsPath, ossScanText, parseAllow, parseLocalPatterns, rulesFor, scanHosts } from "../scripts/oss-scan.ts";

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
