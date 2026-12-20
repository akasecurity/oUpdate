// A directory read whole for a review and a hash (the Claude Code plugins lane, claude-plugins.ts).

import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/**
 * One entry of a tree: a regular file with its bytes and mode, a directory below the top with its mode, or a symlink with its
 * target (never followed). A mode is the real permission bits with setuid, setgid and sticky (mode & 0o7777).
 */
export type TreeEntry = { kind: "file"; mode: number; bytes: Uint8Array } | { kind: "dir"; mode: number } | { kind: "link"; target: string; /** The target as the bytes the link holds (a target need not be valid UTF-8, and then `target` cannot tell two of them apart). */ raw?: Uint8Array };

/** A directory's files, subdirectories and symlinks by relative path, its own top directory as "." (see TreeSide for what is left out). */
export type Tree = { ok: true; files: Map<string, TreeEntry> } | { ok: false; why: string };

/** Most files and bytes a tree read takes; a bigger plugin is not read (and so held). */
export const TREE_MAX_FILES = 5000;
export const TREE_MAX_BYTES = 64 * 1024 * 1024;
/** The most a lane's maxFiles / maxBytes keys may raise those two limits to (a bigger value is a config error). */
export const TREE_CEILING_FILES = 20000;
export const TREE_CEILING_BYTES = 200 * 1024 * 1024;
/** The limits of one tree read; each part defaults to TREE_MAX_FILES / TREE_MAX_BYTES. */
export type TreeLimits = { maxFiles?: number; maxBytes?: number };
/**
 * What a read leaves out, by where the tree comes from:
 *   candidate: nothing (a staged fetch keeps its repository outside the tree);
 *   checkout: a plugin at the root of a marketplace's git checkout: that checkout's own top-level .git, as a real directory;
 *   installed: an installed copy: Claude Code's in-use marker, a top-level .in_use directory holding only its pid files
 *   (isInUseMarker); anything else of that name is read like any other entry.
 */
export type TreeSide = "candidate" | "checkout" | "installed";

const PID = /^[1-9][0-9]{0,9}$/;
/** Claude Code's in-use marker: a real directory of regular files, each named by a pid and holding exactly {"pid": that pid, "procStart": "..."}. A pid file gone mid-read (its session ended) is no evidence either way. */
export function isInUseMarker(dir: string): boolean {
  try {
    if (!lstatSync(dir).isDirectory()) return false;
    for (const name of readdirSync(dir)) {
      if (!PID.test(name)) return false;
      let text: string;
      try {
        const st = lstatSync(join(dir, name));
        if (!st.isFile() || st.size > 256) return false;
        text = readFileSync(join(dir, name), "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
        return false;
      }
      const j = JSON.parse(text);
      if (!j || typeof j !== "object" || Array.isArray(j) || Object.keys(j).sort().join(",") !== "pid,procStart" || j.pid !== Number(name) || typeof j.procStart !== "string") return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** The mode a tree keeps (see TreeEntry). */
export const fileMode = (mode: number) => mode & 0o7777;

/** The real directory walk: lstat only (a symlink is never followed, kept with its target); a FIFO, device or socket is no tree. */
export function readTreeAt(dir: string, side: TreeSide = "candidate", limits: TreeLimits = {}): Tree {
  const maxFiles = limits.maxFiles ?? TREE_MAX_FILES;
  const maxBytes = limits.maxBytes ?? TREE_MAX_BYTES;
  const tooBig = () => new Error(`more than ${maxFiles} files or ${maxBytes} bytes`);
  const files = new Map<string, TreeEntry>();
  let bytes = 0;
  try {
    const top = lstatSync(dir);
    if (!top.isDirectory()) return { ok: false, why: "not a directory" };
    files.set(".", { kind: "dir", mode: fileMode(top.mode) });
    const walk = (rel: string) => {
      for (const name of readdirSync(join(dir, rel)).sort()) {
        const r = rel ? `${rel}/${name}` : name;
        const full = join(dir, r);
        const st = lstatSync(full);
        if (!rel && side === "checkout" && name === ".git" && st.isDirectory()) continue;
        if (!rel && side === "installed" && name === ".in_use" && isInUseMarker(full)) continue;
        if (st.isDirectory()) {
          if (files.size >= maxFiles) throw tooBig();
          files.set(r, { kind: "dir", mode: fileMode(st.mode) });
          walk(r);
        }
        else if (st.isSymbolicLink()) {
          if (files.size >= maxFiles) throw tooBig();
          {
            const raw = readlinkSync(full, "buffer");
            files.set(r, { kind: "link", target: raw.toString("utf8"), raw: new Uint8Array(raw) });
          }
        } else if (st.isFile()) {
          bytes += st.size;
          if (files.size >= maxFiles || bytes > maxBytes) throw tooBig();
          files.set(r, { kind: "file", mode: fileMode(st.mode), bytes: new Uint8Array(readFileSync(full)) });
        } else throw new Error(`${r} is not a file, directory or symlink`);
      }
    };
    walk("");
  } catch (e) {
    return { ok: false, why: e instanceof Error ? e.message : String(e) };
  }
  return { ok: true, files };
}
