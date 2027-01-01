#!/usr/bin/env bun
// oupdate CLI. Subcommands: review (one package update), status (--json: what the last real run left, read only; --refresh --config FILE: rewrite that file from the records on this computer), web (the same as a page on 127.0.0.1, read only), waive (recorded acceptance of a held binary), image (one container image repin), gate (forge PRs), host (report-only shadow of the previous updater, --apply, or --launchd-plist), targets (OS targets: --apply [--dry-run] --config FILE; parity --record … --script-log … --date … --ledger …).

import { homedir } from "node:os";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname, tmpdir } from "node:os";
import { readArtifact, normalizePaths, mergeArtifactPair, mergeUnpairedNotes } from "./artifact.ts";
import { normalizeVersion } from "./pep440.ts";
import { cachedReviewer, forgetEntries, FORGET_USAGE, markStoreAnswer, recordResult, reviewerFingerprint, rollupHolds, storeEntries, verdictDirOutsideRepo, type CachedReviewer } from "./verdict-store.ts";
import { reviewUpdate, stripTerminal, LAYERS, type LayerName, type LayerVerdict, type ReviewResult } from "./review.ts";
import type { Ecosystem, FileMap } from "./prepass.ts";
import type { ArtifactFile, Registry } from "./adapters/ecosystem/types.ts";
import { npmRegistry } from "./adapters/ecosystem/npm.ts";
import { pypiRegistry } from "./adapters/ecosystem/pypi.ts";
import { osvFeed } from "./adapters/advisory/osv.ts";
import { vendorMain } from "./vendor/claude-code.ts";
import { parseReviewerSpec, makeReviewer, type ReviewerSpec } from "./adapters/reviewer/spec.ts";
import { parseScannerSpec, makeScanner, type ScannerSpec } from "./adapters/scanner/spec.ts";
import { giteaForge } from "./adapters/forge/gitea.ts";
import { githubForge } from "./adapters/forge/github.ts";
import type { Forge } from "./adapters/forge/types.ts";
import { BOT_LOGINS, PRIVATE_REGISTRY_DEFAULT, PRIVATE_REGISTRY_POLICIES, gateExitCode, gatePendingLine, heldLines, runGate, type PrivateRegistryPolicy } from "./gate.ts";
import { lockKind } from "./lockfile/index.ts";
import type { LockedFile } from "./lockfile/types.ts";
import { failureTail, maskSecrets } from "./apply/failure-tail.ts";
import { parseHostCommand, hostMain, applyMain, ownerWaiterMain, readinessMain, sweepReadMain, pluginInventoryMain, skillsInventoryMain, cruftMain, outcomeMain, firewallGrantMain, osUpdateGrantMain, modelsMain, localLines, ConfigReadError, ConfigMistake } from "./host/cli.ts";
import { launchdPlist } from "./host/launchd.ts";
import { killLive, killNow, realExec } from "./apply/exec.ts";
import { SIGHUP_IGNORED_AT_START, stopSignalsToHandle } from "./sighup.ts";
import { realFs } from "./apply/fs.ts";
import { statusDirFor, statusMain } from "./apply/status.ts";
import { refreshMain } from "./apply/status-refresh.ts";
import { webMain } from "./web/server.ts";
import { spawnRunner } from "./host/probe.ts";
import { checkClientKeys, readKeyFiles, renderKeys, failing } from "./clientkeys.ts";
import { appRev, parseTargetsCommand, targetsMain } from "./targets/cli.ts";
import { loadRegistry } from "./targets/registry.ts";
import { realTargetFs } from "./targets/run.ts";
import { parityMain, parseParityCommand } from "./targets/parity-cli.ts";
import { fetchVerified, realNpmSource } from "./targets/pins/npm.ts";
import { realDockerSource } from "./targets/pins/docker.ts";
import { realGithubSource } from "./targets/pins/github.ts";
import { realSnapshotSource } from "./targets/pins/oci.ts";
import { dockerHubSource, parseImageRef, registrySource, type ImageRef, type OciImageSource } from "./adapters/oci/registry.ts";
import type { ReviewerPair } from "./review-pair.ts";
import { listWaivers, stateDirOutsideRepo, type Waiver } from "./waiver.ts";
import { parseWaiveArgs, waiveMain } from "./waive-cli.ts";
import { checkImage, renderImage } from "./image.ts";

export interface ReviewArgs {
  eco: Ecosystem;
  name: string;
  from: string;
  to: string;
  oldArtifact?: string;
  newArtifact?: string;
  /** SRI the downloaded old / new tarball must match, every hash in it, before it is reviewed (the pins, the proposal, the lockfile). */
  oldIntegrity?: string;
  newIntegrity?: string;
  /** The files the lockfile pins for the new version (uv.lock): each must be one the registry lists for it (PyPI). */
  lockedFiles?: LockedFile[];
  published?: Date;
  now: Date;
  only?: LayerName[];
  reviewer?: ReviewerSpec;
  scanner?: ScannerSpec;
  /** A directory hosts share: a review answered there is reused, and this host's result is recorded for `oupdate verdicts`. */
  verdictDir?: string;
  json?: string;
  cooldownDays: number;
  advisoryFix: boolean;
  /** The host state dir whose waivers.json (oupdate waive) lets a hold for a waived binary land. */
  stateDir?: string;
  /** The waivers to use, already read; when set the state dir is not read again, so a gate run reviews every package against one list. */
  waivers?: Waiver[];
}

/** The usage of `oupdate review`, said by its own argument errors. */
const REVIEW_USAGE = "usage: oupdate review <npm|pypi> <name> <from> <to> [--old-artifact F --new-artifact F] [--published ISO] [--now ISO] [--only layers] [--reviewer JSON] [--scanner JSON] [--advisory-fix] [--cooldown-days N] [--state-dir DIR] [--verdict-dir DIR] [--json FILE]";

const VALUE_FLAGS = new Set(["--old-artifact", "--new-artifact", "--published", "--now", "--only", "--reviewer", "--scanner", "--json", "--cooldown-days", "--state-dir", "--verdict-dir"]);

function date(flag: string, v: string): Date {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new Error(`${flag}: not a date: ${v}`);
  return d;
}

/** `env` supplies GITHUB_WORKSPACE, a root that --verdict-dir and --state-dir must lie outside of. */
export function parseReviewArgs(argv: string[], env: Record<string, string | undefined> = process.env): ReviewArgs {
  const pos: string[] = [];
  const flags = new Map<string, string>();
  let advisoryFix = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--advisory-fix") advisoryFix = true;
    else if (VALUE_FLAGS.has(a)) {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      flags.set(a, v);
    } else if (a.startsWith("--")) throw new Error(`unknown flag ${a}`);
    else pos.push(a);
  }
  const [eco, name, from, to] = pos;
  if (eco !== "npm" && eco !== "pypi") throw new Error(`ecosystem must be npm or pypi, got ${eco ?? "nothing"}`);
  if (!name || !from || !to || pos.length !== 4) throw new Error(REVIEW_USAGE);
  const out: ReviewArgs = { eco, name, from, to, now: new Date(), cooldownDays: 2, advisoryFix };
  const oldA = flags.get("--old-artifact");
  const newA = flags.get("--new-artifact");
  if (!!oldA !== !!newA) throw new Error("--old-artifact and --new-artifact go together: give both or neither");
  if (oldA && newA) {
    out.oldArtifact = oldA;
    out.newArtifact = newA;
  }
  if (flags.has("--published")) out.published = date("--published", flags.get("--published")!);
  if (flags.has("--now")) out.now = date("--now", flags.get("--now")!);
  if (flags.has("--only")) {
    const only = flags.get("--only")!.split(",").map((s) => s.trim());
    for (const l of only) if (!LAYERS.includes(l as LayerName)) throw new Error(`unknown layer ${l}; layers: ${LAYERS.join(",")}`);
    out.only = only as LayerName[];
  }
  if (flags.has("--reviewer")) out.reviewer = parseReviewerSpec(flags.get("--reviewer")!);
  if (flags.has("--scanner")) out.scanner = parseScannerSpec(flags.get("--scanner")!);
  if (flags.has("--verdict-dir")) {
    out.verdictDir = flags.get("--verdict-dir")!;
    verdictDirOutsideRepo(out.verdictDir, process.cwd(), env);
  }
  if (flags.has("--json")) out.json = flags.get("--json")!;
  if (flags.has("--state-dir")) {
    out.stateDir = flags.get("--state-dir")!;
    stateDirOutsideRepo(out.stateDir, process.cwd(), env);
  }
  if (flags.has("--cooldown-days")) {
    const n = Number(flags.get("--cooldown-days"));
    if (!Number.isFinite(n) || n < 0) throw new Error("--cooldown-days must be a number >= 0");
    out.cooldownDays = n;
  }
  return out;
}

async function download(url: string, dir: string, sri?: string, f: typeof fetch = fetch): Promise<string> {
  const bytes = await fetchVerified(f, url, sri);
  // The decoded name can carry %2F or %5C: flatten separators so the file stays in dir.
  const name = decodeURIComponent(new URL(url).pathname.split("/").pop() || "").replace(/[/\\]/g, "_");
  const file = join(dir, /^\.*$/.test(name) ? "artifact" : name);
  writeFileSync(file, bytes);
  return file;
}

export function render(r: ReviewResult): string {
  const lines = [`${r.eco} ${r.name} ${r.from} -> ${r.to}: ${r.decision.toUpperCase()}`];
  if (r.malicious?.length) lines.push(`  MALICIOUS (${r.malicious.join(", ")}): check where ${r.name} ${r.to} is already installed`);
  for (const l of r.layers) lines.push(`  ${l.layer.padEnd(9)} ${l.verdict.padEnd(7)} ${stripTerminal(l.detail)}`);
  return lines.join("\n");
}

/** The old and new release files a review reads: the given artifacts, or the registry's, downloaded into `work`. */
export async function loadArtifacts(a: ReviewArgs, registry: Registry, work: string, f: typeof fetch = fetch): Promise<{ old: FileMap; new: FileMap }> {
  if (a.oldArtifact && a.newArtifact) return { old: normalizePaths(await readArtifact(a.oldArtifact)), new: normalizePaths(await readArtifact(a.newArtifact)) };
  if (a.eco === "pypi") return loadPypiRelease(a, registry, work, f);
  // An empty from is a package the old lockfile did not have: diff against nothing.
  const [oldUrl] = a.from ? await registry.artifactUrls(a.name, a.from) : [undefined];
  const [newUrl] = await registry.artifactUrls(a.name, a.to);
  if ((a.from && !oldUrl) || !newUrl) throw new Error(`no published artifact for ${!newUrl ? a.to : a.from}`);
  return {
    old: oldUrl ? normalizePaths(await readArtifact(await download(oldUrl, work, a.oldIntegrity, f))) : new Map(),
    new: normalizePaths(await readArtifact(await download(newUrl, work, a.newIntegrity, f))),
  };
}

const MAX_RELEASE_BYTES = 1_000_000_000;

/**
 * Every wheel and the sdist of both releases, each checked against PyPI's sha256, merged into one old/new pair:
 * an installer picks the file for its platform, so no file goes unread. Anything unlisted, unfetched or
 * unverified throws, which holds the update.
 */
async function loadPypiRelease(a: ReviewArgs, registry: Registry, work: string, f: typeof fetch): Promise<{ old: FileMap; new: FileMap }> {
  if (!registry.artifactFiles) throw new Error("registry cannot list a release's files");
  const now = await registry.artifactFiles(a.name, a.to);
  const before = a.from ? await registry.artifactFiles(a.name, a.from) : [];
  if (!now.length || (a.from && !before.length)) throw new Error(`no published artifact for ${!now.length ? a.to : a.from}`);
  const read = async (x: ArtifactFile): Promise<FileMap> => {
    if (!x.sha256 || !/^[0-9a-f]{64}$/i.test(x.sha256)) throw new Error(`PyPI lists no sha256 for ${x.filename}`);
    const bytes = await fetchVerified(f, x.url, undefined);
    const got = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    if (got !== x.sha256.toLowerCase()) throw new Error(`sha256 mismatch for ${x.url}: the bytes are ${got}, PyPI lists ${x.sha256}`);
    const file = join(work, got);
    writeFileSync(file, bytes);
    return normalizePaths(await readArtifact(file));
  };
  // A file's counterpart is the old file of the same kind, independent of listing order. The project name (PEP
  // 503-normalized, so Foo-Bar-1.0.tar.gz pairs with foo_bar-2.0.tar.gz) is cut off the start, and the rest up to the
  // wheel tags or the sdist extension must be the whole release version, compared as PEP 440 normalizes it (1.0 is 1.0.0,
  // 1.0-1 is 1.0.post1), so x-10 is not x-1 and x-1.post1 is not version 1. A wheel pairs by its tags with a build tag
  // dropped. An sdist pairs with the one sdist of the other release whatever its format (x-1.zip with x-2.tar.gz); with
  // two or more on a side, only the same extension pairs. A new file with no such old file, or one whose key repeats on
  // either side, has no old side: all its notes hold.
  const pep503 = (s: string) => s.toLowerCase().replace(/[-_.]+/g, "_");
  const SDIST_EXT = /\.(tar\.gz|tgz|tar\.bz2|tbz|tar\.xz|txz|tar\.z|tar|zip)$/i;
  // The release version is the file's whole version: PEP 440-equal, or the same string when either does not normalize.
  const dist = (x: ArtifactFile, version: string): { kind: "sdist" | "wheel"; tail: string } | undefined => {
    const want = normalizeVersion(version);
    const same = (v: string) => v === version || (want !== undefined && normalizeVersion(v) === want);
    const f = x.filename;
    if (x.packagetype === "sdist") {
      const ext = SDIST_EXT.exec(f);
      if (!ext) return undefined;
      const stem = f.slice(0, ext.index);
      for (let i = stem.indexOf("-"); i > 0; i = stem.indexOf("-", i + 1))
        if (pep503(stem.slice(0, i)) === pep503(a.name) && same(stem.slice(i + 1))) return { kind: "sdist", tail: ext[1]!.toLowerCase() };
      return undefined;
    }
    if (!f.endsWith(".whl")) return undefined;
    const body = f.slice(0, -4);
    // A project name with a raw "-" is read the way an sdist's is: the first dash after which the name matches.
    for (let i = body.indexOf("-"); i > 0; i = body.indexOf("-", i + 1)) {
      if (pep503(body.slice(0, i)) !== pep503(a.name)) continue;
      const fields = body.slice(i + 1).split("-");
      if (fields.length < 4 || !same(fields[0]!)) continue;
      const tags = fields.slice(1);
      if (tags.length === 4 && /^\d/.test(tags[0]!)) tags.shift();
      if (tags.length === 3) return { kind: "wheel", tail: tags.join("-") };
    }
    return undefined;
  };
  // Cross-format sdist pairing is unambiguous only when each release lists exactly one sdist of any name.
  const oneSdist = before.filter((x) => x.packagetype === "sdist").length === 1 && now.filter((x) => x.packagetype === "sdist").length === 1;
  const counterpartKey = (x: ArtifactFile, version: string) => {
    const d = dist(x, version);
    return d === undefined ? undefined : d.kind === "sdist" && oneSdist ? "sdist" : `${d.kind}\0${d.tail}`;
  };
  const tally = (files: ArtifactFile[], version: string) => {
    const m = new Map<string, ArtifactFile[]>();
    for (const x of files) {
      const k = counterpartKey(x, version);
      if (k !== undefined) m.set(k, [...(m.get(k) ?? []), x]);
    }
    return m;
  };
  const oldKeys = tally(before, a.from ?? "");
  const newKeys = tally(now, a.to);
  const counterpart = (x: ArtifactFile) => {
    const k = counterpartKey(x, a.to);
    const o = k === undefined ? undefined : oldKeys.get(k);
    return k !== undefined && o?.length === 1 && newKeys.get(k)?.length === 1 ? o[0] : undefined;
  };
  // Paired files first; a file in an unpaired one is read again unless the same bytes were already shown whole.
  const ordered = [...now.filter((x) => counterpart(x)), ...now.filter((x) => !counterpart(x))];
  const merged = { old: new Map() as FileMap, new: new Map() as FileMap };
  const seen = new Map<string, { files: FileMap; placed: Map<string, string> }>();
  for (const x of ordered) {
    // The label is the file's own name: it is the prefix a crowded path goes under and the name a note shows.
    const label = x.filename;
    const sha = (x.sha256 ?? "").toLowerCase();
    // Bytes another merged file has are read once; this artifact's notes still go in as its own, with no old side.
    const dup = seen.get(sha);
    if (dup) {
      mergeUnpairedNotes(merged, label, dup.files, dup.placed);
      continue;
    }
    const o = counterpart(x);
    const now = await read(x);
    seen.set(sha, { files: now, placed: mergeArtifactPair(merged, label, o ? await read(o) : new Map(), now) });
    let total = 0;
    for (const m of [merged.old, merged.new]) for (const b of m.values()) total += b.length;
    if (total > MAX_RELEASE_BYTES) throw new Error(`release files over ${MAX_RELEASE_BYTES} bytes: ${a.name} ${a.to}`);
  }
  return merged;
}

/**
 * Whether every file a lockfile pins for name@version is one PyPI lists for that version, by sha256: undefined when
 * each is, a stop when one is not (the install would fetch bytes the review never reads), an error when one cannot
 * be checked (no URL, no sha256, no listing), which holds.
 */
export async function lockedFilesCheck(registry: Registry, name: string, version: string, locked: LockedFile[]): Promise<LayerVerdict | undefined> {
  try {
    if (!registry.artifactFiles) throw new Error("registry cannot list a release's files");
    const files = await registry.artifactFiles(name, version);
    if (!files.length) throw new Error(`no published files for ${name} ${version}`);
    const listed = new Set(files.map((x) => x.sha256?.toLowerCase()).filter(Boolean));
    for (const f of locked) {
      const m = /^sha256:([0-9a-f]{64})$/i.exec(f.hash ?? "");
      const label = f.url ?? f.file;
      if (!label || !m) throw new Error(`the lockfile's file ${label ?? "(no url)"} has no url or sha256 to check (${f.hash ?? "no hash"})`);
      if (!listed.has(m[1]!.toLowerCase())) return { layer: "gate", verdict: "stop", detail: `the lockfile's file ${label} (${f.hash}) is not one PyPI lists for ${name} ${version}; a person checks it` };
    }
  } catch (e) {
    return { layer: "gate", verdict: "error", detail: `cannot check the lockfile's files against PyPI: ${e instanceof Error ? e.message : String(e)}` };
  }
  return undefined;
}

/** The waivers a review uses: the list it was given, else those of the run's state dir; undefined with neither. A store that cannot be read throws, so the review fails instead of ignoring it. */
export const loadReviewWaivers = (a: ReviewArgs) => a.waivers ?? (a.stateDir ? listWaivers(a.stateDir) : undefined);

export async function runReview(a: ReviewArgs): Promise<ReviewResult> {
  const r = await reviewOnce(a);
  if (a.verdictDir) {
    try {
      await recordResult(a.verdictDir, hostname(), r);
    } catch (e) {
      console.error(`verdict store not written: ${stripTerminal(String((e as Error).message ?? e))}`);
    }
  }
  return r;
}

async function reviewOnce(a: ReviewArgs): Promise<ReviewResult> {
  const base: Registry = a.eco === "npm" ? npmRegistry() : pypiRegistry();
  const registry: Registry = a.published ? { ...base, publishedAt: async () => a.published } : { ...base };
  if (a.lockedFiles?.length) {
    // The review reads PyPI's file list for the new version too: fetch it once.
    const list = base.artifactFiles?.bind(base);
    const memo = new Map<string, Promise<ArtifactFile[]>>();
    if (list) registry.artifactFiles = (n, v) => memo.get(`${n}@${v}`) ?? (memo.set(`${n}@${v}`, list(n, v)), memo.get(`${n}@${v}`)!);
    const bad = await lockedFilesCheck(registry, a.name, a.to, a.lockedFiles);
    if (bad) return { eco: a.eco, name: a.name, from: a.from, to: a.to, decision: "hold", layers: [bad] };
  }
  const cached: CachedReviewer | undefined = a.reviewer && a.verdictDir ? cachedReviewer(makeReviewer(a.reviewer), a.verdictDir, hostname(), reviewerFingerprint(a.reviewer), { eco: a.eco, name: a.name, from: a.from, to: a.to }) : undefined;
  const work = mkdtempSync(join(tmpdir(), "oupdate-dl-"));
  try {
    const r = await reviewUpdate({
      eco: a.eco,
      name: a.name,
      from: a.from,
      to: a.to,
      registry,
      advisories: osvFeed(),
      reviewer: cached ?? (a.reviewer ? makeReviewer(a.reviewer) : undefined),
      scanner: a.scanner ? makeScanner(a.scanner) : undefined,
      cooldownDays: a.cooldownDays,
      now: a.now,
      advisoryFix: a.advisoryFix,
      only: a.only,
      waivers: loadReviewWaivers(a),
      loadArtifacts: () => loadArtifacts(a, registry, work),
    });
    return cached ? markStoreAnswer(r, cached.storeHits) : r;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export type ForgeKind = "gitea" | "github";

export interface GateCliArgs {
  forge: ForgeKind;
  /** The forge's API base. Required for gitea; for github, unset means api.github.com. */
  endpoint?: string;
  repo: string;
  /** Exactly one of these: a file holding the token, or the name of an environment variable holding it. */
  tokenFile?: string;
  tokenEnv?: string;
  /** A PR is gated when its head branch starts with any of these. */
  branchPrefixes: string[];
  /** ...and one of these logins opened it from a branch of the repo. */
  botLogins: string[];
  /** The login the token acts as; unset, the forge is asked (GET /user). */
  gateLogin?: string;
  /** Empty: the gate looks for each known lockfile name at the repo root. */
  lockPaths: string[];
  cooldownDays: number;
  /** What a private-registry version gets: hold (default) fails the PR; list accepts it unreviewed. */
  privateRegistry: PrivateRegistryPolicy;
  reviewer?: ReviewerSpec;
  scanner?: ScannerSpec;
  /** A state dir whose waivers.json (oupdate waive) lets a PR's hold for a waived binary land. */
  stateDir?: string;
  verdictDir?: string;
}

const GATE_FLAGS = new Set(["--forge", "--endpoint", "--repo", "--token-file", "--token-env", "--branch-prefix", "--bot-login", "--gate-login", "--lock", "--cooldown-days", "--private-registry", "--reviewer", "--scanner", "--state-dir", "--verdict-dir"]);

/** `env` supplies GITHUB_API_URL, which Actions sets on GitHub Enterprise Server, as the github endpoint when --endpoint is absent. */
export function parseGateArgs(argv: string[], env: Record<string, string | undefined> = process.env): GateCliArgs {
  const flags = new Map<string, string>();
  const lockPaths: string[] = [];
  const branchPrefixes: string[] = [];
  const botLogins: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!GATE_FLAGS.has(a)) throw new Error(`unknown flag ${a}`);
    const v = argv[++i];
    if (v === undefined) throw new Error(`${a} needs a value`);
    if (a === "--lock") {
      lockKind(v);
      lockPaths.push(v);
    } else if (a === "--branch-prefix") branchPrefixes.push(v);
    else if (a === "--bot-login") botLogins.push(v);
    else flags.set(a, v);
  }
  const forge = flags.get("--forge") ?? "gitea";
  if (forge !== "gitea" && forge !== "github") throw new Error(`--forge must be gitea or github, got ${forge}`);
  for (const req of forge === "gitea" ? ["--endpoint", "--repo"] : ["--repo"]) if (!flags.has(req)) throw new Error(`gate needs ${req}`);
  if (flags.has("--token-file") === flags.has("--token-env")) {
    throw new Error(flags.has("--token-file") ? "gate takes --token-file or --token-env, not both" : "gate needs --token-file or --token-env");
  }
  const repo = flags.get("--repo")!;
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new Error(`--repo must be owner/name, got ${repo}`);
  const cooldownDays = Number(flags.get("--cooldown-days") ?? 2);
  if (!Number.isFinite(cooldownDays) || cooldownDays < 0) throw new Error("--cooldown-days must be a number >= 0");
  const endpoint = flags.get("--endpoint") ?? (forge === "github" ? env.GITHUB_API_URL || undefined : undefined);
  const privateRegistry = (flags.get("--private-registry") ?? PRIVATE_REGISTRY_DEFAULT) as PrivateRegistryPolicy;
  if (!PRIVATE_REGISTRY_POLICIES.includes(privateRegistry)) throw new Error(`--private-registry must be hold, list or review, got ${privateRegistry}`);
  const out: GateCliArgs = { forge, endpoint, repo, branchPrefixes: branchPrefixes.length ? branchPrefixes : ["renovate/"], botLogins: botLogins.length ? botLogins : BOT_LOGINS, lockPaths, cooldownDays, privateRegistry };
  if (flags.has("--gate-login")) out.gateLogin = flags.get("--gate-login")!;
  if (flags.has("--token-file")) out.tokenFile = flags.get("--token-file")!;
  else out.tokenEnv = flags.get("--token-env")!;
  if (flags.has("--reviewer")) out.reviewer = parseReviewerSpec(flags.get("--reviewer")!);
  if (flags.has("--scanner")) out.scanner = parseScannerSpec(flags.get("--scanner")!);
  if (flags.has("--state-dir")) {
    out.stateDir = flags.get("--state-dir")!;
    stateDirOutsideRepo(out.stateDir, process.cwd(), env);
  }
  if (flags.has("--verdict-dir")) {
    out.verdictDir = flags.get("--verdict-dir")!;
    verdictDirOutsideRepo(out.verdictDir, process.cwd(), env);
  }
  return out;
}

/** The forge token from --token-file or the --token-env variable, trimmed. Errors name the source, never the value. */
export async function gateToken(g: GateCliArgs, env: Record<string, string | undefined> = process.env): Promise<string> {
  if (g.tokenEnv !== undefined) {
    const token = (env[g.tokenEnv] ?? "").trim();
    if (!token) throw new Error(`environment variable ${g.tokenEnv} is empty or unset`);
    return token;
  }
  const token = (await Bun.file(g.tokenFile!).text()).trim();
  if (!token) throw new Error(`empty token file ${g.tokenFile}`);
  return token;
}

export function gateForge(g: GateCliArgs, token: string, f?: typeof fetch): Forge {
  return g.forge === "github" ? githubForge({ endpoint: g.endpoint, token, login: g.gateLogin, fetch: f }) : giteaForge({ endpoint: g.endpoint!, token, login: g.gateLogin, fetch: f });
}

/** The waivers of a gate run, read once at the start: a damaged store fails the run before any pull request is touched. Undefined without a state dir. */
export const gateWaivers = (g: Pick<GateCliArgs, "stateDir">): Waiver[] | undefined => (g.stateDir ? listWaivers(g.stateDir) : undefined);

async function gateMain(argv: string[]): Promise<number> {
  const g = parseGateArgs(argv);
  const token = await gateToken(g);
  // Read once: this list is the one every review uses and the one the verdicts' fingerprints cover, so a waiver changed mid-run cannot land a PR under a fingerprint that predates it.
  const waivers = gateWaivers(g);
  const pulls = await runGate({
    forge: gateForge(g, token),
    repo: g.repo,
    branchPrefixes: g.branchPrefixes,
    botLogins: g.botLogins,
    lockPaths: g.lockPaths,
    privateRegistry: g.privateRegistry,
    waivers,
    log: (line) => console.log(line),
    review: (c) => runReview({ eco: c.eco, name: c.name, from: c.from ?? "", to: c.to, oldIntegrity: c.fromIntegrity, newIntegrity: c.toIntegrity, lockedFiles: c.toArtifacts, now: new Date(), cooldownDays: g.cooldownDays, advisoryFix: false, reviewer: g.reviewer, scanner: g.scanner, waivers, verdictDir: g.verdictDir }),
  });
  for (const p of pulls) {
    console.log(`PR #${p.number}: ${p.state}`);
    for (const r of p.results) console.log(render(r).replace(/^/gm, "  "));
  }
  for (const line of heldLines(pulls)) console.log(line);
  const code = gateExitCode(pulls);
  if (code === 3) console.error(gatePendingLine(pulls));
  return code;
}

const VERDICTS_USAGE = `usage: oupdate verdicts --verdict-dir DIR [--forget TARGET]\n       ${FORGET_USAGE}`;

/** `oupdate verdicts --verdict-dir DIR`: one line per held release and reason, with the hosts that hit it and the stored entry files behind it. `--forget TARGET` deletes the stored FLAG entries for a key or a release instead. */
export async function verdictsMain(argv: string[], out: (line: string) => void = (l) => console.log(l)): Promise<number> {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const v = argv[i + 1];
    if ((argv[i] !== "--verdict-dir" && argv[i] !== "--forget") || v === undefined || flags.has(argv[i]!)) throw new Error(VERDICTS_USAGE);
    flags.set(argv[i]!, v);
  }
  const dir = flags.get("--verdict-dir");
  if (!dir) throw new Error(VERDICTS_USAGE);
  const target = flags.get("--forget");
  if (target !== undefined) {
    const gone = forgetEntries(dir, target);
    for (const f of gone) out(`forgot ${stripTerminal(f)}`);
    if (!gone.length) out("nothing to forget");
    return 0;
  }
  const rows = await rollupHolds(dir);
  const entries = storeEntries(dir);
  for (const r of rows) {
    // A row names its first blocking stop, but the reviewer layer can still have a stored FLAG behind it (after a waived prepass stop), so any entry naming the release is shown.
    const files = entries.filter((e) => [e.eco, e.name, e.from, e.to].every((x) => x !== undefined) && stripTerminal(e.eco!) === r.eco && stripTerminal(e.name!) === r.name && stripTerminal(e.from!) === r.from && stripTerminal(e.to!) === r.to).map((e) => stripTerminal(e.file));
    const tail = files.length ? ` entry: ${files.join(", ")}` : / FLAG on /.test(r.reason) ? ` (no entry names this release: --forget <key> takes a key from ${stripTerminal(dir)})` : "";
    out(`${r.eco} ${r.name} ${r.from} -> ${r.to}: ${r.reason} [${r.hosts.join(", ")}]${tail}`);
  }
  if (!rows.length) out("no holds");
  else out("A stored reviewer FLAG is reused by every host until it is forgotten: oupdate verdicts --verdict-dir DIR --forget <key>|<eco>:<name>@<from>><to> deletes it (or delete DIR/<key>.json).");
  return 0;
}

export interface ImageArgs {
  old: ImageRef;
  new: ImageRef;
  platform: string;
  now: Date;
  /** Read the layer contents; `--no-layers` turns it off. */
  layers: boolean;
  reviewer?: ReviewerSpec;
  secondReviewer?: ReviewerSpec;
  json?: string;
}

const IMAGE_USAGE = "usage: oupdate image <old-ref> <new-ref> [--platform linux/amd64] [--no-layers] [--reviewer JSON] [--second-reviewer JSON] [--now ISO] [--json FILE]\n  shows what changed and never answers LAND: a person decides whether to take the image; the list of changes it reads can miss changes";
const IMAGE_FLAGS = new Set(["--platform", "--reviewer", "--second-reviewer", "--now", "--json"]);

export function parseImageArgs(argv: string[]): ImageArgs {
  const pos: string[] = [];
  const flags = new Map<string, string>();
  let layers = true;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--no-layers") layers = false;
    else if (IMAGE_FLAGS.has(a)) {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      flags.set(a, v);
    } else if (a.startsWith("--")) throw new Error(`unknown flag ${a}`);
    else pos.push(a);
  }
  if (pos.length !== 2) throw new Error(IMAGE_USAGE);
  const old = parseImageRef(pos[0]!);
  const now = parseImageRef(pos[1]!);
  if (old.registry !== now.registry || old.repository !== now.repository) throw new Error(`the two refs must name the same repository: ${old.registry}/${old.repository} and ${now.registry}/${now.repository}`);
  const platform = flags.get("--platform") ?? "linux/amd64";
  if (!/^[a-z0-9]+\/[a-z0-9_]+(\/[a-z0-9]+)?$/.test(platform)) throw new Error(`--platform must be os/arch[/variant], got ${platform}`);
  const out: ImageArgs = { old, new: now, platform, layers, now: flags.has("--now") ? date("--now", flags.get("--now")!) : new Date() };
  if (flags.has("--reviewer")) out.reviewer = parseReviewerSpec(flags.get("--reviewer")!);
  if (flags.has("--second-reviewer")) out.secondReviewer = parseReviewerSpec(flags.get("--second-reviewer")!);
  if (flags.has("--json")) out.json = flags.get("--json")!;
  return out;
}

/** The exit code is 0 only for `same` (the two configs are identical): a `hold` is 1, whatever the reviewers said. `deps` is for a test: the registry and the reviewers. */
export async function imageMain(argv: string[], deps: { source?: OciImageSource; reviewers?: ReviewerPair; out?: (line: string) => void } = {}): Promise<number> {
  const a = parseImageArgs(argv);
  const r = await checkImage(a, {
    source: deps.source ?? registrySource(),
    baseline: (await loadRegistry()).containerBaseline,
    reviewers: deps.reviewers ?? { first: a.reviewer ? makeReviewer(a.reviewer) : undefined, second: a.secondReviewer ? makeReviewer(a.secondReviewer) : undefined },
  });
  if (a.json) writeFileSync(a.json, JSON.stringify(r, null, 2) + "\n");
  (deps.out ?? console.log)(renderImage(r));
  return r.decision === "same" ? 0 : 1;
}

export interface KeysArgs {
  dir: string;
  cooldownDays: number;
  json: boolean;
}

export function parseKeysArgs(argv: string[]): KeysArgs {
  const out: KeysArgs = { dir: ".", cooldownDays: 2, json: false };
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") out.json = true;
    else if (a === "--cooldown-days") {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0) throw new Error("--cooldown-days must be a number >= 0");
      out.cooldownDays = n;
    } else if (a.startsWith("--")) throw new Error(`unknown flag ${a}`);
    else pos.push(a);
  }
  if (pos.length > 1) throw new Error("usage: oupdate keys [DIR] [--cooldown-days N] [--json]");
  if (pos[0]) out.dir = pos[0];
  return out;
}

function keysMain(argv: string[]): number {
  const k = parseKeysArgs(argv);
  const fs = checkClientKeys(readKeyFiles(k.dir), { cooldownDays: k.cooldownDays });
  console.log(k.json ? JSON.stringify(fs, null, 2) : renderKeys(k.dir, fs));
  return fs.some(failing) ? 1 : 0;
}

const SIGNAL_RC = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;

/** `oupdate targets` with the real Exec, files, sources and reviewer; a stop signal kills every running command first. */
async function targetsCli(argv: string[]): Promise<number> {
  if (argv[0] === "parity") return parityMain(parseParityCommand(argv.slice(1)), { fs: realTargetFs, out: (l) => console.log(l) });
  const c = parseTargetsCommand(argv);
  // A SIGHUP that was ignored at the start (nohup) stays ignored: handling it would turn the ignore into a stop.
  for (const sig of stopSignalsToHandle(Object.keys(SIGNAL_RC) as (keyof typeof SIGNAL_RC)[], SIGHUP_IGNORED_AT_START)) process.on(sig, () => void killLive().finally(() => process.exit(SIGNAL_RC[sig])));
  return targetsMain(c, {
    exec: realExec,
    fs: realTargetFs,
    now: new Date(),
    rev: await appRev(realExec, join(import.meta.dir, "..")),
    tmpDir: tmpdir(),
    sources: { npm: realNpmSource(), github: realGithubSource, oci: dockerHubSource(), snapshot: realSnapshotSource, docker: realDockerSource },
    makeReviewer,
    registry: await loadRegistry(),
    reviewNpm: (spec) => (p) =>
      runReview({
        eco: "npm", name: p.name, from: p.from, to: p.to, oldIntegrity: p.fromIntegrity, newIntegrity: p.toIntegrity,
        now: new Date(), cooldownDays: 0, advisoryFix: false, reviewer: spec, only: ["advisory", "prepass", "reviewer"],
      }),
    out: (l) => console.log(l),
  });
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === "--version" && rest.length === 0) {
      const { readFileSync } = await import("node:fs");
      console.log((JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version);
      process.exit(0);
    }
    if (cmd === "status" && rest.includes("--refresh")) process.exit(await refreshMain(rest, { dir: statusDirFor(process.platform), out: (l) => console.log(l), err: (l) => console.error(l), fs: realFs, exec: realExec }));
    if (cmd === "status") process.exit(await statusMain(rest, { dir: statusDirFor(process.platform), out: (l) => console.log(l), err: (l) => console.error(l) }));
    if (cmd === "web") process.exit(await webMain(rest, { dir: statusDirFor(process.platform), out: (l) => console.log(l), err: (l) => console.error(l) }));
    if (cmd === "gate") process.exit(await gateMain(rest));
    if (cmd === "verdicts") process.exit(await verdictsMain(rest));
    if (cmd === "keys") process.exit(keysMain(rest));
    if (cmd === "waive") process.exit(waiveMain(parseWaiveArgs(rest), { out: (l) => console.log(l), now: new Date() }));
    if (cmd === "image") process.exit(await imageMain(rest));
    if (cmd === "models") process.exit(await modelsMain(rest, { fetch: (u, i) => fetch(u, i), uid: process.getuid!(), out: (l) => console.log(l) }));
    if (cmd === "vendor") process.exit(await vendorMain(rest, { fetch, advisories: osvFeed(), now: new Date(), out: (l) => console.log(l) }));
    if (cmd === "targets") process.exit(await targetsCli(rest));
    if (cmd === "setup") {
      const { parseSetupArgs, setupMain, realAddKeychainItem, realDeleteKeychainItem } = await import("./setup-cli.ts");
      const tty = !!process.stdin.isTTY;
      const ask = tty
        ? async (q: string) => {
            const rl = (await import("node:readline")).createInterface({ input: process.stdin, output: process.stdout });
            return await new Promise<string>((res) => rl.question(q, (x) => (rl.close(), res(x))));
          }
        : undefined;
      process.exit(await setupMain(parseSetupArgs(rest), { out: (l) => console.log(l), ...(ask ? { ask, addKeychainItem: realAddKeychainItem, deleteKeychainItem: realDeleteKeychainItem } : {}), stdin: () => Bun.stdin.text() }));
    }
    if (cmd === "deploy") {
      const { parseDeployArgs, deployMain, realSsh } = await import("./deploy.ts");
      process.exit(await deployMain(parseDeployArgs(rest), { out: (l) => console.log(l), ssh: realSsh }));
    }
    if (cmd === "skills") {
      const { addSkill, claudeReader, parseSkillsArgs, SKILLS_USAGE } = await import("./apply/skill-add.ts");
      const { checkSkills } = await import("./apply/skill-check.ts");
      const args = parseSkillsArgs(rest, process.env, homedir());
      if (!args) {
        console.log(SKILLS_USAGE);
        process.exit(2);
      }
      const out = (l: string) => console.log(l);
      // The reader runs in its own process group, so a terminal's Ctrl-C does not reach it.
      for (const sig of stopSignalsToHandle(Object.keys(SIGNAL_RC) as (keyof typeof SIGNAL_RC)[], SIGHUP_IGNORED_AT_START)) process.on(sig, () => (killNow(), process.exit(SIGNAL_RC[sig])));
      if ("verb" in args) process.exit(await checkSkills(args, { reader: claudeReader(realExec), out }));
      process.exit(await addSkill(args, { exec: realExec, reader: claudeReader(realExec), out }));
    }
    if (cmd === "plugins") {
      const { addPlugin, parsePluginsArgs, PLUGINS_USAGE } = await import("./apply/plugin-add.ts");
      const { claudeReader } = await import("./apply/skill-add.ts");
      const args = parsePluginsArgs(rest, process.env, homedir());
      if (!args) {
        console.log(PLUGINS_USAGE);
        process.exit(2);
      }
      process.exit(await addPlugin(args, { exec: realExec, reader: claudeReader(realExec), out: (l: string) => console.log(l) }));
    }
    if (cmd === "firewall-grant") process.exit(await firewallGrantMain(rest, { exec: realExec }));
    if (cmd === "os-update-grant") process.exit(await osUpdateGrantMain(rest, {}));
    if (cmd === "host") {
      const hc = parseHostCommand(rest);
      if (hc.mode === "launchd") {
        process.stdout.write(launchdPlist(hc.args));
        process.exit(0);
      }
      if (hc.mode === "schedule") {
        const { scheduleMain } = await import("./host/schedule.ts");
        process.exit(await scheduleMain(hc.args, { exec: realExec }));
      }
      if (hc.mode === "owner-waiter") process.exit(await ownerWaiterMain(hc, { exec: realExec }));
      if (hc.mode === "outcome") process.exit(await outcomeMain(hc, { fs: realFs, exec: realExec }));
      if (hc.mode === "cruft") process.exit(await cruftMain(hc, { fs: realFs }));
      if (hc.mode === "readiness") process.exit(await readinessMain(hc, { exec: realExec, fs: realFs }));
      if (hc.mode === "sweep-read") process.exit(await sweepReadMain(hc, { exec: realExec }));
      if (hc.mode === "skills-inventory") {
        const { realSkillsFs, readReportFile } = await import("./apply/skills-fs.ts");
        process.exit(await skillsInventoryMain(hc, { fs: realSkillsFs, read: readReportFile }));
      }
      if (hc.mode === "plugin-inventory") {
        const { readFileSync, readdirSync, statSync } = await import("node:fs");
        // Regular files only: a FIFO or device at a report or plugin file path would block the read for good.
        const regular = (p: string) => { try { return statSync(p).isFile(); } catch { return false; } };
        const fs = { readFile: async (p: string) => { try { return regular(p) ? readFileSync(p, "utf8") : undefined; } catch { return undefined; } }, listDir: async (p: string) => { try { return statSync(p).isDirectory() ? readdirSync(p) : undefined; } catch { return undefined; } } };
        process.exit(await pluginInventoryMain(hc, { fs, read: (f) => { try { return regular(f) ? readFileSync(f, "utf8") : undefined; } catch { return undefined; } } }));
      }
      // A target plugin may keep an older deployment's updater name in the run header (targets/compat.ts).
      const compat = (await loadRegistry()).compat;
      const named = compat.previousUpdater ? { previousUpdater: compat.previousUpdater } : {};
      if (hc.mode !== "report") {
        try {
          const { rc } = await applyMain(hc, { exec: realExec, fs: realFs, proc: process, statusDir: statusDirFor(process.platform), ...named, ...(compat.jobRunners ? { jobRunners: compat.jobRunners } : {}) });
          process.exit(rc);
        } catch (e) {
          // Cut as an error nothing caught is: a thrown error names files of this machine and may quote a credential or a long text.
          const text = e instanceof Error ? e.message : String(e);
          console.error(`oupdate: ${e instanceof ConfigReadError ? text : localLines(text).flatMap((l) => failureTail(l, e instanceof ConfigMistake ? Infinity : undefined)).join("\n")}`);
          process.exit(2);
        }
      }
      const { text } = await hostMain(hc.args, { run: spawnRunner, feed: osvFeed(), now: new Date(), ...named });
      console.log(text);
      process.exit(0);
    }
    if (cmd !== "review") throw new Error(`${REVIEW_USAGE}\n       oupdate verdicts --verdict-dir DIR [--forget <key>|<eco>:<name>@<from>><to>]\n       oupdate status --json\n       oupdate status --refresh --config FILE\n       oupdate web [--port N]\n       oupdate waive add|list|remove --state-dir DIR ...\n       oupdate image <old-ref> <new-ref> [--platform linux/amd64] [--reviewer JSON] [--second-reviewer JSON] [--now ISO] [--json FILE]\n       oupdate vendor claude-code <version> [--cooldown-days N] [--json FILE]\n       oupdate targets --apply [--dry-run] --config FILE [--target ID]...\n       oupdate targets parity --record FILE --script-log FILE --date YYYY-MM-DD --ledger FILE [--target ID]\n       oupdate skills add <folder|git address> [--path DIR] [--ref REF] [--name NAME] [--into DIR] [--state-dir DIR]\n       oupdate skills check [--dir DIR]... [--state-dir DIR]\n       oupdate plugins add <plugin>@<marketplace> [--into-config DIR] [--state-dir DIR]\n       oupdate models install|update <org>/<model> [--config FILE] [--dir DIR] [--dry-run]\n       oupdate firewall-grant [--config FILE] [--user NAME]\n       oupdate os-update-grant [--config FILE] [--user NAME]\n       oupdate setup [--provider ID] [--model NAME] [--key keychain|file:PATH|env|none] [--dry-run] [--list]\n       oupdate deploy --hosts a,b,c --ref vX.Y.Z [--config FILE] [--dir DIR] [--repo URL] [--dry-run]`);
    const args = parseReviewArgs(rest);
    const r = await runReview(args);
    if (args.json) writeFileSync(args.json, JSON.stringify(r, null, 2) + "\n");
    console.log(render(r));
    process.exit(r.decision === "land" ? 0 : 1);
  } catch (e) {
    const text = e instanceof Error ? e.message : String(e);
    // A host mode's error may quote a credential (a flag, a config key): masked, not cut or trimmed, so a usage text stays whole (OUP-856).
    console.error(`oupdate: ${cmd === "host" ? maskSecrets(text) : text}`);
    process.exit(2);
  }
}
