// Release-binary lane (apply.releaseBinaries): a standalone vendor binary installed outside brew, published on the
// project's GitHub release with a sha256 digest. Dry-run by default like everything else.
//
// A release is installed only when every gate passes, in this order (any "no" is a hold: a flag, nothing written):
//   1. a stable release (not a draft or prerelease, tag vX.Y.Z) newer than the highest installed version directory;
//   2. it is past its cooldown (src/cooldown.ts: an unknown or future publish time is held);
//   3. exactly one asset matches the pattern, it has a published sha256 digest and a download url on the project's
//      own release path;
//   4. no version directory of that version exists yet (never overwritten; it is made by an atomic mkdir just before the rename);
//   5. the downloaded file is within the byte cap, has the size the release lists (when it lists one) and the published sha256.
// Then the file is staged beside the old versions (<dir>/.oupdate-<version>.<run id>.tmp, same filesystem) with its marker and
// the stage is renamed to <dir>/<version> in one step. The old version directories are never touched.

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cooldownVerdict } from "../cooldown.ts";
import { latestStable, newer, onReleasePath, realAppNet, TooBigError, type GhRelease } from "./appbundle.ts";

/** The vendor's release: a GitHub repository's stable releases, one asset matched by a regular expression. */
export interface ReleaseSource {
  kind: "github";
  /** "owner/name". */
  repo: string;
  /** A regular expression matched against release asset names; exactly one asset must match. */
  asset: string;
}

/** Versions side by side: <dir>/<version>/<binary>; the old version directory is never touched. */
export interface VersionedDirInstall {
  shape: "versioned-dir";
  dir: string;
  /** The executable's file name inside each version directory. */
  binary: string;
  /** "verified": also write `<binary>.verified` = "<sha256> <size>\n" after the binary, the marker a launcher may need before it runs a version. */
  marker?: "verified";
}

export interface ReleaseBinary {
  name: string;
  source: ReleaseSource;
  install: VersionedDirInstall;
  /** Where the vendor's sha256 comes from: the release asset's own digest field. */
  sha256: { source: "asset-digest" };
  /** A release younger than this many days is held (src/cooldown.ts); default 2, 0 turns the wait off. */
  cooldownDays: number;
  /** The most bytes a download may be: larger is held. Default 512 MiB. */
  maxBytes: number;
}

export const DEFAULT_COOLDOWN_DAYS = 2;
export const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;

/** What the lane needs from the world: the vendor's release list, the file system and the hash. Tests pass an in-memory one. */
export interface BinEnv {
  /** The repository's releases, newest first. */
  releases(repo: string): Promise<GhRelease[]>;
  download(url: string, dest: string, maxBytes?: number): Promise<void>;
  sha256(file: string): Promise<string>;
  size(file: string): Promise<number>;
  exists(path: string): Promise<boolean>;
  listDir(dir: string): Promise<string[]>;
  mkdir(path: string): Promise<void>;
  /** Makes one directory that must not exist yet (not recursive): true when this call made it, false when it was already there. */
  claim(path: string): Promise<boolean>;
  /** Moves a path; onto an existing empty directory (the one this run claimed) it replaces that directory. */
  rename(from: string, to: string): Promise<void>;
  /** The modification time of a path in ms since the epoch. */
  mtimeMs(path: string): Promise<number>;
  /** True for a real directory: false for a symlink (even to a directory), a file or a missing path (lstat, never follows). */
  isRealDir(path: string): Promise<boolean>;
  /** Removes one file (or a symlink itself), never a directory. */
  unlink(path: string): Promise<void>;
  /** Removes an empty directory; fails when it holds anything (never recursive). */
  rmdir(path: string): Promise<void>;
  /** Removes a path this run created (a file or a directory tree); a missing path is fine. */
  remove(path: string): Promise<void>;
  writeText(path: string, text: string): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
}

export interface ReleaseResult {
  /** current: nothing newer (or nothing installed); dry-run: would install; upgraded; held: a gate said no (FLAG); failed: it broke. */
  status: "current" | "dry-run" | "upgraded" | "held" | "failed";
  note: string;
  log: string[];
}

const VERSION_DIR = /^\d+\.\d+\.\d+$/;
/** The stage directories this lane makes: .oupdate-<version>.<run id>.tmp. */
const STAGE_DIR = /^\.oupdate-\d+\.\d+\.\d+\.[A-Za-z0-9]+\.tmp$/;
/** The file a stage directory holds from the moment this lane makes it: a stage is swept by proof (this file), not by its name alone. */
const STAGE_MARK = ".oupdate-stage";
const STALE_STAGE_MS = 24 * 3600_000;
const STALE_EMPTY_VERSION_MS = 3600_000;
const DIGEST = /^sha256:([0-9a-f]{64})$/;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function releaseBinaryUpgrade(env: BinEnv, rb: ReleaseBinary, o: { dryRun: boolean; now: Date; /** Names this run's stage directory; default random. */ stageId?: string }): Promise<ReleaseResult> {
  const { dir, binary, marker } = rb.install;
  const log: string[] = [];
  const done = (status: ReleaseResult["status"], note: string, line = note): ReleaseResult => {
    log.push(`  ${line}`);
    return { status, note, log };
  };
  // Leftovers of a killed run, removed under the lane lock (the caller holds it for a real run): a stage this lane made more than a day
  // ago, and an empty version directory (the claim of a run killed before its rename) more than an hour old, and a stage marker file a run killed after its
  // rename left beside an installed binary. Nothing else is touched.
  if (!o.dryRun) {
    for (const d of await env.listDir(dir)) {
      try {
        if (STAGE_DIR.test(d) && (await env.exists(join(dir, d, STAGE_MARK))) && o.now.getTime() - (await env.mtimeMs(join(dir, d))) > STALE_STAGE_MS) {
          await env.remove(join(dir, d));
          log.push(`  ${rb.name}: removed the stage ${d} a killed run left (older than 1 day)`);
        } else if (VERSION_DIR.test(d) && (await env.isRealDir(join(dir, d))) && (await env.exists(join(dir, d, binary))) && (await env.exists(join(dir, d, STAGE_MARK)))) {
          // A kill between the rename and the marker removal leaves one harmless file beside the binary; this is its only cleanup.
          await env.unlink(join(dir, d, STAGE_MARK));
          log.push(`  ${rb.name}: removed the stage marker a killed run left in ${d}`);
        } else if (VERSION_DIR.test(d) && (await env.isRealDir(join(dir, d))) && o.now.getTime() - (await env.mtimeMs(join(dir, d))) > STALE_EMPTY_VERSION_MS) {
          // A symlink named like a version is not ours to empty: readdir and unlink would act on its target. Empty means nothing in it but Finder's .DS_Store side file; anything else (the binary included) is someone's and keeps the directory.
          const inside = await env.listDir(join(dir, d));
          if (inside.every((n) => n === ".DS_Store")) {
            for (const n of inside) await env.unlink(join(dir, d, n));
            await env.rmdir(join(dir, d));
            log.push(`  ${rb.name}: removed the empty version directory ${d} a killed run left (no binary, older than 1 hour)`);
          }
        }
      } catch (e) {
        log.push(`  ${rb.name}: could not clean up ${d}: ${msg(e)}`);
      }
    }
  }
  let installed: string | undefined;
  // A version directory counts as installed only with its binary in it; one without is an unfinished leftover and never the base of an update.
  for (const d of await env.listDir(dir)) if (VERSION_DIR.test(d) && (installed === undefined || newer(d, installed)) && (await env.exists(join(dir, d, binary)))) installed = d;
  if (installed === undefined) return done("current", "", `${rb.name}: no installed version in ${dir}, nothing to update`);
  let rels: GhRelease[];
  try {
    rels = await env.releases(rb.source.repo);
  } catch (e) {
    return done("failed", `${rb.name}: the release list could not be read: ${msg(e)}`);
  }
  if (!Array.isArray(rels)) return done("failed", `${rb.name}: the release list is not a list`);
  // A malformed entry (not an object, no tag, no assets) is skipped or held below, never a throw that ends the lane.
  const latest = latestStable(rels);
  if (!latest || !newer(latest.tag_name, installed)) return done("current", "", `${rb.name} ${installed}: up to date`);
  const version = latest.tag_name.replace(/^v/, "");
  const held = (why: string) => done("held", `${rb.name} ${version} held: ${why}`);
  const age = cooldownVerdict({ publishedAt: latest.published_at ? new Date(latest.published_at) : undefined, now: o.now, days: rb.cooldownDays, advisoryFix: false });
  if (!age.eligible) return held(age.reason.replace(/^held: /, ""));
  const pattern = new RegExp(rb.source.asset);
  if (!Array.isArray(latest.assets)) return held("the release lists no assets");
  const matches = latest.assets.filter((a) => !!a && typeof a.name === "string" && pattern.test(a.name));
  if (matches.length !== 1) return held(`${matches.length} assets match the pattern, exactly one is required`);
  const asset = matches[0]!;
  if (!onReleasePath(asset.browser_download_url, rb.source.repo)) return held("the download url is not on the project's release path");
  const want = typeof asset.digest === "string" ? DIGEST.exec(asset.digest)?.[1] : undefined;
  if (!want) return held("the asset has no published sha256 digest");
  const dest = join(dir, version);
  // The newest installed version has its binary, so a directory of the release's version here is one without it: never overwritten.
  if (await env.exists(dest)) return held("the version directory is present without the binary");
  if (o.dryRun) return done("dry-run", `${rb.name}: would install ${version} beside ${installed}`);
  if (asset.size !== undefined && (!Number.isFinite(asset.size) || asset.size < 0)) return held("the asset's listed size is not a number");
  if (typeof asset.size === "number" && asset.size > rb.maxBytes) return held(`the asset is ${asset.size} bytes, over the ${rb.maxBytes} byte cap`);
  // A stage name no other run shares, so a leftover or a concurrent run's stage is never reused or merged.
  const runId = o.stageId ?? randomBytes(4).toString("hex");
  const stage = join(dirname(dest), `.oupdate-${version}.${runId}.tmp`);
  let claimed = false;
  try {
    await env.mkdir(stage);
    await env.writeText(join(stage, STAGE_MARK), `${runId}\n`);
    const file = join(stage, binary);
    try {
      await env.download(asset.browser_download_url, file, rb.maxBytes);
    } catch (e) {
      if (e instanceof TooBigError) {
        await env.remove(stage);
        return held(`the download is larger than the ${rb.maxBytes} byte cap`);
      }
      throw e;
    }
    const bytes = await env.size(file);
    if (bytes > rb.maxBytes || (typeof asset.size === "number" && bytes !== asset.size)) {
      await env.remove(stage);
      return held(bytes > rb.maxBytes ? `the file is ${bytes} bytes, over the ${rb.maxBytes} byte cap` : `the file is ${bytes} bytes, the release lists ${asset.size}`);
    }
    const got = await env.sha256(file);
    if (got !== want) {
      await env.remove(stage);
      return held(`sha256 ${got} is not the vendor's ${want}`);
    }
    await env.chmod(file, 0o755);
    if (marker) await env.writeText(`${file}.verified`, `${got} ${bytes}\n`);
    // The version directory is made by mkdir (atomic, fails when it exists), then the stage is renamed onto that empty directory.
    claimed = await env.claim(dest);
    if (!claimed) {
      await env.remove(stage);
      return held("the version directory appeared during the install");
    }
    await env.rename(stage, dest);
  } catch (e) {
    await env.remove(stage).catch(() => undefined);
    if (claimed) await env.remove(dest).catch(() => undefined);
    return done("failed", `${rb.name} ${version} failed: ${msg(e)}`);
  }
  // The stage keeps its marker until the rename has succeeded: a kill before it leaves a marked stage the sweep can remove (an unmarked one would stay
  // forever). The marker comes out of the installed directory now; a kill right here leaves one harmless file beside the binary, and a failure of this removal is not the install's.
  await env.remove(join(dest, STAGE_MARK)).catch(() => undefined);
  return done("upgraded", `${rb.name} ${installed} -> ${version} installed beside the old version`);
}

/** The real world: GitHub's release list and downloads (the same calls the app-bundle lane makes) and the local file system. */
export const realBinEnv: BinEnv = {
  releases: (repo) => realAppNet.releases(repo),
  download: (url, dest, maxBytes) => realAppNet.download(url, dest, maxBytes),
  sha256: (file) => realAppNet.sha256(file),
  size: async (file) => statSync(file).size,
  exists: async (p) => existsSync(p),
  listDir: async (d) => (existsSync(d) ? readdirSync(d) : []),
  mkdir: async (p) => void mkdirSync(p, { recursive: true }),
  claim: async (p) => {
    try {
      mkdirSync(p);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    }
  },
  rename: async (from, to) => renameSync(from, to),
  remove: async (p) => void rmSync(p, { recursive: true, force: true }),
  writeText: async (p, t) => writeFileSync(p, t),
  chmod: async (p, m) => chmodSync(p, m),
  mtimeMs: async (p) => statSync(p).mtimeMs,
  rmdir: async (p) => rmdirSync(p),
  unlink: async (p) => unlinkSync(p),
  isRealDir: async (p) => {
    try {
      return lstatSync(p).isDirectory();
    } catch {
      return false;
    }
  },
};
