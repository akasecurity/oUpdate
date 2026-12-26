// Gatekeeper for cask upgrades, ported from the previous updater's Gatekeeper
// functions and cask check. A cask upgrade leaves its new binaries quarantined, so the first run
// from a login session waits on a GUI prompt. The release removes that quarantine only when three
// gates pass for every file: the previous version's linked binaries were approved (an
// unquarantined file counts as approved, as Homebrew treats it), the new file is signed by the
// same single Team ID (and the team matches the one pinned on the first release), and Gatekeeper
// accepts it as notarized Developer ID code of that team. Every removal is logged so revert can
// put it back. The check then reports whatever is still waiting on a prompt.

import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import type { Exec } from "./exec.ts";
import { caskAppPaths } from "./running-app.ts";

export interface GkEnv {
  exec: Exec;
  /** `brew --caskroom` and `brew --prefix`, already resolved. */
  caskroom: string;
  prefix: string;
  /** Where gatekeeper-teams.tsv and gatekeeper-release.tsv live. */
  stateDir: string;
  /** Team ID of a signed file ("" when none); real: codesign. */
  team(file: string): Promise<string>;
  /** Does Gatekeeper accept the file as notarized Developer ID code of this team? Real: spctl. */
  notarized(file: string, team: string): Promise<boolean>;
  /** Does Gatekeeper accept the app bundle as a notarized Developer ID app of this team, as it would be executed? Real: spctl -t exec. Absent: no app bundle is released. */
  notarizedApp?(app: string, team: string): Promise<boolean>;
  /** The brew binary, for the cask's app list (brew info). */
  brew?: string;
  /** Is this path a directory? Default: the real file system (a test seam). */
  isDir?(path: string): boolean;
  /** Is this path itself a symbolic link (not what it points at)? Default: the real file system (a test seam). */
  isLink?(path: string): boolean;
}

export interface GkOptions {
  dryRun: boolean;
  host: string;
  logFile?: string;
  notify: (text: string) => void | boolean | Promise<void | boolean>;
}

const Q = "com.apple.quarantine";

// Both tools print the file name, so their output is read by whole lines only, and a name with a
// line break (it could forge a line) is never assessed. Anything unexpected holds the file.
const lines = (r: { out: string; err: string }) => `${r.out}${r.err}`.split("\n").map((l) => l.replace(/\r$/, ""));
const oneLine = (file: string) => !/[\n\r]/.test(file);

/** The real Team ID and notarization gates. spctl is called by absolute path: /usr/sbin is not on a LaunchDaemon's PATH. */
export function realGates(exec: Exec, spctl = "/usr/sbin/spctl") {
  return {
    team: async (file: string) => {
      if (!oneLine(file)) return "";
      const r = await exec(["codesign", "-dv", file]);
      if (r.rc !== 0) return "";
      const ids = lines(r).filter((l) => l.startsWith("TeamIdentifier="));
      const t = ids.length === 1 ? ids[0]!.slice("TeamIdentifier=".length) : "";
      return /^[A-Z0-9]{10}$/.test(t) || t === "not set" ? t : "";
    },
    notarized: async (file: string, team: string) => {
      if (!oneLine(file) || !/^[A-Z0-9]{10}$/.test(team)) return false;
      const r = await exec([spctl, "-a", "-vv", "-t", "open", "--context", "context:primary-signature", file]);
      if (r.rc !== 0) return false;
      const ls = lines(r).filter(Boolean);
      const sources = ls.filter((l) => l.startsWith("source="));
      const origins = ls.filter((l) => l.startsWith("origin="));
      return ls[0] === `${file}: accepted` && sources.length === 1 && sources[0] === "source=Notarized Developer ID" &&
        origins.length === 1 && origins[0]!.endsWith(` (${team})`);
    },
    // An app that will be executed is assessed as code to execute (-t exec: a quarantined app is accepted here, the assessment is not the first-start question). -t open
    // without a context is "rejected, Insufficient Context" for an app, and with the primary-signature context it also accepts, but it assesses a document being opened.
    notarizedApp: async (app: string, team: string) => {
      if (!oneLine(app) || !/^[A-Z0-9]{10}$/.test(team)) return false;
      const r = await exec([spctl, "-a", "-vv", "-t", "exec", app]);
      if (r.rc !== 0) return false;
      const ls = lines(r).filter(Boolean);
      const sources = ls.filter((l) => l.startsWith("source="));
      const origins = ls.filter((l) => l.startsWith("origin="));
      return ls[0] === `${app}: accepted` && sources.length === 1 && sources[0] === "source=Notarized Developer ID" &&
        origins.length === 1 && origins[0]!.endsWith(` (${team})`);
    },
  };
}

/** The newest version directory of an installed cask (dot-dirs such as .metadata skipped, as the shell glob skips them; an mtime tie goes to the first name, as ls -t), or undefined. */
export function verDir(env: GkEnv, cask: string): string | undefined {
  const root = join(env.caskroom, cask);
  let best: { p: string; t: number } | undefined;
  let names: string[];
  try {
    names = readdirSync(root).sort();
  } catch {
    return undefined;
  }
  for (const n of names) {
    if (n.startsWith(".")) continue;
    const p = join(root, n);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(p);
    } catch {
      continue; // a dangling link, as the shell glob skips it
    }
    if (st.isDirectory() && (!best || st.mtimeMs > best.t)) best = { p, t: st.mtimeMs };
  }
  return best?.p;
}

/** approved | none | pending, for one file's quarantine flags (0x40 is the user-approved bit); unreadable when xattr failed for any reason but the flag being absent. */
export async function gkState(env: Pick<GkEnv, "exec">, file: string): Promise<"approved" | "none" | "pending" | "unreadable"> {
  const r = await env.exec(["xattr", "-p", Q, file]);
  if (r.rc !== 0) return r.rc === 1 && /No such xattr/.test(r.err) ? "none" : "unreadable";
  const flags = r.out.trim().split(";")[0] ?? "";
  return /^[0-9a-fA-F]{1,4}$/.test(flags) && (Number.parseInt(flags, 16) & 0x40) !== 0 ? "approved" : "pending";
}

/**
 * The only wrapper form taken: the shebang, then one line `[AGY_CLI_DISABLE_AUTO_UPDATE="true" ]exec "<abs path>" "$@"`, as brew writes a command wrapper. An assignment reaches
 * the exec'd binary (PATH, BASH_ENV, IFS, DYLD_*, ...), so only the one the real wrappers use is allowed (the one distinct assignment in every command wrapper read on the fleet).
 * Any other command line, before or after the exec, refuses it.
 */
const WRAPPER_EXEC = /^(?:AGY_CLI_DISABLE_AUTO_UPDATE="true" )?exec "([^"\\$`\n]+)" +"\$@"$/;

/**
 * A brew command wrapper (`bin/x` -> <ver>/.homebrew-command-wrappers/x, a script that execs the signed binary): the binary it execs, when it is a plain regular file
 * inside the version dir (no `..`, not a link); undefined for anything else, so the wrapper itself stays the linked file and lends no Team ID to a foreign binary.
 */
function wrapperTarget(file: string, ver: string): string | undefined {
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > 4096) return undefined;
    const text = readFileSync(file, "utf8");
    // Printable ASCII, space, tab and newline only: any other character (NBSP, VT, FF, BOM, CR, U+2028) is one trim() would drop but bash would not.
    if (/[^\x20-\x7e\t\n]/.test(text) || !text.startsWith("#!/bin/bash\n")) return undefined;
    const ls = text.split("\n").map((l) => l.replace(/^[ \t]+|[ \t]+$/g, "")).filter((l) => l && !(l.startsWith("#") && !l.startsWith("#!")));
    if (ls[0] !== "#!/bin/bash" || ls.length !== 2) return undefined;
    const m = WRAPPER_EXEC.exec(ls[1]!);
    const bin = m?.[1];
    if (!bin || !bin.startsWith(`${ver}/`) || bin.split("/").some((x) => x === ".." || x === ".")) return undefined;
    // A folder on the way may be a link: the file read must be the one inside the version dir.
    return lstatSync(bin).isFile() && realpathSync(bin).startsWith(`${realpathSync(ver)}/`) ? bin : undefined;
  } catch {
    return undefined;
  }
}

/** The largest file the copy match compares (the codex binary is about 300 MB); a larger one is never a copy, and the log says so. */
export const COPY_MAX_BYTES = 4 * 1024 * 1024 * 1024;
const COPY_WALK_MAX = 20_000;
const CHUNK = 1024 * 1024;

/** Whether two regular files of the same size hold the same bytes, read a chunk at a time. */
function sameBytes(a: string, b: string): boolean {
  const fa = openSync(a, "r");
  try {
    const fb = openSync(b, "r");
    try {
      const x = Buffer.allocUnsafe(CHUNK);
      const y = Buffer.allocUnsafe(CHUNK);
      for (;;) {
        const n = readSync(fa, x, 0, CHUNK, null);
        const m = readSync(fb, y, 0, CHUNK, null);
        if (n !== m || !x.subarray(0, n).equals(y.subarray(0, m))) return false;
        if (n === 0) return true;
      }
    } finally {
      closeSync(fb);
    }
  } finally {
    closeSync(fa);
  }
}

/**
 * The file of the version dir that a regular file outside it is a byte-for-byte copy of, among those whose path inside the version dir is exactly `source` (the path the
 * cask declares for the command, `$APPDIR/` and the like taken off): a command linked to a copy the cask made, as a cask's binary artifact is copied out of the Caskroom. The walk
 * of the version dir is bounded and follows no link. The caller takes the Team ID from the file inside the version dir, never from the copy: identical bytes carry the same
 * signature, so a copy made by another cask lends nothing of its own, and a copy swapped after this read changes nothing. `notes` gets a line when a limit stopped the match.
 */
function versionFileOfCopy(target: string, ver: string, source: string, notes?: string[]): string | undefined {
  try {
    const st = lstatSync(target);
    if (!st.isFile()) return undefined;
    if (st.size > COPY_MAX_BYTES) {
      notes?.push(`${target} is larger than the ${COPY_MAX_BYTES} bytes the copy match compares, so it was not taken for a copy of a file of the cask`);
      return undefined;
    }
    const base = basename(source);
    const stack: [string, number][] = [[ver, 0]];
    let seen = 0;
    while (stack.length) {
      const [dir, depth] = stack.pop()!;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (++seen > COPY_WALK_MAX) {
          notes?.push(`the version folder holds more than ${COPY_WALK_MAX} entries, so ${target} was not taken for a copy of a file of the cask`);
          return undefined;
        }
        const p = join(dir, e.name);
        if (e.isDirectory()) {
          if (depth < 8) stack.push([p, depth + 1]);
        } else if (e.isFile() && e.name === base) {
          const rel = relative(ver, p);
          if (rel === source && lstatSync(p).size === st.size && sameBytes(target, p)) return p;
        }
      }
    }
  } catch {
    // an unreadable target or folder is no copy
  }
  return undefined;
}

/**
 * The targets of <prefix>/bin symlinks that point into the version dir. With `declared` (the operator's approve: the commands the cask itself declares, as command name to the
 * path of the source it names) a link of such a command to a byte-identical copy of that source, outside the version dir, counts as well, as the file of the version dir it
 * copies: the team is read from that file, and every file released is still checked against it. A command the cask does not declare counts only when it points into the version dir:
 * bytes alone cannot say whose command a link is. A relative link target is taken from the folder of the link, not from the working directory.
 */
export function gkLinked(env: GkEnv, ver: string, declared?: Map<string, string>, notes?: string[]): string[] {
  const bin = join(env.prefix, "bin");
  const out: string[] = [];
  let names: string[];
  try {
    names = readdirSync(bin);
  } catch {
    return out;
  }
  for (const n of names) {
    const l = join(bin, n);
    try {
      if (!lstatSync(l).isSymbolicLink()) continue;
      // Normalized, so a .. in the target cannot leave the version dir behind its prefix.
      const t = resolve(bin, readlinkSync(l));
      if (t.startsWith(`${ver}/`)) out.push(wrapperTarget(t, ver) ?? t);
      else if (declared?.has(n)) {
        const own = versionFileOfCopy(t, ver, declared.get(n)!, notes);
        if (own && !out.includes(own)) out.push(own);
      }
    } catch {
      // unreadable link
    }
  }
  return out.sort();
}

/** Quarantined, unapproved Mach-O files in the version dir, outside any .app bundle; undefined when the listing or a file's flags could not be read (never an empty list). */
export async function gkPending(env: Pick<GkEnv, "exec">, ver: string): Promise<string[] | undefined> {
  const f = await env.exec(["find", ver, "-name", "*.app", "-prune", "-o", "-type", "f", "-xattrname", Q, "-print0"]);
  // BSD find exits 1 when a subdirectory is unreadable, though it printed the other matches: a tree not fully read is not verified, so any non-zero exit is unreadable.
  if (f.rc !== 0) return undefined;
  const out: string[] = [];
  for (const file of f.out.split("\0").filter(Boolean)) {
    const state = await gkState(env, file);
    if (state === "unreadable") return undefined;
    if (state !== "pending") continue;
    const kind = await env.exec(["file", "-b", file]);
    // A file whose kind cannot be read is not known to be harmless: the listing is unread, never a list that leaves it out.
    if (kind.rc !== 0) return undefined;
    if (kind.out.includes("Mach-O")) out.push(file);
  }
  return out;
}

export interface GkPrior {
  prior: "ok" | "pending" | "unknown";
  team: string;
}

/**
 * Commands linked past the Caskroom (a copy run from elsewhere): <prefix>/bin links named after a file of the version dir whose target is outside the Caskroom.
 */
function gkOutside(env: GkEnv, ver: string): { installed: string; copy: string }[] | undefined {
  const bin = join(env.prefix, "bin");
  const out: { installed: string; copy: string }[] = [];
  for (const dir of [ver, join(ver, "bin")]) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!isLink(join(bin, n))) continue;
      try {
        const target = realpathSync(join(bin, n));
        // A command that leads back into the Caskroom by another way has no copy to speak for it: the whole answer is unknown.
        if (target.startsWith(`${realpathSync(env.caskroom)}/`)) return undefined;
        out.push({ installed: join(dir, n), copy: target });
      } catch {
        return undefined; // a command link that cannot be followed
      }
    }
  }
  return out;
}

/**
 * With no link into the version dir, a copy outside the Caskroom stands for the installed version, but only when the installed program of that name and every such copy is not waiting for approval,
 * verifies, is notarized, and is signed by the team already pinned for this cask. No pin: unknown.
 */
async function gkOutsidePrior(env: GkEnv, cask: string, ver: string): Promise<GkPrior> {
  const unknown: GkPrior = { prior: "unknown", team: "" };
  const pin = (await readTsv(join(env.stateDir, "gatekeeper-teams.tsv")))?.filter((r) => r[0] === cask).at(-1)?.[1];
  const copies = gkOutside(env, ver);
  if (!pin || !copies?.length) return unknown;
  const cleared = async (file: string) => ["approved", "none"].includes(await gkState(env, file));
  for (const { installed, copy: f } of copies) {
    // The installed program the copy stands for must not itself be waiting for approval (nor unreadable).
    if (!isFile(installed) || !(await cleared(installed)) || !(await cleared(f))) return unknown;
    if ((await env.exec(["codesign", "--verify", "--strict", f])).rc !== 0) return unknown;
    if ((await env.team(f)) !== pin || !(await env.notarized(f, pin))) return unknown;
  }
  return { prior: "ok", team: pin };
}

/** Before an upgrade: were the installed version's linked binaries approved, and by which single team? */
export async function gkSnapshot(env: GkEnv, cask: string): Promise<GkPrior> {
  const ver = verDir(env, cask);
  if (!ver) return { prior: "unknown", team: "" };
  const linked = gkLinked(env, ver);
  if (!linked.length) return gkOutsidePrior(env, cask, ver);
  let prior: GkPrior["prior"] = "ok";
  const teams = new Set<string>();
  for (const f of linked) {
    const state = await gkState(env, f);
    if (state === "unreadable") return { prior: "unknown", team: "" };
    if (state === "pending") prior = "pending";
    teams.add((await env.team(f)) || "none");
  }
  const [only] = [...teams];
  if (teams.size !== 1 || only === "none" || only === "not set") return { prior: "unknown", team: "" };
  return { prior, team: only! };
}

async function send(o: GkOptions, log: string[], text: string) {
  try {
    await o.notify(text);
  } catch {
    log.push("  the notice could not be sent");
  }
}

// Rows of a state file; [] when it does not exist, undefined when it exists but cannot be read
// (an unreadable pins file must not read as "no pin").
const readTsv = async (p: string): Promise<string[][] | undefined> => {
  try {
    statSync(p);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
  }
  try {
    return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => l.split("\t"));
  } catch {
    return undefined; // a directory, or no read permission
  }
};

// Local time, as `date '+%F %T'`.
const localStamp = () => {
  const d = new Date();
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

/** After an upgrade (or as the operator's approve): apply the three gates and release what passes. */
export async function gkRelease(env: GkEnv, cask: string, o: GkOptions, mode: { prior: GkPrior } | "approve"): Promise<string[]> {
  const log: string[] = [];
  const ver = verDir(env, cask);
  if (!ver) return log;
  const pending = await gkPending(env, ver);
  if (pending === undefined) {
    log.push(`  ${cask}: quarantine kept — the quarantine flags of ${ver} could not be read`);
    return log;
  }
  if (!pending.length) return log;
  const pins = join(env.stateDir, "gatekeeper-teams.tsv");
  const revlog = join(env.stateDir, "gatekeeper-release.tsv");
  let team: string;
  if (mode === "approve") {
    const teams = new Set<string>();
    // An unsigned linked file has no team and does not count, as the bash's empty codesign line.
    const notes: string[] = [];
    for (const f of gkLinked(env, ver, await caskCommands(env, cask), notes)) {
      const t = await env.team(f);
      if (t) teams.add(t);
    }
    team = teams.size === 1 ? [...teams][0]! : "";
    for (const n of notes) log.push(`  ${cask}: ${n}`);
  } else if (mode.prior.prior === "ok") {
    team = mode.prior.team;
  } else {
    log.push(`  ${cask}: quarantine kept — previous version was never approved (${mode.prior.prior}); run: oupdate host --gatekeeper-approve ${cask}`);
    return log;
  }
  if (!team || team === "not set") {
    log.push(`  ${cask}: quarantine kept — no single Team ID on the linked binaries`);
    return log;
  }
  const pinRows = await readTsv(pins);
  if (pinRows === undefined) {
    log.push(`  ${cask}: quarantine kept — cannot read ${pins}`);
    return log;
  }
  const pin = pinRows.filter((r) => r[0] === cask).at(-1)?.[1] ?? "";
  if (pin && pin !== team) {
    log.push(`  ${cask}: quarantine kept — Team ID ${team} != pinned ${pin}`);
    await send(o, log, `⚠️ <b>${o.host} ${cask}: signer changed</b>\nTeam ID ${team}, pinned ${pin}. Quarantine kept.\nLog: ${o.logFile ?? "-"}`);
    return log;
  }
  let ok = 0;
  const bad: string[] = [];
  for (const f of pending) {
    const rel = f.slice(ver.length + 1);
    const t = await env.team(f);
    if (t !== team || !(await env.notarized(f, team))) {
      bad.push(`${rel}(${t})`);
      continue;
    }
    if (o.dryRun) {
      log.push(`  ${cask}: would release ${rel}`);
      ok++;
      continue;
    }
    const value = (await env.exec(["xattr", "-p", Q, f])).out.trim();
    // A removal that cannot be logged could not be reverted: keep that file quarantined.
    if (!value) {
      bad.push(`${rel}(quarantine value unreadable)`);
      continue;
    }
    try {
      await appendFile(revlog, `${localStamp()}\t${cask}\t${value}\t${f}\n`);
    } catch {
      bad.push(`${rel}(release log not writable)`);
      continue;
    }
    if ((await env.exec(["xattr", "-d", Q, f])).rc === 0) ok++;
    else bad.push(`${rel}(the quarantine flag could not be removed)`);
  }
  if (!o.dryRun && ok > 0 && !pin) {
    try {
      await appendFile(pins, `${cask}\t${team}\n`);
    } catch {
      log.push(`  ${cask}: could not pin team ${team} in ${pins}`);
    }
  }
  log.push(`  ${cask}: Gatekeeper — ${o.dryRun ? "would release" : "released"} ${ok} file(s), notarized ${team}`);
  if (bad.length) {
    log.push(`  ${cask}: quarantine kept on: ${bad.join(" ")} `);
    await send(o, log, `⚠️ <b>${o.host} ${cask}: files failed the Gatekeeper release gate</b>\nExpected notarized ${team}: ${bad.join(" ")} \nLog: ${o.logFile ?? "-"}`);
  }
  return log;
}

/** Put back every quarantine value a release removed for the cask. */
export async function gkRevert(env: GkEnv, cask: string): Promise<string[]> {
  let n = 0;
  const file = join(env.stateDir, "gatekeeper-release.tsv");
  const rows = await readTsv(file);
  if (rows === undefined) return [`  ${cask}: cannot read ${file}; nothing restored`];
  // An app bundle row (written by gkAppRelease) holds one value for the whole bundle: only the last row of a path counts (an earlier release of it was replaced by a later one).
  const lastOfBundle = new Map<string, number>();
  rows.forEach(([, c, , ...rest], i) => {
    const f = rest.join("\t");
    if (c === cask && f.endsWith(".app")) lastOfBundle.set(f, i);
  });
  for (const [i, [, c, v, ...rest]] of rows.entries()) {
    const f = rest.join("\t"); // a path may hold a tab: the rest of the line is the path
    if (c !== cask || !f || v === undefined) continue;
    const bundle = f.endsWith(".app");
    if (bundle && lastOfBundle.get(f) !== i) continue;
    if (bundle ? !(env.isDir ?? isDirectory)(f) || (env.isLink ?? isLink)(f) : !(await Bun.file(f).exists())) continue;
    // -s: a link inside the bundle is marked itself, never the file it points at (measured: without it the file outside the bundle was changed).
    if ((await env.exec(bundle ? ["xattr", "-s", "-w", "-r", Q, v, f] : ["xattr", "-w", Q, v, f])).rc === 0) n++;
  }
  return [`  ${cask}: restored quarantine on ${n} file(s)`];
}

/** What still waits on a Gatekeeper prompt after the upgrade: a note and one notice, never a failure. */
export async function gkCheck(env: GkEnv, cask: string, o: GkOptions): Promise<{ note: string; log: string[] }> {
  const log: string[] = [];
  const ver = verDir(env, cask);
  if (!ver) return { note: "", log };
  const exes: string[] = [];
  let libs = 0;
  const pending = await gkPending(env, ver);
  // A file whose kind cannot be read now is as unread as a flag that cannot: never skipped into a clean answer.
  const kinds = pending === undefined ? [] : await Promise.all(pending.map((f) => env.exec(["file", "-b", f])));
  if (pending === undefined || kinds.some((k) => k.rc !== 0)) {
    const note = `${cask}: quarantine flags unreadable`;
    log.push(`  ${cask}: GATEKEEPER — the quarantine flags of ${ver} could not be read; unapproved files may remain`);
    await send(o, log, `⚠️ <b>${o.host} ${cask}: Gatekeeper state unreadable</b>\nThe quarantine flags could not be read, so unapproved files may remain.\nLog: ${o.logFile ?? "-"}`);
    return { note, log };
  }
  pending.forEach((f, i) => {
    if (/Mach-O.*(shared library|bundle)/.test(kinds[i]!.out)) libs++;
    else exes.push(f.slice(ver.length + 1));
  });
  if (!exes.length && !libs) return { note: "", log };
  const note = `${cask}: ${exes.length} unapproved${libs ? ` + ${libs} dylib` : ""}`;
  log.push(`  ${cask}: GATEKEEPER — ${exes.length} executable(s) + ${libs} dylib(s) still quarantined, unapproved:`, ...exes.map((e) => `    ${e}`));
  await send(o, log, `⚠️ <b>${o.host} ${cask}: Gatekeeper approval pending</b>\nFirst run from a login session will wait on a GUI prompt at the console.\n${exes.join(" ")}${libs ? ` (+${libs} dylib)` : ""}\nLog: ${o.logFile ?? "-"}`);
  return { note, log };
}

// ---- App bundles (apply.releaseAppQuarantine) ----
// A cask upgrade leaves the new .app quarantined, and on a Mac nobody sits at, its first start opens a dialog nobody answers; macOS then holds every later start of that path
// until the dialog's helper ends, so the flag must go before the first start. The files above are outside bundles (gkPending prunes *.app); this is the bundle itself.

const isDirectory = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const isFile = (p: string) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};
const isLink = (p: string) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

/** The bound of each command of the app-bundle steps: a timeout is a failed gate (the exec is soft), never an abort of the cask phase. */
export const APP_STEP_MS = 120_000;
/** The env with every command soft and bounded by APP_STEP_MS, the Team ID and assessment readers included. */
export function appEnv(env: GkEnv, timeoutMs = APP_STEP_MS, force = false): GkEnv {
  const exec: Exec = (argv, opts) => env.exec(argv, { ...opts, soft: true, timeoutMs, ...(force ? { force: true } : {}) });
  return { ...env, exec, ...realGates(exec) };
}

/**
 * Is one of these bundles waiting for approval right now? true: one is, read as pending. false: every bundle there was read, and none is (no flag, or approved; a missing bundle is skipped).
 * undefined: no bundle was read as pending and at least one flag could not be read (the caller starts the app as before, except while oupdate is stopping, when a read that a signal killed decides nothing). `env` is appEnv's, forced, so it also answers while oupdate is stopping.
 */
export async function appWaitingOf(env: GkEnv, apps: string[]): Promise<boolean | undefined> {
  let unread = false;
  for (const path of apps) {
    if (!(env.isDir ?? isDirectory)(path)) continue;
    const s = await appState(env, path);
    if (s === "pending") return true;
    if (s === "unreadable") unread = true;
  }
  return unread ? undefined : false;
}

/**
 * The commands a cask declares, from brew's own artifact list: each `binary` artifact as the name it is linked under in <prefix>/bin (its rename target, else the base name of its
 * source) and the path of its source, `$APPDIR/` and the like taken off. A rename target that names a path (one that does not lie in <prefix>/bin) is not a command of <prefix>/bin
 * and is left out. undefined when brew's answer could not be read (the copy match is then off).
 */
export async function caskCommands(env: GkEnv, cask: string): Promise<Map<string, string> | undefined> {
  if (!env.brew) return undefined;
  const r = await env.exec([env.brew, "info", "--json=v2", "--cask", cask]);
  if (r.rc !== 0) return undefined;
  try {
    const arts = (JSON.parse(r.out) as { casks?: { artifacts?: unknown }[] }).casks?.[0]?.artifacts;
    if (!Array.isArray(arts)) return undefined;
    const out = new Map<string, string>();
    for (const a of arts) {
      const list = a && typeof a === "object" ? (a as { binary?: unknown }).binary : undefined;
      if (!Array.isArray(list)) continue;
      const src = list.find((x): x is string => typeof x === "string");
      const target = list.find((x): x is { target: string } => !!x && typeof x === "object" && typeof (x as { target?: unknown }).target === "string")?.target;
      if (!src) continue;
      if (target !== undefined && (target.includes("/") ? resolve(target) !== join(env.prefix, "bin", basename(target)) : false)) continue;
      out.set(basename(target ?? src), src.replace(/^\$\w+\//, "").replace(/^\.\//, ""));
    }
    return out;
  } catch {
    return undefined;
  }
}

/** The app bundles a cask installs, from brew's own artifact list; undefined when brew's answer could not be read. */
export async function caskApps(env: GkEnv, cask: string): Promise<string[] | undefined> {
  if (!env.brew) return undefined;
  const r = await env.exec([env.brew, "info", "--json=v2", "--cask", cask]);
  if (r.rc !== 0) return undefined;
  try {
    const arts = (JSON.parse(r.out) as { casks?: { artifacts?: unknown }[] }).casks?.[0]?.artifacts;
    return Array.isArray(arts) ? caskAppPaths(arts) : undefined;
  } catch {
    return undefined;
  }
}

export interface AppPrior {
  path: string;
  /** ok: not waiting for approval (no flag, or approved) with one Team ID; pending: waiting; unknown: the flag or the Team ID could not be read; missing: no bundle there. */
  state: "ok" | "pending" | "unknown" | "missing";
  team: string;
}

/**
 * The quarantined entry that stands for a bundle: the bundle itself when it has a flag, else the first inner one found (undefined: none; "unreadable": the tree could not be read).
 * One state per bundle: a person's approval marks the bundle itself, not each file inside it, so the bundle's own flag decides and an inner file's only when the bundle has none.
 */
async function flaggedIn(env: GkEnv, app: string): Promise<string | undefined | "unreadable"> {
  const top = await gkState(env, app);
  if (top === "unreadable") return "unreadable";
  if (top !== "none") return app;
  const f = await env.exec(["find", app, "-xattrname", Q, "-print", "-quit"]);
  if (f.rc !== 0) return "unreadable";
  return f.out.split("\n")[0] || undefined;
}

/** approved | none | pending | unreadable for a whole bundle: the state of the entry flaggedIn names. */
async function appState(env: GkEnv, app: string): Promise<"approved" | "none" | "pending" | "unreadable"> {
  const at = await flaggedIn(env, app);
  if (at === "unreadable") return "unreadable";
  return at === undefined ? "none" : gkState(env, at);
}

/** Before the upgrade, for each installed bundle: was it waiting for approval, and by which single team is it signed? */
export async function gkAppSnapshot(env: GkEnv, apps: string[]): Promise<AppPrior[]> {
  const out: AppPrior[] = [];
  for (const path of apps) {
    if (!(env.isDir ?? isDirectory)(path)) {
      out.push({ path, state: "missing", team: "" });
      continue;
    }
    if ((env.isLink ?? isLink)(path)) {
      out.push({ path, state: "unknown", team: "" });
      continue;
    }
    const s = await appState(env, path);
    if (s === "unreadable") {
      out.push({ path, state: "unknown", team: "" });
      continue;
    }
    const t = await env.team(path);
    out.push(!t || t === "not set" ? { path, state: "unknown", team: "" } : { path, state: s === "pending" ? "pending" : "ok", team: t });
  }
  return out;
}

export interface AppRelease {
  log: string[];
  /** Bundles released. */
  released: number;
  /** Bundles left quarantined: the gate each one failed, for the summary. */
  kept: string[];
  /** The detail of a notice the caller still has to send (set only by a step that did not reach gkAppRelease; gkAppRelease sends its own). */
  notice?: string;
}

/** The AppRelease of a step that could not check the bundles: the flag stays, one line says why, and the notice goes out; "will wait" only when a bundle is there. */
export function appNotChecked(cask: string, why: string, bundleThere = true): AppRelease {
  const wait = bundleThere ? "; the app will wait for a click at its first start" : "";
  return {
    log: [`  ${cask}: app bundle quarantine kept — ${why}${wait}`],
    released: 0,
    kept: [`${cask}: app bundle not checked (${why.replace(/;/g, ",")})`],
    notice: `${why}${wait}.`,
  };
}

/** Before the upgrade: the installed bundles of the cask; undefined when brew info could not be read (the release then keeps the flag and says so). */
export async function appSnapshotOf(env: GkEnv, cask: string): Promise<AppPrior[] | undefined> {
  const apps = await caskApps(env, cask);
  return apps === undefined ? undefined : gkAppSnapshot(env, apps);
}

/** After the upgrade: the bundles brew names now, released under the gates; a step that cannot know them keeps the flag with its own reason. `env` is appEnv's. */
export async function appReleaseOf(env: GkEnv, o: GkOptions, cask: string, prior: AppPrior[] | undefined, upgraded: boolean): Promise<AppRelease> {
  if (prior === undefined) return appNotChecked(cask, "brew info could not be read before the upgrade (the installed bundles are unknown)", upgraded);
  const apps = await caskApps(env, cask);
  if (apps === undefined) return appNotChecked(cask, `brew info could not be read after the upgrade${upgraded ? "" : " (the brew command failed)"}`, upgraded);
  return gkAppRelease(env, cask, apps, o, { prior }, upgraded);
}

/** codesign's whole sentence for a bundle that carries Finder information (or a resource fork), at the end of a line of its answer. */
const FINDER_SENTENCE = /resource fork, Finder information, or similar detritus not allowed$/;

/**
 * After the upgrade brew made: release the quarantine of the bundles under the gates, one bundle at a time. Gates, in this order: (brew failed: a bundle that waits for a click is kept, nothing is removed);
 * the bundle is not itself a link; the installed bundle was not waiting for approval before the upgrade and had one Team ID (`mode.prior`; the operator's approve has no such gate); the new bundle has
 * that same single Team ID, equal to the pinned one when there is a pin; `codesign --verify --deep --strict` passes (when it fails only with codesign's Finder-information sentence, that one attribute
 * is taken off and the check runs again); Gatekeeper accepts it as notarized Developer ID code of that team. The removal is logged first (a removal that cannot be logged is not made), then made on the
 * whole bundle (`-s`: a link inside it is marked itself, never the file it points at), then checked. A failed gate keeps the flag, with one line that says which gate and that the app will wait for a
 * click at its first start; never a throw (an error in one bundle's steps is that bundle's kept line). There is no dry-run branch: a dry run never reaches here (the apply dry run says it in run-brew.ts).
 */
export async function gkAppRelease(env: GkEnv, cask: string, apps: string[], o: GkOptions, mode: { prior: AppPrior[] } | "approve", upgraded = true): Promise<AppRelease> {
  const res: AppRelease = { log: [], released: 0, kept: [] };
  const isDir = env.isDir ?? isDirectory;
  const pins = join(env.stateDir, "gatekeeper-teams.tsv");
  const revlog = join(env.stateDir, "gatekeeper-release.tsv");
  const keep = async (path: string, gate: string) => {
    res.kept.push(`${cask}: app bundle kept quarantined (${gate.replace(/;/g, ",")})`);
    res.log.push(`  ${cask}: ${path} kept quarantined — ${gate}; the app will wait for a click at its first start`);
    await send(o, res.log, `⚠️ <b>${o.host} ${cask}: app bundle not released</b>\n${path}: ${gate}. The app will wait for a click at its first start.\nLog: ${o.logFile ?? "-"}`);
  };
  if (!apps.length) {
    res.log.push(`  ${cask}: no app bundle is listed for this cask; nothing to release`);
    return res;
  }
  const one = async (path: string) => {
    if (!isDir(path)) {
      res.log.push(`  ${cask}: no app bundle at ${path}${upgraded ? "" : " (the brew command failed)"}; nothing to release`);
      return;
    }
    if ((env.isLink ?? isLink)(path)) {
      await keep(path, "the bundle path is a symbolic link");
      return;
    }
    const flag = await appState(env, path);
    if (flag === "none" || flag === "approved") return; // nothing waits for a click
    // brew failed and a bundle that waits for a click is there (it may have been moved in before the failure): kept, nothing removed.
    if (!upgraded) {
      await keep(path, "the brew command failed");
      return;
    }
    if (flag === "unreadable") {
      await keep(path, "its quarantine flags could not be read");
      return;
    }
    let team: string;
    if (mode === "approve") {
      team = await env.team(path);
      if (!team || team === "not set") {
        await keep(path, "no single Team ID on the bundle");
        return;
      }
    } else {
      const prior = mode.prior.find((p) => p.path === path);
      if (!prior || prior.state === "missing") {
        await keep(path, "no installed bundle was there before the upgrade");
        return;
      }
      if (prior.state === "pending") {
        await keep(path, "the installed bundle was waiting for approval before the upgrade");
        return;
      }
      if (prior.state === "unknown") {
        await keep(path, "the installed bundle's flags or Team ID could not be read before the upgrade");
        return;
      }
      team = prior.team;
      const now = await env.team(path);
      if (now !== team) {
        await keep(path, `Team ID ${now || "none"} is not the installed bundle's ${team}`);
        return;
      }
    }
    const pinRows = await readTsv(pins);
    if (pinRows === undefined) {
      await keep(path, `cannot read ${pins}`);
      return;
    }
    const pin = pinRows.filter((r) => r[0] === cask).at(-1)?.[1] ?? "";
    if (pin && pin !== team) {
      await keep(path, `Team ID ${team} is not the pinned ${pin}`);
      return;
    }
    // codesign --strict, with one repair: a bundle whose only fault is Finder information (a disk image can ship thousands of such attributes) is checked again with that attribute off.
    const strict = () => env.exec(["codesign", "--verify", "--deep", "--strict", path]);
    let v = await strict();
    if (v.rc !== 0 && lines(v).some((l) => FINDER_SENTENCE.test(l))) {
      const d = await env.exec(["xattr", "-s", "-d", "-r", "com.apple.FinderInfo", path]);
      res.log.push(`  ${cask}: took com.apple.FinderInfo off ${path} (codesign --strict refused it), rc ${d.rc}`);
      if (d.rc !== 0 || d.timedOut) {
        await keep(path, d.timedOut ? "taking the Finder information off timed out" : `taking the Finder information off failed (rc ${d.rc})`);
        return;
      }
      v = await strict();
    }
    if (v.rc !== 0) {
      await keep(path, `codesign --verify --deep --strict failed: ${lines(v).find(Boolean) ?? `rc ${v.rc}`}`);
      return;
    }
    if (!(await env.notarizedApp?.(path, team))) {
      await keep(path, `Gatekeeper does not accept it as a notarized Developer ID app of team ${team}`);
      return;
    }
    const at = await flaggedIn(env, path);
    const read = at === undefined || at === "unreadable" ? undefined : await env.exec(["xattr", "-p", Q, at]);
    const value = read !== undefined && read.rc === 0 && !read.timedOut ? read.out.trim() : "";
    if (!value) {
      await keep(path, "its quarantine value could not be read");
      return;
    }
    // A removal that cannot be logged could not be reverted: it is not made.
    try {
      await appendFile(revlog, `${localStamp()}\t${cask}\t${value}\t${path}\n`);
    } catch {
      await keep(path, `the release log ${revlog} is not writable`);
      return;
    }
    const rm = await env.exec(["xattr", "-s", "-d", "-r", Q, path]);
    const left = await flaggedIn(env, path);
    if (rm.rc !== 0 || left !== undefined) {
      const part = "; the flag may be off in part, and --gatekeeper-revert puts it back";
      await keep(path, (left === "unreadable" ? "the quarantine flag could not be checked after the removal" : rm.timedOut ? "the removal timed out" : "the quarantine flag is still on after the removal") + part);
      return;
    }
    if (!pin) {
      try {
        await appendFile(pins, `${cask}\t${team}\n`);
      } catch {
        res.log.push(`  ${cask}: could not pin team ${team} in ${pins}`);
      }
    }
    res.released++;
    res.log.push(`  ${cask}: Gatekeeper — released the app bundle ${path}, notarized ${team}`);
  };
  for (const path of apps) {
    try {
      await one(path);
    } catch (e) {
      await keep(path, `its steps failed: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    }
  }
  return res;
}
