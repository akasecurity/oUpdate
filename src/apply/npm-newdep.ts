// A dependency an update ADDS to a global package: code this lane never installed before, pulled in by name.
// Its tarball is read here (bounded, integrity-checked, into memory and one private directory of its own) and
// sorted: SCANNABLE (no file has a NUL byte, media files included) carries its files' contents, rendered and cut
// into parts as the package review does, for the reviewer to read; UNSCANNABLE (a file with a NUL byte, an install
// script, or more parts than a review reads) holds. Anything that cannot be read to the end (no integrity, over the cap, a failed fetch, a bad
// archive) holds too, with the reason: fail closed.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { downloadIdleMs, downloadTotalMs, fetchIdle } from "../adapters/http.ts";
import { sriHashes } from "../targets/pins/npm.ts";
import { chunkDiff, DEFAULT_CHUNK_CHARS, hashedBinary, partLimit } from "../review.ts";
import { ArtifactCapError, normalizePaths, readArtifact } from "../artifact.ts";
import { tarNoteEntries, type FileMap } from "../prepass.ts";
import type { Exec } from "./exec.ts";

/** The most a new dependency's tarball may weigh, compressed, before it holds unread. */
export const NEW_DEP_MAX_DOWNLOAD_BYTES = 20_000_000;
/** The most it may hold unpacked, and the most entries (readArtifact's own checks). */
export const NEW_DEP_MAX_UNPACKED_BYTES = 60_000_000;
export const NEW_DEP_MAX_ENTRIES = 5000;

const SCRIPT_HOOKS = ["preinstall", "install", "postinstall"];

export type NewDep =
  | { kind: "scannable"; version: string; files: number; paths: string[]; parts: string[] }
  | { kind: "unscannable"; version: string; why: string }
  /** outage: no answer came (a failed read or download), as against an answer that will not change until a new release. */
  | { kind: "unread"; why: string; outage?: true };

export interface NewDepOptions {
  npm: string;
  registry: string;
  fetch?: typeof fetch;
  /** Where its private work directory is made; default the system's temp directory. */
  tmp?: string;
  /** The download cap in bytes (default NEW_DEP_MAX_DOWNLOAD_BYTES); a test seam. */
  maxDownloadBytes?: number;
  /** The unpacked-size cap in bytes (default NEW_DEP_MAX_UNPACKED_BYTES); a test seam. */
  maxUnpackedBytes?: number;
  /** The entry cap (default NEW_DEP_MAX_ENTRIES); a test seam. */
  maxEntries?: number;
  /** The listing byte cap (default readArtifact's); a test seam. */
  maxListBytes?: number;
  /** The most parts of contents the reviewer is given (default partLimit()); a test seam. */
  maxParts?: number;
}

/** A body read to the end or to `cap` bytes: past the cap it throws, so nothing larger is held in memory. */
async function readCapped(r: Response, cap: number): Promise<Uint8Array> {
  const len = Number(r.headers.get("content-length") ?? "");
  if (Number.isFinite(len) && len > cap) {
    await r.body?.cancel().catch(() => {});
    throw new ArtifactCapError(`the tarball is ${len} bytes, over the ${cap} cap`);
  }
  if (!r.body) throw new Error("the download has no body");
  const chunks: Uint8Array[] = [];
  let got = 0;
  const reader = r.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    got += value.length;
    if (got > cap) {
      await reader.cancel().catch(() => {});
      throw new ArtifactCapError(`the tarball is over the ${cap} byte cap`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(got);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** npm exits 1 for an answer that says no (no such version, not allowed, nothing that fits) as well as for no answer; its own error code tells them apart. */
const NPM_NO = /^E(401|403|404|TARGET|RESOLVE|BADPLATFORM|UNSUPPORTEDPROTOCOL)$/;

/** Only npm's error code counts, from its "code" line or the --json answer: a warning can carry the same word ("npm warn ERESOLVE overriding peer dependency"). */
export const npmSaidNo = (r: { out: string; err: string; timedOut?: boolean }): boolean => {
  if (r.timedOut) return false;
  let code: unknown = /^npm (?:error|ERR!) code (\S+)/m.exec(r.err)?.[1];
  if (code === undefined) {
    try {
      code = (JSON.parse(r.out) as { error?: { code?: unknown } } | null)?.error?.code;
    } catch {
      return false;
    }
  }
  return typeof code === "string" && NPM_NO.test(code);
};

/** An object `npm view` printed for fields asked together, or why not. */
function viewObject(text: string): Record<string, unknown> | string {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return "unparseable npm view";
  }
  const one = Array.isArray(j) && j.length === 1 ? j[0] : j;
  return one && typeof one === "object" && !Array.isArray(one) ? (one as Record<string, unknown>) : "npm view answered in an unexpected shape";
}

/** Whether a problem the archive reader noted (a case-fold twin, an unstored member, a polyglot, a hardlink, a repeated path) is on these files. */
const archiveProblems = (files: FileMap): string[] => tarNoteEntries(files).map((n) => n.note);

/**
 * Reads one added dependency at the exact version npm's own resolver chose for the parent's install (npm.ts: the
 * `--dry-run` answer, so deprecation, engines and dist-tag rules are npm's, not copied here).
 */
export async function readNewDependency(exec: Exec, name: string, version: string, o: NewDepOptions): Promise<NewDep> {
  const spec = `${name}@${version}`;
  const unread = (why: string, outage?: true): NewDep => ({ kind: "unread", why: `${spec}: ${why}`, ...(outage ? { outage } : {}) });
  const picked = version;
  const v = await exec([o.npm, "view", "--json", "--", spec, "version", "dist.tarball", "dist.integrity"]);
  if (v.rc !== 0) return unread(`npm view ${picked} rc ${v.rc}`, npmSaidNo(v) ? undefined : true);
  const one = viewObject(v.out);
  if (typeof one === "string") return unread(one, true);
  const view = { version: one.version, tarball: one["dist.tarball"], integrity: one["dist.integrity"] };
  if (view.version !== picked) return unread(`npm view answered ${String(view.version)} for ${picked}`);
  if (typeof view.tarball !== "string" || !view.tarball) return unread("npm view named no tarball");
  if (typeof view.integrity !== "string" || !view.integrity) return unread("the registry lists no integrity");
  try {
    if (new URL(view.tarball).origin !== new URL(o.registry).origin) return unread(`tarball not from the registry: ${view.tarball.slice(0, 200)}`);
    sriHashes(view.integrity);
  } catch (e) {
    return unread(e instanceof Error ? e.message : String(e));
  }
  // Its own directory, and only that is deleted.
  const dir = mkdtempSync(join(o.tmp ?? tmpdir(), "oupdate-newdep-"));
  let fetching = true;
  try {
    const f = o.fetch ?? fetch;
    const r = await fetchIdle(f, view.tarball, {}, downloadIdleMs(), downloadTotalMs());
    if (!r.ok) {
      await r.body?.cancel().catch(() => {});
      return unread(`download ${r.status}`, r.status >= 500 || r.status === 429 ? true : undefined);
    }
    const bytes = await readCapped(r, o.maxDownloadBytes ?? NEW_DEP_MAX_DOWNLOAD_BYTES);
    fetching = false;
    for (const h of sriHashes(view.integrity)) {
      const got = `${h.alg}-${createHash(h.alg).update(bytes).digest("base64")}`;
      if (got !== h.sri) return unread(`integrity mismatch: the bytes are ${got}, the registry lists ${h.sri}`);
    }
    const file = join(dir, "dep.tgz");
    writeFileSync(file, bytes);
    const files = normalizePaths(await readArtifact(file, { maxBytes: o.maxUnpackedBytes ?? NEW_DEP_MAX_UNPACKED_BYTES, maxEntries: o.maxEntries ?? NEW_DEP_MAX_ENTRIES, ...(o.maxListBytes !== undefined ? { maxListBytes: o.maxListBytes } : {}) }));
    // A NUL byte in any file is code the reviewer cannot read, whatever the file is called (a .json that dlopen loads, wasm
    // under a .js name); an image or font signature exempts nothing.
    const bin = [...files].filter(([p, b]) => hashedBinary(p, undefined, b) || b.includes(0)).map(([p]) => p);
    if (bin.length) return { kind: "unscannable", version: view.version, why: `${spec} carries a file with binary bytes the reviewer cannot read: ${bin.slice(0, 3).join(", ")}` };
    const problems = archiveProblems(files);
    if (problems.length) return { kind: "unscannable", version: view.version, why: `${spec} has an archive problem: ${problems.slice(0, 3).join("; ").slice(0, 200)}` };
    const manifest = files.get("package.json");
    let scripts: Record<string, unknown> = {};
    // No manifest: the scripts it would run cannot be read, so it is not read.
    if (!manifest) return unread("the tarball has no package.json");
    {
      try {
        const m = JSON.parse(new TextDecoder().decode(manifest)) as { scripts?: Record<string, unknown>; gypfile?: unknown };
        scripts = m.scripts && typeof m.scripts === "object" ? m.scripts : {};
        if (m.gypfile === true) return { kind: "unscannable", version: view.version, why: `${spec} builds native code on install (gypfile)` };
      } catch {
        return unread("package.json is not JSON");
      }
    }
    // npm stats `binding.gyp` at the package root and a case-insensitive disk finds Binding.gyp: any case holds.
    if ([...files.keys()].some((p) => p.toLowerCase() === "binding.gyp")) return { kind: "unscannable", version: view.version, why: `${spec} builds native code on install (binding.gyp)` };
    // Any install-time script runs a command this lane cannot judge from its text alone (it names a file, or a
    // tool that does): it holds, whatever the body says. A script that is not a string is unreadable.
    for (const k of SCRIPT_HOOKS) {
      const body = scripts[k];
      if (body === undefined) continue;
      if (typeof body !== "string") return unread(`${k} is not a string`);
      return { kind: "unscannable", version: view.version, why: `${spec} has an install script ${k}: ${body.slice(0, 120)}` };
    }
    // Every file, not only those the manifest names, and as text: any text file can be run by another. Every path is
    // passed as signalled, so no source map is reduced to a hash. A file with a NUL byte held above, so none is a hash.
    const parts = chunkDiff(new Map(), files, DEFAULT_CHUNK_CHARS, undefined, false, new Set(files.keys()));
    const limit = o.maxParts ?? partLimit();
    if (parts.length > limit) return { kind: "unscannable", version: view.version, why: `${spec} is too large to show the reviewer: ${parts.length} parts > ${limit}` };
    return { kind: "scannable", version: view.version, files: files.size, paths: [...files.keys()].sort(), parts };
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    // Too big to read is a package this lane cannot scan, not one that could not be fetched: a person decides, or it waits out its age.
    if (e instanceof ArtifactCapError) return { kind: "unscannable", version: view.version, why: `${spec} is too large to read (${why.replace(/: \S*$/, "").slice(0, 160)})` };
    return unread(why, fetching ? true : undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const COMPARATOR = /^(?:[<>]=?|=|\^|~)?v?(?:\d+|[xX*])(?:\.(?:\d+|[xX*])(?:\.(?:\d+|[xX*])(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)?)?$/;

/**
 * Whether a dependency spec is a plain registry version range ("^1.2.0", ">=1 <2", "1.x || 2.x", "*", ""): not a dist-tag
 * ("latest"), an alias ("npm:x@1"), a git/github/URL/file/link/workspace spec. Only then does the registry package of the
 * same name, which this module reads, stand for what npm installs.
 */
export function isRegistryRange(spec: string): boolean {
  const parts = spec.split("||").map((p) => p.trim().replace(/\s+-\s+/g, " ").replace(/([<>=^~]+)\s+/g, "$1"));
  return parts.every((p) => p === "" || p.split(/\s+/).every((t) => COMPARATOR.test(t)));
}

const REGISTRY_START = Date.parse("2010-01-01T00:00:00Z");

/**
 * When the registry says one exact version was published: `npm view --json -- <name> time` prints the whole map (a
 * one-element array on npm 12, the map itself on older npm), keyed by version beside "created" and "modified". No entry
 * for that version, an unreadable answer or a date that is not a full ISO timestamp is no time (the caller holds).
 */
export async function publishedAt(exec: Exec, npm: string, name: string, version: string): Promise<{ ok: true; ms: number } | { ok: false; why: string; unread?: true }> {
  const r = await exec([npm, "view", "--json", "--", name, "time"]);
  // unread: the registry gave no answer to read. Every other "not ok" below is its answer.
  if (r.rc !== 0) return { ok: false, why: `npm view time rc ${r.rc}`, ...(npmSaidNo(r) ? {} : { unread: true as const }) };
  let j: unknown;
  try {
    j = JSON.parse(r.out);
  } catch {
    return { ok: false, why: "npm view time is not JSON", unread: true };
  }
  const map = Array.isArray(j) ? (j.length === 1 ? j[0] : undefined) : j;
  if (!map || typeof map !== "object" || Array.isArray(map)) return { ok: false, why: "npm view time answered in an unexpected shape", unread: true };
  // "created" and "modified" sit in the same map: only a version entry is a publish time.
  const at = /^\d+\.\d+\.\d+/.test(version) ? (map as Record<string, unknown>)[version] : undefined;
  if (typeof at !== "string") return { ok: false, why: `the registry lists no publish time for ${name}@${version}` };
  const ms = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(at) ? Date.parse(at) : Number.NaN;
  if (!Number.isFinite(ms)) return { ok: false, why: `the registry's publish time for ${name}@${version} is not a date: ${at.slice(0, 40)}` };
  // The registry opened in 2010: an earlier time (year 0000, the epoch) is a made-up one and would pass for "old".
  if (ms < REGISTRY_START) return { ok: false, why: `the registry's publish time for ${name}@${version} is before the registry existed: ${at}` };
  return { ok: true, ms };
}
