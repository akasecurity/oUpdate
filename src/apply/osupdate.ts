// The OS-update step (OUP-523 part b): reads the pending macOS update, drains the host and stops before the install.
// The install itself goes through the privileged install helper's osupdate row (slots label, user, restart "none"; the authrestart row restarts) and is
// not built yet: the row is not live. Everything here is off by default (osUpdate.enabled=false) and a dry run only reads.

import type { Exec } from "./exec.ts";

export interface OsUpdateConfig {
  enabled: boolean;
  /** Seconds `drain-tool host drain` waits for the host's running jobs. */
  drainTimeoutS: number;
  /** True: only an update with the same major version as the running macOS is taken. */
  maxMinorOnly: boolean;
  /** Labels allowed; [] is any label that passes the other rules. */
  allowLabels: string[];
  /** The user the privileged install helper's osupdate row runs softwareupdate as (the authrestart user); "" raises nothing. */
  authrestartUser: string;
}

export const OS_UPDATE_DEFAULTS: OsUpdateConfig = { enabled: false, drainTimeoutS: 600, maxMinorOnly: true, allowLabels: [], authrestartUser: "" };

export interface PendingOs {
  label: string;
  version: string;
  /** The update says Action: restart. */
  restart: boolean;
}

/** The updates `softwareupdate -l` lists: a "* Label: <label>" line, then a line with Version and Action. */
export function parsePendingOs(text: string): PendingOs[] {
  const out: PendingOs[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const label = lines[i]!.match(/^\*\s*Label: (.+)$/)?.[1]?.trim();
    if (!label) continue;
    const detail = lines[i + 1] ?? "";
    out.push({ label, version: detail.match(/Version: ([^,\s]+)/)?.[1] ?? "", restart: /Action: restart/i.test(detail) });
  }
  return out;
}

const major = (v: string) => /^(\d+)/.exec(v)?.[1];

/** The `<rid> <label>` pairs `drain-tool host drain` prints under "still running on <host>: N". */
export function runningJobs(out: string): string[] {
  const i = out.indexOf("still running on");
  if (i < 0) return [];
  return out
    .slice(i)
    .split("\n")
    .slice(1)
    .map((l) => /^\s{2}(\S+)\s{2}(.+)$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => `${m[1]} ${m[2]!.trim()}`);
}

export interface OsUpdateResult {
  /** The report line, after "os: ". */
  line: string;
  log: string[];
  /** Tokens for the brew line's FAILED part. */
  failed: string[];
  /** A hold the operator should see (the brew line is flagged). */
  flagged: boolean;
}

/** One run of the step. undefined: the step is off, nothing to say. */
export async function osUpdateStep(x: Exec, host: string, cfg: OsUpdateConfig, o: { dryRun: boolean; platform: string }): Promise<OsUpdateResult | undefined> {
  if (!cfg.enabled || o.platform !== "darwin") return undefined;
  const log: string[] = [];
  const done = (line: string, extra: Partial<OsUpdateResult> = {}): OsUpdateResult => ({ line, log, failed: [], flagged: false, ...extra });
  const listed = await x(["softwareupdate", "-l"], { soft: true, timeoutMs: 120_000 });
  if (listed.rc !== 0) {
    log.push(`  os update: softwareupdate -l exited ${listed.rc}`);
    return done(`could not list updates (rc ${listed.rc})`, { failed: ["os:list"] });
  }
  const pending = parsePendingOs(listed.out).filter((p) => p.restart && (!cfg.allowLabels.length || cfg.allowLabels.includes(p.label)));
  const pick = pending[0];
  if (!pick) return done("none pending");
  if (cfg.maxMinorOnly) {
    const ver = await x(["sw_vers", "-productVersion"], { soft: true, timeoutMs: 20_000 });
    const cur = major(ver.out.trim());
    if (ver.rc !== 0 || !cur || !major(pick.version)) return done(`${pick.label} not installed: the running or the new version could not be read`, { flagged: true });
    if (major(pick.version) !== cur) return done(`${pick.label} not installed: ${pick.version} is a new major version (osUpdate.maxMinorOnly)`, { flagged: true });
  }
  if (o.dryRun) return done(`would install ${pick.label} after draining ${host}`);
  if (!cfg.authrestartUser) return done(`${pick.label} pending, no authrestart user configured (osUpdate.authrestartUser)`, { flagged: true });
  // The drain mark is released on every path: the install is not built, and a later one ends in a restart that clears the mark itself.
  let res: OsUpdateResult | undefined;
  try {
    const d = await x(["drain-tool", "host", "drain", host, "--timeout", String(cfg.drainTimeoutS)], { soft: true, timeoutMs: (cfg.drainTimeoutS + 60) * 1000 });
    if (d.rc === 0 && d.out.includes(`DRAINED ${host}`)) {
      log.push(`  os update: ${host} drained for ${pick.label}`);
      // The install call is not built: the osupdate row is not live.
      res = done(`${pick.label} pending, ${host} drained; the install is not available yet`);
    } else if (d.rc === 1) {
      const jobs = runningJobs(d.out);
      log.push(`  os update: ${host} not drained in ${cfg.drainTimeoutS} s${jobs.length ? `: ${jobs.join(", ")}` : ""}`);
      res = done(`${pick.label} pending, host busy${jobs.length ? ` (${jobs.join(", ")})` : ""}: not installed`, { flagged: true });
    } else {
      log.push(`  os update: drain-tool host drain exited ${d.rc}`);
      res = done(`${pick.label} pending, drain failed (rc ${d.rc})`, { failed: ["os:drain"] });
    }
  } finally {
    const u = await x(["drain-tool", "host", "undrain", host], { soft: true, timeoutMs: 60_000 }).catch(() => ({ rc: 1 }));
    if (u.rc !== 0) {
      log.push(`  os update: WARNING drain-tool host undrain ${host} exited ${u.rc}; the mark stays until it is undrained or the host restarts`);
      if (res) res.failed.push("os:undrain");
    }
  }
  return res;
}
