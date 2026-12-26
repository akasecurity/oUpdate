// `oupdate vendor claude-code <version>`: may an image build take the vendor's linux-x64 binary of this version?
// The answer is LAND only when the vendor's manifest is signed by the pinned key, names the asked version, the
// version is old enough on npm and no advisory names it. Everything missing or unreadable is HOLD.
import { createHash } from "node:crypto";
import { readFileSync, rmSync, renameSync, writeFileSync } from "node:fs";
import type { AdvisoryFeed } from "../adapters/advisory/osv.ts";
import { fetchIdle } from "../adapters/http.ts";
import { cooldownVerdict } from "../cooldown.ts";
import { verifyDetached } from "./pgp.ts";

/**
 * The vendor's release signing key: its fingerprint here and the key itself beside this file (claude-code.asc). It is never fetched at check
 * time and no option changes it. A vendor that signs with another key gets HOLD; the pin is not updated from anything the check reads.
 */
export const VENDOR_FINGERPRINT = "31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE";
const KEY_FILE = `${import.meta.dir}/claude-code.asc`;
const BASE = "https://downloads.claude.ai";
const PACKAGE = "@anthropic-ai/claude-code";
const PACKUMENT = `https://registry.npmjs.org/${PACKAGE.replace("/", "%2f")}`;
/** The first release whose manifest is signed. */
const FIRST_SIGNED = "2.1.89";
const MAX_SMALL = 1_000_000;
const MAX_PACKUMENT = 100_000_000;

export interface VendorDeps {
  fetch: typeof fetch;
  advisories: AdvisoryFeed;
  now: Date;
}

export interface VendorVerdict {
  schema: 1;
  product: "claude-code";
  platform: "linux-x64";
  version: string;
  decision: "LAND" | "HOLD";
  /** Why it is held; empty on LAND. */
  reasons: string[];
  checkedAt: string;
  /** When npm published the version. */
  publishedAt?: string;
  // Only on LAND: a held answer names nothing to download.
  url?: string;
  sha256?: string;
  size?: number;
  signedBy?: string;
  manifestSha256?: string;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function get(f: typeof fetch, url: string, max: number): Promise<Buffer> {
  // A redirect is an error: what is verified and named is what this address served.
  const r = await fetchIdle(f, url, { redirect: "error" });
  if (!r.ok) {
    await r.body?.cancel().catch(() => {});
    throw new Error(`GET ${url}: ${r.status}`);
  }
  // Counted as it arrives: the throw leaves the loop, which cancels the rest of the body.
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of (r.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.length;
    if (total > max) throw new Error(`GET ${url}: more than ${max} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The linux-x64 hash and size from manifest bytes whose signature was checked; throws unless it is all there and for `version`. */
export function linuxEntry(manifest: Buffer, version: string): { sha256: string; size: number } {
  const m = JSON.parse(manifest.toString("utf8")) as { version?: unknown; platforms?: Record<string, { binary?: unknown; checksum?: unknown; size?: unknown } | undefined> } | null;
  if (m?.version !== version) throw new Error(`the signed manifest names version ${JSON.stringify(m?.version)}, not ${version}`);
  const p = m.platforms?.["linux-x64"];
  if (p?.binary !== "claude" || typeof p.checksum !== "string" || !/^[0-9a-f]{64}$/.test(p.checksum) || !Number.isSafeInteger(p.size) || (p.size as number) <= 0) {
    throw new Error("the signed manifest has no usable linux-x64 entry");
  }
  return { sha256: p.checksum, size: p.size as number };
}

export async function claudeCodeVerdict(a: { version: string; cooldownDays: number }, d: VendorDeps): Promise<VendorVerdict> {
  const out: VendorVerdict = { schema: 1, product: "claude-code", platform: "linux-x64", version: a.version, decision: "HOLD", reasons: [], checkedAt: d.now.toISOString() };
  if (!/^(0|[1-9]\d{0,5})(\.(0|[1-9]\d{0,5})){2}$/.test(a.version) || Bun.semver.order(a.version, FIRST_SIGNED) < 0) {
    out.reasons.push(`not a release version from ${FIRST_SIGNED} on (the first signed one)`);
    return out;
  }
  const dir = `${BASE}/claude-code-releases/${a.version}`;

  // The signed manifest first; each of the other checks runs whatever this one says, so one answer names every reason.
  let signed: { sha256: string; size: number; manifestSha256: string } | undefined;
  try {
    const key = readFileSync(KEY_FILE);
    const [manifest, signature] = await Promise.all([
      get(d.fetch, `${dir}/manifest.json`, MAX_SMALL),
      get(d.fetch, `${dir}/manifest.json.sig`, MAX_SMALL),
    ]);
    verifyDetached({ data: manifest, signature, key, fingerprint: VENDOR_FINGERPRINT, now: d.now });
    signed = { ...linuxEntry(manifest, a.version), manifestSha256: createHash("sha256").update(manifest).digest("hex") };
  } catch (e) {
    out.reasons.push(`signed manifest: ${message(e)}`);
  }

  try {
    const doc = JSON.parse((await get(d.fetch, PACKUMENT, MAX_PACKUMENT)).toString("utf8")) as { time?: Record<string, unknown>; versions?: Record<string, { deprecated?: unknown } | undefined> };
    const v = doc.versions?.[a.version];
    if (!v) out.reasons.push(`${PACKAGE}@${a.version} is not on npm`);
    else if (v.deprecated) out.reasons.push(`${PACKAGE}@${a.version} is marked deprecated on npm`);
    const t = doc.time?.[a.version];
    const publishedAt = typeof t === "string" && !Number.isNaN(Date.parse(t)) ? new Date(t) : undefined;
    if (publishedAt) out.publishedAt = publishedAt.toISOString();
    const age = cooldownVerdict({ publishedAt, now: d.now, days: a.cooldownDays, advisoryFix: false });
    if (!age.eligible) out.reasons.push(`cooldown: ${age.reason.replace(/^held: /, "")}`);
  } catch (e) {
    out.reasons.push(`npm publish time unknown: ${message(e)}`);
  }

  try {
    const found = await d.advisories.query([{ ecosystem: "npm", name: PACKAGE, version: a.version }]);
    if (found.length) out.reasons.push(`advisory: ${found.map((f) => `${f.id} (${f.severity})`).join(", ")}`);
  } catch (e) {
    out.reasons.push(`advisory check failed: ${message(e)}`);
  }

  if (signed && !out.reasons.length) {
    out.decision = "LAND";
    Object.assign(out, { url: `${dir}/linux-x64/claude`, sha256: signed.sha256, size: signed.size, signedBy: VENDOR_FINGERPRINT, manifestSha256: signed.manifestSha256 });
  }
  return out;
}

export const VENDOR_USAGE = "usage: oupdate vendor claude-code <version> [--cooldown-days N] [--json FILE]";

/** Exit 0: LAND. 1: HOLD. 2: a usage error. The one JSON line on stdout is the answer, and `--json FILE` holds the same. */
export async function vendorMain(argv: string[], d: VendorDeps & { out: (line: string) => void }): Promise<number> {
  const files: string[] = [];
  const pos: string[] = [];
  let cooldownDays = 2;
  let wrong = false;
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i]!;
    if (x === "--json") {
      const v = argv[++i];
      if (!v || v.startsWith("-")) wrong = true;
      else files.push(v);
    } else if (x === "--cooldown-days") {
      const v = argv[++i];
      cooldownDays = Number(v);
      // Digits only: a blank value from an unset variable in a build script must not turn the cooldown off.
      if (!v || !/^\d+(\.\d+)?$/.test(v) || !Number.isFinite(cooldownDays)) wrong = true;
    } else if (x.startsWith("-")) wrong = true;
    else pos.push(x);
  }
  const usage = () => (d.out(VENDOR_USAGE), 2);
  // In a wrong command a word that looks like the answer file may be something else, so no file is touched.
  if (wrong || pos.length !== 2 || pos[0] !== "claude-code") return usage();
  // An answer left by an earlier run must never be read as this one's. Every file named is tried, then the first failure thrown.
  const failed: unknown[] = [];
  for (const f of files) {
    try {
      rmSync(f, { force: true });
    } catch (e) {
      failed.push(e);
    }
  }
  if (failed.length) throw failed[0];
  // Two answer files is a usage error too, but both are named as answers, so both were cleared above.
  if (files.length > 1) return usage();
  const file = files[0];
  const line = JSON.stringify(await claudeCodeVerdict({ version: pos[1]!, cooldownDays }, d));
  if (file) {
    writeFileSync(`${file}.tmp`, `${line}\n`);
    renameSync(`${file}.tmp`, file);
  }
  d.out(line);
  return (JSON.parse(line) as VendorVerdict).decision === "LAND" ? 0 : 1;
}
