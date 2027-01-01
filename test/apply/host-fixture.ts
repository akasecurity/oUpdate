// A scripted host for the apply run: brew, lsof, launchctl, npm and the notify command answer from
// a script, as the previous updater's brew mocks did, and the file system is in memory. Every command
// line is recorded in order, so tests can assert on what ran and in which order.
import type { ApplyConfig } from "../../src/apply/config.ts";
import { DEFAULTS } from "../../src/apply/config.ts";
import type { Exec, ExecResult } from "../../src/apply/exec.ts";
import type { ApplyFs } from "../../src/apply/fs.ts";
import { applyHost as applyHostReal } from "../../src/apply/run.ts";
import type { PinFile } from "../../src/apply/pins.ts";
import type { awaitingTapApproval, TypeBRun, typeBUpgrades } from "../../src/apply/typeb.ts";
import { outdatedVersions } from "../../src/apply/taps.ts";

export interface HostScript {
  /** `brew outdated --formula`. */
  formulas?: string;
  /** Installed version after an upgrade, by name; default is the version `verbose` offered. */
  installedVersion?: Record<string, string>;
  /** `brew outdated --cask`; a cask upgraded this run is no longer listed. */
  casks?: string;
  verbose?: string;
  formulaTaps?: Record<string, string>;
  caskTaps?: Record<string, string>;
  /** `brew info --json=v2 --cask`: a cask's definition fields by name ("no_check" or a hex sha256; the url). A name with no entry prints neither. */
  caskDefs?: Record<string, { sha256?: string; url?: string }>;
  /** `brew info --installed --cask --json=v2`: the installed casks with their tap and definition fields (and `outdated`, default false), by name. Unset: the call prints nothing. */
  installedCasks?: Record<string, { tap: string; sha256?: string; url?: string; outdated?: boolean }>;
  /** A cask's app artifacts (default ["X.app"]). */
  caskApps?: Record<string, string[]>;
  /** A cask's whole artifacts list as brew prints it (wins over caskApps), e.g. [{ app: ["A.app", { target: "B.app" }], target: "/Applications/B.app" }]. */
  caskArtifacts?: Record<string, unknown[]>;
  /** Casks whose artifacts include a pkg. */
  sudoCasks?: string[];
  pinned?: string;
  /** A cask's app bundle short version once this run installed it (`brew info --json=v2 --cask`), by name. */
  bundleAfter?: Record<string, string>;
  /** rc of `brew upgrade <args>` keyed by the args after "upgrade"; `brew reinstall --cask <cask>` reads the key "reinstall --cask <cask>". */
  upgradeRc?: Record<string, number>;
  /** Names brew installs although `brew upgrade <args>` exits nonzero (a set that partly succeeded), keyed like upgradeRc. */
  upgradePartial?: Record<string, string[]>;
  /** Command lines (or prefixes) that time out. */
  timeout?: string[];
  /** rc for a command line (exact). */
  rc?: Record<string, number>;
  /** rc for a command line by call number: the first call takes the first entry, the last entry repeats. */
  rcSeq?: Record<string, number[]>;
  /** `brew deps --include-build ... <name>`: the output by name (default: none). */
  deps?: Record<string, string>;
  /** `brew info --json=v2 --formula <name>`: its build_dependencies (default: none). */
  buildDeps?: Record<string, string[]>;
  /** `brew uses --installed --recursive --formula <name>`: the installed dependents by name (default: none; a name with no entry and `usesRc` unset answers empty). */
  uses?: Record<string, string>;
  /** Only when `--include-implicit` is in the argv / only when `--include-optional` is: the extra `brew deps` output by name. */
  implicitDeps?: Record<string, string>;
  optionalDeps?: Record<string, string>;
  /** brew info --json=v2 --formula: uses_from_macos and uses_from_macos_bounds by name (absent: the keys are left out). */
  /** `sw_vers -productVersion` (absent: the command prints nothing). */
  macos?: string;
  usesFromMacos?: Record<string, { entries: unknown; bounds?: unknown }>;
  /** brew info --json=v2 --formula: alias -> canonical name; the installed keg's used_options by name. */
  aliases?: Record<string, string>;
  usedOptions?: Record<string, string[]>;
  /** The whole `installed` array of the info answer by name (several kegs, or malformed entries). */
  installedKegs?: Record<string, unknown[]>;
  /** full_name of the info answer by name (tap-qualified). */
  fullNames?: Record<string, string>;
  /** Paths whose writeFile throws (a full or read-only disk). */
  failWrite?: string[];
  /** Paths whose lstat fails (an entry that cannot be statted). */
  failStat?: string[];
  /** Paths whose removal throws. */
  failRemove?: string[];
  /** Paths whose read throws (a directory where the file should be, no access). */
  failRead?: string[];
  /** The whole answer for a command line (exact): its rc and what it prints. */
  answers?: Record<string, { rc: number; out: string; err?: string; truncated?: true; timedOut?: true }>;
  /** Successive lsof answers: stdout, or stdout with something on stderr (exit 0 either way). */
  lsof?: (string | { out: string; err: string })[];
  npmOutdated?: string;
  /** `npm view <name>@9.9.9 dependencies optionalDependencies --json`: the dependencies the new version declares (the installed one declares none). */
  npmNewDeps?: string;
  files?: Record<string, string>;
  dirs?: string[];
  pinFiles?: PinFile[];
  /** Paths the fs reports executable (the native Claude Code binary). */
  executables?: string[];
  /** What the fs lists in a directory, by path. */
  listings?: Record<string, string[]>;
  /** Symlinks by path, read and repointed through the fs; a test's scripted update moves them. */
  links?: Record<string, string>;
  /** The native claude binary: `update` output and `--version` output (null: --version fails with rc 1, a line on stdout). */
  claudeUpdateOut?: string;
  claudeVersion?: string | null;
  /** `ps -o <field>= -p <pid>` answers by pid. */
  ps?: Record<string, { comm?: string; command?: string; ppid?: string }>;
}

const ok = (out = ""): ExecResult => ({ rc: 0, out, err: "" });

export function fakeHost(s: HostScript = {}) {
  const calls: string[] = [];
  /** The options each call carried, by command line, in call order (the fixture's answers do not depend on them). */
  const callOpts: { line: string; opts: Parameters<Exec>[1] }[] = [];
  const upgraded = new Set<string>();
  const npmInstalled = new Map<string, string>();
  const lsof = [...(s.lsof ?? [])];
  const installedOf = (n: string) => s.installedVersion?.[n] ?? outdatedVersions(n, s.verbose ?? "").split("→")[1]!;
  const exec: Exec = async (argv, opts) => {
    const line = argv.join(" ");
    calls.push(line);
    callOpts.push({ line, opts });
    if ((s.timeout ?? []).some((t) => line.startsWith(t))) return { rc: 143, out: "", err: "", timedOut: true };
    if (s.rc?.[line] !== undefined) return { rc: s.rc[line]!, out: "", err: "" };
    const seq = s.rcSeq?.[line];
    if (seq?.length) return { rc: seq.length > 1 ? seq.shift()! : seq[0]!, out: "", err: "" };
    if (s.answers?.[line] !== undefined) return { err: "", ...s.answers[line]! };
    const [cmd, ...a] = argv;
    const rest = a.join(" ");
    if (cmd === "brew") {
      if (rest === "--version") return ok("Homebrew 5.0.0\n");
      if (rest === "update") return ok("Already up-to-date.\n");
      if (rest === "--cellar") return ok("/brew/Cellar\n");
      if (rest === "--prefix") return ok("/brew\n");
      if (rest === "--caskroom") return ok("/brew/Caskroom\n");
      if (rest === "list --pinned" || rest === "list --pinned --formula") return ok(s.pinned ?? "");
      if (rest === "list --formula") return ok("good-a\n");
      if (rest.startsWith("linkage")) return ok();
      if (a[0] === "reinstall" && a[1] === "--cask") {
        const rc = s.upgradeRc?.[rest] ?? 0;
        if (rc === 0) upgraded.add(a.at(-1)!);
        return { rc, out: `ATTEMPT ${line}\n`, err: "" };
      }
      if (rest.startsWith("reinstall ")) return ok();
      if (rest.startsWith("uses ")) return ok(s.uses?.[a.at(-1)!] ?? "");
      if (rest.startsWith("deps ")) {
        // The plain answer always; the implicit and optional ones only when the argv asks (so a missing flag is a red row).
        const nm = a.at(-1)!;
        return ok([s.deps?.[nm], a.includes("--include-implicit") ? s.implicitDeps?.[nm] : undefined, a.includes("--include-optional") ? s.optionalDeps?.[nm] : undefined].filter(Boolean).join(""));
      }
      if (rest === "cleanup" || rest.startsWith("cleanup ")) return ok("CLEANUP\n");
      if (rest.startsWith("outdated --json=v2")) {
        const names = (x?: string) => (x ?? "").split(/\s+/).filter(Boolean);
        const f = names(s.formulas).filter((n) => !upgraded.has(n)).map((name) => ({ name, current_version: "9.9" }));
        const c = names(s.casks).filter((n) => !upgraded.has(n)).map((name) => ({ name, current_version: "9.9" }));
        return ok(JSON.stringify({ formulae: f, casks: c }));
      }
      if (rest.startsWith("outdated --verbose")) return ok(s.verbose ?? "");
      if (rest === "outdated --fetch-HEAD --formula" || rest === "outdated --formula") return ok(s.formulas ?? "");
      if (rest === "outdated --cask --greedy-auto-updates") return ok((s.casks ?? "").split(/\s+/).filter((n) => n && !upgraded.has(n)).join("\n"));
      if (rest === "info --installed --cask --json=v2" && s.installedCasks) return ok(JSON.stringify({ casks: Object.entries(s.installedCasks).map(([token, d]) => ({ token, tap: d.tap, outdated: d.outdated ?? false, ...(d.sha256 !== undefined ? { sha256: d.sha256 } : {}), ...(d.url !== undefined ? { url: d.url } : {}) })) }));
      if (rest.startsWith("info --json=v2 --cask ")) {
        const ks = a.slice(3);
        if (ks.length === 1 && (s.sudoCasks ?? []).includes(ks[0]!)) return ok(JSON.stringify({ casks: [{ token: ks[0], artifacts: [{ pkg: ["x.pkg"] }] }] }));
        return ok(JSON.stringify({ casks: ks.filter((k) => s.caskTaps?.[k]).map((k) => ({ token: k, tap: s.caskTaps![k], artifacts: s.caskArtifacts?.[k] ?? [{ app: s.caskApps?.[k] ?? ["X.app"] }], ...(s.caskDefs?.[k] ?? {}), ...(upgraded.has(k) ? { installed: installedOf(k), ...(s.bundleAfter?.[k] ? { bundle_short_version: s.bundleAfter[k] } : {}) } : {}) })) }));
      }
      if (rest.startsWith("info --json=v2 --formula ")) {
        const nm = a.at(-1)!;
        return ok(JSON.stringify({ formulae: [{ name: (s.aliases?.[nm] ?? nm).split("/").at(-1), full_name: s.fullNames?.[nm] ?? s.aliases?.[nm] ?? nm, dependencies: [], build_dependencies: s.buildDeps?.[nm] ?? [], ...(s.usesFromMacos?.[nm] ? { uses_from_macos: s.usesFromMacos[nm].entries, ...(s.usesFromMacos[nm].bounds !== undefined ? { uses_from_macos_bounds: s.usesFromMacos[nm].bounds } : {}) } : {}), installed: s.installedKegs?.[nm] ?? [{ used_options: s.usedOptions?.[nm] ?? [] }] }] }));
      }
      if (rest.startsWith("info --json=v2 ")) {
        const fs = a.slice(2);
        return ok(JSON.stringify({ formulae: fs.filter((f) => s.formulaTaps?.[f]).map((f) => ({ name: f, tap: s.formulaTaps![f], ...(upgraded.has(f) ? { installed: [{ version: installedOf(f) }] } : {}) })) }));
      }
      if (a[0] === "upgrade") {
        const what = a.slice(1).join(" ");
        const rc = s.upgradeRc?.[what] ?? 0;
        if (rc === 0) for (const n of a.slice(1)) upgraded.add(n);
        else for (const n of s.upgradePartial?.[what] ?? []) upgraded.add(n);
        return { rc, out: `ATTEMPT ${line}\n`, err: "" };
      }
      return { rc: 99, out: "", err: `UNEXPECTED ${line}` };
    }
    if (cmd!.endsWith("lsof")) {
      const next = lsof.length > 1 ? lsof.shift()! : lsof[0];
      return next === undefined ? { rc: 1, out: "", err: "" } : typeof next === "string" ? ok(next) : { rc: 0, out: next.out, err: next.err };
    }
    if (cmd === "sw_vers") return ok(s.macos === undefined ? "" : `${s.macos}\n`);
    if (cmd === "ps") {
      const p = s.ps?.[argv[4]!];
      const v = argv[2] === "comm=" ? p?.comm : argv[2] === "command=" ? p?.command : p?.ppid;
      return v === undefined ? { rc: 1, out: "", err: "" } : ok(`${v}\n`);
    }
    if (cmd!.endsWith("/claude")) {
      if (rest === "update") return { rc: 0, out: s.claudeUpdateOut ?? "Checking for updates\nSuccessfully updated\n", err: "" };
      if (rest === "--version") return s.claudeVersion === null ? { rc: 1, out: "dyld: missing symbol\n", err: "" } : ok(`${s.claudeVersion ?? "2.0.0"} (Claude Code)\n`);
      return { rc: 99, out: "", err: `UNEXPECTED ${line}` };
    }
    if (cmd === "npm") {
      if (rest === "outdated -g --json") return { rc: s.npmOutdated && s.npmOutdated !== "{}" ? 1 : 0, out: s.npmOutdated ?? "{}", err: "" };
      if (a[0] === "install" && a.includes("--dry-run") && s.npmNewDeps) return ok(JSON.stringify({ add: [{ name: "fresh", version: "1.2.0", path: "/g/lib/node_modules/tool/node_modules/fresh" }], change: [] }));
      if (a[0] === "view" && a[2] === "dependencies" && /@9\.9\.9$/.test(a[1]!) && s.npmNewDeps) return ok(s.npmNewDeps);
      if (a[0] === "view" && a[2] === "dist.tarball") return ok(`https://registry.npmjs.org/${a[1]!.replace(/@[^@/]*$/, "")}/-/x.tgz\n`);
      // install -g <name>@<version> records it; ls -g reads it back.
      const pin = a[0] === "install" ? a.at(-1)!.match(/^(.+)@([^@/]+)$/) : null;
      if (pin) npmInstalled.set(pin[1]!, pin[2]!);
      if (a[0] === "ls") {
        const v = npmInstalled.get(a.at(-1)!);
        return ok(JSON.stringify({ dependencies: v ? { [a.at(-1)!]: { version: v } } : {} }));
      }
      return ok();
    }
    return ok();
  };

  const files = new Map(Object.entries(s.files ?? {}));
  const dirs = new Set(s.dirs ?? []);
  const writes: string[] = [];
  const spawned: string[][] = [];
  const fs: ApplyFs = {
    home: "/home.test",
    uid: 501,
    exists: async (p) => files.has(p) || dirs.has(p),
    isDir: async (p) => dirs.has(p),
    realPath: async (p) => p,
    isSymlink: async () => false,
    readLink: async (p) => s.links?.[p],
    relink: async (p, target) => {
      writes.push(`relink ${p} ${target}`);
      s.links![p] = target;
    },
    kind: async (p) => ((s.failStat ?? []).includes(p) ? undefined : dirs.has(p) ? "dir" : "file"),
    isExecutable: async (p) => (s.executables ?? []).includes(p),
    // The pending-restarts record directory lists the files written under it (the other directories list nothing, as before).
    listDir: async (p) => s.listings?.[p] ?? (p.endsWith("/pending-restarts") ? [...files.keys()].filter((k) => k.startsWith(`${p}/`)).map((k) => k.slice(p.length + 1)) : []),
    readFile: async (p) => {
      if ((s.failRead ?? []).includes(p)) throw new Error("EISDIR: illegal operation on a directory");
      return files.get(p);
    },
    // A state file: a missing file is undefined, a read failure throws (as src/apply/fs.ts readState). Goes through fs.readFile, so a test that wraps readFile sees it; a file that is there but reads as undefined is unreadable.
    readState: async (p) => {
      if (dirs.has(p) && !files.has(p)) throw new Error(`EISDIR: illegal operation on a directory, read '${p}'`);
      const t = await fs.readFile(p);
      if (t === undefined && files.has(p)) throw new Error(`cannot read ${p}`);
      return t;
    },
    writeFile: async (p, t) => {
      if ((s.failWrite ?? []).includes(p)) throw new Error("ENOSPC: no space left on device");
      writes.push(p);
      files.set(p, t);
    },
    remove: async (p) => {
      if ((s.failRemove ?? []).includes(p)) throw new Error("EPERM: operation not permitted");
      writes.push(`rm ${p}`);
      files.delete(p);
    },
    mtimeDay: async () => "2026-10-20",
    spawnDetached: async (argv) => {
      spawned.push(argv);
      calls.push(`spawn ${argv.join(" ")}`);
      return 4242;
    },
    pinFiles: () => s.pinFiles ?? [],
  };
  return { exec, fs, calls, callOpts, files, writes, spawned };
}

export function testConfig(over: Partial<ApplyConfig> = {}): ApplyConfig {
  return {
    host: "hosta",
    stateDir: "/state.test",
    brew: "brew",
    // The bun globals lane is off in the fixture: its own tests are test/apply/bun-global.test.ts.
    bun: null,
    npm: "npm",
    lsof: "/usr/sbin/lsof",
    officialTaps: ["homebrew/core", "homebrew/cask"],
    typeBTaps: ["example/svc"],
    upstreamTaps: [],
    appBundles: [],
    pkgInstallers: [],
    releaseBinaries: [],
    hostPrefixes: [],
    pinRoots: [],
    caskExclude: [],
    inPlaceCasks: [],
    releaseAppQuarantine: [],
    runningApps: [],
    heldByDesign: [],
    stuckAfter: 1,
    sensitive: DEFAULTS.sensitive,
    deferred: [],
    timeoutMs: 1000,
    upgradeTimeoutMs: 500,
    npmRegistry: DEFAULTS.npmRegistry,
    npmNewDependencyDays: DEFAULTS.npmNewDependencyDays,
    riskyKeepPrevious: [],
    tailscaleCanaryOrder: ["host-a", "host-b", "host-c", "host-d", "host-e", "host-f", "host-g"],
    firewallAllow: [],
    osUpdate: { enabled: false, drainTimeoutS: 600, maxMinorOnly: true, allowLabels: [], authrestartUser: "", volumeOwner: "", drainCommand: [], passwordCommand: [], go: [], services: [], pendingMaxAgeDays: 3 },
    ...over,
  };
}

/**
 * Stand-ins for the Type B review and the advisory review (ported and tested in slice 2), as the
 * bash tests mocked type_b_brew_review: each records what it was asked and with which notify.
 * rc 0 approves (the upgrade then goes through the run's own upgrade function), 1 FLAGs, 2 is no review.
 */
export function fakeTypeB(rc: 0 | 1 | 2 = 0, kind = "formula-only, prebuilt", unreadable = false) {
  const seen: string[] = [];
  /** The reviewBudgetMs each upgrades() call was given, in call order. */
  const budgets: (number | undefined)[] = [];
  const upgrades: typeof typeBUpgrades = async (_env, _r, pairs, o) => {
    budgets.push(o.reviewBudgetMs);
    const run: TypeBRun = o.into ?? { upgraded: [], upgradedFull: [], failed: [], flagged: false, log: [] };
    for (const { pkg, tap } of pairs) {
      // As typeb.ts: the stop counter is read before anything else, the dry-run branch included.
      if (o.skip?.(`${tap}/${pkg}`)) continue;
      seen.push(`TBREVIEW ${pkg} ${tap} suppress=0`);
      if (rc !== 0) {
        run.flagged = true;
        if (unreadable) (run.unreadable ??= []).push(`${tap}/${pkg}`);
        // As typeb.ts: the hold with its reason, for the status file.
        (run.holds ??= []).push({ name: `${tap}/${pkg}`, why: "review FLAG", findings: "fixture FLAG" });
        await o.notify(`⚠️ <b>${o.host} Type B FLAG — ${pkg}</b>\nfixture FLAG\nLog: -`);
        continue;
      }
      if (o.dryRun) {
        run.log.push(`  dry-run: would upgrade ${pkg}`);
        continue;
      }
      const code = await o.upgrade(`${tap}/${pkg}`);
      if (code === "held") continue;
      if (code === 0) {
        run.upgraded.push(pkg);
        run.upgradedFull.push(`${tap}/${pkg}`);
      } else {
        run.failed.push(pkg);
        run.flagged = true;
      }
    }
    return run;
  };
  const awaiting: typeof awaitingTapApproval = async (_env, _r, formulas, casks, verbose, o) => {
    const log: string[] = [];
    const items: string[] = [];
    for (const { pkg, tap } of formulas) {
      seen.push(`TBREVIEW ${pkg} ${tap} suppress=1`);
      // The advisory review's own notices are logged, never sent (the real one swaps the notify).
      log.push(`[advisory — not notified] ${o.host} Type B FLAG — ${pkg}`);
      const verdict = rc === 0 ? `APPROVE (${kind})` : rc === 1 ? `FLAG (${kind})` : "n/a";
      items.push(`${tap} (${pkg} ${outdatedVersions(pkg, verbose, "<")}, review: ${verdict})`);
    }
    for (const { pkg, tap } of casks) items.push(`${tap === "tap-unresolved" ? "(unresolved tap)" : tap} (${pkg} ${outdatedVersions(pkg, verbose, "!=")}, review: n/a (cask))`);
    return { items: items.join("; "), log };
  };
  return { seen, budgets, typeB: { upgrades, awaiting } };
}

/**
 * The owner lock a live run takes in tests: always granted, never the kernel's. A live run takes a marker lock under its state folder (brew-live.lock); a test that left
 * `ownerLock` out would flock a real file path. Every test that runs applyHost uses `applyHost` from here, which fills it in; a test that scripts the lock passes its own. A test that goes through applyMain or readiness() still reaches the real lock (OUP-703).
 */
export const stubOwnerLock = { take: async () => true, release: async () => {}, held: async () => false };
export const applyHost: typeof applyHostReal = (cfg, exec, fs, opts) => applyHostReal(cfg, exec, fs, { ownerLock: stubOwnerLock, ...opts });
