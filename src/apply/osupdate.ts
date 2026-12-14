// The OS-update step (OUP-523 part b): reads the pending macOS update, drains the host and stops before the install.
// The install itself goes through the privileged install helper's osupdate row (slots label, user, restart "none"; the authrestart row restarts) and is
// not built yet: the row is not live. Everything here is off by default (osUpdate.enabled=false) and a dry run only reads.

import { isStopping, onStop, type Exec } from "./exec.ts";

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
  /** The user the privileged install helper's osupdate row runs softwareupdate as (the authrestart user); "" raises nothing. */
  authrestartUser: string;
}

export const OS_UPDATE_DEFAULTS: OsUpdateConfig = { enabled: false, drainTimeoutS: 600, maxMinorOnly: true, allowLabels: [], authrestartUser: "", drainCommand: [] };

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
export const shown = (t: string, max = 80) => t.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, max);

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

const HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** The authrestart user: a lower-case macOS short name (letters, digits, _ and -, at most 32), never anything a shell or an argv option could read. */
export const USER_NAME = /^[a-z_][a-z0-9_-]{0,31}$/;

/**
 * One run of the step, after the run's summary and last-run.json are written. undefined: the step is off, nothing to say.
 * `localHost` is this machine's short name: only it is ever drained.
 */
export async function osUpdateStep(x: Exec, host: string, cfg: OsUpdateConfig, o: { dryRun: boolean; platform: string; localHost: string }): Promise<OsUpdateResult | undefined> {
  if (!cfg.enabled || o.platform !== "darwin") return undefined;
  const log: string[] = [];
  const note = (t: string) => void log.push(`  ${shown(t, LINE_MAX - 2)}`);
  const done = (line: string, extra: Partial<OsUpdateResult> = {}): OsUpdateResult => ({ line: shown(line, LINE_MAX), log, failed: [], flagged: false, ...extra });
  if (!HOST_NAME.test(host) || host.toLowerCase() !== o.localHost.toLowerCase()) return done(`host mismatch: ${shown(host, 40)} is not this host (${shown(o.localHost, 40)}); nothing done`, { flagged: true });
  const listed = await x(["softwareupdate", "-l"], { soft: true, timeoutMs: 120_000 });
  if (listed.rc !== 0) {
    note(`os update: softwareupdate -l exited ${listed.rc}`);
    return done(`could not list updates (rc ${listed.rc})`, { failed: ["os:list"] });
  }
  const pending = parsePendingOs(listed.out).filter((p) => p.restart && (!cfg.allowLabels.length || cfg.allowLabels.includes(p.label)));
  if (!pending.length) return done("none pending");
  // The first update that passes the major-version rule; when none does, the first one's refusal is the report.
  let pick: PendingOs | undefined;
  let refusal: string | undefined;
  if (cfg.maxMinorOnly) {
    const ver = await x(["sw_vers", "-productVersion"], { soft: true, timeoutMs: 20_000 });
    const cur = major(ver.out.trim());
    if (ver.rc !== 0 || !cur) return done(`${shown(pending[0]!.label)} not installed: the running version could not be read`, { flagged: true });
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
    if (!pick) return done(refusal!, { flagged: true });
  } else pick = pending[0]!;
  const label = shown(pick.label);
  if (!cfg.authrestartUser) return done(`${label} pending, no authrestart user configured (osUpdate.authrestartUser)`, { flagged: true });
  if (!cfg.drainCommand.length) return done(`${label} pending, no drain command configured (osUpdate.drainCommand)`, { flagged: true });
  if (o.dryRun) return done(`would install ${label} after draining ${host}`);
  const cmd = cfg.drainCommand;
  // The mark is released once and forced (oupdate refuses every unforced command while it stops). On a stop, killLive SIGTERMs, waits, then SIGKILLs every
  // live command, and only then runs the stop tasks: an undrain started inside that window is killed with the rest. So a stopping run starts none from the
  // finally and leaves it to the stop task, which also redoes one that a kill took (rc 137 / 143). The install is not built: a later one ends in a
  // restart that clears the mark itself.
  let released: Promise<number> | undefined;
  const release = () => (released ??= x([...cmd, "undrain", host], { soft: true, force: true, timeoutMs: 60_000 }).then((r) => r.rc, () => 1));
  const killed = (rc: number) => rc === 137 || rc === 143;
  const offStop = onStop(async (lg) => {
    let rc = await release();
    if (killed(rc)) {
      released = undefined;
      rc = await release();
    }
    if (rc !== 0) lg(`  ${shown(`os update: WARNING ${shown(cmd.join(" "), 200)} undrain ${host} failed on stop (rc ${rc}); the mark stays until it is undrained or the host restarts`, LINE_MAX - 2)}`);
  });
  let res: OsUpdateResult | undefined;
  let notStarted: string | undefined;
  try {
    const d = await x([...cmd, "drain", host, "--timeout", String(cfg.drainTimeoutS)], { soft: true, timeoutMs: (cfg.drainTimeoutS + 60) * 1000 });
    if (d.rc === 0 && d.out.includes(`DRAINED ${host}`)) {
      note(`os update: ${host} drained for ${label}`);
      // The install call is not built: the osupdate row is not live.
      res = done(`${label} pending, ${host} drained; the install is not available yet`);
    } else if (d.rc === 1) {
      const jobs = runningJobs(d.out);
      note(`os update: ${host} not drained in ${cfg.drainTimeoutS} s${jobs.length ? `: ${jobsText(jobs)}` : ""}`);
      res = done(`${label} pending, host busy${jobs.length ? ` (${jobsText(jobs)})` : ""}: not installed`, { flagged: true });
    } else {
      const why = startFailure(d);
      notStarted = why;
      note(`os update: ${shown(cmd.join(" "), 200)} drain ${why ? `did not start (${why})` : `exited ${d.rc}`}`);
      res = done(`${label} pending, drain ${why ? `did not start (${why})` : `failed (rc ${d.rc})`}`, { failed: ["os:drain"] });
    }
  } finally {
    if (!isStopping()) {
      const rc = await release();
      if (!(killed(rc) && isStopping())) {
        offStop();
        if (rc !== 0) {
          note(`os update: WARNING ${shown(cmd.join(" "), 200)} undrain ${host} exited ${rc}${notStarted ? " (the drain did not start, so no mark was set by this run)" : "; the mark stays until it is undrained or the host restarts"}`);
          if (res) res.failed.push("os:undrain");
        }
      }
    }
  }
  return res;
}
