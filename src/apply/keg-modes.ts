// After a `brew upgrade` of formulae: the kegs that appeared in the Cellar get their modes opened (OUP-682). Homebrew keeps the modes a bottle ships (its own Cleaner, which sets 0555 and 0444,
// runs for a build from source only: formula_installer.rb `unless @poured_bottle`), so a bottle that ships files only their owner can read leaves a service that runs as another user unable to load them.
// Not a umask: the modes are in the bottle's archive, whatever the installing user's umask is.

import { chmod, lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

export interface ModeEntry {
  mode: number;
  kind: "file" | "dir" | "link" | "other";
}
/**
 * The file system the step needs: names in a directory, what a path itself is (a symlink is not followed), and chmod. A listing or a stat that fails THROWS, except that a path that is not there
 * (ENOENT) is an empty list or undefined: a read that failed is never an empty answer.
 */
export interface ModeFs {
  listDir(path: string): Promise<string[]>;
  lstat(path: string): Promise<ModeEntry | undefined>;
  chmod(path: string, mode: number): Promise<void>;
}

const gone = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";

export const nodeModeFs: ModeFs = {
  listDir: async (p) => readdir(p).catch((e) => (gone(e) ? [] : Promise.reject(e))),
  lstat: async (p) => {
    try {
      const s = await lstat(p);
      return { mode: s.mode & 0o7777, kind: s.isSymbolicLink() ? "link" : s.isDirectory() ? "dir" : s.isFile() ? "file" : "other" };
    } catch (e) {
      if (gone(e)) return undefined;
      throw e;
    }
  },
  chmod: (p, m) => chmod(p, m),
};

/** Every `<rack>/<version>` directory in the Cellar (a link or a file in a rack is no keg; a rack or keg that vanished while listing is skipped; any other error is thrown). */
export async function listKegs(fs: ModeFs, cellar: string): Promise<Set<string>> {
  const out = new Set<string>();
  for (const rack of await fs.listDir(cellar)) {
    const r = join(cellar, rack);
    if ((await fs.lstat(r))?.kind !== "dir") continue;
    for (const v of await fs.listDir(r)) if ((await fs.lstat(join(r, v)))?.kind === "dir") out.add(join(r, v));
  }
  return out;
}

/**
 * The mode with group and others given what the owner has: read where the owner may read, execute where the owner may execute (a folder included: its execute bit is its search bit).
 * Never more than the owner has and never write; setuid, setgid and the sticky bit are kept as they were.
 */
export function openedMode(mode: number): number {
  let m = mode;
  if (mode & 0o400) m |= 0o044;
  if (mode & 0o100) m |= 0o011;
  return m;
}

export interface KegOpened {
  keg: string;
  name: string;
  version: string;
  files: number;
  dirs: number;
  /** What could not be changed, looked at or (a folder) listed; any error lands here, and a folder that can be neither changed nor listed counts twice. */
  failed: number;
}

/** Opens one keg's modes: its own directory and everything under it, symlinks neither followed nor changed. */
async function openKeg(fs: ModeFs, keg: string): Promise<KegOpened> {
  const parts = keg.split("/");
  const res: KegOpened = { keg, name: parts.at(-2) ?? "?", version: parts.at(-1) ?? "?", files: 0, dirs: 0, failed: 0 };
  const visit = async (path: string): Promise<void> => {
    let e: ModeEntry | undefined;
    try {
      e = await fs.lstat(path);
    } catch {
      res.failed++; // an entry that cannot be looked at could not be opened
      return;
    }
    if (!e || (e.kind !== "file" && e.kind !== "dir")) return;
    const want = openedMode(e.mode);
    if (want !== e.mode) {
      try {
        await fs.chmod(path, want);
        if (e.kind === "dir") res.dirs++;
        else res.files++;
      } catch {
        res.failed++;
      }
    }
    if (e.kind === "dir") {
      let names: string[];
      try {
        names = await fs.listDir(path);
      } catch {
        res.failed++; // a folder that cannot be listed: what is in it could not be opened
        return;
      }
      for (const n of names) await visit(join(path, n));
    }
  };
  await visit(keg);
  return res;
}

/** Opens the modes of each keg; one answer per keg that had anything to open (a keg with nothing is not in the list). */
export async function openKegModes(fs: ModeFs, kegs: Iterable<string>): Promise<KegOpened[]> {
  const out: KegOpened[] = [];
  for (const k of [...kegs].sort()) {
    const r = await openKeg(fs, k);
    if (r.files || r.dirs || r.failed) out.push(r);
  }
  return out;
}

const skipLine = (e: unknown) => `  the Cellar could not be listed (${e instanceof Error ? e.message : String(e)}): the modes of the new kegs are not opened`;

export const openedLine = (r: KegOpened): string =>
  `  opened modes in ${r.name} ${r.version}: ${r.files} file${r.files === 1 ? "" : "s"}, ${r.dirs} folder${r.dirs === 1 ? "" : "s"} (the bottle ships modes narrower for group or others than for the owner)${r.failed ? `; ${r.failed} could not be changed` : ""}`;

/** The one note for the run's summary, summed over every upgrade call of the run; empty when no keg needed anything. */
export function openedNote(all: readonly KegOpened[]): string {
  if (!all.length) return "";
  const n = all.reduce((s, r) => s + r.files + r.dirs, 0);
  const bad = all.reduce((s, r) => s + r.failed, 0);
  return `opened modes of ${n} entr${n === 1 ? "y" : "ies"} in ${all.length} new keg${all.length === 1 ? "" : "s"}${bad ? `, ${bad} could not be changed` : ""}`;
}

/**
 * A `brew upgrade` of formulae with the step after it: the Cellar is listed before, the call runs (it can end in any way), and every keg that appeared (a dependency the same call upgraded included)
 * is opened before the caller restarts or checks anything. A cellar path that is unknown skips the step silently; a listing that fails (before or after: a failed read is never taken for "no kegs", which
 * would make every old keg look new) skips it with one log line. The upgrade stays as it was.
 */
export async function upgradeAndOpen(o: {
  /** True in a dry run: nothing is listed and nothing is changed. */
  dry?: boolean;
  run: () => Promise<{ rc: number }>;
  cellar: () => Promise<string>;
  fs: ModeFs;
  log: (line: string) => void;
  /** Every keg that needed opening, for the run's one summary note. */
  record: (done: KegOpened[]) => void;
}): Promise<number> {
  if (o.dry) return (await o.run()).rc;
  const cellar = await o.cellar();
  let before: Set<string> | undefined;
  if (cellar.startsWith("/")) {
    try {
      before = await listKegs(o.fs, cellar);
    } catch (e) {
      o.log(skipLine(e));
    }
  }
  const r = await o.run();
  if (before) {
    try {
      const fresh = [...(await listKegs(o.fs, cellar))].filter((k) => !before.has(k));
      const done = await openKegModes(o.fs, fresh);
      for (const d of done) o.log(openedLine(d));
      if (done.length) o.record(done);
    } catch (e) {
      o.log(skipLine(e));
    }
  }
  return r.rc;
}
