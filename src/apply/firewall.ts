// The firewall-allow step and the grant for its root helper (scripts/fw-allow).
//
// On macOS the application firewall blocks an app that accepts incoming connections unless the app
// is allowed, and an entry is keyed by the binary's path. A Homebrew formula that is ad-hoc signed
// has a new keg path after every upgrade, so each upgrade needs the new path allowed again. The
// step checks each configured entry after the brew phase and, only when it is not allowed, runs the
// narrow root helper through `sudo -n`. The helper reads its entries from a root-owned config file
// and takes a name, never a path, so the sudoers grant carries no wildcard.
//
// `oupdate firewall-grant` prints the files that grant needs, from the config and the live brew
// prefix. It reads and prints; it writes nothing and needs no root.

import { createHash } from "node:crypto";
import { dirname, isAbsolute } from "node:path";
import { isStopping, type Exec } from "./exec.ts";
import { PhaseTimeout } from "./run-ctx.ts";

export const FW_HELPER = "/usr/local/sbin/fw-allow";
export const FW_CONF = "/private/etc/fw-allow.conf";
export const FW_SUDOERS = "/etc/sudoers.d/fw-allow";

/** One app to keep allowed: its resolver is `formula` + `bin` (a Homebrew keg binary) or an absolute `path`. */
export interface FirewallAllow {
  name: string;
  formula?: string;
  bin?: string;
  path?: string;
  /** "adhoc", or "devid:<10-character team id>". */
  signature: string;
}

type Obj = Record<string, unknown>;
const KEYS = ["name", "formula", "bin", "path", "signature"];
const NAME = /^[A-Za-z0-9._-]+$/;
/** The characters the helper accepts in a path (and so in a formula or bin): anything else it refuses. */
const SAFE = /^[A-Za-z0-9._/-]+$/;
/** One account name for the sudoers line: it starts with a lowercase letter or "_", so it cannot read as a User_Alias (ADMINS); sudoers' own `ALL` is refused apart from this pattern. */
const USER = /^[a-z_][A-Za-z0-9._-]*$/;
const SIGNATURE = /^(?:adhoc|devid:[A-Z0-9]{10})$/;

/** The config's `firewallAllow` list, validated; an invalid entry is an error that names it. */
export function parseFirewallAllow(v: unknown, where: string): FirewallAllow[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error(`${where} must be an array`);
  const seen = new Set<string>();
  return v.map((e, i) => {
    const w = `${where}[${i}]`;
    if (typeof e !== "object" || e === null || Array.isArray(e)) throw new Error(`${w} must be an object`);
    const o = e as Obj;
    for (const k of Object.keys(o)) if (!KEYS.includes(k)) throw new Error(`${w}: unknown key ${k}`);
    const text = (k: string): string | undefined => {
      if (o[k] === undefined) return undefined;
      if (typeof o[k] !== "string" || !o[k]) throw new Error(`${w}.${k} must be a non-empty string`);
      return o[k] as string;
    };
    const name = text("name");
    if (name === undefined) throw new Error(`${w}.name is required`);
    // The helper refuses a name with "..": refused here, where the entry is named.
    if (!NAME.test(name) || name.includes("..")) throw new Error(`${w}.name ${JSON.stringify(name)} must be letters, digits, ".", "_" and "-" (no "..")`);
    if (seen.has(name)) throw new Error(`${w}.name ${name} is listed twice`);
    seen.add(name);
    const formula = text("formula");
    const bin = text("bin");
    const path = text("path");
    if (path !== undefined && (formula !== undefined || bin !== undefined)) throw new Error(`${w} ${name}: give formula and bin, or path, not both`);
    if (path === undefined && (formula === undefined || bin === undefined)) throw new Error(`${w} ${name}: needs formula and bin, or path`);
    const plain = (k: string, s: string) => {
      if (!SAFE.test(s) || s.includes("..")) throw new Error(`${w}.${k} ${JSON.stringify(s)} may hold only letters, digits, ".", "_", "-" and "/", and no ".."`);
    };
    if (path !== undefined) {
      if (!isAbsolute(path)) throw new Error(`${w}.path ${JSON.stringify(path)} must be an absolute path`);
      plain("path", path);
      if (!pathRoot(path)) throw new Error(`${w}.path ${JSON.stringify(path)} must sit at least two directories deep (its root needs two components)`);
    } else {
      plain("formula", formula!);
      if (formula!.includes("/")) throw new Error(`${w}.formula ${JSON.stringify(formula)} must be a bare formula name`);
      plain("bin", bin!);
      if (isAbsolute(bin!)) throw new Error(`${w}.bin ${JSON.stringify(bin)} must be relative to the keg, e.g. bin/<tool>`);
    }
    const signature = text("signature");
    if (signature === undefined || !SIGNATURE.test(signature)) throw new Error(`${w}.signature must be "adhoc" or "devid:<10-character team id>"`);
    return { name, ...(formula !== undefined ? { formula, bin } : { path }), signature } as FirewallAllow;
  });
}

/** The root a `path` entry may sit under: its app bundle when it is inside one, else its directory; at least two components. */
export function pathRoot(path: string): string | undefined {
  const parts = path.split("/");
  const app = parts.findIndex((p) => p.endsWith(".app"));
  const root = app > 0 ? parts.slice(0, app + 1).join("/") : dirname(path);
  return root.split("/").filter(Boolean).length >= 2 ? root : undefined;
}

/** The brew prefix goes into the helper's `|`-separated config lines, so it holds only the characters the helper accepts in a path. */
export function checkPrefix(prefix: string): void {
  if (!prefix.startsWith("/") || !SAFE.test(prefix) || prefix.includes("..")) throw new Error(`brew prefix ${JSON.stringify(prefix)} must be an absolute path of letters, digits, ".", "_", "-" and "/", and no ".."`);
}

/** One entry as the helper's config line fields. */
export function expandEntry(e: FirewallAllow, prefix: string): { name: string; path: string; root: string; signature: string } {
  if (e.formula !== undefined) return { name: e.name, path: `${prefix}/opt/${e.formula}/${e.bin}`, root: `${prefix}/Cellar/${e.formula}`, signature: e.signature };
  return { name: e.name, path: e.path!, root: pathRoot(e.path!)!, signature: e.signature };
}

const sha = (t: string) => createHash("sha256").update(t).digest("hex");

export interface GrantFile {
  path: string;
  text: string;
  sha256: string;
}

/** The script is pinned by its hash on the grant card: kept small enough to read at a glance. */
export const SCRIPT_MAX_LINES = 18;
export const SCRIPT_MAX_BYTES = 700;

/**
 * The files of the grant for these entries: the helper's config, the helper itself, the sudoers file
 * (installed as fw-allow.new, then moved into place by the script) and the install script. The
 * script checks one hash over the three files it installs from, so what runs is what was read.
 */
export function grantFiles(entries: FirewallAllow[], o: { user: string; prefix: string; helper: string }): GrantFile[] {
  if (!USER.test(o.user) || o.user === "ALL") throw new Error(`user ${JSON.stringify(o.user)} must be one account name (letters, digits, ".", "_" and "-", starting lowercase; not ALL)`);
  checkPrefix(o.prefix);
  const rows = entries.map((e) => expandEntry(e, o.prefix));
  const conf = rows.map((r) => `${r.name}|${r.path}|${r.root}|${r.signature}\n`).join("");
  const sudoers = rows.map((r) => `${o.user} ALL=(root) NOPASSWD: ${FW_HELPER} ${r.name}, ${FW_HELPER} ${r.name} --remove-stale\n`).join("");
  const staged = `${FW_SUDOERS}.new`;
  // The same listing the script takes: `shasum -a 256 <conf> <helper> <staged>`, hashed once more.
  const listing = [[FW_CONF, conf], [FW_HELPER, o.helper], [staged, sudoers]].map(([p, t]) => `${sha(t!)}  ${p}\n`).join("");
  const script = [
    "#!/bin/bash",
    "set -eu",
    `N=${staged}`,
    `H=${FW_HELPER}`,
    `C=${FW_CONF}`,
    // Before anything is read or run: the three files and their directory are already root-owned and not group- or world-writable (symlinks followed), so nobody can change a file after its hash matches.
    `[ "$(/usr/bin/find -L $C $H $N ${dirname(FW_HELPER)} -maxdepth 0 -user root ! -perm -g+w ! -perm -o+w|/usr/bin/wc -l)" -eq 4 ] || exit 3`,
    `[ "$(/usr/bin/shasum -a 256 $C $H $N|/usr/bin/shasum -a 256|/usr/bin/cut -c1-64)" = ${sha(listing)} ] || exit 2`,
    "/usr/sbin/visudo -c -q -f $N",
    "/bin/chmod 440 $N",
    "/bin/chmod 755 $H $C",
    ...rows.flatMap((r) => [`$H ${r.name}`, `$H ${r.name} --remove-stale`, `$H ${r.name} --check || [ $? = 4 ]`]),
    // The grant goes live last: a helper that refuses an entry stops the script (set -e) with no grant installed.
    `/bin/mv $N ${FW_SUDOERS}`,
  ].join("\n") + "\n";
  const lines = script.split("\n").length - 1;
  if (lines > SCRIPT_MAX_LINES || Buffer.byteLength(script) > SCRIPT_MAX_BYTES) {
    throw new Error(`${entries.length} firewallAllow entries make an install script of ${lines} lines and ${Buffer.byteLength(script)} bytes; the grant takes at most ${SCRIPT_MAX_LINES} lines and ${SCRIPT_MAX_BYTES} bytes, so list fewer entries`);
  }
  return [
    { path: FW_CONF, text: conf },
    { path: FW_HELPER, text: o.helper },
    { path: staged, text: sudoers },
    { path: "install script", text: script },
  ].map((f) => ({ ...f, sha256: sha(f.text) }));
}

/** The text `oupdate firewall-grant` prints. */
export function renderGrant(files: GrantFile[]): string {
  return files.map((f) => `=== ${f.path}  sha256 ${f.sha256} ===\n${f.text}`).join("\n");
}

/** The brew prefix, read live; an error when it cannot be read. */
export async function brewPrefix(exec: Exec, brew: string): Promise<string> {
  const r = await exec([brew, "--prefix"]);
  const p = r.out.trim();
  if (r.rc !== 0 || !p.startsWith("/")) throw new Error(`cannot read the brew prefix (${brew} --prefix rc ${r.rc})`);
  checkPrefix(p);
  return p;
}

export interface FirewallEnv {
  exec: Exec;
  exists(path: string): Promise<boolean>;
  /** process.platform; the step runs on "darwin" only. */
  platform: string;
}

/** Text of a helper's answer as one plain line: its own "fw-allow: " prefix off, no parentheses or ";" that would split the summary part. */
const oneLine = (s: string) => (s.split("\n").find((l) => l.trim()) ?? "").replace(/^fw-allow:\s*/, "").replace(/[;()]/g, ",").replace(/\s+/g, " ").trim().slice(0, 200);

/**
 * Keeps each entry allowed through the application firewall, once per run. Returns the summary
 * parts (changes and problems only; an entry already allowed or a firewall that is off is logged,
 * not reported). A dry run runs the check and says what it would run, never sudo.
 */
export async function firewallAllow(env: FirewallEnv, entries: FirewallAllow[], o: { dryRun: boolean; log: string[] }): Promise<string[]> {
  if (!entries.length || env.platform !== "darwin") return [];
  const parts: string[] = [];
  if (!(await env.exists(FW_HELPER))) {
    const line = `firewall-allow: skipped, no helper installed at ${FW_HELPER} (run \`oupdate firewall-grant\` for the files to install)`;
    o.log.push(`  ${line}`);
    return [line];
  }
  for (const e of entries) {
    if (isStopping()) {
      o.log.push(`  ${e.name}: not checked, oupdate is stopping`);
      break;
    }
    const failed = () => {
      parts.push(`firewall-allow: FAILED to allow ${e.name}`);
    };
    let check;
    try {
      check = await env.exec([FW_HELPER, e.name, "--check"]);
    } catch (err) {
      if (err instanceof PhaseTimeout) throw err; // the run's own timeout rule: no further sudo after it
      o.log.push(`  ${e.name}: check failed (${err instanceof Error ? err.message : String(err)})`);
      failed();
      continue;
    }
    const said = oneLine(`${check.out}\n${check.err}`);
    if (check.rc === 0) o.log.push(`  ${e.name}: allowed${said ? ` (${said})` : ""}`);
    else if (check.rc === 4) o.log.push(`  ${e.name}: the firewall is off, nothing to allow`);
    else if (check.rc === 2) {
      o.log.push(`  ${e.name}: refused: ${said}`);
      parts.push(`firewall-allow: ${e.name} refused: ${said}`);
    } else if (check.rc !== 3) {
      o.log.push(`  ${e.name}: check exited ${check.rc}${said ? `: ${said}` : ""}`);
      failed();
    } else if (o.dryRun) {
      o.log.push(`  ${e.name}: not allowed (${said})`, `  DRY RUN - would run: sudo -n ${FW_HELPER} ${e.name}`, `  DRY RUN - would run: sudo -n ${FW_HELPER} ${e.name} --remove-stale`);
    } else {
      const add = await sudo(env, [FW_HELPER, e.name]);
      if (add !== 0) {
        o.log.push(`  ${e.name}: sudo -n ${FW_HELPER} ${e.name} exited ${add}`);
        failed();
        continue;
      }
      const stale = await sudo(env, [FW_HELPER, e.name, "--remove-stale"]);
      if (stale !== 0) {
        o.log.push(`  ${e.name}: allowed, but sudo -n ${FW_HELPER} ${e.name} --remove-stale exited ${stale}`);
        parts.push(`firewall-allow: FAILED to remove stale entries of ${e.name}`);
        continue;
      }
      // The helper's listing is a pipe without pipefail, so an add whose listing failed can still exit 0: read it back.
      // (Whether the older entries were really removed has no read-back here; the helper's own rc is all there is.)
      const back = await check1(env, e.name);
      if (back !== 0 && back !== 4) {
        o.log.push(`  ${e.name}: sudo -n ${FW_HELPER} ${e.name} exited 0 but the check after it exited ${back}`);
        parts.push(`firewall-allow: ${e.name} NOT confirmed allowed after the add`);
        continue;
      }
      o.log.push(`  ${e.name}: allowed now, older entries removed`);
      parts.push(`firewall-allow: ${e.name} allowed now`);
    }
  }
  return parts;
}

/** The helper's `--check` rc, or -1 when it could not run. */
async function check1(env: FirewallEnv, name: string): Promise<number> {
  try {
    return (await env.exec([FW_HELPER, name, "--check"])).rc;
  } catch (err) {
    if (err instanceof PhaseTimeout) throw err;
    return -1;
  }
}

/** `sudo -n <argv>`: its rc, or -1 when it could not run (a failure of the run's own command wrapper included). */
async function sudo(env: FirewallEnv, argv: string[]): Promise<number> {
  try {
    return (await env.exec(["sudo", "-n", ...argv])).rc;
  } catch (err) {
    if (err instanceof PhaseTimeout) throw err;
    return -1;
  }
}
