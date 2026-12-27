// `oupdate models install` (OUP-693 slice B): the files of the hub's current commit go to a new folder, are verified, then renamed in. A fake hub; fixture folders.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { installModel, type InstallDeps } from "../../src/apply/model-install.ts";
import { modelsMain } from "../../src/host/cli.ts";

const HUB = "https://huggingface.co";
const REPO = "org/model";
const SHA = "a".repeat(40);
const enc = (s: string) => new TextEncoder().encode(s);
const blobId = (b: Uint8Array) => createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

const CONFIG = enc('{"model_type":"x"}\n');
const WEIGHTS = enc("weights-".repeat(500));
const NOTE = enc("a note\n");

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));
function models() {
  const root = mkdtempSync(join(tmpdir(), "models-"));
  roots.push(root);
  return root;
}

interface HubOpts {
  files?: Record<string, Uint8Array>;
  /** Paths served as large (LFS) files: listed with a sha256. */
  lfs?: string[];
  /** Bytes served for a path in place of the listed ones. */
  serve?: Record<string, Uint8Array>;
  /** Ignore Range and answer 200 with the whole file. */
  noRange?: boolean;
  entries?: unknown[];
}
function hub(o: HubOpts = {}) {
  const files = o.files ?? { "config.json": CONFIG, "model.safetensors": WEIGHTS, "sub/note.txt": NOTE };
  const lfs = o.lfs ?? ["model.safetensors"];
  const entries = o.entries ?? [
    { type: "directory", oid: "d".repeat(40), size: 0, path: "sub" },
    ...Object.entries(files).map(([path, b]) => ({ type: "file", path, size: b.length, oid: blobId(b), ...(lfs.includes(path) ? { oid: "e".repeat(40), lfs: { oid: sha256(b), size: b.length, pointerSize: 134 } } : {}) })),
  ];
  const log: { url: string; auth: string | null; range: string | null }[] = [];
  const fetchFn: InstallDeps["fetch"] = async (url, init) => {
    const h = new Headers(init?.headers);
    log.push({ url, auth: h.get("authorization"), range: h.get("range") });
    if (url === `${HUB}/api/models/${REPO}`) return Response.json({ sha: SHA });
    const tree = `${HUB}/api/models/${REPO}/tree/${SHA}?recursive=true`;
    // Two pages, as the hub does for a long listing.
    if (url === tree) return Response.json(entries.slice(0, 2), { headers: { link: `<${tree}&cursor=2>; rel="next"` } });
    if (url === `${tree}&cursor=2`) return Response.json(entries.slice(2));
    const res = `${HUB}/${REPO}/resolve/${SHA}/`;
    if (url.startsWith(res)) return new Response(null, { status: 302, headers: { location: `https://cdn.example/${url.slice(res.length)}` } });
    if (url.startsWith("https://cdn.example/")) {
      const path = decodeURIComponent(url.slice("https://cdn.example/".length));
      const all = o.serve?.[path] ?? files[path];
      if (!all) return new Response("no", { status: 404 });
      const from = o.noRange ? undefined : /^bytes=(\d+)-$/.exec(h.get("range") ?? "")?.[1];
      if (from === undefined) return new Response(new Uint8Array(all));
      return new Response(new Uint8Array(all.subarray(+from)), { status: 206, headers: { "content-range": `bytes ${from}-${all.length - 1}/${all.length}` } });
    }
    return new Response("no", { status: 404 });
  };
  return { fetch: fetchFn, log };
}

const deps = (h: ReturnType<typeof hub>, o: Partial<InstallDeps> = {}) => {
  const out: string[] = [];
  const d: InstallDeps = { fetch: h.fetch, uid: process.getuid!(), freeBytes: () => 1e12, now: () => 1_800_000_000_000, out: (l) => out.push(l), ...o };
  return { d, out };
};
const staged = (root: string) => join(root, ".oupdate-new", REPO);
const read = (p: string) => new Uint8Array(readFileSync(p));
const put = (p: string, b: Uint8Array | string) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, b));

describe("oupdate models install", () => {
  test("puts every file of the current commit in place, with the hub client's record beside each, and leaves no staging folder", async () => {
    const root = models();
    const h = hub();
    const { d } = deps(h);
    expect(await installModel({ repo: REPO, dir: root, token: "t0k" }, d)).toBe(0);
    for (const [p, b] of [["config.json", CONFIG], ["model.safetensors", WEIGHTS], ["sub/note.txt", NOTE]] as const) expect(read(join(root, REPO, p))).toEqual(b);
    const rec = (p: string) => readFileSync(join(root, REPO, ".cache/huggingface/download", `${p}.metadata`), "utf8");
    expect(rec("model.safetensors")).toBe(`${SHA}\n${sha256(WEIGHTS)}\n1800000000\n`);
    expect(rec("sub/note.txt")).toBe(`${SHA}\n${blobId(NOTE)}\n1800000000\n`);
    expect(existsSync(staged(root))).toBe(false);
    // The token goes to the hub only, never on to where the hub sends the download.
    expect(h.log.filter((e) => e.url.startsWith(HUB)).every((e) => e.auth === "Bearer t0k")).toBe(true);
    expect(h.log.filter((e) => !e.url.startsWith(HUB)).map((e) => e.auth)).toEqual([null, null, null]);
  });

  test("a dry run prints the files, the bytes and the free space, and writes nothing", async () => {
    const root = models();
    const h = hub();
    const { d, out } = deps(h);
    expect(await installModel({ repo: REPO, dir: root, dryRun: true }, d)).toBe(0);
    const total = CONFIG.length + WEIGHTS.length + NOTE.length;
    expect(out.join("\n")).toContain(`3 files, ${total} bytes to fetch, 1000000000000 free`);
    expect(out.join("\n")).toContain(join(root, REPO));
    expect(readdirSync(root)).toEqual([]);
    expect(h.log.some((e) => e.url.includes("/resolve/"))).toBe(false);
  });

  for (const [what, serve] of [
    ["a short download", { "model.safetensors": WEIGHTS.subarray(0, 100) }],
    ["a wrong large file", { "model.safetensors": enc("WEIGHTS-".repeat(500)) }],
    ["a wrong small file", { "config.json": enc('{"model_type":"y"}\n') }],
    ["a file longer than listed", { "model.safetensors": enc("weights-".repeat(900)) }],
  ] as const) {
    test(`${what}: nothing is put in place`, async () => {
      const root = models();
      const { d, out } = deps(hub({ serve }));
      expect(await installModel({ repo: REPO, dir: root }, d)).toBe(1);
      expect(existsSync(join(root, REPO))).toBe(false);
      expect(out.join("\n")).toContain(Object.keys(serve)[0]!);
      const bad = join(staged(root), Object.keys(serve)[0]!);
      // A short file stays to be resumed; a whole or overlong one that is wrong is removed.
      expect(existsSync(bad)).toBe(what === "a short download");
      if (existsSync(bad)) expect(read(bad).length).toBe(100);
    });
  }

  for (const noRange of [false, true]) {
    test(`a partial file is resumed${noRange ? ", or fetched again when the server ignores the range" : ""}`, async () => {
      const root = models();
      put(join(staged(root), "model.safetensors"), WEIGHTS.subarray(0, 1000));
      const h = hub({ noRange });
      const { d, out } = deps(h);
      expect(await installModel({ repo: REPO, dir: root }, d)).toBe(0);
      expect(read(join(root, REPO, "model.safetensors"))).toEqual(WEIGHTS);
      expect(h.log.filter((e) => e.url === "https://cdn.example/model.safetensors").map((e) => e.range)).toEqual(["bytes=1000-"]);
      expect(out.join("\n")).toContain(`${CONFIG.length + WEIGHTS.length - 1000 + NOTE.length} bytes to fetch`);
    });
  }

  test("a whole file already staged is checked, not fetched; a wrong one is fetched again; a file of another commit is dropped", async () => {
    const root = models();
    put(join(staged(root), "model.safetensors"), WEIGHTS);
    put(join(staged(root), "config.json"), enc('{"model_type":"z"}\n'));
    put(join(staged(root), "old-shard.safetensors"), "old");
    const h = hub();
    expect(await installModel({ repo: REPO, dir: root }, deps(h).d)).toBe(0);
    expect(h.log.some((e) => e.url === "https://cdn.example/model.safetensors")).toBe(false);
    expect(read(join(root, REPO, "config.json"))).toEqual(CONFIG);
    expect(existsSync(join(root, REPO, "old-shard.safetensors"))).toBe(false);
  });

  test("too little space: refused with both figures, nothing written", async () => {
    const root = models();
    const { d, out } = deps(hub(), { freeBytes: () => 10 });
    expect(await installModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(out.join("\n")).toContain(`${CONFIG.length + WEIGHTS.length + NOTE.length} bytes to fetch, 10 free`);
    expect(readdirSync(root)).toEqual([]);
  });

  test("not the owner of the models folder: refused with the owner named, before the hub is asked", async () => {
    const root = models();
    const h = hub();
    const { d, out } = deps(h, { uid: process.getuid!() + 1, ownerName: () => "modeluser" });
    expect(await installModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(out.join("\n")).toContain("owned by modeluser");
    expect(h.log).toEqual([]);
    expect(readdirSync(root)).toEqual([]);
  });

  test("a model already there is left as it is, and nothing is fetched", async () => {
    const root = models();
    put(join(root, REPO, "config.json"), "mine");
    const h = hub();
    const { d, out } = deps(h);
    expect(await installModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(out.join("\n")).toContain("already there");
    expect(readFileSync(join(root, REPO, "config.json"), "utf8")).toBe("mine");
    expect(h.log).toEqual([]);
  });

  for (const [what, path] of [
    ["climbs out", "../../escape"],
    ["is absolute", "/etc/escape"],
    ["has an empty step", "a//b"],
    ["is under the record folder", ".cache/huggingface/download/x"],
    ["holds a newline", "a\nb"],
  ]) {
    test(`a listed path that ${what} refuses the whole model`, async () => {
      const root = models();
      const { d, out } = deps(hub({ entries: [{ type: "file", path, size: 1, oid: blobId(enc("x")) }] }));
      expect(await installModel({ repo: REPO, dir: root }, d)).toBe(1);
      expect(out.join("\n")).toContain("path");
      expect(readdirSync(root)).toEqual([]);
    });
  }

  test("two paths that differ in case only, or a listing with no hash, refuse the whole model", async () => {
    for (const entries of [
      [{ type: "file", path: "A", size: 1, oid: blobId(enc("x")) }, { type: "file", path: "a", size: 1, oid: blobId(enc("x")) }],
      [{ type: "file", path: "A", size: 1 }],
      [],
    ]) {
      const root = models();
      expect(await installModel({ repo: REPO, dir: root }, deps(hub({ entries })).d)).toBe(1);
      expect(readdirSync(root)).toEqual([]);
    }
  });

  test("a link where the staging folder or the org folder goes is never written through", async () => {
    for (const link of [".oupdate-new", "org"]) {
      const root = models();
      const outside = models();
      symlinkSync(outside, join(root, link));
      expect(await installModel({ repo: REPO, dir: root }, deps(hub()).d)).toBe(1);
      expect(readdirSync(outside)).toEqual([]);
    }
  });

  for (const [what, left, listed] of [
    ["a file", "Config.json", "config.json"],
    ["a folder", "Sub/note.txt", "sub/note.txt"],
  ] as const) {
    test(`${what} left in staging under a name that differs in case is not taken for the listed one`, async () => {
      const root = models();
      put(join(staged(root), left), listed === "config.json" ? CONFIG : NOTE);
      expect(await installModel({ repo: REPO, dir: root }, deps(hub()).d)).toBe(0);
      const names = readdirSync(join(root, REPO, dirname(listed)));
      expect(names).toContain(listed.split("/").at(-1)!);
      expect(readdirSync(join(root, REPO))).toContain(listed.split("/")[0]!);
    });
  }

  // What an earlier commit left can be a file where a folder now goes, or the other way round.
  for (const [left, listed] of [
    ["sub", "sub/x"],
    ["sub/x", "sub"],
    ["Sub", "sub/x"],
    ["Sub/x", "sub"],
  ] as const) {
    test(`${left} left in staging does not stand in the way of a listed ${listed}`, async () => {
      const root = models();
      put(join(staged(root), left), "old");
      expect(await installModel({ repo: REPO, dir: root }, deps(hub({ files: { [listed]: NOTE }, lfs: [] })).d)).toBe(0);
      expect(read(join(root, REPO, listed))).toEqual(NOTE);
    });
  }

  test("a staged file whose name differs in case from the listed one is not counted as here, in a dry run either", async () => {
    const root = models();
    put(join(staged(root), "Config.json"), CONFIG);
    const { d, out } = deps(hub());
    expect(await installModel({ repo: REPO, dir: root, dryRun: true }, d)).toBe(0);
    expect(out.join("\n")).toContain(`${CONFIG.length + WEIGHTS.length + NOTE.length} bytes to fetch`);
    expect(readdirSync(staged(root))).toEqual(["Config.json"]);
  });

  test("space that strays in staging take up is freed before the run is refused for space", async () => {
    const root = models();
    const stray = join(staged(root), "old-shard.safetensors");
    put(stray, "old");
    const { d } = deps(hub(), { freeBytes: () => (existsSync(stray) ? 10 : 1e12) });
    expect(await installModel({ repo: REPO, dir: root }, d)).toBe(0);
  });

  // Every shape a stopped run or an earlier commit can leave at or above a listed name, on a disk with room for the listed files only once it is gone.
  const TOTAL = CONFIG.length + WEIGHTS.length + NOTE.length;
  const long = new Uint8Array(WEIGHTS.length + 1000);
  for (const [what, at, leave] of [
    ["a file longer than listed", "model.safetensors", (p: string) => put(p, long)],
    ["a file longer than listed under another case", "Model.safetensors", (p: string) => put(p, long)],
    ["a longer file in a folder", "sub/note.txt", (p: string) => put(p, long)],
    ["a link to a file outside", "model.safetensors", (p: string, outside: string) => (mkdirSync(dirname(p), { recursive: true }), symlinkSync(join(outside, "keep"), p))],
    ["a link where a folder goes", "sub", (p: string, outside: string) => (mkdirSync(dirname(p), { recursive: true }), symlinkSync(outside, p))],
    ["a named pipe", "model.safetensors", (p: string) => (mkdirSync(dirname(p), { recursive: true }), Bun.spawnSync(["mkfifo", p]))],
    ["empty folders", "model.safetensors/empty", (p: string) => mkdirSync(p, { recursive: true })],
    ["a file where the records go", ".cache", (p: string) => put(p, "x")],
  ] as const) {
    test(`${what} left in staging is removed before space is asked for, and nothing outside is touched`, async () => {
      const root = models();
      const outside = models();
      writeFileSync(join(outside, "keep"), "mine");
      const left = join(staged(root), at);
      leave(left, outside);
      // Full until the leftover is gone. Nothing of it counts as here, so the whole model is asked for.
      const there = () => existsSync(dirname(left)) && readdirSync(dirname(left)).includes(at.split("/").at(-1)!);
      const { d, out } = deps(hub(), { freeBytes: () => (there() ? 10 : TOTAL) });
      expect([await installModel({ repo: REPO, dir: root }, d), out.at(-1)!.startsWith("installed ")]).toEqual([0, true]);
      expect(read(join(root, REPO, "model.safetensors"))).toEqual(WEIGHTS);
      expect([readdirSync(outside), readFileSync(join(outside, "keep"), "utf8")]).toEqual([["keep"], "mine"]);
    });
  }

  test("the lock files a run that is gone left behind do not stand in the way", async () => {
    const root = models();
    put(`${staged(root)}~lock`, "");
    put(`${staged(root)}~lock.info`, "99999999 ?\n");
    expect(await installModel({ repo: REPO, dir: root }, deps(hub()).d)).toBe(0);
  });

  test("with something staged, too little space after the pruning still refuses, and nothing is fetched", async () => {
    const root = models();
    put(join(staged(root), "model.safetensors"), WEIGHTS.subarray(0, 1000));
    const h = hub();
    const { d, out } = deps(h, { freeBytes: () => 10 });
    expect(await installModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(out.at(-1)).toBe(`not installed: not enough free space: ${TOTAL - 1000} bytes to fetch, 10 free`);
    expect(h.log.some((e) => e.url.includes("/resolve/"))).toBe(false);
  });

  test("what is to fetch is counted again under the lock: a run that stopped in between left more", async () => {
    const root = models();
    const weights = join(staged(root), "model.safetensors");
    put(weights, WEIGHTS.subarray(0, 1000));
    const { d } = deps(hub(), { freeBytes: () => (put(weights, WEIGHTS), CONFIG.length + NOTE.length) });
    expect(await installModel({ repo: REPO, dir: root }, d)).toBe(0);
  });

  test("a model that appears while the list is read is left alone, and staging is not touched", async () => {
    const root = models();
    put(join(staged(root), "old-shard.safetensors"), "old");
    const h = hub();
    const { d, out } = deps(h, {
      fetch: async (u, i) => {
        put(join(root, REPO, "config.json"), "mine");
        return h.fetch(u, i);
      },
    });
    expect(await installModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(out.join("\n")).toContain("already there");
    expect(existsSync(join(staged(root), "old-shard.safetensors"))).toBe(true);
    expect(h.log.some((e) => e.url.includes("/resolve/"))).toBe(false);
  });

  // APFS as macOS formats it takes these two names for one file.
  test.if(process.platform === "darwin")("listed names the volume folds together put nothing in place", async () => {
    const root = models();
    const { d, out } = deps(hub({ files: { "straße": enc("first"), strasse: enc("second") }, lfs: [] }));
    expect(await installModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(out.join("\n")).toContain("under that name");
    expect(existsSync(join(root, REPO))).toBe(false);
  });

  test("a second run of the same model while one is under way is refused and touches nothing", async () => {
    const root = models();
    const h = hub();
    let second: Promise<number> | undefined;
    const other = deps(hub({ files: { "other.bin": enc("other") }, lfs: [] }));
    const first = deps(h, {
      fetch: async (u, i) => {
        if (u === "https://cdn.example/sub/note.txt" && !second) {
          second = installModel({ repo: REPO, dir: root }, other.d);
          await second;
        }
        return h.fetch(u, i);
      },
    });
    expect(await installModel({ repo: REPO, dir: root }, first.d)).toBe(0);
    expect(await second).toBe(1);
    expect(other.out.join("\n")).toContain("another run");
    expect(read(join(root, REPO, "config.json"))).toEqual(CONFIG);
    // The lock is let go: the next run is told the model is there.
    const next = deps(hub());
    expect(await installModel({ repo: REPO, dir: root }, next.d)).toBe(1);
    expect(next.out.join("\n")).toContain("already there");
  });

  test("a model folder that appears during the download is left as it is, an empty one too", async () => {
    const root = models();
    const h = hub();
    const { d, out } = deps(h, {
      fetch: async (u, i) => {
        if (u.includes("/resolve/")) mkdirSync(join(root, REPO), { recursive: true });
        return h.fetch(u, i);
      },
    });
    expect(await installModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(out.join("\n")).toContain("appeared during the download");
    expect(readdirSync(join(root, REPO))).toEqual([]);
  });

  test("a file list that continues on another host is refused, and that host is not asked", async () => {
    const root = models();
    const h = hub();
    const asked: string[] = [];
    const { d, out } = deps(h, {
      fetch: async (u, i) => {
        asked.push(u);
        const r = await h.fetch(u, i);
        return u.endsWith("?recursive=true") ? Response.json(await r.json(), { headers: { link: `<https://other.example/next>; rel="next"` } }) : r;
      },
    });
    expect(await installModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(out.join("\n")).toContain("another host");
    expect(asked.filter((u) => u.includes("other.example"))).toEqual([]);
    expect(readdirSync(root)).toEqual([]);
  });

  test("a redirect off https is refused", async () => {
    const root = models();
    const h = hub();
    const inner = h.fetch;
    const { d, out } = deps(h, { fetch: async (u, i) => (u.includes("/resolve/") ? new Response(null, { status: 302, headers: { location: "http://cdn.example/x" } }) : inner(u, i)) });
    expect(await installModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(out.join("\n")).toContain("https");
    expect(existsSync(join(root, REPO))).toBe(false);
  });
});

describe("oupdate models install: the command", () => {
  const config = (dirs: string[], extra: Record<string, unknown> = {}) => {
    const p = join(models(), "config.json");
    writeFileSync(p, JSON.stringify({ apply: { stateDir: join(dirname(p), "state"), notify: [], models: { dirs, ...extra } } }));
    return p;
  };
  const run = async (argv: string[], h = hub()) => {
    const { d, out } = deps(h);
    const rc = await modelsMain(argv, d, { HUB_TOKEN: "t0k" });
    return { rc, out: out.join("\n"), h };
  };

  test("takes the models folder and the token from the config, or the folder from --dir", async () => {
    const root = models();
    const got = await run(["install", REPO, "--config", config([root], { apiKeyEnv: "HUB_TOKEN" })]);
    expect([got.rc, existsSync(join(root, REPO, "config.json")), got.h.log[0]!.auth]).toEqual([0, true, "Bearer t0k"]);
    const other = models();
    expect((await run(["install", REPO, "--config", config([root]), "--dir", other])).rc).toBe(0);
    expect(existsSync(join(other, REPO, "config.json"))).toBe(true);
  });

  test("several models folders and no --dir, or none at all: says so, exit 2, nothing asked", async () => {
    for (const dirs of [[models(), models()], []]) {
      const got = await run(["install", REPO, "--config", config(dirs)]);
      expect([got.rc, got.h.log]).toEqual([2, []]);
      expect(got.out).toContain("--dir");
    }
  });

  test("bad words are exit 2 with the usage", async () => {
    for (const argv of [[], ["update", REPO], ["install"], ["install", REPO, "extra"], ["install", REPO, "--force"], ["install", REPO, "--dir"]]) {
      const got = await run(argv);
      expect([argv, got.rc, got.h.log]).toEqual([argv, 2, []]);
      expect(got.out).toContain("oupdate models install");
    }
  });
});
