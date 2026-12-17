// An added dependency's tarball: read bounded and integrity-checked, sorted scannable / unscannable / unread.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { Exec } from "../../src/apply/exec.ts";
import { readNewDependency, type NewDepOptions } from "../../src/apply/npm-newdep.ts";

/** A gzip'd tar from [name, bytes | {link}] pairs, built by hand so a hostile name or a symlink can be made. */
function tgz(entries: [string, string | Uint8Array | { link: string }][]): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const [name, body] of entries) {
    const link = typeof body === "object" && "link" in body ? body.link : undefined;
    const data = link !== undefined ? new Uint8Array() : typeof body === "string" ? new TextEncoder().encode(body) : (body as Uint8Array);
    const h = new Uint8Array(512);
    const put = (at: number, s: string) => h.set(new TextEncoder().encode(s), at);
    put(0, name);
    put(100, "0000644\0");
    put(108, "0000000\0");
    put(116, "0000000\0");
    put(124, data.length.toString(8).padStart(11, "0") + "\0");
    put(136, "00000000000\0");
    put(148, "        ");
    put(156, link !== undefined ? "2" : "0");
    if (link !== undefined) put(157, link);
    put(257, "ustar\0");
    put(263, "00");
    let sum = 0;
    for (const b of h) sum += b;
    put(148, sum.toString(8).padStart(6, "0") + "\0 ");
    blocks.push(h, data, new Uint8Array((512 - (data.length % 512)) % 512));
  }
  blocks.push(new Uint8Array(1024));
  const all = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of blocks) (all.set(b, at), (at += b.length));
  return gzipSync(all);
}

const sri = (b: Uint8Array) => `sha512-${createHash("sha512").update(b).digest("base64")}`;
const REG = "https://registry.npmjs.org";
const manifest = (extra: Record<string, unknown> = {}) => JSON.stringify({ name: "dep", version: "1.2.0", ...extra });
const ELF = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0, 1, 2, 3]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function world(bytes: Uint8Array, over: { view?: string; viewRc?: number; integrity?: string; tarball?: string; status?: number; headers?: Record<string, string> } = {}) {
  const calls: string[] = [];
  const one = { version: "1.2.0", "dist.tarball": over.tarball ?? `${REG}/dep/-/dep-1.2.0.tgz`, "dist.integrity": over.integrity ?? sri(bytes) };
  const exec: Exec = async (argv) => {
    calls.push(argv.join(" "));
    // As npm 12.2.3: a flag after "--" is a field name, and the answer is plain text, not JSON.
    if (argv.slice(argv.indexOf("--") + 1).includes("--json")) return { rc: 0, out: `version = '1.2.0'\ndist.tarball = '${one["dist.tarball"]}'\n`, err: "" };
    return { rc: over.viewRc ?? 0, out: over.view ?? JSON.stringify(one), err: "" };
  };
  const fetched: string[] = [];
  const f = (async (url: string | URL | Request) => {
    fetched.push(String(url));
    return new Response(bytes as unknown as BodyInit, { status: over.status ?? 200, headers: over.headers });
  }) as unknown as typeof fetch;
  return { exec, f, calls, fetched };
}

function tmpRoot() {
  const dir = mkdtempSync(join(tmpdir(), "nd-test-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

async function read(bytes: Uint8Array, over: Parameters<typeof world>[1] = {}, extra: Partial<NewDepOptions> = {}) {
  const w = world(bytes, over);
  const t = tmpRoot();
  try {
    const r = await readNewDependency(w.exec, "dep", "1.2.0", { npm: "npm", registry: REG, fetch: w.f, tmp: t.dir, ...extra });
    return { r, w, left: readdirSync(t.dir) };
  } finally {
    t.done();
  }
}

describe("readNewDependency: sorted", () => {
  test("text and a benign image: scannable", async () => {
    const { r, w, left } = await read(tgz([["package/package.json", manifest()], ["package/index.js", "module.exports = 1"], ["package/logo.png", PNG]]));
    expect(r).toEqual({ kind: "scannable", version: "1.2.0", files: 3, paths: ["index.js", "logo.png", "package.json"] });
    expect(w.calls).toEqual(["npm view --json -- dep@1.2.0 version dist.tarball dist.integrity"]);
    expect(left).toEqual([]);
  });
  test("a binary the reviewer sees only as a hash: unscannable", async () => {
    const { r } = await read(tgz([["package/package.json", manifest()], ["package/build/x.node", ELF]]));
    expect(r.kind).toBe("unscannable");
  });
  test("an image whose bytes are not an image: unscannable", async () => {
    const { r } = await read(tgz([["package/package.json", manifest()], ["package/logo.png", ELF]]));
    expect(r.kind).toBe("unscannable");
  });
  for (const k of ["preinstall", "install", "postinstall"]) {
    test(`a ${k} script: unscannable, whatever it says`, async () => {
      const { r } = await read(tgz([["package/package.json", manifest({ scripts: { [k]: "echo ok" } })]]));
      expect(r.kind).toBe("unscannable");
    });
  }
  test("a build-only script is not an install script", async () => {
    const { r } = await read(tgz([["package/package.json", manifest({ scripts: { build: "tsc", test: "x", prepare: "tsc" } })]]));
    expect(r.kind).toBe("scannable");
  });
  test("gypfile and a binding.gyp: unscannable", async () => {
    expect((await read(tgz([["package/package.json", manifest({ gypfile: true })]]))).r.kind).toBe("unscannable");
    expect((await read(tgz([["package/package.json", manifest()], ["package/binding.gyp", "{}"]]))).r.kind).toBe("unscannable");
  });
  test("a script that is not a string, a manifest that is not JSON: unread", async () => {
    expect((await read(tgz([["package/package.json", manifest({ scripts: { install: 5 } })]]))).r.kind).toBe("unread");
    expect((await read(tgz([["package/package.json", "{nope"]]))).r.kind).toBe("unread");
  });
  test("no package.json: unread", async () => {
    expect((await read(tgz([["package/index.js", "1"]]))).r.kind).toBe("unread");
  });
  test("a view that answers another version than the one asked for: unread", async () => {
    const b = tgz([["package/package.json", manifest()]]);
    expect((await read(b, { view: JSON.stringify({ version: "1.9.9", "dist.tarball": `${REG}/d.tgz`, "dist.integrity": sri(b) }) })).r.kind).toBe("unread");
  });
  test("a binding.gyp in any case holds: a case-insensitive disk finds it and npm builds it", async () => {
    for (const name of ["package/Binding.gyp", "package/BINDING.GYP", "package/binding.gyp"]) {
      expect((await read(tgz([["package/package.json", manifest()], [name, "{}"]]))).r.kind).toBe("unscannable");
    }
  });
  test("a file with a NUL byte holds whatever it is called; a real image does not", async () => {
    for (const name of ["package/build/addon.json", "package/lib/x.js", "package/a.wasm.js", "package/data.txt", "package/x.PNG"]) {
      const { r } = await read(tgz([["package/package.json", manifest()], [name, new Uint8Array([0x4d, 0x5a, 0, 0, 1])]]));
      expect(r.kind).toBe("unscannable");
    }
    expect((await read(tgz([["package/package.json", manifest()], ["package/a.png", PNG]]))).r.kind).toBe("scannable");
  });
  test("an archive problem (a case-fold twin, a repeated path) holds", async () => {
    expect((await read(tgz([["package/package.json", manifest()], ["package/A.js", "1"], ["package/a.js", "2"]]))).r.kind).toBe("unscannable");
    expect((await read(tgz([["package/package.json", manifest()], ["package/a.js", "1"], ["package/a.js", "2"]]))).r.kind).toBe("unscannable");
  });
});

describe("readNewDependency: fail closed", () => {
  const good = tgz([["package/package.json", manifest()]]);
  test("integrity mismatch", async () => {
    const { r, left } = await read(good, { integrity: sri(new Uint8Array([1])) });
    expect(r.kind).toBe("unread");
    expect(left).toEqual([]);
  });
  test("no integrity, an integrity it cannot check", async () => {
    expect((await read(good, { view: JSON.stringify({ version: "1.2.0", "dist.tarball": `${REG}/dep/-/d.tgz` }) })).r.kind).toBe("unread");
    expect((await read(good, { integrity: "md5-abc" })).r.kind).toBe("unread");
  });
  test("a tarball from another origin is not fetched", async () => {
    const { r, w } = await read(good, { tarball: "https://evil.example/dep.tgz" });
    expect(r.kind).toBe("unread");
    expect(w.fetched).toEqual([]);
  });
  test("npm view failed, unparseable, no version", async () => {
    // rc 1 with an answer that would parse: the exit code decides
    expect((await read(good, { viewRc: 1, view: JSON.stringify({ version: "1.2.0", "dist.tarball": `${REG}/d.tgz`, "dist.integrity": sri(good) }) })).r.kind).toBe("unread");
    expect((await read(good, { view: "nope" })).r.kind).toBe("unread");
    expect((await read(good, { view: "[]" })).r.kind).toBe("unread");
    expect((await read(good, { view: "{}" })).r.kind).toBe("unread");
  });
  test("a failed download", async () => {
    expect((await read(good, { status: 404 })).r.kind).toBe("unread");
  });
  test("over the cap by its declared length, and by its bytes when none is declared", async () => {
    const big = tgz([["package/package.json", manifest()], ["package/a.js", "x".repeat(5000)]]);
    expect((await read(big, { headers: { "content-length": String(big.length) } }, { maxDownloadBytes: 100 })).r.kind).toBe("unread");
    const w = world(big);
    const stream = (async () => new Response(new ReadableStream({ start(c) { c.enqueue(big.slice(0, 60)); c.enqueue(big.slice(60)); c.close(); } }))) as unknown as typeof fetch;
    const r = await readNewDependency(w.exec, "dep", "1.2.0", { npm: "npm", registry: REG, fetch: stream, maxDownloadBytes: 100 });
    expect(r.kind).toBe("unread");
  });
  test("an archive that is not one", async () => {
    expect((await read(gzipSync(new TextEncoder().encode("not a tar")))).r.kind).toBe("unread");
  });
  test("too many entries, too many unpacked bytes", async () => {
    const many = tgz([["package/package.json", manifest()], ...Array.from({ length: 12 }, (_, i) => [`package/f${i}.js`, "x".repeat(100)] as [string, string])]);
    const w = world(many);
    const base = { npm: "npm", registry: REG, fetch: w.f };
    expect((await readNewDependency(w.exec, "dep", "1.2.0", { ...base, maxEntries: 5 })).kind).toBe("unread");
    expect((await readNewDependency(w.exec, "dep", "1.2.0", { ...base, maxUnpackedBytes: 500 })).kind).toBe("unread");
    expect((await readNewDependency(w.exec, "dep", "1.2.0", base)).kind).toBe("scannable");
  });
});

describe("readNewDependency: a hostile tarball writes nothing outside its own directory", () => {
  for (const [what, entries] of [
    ["a ../ entry", [["package/package.json", manifest()], ["../escape-nd-test.txt", "pwned"]]],
    ["an absolute entry", [["package/package.json", manifest()], ["/tmp/escape-nd-test.txt", "pwned"]]],
    ["a symlink out", [["package/package.json", manifest()], ["package/link", { link: "/etc/passwd" }]]],
  ] as [string, [string, string | { link: string }][]][]) {
    test(what, async () => {
      const sentinel = join(tmpdir(), "escape-nd-test.txt");
      rmSync(sentinel, { force: true });
      const { r, left } = await read(tgz(entries));
      // Held, whatever the entry: never a file outside.
      expect(existsSync(sentinel)).toBe(false);
      expect(existsSync(join(tmpdir(), "..", "escape-nd-test.txt"))).toBe(false);
      expect(r.kind === "unread" || r.kind === "unscannable").toBe(true);
      if (what !== "a symlink out") expect(r.kind).toBe("unread");
      expect(left).toEqual([]);
    });
  }
  test("only its own directory is deleted", async () => {
    const t = tmpRoot();
    try {
      writeFileSync(join(t.dir, "keep.txt"), "mine");
      const good = tgz([["package/package.json", manifest()]]);
      const w = world(good);
      await readNewDependency(w.exec, "dep", "1.2.0", { npm: "npm", registry: REG, fetch: w.f, tmp: t.dir });
      expect(readdirSync(t.dir)).toEqual(["keep.txt"]);
    } finally {
      t.done();
    }
  });
});
