#!/usr/bin/env bun
// Open-source scan (eval check 6): fails on your own host names used as values (an ssh target, a host key, a
// quoted name, a git server address), tailnet names, secrets and personal emails in git-tracked files.
// It builds on scripts/scan.ts (home paths, tailnet names, private IPs, non-reserved
// emails, deny list) and adds hostname and secret rules. A floor of known patterns,
// not proof. Exit 0 only with no findings; 1 on a finding; 2 when the scan could not run (a deny list or local
// patterns file that cannot be used, a failed or empty `git ls-files`, a run below the repository root, or a tracked
// file missing from the worktree).
//
// usage: bun scripts/oss-scan.ts [--json]
// Env: OUPDATE_SCAN_DENY (file outside the repo, one word per line), as for scan.ts.
//      OUPDATE_SCAN_HOSTS (comma list): your host names; without it, a .publish-hosts file in the current
//      directory (one name per line, # comments). With neither, the host rules are off.
//      OUPDATE_SCAN_PATTERNS (file): your own fleet patterns, one regex per line (# comments), else
//      ~/.config/oupdate/scan-patterns.txt. A missing file means the generic rules only (said once); an unreadable
//      or invalid one exits 2. A finding names the line (local-<n>), never the pattern.

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { scanText, type Finding } from "./scan.ts";

export type ScanRule = { rule: string; re: RegExp };
export class LocalPatternsError extends Error {}

/** Where the local patterns file is read from: OUPDATE_SCAN_PATTERNS, else a file outside the repo. */
export function localPatternsPath(env: Record<string, string | undefined> = process.env): string {
  return env.OUPDATE_SCAN_PATTERNS || join(env.HOME || homedir(), ".config", "oupdate", "scan-patterns.txt");
}

/**
 * The rules of a local patterns file: one regex per line (case-insensitive), blank lines and lines starting with # skipped.
 * Each rule is named "local-<line number>", so a finding never prints the pattern. An invalid regex, or one that matches the
 * empty string (it would flag every line), throws a LocalPatternsError naming the line and nothing of the pattern.
 */
export function parseLocalPatterns(text: string): ScanRule[] {
  const out: ScanRule[] = [];
  text.split("\n").forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    let re: RegExp;
    try {
      re = new RegExp(line, "i");
    } catch {
      throw new LocalPatternsError(`local patterns line ${i + 1} is not a valid regular expression`);
    }
    if (re.test("")) throw new LocalPatternsError(`local patterns line ${i + 1} matches the empty string`);
    out.push({ rule: `local-${i + 1}`, re });
  });
  return out;
}

/** The text of a file; undefined only when it does not exist, any other failure throws. */
function readStrict(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

let said = false;
/** A path as shown: the home directory as ~, so the message names no user. */
const tilde = (p: string) => (p.startsWith(homedir() + "/") ? `~${p.slice(homedir().length)}` : p);
/** Loads the local patterns file: a missing file is no rules (said once); an unreadable or invalid one throws. */
export function loadLocalPatterns(path: string = localPatternsPath(), read: (p: string) => string | undefined = readStrict, say: (l: string) => void = (l) => console.error(l)): ScanRule[] {
  let text: string | undefined;
  try {
    text = read(path);
  } catch (e) {
    throw new LocalPatternsError(`local patterns ${tilde(path)} cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"})`);
  }
  if (text === undefined) {
    if (!said) say(`oss-scan: no local patterns loaded (${tilde(path)} not found)`);
    said = true;
    return [];
  }
  return parseLocalPatterns(text);
}

/** True when the path exists, a dangling symlink included (git tracks the link, not its target). */
const lexists = (p: string) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

// The scanner and its test hold the patterns and sample hits, so they are not scanned.
const SELF = new Set(["scripts/oss-scan.ts", "test/oss-scan.test.ts"]);
/** Your host names: OUPDATE_SCAN_HOSTS, else ./.publish-hosts, else none. */
export function scanHosts(env: string | undefined = process.env.OUPDATE_SCAN_HOSTS, file = ".publish-hosts"): string[] {
  const text = env ?? (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => !l.trim().startsWith("#")).join(",") : "");
  return text.split(",").map((s) => s.trim()).filter((s) => /^[A-Za-z0-9-]+$/.test(s));
}

/** The host rules for `hosts` (none without hosts), then the secret rules. */
export function rulesFor(hosts: string[]): { rule: string; re: RegExp }[] {
  const H = `(?:${hosts.join("|")})`;
  const named = hosts.length
    ? [
        { rule: "host-fqdn", re: new RegExp(`\\b${H}\\.(?:local|lan|home|internal|ts\\.net)\\b`, "i") },
        { rule: "host-value", re: new RegExp(`(?:--host[ =]|\\bssh(?: -\\w+)* (?:\\w+@)?|\\bhost(?:name)?["']?\\s*[:=]\\s*["'])${H}\\b(?![-.\\w])`, "i") },
        { rule: "host-quoted", re: new RegExp(`(?<![?|])(?:^|[\\s,:=\\[(])(["'])${H}\\1(?=\\s*[,\\]):}]|\\s*$)`, "i") },
        { rule: "git-host", re: new RegExp(`(?:\\b[\\w.-]+@${H}\\b|\\bssh:\\/\\/(?:[\\w.-]+@)?${H}\\b)(?![-.\\w])`, "i") },
      ]
    : [];
  return [{ rule: "tailnet-domain", re: /\.ts\.net\b/i }, ...named, ...SECRET_RULES];
}

const SECRET_RULES: { rule: string; re: RegExp }[] = [
  // Secrets
  { rule: "private-key", re: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/ },
  { rule: "aws-key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { rule: "github-token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { rule: "api-token", re: /\b(?:sk-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20})\b/ },
  { rule: "jwt", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { rule: "secret-assignment", re: /\b(?:api[_-]?key|secret|passw(?:or)?d|token)["']?\s*[:=]\s*["'][A-Za-z0-9+\/_=-]{16,}["']/i },
  { rule: "url-credentials", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s\/:@"']+:[^\s\/@"']+@[^\s\/"']+/i },
];

// Placeholder values are not secrets.
const PLACEHOLDER = /(example|placeholder|your[-_ ]|xxxx|<[a-z-]+>|\$\{|dummy|fake|redacted|changeme)/i;

let RULES: { rule: string; re: RegExp }[] | undefined;
/** The host, tailnet and secret rules, then the local patterns. */
export const defaultRules = () => (RULES ??= [...rulesFor(scanHosts()), ...loadLocalPatterns()]);

export function ossScanText(file: string, text: string, deny: string[] = [], rules: { rule: string; re: RegExp }[] = defaultRules()): Finding[] {
  const out = scanText(file, text, deny);
  text.split("\n").forEach((l, i) => {
    for (const { rule, re } of rules) if (re.test(l) && !(rule.includes("secret") || rule === "url-credentials" ? PLACEHOLDER.test(l) : false)) out.push({ file, line: i + 1, rule });
  });
  const seen = new Set<string>();
  return out.filter((f) => !seen.has(`${f.line}:${f.rule}`) && seen.add(`${f.line}:${f.rule}`));
}

// .publish-allow: "<rule><TAB><path>" lines, the same file prepublish-check reads. A finding
// whose rule (or "*") and exact path match is dropped: fixtures and dataset paths that look
// like host values or emails.
export function parseAllow(text: string): { rule: string; path: string }[] {
  return text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => {
    const [rule, path] = l.split("\t");
    return { rule: (rule ?? "").trim(), path: (path ?? "").trim() };
  }).filter((a) => a.rule && a.path);
}

export function dropAllowed(findings: Finding[], allow: { rule: string; path: string }[]): Finding[] {
  return findings.filter((f) => !allow.some((a) => (a.rule === f.rule || a.rule === "*") && a.path === f.file));
}

/** The scan could not cover the tracked files: a failed or empty listing, or a tracked file the worktree lacks. */
export class ScanListingError extends Error {}

/**
 * The tracked paths of the repository at `cwd`, each with what git tracks it as. Throws a
 * ScanListingError when git cannot start or fails, when `cwd` is below the repository root (git would list only that
 * subtree), when it lists nothing, or when a record or name cannot be read.
 */
/** A tracked path and what git tracks it as: a file, a symlink (mode 120000) or a submodule (mode 160000). */
type Tracked = { path: string; kind: "file" | "link" | "module" };

function listTracked(cwd: string): Tracked[] {
  const run = (args: string[]) => {
    try {
      return Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    } catch {
      return undefined;
    }
  };
  const prefix = run(["rev-parse", "--show-prefix"]);
  const listed = prefix?.exitCode === 0 && new TextDecoder().decode(prefix.stdout).trim() === "" ? run(["ls-files", "-s", "-z"]) : undefined;
  let text = "";
  try {
    // Fatal: two raw names that are not UTF-8 could decode to one path, and the other would never be checked.
    if (listed?.exitCode === 0) text = new TextDecoder("utf-8", { fatal: true }).decode(listed.stdout);
  } catch {
    throw new ScanListingError("git ls-files listed a name that is not UTF-8, nothing was scanned");
  }
  const seen = new Map<string, Tracked["kind"]>();
  for (const entry of text.split("\0")) {
    if (entry === "") continue;
    // "<mode> <object> <stage>\t<path>"; a conflicted path is listed once per stage. Any other record is a listing not
    // to trust (dropping it would scan less than the index).
    const m = /^(\d{6}) [0-9a-f]+ \d\t(.+)$/s.exec(entry);
    if (!m) throw new ScanListingError("git ls-files printed a malformed record, nothing was scanned");
    seen.set(m[2]!, m[1] === "120000" ? "link" : m[1] === "160000" ? "module" : "file");
  }
  if (seen.size === 0) throw new ScanListingError("git ls-files failed or listed no files (run it from the repository root), nothing was scanned");
  return [...seen].map(([path, kind]) => ({ path, kind }));
}

/**
 * Scans the git-tracked files of `cwd` (with that checkout's .publish-hosts and .publish-allow). Throws a
 * ScanListingError when the listing cannot be had (see listTracked) or a tracked file is missing from the worktree:
 * a scan that read nothing, or less than the index, must not read as clean. Only a path git tracks as a symlink may
 * point at nothing (git tracks the link, not its target); it is skipped and counted, as is a submodule (another
 * repository's tree, not a file to read).
 */
export function scanTracked(deny: string[] = [], cwd = "."): { files: number; skipped: number; findings: Finding[] } {
  const tracked = listTracked(cwd);
  const at = (f: string) => join(cwd, f);
  const rules = cwd === "." ? defaultRules() : [...rulesFor(scanHosts(process.env.OUPDATE_SCAN_HOSTS, at(".publish-hosts"))), ...loadLocalPatterns()];
  // A regular file is found missing by its read itself, so one that vanishes during the scan is missing too.
  const missing: string[] = [];
  let skipped = 0;
  let read = 0;
  const findings = tracked.flatMap((t) => {
    if (t.kind === "link" && !lexists(at(t.path))) return (missing.push(t.path), []);
    if (t.kind === "module" || (t.kind === "link" && !existsSync(at(t.path)))) return (skipped++, []);
    if (t.path === "bun.lock" || SELF.has(t.path)) return existsSync(at(t.path)) ? [] : (missing.push(t.path), []);
    let buf: Buffer;
    try {
      buf = readFileSync(at(t.path));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      return (missing.push(t.path), []);
    }
    read++;
    return buf.includes(0) ? [] : ossScanText(t.path, buf.toString("utf8"), deny, rules);
  });
  if (missing.length) throw new ScanListingError(`${missing.length} tracked file(s) missing from the worktree, not scanned: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", ..." : ""}`);
  if (read === 0) throw new ScanListingError("read no file (every tracked path is excluded, a submodule or a link to nothing), nothing was scanned");
  const allowFile = join(cwd, ".publish-allow");
  const allow = existsSync(allowFile) ? parseAllow(readFileSync(allowFile, "utf8")) : [];
  return { files: tracked.length, skipped, findings: dropAllowed(findings, allow) };
}

if (import.meta.main) {
  const denyFile = process.env.OUPDATE_SCAN_DENY;
  const deny = denyFile && existsSync(denyFile) ? readFileSync(denyFile, "utf8").split("\n").map((s) => s.trim()).filter(Boolean) : [];
  if (denyFile && deny.length === 0) {
    console.error(`oss-scan: OUPDATE_SCAN_DENY=${denyFile} is missing or empty`);
    process.exit(2);
  }
  let local = 0;
  try {
    local = defaultRules().filter((r) => r.rule.startsWith("local-")).length;
  } catch (e) {
    if (!(e instanceof LocalPatternsError)) throw e;
    console.error(`oss-scan: ${e.message}`);
    process.exit(2);
  }
  let scanned: ReturnType<typeof scanTracked>;
  try {
    scanned = scanTracked(deny);
  } catch (e) {
    if (!(e instanceof ScanListingError)) throw e;
    console.error(`oss-scan: ${e.message}`);
    process.exit(2);
  }
  const { files, skipped, findings } = scanned;
  if (process.argv.includes("--json")) console.log(JSON.stringify(findings));
  else for (const f of findings) console.log(`${f.file}:${f.line} ${f.rule}`);
  console.log(`oss-scan: ${files} files${skipped ? `, ${skipped} link${skipped > 1 ? "s" : ""} to nothing skipped` : ""}, ${findings.length} findings${deny.length ? `, deny list ${deny.length} words` : ", no deny list"}${local ? `, ${local} local patterns` : ""}`);
  process.exit(findings.length ? 1 : 0);
}
