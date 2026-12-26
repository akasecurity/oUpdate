// Pin-file extensions (extensions/pin.ts): a pin "npm:<name>@<x.y.z>" in a JSON config key is reviewed, written as a bundle, then bumped.
// Stubs: exec (npm, mv, mkdir, rm), the registry (exec output) and the file system. The lane and the adapter run for real.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { parseApplyConfig } from "../../src/apply/config.ts";
import { treeSha256V1 } from "../../src/apply/extensions/bundle.ts";
import { partText, treeHash } from "../../src/apply/extensions/lane.ts";
import { installHookHold, originHold } from "../../src/apply/extensions/spec.ts";
import { piPinLane, type PiPinConfig, type PiPinEnv } from "../../src/apply/extensions/pin.ts";
import { noteFreshness } from "../../src/apply/run-steps.ts";
import { renderDigest } from "../../src/host/digest.ts";
import type { Exec } from "../../src/apply/exec.ts";
import type { TreeEntry } from "../../src/apply/tree.ts";

const HOME = "/home.test";
const FILE = `${HOME}/launcher/pins.json`;
const STATE = "/state.test";
const STAGE = `${STATE}/pi-pin-stage/pins.json-example-ext`;
const OLDSTAGE = `${STAGE}.old`;
const BUNDLES = `${STATE}/reviewed/pi-package`;
const bundleName = (v: string) => `example-ext@${v}`;
const bundle = (v: string) => `${BUNDLES}/${bundleName(v)}`;
const backupOf = (path: string) => `${STATE}/pin-backup/${createHash("sha256").update(path).digest("hex").slice(0, 16)}-${path.split("/").at(-1)}`;
const BACKUP = backupOf(FILE);
const NPMRC = "legacy-peer-deps=true\n";
const REG = "https://registry.npmjs.org";
const enc = (s: string) => new TextEncoder().encode(s);
const file = (v: string, mode = 0o644): TreeEntry => ({ kind: "file", mode, bytes: enc(v) });
const tree = (o: Record<string, string>) => new Map(Object.entries(o).map(([k, v]) => [k, file(v)]));
const pkg = (name: string, version: string, scripts: Record<string, string> = {}) => JSON.stringify({ name, version, ...(Object.keys(scripts).length ? { scripts } : {}) });
const lock = (packages: Record<string, Record<string, unknown>>) => JSON.stringify({ name: "x", lockfileVersion: 3, packages: { "": {}, ...packages } });
const goodLock = (v: string) => lock({ "node_modules/example-ext": { version: v, resolved: `${REG}/example-ext/-/example-ext-${v}.tgz` } });
const treeOf = (v: string, extra: Record<string, string> = {}) => tree({ ".package-lock.json": goodLock(v), "example-ext/package.json": pkg("example-ext", v), "example-ext/index.js": `code ${v}`, ...extra });
const pinFile = (value: unknown, other: unknown = 1) => JSON.stringify({ pi: { package: value, other } }, null, 2) + "\n";
const OLD_PIN = "npm:example-ext@0.48.0";

function world(o: { limits?: { maxFiles?: number; maxBytes?: number }; text?: string; latest?: string; dryRun?: boolean; review?: boolean; verdict?: { approved: boolean; reason?: string }; trees?: Record<string, Map<string, TreeEntry>>; bundles?: string[]; afterWrite?: string[]; afterRc?: number; mvRc?: number; changeOnSecondRead?: boolean; pins?: { file: string; key: string; name?: string }[]; files?: Record<string, string>; installAs?: string; afterRcs?: number[]; freshTree?: Map<string, TreeEntry>; raceOnMv?: { hash: string; nest?: boolean }; linkTo?: string; omitPkg?: boolean; alive?: (pid: number) => boolean; failWrite?: string; afterMv?: "drop" | { hash: string } }) {
  const files = new Map<string, string>(Object.entries({ [FILE]: o.text ?? pinFile(OLD_PIN), ...(o.files ?? {}) }));
  const trees = new Map(Object.entries({ "0.48.0": treeOf("0.48.0"), "0.49.0": treeOf("0.49.0"), ...(o.trees ?? {}) }));
  const stageTrees = new Map<string, Map<string, TreeEntry>>();
  const calls: string[] = [];
  const writes: string[] = [];
  const reviews: string[] = [];
  const reads = new Map<string, number>();
  const bundleText = (v: string) => ({ pj: `{"bundle":"${v}","package":true}`, lk: `{"bundle":"${v}","lock":true}`, rc: NPMRC });
  // A bundle that already exists on disk for each listed version, with the hash of the tree for that version.
  for (const v of o.bundles ?? []) {
    files.set(`${bundle(v)}/package.json`, bundleText(v).pj);
    files.set(`${bundle(v)}/package-lock.json`, bundleText(v).lk);
    files.set(`${bundle(v)}/.npmrc`, NPMRC);
    files.set(`${bundle(v)}/tree.sha256`, `v1 ${treeSha256V1(trees.get(v)!)}\n`);
  }
  let raced = false;
  let afterCalls = 0;
  const x: Exec = async (argv, eo) => {
    const line = argv.join(" ");
    calls.push(line);
    void eo;
    const view = line.match(/^npm view -- (\S+) version$/);
    if (view) return { rc: 0, out: `${o.latest ?? "0.49.0"}\n`, err: "" };
    if (/^npm view -- \S+@\S+ dist\.tarball$/.test(line)) return { rc: 0, out: `${REG}/example-ext/-/example-ext-x.tgz\n`, err: "" };
    const inst = line.match(/^npm (install|ci) --prefix (\S+) /);
    if (inst) {
      const dir = inst[2]!;
      const deps = JSON.parse(files.get(`${dir}/package.json`) ?? "{}").dependencies as Record<string, string> | undefined;
      const v = deps?.["example-ext"] ?? (JSON.parse(files.get(`${dir}/package.json`) ?? "{}").bundle as string);
      stageTrees.set(`${dir}/node_modules`, (inst[1] === "install" && v === "0.49.0" && o.freshTree) || trees.get(v)!);
      if (!(o.omitPkg && inst[1] === "ci" && v === "0.49.0")) files.set(`${dir}/node_modules/example-ext/package.json`, pkg("example-ext", inst[1] === "install" && v === "0.49.0" ? (o.installAs ?? v) : v));
      if (inst[1] === "install") {
        files.set(`${dir}/package-lock.json`, `{"staged":"${v}"}`);
      }
      return { rc: 0, out: "", err: "" };
    }
    const rm = line.match(/^rm -rf -- (\S+)$/);
    if (rm && !rm[1]!.includes("pi-pin-stage")) {
      // Stage dirs are left in the fake file system so a test can read what was staged; every other path is removed.
      for (const k of [...files.keys()]) if (k === rm[1] || k.startsWith(`${rm[1]}/`)) files.delete(k);
      return { rc: 0, out: "", err: "" };
    }
    const exists = (p: string) => [...files.keys()].some((k) => k === p || k.startsWith(`${p}/`));
    const tst = line.match(/^test -e -- (\S+)$/);
    if (tst) return { rc: exists(tst[1]!) ? 0 : 1, out: "", err: "" };
    const mv = line.match(/^mv -- (\S+) (\S+)$/);
    if (mv && o.raceOnMv && !raced) {
      // Another run renamed its bundle into place between the existence check and this rename.
      raced = true;
      files.set(`${mv[2]}/tree.sha256`, `v1 ${o.raceOnMv.hash}\n`);
      if (o.raceOnMv.nest) {
        // BSD mv moves a directory into an existing one.
        const base = mv[1]!.split("/").at(-1)!;
        for (const k of [...files.keys()]) if (k.startsWith(`${mv[1]}/`)) (files.set(`${mv[2]}/${base}${k.slice(mv[1]!.length)}`, files.get(k)!), files.delete(k));
        return { rc: 0, out: "", err: "" };
      }
      return { rc: 1, out: "", err: "mv: target exists" };
    }
    if (mv) {
      if (o.mvRc) return { rc: o.mvRc, out: "", err: "boom" };
      // A real mv does not replace a directory that holds files: it moves into it or fails; either way the old content is not the new.
      if (exists(mv[2]!)) return { rc: 1, out: "", err: "mv: target exists" };
      for (const k of [...files.keys()]) if (k.startsWith(`${mv[1]}/`)) (files.set(`${mv[2]}${k.slice(mv[1]!.length)}`, files.get(k)!), files.delete(k));
      // Another run that shares the temp dir rewrites it while this rename lands: what is in place is not what was hashed.
      if (o.afterMv === "drop") files.delete(`${mv[2]}/tree.sha256`);
      else if (o.afterMv) files.set(`${mv[2]}/tree.sha256`, `v1 ${o.afterMv.hash}\n`);
      return { rc: 0, out: "", err: "" };
    }
    if (o.afterWrite && line === o.afterWrite.join(" ")) return { rc: o.afterRcs ? (o.afterRcs[afterCalls++] ?? 0) : (o.afterRc ?? 0), out: "", err: "hook failed" };
    return { rc: 0, out: "", err: "" };
  };
  const log: string[] = [];
  const env: PiPinEnv = {
    x, tmpId: () => "t1", npm: "npm", registry: REG, home: HOME, stateDir: STATE, dryRun: !!o.dryRun, stopping: () => false, host: "hosta", log,
    readText: async (p) => {
      reads.set(p, (reads.get(p) ?? 0) + 1);
      if (o.changeOnSecondRead && p === FILE && (reads.get(p) ?? 0) > 1) return pinFile(OLD_PIN, 2);
      return files.get(p);
    },
    readState: async (p) => files.get(p),
    listDir: async (d) => [...new Set([...files.keys()].filter((k) => k.startsWith(`${d}/`)).map((k) => k.slice(d.length + 1).split("/")[0]!))],
    ...(o.alive ? { alive: o.alive } : {}),
    realpath: async (p) => (o.linkTo && p === FILE ? o.linkTo : p),
    writeText: async (p, t) => {
      if (o.failWrite && p.endsWith(o.failWrite)) throw new Error("disk full");
      writes.push(p);
      files.set(p, t);
    },
    readTree: async (d) => (stageTrees.has(d) ? { ok: true, files: stageTrees.get(d)! } : { ok: false, why: "missing" }),
    review: async (a) => (reviews.push(a.diff), o.verdict ?? { approved: true }),
    notify: async () => {},
  };
  const seenLimits: unknown[] = [];
  const baseRead = env.readTree;
  env.readTree = (d, side, limits) => (seenLimits.push(limits), baseRead(d, side, limits));
  const cfg: PiPinConfig = { pins: o.pins ?? [{ file: "~/launcher/pins.json", key: "pi.package" }], review: o.review ?? true, ...(o.afterWrite ? { afterWrite: o.afterWrite } : {}), ...(o.limits ?? {}) };
  return { env, cfg, calls, writes, files, reviews, bundleText, seenLimits, go: () => piPinLane(cfg, env) };
}

describe("report", () => {
  test("a pin behind the registry is a freshness entry; in a dry run nothing is staged, written or bumped", async () => {
    // Fails on: the pin value match in the pin adapter (pin.ts): a pin not read, or a dry run that stages.
    const w = world({ dryRun: true });
    const r = await w.go();
    expect(r.rows).toEqual(["pins.json: 0 current; example-ext 0.48.0 -> 0.49.0 behind (dry run); would write bundle of example-ext@0.48.0"]);
    expect(r.seen).toEqual([{ kind: "pi-package", name: "pins.json:example-ext", from: "0.48.0", to: "0.49.0" }]);
    expect(w.writes).toEqual([]);
    expect(w.calls.filter((c) => /^(npm (install|ci)|mv|mkdir|rm)/.test(c))).toEqual([]);
  });

  test("a dry run says what the real run does with a pin's current version: would write its bundle, or the bundle is present; it writes nothing", async () => {
    // Fails on: prepare in the pin adapter (pin.ts), which says nothing in a dry run, so a current pin with no bundle left the pi pins section empty.
    const none = world({ dryRun: true, latest: "0.48.0" });
    const r = await none.go();
    expect(r.rows).toEqual(["pins.json: 1 current; would write bundle of example-ext@0.48.0"]);
    expect(none.writes).toEqual([]);
    expect(none.calls.filter((c) => /^(npm (install|ci)|mv|mkdir|rm)/.test(c))).toEqual([]);
    const has = world({ dryRun: true, latest: "0.48.0", bundles: ["0.48.0"] });
    expect((await has.go()).rows).toEqual(["pins.json: 1 current; example-ext@0.48.0 bundle present"]);
    expect(has.writes).toEqual([]);
    // Only the version in use counts: a bundle of another version is no bundle of this pin.
    expect((await world({ dryRun: true, latest: "0.48.0", bundles: ["0.49.0"] }).go()).rows).toEqual(["pins.json: 1 current; would write bundle of example-ext@0.48.0"]);
  });

  test("a dry run with review off, or a pin that is unknown, says nothing about a bundle: the real run writes none", async () => {
    // Fails on: the review and bad-pin conditions around the dry-run bundle rows in prepare (pin.ts).
    expect((await world({ dryRun: true, latest: "0.48.0", review: false }).go()).rows.join(" ")).not.toContain("bundle");
    const bad = await world({ text: pinFile("npm:example-ext@^0.48.0"), dryRun: true }).go();
    expect(bad.rows.join(" ")).not.toContain("bundle");
  });

  test("a value that is not exactly npm:<name>@x.y.z, a missing key and a name that differs from the configured one are unknown", async () => {
    // Fails on: the exact pin regex: a range, a tag, a bare name or a git source read as a pin and handed to npm.
    for (const v of ["npm:example-ext@^0.48.0", "npm:example-ext", "npm:example-ext@latest", "npm:example-ext@0.48", "npm:example-ext@0.48.0-beta.1", "git:example.test/x.git", 7]) {
      const w = world({ text: pinFile(v), dryRun: true });
      const r = await w.go();
      expect(r.rows[0]).toContain("pi.package unknown (value is not npm:<name>@x.y.z)");
      expect(w.calls.filter((c) => c.startsWith("npm "))).toEqual([]);
    }
    const missing = await world({ text: JSON.stringify({ pi: {} }, null, 2) + "\n", dryRun: true }).go();
    expect(missing.rows[0]).toContain("pi.package unknown (value is not npm:<name>@x.y.z)");
    const named = await world({ pins: [{ file: "~/launcher/pins.json", key: "pi.package", name: "other-ext" }], dryRun: true }).go();
    expect(named.rows[0]).toContain("pi.package unknown (value is not npm:other-ext@x.y.z)");
  });

  test("a missing pin file is said and not complete; a file that is not JSON is a FAILED part", async () => {
    // Fails on: the file read of the pin adapter: a missing or damaged file read as no pins.
    const w = world({});
    w.files.delete(FILE);
    const r = await w.go();
    expect(r.rows).toEqual(["pins.json: no pins.json"]);
    expect(r.complete).toBe(false);
    const w2 = world({ text: "{nope" });
    const r2 = await w2.go();
    expect(r2.rows).toEqual(["pins.json: FAILED (pins.json is not readable)"]);
    expect(r2.failed).toEqual(["pi-package:pins.json:installed"]);
  });
});

describe("apply", () => {
  const upgraded = async (o: Parameters<typeof world>[0] = {}) => {
    const w = world({ bundles: ["0.48.0"], ...o });
    const r = await w.go();
    return { w, r };
  };

  test("the candidate is staged alone: a package.json that depends on exactly name@version, installed without scripts; the old tree is rebuilt from its bundle with npm ci", async () => {
    // Fails on: the stage package.json and argv in the pin adapter: a range in the stage, or install scripts run on it.
    const { w } = await upgraded();
    expect(w.files.get(`${STAGE}/package.json`)).toBe('{"name":"pi-pin-bundle","private":true,"version":"0.0.0","dependencies":{"example-ext":"0.49.0"}}\n');
    expect(w.calls).toContain(`npm install --prefix ${STAGE} --ignore-scripts --legacy-peer-deps --no-audit --no-fund`);
    expect(w.files.get(`${OLDSTAGE}/package.json`)).toBe(w.bundleText("0.48.0").pj);
    expect(w.files.get(`${OLDSTAGE}/package-lock.json`)).toBe(w.bundleText("0.48.0").lk);
    expect(w.files.get(`${OLDSTAGE}/.npmrc`)).toBe(NPMRC);
    expect(w.calls).toContain(`npm ci --prefix ${OLDSTAGE} --ignore-scripts --no-audit --no-fund`);
  });

  test("on APPROVE the bundle is written whole: package.json, package-lock.json and tree.sha256 v1 of the candidate, through a temp dir renamed into place", async () => {
    // Fails on: the bundle write in the pin adapter: a bundle missing a file, or the wrong hash.
    const { w, r } = await upgraded();
    expect(w.reviews).toHaveLength(1);
    expect(w.reviews[0]).toContain("=== example-ext/index.js (status: modified) ===");
    const b = bundle("0.49.0");
    expect(w.files.get(`${b}/package.json`)).toBe('{"name":"pi-pin-bundle","private":true,"version":"0.0.0","dependencies":{"example-ext":"0.49.0"}}\n');
    expect(w.files.get(`${b}/package-lock.json`)).toBe('{"staged":"0.49.0"}');
    // The bundle is installed by plain `npm ci --ignore-scripts`: it carries the setting the lock was resolved with.
    expect(w.files.get(`${b}/.npmrc`)).toBe(NPMRC);
    const expected = createHash("sha256").update(["f - " + createHash("sha256").update("code 0.49.0").digest("hex") + " example-ext/index.js", "f - " + createHash("sha256").update(pkg("example-ext", "0.49.0")).digest("hex") + " example-ext/package.json"].join("\n")).digest("hex");
    expect(w.files.get(`${b}/tree.sha256`)).toBe(`v1 ${expected}\n`);
    // Atomic: written to a temp dir beside it, then renamed; nothing is left at the temp path.
    expect(w.calls).toContain(`mv -- ${b}.tmp.t1 ${b}`);
    expect([...w.files.keys()].filter((k) => k.startsWith(`${b}.tmp.t1`))).toEqual([]);
    expect(r.rows).toEqual(["pins.json: 0 current; example-ext 0.48.0 -> 0.49.0 updated; new pin applies at the next launch"]);
    expect(r.updated).toEqual([{ name: "pins.json:example-ext", from: "0.48.0", to: "0.49.0" }]);
  });

  test("the pin is bumped only after the bundle exists: a bundle that cannot be written leaves the pin alone and the part FAILED", async () => {
    // Fails on: the order in the pin adapter's commit: a pin bumped to a version no seat can install from a reviewed bundle.
    const { w, r } = await upgraded({ mvRc: 1 });
    expect(r.failed).toEqual(["pi-package:pins.json:example-ext"]);
    expect(r.rows[0]).toContain("example-ext FAILED (could not write the bundle: mv rc=1");
    expect(w.files.get(FILE)).toBe(pinFile(OLD_PIN));
    expect(w.writes).not.toContain(FILE);
  });

  test("the bump rewrites only that key's value, keeps two-space indent and the trailing newline, and keeps a backup", async () => {
    // Fails on: the rewrite in the pin adapter: other keys reformatted or lost, or no backup of the file as it was.
    const { w } = await upgraded();
    expect(w.files.get(FILE)).toBe(pinFile("npm:example-ext@0.49.0"));
    expect(w.files.get(BACKUP)).toBe(pinFile(OLD_PIN));
  });

  test("a file that changed since it was read is not rewritten: FAILED, the bundle kept", async () => {
    // Fails on: the hash compare before the write: a concurrent edit overwritten.
    const { w, r } = await upgraded({ changeOnSecondRead: true });
    expect(r.failed).toEqual(["pi-package:pins.json:example-ext"]);
    expect(r.rows[0]).toContain("example-ext FAILED (pins.json changed since it was read, not rewritten)");
    expect(w.writes).not.toContain(FILE);
    expect(w.files.has(`${bundle("0.49.0")}/tree.sha256`)).toBe(true);
  });

  test("a file that is not two-space JSON with a trailing newline is not rewritten", async () => {
    // Fails on: the canonical-form check: a hand-formatted file reformatted whole by the bump.
    // Read at inventory: nothing is staged, reviewed or bundled for a pin that cannot be rewritten.
    const { w, r } = await upgraded({ text: `{"pi":{"package":"${OLD_PIN}"}}` });
    expect(r.rows[0]).toContain("pi.package unknown (pins.json is not two-space JSON with a trailing newline, so it is never rewritten)");
    expect(w.writes).not.toContain(FILE);
    expect(w.calls.filter((c) => /^npm (install|ci)/.test(c))).toEqual([]);
  });

  test("afterWrite runs after the bump; when it fails the backup is restored, the part is FAILED and the bundle stays", async () => {
    // Fails on: the afterWrite rollback: a pin left bumped though the command that applies it failed.
    const ok = await upgraded({ afterWrite: ["/bin.test/apply-pins", "--now"], afterRc: 0 });
    // Fails on: running afterWrite before the bundle and the bump: the command applied a pin that was not there yet.
    expect(ok.w.calls).toContain("/bin.test/apply-pins --now");
    expect(ok.w.calls.indexOf("/bin.test/apply-pins --now")).toBeGreaterThan(ok.w.calls.indexOf(`mv -- ${bundle("0.49.0")}.tmp.t1 ${bundle("0.49.0")}`));
    expect(ok.w.files.get(FILE)).toBe(pinFile("npm:example-ext@0.49.0"));
    const bad = await upgraded({ afterWrite: ["/bin.test/apply-pins", "--now"], afterRc: 3 });
    expect(bad.r.failed).toEqual(["pi-package:pins.json:example-ext"]);
    expect(bad.r.rows[0]).toContain("example-ext FAILED (afterWrite rc=3: hook failed, pin put back)");
    expect(bad.w.files.get(FILE)).toBe(pinFile(OLD_PIN));
    expect(bad.w.files.has(`${bundle("0.49.0")}/tree.sha256`)).toBe(true);
    expect(bad.r.updated).toEqual([]);
  });

  test("a missing bundle for the current pin is staged and written, and the old tree comes from that stage, not a second install", async () => {
    // Fails on: the baseline in prepare: a seat on the pinned version with no reviewed bundle.
    const w = world({});
    const r = await w.go();
    expect(w.files.get(`${bundle("0.48.0")}/tree.sha256`)).toBe(`v1 ${treeSha256V1(treeOf("0.48.0"))}\n`);
    expect(w.calls.filter((c) => c.startsWith("npm ci"))).toEqual([]);
    expect(w.calls.filter((c) => c.startsWith("npm install --prefix")).length).toBe(2);
    expect(r.updated).toHaveLength(1);
  });

  test("a pin that is current still gets its bundle when it has none, with no review", async () => {
    // Fails on: writing the baseline only on a bump: the version in use never gets a bundle.
    const w = world({ latest: "0.48.0" });
    const r = await w.go();
    expect(r.rows).toEqual(["pins.json: 1 current"]);
    expect(w.files.has(`${bundle("0.48.0")}/tree.sha256`)).toBe(true);
    expect(w.reviews).toEqual([]);
    expect(w.files.get(FILE)).toBe(pinFile(OLD_PIN));
  });

  test("a bundle that does not rebuild to its own tree hash is a FAILED part: the old tree cannot be trusted as the review's base", async () => {
    // Fails on: the tree.sha256 check of the old stage: a drifted bundle reviewed against.
    const w = world({ bundles: ["0.48.0"] });
    w.files.set(`${bundle("0.48.0")}/tree.sha256`, `v1 ${"0".repeat(64)}\n`);
    const r = await w.go();
    expect(r.failed).toEqual(["pi-package:pins.json:example-ext"]);
    expect(r.rows[0]).toContain(`example-ext FAILED (the bundle of 0.48.0 does not rebuild to its tree hash; move ${bundle("0.48.0")} away and run again)`);
    expect(w.reviews).toEqual([]);
    expect(w.writes).not.toContain(FILE);
  });

  test("a new install script, a binding.gyp or a dependency from another host holds the bump, as in the pi package lane", async () => {
    // Fails on: the shared screenCandidate in the pin adapter: a pin bumped onto a package that runs code at install.
    const w = world({ bundles: ["0.48.0"], trees: { "0.49.0": treeOf("0.49.0", { "example-ext/package.json": pkg("example-ext", "0.49.0", { postinstall: "node x.js" }) }) } });
    const r = await w.go();
    expect(r.held).toEqual(["pins.json:example-ext"]);
    expect(r.rows[0]).toMatch(/held \(new or changed install script: example-ext\/package\.json postinstall: node x\.js\) waive sha256 [0-9a-f]{64}/);
    expect(w.writes).not.toContain(FILE);
    const w2 = world({ bundles: ["0.48.0"], trees: { "0.49.0": treeOf("0.49.0", { ".package-lock.json": lock({ "node_modules/example-ext": { resolved: "https://elsewhere.test/x.tgz" } }) }) } });
    const r2 = await w2.go();
    expect(r2.rows[0]).toContain("held (node_modules/example-ext resolved from https://elsewhere.test/x.tgz, not the registry) waive sha256");
  });

  test("a FLAG is remembered: the same candidate is held with the stored reason, not reviewed again", async () => {
    // Fails on: the verdict store in the lane for the pin adapter: a flagged candidate sent to the reviewer every run.
    const w = world({ bundles: ["0.48.0"], verdict: { approved: false, reason: "curl in index.js" } });
    const first = await w.go();
    expect(first.held).toEqual(["pins.json:example-ext"]);
    expect(w.reviews).toHaveLength(1);
    const second = await w.go();
    expect(w.reviews).toHaveLength(1);
    expect(second.rows[0]).toContain("held (review FLAG: curl in index.js)");
    expect(w.writes).not.toContain(FILE);
  });

  test("with review off nothing is staged, written or bumped", async () => {
    // Fails on: the review flag in the pin adapter's baseline: a bundle written on a report-only run.
    const w = world({ review: false });
    const r = await w.go();
    expect(r.rows).toEqual(["pins.json: 0 current; example-ext 0.48.0 -> 0.49.0 behind (report only)"]);
    expect(w.writes).toEqual([]);
  });
});

describe("review fixes", () => {
  const OTHER = `${HOME}/other/pins.json`;
  const twoFiles = { pins: [{ file: "~/launcher/pins.json", key: "pi.package" }, { file: "~/other/pins.json", key: "pi.package" }], files: { [OTHER]: pinFile(OLD_PIN, 2) } };

  test("two pin files on one package: the second commit keeps the bundle the first wrote and the first pin still has it", async () => {
    // Fails on: writeBundle replacing an existing bundle (rm -rf of the final dir): the bundle pin 1 points at deleted before a rename.
    const w = world({ bundles: ["0.48.0"], ...twoFiles });
    const r = await w.go();
    const b = bundle("0.49.0");
    expect(r.updated).toHaveLength(2);
    expect(w.files.get(FILE)).toBe(pinFile("npm:example-ext@0.49.0"));
    expect(w.files.get(OTHER)).toBe(pinFile("npm:example-ext@0.49.0", 2));
    expect(w.calls.filter((c) => c === `mv -- ${b}.tmp.t1 ${b}`)).toHaveLength(1);
    expect(w.calls).not.toContain(`rm -rf -- ${b}`);
    expect(w.files.get(`${b}/tree.sha256`)).toBe(`v1 ${treeSha256V1(treeOf("0.49.0"))}\n`);
  });

  test("a bundle that exists with another tree hash is never replaced: FAILED, the pin and the bundle untouched", async () => {
    // Fails on: the same-hash check in writeBundle: content changed under a pin that already points at the bundle.
    const w = world({ bundles: ["0.48.0", "0.49.0"] });
    w.files.set(`${bundle("0.49.0")}/tree.sha256`, `v1 ${"1".repeat(64)}\n`);
    const r = await w.go();
    expect(r.failed).toEqual(["pi-package:pins.json:example-ext"]);
    expect(r.rows[0]).toContain(`example-ext FAILED (could not stage 0.49.0: the bundle of 0.49.0 does not rebuild to its tree hash; move ${bundle("0.49.0")} away and run again)`);
    expect(w.files.get(`${bundle("0.49.0")}/tree.sha256`)).toBe(`v1 ${"1".repeat(64)}\n`);
    expect(w.files.get(FILE)).toBe(pinFile(OLD_PIN));
  });

  test("a bundle directory without a tree hash is not replaced either", async () => {
    // Fails on: the existence check before the rename: a half-made bundle moved over or into.
    const w = world({ bundles: ["0.48.0"] });
    w.files.set(`${bundle("0.49.0")}/package.json`, "{}");
    const r = await w.go();
    expect(r.rows[0]).toContain(`example-ext FAILED (could not write the bundle: example-ext@0.49.0 has a bundle directory without a tree hash, not replaced; move ${bundle("0.49.0")} away and run again)`);
    expect(w.files.get(FILE)).toBe(pinFile(OLD_PIN));
  });

  test("a latest that is not x.y.z is unknown and never written to a pin", async () => {
    // Fails on: the x.y.z check on latest in the pin adapter: a pin of npm:name@0.49.0-beta.1 that the next run reads as no pin.
    for (const latest of ["0.49.0-beta.1", "0.49.0+build.5"]) {
      const w = world({ bundles: ["0.48.0"], latest });
      const r = await w.go();
      expect(r.rows[0]).toContain(`latest ${latest} is not x.y.z`);
      expect(w.files.get(FILE)).toBe(pinFile(OLD_PIN));
      expect(w.calls.filter((c) => /^npm install/.test(c))).toEqual([]);
    }
  });

  test("two pin files with the same name keep separate backups", async () => {
    // Fails on: the backup path: the second file's backup written over the first's.
    const w = world({ bundles: ["0.48.0"], ...twoFiles });
    await w.go();
    expect(backupOf(FILE)).not.toBe(backupOf(OTHER));
    expect(w.files.get(backupOf(FILE))).toBe(pinFile(OLD_PIN));
    expect(w.files.get(backupOf(OTHER))).toBe(pinFile(OLD_PIN, 2));
  });

  test("two pins in one file are both bumped: the second rewrite starts from the first's result", async () => {
    // Fails on: the file hash kept after a bump: the second key refused as changed since it was read.
    const text = JSON.stringify({ pi: { package: OLD_PIN, second: OLD_PIN } }, null, 2) + "\n";
    const w = world({ bundles: ["0.48.0"], text, pins: [{ file: "~/launcher/pins.json", key: "pi.package" }, { file: "~/launcher/pins.json", key: "pi.second" }] });
    const r = await w.go();
    expect(r.updated).toHaveLength(2);
    expect(w.files.get(FILE)).toBe(JSON.stringify({ pi: { package: "npm:example-ext@0.49.0", second: "npm:example-ext@0.49.0" } }, null, 2) + "\n");
  });

  test("a name npm would read as a path, a flag or a URL is no pin", async () => {
    // Fails on: NAME_OK in the pin adapter's inventory: a hostile value in the file handed to npm as a spec.
    for (const v of ["npm:../evil@1.0.0", "npm:-g@1.0.0", "npm:Bad Name@1.0.0", "npm:git+https://x.test/a@1.0.0"]) {
      const w = world({ text: pinFile(v) });
      const r = await w.go();
      expect(r.rows[0]).toContain("pi.package unknown (value is not npm:<name>@x.y.z)");
      expect(w.calls.filter((c) => c.startsWith("npm "))).toEqual([]);
    }
  });

  test("a stage that installed another version than the one asked for is FAILED and no bundle is written", async () => {
    // Fails on: the staged-version check in stageInto: a bundle and pin for a version that was not the reviewed one.
    const w = world({ bundles: ["0.48.0"], installAs: "0.49.1" });
    const r = await w.go();
    expect(r.rows[0]).toContain("example-ext FAILED (could not stage 0.49.0: staged 0.49.1, expected 0.49.0)");
    expect(w.files.has(`${bundle("0.49.0")}/tree.sha256`)).toBe(false);
    expect(w.files.get(FILE)).toBe(pinFile(OLD_PIN));
  });

  const binary: TreeEntry = { kind: "file", mode: 0o644, bytes: new Uint8Array([0xff, 0x00]) };
  const withBinary = (v: string, extra: Record<string, string> = {}) => new Map([...treeOf(v, extra), ["example-ext/data.bin", binary]]);

  test("an added file that cannot be read as text holds the bump before any review (OUP-780)", async () => {
    const w = world({ trees: { "0.49.0": withBinary("0.49.0") } });
    const r = await w.go();
    expect(w.reviews).toEqual([]);
    expect(w.files.get(FILE)).toBe(pinFile(OLD_PIN));
    expect(r.rows[0]).toContain(`held (example-ext/data.bin cannot be read as text, agent to read) waive sha256 ${treeHash(withBinary("0.49.0"))}`);
  });

  test("the current pin with such a file gets no bundle without a waiver, and the other holds are still named (OUP-780)", async () => {
    const bad = withBinary("0.48.0", { "example-ext/package.json": pkg("example-ext", "0.48.0", { postinstall: "node x.js" }) });
    const w = world({ trees: { "0.48.0": bad } });
    const r = await w.go();
    expect(w.files.has(`${bundle("0.48.0")}/tree.sha256`)).toBe(false);
    expect(r.rows.join("\n")).toContain("held (example-ext/data.bin cannot be read as text, agent to read, new or changed install script: example-ext/package.json postinstall: node x.js) waive sha256");
    const only = world({ trees: { "0.48.0": withBinary("0.48.0") } });
    const r2 = await only.go();
    expect(only.files.has(`${bundle("0.48.0")}/tree.sha256`)).toBe(false);
    expect(r2.rows.join("\n")).toContain(`held (example-ext/data.bin cannot be read as text, agent to read) waive sha256 ${treeHash(withBinary("0.48.0"))}`);
  });

  test("the digest keeps the whole waiver hash of every held line, however long its words are", async () => {
    const file = `example-ext/${"a".repeat(40)}.bin`;
    const held = (v: string) => new Map([...treeOf(v, { "example-ext/package.json": pkg("example-ext", v, { postinstall: "node x.js" }) }), [file, binary]]);
    for (const latest of ["0.48.0", "0.49.0"]) {
      const w = world({ latest, trees: { "0.48.0": held("0.48.0"), "0.49.0": held("0.49.0") } });
      const rows = (await w.go()).rows;
      const hashes = rows.join("\n").match(/[0-9a-f]{64}/g)!;
      expect(hashes.length).toBeGreaterThan(0);
      const d = pinDigest(rows);
      for (const h of hashes) expect(d).toContain(h);
      expect(d).toContain("the run log has every file name and the command");
    }
  });

  test("the bundle of the current pin gets the same holds: an install script is no bundle and no update", async () => {
    // Fails on: the holds on the baseline: a bundle (a base for later reviews) written for a package that runs code at install.
    const bad = treeOf("0.48.0", { "example-ext/package.json": pkg("example-ext", "0.48.0", { postinstall: "node x.js" }) });
    const w = world({ trees: { "0.48.0": bad } });
    const r = await w.go();
    expect(w.files.has(`${bundle("0.48.0")}/tree.sha256`)).toBe(false);
    expect(r.failed.length).toBeGreaterThan(0);
    expect(r.rows.join("\n")).toContain("new or changed install script: example-ext/package.json postinstall: node x.js");
    expect(w.files.get(FILE)).toBe(pinFile(OLD_PIN));
    const w2 = world({ trees: { "0.48.0": treeOf("0.48.0", { ".package-lock.json": lock({ "node_modules/example-ext": { resolved: "https://elsewhere.test/x.tgz" } }) }) } });
    await w2.go();
    expect(w2.files.has(`${bundle("0.48.0")}/tree.sha256`)).toBe(false);
  });
});

describe("OUP-547", () => {
  const OTHER = `${HOME}/other/pins.json`;
  const b49 = bundle("0.49.0");

  test("a bundle kept after a failed afterWrite is installed from its own lock next run, so a changed transitive tree cannot lock the pin out", async () => {
    // Fails on: staging the candidate fresh when its bundle exists: a new transitive version gives another tree hash and the pin fails for ever.
    const fresh = treeOf("0.49.0", { "dep/index.js": "a dependency that changed since the bundle was written" });
    const w = world({ bundles: ["0.48.0", "0.49.0"], freshTree: fresh });
    const r = await w.go();
    expect(r.updated).toHaveLength(1);
    expect(w.files.get(FILE)).toBe(pinFile("npm:example-ext@0.49.0"));
    expect(w.calls.filter((c) => c.startsWith("npm install"))).toEqual([]);
    expect(w.calls).toContain(`npm ci --prefix ${STAGE} --ignore-scripts --no-audit --no-fund`);
    expect(w.calls.filter((c) => c === `mv -- ${b49}.tmp.t1 ${b49}`)).toEqual([]);
  });

  test("a bundle directory without a hash says which directory to move away", async () => {
    // Fails on: the failure text: an operator told "not replaced" with no path and no way on.
    const w = world({ bundles: ["0.48.0"] });
    w.files.set(`${b49}/package.json`, "{}");
    const r = await w.go();
    expect(r.rows[0]).toContain(`move ${b49} away and run again`);
  });

  test("a bundle for the current pin that is held can be waived by its hash, and the row names the hash to waive", async () => {
    // Fails on: the waiver lookup for the baseline: a pinned version with an install script blocks every update with no way on.
    const bad = treeOf("0.48.0", { "example-ext/package.json": pkg("example-ext", "0.48.0", { postinstall: "node x.js" }) });
    const held = world({ trees: { "0.48.0": bad } });
    const r = await held.go();
    const hash = treeHash(bad);
    expect(r.rows.join("\n")).toContain(`waive sha256 ${hash}`);
    const waiver = [{ eco: "pi-package", name: "example-ext", version: "0.48.0", sha256: hash, reason: "reviewed by hand", who: "ops", at: "2026-01-01T00:00:00.000Z" }];
    const w = world({ trees: { "0.48.0": bad }, files: { [`${STATE}/waivers.json`]: JSON.stringify(waiver) } });
    const r2 = await w.go();
    expect(w.files.get(`${bundle("0.48.0")}/tree.sha256`)).toBe(`v1 ${treeSha256V1(bad)}\n`);
    expect(r2.failed).toEqual([]);
  });

  test("the baseline holds a link that points outside the package", async () => {
    // Fails on: the link-escape hold in the baseline's bundleHold: a bundle made of a tree that links out.
    const out: TreeEntry = { kind: "link", target: "../../../../outside" };
    const w = world({ trees: { "0.48.0": new Map([...treeOf("0.48.0"), ["example-ext/evil", out]]) } });
    await w.go();
    expect(w.files.has(`${bundle("0.48.0")}/tree.sha256`)).toBe(false);
  });

  test("a failed write leaves no temp dir, and a temp dir left by a crashed run does not end up in the bundle", async () => {
    // Fails on: the rm of the temp dir in writeBundle: a stale file from an earlier run shipped in a reviewed bundle, or a temp dir left after a failure.
    const failed = world({ bundles: ["0.48.0"], mvRc: 1 });
    await failed.go();
    expect([...failed.files.keys()].filter((k) => k.startsWith(`${b49}.tmp.t1`))).toEqual([]);
    const stale = world({ bundles: ["0.48.0"] });
    stale.files.set(`${b49}.tmp.t1/stale.txt`, "left by a crashed run");
    await stale.go();
    expect(stale.files.has(`${b49}/stale.txt`)).toBe(false);
    expect(stale.files.has(`${b49}/tree.sha256`)).toBe(true);
  });

  test("a bundle that has its hash but lost a file is not replaced by another tree either", async () => {
    // Fails on: the hash compare before the write in writeBundle: a bundle with a different tree written over by the next one.
    const w = world({ bundles: ["0.48.0", "0.49.0"] });
    w.files.delete(`${b49}/.npmrc`);
    w.files.set(`${b49}/tree.sha256`, `v1 ${"3".repeat(64)}\n`);
    const r = await w.go();
    expect(r.rows[0]).toContain("example-ext@0.49.0 already has a bundle with another tree hash, not replaced");
    expect(w.files.get(`${b49}/tree.sha256`)).toBe(`v1 ${"3".repeat(64)}\n`);
    expect(w.files.get(FILE)).toBe(pinFile(OLD_PIN));
  });

  test("a bundle file that cannot be written leaves no temp dir behind", async () => {
    // Fails on: the temp dir removal on a failed write: a half bundle left in the state dir.
    const w = world({ bundles: ["0.48.0"], failWrite: ".tmp.t1/tree.sha256" });
    const r = await w.go();
    expect(r.rows[0]).toContain("could not write the bundle: could not write the bundle files (disk full)");
    expect([...w.files.keys()].filter((k) => k.startsWith(`${b49}.tmp.t1`))).toEqual([]);
    expect(w.files.get(FILE)).toBe(pinFile(OLD_PIN));
  });

  test("a lost rename race with the same tree is a success whether mv refuses or nests, and leaves no nested temp dir", async () => {
    // Fails on: the winner check after mv: a race between two runs reported as a failure, or a bundle with its own temp dir inside it.
    const hash = treeSha256V1(treeOf("0.49.0"));
    for (const nest of [false, true]) {
      const w = world({ bundles: ["0.48.0"], raceOnMv: { hash, nest } });
      const r = await w.go();
      expect(r.updated).toHaveLength(1);
      expect(w.files.get(FILE)).toBe(pinFile("npm:example-ext@0.49.0"));
      expect([...w.files.keys()].filter((k) => k.startsWith(`${b49}/${bundleName("0.49.0")}.tmp.t1`) || k.startsWith(`${b49}.tmp.t1`))).toEqual([]);
    }
  });

  test("a lost rename race with another tree is FAILED, the pin untouched, no temp dir left", async () => {
    // Fails on: the hash compare after a lost race: a pin bumped to a bundle that is not the reviewed tree.
    const w = world({ bundles: ["0.48.0"], raceOnMv: { hash: "2".repeat(64) } });
    const r = await w.go();
    expect(r.rows[0]).toContain("already has a bundle with another tree hash, not replaced");
    expect(w.files.get(FILE)).toBe(pinFile(OLD_PIN));
    expect([...w.files.keys()].filter((k) => k.startsWith(`${b49}.tmp.t1`))).toEqual([]);
  });

  test("after an afterWrite failure restores the file, the next pin in that file is still rewritten", async () => {
    // Fails on: the file hash kept after the restore: the second pin refused as changed since it was read.
    const text = JSON.stringify({ pi: { package: OLD_PIN, second: OLD_PIN } }, null, 2) + "\n";
    const w = world({ bundles: ["0.48.0"], text, afterWrite: ["/bin.test/apply", "--now"], afterRcs: [3, 0], pins: [{ file: "~/launcher/pins.json", key: "pi.package" }, { file: "~/launcher/pins.json", key: "pi.second" }] });
    const r = await w.go();
    expect(r.updated).toHaveLength(1);
    expect(w.files.get(FILE)).toBe(JSON.stringify({ pi: { package: OLD_PIN, second: "npm:example-ext@0.49.0" } }, null, 2) + "\n");
  });

  test("the stage dirs are removed when the work is done, the candidate's and the pinned version's", async () => {
    // Fails on: the rm of the old stage in the lane's finally and in prepare: node_modules trees left in the state dir.
    const up = world({ bundles: ["0.48.0"] });
    await up.go();
    expect(up.calls.lastIndexOf(`rm -rf -- ${OLDSTAGE}`)).toBeGreaterThan(up.calls.lastIndexOf(`npm ci --prefix ${OLDSTAGE} --ignore-scripts --no-audit --no-fund`));
    expect(up.calls.lastIndexOf(`rm -rf -- ${STAGE}`)).toBeGreaterThan(up.calls.lastIndexOf(`npm install --prefix ${STAGE} --ignore-scripts --legacy-peer-deps --no-audit --no-fund`));
    const cur = world({ latest: "0.48.0" });
    await cur.go();
    expect(cur.calls.lastIndexOf(`rm -rf -- ${OLDSTAGE}`)).toBeGreaterThan(cur.calls.findIndex((c) => c.startsWith("npm install --prefix")));
  });

  test("two pin files with the same name get labels that tell them apart", async () => {
    // Fails on: the root label in the pin adapter: rows, stage dirs and failure tokens of two files collide.
    const w = world({ bundles: ["0.48.0"], pins: [{ file: "~/launcher/pins.json", key: "pi.package" }, { file: "~/other/pins.json", key: "pi.package" }], files: { [OTHER]: pinFile(OLD_PIN, 2) } });
    const r = await w.go();
    expect(r.rows.map((x) => x.split(":")[0])).toEqual(["launcher/pins.json", "other/pins.json"]);
  });

  test("the same file named as ~/ and as an absolute path is visited once", async () => {
    // Fails on: the roots of the pin adapter: a file processed twice, its pins bumped and reported twice.
    const text = JSON.stringify({ pi: { package: OLD_PIN, second: OLD_PIN } }, null, 2) + "\n";
    const w = world({ bundles: ["0.48.0"], text, pins: [{ file: "~/launcher/pins.json", key: "pi.package" }, { file: FILE, key: "pi.second" }] });
    const r = await w.go();
    expect(r.rows).toHaveLength(1);
    expect(r.updated).toHaveLength(2);
  });

  test("a pin file that is a symlink is refused loudly, not replaced by a plain file", async () => {
    // Fails on: the symlink check at inventory: the link replaced by a copy that drops the target's mode and place.
    const w = world({ bundles: ["0.48.0"], linkTo: "/real.test/pins.json" });
    const r = await w.go();
    expect(r.rows[0]).toContain("pi.package unknown (pins.json is a symlink, so it is never rewritten, name the file it points to)");
    expect(w.writes).not.toContain(FILE);
    expect(w.calls.filter((c) => c.startsWith("npm "))).toEqual([]);
  });

  test("both Pi lanes note their seen entries once, so neither drops the other's", () => {
    // Fails on: a note per lane: the second note replaces the first lane's freshness entries.
    const notes: { kinds: string[]; found: { name: string }[] }[] = [];
    const fresh = { note: (kinds: string[], found: { name: string }[]) => notes.push({ kinds, found }) };
    const lane = (name: string, complete: boolean) => ({ rows: [], failed: [], held: [], updated: [], seen: [{ kind: "pi-package" as const, name, from: "1.0.0", to: "1.1.0" }], complete });
    noteFreshness(fresh as never, [lane("settings:a", true), lane("pins.json:b", true)]);
    expect(notes).toEqual([{ kinds: ["pi-package"], found: [expect.objectContaining({ name: "settings:a" }), expect.objectContaining({ name: "pins.json:b" })] }]);
    // No Pi lane configured: nothing is noted, so the kind is not marked as checked.
    notes.length = 0;
    noteFreshness(fresh as never, []);
    expect(notes).toEqual([]);
    notes.length = 0;
    noteFreshness(fresh as never, [lane("settings:a", true), lane("pins.json:b", false)]);
    expect(notes[0]!.kinds).toEqual([]);
    expect(notes[0]!.found).toHaveLength(2);
  });
});

describe("OUP-547 review minors", () => {
  const b49 = bundle("0.49.0");
  const bad47 = treeOf("0.47.0", { "example-ext/package.json": pkg("example-ext", "0.47.0", { postinstall: "node x.js" }) });
  const waiverOf = (o: { name?: string; version?: string }) => JSON.stringify([{ eco: "pi-package", name: o.name ?? "example-ext", version: o.version ?? "0.47.0", sha256: treeHash(bad47), reason: "reviewed by hand", who: "ops", at: "2026-01-01T00:00:00.000Z" }]);
  const pinned47 = (waivers: string) => world({ text: pinFile("npm:example-ext@0.47.0"), latest: "0.47.0", trees: { "0.47.0": bad47 }, files: { [`${STATE}/waivers.json`]: waivers } });

  test("a waiver for the pinned version and name clears the baseline hold, one for another version or another name does not", async () => {
    // Fails on: the name and version of the waiver key in bundleHold: a waiver for one package or release clearing another's hold.
    const ok = pinned47(waiverOf({}));
    await ok.go();
    expect(ok.files.get(`${bundle("0.47.0")}/tree.sha256`)).toBe(`v1 ${treeSha256V1(bad47)}\n`);
    for (const other of [{ version: "0.48.0" }, { name: "other-ext" }]) {
      const w = pinned47(waiverOf(other));
      const r = await w.go();
      expect(w.files.has(`${bundle("0.47.0")}/tree.sha256`)).toBe(false);
      expect(r.rows.join("\n")).toContain(`waive sha256 ${treeHash(bad47)}`);
    }
  });

  test("a bundle whose rebuild fails or does not hash right names the directory to move away", async () => {
    // Fails on: the directory in the rebuild failures: an operator told a bundle is bad without which one.
    const w = world({ bundles: ["0.48.0", "0.49.0"] });
    w.files.set(`${b49}/package.json`, "{}");
    const x = w.env.x;
    w.env.x = async (argv, eo) => (argv[1] === "ci" && argv.includes(STAGE) ? { rc: 1, out: "", err: "ERESOLVE boom" } : x(argv, eo));
    const r = await w.go();
    expect(r.rows[0]).toContain(`npm ci of the bundle of 0.49.0 rc=1: ERESOLVE boom; move ${b49} away and run again`);
  });

  test("a bundle directory that installs another version than its name is not used", async () => {
    // Fails on: the version check in rebuild: a directory X@0.49.0 holding 0.48.0's lock bumps the pin with no review of 0.49.0.
    const w = world({ bundles: ["0.48.0", "0.49.0"] });
    w.files.set(`${b49}/package.json`, w.bundleText("0.48.0").pj);
    w.files.set(`${b49}/tree.sha256`, `v1 ${treeSha256V1(treeOf("0.48.0"))}\n`);
    const r = await w.go();
    expect(r.rows[0]).toContain(`the bundle of 0.49.0 installs example-ext 0.48.0, not 0.49.0; move ${b49} away and run again`);
    expect(w.files.get(FILE)).toBe(pinFile(OLD_PIN));
  });

  test("the bundle in place after the rename is checked against the hash before the pin is bumped", async () => {
    // Fails on: the hash read after the rename in writeBundle: a pin bumped to a bundle another run half rewrote (no tree.sha256, or another tree).
    for (const afterMv of ["drop", { hash: "4".repeat(64) }] as const) {
      const w = world({ bundles: ["0.48.0"], afterMv });
      const r = await w.go();
      expect(r.failed).toEqual(["pi-package:pins.json:example-ext"]);
      expect(w.files.get(FILE)).toBe(pinFile(OLD_PIN));
    }
  });

  test("each run writes its bundle through its own temp dir", async () => {
    // Fails on: the temp name in writeBundle: two runs sharing one temp dir.
    const w = world({ bundles: ["0.48.0"] });
    await w.go();
    expect(w.calls.find((c) => c.startsWith(`mv -- ${b49}.tmp.`))).toBe(`mv -- ${b49}.tmp.t1 ${b49}`);
    const real = world({ bundles: ["0.48.0"] });
    delete (real.env as { tmpId?: unknown }).tmpId;
    await real.go();
    const ids = real.calls.filter((c) => c.startsWith(`mv -- ${b49}.tmp.`)).map((c) => c.split(" ")[2]!);
    expect(ids).toHaveLength(1);
    expect(ids[0]).toMatch(/\.tmp\.\d+-[0-9a-f-]{36}$/);
  });
});

describe("OUP-550", () => {
  const b49 = bundle("0.49.0");
  const uuid = (n: string) => `${n.repeat(8)}-${n.repeat(4)}-${n.repeat(4)}-${n.repeat(4)}-${n.repeat(12)}`;

  test("a bundle whose tree.sha256 is no v1 line is not used, and says which directory to move away", async () => {
    // Fails on: the v1 line check in rebuild: a bundle with a damaged hash file read as having a hash, and the fix text.
    const w = world({ bundles: ["0.48.0", "0.49.0"] });
    w.files.set(`${b49}/tree.sha256`, "garbage\n");
    const r = await w.go();
    expect(r.rows[0]).toContain(`the bundle of 0.49.0 has no v1 tree hash; move ${b49} away and run again`);
    expect(w.files.get(FILE)).toBe(pinFile(OLD_PIN));
  });

  test("a bundle that installs no package.json for its package is not used", async () => {
    // Fails on: the missing-version case of the version check in rebuild: an install with nothing at node_modules/<name> accepted.
    const w = world({ bundles: ["0.48.0", "0.49.0"], omitPkg: true });
    const r = await w.go();
    expect(r.rows[0]).toContain(`the bundle of 0.49.0 installs example-ext nothing, not 0.49.0; move ${b49} away and run again`);
    expect(w.files.get(FILE)).toBe(pinFile(OLD_PIN));
  });

  test("a temp dir left by a run that was killed is swept before the next write; a live run's, and one this lane did not name, are left", async () => {
    // Fails on: the sweep before the temp dir in writeBundle: a killed run's half bundle kept in the state dir for ever, or a running one's removed.
    const w = world({ bundles: ["0.48.0"], alive: (pid) => pid === 4242 });
    const dead = `${b49}.tmp.99999-${uuid("a")}`;
    const live = `${b49}.tmp.4242-${uuid("b")}`;
    const other = `${b49}.tmp.by-hand`;
    const another = `${BUNDLES}/${bundleName("0.50.0")}.tmp.99999-${uuid("c")}`;
    // A pid followed by anything but one id, or an id with more after it, is no name this lane gave.
    const keep = `${b49}.tmp.123-keep`;
    const tail = `${b49}.tmp.123-${uuid("d")}x`;
    const bare = `${b49}.tmp.123`;
    for (const d of [dead, live, other, another, keep, tail, bare]) w.files.set(`${d}/package.json`, "{}");
    await w.go();
    expect(w.files.has(`${dead}/package.json`)).toBe(false);
    expect(w.files.has(`${live}/package.json`)).toBe(true);
    expect(w.files.has(`${other}/package.json`)).toBe(true);
    expect(w.files.has(`${another}/package.json`)).toBe(true);
    for (const d of [keep, tail, bare]) expect(w.files.has(`${d}/package.json`)).toBe(true);
    expect(w.files.has(`${b49}/tree.sha256`)).toBe(true);
  });

  test("with no injected check, a pid that no longer runs is swept and a running one is kept (this process, and pid 1, which this user may not be able to signal)", async () => {
    // Fails on: the kill -0 and EPERM handling of the default alive check: a live run's dir removed, or a dead one's kept.
    const w = world({ bundles: ["0.48.0"] });
    const gone = Bun.spawnSync(["true"]).pid;
    const dirs = { gone: `${b49}.tmp.${gone}-${uuid("e")}`, me: `${b49}.tmp.${process.pid}-${uuid("f")}`, init: `${b49}.tmp.1-${uuid("a")}` };
    for (const d of Object.values(dirs)) w.files.set(`${d}/package.json`, "{}");
    await w.go();
    expect(w.files.has(`${dirs.gone}/package.json`)).toBe(false);
    expect(w.files.has(`${dirs.me}/package.json`)).toBe(true);
    expect(w.files.has(`${dirs.init}/package.json`)).toBe(true);
  });
});

describe("treeSha256V1", () => {
  const dirE: TreeEntry = { kind: "dir", mode: 0o755 };
  const base = () =>
    new Map<string, TreeEntry>([
      [".", dirE],
      ["bin", dirE],
      ["bin/run", file("echo", 0o755)],
      ["a.txt", file("x")],
      [".bin", dirE],
      [".bin/run", { kind: "link", target: "../bin/run" }],
      [".package-lock.json", file("anything")],
    ]);
  test("the documented format over a known tree: file lines with the execute flag, link lines, no directory lines, the hidden lockfile left out, sorted by path", () => {
    // Fails on: any part of the format in treeSha256V1: the launcher computes this by hand and must get the same value.
    expect(treeSha256V1(base())).toBe("0afbee73960fbc3e5399752b2f8c6fb25cfce118a43c09044b808ba606995cc9");
  });

  test("the owner-execute bit, and only it, changes the hash; other mode bits do not", () => {
    // Fails on: the x flag mask: a umask difference (644 vs 664, 755 vs 775) changing the hash, or an execute bit ignored.
    const h = treeSha256V1(base());
    const noExec = base();
    noExec.set("bin/run", file("echo", 0o644));
    expect(treeSha256V1(noExec)).not.toBe(h);
    const group = base();
    group.set("bin/run", file("echo", 0o775));
    group.set("a.txt", file("x", 0o664));
    expect(treeSha256V1(group)).toBe(h);
    // A restrictive umask (700) still has the owner bit; a file executable only by others (601) does not.
    const owner = base();
    owner.set("bin/run", file("echo", 0o700));
    expect(treeSha256V1(owner)).toBe(h);
    const other = base();
    other.set("bin/run", file("echo", 0o601));
    expect(treeSha256V1(other)).toBe(treeSha256V1(noExec));
  });

  test("a changed byte, a retargeted link, a new file and a renamed path all change the hash; the order of insertion does not", () => {
    // Fails on: the content, target, and path parts of a line.
    const h = treeSha256V1(base());
    const a = base();
    a.set("a.txt", file("y"));
    const b = base();
    b.set(".bin/run", { kind: "link", target: "../bin/other" });
    const c = base();
    c.set("new.txt", file("n"));
    const d = base();
    d.delete("a.txt");
    d.set("b.txt", file("x"));
    expect(new Set([h, treeSha256V1(a), treeSha256V1(b), treeSha256V1(c), treeSha256V1(d)]).size).toBe(5);
    expect(treeSha256V1(new Map([...base()].reverse()))).toBe(h);
  });

  test("paths sort bytewise, not by locale: an uppercase name comes before a lowercase one and a multi-byte name after ASCII", () => {
    // Fails on: the sort in treeSha256V1: a locale sort that orders "B" after "a" and gives another hash than the launcher's.
    const files = new Map<string, TreeEntry>([["a", file("1")], ["B", file("2")], ["é", file("3")]]);
    const line = (n: string, c: string) => `f - ${createHash("sha256").update(c).digest("hex")} ${n}`;
    expect(treeSha256V1(files)).toBe(createHash("sha256").update([line("B", "2"), line("a", "1"), line("é", "3")].join("\n")).digest("hex"));
  });
});

describe("tree limits (OUP-651)", () => {
  const cfg = (e: unknown) => JSON.stringify({ apply: { stateDir: "/state.test", extensions: e } });
  const pins = [{ file: "/abs/p.json", key: "k" }];
  test("maxFiles and maxBytes on pi-pin and pi-package are kept; absent keys stay absent; above the ceiling, zero, fractional or text is a config error", () => {
    // Fails on: treeLimitKeys in config.ts and the key lists of the two extension blocks.
    expect(parseApplyConfig(cfg({ "pi-pin": { pins, maxFiles: 20000, maxBytes: 209715200 } }), "hosta").extensions).toEqual({ "pi-pin": { pins, review: true, maxFiles: 20000, maxBytes: 209715200 } });
    expect(parseApplyConfig(cfg({ "pi-package": { roots: ["/r"], maxFiles: 9000 } }), "hosta").extensions).toEqual({ "pi-package": { roots: ["/r"], review: true, maxFiles: 9000 } });
    expect(parseApplyConfig(cfg({ "pi-pin": { pins } }), "hosta").extensions).toEqual({ "pi-pin": { pins, review: true } });
    for (const [lane, extra] of [["pi-pin", { pins }], ["pi-package", { roots: ["/r"] }]] as const) {
      expect(() => parseApplyConfig(cfg({ [lane]: { ...extra, maxFiles: 20001 } }), "hosta")).toThrow(`apply.extensions.${lane}.maxFiles must be at most 20000`);
      expect(() => parseApplyConfig(cfg({ [lane]: { ...extra, maxBytes: 209715201 } }), "hosta")).toThrow(`apply.extensions.${lane}.maxBytes must be at most 209715200`);
      for (const k of ["maxFiles", "maxBytes"]) for (const bad of [0, -1, 1.5, "9", null, true]) expect(() => parseApplyConfig(cfg({ [lane]: { ...extra, [k]: bad } }), "hosta")).toThrow(`${lane}.${k} must be a positive whole number`);
    }
  });
  test("the pin lane reads its staged tree with the lane's limits, and with none when the keys are unset", async () => {
    // Fails on: withTreeLimits in lane.ts / piPinLane: the staged read ignoring the keys.
    const on = world({ limits: { maxFiles: 20000, maxBytes: 209715200 } });
    await on.go();
    expect(on.seenLimits.length).toBeGreaterThan(0);
    expect(on.seenLimits.every((l) => JSON.stringify(l) === JSON.stringify({ maxFiles: 20000, maxBytes: 209715200 }))).toBe(true);
    const off = world({});
    await off.go();
    expect(off.seenLimits.length).toBeGreaterThan(0);
    expect(off.seenLimits.every((l) => l === undefined)).toBe(true);
  });
});

describe("config", () => {
  const cfg = (e: unknown) => JSON.stringify({ apply: { stateDir: "/state.test", extensions: e } });
  test("apply.extensions[pi-pin]: pins required with file and key; review defaults true; afterWrite an argv; unknown keys refused", () => {
    // Fails on: the pi-pin block in parseApplyConfig: the key refused as unknown or its values unchecked.
    const ok = parseApplyConfig(cfg({ "pi-pin": { pins: [{ file: "~/launcher/pins.json", key: "pi.package", name: "example-ext" }], afterWrite: ["/bin.test/apply", "--now"] } }), "hosta").extensions;
    expect(ok).toEqual({ "pi-pin": { pins: [{ file: "~/launcher/pins.json", key: "pi.package", name: "example-ext" }], review: true, afterWrite: ["/bin.test/apply", "--now"] } });
    expect(parseApplyConfig(cfg({ "pi-pin": { pins: [{ file: "/abs/p.json", key: "k" }], review: false } }), "hosta").extensions).toEqual({ "pi-pin": { pins: [{ file: "/abs/p.json", key: "k" }], review: false } });
    expect(() => parseApplyConfig(cfg({ "pi-pin": {} }), "hosta")).toThrow("apply.extensions.pi-pin.pins is required");
    expect(() => parseApplyConfig(cfg({ "pi-pin": { pins: [{ file: "rel.json", key: "k" }] } }), "hosta")).toThrow("apply.extensions.pi-pin.pins[0].file must be an absolute path or start with ~/");
    expect(() => parseApplyConfig(cfg({ "pi-pin": { pins: [{ file: "/a.json" }] } }), "hosta")).toThrow("apply.extensions.pi-pin.pins[0].key is required");
    expect(() => parseApplyConfig(cfg({ "pi-pin": { pins: [{ file: "/a.json", key: "k", extra: 1 }] } }), "hosta")).toThrow("apply.extensions.pi-pin.pins[0]: unknown key extra");
    expect(() => parseApplyConfig(cfg({ "pi-pin": { pins: [{ file: "/a.json", key: "k" }], afterWrite: [] } }), "hosta")).toThrow("apply.extensions.pi-pin.afterWrite must be a non-empty list of strings");
    expect(() => parseApplyConfig(cfg({ "pi-pin": { pins: [{ file: "/a.json", key: "k" }], nope: 1 } }), "hosta")).toThrow("apply.extensions.pi-pin: unknown key nope");
  });
});

// What the pin lane prints reaches the run digest as parts split on "; ": a raw "; ", a parenthesis or a newline in what a producer prints splits or breaks the row (OUP-600).
const pinDigest = (rows: string[]) => renderDigest({ host: "studio", date: "2026-11-03", log: `=== studio summary ===\n  brew: nothing to update\n  npm:  nothing to update\n${rows.map((r) => `  pi-packages: ${r}\n`).join("")}` });
const part = (d: string, title: string) => d.split(`## ${title}\n`)[1]?.split("\n\n")[0]?.trimEnd() ?? "";
describe("what the pin lane prints reads back whole in the run digest", () => {
  test("a pin file that is a symlink is one Note, and no stray Waiting line", async () => {
    // Fails on: the symlink reason in pin.ts, which printed "...never rewritten; name the file it points to)": the digest split it at the "; ", the first half a Note, the second a Waiting line of its own.
    const w = world({ bundles: ["0.48.0"], linkTo: "/real.test/pins.json" });
    const r = await w.go();
    const d = pinDigest(r.rows);
    expect(part(d, "Waiting on you")).toBe("Nothing waits on you.");
    expect(d).toContain("pi.package unknown (pins.json is a symlink, so it is never rewritten, name the file it points to)");
  });
  const script = "node a.js; (echo x\nnode b.js";
  test("control: an install script with a '; ', a '(' and a newline already holds a bump as one item with one waiver line (the update path encodes the whole reason)", async () => {
    // Probed, not changed: the update path of a held bump already passes the whole reason through partText.
    const w = world({ bundles: ["0.48.0"], trees: { "0.49.0": treeOf("0.49.0", { "example-ext/package.json": pkg("example-ext", "0.49.0", { postinstall: script }) }) } });
    const r = await w.go();
    expect(r.held).toEqual(["pins.json:example-ext"]);
    expect(r.rows.join("\n").split("\n")).toHaveLength(1);
    const d = pinDigest(r.rows);
    expect(part(d, "Held").split("\n")).toHaveLength(1);
    expect(part(d, "Waiting on you").split("\n")).toHaveLength(1);
    expect(part(d, "Waiting on you")).toContain("waive add");
  });
  test("the same script in the bundle of the current pin is two whole FAILED items, none split", async () => {
    // Fails on: the same body printed raw into the FAILED (the pinned ... is held (...)) reason of the baseline.
    const w = world({ trees: { "0.48.0": treeOf("0.48.0", { "example-ext/package.json": pkg("example-ext", "0.48.0", { postinstall: script }) }) } });
    const r = await w.go();
    expect(r.rows.join("\n").split("\n")).toHaveLength(1);
    const d = pinDigest(r.rows);
    // two FAILED parts (the bundle could not be written, and the pinned version is held), each one whole item
    const waiting = part(d, "Waiting on you").split("\n");
    expect(waiting).toHaveLength(2);
    for (const l of waiting) expect(l.startsWith("- pi-packages (pins.json): example-ext FAILED (")).toBe(true);
  });
  test("a hold reason keeps its own words: a plain script prints as before", async () => {
    // Control: the encoding changes only what it must (the part text of the body), not the reason around it.
    const w = world({ bundles: ["0.48.0"], trees: { "0.49.0": treeOf("0.49.0", { "example-ext/package.json": pkg("example-ext", "0.49.0", { postinstall: "node x.js" }) }) } });
    const r = await w.go();
    expect(r.rows[0]).toMatch(/held \(new or changed install script: example-ext\/package\.json postinstall: node x\.js\) waive sha256 [0-9a-f]{64}/);
  });
});

// The hold reasons name a path or a key of the candidate's own tree: a "; ", a parenthesis or a newline in one is the package author's text, and the row must still read back whole (OUP-606, as OUP-600).
describe("a path or key in a hold reason reads back whole in the run digest", () => {
  const weird = "a; (b\nc";
  const goodRoot = { ".package-lock.json": goodLock("0.48.0"), "example-ext/package.json": pkg("example-ext", "0.48.0"), "example-ext/index.js": "code" };
  const bundleCases: [string, () => Map<string, TreeEntry>][] = [
    ["an install script in a manifest at a path with the characters", () => tree({ ...goodRoot, [`${weird}/package.json`]: pkg("x", "1", { postinstall: "node a.js" }) })],
    ["a binding.gyp at such a path", () => tree({ ...goodRoot, [`${weird}/binding.gyp`]: "{}", [`${weird}/package.json`]: pkg("x", "1") })],
    ["a gypfile manifest at such a path", () => tree({ ...goodRoot, [`${weird}/package.json`]: JSON.stringify({ name: "x", version: "1", gypfile: true }) })],
    ["a manifest at such a path that is not readable", () => tree({ ...goodRoot, [`${weird}/package.json`]: "{ not json" })],
    ["a lockfile key with the characters that is a link", () => tree({ ...goodRoot, ".package-lock.json": lock({ [`node_modules/${weird}`]: { link: true } }) })],
    ["a lockfile key with the characters and no resolved source", () => tree({ ...goodRoot, ".package-lock.json": lock({ [`node_modules/${weird}`]: { version: "1" } }) })],
    ["a lockfile key with the characters resolved from elsewhere", () => tree({ ...goodRoot, ".package-lock.json": lock({ [`node_modules/${weird}`]: { version: "1", resolved: "https://example.test/x; (y.tgz" } }) })],
    ["a link whose target points outside the package, at such a path", () => { const t = tree(goodRoot); t.set(weird, { kind: "link", target: "../../../../outside" }); return t; }],
  ];
  test.each(bundleCases)("the bundle of the current pin with %s is two whole FAILED items, none split", async (_n, make) => {
    // Fails on: the path or key printed raw in the hold reason (spec.ts installHookHold and originHold, pin.ts bundleHold), which the digest splits at the "; " and breaks at the newline.
    const w = world({ trees: { "0.48.0": make() } });
    const r = await w.go();
    expect(r.rows.join("\n").split("\n")).toHaveLength(1);
    const d = pinDigest(r.rows);
    const waiting = part(d, "Waiting on you").split("\n");
    expect(waiting).toHaveLength(2);
    for (const l of waiting) expect(l.startsWith("- pi-packages (pins.json): example-ext FAILED (")).toBe(true);
  });
  test("the reasons themselves hold no raw separator or newline", () => {
    // Fails on: the same producers, read at the source.
    const hold = (m: Map<string, TreeEntry>) => installHookHold(new Map(), m) ?? originHold(m, REG);
    for (const [, make] of bundleCases.slice(0, 7)) {
      const reason = hold(make());
      expect(reason).toBeDefined();
      expect(reason!.includes(";")).toBe(false);
      expect(/[\u0000-\u001f]/.test(reason!)).toBe(false);
    }
  });
  test("control: a plain path prints as before", () => {
    const m = tree({ ...goodRoot, "plain-ext/package.json": pkg("x", "1", { postinstall: "node a.js" }) });
    expect(installHookHold(new Map(), m)).toBe("new or changed install script: plain-ext/package.json postinstall: node a.js");
  });
  test("a changed package.json next to an unchanged binding.gyp names its path encoded", () => {
    // Fails on: the path printed raw in the 'next to a binding.gyp' reason (spec.ts).
    const gyp = "{}\n";
    const old = tree({ "a; b/binding.gyp": gyp, "a; b/package.json": pkg("x", "1") });
    const now = tree({ "a; b/binding.gyp": gyp, "a; b/package.json": pkg("x", "2") });
    expect(installHookHold(old, now)).toBe("new or changed package.json next to a binding.gyp: a, b/package.json (npm runs node-gyp rebuild)");
  });
  test("partText does not cut a surrogate pair at its limit", () => {
    const s = "a".repeat(159) + "\u{1F600}b";
    const out = partText(s);
    expect(out).toBe("a".repeat(159));
    expect(/[\ud800-\udbff]$/.test(out)).toBe(false);
    expect(partText("a".repeat(158) + " \u{1F600}")).toBe("a".repeat(158));
  });
});

// The digest reads a FAILED (...) part by its parentheses: a parenthesis or a C1 control in free text must not close it or start a line.
describe("partText encodes parentheses and C1 controls", () => {
  test("a parenthesis is a bracket, a C1 control a space; plain text is unchanged", () => {
    // Fails on: partText (lane.ts), which kept parentheses and C1 controls (NEL, CSI) as they came.
    expect(partText("a (b) c")).toBe("a [b] c");
    expect(partText("x)y(z")).toBe("x]y[z");
    expect(partText("a\u0085b\u009bc\u0080d\u009fe")).toBe("a b c d e");
    expect(partText("plain text, with: punctuation [ok]")).toBe("plain text, with: punctuation [ok]");
  });
  test("a ')' in the stderr of a failed npm ci keeps the FAILED part whole in the digest", async () => {
    // Fails on: the same partText: the stray ')' balanced the part early, and its "move ... away and run again)" tail read as a Waiting line of its own.
    const w = world({ bundles: ["0.48.0"] });
    const base = w.env.x;
    w.env.x = async (argv, eo) => (argv.join(" ").startsWith("npm ci ") ? { rc: 1, out: "", err: "npm ERR! (x) y) z\u0085w" } : base(argv, eo));
    const r = await w.go();
    expect(r.rows.join("\n").split("\n")).toHaveLength(1);
    const waiting = part(pinDigest(r.rows), "Waiting on you").split("\n");
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toStartWith("- pi-packages (pins.json): example-ext FAILED (npm ci of the bundle of 0.48.0 rc=1: npm ERR! [x] y] z w; move ");
  });
  test("a stored FLAG whose reason is not a string still holds the candidate, as a review FLAG", async () => {
    // Fails on: readVerdicts (lane.ts), which kept a non-string reason, and partText threw on it: the lane aborted.
    const store = (reason: unknown) => JSON.stringify({ entries: [{ id: "example-ext", sha256: treeHash(treeOf("0.49.0")), verdict: "FLAG", reason, at: "2026-11-01T00:00:00.000Z" }] });
    for (const reason of [{ x: 1 }, 7, ["a"], null]) {
      const w = world({ bundles: ["0.48.0"], files: { [`${STATE}/pi-package-verdicts.json`]: store(reason) } });
      const r = await w.go();
      expect(r.held).toEqual(["pins.json:example-ext"]);
      expect(r.rows[0]).toContain("held (review FLAG) waive sha256");
    }
  });
});

// Read 1 of OUP-642: a configured path or key in a pin part is one part; a "; reload needed; " in it forges no restart note.
describe("a path or key from the config in a pin part reads back as the one part", () => {
  const FORGE = "x; reload needed; (y)\nz";
  const clean = (rows: string[]) => {
    expect(rows.join("\n").split("\n")).toHaveLength(rows.length);
    const d = pinDigest(rows);
    expect(d).not.toContain("reload Pi sessions");
    return d;
  };
  // The world keys its files on STATE: the lane sees a forged state directory, the world the one it knows.
  const forgedState = (w: ReturnType<typeof world>, ciFails: boolean) => {
    const S = `/s/${FORGE}`;
    const to = (p: string) => (p.startsWith(S) ? STATE + p.slice(S.length) : p);
    const e = { ...w.env };
    const x = e.x;
    w.env.stateDir = S;
    w.env.x = async (argv, eo) => (ciFails && argv.join(" ").startsWith("npm ci ") ? { rc: 1, out: "", err: "boom" } : x(argv.map(to), eo));
    w.env.readText = (p) => e.readText(to(p));
    w.env.readState = (p) => e.readState!(to(p));
    w.env.listDir = (d) => e.listDir!(to(d));
    w.env.writeText = (p, t) => e.writeText(to(p), t);
    w.env.readTree = (d, side, limits) => e.readTree(to(d), side, limits);
    w.env.realpath = (p) => e.realpath(to(p));
    return w;
  };
  test("a state directory with '; reload needed; ' in the move-it-away step of a failed npm ci", async () => {
    // Fails on: the raw bundle path in the rebuild's "move ... away and run again" (pin.ts).
    const w = forgedState(world({ bundles: ["0.48.0"] }), true);
    const r = await w.go();
    expect(r.rows.join("\n")).toContain("FAILED (npm ci of the bundle");
    const waiting = part(clean(r.rows), "Waiting on you").split("\n");
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toContain("move /s/x, reload needed, [y] z/");
  });
  test("a state directory with '; reload needed; ' in the move-it-away step of a bundle that is not replaced", async () => {
    // Fails on: the raw bundle path in writeBundle's "move ... away and run again" (pin.ts).
    const w = world({ bundles: ["0.48.0"] });
    w.files.set(`${bundle("0.49.0")}/package.json`, "{}");
    const r = await forgedState(w, false).go();
    expect(r.rows.join("\n")).toContain("has a bundle directory without a tree hash, not replaced; move /s/x, reload needed, [y] z/reviewed/pi-package/example-ext@0.49.0 away and run again)");
    const waiting = part(clean(r.rows), "Waiting on you").split("\n");
    expect(waiting).toHaveLength(1);
  });
  test("a missing pin file whose name holds '; reload needed; '", async () => {
    // Fails on: the raw basename in the inventory's "no <file>" part (pin.ts).
    const r = await world({ pins: [{ file: `~/launcher/${FORGE}.json`, key: "pi.package" }] }).go();
    clean(r.rows);
    expect(r.rows.join("\n")).toContain("no x, reload needed, [y] z.json");
  });
  test("a pin key with '; reload needed; ' in a not-canonical file", async () => {
    // Fails on: the raw key in the inventory's "<key> unknown (...)" parts (pin.ts).
    const r = await world({ text: JSON.stringify({ pi: { package: OLD_PIN } }), pins: [{ file: "~/launcher/pins.json", key: FORGE }] }).go();
    clean(r.rows);
    expect(r.rows.join("\n")).toContain("x, reload needed, [y] z unknown (");
  });
});

describe("two roots whose labels encode the same stay two (OUP-642)", () => {
  test("pin files w(x).json and w[x].json keep distinct rows and freshness names", async () => {
    // Fails on: the root label in extensionLane (lane.ts): partText turned both into "w[x].json", so mergeFreshness kept one observation.
    const a = `${HOME}/launcher/w(x).json`;
    const b = `${HOME}/launcher/w[x].json`;
    const r = await world({ dryRun: true, pins: [{ file: "~/launcher/w(x).json", key: "pi.package" }, { file: "~/launcher/w[x].json", key: "pi.package" }], files: { [a]: pinFile(OLD_PIN), [b]: pinFile(OLD_PIN) } }).go();
    const names = r.seen.map((s) => s.name);
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
    expect(names).toEqual(["w[x].json:example-ext", "w[x].json#2:example-ext"]);
    expect(r.rows.map((l) => l.split(": ")[0])).toEqual(["w[x].json", "w[x].json#2"]);
  });
});
