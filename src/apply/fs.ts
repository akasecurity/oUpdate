// The small file-system surface of the host apply, so a run can be scripted in tests.

import { execFile } from "node:child_process";
import { accessSync, appendFileSync, closeSync, constants, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { homedir } from "node:os";
import { readPinFiles, type PinFile } from "./pins.ts";
import { mtimeDayOf, realSpawnDetached } from "./waiter.ts";
import { readTreeAt, type Tree, type TreeLimits, type TreeSide } from "./tree.ts";

export interface ApplyFs {
  home: string;
  uid: number;
  exists(path: string): Promise<boolean>;
  isDir(path: string): Promise<boolean>;
  /** A file this process may execute (bash's `-x`, a directory excluded). */
  isExecutable(path: string): Promise<boolean>;
  /** File names in a directory; [] when it cannot be read. */
  listDir(path: string): Promise<string[]>;
  /** File names in a directory; [] when it does not exist, undefined when it exists (or is no directory) and cannot be read. */
  listDirStrict?(path: string): Promise<string[] | undefined>;
  /** The text, or undefined when the file is missing or cannot be read. */
  readFile(path: string): Promise<string | undefined>;
  /** A state file: undefined only when it is missing; any other read failure throws (an unread state is never no state). */
  readState?(path: string): Promise<string | undefined>;
  /** A state directory: [] only when it is missing; any other read failure throws. */
  listState?(path: string): Promise<string[]>;
  /** Replaces the file whole (write to a temporary name, then rename). */
  writeFile(path: string, text: string): Promise<void>;
  remove(path: string): Promise<void>;
  /** Appends in one write (O_APPEND): two processes adding a line each never lose one. */
  appendFile?(path: string, text: string): Promise<void>;
  /** Modification date, YYYY-MM-DD local. */
  mtimeDay(path: string): Promise<string>;
  /** Modification time in ms of a regular file (a link or directory is not one); undefined when missing or not a regular file. */
  mtimeMs?(path: string): Promise<number | undefined>;
  /** The first `bytes` bytes as text of a regular file (a link to one counts); undefined when it is missing, unreadable or not a regular file (a FIFO or device is never opened: the kind is checked by a stat first, then again on the open descriptor). */
  readHead?(path: string, bytes: number, meta?: { links?: number; noFollow?: boolean; dev?: number; ino?: number }): Promise<string | undefined>;
  /** The path with every symlink resolved (fs.realpathSync.native, which follows a link before a ".." after it), or undefined when there is no such path (missing, dangling, a loop, a file in the way); an access or I/O error is thrown, so a caller can tell "not there" from "could not look". */
  realPath?(path: string): Promise<string | undefined>;
  /** What the path itself is (lstat): undefined when it cannot be statted. */
  kind?(path: string): Promise<"dir" | "file" | "link" | undefined>;
  /** Whether the path itself is a symlink (lstat); false when it is missing. */
  isSymlink?(path: string): Promise<boolean>;
  /** What a symlink says, unresolved; undefined when the path is no link. */
  readLink?(path: string): Promise<string | undefined>;
  /** Points the link at `path` to `target`: a new link renamed over the old one, so there is never no link. */
  relink?(path: string, target: string): Promise<void>;
  /**
   * A property list read by the OS's own parser (/usr/bin/plutil, the reader launchd's files are written for), as the
   * parsed top-level object. undefined for anything else: not a regular file, over 256 KiB, no plutil, a non-zero exit,
   * a timeout, output that is not a JSON object. Read-only: plutil writes to stdout and never to the file.
   */
  plistJson?(path: string): Promise<Record<string, unknown> | undefined>;
  /** Starts argv in its own process group, stderr appended to a file; returns the pid. */
  spawnDetached(argv: string[], stderrFile: string): Promise<number>;
  pinFiles(roots: string[]): PinFile[];
  /** One GET of the model hub's read API (model-notices.ts); throws when it cannot be reached. Absent: the models lane reads no hub. */
  hubGet?(url: string, headers: Record<string, string>): Promise<{ status: number; body: string }>;
  /** A directory's files for a review (tree.ts); absent: the plugins lane reads no tree. */
  readTree?(dir: string, side?: TreeSide, limits?: TreeLimits): Promise<Tree>;
}

/** The largest property list handed to plutil. */
export const PLIST_MAX_BYTES = 256 * 1024;
/** The most of a model hub answer that is read. */
export const HUB_BODY_MAX = 2 * 1024 * 1024;

export const realFs: ApplyFs = {
  home: homedir(),
  uid: process.getuid?.() ?? 0,
  exists: async (p) => {
    try {
      statSync(p);
      return true;
    } catch {
      return false;
    }
  },
  isDir: async (p) => {
    try {
      return statSync(p).isDirectory();
    } catch {
      return false;
    }
  },
  isExecutable: async (p) => {
    try {
      accessSync(p, constants.X_OK);
      return statSync(p).isFile();
    } catch {
      return false;
    }
  },
  listDir: async (p) => {
    try {
      return readdirSync(p);
    } catch {
      return [];
    }
  },
  listDirStrict: async (p) => {
    try {
      return readdirSync(p);
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
    }
  },
  readFile: async (p) => {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return undefined;
    }
  },
  readState: async (p) => {
    try {
      return readFileSync(p, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
  },
  listState: async (p) => {
    try {
      return readdirSync(p);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
  },
  writeFile: async (p, text) => {
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.new.${process.pid}`;
    // The new file is flushed before it takes the old one's name, and the rename after: a crash leaves the old file or the new one, never an empty one. (fsync is not F_FULLFSYNC on macOS: this does not claim to survive a power cut.)
    const fd = openSync(tmp, "w");
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, p);
    let dir: number | undefined;
    try {
      dir = openSync(dirname(p), "r");
      fsyncSync(dir);
    } catch {
      // A directory that cannot be synced (a file system without it) is no failure of the write.
    } finally {
      if (dir !== undefined) closeSync(dir);
    }
  },
  remove: async (p) => rmSync(p, { force: true }),
  appendFile: async (p, text) => {
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, text);
  },
  mtimeDay: mtimeDayOf,
  mtimeMs: async (p) => {
    try {
      const s = lstatSync(p);
      return s.isFile() ? s.mtimeMs : undefined;
    } catch {
      return undefined;
    }
  },
  kind: async (p) => {
    try {
      const s = lstatSync(p);
      return s.isSymbolicLink() ? "link" : s.isDirectory() ? "dir" : "file";
    } catch {
      return undefined;
    }
  },
  isSymlink: async (p) => {
    try {
      return lstatSync(p).isSymbolicLink();
    } catch {
      return false;
    }
  },
  readLink: async (p) => {
    try {
      return readlinkSync(p);
    } catch {
      return undefined;
    }
  },
  relink: async (p, target) => {
    const tmp = `${p}.new.${process.pid}`;
    rmSync(tmp, { force: true });
    symlinkSync(target, tmp);
    renameSync(tmp, p);
  },
  realPath: async (p) => {
    try {
      return realpathSync.native(p);
    } catch (e) {
      // No such path (missing, dangling, a file in the way, a loop) is an answer; an access or I/O error is not, and is thrown.
      if (["ENOENT", "ENOTDIR", "ELOOP"].includes((e as NodeJS.ErrnoException).code ?? "")) return undefined;
      throw e;
    }
  },
  readHead: async (p, bytes, meta) => {
    try {
      // A stat first, so a device, a FIFO or a directory is never opened (opening some devices has effects of its own).
      // meta.noFollow also refuses a link at the path (O_NOFOLLOW): the caller resolved the path already, so a link there was swapped in.
      if (!(meta?.noFollow ? lstatSync(p) : statSync(p)).isFile()) return undefined;
      // O_NONBLOCK: opening a FIFO that something swapped in after a path check would otherwise wait for a writer forever.
      // The kind is read from the open descriptor, so what is read is what was checked.
      const fd = openSync(p, constants.O_RDONLY | constants.O_NONBLOCK | (meta?.noFollow ? constants.O_NOFOLLOW : 0));
      try {
        const st = fstatSync(fd);
        if (!st.isFile()) return undefined;
        // The link count is taken from the descriptor the head is read from: no later path lookup can disagree with it.
        if (meta) {
          meta.links = st.nlink;
          meta.dev = st.dev;
          meta.ino = st.ino;
        }
        const buf = Buffer.alloc(bytes);
        return buf.subarray(0, readSync(fd, buf, 0, bytes, 0)).toString("utf8");
      } finally {
        closeSync(fd);
      }
    } catch {
      return undefined;
    }
  },
  plistJson: async (p) => {
    try {
      const st = statSync(p);
      if (!st.isFile() || st.size > PLIST_MAX_BYTES) return undefined; // a FIFO or device never reaches plutil
      // No shell: an argument array, `--` before the path (a name that starts with "-" is a path), stdout only.
      const out = await new Promise<string>((ok, no) =>
        execFile("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", p], { timeout: 5000, maxBuffer: 1024 * 1024, encoding: "utf8" }, (e, stdout) => (e ? no(e) : ok(stdout))),
      );
      const v: unknown = JSON.parse(out);
      return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  },
  spawnDetached: realSpawnDetached,
  pinFiles: readPinFiles,
  readTree: async (dir, side, limits) => readTreeAt(dir, side, limits),
  // A redirect is an error, so a token never goes to another address. The body is read as a stream and cut at HUB_BODY_MAX (the rest is not read);
  // the 20 s timeout covers the whole request, the body included.
  hubGet: async (url, headers) => {
    const res = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(20_000) });
    const parts: Uint8Array[] = [];
    let got = 0;
    const reader = res.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = HUB_BODY_MAX - got;
      if (value.length >= room) {
        parts.push(value.subarray(0, room));
        await reader.cancel().catch(() => undefined);
        break;
      }
      parts.push(value);
      got += value.length;
    }
    return { status: res.status, body: Buffer.concat(parts).toString("utf8") };
  },
};
