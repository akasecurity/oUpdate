// The verdict on a vendor build of Claude Code: its signed manifest, the pinned key, the npm publish time and advisories.
// Fixtures are the vendor's published 2.1.357 manifest, signature and public key; the other keys are made here.
import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyDetached } from "../src/vendor/pgp.ts";
import { claudeCodeVerdict, linuxEntry, VENDOR_FINGERPRINT, vendorMain, type VendorDeps } from "../src/vendor/claude-code.ts";

const FIX = `${import.meta.dir}/fixtures/claude-code-2.1.357`;
const KEY = readFileSync(`${FIX}/claude-code.asc`);
const MANIFEST = readFileSync(`${FIX}/manifest.json`);
const SIG = readFileSync(`${FIX}/manifest.json.sig`);
const NOW = new Date("2026-12-26T12:00:00Z");

// ---- a small OpenPGP writer, for keys and signatures the vendor never made
const u16 = (n: number) => Buffer.from([n >> 8, n & 255]);
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const mpi = (b: Buffer) => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; const v = b.subarray(i); return Buffer.concat([u16((v.length - 1) * 8 + (32 - Math.clz32(v[0]!))), v]); };
const packet = (tag: number, body: Buffer) => Buffer.concat([Buffer.from([0xc0 | tag, 255]), u32(body.length), body]);
const sub = (type: number, body: Buffer, critical = false) => Buffer.concat([Buffer.from([body.length + 1, type | (critical ? 0x80 : 0)]), body]);
const armor = (kind: string, b: Buffer) => Buffer.from(`-----BEGIN PGP ${kind}-----\n\n${b.toString("base64")}\n=abcd\n-----END PGP ${kind}-----\n`);
const CREATED = Math.floor(Date.parse("2026-01-01T00:00:00Z") / 1000);
function makeKey(o: { revoked?: boolean; expiresAfter?: number } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" });
  const body = Buffer.concat([Buffer.from([4]), u32(CREATED), Buffer.from([1]), mpi(Buffer.from(jwk.n!, "base64url")), mpi(Buffer.from(jwk.e!, "base64url"))]);
  const fingerprint = createHash("sha1").update(Buffer.concat([Buffer.from([0x99]), u16(body.length), body])).digest("hex").toUpperCase();
  const extra: Buffer[] = [];
  if (o.revoked) extra.push(packet(2, sigBody(privateKey, Buffer.from("x"), { type: 0x20 })));
  if (o.expiresAfter !== undefined) extra.push(packet(2, sigBody(privateKey, Buffer.from("x"), { type: 0x13, hashed: [sub(9, u32(o.expiresAfter))] })));
  return { privateKey, fingerprint, armored: armor("PUBLIC KEY BLOCK", Buffer.concat([packet(6, body), ...extra])) };
}
function sigBody(key: KeyObject, data: Buffer, o: { type?: number; hashed?: Buffer[]; hash?: [number, string] } = {}) {
  const [hashId, hashName] = o.hash ?? [8, "sha256"];
  const hashed = Buffer.concat([sub(2, u32(CREATED)), ...(o.hashed ?? [])]);
  const head = Buffer.concat([Buffer.from([4, o.type ?? 0, 1, hashId]), u16(hashed.length), hashed]);
  const signed = Buffer.concat([data, head, Buffer.from([4, 0xff]), u32(head.length)]);
  const s = sign(hashName, signed, key);
  return Buffer.concat([head, u16(0), createHash(hashName).update(signed).digest().subarray(0, 2), mpi(s)]);
}
const detached = (key: KeyObject, data: Buffer, o: Parameters<typeof sigBody>[2] = {}) => armor("SIGNATURE", packet(2, sigBody(key, data, o)));

describe("verifyDetached", () => {
  const verify = (a: Partial<{ data: Buffer; signature: Buffer; key: Buffer; fingerprint: string; now: Date }> = {}) =>
    verifyDetached({ data: MANIFEST, signature: SIG, key: KEY, fingerprint: VENDOR_FINGERPRINT, now: NOW, ...a });

  test("the pinned fingerprint is the vendor's published one", () => {
    expect(VENDOR_FINGERPRINT).toBe("31DD DE24 DDFA B679 F42D 7BD2 BAA9 29FF 1A7E CACE".replaceAll(" ", ""));
  });
  test("the vendor's 2.1.357 manifest verifies under it", () => {
    expect(() => verify()).not.toThrow();
  });
  test("one changed byte of the manifest does not", () => {
    const data = Buffer.from(MANIFEST);
    data[data.indexOf("13a0a73b")] = "2".charCodeAt(0);
    expect(() => verify({ data })).toThrow("does not match");
  });
  test("a key with another fingerprint is refused, whatever it signed", () => {
    const other = makeKey();
    expect(() => verify({ key: other.armored, signature: detached(other.privateKey, MANIFEST) })).toThrow("fingerprint");
  });
  test("a signature by another key under the pinned key does not verify", () => {
    expect(() => verify({ signature: detached(makeKey().privateKey, MANIFEST) })).toThrow("does not match");
  });
  test("our own writer's key and signature verify, so the refusals below are not the writer's fault", () => {
    const k = makeKey();
    expect(() => verify({ key: k.armored, fingerprint: k.fingerprint, signature: detached(k.privateKey, MANIFEST) })).not.toThrow();
  });
  for (const [name, key, opts, why] of [
    ["a revoked key", { revoked: true }, {}, "revocation"],
    ["an expired key", { expiresAfter: 3600 }, {}, "key expired"],
    ["an expired signature", {}, { hashed: [sub(3, u32(3600))] }, "signature expired"],
    ["a critical subpacket it does not know", {}, { hashed: [sub(100, Buffer.from([1]), true)] }, "critical"],
    ["a text-mode signature", {}, { type: 1 }, "binary"],
    ["a SHA-1 signature", {}, { hash: [2, "sha1"] }, "SHA-2"],
    ["a SHA-224 signature", {}, { hash: [11, "sha224"] }, "SHA-2"],
  ] as const) {
    test(`${name} is refused`, () => {
      const k = makeKey(key);
      expect(() => verify({ key: k.armored, fingerprint: k.fingerprint, signature: detached(k.privateKey, MANIFEST, opts as Parameters<typeof sigBody>[2]) })).toThrow(why);
    });
  }
  test("two signature packets in one armor are refused", () => {
    const k = makeKey();
    const one = packet(2, sigBody(k.privateKey, MANIFEST));
    expect(() => verify({ key: k.armored, fingerprint: k.fingerprint, signature: armor("SIGNATURE", Buffer.concat([one, one])) })).toThrow("one signature");
  });
  for (const [name, a] of [
    ["an empty signature", { signature: Buffer.alloc(0) }],
    ["a signature that is not armored", { signature: Buffer.from("not a signature") }],
    ["two signatures", { signature: Buffer.concat([SIG, SIG]) }],
    ["a cut signature", { signature: armor("SIGNATURE", Buffer.from([0xc2, 255, 0, 0, 1, 0, 4])) }],
    ["a key that is a web page", { key: Buffer.from("<html>not found</html>") }],
  ] as const) {
    test(`${name} is refused`, () => {
      expect(() => verify(a)).toThrow();
    });
  }
});

// The signed manifest's own checks: no test can sign for the pinned key, so they are tried on the bytes.
describe("linuxEntry", () => {
  const good = { binary: "claude", checksum: "a".repeat(64), size: 1 };
  const read = (entry: object, version = "2.1.357") => linuxEntry(Buffer.from(JSON.stringify({ version, platforms: { "linux-x64": entry } })), "2.1.357");
  test("takes the hash and size of a whole entry", () => {
    expect(read(good)).toEqual({ sha256: "a".repeat(64), size: 1 });
  });
  for (const [name, entry] of [
    ["another binary name", { ...good, binary: "claude.exe" }],
    ["a short checksum", { ...good, checksum: "a".repeat(63) }],
    ["a checksum with other characters", { ...good, checksum: "g".repeat(64) }],
    ["a checksum with a newline after it", { ...good, checksum: `${"a".repeat(64)}\n` }],
    ["a size of zero", { ...good, size: 0 }],
    ["a negative size", { ...good, size: -1 }],
    ["a fractional size", { ...good, size: 1.5 }],
    ["a size as text", { ...good, size: "1" }],
  ] as const) {
    test(`refuses ${name}`, () => {
      expect(() => read(entry)).toThrow("no usable linux-x64 entry");
    });
  }
  test("refuses a manifest of another version, and one that is null", () => {
    expect(() => read(good, "2.1.356")).toThrow("names version");
    expect(() => linuxEntry(Buffer.from("null"), "2.1.357")).toThrow("names version");
  });
});

const BASE = "https://downloads.claude.ai";
const published = "2026-12-23T02:55:03.622Z";
function deps(o: { files?: Record<string, Buffer | number>; packument?: unknown; advisories?: unknown[] | "down"; now?: Date; seen?: string[] } = {}): VendorDeps {
  const files: Record<string, Buffer | number> = {
    [`${BASE}/claude-code-releases/2.1.357/manifest.json`]: MANIFEST,
    [`${BASE}/claude-code-releases/2.1.357/manifest.json.sig`]: SIG,
    ...o.files,
  };
  return {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      o.seen?.push(url);
      expect(init?.redirect).toBe("error");
      if (url === "https://registry.npmjs.org/@anthropic-ai%2fclaude-code") return Response.json(o.packument ?? { time: { "2.1.357": published }, versions: { "2.1.357": {} } });
      const f = files[url];
      return f === undefined || typeof f === "number" ? new Response("no", { status: typeof f === "number" ? f : 404 }) : new Response(new Uint8Array(f));
    }) as typeof fetch,
    advisories: {
      query: async () => {
        if (o.advisories === "down") throw new Error("osv 503 for querybatch");
        return (o.advisories ?? []) as never;
      },
    },
    now: o.now ?? NOW,
  };
}

describe("claudeCodeVerdict", () => {
  // The vendor's host is not trusted for length either: reading stops at the limit instead of after the last byte.
  test("a body over the size limit is HOLD, and stops being read at the limit", async () => {
    let sent = 0, cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull: (c) => (sent >= 50_000_000 ? c.close() : (sent += 100_000, c.enqueue(new Uint8Array(100_000)))),
      cancel: () => void (cancelled = true),
    });
    const d = deps();
    const f = d.fetch;
    d.fetch = (async (url: string, init?: RequestInit) => (String(url).endsWith("/manifest.json") ? new Response(body) : f(url, init))) as typeof fetch;
    const v = await claudeCodeVerdict({ version: "2.1.357", cooldownDays: 2 }, d);
    expect(v.decision).toBe("HOLD");
    expect(v.reasons.join()).toContain("more than 1000000 bytes");
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThan(3_000_000);
  });
  test("the published 2.1.357 linux-x64 build lands, with the URL and the hash the manifest signs", async () => {
    expect(await claudeCodeVerdict({ version: "2.1.357", cooldownDays: 2 }, deps())).toEqual({
      schema: 1,
      product: "claude-code",
      platform: "linux-x64",
      version: "2.1.357",
      decision: "LAND",
      reasons: [],
      checkedAt: NOW.toISOString(),
      publishedAt: published,
      url: `${BASE}/claude-code-releases/2.1.357/linux-x64/claude`,
      sha256: "13a0a73b1ffac5dd027d6ae91715fe2d23f5c64d6a48ddf70b7012f9ece5dc62",
      size: 326443696,
      signedBy: VENDOR_FINGERPRINT,
      manifestSha256: createHash("sha256").update(MANIFEST).digest("hex"),
    });
  });

  const held = async (d: VendorDeps, why: string, version = "2.1.357", cooldownDays = 2) => {
    const v = await claudeCodeVerdict({ version, cooldownDays }, d);
    expect(v.decision).toBe("HOLD");
    expect(v.reasons.join("; ")).toContain(why);
    // A held answer names nothing a build could download.
    expect([v.url, v.sha256, v.size]).toEqual([undefined, undefined, undefined]);
  };
  const tampered = Buffer.from(MANIFEST.toString().replace("2.1.357", "2.1.358"));
  const at = (v: string) => `${BASE}/claude-code-releases/${v}`;

  test("younger than the cooldown, from the npm publish time and not the build date", async () => {
    await held(deps({ now: new Date("2026-12-25T02:54:00Z") }), "cooldown");
  });
  test("no publish time on npm", () => held(deps({ packument: { time: {}, versions: { "2.1.357": {} } } }), "publish time unknown"));
  test("a version npm no longer lists", () => held(deps({ packument: { time: { "2.1.357": published }, versions: {} } }), "not on npm"));
  test("a version npm marks deprecated", () => held(deps({ packument: { time: { "2.1.357": published }, versions: { "2.1.357": { deprecated: "do not use" } } } }), "deprecated"));
  test("an advisory on the version", () => held(deps({ advisories: [{ id: "GHSA-test", severity: "low" }] }), "GHSA-test"));
  test("an advisory feed that cannot answer", () => held(deps({ advisories: "down" }), "advisory check failed"));
  for (const [name, path] of [["manifest", `${at("2.1.357")}/manifest.json`], ["signature", `${at("2.1.357")}/manifest.json.sig`]] as const) {
    test(`a ${name} that cannot be fetched`, () => held(deps({ files: { [path]: 404 } }), "404"));
  }
  // The key is the one oUpdate carries: the vendor's download address has no say in who signed.
  test("no key is fetched: only the manifest and its signature come from the vendor", async () => {
    const seen: string[] = [];
    expect((await claudeCodeVerdict({ version: "2.1.357", cooldownDays: 2 }, deps({ seen }))).decision).toBe("LAND");
    expect(seen.filter((u) => u.startsWith(BASE)).sort()).toEqual([`${at("2.1.357")}/manifest.json`, `${at("2.1.357")}/manifest.json.sig`]);
  });
  test("a changed vendor key is HOLD, even when the vendor serves it as its key", async () => {
    const k = makeKey();
    await held(deps({ files: { [`${BASE}/keys/claude-code.asc`]: k.armored, [`${at("2.1.357")}/manifest.json.sig`]: detached(k.privateKey, MANIFEST) } }), "does not match");
  });
  test("a manifest that is not the signed one", () => held(deps({ files: { [`${at("2.1.357")}/manifest.json`]: tampered } }), "does not match"));
  test("a signed manifest of another version than the one asked", async () => {
    const d = deps({ files: { [`${at("2.1.360")}/manifest.json`]: MANIFEST, [`${at("2.1.360")}/manifest.json.sig`]: SIG }, packument: { time: { "2.1.360": published }, versions: { "2.1.360": {} } } });
    await held(d, "names version", "2.1.360");
  });
  for (const version of ["2.1.88", "latest", "2.1.357-beta.1", "2.1.357/../2.1.356", ""]) {
    test(`an asked version ${JSON.stringify(version)} is refused before anything is fetched`, async () => {
      const seen: string[] = [];
      await held(deps({ seen }), "version", version);
      expect(seen).toEqual([]);
    });
  }
});

describe("oupdate vendor claude-code", () => {
  const run = async (args: string[], d: VendorDeps = deps()) => {
    const out: string[] = [];
    const rc = await vendorMain(args, { ...d, out: (l) => out.push(l) });
    return { rc, out };
  };
  test("LAND is exit 0 with one JSON line, the same in --json FILE", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vendor-"));
    const r = await run(["claude-code", "2.1.357", "--json", join(dir, "v.json")]);
    expect(r.rc).toBe(0);
    expect(r.out).toHaveLength(1);
    expect(JSON.parse(r.out[0]!)).toMatchObject({ decision: "LAND", version: "2.1.357" });
    expect(readFileSync(join(dir, "v.json"), "utf8")).toBe(`${r.out[0]}\n`);
    rmSync(dir, { recursive: true, force: true });
  });
  test("HOLD is exit 1, and a LAND left in the file from an earlier run is gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vendor-"));
    const file = join(dir, "v.json");
    writeFileSync(file, '{"decision":"LAND"}\n');
    const r = await run(["claude-code", "2.1.357", "--json", file], deps({ advisories: "down" }));
    expect(r.rc).toBe(1);
    expect(JSON.parse(readFileSync(file, "utf8")).decision).toBe("HOLD");
    rmSync(dir, { recursive: true, force: true });
  });
  // A blank or odd value must not read as zero days.
  for (const value of [" ", "", "  2", "2 ", "1e1", "0x2", ".5", "2.", "+2", "Infinity"]) {
    test(`--cooldown-days ${JSON.stringify(value)} is a usage error`, async () => {
      expect((await run(["claude-code", "2.1.357", "--cooldown-days", value])).rc).toBe(2);
    });
  }
  test("--cooldown-days takes a whole or decimal number of days", async () => {
    for (const value of ["0", "2", "1.5"]) expect((await run(["claude-code", "2.1.357", "--cooldown-days", value])).rc).toBe(0);
  });
  test("--json twice is a usage error, and neither file keeps an older answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vendor-"));
    const [a, b] = [join(dir, "a.json"), join(dir, "b.json")];
    for (const f of [a, b]) writeFileSync(f, '{"decision":"LAND"}\n');
    const r = await run(["claude-code", "2.1.357", "--json", a, "--json", b]);
    expect(r.rc).toBe(2);
    expect([existsSync(a), existsSync(b)]).toEqual([false, false]);
    rmSync(dir, { recursive: true, force: true });
  });
  // A command that is wrong may hold a word that only looks like the answer file: nothing is removed for it.
  for (const [name, args] of [
    ["an empty variable after --json", (f: string) => ["--json", "--json", f]],
    ["--json taking the product word", (f: string) => ["--json", f, "2.1.357"]],
    ["a value of --cooldown-days that reads like --json", (f: string) => ["claude-code", "2.1.357", "--cooldown-days", "--json", f]],
    ["a repeated --json beside another fault", (f: string) => ["--json", f, "--json", f, "codex", "1.0.0"]],
    ["an option it does not know", (f: string) => ["claude-code", "2.1.357", "--json", f, "--fingerprint", "x"]],
    ["--json followed by an option", (f: string) => ["claude-code", "2.1.357", "--json", "--cooldown-days", "--json", f]],
  ] as const) {
    test(`a usage error from ${name} removes no file`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "vendor-"));
      const f = join(dir, "claude-code");
      writeFileSync(f, "kept\n");
      expect((await run([...args(f)])).rc).toBe(2);
      expect(existsSync(f)).toBe(true);
      rmSync(dir, { recursive: true, force: true });
    });
  }
  test("a --json that cannot be removed does not keep the next one's older answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vendor-"));
    const b = join(dir, "b.json");
    writeFileSync(b, '{"decision":"LAND"}\n');
    await expect(run(["claude-code", "2.1.357", "--json", dir, "--json", b])).rejects.toThrow();
    expect(existsSync(b)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
  for (const args of [[], ["claude-code"], ["codex", "1.0.0"], ["claude-code", "2.1.357", "--cooldown-days", "-1"], ["claude-code", "2.1.357", "--fingerprint", "x"], ["claude-code", "2.1.357", "extra"]]) {
    test(`${JSON.stringify(args)} is a usage error: exit 2, and nothing is removed`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "vendor-"));
      const file = join(dir, "v.json");
      writeFileSync(file, '{"decision":"LAND"}\n');
      expect((await run([...args, "--json", file])).rc).toBe(2);
      expect(existsSync(file)).toBe(true);
      rmSync(dir, { recursive: true, force: true });
    });
  }
});
