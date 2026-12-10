// A directory read whole for a review and a hash (the Claude Code plugins lane, claude-plugins.ts).

import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/**
 * One entry of a tree: a regular file with its bytes and mode, a directory below the top with its mode, or a symlink with its
 * target (never followed). A mode is the real permission bits with setuid, setgid and sticky (mode & 0o7777).
 */
export type TreeEntry = { kind: "file"; mode: number; bytes: Uint8Array } | { kind: "dir"; mode: number } | { kind: "link"; target: string };

/** A directory's files, subdirectories and symlinks by relative path, its own top directory as "."; a top-level .git or .in_use that is a plain directory or file left out. */
export type Tree = { ok: true; files: Map<string, TreeEntry> } | { ok: false; why: string };

/** Most files and bytes a tree read takes; a bigger plugin is not read (and so held). */
export const TREE_MAX_FILES = 5000;
export const TREE_MAX_BYTES = 64 * 1024 * 1024;
/** Top-level names that are not the plugin: the git metadata of a staged fetch, Claude Code's in-use marker. Skipped only as a plain directory or file: a symlink of that name is read like any other. */
const TREE_SKIP = new Set([".git", ".in_use"]);

/** The mode a tree keeps (see TreeEntry). */
export const fileMode = (mode: number) => mode & 0o7777;

/** The real directory walk: lstat only (a symlink is never followed, kept with its target); a FIFO, device or socket is no tree. */
export function readTreeAt(dir: string): Tree {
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
        if (!rel && TREE_SKIP.has(name) && (st.isDirectory() || st.isFile())) continue;
        if (st.isDirectory()) {
          if (files.size >= TREE_MAX_FILES) throw new Error(`more than ${TREE_MAX_FILES} files or ${TREE_MAX_BYTES} bytes`);
          files.set(r, { kind: "dir", mode: fileMode(st.mode) });
          walk(r);
        }
        else if (st.isSymbolicLink()) {
          if (files.size >= TREE_MAX_FILES) throw new Error(`more than ${TREE_MAX_FILES} files or ${TREE_MAX_BYTES} bytes`);
          files.set(r, { kind: "link", target: readlinkSync(full) });
        } else if (st.isFile()) {
          bytes += st.size;
          if (files.size >= TREE_MAX_FILES || bytes > TREE_MAX_BYTES) throw new Error(`more than ${TREE_MAX_FILES} files or ${TREE_MAX_BYTES} bytes`);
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
