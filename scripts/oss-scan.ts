#!/usr/bin/env bun
// Open-source scan (eval check 6): fails on your own host names used as values (an ssh target, a host key, a
// quoted name, a git server address), tailnet names, secrets and personal emails in git-tracked files.
// It builds on scripts/scan.ts (home paths, tailnet names, private IPs, non-reserved
// emails, deny list) and adds hostname and secret rules. A floor of known patterns,
// not proof. Exit 0 only with no findings.
//
// usage: bun scripts/oss-scan.ts [--json]
// Env: OUPDATE_SCAN_DENY (file outside the repo, one word per line), as for scan.ts.
//      OUPDATE_SCAN_HOSTS (comma list): your host names; without it, a .publish-hosts file in the current
//      directory (one name per line, # comments). With neither, the host rules are off.
//      OUPDATE_SCAN_PATTERNS (file): your own fleet patterns, one regex per line (# comments), else
//      ~/.config/oupdate/scan-patterns.txt. A missing file means the generic rules only (said once); an unreadable
//      or invalid one exits 2. A finding names the line (local-<n>), never the pattern.

import { existsSync, readFileSync } from "node:fs";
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

export function scanTracked(deny: string[] = []): { files: number; findings: Finding[] } {
  const files = new TextDecoder().decode(Bun.spawnSync(["git", "ls-files", "-z"]).stdout).split("\0").filter(Boolean);
  const findings = files.filter((f) => f !== "bun.lock" && !SELF.has(f) && existsSync(f)).flatMap((f) => {
    const buf = readFileSync(f);
    return buf.includes(0) ? [] : ossScanText(f, buf.toString("utf8"), deny);
  });
  const allow = existsSync(".publish-allow") ? parseAllow(readFileSync(".publish-allow", "utf8")) : [];
  return { files: files.length, findings: dropAllowed(findings, allow) };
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
  const { files, findings } = scanTracked(deny);
  if (process.argv.includes("--json")) console.log(JSON.stringify(findings));
  else for (const f of findings) console.log(`${f.file}:${f.line} ${f.rule}`);
  console.log(`oss-scan: ${files} files, ${findings.length} findings${deny.length ? `, deny list ${deny.length} words` : ", no deny list"}${local ? `, ${local} local patterns` : ""}`);
  process.exit(findings.length ? 1 : 0);
}
