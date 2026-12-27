// The Tailscale sweep's reader (tailscaleSweepRead): prints one line per earlier host whose record for a version it can read, `<host> <version>` for a verified host and
// `<host> <version> failed` for a failed one, which is what readSweep (tailscale-sweep.ts) parses. Each host writes its own record (<state>/tailscale-sweep/<version>.json);
// this reads the others' over ssh, one `cat` of that one file each. Read-only: it writes nothing, and runs nothing on a host but that `cat`. A host it cannot read (no
// record, a bad one, a record of another host or another version) gets no line, so the turn check says "waiting for <host>", never "verified". A host the reader could not read over ssh (ssh
// fails with its own status 255, which is also a refused login or a host key that is unknown or changed, times out, or could not be started: realExec answers rc 127 with spawnFailed and does not throw) gets `<host> <version> unanswered`, with `:<why>` when ssh itself ran (login-failed, host-key, unreachable or timeout), so the run result names it: "cannot read <host> (<why>)".
//
// The ssh keeps its defaults for the host key (an unknown host key is not accepted on its own; the host must already be known) and never asks for a password (BatchMode).
// Every piece of the argv is checked first: a host name is a plain DNS name, the state folder an absolute path of plain characters, the version plain characters.

import type { Exec } from "./exec.ts";
import { recordName, sameVersion, type SweepStatus } from "./tailscale-sweep.ts";

/** Per host: how long the ssh may run (the connect alone is cut at CONNECT_SECONDS) and how much of the record is read. */
export const SSH_TIMEOUT_MS = 20_000;
const CONNECT_SECONDS = 10;
const RECORD_MAX_BYTES = 4096;
/** The exit status of ssh itself when it could not connect or log in (the `cat` of a missing record exits 1 and is an answer). */
const SSH_FAILED = 255;
export const MAX_HOSTS = 64;
/** Why ssh itself could not read a host, as one word: its own text stays out of the line. */
const sshFailure = (err: string): string => (/permission denied|authentication fail|additional check/i.test(err) ? "login-failed" : /host key/i.test(err) ? "host-key" : "unreachable");
/** A value shown in a message: JSON-quoted, cut at 64 characters, with DEL, the C1 controls and the line separators U+2028/U+2029 written out (JSON.stringify leaves them raw). */
export const shown = (s: string): string => JSON.stringify(s.slice(0, 64)).replace(/[\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** A DNS host name: labels of letters, digits and inner hyphens, up to 63 characters each, 253 in all; no leading dash, no space, nothing a shell or ssh would read. */
const LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
const HOSTNAME = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`);
/**
 * The last label must not be an address form: inet_aton reads `0x7f000001`, `0x7f.1`, `127.1` and `2130706433` as addresses (loopback and the like), so a name whose last
 * label is all digits or 0x-hex is refused. A host is never named by address here (`0` is this machine to ssh).
 */
export const validHostName = (h: string): boolean => h.length <= 253 && HOSTNAME.test(h) && /[A-Za-z]/.test(h) && !/^(?:0x[0-9a-f]*|[0-9]+)$/i.test(h.slice(h.lastIndexOf(".") + 1));

/** What the refusal says, so a host the config names with a rule the reader does not take (underscore, digits only) is explained and not just left waiting. */
export const HOST_RULE = "letters, digits, '.' and '-' only, no underscore, not numeric or an address, 253 characters at most";

/** An absolute folder of plain characters, no `..` and no empty or `.` step. */
export const validStateDir = (d: string): boolean => /^\/[A-Za-z0-9._+\/-]*$/.test(d) && !d.split("/").slice(1).some((s) => s === ".." || s === "." ) && !d.includes("//") && d.length <= 1024;

/** A version as one word of plain characters: it is printed back on a line the sweep splits on spaces. */
export const validVersion = (v: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(v);

/** The ssh argv for one host's record: `--` ends ssh's options before the host, so no host name is read as an option. */
export function sshArgv(host: string, stateDir: string, version: string): string[] {
  const path = `${stateDir.replace(/\/+$/, "")}/tailscale-sweep/${recordName(version)}`;
  return ["ssh", "-o", "BatchMode=yes", "-o", `ConnectTimeout=${CONNECT_SECONDS}`, "--", host, "cat", path];
}

/**
 * The status in a record text for `host` and `version`, or undefined: not JSON, not an object, a host field that is not the host asked (a copied or stale file must
 * not count as another host's verification), another release, or a status that is neither verified nor failed.
 */
export function recordStatus(text: string, host: string, version: string): SweepStatus | undefined {
  let r: unknown;
  try {
    r = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!r || typeof r !== "object" || Array.isArray(r)) return undefined;
  const o = r as Record<string, unknown>;
  if (o.host !== host || typeof o.version !== "string" || !sameVersion(o.version, version)) return undefined;
  return o.status === "verified" || o.status === "failed" ? o.status : undefined;
}

/** A `--hosts` entry: `host`, read at the --state folder, or `host=DIR`, read at its own folder (hosts run by different users keep their state in different homes). */
export const splitHostEntry = (e: string): { host: string; dir?: string } => {
  const i = e.indexOf("=");
  return i < 0 ? { host: e } : { host: e.slice(0, i), dir: e.slice(i + 1) };
};

/**
 * The reader's lines for the hosts, in the order given, a host named twice read once (at its first place). Each entry is `host` (read at `stateDir`) or `host=DIR`.
 * Throws on a host name, folder or version that is not plain, a bare host with no `stateDir`, or a host given two folders (nothing is run then).
 */
export async function sweepReadLines(exec: Exec, hosts: readonly string[], stateDir: string | undefined, version: string): Promise<string[]> {
  const entries = hosts.map(splitHostEntry);
  // A host named twice, in any letter case, is read once at its first spelling.
  const seen = new Map<string, string | undefined>();
  const distinct = entries.filter((e) => !seen.has(e.host.toLowerCase()) && seen.set(e.host.toLowerCase(), e.dir ?? stateDir));
  if (distinct.length > MAX_HOSTS) throw new Error(`at most ${MAX_HOSTS} hosts are read (got ${distinct.length})`);
  for (const e of entries) if (!validHostName(e.host)) throw new Error(`not a host name: ${shown(e.host)} (${HOST_RULE})`);
  if (stateDir !== undefined && !validStateDir(stateDir)) throw new Error(`--state must be an absolute folder of letters, digits and . _ + - / (got ${shown(stateDir)})`);
  for (const e of entries) {
    if (e.dir === undefined && stateDir === undefined) throw new Error(`no state folder for ${shown(e.host)}: give ${e.host}=DIR in --hosts, or --state DIR`);
    if (e.dir !== undefined && !validStateDir(e.dir)) throw new Error(`the state folder of ${shown(e.host)} must be an absolute folder of letters, digits and . _ + - / (got ${shown(e.dir)})`);
    if (seen.get(e.host.toLowerCase()) !== (e.dir ?? stateDir)) throw new Error(`${shown(e.host)} is given two state folders`);
  }
  if (!validVersion(version)) throw new Error(`not a version: ${shown(version)}`);
  // All hosts at once: each may take its full limit, and the sum of them one after another could pass the sweep's own limit on the reader and lose the lines already read.
  const lines = await Promise.all(
    distinct.map(async ({ host, dir }): Promise<string | undefined> => {
      let r;
      try {
        r = await exec(sshArgv(host, (dir ?? stateDir)!, version), { timeoutMs: SSH_TIMEOUT_MS, maxBytes: RECORD_MAX_BYTES, soft: true });
      } catch {
        return `${host} ${version} unanswered`;
      }
      if (r.spawnFailed) return `${host} ${version} unanswered`;
      // A login that waits for an additional check hangs until the limit: it is a failed login, not a slow host.
      if (r.timedOut) return `${host} ${version} unanswered:${sshFailure(r.err) === "login-failed" ? "login-failed" : "timeout"}`;
      if (r.rc === SSH_FAILED) return `${host} ${version} unanswered:${sshFailure(r.err)}`;
      if (r.rc !== 0 || r.truncated) return undefined;
      const status = recordStatus(r.out, host, version);
      return status ? (status === "failed" ? `${host} ${version} failed` : `${host} ${version}`) : undefined;
    }),
  );
  return lines.filter((l): l is string => l !== undefined);
}
