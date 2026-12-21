// Public-repo hygiene scan over tracked files: home paths, tailnet names,
// CGNAT addresses, non-reserved emails, and an operator deny list read from
// OUPDATE_SCAN_DENY (a file outside the repo, one word per line). It is a
// floor of known patterns, not proof.
//
// Known findings (test fixtures that must hold such a value) sit in
// scripts/scan-baseline.json, keyed by file, rule and lineHash of the line's
// text, never the line number, so an edit elsewhere in the file keeps the key.
// One entry covers one finding. A finding in the baseline does not fail the
// scan; one that is not fails it and prints the entry that would cover it. An
// entry that matches nothing is reported for pruning and does not fail.
//
// Exit codes: 0 no new finding; 1 a finding not in the baseline (an unexpected error, such as an unreadable
// tracked file or deny list, also ends with 1); 2 the scan could not run: an unreadable or malformed baseline, a deny list
// that is missing or empty, a failed `git ls-files`, a run below the repository root or a repository with no tracked file, a tracked file missing
// from the worktree, or a scan that read no file (nothing, or less than the index, was scanned, which must not
// read as a clean tree).

import { readFileSync, existsSync, lstatSync } from "node:fs";

/** True when the path exists, a dangling symlink included. */
function lexists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

export interface BaselineEntry {
  file: string;
  rule: string;
  hash: string;
}

export const BASELINE_FILE = "scripts/scan-baseline.json";

export interface Finding {
  file: string;
  line: number;
  rule: string;
}

const RULES: { rule: string; re: RegExp }[] = [
  { rule: "home-path", re: /\/(Users|home)\/[A-Za-z0-9._-]+/ },
  { rule: "tailnet", re: /\b[a-z0-9-]+\.ts\.net\b/i },
  { rule: "cgnat-ip", re: /\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/ },
  { rule: "private-ip", re: /\b(192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/ },
];

const EMAIL = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+\.)+[A-Za-z]{2,}\b/g;
const RESERVED = /(^|\.)(example\.(com|org|net)|test|invalid|localhost|noreply\.github\.com|users\.noreply\.invalid)$/i;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function scanText(file: string, text: string, deny: string[] = []): Finding[] {
  const out: Finding[] = [];
  const denyRe = deny.length ? new RegExp(`\\b(${deny.map(escapeRe).join("|")})\\b`, "i") : undefined;
  text.split("\n").forEach((l, i) => {
    for (const { rule, re } of RULES) if (re.test(l)) out.push({ file, line: i + 1, rule });
    for (const m of l.matchAll(EMAIL)) {
      const domain = m[0].split("@")[1]!;
      if (!RESERVED.test(domain)) out.push({ file, line: i + 1, rule: "email" });
    }
    if (denyRe?.test(l)) out.push({ file, line: i + 1, rule: "deny-list" });
  });
  return out;
}

// sha256 of the line text, first 16 hex characters: the baseline never holds the text itself.
export function lineHash(line: string): string {
  return new Bun.CryptoHasher("sha256").update(line).digest("hex").slice(0, 16);
}

// Split findings into those an entry covers and new ones; entries left over are stale.
export function applyBaseline(
  findings: (Finding & { hash: string })[],
  baseline: BaselineEntry[],
): { known: (Finding & { hash: string })[]; fresh: (Finding & { hash: string })[]; stale: BaselineEntry[] } {
  const keyOf = (e: BaselineEntry) => `${e.file}\0${e.rule}\0${e.hash}`;
  const left = new Map<string, BaselineEntry[]>();
  for (const e of baseline) left.set(keyOf(e), [...(left.get(keyOf(e)) ?? []), e]);
  const known: (Finding & { hash: string })[] = [];
  const fresh: (Finding & { hash: string })[] = [];
  for (const f of findings) {
    const pool = left.get(keyOf(f));
    if (pool?.length) {
      pool.pop();
      known.push(f);
    } else fresh.push(f);
  }
  return { known, fresh, stale: [...left.values()].flat() };
}

function readBaseline(path: string): BaselineEntry[] {
  if (!existsSync(path)) return [];
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  const list = (raw as { findings?: unknown } | null)?.findings;
  if (!Array.isArray(list) || !list.every((e) => typeof e?.file === "string" && typeof e?.rule === "string" && typeof e?.hash === "string"))
    throw new Error(`${path}: expected {"findings": [{"file", "rule", "hash"}, ...]}`);
  return list.map((e) => ({ file: e.file, rule: e.rule, hash: e.hash }));
}

/**
 * The tracked paths of the repository at the current directory, each with whether git tracks it as a symlink
 * (mode 120000). undefined when the listing cannot be had: git missing or failing, a name that is not UTF-8, or a directory below the
 * repository root (git would list only that subtree, a partial scan that would read as the whole tree).
 */
export function listTracked(cwd = "."): { path: string; link: boolean }[] | { malformed: true } | undefined {
  const run = (args: string[]) => {
    try {
      return Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    } catch {
      return undefined;
    }
  };
  const prefix = run(["rev-parse", "--show-prefix"]);
  if (prefix?.exitCode !== 0 || new TextDecoder().decode(prefix.stdout).trim() !== "") return undefined;
  const listed = run(["ls-files", "-s", "-z"]);
  if (listed?.exitCode !== 0) return undefined;
  let text: string;
  try {
    // Fatal: two raw names that are not UTF-8 could decode to one path, and the other would never be checked.
    text = new TextDecoder("utf-8", { fatal: true }).decode(listed.stdout);
  } catch {
    return undefined;
  }
  const seen = new Map<string, boolean>();
  for (const entry of text.split("\0")) {
    if (entry === "") continue;
    // "<mode> <object> <stage>\t<path>"; a conflicted path is listed once per stage. Any other record is a listing not
    // to trust (dropping it would scan less than the index).
    const m = /^(\d{6}) [0-9a-f]+ \d\t(.+)$/s.exec(entry);
    if (!m) return { malformed: true };
    seen.set(m[2]!, m[1] === "120000");
  }
  return [...seen].map(([path, link]) => ({ path, link }));
}

if (import.meta.main) {
  const listing = listTracked();
  if (listing && "malformed" in listing) {
    console.error("scan: git ls-files printed a malformed record, nothing was scanned");
    process.exit(2);
  }
  const tracked = listing;
  const files = (tracked ?? []).map((t) => t.path);
  // A failed listing (no repository, no git, a refused directory, a subdirectory) scans nothing or only part of the
  // tree: that must not read as a clean tree.
  if (!tracked || files.length === 0) {
    console.error("scan: git ls-files failed, listed no files or listed a name that is not UTF-8 (run it from the repository root), nothing was scanned");
    process.exit(2);
  }
  const denyFile = process.env.OUPDATE_SCAN_DENY;
  const deny = denyFile && existsSync(denyFile) ? readFileSync(denyFile, "utf8").split("\n").map((s) => s.trim()).filter(Boolean) : [];
  if (denyFile && deny.length === 0) {
    console.error(`scan: OUPDATE_SCAN_DENY=${denyFile} is missing or empty`);
    process.exit(2);
  }
  let baseline: BaselineEntry[];
  try {
    baseline = readBaseline(BASELINE_FILE);
  } catch (e) {
    console.error(`scan: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  }
  // A tracked file the worktree lacks is not scanned: say which and exit 2 rather than pass over less than the index.
  // Only a path git tracks as a symlink may point at nothing (git tracks the link, not its target); it is skipped and
  // counted. A regular file is found missing by its read itself, so one that vanishes during the scan is missing too.
  const missing: string[] = [];
  let skipped = 0;
  const findings = tracked.flatMap((t) => {
    if (t.link && !lexists(t.path)) return (missing.push(t.path), []);
    if (t.link && !existsSync(t.path)) return (skipped++, []);
    let text: string;
    try {
      text = readFileSync(t.path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      return (missing.push(t.path), []);
    }
    const lines = text.split("\n");
    return scanText(t.path, text, deny).map((x) => ({ ...x, hash: lineHash(lines[x.line - 1]!) }));
  });
  if (missing.length) {
    console.error(`scan: ${missing.length} tracked file(s) missing from the worktree, not scanned: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", ..." : ""}`);
    process.exit(2);
  }
  if (skipped === files.length) {
    console.error("scan: read no file (every tracked path is a link to nothing), nothing was scanned");
    process.exit(2);
  }
  const { known, fresh, stale } = applyBaseline(findings, baseline);
  for (const f of fresh) console.log(`${f.file}:${f.line} ${f.rule} ${f.hash} (not in baseline)`);
  for (const e of stale) console.log(`stale baseline entry: ${e.file} ${e.rule} ${e.hash} (matches nothing; prune it)`);
  console.log(
    `scan: ${files.length} files${skipped ? `, ${skipped} link${skipped > 1 ? "s" : ""} to nothing skipped` : ""}, ${findings.length} findings, ${known.length} in baseline${deny.length ? `, deny list ${deny.length} words` : ", no deny list"}`,
  );
  process.exit(fresh.length ? 1 : 0);
}
