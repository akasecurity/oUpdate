// OUP-914: removing one listed model copy (apply/model-remove.ts). Real throwaway folders and the real listing.
import { afterAll, describe, expect, test } from "bun:test";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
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
    served: async () => [],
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
  test("an unreadable claim file and no other source: cannot tell", async () => {
    const b = box();
    const req = await b.ask(b.old);
    writeFileSync(b.claims, "not json");
    await refused(b, req, "cannot-tell");
  });
  test("a served source beside an unreadable claim file: not known", async () => {
    const b = box();
    const req = await b.ask(b.old);
    const list = () => modelsStatus({ ...b.cfg, claims: [b.claim(b.used)], claimFiles: [join(b.d, "gone.json")] }, { home: b.d });
    await refused(b, req, "not-known", { list });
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

  test("a blob two copies share is never removed with one of them", async () => {
    const b = box();
    const dir = join(b.root, "models--org--hub");
    const blob = file(join(dir, "blobs/h1"), "shared-weights");
    const snap = join(dir, "snapshots", "a".repeat(40));
    mkdirSync(snap, { recursive: true });
    for (const name of ["m-f16.gguf", "m-fp16.gguf"]) symlinkSync("../../blobs/h1", join(snap, name));
    file(join(snap, "m-Q8_0.gguf"), "eight");
    const req = await b.ask(join(snap, "m-fp16.gguf"));
    expect(await removeEntry(req, b.deps)).toEqual({ id: req.id, removed: false, why: "shared" });
    expect(readFileSync(blob, "utf8")).toBe("shared-weights");
    expect(readFileSync(join(snap, "m-f16.gguf"), "utf8")).toBe("shared-weights");
  });

  test("a blob reached by a link outside the entry's files is kept", async () => {
    const b = box();
    const dir = join(b.root, "models--org--hub");
    const blob = file(join(dir, "blobs/h1"), "shared-weights");
    const snap = join(dir, "snapshots", "a".repeat(40));
    mkdirSync(snap, { recursive: true });
    file(join(dir, "blobs/h2"), "eight");
    symlinkSync("../../blobs/h1", join(snap, "model.gguf"));
    symlinkSync("../../blobs/h1", join(snap, "m-Q4_K_M.gguf"));
    symlinkSync("../../blobs/h2", join(snap, "m-Q8_0.gguf"));
    const req = await b.ask(join(snap, "m-Q4_K_M.gguf"));
    expect(await removeEntry(req, b.deps)).toEqual({ id: req.id, removed: false, why: "shared" });
    expect(readFileSync(blob, "utf8")).toBe("shared-weights");
  });
  test("a folder another copy links into is kept, through a link to a link too", async () => {
    const b = box();
    const other = join(b.root, "org/local");
    file(join(other, "config.json"));
    symlinkSync(join(b.old, "w.safetensors"), join(b.d, "hop"));
    symlinkSync(join(b.d, "hop"), join(other, "model.safetensors"));
    await refused(b, await b.ask(b.old), "shared");
    expect(readFileSync(join(other, "model.safetensors"), "utf8")).toBe("weights");
  });
  test("a link on the way to somewhere that stays is still not removed from under another copy", async () => {
    const b = box();
    file(join(b.d, "outside/w"), "far");
    symlinkSync(join(b.d, "outside/w"), join(b.old, "via"));
    const other = join(b.root, "org/local");
    file(join(other, "config.json"));
    symlinkSync(join(b.old, "via"), join(other, "model.safetensors"));
    await refused(b, await b.ask(b.old), "shared");
    expect(readFileSync(join(other, "model.safetensors"), "utf8")).toBe("far");
  });
  test("a file another copy reaches through a link to its folder is kept", async () => {
    const b = box();
    const snap = join(b.root, "models--org--hub", "snapshots", "a".repeat(40));
    const q4 = file(join(snap, "m-Q4_K_M.gguf"), "four");
    file(join(snap, "m-Q8_0.gguf"), "eight888");
    file(join(b.root, "org/local/config.json"));
    symlinkSync(snap, join(b.root, "org/local/gguf"));
    const req = await b.ask(q4);
    expect(await removeEntry(req, b.deps)).toEqual({ id: q4, removed: false, why: "shared" });
    expect(readFileSync(join(b.root, "org/local/gguf/m-Q4_K_M.gguf"), "utf8")).toBe("four");
  });
  test("a link that passes through a linked folder inside the copy keeps it", async () => {
    const b = box();
    file(join(b.d, "outside/w"), "far");
    symlinkSync(join(b.d, "outside"), join(b.old, "sub"));
    file(join(b.root, "org/local/config.json"));
    symlinkSync(join(b.old, "sub/w"), join(b.root, "org/local/w.safetensors"));
    await refused(b, await b.ask(b.old), "shared");
    expect(readFileSync(join(b.root, "org/local/w.safetensors"), "utf8")).toBe("far");
  });
  test("a link that only loops borrows nothing and blocks nothing", async () => {
    const b = box();
    symlinkSync("loop", join(b.root, "org/loop"));
    expect((await removeEntry(await b.ask(b.old), b.deps)).removed).toBe(true);
  });
  test("a link that something new replaced at the old path is not renamed over", async () => {
    const b = box();
    const dir = join(b.root, "models--org--hub");
    const snap = join(dir, "snapshots", "a".repeat(40));
    mkdirSync(snap, { recursive: true });
    for (const [name, blob] of [["m-Q4_K_M.gguf", "h1"], ["m-Q8_0.gguf", "h2"]]) {
      file(join(dir, "blobs", blob!), blob);
      symlinkSync(`../../blobs/${blob}`, join(snap, name!));
    }
    const q4 = join(snap, "m-Q4_K_M.gguf");
    let calls = 0;
    const got = await removeEntry(await b.ask(q4), {
      ...b.deps,
      openFiles: async () => {
        if (++calls !== 2) return "not-seen";
        file(q4, "new");
        return "open";
      },
    });
    expect(got).toMatchObject({ removed: false, why: "open" });
    expect(readFileSync(q4, "utf8")).toBe("new");
  });

  test("a delete that fails with nothing gone puts the copy back", async () => {
    const b = box();
    await refused(b, await b.ask(b.old), "failed", {
      delete: async () => {
        throw new Error("EACCES");
      },
    });
  });
  test("a delete that fails halfway says so and leaves the rest under a name that is never put back", async () => {
    const b = box();
    const got = await removeEntry(await b.ask(b.old), {
      ...b.deps,
      delete: async (path) => {
        rmSync(join(path, "config.json"));
        throw new Error("EPERM");
      },
    });
    const kept = join(b.root, "org/.oupdate-deleting-t1-old");
    expect(got).toEqual({ id: b.old, removed: false, why: "failed", partial: true, left: [kept] });
    expect(existsSync(b.old)).toBe(false);
    expect(readFileSync(join(kept, "w.safetensors"), "utf8")).toBe("weights");
  });

  test("with a root inside a root the lock is the inner one's", async () => {
    const b = box();
    const inner = join(b.root, "inner");
    const model = join(inner, "org/m");
    file(join(model, "config.json"));
    file(join(model, ".cache/huggingface/download/config.json.metadata"), `${"a".repeat(40)}\n`);
    const cfg = { ...b.cfg, dirs: [b.root, inner] };
    const list = () => modelsStatus(cfg, { home: b.d });
    const e = (await list()).entries.find((x) => x.id === model)!;
    const roots: string[] = [];
    await removeEntry({ id: model, bytes: e.bytes!, modified: e.modified! }, {
      ...b.deps,
      list,
      lockRepo: async (root) => (roots.push(root), undefined),
    });
    expect(roots).toEqual([inner]);
  });

  test("a folder that is only named like Finder's file is not deleted unseen", async () => {
    const b = box();
    const req = await b.ask(b.old);
    const hidden = file(join(b.old, ".DS_Store/weights.bin"), "more");
    utimesSync(hidden, 0, 0);
    await refused(b, req, "changed");
    expect(existsSync(hidden)).toBe(true);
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
  test("what a removal left behind is no copy: it is named as a leftover, with its state", async () => {
    const b = box();
    const left = join(b.root, "org/.oupdate-removing-t0-old");
    const doomed = join(b.root, "org/.oupdate-deleting-t0-gone");
    file(join(left, "config.json"));
    file(join(doomed, "config.json"));
    const s = await b.deps.list();
    expect(s.entries.map((e) => e.id).sort()).toEqual([b.old, b.used]);
    expect(s.leftovers).toEqual([{ path: doomed, state: "deleting" }, { path: left, state: "removing" }]);
  });
  test("our staging folder is never removable", async () => {
    const b = box();
    const staging = join(b.root, "org/.oupdate-new");
    file(join(staging, "config.json"));
    expect(await removeEntry(await b.ask(staging), b.deps)).toEqual({ id: staging, removed: false, why: "cannot-remove" });
    expect(existsSync(staging)).toBe(true);
  });

  test("an engine that stops answering, or newly serves something, between the checks", async () => {
    const b = box();
    const req = await b.ask(b.old);
    await refused(b, req, "cannot-tell", { served: async () => undefined });
    let calls = 0;
    let probes = 0;
    await refused(b, req, "cannot-tell", { served: async () => (++calls === 1 ? undefined : []), openFiles: async () => (probes++, "not-seen") });
    expect(probes).toBe(0);
    calls = 0;
    await refused(b, req, "cannot-tell", { served: async () => (++calls === 1 ? [] : undefined) });
    calls = 0;
    await refused(b, req, "changed", { served: async () => (++calls === 1 ? [] : ["new-model"]) });
    calls = 0;
    expect((await removeEntry(req, { ...b.deps, served: async () => (++calls === 1 ? [] : [".oupdate-removing-t1-old"]) })).removed).toBe(true);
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
