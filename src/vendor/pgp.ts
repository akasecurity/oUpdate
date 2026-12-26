// A detached OpenPGP signature checked against one pinned key, and nothing more: a version 4 RSA primary key, one
// armored version 4 binary-document signature. Anything else, and anything that cannot be read, throws.
import { createHash, createPublicKey, verify } from "node:crypto";

const HASHES: Record<number, string> = { 8: "sha256", 9: "sha384", 10: "sha512" };
// Subpackets whose meaning is handled or changes nothing here: created, signature expiry, key expiry, issuer, key flags, issuer fingerprint.
const KNOWN = new Set([2, 3, 9, 16, 27, 33]);

const fail = (why: string): never => {
  throw new Error(why);
};

class Reader {
  at = 0;
  constructor(readonly b: Buffer) {}
  take(n: number): Buffer {
    if (n < 0 || this.at + n > this.b.length) fail("OpenPGP data is cut short");
    return this.b.subarray(this.at, (this.at += n));
  }
  u8() { return this.take(1)[0]!; }
  u16() { return this.take(2).readUInt16BE(); }
  u32() { return this.take(4).readUInt32BE(); }
  mpi() { return this.take((this.u16() + 7) >> 3); }
  get left() { return this.b.length - this.at; }
}

function dearmor(text: Buffer, kind: "PUBLIC KEY BLOCK" | "SIGNATURE"): Buffer {
  const lines = text.toString("latin1").split(/\r?\n/);
  const begin = `-----BEGIN PGP ${kind}-----`, end = `-----END PGP ${kind}-----`;
  const from = lines.indexOf(begin), to = lines.indexOf(end);
  if (from !== 0 || to < 0 || lines.slice(to + 1).some((l) => l !== "")) fail(`not one armored PGP ${kind.toLowerCase()}`);
  const body = lines.slice(from + 1, to);
  const blank = body.indexOf("");
  if (blank < 0) fail("the armor has no header end");
  const b64 = body.slice(blank + 1).filter((l) => !l.startsWith("=")).join("");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) fail("the armor is not base64");
  return Buffer.from(b64, "base64");
}

function packets(data: Buffer): { tag: number; body: Buffer }[] {
  const r = new Reader(data);
  const out: { tag: number; body: Buffer }[] = [];
  while (r.left) {
    const h = r.u8();
    if (!(h & 0x80)) fail("not an OpenPGP packet");
    let tag: number, len: number;
    if (h & 0x40) {
      tag = h & 0x3f;
      const a = r.u8();
      len = a < 192 ? a : a < 224 ? ((a - 192) << 8) + r.u8() + 192 : a === 255 ? r.u32() : fail("a packet in parts");
    } else {
      tag = (h >> 2) & 0x0f;
      const t = h & 3;
      len = t === 0 ? r.u8() : t === 1 ? r.u16() : t === 2 ? r.u32() : fail("a packet of no stated length");
    }
    out.push({ tag, body: r.take(len) });
  }
  return out;
}

function subpackets(data: Buffer): { type: number; critical: boolean; body: Buffer }[] {
  const r = new Reader(data);
  const out: { type: number; critical: boolean; body: Buffer }[] = [];
  while (r.left) {
    const a = r.u8();
    const len = a < 192 ? a : a < 255 ? ((a - 192) << 8) + r.u8() + 192 : r.u32();
    const p = r.take(len);
    if (!p.length) fail("an empty signature subpacket");
    out.push({ type: p[0]! & 0x7f, critical: !!(p[0]! & 0x80), body: p.subarray(1) });
  }
  return out;
}

function signature(body: Buffer) {
  const r = new Reader(body);
  if (r.u8() !== 4) fail("not a version 4 signature");
  const type = r.u8(), algo = r.u8(), hash = r.u8();
  const hashed = subpackets(r.take(r.u16()));
  const signedPart = body.subarray(0, r.at);
  r.take(r.u16());
  r.take(2);
  const value = r.mpi();
  const u32 = (t: number) => hashed.find((s) => s.type === t)?.body.readUInt32BE();
  return { type, algo, hash, hashed, signedPart, value, created: u32(2), expires: u32(3), keyExpires: u32(9) };
}

/** Throws unless `signature` is a binary-document signature over `data` by the key whose fingerprint is `fingerprint`, neither expired nor revoked. */
export function verifyDetached(a: { data: Uint8Array; signature: Uint8Array; key: Uint8Array; fingerprint: string; now: Date }): void {
  const now = Math.floor(a.now.getTime() / 1000);
  const keyPackets = packets(dearmor(Buffer.from(a.key), "PUBLIC KEY BLOCK"));
  const primary = keyPackets[0];
  if (primary?.tag !== 6 || keyPackets.filter((p) => p.tag === 6).length !== 1) fail("the key file does not hold one public key");
  const k = new Reader(primary!.body);
  if (k.u8() !== 4) fail("not a version 4 key");
  const keyCreated = k.u32();
  if (k.u8() !== 1) fail("not an RSA key");
  const n = k.mpi(), e = k.mpi();
  const length = Buffer.alloc(2);
  length.writeUInt16BE(primary!.body.length);
  const got = createHash("sha1").update(Buffer.from([0x99])).update(length).update(primary!.body).digest("hex").toUpperCase();
  if (got !== a.fingerprint) fail(`the key's fingerprint is ${got}, not the pinned ${a.fingerprint}`);

  // What the key file says about the key itself is taken at its word only toward refusing: a revocation or a lapsed expiry holds.
  const certs = keyPackets.filter((p) => p.tag === 2).map((p) => signature(p.body));
  if (certs.some((c) => c.type === 0x20 || c.type === 0x28)) fail("the key file holds a revocation");
  const own = certs.filter((c) => (c.type >= 0x10 && c.type <= 0x13) || c.type === 0x1f).sort((x, y) => (y.created ?? 0) - (x.created ?? 0))[0];
  if (own?.keyExpires && keyCreated + own.keyExpires <= now) fail("the pinned key expired");

  const sigPackets = packets(dearmor(Buffer.from(a.signature), "SIGNATURE"));
  if (sigPackets.length !== 1 || sigPackets[0]!.tag !== 2) fail("the signature file does not hold one signature");
  const s = signature(sigPackets[0]!.body);
  if (s.type !== 0) fail("not a signature over a binary document");
  if (s.algo !== 1 || !HASHES[s.hash]) fail("not an RSA signature with a SHA-2 hash");
  const unknown = s.hashed.find((p) => p.critical && !KNOWN.has(p.type));
  if (unknown) fail(`the signature has a critical subpacket this check does not know (${unknown.type})`);
  if (s.created === undefined) fail("the signature has no creation time");
  if (s.expires && s.created! + s.expires <= now) fail("the signature expired");

  const trailer = Buffer.alloc(6, 0);
  trailer[0] = 4;
  trailer[1] = 0xff;
  trailer.writeUInt32BE(s.signedPart.length, 2);
  const signed = Buffer.concat([a.data, s.signedPart, trailer]);
  const publicKey = createPublicKey({ key: { kty: "RSA", n: n.toString("base64url"), e: e.toString("base64url") }, format: "jwk" });
  if (s.value.length > n.length) fail("the signature does not match");
  // An MPI drops leading zero bytes; RSA wants the modulus's length.
  const value = Buffer.concat([Buffer.alloc(n.length - s.value.length), s.value]);
  if (!verify(HASHES[s.hash]!, signed, publicKey, value)) fail("the signature does not match");
}
