// A compressed layer is unpacked once, so a file read does not decompress the whole layer again. The unpacked copy is read
// only when it lists what the layer itself lists.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Duplex, Transform } from "node:stream";
import { createGunzip, gzipSync, zstdCompressSync } from "node:zlib";
import { LayerStore, LIMITS } from "../src/oci-fs.ts";
import { withTmp } from "./oci-helpers.ts";

/** A ustar archive of regular files. */
function tar(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, body] of Object.entries(files)) {
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write("0000644\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(`${Buffer.byteLength(body).toString(8).padStart(11, "0")}\0`, 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148);
    h.write("0", 156);
    h.write("ustar\x0000", 257);
    h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0")}\0 `, 148);
    const data = Buffer.alloc(Math.ceil(Buffer.byteLength(body) / 512) * 512);
    data.write(body);
    blocks.push(h, data);
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}
/** A ZIP of stored files with their sizes in the local headers, so bsdtar lists it the same from a stream and from a file. */
function storedZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let at = 0;
  for (const [name, body] of Object.entries(files)) {
    const data = Buffer.from(body);
    // The fields both headers share: version, flags, method, time, date, crc, both sizes, name length, extra length.
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt16LE(0x21, 8);
    shared.writeUInt32LE(Number(Bun.hash.crc32(data)), 10);
    shared.writeUInt32LE(data.length, 14);
    shared.writeUInt32LE(data.length, 18);
    shared.writeUInt16LE(Buffer.byteLength(name), 22);
    const local = Buffer.concat([Buffer.from("PK\x03\x04"), shared, Buffer.from(name), data]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE((0o100664 << 16) >>> 0, 6);
    tail.writeUInt32LE(at, 10);
    central.push(Buffer.concat([Buffer.from("PK\x01\x02"), Buffer.from([20, 3]), shared, tail, Buffer.from(name)]));
    locals.push(local);
    at += local.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06");
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...locals, dir, end]);
}
const FILES = { "etc/a": "alpha\n", "etc/b": "beta\n".repeat(1000) };
const isGzip = (b: Buffer) => b[0] === 0x1f && b[1] === 0x8b;

async function load(mediaType: string, blob: Buffer, limits = LIMITS, set: (s: LayerStore) => void = () => {}) {
  return withTmp(async (dir) => {
    const store = new LayerStore(dir, limits);
    set(store);
    const l = await store.listing({ digest: `sha256:${"a".repeat(64)}`, mediaType, size: blob.length }, async (_l, dest) => void (await Bun.write(dest, blob)));
    const read = await Promise.all(Object.keys(FILES).map(async (p) => new TextDecoder().decode(await store.read({ ...l.entries.get(p)!, path: p, layer: l.digest } as never, l))));
    return { head: readFileSync(l.file).subarray(0, 512), read };
  });
}
/** gunzip, then `next`, as one stream. */
function gunzipThen(next: Transform): Transform {
  const gz = createGunzip();
  gz.pipe(next);
  return Duplex.from({ writable: gz, readable: next } as never) as unknown as Transform;
}
const GZIP = "application/vnd.oci.image.layer.v1.tar+gzip";

describe("a compressed layer", () => {
  for (const [name, type, pack] of [["gzip", GZIP, gzipSync], ["zstd", "application/vnd.oci.image.layer.v1.tar+zstd", zstdCompressSync]] as const) {
    // macOS bsdtar reads a zstd layer through the zstd program; without it no zstd layer can be listed at all.
    test.skipIf(name === "zstd" && !Bun.which("zstd"))(`${name}: files are read from an unpacked copy, with the same bytes`, async () => {
      const r = await load(type, pack(tar(FILES)));
      expect(r.head.subarray(0, 5).toString()).toBe("etc/a");
      expect(r.read).toEqual(Object.values(FILES));
    });
  }
  test("over the unpacked-size limit is read as it is", async () => {
    const r = await load(GZIP, gzipSync(tar(FILES)), { ...LIMITS, maxUnpacked: 1000 });
    expect(isGzip(r.head)).toBe(true);
    expect(r.read).toEqual(Object.values(FILES));
  });
  test("whose unpacked copy would list something else is read as it is", async () => {
    // A decoder that loses the second file.
    const short = () => {
      let left = 1024;
      return new Transform({
        transform: (chunk: Buffer, _e, done) => {
          const keep = chunk.subarray(0, Math.max(0, left));
          left -= chunk.length;
          done(null, keep);
        },
      });
    };
    const r = await load(GZIP, gzipSync(tar(FILES)), LIMITS, (s) => (s.decoders.gzip = () => gunzipThen(short())));
    expect(isGzip(r.head)).toBe(true);
    expect(r.read).toEqual(Object.values(FILES));
  });
  // bsdtar reads a ZIP one way from a stream and another from a file (local headers, then the central directory), so only a tar gets a copy.
  test("that is not a tar inside is read as it is", async () => {
    const zip = storedZip(FILES);
    const r = await load(GZIP, gzipSync(zip));
    expect(isGzip(r.head)).toBe(true);
    expect(r.read).toEqual(Object.values(FILES));
  });
  // zlib refuses what bsdtar reads past; the layer is then read as before.
  test("with junk after its gzip member is read as it is", async () => {
    const r = await load(GZIP, Buffer.concat([gzipSync(tar(FILES)), Buffer.from("junkjunk")]));
    expect(isGzip(r.head)).toBe(true);
    expect(r.read).toEqual(Object.values(FILES));
  });
  // Two gzip members: a decoder that stops after the first would see one file.
  test("in several gzip members reads every file", async () => {
    const t = tar(FILES);
    const r = await load(GZIP, Buffer.concat([gzipSync(t.subarray(0, 1024)), gzipSync(t.subarray(1024))]));
    expect(r.read).toEqual(Object.values(FILES));
  });
});
