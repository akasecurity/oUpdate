// Model notices (src/apply/model-notices.ts): a model's source is its folder path under a configured models folder plus the per-file
// download records the hub client keeps beside it; the hub's current commit is read (never a download) and the notice says whether a newer
// release exists. Everything here runs on in-memory folders and a fake hub: nothing real is read, written or fetched.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelNotices, type HubReply } from "../../src/apply/model-notices.ts";

/** Temp folders this file made: removed at the end, nothing else. */
const created: string[] = [];
afterAll(() => {
  for (const d of created) rmSync(d, { recursive: true, force: true });
});

const C1 = "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const C2 = "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const C3 = "3333333ccccccccccccccccccccccccccccccccc";
const rec = (commit: string) => `${commit}\n"etag-1"\n1767225600.25\n`;
const REC = (file: string) => `.cache/huggingface/download/${file}.metadata`;

/**
 * A read-only fake file system: file paths to text; a directory exists when a path is below it. `links` are paths that are symlinks (lstat says link, a no-follow
 * read refuses them, a follow read would reach `files[target]`), `fifos` are paths a real reader refuses without opening (the real readHead stats first and gives undefined).
 */
function fakeFs(files: Record<string, string>, o: { links?: Record<string, string>; fifos?: string[] } = {}) {
  const reads: string[] = [];
  const links = o.links ?? {};
  const fifos = new Set(o.fifos ?? []);
  const all = () => [...Object.keys(files), ...Object.keys(links), ...fifos];
  const children = (d: string) => {
    const pre = d.endsWith("/") ? d : `${d}/`;
    return [...new Set(all().filter((p) => p.startsWith(pre)).map((p) => p.slice(pre.length).split("/")[0]!))].sort();
  };
  return {
    reads,
    fs: {
      isDir: async (p: string) => children(p).length > 0 && !(p in links),
      listDir: async (p: string) => children(p),
      kind: async (p: string): Promise<"dir" | "file" | "link" | undefined> => (p in links ? "link" : p in files || fifos.has(p) ? "file" : children(p).length ? "dir" : undefined),
      readHead: async (p: string, bytes: number, meta?: { noFollow?: boolean }) => {
        reads.push(p);
        if (fifos.has(p)) return undefined;
        if (p in links) return meta?.noFollow ? undefined : files[links[p]!]?.slice(0, bytes);
        return files[p]?.slice(0, bytes);
      },
    },
  };
}

interface Hub {
  repos?: Record<string, { sha: string; base?: string }>;
  quants?: Record<string, string[]>;
  status?: number;
  throws?: boolean;
}
function fakeHub(h: Hub = {}) {
  const urls: string[] = [];
  const headers: Record<string, string>[] = [];
  const hubGet = async (url: string, hd: Record<string, string>): Promise<HubReply> => {
    urls.push(url);
    headers.push(hd);
    if (h.throws) throw new Error("connect ECONNREFUSED");
    if (h.status) return { status: h.status, body: "" };
    const u = new URL(url);
    if (u.pathname === "/api/models") {
      const base = (u.searchParams.get("filter") ?? "").replace("base_model:quantized:", "");
      return { status: 200, body: JSON.stringify((h.quants?.[base] ?? []).map((id) => ({ id }))) };
    }
    const repo = u.pathname.replace("/api/models/", "");
    const r = h.repos?.[repo];
    if (!r) return { status: 404, body: "" };
    return { status: 200, body: JSON.stringify({ id: repo, sha: r.sha, ...(r.base ? { cardData: { base_model: r.base } } : {}) }) };
  };
  return { urls, headers, hubGet };
}

const M = "/models";
const FILES: Record<string, string> = {
  [`${M}/org-a/alpha/config.json`]: "{}",
  [`${M}/org-a/alpha/model.safetensors`]: "x",
  [`${M}/org-a/alpha/${REC("model.safetensors")}`]: rec(C1),
  [`${M}/org-a/alpha/${REC("config.json")}`]: rec(C1),
  [`${M}/org-b/beta/config.json`]: "{}",
  [`${M}/org-b/beta/${REC("config.json")}`]: rec(C2),
};

/** The names on the one unknown-source row. */
const unknownNames = (rows: string[]) => rows.find((r) => r.includes("with source unknown"))?.split("): ")[1]?.split(", ") ?? [];

describe("model notices", () => {
  test("a newer commit on the hub: one line per model, the short commits on disk and on the hub, and no write of any kind", async () => {
    const f = fakeFs(FILES);
    const hub = fakeHub({ repos: { "org-a/alpha": { sha: C3 }, "org-b/beta": { sha: C2 } } });
    const rows = await modelNotices({ dirs: [M], sources: {} }, { fs: f.fs, hubGet: hub.hubGet });
    expect(rows).toContain("model org-a/alpha: on disk 1111111, hub 3333333");
    expect(rows).toContain("model org-b/beta: on disk 2222222, hub 2222222");
    // Read only: the fake offers no write, and the hub is asked with GET urls under its own API.
    expect(hub.urls.every((u) => u.startsWith("https://huggingface.co/api/models"))).toBe(true);
  });

  test("a hub that answers 404 for the repo: the line says unknown repo, never a failure", async () => {
    const f = fakeFs(FILES);
    const rows = await modelNotices({ dirs: [M], sources: {} }, { fs: f.fs, hubGet: fakeHub({ repos: { "org-b/beta": { sha: C2 } } }).hubGet });
    expect(rows).toContain("model org-a/alpha: on disk 1111111, hub unknown repo");
  });

  test("a rate limit: the model is unchecked and the hub is not asked again in this run", async () => {
    const f = fakeFs(FILES);
    const hub = fakeHub({ status: 429 });
    const rows = await modelNotices({ dirs: [M], sources: {} }, { fs: f.fs, hubGet: hub.hubGet });
    expect(rows).toContain("model org-a/alpha: on disk 1111111, hub unchecked (rate limited)");
    expect(rows).toContain("model org-b/beta: on disk 2222222, hub unchecked (rate limited)");
    expect(hub.urls).toHaveLength(1);
  });

  test("a hub that cannot be reached: unchecked, and the call returns normally", async () => {
    const f = fakeFs(FILES);
    const hub = fakeHub({ throws: true });
    const rows = await modelNotices({ dirs: [M], sources: {} }, { fs: f.fs, hubGet: hub.hubGet });
    expect(rows).toContain("model org-a/alpha: on disk 1111111, hub unchecked (hub unreachable)");
    expect(hub.urls).toHaveLength(1);
  });

  test("a hand-copied model (no download record): source unknown, no request for it, and ONE hint line naming the config key to add", async () => {
    const f = fakeFs({ ...FILES, [`${M}/org-c/gamma/config.json`]: "{}", [`${M}/org-c/gamma/w.safetensors`]: "x", [`${M}/delta/config.json`]: "{}" });
    const hub = fakeHub({ repos: { "org-a/alpha": { sha: C1 }, "org-b/beta": { sha: C2 } } });
    const rows = await modelNotices({ dirs: [M], sources: {} }, { fs: f.fs, hubGet: hub.hubGet });
    // Fails on: the one unknown-source row in modelNotices: twelve hand-copied models were twelve digest lines and a thirteenth for the hint.
    expect(rows.filter((r) => r.includes("gamma") || r.includes("delta"))).toEqual(['2 models with source unknown (no download record; to record one by hand, add it to apply.models.sources in the config as "<folder>": "<org>/<model>"): delta, org-c/gamma']);
    expect(hub.urls.some((u) => u.includes("gamma") || u.includes("delta"))).toBe(false);
  });

  test("a folder named in models.sources, by its path under the models folder or whole: the hub is asked for that repo", async () => {
    const f = fakeFs({ ...FILES, [`${M}/hand/copy/config.json`]: "{}", [`${M}/solo/config.json`]: "{}" });
    const hub = fakeHub({ repos: { "org-x/copy": { sha: C3 }, "org-y/solo": { sha: C2 }, "org-a/alpha": { sha: C1 }, "org-b/beta": { sha: C2 } } });
    const rows = await modelNotices({ dirs: [M], sources: { "hand/copy": "org-x/copy", [`${M}/solo`]: "org-y/solo" } }, { fs: f.fs, hubGet: hub.hubGet });
    expect(rows).toContain("model org-x/copy: on disk unknown (source recorded by hand), hub 3333333");
    expect(rows).toContain("model org-y/solo: on disk unknown (source recorded by hand), hub 2222222");
    expect(rows.some((r) => r.includes("source unknown"))).toBe(false);
  });
  test("a whole-path key written with a trailing slash names the same folder, and so does a models-folder-relative one", async () => {
    // Fails on: the lookup of cfg.sources by the exact key (model-notices.ts): "<path>/" never matched the folder's path without the slash.
    const f = fakeFs({ ...FILES, [`${M}/hand/copy/config.json`]: "{}", [`${M}/solo/config.json`]: "{}" });
    const hub = fakeHub({ repos: { "org-x/copy": { sha: C3 }, "org-y/solo": { sha: C2 }, "org-a/alpha": { sha: C1 }, "org-b/beta": { sha: C2 } } });
    const rows = await modelNotices({ dirs: [M], sources: { "hand/copy/": "org-x/copy", [`${M}/solo/`]: "org-y/solo" } }, { fs: f.fs, hubGet: hub.hubGet });
    expect(rows).toContain("model org-x/copy: on disk unknown (source recorded by hand), hub 3333333");
    expect(rows).toContain("model org-y/solo: on disk unknown (source recorded by hand), hub 2222222");
  });

  test("a GGUF file in a downloaded folder: the record of that file names the commit; a loose GGUF with no record is source unknown", async () => {
    const f = fakeFs({ [`${M}/org-g/quant/q4.gguf`]: "x", [`${M}/org-g/quant/${REC("q4.gguf")}`]: rec(C1), [`${M}/loose.gguf`]: "x" });
    const rows = await modelNotices({ dirs: [M], sources: {} }, { fs: f.fs, hubGet: fakeHub({ repos: { "org-g/quant": { sha: C2 } } }).hubGet });
    expect(rows).toContain("model org-g/quant: on disk 1111111, hub 2222222");
    expect(unknownNames(rows)).toContain("loose.gguf");
  });

  test("candidate quants: another repo that declares the same base model as a quantization, never the repo itself or one already on disk", async () => {
    const f = fakeFs(FILES);
    const hub = fakeHub({
      repos: { "org-a/alpha": { sha: C1, base: "base-org/base" }, "org-b/beta": { sha: C2 } },
      quants: { "base-org/base": ["org-a/alpha", "org-b/beta", "q-org/base-4bit", "q-org/base-8bit"] },
    });
    const rows = await modelNotices({ dirs: [M], sources: {} }, { fs: f.fs, hubGet: hub.hubGet });
    expect(rows).toContain("candidate quants for org-a/alpha: q-org/base-4bit, q-org/base-8bit");
    // A model that declares no base model gets no such question.
    expect(hub.urls.filter((u) => u.includes("filter=")).length).toBe(1);
    expect(rows.some((r) => r.includes("upgrade"))).toBe(false);
  });

  test("a token goes only to the hub's own address; none configured, no Authorization header", async () => {
    const f = fakeFs(FILES);
    const a = fakeHub({ repos: { "org-a/alpha": { sha: C1 }, "org-b/beta": { sha: C2 } } });
    await modelNotices({ dirs: [M], sources: {} }, { fs: f.fs, hubGet: a.hubGet, token: "tok-test" });
    expect(a.headers.every((h) => h.authorization === "Bearer tok-test")).toBe(true);
    const b = fakeHub({ repos: { "org-a/alpha": { sha: C1 }, "org-b/beta": { sha: C2 } } });
    await modelNotices({ dirs: [M], sources: {} }, { fs: f.fs, hubGet: b.hubGet });
    expect(b.headers.every((h) => h.authorization === undefined)).toBe(true);
  });

  test("a models folder that is not there: one line saying so; a folder with no models says that", async () => {
    const f = fakeFs({ "/empty/readme.txt": "x" });
    const rows = await modelNotices({ dirs: ["/nowhere", "/empty"], sources: {} }, { fs: f.fs, hubGet: fakeHub().hubGet });
    expect(rows).toContain("/nowhere: not a folder");
    expect(rows).toContain("/empty: no models found");
  });

  test("each folder is listed with its count, and a model with mixed records reads as its most common commit", async () => {
    const f = fakeFs({
      ...FILES,
      [`${M}/org-a/alpha/${REC("extra.safetensors")}`]: rec(C1),
      [`${M}/org-a/alpha/${REC("old.safetensors")}`]: rec(C3),
    });
    const rows = await modelNotices({ dirs: [M], sources: {} }, { fs: f.fs, hubGet: fakeHub({ repos: { "org-a/alpha": { sha: C2 }, "org-b/beta": { sha: C2 } } }).hubGet });
    expect(rows[0]).toBe(`${M}: 2 models`);
    expect(rows).toContain("model org-a/alpha: on disk 1111111, hub 2222222");
  });

  test("a record that is not a commit line is no record (source unknown), never a guess", async () => {
    const f = fakeFs({ [`${M}/org-z/zed/config.json`]: "{}", [`${M}/org-z/zed/${REC("config.json")}`]: "not a commit\n" });
    const hub = fakeHub();
    const rows = await modelNotices({ dirs: [M], sources: {} }, { fs: f.fs, hubGet: hub.hubGet });
    expect(unknownNames(rows)).toContain("org-z/zed");
    expect(hub.urls).toHaveLength(0);
  });
});

describe("the models step of a run", () => {
  test("no models.dirs: no row and no hub request, whatever the config else says", async () => {
    // Fails on: the dirs check at the top of modelsStep (run-steps.ts): a host that never set models.dirs asked the hub.
    const { modelsStep } = await import("../../src/apply/run-steps.ts");
    const hub = fakeHub();
    for (const models of [undefined, { dirs: [], sources: { a: "o/m" } }]) {
      const rt = { cfg: { models }, fs: { hubGet: hub.hubGet, home: "/h" }, log: [] as string[] } as never;
      expect(await modelsStep(rt)).toBeUndefined();
    }
    expect(hub.urls).toHaveLength(0);
  });

  test("with dirs: the rows go to the run log, ~/ is the home folder, a hub that cannot be reached is a row and never a throw", async () => {
    const { modelsStep } = await import("../../src/apply/run-steps.ts");
    const f = fakeFs({ "/home.test/models/org-a/alpha/config.json": "{}", [`/home.test/models/org-a/alpha/${REC("config.json")}`]: rec(C1) });
    const log: string[] = [];
    const rt = { cfg: { models: { dirs: ["~/models"], sources: {} } }, fs: { ...f.fs, hubGet: fakeHub({ throws: true }).hubGet, home: "/home.test" }, log } as never;
    const rows = await modelsStep(rt);
    expect(rows).toContain("model org-a/alpha: on disk 1111111, hub unchecked (hub unreachable)");
    expect(log).toContain("  model org-a/alpha: on disk 1111111, hub unchecked (hub unreachable)");
  });
});

describe("records and folders are read without following links, and never block (OUP-691)", () => {
  const two = { repos: { "org-a/alpha": { sha: C3 }, "org-b/beta": { sha: C2 } } };
  test("a symlinked .metadata is no record, and nothing is read through it", async () => {
    // Fails on: the record read in recordedCommit (model-notices.ts): a link was followed to a file outside the folder.
    const f = fakeFs(
      { ...FILES, "/outside/secret": C3 },
      { links: { [`${M}/org-a/alpha/${REC("model.safetensors")}`]: "/outside/secret" } },
    );
    const rows = await modelNotices({ dirs: [M], sources: {} }, { fs: f.fs, hubGet: fakeHub(two).hubGet });
    // The other record of alpha (config.json) still names its commit.
    expect(rows).toContain("model org-a/alpha: on disk 1111111, hub 3333333");
    const only = fakeFs({ [`${M}/org-z/zed/config.json`]: "{}" }, { links: { [`${M}/org-z/zed/${REC("config.json")}`]: "/outside/secret" } });
    const none = await modelNotices({ dirs: [M], sources: {} }, { fs: only.fs, hubGet: fakeHub().hubGet });
    expect(unknownNames(none)).toContain("org-z/zed");
  });

  test("a FIFO named *.metadata gives no record: the other records are read and the call returns", async () => {
    // Fails on: the record read in recordedCommit (model-notices.ts): a blocking read of a FIFO.
    const f = fakeFs(FILES, { fifos: [`${M}/org-a/alpha/${REC("pipe.safetensors")}`] });
    const rows = await modelNotices({ dirs: [M], sources: {} }, { fs: f.fs, hubGet: fakeHub(two).hubGet });
    expect(rows).toContain("model org-a/alpha: on disk 1111111, hub 3333333");
  });

  test("a model or org folder that is a symlink, and a .cache that is one, are not walked", async () => {
    // Fails on: the folder checks in unitsOf / recordedCommit (model-notices.ts): isDir follows a link out of the configured folder.
    const f = fakeFs(
      { ...FILES, "/outside/x/config.json": "{}", [`/outside/x/${REC("config.json")}`]: rec(C3), "/outside/cache/huggingface/download/a.metadata": rec(C3) },
      { links: { [`${M}/linked-org`]: "/outside/x", [`${M}/org-b/linked-model`]: "/outside/x", [`${M}/org-b/beta/.cache`]: "/outside/cache" } },
    );
    const rows = await modelNotices({ dirs: [M], sources: {} }, { fs: f.fs, hubGet: fakeHub(two).hubGet });
    expect(rows.some((r) => r.includes("linked"))).toBe(false);
    expect(rows[0]).toBe(`${M}: 2 models`);
    // beta's records sit behind a linked .cache: no record, so source unknown.
    expect(unknownNames(rows)).toContain("org-b/beta");
    expect(f.reads.some((r) => r.startsWith("/outside"))).toBe(false);
  });

  // Skipped visibly (the runner lists it as skipped) where mkfifo is not installed; it does not pass without having run.
  test.skipIf(!Bun.which("mkfifo"))("on real files: a FIFO and a symlink among the records do not hang the call (run in a child with a time limit)", () => {
    // Fails on: any whole-file read of a record: the child blocks on the FIFO and is killed at its limit.
    const dir = mkdtempSync(join(tmpdir(), "oupdate-models-"));
    created.push(dir);
    const rd = join(dir, "org-a", "alpha", ".cache", "huggingface", "download");
    mkdirSync(rd, { recursive: true });
    writeFileSync(join(dir, "org-a", "alpha", "config.json"), "{}");
    writeFileSync(join(rd, "config.json.metadata"), rec(C1));
    const fifo = Bun.spawnSync(["mkfifo", join(rd, "pipe.bin.metadata")]);
    expect(fifo.exitCode).toBe(0);
    symlinkSync("/etc/hosts", join(rd, "link.bin.metadata"));
    const script = `import { realFs } from ${JSON.stringify(new URL("../../src/apply/fs.ts", import.meta.url).pathname)};
import { modelNotices } from ${JSON.stringify(new URL("../../src/apply/model-notices.ts", import.meta.url).pathname)};
const rows = await modelNotices({ dirs: [${JSON.stringify(dir)}], sources: {} }, { fs: realFs, hubGet: async () => ({ status: 404, body: "" }) });
console.log(JSON.stringify(rows));`;
    const r = Bun.spawnSync([process.execPath, "-e", script], { timeout: 20_000, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout.toString())).toContain("model org-a/alpha: on disk 1111111, hub unknown repo");
  });
});

describe("what the hub answers (OUP-691)", () => {
  const rows = (h: Hub, extra: Record<string, string> = {}) => modelNotices({ dirs: [M], sources: {} }, { fs: fakeFs({ ...FILES, ...extra }).fs, hubGet: fakeHub(h).hubGet });
  test("401 and 403: unknown repo for that model, and the next model is still asked", async () => {
    for (const status of [401, 403]) {
      const hub = fakeHub({ status });
      const r = await modelNotices({ dirs: [M], sources: {} }, { fs: fakeFs(FILES).fs, hubGet: hub.hubGet });
      expect(r).toContain("model org-a/alpha: on disk 1111111, hub unknown repo");
      expect(r).toContain("model org-b/beta: on disk 2222222, hub unknown repo");
      expect(hub.urls).toHaveLength(2);
    }
  });
  test("a 5xx stops the hub for the rest of the run, with the status in the line", async () => {
    const hub = fakeHub({ status: 503 });
    const r = await modelNotices({ dirs: [M], sources: {} }, { fs: fakeFs(FILES).fs, hubGet: hub.hubGet });
    expect(r).toContain("model org-a/alpha: on disk 1111111, hub unchecked (hub answered 503)");
    expect(r).toContain("model org-b/beta: on disk 2222222, hub unchecked (hub answered 503)");
    expect(hub.urls).toHaveLength(1);
  });
  test("a 200 that is not JSON, or has no commit: answer unreadable for that model only, never unreachable, and the rest are asked", async () => {
    // Fails on: the JSON.parse inside the request's try (model-notices.ts): bad JSON read as "hub unreachable", and it stopped the run's remaining models.
    for (const body of ["<html>oops", "{}", JSON.stringify({ sha: "short" })]) {
      const urls: string[] = [];
      const hubGet = async (url: string): Promise<HubReply> => {
        urls.push(url);
        return url.endsWith("org-a/alpha") ? { status: 200, body } : { status: 200, body: JSON.stringify({ sha: C2 }) };
      };
      const r = await modelNotices({ dirs: [M], sources: {} }, { fs: fakeFs(FILES).fs, hubGet });
      expect(r).toContain("model org-a/alpha: on disk 1111111, hub unchecked (hub answer unreadable)");
      expect(r).toContain("model org-b/beta: on disk 2222222, hub 2222222");
      expect(urls).toHaveLength(2);
    }
  });
  test("a failed candidate request: the model's own line stays, no candidates, and a throw, a 429 or a 5xx stops the rest, bad JSON does not", async () => {
    const base = { repos: { "org-a/alpha": { sha: C1, base: "base-org/base" }, "org-b/beta": { sha: C2 } } };
    for (const mode of ["throws", "429", "500", "badjson"]) {
      const urls: string[] = [];
      const inner = fakeHub(base).hubGet;
      const hubGet = async (url: string, h: Record<string, string>): Promise<HubReply> => {
        urls.push(url);
        if (!url.includes("filter=")) return inner(url, h);
        if (mode === "throws") throw new Error("reset");
        return mode === "badjson" ? { status: 200, body: "nope" } : { status: Number(mode), body: "" };
      };
      const r = await modelNotices({ dirs: [M], sources: {} }, { fs: fakeFs(FILES).fs, hubGet });
      expect(r).toContain("model org-a/alpha: on disk 1111111, hub 1111111");
      expect(r.some((x) => x.startsWith("candidate quants"))).toBe(false);
      const why: Record<string, string> = { throws: "hub unreachable", "429": "rate limited", "500": "hub answered 500" };
      expect(r).toContain(why[mode] ? `model org-b/beta: on disk 2222222, hub unchecked (${why[mode]})` : "model org-b/beta: on disk 2222222, hub 2222222");
    }
  });
  test("at most five candidates are listed", async () => {
    const ids = Array.from({ length: 8 }, (_, i) => `q-org/base-${i}bit`);
    const r = await rows({ repos: { "org-a/alpha": { sha: C1, base: "base-org/base" }, "org-b/beta": { sha: C2 } }, quants: { "base-org/base": ids } });
    expect(r).toContain(`candidate quants for org-a/alpha: ${ids.slice(0, 5).join(", ")}`);
  });
});

describe("the models step: stopping, the time cap, tokens, ~/ in sources (OUP-691)", () => {
  const FS = { ...FILES };
  const step = async (rt: Record<string, unknown>) => (await import("../../src/apply/run-steps.ts")).modelsStep(rt as never);
  const mk = (over: { models?: unknown; opts?: unknown; fs?: Record<string, unknown> } = {}) => {
    const f = fakeFs(FS);
    const hub = fakeHub({ repos: { "org-a/alpha": { sha: C3 }, "org-b/beta": { sha: C2 } } });
    const log: string[] = [];
    return { hub, log, rt: { cfg: { models: over.models ?? { dirs: [M], sources: {} } }, opts: over.opts ?? {}, fs: { ...f.fs, hubGet: hub.hubGet, home: "/home.test", ...(over.fs ?? {}) }, log } };
  };
  test("a run that is stopping asks the hub for nothing", async () => {
    // Fails on: the isStopping check in modelsStep / modelNotices: a stop signal was answered by minutes of hub requests.
    const m = mk({ opts: { isStopping: () => true } });
    expect(await step(m.rt)).toBeUndefined();
    expect(m.hub.urls).toHaveLength(0);
  });
  test("a stop that arrives between two models leaves the rest unchecked", async () => {
    let stop = false;
    const m = mk({ opts: { isStopping: () => stop } });
    const inner = m.rt.fs.hubGet;
    m.rt.fs.hubGet = async (u: string, h: Record<string, string>) => {
      stop = true;
      return inner(u, h);
    };
    const rows = (await step(m.rt))!;
    expect(rows).toContain("model org-a/alpha: on disk 1111111, hub 3333333");
    expect(rows).toContain("model org-b/beta: on disk 2222222, hub unchecked (run stopping)");
  });
  test("past its time cap the rest of the models are unchecked, whatever the hub would answer", async () => {
    // Fails on: the deadline in modelNotices: a slow hub kept a run waiting for every model.
    let t = 0;
    const hub = fakeHub({ repos: { "org-a/alpha": { sha: C3 }, "org-b/beta": { sha: C2 } } });
    const slow = async (u: string, h: Record<string, string>) => {
      t += 100_000;
      return hub.hubGet(u, h);
    };
    const r = await modelNotices({ dirs: [M], sources: {} }, { fs: fakeFs(FILES).fs, hubGet: slow, now: () => t, capMs: 50_000 });
    expect(r).toContain("model org-a/alpha: on disk 1111111, hub 3333333");
    expect(r).toContain("model org-b/beta: on disk 2222222, hub unchecked (time limit)");
    expect(hub.urls).toHaveLength(1);
  });
  test("a hub request that never answers is cut at the cap", async () => {
    const hubGet = () => new Promise<HubReply>(() => {});
    const r = await modelNotices({ dirs: [M], sources: {} }, { fs: fakeFs(FILES).fs, hubGet, capMs: 50 });
    expect(r).toContain("model org-a/alpha: on disk 1111111, hub unchecked (time limit)");
    expect(r).toContain("model org-b/beta: on disk 2222222, hub unchecked (time limit)");
  });
  test("a key source that cannot give a key: the lookup goes on without a token, and the row says why", async () => {
    const m = mk({ models: { dirs: [M], sources: {}, apiKeyFile: "/nowhere.test/key" } });
    const rows = (await step(m.rt))!;
    expect(rows).toContain("hub token not used: the key file cannot be read");
    expect(m.hub.headers.every((h) => h.authorization === undefined)).toBe(true);
  });
  test("a read that throws is a row, not a throw out of the step", async () => {
    const m = mk({ fs: { listDir: async () => { throw new Error("EIO"); } } });
    expect(await step(m.rt)).toEqual(["not completed (EIO)"]);
  });
  test("a sources key that starts with ~/ is the home folder, as a dirs entry is", async () => {
    // Fails on: the ~/ expansion of the sources keys in modelsStep (run-steps.ts): the key never matched and the model stayed source unknown.
    const f = fakeFs({ "/home.test/models/solo/config.json": "{}" });
    const hub = fakeHub({ repos: { "org-y/solo": { sha: C2 } } });
    const rt = { cfg: { models: { dirs: ["~/models"], sources: { "~/models/solo": "org-y/solo" } } }, opts: {}, fs: { ...f.fs, hubGet: hub.hubGet, home: "/home.test" }, log: [] as string[] };
    expect(await step(rt)).toContain("model org-y/solo: on disk unknown (source recorded by hand), hub 2222222");
  });
});

describe("the real hub reader (OUP-691)", () => {
  test("a body past the byte cap is cut while it is read, and a redirect is an error (a token never follows one)", async () => {
    // Fails on: hubGet in fs.ts: res.text() read the whole body first, and a redirect was followed.
    const { realFs, HUB_BODY_MAX } = await import("../../src/apply/fs.ts");
    let cancelled = false;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/redirect") return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:1/elsewhere" } });
        const chunk = "x".repeat(64 * 1024);
        // A body that never ends: reading it whole (res.text()) would wait for the 20 s timeout; a reader that stops at the cap returns at once.
        return new Response(
          new ReadableStream({
            async pull(c) {
              await Bun.sleep(0);
              c.enqueue(chunk);
            },
            cancel() {
              cancelled = true;
            },
          }),
        );
      },
    });
    try {
      const r = await realFs.hubGet!(`http://127.0.0.1:${server.port}/big`, {});
      expect(r.status).toBe(200);
      expect(r.body.length).toBeLessThanOrEqual(HUB_BODY_MAX);
      // The reader stopped at the cap and cancelled the rest of the stream, not left it running.
      for (let i = 0; i < 50 && !cancelled; i++) await Bun.sleep(10);
      expect(cancelled).toBe(true);
      await expect(realFs.hubGet!(`http://127.0.0.1:${server.port}/redirect`, {})).rejects.toThrow();
    } finally {
      server.stop(true);
    }
  });
});
