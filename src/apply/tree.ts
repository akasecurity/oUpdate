// A directory read whole for a review and a hash (the Claude Code plugins lane, claude-plugins.ts).

import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/** A directory's regular files and symlinks by relative path (a symlink as a marker plus its target); top-level .git and .in_use left out. */
export type Tree = { ok: true; files: Map<string, Uint8Array> } | { ok: false; why: string };

/** Most files and bytes a tree read takes; a bigger plugin is not read (and so held). */
export const TREE_MAX_FILES = 5000;
export const TREE_MAX_BYTES = 64 * 1024 * 1024;
/** Top-level names that are not the plugin: the git metadata of a staged fetch, Claude Code's in-use marker. */
const TREE_SKIP = new Set([".git", ".in_use"]);
const LINK = new TextEncoder().encode("\u0000symlink\u0000");

/** The real directory walk: lstat only (a symlink is never followed, kept as a marker plus its target); a FIFO, device or socket is no tree. */
export function readTreeAt(dir: string): Tree {
  const files = new Map<string, Uint8Array>();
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
          const t = new TextEncoder().encode(readlinkSync(full));
          const b = new Uint8Array(LINK.length + t.length);
          b.set(LINK);
          b.set(t, LINK.length);
          files.set(r, b);
        } else if (st.isFile()) {
          bytes += st.size;
          if (files.size >= TREE_MAX_FILES || bytes > TREE_MAX_BYTES) throw new Error(`more than ${TREE_MAX_FILES} files or ${TREE_MAX_BYTES} bytes`);
          files.set(r, new Uint8Array(readFileSync(full)));
        } else throw new Error(`${r} is not a file, directory or symlink`);
      }
    };
    walk("");
  } catch (e) {
    return { ok: false, why: e instanceof Error ? e.message : String(e) };
  }
  return { ok: true, files };
}
