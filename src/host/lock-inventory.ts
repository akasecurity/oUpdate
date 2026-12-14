// The repo lockfile leg of the host sweep: each named repo's bun.lock gives the registry packages the
// advisory feed is asked about. Repos come from the command line only; nothing is discovered or read from host config.

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { basename, resolve } from "node:path";
import { parseBunLock } from "../lockfile/bunlock.ts";

export interface LockRepo {
  /** The repo folder's name, never its path. */
  repo: string;
  packages: { name: string; version: string }[];
}

/** The largest bun.lock read: 5 MB is far above a real one. */
export const MAX_LOCK_BYTES = 5 * 1024 * 1024;

const fail = (code: string): never => { throw Object.assign(new Error(code), { code }); };

/**
 * A regular file within the cap only. One open file is checked and read, so a swap between a check and the read changes nothing: O_NOFOLLOW refuses a symlink
 * (it can point outside the folder), O_NONBLOCK keeps a FIFO from hanging the open, a non-regular file is refused, and at most the cap is read.
 */
export function readRegularFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) fail("NOT_REGULAR");
    if (st.size > MAX_LOCK_BYTES) fail("TOO_LARGE");
    const buf = Buffer.alloc(MAX_LOCK_BYTES); // a file that grows after the size check is cut at the cap
    let n = 0;
    for (let r = readSync(fd, buf, 0, buf.length, null); r > 0 && n < buf.length; r = readSync(fd, buf, n, buf.length - n, null)) n += r;
    return buf.toString("utf8", 0, n);
  } finally {
    closeSync(fd);
  }
}

// A path or URL spec that ends in @<semver> is split by the parser at its last "@", so its name holds the path or URL: only a real npm name and a whole semver version go to OSV.
const NPM_NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i; // older packages have uppercase names
const MAX_NAME = 214; // npm's own limit
const MAX_VERSION = 256;
// npm's semver: no leading zeros in the numbers or the numeric prerelease ids, no empty identifier, numbers within 15 digits (a safe integer).
const NUM = "(?:0|[1-9]\\d{0,14})";
const PRE_ID = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
const SEMVER = new RegExp(`^${NUM}\\.${NUM}\\.${NUM}(?:-${PRE_ID}(?:\\.${PRE_ID})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`);
// OSV matches on the version without its build metadata.
const release = (v: string) => v.split("+")[0]!;

export function readLockInventory(repos: string[], read: (path: string) => string): { locks: LockRepo[]; notes: string[] } {
  const locks: LockRepo[] = [];
  const notes: string[] = [];
  const used = new Map<string, number>();
  const taken = new Set<string>();
  for (const dir of repos) {
    // The folder name only (a "." or a trailing "/." is resolved first); a second repo with the same name gets #2, so notes tell them apart.
    const folder = basename(resolve(dir)) || "(root)";
    let nth = used.get(folder) ?? 0;
    let name: string;
    do name = ++nth > 1 ? `${folder}#${nth}` : folder; while (taken.has(name));
    used.set(folder, nth);
    taken.add(name);
    try {
      // Only name and version are used, so the dependency ranges are not resolved (that cost grows with the square of a key's depth).
      const unread = { n: 0 };
      const pkgs = parseBunLock(read(`${dir.replace(/\/+$/, "")}/bun.lock`), { descriptors: false, unread });
      if (unread.n) notes.push(`${name}: ${unread.n} entries not recognized as name@version, not asked of OSV`);
      // A git, URL or file dependency has no registry version for the feed to match, and a private registry's package is not the public one OSV knows by that name.
      const reg = pkgs.filter((p) => !p.direct);
      if (reg.length < pkgs.length) notes.push(`${name}: ${pkgs.length - reg.length} git, URL, file or non-semver entries not asked of OSV`);
      const priv = reg.filter((p) => p.registry).length;
      if (priv) notes.push(`${name}: ${priv} private-registry package(s) not asked of OSV`);
      const plain = reg.filter((p) => !p.registry);
      const ok = plain.filter((p) => p.name.length <= MAX_NAME && p.version.length <= MAX_VERSION && NPM_NAME.test(p.name) && SEMVER.test(p.version));
      if (ok.length < plain.length) notes.push(`${name}: ${plain.length - ok.length} entries whose name or version is not a plain npm name and semver, not asked of OSV`);
      const seen = new Set<string>();
      const packages = ok.filter((p) => !seen.has(`${p.name}@${release(p.version)}`) && seen.add(`${p.name}@${release(p.version)}`)).map((p) => ({ name: p.name, version: release(p.version) }));
      locks.push({ repo: name, packages });
    } catch (e) {
      // The error code or class only: a file error's text names the absolute path, a parse error's text can hold the file's contents.
      notes.push(`${name}: bun.lock not read (${(e as { code?: string }).code ?? (e instanceof Error ? e.name : "error")})`);
    }
  }
  return { locks, notes };
}
