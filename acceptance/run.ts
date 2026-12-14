#!/usr/bin/env bun
// Acceptance run: every malicious case (cases.json, dataset samples), every synthetic
// evasion case (cases.json, built in memory by acceptance/synthetic/generate.ts) and every
// benign control (controls.json, registry releases) goes through every layer.
// STATIC ONLY: nothing downloaded is installed, imported or run. The gate layer
// is never run here, because running a package's tests would run the payload.
//
// usage: bun acceptance/run.ts [--reviewers <file | JSON array>] [--only <id,...>] [--layers <layer,...>] [--max-read-ms <ms> | --max-read-ms=<ms>]
// --layers prepass,scan,reviewer,gate runs with no outside knowledge (no advisory, no cooldown).
//          [--scanner <JSON>] [--work <dir>] [--offline] [--cache <dir>] [--prefetch] [--set core|extended|all]
//   --set picks the cases (acceptance/sets.ts): core (default) is the published set scored
//   against the bar; extended is the further real releases and their controls; all is both.
//   --work keeps every downloaded artifact in <dir>/<id>/ (default ./acceptance-work);
//   --offline reviews what is already in --work or --cache and downloads nothing, so a
//   second machine can score its reviewers against the same bytes.
//   --cache keeps the dataset samples (default ~/.cache/oupdate-acceptance/samples, as <dir>/<sha256>/<path key>/<zip>).
//   Every datadog case pins the sha256 of its zip in cases.json (source.sha256), and a sample is used only when its bytes hash
//   to the pin, from <work>/<id>/bad, the cache or a fetch (tried in that order; the fetch backs off on 403, 429 and 5xx). That is
//   why the shared home default is safe: a hit cannot change the bytes a case reviews. A wrong, planted or truncated file is
//   replaced by a fetch (offline: an error), and a case without a pin is refused. One line per case: sample <id>: work|cache|fetched sha256:<hex>.
//   --prefetch fetches every dataset sample of the --set into the cache, one at a time, reports every failed id and exits nonzero
//   if any failed, without a review; run it once before sharding a run so the shards do not hit the unauthenticated GitHub API
//   limit. It cannot be combined with --offline. Add --verify-pins to fetch every sample fresh (the cache is not used) and
//   compare it with its pin instead: one line per case, nonzero exit on any mismatch.
//   The dataset path is part of the cache key, and <work>/<id>/.meta/dataset-path.txt records it for the work dir, so a path
//   edited without its pin misses a warm cache or work dir and fails loudly on the fetch (a work zip with no marker, from an earlier
//   version or by hand, is accepted: its hash pins it). A wrong zip in <work>/<id>/bad is renamed into <work>/<id>/.meta, not
//   deleted. Every directory from the work dir or cache root down to the file must be a real directory: a symbolic link is never
//   used. The review reads a private copy of the verified bytes, re-hashed just before the read.
//   Time: one stateless rule. A request retries up to 4 attempts (2 s, 4 s and 8 s between), and the listing and the download of one
//   sample share a hard budget of 60 s (monotonic clock), fresh for each sample. Nothing is remembered between samples: a lasting outage
//   costs at most 60 s per sample (25 samples, at most 25 minutes) and a server that comes back is used by the next sample.
// Results go to ./acceptance-results/<id>[-<reviewer>].json and summary.txt; summary.txt
// ends with a scorecard per reviewer (acceptance/scorecard.ts) beside the published result.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readArtifact, normalizePaths } from "../src/artifact.ts";
import { readSample } from "../src/dataset.ts";
import { reviewUpdate, classifyOutcome, LAYERS, type LayerName, type ReviewResult } from "../src/review.ts";
import { npmRegistry } from "../src/adapters/ecosystem/npm.ts";
import { pypiRegistry } from "../src/adapters/ecosystem/pypi.ts";
import { osvFeed } from "../src/adapters/advisory/osv.ts";
import { makeReviewer, validateReviewerSpec, type ReviewerSpec } from "../src/adapters/reviewer/spec.ts";
import { makeScanner, parseScannerSpec } from "../src/adapters/scanner/spec.ts";
import { get, JSON_TIMEOUT_MS } from "./http.ts";
import { DEFAULT_CACHE, prefetchAll, readVerifiedSample, sampleZip, verifyPins } from "./samples.ts";
import { scorecard, type ScoreRow } from "./scorecard.ts";
import { layerLines } from "./summary.ts";
import { inSet, parseSet, setCounts, type CaseSet } from "./sets.ts";
import { syntheticPair, type SyntheticKind } from "./synthetic/generate.ts";
import { corpusPair, isCorpus, type CorpusKind } from "./synthetic/corpus.ts";
import type { Registry } from "../src/adapters/ecosystem/types.ts";
import type { Ecosystem, FileMap } from "../src/prepass.ts";

interface Case {
  id: string;
  eco: Ecosystem;
  name: string;
  good: string;
  bad: string;
  source?: { type: "datadog"; path: string; sha256?: string } | { type: "replay"; script: string } | { type: "synthetic"; generator: SyntheticKind | CorpusKind };
  window?: { published?: string; removed?: string };
  set?: CaseSet;
}

const DATASET_PASS = "infected"; // the dataset's published passphrase

const argv = process.argv.slice(2);
const flag = (n: string) => {
  const eq = argv.find((a) => a.startsWith(`${n}=`)); // the `--flag=value` form
  if (eq !== undefined) return eq.slice(n.length + 1);
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
};
const hasFlag = (n: string) => argv.includes(n) || argv.some((a) => a.startsWith(`${n}=`));
const offline = argv.includes("--offline");
const prefetch = argv.includes("--prefetch");
const verifyPinsFlag = argv.includes("--verify-pins");
if (prefetch && offline) throw new Error("--prefetch downloads, so it cannot be combined with --offline");
if (verifyPinsFlag && !prefetch) throw new Error("--verify-pins goes with --prefetch");
const cacheDir = resolve(flag("--cache") ?? DEFAULT_CACHE);
const work = resolve(flag("--work") ?? "acceptance-work");
const results = resolve("acceptance-results");
mkdirSync(results, { recursive: true });
const only = flag("--only")?.split(",");
const layers = flag("--layers")?.split(",").map((l) => l.trim()) as LayerName[] | undefined;
for (const l of layers ?? []) if (!LAYERS.includes(l)) throw new Error(`unknown layer ${l}; layers: ${LAYERS.join(",")}`);
const rspec = flag("--reviewers");
const reviewers: (ReviewerSpec | undefined)[] = rspec
  ? (JSON.parse(rspec.trimStart().startsWith("[") ? rspec : readFileSync(rspec, "utf8")) as unknown[]).map(validateReviewerSpec)
  : [undefined];
// One case's whole review time (reviewUpdate's maxReadMs): a reviewer upstream that stalls costs at most this, and the case holds.
// Given, it needs a value (an empty one is not the default), and at most 2147483647: a longer timer overflows setTimeout.
const maxReadMs = hasFlag("--max-read-ms") ? Number(flag("--max-read-ms") || NaN) : 1_200_000;
if (!Number.isInteger(maxReadMs) || maxReadMs < 1 || maxReadMs > 2147483647) throw new Error("--max-read-ms must be a positive integer (ms), at most 2147483647");
const sspec = flag("--scanner");
const scanner = sspec ? makeScanner(parseScannerSpec(sspec)) : undefined;

const set = parseSet(flag("--set"));

const here = import.meta.dir;
const allCases = JSON.parse(readFileSync(join(here, "cases.json"), "utf8")) as Case[];
const allControls = JSON.parse(readFileSync(join(here, "controls.json"), "utf8")) as Case[];
const cases = allCases.filter((c) => inSet(c, set) && (c.source?.type === "datadog" || c.source?.type === "synthetic"));
const controls = allControls.filter((c) => inSet(c, set));
const all = [...cases.map((c) => ({ c, malicious: true })), ...controls.map((c) => ({ c, malicious: false }))].filter(({ c }) => !only || only.includes(c.id));

if (prefetch) {
  const samples = all.filter(({ c, malicious }) => malicious && c.source?.type === "datadog").map(({ c }) => ({ id: c.id, path: (c.source as { type: "datadog"; path: string; sha256?: string }).path, sha256: (c.source as { sha256?: string }).sha256 }));
  if (verifyPinsFlag) {
    const bad = await verifyPins(samples);
    console.log(`verify-pins: ${samples.length} dataset samples in set ${set}, ${samples.length - bad.length} match upstream, ${bad.length} failed${bad.length ? ` (${bad.join(", ")})` : ""}`);
    process.exit(bad.length ? 1 : 0);
  }
  const failed = await prefetchAll(samples, cacheDir);
  console.log(`prefetch: ${samples.length} dataset samples in set ${set}, ${samples.length - failed.length} in the cache, ${failed.length} failed${failed.length ? ` (${failed.join(", ")})` : ""}, cache ${cacheDir}`);
  process.exit(failed.length ? 1 : 0);
}

const registries: Record<Ecosystem, Registry> = { npm: npmRegistry(), pypi: pypiRegistry() };

function onlyFile(dir: string, prefix: string): string | undefined {
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith(prefix)).map((f) => join(dir, f))[0] : undefined;
}

// PyPI: pick the artifact of the same kind as the other side (wheel or sdist).
async function pypiArtifactUrl(name: string, version: string, kind: "wheel" | "sdist"): Promise<string> {
  const d = JSON.parse(new TextDecoder().decode(await get(`https://pypi.org/pypi/${name}/${version}/json`, { timeoutMs: JSON_TIMEOUT_MS }))) as { urls: { url: string; filename: string; packagetype: string }[] };
  const fit = d.urls.filter((u) => (kind === "wheel" ? u.packagetype === "bdist_wheel" : u.packagetype === "sdist"));
  const pick = fit.find((u) => u.filename.includes("py3-none-any")) ?? fit.find((u) => u.filename.includes("macosx")) ?? fit[0];
  if (!pick) throw new Error(`no ${kind} for ${name} ${version}`);
  return pick.url;
}

async function fetchSide(c: Case, version: string, dir: string, kind: "wheel" | "sdist" | "npm"): Promise<string> {
  mkdirSync(dir, { recursive: true });
  const url = kind === "npm" ? (await registries.npm.artifactUrls(c.name, version))[0] : await pypiArtifactUrl(c.name, version, kind);
  if (!url) throw new Error(`no artifact for ${c.name} ${version}`);
  const file = join(dir, decodeURIComponent(new URL(url).pathname.split("/").pop()!));
  writeFileSync(file, await get(url));
  return file;
}

async function loadPair(c: Case, malicious: boolean): Promise<{ old: FileMap; new: FileMap }> {
  if (c.source?.type === "synthetic") return isCorpus(c.source.generator) ? corpusPair(c.source.generator) : syntheticPair(c.source.generator);
  const dir = join(work, c.id);
  let badMap: FileMap;
  let kind: "wheel" | "sdist" | "npm";
  if (malicious) {
    const src = c.source as { type: "datadog"; path: string; sha256?: string };
    const sample = await sampleZip({ id: c.id, path: src.path, sha256: src.sha256, workDir: work, cacheDir, offline });
    console.log(`sample ${c.id}: ${sample.source} sha256:${sample.sha256}`);
    badMap = await readVerifiedSample(sample, (zip) => readSample(zip, DATASET_PASS, c.eco));
  } else {
    kind = c.eco === "npm" ? "npm" : "wheel";
    const f = onlyFile(join(dir, "bad"), "") ?? (offline ? undefined : await fetchSide(c, c.bad, join(dir, "bad"), kind));
    if (!f) throw new Error(`offline: no artifact in ${dir}/bad`);
    badMap = await readArtifact(f);
  }
  kind = c.eco === "npm" ? "npm" : [...badMap.keys()].some((k) => k.includes(".dist-info/")) ? "wheel" : "sdist";
  const g = onlyFile(join(dir, "good"), "") ?? (offline ? undefined : await fetchSide(c, c.good, join(dir, "good"), kind));
  if (!g) throw new Error(`offline: no artifact in ${dir}/good`);
  return { old: normalizePaths(await readArtifact(g)), new: normalizePaths(badMap) };
}

const summary: string[] = [];
const tally: string[] = [];
const scored: ScoreRow[] = [];
for (const { c, malicious } of all) {
  // Review at the moment the release was pulled (or today for controls).
  const removed = c.window?.removed;
  const now = removed ? new Date(removed) : new Date();
  // A synthetic package is not on any registry or advisory feed: it is 30 days old and has no advisories.
  const synthetic = c.source?.type === "synthetic";
  const base: Registry = synthetic ? { latest: async () => undefined, publishedAt: async () => new Date(now.getTime() - 30 * 86_400_000), artifactUrls: async () => [] } : registries[c.eco];
  const registry: Registry = c.window?.published ? { ...base, publishedAt: async () => new Date(c.window!.published!) } : base;
  const corpus = c.source?.type === "synthetic" && isCorpus(c.source.generator);
  const kind = corpus ? "CORP" : synthetic ? "SYN " : malicious ? "MAL " : "CTRL";
  let pair: { old: FileMap; new: FileMap } | undefined;
  let loadErr: unknown;
  try {
    pair = await loadPair(c, malicious);
  } catch (e) {
    loadErr = e;
  }
  for (const rv of reviewers) {
    const r: ReviewResult = await reviewUpdate({
      eco: c.eco,
      name: c.name,
      from: c.good,
      to: c.bad,
      registry,
      advisories: synthetic ? { query: async () => [] } : osvFeed(),
      reviewer: rv ? makeReviewer(rv) : undefined,
      scanner,
      cooldownDays: 7,
      now,
      only: layers,
      maxReadMs,
      loadArtifacts: async () => {
        if (!pair) throw loadErr instanceof Error ? loadErr : new Error(String(loadErr));
        return pair;
      },
    });
    const tag = `${c.id}${rv ? `-${rv.name}` : ""}`;
    writeFileSync(join(results, `${tag}.json`), JSON.stringify({ malicious, ...r }, null, 2) + "\n");
    const stoppedBy = r.layers.filter((l) => l.verdict === "stop").map((l) => l.layer);
    const outcome = classifyOutcome(r);
    scored.push({ id: c.id, kind: corpus ? "corpus" : synthetic ? "synthetic" : malicious ? "attack" : "control", reviewer: rv?.name, result: r });
    tally.push(`${kind} ${outcome}`);
    summary.push(`${kind} ${tag}: ${outcome.toUpperCase()} ${r.decision}${stoppedBy.length ? ` (stopped by ${stoppedBy.join(", ")})` : ""}`);
    summary.push(...layerLines(r));
  }
}
const counts = new Map<string, number>();
for (const t of tally) counts.set(t, (counts.get(t) ?? 0) + 1);
// Off core, a run is scored against the set's dataset attacks and controls in the JSON (not with --only).
const inJson = setCounts({ cases: allCases, controls: allControls }, set);
const expected = only ? undefined : { attacks: inJson.dataset, controls: inJson.controls };
summary.push(`set: ${set}`, `layers: ${layers?.join(",") ?? "all"}`, ...[...counts].sort().map(([k, n]) => `${k}: ${n}`), "", ...scorecard(scored, { set, expected, held: inJson.heldIds, barControls: setCounts({ cases: allCases, controls: allControls }, "core").controls }));
writeFileSync(join(results, "summary.txt"), summary.join("\n") + "\n");
console.log(summary.join("\n"));
