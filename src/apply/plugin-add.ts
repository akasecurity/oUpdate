// `oupdate plugins add <plugin>@<marketplace>` (OUP-822): a plugin is read (one in its own repository at a full commit, one kept in the marketplace's
// folder as that folder is), and only then installed, from the bytes that were read: they are written as a pinned local marketplace of its own,
// Claude Code installs from that, and the installed folder's hash is compared with the read one. Only what is listed is accepted: the manifest's
// keys, the marketplace entry's keys, one spelling of each place a part is read from; anything else is refused by name. Run by hand only.
// Anything that stops the reading (no signed-in reader, no answer) installs nothing.

import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { chunkedReview } from "./chunked.ts";
import { killNow } from "./exec.ts";
import { gitSource } from "./extensions/claude.ts";
import { treeDiff, treeHash, unreadHold } from "./extensions/lane.ts";
import { hiddenIn, hiddenText } from "./hidden-text.ts";
import { head, TAIL } from "./plugin-prompt.ts";
import { below, fetchGit, frontmatterHidden, line, Refusal, strings, type AddDeps } from "./skill-add.ts";
import { readTreeAt, type TreeEntry } from "./tree.ts";
import { stripTerminal } from "../review.ts";

export interface PluginAddArgs {
  plugin: string;
  marketplace: string;
  /** The Claude Code config folder (CLAUDE_CONFIG_DIR). */
  config: string;
  stateDir: string;
}
export type PluginAddDeps = Pick<AddDeps, "exec" | "reader" | "out" | "now"> & {
  /** Calls `cb` with the signal's name on each SIGINT, SIGTERM or SIGHUP until the returned function is called; the process's own signals when absent. */
  onSignal?: (cb: (name: string) => void) => () => void;
  exit?: (code: number) => void;
};
export interface PluginRecord {
  plugin: string;
  marketplace: string;
  /** The Claude Code config folder it was installed in. */
  config: string;
  /** The pinned marketplace the plugin was installed from. */
  pinned: string;
  commit?: string;
  /** treeHash of what was read and installed. */
  tree: string;
  installPath: string;
  /** The pinned copy Claude Code loads the plugin from. */
  pinPath: string;
  at: string;
  reader: string;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RECORD = "plugins.json";
const FLAGS = "plugin-flags.json";
const CLAUDE_MS = 300_000;
const CTRL = /[\p{Cc}\u2028\u2029]/u;
/** The manifest's keys that are read. Any other key (a part's place, a dependency, a setting) is refused by name: fewer plugins are supported. */
const MANIFEST_KEYS = ["name", "version", "description", "author", "homepage", "repository", "license", "keywords"];
/** The marketplace entry's keys that are read; any other adds parts to the plugin that are not in its folder. */
const ENTRY_KEYS = ["name", "source", "version", "description", "author", "homepage", "repository", "license", "keywords", "category", "tags"];
/** Places Claude Code reads parts from, at the top of a plugin. Only the lowercase spelling is accepted: a disk that ignores case reads the others too. */
const PLACES = [".claude-plugin", "skills", "agents", "commands", "hooks", "bin", "output-styles", "monitors", "themes", "channels", ".mcp.json", ".lsp.json", "settings.json"];
const MANIFEST = ".claude-plugin/plugin.json";
const LOCKFILES = ["bun.lock", "bun.lockb", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"];
const PIN = "oupdate-pin-";
/** One pin for one plugin in one config folder: what an undo removes is only what its own run added. */
export const pinName = (config: string, plugin: string) => PIN + createHash("sha256").update(`${realFolder(config)}\0${plugin}`).digest("hex").slice(0, 12);
/** The folder's real path (a link or another spelling of it is the same folder); as given when it cannot be resolved. */
function realFolder(p: string): string {
  try {
    return realpathSync(resolve(p));
  } catch {
    return resolve(p);
  }
}
const sq = (x: string) => `'${x.replace(/'/g, "'\\''")}'`;
const rel = (p: string) => {
  const t = p.replace(/^\.\//, "").replace(/\/+$/, "");
  return t === "" || t === "." || (!t.startsWith("/") && !t.split("/").some((x) => x === ".." || x === ""));
};

export const PLUGINS_USAGE = "usage: oupdate plugins add <plugin>@<marketplace> [--into-config DIR] [--state-dir DIR]";

export function parsePluginsArgs(argv: string[], env: Record<string, string | undefined>, home: string): PluginAddArgs | undefined {
  const [verb, id, ...rest] = argv;
  if (verb !== "add" || !id || id.startsWith("-")) return undefined;
  const at = id.lastIndexOf("@");
  if (at <= 0 || at === id.length - 1) return undefined;
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, value] = [rest[i]!, rest[i + 1]];
    if ((flag !== "--into-config" && flag !== "--state-dir") || !value || value.startsWith("--")) return undefined;
    flags[flag] = value;
  }
  return {
    plugin: id.slice(0, at),
    marketplace: id.slice(at + 1),
    config: resolve(flags["--into-config"] ?? (env.CLAUDE_CONFIG_DIR || join(home, ".claude"))),
    stateDir: resolve(flags["--state-dir"] ?? join(home, ".oupdate")),
  };
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export function records(stateDir: string): PluginRecord[] {
  const path = join(stateDir, RECORD);
  if (!existsSync(path)) return [];
  const list = obj(readJson(path)).plugins;
  if (Array.isArray(list)) return list as PluginRecord[];
  throw new Refusal(`${path} cannot be read; fix it or remove it by hand`);
}
function writeRecord(stateDir: string, r: PluginRecord): void {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, RECORD);
  const next = `${path}.new-${process.pid}`;
  writeFileSync(next, JSON.stringify({ plugins: [...records(stateDir).filter((x) => !(x.plugin === r.plugin && x.config === r.config)), r] }, null, 2) + "\n");
  renameSync(next, path);
}

interface Flag {
  plugin: string;
  marketplace: string;
  tree: string;
  why: string;
  at: string;
  reader: string;
}
/** The FLAGs readers gave, by tree: a second run cannot turn one into an approval by asking again. A damaged store is an error, never "none": it would be written over. */
function flags(stateDir: string): Flag[] {
  const path = join(stateDir, FLAGS);
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return [];
  const list = obj(readJson(path)).flags;
  if (Array.isArray(list)) return list as Flag[];
  throw new Refusal(`${path} cannot be read; fix it or remove it by hand`);
}
function keepFlag(stateDir: string, f: Flag): void {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, FLAGS);
  const next = `${path}.new-${process.pid}`;
  writeFileSync(next, JSON.stringify({ flags: [...flags(stateDir).filter((x) => x.tree !== f.tree), f] }, null, 2) + "\n");
  renameSync(next, path);
}

/** Why a plugin tree is not one to read and install, or undefined. */
export function pluginRefused(files: Map<string, TreeEntry>, name: string): string | undefined {
  for (const [p, e] of files) {
    // Before any comparison of names: a disk can match a letter that lowercasing leaves alone (U+017F is an s), and no table of them is kept here.
    if (/[^\x00-\x7f]/.test(p)) return `${line(p.replace(/[^\x20-\x7e]/g, "?"))} is not plain ASCII: a name with another character is not read here`;
    if (CTRL.test(p)) return `a control character in a file name: ${line(p.replace(/[\p{Cc}\u2028\u2029]/gu, "?"))}`;
    if (e.kind === "link") return `${line(p)} is a link`;
  }
  // One spelling of each place: Claude Code on a disk that ignores case reads the other spellings, and nothing here would have looked at them.
  for (const p of [...files.keys()].sort()) {
    const top = p.split("/")[0]!;
    if (top !== "." && top !== top.toLowerCase() && PLACES.includes(top.toLowerCase())) return `${line(p)} is spelled like ${top.toLowerCase()}: only that spelling is read`;
    if (top === ".claude-plugin" && p !== ".claude-plugin" && p !== MANIFEST) return `${line(p)} is not read: in .claude-plugin only plugin.json is`;
  }
  const manifest = files.get(MANIFEST);
  if (manifest?.kind === "file") {
    let m: unknown;
    try {
      m = JSON.parse(new TextDecoder().decode(manifest.bytes));
    } catch {
      return `${MANIFEST} cannot be read as JSON`;
    }
    const extra = Object.keys(obj(m)).find((k) => !MANIFEST_KEYS.includes(k));
    if (extra !== undefined) return `the manifest carries ${line(extra)}: only ${MANIFEST_KEYS.join(", ")} are read here`;
  }
  // Claude Code installs packages when package.json and a lockfile are there; a disk that ignores case reads any spelling of them.
  const top = new Set([...files].filter(([p, e]) => e.kind === "file" && !p.includes("/")).map(([p]) => p.toLowerCase()));
  if (top.has("package.json") && LOCKFILES.some((f) => top.has(f)))
    return "it ships a lockfile: Claude Code would add a node_modules folder after the copy, and nobody read what is in it";
  const unread = unreadHold(new Map(), files);
  if (unread) return unread.detail;
  const hidden = hiddenText(files, name);
  if (hidden) return `hidden text in ${line(hidden.path)} line ${hidden.line} (${hidden.points}): characters you do not see and an agent reads`;
  // What an agent decodes, in every markdown and JSON file in any folder and any case: the places a part is read from are not guessed at.
  const mds = [...files].flatMap(([p, e]) => (e.kind === "file" && /\.(md|markdown|mdx)$/i.test(p) ? [{ path: p, text: new TextDecoder().decode(e.bytes) }] : []));
  const escaped = frontmatterHidden(files, name, mds);
  if (escaped) return escaped;
  for (const [p, e] of files) {
    if (e.kind !== "file" || !/\.jsonc?$/i.test(p)) continue;
    let v: unknown;
    try {
      v = JSON.parse(new TextDecoder().decode(e.bytes));
    } catch {
      continue;
    }
    const hit = hiddenIn(strings(v));
    if (hit) return `hidden text in ${line(p)} as a JSON file decodes it (${hit})`;
  }
  return undefined;
}

/** The plugin's files: at a full commit for a plugin in its own repository, else the marketplace's folder as it is (no commit is recorded for it). */
async function stage(d: PluginAddDeps, a: PluginAddArgs, entry: Record<string, unknown>, root: string, scratch: string): Promise<{ files: Map<string, TreeEntry>; commit?: string }> {
  const src = entry.source;
  let dir: string;
  let commit: string | undefined;
  if (typeof src === "string") {
    if (!rel(src)) throw new Refusal("the source path is outside its marketplace");
    // No git command is run in this folder: its own configuration (an fsmonitor or filter command) would run, so no commit is recorded for it.
    dir = below(root, src.replace(/^\.\//, "").replace(/\/+$/, "").replace(/^\.$/, "") || undefined, "the source path");
  } else {
    const g = src && typeof src === "object" ? gitSource(src as Record<string, unknown>) : undefined;
    if (!g) throw new Refusal(`a ${line(String(obj(src).source ?? "unnamed"))} source is not read here`);
    const got = await fetchGit(
      { exec: d.exec, reader: d.reader, out: d.out },
      { source: g.url, ...((g.sha ?? g.ref) !== undefined ? { ref: (g.sha ?? g.ref)! } : {}), ...(g.path !== undefined ? { path: g.path } : {}), into: "", stateDir: a.stateDir },
      scratch,
      "the plugin's folder",
    );
    dir = below(got.root, g.path, "the source path");
    commit = got.commit;
  }
  const tree = readTreeAt(dir, typeof src === "string" ? "checkout" : "candidate");
  if (!tree.ok) throw new Refusal(`the plugin could not be read: ${line(tree.why)}`);
  return { files: tree.files, ...(commit ? { commit } : {}) };
}

const quoted = (s: string) => JSON.stringify(s).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

async function read(id: string, files: Map<string, TreeEntry>, d: PluginAddDeps): Promise<{ verdict: "approve" | "flag" | "none"; why: string; said: string[] }> {
  let failure: string | undefined;
  let called = false;
  const reader = {
    name: d.reader.name,
    review: async (p: string, o?: Parameters<typeof d.reader.review>[1]) => {
      called = true;
      try {
        return await d.reader.review(p, o);
      } catch (e) {
        failure = e instanceof Error ? e.message : String(e);
        throw e;
      }
    },
  };
  d.out(`reading ${id}: ${[...files.values()].filter((e) => e.kind === "file").length} file(s), with ${d.reader.name}`);
  const res = await chunkedReview(reader, {
    title: "Plugin install review",
    label: id,
    upgrade: "(new) -> candidate",
    head: head(id),
    tail: TAIL,
    diff: `=== the plugin's name (status: added) ===\n+name: ${quoted(id)}\n${treeDiff(new Map(), files, "plugin")}`,
    diffLabel: "The plugin's files:",
    host: "oupdate",
    notify: async () => true,
    words: "said",
  });
  if (res.approved) return { verdict: "approve", why: "", said: [] };
  if (!called) return { verdict: "none", why: line(res.reason ?? ""), said: [] };
  if (res.noVerdict) return { verdict: "none", why: failure ? line(failure) : "", said: [] };
  const at = res.log.findLastIndex((l) => l.startsWith("┌─"));
  const lines = at < 0 ? [] : res.log.slice(at + 1).filter((l) => l.startsWith("│ ")).slice(0, 20).map((l) => stripTerminal(l.slice(2)));
  return { verdict: "flag", why: line(res.reason ?? "FLAG"), said: lines };
}

/** Writes the tree that was read as a local marketplace that holds that one plugin; modes are set outright, so the umask has no say. */
function writePin(dir: string, name: string, plugin: string, files: Map<string, TreeEntry>): void {
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
  writeFileSync(join(dir, ".claude-plugin", "marketplace.json"), JSON.stringify({ name, owner: { name: "oupdate" }, plugins: [{ name: plugin, source: `./${plugin}` }] }, null, 2) + "\n");
  const root = join(dir, plugin);
  mkdirSync(root, { recursive: true });
  const paths = [...files.keys()].filter((x) => x !== ".").sort();
  for (const p of paths) {
    const e = files.get(p)!;
    if (e.kind === "dir") mkdirSync(join(root, p), { recursive: true });
    else if (e.kind === "file") {
      mkdirSync(join(root, p, ".."), { recursive: true });
      writeFileSync(join(root, p), e.bytes);
    }
  }
  for (const p of [...paths.reverse(), "."]) {
    const e = files.get(p);
    if (e && e.kind !== "link") chmodSync(p === "." ? root : join(root, p), e.mode);
  }
}

export const realOnSignal = (cb: (name: string) => void) => {
  const names = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const on = new Map(names.map((n) => [n, () => cb(n)] as const));
  for (const [n, f] of on) process.on(n, f);
  return () => void on.forEach((f, n) => process.off(n, f));
};

/** The lock of one plugin in one config folder. */
export const lockPath = (config: string, plugin: string) => join(realFolder(config), "plugins", `.oupdate-add-${pinName(config, plugin)}.lock`);

export async function addPlugin(a: PluginAddArgs, d: PluginAddDeps): Promise<number> {
  const scratch = mkdtempSync(join(tmpdir(), "oupdate-plugin-"));
  const env = { CLAUDE_CONFIG_DIR: a.config };
  const claude = (argv: string[]) => d.exec(["claude", "plugin", ...argv], { env, timeoutMs: CLAUDE_MS, soft: true });
  const installedFile = join(a.config, "plugins", "installed_plugins.json");
  const knownFile = join(a.config, "plugins", "known_marketplaces.json");
  const pin = pinName(a.config, a.plugin);
  const pinDirOf = join(a.stateDir, "plugin-pins", pin);
  // A file that is not there is an empty list; one that is there and cannot be read is an error, never "nothing".
  const strict = (f: string): unknown => {
    if (!existsSync(f)) return {};
    try {
      return JSON.parse(readFileSync(f, "utf8"));
    } catch (e) {
      throw new Refusal(`${basename(f)} cannot be read (${line(e instanceof Error ? e.message : String(e))}): fix it or remove it by hand; ${f}`);
    }
  };
  const pluginIds = () => Object.keys(obj(obj(strict(installedFile)).plugins));
  const marketplaces = () => Object.keys(obj(strict(knownFile)));
  const lockDir = lockPath(a.config, a.plugin);
  // The commands that undo this run's work, each naming the config folder it acts on.
  const cmds = {
    uninstall: `CLAUDE_CONFIG_DIR=${sq(a.config)} claude plugin uninstall ${a.plugin}@${pin} --scope user`,
    remove: `CLAUDE_CONFIG_DIR=${sq(a.config)} claude plugin marketplace remove ${pin}`,
    folder: `chmod -R u+rwx ${sq(pinDirOf)}; rm -rf ${sq(pinDirOf)}`,
    lock: `rm -rf ${sq(lockDir)}`,
  };
  let locked = false;
  let pinned = false;
  let installed = false;
  let interrupted = 0;
  const stopSignal = (d.onSignal ?? realOnSignal)((name) => {
    // A terminal that goes away makes a shell pass on a second SIGHUP, and a service manager sends SIGTERM again: only a second SIGINT, a person's key, stops at once.
    if (name === "SIGINT" && interrupted > 0) {
      // Before the pin is made only the fetch or the reader runs, in its own process group: the terminal's Ctrl-C never reached it, and a reader left running is billed.
      if (!pinned) killNow();
      // The temporary folder holds only a copy of what was read, and nothing reads it once the pin is made.
      rmSync(scratch, { recursive: true, force: true });
      if (!pinned) {
        // Nothing was given to Claude Code: the lock is all there is, and it goes.
        if (locked) rmSync(lockDir, { recursive: true, force: true });
        d.out("stopped at once: nothing was added to Claude Code");
      } else d.out(`stopped at once: claude may still be installing ${a.plugin}@${pin}. Check with CLAUDE_CONFIG_DIR=${sq(a.config)} claude plugin list; remove with: ${cmds.uninstall}; ${cmds.remove}; ${cmds.folder}; ${cmds.lock}`);
      (d.exit ?? process.exit)(130);
    } else if (++interrupted === 1) d.out("interrupted: waiting for claude to finish, then the plugin is checked and, unrecorded, removed (press Ctrl-C again to stop at once)");
  });
  /** Makes a folder writable all the way down, so it can be removed. */
  const unlock = (dir: string) => {
    try {
      chmodSync(dir, 0o700);
      for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) unlock(join(dir, e.name));
    } catch {}
  };
  /** Removes what this run made, then reads Claude Code's files again: what is really left, as words and as commands. */
  const undo = async (): Promise<{ left: string[]; run: string[] }> => {
    const left: string[] = [];
    const run: string[] = [];
    const look = (f: string, list: () => string[]): string[] | undefined => {
      try {
        return list();
      } catch {
        left.push(`${basename(f)} could not be read, so what is left is not known`);
        run.push(cmds.uninstall, cmds.remove);
        return undefined;
      }
    };
    if (installed && look(installedFile, pluginIds)?.includes(`${a.plugin}@${pin}`)) await claude(["uninstall", `${a.plugin}@${pin}`, "--scope", "user"]);
    if (pinned && look(knownFile, marketplaces)?.includes(pin)) await claude(["marketplace", "remove", pin]);
    const ids = installed ? look(installedFile, pluginIds) : [];
    const mks = pinned ? look(knownFile, marketplaces) : [];
    if (ids?.includes(`${a.plugin}@${pin}`)) (left.push(`the plugin ${a.plugin}@${pin} is still installed`), run.push(cmds.uninstall));
    if (mks?.includes(pin)) (left.push(`the marketplace ${pin} is still added`), run.push(cmds.remove));
    if (pinned) {
      if (!left.length) {
        unlock(pinDirOf);
        try {
          rmSync(pinDirOf, { recursive: true, force: true });
        } catch {}
      }
      if (existsSync(pinDirOf)) (left.push(`its pinned copy is kept in ${pinDirOf}`), run.push(cmds.folder));
    }
    return { left: [...new Set(left)], run: [...new Set(run)] };
  };
  try {
    if (!NAME.test(a.plugin) || !NAME.test(a.marketplace)) throw new Refusal(`not a plugin or marketplace name: "${line(`${a.plugin}@${a.marketplace}`)}"`);
    const id = `${a.plugin}@${a.marketplace}`;
    // One run at a time for one plugin in one config folder, from the first check to the record: a made directory, which fails when it is there.
    if (!statSync(a.config, { throwIfNoEntry: false })?.isDirectory()) throw new Refusal(`the Claude Code config folder ${line(a.config)} does not exist (was --into-config mistyped?); nothing was made`);
    mkdirSync(join(realFolder(a.config), "plugins"), { recursive: true });
    try {
      mkdirSync(lockDir);
      locked = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      throw new Refusal(`another add of ${a.plugin} in this Claude Code config folder is running, or one was killed and left ${lockDir}; if none is running remove it: ${cmds.lock}`);
    }
    if (pluginIds().includes(id)) throw new Refusal(`${id} is already installed; updating is the update lane's, which reads it again`);
    // An earlier add of this command, in this config folder: its pin is the same one. It is never taken over: the person removes it first.
    if (pluginIds().includes(`${a.plugin}@${pin}`)) throw new Refusal(`${a.plugin}@${pin} is already installed; to replace it run: ${cmds.uninstall}; ${cmds.remove}; ${cmds.folder}`);
    if (marketplaces().includes(pin) || existsSync(pinDirOf)) throw new Refusal(`${pin} is left from an earlier add (its marketplace in Claude Code or its folder ${pinDirOf}); remove it first: ${cmds.remove}; ${cmds.folder}`);
    records(a.stateDir);
    const known = obj(obj(readJson(knownFile))[a.marketplace]);
    const root = typeof known.installLocation === "string" ? known.installLocation : undefined;
    if (!root || !lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Refusal(`the marketplace ${a.marketplace} is not known to this Claude Code (add it first); its folder was not found`);
    const catalog = readJson(join(root, ".claude-plugin", "marketplace.json"));
    const plugins = obj(catalog).plugins;
    const entry = Array.isArray(plugins) ? plugins.find((e) => obj(e).name === a.plugin) : undefined;
    if (!entry) throw new Refusal(`${a.marketplace} has no plugin ${line(a.plugin)}`);
    const extra = Object.keys(obj(entry)).find((k) => !ENTRY_KEYS.includes(k));
    if (extra !== undefined) throw new Refusal(`the marketplace entry carries ${line(extra)}: only ${ENTRY_KEYS.join(", ")} are read here, and a part added by the entry is not in the plugin's folder`);

    const { files, commit } = await stage(d, a, obj(entry), root, scratch);
    const why = pluginRefused(files, a.plugin);
    if (why) throw new Refusal(why);
    const hash = treeHash(files);

    const earlier = flags(a.stateDir).find((f) => f.tree === hash);
    if (earlier) throw new Refusal(`held by an earlier reading: ${earlier.why} (kept in ${join(a.stateDir, FLAGS)}; to have it read again, remove that entry)`);
    const res = await read(id, files, d);
    if (res.verdict === "none") throw new Refusal(`no reader gave a verdict, so it was not read${res.why ? `: ${res.why}` : ""}`);
    if (res.verdict === "flag") {
      for (const l of res.said) d.out(`  ${l}`);
      // The reader's own reason: its first line that is not the verdict word.
      const why2 = res.said.find((l) => l.trim() && !/^\W*FLAG\W*$/.test(l))?.trim().slice(0, 300) ?? res.why;
      try {
        keepFlag(a.stateDir, { plugin: a.plugin, marketplace: a.marketplace, tree: hash, why: why2, at: (d.now?.() ?? new Date()).toISOString(), reader: d.reader.name });
      } catch (e) {
        d.out(`the FLAG could not be kept (${line(e instanceof Error ? e.message : String(e))}): a later run reads it again`);
      }
      throw new Refusal(`held by the reader: ${res.why}`);
    }
    if (interrupted) throw new Refusal("interrupted");

    // Looked at again after the reading, which can take long: the pin folder is made with a mkdir that fails when it is there, and is this run's from then on.
    if (pluginIds().includes(id)) throw new Refusal(`${id} appeared while the plugin was read; it is left as it is`);
    if (pluginIds().includes(`${a.plugin}@${pin}`) || marketplaces().includes(pin)) throw new Refusal(`${pin} appeared while the plugin was read; it is left as it is`);
    mkdirSync(join(a.stateDir, "plugin-pins"), { recursive: true });
    mkdirSync(pinDirOf);
    pinned = true;
    writePin(pinDirOf, pin, a.plugin, files);
    const pinPath = join(pinDirOf, a.plugin);
    const pinTree = readTreeAt(pinPath);
    if (!pinTree.ok || treeHash(pinTree.files) !== hash) throw new Refusal("the pinned copy does not match what was read");
    const added = await claude(["marketplace", "add", pinDirOf, "--scope", "user"]);
    if (added.rc !== 0) throw new Refusal(`claude could not add the pinned copy: ${line(added.err.trim() || added.out.trim())}`);
    if (interrupted) throw new Refusal("interrupted");
    installed = true;
    const inst = await claude(["install", `${a.plugin}@${pin}`, "--scope", "user"]);
    if (interrupted) throw new Refusal("interrupted");
    if (inst.rc !== 0) throw new Refusal(`claude could not install it: ${line(inst.err.trim() || inst.out.trim())}`);
    const rec = obj(obj(readJson(installedFile)).plugins)[`${a.plugin}@${pin}`];
    const at = Array.isArray(rec) ? obj(rec.find((e) => obj(e).scope === "user")).installPath : undefined;
    const tree = typeof at === "string" ? readTreeAt(at, "installed") : undefined;
    if (!tree?.ok || treeHash(tree.files) !== hash) throw new Refusal(`the installed folder does not match what was read; files nobody read may be left in ${join(a.config, "plugins", "cache", pin)}`);
    // Claude Code loads the plugin from the pin, so it is read once more.
    const pinAfter = readTreeAt(pinPath);
    if (!pinAfter.ok || treeHash(pinAfter.files) !== hash) throw new Refusal("the pinned copy changed during the install");
    try {
      writeRecord(a.stateDir, { plugin: a.plugin, marketplace: a.marketplace, config: a.config, pinned: pin, ...(commit ? { commit } : {}), tree: hash, installPath: at as string, pinPath, at: (d.now?.() ?? new Date()).toISOString(), reader: d.reader.name });
    } catch (e) {
      throw new Refusal(`the record could not be written: ${e instanceof Error ? e.message : String(e)}`);
    }
    pinned = installed = false;
    d.out(`installed ${id} (tree ${hash}${commit ? `, commit ${commit}` : ""})`);
    for (const l of `${inst.out}\n${inst.err}`.split("\n")) if (/dependenc|will not load|warn/i.test(l)) d.out(`claude said: ${line(l)}`);
    d.out(`this plugin will not follow updates from its marketplace ${a.marketplace}: it is installed as ${a.plugin}@${pin}, from a copy of what was read`);
    d.out("what its hooks, servers and scripts fetch or run after install was not read; only the files in the plugin were");
    return 0;
  } catch (e) {
    const { left, run } = await undo().catch(() => ({ left: ["it could not be checked"], run: [cmds.uninstall, cmds.remove, cmds.folder] }));
    const base = e instanceof Error ? e.message : String(e);
    d.out(`not installed: ${base}${left.length ? `; NOT REMOVED: ${left.join("; ")}. To remove it run: ${run.join("; ")}` : ""}`);
    return 1;
  } finally {
    stopSignal();
    if (locked) rmSync(lockDir, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
}
