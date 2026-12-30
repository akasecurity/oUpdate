// An added dependency's tarball: read bounded and integrity-checked, sorted scannable / unscannable / unread.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { Exec } from "../../src/apply/exec.ts";
import { publishedAt, readNewDependency, type NewDepOptions } from "../../src/apply/npm-newdep.ts";

/** A gzip'd tar from [name, bytes | {link}] pairs, built by hand so a hostile name or a symlink can be made. */
function tgz(entries: [string, string | Uint8Array | { link: string } | { fifo: true } | { hardlink: string }][]): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const [name, body] of entries) {
    const link = typeof body === "object" && "link" in body ? body.link : typeof body === "object" && "hardlink" in body ? body.hardlink : undefined;
    const flag = typeof body === "object" && "fifo" in body ? "6" : typeof body === "object" && "hardlink" in body ? "1" : link !== undefined ? "2" : "0";
    const data = link !== undefined || (typeof body === "object" && "fifo" in body) ? new Uint8Array() : typeof body === "string" ? new TextEncoder().encode(body) : (body as Uint8Array);
    const h = new Uint8Array(512);
    const put = (at: number, s: string) => h.set(new TextEncoder().encode(s), at);
    put(0, name);
    put(100, "0000644\0");
    put(108, "0000000\0");
    put(116, "0000000\0");
    put(124, data.length.toString(8).padStart(11, "0") + "\0");
    put(136, "00000000000\0");
    put(148, "        ");
    put(156, flag);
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


/** A zip (bsdtar sniffs the format from the bytes, so a .tgz can really be one) whose entries carry a Unix file mode: 0o140644 is a socket. */
function zipWithModes(entries: [string, number, string][]): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let at = 0;
  const u16 = (n: number) => [n & 255, (n >> 8) & 255];
  const u32 = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
  for (const [name, mode, body] of entries) {
    const nm = enc.encode(name);
    const data = enc.encode(body);
    const crc = Bun.hash.crc32(data) >>> 0;
    const local = new Uint8Array([0x50, 0x4b, 3, 4, ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(nm.length), ...u16(0), ...nm, ...data]);
    central.push(new Uint8Array([0x50, 0x4b, 1, 2, ...u16((3 << 8) | 20), ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(nm.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(mode * 65536), ...u32(at), ...nm]));
    parts.push(local);
    at += local.length;
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array([0x50, 0x4b, 5, 6, ...u16(0), ...u16(0), ...u16(entries.length), ...u16(entries.length), ...u32(cdSize), ...u32(at), ...u16(0)]);
  const all = [...parts, ...central, end];
  const out = new Uint8Array(all.reduce((n, b) => n + b.length, 0));
  let o = 0;
  for (const b of all) (out.set(b, o), (o += b.length));
  return out;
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

describe("readNewDependency: an outage is marked, an answer is not (OUP-906)", () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const outage = async (over: Parameters<typeof world>[1]) => {
    const { r } = await read(bytes, over);
    return [r.kind, r.kind === "unread" ? r.outage : undefined];
  };
  test("no answer: a failed or unparseable view, a 5xx or 429 download", async () => {
    for (const over of [{ viewRc: 1 }, { view: "not json" }, { view: "3" }, { status: 503 }, { status: 429 }]) expect([over, await outage(over)]).toEqual([over, ["unread", true]]);
  });
  test("npm's own no (E404, ETARGET) is an answer, though it exits 1", async () => {
    for (const code of ["E404", "ETARGET", "EBADPLATFORM", "EUNSUPPORTEDPROTOCOL"]) {
      const view = JSON.stringify({ error: { code } });
      expect([code, await outage({ viewRc: 1, view })]).toEqual([code, ["unread", undefined]]);
      const no: Exec = async () => ({ rc: 1, out: view, err: `npm error code ${code}` });
      const t = await publishedAt(no, "npm", "dep", "1.2.0");
      expect(!t.ok && t.unread).toBeFalsy();
    }
  });
  test("a download that throws", async () => {
    const w = world(bytes);
    const down = (async () => Promise.reject(new Error("connection reset"))) as unknown as typeof fetch;
    const r = await readNewDependency(w.exec, "dep", "1.2.0", { npm: "npm", registry: REG, fetch: down });
    expect(r.kind === "unread" && r.outage).toBe(true);
  });
  test("an answer: no integrity, no tarball, a foreign tarball, 404, a mismatch, tarball content", async () => {
    const view = (o: Record<string, string>) => ({ view: JSON.stringify({ version: "1.2.0", "dist.tarball": `${REG}/d.tgz`, "dist.integrity": sri(bytes), ...o }) });
    for (const over of [view({ "dist.integrity": "" }), view({ "dist.tarball": "" }), view({ "dist.tarball": "https://elsewhere.test/d.tgz" }), view({ version: "1.9.9" }), { status: 404 }, { integrity: sri(new Uint8Array([9])) }, {}]) {
      expect([over, await outage(over)]).toEqual([over, ["unread", undefined]]);
    }
  });
});

describe("readNewDependency: sorted", () => {
  test("text files only: scannable", async () => {
    const { r, w, left } = await read(tgz([["package/package.json", manifest()], ["package/index.js", "module.exports = 1"]]));
    expect(r).toEqual({ kind: "scannable", version: "1.2.0", files: 2, paths: ["index.js", "package.json"], parts: expect.any(Array) });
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
  test("a file with a NUL byte holds whatever it is called, a real image too", async () => {
    for (const name of ["package/build/addon.json", "package/lib/x.js", "package/a.wasm.js", "package/data.txt", "package/x.PNG"]) {
      const { r } = await read(tgz([["package/package.json", manifest()], [name, new Uint8Array([0x4d, 0x5a, 0, 0, 1])]]));
      expect(r.kind).toBe("unscannable");
    }
    expect((await read(tgz([["package/package.json", manifest()], ["package/a.png", PNG]]))).r.kind).toBe("unscannable");
  });
  test("a binary with an image or PDF signature is unscannable", async () => {
    // Fails on: the binary filter of readNewDependency (npm-newdep.ts).
    for (const [name, head] of [["package/logo.gif", "GIF89a"], ["package/doc.pdf", "%PDF-"]] as const) {
      const { r } = await read(tgz([["package/package.json", manifest()], [name, new TextEncoder().encode(head + "=1\necho made-up\n\u0000")]]));
      expect(r.kind).toBe("unscannable");
    }
  });
  test("an archive problem (a case-fold twin, a repeated path) holds", async () => {
    expect((await read(tgz([["package/package.json", manifest()], ["package/A.js", "1"], ["package/a.js", "2"]]))).r.kind).toBe("unscannable");
    expect((await read(tgz([["package/package.json", manifest()], ["package/a.js", "1"], ["package/a.js", "2"]]))).r.kind).toBe("unscannable");
  });
});

describe("readNewDependency: the contents the reviewer is given", () => {
  const shown = (r: Awaited<ReturnType<typeof read>>["r"]) => (r.kind === "scannable" ? r.parts.join("") : "");
  test("every text file's lines, whatever it is called, with no install script", async () => {
    const { r } = await read(tgz([["package/package.json", manifest()], ["package/run.dat", "echo from-dat\n"], ["package/NOTES.md", "echo from-notes\n"], ["package/bin/go", "#!/bin/sh\necho from-go\n"]]));
    for (const line of ["+echo from-dat", "+echo from-notes", "+echo from-go"]) expect(shown(r)).toContain(line);
  });
  test("the sources a source map embeds, not a hash of the map", async () => {
    const map = JSON.stringify({ version: 3, sources: ["a.ts"], sourcesContent: ["echo from-map"], names: [], mappings: "AAAA" });
    const { r } = await read(tgz([["package/package.json", manifest()], ["package/d.map", map], ["package/index.js", "module.exports = 1"]]));
    expect(shown(r)).toContain("echo from-map");
  });
  test("a long file is split into parts and none of it is dropped", async () => {
    const body = Array.from({ length: 6000 }, (_, i) => `echo line-${i}-${"x".repeat(20)}`).join("\n");
    const { r } = await read(tgz([["package/package.json", manifest()], ["package/a.sh", body]]));
    expect(r.kind === "scannable" && r.parts.length).toBeGreaterThan(2);
    for (const i of [0, 3000, 5999]) expect(shown(r)).toContain(`echo line-${i}-`);
  });
  test("more parts than a review reads: held as too large to show, with the count", async () => {
    const big = tgz([["package/package.json", manifest()], ["package/a.sh", "echo x\n".repeat(30_000)]]);
    const { r } = await read(big, {}, { maxParts: 2 });
    expect(r).toMatchObject({ kind: "unscannable", version: "1.2.0", why: expect.stringMatching(/too large to show the reviewer: \d+ parts > 2/) });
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
    expect((await read(big, { headers: { "content-length": String(big.length) } }, { maxDownloadBytes: 100 })).r).toMatchObject({ kind: "unscannable", version: "1.2.0", why: expect.stringContaining("too large to read") });
    const w = world(big);
    const stream = (async () => new Response(new ReadableStream({ start(c) { c.enqueue(big.slice(0, 60)); c.enqueue(big.slice(60)); c.close(); } }))) as unknown as typeof fetch;
    const r = await readNewDependency(w.exec, "dep", "1.2.0", { npm: "npm", registry: REG, fetch: stream, maxDownloadBytes: 100 });
    expect(r).toMatchObject({ kind: "unscannable", version: "1.2.0", why: expect.stringContaining("too large to read") });
  });
  test("an archive that is not one", async () => {
    expect((await read(gzipSync(new TextEncoder().encode("not a tar")))).r.kind).toBe("unread");
  });
  test("link targets count toward the unpacked cap (the in-walk check): too large to read", async () => {
    // A symlink lists with size 0, so only the unpack walk sees its bytes.
    const links = tgz([["package/package.json", manifest()], ...Array.from({ length: 12 }, (_, i) => [`package/l${i}`, { link: `t${i}`.padEnd(90, "x") }] as [string, { link: string }])]);
    const w = world(links);
    const r = await readNewDependency(w.exec, "dep", "1.2.0", { npm: "npm", registry: REG, fetch: w.f, maxUnpackedBytes: 800 });
    expect(r).toMatchObject({ kind: "unscannable", why: expect.stringContaining("too large to read") });
  });
  test("too many entries, too many unpacked bytes", async () => {
    const many = tgz([["package/package.json", manifest()], ...Array.from({ length: 12 }, (_, i) => [`package/f${i}.js`, "x".repeat(100)] as [string, string])]);
    const w = world(many);
    const base = { npm: "npm", registry: REG, fetch: w.f };
    expect((await readNewDependency(w.exec, "dep", "1.2.0", { ...base, maxEntries: 5 })).kind).toBe("unscannable");
    expect((await readNewDependency(w.exec, "dep", "1.2.0", { ...base, maxUnpackedBytes: 500 })).kind).toBe("unscannable");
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
  // A member name is the package author's text. A name that reads like a size-cap message must not turn a hold-always error into "too large".
  for (const [what, entries] of [
    ["an unsafe member named like the entry cap", [["package/package.json", manifest()], ["../over the 1 cap", "x"]]],
    ["an unsafe member named like the byte cap", [["package/package.json", manifest()], ["../over the 5 byte cap", "x"]]],
    ["an unsafe member named like the unpacked cap", [["package/package.json", manifest()], ["../artifact over 5 bytes unpacked", "x"]]],
    ["a special file named like a cap", [["package/package.json", manifest()], ["package/over the 1 cap", { fifo: true }]]],
    ["a hard link named like a cap", [["package/package.json", manifest()], ["package/over 5 bytes unpacked", { hardlink: "package/nowhere over the 1 cap" }]]],
    ["an entry through a symlink, named like a cap (the extractor's own error text)", [["package/package.json", manifest()], ["package/d", { link: "x" }], ["package/d/over the 1 cap", "y"]]],
  ] as [string, [string, string | { link: string } | { fifo: true } | { hardlink: string }][]][]) {
    test(`${what} is never "too large to read"`, async () => {
      const { r, left } = await read(tgz(entries));
      // An unsafe member and a special file are errors: unread, held whatever the age. A link is an archive problem. Neither is a size.
      if (/^an unsafe|^a special/.test(what)) expect(r.kind).toBe("unread");
      expect(r.kind === "unread" || (r.kind === "unscannable" && !r.why.includes("too large"))).toBe(true);
      expect(left).toEqual([]);
    });
  }
  // The always-held errors come before the size checks: a hostile member must not hide behind an oversize archive and clear by age.
  const filler = (n: number) => Array.from({ length: n }, (_, i) => [`package/f${i}.js`, "x".repeat(100)] as [string, string]);
  for (const [what, entries, caps] of [
    ["an unsafe member and more entries than the entry cap", [["package/package.json", manifest()], ["../evil.txt", "x"], ...filler(12)], { maxEntries: 5 }],
    ["an unsafe member and more declared bytes than the cap", [["package/package.json", manifest()], ["../evil.txt", "x"], ...filler(12)], { maxUnpackedBytes: 500 }],
    ["a special file and more entries than the entry cap", [["package/package.json", manifest()], ["package/pipe", { fifo: true }], ...filler(12)], { maxEntries: 5 }],
    ["a special file and more declared bytes than the cap", [["package/package.json", manifest()], ["package/pipe", { fifo: true }], ...filler(12)], { maxUnpackedBytes: 500 }],
  ] as [string, [string, string | { fifo: true }][], { maxEntries?: number; maxUnpackedBytes?: number }][]) {
    test(`${what}: unread, held whatever the age`, async () => {
      const w = world(tgz(entries));
      const r = await readNewDependency(w.exec, "dep", "1.2.0", { npm: "npm", registry: REG, fetch: w.f, ...caps });
      expect(r.kind).toBe("unread");
    });
  }
  // bsdtar sniffs the format from the bytes: a "tgz" that is a zip can list a socket (s), which tar itself cannot. Only -, d, l and h may appear.
  for (const [what, caps] of [
    ["an entry that is a socket", {}],
    ["a socket and more entries than the entry cap", { maxEntries: 5 }],
    ["a socket and more declared bytes than the cap", { maxUnpackedBytes: 500 }],
  ] as [string, { maxEntries?: number; maxUnpackedBytes?: number }][]) {
    test(`${what}: unread, held whatever the age`, async () => {
      const zip = zipWithModes([["package/package.json", 0o100644, manifest()], ["package/sock", 0o140644, ""], ...Array.from({ length: 12 }, (_, i) => [`package/f${i}.js`, 0o100644, "x".repeat(100)] as [string, number, string])]);
      const w = world(zip);
      const r = await readNewDependency(w.exec, "dep", "1.2.0", { npm: "npm", registry: REG, fetch: w.f, ...caps });
      expect(r.kind).toBe("unread");
    });
  }
  test("an archive whose listing is over the byte cap always holds: an unsafe member behind it is not hidden by a size error", async () => {
    const w = world(tgz([["package/package.json", manifest()], ["../evil.txt", "x"], ...filler(12)]));
    const r = await readNewDependency(w.exec, "dep", "1.2.0", { npm: "npm", registry: REG, fetch: w.f, maxListBytes: 300 });
    expect(r.kind).toBe("unread");
  });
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

// `npm view --json -- yallist time` (npm 12.2.3), trimmed to a few of its entries: a one-element array holding the whole map.
const YALLIST_TIME = `[
  {
    "modified": "2024-04-09T19:21:45.008Z",
    "created": "2015-12-18T08:02:25.789Z",
    "1.0.0": "2015-12-18T08:02:25.789Z",
    "3.1.1": "2019-09-30T20:07:18.343Z",
    "4.0.0": "2019-09-30T20:08:08.970Z",
    "5.0.0": "2024-04-09T19:21:44.844Z"
  }
]
`;

describe("publishedAt: when the registry says one version was published", () => {
  const ask = async (out: string, rc = 0, version = "4.0.0") => {
    const calls: string[] = [];
    const exec: Exec = async (argv) => (calls.push(argv.join(" ")), { rc, out, err: "" });
    return { r: await publishedAt(exec, "npm", "yallist", version), calls };
  };
  test("the time entry of that exact version, asked of the whole map", async () => {
    const { r, calls } = await ask(YALLIST_TIME);
    expect(r).toEqual({ ok: true, ms: Date.parse("2019-09-30T20:08:08.970Z") });
    expect(calls).toEqual(["npm view --json -- yallist time"]);
  });
  test("the earliest publish time that counts is the start of 2010 (the registry's own start)", async () => {
    expect((await ask(JSON.stringify([{ "4.0.0": "2010-01-01T00:00:00.000Z" }]))).r).toEqual({ ok: true, ms: Date.parse("2010-01-01T00:00:00.000Z") });
  });
  test("an older npm that prints the map itself is read too", async () => {
    expect((await ask(JSON.stringify(JSON.parse(YALLIST_TIME)[0]))).r).toEqual({ ok: true, ms: Date.parse("2019-09-30T20:08:08.970Z") });
  });
  test("no entry for the version, a failed or unparseable answer, an odd shape, a bad date: no time", async () => {
    for (const [out, rc, version] of [
      [YALLIST_TIME, 0, "9.9.9"],
      [YALLIST_TIME, 0, "modified"],
      [YALLIST_TIME, 0, "created"],
      [YALLIST_TIME, 1, "4.0.0"],
      ["", 0, "4.0.0"],
      ["nope", 0, "4.0.0"],
      ["[]", 0, "4.0.0"],
      ["[1]", 0, "4.0.0"],
      ["[{}, {}]", 0, "4.0.0"],
      [JSON.stringify([{ "4.0.0": "2019-09-30T20:08:08.970Z" }, {}]), 0, "4.0.0"],
      [JSON.stringify([{ "4.0.0": 12345 }]), 0, "4.0.0"],
      [JSON.stringify([{ "4.0.0": "yesterday" }]), 0, "4.0.0"],
      [JSON.stringify([{ "4.0.0": "2019-09-30" }]), 0, "4.0.0"],
      [JSON.stringify([{ "4.0.0": "" }]), 0, "4.0.0"],
      [JSON.stringify([{ "4.0.0": "0000-01-01T00:00:00.000Z" }]), 0, "4.0.0"],
      [JSON.stringify([{ "4.0.0": "1970-01-01T00:00:00.000Z" }]), 0, "4.0.0"],
      [JSON.stringify([{ "4.0.0": "2009-12-31T23:59:59.999Z" }]), 0, "4.0.0"],
    ] as [string, number, string][]) {
      const { r } = await ask(out, rc, version);
      expect(r.ok).toBe(false);
    }
  });
});
