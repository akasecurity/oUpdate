// `oupdate models install` (OUP-693 slice B): the files of the hub's current commit go to a new folder, are verified, then renamed in. A fake hub; fixture folders.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, constants, copyFileSync, existsSync, fstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { installModel, updateModel, type InstallDeps } from "../../src/apply/model-install.ts";
import { realExec, resetStopping } from "../../src/apply/exec.ts";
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
  /** The commit the hub names as current. */
  sha?: string;
}
function hub(o: HubOpts = {}) {
  const files = o.files ?? { "config.json": CONFIG, "model.safetensors": WEIGHTS, "sub/note.txt": NOTE };
  const lfs = o.lfs ?? ["model.safetensors"];
  const entries = o.entries ?? [
    { type: "directory", oid: "d".repeat(40), size: 0, path: "sub" },
    ...Object.entries(files).map(([path, b]) => ({ type: "file", path, size: b.length, oid: blobId(b), ...(lfs.includes(path) ? { oid: "e".repeat(40), lfs: { oid: sha256(b), size: b.length, pointerSize: 134 } } : {}) })),
  ];
  const sha = o.sha ?? SHA;
  const log: { url: string; auth: string | null; range: string | null }[] = [];
  const fetchFn: InstallDeps["fetch"] = async (url, init) => {
    const h = new Headers(init?.headers);
    log.push({ url, auth: h.get("authorization"), range: h.get("range") });
    if (url === `${HUB}/api/models/${REPO}`) return Response.json({ sha });
    const tree = `${HUB}/api/models/${REPO}/tree/${sha}?recursive=true`;
    // Two pages, as the hub does for a long listing.
    if (url === tree) return Response.json(entries.slice(0, 2), { headers: { link: `<${tree}&cursor=2>; rel="next"` } });
    if (url === `${tree}&cursor=2`) return Response.json(entries.slice(2));
    const res = `${HUB}/${REPO}/resolve/${sha}/`;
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
    // The lock is let go: with the model taken away again, the next run gets as far as installing it.
    rmSync(join(root, REPO), { recursive: true });
    const next = deps(hub());
    // Fails on: the release of the lock at the end of installModel (model-install.ts): the next run of this process was told another run is installing.
    expect([await installModel({ repo: REPO, dir: root }, next.d), next.out.at(-1)!.startsWith("installed ")]).toEqual([0, true]);
  });

  // A download that gives the pieces of `file` with `gap` ms before each, then ends, or says nothing more (`stall`). It ends with the request's own error when aborted, as fetch does.
  const slow = (h: ReturnType<typeof hub>, file: string, pieces: Uint8Array[], gap: number, stall = false): InstallDeps["fetch"] => async (u, i) => {
    if (u !== `https://cdn.example/${file}`) return h.fetch(u, i);
    const signal = i!.signal!;
    let n = 0;
    return new Response(new ReadableStream({
      async pull(c) {
        if (n === pieces.length) {
          if (!stall) return c.close();
          await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
          return c.error(signal.reason);
        }
        await Bun.sleep(gap);
        if (signal.aborted) return c.error(signal.reason);
        c.enqueue(new Uint8Array(pieces[n++]!));
      },
    }));
  };

  test("a download that gives nothing for the idle time is given up, and what came stays to be resumed", async () => {
    const root = models();
    const h = hub();
    const { d, out } = deps(h, { idleMs: 200, fetch: slow(h, "model.safetensors", [WEIGHTS.subarray(0, 3)], 0, true) });
    // Fails on: the idle timer of fetchFile (model-install.ts): without it the run waits for as long as the server holds the connection.
    expect(await installModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(out.at(-1)).toBe("not installed: no data");
    expect(read(join(staged(root), "model.safetensors"))).toEqual(WEIGHTS.subarray(0, 3));
  }, 20_000);

  for (const [what, answers] of [["never answers", false], ["answers and sends no piece", true]] as const) {
    test(`a server that ${what} is given up after the idle time`, async () => {
      const root = models();
      const h = hub();
      const silent = slow(h, "model.safetensors", [], 0, true);
      const mute: InstallDeps["fetch"] = async (u, i) => {
        if (answers || u !== "https://cdn.example/model.safetensors") return silent(u, i);
        return new Promise<Response>((_, no) => i!.signal!.addEventListener("abort", () => no(i!.signal!.reason), { once: true }));
      };
      const { d, out } = deps(h, { idleMs: 200, fetch: mute });
      // Fails on: the timer fetchFile sets before the request (model-install.ts): the one set again at each piece is never reached.
      expect(await installModel({ repo: REPO, dir: root }, d)).toBe(1);
      expect(out.at(-1)).toBe("not installed: no data");
    }, 5_000);
  }

  for (const [what, stuck] of [["the commit request", `${HUB}/api/models/${REPO}`], ["a later page of the file list", `${HUB}/api/models/${REPO}/tree/${SHA}?recursive=true&cursor=2`]] as const) {
    test(`${what} that is never answered is given up after the idle time, and nothing is written`, async () => {
      const root = models();
      const h = hub();
      const mute: InstallDeps["fetch"] = async (u, i) => {
        if (u !== stuck) return h.fetch(u, i);
        return new Promise<Response>((_, no) => i!.signal!.addEventListener("abort", () => no(i!.signal!.reason), { once: true }));
      };
      const { d, out } = deps(h, { idleMs: 200, fetch: mute });
      // Fails on: the signal json() hands to request (model-install.ts): without its time limit the run waits for as long as the hub holds the connection.
      expect(await installModel({ repo: REPO, dir: root }, d)).toBe(1);
      expect(out.at(-1)).toMatch(/^not installed: .*timed out/);
      expect(readdirSync(root)).toEqual([]);
    }, 5_000);
  }

  test("a commit request answered with no body is given up after the idle time, and nothing is written", async () => {
    const root = models();
    const h = hub();
    // The body ends with the request's own error when aborted, as fetch does.
    const stall: InstallDeps["fetch"] = async (u, i) => {
      if (u !== `${HUB}/api/models/${REPO}`) return h.fetch(u, i);
      const signal = i!.signal!;
      return new Response(new ReadableStream({ start: (c) => signal.addEventListener("abort", () => c.error(signal.reason), { once: true }) }));
    };
    const { d, out } = deps(h, { idleMs: 200, fetch: stall });
    // Fails on: the signal json() hands to request (model-install.ts): a limit that stops at the headers leaves the run waiting for the body.
    expect(await installModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(out.at(-1)).toMatch(/^not installed: .*timed out/);
    expect(readdirSync(root)).toEqual([]);
  }, 5_000);

  test("a download whose pieces keep coming is not given up, however long it takes in all", async () => {
    const root = models();
    const h = hub();
    const pieces = [0, 1, 2, 3, 4].map((n) => WEIGHTS.subarray(n * 800, (n + 1) * 800));
    const { d } = deps(h, { idleMs: 1000, fetch: slow(h, "model.safetensors", pieces, 300) });
    // Fails on: the restart of the idle timer at each piece (model-install.ts): one timer for the whole file ends this 1.5 s download at 1 s.
    expect(await installModel({ repo: REPO, dir: root }, d)).toBe(0);
  }, 20_000);

  for (const name of ["model~lock", "model~lock.info"]) {
    test(`a link where ${name} goes is refused, and nothing is written through it`, async () => {
      const root = models();
      const outside = models();
      writeFileSync(join(outside, "keep"), "mine");
      mkdirSync(dirname(staged(root)), { recursive: true });
      symlinkSync(join(outside, "keep"), join(dirname(staged(root)), name));
      const { d, out } = deps(hub());
      // Fails on: the check of the lock file and its .info before the lock is taken (model-install.ts): the lock opens, and writes, through the link.
      expect(await installModel({ repo: REPO, dir: root }, d)).toBe(1);
      expect(out.at(-1)).toContain(`${name} is not a file`);
      expect(readFileSync(join(outside, "keep"), "utf8")).toBe("mine");
    });
  }

  test("every file, record and folder of the model is flushed to disk before the rename", async () => {
    const root = models();
    // A file an earlier run left whole is not fetched again, and is flushed all the same.
    put(join(staged(root), "model.safetensors"), WEIGHTS);
    const flushed: [number, boolean][] = [];
    const { d } = deps(hub(), { fsync: (fd) => flushed.push([fstatSync(fd).ino, existsSync(join(root, REPO))]) });
    expect(await installModel({ repo: REPO, dir: root }, d)).toBe(0);
    // Fails on: the flush pass before renameSync (model-install.ts): the folder would be in place with files that were never flushed. A rename keeps each inode.
    const all = ["", ...(readdirSync(join(root, REPO), { recursive: true }) as string[])].map((p) => statSync(join(root, REPO, p)).ino);
    expect(flushed.map(([ino]) => ino).sort()).toEqual(all.sort());
    expect(flushed.filter(([, live]) => live)).toEqual([]);
  });

  test("a file that cannot be flushed puts nothing in place", async () => {
    const root = models();
    const { d, out } = deps(hub(), { fsync: (fd) => { if (fstatSync(fd).isFile()) throw new Error("EIO: i/o error, fsync"); } });
    // Fails on: the catch of flushTree (model-install.ts) swallowing the error of a file, or a flush after the rename.
    expect(await installModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(out.at(-1)).toContain("fsync");
    expect(existsSync(join(root, REPO))).toBe(false);
  });

  test("a file system that refuses fsync on a folder does not fail the install", async () => {
    const root = models();
    const { d } = deps(hub(), { fsync: (fd) => { if (fstatSync(fd).isDirectory()) throw Object.assign(new Error("EINVAL: invalid argument, fsync"), { code: "EINVAL" }); } });
    // Fails on: the catch of flushTree (model-install.ts) letting a folder's error through: every run would fail after the whole download.
    expect(await installModel({ repo: REPO, dir: root }, d)).toBe(0);
    expect(read(join(root, REPO, "config.json"))).toEqual(CONFIG);
  });

  // A listed name may hold C1 control characters (a terminal reads U+009B as the start of a command): no line prints one.
  const BAD = "a\u009b31mb";
  const entry = (path: string, size: number) => ({ type: "file", path, size, oid: blobId(enc("x")) });
  const listed: [string, HubOpts, string][] = [
    ["is not served", { entries: [entry(BAD, 1)], files: {} }, "the download was answered 404"],
    ["is served longer than listed", { entries: [entry(BAD, 1)], files: { [BAD]: enc("xx") } }, "longer than the listed"],
    ["is served short", { entries: [entry(BAD, 2)], files: { [BAD]: enc("x") } }, "run again to resume"],
    ["is served with other content", { entries: [entry(BAD, 1)], files: { [BAD]: enc("y") } }, "does not match the hash"],
    ["is listed both as a folder and as a file", { entries: [entry(`${BAD}/x`, 1), entry(BAD, 1)], files: { [`${BAD}/x`]: enc("x") } }, "is a folder where a file goes"],
    ["is too long for the volume", { entries: [entry(BAD + "n".repeat(300), 1)], files: {} }, "ENAMETOOLONG"],
  ];
  for (const [what, o, said] of listed) {
    test(`a listed name with a control character that ${what}: the line holds no control character`, async () => {
      const root = models();
      const { d, out } = deps(hub(o));
      expect(await installModel({ repo: REPO, dir: root }, d)).toBe(1);
      expect(out.at(-1)).toContain(said);
      // Fails on: that error line of fetchFile or have(), or the catch of installModel for a file system error (model-install.ts), printing the name as listed.
      expect(out.at(-1)).not.toMatch(/[\u0080-\u009f]/);
      // fetchFile and have() quote the name as shown() does; an error of the file system names a whole path.
      expect(out.at(-1)).toContain(said === "ENAMETOOLONG" ? "a?31mb" : '"a?31mb');
    });
  }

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
    for (const argv of [[], ["upgrade", REPO], ["install"], ["install", REPO, "extra"], ["install", REPO, "--force"], ["install", REPO, "--dir"]]) {
      const got = await run(argv);
      expect([argv, got.rc, got.h.log]).toEqual([argv, 2, []]);
      expect(got.out).toContain("oupdate models install");
    }
  });
});

const SHA2 = "b".repeat(40);
const CONFIG2 = enc('{"model_type":"x","v":2}\n');

/** A model installed at the old commit, and a hub that now has a new config: the weights and the note are unchanged. */
async function installed() {
  const root = models();
  expect(await installModel({ repo: REPO, dir: root }, deps(hub()).d)).toBe(0);
  return root;
}
const newer = () => hub({ sha: SHA2, files: { "config.json": CONFIG2, "model.safetensors": WEIGHTS, "sub/note.txt": NOTE } });
const live = (root: string, p = "config.json") => join(root, REPO, p);
const old = (root: string, p = "config.json") => join(root, ".oupdate-old", REPO, p);
/** A check that records what it was run with and what was live then. */
function check(root: string, rc = 0, timedOut = false) {
  const ran: { argv: string[]; live: string }[] = [];
  const exec: NonNullable<InstallDeps["exec"]> = async (argv) => (ran.push({ argv, live: readFileSync(live(root), "utf8") }), { rc, out: "", err: "", timedOut });
  return { exec, ran, argv: ["/usr/local/bin/model-check", "--quick"] };
}
const text = (b: Uint8Array) => new TextDecoder().decode(b);
/** Every file below a folder with its content. */
const snapshot = (dir: string) =>
  (readdirSync(dir, { recursive: true }) as string[]).filter((r) => statSync(join(dir, r)).isFile()).sort().map((r) => [r, readFileSync(join(dir, r), "base64")]);

/** Stands in for the clone call, so that a test of what a clone saves does not depend on the volume the tests run on. */
const cloned = (from: string, to: string) => copyFileSync(from, to);
/** Asked of the real call, once: the temporary folder's volume may not clone (ext4 does not). */
const tmpClones = (() => {
  const dir = models();
  writeFileSync(join(dir, "a"), "a");
  try {
    copyFileSync(join(dir, "a"), join(dir, "b"), constants.COPYFILE_FICLONE_FORCE);
    return true;
  } catch {
    return false;
  }
})();

describe("oupdate models update", () => {
  test("fetches only what changed, swaps the new copy in, checks it live, then removes the old copy", async () => {
    const root = await installed();
    const h = newer();
    const c = check(root);
    const { d, out } = deps(h, { exec: c.exec, cloneFile: cloned });
    expect(await updateModel({ repo: REPO, dir: root, check: c.argv }, d)).toBe(0);
    expect(h.log.filter((e) => e.url.startsWith("https://cdn.example/")).map((e) => e.url)).toEqual(["https://cdn.example/config.json"]);
    expect(out.join("\n")).toContain(`${CONFIG2.length} bytes to fetch`);
    expect(c.ran).toEqual([{ argv: [...c.argv, REPO], live: text(CONFIG2) }]);
    expect(read(live(root, "model.safetensors"))).toEqual(WEIGHTS);
    expect(readFileSync(live(root, ".cache/huggingface/download/model.safetensors.metadata"), "utf8").split("\n")[0]).toBe(SHA2);
    expect(existsSync(join(root, ".oupdate-old"))).toBe(false);
    // Only the lock files stay, as after an install.
    expect(readdirSync(join(root, ".oupdate-new", "org")).filter((n) => !n.startsWith("model~lock"))).toEqual([]);
  });

  for (const [what, rc, timedOut] of [["fails", 1, false], ["runs out of time", 143, true]] as const) {
    test(`a check that ${what}: the old copy is back byte for byte, the new one stays in the staging folder`, async () => {
      const root = await installed();
      const before = snapshot(join(root, REPO));
      const c = check(root, rc, timedOut);
      const { d, out } = deps(newer(), { exec: c.exec });
      expect(await updateModel({ repo: REPO, dir: root, check: c.argv }, d)).toBe(1);
      expect(snapshot(join(root, REPO))).toEqual(before);
      expect(read(join(staged(root), "config.json"))).toEqual(CONFIG2);
      expect(existsSync(join(root, ".oupdate-old"))).toBe(false);
      expect(out.join("\n")).toContain("put back");
    });
  }

  test("a check that cannot be started counts as a failure", async () => {
    const root = await installed();
    const { d } = deps(newer(), { exec: async () => { throw new Error("no such program"); } });
    expect(await updateModel({ repo: REPO, dir: root, check: ["/nowhere"] }, d)).toBe(1);
    expect(read(live(root))).toEqual(CONFIG);
  });

  test("no check configured: updated, says so, and keeps the old copy", async () => {
    const root = await installed();
    const { d, out } = deps(newer());
    expect(await updateModel({ repo: REPO, dir: root }, d)).toBe(0);
    expect(read(live(root))).toEqual(CONFIG2);
    expect(read(old(root))).toEqual(CONFIG);
    expect(out.join("\n")).toContain("no check");
  });

  test("a file of your own in the model's folder: it is named and the old copy is kept", async () => {
    const root = await installed();
    put(live(root, "my_template.jinja"), "mine");
    const c = check(root);
    const { d, out } = deps(newer(), { exec: c.exec });
    expect(await updateModel({ repo: REPO, dir: root, check: c.argv }, d)).toBe(0);
    expect(readFileSync(old(root, "my_template.jinja"), "utf8")).toBe("mine");
    expect(out.join("\n")).toContain("my_template.jinja");
  });

  test("a file of the hub's that you edited is yours too: the old copy is kept", async () => {
    const root = await installed();
    put(live(root), "edited by hand");
    const c = check(root);
    const { d, out } = deps(newer(), { exec: c.exec });
    expect(await updateModel({ repo: REPO, dir: root, check: c.argv }, d)).toBe(0);
    expect(readFileSync(old(root), "utf8")).toBe("edited by hand");
    expect(out.join("\n")).toContain("config.json");
  });

  test("already at the hub's commit: nothing is fetched, checked or written", async () => {
    const root = await installed();
    const before = snapshot(root);
    const h = hub();
    const c = check(root);
    const { d, out } = deps(h, { exec: c.exec });
    expect(await updateModel({ repo: REPO, dir: root, check: c.argv }, d)).toBe(0);
    expect(out.join("\n")).toContain("already current");
    expect([snapshot(root), c.ran, h.log.filter((e) => e.url.includes("/resolve/"))]).toEqual([before, [], []]);
  });

  test("a dry run says what would be fetched and writes nothing", async () => {
    const root = await installed();
    const before = snapshot(root);
    const folders = readdirSync(root);
    const { d, out } = deps(newer());
    expect(await updateModel({ repo: REPO, dir: root, dryRun: true }, d)).toBe(0);
    expect(out.join("\n")).toContain(`${CONFIG2.length} bytes to fetch`);
    expect(snapshot(root)).toEqual(before);
    expect(readdirSync(root)).toEqual(folders);
  });

  test("too little space for the changed files: refused, the model untouched", async () => {
    const root = await installed();
    const before = snapshot(root);
    const { d, out } = deps(newer(), { freeBytes: () => 1 });
    expect(await updateModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(out.join("\n")).toContain("not enough free space");
    expect(snapshot(root)).toEqual(before);
  });

  test("cut between the two renames: the next run puts the old copy back first, then updates", async () => {
    const root = await installed();
    mkdirSync(join(root, ".oupdate-old", "org"), { recursive: true });
    renameSync(join(root, REPO), join(root, ".oupdate-old", REPO));
    const c = check(root);
    const { d, out } = deps(newer(), { exec: c.exec });
    expect(await updateModel({ repo: REPO, dir: root, check: c.argv }, d)).toBe(0);
    expect(out.join("\n")).toContain("put back");
    expect(read(live(root))).toEqual(CONFIG2);
  });

  test("an old copy beside a live one is never overwritten or removed", async () => {
    const root = await installed();
    put(old(root), "kept from before");
    const before = snapshot(root);
    const h = newer();
    const { d, out } = deps(h);
    expect(await updateModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(out.join("\n")).toContain(join(root, ".oupdate-old", REPO));
    expect([snapshot(root), h.log]).toEqual([before, []]);
  });

  test("no model there, or a link where it should be: refused, nothing written through", async () => {
    const empty = models();
    expect(await updateModel({ repo: REPO, dir: empty }, deps(newer()).d)).toBe(1);
    expect(readdirSync(empty)).toEqual([]);
    for (const link of [REPO, ".oupdate-old"]) {
      const root = link === REPO ? models() : await installed();
      const outside = models();
      put(join(outside, "config.json"), "theirs");
      mkdirSync(dirname(join(root, link)), { recursive: true });
      symlinkSync(outside, join(root, link));
      expect(await updateModel({ repo: REPO, dir: root }, deps(newer()).d)).toBe(1);
      expect(readdirSync(outside)).toEqual(["config.json"]);
    }
  });

  test("not the owner of the models folder: refused before anything is moved or asked", async () => {
    const root = await installed();
    const h = newer();
    const { d, out } = deps(h, { uid: process.getuid!() + 1, ownerName: () => "modeluser" });
    expect(await updateModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(out.join("\n")).toContain("owned by modeluser");
    expect(h.log).toEqual([]);
  });

  test("the command runs the check the config names", async () => {
    const root = await installed();
    const cfg = join(models(), "config.json");
    writeFileSync(cfg, JSON.stringify({ apply: { stateDir: join(dirname(cfg), "state"), notify: [], models: { dirs: [root], check: ["/usr/local/bin/model-check"] } } }));
    const c = check(root);
    const { d } = deps(newer(), { exec: c.exec });
    expect(await modelsMain(["update", REPO, "--config", cfg], d, {})).toBe(0);
    expect(c.ran.map((r) => r.argv)).toEqual([["/usr/local/bin/model-check", REPO]]);
    for (const bad of [[], "model-check", [1]]) {
      writeFileSync(cfg, JSON.stringify({ apply: { stateDir: "/tmp/s", notify: [], models: { dirs: [root], check: bad } } }));
      await expect(modelsMain(["update", REPO, "--config", cfg], d, {})).rejects.toThrow("check");
    }
  });
});

// What install already does (slice B's read fixes, OUP-842) held for update too.
describe("oupdate models update: the rules of install", () => {
  test("a second update while one is downloading is refused and touches nothing", async () => {
    const root = await installed();
    const h = newer();
    const other = deps(newer());
    let second: number | undefined;
    const first = deps(h, {
      fetch: async (u, i) => {
        if (u === "https://cdn.example/config.json" && second === undefined) second = await updateModel({ repo: REPO, dir: root }, other.d);
        return h.fetch(u, i);
      },
    });
    expect(await updateModel({ repo: REPO, dir: root }, first.d)).toBe(0);
    expect(second).toBe(1);
    expect(other.out.join("\n")).toContain("another run");
  });

  test("a second update while the check runs says another run, not to remove the old copy", async () => {
    const root = await installed();
    const other = deps(newer());
    let second: number | undefined;
    const { d } = deps(newer(), { exec: async () => ((second = await updateModel({ repo: REPO, dir: root }, other.d)), { rc: 0, out: "", err: "" }) });
    expect(await updateModel({ repo: REPO, dir: root, check: ["/c"] }, d)).toBe(0);
    expect(second).toBe(1);
    expect(other.out.join("\n")).toContain("another run");
    expect(other.out.join("\n")).not.toContain("remove it");
    expect(read(live(root))).toEqual(CONFIG2);
  });

  test("a link where a folder of the staging copy goes is never written through", async () => {
    const root = await installed();
    const outside = models();
    mkdirSync(staged(root), { recursive: true });
    symlinkSync(outside, join(staged(root), "sub"));
    await updateModel({ repo: REPO, dir: root }, deps(newer()).d);
    expect(readdirSync(outside)).toEqual([]);
  });

  test("a stray file left in staging does not go live", async () => {
    const root = await installed();
    put(join(staged(root), "stray.bin"), "junk");
    expect(await updateModel({ repo: REPO, dir: root }, deps(newer()).d)).toBe(0);
    expect(existsSync(live(root, "stray.bin"))).toBe(false);
  });

  test("space that strays in staging take up is freed before the update is refused for space", async () => {
    const root = await installed();
    put(join(staged(root), "stray.bin"), "junk");
    const { d } = deps(newer(), { freeBytes: () => (existsSync(join(staged(root), "stray.bin")) ? 0 : 1e12) });
    expect(await updateModel({ repo: REPO, dir: root }, d)).toBe(0);
  });

  test("install does not put a new model beside the old copy of a cut-off update", async () => {
    const root = await installed();
    mkdirSync(join(root, ".oupdate-old", "org"), { recursive: true });
    renameSync(join(root, REPO), join(root, ".oupdate-old", REPO));
    const h = newer();
    const { d, out } = deps(h);
    expect(await installModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(out.join("\n")).toContain("models update");
    expect(h.log).toEqual([]);
    expect(existsSync(join(root, REPO))).toBe(false);
  });

  test("a file that cannot be flushed changes nothing, and its error holds no control character", async () => {
    const root = await installed();
    const before = snapshot(join(root, REPO));
    const { d, out } = deps(newer(), { fsync: () => { throw new Error("bad\u001b[2Jdisk"); } });
    expect(await updateModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(snapshot(join(root, REPO))).toEqual(before);
    expect(out.join("\n")).not.toContain("\u001b");
    expect(out.join("\n")).toContain("disk");
  });
});

describe("oupdate models update: what changes in the model while it downloads", () => {
  test("a file added or edited meanwhile keeps the old copy, and is named", async () => {
    const root = await installed();
    const h = newer();
    const { d, out } = deps(h, {
      exec: check(root).exec,
      fetch: async (u, i) => {
        if (u === "https://cdn.example/config.json") {
          put(live(root, "mine.txt"), "my notes");
          put(live(root, "sub/note.txt"), "A NOTE\n");
        }
        return h.fetch(u, i);
      },
    });
    expect(await updateModel({ repo: REPO, dir: root, check: ["/c"] }, d)).toBe(0);
    expect(readFileSync(old(root, "mine.txt"), "utf8")).toBe("my notes");
    expect(readFileSync(old(root, "sub/note.txt"), "utf8")).toBe("A NOTE\n");
    expect(out.join("\n")).toContain('"mine.txt"');
    expect(out.join("\n")).toContain('"sub/note.txt"');
  });
});

describe("oupdate models update: a check that is stopped or never finishes", () => {
  afterEach(() => resetStopping());
  for (const signal of ["SIGINT", "SIGHUP", "SIGTERM"] as const) {
    test(`${signal} during the check stops it and puts the old copy back`, async () => {
      const root = await installed();
      const before = snapshot(join(root, REPO));
      const script = join(models(), "check");
      writeFileSync(script, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
      const { d, out } = deps(newer(), {
        exec: async (argv, o) => {
          setTimeout(() => process.emit(signal, signal), 200);
          return realExec(argv, { ...o, timeoutMs: 8_000 });
        },
      });
      const t0 = Date.now();
      expect(await updateModel({ repo: REPO, dir: root, check: [script] }, d)).toBe(1);
      expect(Date.now() - t0).toBeLessThan(5_000);
      expect(snapshot(join(root, REPO))).toEqual(before);
      expect(out.join("\n")).toContain("stopped");
      expect(process.listenerCount(signal)).toBe(0);
    }, 20_000);
  }

  // Fails on: the update awaiting the check command alone (model-install.ts): the check left a process outside its group holding stdout, so killLive ends the group but the
  // read of the output never ends — the stop sat out the check's whole time bound with the unchecked copy live before it put the old copy back. A stop must end the wait.
  test("a stop ends the wait for a check whose leftover holds the output: the check's time bound is not waited out", async () => {
    const root = await installed();
    const before = snapshot(join(root, REPO));
    const { d, out } = deps(newer(), {
      exec: () =>
        new Promise<{ rc: number; out: string; err: string; timedOut?: boolean }>(() => {
          setTimeout(() => process.emit("SIGTERM", "SIGTERM"), 200);
          // The leftover holds the pipes: the answer would come only past the bound — nothing in this promise may keep the test alive.
        }),
    });
    const t0 = Date.now();
    expect(await updateModel({ repo: REPO, dir: root, check: ["/c"] }, d)).toBe(1);
    expect(Date.now() - t0).toBeLessThan(4_000);
    expect(snapshot(join(root, REPO))).toEqual(before);
    expect(out.join("\n")).toContain("stopped by SIGTERM");
  }, 20_000);

  test("before the check a line says that the new copy is live and unchecked", async () => {
    const root = await installed();
    let said = "";
    const { d, out } = deps(newer(), { exec: async () => ((said = out.join("\n")), { rc: 0, out: "", err: "" }) });
    await updateModel({ repo: REPO, dir: root, check: ["/c"] }, d);
    expect(said).toContain("not yet checked");
  });

  test("a run that died during the check is told apart: the next one says the live copy is unchecked", async () => {
    const root = await installed();
    let marked: string[] = [];
    const { d } = deps(newer(), { exec: async () => ((marked = readdirSync(join(root, ".oupdate-old", "org")).sort()), { rc: 0, out: "", err: "" }) });
    await updateModel({ repo: REPO, dir: root, check: ["/c"] }, d);
    expect(marked).toEqual(["model", "model~unchecked"]);
    expect(existsSync(join(root, ".oupdate-old"))).toBe(false);
    // What a SIGKILL during the check leaves.
    mkdirSync(join(root, ".oupdate-old", REPO), { recursive: true });
    writeFileSync(join(root, ".oupdate-old", "org", "model~unchecked"), "");
    const next = deps(newer());
    expect(await updateModel({ repo: REPO, dir: root }, next.d)).toBe(1);
    expect(next.out.join("\n")).toContain("never finished");
  });
});

describe("oupdate models update: a volume that cannot clone", () => {
  const noClone = () => { throw Object.assign(new Error("not supported"), { code: "ENOTSUP" }); };

  test("unchanged files are counted in the space needed, and nothing is copied when it is short", async () => {
    const root = await installed();
    const { d, out } = deps(newer(), { cloneFile: noClone, freeBytes: () => CONFIG2.length + 10 });
    expect(await updateModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(out.join("\n")).toContain("not enough free space");
    expect(out.join("\n")).toContain(`${CONFIG2.length + WEIGHTS.length + NOTE.length} bytes`);
    expect(existsSync(join(staged(root), "model.safetensors"))).toBe(false);
  });

  test("with room for the copies it updates", async () => {
    const root = await installed();
    expect(await updateModel({ repo: REPO, dir: root }, deps(newer(), { cloneFile: noClone }).d)).toBe(0);
    expect(read(live(root, "model.safetensors"))).toEqual(WEIGHTS);
  });

  test("where it can clone, only what is fetched needs room", async () => {
    const root = await installed();
    expect(await updateModel({ repo: REPO, dir: root }, deps(newer(), { cloneFile: cloned, freeBytes: () => CONFIG2.length }).d)).toBe(0);
    expect(readdirSync(join(root, ".oupdate-new", "org")).filter((n) => !n.startsWith("model~lock"))).toEqual([]);
  });

  test.skipIf(!tmpClones)("with the real clone call, only what is fetched needs room (skipped where the temporary folder's volume cannot clone)", async () => {
    const root = await installed();
    expect(await updateModel({ repo: REPO, dir: root }, deps(newer(), { freeBytes: () => CONFIG2.length }).d)).toBe(0);
    expect(read(live(root, "model.safetensors"))).toEqual(WEIGHTS);
  });
});

describe("oupdate models update: what is never lost or misreported", () => {
  test("an old copy that cannot be removed: updated, said so, and not offered for restore", async () => {
    const root = await installed();
    const { d, out } = deps(newer(), { exec: async () => (chmodSync(old(root, "sub"), 0o500), { rc: 0, out: "", err: "" }) });
    const rc = await updateModel({ repo: REPO, dir: root, check: ["/c"] }, d);
    const left = readdirSync(join(root, ".oupdate-old", "org"));
    for (const n of left) chmodSync(join(root, ".oupdate-old", "org", n, "sub"), 0o700);
    expect(rc).toBe(0);
    expect(out.join("\n")).toContain("could not be removed");
    expect(out.join("\n")).not.toContain("not updated");
    expect(existsSync(join(root, ".oupdate-old", REPO))).toBe(false);
    expect(left.length).toBe(1);
    const next = deps(newer());
    expect(await updateModel({ repo: REPO, dir: root }, next.d)).toBe(0);
    expect(next.out.join("\n")).toContain("already current");
  });

  test("a file of yours under .cache keeps the old copy", async () => {
    const root = await installed();
    put(live(root, ".cache/mine.txt"), "mine");
    const { d, out } = deps(newer(), { exec: check(root).exec });
    expect(await updateModel({ repo: REPO, dir: root, check: ["/c"] }, d)).toBe(0);
    expect(readFileSync(old(root, ".cache/mine.txt"), "utf8")).toBe("mine");
    expect(out.join("\n")).toContain('".cache/mine.txt"');
  });

  // The hub client's folder holds its own records and can hold somebody's file too.
  for (const mine of [".cache/huggingface/mine.txt", ".cache/huggingface/download/notes.md"]) {
    test(`a file of yours at ${mine} keeps the old copy, and is named`, async () => {
      const root = await installed();
      put(live(root, mine), "mine");
      const { d, out } = deps(newer(), { exec: check(root).exec });
      expect(await updateModel({ repo: REPO, dir: root, check: ["/c"] }, d)).toBe(0);
      expect(readFileSync(old(root, mine), "utf8")).toBe("mine");
      expect(out.join("\n")).toContain(`"${mine}"`);
    });

    test(`a file added at ${mine} while a check that fails runs sets the new copy aside, past the next run too`, async () => {
      const root = await installed();
      const { d, out } = deps(newer(), { exec: async () => (put(live(root, mine), "mine"), { rc: 1, out: "", err: "" }) });
      expect(await updateModel({ repo: REPO, dir: root, check: ["/c"] }, d)).toBe(1);
      expect(out.join("\n")).toContain(`"${mine}"`);
      await updateModel({ repo: REPO, dir: root }, deps(newer()).d);
      const found = (readdirSync(join(root, ".oupdate-new"), { recursive: true }) as string[]).filter((n) => n.endsWith(mine));
      expect(found.length).toBe(1);
    });
  }

  test("the hub client's own records and leftovers do not keep the old copy", async () => {
    const root = await installed();
    for (const p of ["download/model.safetensors.lock", "download/sub/x1.abc123.incomplete", "download/gone.bin.metadata", ".gitignore", ".gitignore.lock", "CACHEDIR.TAG"]) put(live(root, `.cache/huggingface/${p}`), "client");
    const { d } = deps(newer(), { exec: check(root).exec });
    expect(await updateModel({ repo: REPO, dir: root, check: ["/c"] }, d)).toBe(0);
    expect(existsSync(join(root, ".oupdate-old"))).toBe(false);
  });

  // A copy left in staging by an update that did not end shares the live model's blocks: fetching over it needs the whole file's room.
  const bigger = enc("WEIGHTS-".repeat(600));
  const same = enc("WEIGHTS-".repeat(500));
  for (const [how, leave] of [
    ["a check that failed", async (root: string) => updateModel({ repo: REPO, dir: root, check: ["/c"] }, deps(newer(), { exec: check(root, 1).exec }).d)],
    ["a download that was cut off", async (root: string) => updateModel({ repo: REPO, dir: root }, deps(hub({ sha: SHA2, files: { "config.json": CONFIG2, "model.safetensors": WEIGHTS, "sub/note.txt": NOTE }, serve: { "config.json": enc("x".repeat(100)) } })).d)],
  ] as const) {
    for (const [size, weights] of [["the same size", same], ["a larger size", bigger]] as const) {
      test(`after ${how}, new weights of ${size} are counted whole`, async () => {
        const root = await installed();
        expect(await leave(root)).toBe(1);
        expect(read(join(staged(root), "model.safetensors"))).toEqual(WEIGHTS);
        const third = () => hub({ sha: "c".repeat(40), files: { "config.json": CONFIG2, "model.safetensors": weights, "sub/note.txt": NOTE } });
        const need = CONFIG2.length + weights.length;
        const dry = deps(third());
        expect(await updateModel({ repo: REPO, dir: root, dryRun: true }, dry.d)).toBe(0);
        // A dry run prunes nothing, so the config counts as here when an earlier run staged the same one.
        expect(dry.out[0]).toContain(`${how === "a check that failed" ? weights.length : need} bytes to fetch`);
        const short = deps(third(), { freeBytes: () => weights.length - 1 });
        expect(await updateModel({ repo: REPO, dir: root }, short.d)).toBe(1);
        expect(short.out.at(-1)).toContain("not enough free space");
        // The stale copy is gone, not only left out of the count.
        expect(existsSync(join(staged(root), "model.safetensors"))).toBe(false);
        expect(read(live(root, "model.safetensors"))).toEqual(WEIGHTS);
        expect(await updateModel({ repo: REPO, dir: root }, deps(third()).d)).toBe(0);
        expect(read(live(root, "model.safetensors"))).toEqual(weights);
      });
    }
  }

  test("a run refused for space leaves what the next one needs to tell a stale copy", async () => {
    const root = await installed();
    expect(await updateModel({ repo: REPO, dir: root, check: ["/c"] }, deps(newer(), { exec: check(root, 1).exec }).d)).toBe(1);
    const config = enc('{"model_type":"x","v":3}\n');
    const again = hub({ sha: "c".repeat(40), files: { "config.json": config, "model.safetensors": WEIGHTS, "sub/note.txt": NOTE } });
    expect(await updateModel({ repo: REPO, dir: root }, deps(again, { freeBytes: () => 1 }).d)).toBe(1);
    const fourth = hub({ sha: "d".repeat(40), files: { "config.json": config, "model.safetensors": enc("WEIGHTS-".repeat(500)), "sub/note.txt": NOTE } });
    const { d, out } = deps(fourth, { freeBytes: () => 1 });
    expect(await updateModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(out.join("\n")).toContain(`${config.length + 4000} bytes to fetch`);
  });

  test("a file added to the new copy while a check that fails runs is kept, past the next run too", async () => {
    const root = await installed();
    const { d, out } = deps(newer(), { exec: async () => (put(live(root, "mine.txt"), "mine"), { rc: 1, out: "", err: "" }) });
    expect(await updateModel({ repo: REPO, dir: root, check: ["/c"] }, d)).toBe(1);
    await updateModel({ repo: REPO, dir: root }, deps(newer()).d);
    const found = (readdirSync(join(root, ".oupdate-new"), { recursive: true }) as string[]).filter((n) => n.endsWith("mine.txt"));
    expect(found.length).toBe(1);
    expect(out.join("\n")).toContain("mine.txt");
  });

  test("a listed folder that is a file in the model: the refusal holds no control character", async () => {
    const root = await installed();
    put(live(root, "x\u009by"), "a file");
    const h = hub({ sha: SHA2, files: { "config.json": CONFIG2, "x\u009by/z.bin": NOTE } });
    const { d, out } = deps(h);
    expect(await updateModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(out.at(-1)).toContain("x?y is not a folder");
    expect(out.join("\n")).not.toContain("\u009b");
  });

  test("a new copy that cannot be renamed in leaves the old model live", async () => {
    const root = await installed();
    const before = snapshot(join(root, REPO));
    const { d, out } = deps(newer(), { rename: (from, to) => { if (from === staged(root)) throw new Error("no rename"); renameSync(from, to); } });
    expect(await updateModel({ repo: REPO, dir: root }, d)).toBe(1);
    expect(snapshot(join(root, REPO))).toEqual(before);
    expect(out.join("\n")).toContain("no rename");
  });

  test("an old copy that cannot be put back: the line says what is live and where the old one is", async () => {
    const root = await installed();
    const { d, out } = deps(newer(), { exec: async () => (put(join(staged(root), "in-the-way"), "x"), { rc: 1, out: "", err: "" }) });
    expect(await updateModel({ repo: REPO, dir: root, check: ["/c"] }, d)).toBe(1);
    expect(out.join("\n")).toContain("could not be put back");
    expect(out.join("\n")).toContain(join(root, ".oupdate-old", REPO));
  });
});

describe("pruning a staging folder: a stale clone goes before its record (OUP-892)", () => {
  // Fails on: prune walking .cache together with the rest: a run killed inside the walk, a few unlinks wide, can leave a clone whose record is gone — and a clone without a
  // record counts as bytes already downloaded again, so with the disk nearly full the next run fetches over it. The walk must take stale files first and their records last.
  // The walk's listing and unlinks come through pruneStaged's seam (OUP-892 review), so the test holds the volume that lists the record's folder FIRST — the order that broke
  // the old walk — on every file system, and reads the removal order itself instead of the order one volume happens to list names in (ext4, tmpfs and APFS differ).
  test("the walk lists the record first and the clone will not unlink: the record stays; with the clone movable it goes first", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oup-prune-"));
    try {
      const recRel = ".cache/huggingface/download/model.safetensors.metadata";
      const cloneRel = "model.safetensors";
      put(join(dir, recRel), `${"b".repeat(40)}\n${"d".repeat(64)}\n0\n`);
      put(join(dir, cloneRel), "WEIGHTS-old");
      const mod = await import("../../src/apply/model-install.ts");
      expect("pruneStaged" in mod).toBe(true);
      const listed = [{ path: cloneRel, size: 12, hash: "a".repeat(64), lfs: true }];
      type Vol = { readdir(d: string): string[]; unlink(p: string): void };
      const pruneStaged = (mod as unknown as { pruneStaged: (root: string, files: typeof listed, vol?: Vol) => void }).pruneStaged;
      // The hostile volume: the listing puts .cache before the clone, and the clone does not unlink.
      const fs = await import("node:fs");
      const hostile = (unlinks: string[]): Vol => ({
        readdir: (d) => (d === dir ? [".cache", cloneRel] : fs.readdirSync(d)),
        unlink: (p) => {
          if (p === join(dir, cloneRel)) throw new Error("sealed");
          unlinks.push(p.slice(dir.length + 1));
          fs.unlinkSync(p);
        },
      });
      const sealedUnlinks: string[] = [];
      expect(() => pruneStaged(dir, listed, hostile(sealedUnlinks))).toThrow("sealed");
      // The forbidden state — a standing clone whose record was unlinked — must not appear, in any listing order.
      expect(sealedUnlinks.includes(recRel)).toBe(false);
      expect(existsSync(join(dir, recRel))).toBe(true);
      expect(existsSync(join(dir, cloneRel))).toBe(true);
      // And with the clone movable, the order the seam records is the one the rule says: clone first, its record last.
      const openUnlinks: string[] = [];
      pruneStaged(dir, listed, {
        readdir: (d) => (d === dir ? [".cache", cloneRel] : fs.readdirSync(d)),
        unlink: (p) => (openUnlinks.push(p.slice(dir.length + 1)), fs.unlinkSync(p)),
      });
      expect(openUnlinks).toEqual([cloneRel, recRel]);
    } finally {
      chmodSync(dir, 0o755);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
