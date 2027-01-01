// OUP-914: removing one listed model copy (apply/model-remove.ts). Real throwaway folders and the real listing.
import { afterAll, describe, expect, test } from "bun:test";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { lsofOpen, removeEntry, runLsof, type RemoveDeps, type RemoveRequest } from "../../src/apply/model-remove.ts";
import { modelsStatus, type Claim } from "../../src/apply/status-models.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "oupdate-model-remove-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
function file(path: string, text = "x") {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

/** A models folder with two copies, and a claim file with one served claim on the second. */
function box() {
  const d = join(base, `b${++n}`);
  const root = join(d, "models");
  const old = join(root, "org/old");
  const used = join(root, "org/used");
  file(join(old, "config.json"));
  file(join(old, "w.safetensors"), "weights");
  file(join(used, "config.json"));
  const claims = join(d, "claims.json");
  const claim = (path: string, kind: Claim["kind"] = "served"): Claim => ({ path, kind, by: "server", why: "loaded" });
  writeFileSync(claims, JSON.stringify([claim(used)]));
  const cfg = { dirs: [root], sources: {}, claimFiles: [claims] };
  const list = () => modelsStatus(cfg, { home: d });
  const locked: string[] = [];
  const deps: RemoveDeps = {
    list,
    claimFiles: async () => readFileSync(claims, "utf8"),
    runActive: async () => false,
    lockRepo: async (_root, repo) => {
      locked.push(repo);
      return async () => {};
    },
    openFiles: async () => "not-seen",
    token: () => "t1",
  };
  const ask = async (id: string): Promise<RemoveRequest> => {
    const e = (await list()).entries.find((x) => x.id === id);
    return { id, bytes: e?.bytes ?? 0, modified: e?.modified ?? "" };
  };
  return { d, root, old, used, claims, claim, cfg, deps, ask, locked };
}
const staged = (dir: string) => readdirSync(dir).filter((x) => x.startsWith(".oupdate-removing-"));

describe("removeEntry", () => {
  test("removes an unclaimed copy and nothing else", async () => {
    const b = box();
    const req = await b.ask(b.old);
    expect(await removeEntry(req, b.deps)).toEqual({ id: b.old, removed: true, bytes: req.bytes });
    expect(existsSync(b.old)).toBe(false);
    expect(existsSync(join(b.used, "config.json"))).toBe(true);
    expect(staged(join(b.root, "org"))).toEqual([]);
  });

  const refused = async (b: ReturnType<typeof box>, req: RemoveRequest, why: string, deps: Partial<RemoveDeps> = {}) => {
    expect(await removeEntry(req, { ...b.deps, ...deps })).toEqual({ id: req.id, removed: false, why: why as never });
    expect(existsSync(join(b.old, "w.safetensors"))).toBe(true);
    expect(staged(join(b.root, "org"))).toEqual([]);
  };

  test("an id that is not listed, a path outside the root included", async () => {
    const b = box();
    await refused(b, { id: b.d, bytes: 1, modified: "" }, "not-listed");
  });
  test("a claimed copy", async () => {
    const b = box();
    await refused(b, await b.ask(b.used), "claimed");
    expect(existsSync(b.used)).toBe(true);
  });
  test("changed since the page read it: size, then time", async () => {
    const b = box();
    const req = await b.ask(b.old);
    await refused(b, { ...req, bytes: req.bytes + 1 }, "changed");
    await refused(b, { ...req, modified: "2000-01-01T00:00:00+00:00" }, "changed");
  });
  test("an unreadable claim file: not known", async () => {
    const b = box();
    const req = await b.ask(b.old);
    writeFileSync(b.claims, "not json");
    await refused(b, req, "not-known");
  });
  test("no served or router source: cannot tell about other accounts", async () => {
    const b = box();
    writeFileSync(b.claims, JSON.stringify([b.claim(b.used, "hand")]));
    await refused(b, await b.ask(b.old), "cannot-tell");
  });
  test("a run is active", async () => {
    const b = box();
    await refused(b, await b.ask(b.old), "busy", { runActive: async () => true });
  });
  test("a file is open, or the probe cannot say", async () => {
    const b = box();
    const req = await b.ask(b.old);
    await refused(b, req, "open", { openFiles: async () => "open" });
    await refused(b, req, "cannot-tell", { openFiles: async () => "unknown" });
  });
  test("the repo's install lock is held", async () => {
    const b = box();
    file(join(b.old, ".cache/huggingface/download/w.safetensors.metadata"), `${"a".repeat(40)}\n`);
    await refused(b, await b.ask(b.old), "busy", { lockRepo: async () => undefined });
  });

  test("written to between the checks: renamed back", async () => {
    const b = box();
    let calls = 0;
    await refused(b, await b.ask(b.old), "changed", {
      openFiles: async (paths) => {
        if (++calls === 2) writeFileSync(join(paths.find((p) => p.endsWith("w.safetensors"))!), "other");
        return "not-seen";
      },
    });
  });
  test("a claim file that changes between the checks: renamed back", async () => {
    const b = box();
    let calls = 0;
    await refused(b, await b.ask(b.old), "changed", {
      openFiles: async () => {
        if (++calls === 1) writeFileSync(b.claims, JSON.stringify([b.claim(b.used), b.claim(b.old)]));
        return "not-seen";
      },
    });
  });
  test("opened between the checks: renamed back", async () => {
    const b = box();
    let calls = 0;
    await refused(b, await b.ask(b.old), "open", { openFiles: async () => (++calls === 2 ? "open" : "not-seen") });
  });
  test("something new at the old path is not renamed over: both stay and the result names the staged one", async () => {
    const b = box();
    const dir = join(b.root, "org/split");
    const q4 = file(join(dir, "m-Q4_K_M.gguf"), "four");
    file(join(dir, "m-Q8_0.gguf"), "eight888");
    let calls = 0;
    const got = await removeEntry(await b.ask(q4), {
      ...b.deps,
      openFiles: async () => {
        if (++calls === 2) file(q4, "new");
        return calls === 2 ? "open" : "not-seen";
      },
    });
    const kept = join(dir, staged(dir)[0]!);
    expect(got).toEqual({ id: q4, removed: false, why: "open", left: [kept] });
    expect(readFileSync(q4, "utf8")).toBe("new");
    expect(readFileSync(kept, "utf8")).toBe("four");
  });

  test("a run that ends right after the first look still refuses", async () => {
    const b = box();
    let calls = 0;
    let probes = 0;
    await refused(b, await b.ask(b.old), "busy", { runActive: async () => ++calls === 1, openFiles: async () => (probes++, "not-seen") });
    expect(probes).toBe(0);
  });
  test("a partial listing: not known, whatever it says of the entry", async () => {
    const b = box();
    await refused(b, await b.ask(b.old), "not-known", { list: async () => ({ ...(await b.deps.list()), state: "partial" }) });
  });
  test("written to after the listing and before the rename: changed, and nothing is renamed", async () => {
    const b = box();
    let probes = 0;
    await refused(b, await b.ask(b.old), "changed", {
      list: async () => {
        const s = await b.deps.list();
        writeFileSync(join(b.old, "w.safetensors"), "weights and more");
        return s;
      },
      openFiles: async () => (probes++, "not-seen"),
    });
    expect(probes).toBe(0);
  });

  test("a link inside the copy goes, what it points at outside the root stays", async () => {
    const b = box();
    const outside = file(join(b.d, "outside/keep"), "keep");
    symlinkSync(join(b.d, "outside"), join(b.old, "out"));
    expect((await removeEntry(await b.ask(b.old), b.deps)).removed).toBe(true);
    expect(readFileSync(outside, "utf8")).toBe("keep");
  });
  test("one part of a split folder leaves the other", async () => {
    const b = box();
    const dir = join(b.root, "org/split");
    const q4 = file(join(dir, "m-Q4_K_M.gguf"), "four");
    const q8 = file(join(dir, "m-Q8_0.gguf"), "eight888");
    expect((await removeEntry(await b.ask(q4), b.deps)).removed).toBe(true);
    expect(existsSync(q4)).toBe(false);
    expect(readFileSync(q8, "utf8")).toBe("eight888");
  });
  test("our own working folders are never removable", async () => {
    const b = box();
    const left = join(b.root, "org/.oupdate-removing-t0-old");
    file(join(left, "config.json"));
    const req = await b.ask(left);
    expect(await removeEntry(req, b.deps)).toEqual({ id: left, removed: false, why: "cannot-remove" });
    expect(existsSync(left)).toBe(true);
  });
});

describe("lsofOpen", () => {
  const answer = (rc: number | null, out: string, err = "") => async () => ({ rc, out, err });
  test("a name line is open; silence is not-seen; an error or another rc is unknown", async () => {
    expect(await lsofOpen(["/a"], answer(1, "p1\nf3\nn/a\n"))).toBe("open");
    expect(await lsofOpen(["/a"], answer(1, ""))).toBe("not-seen");
    expect(await lsofOpen(["/a"], answer(1, "", "lsof: status error"))).toBe("unknown");
    expect(await lsofOpen(["/a"], answer(null, ""))).toBe("unknown");
    expect(await lsofOpen(["/a"], answer(2, ""))).toBe("unknown");
  });
  test.skipIf(process.platform !== "darwin")("the real lsof sees a file this process holds, beside one it does not", async () => {
    const held = file(join(base, "lsof/held"));
    const free = file(join(base, "lsof/free"));
    const fd = openSync(held, "r");
    try {
      expect(await lsofOpen([free, held], runLsof)).toBe("open");
    } finally {
      closeSync(fd);
    }
    expect(await lsofOpen([free, held], runLsof)).toBe("not-seen");
  });
});
