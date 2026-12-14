// apply.releaseBinaries: the config shape of the release-binary lane (releasebin.ts). Refused at load, never failed at run.
import { describe, expect, test } from "bun:test";
import { parseApplyConfig } from "../../src/apply/config.ts";
import type { ReleaseBinary } from "../../src/apply/releasebin.ts";

const base = { apply: { stateDir: "/s" } };
const entry = (over: Record<string, unknown> = {}) => ({
  name: "example-engine",
  source: { kind: "github", repo: "example-org/example-engine", asset: "^example-engine-darwin-arm64$" },
  install: { shape: "versioned-dir", dir: "/home.test/.example-engine/bin", binary: "example-engine", marker: "verified" },
  sha256: { source: "asset-digest" },
  ...over,
});
const parse = (e: unknown) => parseApplyConfig(JSON.stringify({ apply: { ...base.apply, releaseBinaries: [e] } }), "h");

describe("apply.releaseBinaries config", () => {
  test("defaults to none, and an entry parses with cooldownDays 2 unless given", () => {
    // Fails on: the releaseBinaries default and the cooldownDays default in parseApplyConfig (config.ts): no key was an error, or a missing cooldownDays read as 0 (no wait).
    expect(parseApplyConfig(JSON.stringify(base), "h").releaseBinaries).toEqual([]);
    expect(parse(entry()).releaseBinaries).toEqual([{ ...entry(), cooldownDays: 2, maxBytes: 512 * 1024 * 1024 } as unknown as ReleaseBinary]);
    expect(parse(entry({ cooldownDays: 5 })).releaseBinaries[0]!.cooldownDays).toBe(5);
    expect(parse(entry({ cooldownDays: 0 })).releaseBinaries[0]!.cooldownDays).toBe(0);
  });
  test("the marker is optional", () => {
    // Fails on: the marker check in releaseBinary (config.ts): an entry without the key was refused.
    const e = entry({ install: { shape: "versioned-dir", dir: "/d", binary: "b" } });
    expect(parse(e).releaseBinaries[0]!.install).toEqual({ shape: "versioned-dir", dir: "/d", binary: "b" });
  });
  test.each([
    ["not an object", "x", "must be an object"],
    ["an unknown key", entry({ extra: 1 }), "unknown key extra"],
    ["no name", entry({ name: undefined }), "name, source, install and sha256 are required"],
    ["no source", entry({ source: undefined }), "name, source, install and sha256 are required"],
    ["another source kind", entry({ source: { kind: "json-url", url: "https://x.example/v" } }), "source.kind must be github"],
    ["a repo that is not owner/name", entry({ source: { kind: "github", repo: "nope", asset: "x" } }), "owner/name"],
    ["an asset that is not a regular expression", entry({ source: { kind: "github", repo: "o/n", asset: "(" } }), "regular expression"],
    ["an unknown source key", entry({ source: { kind: "github", repo: "o/n", asset: "x", tag: "v1" } }), "source: unknown key tag"],
    ["the root-path shape (not yet supported)", entry({ install: { shape: "root-path", path: "/usr/local/bin/example-cli" } }), "install.shape must be versioned-dir"],
    ["a relative dir", entry({ install: { shape: "versioned-dir", dir: "rel", binary: "b" } }), "absolute"],
    ["a binary with a slash", entry({ install: { shape: "versioned-dir", dir: "/d", binary: "a/b" } }), "install.binary must be a file name"],
    ["a binary that is a dot name", entry({ install: { shape: "versioned-dir", dir: "/d", binary: ".." } }), "install.binary must be a file name"],
    ["another marker", entry({ install: { shape: "versioned-dir", dir: "/d", binary: "b", marker: "signed" } }), "install.marker must be verified"],
    ["another sha256 source", entry({ sha256: { source: "sidecar" } }), "sha256.source must be asset-digest"],
    ["a dir with .. segments", entry({ install: { shape: "versioned-dir", dir: "/d/../etc", binary: "b" } }), "install.dir must be a normalized absolute path"],
    ["a dir with a dot segment", entry({ install: { shape: "versioned-dir", dir: "/d/./x", binary: "b" } }), "install.dir must be a normalized"],
    ["a dir with a double slash", entry({ install: { shape: "versioned-dir", dir: "/d//x", binary: "b" } }), "install.dir must be a normalized"],
    ["a dir with a trailing slash", entry({ install: { shape: "versioned-dir", dir: "/d/x/", binary: "b" } }), "install.dir must be a normalized"],
    ["the root as dir", entry({ install: { shape: "versioned-dir", dir: "/", binary: "b" } }), "install.dir must be a normalized"],
    ["a zero maxBytes", entry({ maxBytes: 0 }), "maxBytes must be a whole number of bytes"],
    ["a fractional maxBytes", entry({ maxBytes: 1.5 }), "maxBytes must be a whole number of bytes"],
    ["a negative cooldown", entry({ cooldownDays: -1 }), "cooldownDays must be a number of days"],
    ["a non-number cooldown", entry({ cooldownDays: "2" }), "cooldownDays must be a number of days"],
    ["a name that is not a plain word", entry({ name: "a b" }), "name must be letters, digits"],
  ])("rejects %s", (_what, e, msg) => {
    // Fails on: the matching check in releaseBinary (config.ts): the entry was accepted and failed at run time, or with another text.
    expect(() => parse(e)).toThrow(msg);
  });
  test("two entries with one name are refused", () => {
    // Fails on: the duplicate-name check in parseApplyConfig (config.ts): two entries wrote one version directory.
    expect(() => parseApplyConfig(JSON.stringify({ apply: { ...base.apply, releaseBinaries: [entry(), entry()] } }), "h")).toThrow("duplicate name example-engine");
  });
  test("two entries with one dir are refused, and maxBytes is taken when given", () => {
    // Fails on: the duplicate-dir check in parseApplyConfig (config.ts): two lanes wrote one directory, each seeing the other's versions as its own.
    const two = [entry(), entry({ name: "other" })];
    expect(() => parseApplyConfig(JSON.stringify({ apply: { ...base.apply, releaseBinaries: two } }), "h")).toThrow("install.dir /home.test/.example-engine/bin is already used by another entry");
    const cased = [entry(), entry({ name: "other", install: { shape: "versioned-dir", dir: "/Home.Test/.Example-Engine/BIN", binary: "b" } })];
    expect(() => parseApplyConfig(JSON.stringify({ apply: { ...base.apply, releaseBinaries: cased } }), "h")).toThrow("is already used by another entry");
    expect(parse(entry({ maxBytes: 1000 })).releaseBinaries[0]!.maxBytes).toBe(1000);
  });
  test("releaseBinaries must be an array", () => {
    // Fails on: the array check beside appBundles in parseApplyConfig (config.ts).
    expect(() => parseApplyConfig(JSON.stringify({ apply: { ...base.apply, releaseBinaries: {} } }), "h")).toThrow("apply.releaseBinaries must be an array");
  });
});
