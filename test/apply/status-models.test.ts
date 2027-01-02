// OUP-914: the "models" part of the status file (apply/status-models.ts).
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, linkSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CLAIM_FILE_MAX, ENTRY_CLAIMS_MAX, ENTRY_FILES_MAX, modelsStatus, parseClaims, realIo, type Claim, type ModelsIo, type ModelsStatus } from "../../src/apply/status-models.ts";
import { buildStatus, statusText, STATUS_MAX_BYTES } from "../../src/apply/status.ts";
import { parseApplyConfig } from "../../src/apply/config.ts";
import type { ModelsConfig } from "../../src/apply/model-notices.ts";
import { applyHost, fakeHost, fakeTypeB, testConfig } from "./host-fixture.ts";
import { scripted } from "./helpers.ts";
import { readFileSync } from "node:fs";

const base = realpathSync(mkdtempSync(join(tmpdir(), "oupdate-status-models-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const box = () => {
  const d = join(base, `b${++n}`);
  mkdirSync(d);
  return d;
};
/** A file of `size` bytes, its folders made. */
function file(path: string, size = 1) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "x".repeat(size));
  return path;
}
function link(target: string, path: string) {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
}
const list = (cfg: Partial<ModelsConfig>, env: Partial<Parameters<typeof modelsStatus>[1]> = {}) => modelsStatus({ dirs: [], sources: {}, ...cfg }, { home: base, ...env });
const byId = (s: ModelsStatus, id: string) => s.entries.find((e) => e.id === id)!;
const ids = (s: ModelsStatus) => s.entries.map((e) => e.id);
const claim = (path: string, over: Partial<Claim> = {}): Claim => ({ path, kind: "served", by: "server", why: "loaded", ...over });
const SHA = "a".repeat(40);

describe("what is listed", () => {
  test("no roots is not-configured", async () => {
    expect(await list({ claims: [] })).toMatchObject({ state: "not-configured", entries: [], readAt: null });
    expect(await modelsStatus(undefined, { home: base })).toMatchObject({ state: "not-configured" });
  });
  test("<org>/<model>, a loose folder and a loose file, largest first", async () => {
    const d = box();
    file(`${d}/org/small/config.json`, 2);
    file(`${d}/org/big/model.safetensors`, 30);
    file(`${d}/org/notes.txt`, 1);
    file(`${d}/loose/a/b.dat`, 20);
    file(`${d}/one.gguf`, 10);
    file(`${d}/.DS_Store`, 99);
    const s = await list({ dirs: [`${d}/`] });
    expect(s).toMatchObject({ state: "listed", clonesDetected: false, roots: [{ path: d, state: "read" }] });
    expect(s.entries.map((e) => [e.id, e.bytes])).toEqual([[`${d}/org/big`, 30], [`${d}/loose`, 20], [`${d}/one.gguf`, 10], [`${d}/org/small`, 2], [`${d}/org/notes.txt`, 1]]);
    expect(byId(s, `${d}/loose`)).toMatchObject({ sharedBytes: 0, source: null, claims: [], unclaimed: null });
    expect(byId(s, `${d}/loose`).modified).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(byId(s, `${d}/loose`)).not.toHaveProperty("files");
  });
  test("only a root's child is opened as an <org> folder; an empty claimed folder is claimed", async () => {
    const d = box();
    file(`${d}/org/m/config.json`);
    file(`${d}/org/mixed/inner/config.json`);
    mkdirSync(`${d}/empty`);
    const s = await list({ dirs: [d], claims: [claim(d)] });
    expect(ids(s).sort()).toEqual([`${d}/empty`, `${d}/org/m`, `${d}/org/mixed`]);
    expect(byId(s, `${d}/empty`)).toMatchObject({ bytes: 0, modified: null, unclaimed: false });
  });
  test("a link is never walked: what it points at outside the root is not counted or listed", async () => {
    const d = box();
    const outside = box();
    file(`${outside}/big.gguf`, 50);
    file(`${d}/org/m/config.json`, 2);
    link(outside, `${d}/org/m/elsewhere`);
    link(outside, `${d}/linked`);
    const s = await list({ dirs: [d] });
    expect(s.entries.map((e) => [e.id, e.bytes])).toEqual([[`${d}/org/m`, 2]]);
  });
  test("a root that is absent or unreadable says so; only an unreadable one makes the list partial", async () => {
    const d = box();
    file(`${d}/notadir`);
    const s = await list({ dirs: [`${d}/nothing`] });
    expect(s).toMatchObject({ state: "listed", roots: [{ path: `${d}/nothing`, state: "absent" }] });
    expect(await list({ extraRoots: [`${d}/notadir`] })).toMatchObject({ state: "partial", roots: [{ state: "unreadable" }] });
  });
  test("an unreadable folder inside an entry gives null sizes, and nothing is called unclaimed", async () => {
    const d = box();
    file(`${d}/shut/x`, 5);
    file(`${d}/open/x`, 5);
    chmodSync(`${d}/shut`, 0o000);
    try {
      const s = await list({ dirs: [d], claims: [] });
      expect(s.state).toBe("partial");
      expect(byId(s, `${d}/shut`)).toMatchObject({ bytes: null, sharedBytes: null, unclaimed: null });
      expect(byId(s, `${d}/open`)).toMatchObject({ bytes: 5, unclaimed: null });
    } finally {
      chmodSync(`${d}/shut`, 0o755);
    }
  });
  test("a root inside another is listed once, as itself", async () => {
    const d = box();
    file(`${d}/cache/c/x`, 5);
    file(`${d}/top/x`, 3);
    file(`${d}/top/inner/y`, 2);
    const s = await list({ dirs: [d], extraRoots: [`${d}/cache`, `${d}/top/inner`] });
    expect(s.entries.map((e) => [e.id, e.bytes])).toEqual([[`${d}/cache/c`, 5], [`${d}/top (other files)`, 3], [`${d}/top/inner/y`, 2]]);
  });
  test("hard links count once; a file held elsewhere too is shared, not freed", async () => {
    const d = box();
    file(`${d}/a/blob`, 40);
    linkSync(`${d}/a/blob`, `${d}/a/again`);
    file(`${d}/b/blob`, 7);
    mkdirSync(`${d}/c`);
    linkSync(`${d}/b/blob`, `${d}/c/same`);
    const s = await list({ dirs: [d] });
    expect([byId(s, `${d}/a`).bytes, byId(s, `${d}/a`).sharedBytes]).toEqual([40, 0]);
    expect([byId(s, `${d}/b`).bytes, byId(s, `${d}/b`).sharedBytes]).toEqual([0, 7]);
    expect([byId(s, `${d}/c`).bytes, byId(s, `${d}/c`).sharedBytes]).toEqual([0, 7]);
  });
});

describe("quantizations", () => {
  test("one entry per quantization, split parts together, the rest apart", async () => {
    const d = box();
    const m = `${d}/org/m-GGUF`;
    file(`${m}/m-Q4_K_M.gguf`, 10);
    file(`${m}/Q8_0/m-00001-of-00002.gguf`, 20);
    file(`${m}/Q8_0/m-00002-of-00002.gguf`, 21);
    file(`${m}/mmproj-F16.gguf`, 3);
    file(`${m}/README.md`, 1);
    const s = await list({ dirs: [d], claims: [claim(`${m}/Q8_0/m-00002-of-00002.gguf`)] });
    expect(s.entries.map((e) => [e.id, e.bytes, e.unclaimed])).toEqual([[`${m}/Q8_0/m-00001-of-00002.gguf`, 41, false], [`${m}/m-Q4_K_M.gguf`, 10, true], [`${m} (other files)`, 4, false]]);
    expect(s.entries[0]!.files).toEqual([`${m}/Q8_0/m-00001-of-00002.gguf`, `${m}/Q8_0/m-00002-of-00002.gguf`]);
  });
  test("one quantization, or safetensors shards, stay one entry", async () => {
    const d = box();
    file(`${d}/a/a-Q4_0-00001-of-00002.gguf`, 1);
    file(`${d}/a/a-Q4_0-00002-of-00002.gguf`, 1);
    file(`${d}/b/model-00001-of-00002.safetensors`, 1);
    file(`${d}/b/model-00002-of-00002.safetensors`, 1);
    expect(ids(await list({ dirs: [d] })).sort()).toEqual([`${d}/a`, `${d}/b`]);
  });
  test("a hub cache: quantizations are named by the snapshot links, the source by the folder and its ref", async () => {
    const d = box();
    const m = `${d}/hub/models--org--name`;
    file(`${m}/blobs/h1`, 10);
    file(`${m}/blobs/h2`, 20);
    file(`${m}/refs/main`, 0);
    writeFileSync(`${m}/refs/main`, `${SHA}\n`);
    link("../../blobs/h1", `${m}/snapshots/${SHA}/n-Q4_0.gguf`);
    link("../../blobs/h2", `${m}/snapshots/${SHA}/n-Q8_0.gguf`);
    const s = await list({ extraRoots: [d] });
    expect(s.entries.map((e) => [e.id, e.bytes])).toEqual([[`${m} (other files)`, 41], [`${m}/snapshots/${SHA}/n-Q8_0.gguf`, 20], [`${m}/snapshots/${SHA}/n-Q4_0.gguf`, 10]]);
    expect(s.entries[1]!.files).toEqual([`${m}/blobs/h2`, `${m}/snapshots/${SHA}/n-Q8_0.gguf`]);
    expect(s.entries[1]!.source).toEqual({ repo: "org/name", commit: SHA });
  });
  test("a hub cache: one quantization in two revisions is one entry", async () => {
    const d = box();
    const m = `${d}/models--org--name`;
    for (const [i, rev] of [SHA, "b".repeat(40)].entries()) {
      file(`${m}/blobs/h${i}`, 10);
      file(`${m}/blobs/g${i}`, 5);
      link(`../../blobs/h${i}`, `${m}/snapshots/${rev}/n-Q4_0.gguf`);
      link(`../../blobs/g${i}`, `${m}/snapshots/${rev}/n-Q8_0.gguf`);
    }
    expect((await list({ extraRoots: [d] })).entries.map((e) => e.bytes)).toEqual([20, 10]);
  });
  test("a source from the download records, or named by hand", async () => {
    const d = box();
    file(`${d}/org/m/config.json`);
    writeFileSync(file(`${d}/org/m/.cache/huggingface/download/config.json.metadata`), `${SHA}\nabc\n1\n`);
    file(`${d}/hand/config.json`);
    const s = await list({ dirs: [d], sources: { hand: "other/repo" } });
    expect(byId(s, `${d}/org/m`).source).toEqual({ repo: "org/m", commit: SHA });
    expect(byId(s, `${d}/hand`).source).toEqual({ repo: "other/repo", commit: null });
  });
});

describe("claims", () => {
  test("a claim on a folder covers what is under it, and one inside an entry keeps the entry; the rest is unclaimed", async () => {
    const d = box();
    file(`${d}/org/a/config.json`);
    file(`${d}/org/b/config.json`);
    file(`${d}/deep/sub/x`);
    file(`${d}/free/x`);
    const s = await list({ dirs: [d], claims: [claim(`${d}/org`, { kind: "router", until: "2027-01-01" }), claim(`${d}/deep/sub/notthere`)] });
    expect(byId(s, `${d}/org/a`)).toMatchObject({ unclaimed: false, claims: [{ kind: "router", by: "server", why: "loaded", until: "2027-01-01" }] });
    expect(byId(s, `${d}/org/b`).unclaimed).toBe(false);
    expect(byId(s, `${d}/deep`)).toMatchObject({ unclaimed: false, claims: [{ until: null }] });
    expect(byId(s, `${d}/free`)).toMatchObject({ unclaimed: true, claims: [] });
    expect(s.claimSources).toEqual([{ kind: "router", state: "read", path: null }, { kind: "served", state: "read", path: null }]);
  });
  test("a claim through a link, and a claimed folder of links, keep what they point at", async () => {
    const d = box();
    const serve = box();
    file(`${d}/cache/a/w.bin`, 2);
    file(`${d}/cache/b/w.bin`, 2);
    file(`${d}/served/config.json`);
    link(`${d}/cache/a/w.bin`, `${serve}/w.bin`);
    link(`${d}/cache/b`, `${d}/served/b`);
    const s = await list({ dirs: [d], claims: [claim(`${serve}/w.bin`), claim(`${d}/served`)] });
    expect(byId(s, `${d}/cache/a`).unclaimed).toBe(false);
    expect(byId(s, `${d}/cache/b`).unclaimed).toBe(false);
  });
  test("claim files: read, or unreadable so that nothing unclaimed is known", async () => {
    const d = box();
    file(`${d}/m/a/x`);
    file(`${d}/m/free/x`);
    const good = file(`${d}/good.json`);
    writeFileSync(good, JSON.stringify([claim(`${d}/m/a`)]));
    const empty = file(`${d}/empty.json`);
    writeFileSync(empty, "[]");
    const ok = await list({ dirs: [`${d}/m`], claimFiles: [good, empty] });
    expect(ok.claimSources).toEqual([{ kind: "served", state: "read", path: good }, { kind: null, state: "read", path: empty }]);
    expect([byId(ok, `${d}/m/a`).unclaimed, byId(ok, `${d}/m/free`).unclaimed]).toEqual([false, true]);
    const badJson = file(`${d}/bad.json`, 3);
    const badItem = file(`${d}/item.json`);
    writeFileSync(badItem, JSON.stringify([{ path: "/x", kind: "other", by: "a", why: "b" }]));
    const huge = file(`${d}/huge.json`);
    // Good JSON over the bound.
    writeFileSync(huge, `[]${" ".repeat(CLAIM_FILE_MAX)}`);
    for (const bad of [badJson, badItem, huge, `${d}/missing.json`]) {
      const s = await list({ dirs: [`${d}/m`], claimFiles: [good, bad] });
      expect(s.claimSources.at(-1)).toEqual({ kind: null, state: "unreadable", path: bad });
      expect([byId(s, `${d}/m/a`).unclaimed, byId(s, `${d}/m/free`).unclaimed]).toEqual([false, null]);
    }
  });
  test("everything in a -spare folder beside a models folder is claimed", async () => {
    const d = box();
    file(`${d}/m/a/x`);
    file(`${d}/m-spare/org/b/config.json`);
    const s = await list({ dirs: [`${d}/m`], claims: [claim(`${d}/m/gone`)] });
    expect(s.roots.map((r) => r.path)).toEqual([`${d}/m`, `${d}/m-spare`]);
    expect(byId(s, `${d}/m-spare/org/b`)).toMatchObject({ unclaimed: false, claims: [{ kind: "manifest", why: "kept on purpose" }] });
    expect(byId(s, `${d}/m/a`).unclaimed).toBe(true);
  });
});

describe("bounds", () => {
  test("a stop or a spent cap gives a partial list, never a throw, with nothing called unclaimed", async () => {
    const d = box();
    file(`${d}/a/x`);
    file(`${d}/b/x`);
    expect(await list({ dirs: [d], claims: [] }, { stopping: () => true })).toMatchObject({ state: "partial", entries: [] });
    let t = 0;
    const late = await list({ dirs: [d], claims: [] }, { now: () => 1000 * t++, capMs: 4000 });
    expect(late.state).toBe("partial");
    expect(late.entries.map((e) => e.unclaimed)).toEqual([null]);
  });
  test("a read that never answers ends at the cap", async () => {
    const d = box();
    file(`${d}/a/x`);
    const stuck: ModelsIo = { ...realIo, head: () => new Promise<string>(() => {}) };
    const s = await modelsStatus({ dirs: [d], sources: {}, claimFiles: [file(`${d}.json`)] }, { home: base, capMs: 30 }, stuck);
    expect(s).toMatchObject({ state: "partial", entries: [] });
  });
  test("a claim on a folder of top-level links keeps what they point at", async () => {
    const d = box();
    const serve = box();
    file(`${d}/cache/a/w.bin`);
    link(`${d}/cache/a`, `${d}/front/a`);
    const s = await list({ dirs: [`${d}/front`], extraRoots: [`${d}/cache`], claims: [claim(`${d}/front`)] });
    expect(byId(s, `${d}/cache/a`).unclaimed).toBe(false);
  });
  test("the file is cut to its bound, largest entries kept, and left counts the rest", async () => {
    const entry = (i: number) => ({ id: `/m/${"n".repeat(200)}${i}`, bytes: 5000 - i, sharedBytes: 0, modified: null, source: null, claims: [], unclaimed: null, removable: true });
    const listed = { state: "listed" as const, readAt: "r", roots: [], claimSources: [], entries: Array.from({ length: 3000 }, (_, i) => entry(i)), left: 0, clonesDetected: false as const };
    const text = statusText(buildStatus({ computer: "h", generatedAt: "g", now: "idle", run: { started: "s", ended: "e", rc: 0, stopped: false, settled: true, upgraded: [], failed: [] }, held: [], behind: [], models: listed }));
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(STATUS_MAX_BYTES);
    const { models } = JSON.parse(text);
    expect(models.entries[0].bytes).toBe(5000);
    expect(models.left).toBe(3000 - models.entries.length);
  });
});

describe("config and run", () => {
  const cfg = (models: unknown) => JSON.stringify({ apply: { stateDir: "/s", models } });
  test("extraRoots, claims and claimFiles are read, and a wrong one is a config error", () => {
    const c = claim("~/m");
    expect(parseApplyConfig(cfg({ extraRoots: ["~/c"], claims: [c], claimFiles: ["/f.json"] }), "hosta").models).toMatchObject({ dirs: [], extraRoots: ["~/c"], claims: [c], claimFiles: ["/f.json"] });
    expect(() => parseApplyConfig(cfg({ extraRoots: ["rel"] }), "hosta")).toThrow("models.extraRoots[0] must be an absolute path");
    expect(() => parseApplyConfig(cfg({ claimFiles: ["rel"] }), "hosta")).toThrow("models.claimFiles[0] must be an absolute path");
    for (const [bad, why] of [[{ path: "rel" }, "path"], [{ kind: "x" }, "kind"], [{ by: "" }, "by"], [{ why: 1 }, "why"], [{ until: 1 }, "until"], [{ extra: 1 }, "unknown key"]] as const) {
      expect(() => parseClaims([{ ...c, ...bad }], "claims")).toThrow(why);
    }
    expect(() => parseClaims({}, "claims")).toThrow("list");
  });
  test("a real run puts the listing in the status file", async () => {
    const d = box();
    file(`${d}/m/a/config.json`, 4);
    const dir = box();
    chmodSync(dir, 0o755);
    const h = fakeHost();
    await applyHost(testConfig({ models: { dirs: [`${d}/m`], sources: {} } }), h.exec, h.fs, { dryRun: false, statusDir: dir, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB(0).typeB });
    expect(JSON.parse(readFileSync(join(dir, "status.json"), "utf8")).models).toMatchObject({ state: "listed", entries: [{ id: `${d}/m/a`, bytes: 4 }] });
  });
});

describe("claims are followed wherever they lead", () => {
  test("a claimed folder outside every root keeps what its links point at, links of links too", async () => {
    const d = box();
    const serve = box();
    const mid = box();
    file(`${d}/a/w.bin`);
    file(`${d}/b/w.bin`);
    file(`${d}/free/w.bin`);
    link(`${d}/a/w.bin`, `${serve}/deep/w.bin`);
    link(mid, `${serve}/more`);
    link(`${d}/b`, `${mid}/b`);
    const s = await list({ dirs: [d], claims: [claim(serve)] });
    expect([byId(s, `${d}/a`).unclaimed, byId(s, `${d}/b`).unclaimed, byId(s, `${d}/free`).unclaimed]).toEqual([false, false, true]);
  });
  test("a link passed on the way to the target keeps its entry", async () => {
    const d = box();
    const serve = box();
    file(`${d}/real/w.bin`);
    link(`${d}/real/w.bin`, `${d}/middle/w.bin`);
    link(`${d}/middle/w.bin`, `${serve}/w.bin`);
    const s = await list({ dirs: [d], claims: [claim(`${serve}/w.bin`)] });
    expect(byId(s, `${d}/middle`).unclaimed).toBe(false);
  });
  test("a claim on one file keeps what the links of its whole entry point at", async () => {
    const d = box();
    file(`${d}/cache/b/w.bin`);
    file(`${d}/served/config.json`);
    link(`${d}/cache/b`, `${d}/served/b`);
    const s = await list({ dirs: [d], claims: [claim(`${d}/served/config.json`)] });
    expect(byId(s, `${d}/cache/b`).unclaimed).toBe(false);
  });
  test("a claim path that does not exist is resolved through its nearest folder that does", async () => {
    const d = box();
    const serve = box();
    file(`${d}/a/w.bin`);
    link(`${d}/a`, `${serve}/alias`);
    const s = await list({ dirs: [d], claims: [claim(`${serve}/alias/not/there`)] });
    expect(byId(s, `${d}/a`).unclaimed).toBe(false);
  });
  test("a link on the way to a claim keeps only what was claimed, not all that link points at", async () => {
    const d = box();
    const serve = box();
    file(`${d}/org/a/config.json`);
    file(`${d}/org/b/config.json`);
    link(`${d}/org`, `${serve}/alias`);
    for (const path of [`${serve}/alias/a`, `${serve}/alias/a/not/there`]) {
      const s = await list({ dirs: [d], claims: [claim(path)] });
      expect([path, byId(s, `${d}/org/a`).unclaimed, byId(s, `${d}/org/b`).unclaimed]).toEqual([path, false, true]);
    }
  });
  test("a link found under a claimed folder keeps the links it passes, without following them whole", async () => {
    const d = box();
    const serve = box();
    file(`${d}/org/a/config.json`);
    file(`${d}/org/b/config.json`);
    file(`${d}/real/w.bin`);
    link(`${d}/real/w.bin`, `${d}/middle/w.bin`);
    link(`${d}/org`, `${serve}/alias`);
    link(`${serve}/alias/a`, `${serve}/claimed/a`);
    link(`${d}/middle/w.bin`, `${serve}/claimed/w.bin`);
    const s = await list({ dirs: [d], claims: [claim(`${serve}/claimed`)] });
    expect(["org/a", "org/b", "middle", "real"].map((n) => byId(s, `${d}/${n}`).unclaimed)).toEqual([false, true, false, false]);
  });
  test("a claim whose links cannot be read on the way leaves nothing unclaimed", async () => {
    const d = box();
    const serve = box();
    file(`${d}/m/a/x`);
    file(`${serve}/real/in/x`);
    link(`${serve}/real`, `${serve}/alias`);
    const deaf: ModelsIo = { ...realIo, readlink: async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); } };
    const s = await modelsStatus({ dirs: [`${d}/m`], sources: {}, claims: [claim(`${serve}/alias/in`)] }, { home: base }, deaf);
    expect(s.entries[0]!.unclaimed).toBeNull();
  });
  test("a claim that cannot be followed or read leaves nothing unclaimed", async () => {
    const d = box();
    file(`${d}/m/a/x`);
    const shut = box();
    file(`${shut}/in/x`);
    const loop = box();
    link(`${loop}/x`, `${loop}/x`);
    const under = box();
    link(`${loop}/x`, `${under}/l`);
    chmodSync(`${shut}/in`, 0o000);
    try {
      for (const path of [shut, `${shut}/in/x`, `${loop}/x`, under]) {
        const s = await list({ dirs: [`${d}/m`], claims: [claim(path)] });
        expect([path, s.entries[0]!.unclaimed]).toEqual([path, null]);
      }
    } finally {
      chmodSync(`${shut}/in`, 0o755);
    }
  });
  test("a link in a kept entry that cannot be followed leaves nothing unclaimed", async () => {
    const d = box();
    file(`${d}/a/x`);
    file(`${d}/b/x`);
    link(`${d}/a/loop`, `${d}/a/loop`);
    const s = await list({ dirs: [d], claims: [claim(`${d}/a/x`)] });
    expect(byId(s, `${d}/b`).unclaimed).toBeNull();
  });
  test("what is left of a split folder is claimed with any of its quantizations", async () => {
    const d = box();
    file(`${d}/m/m-Q4_0.gguf`);
    file(`${d}/m/m-Q8_0.gguf`);
    file(`${d}/m/README.md`);
    const s = await list({ dirs: [d], claims: [claim(`${d}/m/m-Q4_0.gguf`)] });
    expect([byId(s, `${d}/m (other files)`).unclaimed, byId(s, `${d}/m/m-Q8_0.gguf`).unclaimed]).toEqual([false, true]);
  });
});

describe("no read outlasts the time limit", () => {
  const never = () => new Promise<never>(() => {});
  test.each(["lstat", "readdir", "readlink"] as const)("a %s under a claim path that never answers ends at the cap", async (op) => {
    const d = box();
    const mount = box();
    file(`${d}/a/x`);
    link(`${d}/a`, `${mount}/l`);
    const stuck = { ...realIo, [op]: (p: string) => (p.startsWith(mount) ? never() : (realIo[op] as (x: string) => Promise<unknown>)(p)) } as ModelsIo;
    const s = await modelsStatus({ dirs: [d], sources: {}, claims: [claim(mount)] }, { home: base, capMs: 500 }, stuck);
    expect(s.state).toBe("partial");
    expect(s.entries.map((e) => e.unclaimed)).toEqual([null]);
  });
  test("a claim file on a mount that never answers ends at the cap", async () => {
    const d = box();
    file(`${d}/a/x`);
    const stuck: ModelsIo = { ...realIo, lstat: (p) => (p.startsWith("/dead.test") ? never() : realIo.lstat(p)) };
    const s = await modelsStatus({ dirs: [d], sources: {}, claimFiles: ["/dead.test/c.json"] }, { home: base, capMs: 50 }, stuck);
    expect(s).toMatchObject({ state: "partial", entries: [] });
  });
  test("the real reader opens only a regular file, so a FIFO claim file is unreadable and does not block", async () => {
    const d = box();
    file(`${d}/a/x`);
    const fifo = `${box()}/claims.json`;
    Bun.spawnSync(["mkfifo", fifo]);
    const s = await list({ dirs: [d], claimFiles: [fifo] });
    expect(s).toMatchObject({ state: "listed", claimSources: [{ state: "unreadable" }] });
  });
  test("many claims that read alike visit each path once", async () => {
    const d = box();
    for (let i = 0; i < 50; i++) link(file(`${d}/cache/c/blob${i}`), `${d}/served/l${i}`);
    const seen = new Map<string, number>();
    const counting: ModelsIo = { ...realIo, readlink: (p) => (seen.set(p, (seen.get(p) ?? 0) + 1), realIo.readlink(p)) };
    const claims = Array.from({ length: 50 }, (_, i) => claim(`${d}/served/l${i}`));
    const s = await modelsStatus({ dirs: [d], sources: {}, claims }, { home: base }, counting);
    expect(byId(s, `${d}/cache`).claims).toHaveLength(1);
    // The walk, the links and the claims each look a bounded number of times, never once per claim.
    expect([...seen.values()].reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(200);
  });
});

describe("large and odd trees", () => {
  test("an entry of very many files is listed (no spread of its files into one call)", async () => {
    const count = 1_100_000;
    const stat = (kind: "dir" | "file", ino: number) => ({ isDirectory: () => kind === "dir", isFile: () => kind === "file", isSymbolicLink: () => false, dev: 1n, ino: BigInt(ino), nlink: 1n, size: 1n, mtimeMs: 5n }) as never;
    const virtual: ModelsIo = {
      lstat: async (p) => (/\/f\d+$/.test(p) ? stat("file", Number(p.slice(p.lastIndexOf("f") + 1))) : stat("dir", -1 - p.length)),
      readdir: async (p) => (p === "/v" ? ["m"] : p === "/v/m" ? Array.from({ length: count }, (_, i) => `f${i}`) : []),
      readlink: async () => "",
      head: async () => undefined,
    };
    const s = await modelsStatus({ dirs: ["/v"], sources: {} }, { home: base, capMs: 100_000 }, virtual);
    expect(s).toMatchObject({ state: "listed", entries: [{ id: "/v/m", bytes: count }] });
  }, 120_000);
  test("an entry's paths and claims are cut, and a cut list of paths is not removable", async () => {
    const d = box();
    for (let i = 0; i <= ENTRY_FILES_MAX; i++) file(`${d}/m/x-Q4_0-${String(i).padStart(5, "0")}-of-00999.gguf`);
    file(`${d}/m/x-Q8_0.gguf`);
    const claims = Array.from({ length: ENTRY_CLAIMS_MAX + 5 }, (_, i) => claim(`${d}/m`, { why: `w${i}` }));
    const s = await list({ dirs: [d], claims });
    const big = s.entries[0]!;
    expect([big.files!.length, big.removable, big.claims.length, big.unclaimed]).toEqual([ENTRY_FILES_MAX, false, ENTRY_CLAIMS_MAX, false]);
    expect(byId(s, `${d}/m/x-Q8_0.gguf`).removable).toBe(true);
  });
  test("one folder under two names is one root", async () => {
    const d = box();
    file(`${d}/m/a/x`);
    link(`${d}/m`, `${d}/alias`);
    const s = await list({ dirs: [`${d}/m`], extraRoots: [`${d}/alias`, `${d}/m/`] });
    expect(s.roots).toEqual([{ path: `${d}/m`, state: "read" }]);
    expect(ids(s)).toEqual([`${d}/m/a`]);
  });
  test("a folder that holds a root is listed as its own files, never as the folder", async () => {
    const d = box();
    file(`${d}/m/org/model/config.json`, 2);
    file(`${d}/m/org/model/scratch/big`, 90);
    const s = await list({ dirs: [`${d}/m`], extraRoots: [`${d}/m/org/model/scratch`] });
    expect(s.entries.map((e) => [e.id, e.bytes, e.files])).toEqual([
      [`${d}/m/org/model/scratch/big`, 90, undefined],
      [`${d}/m/org/model (other files)`, 2, [`${d}/m/org/model/config.json`]],
    ]);
  });
  test("a folder that becomes a link while it is read is dropped, not walked", async () => {
    const d = box();
    const outside = box();
    file(`${outside}/secretfile`, 50);
    file(`${d}/m/a/sub/x`);
    file(`${d}/m/a/config.json`);
    const target = `${d}/m/a/sub`;
    let swapped = false;
    const racing: ModelsIo = {
      ...realIo,
      readdir: async (p) => {
        if (p !== target || swapped) return realIo.readdir(p);
        swapped = true;
        rmSync(target, { recursive: true });
        symlinkSync(outside, target);
        return realIo.readdir(p);
      },
    };
    const s = await modelsStatus({ dirs: [`${d}/m`], sources: {}, claims: [] }, { home: base }, racing);
    expect(JSON.stringify(s)).not.toContain("secretfile");
    expect(s.state).toBe("partial");
    expect(s.entries).toMatchObject([{ id: `${d}/m/a`, bytes: null, unclaimed: null }]);
  });
  test("the listing never throws, and a run goes on", async () => {
    const bad = { dirs: [], sources: {}, get extraRoots(): string[] { throw new Error("boom"); } };
    expect(await modelsStatus(bad, { home: base })).toMatchObject({ state: "partial", entries: [] });
  });
  test("cutting the file takes model entries first: held and failed stay", () => {
    const entry = { id: "/m/a", bytes: 1, sharedBytes: 0, modified: null, source: null, claims: [], unclaimed: null, files: Array.from({ length: 200 }, (_, i) => `/m/${"n".repeat(2000)}${i}`), removable: true };
    const listed = { state: "listed" as const, readAt: "r", roots: [], claimSources: [], entries: [entry], left: 0, clonesDetected: false as const };
    const text = statusText(buildStatus({ computer: "h", generatedAt: "g", now: "idle", run: { started: "s", ended: "e", rc: 1, stopped: false, settled: false, upgraded: ["u"], failed: ["f"] }, held: [{ kind: "npm", name: "held" }], behind: [], models: listed }));
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(STATUS_MAX_BYTES);
    const doc = JSON.parse(text);
    expect([doc.held.length, doc.failed.length, doc.lastRun.upgraded.length, doc.models.entries.length, doc.models.left]).toEqual([1, 1, 1, 0, 1]);
  });
});

test("anything that throws in the status step is one note, and the run keeps its result", async () => {
  const dir = box();
  chmodSync(dir, 0o755);
  const h = fakeHost();
  // The home folder is read by earlier steps too: it fails only once the run's record is written.
  Object.defineProperty(h.fs, "home", { get: () => { if (h.files.has("/state.test/last-run.json")) throw new Error("no home"); return "/home.test"; } });
  const res = await applyHost(testConfig(), h.exec, h.fs, { dryRun: false, statusDir: dir, reviewer: scripted([], "APPROVE").r, typeB: fakeTypeB(0).typeB });
  expect(res.rc).toBe(0);
  expect(res.log.filter((l) => l.includes("status file"))).toEqual(["  note: status file not written: no home"]);
});

/** Whether this file system takes another case or another Unicode form for the same name (macOS by default). */
const probe = join(base, "probe-é");
writeFileSync(probe, "");
const folds = existsSync(join(base, "PROBE-É")) && existsSync(join(base, "probe-e\u0301"));
const firmlink = existsSync(`/System/Volumes/Data${base}`);

describe("claims and roots match a file by its identity, not by its spelling", () => {
  test.skipIf(!folds)("a claim in another case or Unicode form keeps the entry", async () => {
    const d = box();
    file(`${d}/m/Org/Modèle/config.json`);
    file(`${d}/m/free/x`);
    for (const path of [`${d}/M/ORG/MODÈLE`, `${d}/m/org/mode\u0300le/CONFIG.json`]) {
      const s = await list({ dirs: [`${d}/m`], claims: [claim(path)] });
      expect([path, byId(s, `${d}/m/Org/Modèle`).unclaimed, byId(s, `${d}/m/free`).unclaimed]).toEqual([path, false, true]);
    }
  });
  test.skipIf(!folds)("one folder written in two cases is one root", async () => {
    const d = box();
    file(`${d}/m/a/x`);
    const s = await list({ dirs: [`${d}/m`], extraRoots: [`${d}/M`] });
    expect([s.roots.length, ids(s)]).toEqual([1, [`${d}/m/a`]]);
  });
  test.skipIf(!firmlink)("a claim through the data volume's spelling keeps the entry", async () => {
    const d = box();
    file(`${d}/m/a/x`);
    file(`${d}/m/free/x`);
    for (const path of [`/System/Volumes/Data${d}/m/a`, `/System/Volumes/Data${d}/m/a/x`]) {
      const s = await list({ dirs: [`${d}/m`], claims: [claim(path)] });
      expect([byId(s, `${d}/m/a`).unclaimed, byId(s, `${d}/m/free`).unclaimed]).toEqual([false, true]);
    }
    const s = await list({ dirs: [`${d}/m`], extraRoots: [`/System/Volumes/Data${d}/m`] });
    expect(s.roots.length).toBe(1);
  });
});

describe("a claim path that is not there", () => {
  test("strictly under a listed root it is harmless", async () => {
    const d = box();
    file(`${d}/m/free/x`);
    const s = await list({ dirs: [`${d}/m`], claims: [claim(`${d}/m/gone/model`)] });
    expect(byId(s, `${d}/m/free`).unclaimed).toBe(true);
  });
  test("anywhere else, or behind a dangling link, leaves nothing unclaimed and is named", async () => {
    const d = box();
    file(`${d}/m/free/x`);
    const serve = box();
    link(`${serve}/nowhere`, `${d}/m/dangling`);
    link(`${d}/m/gone`, `${serve}/to-gone`);
    const absent = `${d}/absent-root`;
    for (const path of [`${serve}/not/there`, `${d}/m/dangling/x`, `${d}/m/dangling`, `${serve}/to-gone/x`, `${absent}/x`, absent]) {
      const s = await list({ dirs: [`${d}/m`, absent], claims: [claim(path, { kind: "router" })] });
      expect([path, byId(s, `${d}/m/free`).unclaimed]).toEqual([path, null]);
      expect(s.claimSources).toContainEqual({ kind: "router", state: "unreadable", path });
    }
  });
});

test("a -spare folder that is another name of a listed one still claims what it is", async () => {
  const d = box();
  file(`${d}/m/org/model/config.json`);
  file(`${d}/m/free/x`);
  link(`${d}/m/org`, `${d}/m-spare`);
  const whole = await list({ dirs: [`${d}/m`], extraRoots: [`${d}/m/org`], claims: [claim(`${d}/m/gone`)] });
  expect(byId(whole, `${d}/m/org/model`)).toMatchObject({ unclaimed: false, claims: [{ why: "kept on purpose" }] });
  expect(byId(whole, `${d}/m/free`).unclaimed).toBe(true);
});

test("'..' is taken after the link before it is followed", async () => {
  const d = box();
  const serve = box();
  file(`${d}/m/a/x`);
  file(`${d}/m/b/x`);
  link(`${d}/m/a`, `${serve}/l`);
  const s = await list({ dirs: [`${d}/m`], claims: [claim(`${serve}/l/../b`)] });
  expect([byId(s, `${d}/m/b`).unclaimed, byId(s, `${d}/m/a`).unclaimed]).toEqual([false, true]);
});

test("a dangling link inside a claimed folder leaves nothing unclaimed", async () => {
  const d = box();
  const serve = box();
  file(`${d}/m/free/x`);
  link(`${serve}/not-mounted/weights`, `${serve}/claimed/w`);
  const s = await list({ dirs: [`${d}/m`], claims: [claim(`${serve}/claimed`)] });
  expect(byId(s, `${d}/m/free`).unclaimed).toBeNull();
});

describe("what the engines serve", () => {
  const url = "http://127.0.0.1:8000";
  const answering = (...ids: string[]): ModelsIo => ({ ...realIo, get: async () => JSON.stringify({ data: ids.map((id) => ({ id })) }) });
  const listing = (d: string, io: ModelsIo, cfg: Partial<ModelsConfig> = {}) => modelsStatus({ dirs: [d], sources: {}, engines: [{ url }], ...cfg }, { home: base }, io);

  test("a served folder id is claimed, the rest is unclaimed", async () => {
    const d = box();
    file(`${d}/org/used/config.json`);
    file(`${d}/org/free/config.json`);
    const s = await listing(d, answering("used"));
    expect(byId(s, `${d}/org/used`)).toMatchObject({ unclaimed: false, claims: [{ kind: "served", by: url }] });
    expect(byId(s, `${d}/org/free`).unclaimed).toBe(true);
  });
  test("a split GGUF's id claims its parts", async () => {
    const d = box();
    for (const n of [1, 2]) file(`${d}/org/repo/Q4/m-Q4_K-0000${n}-of-00002.gguf`);
    file(`${d}/org/repo/m-Q8_0.gguf`);
    const s = await listing(d, answering("m-Q4_K"));
    expect(byId(s, `${d}/org/repo/Q4/m-Q4_K-00001-of-00002.gguf`).unclaimed).toBe(false);
    expect(byId(s, `${d}/org/repo/m-Q8_0.gguf`).unclaimed).toBe(true);
  });
  test("a local copy beside a hub copy of one id: both claimed, a third still unclaimed", async () => {
    const d = box();
    file(`${d}/org/big/config.json`);
    file(`${d}/models--org--big/snapshots/${SHA}/config.json`);
    file(`${d}/org/free/config.json`);
    const s = await listing(d, answering("big"));
    expect([byId(s, `${d}/org/big`).unclaimed, byId(s, `${d}/models--org--big`).unclaimed, byId(s, `${d}/org/free`).unclaimed]).toEqual([false, false, true]);
  });
  test("an id without a folder, no answer: nothing is unclaimed", async () => {
    const d = box();
    file(`${d}/org/free/config.json`);
    for (const io of [answering("elsewhere"), { ...realIo, get: async () => { throw new Error("down"); } }]) {
      const s = await listing(d, io);
      expect(byId(s, `${d}/org/free`).unclaimed).toBeNull();
    }
  });
  test("a hand list alone leaves unclaimed unknown", async () => {
    const d = box();
    file(`${d}/org/used/config.json`);
    file(`${d}/org/free/config.json`);
    const s = await modelsStatus({ dirs: [d], sources: {}, claims: [claim(`${d}/org/used`, { kind: "hand" })] }, { home: base });
    expect(byId(s, `${d}/org/free`).unclaimed).toBeNull();
  });
  test("an empty folder nobody claims is not listed", async () => {
    const d = box();
    file(`${d}/org/free/config.json`);
    mkdirSync(`${d}/empty`);
    expect(ids(await listing(d, answering()))).toEqual([`${d}/org/free`]);
  });
  test("what a removal left is a leftover and no entry, also deeper in a folder", async () => {
    const d = box();
    file(`${d}/org/.oupdate-removing-t-old/config.json`);
    file(`${d}/org/repo/m-Q8_0.gguf`);
    file(`${d}/org/repo/.oupdate-deleting-t-m-Q4_K.gguf`);
    const s = await listing(d, answering());
    expect(s.leftovers?.toSorted((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: `${d}/org/.oupdate-removing-t-old`, state: "removing" },
      { path: `${d}/org/repo/.oupdate-deleting-t-m-Q4_K.gguf`, state: "deleting" },
    ]);
    expect(ids(s).some((id) => id.includes(".oupdate-removing-"))).toBe(false);
  });
  test("a served folder deeper inside an entry, beside a copy of the same name: never unclaimed", async () => {
    const d = box();
    file(`${d}/org/.cache/x`);
    file(`${d}/org/big/config.json`);
    file(`${d}/team/org/big/config.json`);
    file(`${d}/models--org--big/snapshots/${SHA}/config.json`);
    const s = await listing(d, answering("big"));
    expect(s.entries.filter((e) => e.unclaimed === true)).toEqual([]);
  });
  test("the id's case does not matter: every spelling is claimed", async () => {
    const d = box();
    file(`${d}/a/Big/config.json`);
    file(`${d}/b/big/config.json`);
    file(`${d}/org/free/config.json`);
    const s = await listing(d, answering("big"));
    expect([byId(s, `${d}/a/Big`).unclaimed, byId(s, `${d}/b/big`).unclaimed, byId(s, `${d}/org/free`).unclaimed]).toEqual([false, false, true]);
  });
  test("a link named by the id claims what it points at", async () => {
    const d = box();
    file(`${d}/org/big-v2/config.json`);
    file(`${d}/org/free/config.json`);
    link(`${d}/org/big-v2`, `${d}/big`);
    const s = await listing(d, answering("big"));
    expect(byId(s, `${d}/org/big-v2`).unclaimed).toBe(false);
    expect(byId(s, `${d}/org/free`).unclaimed).toBe(true);
  });
  test("a link and its target of one name are one place", async () => {
    const d = box();
    file(`${d}/org/used/config.json`);
    file(`${d}/org/free/config.json`);
    link(`${d}/org/used`, `${d}/used`);
    expect(byId(await listing(d, answering("used")), `${d}/org/free`).unclaimed).toBe(true);
  });
  test("an id with its org, and a spare twin, do not blind the list", async () => {
    const d = box();
    file(`${d}/m/org/used/config.json`);
    file(`${d}/m/org/free/config.json`);
    file(`${d}/m-spare/org/used/config.json`);
    for (const id of ["org/used", "used"]) expect(byId(await listing(`${d}/m`, answering(id)), `${d}/m/org/free`).unclaimed).toBe(true);
  });
  test("a leftover inside a split folder is not also offered as a copy", async () => {
    const d = box();
    file(`${d}/org/repo/m-Q8_0.gguf`);
    file(`${d}/org/repo/m-Q4_K.gguf`);
    file(`${d}/org/repo/.oupdate-deleting-t-m-Q2_K.gguf`);
    const s = await listing(d, answering());
    expect(s.entries.filter((e) => e.removable && (e.files ?? [e.id]).some((p) => p.includes(".oupdate-")))).toEqual([]);
    expect(ids(s).filter((id) => id.includes(".oupdate-"))).toEqual([]);
  });
  test("a root that is itself the served model folder is not unclaimed beside a copy of its name", async () => {
    const d = box();
    file(`${d}/m/org/big/w.safetensors`);
    file(`${d}/m/models--org--big/snapshots/${SHA}/config.json`);
    const s = await listing(`${d}/m`, answering("big"), { extraRoots: [`${d}/m/org/big`] });
    expect(s.entries.filter((e) => e.unclaimed === true)).toEqual([]);
  });
  test("a hub's lock folder and oUpdate's own old and staging folders are no second place", async () => {
    const d = box();
    file(`${d}/models--org--big/snapshots/${SHA}/config.json`);
    for (const beside of [".locks/models--org--big/x.lock", ".oupdate-old/org/big/config.json", ".oupdate-new/org/big/config.json"]) file(`${d}/${beside}`);
    file(`${d}/org/free/config.json`);
    expect(byId(await listing(d, answering("big")), `${d}/org/free`).unclaimed).toBe(true);
  });
  test("an engine's url must be this computer", () => {
    const cfg = (u: string) => JSON.stringify({ apply: { stateDir: "/s", models: { dirs: ["/m"], engines: [{ url: u }] } } });
    expect(parseApplyConfig(cfg(`${url}/`), "t").models?.engines).toEqual([{ url }]);
    for (const bad of ["http://example.com:80", "https://127.0.0.1:1", "http://127.0.0.1.example.com:1"]) expect(() => parseApplyConfig(cfg(bad), "t")).toThrow("engines");
  });
});
