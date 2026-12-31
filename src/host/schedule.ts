// oupdate host --schedule: makes the host match the config's apply.schedule (one daily LaunchDaemon of oUpdate's own), without running oUpdate's code as root.
//
// The command runs as the user and only writes <stateDir>/schedule/{schedule.plist,schedule.sh} (or remove.sh); it prints one root command that copies the
// script into a root-only folder, checks the script's sha256 there, and runs it with /bin/sh. The script uses only /bin/sh, launchctl and system tools on files
// root has copied and checked. Nothing the user can write is ever executed as root.

import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Exec } from "../apply/exec.ts";
import { parseApplyConfig } from "../apply/config.ts";
import { brewMarkerPath } from "../apply/run-ctx.ts";
import { STATUS_DIR } from "../apply/status.ts";
import { realHeldLock } from "../apply/owner-waiter.ts";
import { DEFAULT_SCHEDULE_LABEL, LABEL_RE, type ScheduleSetting } from "../apply/schedule-setting.ts";
import { launchdPlist, parseLaunchdArgs, type LaunchdDeps } from "./launchd.ts";

/** The comment that marks a plist as ours (the plist carries it after the XML declaration). */
// No double hyphen: XML does not allow one inside a comment.
export const SCHEDULE_MARKER = "written by oupdate (host schedule)";
/** A change within this many minutes of the old or the new time is refused: the job is about to fire. */
export const NEAR_MINUTES = 10;
export const DAEMONS_DIR = "/Library/LaunchDaemons";
export const ROOT_BASE = "/var/db/oupdate-schedule";
/** What a path, a label or an account may hold to go into the root script and the printed command without quoting. */
const SAFE = /^[A-Za-z0-9._/+@-]+$/;

export interface ScheduleArgs {
  config: string;
  remove: boolean;
  dryRun: boolean;
  force: boolean;
  label?: string;
  home?: string;
}

const USAGE = "usage: oupdate host --schedule [--remove] [--dry-run] [--force] [--config FILE] [--label LABEL] [--home DIR]";

/** `--schedule` arguments (the mode flag itself is skipped). */
export function parseScheduleArgs(argv: string[], defaultConfig: string): ScheduleArgs {
  const a: ScheduleArgs = { config: defaultConfig, remove: false, dryRun: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i]!;
    if (f === "--schedule") continue;
    if (f === "--remove") a.remove = true;
    else if (f === "--dry-run") a.dryRun = true;
    else if (f === "--force") a.force = true;
    else if (f === "--config" || f === "--label" || f === "--home") {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${f} needs a value`);
      if (f === "--config") a.config = v;
      else if (f === "--home") a.home = v;
      else a.label = v;
    } else throw new Error(`unknown flag ${f}\n${USAGE}`);
  }
  if (a.label !== undefined && !a.remove) throw new Error("--label goes with --remove (the label to install is the config's apply.schedule.label)");
  if (a.label !== undefined && !LABEL_RE.test(a.label)) throw new Error(`--label takes letters, digits, "." and "-" only, got ${a.label}`);
  if (a.force && a.remove) throw new Error("--force goes with the install, not --remove");
  return a;
}

const sha = (t: string) => createHash("sha256").update(t).digest("hex");

/** The system tools the scripts call that a test replaces (the rest are the same on every Mac). */
export interface Tools {
  launchctl: string;
  install: string;
  plutil: string;
  sudo: string;
  sleep: string;
  stat: string;
  cp: string;
  mv: string;
  rm: string;
}
export const SYSTEM_TOOLS: Tools = { launchctl: "/bin/launchctl", install: "/usr/bin/install", plutil: "/usr/bin/plutil", sudo: "/usr/bin/sudo", sleep: "/bin/sleep", stat: "/usr/bin/stat", cp: "/bin/cp", mv: "/bin/mv", rm: "/bin/rm" };

/**
 * What both scripts share: the label's own state is the only state. `keep` writes a record of it (the plist, whether it was loaded, whether it was disabled) once, whole or
 * not at all, before the first change; `put_back` returns a job to a record; `fail` puts the record back. The record stays until the run has ended well, and a run that
 * finds one (a run that was cut off hard) uses it as it is, so the state it restores is the one before the first run.
 */
function prelude(o: { label: string; root: string; target: string; tools?: Tools }): string[] {
  const tl = o.tools ?? SYSTEM_TOOLS;
  return [
    "#!/bin/sh",
    "# Written by oupdate host --schedule. The printed root command checks this file's sha256 before it runs. Only /bin/sh, launchctl and system tools.",
    "set -u",
    `L='${o.label}'`,
    `T='${o.target}'`,
    `R='${o.root}'`,
    `LC='${tl.launchctl}'`,
    'loaded() { "$LC" print "system/$1" >/dev/null 2>&1; }',
    `running() { "$LC" print "system/$1" 2>/dev/null | /usr/bin/grep -q 'state = running'; }`,
    `disabled() { "$LC" print-disabled system 2>/dev/null | /usr/bin/grep -Eq "\\"$1\\" => (true|disabled)"; }`,
    'idle() { if running "$1"; then echo "schedule: $1 is running; nothing changed" >&2; exit 1; fi; }',
    "made=0",
    // A plist that is a link, is not a plain file, is not owned by root or is writable by its group or others would become a root-owned job when it is put back.
    'if [ -e "$T" ] || [ -L "$T" ]; then',
    `  s=$(${tl.stat} -f '%u %Lp' "$T" 2>/dev/null); u=\${s%% *}; m=\${s#* }`,
    '  w="chown root:wheel and chmod 644 it, or move it away"; if [ -L "$T" ] || [ ! -f "$T" ]; then w="move it away"; fi',
    '  if [ -L "$T" ] || [ ! -f "$T" ] || [ "$u" != 0 ] || [ $((0$m & 18)) -ne 0 ]; then echo "schedule: $T is not a plain file owned by root that only root can write (a link, a folder, another owner, or write bits for its group or others); nothing changed. After you have read it: $w" >&2; exit 1; fi',
    "fi",
    // A loaded job must be loaded from our file, and that file must be there to put back.
    'if loaded "$L"; then',
    `  p=$("$LC" print "system/$L" 2>/dev/null | /usr/bin/sed -n 's/^[[:space:]]*path = //p' | /usr/bin/head -1)`,
    '  if [ -n "$p" ] && [ "$p" != "$T" ]; then echo "schedule: $L is loaded from $p, not $T; nothing changed" >&2; exit 1; fi',
    '  if [ ! -e "$T" ]; then echo "schedule: $L is loaded but $T is not there, so there is nothing to put back; nothing changed" >&2; exit 1; fi',
    "fi",
    // bootstrap again after a bootout can fail while launchd still tears the job down: a few tries, one second apart
    // enable before every boot: launchd refuses to bootstrap a disabled label; the disable that follows is the record's
    `boot() { "$LC" enable "system/$L" || { echo "schedule: could not enable $L" >&2; return 1; }; n=1; until "$LC" bootstrap system "$T"; do if [ "$n" -ge 4 ]; then return 1; fi; n=$((n+1)); ${tl.sleep} 1; done; }`,
    // The record leaves in one step: a kill between the two commands leaves journal.done, which the next keep removes.
    `drop() { ${tl.mv} "$R/journal" "$R/journal.done" && ${tl.rm} -rf "$R/journal.done"; }`,
    "keep() {",
    '  /bin/rm -rf "$R/journal.done"',
    '  if [ ! -e "$R/journal" ]; then',
    '    /bin/rm -rf "$R/journal.new" && /bin/mkdir "$R/journal.new" || return 1',
    `    if [ -e "$T" ]; then ${tl.cp} "$T" "$R/journal.new/plist" || return 1; fi`,
    '    if loaded "$L"; then : > "$R/journal.new/loaded"; fi',
    '    if disabled "$L"; then : > "$R/journal.new/disabled"; fi',
    `    ${tl.mv} "$R/journal.new" "$R/journal" || return 1`,
    "  fi",
    // A plist this command did not write is kept once more, for --remove; the step runs on a record that was found too.
    '  if [ ! -e "$R/original" ] && [ -e "$R/journal/plist" ] && ! /usr/bin/grep -qF \'' + SCHEDULE_MARKER + '\' "$R/journal/plist"; then',
    `    /bin/rm -rf "$R/original.new" && ${tl.cp} -R "$R/journal" "$R/original.new" || return 1`,
    "    made=1",
    `    ${tl.mv} "$R/original.new" "$R/original" || return 1`,
    "  fi",
    "}",
    // The job as the record in $1 has it; returns 1 when something is not back.
    "put_back() {",
    "  b=0",
    '  if loaded "$L"; then "$LC" bootout "system/$L" || b=1; fi',
    '  /bin/rm -f "$T.new"',
    `  if [ -e "$1/plist" ]; then ${tl.install} -o root -g wheel -m 644 "$1/plist" "$T" || b=1; else /bin/rm -f "$T"; fi`,
    '  if [ -e "$1/loaded" ]; then boot || b=1; fi',
    '  if [ -e "$1/disabled" ]; then "$LC" disable "system/$L" || b=1; fi',
    // A job that was loaded is back only when launchd says it is loaded.
    '  if [ -e "$1/loaded" ] && ! loaded "$L"; then b=1; fi',
    "  return $b",
    "}",
    // The last line of a failed run: whether the job is loaded now, read fresh; the hand step names the Label the plist at $T has.
    'state_line() {',
    '  if loaded "$L"; then echo "schedule: $L is loaded now" >&2',
    '  elif [ -e "$R/journal/loaded" ] || [ -e "$R/original/loaded" ]; then',
    `    x=$(/usr/bin/tr -d '\\n' < "$T" 2>/dev/null | /usr/bin/sed -n 's/.*<key>Label<\\/key>[[:space:]]*<string>\\([^<]*\\)<\\/string>.*/\\1/p'); x=\${x:-$L}`,
    '    echo "schedule: NO update job is loaded. To load it: sudo $LC enable system/$x; sudo $LC bootstrap system $T" >&2',
    '  else echo "schedule: $L is not loaded now" >&2; fi',
    "}",
    "fail() {",
    // A second signal must not cut the restore off.
    "  trap '' HUP INT TERM QUIT PIPE",
    '  echo "schedule: $1" >&2',
    // A record that was not finished (a signal inside keep) is no record.
    '  /bin/rm -rf "$R/journal.new" "$R/original.new"',
    '  if [ -e "$R/journal" ]; then',
    '    echo "schedule: putting the old state back" >&2',
    '    if put_back "$R/journal"; then drop; if [ "$made" = 1 ]; then /bin/rm -rf "$R/original"; fi; else echo "schedule: the old state is not completely back; its record is kept in $R/journal" >&2; fi',
    "  fi",
    "  state_line",
    "  exit 1",
    "}",
  ];
}

/** The install script (root). */
export function installScript(o: { label: string; user: string; root: string; target: string; state: string; plistSha: string; stdoutDir: string; statusDir: string; tools?: Tools }): string {
  const tl = o.tools ?? SYSTEM_TOOLS;
  return [
    ...prelude(o),
    `S='${o.state}'`,
    `D='${o.stdoutDir}'`,
    '/bin/mkdir -p "$R" || exit 1',
    '/bin/cp "$S/schedule.plist" "$R/new.plist" || exit 1',
    'set -- $(/usr/bin/shasum -a 256 "$R/new.plist")',
    `[ "$1" = '${o.plistSha}' ] || { /bin/rm -f "$R/new.plist"; echo "schedule: the plist is not the one that was printed; nothing changed" >&2; exit 1; }`,
    'idle "$L"',
    // A plist this command did not write, with an older original already kept: the person has put a plist there since, and the record would lose it.
    'if [ ! -e "$R/journal" ] && [ -e "$T" ] && [ -e "$R/original" ] && ! /usr/bin/grep -qF \'' + SCHEDULE_MARKER + '\' "$T" && ! /usr/bin/cmp -s "$T" "$R/original/plist"; then echo "schedule: $T is another plist than the one in $R/original, which holds an older plist that was replaced before; look at $R/original, move it out of $R, then run the command again; nothing changed" >&2; exit 1; fi',
    // The status file's folder (apply/status.ts): made here because the job cannot make it. A link there is refused; its parent is root's, so none can be put there between the two lines.
    `F='${o.statusDir}'`,
    'if [ -L "$F" ]; then /bin/rm -f "$R/new.plist"; echo "schedule: $F is a link; nothing changed. Move it away, then run the command again" >&2; exit 1; fi',
    `${tl.install} -d -o '${o.user}' -m 755 "$F" || { /bin/rm -f "$R/new.plist"; echo "schedule: could not make the folder $F for ${o.user}; the job is not changed" >&2; exit 1; }`,
    // The log folder is made by the job's user, never by root and never chowned: a link in its path then leads where that user could go anyway.
    `if [ ! -d "$D" ]; then ${tl.sudo} -n -u '${o.user}' /bin/mkdir -p "$D" || { echo "schedule: could not make $D as ${o.user}; make it by hand, owned by ${o.user}, and run the command again; nothing changed" >&2; exit 1; }; fi`,
    "trap 'fail interrupted' HUP INT TERM QUIT",
    'keep || fail "could not write the record of the old state; nothing changed"',
    'if loaded "$L"; then "$LC" bootout "system/$L" || fail "could not unload $L"; fi',
    `${tl.install} -o root -g wheel -m 644 "$R/new.plist" "$T.new" || fail "could not copy the plist"`,
    `${tl.plutil} -lint "$T.new" >/dev/null || fail "the plist does not lint"`,
    '/bin/mv "$T.new" "$T" || fail "could not move the plist into place"',
    'boot || fail "could not enable and bootstrap $L"',
    'loaded "$L" || fail "$L is not loaded after the bootstrap"',
    // From here the job is in place: a signal no longer undoes it, and must not stop the record from leaving.
    "trap '' HUP INT TERM QUIT PIPE",
    'drop; /bin/rm -f "$R/new.plist"',
    'echo "schedule: $L installed and loaded"',
    "",
  ].join("\n");
}

/** The remove script (root): the label's job goes; a plist this command replaced comes back as it was. */
export function removeScript(o: { label: string; root: string; target: string; tools?: Tools }): string {
  const tl = o.tools ?? SYSTEM_TOOLS;
  return [
    ...prelude(o),
    // A record that is found means an earlier --remove was cut off: it is finished here, whatever plist stands at the target now.
    `if [ -e "$T" ] && [ ! -e "$R/journal" ] && ! /usr/bin/grep -qF '${SCHEDULE_MARKER}' "$T"; then echo "schedule: $T was not written by oupdate host --schedule; nothing removed. If a --remove was cut off, run its command again ($R holds what it was doing); if the plist there is the one you had before, the removal is done and $R can be deleted by hand" >&2; exit 1; fi`,
    'idle "$L"',
    "trap 'fail interrupted' HUP INT TERM QUIT",
    'keep || fail "could not write the record of the old state; nothing changed"',
    'if loaded "$L"; then "$LC" bootout "system/$L" || fail "could not unload $L"; fi',
    '/bin/rm -f "$T"',
    `if [ -e "$R/original" ]; then put_back "$R/original" || { trap '' HUP INT TERM QUIT PIPE; drop; echo "schedule: $L is removed, but the job that was there before is not back; $R is kept, its plist is $R/original/plist" >&2; state_line; exit 1; }; fi`,
    "trap '' HUP INT TERM QUIT PIPE",
    "drop",
    `${tl.rm} -rf -- "$R"`,
    'echo "schedule: $L removed"',
    "exit 0",
    "",
  ].join("\n");
}

/** The one command the person runs: the script is copied into the root-only folder, its hash is checked there, then it runs. */
export function rootCommand(o: { script: string; root: string; name: string; scriptSha: string }): string {
  const dst = `${o.root}/${o.name}`;
  return `sudo /bin/sh -c 'umask 077; /bin/mkdir -p ${o.root} && /bin/cp ${o.script} ${dst} && echo "${o.scriptSha}  ${dst}" | /usr/bin/shasum -a 256 -c - && /bin/sh ${dst}'`;
}

export interface Probe {
  /** none: launchd has no such job; loaded; unreadable: launchctl would not say without root. */
  kind: "none" | "loaded" | "unreadable";
  running: boolean;
  path?: string;
  note?: string;
}

/** `launchctl print system/<label>` (readable without root on most macOS versions). */
export async function probeJob(exec: Exec, label: string): Promise<Probe> {
  const r = await exec(["/bin/launchctl", "print", `system/${label}`], { soft: true, timeoutMs: 15_000 });
  const text = `${r.out}\n${r.err}`;
  if (r.rc === 0 && !r.timedOut) {
    const path = /^\s*path = (.+)$/m.exec(r.out)?.[1]?.trim();
    return { kind: "loaded", running: /state = running/.test(r.out), ...(path ? { path } : {}) };
  }
  if (!r.timedOut && (r.rc === 113 || /Could not find service/.test(text))) return { kind: "none", running: false };
  return { kind: "unreadable", running: false, note: r.timedOut ? "timed out" : (text.split("\n").find((l) => l.trim()) ?? `rc ${r.rc}`).trim() };
}

/** The (hour, minute) pairs of a plist's StartCalendarInterval dicts, as minutes after midnight. */
export function plistTimes(text: string | undefined): number[] {
  if (!text) return [];
  const out: number[] = [];
  for (const chunk of text.split("<dict>")) {
    const h = /<key>Hour<\/key>\s*<integer>(\d+)<\/integer>/.exec(chunk)?.[1];
    const m = /<key>Minute<\/key>\s*<integer>(\d+)<\/integer>/.exec(chunk)?.[1];
    if (h !== undefined && m !== undefined) out.push(Number(h) * 60 + Number(m));
  }
  return out;
}

/** Minutes between two times of day, the short way round midnight. */
export const minutesApart = (a: number, b: number) => {
  const d = Math.abs(a - b) % 1440;
  return Math.min(d, 1440 - d);
};

/** The labels `launchctl print-disabled system` lists as disabled, or undefined when it cannot be read without root. */
export async function probeDisabled(exec: Exec): Promise<Set<string> | undefined> {
  const r = await exec(["/bin/launchctl", "print-disabled", "system"], { soft: true, timeoutMs: 15_000 });
  if (r.rc !== 0 || r.timedOut) return undefined;
  return new Set([...r.out.matchAll(/"([^"]+)"\s*=>\s*(?:true|disabled)/g)].map((m) => m[1]!));
}

/** A short line diff: lines only in the installed plist (-) and only in the new one (+), at most 40. */
export function lineDiff(oldText: string, newText: string): string[] {
  const o = oldText.split("\n");
  const n = newText.split("\n");
  const os = new Set(o);
  const ns = new Set(n);
  const d = [...o.filter((l) => !ns.has(l)).map((l) => `- ${l}`), ...n.filter((l) => !os.has(l)).map((l) => `+ ${l}`)];
  return d.length > 40 ? [...d.slice(0, 40), `... ${d.length - 40} more lines`] : d;
}

export interface ScheduleDeps {
  exec: Exec;
  out?: (line: string) => void;
  /** The text of a file, or undefined when it is not there. */
  readText?: (path: string) => string | undefined;
  writeText?: (path: string, text: string) => void;
  mkdirp?: (path: string) => void;
  /** The file names in a folder (empty when there is none). */
  listDir?: (path: string) => string[];
  removeFile?: (path: string) => void;
  /** Is a lock held by a live process (the apply run's brew marker). */
  held?: (path: string) => Promise<boolean>;
  now?: () => Date;
  uid?: () => number;
  platform?: string;
  invoker?: { username: string; homedir: string };
  launchd?: LaunchdDeps;
  /** Can this person make the folder (it is there, or its nearest folder that is there takes a new entry). */
  canMake?: (path: string) => boolean;
  /** What is at the status folder's path (lstat); undefined: nothing. */
  folder?: (path: string) => { dir: boolean; uid: number; mode: number } | undefined;
  daemonsDir?: string;
  rootBase?: string;
  tmp?: string;
  host?: string;
}

const realRead = (p: string) => {
  try {
    return readFileSync(p, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
};

const realCanMake = (p: string): boolean => {
  let d = p;
  try {
    if (existsSync(p)) return statSync(p).isDirectory();
    while (!existsSync(d)) d = dirname(d);
    accessSync(d, constants.W_OK);
    return statSync(d).isDirectory();
  } catch {
    return false;
  }
};

const realFolder = (p: string) => {
  try {
    const st = lstatSync(p);
    return { dir: st.isDirectory(), uid: st.uid, mode: st.mode };
  } catch {
    return undefined;
  }
};

/** Why oupdate, running as `uid`, would write no status file there; undefined when it would (apply/status.ts writeStatusFile). */
function statusFolderFault(deps: ScheduleDeps, uid: number | undefined): string | undefined {
  const f = (deps.folder ?? realFolder)(STATUS_DIR);
  if (!f) return "is missing";
  if (!f.dir) return "is a link or a file: move it away first";
  if (uid !== undefined && f.uid !== uid) return "is not owned by the job's user";
  return f.mode & 0o022 ? "is writable by its group or others" : undefined;
}
const makeStatusFolder = (user: string) => `sudo /usr/bin/install -d -o ${user} -m 755 '${STATUS_DIR}'`;

const realList = (p: string): string[] => {
  try {
    return readdirSync(p);
  } catch {
    return [];
  }
};

/**
 * `oupdate host --schedule [--remove] [--dry-run] [--force]`. Exit 0: prepared, dry run allowed, or nothing to do. 1: refused (the reason is printed).
 * An error (thrown, the CLI prints it and exits 2): not macOS, run as root, an unreadable or invalid config, or any refusal `--launchd-plist` makes.
 */
export async function scheduleMain(a: ScheduleArgs, deps: ScheduleDeps): Promise<number> {
  const out = deps.out ?? ((l: string) => console.log(l));
  const readText = deps.readText ?? realRead;
  if ((deps.platform ?? process.platform) !== "darwin") throw new Error("--schedule is for macOS: it writes a LaunchDaemon");
  if ((deps.uid ?? (() => process.getuid?.() ?? -1))() === 0) throw new Error("--schedule runs as the user, never as root: it prepares files and prints the one command to run as root");
  const config = resolve(a.config);
  const text = readText(config);
  if (text === undefined) throw new Error(`cannot read config ${config}`);
  const cfg = (() => {
    try {
      return parseApplyConfig(text, deps.host ?? hostname().split(".")[0]!);
    } catch (e) {
      throw new Error(`config ${config}: ${e instanceof Error ? e.message : String(e)}`);
    }
  })();
  const sched: ScheduleSetting | undefined = cfg.schedule;
  if (!a.remove && !sched) {
    out(`no apply.schedule in ${config}: nothing to do`);
    // A job scheduled by hand has no script that makes the folder.
    const user = (deps.invoker ?? userInfo()).username;
    const fault = (deps.platform ?? process.platform) === "darwin" ? statusFolderFault(deps, (deps.uid ?? (() => process.getuid?.() ?? -1))()) : undefined;
    if (fault) out(`note: the status folder ${STATUS_DIR} ${fault}, so a run writes no status file. To make it for a job that runs as ${user}: ${makeStatusFolder(user)}`);
    return 0;
  }
  const label = a.remove ? (a.label ?? sched?.label ?? DEFAULT_SCHEDULE_LABEL) : sched!.label;
  const daemons = deps.daemonsDir ?? DAEMONS_DIR;
  const target = `${daemons}/${label}.plist`;
  const root = `${deps.rootBase ?? ROOT_BASE}/${label}`;
  const dir = join(cfg.stateDir, "schedule");
  const need = (what: string, v: string) => {
    if (!isAbsolute(v) || !SAFE.test(v) || v.split("/").includes("..")) throw new Error(`${what} ${JSON.stringify(v)} has characters the root command cannot carry (letters, digits and ._/+@- only, absolute)`);
    return v;
  };
  need("apply.stateDir", cfg.stateDir);
  const exec = deps.exec;
  const now = (deps.now ?? (() => new Date()))();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const held = deps.held ?? realHeldLock;
  const refusals: string[] = [];
  const notes: string[] = [];
  const stop = (rs: string[]) => {
    for (const r of rs) out(`refused: ${r}`);
    out(a.dryRun ? "dry run: the real run would be refused" : "nothing was written");
    return 1;
  };
  let disabledSet: Set<string> | undefined | null = null;
  const disabledLabels = async () => (disabledSet === null ? (disabledSet = await probeDisabled(exec)) : disabledSet);

  const mine = await probeJob(exec, label);
  let installed: string | undefined;
  try {
    installed = readText(target);
  } catch (e) {
    return stop([`${target} cannot be read without root (${(e as NodeJS.ErrnoException).code ?? "error"}): this command cannot tell what it would replace or remove. Make it readable (mode 644) and run the command again`]);
  }
  if (mine.kind === "unreadable") notes.push(`launchctl print system/${label} cannot be read without root (${mine.note}): the script reads it again as root and stops if the job is loaded from another file or running`);
  if (mine.kind === "loaded" && mine.path && mine.path !== target) refusals.push(`${label} is loaded from ${mine.path}, not ${target}: nothing is bootstrapped over it`);
  if (mine.kind === "loaded" && installed === undefined) refusals.push(`${label} is loaded but ${target} is not there, so there would be nothing to put back if the change failed: \`sudo launchctl bootout system/${label}\` first`);
  if (installed !== undefined && !installed.includes(SCHEDULE_MARKER) && a.remove) refusals.push(`${target} was not written by oupdate host --schedule: nothing is removed. If a --remove was cut off, run its printed command again (its state is in ${root}); if the plist there is the one you had before, the removal is done and ${root} can be deleted by hand`);
  if (mine.running || (await held(brewMarkerPath(cfg.stateDir)).catch(() => false))) refusals.push(`a run is in progress (${mine.running ? `${label} is running` : "an apply holds the brew marker"}): try again when it has finished`);

  // The other plists in the folder: one this command wrote under another label, or a loaded one that runs `host --apply`, would run beside this job.
  const others: { label: string; file: string; marked: boolean; loaded?: boolean }[] = [];
  for (const fn of (deps.listDir ?? realList)(daemons).filter((n) => n.endsWith(".plist") && n !== `${label}.plist`).sort()) {
    let text2: string | undefined;
    try {
      text2 = readText(`${daemons}/${fn}`);
    } catch {
      notes.push(`${daemons}/${fn} cannot be read without root: check that it is not another update job`);
      continue;
    }
    if (text2 === undefined) continue;
    const l2 = fn.slice(0, -".plist".length);
    if (text2.includes(SCHEDULE_MARKER)) others.push({ label: l2, file: fn, marked: true });
    else if (/<string>host<\/string>\s*<string>--apply<\/string>/.test(text2) && !a.remove) {
      const own = /<key>Label<\/key>\s*<string>([^<]+)<\/string>/.exec(text2)?.[1] ?? l2;
      const p2 = await probeJob(exec, own);
      if (p2.kind === "loaded") others.push({ label: own, file: fn, marked: false, loaded: true });
      else if (p2.kind === "unreadable") notes.push(`${daemons}/${fn} runs host --apply and launchctl cannot say if it is loaded without root (${p2.note}): check that it is off`);
      else {
        // Not loaded now: it starts again at the next boot unless it is disabled.
        const d = await disabledLabels();
        if (d === undefined) notes.push(`${daemons}/${fn} runs host --apply, is not loaded, and launchctl print-disabled cannot be read without root: check that ${own} is disabled`);
        else if (!d.has(own)) others.push({ label: own, file: fn, marked: false, loaded: false });
      }
    }
  }
  if (!a.remove) {
    for (const o of others) {
      if (o.marked) refusals.push(`${daemons}/${o.file} was written by oupdate host --schedule under another label: two update jobs would run. Take it out first: oupdate host --schedule --remove --label ${o.label}`);
      else if (o.loaded) refusals.push(`${daemons}/${o.file} is loaded and runs host --apply: two update jobs would run. Turn it off for good first: sudo launchctl disable system/${o.label}, then sudo launchctl bootout system/${o.label}`);
      else refusals.push(`${daemons}/${o.file} runs host --apply and is not disabled: it would start again at the next boot, and two update jobs would run. Turn it off for good first (it is not loaded, so disable is enough): sudo launchctl disable system/${o.label}`);
    }
  } else if (mine.kind === "none" && installed === undefined) {
    const marked = others.filter((o) => o.marked);
    refusals.push(`there is no ${label} to remove (no plist at ${target} and no such job; if a --remove was cut off, run its printed command again, its state is in ${root}; if the plist there is the one you had before, the removal is done and ${root} can be deleted by hand)${marked.length ? `; written by this command: ${marked.map((o) => o.label).join(", ")} (--remove --label <one of them>)` : ""}`);
  }

  let plist = "";
  let files: { name: string; text: string }[] = [];
  let script = "";
  let name = "remove.sh";
  let same = false;
  let jobUser = "";
  let jobUid: number | undefined;
  let logDir = "";

  if (a.remove) {
    script = removeScript({ label, root, target });
    files = [{ name: "remove.sh", text: script }];
  } else {
    // The same refusals as --launchd-plist: any of them is a thrown error here, nothing written.
    const argv = ["--launchd-plist", "--label", label, "--user", sched!.user ?? (deps.invoker ?? userInfo()).username, "--at", sched!.at, ...(sched!.again ? ["--again", sched!.again] : []), "--config", config, ...(a.home ? ["--home", a.home] : [])];
    let la: ReturnType<typeof parseLaunchdArgs>;
    try {
      la = parseLaunchdArgs(argv, { readFile: (p) => (p === config ? text : readText(p) ?? ""), ...(deps.launchd ?? {}), ...(deps.invoker ? { invoker: deps.invoker } : {}) });
    } catch (e) {
      // The messages are --launchd-plist's own; --schedule takes neither of the flags they name.
      throw new Error(`${e instanceof Error ? e.message : String(e)}\n(--schedule has no --bun or --stdout: put the bun you want first on PATH, and set apply.logFile in the config)`);
    }
    plist = launchdPlist(la, { marker: SCHEDULE_MARKER });
    const stdoutDir = need("the stdout folder", dirname(la.stdout));
    if (!SAFE.test(la.user) || la.user.includes("/")) throw new Error(`the user ${JSON.stringify(la.user)} has characters the root script cannot carry (letters, digits and ._+@- only)`);
    const idr = await exec(["/usr/bin/id", "-u", la.user], { soft: true, timeoutMs: 15_000 });
    jobUid = idr.rc === 0 && /^\d+$/.test(idr.out.trim()) ? Number(idr.out.trim()) : undefined;
    if (idr.rc === 0 && idr.out.trim() === "0") refusals.push(`the job's user ${la.user} has the id 0 (root): the job would run oUpdate as root. Name an account that is not root`);
    // Lint a copy: plutil as the user, in a temp file that is removed again.
    const lint = join(deps.tmp ?? tmpdir(), `oupdate-schedule-${process.pid}.plist`);
    (deps.writeText ?? ((p, t) => writeFileSync(p, t)))(lint, plist);
    try {
      const r = await exec(["/usr/bin/plutil", "-lint", lint], { soft: true, timeoutMs: 15_000 });
      if (r.rc !== 0 || r.timedOut) throw new Error(`the plist does not lint: ${(r.out || r.err).trim().split("\n")[0] ?? `rc ${r.rc}`}`);
    } finally {
      (deps.removeFile ?? ((p) => rmSync(p, { force: true })))(lint);
    }
    // Near a fire time: the job is about to run (or just did).
    const newMins = [sched!.at, ...(sched!.again ? [sched!.again] : [])].map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3)));
    const installedTimes = plistTimes(installed);
    if (installed !== undefined && !installedTimes.length) notes.push(`the run time of the installed ${target} could not be read, so it is not checked against the clock`);
    const near = [...newMins, ...installedTimes].filter((t) => minutesApart(nowMin, t) <= NEAR_MINUTES);
    if (near.length) refusals.push(`the time is within ${NEAR_MINUTES} minutes of a run (${near.map((t) => `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`).join(", ")}): try again later`);
    if (installed !== undefined && installed !== plist && !installed.includes(SCHEDULE_MARKER)) {
      const msg = `${target} exists, differs and was not written by oupdate host --schedule`;
      if (a.force) notes.push(`${msg}: --force replaces it (the old one is kept in ${root}/original/, and --remove puts it back); diff:\n${lineDiff(installed, plist).join("\n")}`);
      else refusals.push(`${msg}; diff (- installed, + new):\n${lineDiff(installed, plist).join("\n")}\n(--force replaces it)`);
    }
    // A plist this command wrote that differs from the one the config describes (an older form of the job, another time): said, with what differs.
    if (installed !== undefined && installed !== plist && installed.includes(SCHEDULE_MARKER)) {
      const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
      // The diff compares lines as a set, so a time with its hour and minute swapped can leave it empty: the two times are named when they differ, and no empty diff is printed.
      const timeDiffers = installedTimes.join() !== newMins.join();
      const diff = lineDiff(installed, plist);
      notes.push(
        `the installed ${target} differs from the plist this config describes${timeDiffers && installedTimes.length ? `: it runs at ${installedTimes.map(hhmm).join(", ")}, the config says ${newMins.map(hhmm).join(", ")}` : ""}${diff.length ? `; diff (- installed, + new):\n${diff.join("\n")}` : ""}`,
      );
    }
    same = installed === plist && mine.kind === "loaded";
    if (same) {
      const d = await disabledLabels();
      if (d === undefined || d.has(label)) {
        same = false;
        notes.push(d === undefined ? `launchctl print-disabled cannot be read without root: the script enables ${label} if it is disabled` : `${label} is disabled: the script enables it`);
      }
    }
    script = installScript({ label, user: la.user, root, target, state: need("the state folder", dir), plistSha: sha(plist), stdoutDir, statusDir: STATUS_DIR });
    jobUser = la.user;
    logDir = stdoutDir;
    if (jobUser === (deps.invoker ?? userInfo()).username && !(deps.canMake ?? realCanMake)(logDir)) refusals.push(`the log folder ${logDir} is not there and cannot be made by ${jobUser}: make it by hand, owned by ${jobUser}`);
    name = "schedule.sh";
    files = [{ name: "schedule.plist", text: plist }, { name: "schedule.sh", text: script }];
  }

  for (const n of notes) out(`note: ${n}`);
  if (refusals.length) return stop(refusals);
  // A job in place whose status folder is not: the script makes it.
  const fault = same && !a.remove ? statusFolderFault(deps, jobUid) : undefined;
  if (fault) out(`note: ${target} is in place, but the status folder ${STATUS_DIR} ${fault}, so its runs write no status file. The command below makes the folder (it loads the same job again); or make only the folder: ${makeStatusFolder(jobUser)}`);
  if (same && !a.remove && !fault) {
    out(`already in place: ${target} is the plist this config describes and ${label} is loaded; nothing to do`);
    return 0;
  }
  const scriptPath = join(dir, name);
  const cmd = rootCommand({ script: scriptPath, root, name, scriptSha: sha(script) });
  if (a.dryRun) {
    out(`dry run: would write ${files.map((f) => join(dir, f.name)).join(" and ")}; nothing is written`);
  } else {
    const mk = deps.mkdirp ?? ((p) => void mkdirSync(p, { recursive: true }));
    mk(dir);
    // The log folder is made here when the job runs as the person who runs this; for another account the root script has that account make it.
    if (logDir && jobUser === (deps.invoker ?? userInfo()).username) mk(logDir);
    for (const f of files) (deps.writeText ?? ((p, t) => writeFileSync(p, t)))(join(dir, f.name), f.text);
    out(`wrote ${files.map((f) => join(dir, f.name)).join(" and ")}`);
  }
  for (const f of files) out(`--- ${f.name} ---\n${f.text.replace(/\n$/, "")}`);
  out(`--- run this as an administrator (the script is copied into a root-only folder and its sha256 is checked there first) ---\n${cmd}`);
  if (a.dryRun) out("dry run: the real run would be allowed");
  return 0;
}
