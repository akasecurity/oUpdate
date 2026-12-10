// A directory read whole for a review and a hash (the Claude Code plugins lane, claude-plugins.ts).

import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/**
 * One entry of a tree: a regular file with its bytes and mode, or a symlink with its target (never followed).
 * The mode keeps the setuid, setgid and sticky bits and reads the permission bits as 755 when any execute bit is set, else
 * 644, so a copy made under another umask reads the same and an executable bit or a setuid bit does not.
 */
export type TreeEntry = { kind: "file"; mode: number; bytes: Uint8Array } | { kind: "link"; target: string };

/** A directory's regular files and symlinks by relative path; top-level .git and .in_use left out. */
export type Tree = { ok: true; files: Map<string, TreeEntry> } | { ok: false; why: string };

/** Most files and bytes a tree read takes; a bigger plugin is not read (and so held). */
export const TREE_MAX_FILES = 5000;
export const TREE_MAX_BYTES = 64 * 1024 * 1024;
/** Top-level names that are not the plugin: the git metadata of a staged fetch, Claude Code's in-use marker. */
const TREE_SKIP = new Set([".git", ".in_use"]);

/** The mode a tree keeps for a file (see TreeEntry). */
export const fileMode = (mode: number) => (mode & 0o7000) | (mode & 0o111 ? 0o755 : 0o644);

/** The real directory walk: lstat only (a symlink is never followed, kept with its target); a FIFO, device or socket is no tree. */
export function readTreeAt(dir: string): Tree {
  const files = new Map<string, TreeEntry>();
  let bytes = 0;
  try {
    if (!lstatSync(dir).isDirectory()) return { ok: false, why: "not a directory" };
    const walk = (rel: string) => {
      for (const name of readdirSync(join(dir, rel)).sort()) {
        if (!rel && TREE_SKIP.has(name)) continue;
        const r = rel ? `${rel}/${name}` : name;
        const full = join(dir, r);
        const st = lstatSync(full);
        if (st.isDirectory()) walk(r);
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
