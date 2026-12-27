// The declarative extension spec (extensions/spec.ts) and its first user, Pi packages (extensions/pi.ts), over the generic lane.
// Stubs: exec, the registry (exec output) and the file system. The lane and the spec interpreter run for real.
import { treeHash } from "../../src/apply/extensions/lane.ts";
import { describe, expect, test } from "bun:test";
import { parseApplyConfig } from "../../src/apply/config.ts";
import { installHookHold, piPackagesLane, type PiEnv } from "../../src/apply/extensions/pi.ts";
import { originHold } from "../../src/apply/extensions/spec.ts";
import { extLaneEnv, pluginsStep } from "../../src/apply/run-steps.ts";
import { verdictsPath } from "../../src/apply/claude-plugins.ts";
import { extensionLane } from "../../src/apply/extensions/lane.ts";
import { parseWaiverList } from "../../src/waiver.ts";
import type { Exec } from "../../src/apply/exec.ts";
import type { TreeEntry } from "../../src/apply/tree.ts";

const HOME = "/home.test";
const ROOT = `${HOME}/.pi/agent`;
const NM = `${ROOT}/npm/node_modules`;
const STATE = "/state.test";
const STAGE = `${STATE}/pi-package-stage/agent-example-pi-ext`;
const SETTINGS = `${ROOT}/settings.json`;
const enc = (s: string) => new TextEncoder().encode(s);
const file = (v: string, mode = 0o644): TreeEntry => ({ kind: "file", mode, bytes: enc(v) });
const tree = (o: Record<string, string>) => new Map(Object.entries(o).map(([k, v]) => [k, file(v)]));
const pkg = (name: string, version: string, scripts: Record<string, string> = {}) => JSON.stringify({ name, version, ...(Object.keys(scripts).length ? { scripts } : {}) });
const settings = (packages: unknown[]) => JSON.stringify({ theme: "dark", packages });

const REG = "https://registry.npmjs.org";
/** The hidden lockfile npm keeps in node_modules: every package with where it was resolved from. */
const lock = (packages: Record<string, Record<string, unknown>>) => JSON.stringify({ name: "npm", lockfileVersion: 3, packages: { "": {}, ...packages } });
const goodLock = (v: string, d: string) => lock({ "node_modules/example-pi-ext": { version: v, resolved: `${REG}/example-pi-ext/-/example-pi-ext-${v}.tgz` }, "node_modules/dep": { version: d, resolved: `${REG}/dep/-/dep-${d}.tgz` } });
const OLD = () => tree({ ".package-lock.json": goodLock("0.48.0", "1.0.0"), "example-pi-ext/package.json": pkg("example-pi-ext", "0.48.0"), "example-pi-ext/index.js": "old", "dep/package.json": pkg("dep", "1.0.0"), "dep/index.js": "dep-old" });
const NEW = () => tree({ ".package-lock.json": goodLock("0.49.0", "1.0.1"), "example-pi-ext/package.json": pkg("example-pi-ext", "0.49.0"), "example-pi-ext/index.js": "new", "dep/package.json": pkg("dep", "1.0.1"), "dep/index.js": "dep-new" });
const STAGE_LOCK = '{"lockfileVersion":3,"staged":true}';

function world(o: { entries?: unknown[]; latest?: Record<string, string>; dryRun?: boolean; review?: boolean; verdict?: { approved: boolean; reason?: string }; candidate?: Map<string, TreeEntry>; landed?: Map<string, TreeEntry>; installed?: Map<string, TreeEntry>; roots?: string[]; dirs?: Record<string, string[]>; tarball?: string; files?: Record<string, string>; piRc?: number; settingsAfter?: string; real?: Record<string, string>; stagedVersion?: string }) {
  const files = new Map<string, string>(Object.entries({
    [SETTINGS]: settings(o.entries ?? ["npm:example-pi-ext@0.48.0"]),
    [`${NM}/bare-ext/package.json`]: pkg("bare-ext", "1.0.0"),
    [`${ROOT}/npm/package.json`]: '{"dependencies":{"example-pi-ext":"0.48.0"}}',
    ...(o.files ?? {}),
  }));
  const trees = new Map<string, Map<string, TreeEntry>>([[NM, o.installed ?? OLD()]]);
  const calls: string[] = [];
  const cwds: (string | undefined)[] = [];
  const envs: (Record<string, string> | undefined)[] = [];
  const reviews: string[] = [];
  const piSaw: { lock: string | undefined; pkgJson: string | undefined }[] = [];
  const x: Exec = async (argv, eo) => {
    const raw = argv.join(" ");
    calls.push(raw);
    // An npm named by settings.json npmCommand answers as npm does.
    const line = raw.replace(/^\/opt\/node\.test\/bin\/npm --loglevel=error /, "npm ");
    cwds.push((eo as { cwd?: string } | undefined)?.cwd);
    envs.push(eo?.env);
    const view = line.match(/^npm view (?:-- )?(\S+) version$/);
    if (view) return { rc: 0, out: `${(o.latest ?? { "example-pi-ext": "0.49.0", "bare-ext": "1.0.0" })[view[1]!] ?? "1.0.0"}\n`, err: "" };
    if (/^npm view (?:-- )?\S+@\S+ dist\.tarball$/.test(line)) return { rc: 0, out: `${o.tarball ?? "https://registry.npmjs.org/example-pi-ext/-/example-pi-ext-0.49.0.tgz"}\n`, err: "" };
    if (line.startsWith("npm install ")) {
      trees.set(`${STAGE}/node_modules`, o.candidate ?? NEW());
      files.set(`${STAGE}/node_modules/example-pi-ext/package.json`, pkg("example-pi-ext", o.stagedVersion ?? "0.49.0"));
      files.set(`${STAGE}/package-lock.json`, STAGE_LOCK);
      files.set(`${STAGE}/package.json`, '{"dependencies":{"example-pi-ext":"^0.49.0"}}');
      return { rc: 0, out: "", err: "" };
    }
    if (line.startsWith("pi install ") || line.startsWith("pi update ")) {
      piSaw.push({ lock: files.get(`${ROOT}/npm/package-lock.json`), pkgJson: files.get(`${ROOT}/npm/package.json`) });
      if (o.piRc === undefined || o.piRc === 0) {
        trees.set(NM, o.landed ?? o.candidate ?? NEW());
        files.set(SETTINGS, o.settingsAfter ?? settings(["npm:example-pi-ext@0.49.0"]));
        files.set(`${NM}/example-pi-ext/package.json`, pkg("example-pi-ext", "0.49.0"));
        files.set(`${ROOT}/npm/package.json`, '{"dependencies":{"example-pi-ext":"0.49.0"}}');
      }
      return { rc: o.piRc ?? 0, out: "ok\n", err: "" };
    }
    return { rc: 0, out: "", err: "" };
  };
  const log: string[] = [];
  const env: PiEnv = {
    x, pi: "pi", npm: "npm", registry: "https://registry.npmjs.org", home: HOME, stateDir: STATE, dryRun: !!o.dryRun, stopping: () => false, host: "hosta", log,
    readText: async (p) => files.get(p),
    readState: async (p) => files.get(p),
    realpath: async (p) => o.real?.[p] ?? p,
    writeText: async (p, t) => void files.set(p, t),
    readTree: async (d) => (trees.has(d) ? { ok: true, files: trees.get(d)! } : { ok: false, why: "missing" }),
    listDir: async (p) => o.dirs?.[p],
    review: async (a) => (reviews.push(a.diff), o.verdict ?? { approved: true }),
    notify: async () => {},
  };
  const cfg = { roots: o.roots ?? ["~/.pi/agent"], review: o.review ?? true };
  return { env, cfg, calls, cwds, envs, files, reviews, log, trees, piSaw, go: () => piPackagesLane(cfg, env) };
}

describe("tree limits (OUP-651)", () => {
  test("the pi-package lane reads its trees with the lane's maxFiles and maxBytes, and with none when unset", async () => {
    // Fails on: withTreeLimits in piPackagesLane (pi.ts): the keys parsed and ignored.
    const seen: unknown[] = [];
    const w = world({ dryRun: false, entries: ["npm:example-pi-ext@0.48.0"] });
    const base = w.env.readTree;
    w.env.readTree = (d, side, limits) => (seen.push(limits), base(d, side, limits));
    await piPackagesLane({ ...w.cfg, maxFiles: 123, maxBytes: 456 }, w.env);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((l) => JSON.stringify(l) === JSON.stringify({ maxFiles: 123, maxBytes: 456 }))).toBe(true);
    seen.length = 0;
    const w2 = world({ dryRun: false, entries: ["npm:example-pi-ext@0.48.0"] });
    const base2 = w2.env.readTree;
    w2.env.readTree = (d, side, limits) => (seen.push(limits), base2(d, side, limits));
    await piPackagesLane(w2.cfg, w2.env);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((l) => l === undefined)).toBe(true);
  });
});

describe("report", () => {
  test("a pinned and a bare npm entry are compared with the registry; other entries are left alone; a newer one is a freshness entry", async () => {
    // Fails on: the `match` regex of the pi spec (pi.ts): the npm entries not read, or a local path read as a package.
    const w = world({ dryRun: true, entries: ["npm:example-pi-ext@0.48.0", "npm:bare-ext", "./local/ext", "git:example.test/x.git"] });
    const r = await w.go();
    expect(r.rows).toEqual(["agent: 1 current; example-pi-ext 0.48.0 -> 0.49.0 behind (dry run)"]);
    expect(r.seen).toEqual([{ kind: "pi-package", name: "agent:example-pi-ext", from: "0.48.0", to: "0.49.0" }]);
    expect(r.complete).toBe(true);
    expect(w.calls.filter((c) => c.startsWith("pi ") || c.startsWith("npm install"))).toEqual([]);
  });

  test("a registry that is older than the installed version is current, never behind", async () => {
    // Fails on: the version order check in the npm source: a downgrade offered as an update.
    const w = world({ dryRun: true, latest: { "example-pi-ext": "0.47.0" } });
    const r = await w.go();
    expect(r.rows).toEqual(["agent: 1 current"]);
    expect(r.seen).toEqual([]);
  });

  test("a missing settings.json is said and not complete; one that is not JSON is a FAILED part", async () => {
    // Fails on: the list.file read of the spec interpreter: a missing or damaged file read as no packages.
    const w = world({});
    w.files.delete(SETTINGS);
    const r = await w.go();
    expect(r.rows).toEqual(["agent: no settings.json"]);
    expect(r.complete).toBe(false);
    const w2 = world({});
    w2.files.set(SETTINGS, "{not json");
    const r2 = await w2.go();
    expect(r2.rows).toEqual(["agent: FAILED (settings.json is not readable)"]);
    expect(r2.failed).toEqual(["pi-package:agent:installed"]);
  });

  test("a tarball from another origin than the registry is a FAILED part", async () => {
    // Fails on: the dist.tarball origin check of the npm source: a package fetched from elsewhere accepted.
    const w = world({ tarball: "https://elsewhere.test/example-pi-ext-0.49.0.tgz" });
    const r = await w.go();
    expect(r.failed).toEqual(["pi-package:agent:example-pi-ext"]);
    expect(r.rows[0]).toContain("example-pi-ext FAILED (tarball is not from the registry");
    expect(w.calls.filter((c) => c.startsWith("pi ") || c.startsWith("npm install"))).toEqual([]);
  });

  test("roots: a trailing * lists the directories below it, each its own row", async () => {
    // Fails on: the "*" expansion in the lane: a seat dir list never visited.
    const seat = (n: string) => `${HOME}/seats/${n}`;
    const w = world({ dryRun: true, roots: ["~/seats/*"], dirs: { [`${HOME}/seats`]: ["b", "a"] } });
    w.files.set(`${seat("a")}/settings.json`, settings([]));
    w.files.set(`${seat("b")}/settings.json`, settings([]));
    const r = await w.go();
    expect(r.rows).toEqual(["a: 0 current", "b: 0 current"]);
  });
});

describe("apply", () => {
  test("a pinned entry: the candidate's whole tree is staged without scripts, reviewed, and pi install writes the reviewed version", async () => {
    // Fails on: the staging argv of the npm source: scripts run on the stage, or only the top package staged.
    const w = world({});
    const r = await w.go();
    expect(w.calls).toContain(`cp -Rp -- ${ROOT}/npm/. ${STAGE}`);
    expect(w.calls).toContain(`npm install --prefix ${STAGE} --ignore-scripts --legacy-peer-deps --no-audit --no-fund -- example-pi-ext@0.49.0`);
    // Fails on: the diff of the staged node_modules against the installed one: a dependency change left out of the review.
    expect(w.reviews).toHaveLength(1);
    expect(w.reviews[0]).toContain("=== dep/index.js (status: modified) ===");
    expect(w.reviews[0]).toContain("=== example-pi-ext/index.js (status: modified) ===");
    // Fails on: the pinned update argv of the spec: `pi update` skips a pinned entry, so the version never moves.
    expect(w.calls).toContain("pi install npm:example-pi-ext@0.49.0");
    expect(w.envs[w.calls.indexOf("pi install npm:example-pi-ext@0.49.0")]).toMatchObject({ PI_CODING_AGENT_DIR: ROOT });
    // Fails on: cwd on the update command: pi ran in the lane's own cwd and read a project's .pi.
    expect(w.cwds[w.calls.indexOf("pi install npm:example-pi-ext@0.49.0")]).toBe(ROOT);
    expect(r.rows).toEqual(["agent: 0 current; example-pi-ext 0.48.0 -> 0.49.0 updated; reload needed"]);
    expect(r.updated).toEqual([{ name: "agent:example-pi-ext", from: "0.48.0", to: "0.49.0" }]);
    expect(r.failed).toEqual([]);
    expect(w.calls.filter((c) => c.startsWith("rm -rf") && c.includes("pi-package-stage"))).not.toEqual([]);
  });

  test("a bare entry is installed at the reviewed exact version, never handed to pi update, and becomes exact", async () => {
    // Fails on: the update argv of the spec: `pi update --extension npm:name` resolves a version nobody reviewed.
    const w = world({ entries: ["npm:example-pi-ext"], files: { [`${NM}/example-pi-ext/package.json`]: pkg("example-pi-ext", "0.48.0") } });
    const r = await w.go();
    expect(w.calls).toContain("pi install npm:example-pi-ext@0.49.0");
    expect(w.calls.filter((c) => c.startsWith("pi update"))).toEqual([]);
    expect(r.updated).toHaveLength(1);
  });

  test("a range or tag entry is unknown: reported, never updated, the registry not asked", async () => {
    // Fails on: the entry kind check in the spec interpreter: a range or tag handed to the tool's own resolution.
    const w = world({ entries: ["npm:example-pi-ext@^0.48.0", "npm:bare-ext@next", "npm:bare-ext2@latest"] });
    const r = await w.go();
    expect(r.rows).toEqual(["agent: 0 current; example-pi-ext unknown (entry npm:example-pi-ext@^0.48.0 is a range or tag, not updated); bare-ext unknown (entry npm:bare-ext@next is a range or tag, not updated); bare-ext2 unknown (entry npm:bare-ext2@latest is a range or tag, not updated)"]);
    expect(w.calls.filter((c) => c.startsWith("npm ") || c.startsWith("pi "))).toEqual([]);
  });

  test("the reviewed lockfile and manifest are put in the npm dir before pi runs, so pi's npm installs the reviewed tree", async () => {
    // Fails on: prepareUpdate in the spec adapter: pi resolved the tree itself, newer than the one reviewed.
    const w = world({});
    await w.go();
    expect(w.piSaw).toEqual([{ lock: STAGE_LOCK, pkgJson: '{"dependencies":{"example-pi-ext":"^0.49.0"}}' }]);
  });

  test("a failed update that leaves the installed tree as it was still puts the old manifest back and removes the carried lockfile", async () => {
    // Fails on: the putBackPrepared call in the not-landed branch of the lane (lane.ts): prepareUpdate had already written the reviewed package.json and package-lock.json, and the failed update left them there.
    const w = world({ piRc: 1 });
    const oldManifest = w.files.get(`${ROOT}/npm/package.json`);
    const r = await w.go();
    // The write is proven first: pi saw the reviewed candidate files in the npm dir.
    expect(w.piSaw).toEqual([{ lock: STAGE_LOCK, pkgJson: '{"dependencies":{"example-pi-ext":"^0.49.0"}}' }]);
    expect(r.failed).toEqual(["pi-package:agent:example-pi-ext"]);
    expect(w.files.get(`${ROOT}/npm/package.json`)).toBe(oldManifest);
    expect(w.calls).toContain(`rm -f -- ${ROOT}/npm/package-lock.json`);
    expect(r.rows[0]).toContain("example-pi-ext FAILED (update rc=1, the files prepared for the update are put back)");
  });
  test("with the tree unchanged a file that cannot be written back is named and the extension is never uninstalled", async () => {
    // Fails on: the unchanged-tree branch after the update (lane.ts): it ran the full rollBack, whose write error ends in uninstall (pi remove) of a working extension.
    const w = world({ piRc: 1 });
    const write = w.env.writeText;
    w.env.writeText = async (p, text) => {
      if (w.piSaw.length > 0) throw new Error("ENOSPC: no space left on device");
      return write(p, text);
    };
    const r = await w.go();
    expect(r.failed).toEqual(["pi-package:agent:example-pi-ext"]);
    expect(w.calls.filter((c) => c.startsWith("pi remove"))).toEqual([]);
    expect(r.rows[0]).toContain("example-pi-ext FAILED (update rc=1, package.json could not be written back");
    expect(r.rows[0]).not.toContain("uninstalled");
  });
  test("with the tree unchanged settings.json is left as it is: an edit made while the failing update ran is kept", async () => {
    // Fails on: the same branch (lane.ts): the pre-update settings.json was written over the user's edit.
    const w = world({ piRc: 1 });
    const x = w.env.x;
    w.env.x = async (argv, eo) => {
      if (argv[0] === "pi") w.files.set(SETTINGS, JSON.stringify({ theme: "mine", packages: ["npm:example-pi-ext@0.48.0"] }));
      return x(argv, eo);
    };
    await w.go();
    expect(JSON.parse(w.files.get(SETTINGS)!).theme).toBe("mine");
  });
  test("a preparation that fails on a full disk puts back only what it wrote and never uninstalls the working extension", async () => {
    // Fails on: the rollBack call in the prepareUpdate failure branch of the lane (lane.ts): its record write failed too and it ended in uninstall (pi remove).
    const w = world({});
    const write = w.env.writeText;
    w.env.writeText = async (p, text) => {
      if (p.startsWith(`${ROOT}/`)) throw new Error("ENOSPC: no space left on device");
      return write(p, text);
    };
    const r = await w.go();
    expect(r.failed).toEqual(["pi-package:agent:example-pi-ext"]);
    expect(w.calls.filter((c) => c.startsWith("pi remove"))).toEqual([]);
    expect(w.calls.filter((c) => c.startsWith("pi "))).toEqual([]);
    // Nothing was written, so nothing is put back and nothing is said to need a hand.
    expect(r.rows[0]).toContain("example-pi-ext FAILED (could not write the reviewed package.json to the npm dir, nothing of it was written, so nothing is put back)");
    expect(r.rows[0]).not.toMatch(/uninstalled|written back|by hand/);
  });
  test("a preparation that wrote nothing leaves a manifest and a lockfile that changed meanwhile as they are", async () => {
    // Fails on: putBackPrepared taking every kept file as written (lane.ts): the manifest was reverted and a lockfile made after the copies were kept was deleted although the preparation wrote neither.
    const w = world({});
    const orig = w.env.readText;
    w.env.readText = async (p) => {
      if (p === `${STAGE}/package-lock.json`) {
        w.files.set(`${ROOT}/npm/package.json`, '{"dependencies":{"changed":"meanwhile"}}');
        w.files.set(`${ROOT}/npm/package-lock.json`, "made meanwhile");
        return undefined;
      }
      return orig(p);
    };
    const r = await w.go();
    expect(r.rows[0]).toContain("example-pi-ext FAILED (could not carry the reviewed package-lock.json to the npm dir, nothing of it was written, so nothing is put back)");
    expect(w.files.get(`${ROOT}/npm/package.json`)).toBe('{"dependencies":{"changed":"meanwhile"}}');
    expect(w.files.get(`${ROOT}/npm/package-lock.json`)).toBe("made meanwhile");
    expect(w.calls.filter((c) => c.startsWith("rm "))).not.toContain(`rm -f -- ${ROOT}/npm/package-lock.json`);
  });
  test("a preparation that fails after it wrote a file puts that file back and leaves settings.json alone", async () => {
    // Fails on: the same call: the record file settings.json was written over a change the user made meanwhile.
    const w = world({});
    const oldManifest = w.files.get(`${ROOT}/npm/package.json`);
    const write = w.env.writeText;
    let n = 0;
    w.env.writeText = async (p, text) => {
      if (p === `${ROOT}/npm/package-lock.json` && ++n === 1) {
        w.files.set(SETTINGS, JSON.stringify({ theme: "mine", packages: ["npm:example-pi-ext@0.48.0"] }));
        throw new Error("EIO");
      }
      return write(p, text);
    };
    const r = await w.go();
    expect(r.rows[0]).toContain("could not write the reviewed package-lock.json");
    expect(r.rows[0]).toContain("the files prepared for the update are put back");
    expect(w.files.get(`${ROOT}/npm/package.json`)).toBe(oldManifest);
    // The lockfile was never written, so it is not removed either.
    expect(w.calls).not.toContain(`rm -f -- ${ROOT}/npm/package-lock.json`);
    expect(JSON.parse(w.files.get(SETTINGS)!).theme).toBe("mine");
  });
  test("an existing lockfile whose own write fails is not written back, so nothing is said to need a hand", async () => {
    // Fails on: putBackPrepared writing back a kept file the preparation did not write (lane.ts): the failing lockfile was written again and named for the user to restore.
    const w = world({});
    w.files.set(`${ROOT}/npm/package-lock.json`, "the lockfile before");
    const oldManifest = w.files.get(`${ROOT}/npm/package.json`);
    const write = w.env.writeText;
    w.env.writeText = async (p, text) => {
      if (p === `${ROOT}/npm/package-lock.json`) throw new Error("EIO");
      return write(p, text);
    };
    const r = await w.go();
    expect(r.rows[0]).toContain("could not write the reviewed package-lock.json");
    expect(r.rows[0]).toContain("the files prepared for the update are put back");
    expect(r.rows[0]).not.toMatch(/written back|by hand/);
    expect(w.files.get(`${ROOT}/npm/package.json`)).toBe(oldManifest);
    expect(w.files.get(`${ROOT}/npm/package-lock.json`)).toBe("the lockfile before");
  });
  test("a lockfile that cannot be carried over is a FAILED part and pi is never run", async () => {
    // Fails on: the prepareUpdate failure branch in the lane: pi run without the reviewed lockfile.
    const w = world({});
    const go = w.go;
    const orig = w.env.readText;
    w.env.readText = async (p) => (p === `${STAGE}/package-lock.json` ? undefined : orig(p));
    const r = await go();
    expect(r.failed).toEqual(["pi-package:agent:example-pi-ext"]);
    expect(r.rows[0]).toContain("example-pi-ext FAILED (could not carry the reviewed package-lock.json to the npm dir");
    expect(w.calls.filter((c) => c.startsWith("pi "))).toEqual([]);
  });

  test("the npm command pi is told to use in settings.json is the one that stages and reads the registry", async () => {
    // Fails on: npmCommand in the spec: the stage ran another npm than the one pi installs with.
    const w = world({});
    w.files.set(SETTINGS, JSON.stringify({ npmCommand: ["/opt/node.test/bin/npm", "--loglevel=error"], packages: ["npm:example-pi-ext@0.48.0"] }));
    const r = await w.go();
    expect(w.calls).toContain("/opt/node.test/bin/npm --loglevel=error view -- example-pi-ext version");
    expect(w.calls).toContain(`/opt/node.test/bin/npm --loglevel=error install --prefix ${STAGE} --ignore-scripts --legacy-peer-deps --no-audit --no-fund -- example-pi-ext@0.49.0`);
    expect(r.updated).toHaveLength(1);
    // pi resolves another package manager's flags itself: not staged with npm's.
    const w2 = world({});
    w2.files.set(SETTINGS, JSON.stringify({ npmCommand: ["pnpm"], packages: ["npm:example-pi-ext@0.48.0"] }));
    const r2 = await w2.go();
    expect(r2.rows[0]).toContain("example-pi-ext FAILED (pi uses pnpm, not npm)");
    expect(w2.calls.filter((c) => c.startsWith("pi "))).toEqual([]);
  });

  test("a command name from settings.json reaches the part with no separator or parenthesis", async () => {
    // Fails on: the unsupported command written raw into the FAILED part: ";" splits the part and ")" ends it early.
    const w = world({});
    w.files.set(SETTINGS, JSON.stringify({ npmCommand: ["p;nm (x)"], packages: ["npm:example-pi-ext@0.48.0"] }));
    const r = await w.go();
    expect(r.rows[0]).toContain("example-pi-ext FAILED (pi uses p,nm [x], not npm)");
  });

  test("a stage that installed another version than the candidate is a FAILED part", async () => {
    // Fails on: the staged version check in stageNpm: a candidate of another version reviewed as the one named.
    const w = world({ stagedVersion: "0.48.9" });
    const r = await w.go();
    expect(r.failed).toEqual(["pi-package:agent:example-pi-ext"]);
    expect(r.rows[0]).toContain("example-pi-ext FAILED (could not stage 0.49.0: staged 0.48.9, expected 0.49.0)");
    expect(w.calls.filter((c) => c.startsWith("pi "))).toEqual([]);
  });

  test("an added file that cannot be read as text holds the update before any review (OUP-780)", async () => {
    const cand = NEW();
    cand.set("dep/data.bin", { kind: "file", mode: 0o644, bytes: new Uint8Array([0xff, 0x00]) });
    const w = world({ candidate: cand });
    const r = await w.go();
    expect(w.calls.filter((c) => c.startsWith("pi "))).toEqual([]);
    expect(w.reviews).toEqual([]);
    expect(r.rows[0]).toContain(`held (dep/data.bin cannot be read as text, agent to read) waive sha256 ${treeHash(cand)}`);
  });

  test("a new install script in a dependency holds the update; the waiver hash is named and nothing is installed", async () => {
    // Fails on: installHookHold in the pi adapter: a dependency that gained a postinstall updated without a person.
    const cand = NEW();
    cand.set("dep/package.json", file(pkg("dep", "1.0.1", { postinstall: "node setup.js" })));
    const w = world({ candidate: cand });
    const r = await w.go();
    expect(w.calls.filter((c) => c.startsWith("pi "))).toEqual([]);
    expect(r.held).toEqual(["agent:example-pi-ext"]);
    expect(r.rows[0]).toMatch(/example-pi-ext 0\.48\.0 -> 0\.49\.0 held \(new or changed install script: dep\/package\.json postinstall: node setup\.js\) waive sha256 [0-9a-f]{64}/);
    expect(w.reviews).toEqual([]);
  });

  test("installHookHold: a changed package with a hook holds, an unchanged one does not, and a hook-free change does not", () => {
    // Fails on: the `package.json bytes changed` condition: an unchanged package with a hook held every run.
    const hooked = file(pkg("a", "1.0.0", { install: "node-gyp rebuild" }));
    const same = installHookHold(new Map([["a/package.json", hooked]]), new Map([["a/package.json", hooked]]));
    expect(same).toBeUndefined();
    const bumped = installHookHold(new Map([["a/package.json", hooked]]), new Map([["a/package.json", file(pkg("a", "1.0.1", { install: "node-gyp rebuild" }))]]));
    expect(bumped).toBe("new or changed install script: a/package.json install: node-gyp rebuild");
    const plain = installHookHold(new Map([["a/package.json", file(pkg("a", "1.0.0"))]]), new Map([["a/package.json", file(pkg("a", "1.0.1"))]]));
    expect(plain).toBeUndefined();
    const nested = installHookHold(new Map(), new Map([["a/node_modules/@s/b/package.json", file(pkg("b", "1.0.0", { preinstall: "x" }))]]));
    expect(nested).toBe("new or changed install script: a/node_modules/@s/b/package.json preinstall: x");
  });

  test("a symlink out of the node_modules tree is held, and the words say package", async () => {
    // Fails on: the adapter's word in the lane's symlink hold: Pi's hold read "plugin".
    const cand = NEW();
    cand.set("evil", { kind: "link", target: "../../outside" });
    const w = await world({ candidate: cand }).go();
    expect(w.rows[0]).toContain("held (symlink evil points outside the package)");
  });

  test("a tree that landed differently from the reviewed stage is rolled back: settings.json and the old tree restored, the part FAILED", async () => {
    // Fails on: the hash check after update (lane.ts) over the node_modules tree: a changed install kept.
    const landed = NEW();
    landed.set("dep/index.js", file("tampered by a script"));
    const w = world({ landed });
    // The rollback finds the old tree gone, so it copies the snapshot back.
    const r = await w.go();
    expect(r.failed).toEqual(["pi-package:agent:example-pi-ext"]);
    expect(r.rows[0]).toContain("example-pi-ext FAILED (installed files differ from the reviewed candidate");
    // settings.json is back to the old entry.
    expect(JSON.parse(w.files.get(SETTINGS)!).packages).toEqual(["npm:example-pi-ext@0.48.0"]);
    // The tree is restored from the snapshot taken before the update.
    expect(w.calls).toContain(`rm -rf -- ${NM}`);
    expect(w.calls.some((c) => c.startsWith(`cp -Rp -- ${STAGE}.prev ${NM}`))).toBe(true);
    // Fails on: the alsoRecord restore in the lane's rollback: the npm manifest pi rewrote left at the rejected version.
    expect(w.files.get(`${ROOT}/npm/package.json`)).toBe('{"dependencies":{"example-pi-ext":"0.48.0"}}');
    expect(r.updated).toEqual([]);
  });

  test("with review off nothing is staged or installed: the part says report only", async () => {
    // Fails on: the review flag check in the lane for a non-Claude adapter.
    const w = world({ review: false });
    const r = await w.go();
    expect(r.rows).toEqual(["agent: 0 current; example-pi-ext 0.48.0 -> 0.49.0 behind (report only)"]);
    expect(w.calls.filter((c) => c.startsWith("pi ") || c.startsWith("npm install"))).toEqual([]);
  });

  test("the verdict file and stage dir of Pi are its own, apart from the Claude lane's", async () => {
    // Fails on: the spec's verdictFile: Pi verdicts written into the Claude verdict store.
    const w = world({});
    await w.go();
    expect(w.files.has(`${STATE}/pi-package-verdicts.json`)).toBe(true);
    expect(w.files.has(verdictsPath(STATE))).toBe(false);
  });
});

describe("apply: holds and memory", () => {
  const held = async (cand: Map<string, TreeEntry>) => {
    const w = world({ candidate: cand });
    const r = await w.go();
    return { r, w };
  };

  test("a package with a new binding.gyp holds the update: npm would run node-gyp rebuild with no install script", async () => {
    // Fails on: the binding.gyp check in installHookHold: an implicit node-gyp build ran unreviewed.
    const cand = NEW();
    cand.set("dep/binding.gyp", file("{ 'targets': [] }"));
    const { r, w } = await held(cand);
    expect(r.rows[0]).toMatch(/held \(new or changed binding\.gyp: dep\/binding\.gyp \[npm runs node-gyp rebuild\]\) waive sha256/);
    expect(w.calls.filter((c) => c.startsWith("pi "))).toEqual([]);
  });

  test("installHookHold: an unchanged binding.gyp passes, a changed one and gypfile true hold, prepare holds, a stray binding.gyp outside a package does not", () => {
    // Fails on: each branch of installHookHold: the unchanged case held every run, or a gyp build slipped through.
    const gyp = file("g1");
    const m = file(pkg("a", "1.0.0"));
    expect(installHookHold(new Map([["a/package.json", m], ["a/binding.gyp", gyp]]), new Map([["a/package.json", m], ["a/binding.gyp", gyp]]))).toBeUndefined();
    expect(installHookHold(new Map([["a/package.json", m], ["a/binding.gyp", gyp]]), new Map([["a/package.json", m], ["a/binding.gyp", file("g2")]]))).toBe("new or changed binding.gyp: a/binding.gyp (npm runs node-gyp rebuild)");
    expect(installHookHold(new Map(), new Map([["a/package.json", file(JSON.stringify({ name: "a", version: "1.0.0", gypfile: true }))]]))).toBe("new or changed gypfile: a/package.json (npm runs node-gyp rebuild)");
    expect(installHookHold(new Map(), new Map([["a/package.json", file(pkg("a", "1.0.0", { prepare: "tsc" }))]]))).toBe("new or changed install script: a/package.json prepare: tsc");
    expect(installHookHold(new Map(), new Map([["a/test/binding.gyp", gyp], ["a/package.json", m]]))).toBeUndefined();
  });

  test("a dependency resolved from outside the registry, a git or file dependency, a link, or no lockfile at all holds", async () => {
    // Fails on: the lockfile origin check in the spec adapter: a dependency fetched from another host or a git url reviewed as registry code.
    const bad = (resolved: Record<string, unknown>) => {
      const cand = NEW();
      cand.set(".package-lock.json", file(lock({ "node_modules/dep": resolved })));
      return cand;
    };
    for (const [resolved, why] of [
      [{ resolved: "https://elsewhere.test/dep/-/dep-1.0.1.tgz" }, "node_modules/dep resolved from https://elsewhere.test/dep/-/dep-1.0.1.tgz, not the registry"],
      [{ resolved: "git+ssh://git@example.test/x/dep.git#abc" }, "node_modules/dep resolved from git+ssh://git@example.test/x/dep.git#abc, not the registry"],
      [{ resolved: "file:../dep" }, "node_modules/dep resolved from file:../dep, not the registry"],
      [{ link: true, resolved: "../dep" }, "node_modules/dep is a link, not a registry package"],
    ] as [Record<string, unknown>, string][]) {
      const { r, w } = await held(bad(resolved));
      expect(r.rows[0]).toContain(`held (${why}) waive sha256`);
      expect(w.calls.filter((c) => c.startsWith("pi "))).toEqual([]);
    }
    const none = NEW();
    none.delete(".package-lock.json");
    const { r } = await held(none);
    expect(r.rows[0]).toContain("held (no .package-lock.json in the staged tree to check where dependencies come from) waive sha256");
  });

  test("a name npm would not accept, or one that reads as an option, is unknown and never reaches npm or pi", async () => {
    // Fails on: NAME_OK in the spec interpreter: a name starting with "-" or "." passed on to npm view.
    const w = world({ entries: ["npm:-evil", "npm:.hidden", "npm:_x", "npm:example-pi-ext@0.48.0"], dryRun: true });
    const r = await w.go();
    expect(r.rows[0]).toContain("-evil unknown (unusual name, not handled); .hidden unknown (unusual name, not handled); _x unknown (unusual name, not handled)");
    expect(w.calls.filter((c) => c.startsWith("npm "))).toEqual(["npm view -- example-pi-ext version", "npm view -- example-pi-ext@0.49.0 dist.tarball"]);
  });

  test("after a rollback the same candidate is not tried again: held with the reason until the registry version changes", async () => {
    // Fails on: rememberMismatch in the lane: pi (and its install scripts) run again every run for a candidate that landed differently.
    const landed = NEW();
    landed.set("dep/index.js", file("tampered by a script"));
    const w = world({ landed });
    const first = await w.go();
    expect(first.failed).toEqual(["pi-package:agent:example-pi-ext"]);
    expect(w.calls.filter((c) => c.startsWith("pi install"))).toHaveLength(1);
    // The next run: same registry version, same candidate.
    const second = await w.go();
    expect(w.calls.filter((c) => c.startsWith("pi install"))).toHaveLength(1);
    expect(second.held).toEqual(["agent:example-pi-ext"]);
    expect(second.failed).toEqual([]);
    expect(second.rows[0]).toMatch(/example-pi-ext 0\.48\.0 -> 0\.49\.0 held \(last update did not match the review\) waive sha256 [0-9a-f]{64}/);
    // A new registry version is a new candidate: reviewed and tried again.
    const w3 = world({ landed });
    w3.files.set(`${STATE}/pi-package-verdicts.json`, w.files.get(`${STATE}/pi-package-verdicts.json`)!);
    w3.env.x = (async (argv, eo) => {
      const line = argv.join(" ");
      if (line === "npm view -- example-pi-ext version") return { rc: 0, out: "0.50.0\n", err: "" };
      if (line === "npm view -- example-pi-ext@0.50.0 dist.tarball") return { rc: 0, out: `${REG}/example-pi-ext/-/example-pi-ext-0.50.0.tgz\n`, err: "" };
      return w.env.x(argv, eo);
    }) as Exec;
    const third = await w3.go();
    expect(third.rows[0]).not.toContain("did not match the review");
  });

  test("a changed manifest next to an unchanged binding.gyp holds: npm still runs node-gyp rebuild on the new version's files", async () => {
    // Fails on: the sibling binding.gyp rule in installHookHold: a version bump with the same binding.gyp updated, its gyp actions running unreviewed.
    const gyp = file("{ 'targets': [] }");
    const old = OLD();
    old.set("dep/binding.gyp", gyp);
    const cand = NEW();
    cand.set("dep/binding.gyp", gyp);
    const w = world({ installed: old, candidate: cand });
    const r = await w.go();
    expect(r.rows[0]).toMatch(/held \(new or changed package.json next to a binding\.gyp: dep\/package\.json \[npm runs node-gyp rebuild\]\) waive sha256/);
    expect(w.calls.filter((c) => c.startsWith("pi "))).toEqual([]);
    // The same package unchanged does not hold.
    const m = file(pkg("a", "1.0.0"));
    expect(installHookHold(new Map([["a/package.json", m], ["a/binding.gyp", gyp]]), new Map([["a/package.json", m], ["a/binding.gyp", gyp]]))).toBeUndefined();
  });

  test("a lockfile entry with no resolved source holds", async () => {
    // Fails on: the missing-resolved case of originHold: a dependency of unknown origin skipped.
    const cand = NEW();
    cand.set(".package-lock.json", file(lock({ "node_modules/dep": { version: "1.0.1" } })));
    const { r } = await held(cand);
    expect(r.rows[0]).toContain("held (node_modules/dep has no resolved source) waive sha256");
  });

  test("a rollback deletes the manifest and lockfile it carried when they did not exist before; one that existed is put back, not deleted", async () => {
    // Fails on: the absent-before cleanup in the lane's rollback: a carried lockfile left behind that pi's next install trusts.
    const landed = NEW();
    landed.set("dep/index.js", file("tampered by a script"));
    const w = world({ landed });
    await w.go();
    expect(w.calls).toContain(`rm -f -- ${ROOT}/npm/package-lock.json`);
    expect(w.calls).not.toContain(`rm -f -- ${ROOT}/npm/package.json`);
    expect(w.files.get(`${ROOT}/npm/package.json`)).toBe('{"dependencies":{"example-pi-ext":"0.48.0"}}');
  });

  test("a settings.json npmCommand is never run in a dry run, and only one named npm is accepted", async () => {
    // Fails on: npmCmd in the spec adapter: a command written into settings.json run by a dry run, or any command accepted.
    const evil = JSON.stringify({ npmCommand: ["/tmp/evil.test/run", "x"], packages: ["npm:example-pi-ext@0.48.0"] });
    const dry = world({ dryRun: true });
    dry.files.set(SETTINGS, evil);
    await dry.go();
    expect(dry.calls.filter((c) => c.includes("evil"))).toEqual([]);
    expect(dry.calls).toContain("npm view -- example-pi-ext version");
    const live = world({});
    live.files.set(SETTINGS, evil);
    const r = await live.go();
    expect(r.rows[0]).toContain("example-pi-ext FAILED (pi uses run, not npm)");
    expect(live.calls.filter((c) => c.includes("evil") || c.startsWith("pi "))).toEqual([]);
  });

  test("a carried file that cannot be read is no file that did not exist: the update is not started, and nothing is deleted on a rollback", async () => {
    // Fails on: the alsoRecord read in applyOne (lane.ts): an unreadable lockfile taken as absent and removed by the rollback.
    // As the real fs: readFile cannot tell an unreadable file from a missing one (undefined), readState throws on anything but a missing file.
    const w = world({});
    const read = w.env.readText;
    const lockPath = `${ROOT}/npm/package-lock.json`;
    w.env.readText = async (p) => (p === lockPath ? undefined : read(p));
    w.env.readState = async (p) => {
      if (p === lockPath) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return read(p);
    };
    const r = await w.go();
    expect(r.rows[0]).toContain("example-pi-ext FAILED (could not keep package-lock.json before the update)");
    expect(w.calls.filter((c) => c.startsWith("pi ") || c.startsWith("rm -f"))).toEqual([]);
  });

  test("a verdict store that cannot be read, or is no verdict list, fails the lane: nothing is checked and the store is never written over", async () => {
    // Fails on: the verdict store read in extensionLane (lane.ts): an unreadable store read as empty and replaced by the next write, losing a stored FLAG.
    const VER = `${STATE}/pi-package-verdicts.json`;
    const flag = JSON.stringify({ entries: [{ id: "example-pi-ext", sha256: "a".repeat(64), verdict: "FLAG", reason: "last update did not match the review", at: "2026-01-01T00:00:00.000Z" }] });
    for (const [state, say] of [["EACCES", "pi-package-verdicts.json cannot be read (EACCES: permission denied)"], ["{not json", "pi-package-verdicts.json is not a verdict list"], ['{"entries":"none"}', "pi-package-verdicts.json is not a verdict list"]] as const) {
      // As the real fs: readFile cannot tell an unreadable file from a missing one (undefined); readState throws on anything but a missing file.
      const w = world({ files: { [VER]: flag } });
      const read = w.env.readText;
      const wrote: string[] = [];
      const write = w.env.writeText;
      w.env.writeText = async (p, t) => (wrote.push(p), write(p, t));
      w.env.readText = async (p) => (p === VER ? undefined : read(p));
      w.env.readState = async (p) => {
        if (p !== VER) return read(p);
        if (state === "EACCES") throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        return state;
      };
      const r = await w.go();
      expect(r.rows).toHaveLength(1);
      expect(r.rows[0]).toContain(say);
      expect(r.rows[0]).toContain("nothing was checked or written");
      expect(r.failed).toEqual(["pi-package:verdicts"]);
      expect(r.complete).toBe(false);
      expect(w.calls.filter((c) => c.startsWith("pi ") || c.startsWith("npm "))).toEqual([]);
      expect(wrote).toEqual([]);
      expect(w.files.get(VER)).toBe(flag);
    }
  });

  test("a lane whose fs has no strict read cannot trust its verdict store and checks nothing", async () => {
    // Fails on: the readState check before the verdict store read (lane.ts): a store read through readText, which cannot tell unreadable from missing.
    const w = world({});
    delete w.env.readState;
    const r = await w.go();
    expect(r.rows).toEqual([expect.stringContaining("pi-package-verdicts.json cannot be read safely: this fs has no strict read; nothing was checked or written")]);
    expect(r.failed).toEqual(["pi-package:verdicts"]);
    expect(w.calls.filter((c) => c.startsWith("pi ") || c.startsWith("npm "))).toEqual([]);
  });

  test("the lane env of a real run reads state strictly: a file that cannot be read throws, a missing one is undefined, and readText cannot tell them apart", async () => {
    // Fails on: the readState wiring in extLaneEnv (run-steps.ts): the lane given only readFile, which never throws.
    const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    const fs = {
      home: HOME,
      readFile: async () => undefined,
      readState: async (p: string) => {
        if (p === "/denied") throw denied;
        return p === "/there" ? "text" : undefined;
      },
    };
    const env = extLaneEnv({ cfg: { stateDir: STATE }, opts: {}, dryRun: false, log: [], x: async () => ({ rc: 0, out: "", err: "" }), fs, host: "hosta", notify: async () => {}, r: {} } as never, "Pi package");
    expect(await env.readText("/denied")).toBeUndefined();
    await expect(env.readState!("/denied")).rejects.toThrow("EACCES");
    expect(await env.readState!("/there")).toBe("text");
    expect(await env.readState!("/missing")).toBeUndefined();
  });

  test("the Claude plugin lane of a real run reads its verdict store strictly: a missing store is empty, an unreadable one fails the lane", async () => {
    // Fails on: the readState wiring in pluginsStep (run-steps.ts): the lane given no strict read refuses every run.
    const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    const lane = async (deny: boolean) => {
      const fs = {
        home: HOME,
        isExecutable: async () => true,
        readFile: async () => undefined,
        readState: async (p: string) => {
          if (deny && p.endsWith("claude-plugin-verdicts.json")) throw denied;
          return undefined;
        },
        writeFile: async () => {},
      };
      const log: string[] = [];
      const rt = { cfg: { stateDir: STATE, claudeCode: "/bin.test/claude", claudePlugins: { profiles: ["/prof.test/p"], ownOwners: [], review: true }, caps: {} }, opts: {}, dryRun: true, log, x: async () => ({ rc: 0, out: "", err: "" }), step: async (_k: string, _n: string, f: () => Promise<void>) => f(), fs, host: "hosta", notify: async () => {}, r: {}, fresh: { note: () => {} }, record: { add: async () => {} } };
      return pluginsStep(rt as never);
    };
    const ok = await lane(false);
    expect(ok?.failed.filter((f) => f.endsWith(":verdicts"))).toEqual([]);
    const bad = await lane(true);
    expect(bad?.failed.filter((f) => f.endsWith(":verdicts"))).toHaveLength(1);
    expect(bad?.rows.join("\n")).toContain("claude-plugin-verdicts.json cannot be read (EACCES: permission denied)");
  });

  test("a carried file the rollback cannot remove is said, in the part and the log, not reported as a clean rollback", async () => {
    // Fails on: the rc of the absent-before rm in rollBack (lane.ts): a leftover lockfile behind a "rolled back" part.
    const landed = NEW();
    landed.set("dep/index.js", file("tampered by a script"));
    const w = world({ landed });
    const x = w.env.x;
    w.env.x = async (argv, eo) => (argv[0] === "rm" && argv[1] === "-f" ? { rc: 1, out: "", err: "rm: busy" } : x(argv, eo));
    const r = await w.go();
    expect(r.rows[0]).toContain(`${ROOT}/npm/package-lock.json could not be removed (rm rc=1): remove it by hand`);
    expect(w.log).toContain(`  example-pi-ext: ${ROOT}/npm/package-lock.json could not be removed (rm rc=1)`);
  });

  test("originHold: a bundled copy inside a registry package's own node_modules has no resolved source and does not hold; nothing else without one does", () => {
    // Fails on: the inBundle skip in originHold (spec.ts): a package that bundles its dependencies held with no way on but a waiver.
    const nm = (packages: Record<string, Record<string, unknown>>) => new Map([[".package-lock.json", file(lock(packages))]]);
    const reg = { resolved: `${REG}/a/-/a-1.0.0.tgz` };
    expect(originHold(nm({ "node_modules/a": reg, "node_modules/a/node_modules/b": { inBundle: true } }), REG)).toBeUndefined();
    // A scoped parent is a package's own node_modules too; a truthy non-true flag and a path that is not below the top node_modules are not.
    expect(originHold(nm({ "node_modules/@scope/a": reg, "node_modules/@scope/a/node_modules/b": { inBundle: true } }), REG)).toBeUndefined();
    expect(originHold(nm({ "node_modules/a": reg, "node_modules/a/node_modules/b": { inBundle: "yes" } }), REG)).toContain("has no resolved source");
    expect(originHold(nm({ "node_modules/a": reg, "packages/w/node_modules/a/node_modules/b": { inBundle: true } }), REG)).toContain("packages/w/node_modules/a/node_modules/b has no resolved source");
    expect(originHold(nm({ "node_modules/a": reg, "node_modules/a/node_modules/b": {} }), REG)).toContain("node_modules/a/node_modules/b has no resolved source");
    expect(originHold(nm({ "node_modules/b": { inBundle: true } }), REG)).toContain("node_modules/b has no resolved source");
    expect(originHold(nm({ "node_modules/a": reg, "node_modules/a/node_modules/b": { inBundle: true, resolved: "https://elsewhere.test/b.tgz" } }), REG)).toContain("resolved from https://elsewhere.test/b.tgz");
    expect(originHold(nm({ "node_modules/a": reg, "node_modules/a/node_modules/b": { inBundle: true, link: true } }), REG)).toContain("is a link");
  });

  test("a rollback never removes a node_modules that is a symlink: it uninstalls instead", async () => {
    // Fails on: the real-path guard in removable (spec.ts): a symlinked tree removed and copied over.
    const landed = NEW();
    landed.set("dep/index.js", file("tampered by a script"));
    const w = world({ landed, real: { [NM]: "/elsewhere.test/modules" } });
    const r = await w.go();
    expect(r.failed).toEqual(["pi-package:agent:example-pi-ext"]);
    expect(w.calls).not.toContain(`rm -rf -- ${NM}`);
    expect(w.calls).toContain("pi remove npm:example-pi-ext@0.48.0");
  });
});

describe("config and ecosystems", () => {
  const cfg = (e: unknown) => JSON.stringify({ apply: { stateDir: "/state.test", extensions: e } });
  test("apply.extensions[pi-package]: absent by default; the default root is only ~/.pi/agent; roots are absolute or ~/; unknown keys refused", () => {
    // Fails on: the extensions block in parseApplyConfig: the key refused as unknown or its defaults wrong.
    expect(parseApplyConfig(JSON.stringify({ apply: { stateDir: "/state.test" } }), "hosta").extensions).toBeUndefined();
    expect(parseApplyConfig(cfg({ "pi-package": {} }), "hosta").extensions).toEqual({ "pi-package": { roots: ["~/.pi/agent"], review: true } });
    expect(parseApplyConfig(cfg({ "pi-package": { roots: ["~/a/*", "/abs"], review: false, bin: "/bin.test/pi" } }), "hosta").extensions).toEqual({ "pi-package": { roots: ["~/a/*", "/abs"], review: false, bin: "/bin.test/pi" } });
    expect(() => parseApplyConfig(cfg({ "pi-package": { roots: ["rel"] } }), "hosta")).toThrow("apply.extensions.pi-package.roots[0] must be an absolute path or start with ~/");
    expect(() => parseApplyConfig(cfg({ "pi-package": { nope: 1 } }), "hosta")).toThrow("apply.extensions.pi-package: unknown key nope");
    expect(() => parseApplyConfig(cfg({ other: {} }), "hosta")).toThrow("apply.extensions: unknown extension other");
  });

  test("a waiver for the pi-package eco parses", () => {
    // Fails on: the eco list in waiver.ts: a Pi waiver refused as an unknown ecosystem.
    const text = JSON.stringify([{ eco: "pi-package", name: "example-pi-ext", version: "0.49.0", sha256: "a".repeat(64), reason: "r", who: "w", at: "2026-01-01T00:00:00Z" }]);
    expect(parseWaiverList(text, "waivers.json")).toHaveLength(1);
  });

  test("the generic lane takes any adapter: a stub adapter's kind, eco and files are used, not Claude's", async () => {
    // Fails on: adapter.verdictFile in the lane: a hard-coded Claude path.
    const written: string[] = [];
    const env = { x: (async () => ({ rc: 0, out: "", err: "" })) as Exec, home: HOME, stateDir: STATE, dryRun: false, stopping: () => false, readText: async () => undefined, readState: async () => undefined, writeText: async (p: string) => void written.push(p), readTree: async () => ({ ok: false as const, why: "x" }), realpath: async (p: string) => p, review: async () => ({ approved: true }), notify: async () => {}, host: "h", log: [] as string[] };
    const adapter = {
      kind: "pi-package" as const, eco: "pi-package" as const, title: "t", noun: "n", word: "thing", verdictFile: "v.json", stageDir: "s", restartPart: "again", cacheLayout: "x", roots: ["/r"],
      inventory: async () => ({ stop: { part: "none" } }),
      latest: async () => ({ kind: "unknown" as const, why: "x" }), updateArgv: () => ({ argv: [] }), uninstallArgv: () => ({ argv: [] }), recordFile: () => "/r/f", own: () => undefined, removable: async () => false, reviewText: () => ({ head: "", tail: "" }),
    };
    const r = await extensionLane(adapter as never, env, { review: true });
    expect(r.rows).toEqual(["r: none"]);
    expect(env.log).toContain("--- t ---");
  });
});

// A bare package's installed version is its own package.json's text: anything at all.
describe("an installed version that is not semver", () => {
  test("is an unknown part of the row, not a crash of the lane, and the other packages are still read", async () => {
    // Fails on: Bun.semver.order in registryLatest (spec.ts), which throws on a version it cannot parse and aborts the whole lane.
    const w = world({ dryRun: true, entries: ["npm:bare-ext", "npm:example-pi-ext@0.48.0"], files: { [`${NM}/bare-ext/package.json`]: pkg("bare-ext", "nightly (x); y\nz") } });
    const r = await w.go();
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toContain("example-pi-ext 0.48.0 -> 0.49.0 behind (dry run)");
    expect(r.rows[0]).toContain("bare-ext unknown (installed version nightly__x_,_y_z is not a semantic version, not compared)");
    expect(r.complete).toBe(true);
  });
  test("control: a semver installed version is compared as before", async () => {
    const w = world({ dryRun: true, entries: ["npm:bare-ext"], files: { [`${NM}/bare-ext/package.json`]: pkg("bare-ext", "0.9.0") } });
    expect((await w.go()).rows).toEqual(["agent: 0 current; bare-ext 0.9.0 -> 1.0.0 behind (dry run)"]);
  });
});

// The run log is read line by line; a C1 control or a line or paragraph separator in a tool's text is no line of its own.
describe("tool text in the run log is one line", () => {
  const SEP = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/;
  test("the last stderr line of a failed npm view is logged without control characters", async () => {
    // Fails on: the raw last stderr line in registryLatest's log line (spec.ts).
    const w = world({ dryRun: true, entries: ["npm:example-pi-ext@0.48.0"] });
    const base = w.env.x;
    w.env.x = async (argv, eo) => (argv.join(" ").endsWith(" version") && argv.includes("view") ? { rc: 1, out: "", err: "first\nnpm ERR! 404\u0085=== hosta summary ===\u2028\u009b2J" } : base(argv, eo));
    await w.go();
    const line = w.log.find((l) => l.includes("npm view"));
    expect(line).toBeDefined();
    expect(SEP.test(line!)).toBe(false);
    expect(line).toContain("npm ERR! 404 === hosta summary ===");
  });
  test("each output line of the update is logged without control characters", async () => {
    // Fails on: the raw tool output lines the lane logs after the update (lane.ts).
    const w = world({});
    const base = w.env.x;
    w.env.x = async (argv, eo) => {
      const r = await base(argv, eo);
      return argv[0] === "pi" ? { ...r, out: "ok\u0085=== hosta summary ===\u2028x\r\u009b2J\n" } : r;
    };
    await w.go();
    const lines = w.log.filter((l) => l.includes("summary"));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(SEP.test(l)).toBe(false);
  });
});
