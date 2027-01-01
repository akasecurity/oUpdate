// Review of a third-party tap's formula before it installs, ported from the previous updater's
// formula review. The deterministic gates run first (formula-gates.ts); then the whole
// current formula file, plus its git diff since the tap revision the installed version came
// from, goes to the reviewer through chunkedReview. An APPROVE records the tap pin (package,
// tap dir, the HEAD reviewed, formula path), which the install checks again right before it
// runs, so a tap that moves after the review is not installed.
//
// Return codes, as in the bash: 0 the formula may install, 1 FLAG (notified), 2 cannot review.

import type { Reviewer } from "../review.ts";
import { chunkedReview, type Caps } from "./chunked.ts";
import { astHolds, readDecision } from "./formula-ast.ts";
import { artifactKind, brewLoads, formulaDeps, formulaUrls, isFormulaFile, linkTarget, loadsOtherFiles, namedTapFiles, otherTapFiles, rubyCode, supportFilesChanged, underRoot, urlOrigin, type RubyRun } from "./formula-gates.ts";
import { logText } from "./log-text.ts";
import { DIFF_GLOBAL, DIFF_OPTS, gatherSurface, gitFailed, gitTooOld, PATHS_AS_GIVEN, type Git, type Surface } from "./surface.ts";
import { tapIn } from "./taps.ts";

/** The parts of `brew info --json=v2` (formulae[0]) the review reads. */
export interface BrewFormulaInfo {
  tap?: string;
  full_name?: string;
  ruby_source_path?: string;
  versions?: { stable?: unknown };
  urls?: { stable?: { url?: unknown } };
  dependencies?: string[];
  build_dependencies?: string[];
  test_dependencies?: string[];
  recommended_dependencies?: string[];
  optional_dependencies?: string[];
  uses_from_macos?: (string | Record<string, unknown>)[];
}

export interface FormulaEnv {
  brewInfo(name: string): Promise<BrewFormulaInfo | undefined>;
  /** `brew --cellar <name>`, or "" when brew cannot say. */
  cellar(name: string): Promise<string>;
  readFile(path: string): Promise<string | undefined>;
  git: Git;
  /** brew's portable Ruby (portableRuby), to read a formula's code with Ripper; without it the raw text is read (fails closed). */
  ruby?: RubyRun;
}

export interface TapPin {
  pkg: string;
  tapDir: string;
  head: string;
  rbPath: string;
}

export interface FormulaReviewArgs {
  pkg: string;
  tap: string;
  oldVer: string;
  newVer: string;
  artifact: "prebuilt" | "source" | "unknown";
  /** The tap's git checkout and its HEAD, read before the review starts. */
  tapDir: string;
  head: string;
  newUrl?: string;
  /** Official taps: a new dependency from one of these is allowed. */
  officialTaps: string[];
  host: string;
  logFile?: string;
  notify: (text: string) => void | boolean | Promise<void | boolean>;
  caps?: Caps;
  reviewBudgetMs?: number;
  /** The tap is the upstream source repo: review the release diff's supply-chain surface, not every changed file. */
  upstream?: boolean;
}

export interface FormulaReviewResult {
  rc: 0 | 1 | 2;
  calls: number;
  log: string[];
  pin?: TapPin;
  findings?: string;
  reason?: string;
  /** Held by a gate before any reviewer call because the installed formula text was read but yields no url; never set for a failed command or a missing revision, nor from any model text. */
  unreadable?: true;
}

export const SURFACE_TAIL = `This is an UPSTREAM-repo tap: the diff sections after the formula are the release's supply-chain surface (build and install scripts, manifests, lockfiles, CI/release workflows, packaging, new executables). Other source files are not shown on purpose. Besides the indicators listed after the diff, also FLAG, quoting the line:
7. A new network-touching install or build step (curl/wget/git clone, a download or socket call in setup.py, a Makefile, a script or a build hook)
8. A new or changed dependency from an unexpected source or version: a url, a VCS or direct reference, another index, a typosquat-like name, or a pin loosened to anything
9. A new install/postinstall hook, an added executable or binary, or a workflow change that reads secrets, publishes, or fetches and runs code
Ordinary version bumps, new registry-pinned dependencies of well-known packages and build-flag changes are APPROVE.`;

export const VERDICT_CONTRACT = `Output format — line 1 is parsed literally, and anything unexpected there is read as FLAG:
  Line 1: the single word APPROVE or FLAG, alone. No reason, no punctuation, no package name on that line.
  Line 2 onward: your reasoning.
In an APPROVE, do not write the words flag/flagged/hold/reject/deny/block/blocks anywhere, and do not write a "Verdict:" line — each is read as a second, contradicting verdict. Write "no attack indicators found" instead. Call a Ruby install or service block a "stanza", "section" or "clause", never a "block".`;

const ARTIFACT_LINE = {
  prebuilt:
    "Artifact: a PREBUILT download — there is no source to review, so this formula IS the whole review. brew verifies the download against the sha256 pinned in the formula, so what matters is WHERE the url points and what the install/post_install/service sections do.",
  upstream:
    "Artifact: built from source, and this tap IS the upstream project repository. The release's source diff is too large to read; the supply-chain surface of it follows the formula. Review the formula and that surface, nothing else.",
  source: "Artifact: built from source (the upstream source diff is not part of this review, and the update is held until it is reviewed; review only the formula here).",
  unknown:
    "Artifact: a release asset whose kind is not known (a prebuilt download or a source archive): review the formula as for a PREBUILT download, where the url points and what the install/post_install/service sections do, and also as a source build (the upstream source diff is not part of this review, and the update is held until it is reviewed).",
};

export const FORMULA_TAIL = `Check for these explicit attack indicators only:
1. url or sha256 changes that point a download at an unexpected host (anything other than the project's own release location — its GitHub releases/archive or its official download domain) — FLAG with quoted line
2. New or changed install, post_install or service sections that fetch from the network or run shell commands — FLAG with quoted line
3. New resource sections downloading from unfamiliar hosts — FLAG with quoted line
4. system(...), backticks, %x(), Utils.popen or curl|sh / wget|sh style fetch-and-execute (routine build commands such as system "make", "cargo", "go", "cmake" on the project's own sources are normal) — FLAG with quoted line
5. Writes outside the formula's own prefix (/etc, /Library, ~/, LaunchAgents/LaunchDaemons, shell rc files) — FLAG with quoted line
6. Obfuscation (base64/hex blobs, eval, string-built commands, pack/unpack tricks) — FLAG with quoted line

Treat routine maintenance as legitimate: a new version string, the url moving to the same project's new release asset on the same host and the same artifact kind as before (release asset stays a release asset, source archive stays a source archive), a new sha256 for it, bottle/livecheck/test-section changes and dependency changes to well-known formulae are APPROVE. A url that moves to a different host or changes artifact kind is NOT routine.

${VERDICT_CONTRACT}
If FLAG, quote the specific offending line(s) verbatim and name the indicator from the list above. 12 lines max.`;

function infoDeps(info: BrewFormulaInfo | undefined): string[] {
  if (!info) return [];
  // A string is a name, an object maps names to options; anything else becomes text and goes
  // to the unresolved FLAG, as the bash's jq output did.
  const list = (v: unknown) => (Array.isArray(v) ? v : []);
  const uses = list(info.uses_from_macos).flatMap((u) => (typeof u === "string" ? [u] : u && typeof u === "object" && !Array.isArray(u) ? Object.keys(u) : [JSON.stringify(u) ?? String(u)]));
  return [
    ...list(info.dependencies),
    ...list(info.build_dependencies),
    ...list(info.test_dependencies),
    ...list(info.recommended_dependencies),
    ...list(info.optional_dependencies),
    ...uses,
  ];
}

export async function formulaReview(env: FormulaEnv, r: Reviewer, a: FormulaReviewArgs): Promise<FormulaReviewResult> {
  const log: string[] = [];
  const upgrade = `${a.oldVer} → ${a.newVer}`;
  const send = async (text: string) => {
    try {
      await a.notify(text);
    } catch {
      log.push(`${a.pkg}: the notice could not be sent`);
    }
  };
  const gate = async (said: string, unreadable = false): Promise<FormulaReviewResult> => {
    const reason = logText(said);
    log.push(`${a.pkg}: ${reason} — FLAG`);
    await send(`⚠️ <b>${a.host} Type B FLAG — ${a.pkg} (formula)</b>\n${reason}\nUpgrade: ${upgrade}\nLog: ${a.logFile ?? "-"}`);
    return { rc: 1, calls: 0, log, reason, ...(unreadable ? { unreadable: true as const } : {}) };
  };

  const info = await env.brewInfo(`${a.tap}/${a.pkg}`);
  const rbPath = info?.ruby_source_path ?? "";
  const rbShown = logText(rbPath);
  const ftext = a.tapDir && a.head && rbPath ? await env.readFile(`${a.tapDir}/${rbPath}`) : undefined;
  if (ftext === undefined) {
    log.push(`${a.pkg}: cannot locate the tap's formula file in a git checkout (tap dir '${a.tapDir}', path '${rbShown}') — FLAG`);
    await send(`⚠️ <b>${a.host} Type B FAIL — ${a.pkg} (formula)</b>\nCould not locate the tap's formula file for review. Manual review required.\nLog: ${a.logFile ?? "-"}`);
    return { rc: 2, calls: 0, log };
  }

  const cellar = await env.cellar(`${a.tap}/${a.pkg}`);
  const receiptText = cellar ? await env.readFile(`${cellar}/${a.oldVer}/INSTALL_RECEIPT.json`) : undefined;
  // A receipt of any other shape (null, an array, a string) reads as no revision and no deps.
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  let receipt: Record<string, unknown> = {};
  try {
    const parsed: unknown = receiptText ? JSON.parse(receiptText) : {};
    if (isObj(parsed)) receipt = parsed;
  } catch {
    receipt = {};
  }
  const source = isObj(receipt.source) ? receipt.source : {};
  const oldRev = typeof source.tap_git_head === "string" ? source.tap_git_head : "";
  const runtimeDeps = (Array.isArray(receipt.runtime_dependencies) ? receipt.runtime_dependencies : [])
    .map((d: unknown) => (isObj(d) ? d.full_name : undefined))
    .filter((n): n is string => typeof n === "string");

  let surface: Surface | undefined;
  let surfaceWhy = "no tap revision to diff from";
  let wholeNote = "";
  let fdiff = "";
  let oldText = "";
  if (!oldRev) {
    wholeNote = `the install receipt for ${a.oldVer} records no tap revision`;
  } else if (gitFailed(await env.git(a.tapDir, ["cat-file", "-e", `${oldRev}^{commit}`]))) {
    wholeNote = `the receipt's tap revision ${oldRev.slice(0, 12)} is not in the local tap clone`;
  } else {
    // The path as the tree of the new revision spells it: the disk may spell it composed or decomposed, and git reads the bytes it is given.
    let rbGit = rbPath;
    if (gitFailed(await env.git(a.tapDir, [...PATHS_AS_GIVEN, "cat-file", "-e", `${a.head}:${rbPath}`]))) {
      const ht = await env.git(a.tapDir, ["ls-tree", "-r", "-z", "--name-only", a.head]);
      const same = gitFailed(ht) ? [] : ht.out.split("\0").filter((f) => f !== "" && f.normalize("NFC") === rbPath.normalize("NFC"));
      if (same.length === 1) rbGit = same[0]!;
    }
    const fd = await env.git(a.tapDir, [...DIFF_GLOBAL, "diff", ...DIFF_OPTS, `${oldRev}..${a.head}`, "--", rbGit]);
    if (gitFailed(fd)) return gate(`git could not read the formula diff (rc ${fd.rc}${gitTooOld(fd.rc)}) — manual review`);
    fdiff = fd.out;
    // The installed text at its revision. A file the tap moved since is read from where it was: the one file of the
    // same name where brew loaded formulas at that revision: Formula/ (any depth) if it existed, else
    // HomebrewFormula/ (any depth), else the tap root. A file anywhere else was never what brew read.
    let shown = await env.git(a.tapDir, [...PATHS_AS_GIVEN, "show", `${oldRev}:${rbGit}`]);
    if (gitFailed(shown)) {
      const base = rbGit.split("/").at(-1)!;
      const rev = oldRev.slice(0, 12);
      // NUL-separated (-z lists every path as it is, never quoted), so a path with non-ASCII characters is never dropped.
      const tree = await env.git(a.tapDir, ["ls-tree", "-r", "-z", "--name-only", oldRev]);
      // The revision is there but the installed text is not: never reviewed without it (its url and deps go unchecked).
      // An ordinary hold, counted toward stuck: no installed text was read (see unreadable), and it may persist.
      if (gitFailed(tree)) return gate(`cannot list the tap at revision ${rev} — manual review`);
      const files = tree.out.split("\0").filter(Boolean);
      const dir = ["Formula/", "HomebrewFormula/"].find((d) => files.some((f) => f.startsWith(d)));
      // A path from the disk may be spelled composed or decomposed: the names of the tree are compared normalized, and read as the tree has them.
      const nfc = base.normalize("NFC");
      const was = files.filter((f) => (dir ? f.startsWith(dir) && f.normalize("NFC").endsWith(`/${nfc}`) : f.normalize("NFC") === nfc));
      if (was.length !== 1) return gate(`cannot read the installed formula at its tap revision ${rev} (no single ${base} there) — manual review`);
      shown = await env.git(a.tapDir, [...PATHS_AS_GIVEN, "show", `${oldRev}:${was[0]}`]);
      if (gitFailed(shown)) return gate(`cannot read the installed formula at its tap revision ${rev} (git show of ${was[0]} failed) — manual review`);
    }
    oldText = shown.out;
    if (!fdiff) wholeNote = `the formula file shows no change between ${oldRev.slice(0, 12)} and the current tap checkout`;
    // Every path, a rename's source too (not left to rename detection or the user's diff.renames).
    // NUL-separated (-z), as the ls-tree above: git never C-quotes a path then, so a non-ASCII cmd/ name is still matched.
    const names = await env.git(a.tapDir, ["diff", "--no-renames", "--ignore-submodules=none", "--name-only", "-z", `${oldRev}..${a.head}`]);
    if (gitFailed(names)) return gate(`git could not list the changed tap files (rc ${names.rc}) — manual review`);
    const changed = names.out.split("\0").filter(Boolean);
    if (a.upstream) {
      const g = await gatherSurface(env.git, a.tapDir, oldRev, a.head);
      if (!g.ok) surfaceWhy = g.why;
      else {
        surface = g.surface;
        if (surface.findings.length) return gate(`upstream release surface — manual review: ${surface.findings.join("; ")}`);
      }
    } else {
      // Not prebuilt is the conservative side: an asset of unknown kind may be a source build, so it gets the source rule (tooling and source files hold it).
      const sourceBuilt = a.artifact !== "prebuilt";
      // A prebuilt formula with a changed file brew would not load by its path: follow the tap's symlinks from every path brew
      // loads (cmd -> tools, cmd/brew-x -> ../scripts/x.sh, and on through further links), so their targets count as loadable.
      const linked: string[] = [];
      if (!sourceBuilt && changed.some((f) => !isFormulaFile(f) && !brewLoads(f))) {
        const tree = await env.git(a.tapDir, ["ls-tree", "-r", "-z", a.head]);
        if (gitFailed(tree)) return gate(`cannot list the tap at ${a.head.slice(0, 12)} to follow its symlinks — manual review`);
        const all = new Set(
          tree.out
            .split("\0")
            .filter((e) => e.startsWith("120000 "))
            .map((e) => e.slice(e.indexOf("\t") + 1)),
        );
        const links = new Set(all);
        for (let grew = true; grew; ) {
          grew = false;
          for (const l of [...links]) {
            if (!brewLoads(l) && !underRoot(l, linked)) continue;
            links.delete(l);
            const t = await env.git(a.tapDir, [...PATHS_AS_GIVEN, "cat-file", "blob", `${a.head}:${l}`]);
            if (gitFailed(t)) return gate(`cannot read the tap symlink ${l} — manual review`);
            const to = linkTarget(l, t.out, (p) => all.has(p));
            if (to !== undefined) {
              linked.push(to);
              grew = true;
            }
          }
        }
      }
      const bad = supportFilesChanged(changed, sourceBuilt, linked);
      if (bad.length) return gate(`tap support files changed — manual review: ${bad.join(" ")}`);
    }
    // The formula's code, read by Ruby only when another tap file changed; when Ruby cannot read it, its raw text is read
    // (fails closed) and the run log and the hold say why, so a hold that never clears can be traced.
    const lexed = changed.some((f) => f !== "" && f !== rbGit) ? await rubyCode(ftext, env.ruby) : { code: ftext };
    const code = "code" in lexed ? lexed.code : undefined;
    const why = "why" in lexed ? lexed.why : undefined;
    const rawNote = why ? ` (the formula's raw text was read: ${why})` : "";
    if (why) log.push(`${a.pkg}: formula code not read by Ruby (${why}); its raw text is read`);
    const others = otherTapFiles(changed, rbGit, ftext, code);
    // The regex reader decides as before; the formula's own parse (formula-ast.ts) only adds holds, and Ruby that cannot parse it holds (readDecision).
    if (others.length) {
      const d = readDecision(ftext, code, await astHolds(ftext, env.ruby));
      if (d?.kind === "legacy") return gate(
        `formula loads other tap files (require/load/*eval/send/__dir__/__FILE__/IO|File reads/Pathname/the tap's path) and other tap files changed — manual review: ${others.join(" ")}${rawNote}`,
      );
      if (d?.kind === "parsed") return gate(`formula loads or runs a file it does not name (parsed: ${d.why}) and other tap files changed — manual review: ${others.join(" ")}`);
      if (d?.kind === "failed") return gate(`formula could not be parsed by Ruby (${d.why}) and other tap files changed — manual review: ${others.join(" ")}${rawNote}`);
    }
    const named = namedTapFiles(others, ftext);
    if (named.length) return gate(`formula names changed tap files — manual review: ${named.join(" ")}`);
  }

  if (a.upstream && !surface) return gate(`upstream tap: the release diff cannot be established (${surfaceWhy}) — manual review`);

  // Artifact kind and source repo, against every top-level url of the installed formula.
  const oldUrls = oldText ? formulaUrls(oldText) : [];
  if (a.artifact !== "source") {
    if (!oldUrls.length) {
      if (oldText) return gate("cannot read the installed formula's url — manual review", true);
      return gate(`cannot establish the installed artifact kind (${wholeNote || "no installed formula text to compare"}) — manual review`);
    }
    // An installed url that is not prebuilt counts: an unknown asset may have been a source archive. Unknown on both sides is held too, but it is not called a change.
    const src = oldUrls.find((u) => artifactKind(u) !== "prebuilt");
    if (src) {
      const was = artifactKind(src);
      if (was === a.artifact) return gate(`artifact kind ${was} in the installed and the new formula — manual review (installed formula had ${src})`);
      return gate(`artifact kind changed ${was}→${a.artifact} — manual review (installed formula had ${src})`);
    }
  } else if (oldUrls.length) {
    // A new source archive over an installed formula that was not source (a prebuilt download, or one of unknown kind) is a kind change too: on a listed upstream
    // tap it would otherwise take the release-surface review and the pin. An installed url that cannot be read is held below.
    const moved = oldUrls.find((u) => artifactKind(u) !== "source");
    if (moved) return gate(`artifact kind changed ${artifactKind(moved)}→source — manual review (installed formula had ${moved})`);
  }
  // An installed formula whose url cannot be read (an odd shape: a constant, a method call, a url only in a resource block)
  // leaves the source repo unchecked: held, never reviewed on the new url alone. No installed text at all is not this case.
  if (oldText && !oldUrls.length) return gate("cannot read the installed formula's url — manual review", true);
  if (oldUrls.length) {
    // The new url brew reports, else every top-level url of the new formula text; none readable is held.
    const newUrls = a.newUrl ? [a.newUrl] : formulaUrls(ftext);
    // An ordinary hold, counted toward stuck: it is the new formula's url, not the installed text, that cannot be read.
    if (!newUrls.length) return gate("cannot read the new formula's url — manual review");
    const origins = [...new Set(oldUrls.map(urlOrigin))];
    const moved = [...new Set(newUrls.map(urlOrigin))].filter((o) => !origins.includes(o));
    if (moved.length) return gate(`source repo changed: ${origins.join(" ")} → ${moved.join(" ")} — manual review`);
  }

  // New dependencies outside the official taps. The old set is by full name (a bare name is
  // homebrew/core), so a tap formula named like a core one cannot stand in for it.
  const newDeps = [...new Set([...infoDeps(info), ...formulaDeps(ftext)])].sort();
  const oldLit = new Set([
    ...runtimeDeps,
    ...formulaDeps(oldText),
  ]);
  const badDeps: string[] = [];
  for (const d of newDeps) {
    if (oldLit.has(d)) continue;
    const di = await env.brewInfo(d);
    const t = di?.tap ?? "";
    const fn = di?.full_name ?? "";
    if (!t || !fn) {
      badDeps.push(`${d}(unresolved)`);
      continue;
    }
    if (tapIn(t, a.officialTaps)) continue;
    if (oldLit.has(fn)) continue;
    badDeps.push(fn);
  }
  if (badDeps.length) return gate(`new dependency outside the official taps: ${badDeps.join(" ")} — manual review`);

  let body = `=== ${rbShown} (status: whole current formula file) ===\n${ftext}`;
  let scope: string;
  if (!wholeNote) {
    body += `\n=== ${rbShown} (status: formula diff ${oldRev.slice(0, 12)}..HEAD) ===\n${fdiff}`;
    scope = `the whole current formula file, followed by a git diff of it from the tap revision the installed version came from (${oldRev.slice(0, 12)}) to the current tap checkout`;
    log.push(`formula: whole ${rbShown} + diff ${oldRev.slice(0, 12)}..${a.head.slice(0, 12)}`);
  } else {
    scope = "the whole current formula file only (no diff)";
    log.push(`formula: whole file ${rbShown} (${wholeNote})`);
  }
  if (surface) {
    for (const f of surface.files) body += `\n=== ${logText(f.path)} (status: release diff ${oldRev.slice(0, 12)}..HEAD) ===\n${f.diff}`;
    body += `\n=== release surface summary (status: note) ===\n${surface.files.length} surface files shown above; ${surface.otherCount} other changed files (source code) not shown.`;
    scope += ", then the release diff of its supply-chain surface";
  }
  let head = `You are reviewing a third-party Homebrew FORMULA — the Ruby recipe that tells brew what to download and how to build and install it — for supply chain attack indicators.

Package: ${a.pkg}
Tap: ${a.tap} (single-maintainer / small-team third-party, NOT registry-signed)
Upgrade: ${upgrade}
${surface ? ARTIFACT_LINE.upstream : ARTIFACT_LINE[a.artifact]}
Formula: ${rbShown} — below is ${scope}.`;
  if (surface) head += `\n${SURFACE_TAIL}`;
  if (wholeNote) head += `\nNOTE: this is the WHOLE current formula file, not a diff, because ${wholeNote}. Judge the formula as it stands.`;

  const res = await chunkedReview(r, {
    title: "Type B formula review",
    label: `${a.pkg} (formula)`,
    upgrade,
    head,
    tail: FORMULA_TAIL,
    diff: body,
    diffLabel: `Homebrew formula (${rbShown}):`,
    caps: a.caps,
    budgetMs: a.reviewBudgetMs,
    host: a.host,
    logFile: a.logFile,
    notify: a.notify,
  });
  log.push(...res.log);
  // A reason with a verdict is the reviewer's own words.
  if (!res.approved) return { rc: 1, calls: res.calls, log, reason: res.reason, ...(res.findings ? { findings: res.findings } : {}) };
  return { rc: 0, calls: res.calls, log, pin: { pkg: a.pkg, tapDir: a.tapDir, head: a.head, rbPath } };
}
