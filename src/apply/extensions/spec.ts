// The declarative extension spec and its interpreter: a tool whose extensions are listed in one JSON file and fetched from the
// npm registry is described as data (ExtensionSpec) and run by the generic lane (lane.ts) through specAdapter. No new
// dependency: the list entries are string entries read with one regex (named groups name and version), as in Renovate's regex manager.

import { basename, dirname, join, relative } from "node:path";
import { fromRegistry } from "../npm.ts";
import type { FreshKind } from "../freshness.ts";
import type { TreeEntry } from "../tree.ts";
import type { Waiver } from "../../waiver.ts";
import { logText, partText, rcText, verText, type Run, type Cmd, type ExtensionAdapter, type ExtItem, type ExtLatest, type LaneEnv, type Screen } from "./lane.ts";

/** An argv with {bin}, {root}, {name}, {version} and {source} filled in per item. */
export interface ArgvTemplate {
  argv: string[];
  env?: Record<string, string>;
  /** Run in this directory. */
  cwd?: string;
}

export interface ExtensionSpec {
  kind: FreshKind;
  eco: Waiver["eco"];
  title: string;
  noun: string;
  /** What the item is called inside a tree review. */
  word: string;
  verdictFile: string;
  stageDir: string;
  restartPart: string;
  /** The default roots (absolute, or ~/...; a trailing "*" segment lists the directories below it). */
  roots: string[];
  list: {
    /** The file holding the list, relative to the root. */
    file: string;
    /** A dot path to an array in that file. */
    path: string;
    /** A regex over each string entry (or the `source` of an object entry); named groups name and, optionally, version. */
    match: string;
  };
  /** One item's installed directory: {root} and {name} filled in. Its package.json .version is the installed version when the entry names none. */
  installPath: string;
  /** The directory the review, the hash check and the rollback cover. */
  tree: string;
  /** The directory copied into the stage before the candidate is installed over it. */
  stageCopy: string;
  registry: "npm";
  /** Every update installs the reviewed exact version ({version}); an entry that is a range or tag is never updated. */
  update: ArgvTemplate;
  /** Files of the stage (relative to the stageCopy dir) put in place before the tool installs, so its own install resolves the reviewed tree. */
  carry: string[];
  /** A key of the list file naming the npm command the tool uses (an array: the command and its arguments); npm on PATH when absent. */
  npmCommand?: string;
  /** After a rollback, hold the same candidate on the next run instead of installing it again. */
  rememberMismatch: boolean;
  uninstall: ArgvTemplate;
  /** The first file is the record the update changes; every one is kept before an update and put back on a rollback. Relative to the root. */
  record: string[];
  /** The reviewer's prompt: {id}, {label} and {upgrade} filled in. */
  review: { head: string; tail: string };
  cacheLayout: string;
}

export interface SpecOptions {
  roots: string[];
  /** The tool's binary, for {bin}. */
  bin: string;
  npm: string;
  /** The registry a tarball must come from. */
  registry: string;
}

export interface SpecItem extends ExtItem {
  source: string;
  /** exact: names an exact version; bare: names none; range: a range or a tag, never updated. */
  entry: "exact" | "bare" | "range";
}

export type SpecEnv = LaneEnv;

export const NAME_OK = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const EXACT = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;
/** The scripts npm runs on a registry install, and prepare (run for a git dependency, so a hold either way). */
const RUN_HOOKS = ["preinstall", "install", "postinstall", "prepare"];
const MANIFEST = /^(?:(?:@[^/]+\/)?[^/]+\/node_modules\/)*(?:@[^/]+\/)?[^/]+\/package\.json$/;
const dec = new TextDecoder();

/**
 * A reason to hold a candidate for an install script npm would run: a package of the tree whose manifest is new or changed
 * and has a preinstall, install or postinstall. An unchanged manifest is left alone (its files are the installed ones, or
 * show in the diff); a changed one can run changed files under the same script string.
 */
export function installHookHold(old: Map<string, TreeEntry>, now: Map<string, TreeEntry>, hooks: string[] = RUN_HOOKS): string | undefined {
  for (const path of [...now.keys()].sort()) {
    const e = now.get(path)!;
    // npm runs node-gyp rebuild for a package with a binding.gyp and no install script of its own.
    if (e.kind === "file" && path.endsWith("binding.gyp") && (path === "binding.gyp" || path.endsWith("/binding.gyp")) && now.get(`${path.slice(0, -"binding.gyp".length)}package.json`)?.kind === "file" && MANIFEST.test(`${path.slice(0, -"binding.gyp".length)}package.json`)) {
      const g = old.get(path);
      if (!(g?.kind === "file" && dec.decode(g.bytes) === dec.decode(e.bytes))) return `new or changed binding.gyp: ${partText(path)} (npm runs node-gyp rebuild)`;
    }
    if (e.kind !== "file" || !MANIFEST.test(path)) continue;
    const was = old.get(path);
    if (was?.kind === "file" && dec.decode(was.bytes) === dec.decode(e.bytes)) continue;
    // A new or changed manifest next to a binding.gyp: npm runs node-gyp rebuild, and the gyp actions can run this version's changed files.
    if (now.get(`${path.slice(0, -"package.json".length)}binding.gyp`)?.kind === "file") return `new or changed package.json next to a binding.gyp: ${partText(path)} (npm runs node-gyp rebuild)`;
    let scripts: unknown;
    try {
      const m = JSON.parse(dec.decode(e.bytes));
      if (m?.gypfile === true) return `new or changed gypfile: ${partText(path)} (npm runs node-gyp rebuild)`;
      scripts = m?.scripts;
    } catch {
      return `${partText(path)} is not readable`;
    }
    if (!scripts || typeof scripts !== "object") continue;
    for (const k of hooks) {
      const body = (scripts as Record<string, unknown>)[k];
      if (typeof body === "string") return `new or changed install script: ${partText(path)} ${k}: ${partText(body)}`; // a part of a digest row: no "; ", no newline
    }
  }
  return undefined;
}

/** A path in the hidden lockfile below a package's own node_modules: node_modules/<pkg>/node_modules/... */
const BUNDLED_KEY = /^node_modules\/(?:@[^/]+\/)?[^/]+\/node_modules\//;

/** A reason to hold a candidate whose dependencies do not all come from the registry: read from the lockfile npm keeps in node_modules. */
export function originHold(now: Map<string, TreeEntry>, registry: string): string | undefined {
  const e = now.get(".package-lock.json");
  if (e?.kind !== "file") return "no .package-lock.json in the staged tree to check where dependencies come from";
  let packages: Record<string, { resolved?: unknown; link?: unknown; inBundle?: unknown }>;
  try {
    packages = JSON.parse(dec.decode(e.bytes)).packages ?? {};
  } catch {
    return ".package-lock.json is not readable";
  }
  for (const key of Object.keys(packages).sort()) {
    if (key === "") continue;
    const v = packages[key] ?? {};
    if (v.link) return `${partText(key)} is a link, not a registry package`;
    // A copy bundled inside a registry package's own node_modules ships in that package's tarball (its files are in the reviewed tree): npm records no source for it.
    if (typeof v.resolved !== "string" && v.inBundle === true && BUNDLED_KEY.test(key)) continue;
    if (typeof v.resolved !== "string") return `${partText(key)} has no resolved source`;
    if (!fromRegistry(v.resolved, registry)) return `${partText(key)} resolved from ${partText(v.resolved)}, not the registry`;
  }
  return undefined;
}

const fill = (s: string, v: Record<string, string>) => s.replace(/\{(\w+)\}/g, (m, k) => v[k] ?? m);

/** What the npm registry offers for a package now: the newest version when it is newer than the current one, its tarball checked against the registry's origin. */
export async function registryLatest(h: { run: Run; log: (l: string) => void }, npm: string[], name: string, current: string, registry: string): Promise<ExtLatest> {
  const v = await h.run([...npm, "view", "--", name, "version"]);
  const got = v.rc === 0 ? v.out.trim().split("\n").at(-1)!.trim() : "";
  if (!EXACT.test(got)) {
    const why = `npm view ${v.rc === 0 ? "gave no version" : rcText(v.rc)}${v.rc !== 0 && (v.err || v.out).trim() ? `: ${logText((v.err || v.out).trim().split("\n").at(-1)!)}` : ""}`;
    h.log(`${name}: ${why}`);
    return { kind: "unknown", why: "npm", failed: partText(why) };
  }
  // An installed version Bun cannot order (a bare package's own package.json says anything) is not compared: an unknown part, never a throw that ends the lane.
  let order: number;
  try {
    order = Bun.semver.order(got, current);
  } catch {
    return { kind: "unknown", why: `installed version ${verText(current)} is not a semantic version, not compared` };
  }
  // A registry at or below the installed version is current: an update never moves a package back.
  if (order <= 0) return { kind: "npm", version: current, name: name, byVersion: true, own: false };
  const t = await h.run([...npm, "view", "--", `${name}@${got}`, "dist.tarball"]);
  const tarball = t.rc === 0 ? t.out.trim().split("\n")[0]! : "";
  if (!tarball || !fromRegistry(tarball, registry)) {
    h.log(`${name}@${got}: tarball ${partText(tarball || rcText(t.rc))} is not from ${registry}`);
    return { kind: "unknown", why: "npm", failed: "tarball is not from the registry" };
  }
  return { kind: "npm", version: got, name: name, byVersion: true, own: false };
}

/** The adapter a spec describes. */
export function specAdapter(spec: ExtensionSpec, o: SpecOptions, env: SpecEnv): ExtensionAdapter<SpecItem, { root: string }> {
  const re = new RegExp(spec.list.match);
  const treeDir = (root: string) => fill(spec.tree, { root });
  const recordFiles = (root: string) => spec.record.map((f) => join(root, f));

  /** The npm command the tool uses: the list file's own when it names one and is npm (never in a dry run: it is a command from a file), else npm. Anything else is not staged. */
  async function npmCmd(root: string): Promise<{ argv: string[] } | { unsupported: string }> {
    if (spec.npmCommand && !env.dryRun) {
      try {
        const v = JSON.parse((await env.readText(join(root, spec.list.file))) ?? "")?.[spec.npmCommand];
        if (Array.isArray(v) && v.length && v.every((x) => typeof x === "string" && x)) {
          return basename(v[0] as string) === "npm" ? { argv: v as string[] } : { unsupported: basename(v[0] as string) };
        }
      } catch {}
    }
    return { argv: [o.npm] };
  }

  /** The items a list file's text names; undefined when the text is not the expected shape. */
  async function read(text: string, root: string): Promise<SpecItem[] | undefined> {
    let j: unknown;
    try {
      j = JSON.parse(text);
    } catch {
      return undefined;
    }
    let at: unknown = j;
    for (const k of spec.list.path.split(".")) at = at && typeof at === "object" ? (at as Record<string, unknown>)[k] : undefined;
    if (at === undefined) return [];
    if (!Array.isArray(at)) return undefined;
    const out: SpecItem[] = [];
    const seen = new Set<string>();
    for (const e of at) {
      const src = typeof e === "string" ? e : e && typeof e === "object" && typeof (e as { source?: unknown }).source === "string" ? (e as { source: string }).source : undefined;
      const m = src === undefined ? null : re.exec(src);
      if (!src || !m?.groups?.name || seen.has(m.groups.name)) continue;
      const name = m.groups.name;
      seen.add(name);
      const entryVersion = m.groups.version;
      const entry: SpecItem["entry"] = !entryVersion ? "bare" : EXACT.test(entryVersion) ? "exact" : "range";
      const installPath = NAME_OK.test(name) ? fill(spec.installPath, { root, name }) : join(root, "invalid");
      let version = entry === "exact" ? entryVersion! : "";
      if (entry === "bare" && NAME_OK.test(name)) {
        try {
          const v = JSON.parse((await env.readText(join(installPath, "package.json"))) ?? "")?.version;
          if (typeof v === "string") version = v;
        } catch {}
      }
      out.push({ id: name, version, installPath, tree: treeDir(root), source: src, entry });
    }
    return out;
  }

  const cmd = (t: ArgvTemplate, root: string, p: SpecItem, version: string): Cmd => {
    const v = { bin: o.bin, root, name: p.id, version, source: p.source };
    return {
      argv: t.argv.map((a) => fill(a, v)),
      ...(t.env ? { env: Object.fromEntries(Object.entries(t.env).map(([k, x]) => [k, fill(x, v)])) } : {}),
      ...(t.cwd ? { cwd: fill(t.cwd, v) } : {}),
    };
  };

  return {
    kind: spec.kind,
    eco: spec.eco,
    title: spec.title,
    noun: spec.noun,
    word: spec.word,
    verdictFile: spec.verdictFile,
    stageDir: spec.stageDir,
    restartPart: spec.restartPart,
    cacheLayout: spec.cacheLayout,
    roots: o.roots,
    async inventory(root) {
      const text = await env.readText(join(root, spec.list.file)).catch(() => undefined);
      if (text === undefined) return { stop: { part: `no ${spec.list.file}` } };
      const items = await read(text, root);
      if (!items) return { stop: { fail: { token: "installed", text: `FAILED (${basename(spec.list.file)} is not readable)` } } };
      return { items, skipped: 0, ctx: { root } };
    },
    async prepare(_root, _items) {
      const screen = (p: SpecItem): Screen | undefined => {
        if (!NAME_OK.test(p.id)) return { unknown: `${partText(p.id)} unknown (unusual name, not handled)` };
        if (p.entry === "range") return { unknown: `${p.id} unknown (entry ${partText(p.source)} is a range or tag, not updated)` };
        if (!p.version) return { unknown: `${p.id} unknown (not installed)` };
        return undefined;
      };
      return { screen };
    },
    async latest(p, ctx, h) {
      const n = await npmCmd(ctx.root);
      if ("unsupported" in n) return { kind: "unknown", why: "npm", failed: partText(`${basename(o.bin)} uses ${n.unsupported}, not npm`) };
      return registryLatest(h, n.argv, p.id, p.version, o.registry);
    },
    updateArgv: (root, p, latest) => cmd(spec.update, root, p, latest && latest.kind !== "unknown" ? latest.version : p.version),
    uninstallArgv: (root, p) => cmd(spec.uninstall, root, p, p.version),
    recordFile: (root) => recordFiles(root)[0]!,
    alsoRecord: (root) => recordFiles(root).slice(1),
    async own(text, p, root) {
      return (await read(text, root))?.find((x) => x.id === p.id);
    },
    async removable(root, _p, path) {
      if (path !== treeDir(root)) return false;
      const [rr, rp] = await Promise.all([root, path].map((x) => env.realpath(x).catch(() => undefined)));
      // The tree is no symlink: its real path is the root's real path plus its own relative path.
      return !!rr && !!rp && rp === join(rr, relative(root, path));
    },
    screenCandidate: (old, now) => installHookHold(old, now) ?? originHold(now, o.registry),
    rememberMismatch: spec.rememberMismatch,
    async prepareUpdate(root, _p, stage) {
      const dst = fill(spec.stageCopy, { root });
      const texts: [string, string][] = [];
      for (const f of spec.carry) {
        const t = await env.readText(join(stage, f)).catch(() => undefined);
        if (t === undefined) return { why: `could not carry the reviewed ${f} to the ${basename(dst)} dir`, wrote: [] };
        texts.push([f, t]);
      }
      const wrote: string[] = [];
      for (const [f, t] of texts) {
        try {
          await env.writeText(join(dst, f), t);
          wrote.push(join(dst, f));
        } catch {
          // A write that failed left the old file whole (the file is written whole or not at all): only the finished writes are named.
          return { why: `could not write the reviewed ${f} to the ${basename(dst)} dir`, wrote };
        }
      }
      return undefined;
    },
    async stageNpm(root, p, latest, stage, h) {
      const n = await npmCmd(root);
      if ("unsupported" in n) return { why: partText(`${basename(o.bin)} uses ${n.unsupported}, not npm`) };
      await h.run(["rm", "-rf", "--", stage]);
      await h.run(["mkdir", "-p", "--", dirname(stage)]);
      const c = await h.run(["cp", "-Rp", "--", `${fill(spec.stageCopy, { root })}/.`, stage]);
      if (c.rc !== 0) return { why: `could not copy the installed packages: ${rcText(c.rc)}` };
      // Scripts are never run on the stage; the legacy peer setting is the tool's own, so the staged tree is the one it installs.
      const r = await h.run([...n.argv, "install", "--prefix", stage, "--ignore-scripts", "--legacy-peer-deps", "--no-audit", "--no-fund", "--", `${latest.name}@${latest.version}`]);
      if (r.rc !== 0) return { why: `npm install ${rcText(r.rc)}${(r.err || r.out).trim() ? `: ${partText((r.err || r.out).trim().split("\n").at(-1)!)}` : ""}` };
      const dir = join(stage, "node_modules");
      let got: unknown;
      try {
        got = JSON.parse((await env.readText(join(dir, latest.name, "package.json"))) ?? "")?.version;
      } catch {}
      if (got !== latest.version) return { why: `staged ${partText(String(got ?? "nothing"))}, expected ${latest.version}` };
      return { dir };
    },
    reviewText: (id, label, upgrade) => ({ head: fill(spec.review.head, { id, label, upgrade }), tail: spec.review.tail }),
  };
}
