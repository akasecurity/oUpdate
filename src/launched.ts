// Files with binary bytes that did not change, so no diff part shows them, and that a new line of changed or added package code names
// (OUP-782). A match on names only: nothing is parsed, so a name the code builds from pieces is not found.

/** Prose and generated text that mentions files without ever starting them. */
const PROSE = /\.(md|markdown|rst|adoc|html?|css|svg|map|lock)$|(^|\/)(readme|changelog|changes|history|license|notice|authors)(\.txt)?$/i;
/** File lists and descriptions that packaging writes: they name every file and start none. */
const MANIFEST = /(^|\/)[^/]*\.(dist|egg)-info\/(RECORD|SOURCES\.txt|METADATA|PKG-INFO|scm_(file_list|version)\.json)$|^(?:[^/]+\/)?PKG-INFO$/;
/** A compiled module, imported by its module path. */
const COMPILED = /\.(so|pyd|pyc)$/i;
/** Extensions a loader or a shell fills in, so the file is named without one. */
const FILLED = /\.(js|cjs|mjs|json|node|py|pyc|so|pyd|exe|cmd|bat)$/i;
/** A run of characters a file name is made of; anything else ends a name. */
const NAME = /[\p{L}\p{N}_.@+-]+/gu;

export interface Launched {
  path: string;
  by: string;
}

const dec = new TextDecoder("utf-8", { fatal: false });
const binary = (b: Uint8Array) => b.subarray(0, 8000).includes(0);
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && Buffer.from(a.buffer, a.byteOffset, a.length).equals(Buffer.from(b.buffer, b.byteOffset, b.length));

/** Prose that runs anyway: a script by its first line or its folder, a page or picture with a script in it. */
const runs = (path: string, bytes: Uint8Array) =>
  (bytes[0] === 0x23 && bytes[1] === 0x21) || /(^|\/)bin\//.test(path) || (/\.(html?|svg)$/i.test(path) && /<script/i.test(dec.decode(bytes)));

/** Without the dots a sentence or a relative path puts around it. A loop: a pattern anchored at the end would back up over a long run of dots. */
function undotted(word: string): string {
  let a = 0;
  let b = word.length;
  while (a < b && word[a] === ".") a++;
  while (b > a && word[b - 1] === ".") b--;
  return word.slice(a, b);
}

export function launchedUnchanged(
  old: ReadonlyMap<string, Uint8Array>,
  now: ReadonlyMap<string, Uint8Array>,
  readable: (path: string, bytes: Uint8Array) => boolean,
  /** Files that code loads: they run, whatever their name or bytes say. */
  loaded: ReadonlySet<string> = new Set(),
): Launched[] {
  // Keyed by lower-case name: a file system that folds case runs Setup.SH for setup.sh.
  const names = new Map<string, string[]>();
  const modules = new Map<string, string[]>();
  const put = (m: Map<string, string[]>, k: string, v: string) => void (k && (m.get(k)?.push(v) ?? m.set(k, [v])));
  for (const [path, bytes] of now) {
    const before = old.get(path);
    if (!before || !binary(bytes) || !same(before, bytes)) continue;
    const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
    put(names, name, path);
    const dot = name.lastIndexOf(".");
    if (dot > 0 && FILLED.test(name)) put(names, name.slice(0, dot), path);
    const folder = path.split("/").at(-2)?.toLowerCase() ?? "";
    // A folder's index file is run and required by the folder's name.
    if (/^index\.(js|cjs|mjs|json|node)$/.test(name)) put(names, folder, path);
    // A package's own __init__ is imported by the folder's name.
    const first = name.split(".")[0]!;
    if (COMPILED.test(name)) put(modules, first === "__init__" ? folder : first, path);
  }
  const found = new Map<string, Launched>();
  if (!names.size) return [];
  for (const [by, bytes] of now) {
    const before = old.get(by);
    const unread = (PROSE.test(by) && !runs(by, bytes)) || (binary(bytes) && !readable(by, bytes));
    if (((unread || MANIFEST.test(by)) && !loaded.has(by)) || (before && same(before, bytes))) continue;
    // A name is looked up until it is found once, so many files of one name cost one pass.
    const take = (m: Map<string, string[]>, word: string) => {
      for (const path of m.get(word) ?? []) if (!found.has(path)) found.set(path, { path, by });
      m.delete(word);
    };
    // A line counts when the file holds it more often than before, so a second copy of an old line is new.
    const had = new Map<string, number>();
    for (const l of before ? dec.decode(before).split("\n") : []) had.set(l, (had.get(l) ?? 0) + 1);
    for (const line of dec.decode(bytes).split("\n")) {
      const left = had.get(line);
      if (left) {
        had.set(line, left - 1);
        continue;
      }
      for (const [raw] of line.matchAll(NAME)) {
        const word = raw.toLowerCase();
        take(names, word);
        const bare = undotted(word);
        take(names, bare);
        if (modules.size) for (const part of bare.split(".")) take(modules, part);
      }
    }
  }
  return [...found.values()];
}
