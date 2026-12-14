import { describe, expect, test } from "bun:test";
import { parseBunLock } from "../src/lockfile/bunlock.ts";
import { diffLocks } from "../src/lockdiff.ts";
import { lapTimer, ROW_TIMEOUT_MS } from "./machine-speed.ts";

const LOCK = `{
  "lockfileVersion": 2,
  "workspaces": {
    "": { "name": "root", "devDependencies": { "typescript": "5.9.2", }, },
    "packages/a": { "name": "@x/a", "dependencies": { "yaml": "^2.8.0", "@x/b": "workspace:*", }, },
  },
  "packages": {
    "@x/b": ["@x/b@workspace:packages/b"],
    "typescript": ["typescript@5.9.2", "", { "bin": { "tsc": "bin/tsc" } }, "sha1-qUPrMeIDqWcUgN6EdBPTCCs/AYs="],
    "yaml": ["yaml@2.8.1", "", {}, "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=="],
    "@scope/pkg": ["@scope/pkg@1.0.0", "", {}, "sha512-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=="],
    "foo/yaml": ["yaml@1.10.2", "", {}, "sha512-DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD=="],
    "gitdep": ["gitdep@github:o/r#abc", {}, "abc"],
    "@corp/ui": ["@corp/ui@3.1.0", "https://npm.corp.example/", {}, "sha512-EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE=="],
    "left-pad": ["left-pad@1.3.0", "https://registry.npmjs.org/", {}, "sha512-FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF=="],
  },
}`;

describe("parseBunLock", () => {
  const pkgs = parseBunLock(LOCK);

  test("returns registry packages with name and version", () => {
    expect(pkgs).toContainEqual(expect.objectContaining({ name: "yaml", version: "2.8.1", integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==" }));
    expect(pkgs).toContainEqual(expect.objectContaining({ name: "@scope/pkg", version: "1.0.0" }));
    expect(pkgs).toContainEqual(expect.objectContaining({ name: "typescript", version: "5.9.2" }));
  });

  // Adversarial read 0.2.3 r7 (Codex 1): a sha1 integrity was dropped, so the download went unchecked.
  test("carries every hash as the integrity (sha1 too); one the download cannot check throws", () => {
    expect(pkgs.find((p) => p.name === "yaml" && p.version === "2.8.1")?.integrity).toBe("sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==");
    expect(pkgs.find((p) => p.name === "typescript")?.integrity).toBe("sha1-qUPrMeIDqWcUgN6EdBPTCCs/AYs=");
    for (const bad of ["sha512-x", "md5-1B2M2Y8AsgTpgAmY7PhCfg=="]) expect(() => parseBunLock(`{"packages":{"ms":["ms@2.1.3","",{},"${bad}"]}}`)).toThrow(/ms@2.1.3.*integrity/);
  });

  test("a private tarball url that is not a .tgz is a url dependency, not a private registry", () => {
    const one = (url: string) => parseBunLock(`{"packages":{"ms":["ms@2.1.3","${url}",{},"sha1-qUPrMeIDqWcUgN6EdBPTCCs/AYs="]}}`);
    for (const url of ["https://npm.corp.example/evil/-/evil-6.6.6.tar.bz2", "https://npm.corp.example/evil/-/evil-6.6.6.tar.xz", "https://codeload.github.com/org/repo/tar.gz/v2.1.3", "https://files.example.com/pkgs/ms-2.1.3.tar.bz2/"]) {
      const p = one(url)[0]!;
      expect(p.direct).toBe("url");
      expect(p.source).toBe(url);
      expect(p.registry).toBeUndefined();
    }
    expect(one("https://npm.corp.example/")[0]).toMatchObject({ registry: "npm.corp.example" });
    expect(one("https://npm.corp.example/")[0]!.direct).toBeUndefined();
    expect(one("https://artifacts.example/repository/npm-private/")[0]).toMatchObject({ registry: "artifacts.example" });
    expect(one("https://artifacts.example/repository/npm-private/")[0]!.direct).toBeUndefined();
  });

  test("a tarball url that is not the registry's own for name@version is a url dependency", () => {
    const one = (url: string) => parseBunLock(`{"packages":{"ms":["ms@2.1.3","${url}",{},"sha1-qUPrMeIDqWcUgN6EdBPTCCs/AYs="]}}`);
    expect(one("https://registry.npmjs.org/evil/-/evil-6.6.6.tgz")).toMatchObject([{ name: "ms", version: "2.1.3", direct: "url", source: "https://registry.npmjs.org/evil/-/evil-6.6.6.tgz" }]);
    expect(one("https://npm.corp.example/evil/-/evil-6.6.6.tgz")).toMatchObject([{ direct: "url" }]);
    expect(one("https://registry.npmjs.org/ms/-/ms-2.1.3.tgz")[0]!.direct).toBeUndefined();
    expect(one("https://npm.corp.example/ms/-/ms-2.1.3.tgz")[0]).toMatchObject({ registry: "npm.corp.example" });
  });

  test("names a non-default registry by host; the default one (empty or npmjs) is left out", () => {
    expect(pkgs.find((p) => p.name === "@corp/ui")?.registry).toBe("npm.corp.example");
    expect(pkgs.find((p) => p.name === "left-pad")?.registry).toBeUndefined();
    expect(pkgs.find((p) => p.name === "typescript")?.registry).toBeUndefined();
  });

  test("keeps a nested second version of the same package", () => {
    expect(pkgs).toContainEqual(expect.objectContaining({ name: "yaml", version: "1.10.2" }));
  });

  test("skips workspace entries; a git entry is direct, with its spec as the source", () => {
    expect(pkgs.find((p) => p.name === "@x/b")).toBeUndefined();
    expect(pkgs.find((p) => p.name === "gitdep")).toEqual({ name: "gitdep", version: "github:o/r#abc", source: "github:o/r#abc", direct: "git" });
    const url = parseBunLock(`{"packages":{"x":["@s/x@https://evil.example/x.tgz",{}],"y":["y@link:../y",{}],"z":["z@git+ssh://git@h.example/z.git#1",{}]}}`);
    expect(url.map((p) => [p.name, p.direct, p.source])).toEqual([["@s/x", "url", "https://evil.example/x.tgz"], ["y", "file", "link:../y"], ["z", "git", "git+ssh://git@h.example/z.git#1"]]);
  });

  test("dedupes identical entries; the same name@version with another source or hash is kept apart", () => {
    const sri = "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";
    const twice = parseBunLock(LOCK.replace(`"@scope/pkg"`, `"dup/yaml": ["yaml@2.8.1", "", {}, "${sri}"],\n    "@scope/pkg"`));
    expect(twice.filter((p) => p.name === "yaml" && p.version === "2.8.1").length).toBe(1);
    const other = parseBunLock(LOCK.replace(`"@scope/pkg"`, `"dup/yaml": ["yaml@2.8.1", "https://evil.example/", {}, "sha512-ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ=="],\n    "@scope/pkg"`));
    expect(other.filter((p) => p.name === "yaml" && p.version === "2.8.1").length).toBe(2);
  });

  test("carries the registry and the integrity as written, for a diff to see a swap", () => {
    expect(pkgs.find((p) => p.name === "@corp/ui")).toMatchObject({ source: "https://npm.corp.example/", digest: "sha512-EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE==" });
    expect(pkgs.find((p) => p.name === "typescript")).toMatchObject({ digest: "sha1-qUPrMeIDqWcUgN6EdBPTCCs/AYs=" });
    expect(pkgs.find((p) => p.name === "typescript")?.source).toBeUndefined();
  });

  test("a direct entry with credentials in its URL reaches the diff without them", () => {
    const lock = (url: string) => `{"packages":{"x":["x@${url}",{}],"y":["y@1.0.0","",{},"sha1-qUPrMeIDqWcUgN6EdBPTCCs/AYs="]}}`;
    const old = parseBunLock(lock("git+https://example.test/x.git#a"));
    const now = parseBunLock(lock("git+https://dave:tok2@example.test/x.git#b"));
    const d = diffLocks(old, now);
    expect(d).toHaveLength(1);
    expect(d[0]!.direct).toBe("git");
    expect(JSON.stringify(d)).not.toMatch(/tok2|dave/);
  });
});

test("each entry records the ranges its dependents ask for, nested copies included", () => {
  const h = "sha512-" + Buffer.alloc(64, 1).toString("base64");
  const lock = `{
    "lockfileVersion": 1,
    "workspaces": { "": { "name": "r", "dependencies": { "a": "^1.0.0" }, "devDependencies": { "@s/d": "~2.0.0" } } },
    "packages": {
      "a": ["a@1.2.0", "", { "dependencies": { "b": "^1" } }, "${h}"],
      "b": ["b@1.0.0", "", {}, "${h}"],
      "@s/d": ["@s/d@2.0.1", "", { "dependencies": { "b": "^2" } }, "${h}"],
      "@s/d/b": ["b@2.0.0", "", {}, "${h}"],
    }
  }`;
  const got = Object.fromEntries(parseBunLock(lock).map((p) => [`${p.name}@${p.version}`, p.descriptors]));
  expect(got).toEqual({ "a@1.2.0": ["a@^1.0.0"], "b@1.0.0": ["b@^1"], "@s/d@2.0.1": ["@s/d@~2.0.0"], "b@2.0.0": ["b@^2"] });
});

test("a workspace's dependencies resolve from the workspace's own nested copy before the root", () => {
  const h = "sha512-" + Buffer.alloc(64, 1).toString("base64");
  const lock = `{
    "lockfileVersion": 1,
    "workspaces": {
      "": { "name": "r", "dependencies": { "dep": "^1.0.0" } },
      "packages/a": { "name": "@x/a", "dependencies": { "dep": "^2.0.0" } },
    },
    "packages": {
      "dep": ["dep@1.0.0", "", {}, "${h}"],
      "@x/a/dep": ["dep@2.0.0", "", {}, "${h}"],
    }
  }`;
  const got = Object.fromEntries(parseBunLock(lock).map((p) => [`${p.name}@${p.version}`, p.descriptors]));
  expect(got).toEqual({ "dep@1.0.0": ["dep@^1.0.0"], "dep@2.0.0": ["dep@^2.0.0 [packages/a]"] });
});

test("a workspace folder named like a package does not take that package's nested copy", () => {
  const h = "sha512-" + Buffer.alloc(64, 1).toString("base64");
  const lock = `{
    "lockfileVersion": 1,
    "workspaces": {
      "": { "name": "r" },
      "config": { "name": "@x/config", "dependencies": { "json5": "^2.0.0" } },
    },
    "packages": {
      "json5": ["json5@2.2.3", "", {}, "${h}"],
      "config": ["config@3.0.0", "", { "dependencies": { "json5": "^1.0.0" } }, "${h}"],
      "config/json5": ["json5@1.0.2", "", {}, "${h}"],
    }
  }`;
  const got = Object.fromEntries(parseBunLock(lock).map((p) => [`${p.name}@${p.version}`, p.descriptors]));
  expect(got["json5@2.2.3"]).toEqual(["json5@^2.0.0 [config]"]);
  expect(got["json5@1.0.2"]).toEqual(["json5@^1.0.0"]);
});

describe("parseBunLock descriptors: which entry a dependency lands on", () => {
  const H = (c: string) => "sha512-" + c.repeat(86) + "==";
  const e = (spec: string, c: string, deps: Record<string, string> = {}) => [spec, "", { dependencies: deps }, H(c)];
  const lock = (packages: Record<string, unknown>) => `{ "lockfileVersion": 1, "workspaces": { "": { "name": "app" } }, "packages": ${JSON.stringify(packages)} }`;
  const descOf = (pkgs: ReturnType<typeof parseBunLock>, name: string, version: string) => pkgs.find((p) => p.name === name && p.version === version)?.descriptors;
  test("the copy nested nearest to the dependent wins, then each parent up to the top", () => {
    const pkgs = parseBunLock(lock({
      a: e("a@1.0.0", "A", { c: "^1" }), "a/b": e("b@1.0.0", "B", { c: "^2", d: "^1" }), "a/b/c": e("c@2.0.0", "C"), "a/c": e("c@1.5.0", "D"), c: e("c@1.0.0", "E"), d: e("d@1.0.0", "F"),
    }));
    expect(descOf(pkgs, "c", "2.0.0")).toEqual(["c@^2"]);
    expect(descOf(pkgs, "c", "1.5.0")).toEqual(["c@^1"]);
    expect(descOf(pkgs, "c", "1.0.0")).toBeUndefined();
    expect(descOf(pkgs, "d", "1.0.0")).toEqual(["d@^1"]);
  });
  test("a scoped name is one step: a dependent under @s/p does not see a copy under @s alone", () => {
    const pkgs = parseBunLock(lock({
      "@s/p": e("@s/p@1.0.0", "A", { q: "^1" }), q: e("q@1.0.0", "C"), "@s/q": e("@s/q@1.0.0", "D"),
    }));
    expect(descOf(pkgs, "q", "1.0.0")).toEqual(["q@^1"]);
    expect(descOf(pkgs, "@s/q", "1.0.0")).toBeUndefined();
  });
  test("odd keys resolve as they always did: a leading slash is no top level, a lone scope ends a base, a dependency name with a slash", () => {
    const at = (packages: Record<string, unknown>, name: string, version: string) => descOf(parseBunLock(lock(packages)), name, version);
    expect(at({ x: e("x@1.0.0", "A", { d: "^1" }), "/d": e("d@9.0.0", "B"), d: e("d@1.0.0", "C") }, "d", "9.0.0")).toBeUndefined();
    expect(at({ x: e("x@1.0.0", "A", { d: "^1" }), "/d": e("d@9.0.0", "B"), d: e("d@1.0.0", "C") }, "d", "1.0.0")).toEqual(["d@^1"]);
    expect(at({ "a/@s": e("s@1.0.0", "A", { d: "^1" }), "a/@s/d": e("d@1.0.0", "B") }, "d", "1.0.0")).toEqual(["d@^1"]);
    expect(at({ x: e("x@1.0.0", "A", { "y/z": "^1" }), "y/z": e("z@1.0.0", "B") }, "z", "1.0.0")).toEqual(["y/z@^1"]);
  });
  test("the same answers when the key is deep enough that the lookup goes by candidate keys: nearest parent, whole-segment parents, scoped ends", () => {
    const seg = Array.from({ length: 3000 }, (_, i) => `p${i}`);
    const deep = seg.join("/");
    const key = `${deep}/@s/p`;
    const pkgs = parseBunLock(lock({
      [key]: e("p@1.0.0", "A", { d: "^1" }), d: e("d@1.0.0", "B"), "q0/q1/d": e("d@3.0.0", "D"), "p0/p1/p/d": e("d@4.0.0", "E"),
      [`${deep}/@s/d`]: e("d@5.0.0", "F"), [`${key}x/d`]: e("d@6.0.0", "G"), "p0/d": e("d@2.0.0", "C"),
    }));
    expect(descOf(pkgs, "d", "2.0.0")).toEqual(["d@^1"]);
    for (const v of ["1.0.0", "3.0.0", "4.0.0", "5.0.0", "6.0.0"]) expect(descOf(pkgs, "d", v)).toBeUndefined();
  });
  test("an entry that is an object with a \"0\" field reads as it always did, not dropped", () => {
    const pkgs = parseBunLock(`{ "lockfileVersion": 1, "workspaces": { "": { "name": "app" } }, "packages": { "k": { "0": "a@1.0.0" } } }`);
    expect(pkgs.map((p) => `${p.name}@${p.version}`)).toEqual(["a@1.0.0"]);
  });
  test("many entries that each depend on a name that has many nested copies resolve within a bound", () => {
    const packages: Record<string, unknown> = { x: e("x@1.0.0", "A") };
    for (let i = 0; i < 30000; i++) { packages[`k${i}`] = e(`k${i}@1.0.0`, "B", { x: "1" }); packages[`k${i}/x`] = e(`x@2.0.${i}`, "C"); }
    const t = lapTimer();
    const pkgs = parseBunLock(lock(packages));
    expect(descOf(pkgs, "x", "2.0.7")).toEqual(["x@1"]);
    expect(t()).toBeLessThan(2000);
  }, ROW_TIMEOUT_MS);
  test("one deep entry that asks for 20000 scoped names that share a last segment, among 20000 other scoped copies of it, resolves within a bound", () => {
    const packages: Record<string, unknown> = { x: e("x@1.0.0", "A") };
    for (let j = 0; j < 20000; j++) packages[`@ffffffffff${j}/x`] = e(`x@2.0.${j}`, "B");
    const deps = Object.fromEntries(Array.from({ length: 20000 }, (_, j) => [`@s${j}/x`, "1"]));
    packages[Array.from({ length: 1000 }, () => "a").join("/")] = e("a@1.0.0", "C", deps);
    const t = lapTimer();
    parseBunLock(lock(packages));
    expect(t()).toBeLessThan(2000);
  }, ROW_TIMEOUT_MS);
  test("a package key 100000 segments deep, with 2000 dependencies that exist, resolves within a bound", () => {
    const key = Array.from({ length: 100000 }, () => "a").join("/");
    const deps = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`d${i}`, "1.0.0"]));
    const t = lapTimer();
    const pkgs = parseBunLock(lock({ [key]: e("a@1.0.0", "A", deps), ...Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`d${i}`, e(`d${i}@1.0.0`, "B")])) }));
    expect(descOf(pkgs, "d0", "1.0.0")).toEqual(["d0@1.0.0"]);
    expect(t()).toBeLessThan(2000);
  }, ROW_TIMEOUT_MS);
});
