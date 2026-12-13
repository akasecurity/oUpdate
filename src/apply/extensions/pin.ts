// Pin-file extensions (apply.extensions["pi-pin"]): a seat whose launcher installs a pin "npm:<name>@<x.y.z>" at each launch, the pin
// sitting in a key of a JSON config file. oUpdate reviews the new version, writes a reviewed bundle, and only then bumps the pin:
//   1. the candidate is staged alone: an empty prefix whose package.json depends on exactly <name>@<version>, `npm install
//      --ignore-scripts` with the Pi package lane's flags, so the whole dependency tree is there and no install script ran;
//   2. its node_modules is diffed against the bundle of the pinned version (rebuilt with `npm ci --ignore-scripts` from that bundle,
//      or staged fresh when the bundle is missing, which then gets a bundle too) and reviewed like any other candidate, with the same
//      holds (install scripts, binding.gyp, prepare, a dependency from outside the registry, no resolved source), the same size
//      limits and the same FLAG memory;
//   3. on APPROVE the bundle is written whole, through a temp dir renamed into place, to
//      <stateDir>/reviewed/pi-package/<name>@<version>/ (see bundle.ts for the files and tree.sha256); a bundle is written once and never
//      replaced (the same tree is kept, another tree is a failure);
//   4. then the pin is bumped: a backup of the file is kept, only that key's value is rewritten (JSON parse and serialize, two-space
//      indent and a trailing newline; a file in any other form is refused), a file that changed since it was read is refused, and
//      afterWrite (an argv) runs; when it fails the backup is put back, the part is FAILED and the bundle stays.
// A pin whose current version has no bundle gets one even when it is current, so a seat has a bundle for the version in use.
// A dry run, or review off, writes nothing.

import { basename, dirname, join } from "node:path";
import { sha256Hex } from "../../waiver.ts";
import { treeSha256V1 } from "./bundle.ts";
import { REVIEW_TAIL } from "./pi.ts";
import { NAME_OK, installHookHold, originHold, registryLatest } from "./spec.ts";
import { extensionLane, linkEscapes, partText, rcText, type ExtensionAdapter, type ExtItem, type LaneEnv, type LaneResult, type Run, type Screen } from "./lane.ts";
import type { TreeEntry } from "../tree.ts";

export interface PiPinConfig {
  pins: { file: string; key: string; name?: string }[];
  /** false: report only. */
  review: boolean;
  /** An argv run after a pin is bumped (the command that applies it). */
  afterWrite?: string[];
}

export interface PiPinEnv extends LaneEnv {
  npm: string;
  registry: string;
}

interface PinItem extends ExtItem {
  pin: { file: string; key: string; name?: string };
  /** Why the value is no pin, when it is not. */
  bad?: string;
}

const PIN = /^npm:(.+)@(\d+\.\d+\.\d+)$/;
const enc = new TextEncoder();
const FLAGS = ["--ignore-scripts", "--legacy-peer-deps", "--no-audit", "--no-fund"];
/** What a bundle is installed with: legacy-peer-deps comes from the bundle's own .npmrc, so a consumer runs this argv and nothing else. */
const CI_FLAGS = ["--ignore-scripts", "--no-audit", "--no-fund"];
const NPMRC = "legacy-peer-deps=true\n";
const SEMVER = /^\d+\.\d+\.\d+$/;

const dotGet = (j: unknown, path: string): unknown => path.split(".").reduce<unknown>((a, k) => (a && typeof a === "object" ? (a as Record<string, unknown>)[k] : undefined), j);

const stageJson = (name: string, version: string) => JSON.stringify({ name: "pi-pin-bundle", private: true, version: "0.0.0", dependencies: { [name]: version } }) + "\n";

export function pinAdapter(cfg: PiPinConfig, o: { npm: string; registry: string; review: boolean }, env: PiPinEnv): ExtensionAdapter<PinItem, { root: string }> {
  const expand = (p: string) => (p.startsWith("~/") ? join(env.home, p.slice(2)) : p);
  const reviewedRoot = join(env.stateDir, "reviewed", "pi-package");
  const stageRoot = join(env.stateDir, "pi-pin-stage");
  const bundleDir = (name: string, version: string) => join(reviewedRoot, `${name}@${version}`);
  /** The hash of each pin file as last read or written by this run. */
  const fileHash = new Map<string, string>();
  /** The tree of each current pin staged this run, by name@version. */
  const baseTrees = new Map<string, Map<string, TreeEntry>>();
  const hashText = (t: string) => sha256Hex(enc.encode(t));

  /** Installs name@version alone into `stage` (emptied first) without scripts; a reason when it could not. */
  async function stageInto(run: Run, stage: string, name: string, version: string): Promise<string | undefined> {
    await run(["rm", "-rf", "--", stage]);
    const mk = await run(["mkdir", "-p", "--", stage]);
    if (mk.rc !== 0) return `could not make the stage: ${rcText(mk.rc)}`;
    try {
      await env.writeText(join(stage, "package.json"), stageJson(name, version));
    } catch {
      return "could not write the stage package.json";
    }
    const r = await run([o.npm, "install", "--prefix", stage, ...FLAGS]);
    if (r.rc !== 0) return `npm install ${rcText(r.rc)}${(r.err || r.out).trim() ? `: ${partText((r.err || r.out).trim().split("\n").at(-1)!)}` : ""}`;
    let got: unknown;
    try {
      got = JSON.parse((await env.readText(join(stage, "node_modules", name, "package.json"))) ?? "")?.version;
    } catch {}
    return got === version ? undefined : `staged ${partText(String(got ?? "nothing"))}, expected ${version}`;
  }

  /** Writes the bundle of name@version from a stage (its package.json and package-lock.json) and the tree hash: temp dir, then rename. */
  async function writeBundle(run: Run, name: string, version: string, stage: string, files: Map<string, TreeEntry>): Promise<string | undefined> {
    const pj = await env.readText(join(stage, "package.json")).catch(() => undefined);
    const lk = await env.readText(join(stage, "package-lock.json")).catch(() => undefined);
    if (pj === undefined || lk === undefined) return `could not read the staged ${pj === undefined ? "package.json" : "package-lock.json"}`;
    const final = bundleDir(name, version);
    const tmp = `${final}.tmp`;
    // A bundle is written once: pins may point at it, so it is never replaced. The same tree is kept as it is; another one is a failure.
    const want = `v1 ${treeSha256V1(files)}`;
    const have = await env.readText(join(final, "tree.sha256")).catch(() => undefined);
    if (have !== undefined) return have.trim() === want ? undefined : `${name}@${version} already has a bundle with another tree hash, not replaced`;
    if ((await run(["test", "-e", "--", final])).rc === 0) return `${name}@${version} has a bundle directory without a tree hash, not replaced`;
    const step = async (argv: string[]) => {
      const r = await run(argv);
      return r.rc === 0 ? undefined : `${argv[0]} ${rcText(r.rc)}${(r.err || r.out).trim() ? `: ${partText((r.err || r.out).trim().split("\n").at(-1)!)}` : ""}`;
    };
    let why = (await step(["rm", "-rf", "--", tmp])) ?? (await step(["mkdir", "-p", "--", tmp]));
    if (!why) {
      try {
        await env.writeText(join(tmp, "package.json"), pj);
        await env.writeText(join(tmp, "package-lock.json"), lk);
        await env.writeText(join(tmp, ".npmrc"), NPMRC);
        await env.writeText(join(tmp, "tree.sha256"), `${want}\n`);
      } catch (e) {
        why = `could not write the bundle files (${partText(e instanceof Error ? e.message : String(e))})`;
      }
    }
    why ??= (await step(["mkdir", "-p", "--", dirname(final)])) ?? (await step(["mv", "--", tmp, final]));
    return why;
  }

  /** The bump: only that key's value, only when the file is as it was read and in the form the rewrite keeps. */
  async function bump(root: string, p: PinItem, version: string, run: Run): Promise<{ why: string } | { ok: true }> {
    const file = basename(root);
    const cur = await env.readText(root).catch(() => undefined);
    if (cur === undefined || hashText(cur) !== fileHash.get(root)) return { why: `${file} changed since it was read, not rewritten` };
    let j: unknown;
    try {
      j = JSON.parse(cur);
    } catch {
      return { why: `${file} is not readable` };
    }
    if (JSON.stringify(j, null, 2) + "\n" !== cur) return { why: `${file} is not two-space JSON with a trailing newline, not rewritten` };
    const keys = p.pin.key.split(".");
    const parent = dotGet(j, keys.slice(0, -1).join("."));
    if (keys.length > 1 ? !parent || typeof parent !== "object" : false) return { why: `${file} has no ${p.pin.key}` };
    ((keys.length > 1 ? parent : j) as Record<string, unknown>)[keys.at(-1)!] = `npm:${p.id}@${version}`;
    const next = JSON.stringify(j, null, 2) + "\n";
    const backup = join(env.stateDir, "pin-backup", `${hashText(root).slice(0, 16)}-${file}`);
    try {
      await run(["mkdir", "-p", "--", dirname(backup)]);
      await env.writeText(backup, cur);
      await env.writeText(root, next);
    } catch (e) {
      return { why: `could not write ${file} (${partText(e instanceof Error ? e.message : String(e))})` };
    }
    fileHash.set(root, hashText(next));
    if (cfg.afterWrite) {
      const r = await run(cfg.afterWrite);
      if (r.rc !== 0) {
        let back = "pin put back";
        try {
          await env.writeText(root, cur);
          fileHash.set(root, hashText(cur));
        } catch {
          back = `${file} could not be put back: restore it from ${backup}`;
        }
        return { why: `afterWrite ${rcText(r.rc)}${(r.err || r.out).trim() ? `: ${partText((r.err || r.out).trim().split("\n").at(-1)!)}` : ""}, ${back}` };
      }
    }
    return { ok: true };
  }

  /** The holds a candidate gets, for a version that has no review to stand on: a bundle is no base for later reviews when it fails them. */
  const bundleHold = (files: Map<string, TreeEntry>): string | undefined => {
    const out = [...files.keys()].find((path) => linkEscapes(files, path));
    return out ? `symlink ${out} points outside the package` : (installHookHold(new Map(), files) ?? originHold(files, o.registry));
  };

  const nameWant = (pin: { name?: string }) => `npm:${pin.name ?? "<name>"}@x.y.z`;

  return {
    kind: "pi-package",
    eco: "pi-package",
    title: "pi pins",
    noun: "Pi package pin",
    word: "package",
    verdictFile: "pi-package-verdicts.json",
    stageDir: "pi-pin-stage",
    restartPart: "new pin applies at the next launch",
    cacheLayout: "",
    roots: [...new Set(cfg.pins.map((p) => p.file))],
    async inventory(root) {
      const text = await env.readText(root).catch(() => undefined);
      if (text === undefined) return { stop: { part: `no ${basename(root)}` } };
      let j: unknown;
      try {
        j = JSON.parse(text);
      } catch {
        return { stop: { fail: { token: "installed", text: `FAILED (${basename(root)} is not readable)` } } };
      }
      fileHash.set(root, hashText(text));
      const canonical = JSON.stringify(j, null, 2) + "\n" === text;
      const items: PinItem[] = [];
      for (const pin of cfg.pins.filter((x) => expand(x.file) === root)) {
        const v = dotGet(j, pin.key);
        const m = typeof v === "string" ? PIN.exec(v) : null;
        if (!canonical) items.push({ id: pin.key, version: "", installPath: root, pin, bad: `${pin.key} unknown (${basename(root)} is not two-space JSON with a trailing newline, so it is never rewritten)` });
        else if (m && NAME_OK.test(m[1]!) && (!pin.name || pin.name === m[1])) items.push({ id: m[1]!, version: m[2]!, installPath: root, pin });
        else items.push({ id: pin.key, version: "", installPath: root, pin, bad: `${pin.key} unknown (value is not ${nameWant(pin)})` });
      }
      return { items, skipped: 0, ctx: { root } };
    },
    async prepare(root, items, _ctx, h) {
      // A pin whose current version has no bundle gets one now, so a seat has a bundle for the version in use.
      if (!env.dryRun && !env.stopping() && o.review) {
        for (const p of items) {
          if (p.bad || (await env.readText(join(bundleDir(p.id, p.version), "tree.sha256")).catch(() => undefined)) !== undefined) continue;
          const stage = join(stageRoot, `${h.label}-${p.id}`.replace(/[^A-Za-z0-9._@-]/g, "_")) + ".old";
          const why = (await stageInto(h.run, stage, p.id, p.version)) ?? (await baseline(h.run, p, stage));
          await h.run(["rm", "-rf", "--", stage]);
          if (why) h.fail(`bundle:${p.id}`, `${p.id} FAILED (could not write the bundle of ${p.version}: ${why})`);
        }
      }
      const screen = (p: PinItem): Screen | undefined => (p.bad ? { unknown: p.bad } : undefined);
      return { screen };
    },
    async latest(p, _ctx, h) {
      const l = await registryLatest(h, [o.npm], p.id, p.version, o.registry);
      // A pin is x.y.z only (the next run reads nothing else): a prerelease or build version is never written.
      return l.kind === "npm" && !SEMVER.test(l.version) ? { kind: "unknown", why: "npm", failed: partText(`latest ${l.version} is not x.y.z`) } : l;
    },
    async stageNpm(_root, p, latest, stage, h) {
      const why = await stageInto(h.run, stage, latest.name, latest.version);
      return why ? { why } : { dir: join(stage, "node_modules") };
    },
    async oldTree(_root, p, stage, h) {
      const base = baseTrees.get(`${p.id}@${p.version}`);
      if (base) return { files: base };
      const b = bundleDir(p.id, p.version);
      const [pj, lk, th, rc] = await Promise.all(["package.json", "package-lock.json", "tree.sha256", ".npmrc"].map((f) => env.readText(join(b, f)).catch(() => undefined)));
      if (pj === undefined || lk === undefined || th === undefined || rc === undefined) {
        // No bundle (a run with review off never gets here): stage the pinned version fresh and give it one.
        const why = await stageInto(h.run, stage, p.id, p.version);
        if (why) return { why: `could not stage the pinned ${p.version}: ${why}` };
        const t = await env.readTree(join(stage, "node_modules"), "candidate");
        if (!t.ok) return { why: `could not read the staged ${p.version}: ${partText(t.why)}` };
        const hold = bundleHold(t.files);
        if (hold) return { why: `the pinned ${p.version} is held (${hold})` };
        const wb = await writeBundle(h.run, p.id, p.version, stage, t.files);
        if (wb) return { why: `could not write the bundle of ${p.version}: ${wb}` };
        baseTrees.set(`${p.id}@${p.version}`, t.files);
        return { files: t.files };
      }
      await h.run(["rm", "-rf", "--", stage]);
      const mk = await h.run(["mkdir", "-p", "--", stage]);
      if (mk.rc !== 0) return { why: `could not make the stage: ${rcText(mk.rc)}` };
      try {
        await env.writeText(join(stage, "package.json"), pj);
        await env.writeText(join(stage, "package-lock.json"), lk);
        await env.writeText(join(stage, ".npmrc"), rc);
      } catch {
        return { why: "could not write the bundle files to the stage" };
      }
      const r = await h.run([o.npm, "ci", "--prefix", stage, ...CI_FLAGS]);
      if (r.rc !== 0) return { why: `npm ci of the bundle of ${p.version} ${rcText(r.rc)}${(r.err || r.out).trim() ? `: ${partText((r.err || r.out).trim().split("\n").at(-1)!)}` : ""}` };
      const t = await env.readTree(join(stage, "node_modules"), "candidate");
      if (!t.ok) return { why: `could not read the rebuilt ${p.version}: ${partText(t.why)}` };
      const want = /^v1 ([0-9a-f]{64})\s*$/.exec(th)?.[1];
      if (!want) return { why: `the bundle of ${p.version} has no v1 tree hash` };
      if (treeSha256V1(t.files) !== want) return { why: `the bundle of ${p.version} does not rebuild to its tree hash` };
      baseTrees.set(`${p.id}@${p.version}`, t.files);
      return { files: t.files };
    },
    screenCandidate: (old, now) => installHookHold(old, now) ?? originHold(now, o.registry),
    rememberMismatch: false,
    async commit(root, p, latest, c) {
      const wb = await writeBundle(c.run, p.id, latest.version, c.stage, c.files);
      if (wb) return { why: `could not write the bundle: ${wb}` };
      return bump(root, p, latest.version, c.run);
    },
    updateArgv: () => ({ argv: [] }),
    uninstallArgv: () => ({ argv: [] }),
    recordFile: (root) => root,
    own: () => undefined,
    removable: async () => false,
    reviewText: (id, label, upgrade) => ({ head: `You are reviewing a pinned update of a Pi package for supply chain attack indicators.\n\nPackage: ${id} (pin file ${label})\nUpgrade: ${upgrade}\nA Pi package is loaded into the coding agent: its extensions run as code on the user's machine, and its skills, prompts and tools are instructions the agent follows. Below is every file of the package and of its dependencies that the update adds, removes or changes (the bundle of the pinned version -> candidate).`, tail: REVIEW_TAIL }),
  };

  async function baseline(run: Run, p: PinItem, stage: string): Promise<string | undefined> {
    const t = await env.readTree(join(stage, "node_modules"), "candidate");
    if (!t.ok) return `could not read the staged ${p.version}: ${partText(t.why)}`;
    const hold = bundleHold(t.files);
    if (hold) return `held (${hold})`;
    const why = await writeBundle(run, p.id, p.version, stage, t.files);
    if (!why) baseTrees.set(`${p.id}@${p.version}`, t.files);
    return why;
  }
}

/** The pin lane: one row per pin file, the failures, holds and bumps. */
export async function piPinLane(cfg: PiPinConfig, env: PiPinEnv): Promise<LaneResult> {
  return extensionLane(pinAdapter(cfg, { npm: env.npm, registry: env.registry, review: cfg.review }, env), env, { review: cfg.review });
}
