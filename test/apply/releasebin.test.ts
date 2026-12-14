// The release-binary lane (apply.releaseBinaries, versioned-dir shape): every check passes before a version directory
// appears, a failed check holds and writes nothing, and the old version is never touched. No network, no real files:
// the env is an in-memory tree and the vendor's release list is a value.
import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type { GhRelease } from "../../src/apply/appbundle.ts";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TooBigError } from "../../src/apply/appbundle.ts";
import { realBinEnv, releaseBinaryUpgrade, type BinEnv, type ReleaseBinary } from "../../src/apply/releasebin.ts";

const DIR = "/home.test/.example-engine/bin";
const REPO = "example-org/example-engine";
/** The userinfo separator, built apart so no source line reads as an email address. */
const AT = "@";
const NOW = new Date("2026-12-13T12:00:00Z");
const BYTES = "new engine bytes";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const url = (tag: string) => `https://github.com/${REPO}/releases/download/${tag}/example-engine-darwin-arm64`;

const rb = (over: Partial<ReleaseBinary> = {}): ReleaseBinary => ({
  name: "example-engine",
  source: { kind: "github", repo: REPO, asset: "^example-engine-darwin-arm64$" },
  install: { shape: "versioned-dir", dir: DIR, binary: "example-engine", marker: "verified" },
  sha256: { source: "asset-digest" },
  cooldownDays: 2,
  maxBytes: 512 * 1024 * 1024,
  ...over,
});

const release = (tag: string, o: { published?: string | null; assets?: { name: string; browser_download_url: string; digest?: string }[] } = {}): GhRelease & { published_at?: string } => ({
  tag_name: tag,
  prerelease: false,
  draft: false,
  ...(o.published === null ? {} : { published_at: o.published ?? "2026-12-01T00:00:00Z" }),
  assets: o.assets ?? [{ name: "example-engine-darwin-arm64", browser_download_url: url(tag), digest: `sha256:${sha(BYTES)}` }],
});

/** An in-memory tree: files by path, directories as the prefixes of the files. */
function world(o: { files?: Record<string, string>; releases?: (GhRelease & { published_at?: string })[]; payload?: Record<string, string>; failRename?: boolean; releasesThrow?: boolean; emptyDirs?: Record<string, number>; ages?: Record<string, number>; mtimeThrows?: boolean } = {}) {
  const empties = new Map(Object.entries(o.emptyDirs ?? {}));
  const files = new Map(Object.entries(o.files ?? { [`${DIR}/1.0.0/example-engine`]: "old bytes" }));
  const events: string[] = [];
  const modes = new Map<string, number>();
  const claimed = new Set<string>();
  const env: BinEnv = {
    releases: async () => {
      if (o.releasesThrow) throw new Error("offline");
      return o.releases ?? [release("v1.1.0")];
    },
    download: async (u, dest) => {
      events.push(`download ${u}`);
      const bytes = (o.payload ?? { [url("v1.1.0")]: BYTES })[u];
      if (bytes === undefined) throw new Error("HTTP 404");
      files.set(dest, bytes);
    },
    sha256: async (f) => sha(files.get(f) ?? ""),
    size: async (f) => (files.get(f) ?? "").length,
    exists: async (p) => empties.has(p) || claimed.has(p) || files.has(p) || [...files.keys()].some((k) => k.startsWith(`${p}/`)),
    listDir: async (d) => [...new Set([...files.keys(), ...empties.keys()].filter((k) => k.startsWith(`${d}/`)).map((k) => k.slice(d.length + 1).split("/")[0]!))],
    mtimeMs: async (p) => {
      if (o.mtimeThrows) throw new Error("EIO");
      return NOW.getTime() - (o.ages?.[p] ?? empties.get(p) ?? 0);
    },
    isRealDir: async () => true,
    unlink: async (p) => {
      events.push(`unlink ${p}`);
      if (!files.delete(p)) throw new Error("ENOENT");
    },
    rmdir: async (p) => {
      events.push(`rmdir ${p}`);
      if ([...files.keys()].some((k) => k.startsWith(`${p}/`))) throw new Error("ENOTEMPTY");
      empties.delete(p);
    },
    mkdir: async (p) => void events.push(`mkdir ${p}`),
    claim: async (p) => {
      if (claimed.has(p) || files.has(p) || [...files.keys()].some((k) => k.startsWith(`${p}/`))) return false;
      claimed.add(p);
      events.push(`claim ${p}`);
      return true;
    },
    rename: async (from, to) => {
      events.push(`rename ${from} ${to}`);
      if (o.failRename) throw new Error("EXDEV");
      claimed.delete(to);
      for (const k of [...files.keys()]) if (k === from || k.startsWith(`${from}/`)) {
        files.set(to + k.slice(from.length), files.get(k)!);
        files.delete(k);
      }
    },
    remove: async (p) => {
      events.push(`remove ${p}`);
      claimed.delete(p);
      for (const k of [...files.keys()]) if (k === p || k.startsWith(`${p}/`)) files.delete(k);
    },
    writeText: async (p, t) => void files.set(p, t),
    chmod: async (p, m) => void modes.set(p, m),
  };
  return { env, files, events, modes, claimed, empties };
}
const run = (w: ReturnType<typeof world>, e: ReleaseBinary = rb(), o: { dryRun?: boolean } = {}) => releaseBinaryUpgrade(w.env, e, { dryRun: o.dryRun ?? false, now: NOW, stageId: "s1" });
const stages = (w: ReturnType<typeof world>) => [...w.files.keys()].filter((k) => k.includes(".oupdate-"));

describe("release-binary lane, versioned-dir", () => {
  test("a newer stable release past its cooldown is installed beside the old one, with the marker and mode 755; the old version is untouched", async () => {
    // Fails on: the install sequence in releaseBinaryUpgrade (releasebin.ts): no new version directory, no marker, or the old directory changed.
    const w = world();
    const r = await run(w);
    expect(r.status).toBe("upgraded");
    expect(w.files.get(`${DIR}/1.1.0/example-engine`)).toBe(BYTES);
    expect(w.files.get(`${DIR}/1.1.0/example-engine.verified`)).toBe(`${sha(BYTES)} ${BYTES.length}\n`);
    expect(w.files.get(`${DIR}/1.0.0/example-engine`)).toBe("old bytes");
    expect(w.modes.get(`${DIR}/.oupdate-1.1.0.s1.tmp/example-engine`)).toBe(0o755);
    expect(stages(w)).toEqual([]);
    expect(r.note).toBe("example-engine 1.0.0 -> 1.1.0 installed beside the old version");
  });
  test("without the marker key no marker file is written", async () => {
    // Fails on: the marker branch in releaseBinaryUpgrade (releasebin.ts): a marker was written for an entry that did not ask for one.
    const w = world();
    await run(w, rb({ install: { shape: "versioned-dir", dir: DIR, binary: "example-engine" } }));
    expect(w.files.has(`${DIR}/1.1.0/example-engine`)).toBe(true);
    expect(w.files.has(`${DIR}/1.1.0/example-engine.verified`)).toBe(false);
  });
  test("a release inside its cooldown is held with the reason, and nothing is downloaded", async () => {
    // Fails on: the cooldown verdict in releaseBinaryUpgrade (releasebin.ts): a release one hour old was installed.
    const w = world({ releases: [release("v1.1.0", { published: "2026-12-13T11:00:00Z" })] });
    const r = await run(w);
    expect(r.status).toBe("held");
    expect(r.note).toBe("example-engine 1.1.0 held: 1.0 h old, cooldown 2 d");
    expect(w.events).toEqual([]);
  });
  test("a compromised release that publishes its own matching digest: held by the cooldown on day 1, installed on day 8", async () => {
    // Eval shape of a swapped vendor binary (inert placeholder bytes): the digest comes from the same release as the asset, so
    // the digest and size checks pass; only the cooldown holds it. Fails on: the cooldown verdict (day 1) and, on day 8, shows what the lane does not look at.
    const BAD = "compromised engine bytes (inert placeholder)";
    const asset = [{ name: "example-engine-darwin-arm64", browser_download_url: url("v1.1.0"), digest: `sha256:${sha(BAD)}` }];
    const day1 = world({ releases: [release("v1.1.0", { published: "2026-12-12T10:00:00Z", assets: asset })], payload: { [url("v1.1.0")]: BAD } });
    const held = await run(day1);
    expect(held.status).toBe("held");
    expect(day1.events).toEqual([]);
    const day8 = world({ releases: [release("v1.1.0", { published: "2026-12-05T12:00:00Z", assets: asset })], payload: { [url("v1.1.0")]: BAD } });
    const up = await run(day8);
    expect(up.status).toBe("upgraded");
    expect(day8.files.get(`${DIR}/1.1.0/example-engine`)).toBe(BAD);
  });
  test("a release with no publish time is held: the age gate fails closed", async () => {
    // Fails on: the published_at read in releaseBinaryUpgrade (releasebin.ts): an unknown time read as old enough.
    const w = world({ releases: [release("v1.1.0", { published: null })] });
    const r = await run(w);
    expect(r.status).toBe("held");
    expect(r.note).toBe("example-engine 1.1.0 held: publish time unknown");
    expect(w.events).toEqual([]);
  });
  test("cooldownDays 0 turns the wait off", async () => {
    // Fails on: the days value passed to cooldownVerdict in releaseBinaryUpgrade (releasebin.ts): a fixed default ignored the entry's setting.
    const w = world({ releases: [release("v1.1.0", { published: "2026-12-13T11:59:00Z" })] });
    expect((await run(w, rb({ cooldownDays: 0 }))).status).toBe("upgraded");
  });
  test("an asset with no published sha256 is held, never installed", async () => {
    // Fails on: the digest requirement in releaseBinaryUpgrade (releasebin.ts): an unverified asset was downloaded and installed.
    const w = world({ releases: [release("v1.1.0", { assets: [{ name: "example-engine-darwin-arm64", browser_download_url: url("v1.1.0") }] })] });
    const r = await run(w);
    expect(r.status).toBe("held");
    expect(r.note).toBe("example-engine 1.1.0 held: the asset has no published sha256 digest");
    expect(w.events).toEqual([]);
  });
  test("a digest that is not a sha256 is held", async () => {
    // Fails on: the digest format check in releaseBinaryUpgrade (releasebin.ts): a md5 or truncated digest was compared and installed.
    const w = world({ releases: [release("v1.1.0", { assets: [{ name: "example-engine-darwin-arm64", browser_download_url: url("v1.1.0"), digest: "md5:abc" }] })] });
    expect((await run(w)).status).toBe("held");
    expect(w.events).toEqual([]);
  });
  test("a downloaded file whose sha256 differs from the vendor's is held, the stage is removed and no version directory appears", async () => {
    // Fails on: the sha256 compare in releaseBinaryUpgrade (releasebin.ts): bytes that do not match the published digest were installed.
    const w = world({ payload: { [url("v1.1.0")]: "tampered bytes" } });
    const r = await run(w);
    expect(r.status).toBe("held");
    expect(r.note).toBe(`example-engine 1.1.0 held: sha256 ${sha("tampered bytes")} is not the vendor's ${sha(BYTES)}`);
    expect(w.files.has(`${DIR}/1.1.0/example-engine`)).toBe(false);
    expect(stages(w)).toEqual([]);
  });
  test.each([
    ["no asset matches", []],
    ["two assets match", [{ name: "example-engine-darwin-arm64", browser_download_url: url("v1.1.0"), digest: `sha256:${sha(BYTES)}` }, { name: "example-engine-darwin-arm64", browser_download_url: url("v1.1.0"), digest: `sha256:${sha(BYTES)}` }]],
  ])("%s: held, nothing downloaded", async (_what, assets) => {
    // Fails on: the exactly-one-asset rule in releaseBinaryUpgrade (releasebin.ts): the first of several, or none, was taken.
    const w = world({ releases: [release("v1.1.0", { assets })] });
    const r = await run(w);
    expect(r.status).toBe("held");
    expect(r.note).toContain("assets match the pattern, exactly one is required");
    expect(w.events).toEqual([]);
  });
  test("a download url off the project's release path is held", async () => {
    // Fails on: the url prefix check in releaseBinaryUpgrade (releasebin.ts): an asset pointing at another host was fetched.
    const bad = { name: "example-engine-darwin-arm64", browser_download_url: "https://evil.example/x", digest: `sha256:${sha(BYTES)}` };
    const w = world({ releases: [release("v1.1.0", { assets: [bad] })] });
    const r = await run(w);
    expect(r.status).toBe("held");
    expect(r.note).toContain("download url is not on the project's release path");
    expect(w.events).toEqual([]);
  });
  test.each([
    ["dot segments to another repo", `https://github.com/${REPO}/releases/download/../../../../attacker/repo/releases/download/v1.1.0/e`],
    ["userinfo", `https://x${AT}github.com/${REPO}/releases/download/v1.1.0/e`],
    ["http", `http://github.com/${REPO}/releases/download/v1.1.0/e`],
    ["a port", `https://github.com:444/${REPO}/releases/download/v1.1.0/e`],
    ["another host", `https://evil.example/${REPO}/releases/download/v1.1.0/e`],
    ["another repo", "https://github.com/other-org/other/releases/download/v1.1.0/e"],
  ])("a download url with %s is held, nothing downloaded", async (_what, bad) => {
    // Fails on: the onReleasePath call in releaseBinaryUpgrade (releasebin.ts): a string prefix test fetched a url that resolves to another repository.
    const a = { name: "example-engine-darwin-arm64", browser_download_url: bad, digest: `sha256:${sha(BYTES)}` };
    const w = world({ releases: [release("v1.1.0", { assets: [a] })] });
    const r = await run(w);
    expect(r.status).toBe("held");
    expect(r.note).toContain("download url is not on the project's release path");
    expect(w.events).toEqual([]);
  });
  test.each([
    ["a release without assets", { ...release("v1.1.0"), assets: undefined }],
    ["an asset without a url", release("v1.1.0", { assets: [{ name: "example-engine-darwin-arm64", digest: `sha256:${sha(BYTES)}` } as never] })],
    ["an asset that is null", release("v1.1.0", { assets: [null as never, { name: "example-engine-darwin-arm64", digest: `sha256:${sha(BYTES)}` } as never] })],
    ["a numeric digest", release("v1.1.0", { assets: [{ name: "example-engine-darwin-arm64", browser_download_url: url("v1.1.0"), digest: 5 as never }] })],
  ])("malformed release data (%s) is a held entry with a reason, never a throw", async (_what, rel) => {
    // Fails on: the shape checks on assets, asset url and digest in releaseBinaryUpgrade (releasebin.ts): a TypeError escaped the lane and skipped the entries after it.
    const w = world({ releases: [rel as never] });
    const r = await run(w);
    expect(r.status).toBe("held");
    expect(r.note).toMatch(/^example-engine 1\.1\.0 held: .+/);
    expect(w.events).toEqual([]);
  });
  test("a release list with a null or tagless entry skips it and still reads the others", async () => {
    // Fails on: the entry filter before latestStable in releaseBinaryUpgrade (releasebin.ts): a null entry threw.
    const w = world({ releases: [null as never, { assets: [] } as never, release("v1.1.0")] });
    expect((await run(w)).status).toBe("upgraded");
  });
  test("a release whose tag is not a string (an array that prints as a tag) is skipped, never a throw", async () => {
    // Fails on: the typeof tag_name check in the entry filter of releaseBinaryUpgrade (releasebin.ts): String(["v9.9.9"]) matches the stable-tag pattern, so the entry became the newest release and newer() threw a TypeError.
    const w = world({ releases: [{ ...release("v1.1.0"), tag_name: ["v9.9.9"] } as never] });
    const r = await run(w);
    expect(r.status).toBe("current");
    expect(w.events).toEqual([]);
  });
  test("a release list that is not a list is failed", async () => {
    // Fails on: the Array.isArray check in releaseBinaryUpgrade (releasebin.ts): the error escaped the lane.
    const w = world({ releases: {} as never });
    expect((await run(w)).status).toBe("failed");
  });
  test("a version directory of the release's version that has no binary is held and never overwritten", async () => {
    // Fails on: the exists check before the download in releaseBinaryUpgrade (releasebin.ts): an existing version directory was replaced.
    const w = world({ files: { [`${DIR}/1.0.0/example-engine`]: "old", [`${DIR}/1.1.0/notes.txt`]: "unfinished" } });
    const r = await run(w);
    expect(r.status).toBe("held");
    expect(r.note).toBe("example-engine 1.1.0 held: the version directory is present without the binary");
    expect(w.files.get(`${DIR}/1.1.0/notes.txt`)).toBe("unfinished");
    expect(w.events.filter((e) => e.startsWith("download") || e.startsWith("rename"))).toEqual([]);
  });
  test("a release whose version is already installed with its binary is current: its directory is never fetched again", async () => {
    // Fails on: the installed-version read in releaseBinaryUpgrade (releasebin.ts): the newest directory was not counted and the version was downloaded over it.
    const w = world({ files: { [`${DIR}/1.0.0/example-engine`]: "old", [`${DIR}/1.1.0/example-engine`]: "already here" } });
    expect((await run(w)).status).toBe("current");
    expect(w.events).toEqual([]);
    expect(w.files.get(`${DIR}/1.1.0/example-engine`)).toBe("already here");
  });
  test("a version directory that appears during the download is not overwritten and the stage is removed", async () => {
    // Fails on: the exists re-check before the rename in releaseBinaryUpgrade (releasebin.ts): a directory another run made was replaced.
    const w = world();
    const download = w.env.download;
    w.env.download = async (u, d) => {
      await download(u, d);
      w.files.set(`${DIR}/1.1.0/example-engine`, "someone else");
    };
    const r = await run(w);
    expect(r.status).toBe("held");
    expect(r.note).toBe("example-engine 1.1.0 held: the version directory appeared during the install");
    expect(w.files.get(`${DIR}/1.1.0/example-engine`)).toBe("someone else");
    expect(stages(w)).toEqual([]);
  });
  test("a dry run reads the release list only: nothing downloaded, nothing written", async () => {
    // Fails on: the dryRun return in releaseBinaryUpgrade (releasebin.ts): a dry run downloaded and installed.
    const w = world();
    const r = await run(w, rb(), { dryRun: true });
    expect(r.status).toBe("dry-run");
    expect(r.note).toBe("example-engine: would install 1.1.0 beside 1.0.0");
    expect(w.events).toEqual([]);
  });
  test("nothing newer is current; nothing installed is current and nothing is fetched into the directory", async () => {
    // Fails on: the newer() test and the installed-version read in releaseBinaryUpgrade (releasebin.ts): an equal or older release, or an empty directory, was installed.
    expect((await run(world({ releases: [release("v1.0.0")] }))).status).toBe("current");
    const none = world({ files: {} });
    const r = await run(none);
    expect(r.status).toBe("current");
    expect(none.events).toEqual([]);
  });
  test("a release older than the installed version is never installed: no downgrade", async () => {
    // Fails on: the newer(latest, installed) test in releaseBinaryUpgrade (releasebin.ts): any release different from the installed one was installed, so 1.2.0 went back to 1.1.0.
    const w = world({ files: { [`${DIR}/1.2.0/example-engine`]: "newest" }, releases: [release("v1.1.0")] });
    const r = await run(w);
    expect(r.status).toBe("current");
    expect(w.events).toEqual([]);
    expect(w.files.has(`${DIR}/1.1.0/example-engine`)).toBe(false);
  });
  test.each([
    ["the highest first", [`${DIR}/1.2.0/example-engine`, `${DIR}/1.0.0/example-engine`]],
    ["the highest last", [`${DIR}/1.0.0/example-engine`, `${DIR}/1.2.0/example-engine`]],
  ])("the highest installed version is the one compared, whatever the listing order (%s)", async (_what, paths) => {
    // Fails on: the highest-version pick in the installed-version loop of releaseBinaryUpgrade (releasebin.ts): the first or the last directory listed was compared, so 1.1.5 was installed over 1.2.0 (or 1.2.1 was missed).
    const files = Object.fromEntries(paths.map((p) => [p, "bytes"]));
    const w = world({ files, releases: [release("v1.1.5")] });
    expect((await run(w)).status).toBe("current");
    expect(w.events).toEqual([]);
    const w2 = world({ files, releases: [release("v1.2.1")], payload: { [url("v1.2.1")]: BYTES } });
    const r2 = await run(w2);
    expect(r2.status).toBe("upgraded");
    expect(r2.note).toBe("example-engine 1.2.0 -> 1.2.1 installed beside the old version");
  });
  test("a prerelease and a draft are ignored", async () => {
    // Fails on: latestStable in releaseBinaryUpgrade (releasebin.ts): a prerelease newer than the stable one was installed.
    const pre = { ...release("v2.0.0"), prerelease: true };
    expect((await run(world({ releases: [pre, { ...release("v2.0.1"), draft: true }, release("v1.0.0")] }))).status).toBe("current");
  });
  test("a rename that fails is failed, the stage is removed and no version directory appears", async () => {
    // Fails on: the catch around the install in releaseBinaryUpgrade (releasebin.ts): the stage stayed behind or the error escaped the lane.
    const w = world({ failRename: true });
    const r = await run(w);
    expect(r.status).toBe("failed");
    expect(r.note).toBe("example-engine 1.1.0 failed: EXDEV");
    expect(w.files.has(`${DIR}/1.1.0/example-engine`)).toBe(false);
    expect(stages(w)).toEqual([]);
  });
  test("a release list that cannot be read is failed, not held", async () => {
    // Fails on: the catch around the release read in releaseBinaryUpgrade (releasebin.ts): the error escaped the lane.
    const r = await run(world({ releasesThrow: true }));
    expect(r.status).toBe("failed");
    expect(r.note).toBe("example-engine: the release list could not be read: offline");
  });
  test("a stage left by an earlier run is neither reused nor merged: this run stages under its own name", async () => {
    // Fails on: the per-run stage name in releaseBinaryUpgrade (releasebin.ts): a fixed name reused a leftover (or a concurrent run's) stage and merged its files.
    const w = world({ files: { [`${DIR}/1.0.0/example-engine`]: "old", [`${DIR}/.oupdate-1.1.0.s0.tmp/stale`]: "leftover" } });
    await run(w);
    expect(w.files.has(`${DIR}/1.1.0/stale`)).toBe(false);
    expect(w.files.get(`${DIR}/1.1.0/example-engine`)).toBe(BYTES);
    expect(w.files.get(`${DIR}/.oupdate-1.1.0.s0.tmp/stale`)).toBe("leftover");
  });
  test("two runs with no stageId get different stage names", async () => {
    // Fails on: the random default of stageId in releaseBinaryUpgrade (releasebin.ts): every run staged under one name.
    const names = new Set<string>();
    for (let i = 0; i < 2; i++) {
      const w = world();
      await releaseBinaryUpgrade(w.env, rb(), { dryRun: false, now: NOW });
      for (const e of w.events) if (e.startsWith("mkdir ")) names.add(e);
    }
    expect(names.size).toBe(2);
  });
  test("the version directory is made by the atomic claim just before the rename, and the rename follows it", async () => {
    // Fails on: the claim before the rename in releaseBinaryUpgrade (releasebin.ts): the rename ran without claiming, so it could replace a directory made after the last exists check.
    const w = world();
    await run(w);
    const claim = w.events.indexOf(`claim ${DIR}/1.1.0`);
    expect(claim).toBeGreaterThan(-1);
    expect(w.events[claim + 1]).toBe(`rename ${DIR}/.oupdate-1.1.0.s1.tmp ${DIR}/1.1.0`);
  });
  test("a failed rename after the claim removes the claimed empty directory", async () => {
    // Fails on: the claimed cleanup in the catch of releaseBinaryUpgrade (releasebin.ts): an empty version directory was left, so every later run held on it.
    const w = world({ failRename: true });
    await run(w);
    expect(w.claimed.size).toBe(0);
  });
  test("a file whose size differs from the one the release lists is held, nothing installed", async () => {
    // Fails on: the size compare in releaseBinaryUpgrade (releasebin.ts): bytes of another length than the API's asset.size were installed.
    const a = { name: "example-engine-darwin-arm64", browser_download_url: url("v1.1.0"), digest: `sha256:${sha(BYTES)}`, size: BYTES.length + 1 };
    const w = world({ releases: [release("v1.1.0", { assets: [a] })] });
    const r = await run(w);
    expect(r.status).toBe("held");
    expect(r.note).toBe(`example-engine 1.1.0 held: the file is ${BYTES.length} bytes, the release lists ${BYTES.length + 1}`);
    expect(w.files.has(`${DIR}/1.1.0/example-engine`)).toBe(false);
    expect(stages(w)).toEqual([]);
  });
  test("a matching listed size installs", async () => {
    // Fails on: the size compare in releaseBinaryUpgrade (releasebin.ts): an equal size was held.
    const a = { name: "example-engine-darwin-arm64", browser_download_url: url("v1.1.0"), digest: `sha256:${sha(BYTES)}`, size: BYTES.length };
    expect((await run(world({ releases: [release("v1.1.0", { assets: [a] })] }))).status).toBe("upgraded");
  });
  test.each([["a string", "5"], ["null", null], ["negative", -1], ["NaN", Number.NaN]])("an asset whose listed size is %s is held, nothing downloaded", async (_what, size) => {
    // Fails on: the listed-size type check in releaseBinaryUpgrade (releasebin.ts): a non-number size skipped both the cap and the size compare.
    const a = { name: "example-engine-darwin-arm64", browser_download_url: url("v1.1.0"), digest: `sha256:${sha(BYTES)}`, size } as never;
    const w = world({ releases: [release("v1.1.0", { assets: [a] })] });
    const r = await run(w);
    expect(r.status).toBe("held");
    expect(r.note).toBe("example-engine 1.1.0 held: the asset's listed size is not a number");
    expect(w.events).toEqual([]);
  });
  test("an asset listed over the byte cap is held before any download", async () => {
    // Fails on: the listed-size cap check in releaseBinaryUpgrade (releasebin.ts): a 2 GB asset was downloaded.
    const a = { name: "example-engine-darwin-arm64", browser_download_url: url("v1.1.0"), digest: `sha256:${sha(BYTES)}`, size: 101 };
    const w = world({ releases: [release("v1.1.0", { assets: [a] })] });
    const r = await run(w, rb({ maxBytes: 100 }));
    expect(r.status).toBe("held");
    expect(r.note).toBe("example-engine 1.1.0 held: the asset is 101 bytes, over the 100 byte cap");
    expect(w.events).toEqual([]);
  });
  test("a download that outgrows the cap (TooBigError) is held, the stage removed; a file over the cap with no listed size is held too", async () => {
    // Fails on: the TooBigError catch and the written-size cap check in releaseBinaryUpgrade (releasebin.ts): an over-cap file was installed or the run failed instead of holding.
    const w = world();
    w.env.download = async () => { throw new TooBigError(5); };
    const r = await run(w, rb({ maxBytes: 5 }));
    expect(r.status).toBe("held");
    expect(r.note).toBe("example-engine 1.1.0 held: the download is larger than the 5 byte cap");
    expect(stages(w)).toEqual([]);
    const w2 = world();
    const r2 = await run(w2, rb({ maxBytes: BYTES.length - 1 }));
    expect(r2.status).toBe("held");
    expect(r2.note).toBe(`example-engine 1.1.0 held: the file is ${BYTES.length} bytes, over the ${BYTES.length - 1} byte cap`);
    expect(stages(w2)).toEqual([]);
  });
});

describe("leftovers of a killed run", () => {
  const H = 3600_000;
  const stale = (name: string) => `${DIR}/${name}`;
  test("a stage older than a day is removed with a log line; a younger one, and a directory that is not one of this lane's stages, stay", async () => {
    // Fails on: the stage sweep in releaseBinaryUpgrade (releasebin.ts): stages of killed runs (up to the byte cap each) accumulated forever, or a younger or foreign directory was deleted.
    const w = world({
      files: { [`${DIR}/1.0.0/example-engine`]: "old", [stale(".oupdate-1.1.0.dead.tmp/example-engine")]: "half", [stale(".oupdate-1.1.0.dead.tmp/.oupdate-stage")]: "dead", [stale(".oupdate-1.1.0.recent.tmp/example-engine")]: "half", [stale(".oupdate-1.1.0.recent.tmp/.oupdate-stage")]: "recent", [stale(".oupdate-notes/x")]: "mine", [stale(".oupdate-notes/.oupdate-stage")]: "m", [stale("backup.tmp/x")]: "mine" },
      ages: { [stale(".oupdate-1.1.0.dead.tmp")]: 25 * H, [stale(".oupdate-1.1.0.recent.tmp")]: 23 * H, [stale(".oupdate-notes")]: 99 * 24 * H, [stale("backup.tmp")]: 99 * 24 * H },
    });
    const r = await run(w);
    expect(r.log).toContain("  example-engine: removed the stage .oupdate-1.1.0.dead.tmp a killed run left (older than 1 day)");
    expect([...w.files.keys()].filter((k) => k.includes(".oupdate-1.1.0.dead.tmp"))).toEqual([]);
    for (const keep of [".oupdate-1.1.0.recent.tmp/example-engine", ".oupdate-notes/x", "backup.tmp/x"]) expect(w.files.has(stale(keep))).toBe(true);
  });
  test("an empty version directory older than an hour is removed and the install goes on; a younger one is held on, never removed", async () => {
    // Fails on: the empty-version sweep in releaseBinaryUpgrade (releasebin.ts): a killed run's empty claim held every later run forever, or a claim of a live run was removed.
    const old = world({ emptyDirs: { [`${DIR}/1.1.0`]: 2 * H } });
    const r = await run(old);
    expect(r.log).toContain("  example-engine: removed the empty version directory 1.1.0 a killed run left (no binary, older than 1 hour)");
    expect(r.status).toBe("upgraded");
    const young = world({ emptyDirs: { [`${DIR}/1.1.0`]: 30 * 60_000 } });
    const r2 = await run(young);
    expect(r2.status).toBe("held");
    expect(young.events.filter((e) => e.startsWith("rmdir"))).toEqual([]);
  });
  test("a dangling symlink named like a version is not an error: the real-directory test runs before the stat that follows links", async () => {
    // Fails on: the order of the version-sweep condition (releasebin.ts): mtimeMs (stat follows links) ran first and logged "could not clean up" ENOENT on every run.
    const w = world({ emptyDirs: { [`${DIR}/1.1.0`]: 2 * H } });
    w.env.mtimeMs = async (p) => {
      if (p === `${DIR}/1.1.0`) throw new Error("ENOENT: dangling link");
      return NOW.getTime();
    };
    w.env.isRealDir = async (p) => p !== `${DIR}/1.1.0`;
    const r = await run(w);
    expect(r.log.join("\n")).not.toContain("could not clean up");
    expect(w.events.filter((e) => e.startsWith("rmdir") || e.startsWith("unlink"))).toEqual([]);
  });
  test("a stage marker left inside an installed version directory is removed with the binary kept", async () => {
    // Fails on: the leftover-marker removal in the sweep (releasebin.ts): a kill between the rename and the marker removal left the file forever.
    const w = world({ files: { [`${DIR}/1.0.0/example-engine`]: "old", [`${DIR}/1.0.0/.oupdate-stage`]: "run1\n" }, releases: [] });
    const r = await run(w);
    expect(w.files.has(`${DIR}/1.0.0/.oupdate-stage`)).toBe(false);
    expect(w.files.get(`${DIR}/1.0.0/example-engine`)).toBe("old");
    expect(r.log).toContain("  example-engine: removed the stage marker a killed run left in 1.0.0");
  });
  test("a marker is removed only from a real version directory that holds the binary", async () => {
    // Fails on: the isRealDir and binary conditions of the marker removal (releasebin.ts): a marker in a symlinked directory (someone else's file) or beside no binary was deleted.
    const link = world({ files: { [`${DIR}/1.0.0/example-engine`]: "old", [`${DIR}/1.0.0/.oupdate-stage`]: "r\n" }, releases: [] });
    link.env.isRealDir = async () => false;
    await run(link);
    expect(link.files.has(`${DIR}/1.0.0/.oupdate-stage`)).toBe(true);
    const bare = world({ files: { [`${DIR}/1.0.0/example-engine`]: "old", [`${DIR}/1.1.0/.oupdate-stage`]: "r\n" }, releases: [] });
    await run(bare);
    expect(bare.files.has(`${DIR}/1.1.0/.oupdate-stage`)).toBe(true);
  });
  test("a young stage holding the binary and its marker keeps the marker: only a version directory is cleaned", async () => {
    // Fails on: the VERSION_DIR test of the marker removal (releasebin.ts): a live run's stage lost its marker, and an unmarked stage stays forever.
    const stage = `${DIR}/.oupdate-1.1.0.live.tmp`;
    const w = world({ files: { [`${DIR}/1.0.0/example-engine`]: "old", [`${stage}/example-engine`]: "new", [`${stage}/.oupdate-stage`]: "r\n" }, releases: [] });
    await run(w);
    expect(w.files.has(`${stage}/.oupdate-stage`)).toBe(true);
  });
  test("a version directory that holds anything without the binary is never removed, however old", async () => {
    // Fails on: the emptiness check and the non-recursive rmdir in the version sweep (releasebin.ts): someone's files in <dir>/<version> were deleted.
    const w = world({ files: { [`${DIR}/1.0.0/example-engine`]: "old", [`${DIR}/1.1.0/notes.txt`]: "mine" }, ages: { [`${DIR}/1.1.0`]: 99 * 24 * H } });
    const r = await run(w);
    expect(w.files.get(`${DIR}/1.1.0/notes.txt`)).toBe("mine");
    expect(r.log.join("\n")).not.toContain("could not clean up");
    expect(r.status).toBe("held");
  });
  test("an installed version directory is never removed, however old", async () => {
    // Fails on: the no-binary condition in the version sweep (releasebin.ts): an old installed version was swept.
    const w = world({ ages: { [`${DIR}/1.0.0`]: 99 * 24 * H } });
    await run(w);
    expect(w.files.get(`${DIR}/1.0.0/example-engine`)).toBe("old bytes");
    expect(w.events.filter((e) => e.startsWith("rmdir") || (e.startsWith("remove") && e.includes("1.0.0")))).toEqual([]);
  });
  test("a directory with a stage-like name and no marker file is a user's: kept with its files, however old", async () => {
    // Fails on: the marker check in the stage sweep (releasebin.ts): a user's directory named like a stage was deleted on its name alone.
    const w = world({ files: { [`${DIR}/1.0.0/example-engine`]: "old", [stale(".oupdate-1.1.0.mine.tmp/notes")]: "mine" }, ages: { [stale(".oupdate-1.1.0.mine.tmp")]: 99 * 24 * H } });
    await run(w);
    expect(w.files.get(stale(".oupdate-1.1.0.mine.tmp/notes"))).toBe("mine");
  });
  test("the marker holds the run id that names the stage: the given one, or the random one", async () => {
    // Fails on: the marker content in releaseBinaryUpgrade (releasebin.ts): the literal "run" was written, so a marker never said which run made the stage.
    const w = world();
    await run(w);
    expect(w.files.has(`${DIR}/1.1.0/.oupdate-stage`)).toBe(false);
    const written = new Map<string, string>();
    const w2 = world();
    const wt = w2.env.writeText;
    w2.env.writeText = async (p, t) => {
      written.set(p, t);
      await wt(p, t);
    };
    await releaseBinaryUpgrade(w2.env, rb(), { dryRun: false, now: NOW, stageId: "abc123" });
    expect(written.get(`${DIR}/.oupdate-1.1.0.abc123.tmp/.oupdate-stage`)).toBe("abc123\n");
    const w3 = world();
    const written3 = new Map<string, string>();
    const wt3 = w3.env.writeText;
    w3.env.writeText = async (p, t) => {
      written3.set(p, t);
      await wt3(p, t);
    };
    await releaseBinaryUpgrade(w3.env, rb(), { dryRun: false, now: NOW });
    const [path, text] = [...written3].find(([p]) => p.endsWith("/.oupdate-stage"))!;
    const id = /\.oupdate-1\.1\.0\.([0-9a-f]{8})\.tmp\//.exec(path)![1];
    expect(text).toBe(`${id}\n`);
  });
  test("a failed removal of the marker after the rename does not fail or undo the install", async () => {
    // Fails on: the catch on the post-rename marker removal in releaseBinaryUpgrade (releasebin.ts): a failing removal reached the catch of the install and deleted the installed version.
    const w = world();
    const remove = w.env.remove;
    w.env.remove = async (p) => {
      if (p === `${DIR}/1.1.0/.oupdate-stage`) throw new Error("EBUSY");
      await remove(p);
    };
    const r = await run(w);
    expect(r.status).toBe("upgraded");
    expect(w.files.get(`${DIR}/1.1.0/example-engine`)).toBe(BYTES);
  });
  test("the lane's own stage carries the marker until it is renamed, and the installed version directory does not keep it", async () => {
    // Fails on: the marker write and removal in releaseBinaryUpgrade (releasebin.ts): a stage without proof was never swept, or the marker file ended up in the installed version.
    const w = world();
    const seen: boolean[] = [];
    const rename = w.env.rename;
    w.env.rename = async (a, b) => {
      seen.push(w.files.has(`${a}/.oupdate-stage`));
      await rename(a, b);
    };
    await run(w);
    // The marker is still in the stage when the rename runs (a kill before it leaves a stage the sweep can prove is ours), and gone from the installed directory after.
    expect(seen).toEqual([true]);
    expect(w.events.some((e) => e === `remove ${DIR}/1.1.0/.oupdate-stage`)).toBe(true);
    expect(w.files.has(`${DIR}/1.1.0/.oupdate-stage`)).toBe(false);
    expect(w.files.get(`${DIR}/1.1.0/example-engine`)).toBe(BYTES);
    const w2 = world();
    const mark = w2.env.writeText;
    let marked = false;
    w2.env.writeText = async (p, t) => {
      if (p.endsWith("/.oupdate-stage")) marked = true;
      await mark(p, t);
    };
    await run(w2);
    expect(marked).toBe(true);
  });
  test.each([
    ["a name with a prefix", "x.oupdate-1.2.3.ab.tmp"],
    ["a name with a suffix", ".oupdate-1.2.3.ab.tmp.bak"],
  ])("a near-miss name (%s) is kept even with a marker and an old date", async (_what, name) => {
    // Fails on: the anchors of STAGE_DIR in releasebin.ts: a directory that only contains a stage's name was swept.
    const w = world({ files: { [`${DIR}/1.0.0/example-engine`]: "old", [stale(`${name}/f`)]: "mine", [stale(`${name}/.oupdate-stage`)]: "m" }, ages: { [stale(name)]: 99 * 24 * H } });
    await run(w);
    expect(w.files.get(stale(`${name}/f`))).toBe("mine");
  });
  test("the age bounds are exclusive: exactly one day (stage) and exactly one hour (empty version) are kept, a second more is removed", async () => {
    // Fails on: the > in the two age tests of the sweep (releasebin.ts): a leftover exactly at the limit was removed.
    const at = (extra: number) => world({
      files: { [`${DIR}/1.0.0/example-engine`]: "old", [stale(".oupdate-1.1.0.dead.tmp/.oupdate-stage")]: "d" },
      emptyDirs: { [`${DIR}/1.1.0`]: H + extra },
      ages: { [stale(".oupdate-1.1.0.dead.tmp")]: 24 * H + extra },
    });
    const exact = at(0);
    await run(exact);
    expect(exact.files.has(stale(".oupdate-1.1.0.dead.tmp/.oupdate-stage"))).toBe(true);
    expect(exact.events.filter((e) => e.startsWith("rmdir"))).toEqual([]);
    const over = at(1000);
    await run(over);
    expect(over.files.has(stale(".oupdate-1.1.0.dead.tmp/.oupdate-stage"))).toBe(false);
    expect(over.events.filter((e) => e.startsWith("rmdir"))).toEqual([`rmdir ${DIR}/1.1.0`]);
  });
  test("an empty version directory holding only .DS_Store is swept (the side file first); one holding anything else is not", async () => {
    // Fails on: the .DS_Store allowance in the version sweep (releasebin.ts): Finder's side file kept a killed run's claim forever, or another file in it was deleted.
    const ds = world({ files: { [`${DIR}/1.0.0/example-engine`]: "old", [`${DIR}/1.1.0/.DS_Store`]: "x" }, ages: { [`${DIR}/1.1.0`]: 2 * H } });
    const r = await run(ds);
    expect(r.log).toContain("  example-engine: removed the empty version directory 1.1.0 a killed run left (no binary, older than 1 hour)");
    expect(ds.events.indexOf(`unlink ${DIR}/1.1.0/.DS_Store`)).toBeGreaterThan(-1);
    const other = world({ files: { [`${DIR}/1.0.0/example-engine`]: "old", [`${DIR}/1.1.0/.DS_Store`]: "x", [`${DIR}/1.1.0/notes`]: "mine" }, ages: { [`${DIR}/1.1.0`]: 2 * H } });
    await run(other);
    expect(other.files.get(`${DIR}/1.1.0/notes`)).toBe("mine");
    expect(other.files.has(`${DIR}/1.1.0/.DS_Store`)).toBe(true);
  });
  test("a dry run removes nothing", async () => {
    // Fails on: the dryRun guard on the sweep in releaseBinaryUpgrade (releasebin.ts): a dry run deleted leftovers.
    const w = world({ files: { [`${DIR}/1.0.0/example-engine`]: "old", [stale(".oupdate-1.1.0.dead.tmp/x")]: "half", [stale(".oupdate-1.1.0.dead.tmp/.oupdate-stage")]: "d" }, emptyDirs: { [`${DIR}/1.1.0`]: 5 * H }, ages: { [stale(".oupdate-1.1.0.dead.tmp")]: 25 * H } });
    await run(w, rb(), { dryRun: true });
    expect(w.events.filter((e) => e.startsWith("remove") || e.startsWith("rmdir"))).toEqual([]);
  });
  test("a leftover whose age cannot be read is logged and the lane goes on", async () => {
    // Fails on: the catch around the sweep in releaseBinaryUpgrade (releasebin.ts): one unreadable leftover ended the lane.
    const w = world({ files: { [`${DIR}/1.0.0/example-engine`]: "old", [stale(".oupdate-1.1.0.dead.tmp/x")]: "half", [stale(".oupdate-1.1.0.dead.tmp/.oupdate-stage")]: "d" }, mtimeThrows: true });
    const r = await run(w);
    expect(r.log.join("\n")).toContain("could not clean up .oupdate-1.1.0.dead.tmp: EIO");
    expect(r.status).toBe("upgraded");
  });
});

describe("the real download path with the byte cap", () => {
  test("through realBinEnv against a local http server: a body over maxBytes is held (TooBigError), nothing is installed and the stage is removed", async () => {
    // Fails on: the maxBytes forwarding in realBinEnv.download (releasebin.ts): the cap was dropped and the whole body was written and installed.
    const big = "x".repeat(5000);
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(new ReadableStream({ start(c) { for (let i = 0; i < 5; i++) c.enqueue(new TextEncoder().encode(big.slice(0, 1000))); c.close(); } })) });
    const root = mkdtempSync(join(tmpdir(), "oupdate-cap-"));
    try {
      const dir = join(root, "bin");
      mkdirSync(join(dir, "1.0.0"), { recursive: true });
      await realBinEnv.writeText(join(dir, "1.0.0", "example-engine"), "old");
      const env: BinEnv = {
        ...realBinEnv,
        releases: async () => [release("v1.1.0", { assets: [{ name: "example-engine-darwin-arm64", browser_download_url: url("v1.1.0"), digest: `sha256:${sha(big)}` }] })],
        // The release url must be the project's own; the bytes come from the local server through the real download.
        download: (_u, dest, max) => realBinEnv.download(`http://127.0.0.1:${server.port}/asset`, dest, max),
      };
      const r = await releaseBinaryUpgrade(env, rb({ install: { shape: "versioned-dir", dir, binary: "example-engine" }, maxBytes: 3000 }), { dryRun: false, now: NOW, stageId: "s1" });
      expect(r.status).toBe("held");
      expect(r.note).toBe("example-engine 1.1.0 held: the download is larger than the 3000 byte cap");
      expect(existsSync(join(dir, "1.1.0"))).toBe(false);
      expect(existsSync(join(dir, ".oupdate-1.1.0.s1.tmp"))).toBe(false);
      // The same server with a cap that fits installs it: the cap, not the transport, was the difference.
      const ok = await releaseBinaryUpgrade(env, rb({ install: { shape: "versioned-dir", dir, binary: "example-engine" }, maxBytes: 5000 }), { dryRun: false, now: NOW, stageId: "s2" });
      expect(ok.status).toBe("upgraded");
      expect(readFileSync(join(dir, "1.1.0", "example-engine"), "utf8")).toBe(big);
    } finally {
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the sweep on a real directory", () => {
  test("a symlinked stage is removed as the link only: its target keeps its files", async () => {
    // Fails on: the removal in the stage sweep (releasebin.ts, realBinEnv.remove): the sweep followed the link and deleted the target's files.
    const root = mkdtempSync(join(tmpdir(), "oupdate-sweep-"));
    try {
      const dir = join(root, "bin");
      const target = join(root, "elsewhere");
      mkdirSync(join(dir, "1.0.0"), { recursive: true });
      mkdirSync(target);
      await realBinEnv.writeText(join(dir, "1.0.0", "example-engine"), "old");
      await realBinEnv.writeText(join(target, "precious"), "keep");
      await realBinEnv.writeText(join(target, ".oupdate-stage"), "x");
      symlinkSync(target, join(dir, ".oupdate-1.1.0.link.tmp"));
      const later = new Date(Date.now() + 3 * 24 * 3600_000);
      const env: BinEnv = { ...realBinEnv, releases: async () => [release("v1.0.0")] };
      const r = await releaseBinaryUpgrade(env, rb({ install: { shape: "versioned-dir", dir, binary: "example-engine" } }), { dryRun: false, now: later });
      expect(r.log.join("\n")).toContain("removed the stage .oupdate-1.1.0.link.tmp");
      expect(existsSync(join(dir, ".oupdate-1.1.0.link.tmp"))).toBe(false);
      expect(readFileSync(join(target, "precious"), "utf8")).toBe("keep");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the version sweep on a real directory", () => {
  test("a symlink named like a version, pointing at a directory holding only .DS_Store, is left alone with its target", async () => {
    // Fails on: the isRealDir (lstat) test in the version sweep (releasebin.ts): readdir and unlink followed the link and deleted the target's .DS_Store, then rmdir on the link failed.
    const root = mkdtempSync(join(tmpdir(), "oupdate-vlink-"));
    try {
      const dir = join(root, "bin");
      const target = join(root, "elsewhere");
      mkdirSync(join(dir, "1.0.0"), { recursive: true });
      mkdirSync(target);
      await realBinEnv.writeText(join(dir, "1.0.0", "example-engine"), "old");
      await realBinEnv.writeText(join(target, ".DS_Store"), "x");
      symlinkSync(target, join(dir, "1.1.0"));
      expect(await realBinEnv.isRealDir(join(dir, "1.1.0"))).toBe(false);
      expect(await realBinEnv.isRealDir(join(dir, "1.0.0"))).toBe(true);
      expect(await realBinEnv.isRealDir(join(dir, "absent"))).toBe(false);
      const later = new Date(Date.now() + 3 * 24 * 3600_000);
      const env: BinEnv = { ...realBinEnv, releases: async () => [release("v1.0.0")] };
      const r = await releaseBinaryUpgrade(env, rb({ install: { shape: "versioned-dir", dir, binary: "example-engine" } }), { dryRun: false, now: later });
      expect(r.log.join("\n")).not.toContain("1.1.0");
      expect(existsSync(join(target, ".DS_Store"))).toBe(true);
      expect(lstatSync(join(dir, "1.1.0")).isSymbolicLink()).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test("a marker that is a directory is left with its contents: the sweep says it could not clean up", async () => {
    // Fails on: unlink (not remove) for the marker in the version sweep (releasebin.ts): remove is recursive and deleted a directory named like the marker with the user's file in it.
    const root = mkdtempSync(join(tmpdir(), "oupdate-mdir-"));
    try {
      const dir = join(root, "bin");
      mkdirSync(join(dir, "1.0.0", ".oupdate-stage"), { recursive: true });
      await realBinEnv.writeText(join(dir, "1.0.0", "example-engine"), "old");
      await realBinEnv.writeText(join(dir, "1.0.0", ".oupdate-stage", "mine.txt"), "keep");
      const env: BinEnv = { ...realBinEnv, releases: async () => [release("v1.0.0")] };
      const r = await releaseBinaryUpgrade(env, rb({ install: { shape: "versioned-dir", dir, binary: "example-engine" } }), { dryRun: false, now: new Date() });
      expect(readFileSync(join(dir, "1.0.0", ".oupdate-stage", "mine.txt"), "utf8")).toBe("keep");
      expect(r.log.join("\n")).toContain("could not clean up 1.0.0");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the real file operations", () => {
  test("listDir, size, chmod, rename, writeText and remove work on a real directory; a missing directory lists nothing", async () => {
    // Fails on: realBinEnv (releasebin.ts): an operation did nothing, or a missing directory threw instead of listing nothing.
    const root = mkdtempSync(join(tmpdir(), "oupdate-bin-"));
    try {
      expect(await realBinEnv.listDir(join(root, "absent"))).toEqual([]);
      mkdirSync(join(root, "a"));
      await realBinEnv.writeText(join(root, "a", "f"), "12345");
      expect(await realBinEnv.size(join(root, "a", "f"))).toBe(5);
      await realBinEnv.chmod(join(root, "a", "f"), 0o755);
      expect(statSync(join(root, "a", "f")).mode & 0o777).toBe(0o755);
      await realBinEnv.rename(join(root, "a"), join(root, "b"));
      expect(await realBinEnv.listDir(root)).toEqual(["b"]);
      expect(readFileSync(join(root, "b", "f"), "utf8")).toBe("12345");
      expect(await realBinEnv.sha256(join(root, "b", "f"))).toBe(sha("12345"));
      expect(await realBinEnv.mtimeMs(join(root, "b", "f"))).toBeGreaterThan(Date.now() - 60_000);
      await expect(realBinEnv.rmdir(join(root, "b"))).rejects.toThrow();
      expect(readFileSync(join(root, "b", "f"), "utf8")).toBe("12345");
      await expect(realBinEnv.unlink(join(root, "b"))).rejects.toThrow();
      expect(await realBinEnv.claim(join(root, "b"))).toBe(false);
      expect(await realBinEnv.claim(join(root, "c"))).toBe(true);
      expect(await realBinEnv.claim(join(root, "c"))).toBe(false);
      // A rename onto the empty directory this run claimed replaces it; onto a non-empty one it fails.
      await realBinEnv.rename(join(root, "b"), join(root, "c"));
      expect(readFileSync(join(root, "c", "f"), "utf8")).toBe("12345");
      await realBinEnv.remove(join(root, "c"));
      await realBinEnv.remove(join(root, "c"));
      expect(existsSync(join(root, "c"))).toBe(false);
      await realBinEnv.mkdir(join(root, "b"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
