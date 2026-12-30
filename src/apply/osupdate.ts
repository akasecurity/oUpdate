// The OS-update step (OUP-523): reads the pending macOS update and, only under a go-ahead for this host, drains the host, installs the update without a
// restart through the privileged helper (scripts/os-update, install row) and the helper arms an authenticated restart and restarts through the update path (softwareupdate --restart), nothing else.
// A marker and a result file are written before the restart (the session is cut by it); the next run reads the operating system version, the services and the
// boot time and says what happened. Everything here is off by default (osUpdate.enabled=false) and a dry run only reads. A host without FileVault is
// refused before anything is drained, and one exact install sudoers row per label is what the helper's install is allowed through.

import { join } from "node:path";
import { EARLIER_RESULT } from "./osupdate-lines.ts";
import { isStopping, onStop, STOPPING_NOT_STARTED, type Exec } from "./exec.ts";

export interface OsUpdateConfig {
  enabled: boolean;
  /** Seconds the drain command waits for the host's running jobs. */
  drainTimeoutS: number;
  /** True: only an update with the same major version as the running macOS is taken. */
  maxMinorOnly: boolean;
  /** Labels allowed; [] is any label that passes the other rules. */
  allowLabels: string[];
  /** The host-drain command as an argv prefix: first element an absolute path. Run as `<command> drain <host> --timeout <s>` and `<command> undrain <host>`. [] (the default): the step names the update and does nothing else. */
  drainCommand: string[];
  /** "" (the default): `drainCommand` is a host-drain command run on this host. "hub": `drainCommand` is the host-control executable and the hub drains and undrains this host: `<command> host drain --via hub --timeout <s>` and `<command> host undrain --via hub`, each answering `DRAINED <host>` / `undrained <host>` on exit 0. */
  drainVia?: "" | "hub";
  /** The user the privileged helper's rows run as (the authrestart user); "" raises nothing. */
  authrestartUser: string;
  /** The account that owns the boot volume: the install is authenticated with its password (the grant's owner file); "" is unset. */
  volumeOwner: string;
  /**
   * The command that prints the volume owner's password on stdout, as an argv prefix (first element an absolute path). The step appends `--why <text>`
   * and runs it after the drain, once per update; its stdout is the raw password and nothing else. [] (the default): the step refuses before the drain.
   */
  passwordCommand: string[];
  /** The host's go-ahead: the only thing that lets the step drain, install and restart. [] (the default): none, the step names the update and stops. */
  go: GoAhead[];
  /** launchd labels expected running: read before the drain, compared after the restart. [] (the default): no service check. */
  services: string[];
  /** A pending marker older than this many days is dropped with a line. */
  pendingMaxAgeDays: number;
}

/** One go-ahead: this host may be drained, updated and restarted, by this approval, between these days (YYYY-MM-DD, local), for these labels ([]: any that pass the other rules). */
export interface GoAhead {
  host: string;
  ref: string;
  by: string;
  date: string;
  expires: string;
  labels: string[];
}

export const OS_UPDATE_DEFAULTS: OsUpdateConfig = { enabled: false, drainTimeoutS: 600, maxMinorOnly: true, allowLabels: [], authrestartUser: "", volumeOwner: "", drainCommand: [], drainVia: "", passwordCommand: [], go: [], services: [], pendingMaxAgeDays: 3 };

/** The argv that drains (`timeoutS` given) or undrains the host. Through the hub the host is not named: the hub drains this host's own id, and only that. */
export function drainArgv(cfg: Pick<OsUpdateConfig, "drainCommand" | "drainVia">, host: string, timeoutS?: number): string[] {
  const hub = cfg.drainVia === "hub";
  if (timeoutS === undefined) return hub ? [...cfg.drainCommand, "host", "undrain", "--via", "hub"] : [...cfg.drainCommand, "undrain", host];
  return hub ? [...cfg.drainCommand, "host", "drain", "--via", "hub", "--timeout", String(timeoutS)] : [...cfg.drainCommand, "drain", host, "--timeout", String(timeoutS)];
}
/** Longest an undrain command runs: through the hub it takes no --timeout of its own, so the command waits its default 600 s plus 180 s for the answer. */
const undrainMs = (cfg: Pick<OsUpdateConfig, "drainVia">): number => (cfg.drainVia === "hub" ? 840_000 : 60_000);
/** The answer that counts as drained: exit 0 and the word. Through the hub the word names the host's own hub id, which this step does not know. */
const drainedWord = (cfg: Pick<OsUpdateConfig, "drainVia">, host: string, out: string): boolean => (cfg.drainVia === "hub" ? /^DRAINED \S/m.test(out) : out.includes(`DRAINED ${host}`));
/** An undrain through the hub also has to say so: exit 0 and `undrained <host>`, or `<host> was not draining` or `<host> has no <cli> CLI and no drain mark` (no mark to release, nothing left drained). An empty exit 0 is not a release. */
const undrainedOk = (cfg: Pick<OsUpdateConfig, "drainVia">, rc: number, out: string): boolean => rc === 0 && (cfg.drainVia !== "hub" || /^undrained \S/m.test(out) || /^\S+ was not draining$/m.test(out) || /^\S+ has no \S+ CLI and no drain mark$/m.test(out));
/** Why a hub command did not run, in words: too old a CLI (exit 3), no host daemon, or a usage error (exit 2). */
const hubWhy = (cfg: Pick<OsUpdateConfig, "drainVia">, d: { rc: number; err?: string; out?: string }): string =>
  cfg.drainVia !== "hub" ? "" : d.rc === 3 || /no host daemon/i.test(d.err ?? "") || d.rc === 2 ? hubWhyKnown(d) : hubSaid(d);
/** The first line the command said (stderr, else stdout), for a refusal or no answer. */
const hubSaid = (d: { err?: string; out?: string }): string => { const l = shown(`${d.err ?? ""}\n${d.out ?? ""}`.split("\n").find((x) => x.trim()) ?? "", 120); return l ? ` (${l})` : ""; };
const hubWhyKnown = (d: { rc: number; err?: string }): string =>
   d.rc === 3 ? " (exit 3: the drain command on this host is too old and needs updating)" : /no host daemon/i.test(d.err ?? "") ? " (no host daemon is running on this host)" : d.rc === 2 ? " (usage error)" : "";

export interface PendingOs {
  /** The label as softwareupdate printed it: the key a later install goes by. */
  label: string;
  version: string;
  /** The update says Action: restart. */
  restart: boolean;
}

/**
 * The updates `softwareupdate -l` lists: a "* Label: <label>" line, then a detail line "Title: <t>, Version: <v>, Size: <n>, Recommended: <r>, Action: <a>,".
 * A title can hold anything, so the fields are read from the end: Version is the one just before the last ", Size:", Action comes after it.
 */
export function parsePendingOs(text: string): PendingOs[] {
  const out: PendingOs[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const label = lines[i]!.match(/^\*\s*Label: (.+)$/)?.[1]?.trim();
    if (!label) continue;
    const detail = lines[i + 1] ?? "";
    const cut = detail.lastIndexOf(", Size:");
    const head = cut < 0 ? "" : detail.slice(0, cut);
    const tail = cut < 0 ? "" : detail.slice(cut);
    out.push({ label, version: head.match(/Version: ([^,\s]+)$/)?.[1] ?? "", restart: /,\s*Action: restart\s*(?:,|$)/i.test(tail) });
  }
  return out;
}

const major = (v: string) => /^(\d+)/.exec(v)?.[1];
/** The major of the first dotted number in a label ("macOS Tahoe 28.0-1" is 28), or undefined when it holds none. */
const labelMajor = (l: string) => /(\d+)\.\d+/.exec(l)?.[1];
/** A label or job name for the report: control bytes and ANSI escapes out, at most 80 characters. */
export const shown = (t: string, max = 80) => {
  const clean = t
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, " ")
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    // A surrogate with no partner (a bad input) is not text.
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, " ")
    .trim()
    .slice(0, max);
  // A cut between the two halves of a pair leaves a lone high surrogate at the end: it goes.
  return /[\ud800-\udbff]$/.test(clean) ? clean.slice(0, -1) : clean;
};

/** The `<rid> <label>` pairs the drain command prints under "still running on <host>: N". */
export function runningJobs(out: string): string[] {
  const i = out.indexOf("still running on");
  if (i < 0) return [];
  return out
    .slice(i)
    .split("\n")
    .slice(1)
    .map((l) => /^\s{2}(\S+)\s{2}(.+)$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => shown(`${m[1]} ${m[2]}`));
}

/** At most this many running jobs are named in a line, then "and N more"; each name is cut to JOB_NAME_MAX characters; every line the step writes to 600. */
const MAX_JOBS_SHOWN = 10;
const JOB_NAME_MAX = 36;
const LINE_MAX = 600;
// Each name is cut BEFORE the join, so ten always fit: 10 x 36 + 9 x 2 = 378 < 400, and the count is exact.
const jobsText = (jobs: string[]) => jobs.slice(0, MAX_JOBS_SHOWN).map((j) => shown(j, JOB_NAME_MAX)).join(", ") + (jobs.length > MAX_JOBS_SHOWN ? ` and ${jobs.length - MAX_JOBS_SHOWN} more` : "");
/** A command that could not be started (spawnFailed, set where the spawn throws) comes back with the spawn error: the errno code alone (never a path) says why. */
const startFailure = (r: { rc: number; err: string; spawnFailed?: true }): string | undefined => (r.spawnFailed ? /\b(ENOENT|EACCES|ENOTDIR|ELOOP|EPERM)\b/.exec(r.err)?.[1] ?? "not started" : undefined);

export interface OsUpdateResult {
  /** The report line, after "os: ". */
  line: string;
  log: string[];
  /** Tokens that fail the run. */
  failed: string[];
  /** A hold the operator should see. */
  flagged: boolean;
}

/** The wait for the password command: the card it asks for waits up to 600 s for a person. Its stdout is one short line: a longer answer is stopped, never read. */
const PASSWORD_WAIT_MS = 660_000;
const PASSWORD_MAX_OUT = 1024;
/** Why the password the command printed would be refused by the helper (empty, over 256 bytes, a NUL, CR or LF), or undefined when it is fine. Never says what it was. */
function passwordShape(out: string): string | undefined {
  if (out === "" || Buffer.byteLength(out) > 256 || /[\0-\x08\x0b\x0c\x0e-\x1f]|[\r\n]/.test(out)) return "the password command printed something the helper would refuse (empty, over 256 bytes, a line break or a control byte)";
  // The exec decodes the client's bytes as text: bytes that are not valid UTF-8 would come back altered (U+FFFD), so the helper would get a different password.
  if (out.includes("\uFFFD")) return "the password command printed bytes that are not valid UTF-8 (the exec would alter them)";
  return undefined;
}

const HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** The authrestart user: a lower-case macOS short name (letters, digits, _ and -, at most 32), never anything a shell or an argv option could read. */
export const USER_NAME = /^[a-z_][a-z0-9_-]{0,31}$/;
/** An update label, as the helper's allow-list and sudoers line take it: no character a shell, sudoers or an argv option could read (spaces are escaped in sudoers). */
export const LABEL_OK = /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,120}$/;
/** A launchd label. */
export const SERVICE_OK = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;

/** The privileged helper (scripts/os-update, installed from `oupdate os-update-grant`): one row only, `install <label>` (arms the authenticated restart, then installs and restarts). */
export const OS_HELPER = "/usr/local/sbin/os-update";
/** One line: the volume owner's account name, read by the helper (never an argument): the account whose password authenticates the install. */
export const OS_OWNER = "/private/etc/os-update.owner";
export const PENDING_FILE = "os-update-pending.json";
const RESULT_FILE = "os-update-result.json";
const USED_FILE = "os-update-go-used.json";
const LOCK_FILE = "os-update.lock";

/** The files the step keeps in the state directory: a marker and a result before the restart, and the go-aheads already used. */
export interface OsUpdateIo {
  read(path: string): Promise<string | undefined>;
  write(path: string, text: string): Promise<void>;
  remove(path: string): Promise<void>;
}

export interface OsUpdateOpts {
  dryRun: boolean;
  platform: string;
  /** This machine's short name: only it is ever drained. */
  localHost: string;
  /** The run's state directory and the files in it: without both, no go-ahead can be recorded and the step acts on no host. */
  stateDir?: string;
  io?: OsUpdateIo;
  /** Reads the host's apply config from disk again (the loader the run started with): the go-ahead is checked against it after the drain. Without it nothing is acted on. */
  reload?: () => Promise<OsUpdateConfig>;
  /** An exclusive lock (the kernel drops it with the process, so a dead run never blocks the next): one OS-update run per host at a time. Without it nothing is done. */
  lock?: { take(path: string): Promise<boolean>; release(path: string): Promise<void> };
  now?: () => Date;
}

/** What the next run reads to say what the restart did. */
interface Marker {
  label: string;
  /** The version the label installs. */
  version: string;
  versionBefore: string;
  buildBefore: string;
  bootBefore: string;
  servicesBefore: string[];
  ref: string;
  started: string;
  /** The install ended rc 0. */
  installed: boolean;
  /** The restart command was issued (written before it is). */
  restartIssued: boolean;
}

const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** The go-ahead that lets this host act on this label today: exactly one valid entry for the host, with a ref and an approver, naming the label when it names any. */
export function goAheadFor(cfg: OsUpdateConfig, host: string, label: string, today: string): { go?: GoAhead; why?: string } {
  const mine = (cfg.go ?? []).filter((g) => g.host.toLowerCase() === host.toLowerCase());
  if (!mine.length) return { why: `no go-ahead for ${shown(host, 40)} (osUpdate.go)` };
  const live = mine.filter((g) => g.date <= today && today <= g.expires);
  if (!live.length) return { why: `its go-ahead (${shown(mine[0]!.ref, 40)}) is not valid today (${mine[0]!.date} to ${mine[0]!.expires})` };
  if (live.length > 1) return { why: `${live.length} go-aheads are valid for ${shown(host, 40)}: one at a time` };
  const g = live[0]!;
  if (!g.ref || !g.by) return { why: "its go-ahead is ignored: ref and by are required" };
  if (g.labels.length && !g.labels.includes(label)) return { why: `its go-ahead (${shown(g.ref, 40)}) does not name ${shown(label)}` };
  return { go: g };
}

/** The services among `labels` that `launchctl list` shows running (a numeric pid), or undefined when the listing could not be read. */
function runningServices(listing: { rc: number; out: string }, labels: string[]): string[] | undefined {
  if (listing.rc !== 0) return undefined;
  const up = new Set<string>();
  for (const l of listing.out.split("\n")) {
    const m = /^(\d+)\s+\S+\s+(\S+)\s*$/.exec(l);
    if (m) up.add(m[2]!);
  }
  return labels.filter((n) => up.has(n));
}

const tailLines = (t: string) => shown(t.trim().split("\n").slice(-3).join(" / "), 160);

/**
 * The step's run in the next run after a restart (or an install that did not finish): reads the marker and says what the restart did. Never
 * assumes: the version is read, the services are read, the boot time says whether the host restarted at all. The mark of the drain clears itself on a reboot;
 * the undrain here is the safety for a restart that returned 0 while the host stayed up, or a boot time that could not be read.
 */
async function afterRestart(x: Exec, host: string, cfg: OsUpdateConfig, o: { io: OsUpdateIo; stateDir: string; now: Date }): Promise<{ line: string; log: string[]; failed: string[]; flagged: boolean; busy?: true } | undefined> {
  const mp = join(o.stateDir, PENDING_FILE);
  const raw = await o.io.read(mp);
  if (raw === undefined) return undefined;
  const log: string[] = [];
  const out = (line: string, extra: { failed?: string[]; flagged?: boolean; busy?: true } = {}) => ({ line: shown(line, LINE_MAX), log, failed: extra.failed ?? [], flagged: extra.flagged ?? false, ...(extra.busy ? { busy: true as const } : {}) });
  let m: Marker;
  try {
    m = JSON.parse(raw) as Marker;
    if (!m || typeof m.label !== "string" || typeof m.started !== "string") throw new Error("shape");
  } catch {
    await o.io.remove(mp);
    return out("an unreadable os update marker was dropped", { flagged: true });
  }
  const label = shown(m.label);
  const age = o.now.getTime() - Date.parse(m.started);
  const stale = !(age >= 0) || age > (cfg.pendingMaxAgeDays ?? 3) * 86_400_000;
  const failed: string[] = [];
  const undrain = async () => {
    if (!cfg.drainCommand.length) return;
    const r = await x(drainArgv(cfg, host), { soft: true, force: true, timeoutMs: undrainMs(cfg) }).catch(() => ({ rc: 1, out: "" }));
    if (!undrainedOk(cfg, r.rc, r.out)) {
      log.push(`  os update: WARNING undrain ${shown(host, 40)} exited ${r.rc}${r.rc === 0 ? " without the undrained line" : ""}`);
      failed.push("os:undrain");
    }
  };
  if (stale) {
    // Dropped last: the undrain and the version read come first, so a live mark and an update that did not apply are still said.
    await undrain();
    const bits = [`the os update marker for ${label} is older than ${cfg.pendingMaxAgeDays ?? 3} days and was dropped`];
    if (m.installed) {
      const boot = await x(["sysctl", "-n", "kern.boottime"], { soft: true, timeoutMs: 20_000 }).catch(() => ({ rc: 1, out: "" }));
      const ver = await x(["/usr/bin/sw_vers", "-productVersion"], { soft: true, timeoutMs: 20_000 }).catch(() => ({ rc: 1, out: "" }));
      const nowVer = ver.rc === 0 ? ver.out.trim() : "";
      const bootNow = boot.rc === 0 ? boot.out.trim() : "";
      if (!m.restartIssued && (bootNow === "" || bootNow === m.bootBefore)) {
        // Installed and never restarted: the restart is still owed, with its Do, before the marker goes.
        bits.push(`${label} installed, restart owed: restart the host (an authenticated restart may still be armed)`);
      } else if (m.restartIssued && bootNow !== "" && bootNow === m.bootBefore) {
        failed.push("os:restart");
        bits.push("the restart did not happen (the host has not restarted since the install)");
      } else if (nowVer !== "" && nowVer === m.version) bits.push(`the host reads ${shown(nowVer, 20)}: installed`);
      else {
        failed.push("os:not-applied");
        bits.push(`not applied: the host reads ${nowVer ? shown(nowVer, 20) : "no version"}, expected ${shown(m.version, 20)}`);
      }
    }
    await o.io.remove(mp);
    await o.io.remove(join(o.stateDir, RESULT_FILE));
    return out(bits.join("; "), { failed, flagged: true });
  }
  if (!m.installed) {
    await undrain();
    await o.io.remove(mp);
    return out(`an earlier run did not finish the install of ${label}; nothing is installed as far as this run can tell`, { failed, flagged: true });
  }
  const boot = await x(["sysctl", "-n", "kern.boottime"], { soft: true, timeoutMs: 20_000 }).catch(() => ({ rc: 1, out: "" }));
  const bootNow = boot.rc === 0 ? boot.out.trim() : "";
  const sameBoot = bootNow !== "" && bootNow === m.bootBefore;
  if (!m.restartIssued) {
    if (sameBoot || bootNow === "") {
      // The install is done and the restart is owed: said again until someone restarts.
      return out(`${label} installed, restart owed: restart the host (an authenticated restart may still be armed)`, { flagged: true });
    }
  } else if (sameBoot) {
    // The install may still be running (a stop or the timeout cut the call that started it, and root softwareupdate goes on): the host stays drained, the marker stays, nothing is read yet.
    // pgrep answers 1 only for "no such process": any other answer (it did not run, timed out, an error) is read as running, the safe side for a host that may be restarted.
    const running = await x(["pgrep", "-x", "softwareupdate"], { soft: true, timeoutMs: 20_000 }).catch(() => ({ rc: 255, out: "" }));
    if (running.rc !== 1) return out(`${label}: install running or restart owed, host left drained (softwareupdate is still running or could not be checked; the next run reads the version after the boot check)`, { flagged: true, busy: true });
    // An exit 0 with no restart and the version unchanged is an install that did not apply, not a restart that is owed.
    const verSame = await x(["/usr/bin/sw_vers", "-productVersion"], { soft: true, timeoutMs: 20_000 }).catch(() => ({ rc: 1, out: "" }));
    const vSame = verSame.rc === 0 ? verSame.out.trim() : "";
    if (vSame !== "" && vSame === m.versionBefore && vSame !== m.version) {
      await undrain();
      await o.io.remove(mp);
      await o.io.remove(join(o.stateDir, RESULT_FILE));
      return out(`${label}: install did not apply (the host has not restarted and still reads ${shown(vSame, 20)}); an authenticated restart may still be armed: the next restart of the host, by anyone, is an unattended authenticated one`, { failed: ["os:not-applied", ...failed], flagged: true });
    }
    await undrain();
    return out(`${label}: restart did not happen (the host has not restarted since the install); the update is installed, the restart is owed: restart the host (an authenticated restart may still be armed)`, { failed: ["os:restart", ...failed], flagged: true });
  } else if (bootNow === "") {
    // The boot time cannot be read: the drain mark may still be live.
    await undrain();
    log.push("  os update: the boot time could not be read; the version is read instead");
  }
  const ver = await x(["/usr/bin/sw_vers", "-productVersion"], { soft: true, timeoutMs: 20_000 }).catch(() => ({ rc: 1, out: "" }));
  const bld = await x(["/usr/bin/sw_vers", "-buildVersion"], { soft: true, timeoutMs: 20_000 }).catch(() => ({ rc: 1, out: "" }));
  const nowVer = ver.rc === 0 ? ver.out.trim() : "";
  const nowBuild = bld.rc === 0 ? bld.out.trim() : "";
  const result = await o.io.read(join(o.stateDir, RESULT_FILE));
  let installNote = "";
  try {
    const r = JSON.parse(result ?? "null") as { install?: { rc?: number; tail?: string } } | null;
    if (r?.install) installNote = `; the install said rc ${Number(r.install.rc)}${r.install.tail ? `: ${shown(String(r.install.tail), 120)}` : ""}`;
  } catch {
    // no result file: nothing to add
  }
  const bits: string[] = [];
  let flagged = false;
  if (nowVer !== "" && nowVer === m.version) bits.push(`${label} installed (${shown(nowVer, 20)}${nowBuild ? `, build ${shown(nowBuild, 20)}` : ""})`);
  else {
    failed.push("os:not-applied");
    flagged = true;
    bits.push(`${label} not applied: the host reads ${nowVer ? shown(nowVer, 20) : "no version"}${nowBuild ? ` (build ${shown(nowBuild, 20)})` : ""}, expected ${shown(m.version, 20)}${installNote}`);
  }
  const before = Array.isArray(m.servicesBefore) ? m.servicesBefore.filter((n) => typeof n === "string" && SERVICE_OK.test(n)) : [];
  if (before.length) {
    const up = runningServices(await x(["launchctl", "list"], { soft: true, timeoutMs: 30_000 }).catch(() => ({ rc: 1, out: "" })), before);
    if (up === undefined) {
      failed.push("os:services");
      flagged = true;
      bits.push("the services could not be read after the restart");
    } else {
      const missing = before.filter((n) => !up.includes(n));
      if (missing.length) {
        failed.push("os:services");
        flagged = true;
        bits.push(`services missing after the restart: ${missing.slice(0, 10).map((n) => shown(n, 60)).join(", ")}${missing.length > 10 ? ` and ${missing.length - 10} more` : ""}`);
      }
    }
  }
  await o.io.remove(mp);
  await o.io.remove(join(o.stateDir, RESULT_FILE));
  return out(bits.join(", "), { failed, flagged });
}

/**
 * One run of the step, after the run's summary and last-run.json are written. undefined: the step is off, nothing to say.
 * `localHost` is this machine's short name: only it is ever drained.
 */
export async function osUpdateStep(x: Exec, host: string, cfg: OsUpdateConfig, o: OsUpdateOpts): Promise<OsUpdateResult | undefined> {
  // A real run holds the host's OS-update lock from the marker read to the end: a scheduled run and a manual one never share a go-ahead. A dry run reads only.
  if (!cfg.enabled || o.platform !== "darwin" || o.dryRun || !o.stateDir) return osUpdateRun(x, host, cfg, o);
  const hold = (line: string): OsUpdateResult => ({ line: shown(line, LINE_MAX), log: [], failed: [], flagged: true });
  if (!o.lock) return hold("no lock to hold: the OS-update step does nothing without one");
  const path = join(o.stateDir, LOCK_FILE);
  let taken = false;
  try {
    taken = await o.lock.take(path);
  } catch (e) {
    return hold(`the OS-update lock could not be taken (${shown(e instanceof Error ? e.message : String(e), 80)}); nothing drained`);
  }
  if (!taken) return hold("another OS-update run holds the lock; nothing drained");
  // Kept to the end of the process (the kernel drops it) when the restart was issued, so no run reads the host as not restarted while it is about to go down,
  // and when a stop is under way, so none drains while this run's stop-time undrain is still in flight.
  const keep = { restart: false };
  try {
    return await osUpdateRun(x, host, cfg, o, keep);
  } finally {
    if (!keep.restart && !isStopping()) await o.lock.release(path).catch(() => undefined);
  }
}

async function osUpdateRun(x: Exec, host: string, cfg: OsUpdateConfig, o: OsUpdateOpts, keep: { restart: boolean } = { restart: false }): Promise<OsUpdateResult | undefined> {
  if (!cfg.enabled || o.platform !== "darwin") return undefined;
  const log: string[] = [];
  const note = (t: string) => void log.push(`  ${shown(t, LINE_MAX - 2)}`);
  const done = (line: string, extra: Partial<OsUpdateResult> = {}): OsUpdateResult => ({ line: shown(line, LINE_MAX), log, failed: [], flagged: false, ...extra });
  if (!HOST_NAME.test(host) || host.toLowerCase() !== o.localHost.toLowerCase()) return done(`host mismatch: ${shown(host, 40)} is not this host (${shown(o.localHost, 40)}); nothing done`, { flagged: true });
  const now = o.now ?? (() => new Date());
  const io = o.io;
  const stateDir = o.stateDir;
  // What an earlier run left: read first, said whatever else this run finds.
  let prior: Awaited<ReturnType<typeof afterRestart>>;
  if (io && stateDir && !o.dryRun) {
    prior = await afterRestart(x, host, cfg, { io, stateDir, now: now() });
    if (prior) for (const l of prior.log) log.push(l);
    if (prior) note(`os update: ${EARLIER_RESULT}${prior.line}`);
  }
  // An install that may still be running as root: this run drains, installs, overwrites and undrains nothing.
  if (prior?.busy) return done(prior.line, { flagged: true });
  const finish = (r: OsUpdateResult): OsUpdateResult => {
    if (!prior) return r;
    const failed = [...prior.failed, ...r.failed];
    const line = r.line === "none pending" ? prior.line : r.line;
    return { ...r, line: shown(line, LINE_MAX), failed, flagged: r.flagged || prior.flagged };
  };
  const listed = await x(["/usr/sbin/softwareupdate", "-l"], { soft: true, timeoutMs: 120_000 });
  if (listed.rc !== 0) {
    note(`os update: softwareupdate -l exited ${listed.rc}`);
    return finish(done(`could not list updates (rc ${listed.rc})`, { failed: ["os:list"] }));
  }
  const pending = parsePendingOs(listed.out).filter((p) => p.restart && (!cfg.allowLabels.length || cfg.allowLabels.includes(p.label)));
  if (!pending.length) return finish(done("none pending"));
  // The first update that passes the major-version rule; when none does, the first one's refusal is the report.
  let pick: PendingOs | undefined;
  let refusal: string | undefined;
  let running = "";
  if (cfg.maxMinorOnly) {
    const ver = await x(["/usr/bin/sw_vers", "-productVersion"], { soft: true, timeoutMs: 20_000 });
    const cur = major(ver.out.trim());
    if (ver.rc !== 0 || !cur) return finish(done(`${shown(pending[0]!.label)} not installed: the running version could not be read`, { flagged: true }));
    running = ver.out.trim();
    for (const p of pending) {
      const lm = labelMajor(p.label);
      const why = !major(p.version)
        ? "its version could not be read"
        : lm !== undefined && lm !== major(p.version)
          ? `its label (${lm}) and its version (${p.version}) disagree`
          : major(p.version) !== cur
            ? `${p.version} is a new major version (osUpdate.maxMinorOnly)`
            : undefined;
      if (!why) {
        pick = p;
        break;
      }
      refusal ??= `${shown(p.label)} not installed: ${why}`;
    }
    if (!pick) return finish(done(refusal!, { flagged: true }));
  } else pick = pending[0]!;
  const label = shown(pick.label);
  if (!cfg.authrestartUser) return finish(done(`${label} pending, no authrestart user configured (osUpdate.authrestartUser)`, { flagged: true }));
  if (!cfg.drainCommand.length) return finish(done(`${label} pending, no drain command configured (osUpdate.drainCommand)`, { flagged: true }));
  if (!cfg.passwordCommand.length) return finish(done(`${label} pending, no way to authenticate the install (osUpdate.passwordCommand): the install runs as the volume owner`, { flagged: true }));
  // The go-ahead: the only thing that lets this step act on a host. None: the update is named and nothing is drained.
  const gate = goAheadFor(cfg, host, pick.label, localDay(now()));
  if (!gate.go) return finish(done(`${label} pending, ${gate.why}; nothing drained`));
  const go = gate.go;
  const usedPath = stateDir ? join(stateDir, USED_FILE) : undefined;
  // Only a missing record (the read says undefined) is empty: one that cannot be read or is not a list of {label, ref} is never taken for empty or overwritten.
  const readUsed = async (): Promise<{ label: string; ref: string }[] | undefined> => {
    try {
      const t = await io!.read(usedPath!);
      if (t === undefined) return [];
      const v = JSON.parse(t) as unknown;
      if (!Array.isArray(v) || !v.every((e) => e && typeof e === "object" && typeof (e as { label?: unknown }).label === "string" && typeof (e as { ref?: unknown }).ref === "string")) return undefined;
      return v as { label: string; ref: string }[];
    } catch {
      return undefined;
    }
  };
  if (!io || !stateDir) return finish(done(`${label} pending, no state directory to record the go-ahead in; nothing drained`, { flagged: true }));
  const usedNow = await readUsed();
  if (!usedNow) return finish(done(`${label} pending, the record of used go-aheads is unreadable (${USED_FILE}); nothing drained until it is read or removed`, { flagged: true }));
  if (usedNow.some((u) => u.label === pick!.label && u.ref === go.ref)) {
    return finish(done(`${label} pending, its go-ahead (${shown(go.ref, 40)}) was already used for it: a new go-ahead is needed to try again; nothing drained`, { flagged: true }));
  }
  if (o.dryRun) return finish(done(`would install ${label} after draining ${host}${cfg.drainVia === "hub" ? " through the hub" : ""} (go-ahead ${shown(go.ref, 40)})`));
  // Read-only checks before the drain: a failed one stops here with the host untouched.
  const refuse = (why: string) => finish(done(`${label} pending, ${why}; nothing drained`, { flagged: true }));
  const cmd = cfg.drainCommand;
  if (!o.reload) return refuse("there is no way to read the config again after the drain, so the go-ahead could not be rechecked");
  const fv = await x(["fdesetup", "status"], { soft: true, timeoutMs: 20_000 });
  if (fv.rc !== 0 || !/FileVault is On/i.test(fv.out)) return refuse("FileVault is not on (an authenticated restart needs FileVault)");
  const sup = await x(["fdesetup", "supportsauthrestart"], { soft: true, timeoutMs: 20_000 });
  if (sup.rc !== 0 || sup.out.trim() !== "true") return refuse("this host does not support an authenticated restart");
  if ((await x(["test", "-x", OS_HELPER], { soft: true, timeoutMs: 20_000 })).rc !== 0) return refuse(`the privileged helper is not installed at ${OS_HELPER} (oupdate os-update-grant)`);
  if ((await x(["test", "-f", OS_OWNER], { soft: true, timeoutMs: 20_000 })).rc !== 0) return refuse(`the volume owner file ${OS_OWNER} is missing or not a regular file (oupdate os-update-grant)`);
  // The helper is world-readable: an old one does not arm the authenticated restart through a plist (-inputplist; the one before it already took --stdinpass but installed with no restart) and is refused before any password is released. Whether the installed copy is the pinned one is checked by the grant's own hash, which needs root.
  if ((await x(["grep", "-qF", "--", "-inputplist", OS_HELPER], { soft: true, timeoutMs: 20_000 })).rc !== 0) return refuse(`the privileged helper at ${OS_HELPER} is an old one (it does not arm the authenticated restart before the install): install the grant again (oupdate os-update-grant)`);
  if ((await x(["test", "-x", cmd[0]!], { soft: true, timeoutMs: 20_000 })).rc !== 0) return refuse("the drain command is not installed");
  if ((await x(["test", "-x", cfg.passwordCommand[0]!], { soft: true, timeoutMs: 20_000 })).rc !== 0) return refuse("the password command is not installed");
  if ((await x(["sudo", "-n", "-l", OS_HELPER, "install", pick.label], { soft: true, timeoutMs: 20_000 })).rc !== 0) return refuse("sudo does not allow the helper's install row for this label without a password");
  const verNow = await x(["/usr/bin/sw_vers", "-productVersion"], { soft: true, timeoutMs: 20_000 });
  const bldNow = await x(["/usr/bin/sw_vers", "-buildVersion"], { soft: true, timeoutMs: 20_000 });
  const bootNow = await x(["sysctl", "-n", "kern.boottime"], { soft: true, timeoutMs: 20_000 });
  if (verNow.rc !== 0 || !verNow.out.trim()) return refuse("the running version could not be read");
  // The services expected running, before the drain: the list the next run compares against.
  let servicesBefore: string[] = [];
  if (cfg.services.length) {
    const up = runningServices(await x(["launchctl", "list"], { soft: true, timeoutMs: 30_000 }), cfg.services);
    if (up === undefined) return refuse("the services could not be read (launchctl list)");
    servicesBefore = up;
    note(`os update: ${up.length} of ${cfg.services.length} expected services running before the restart`);
  } else note("os update: no services configured (osUpdate.services): no service check after the restart");
  void running;
  // The mark is released once and forced (oupdate refuses every unforced command while it stops). On a stop, killLive SIGTERMs, waits, then SIGKILLs every
  // live command, and only then runs the stop tasks: an undrain started inside that window is killed with the rest. So a stopping run starts none from the
  // finally and leaves it to the stop task, which also redoes one that a kill took (rc 137 / 143). After the restart is issued nothing is released here:
  // the reboot makes the mark read as not draining, and the next run's undrain is the safety.
  let released: Promise<number> | undefined;
  const release = () => (released ??= x(drainArgv(cfg, host), { soft: true, force: true, timeoutMs: undrainMs(cfg) }).then((r) => (undrainedOk(cfg, r.rc, r.out) ? 0 : r.rc || 1), () => 1));
  const killed = (rc: number) => rc === 137 || rc === 143;
  let restartIssued = false;
  // Set from just before the install call (the password is released and the helper may arm, install and restart the host as root): a stop then leaves the host drained and the marker in place.
  let installInFlight = false;
  const offStop = onStop(async (lg) => {
    if (restartIssued || installInFlight) return;
    let rc = await release();
    if (killed(rc)) {
      released = undefined;
      rc = await release();
    }
    if (rc !== 0) lg(`  ${shown(`os update: WARNING ${shown(cmd.join(" "), 200)} undrain ${host} failed on stop (rc ${rc}); the mark stays until it is undrained or the host restarts`, LINE_MAX - 2)}`);
  });
  const markerPath = join(stateDir, PENDING_FILE);
  const marker: Marker = { label: pick.label, version: pick.version, versionBefore: verNow.out.trim(), buildBefore: bldNow.rc === 0 ? bldNow.out.trim() : "", bootBefore: bootNow.rc === 0 ? bootNow.out.trim() : "", servicesBefore, ref: go.ref, started: now().toISOString(), installed: false, restartIssued: false };
  let res: OsUpdateResult | undefined;
  let notStarted: string | undefined;
  try {
    const d = await x(drainArgv(cfg, host, cfg.drainTimeoutS), { soft: true, timeoutMs: (cfg.drainTimeoutS + (cfg.drainVia === "hub" ? 180 : 0) + 60) * 1000 });
    if (d.rc === 0 && drainedWord(cfg, host, d.out)) {
      note(`os update: ${host} drained for ${label}`);
      // The go-ahead is checked again: one that ran out while the host drained is not acted on.
      // It is read from the config on disk again: the copy loaded at the start of the run cannot see a go-ahead revoked or edited meanwhile.
      let fresh: OsUpdateConfig | undefined;
      try {
        fresh = o.reload ? await o.reload() : undefined;
      } catch {
        fresh = undefined;
      }
      const again = fresh ? goAheadFor(fresh, host, pick.label, localDay(now())) : { why: "the config could not be read again" };
      const same = (a: GoAhead, b: GoAhead) => a.ref === b.ref && a.by === b.by && a.date === b.date && a.expires === b.expires && JSON.stringify(a.labels) === JSON.stringify(b.labels);
      const usedAgain = again.go && fresh?.enabled ? await readUsed() : undefined;
      const SETTINGS = ["allowLabels", "drainCommand", "drainVia", "passwordCommand", "authrestartUser", "maxMinorOnly", "services", "drainTimeoutS"] as const;
      const edited = fresh ? SETTINGS.filter((k) => JSON.stringify(fresh![k]) !== JSON.stringify(cfg[k])) : [];
      if (edited.length && again.go && fresh?.enabled) res = done(`${label} pending, ${host} drained, then ${edited.join(", ")} changed in the config; not installed`, { flagged: true });
      else if (!fresh?.enabled && fresh) res = done(`${label} pending, ${host} drained, then the OS-update step was switched off in the config; not installed`, { flagged: true });
      else if (!again.go || !same(again.go, go)) res = done(`${label} pending, ${host} drained, then ${again.why ?? "its go-ahead changed and is not acted on"}; not installed`, { flagged: true });
      else if (!usedAgain || usedAgain.some((u) => u.label === pick!.label && u.ref === go.ref)) res = done(`${label} pending, ${host} drained, then the record of used go-aheads was unreadable or names it; not installed`, { flagged: true });
      else {
        // The owner's password, asked for now (the card waits for a person for minutes): after the drain and the recheck, before anything is recorded. A card that is
        // refused, timed out or expired leaves the go-ahead unused: nothing was installed, so the same go-ahead can try again.
        const asked = await x([...cfg.passwordCommand, "--why", `oUpdate installs ${label} on ${host}`], { soft: true, timeoutMs: PASSWORD_WAIT_MS, maxBytes: PASSWORD_MAX_OUT, fifo: true });
        const bad = asked.rc !== 0 || asked.timedOut || asked.truncated ? `the install password was not released (the password command ${asked.timedOut ? "timed out" : asked.truncated ? "printed too much" : asked.spawnFailed ? "did not start" : `exited ${asked.rc}`})` : passwordShape(asked.out);
        if (bad) {
          note(`os update: ${bad}`);
          res = done(`${label} pending, ${bad}; not installed, ${host} undrained, nothing restarted, the go-ahead not used`, { failed: ["os:auth"], flagged: true });
        } else {
          // Recorded before anything runs, so a run that dies in the install never repeats it under the same go-ahead.
          await io.write(usedPath!, JSON.stringify([...usedAgain, { label: pick.label, ref: go.ref }]));
          await io.write(markerPath, JSON.stringify(marker));
          const secret = asked.out;
          // The install arms the authenticated restart and then restarts the host through the update path (softwareupdate --restart): this process is cut by that restart,
          // so everything the next run reads is on disk before the call. A call that fails takes the install and restart marks back below.
          marker.installed = true;
          marker.restartIssued = true;
          await io.write(markerPath, JSON.stringify(marker));
          installInFlight = true;
          const inst = await x(["sudo", "-n", OS_HELPER, "install", pick.label], { soft: true, timeoutMs: 2 * 3600 * 1000, stdin: `${secret}\n` });
          installInFlight = false;
          // Whatever the helper printed is shown with the password blanked, whatever it was.
          // A password under 8 bytes, or one that occurs more than once in the text, would show itself by the marks: that text is withheld whole.
          const clean = (t: string) => {
            const n = t.split(secret).length - 1;
            if (n === 0) return t;
            return Buffer.byteLength(secret) < 8 || n > 1 ? "helper output withheld: it contains the password" : t.split(secret).join("***");
          };
          const result = { label: pick.label, install: { rc: inst.rc, tail: tailLines(clean(`${inst.out}\n${inst.err}`)) }, at: now().toISOString() };
        const instText = `${inst.out}\n${inst.err}`;
        // The helper's own status lines ("the authenticated restart is armed / could not be armed") are not softwareupdate's text: they are cut out wherever they sit in the line.
        const swText = instText.replace(/os-update: the authenticated restart[^\n]*/g, "");
        // softwareupdate ran only if the helper said the restart was armed: fdesetup's own errors (before that) are never read as the password being refused.
        const swRan = /os-update: the authenticated restart is armed/.test(instText);
        // The restart is part of this call now: an exit 0 is an install whose restart is under way whatever its text says (a text match is a note, never a failure).
        const authFailed = swRan && /authenticat/i.test(swText) && /failed|incorrect|invalid|not authorized/i.test(swText);
        // The call ended because the restart began (or the run is being stopped) after the arm: the update is under way, so the marker and the drain stay for the next run to read.
        // Safe side: after the arm, a stop, a kill or the 2 h timeout leaves the marker and the drain (root softwareupdate may still restart the host); a stop at any point of the call does too (the arm line may not have been read yet).
        // A stop that came before the call: the helper never started (nothing armed, nothing installed).
        const notStarted = inst.rc === 143 && inst.err === STOPPING_NOT_STARTED;
        const restartRace = !notStarted && inst.rc !== 0 && (isStopping() || (swRan && (killed(inst.rc) || inst.timedOut === true)));
        if (notStarted) {
          await io.remove(markerPath);
          await io.write(join(stateDir, RESULT_FILE), JSON.stringify(result));
          note(`os update: the install of ${label} was not started: oupdate was being stopped; nothing armed, nothing installed`);
          note("os update: the go-ahead is used: a new go-ahead is needed to try again");
          res = done(`${label} not installed (a stop came before the install call)`, { failed: ["os:install"], flagged: true });
        } else if (!swRan && inst.rc === 0) {
          // Exit 0 without the armed line is not this helper (an old one installs with no restart): nothing restarts, so the marker goes and the host is undrained.
          await io.remove(markerPath);
          await io.write(join(stateDir, RESULT_FILE), JSON.stringify(result));
          note(`os update: the install call of ${label} exited 0 but the helper did not say that the authenticated restart was armed: an old helper (install the grant again, oupdate os-update-grant); no restart was issued: ${result.install.tail}`);
          note("os update: the go-ahead is used: a new go-ahead is needed to try again");
          res = done(`${label} FAILED: the install call exited 0 with no armed restart; nothing restarted, ${host} undrained`, { failed: ["os:install"], flagged: true });
        } else if (restartRace) {
          // Marked before the result is written: a kill or a failed write between the two would otherwise release the lock and undrain a host that is rebooting.
          restartIssued = true;
          keep.restart = true;
          await io.write(join(stateDir, RESULT_FILE), JSON.stringify(result));
          note(`os update: the install call of ${label} ended with ${inst.rc}${inst.timedOut ? " (timed out)" : ""}${isStopping() ? " (a stop)" : ""}: softwareupdate may still be running or restarting the host as root; the marker and the drain stay, the next run reads the version after the boot check`);
          res = done(`${label} install running or restart owed, host left drained (the call ended with rc ${inst.rc}); the next run reports the result`, { flagged: true });
        } else if (inst.rc !== 0) {
          await io.remove(markerPath);
          await io.write(join(stateDir, RESULT_FILE), JSON.stringify(result));
          note(`os update: the install of ${label} exited ${inst.rc}: ${result.install.tail}`);
          if (swRan && /authenticat/i.test(swText)) note("os update: the install did not start: softwareupdate did not accept the password (the stored password is wrong or the account is not the volume owner); not tried again");
          // The arm comes first in the helper: its failure installs nothing; a later failure leaves the arm set, and fdesetup's -delayminutes -1 arm is used by the next restart of the host.
          if (/could not be armed/.test(instText)) note("os update: the authenticated restart was not armed and nothing was installed");
          else if (/the authenticated restart is armed/.test(instText)) note("os update: the authenticated restart stays armed: the next restart of the host, by anyone, is an unattended authenticated one (man fdesetup: -delayminutes -1)");
          else note("os update: the helper did not say that the authenticated restart was armed: it stopped before the arm (nothing installed) or the call did not answer; check the host for an armed restart before restarting it")
          note("os update: the go-ahead is used: a new go-ahead is needed to try again");
          res = done(`${label} FAILED to install (rc ${inst.rc}); ${host} undrained`, { failed: ["os:install"], flagged: true });
        } else {
          // Returned 0 with the host still up: the restart is the update path's and is under way.
          // Marked before the result is written: a kill or a failed write between the two would otherwise release the lock and undrain a host that is rebooting.
          restartIssued = true;
          keep.restart = true;
          await io.write(join(stateDir, RESULT_FILE), JSON.stringify(result));
          note(`os update: ${label} installed, the authenticated restart was issued by the update (the host is down about 20 to 40 minutes)`);
          if (authFailed) note("os update: softwareupdate's text mentions a failed authentication but it exited 0: the restart is under way, the next run checks the version");
          res = done(`${label} installed, restart issued on ${host}; the next run reports the result`);
        }
        }
      }
    } else if (d.rc === 1) {
      const jobs = runningJobs(d.out);
      if (cfg.drainVia !== "hub" || jobs.length) note(`os update: ${host} not drained in ${cfg.drainTimeoutS} s${jobs.length ? `: ${jobsText(jobs)}` : ""}`);
      // Through the hub, exit 1 with no job listed is a refusal, no daemon or no answer: said so, and a failure, not a busy host.
      if (cfg.drainVia === "hub" && !jobs.length) {
        note(`os update: ${shown(cmd.join(" "), 200)} drain exited 1 and listed no running job${hubWhy(cfg, d)}`);
        res = done(`${label} pending, the hub did not drain ${host} (rc 1${hubWhy(cfg, d) || ", refused or no answer"}): not installed`, { failed: ["os:drain"], flagged: true });
      } else res = done(`${label} pending, host busy${jobs.length ? ` (${jobsText(jobs)})` : ""}: not installed`, { flagged: true });
    } else {
      const why = startFailure(d);
      notStarted = why;
      // Exit 0 without the word is a drain command that does not follow the contract (README, osUpdate): said, not "failed (rc 0)".
      const noWord = d.rc === 0 && !why;
      const hubNote = why ? "" : hubWhy(cfg, d);
      const word = cfg.drainVia === "hub" ? "a DRAINED line" : `DRAINED ${host}`;
      note(`os update: ${shown(cmd.join(" "), 200)} drain ${why ? `did not start (${why})` : noWord ? `did not print ${word}` : `exited ${d.rc}`}${hubNote}`);
      res = done(`${label} pending, ${noWord ? `drain command did not print ${word}` : `drain ${why ? `did not start (${why})` : `failed (rc ${d.rc})`}${hubNote}`}`, { failed: ["os:drain"] });
    }
  } finally {
    if (!isStopping() && !restartIssued) {
      const rc = await release();
      if (!(killed(rc) && isStopping())) {
        offStop();
        if (rc !== 0) {
          note(`os update: WARNING ${shown(cmd.join(" "), 200)} undrain ${host} exited ${rc}${notStarted ? " (the drain did not start, so no mark was set by this run)" : `; the mark ${cfg.drainVia === "hub" ? "may stay" : "stays"} until it is undrained or the host restarts`}`);
          if (res) res.failed.push("os:undrain");
        }
      }
    }
  }
  return res ? finish(res) : res;
}
