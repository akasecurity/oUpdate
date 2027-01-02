// The host apply's config: everything host-specific comes from here, nothing is built in. It is
// the "apply" object of oupdate's config file. Paths must be absolute. An unknown key or a wrong
// type is an error, so a typo never silently turns a guard off.

import { parseClaims, type Claim } from "./status-models.ts";
import { basename, isAbsolute, join, posix } from "node:path";
import { entryKey } from "./appbundle-release.ts";
import { expandEnv } from "../env.ts";
import type { Caps } from "./chunked.ts";
import type { DeferredService } from "./waiter.ts";
import type { LabelRestart } from "./kegs.ts";
import type { AppBundle, AppRelease } from "./appbundle.ts";
import type { PkgInstaller } from "./installers.ts";
import { DEFAULT_COOLDOWN_DAYS, DEFAULT_MAX_BYTES, type ReleaseBinary } from "./releasebin.ts";
import { RESTART_ARGV_MAX, labelIsServiceName, matchOwner, type StaleOwner } from "./owner-waiter.ts";
import { TAILSCALE_LABELS } from "./restart-gate.ts";
import { DEFAULT_CANARY_ORDER, DEFAULT_RISKY_KEEP_PREVIOUS, verifyPeers } from "./tailscale-sweep.ts";
import { DEFAULT_STALE_IMAGE_DAYS, type ContainersConfig } from "./containers.ts";
import { DEFAULT_CHECK_TIMEOUT_MS, IMAGE_DIGEST, SERVICE_NAME, type ServiceCheck, type ServiceConfig } from "./compose-local.ts";
import { DEFAULT_FRESHNESS, type FreshnessConfig } from "./freshness.ts";
import type { ClaudePluginsConfig } from "./claude-plugins.ts";
import { DEFAULT_PI_ROOTS, type PiPackagesConfig } from "./extensions/pi.ts";
import type { PiPinConfig } from "./extensions/pin.ts";
import { TREE_CEILING_BYTES, TREE_CEILING_FILES } from "./tree.ts";
import { parseFirewallAllow, type FirewallAllow } from "./firewall.ts";
import { parseSchedule, type ScheduleSetting } from "./schedule-setting.ts";
import { LABEL_OK, OS_UPDATE_DEFAULTS, SERVICE_OK, USER_NAME, type GoAhead, type OsUpdateConfig } from "./osupdate.ts";
import type { KeyConfig } from "../adapters/reviewer/key.ts";
import { REPO_ID } from "./model-notices.ts";
import { validateReviewerSpec, type ReviewerSpec } from "../adapters/reviewer/spec.ts";

export interface ModelsSettings extends KeyConfig {
  dirs: string[];
  sources: Record<string, string>;
  extraRoots?: string[];
  claims?: Claim[];
  claimFiles?: string[];
  engines?: { url: string }[];
  /** The check of `oupdate models update`: a command, run with the model id as its last argument. */
  check?: string[];
}

export interface RestartHelper {
  /** A narrow root helper run as `sudo -n <path> <package>`. */
  path: string;
  /** Packages it may restart. */
  packages: string[];
  /** Of those, the ones restarted detached after a delay (a restart that would cut this run's own connection). */
  detached?: string[];
  delaySec?: number;
  /** Bound on one `sudo -n <path> <package>` call (default: the run's command limit, `timeoutMs`; at most 2147483). */
  timeoutSec?: number;
}

/** One command run after the runtime formula the updater runs under is upgraded (restart.services). */
export interface RuntimeRestartService {
  name: string;
  /** An argv, never a shell string; argv[0] absolute. */
  command: string[];
  /** Services run lowest order first, one at a time. */
  order: number;
  /** Bound on the command, in seconds (default 60). */
  timeoutSec?: number;
}

/** What follows an upgrade of the runtime formula the updater runs under: the restarts, and the check that says it is safe to make them. Absent: that formula stays held. */
export interface RuntimeRestart {
  services: RuntimeRestartService[];
  /** Run before the restarts: exit 0 is safe to restart, anything else is busy. */
  guard?: string[];
}

/** A gated formula: after its upgrade and owner restart, a quality check; a confirmed fail rolls it back and holds the release (release-checks.ts). */
export interface ReleaseCheck {
  /** Bare or tap-qualified; matched on its last segment. */
  formula: string;
  /** Run with GATE_VERSION=<the installed version>: exit 0 PASS, 1 FAIL, anything else (or a timeout) could not run. */
  command: string[];
  /** FAIL is rerun this many more times; FAIL on every attempt is a confirmed fail (default 1). */
  retries: number;
  /** Per attempt, and per before/after command (default 900). */
  timeoutSec: number;
  /** The check the config makes for tailscale (tailscale-verify.ts): a run that does not upgrade tailscale behaves as if it were not there. */
  builtin?: boolean;
  /** Host names, first goes first: a host upgrades the formula only after every earlier one recorded a pass. With sweepRead, never for tailscale. */
  canaryOrder?: string[];
  /** The reader of the other hosts' records (argv; the version is appended), as tailscaleSweepRead. */
  sweepRead?: string[];
  /** Run right before the formula's upgrade (only when it is upgraded this run). */
  before?: string[];
  /** Run once the check passed, could not run, or the restored version passed; also when the run stops before any verdict. */
  after?: string[];
  /** before, command and after run as this user: sudo -n -u <user> -H --preserve-env=<the GATE_ names the command or hook gets> -- <argv>. */
  runAs?: string;
  /**
   * What a check that could not run (an exit other than 0 and 1, a timeout, a start that failed, a killed child) is: "keep" (default, absent here) keeps the new version and owes after;
   * "fail" counts it as a confirmed fail (rollback and hold), not retried. Not for tailscale.
   */
  couldNotRun?: "fail";
  /**
   * launchd labels (matched literally) whose restart the check always needs, found by the stale-keg
   * scan or not: system/<label> when /Library/LaunchDaemons/<label>.plist exists, else gui/<uid>/<label>
   * when a LaunchAgent plist does, else system/<label>. Not running or not found is a restart failure.
   */
  owners?: string[];
  /**
   * An owner launchd does not have loaded (left unserved on purpose): "hold" (default) holds the
   * formula as for an owner not running; "upgrade" upgrades it with no before, check or after, as
   * nothing runs from it. Only when every owner is unloaded; one loaded with no pid still holds.
   */
  ownerUnloaded?: "hold" | "upgrade";
}

export interface ApplyConfig {
  host: string;
  /** Stuck state and the Gatekeeper team pins and release log live here. */
  stateDir: string;
  /** The run's log and summary are appended here. */
  logFile?: string;
  brew: string;
  /** npm's path, or null to skip the npm phase. */
  npm: string | null;
  /** bun's path, or null to skip the bun globals lane (packages from `bun add -g`; a host with no bun skips it too). */
  bun: string | null;
  /**
   * The native Claude Code binary (absolute). When set and executable, the npm phase runs
   * `<claudeCode> update`, then `<claudeCode> --version`; when absent the npm line says "not configured".
   */
  claudeCode?: string;
  lsof: string;
  /** Type A: official taps, the deterministic version policy. */
  officialTaps: string[];
  /** Type B: trusted third-party taps, reviewed per package. */
  typeBTaps: string[];
  /**
   * Type B taps that ARE the upstream source repo (a source-built formula whose tap holds the project).
   * For these only, the review reads the supply-chain surface of the release diff instead of FLAGging
   * every changed source file. Off (empty) by default; a tap listed here must also be approved as Type B.
   */
  upstreamTaps: string[];
  /** True: a Type B formula version with a prerelease tag (rc, beta, alpha) may install. Off by default: it is held. */
  allowPrerelease?: boolean;
  /** Per-host tap approvals, "<tap>\t<host or *>\t<date>\t<note>" rows; adds to typeBTaps. */
  approvedTapsFile?: string;
  /** The policy file naming an owner and reason per pin entry (policy.ts); default: oupdate-policy.json beside the config file. */
  policyFile?: string;
  /** The directory whose scripts count as adopted wrappers for `host --cruft-count` (absolute, or "~/" for the home directory); default <home>/scripts. */
  adoptedScriptsDir?: string;
  /** File name prefixes of other tools' backups in the config directory, counted by `host --cruft-count` beside the fixed `config.json.bak-`; default none. */
  cruftBackupPrefixes?: string[];
  /** Set when the config is loaded from a file: the policy's ownerless warnings, logged after the run. */
  policyNotes?: string[];
  /** The policy's own pinRoots and caskExclude entries (policy.ts), so a run logs the owner and reason of an exclusion it came from. */
  policyEntries?: { pinRoots: { value: string; owner: string; reason: string }[]; caskExclude: { value: string; owner: string; reason: string }[] };
  hostPrefixes: string[];
  /** Repos one level under these may hold a pins.json. */
  pinRoots: string[];
  caskExclude: string[];
  /**
   * Casks upgraded even while a process runs from them (off by default); each entry must equal the short cask
   * name as `brew list --cask` shows it, exactly (case-sensitive; a tap-qualified entry never matches).
   * Only the running-process hold is skipped. A running binary keeps its
   * unlinked file, but a live session that starts a helper from the old directory then fails. For plain-binary
   * casks with no app or daemon; the pids still on the old build are logged after the upgrade succeeds.
   */
  inPlaceCasks: string[];
  /**
   * Casks whose app bundle oUpdate may take the quarantine off after an upgrade it made itself (gatekeeper.ts, gkAppRelease), under the same kind of gates as the files. Empty (the default):
   * nothing changes. The reason for a list: on a Mac with a person at it, the first-start question of a new app is theirs to answer; on one nobody sits at it is never answered, and macOS then
   * holds every later start of that path.
   */
  releaseAppQuarantine: string[];
  /**
   * What happens to a cask whose app has a process running from it, per cask (empty by default: every cask waits, as before). "wait" is
   * today's hold; "in-place" is what inPlaceCasks does; "restart" quits the app, updates it and starts it again (running-app.ts). A cask in
   * inPlaceCasks is "in-place" unless an entry here says otherwise; a cask in both with another policy is refused at load.
   */
  runningApps: RunningApp[];
  /**
   * Packages (formulae or casks) that stay pending on purpose, for example a HEAD install the review cannot read. An entry
   * is the exact name brew prints: a tap-qualified entry matches only that tap's package, a bare entry only a bare (core)
   * name; a formula and a cask with the same name are not told apart. They are logged on each real run as held by design and
   * are never counted as stuck.
   */
  heldByDesign: string[];
  stuckAfter: number;
  /** Type A packages held on a major-version increase. */
  sensitive: string[];
  /** Services restarted only through their idle waiter. */
  deferred: DeferredService[];
  restartHelper?: RestartHelper;
  restart?: RuntimeRestart;
  /**
   * Stale-keg restarts by launchd label (matched literally): "skip" leaves the restart to the job's
   * owner; "kickstart" restarts it as usual (an allow entry under staleKegUnlisted "report"); an argv
   * (argv[0] absolute) is run detached with the label appended, never waited for.
   */
  labelRestart?: LabelRestart;
  /**
   * The containers lane of the summary (containers.ts): a compose project whose images older than staleImageDays are named STALE. Report-only.
   * `services` gives a service a policy (compose-local.ts): auto (pulled and reviewed, then held for a person: never started), pinned (never moves), report (the default).
   * `check` applies only to a failed check an earlier version of the step kept: it is checked again until it passes. `rollback` is accepted and does nothing.
   * An unknown key is an error. Absent: no lane.
   */
  containers?: ContainersConfig;
  /**
   * The freshness thresholds (freshness.ts): a package more than maxDaysBehind days behind, or a last successful run more than
   * maxDaysSinceRun days old, is a FRESHNESS line at the top of the digest. Defaults 3 and 2. Always present once parsed.
   */
  freshness?: FreshnessConfig;
  /**
   * The Claude Code plugins lane (claude-plugins.ts): per profile (a Claude Code config dir), each installed plugin against its
   * marketplace; own marketplaces update, others after a review of the plugin's file diff. Absent: no lane.
   */
  claudePlugins?: ClaudePluginsConfig;
  /**
   * Model notices (model-notices.ts): report-only, no download. `dirs` are the folders that hold models (absolute, or ~/); the commit of each model on disk
   * is read from the download records the hub client keeps beside it and compared with the hub's current one. `sources` names the hub repo of a
   * hand-copied folder (its path under a models folder, or whole, to "<org>/<model>"). A hub token comes from one key source, as a reviewer's does
   * (apiKeyEnv, apiKeyKeychain or apiKeyFile; public repos need none). Absent, or no dirs: no lane and no network call.
   */
  models?: ModelsSettings;
  /**
   * Declarative extension lanes (extensions/spec.ts), by tool. "pi-package": per agent dir (roots; a trailing "*" lists the
   * directories below it), each package of settings.json against the npm registry, updated after a review of the whole
   * dependency tree. Absent: no lane.
   */
  extensions?: { "pi-package"?: PiPackagesConfig; "pi-pin"?: PiPinConfig };
  /** A stale-keg label not in labelRestart: "kickstart" (the default) restarts it, "report" only names it. */
  staleKegUnlisted?: "kickstart" | "report";
  /**
   * Job runner commands (names, e.g. "jobrunner"): a stale process with no launchd job of its own whose command line is
   * `<runner> run …` is a detached job, named with its `--job` id and never restarted. Absent: a target plugin's list
   * (targets/compat.ts), else none.
   */
  jobRunners?: string[];
  /**
   * Stale-keg launchd jobs restarted only at an idle moment, by a detached waiter, one at a time
   * (see owner-waiter.ts). `match` is a label glob; it comes before labelRestart and staleKegUnlisted.
   */
  staleOwners?: StaleOwner[];
  /**
   * Apps installed outside brew and published as a signed, notarized disk image on the project's GitHub
   * release (see appbundle.ts). Each one is reviewed and upgraded in place; the old bundle is kept.
   */
  appBundles: AppBundle[];
  /** Tools installed from a vendor's .pkg, which no package manager sees (see installers.ts): the installed version from the receipt against the newest stable GitHub release; report only. */
  pkgInstallers: PkgInstaller[];
  /** Standalone vendor binaries installed outside brew (see releasebin.ts): the newest stable release, held unless the vendor's sha256 matches. */
  releaseBinaries: ReleaseBinary[];
  /** A notify command: the notice text is passed as its last argument. [] is log-only by choice; absent is "not configured". */
  notify?: string[];
  /**
   * A command the real run calls once, after the run's records are written and before the optional OS update, with the versions it saw and has not reported before (new-versions.ts): a JSON list on stdin, nothing on its
   * command line or in its environment. argv[0] absolute. Absent (the default): nothing changes at all.
   */
  newVersionsCommand?: string[];
  reviewer?: ReviewerSpec;
  /** Every configured reviewer in order: `reviewers`, or the single `reviewer` as a list of one; absent when none. The first one that passes the health check is used. `reviewer` above is the first of them. */
  reviewers?: ReviewerSpec[];
  /**
   * Package name (brew formula, cask or npm global; a tap-qualified brew name matches on its last segment) to the argv run after
   * that package was upgraded this run, e.g. {"git": ["git", "--version"]}. A non-zero exit or a timeout is logged, notified and
   * counted as FAILED in the brew line; it never aborts the run. Absent: no check runs.
   */
  postUpgradeCheck?: Record<string, string[]>;
  /** Release checks of gated formulae (see ReleaseCheck and release-checks.ts). Absent: none. A risky package without one gets the built-in tailscale verify. */
  releaseChecks?: ReleaseCheck[];
  /**
   * Packages whose previous version is kept through an upgrade and rolled back on a failed verify (default ["tailscale"]). Each needs a releaseChecks
   * entry, except tailscale, which has a built-in verify (tailscale-verify.ts) and a one-host-at-a-time turn (tailscale-sweep.ts).
   */
  riskyKeepPrevious: string[];
  /** The hosts in the order tailscale is upgraded, first the canary (no default: unset, no host upgrades tailscale). A host not in it never upgrades tailscale. */
  tailscaleCanaryOrder: string[];
  /** argv that prints the verified hosts for a version (the version is appended); absent: only the first host of the order may upgrade tailscale. */
  tailscaleSweepRead?: string[];
  /** argv that replaces the built-in local verify (exit 0 pass, 1 fail, other: could not run), e.g. one that pings from a peer. */
  tailscaleVerify?: string[];
  /** argv run before tailscale is upgraded (and its daemon restarted) on this host's turn: exit 0 = not busy, go on; anything else, a timeout or a check that cannot run = held this run, asked again next run. Absent: no check. */
  tailscaleBusyCheck?: string[];
  /**
   * The Tailscale daemon runs from a root-owned copy under its own launchd label (not from the Homebrew folder, which the agent user can write). `label` is that job, `program` the copy
   * it runs, `result` the root step's public result file. A host with it upgrades only the keg and waits for the root step; oUpdate restarts nothing there (tailscale-root-copy.ts).
   */
  tailscaleRootCopy?: { label: string; program: string; result?: string; request?: string[] };
  /** Per command; a command past it is killed and its phase marked failed. */
  timeoutMs: number;
  /**
   * Per package: one `brew upgrade` (formula or cask) past this is killed with the processes seen under it when the kill starts, recorded as FAILED, and
   * the run goes on to the next package; two in a row stop the brew upgrades for the run. Default 20 minutes; a host that
   * builds large formulae from source raises it (and timeoutMs).
   */
  upgradeTimeoutMs: number;
  npmRegistry: string;
  /**
   * Days an added dependency that npm-newdep.ts cannot read (binary bytes, an install script, too large) waits after its version
   * was published before the update goes on: default 7, 0 is no wait. One that is read and passes goes at once; one that is not a
   * registry version range (git, URL, alias, tag) or could not be fetched or checked is held whatever its age.
   */
  npmNewDependencyDays: number;
  /** Set when the file's npmNewDependencyDays was not a whole number of days from 0 to 36500: the default is used, and the run's log says so. */
  npmNewDependencyDaysNote?: string;
  /** macOS only: apps kept allowed through the application firewall after each upgrade (firewall.ts). [] (the default) is off. */
  firewallAllow: FirewallAllow[];
  /** The daily time of oUpdate's own LaunchDaemon (`oupdate host --schedule` makes the host match it). Absent: oUpdate schedules nothing; the apply run itself never reads it. */
  schedule?: ScheduleSetting;
  /** The OS-update step (osupdate.ts); off by default. */
  osUpdate: OsUpdateConfig;
  caps?: Caps;
  /** A time budget, in ms, for one update's whole review (every chunk and retry): a reviewer upstream that stalls costs at most this, and the update holds. Unset (the default): no budget, each call is bounded by the reviewer's own timeout only. */
  reviewBudgetMs?: number;
}

export const DEFAULTS = {
  brew: "brew",
  npm: "npm",
  bun: "bun",
  lsof: "/usr/sbin/lsof",
  officialTaps: ["homebrew/core", "homebrew/cask", "homebrew/cask-fonts", "homebrew/cask-versions", "homebrew/cask-drivers"],
  stuckAfter: 3,
  sensitive: ["openssl", "curl", "git", "python", "node", "ssh", "openssh", "ollama", "llama-cpp"],
  timeoutMs: 45 * 60_000,
  upgradeTimeoutMs: 20 * 60_000,
  npmRegistry: "https://registry.npmjs.org",
  npmNewDependencyDays: 7,
};

const KEYS = new Set([
  "host", "stateDir", "logFile", "brew", "npm", "bun", "claudeCode", "lsof", "officialTaps", "typeBTaps", "upstreamTaps", "allowPrerelease", "approvedTapsFile", "policyFile", "adoptedScriptsDir", "hostPrefixes", "pinRoots",
  "caskExclude", "pkgInstallers", "releaseBinaries", "cruftBackupPrefixes", "inPlaceCasks", "releaseAppQuarantine", "runningApps", "heldByDesign", "stuckAfter", "sensitive", "deferred", "restartHelper", "restart", "labelRestart", "staleKegUnlisted", "tailscaleRootCopy", "containers", "npmNewDependencyDays", "freshness", "newVersionsCommand", "claudePlugins", "models", "extensions", "jobRunners", "staleOwners", "appBundles", "notify", "reviewer", "reviewers", "postUpgradeCheck", "releaseChecks", "riskyKeepPrevious", "tailscaleCanaryOrder", "tailscaleSweepRead", "tailscaleVerify", "tailscaleBusyCheck", "timeoutMs", "upgradeTimeoutMs", "reviewBudgetMs", "npmRegistry", "firewallAllow", "schedule", "osUpdate", "caps",
]);
const SERVICE_KEYS = ["name", "waiter", "holdFile", "quarantineFile", "outcomeFile", "restartLog", "label"] as const;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function str(o: Obj, k: string, where: string): string | undefined {
  const v = o[k];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !v) throw new Error(`${where}.${k} must be a non-empty string`);
  return v;
}

function flag(o: Obj, k: string, where: string): boolean {
  const v = o[k];
  if (v === undefined) return false;
  if (typeof v !== "boolean") throw new Error(`${where}.${k} must be true or false`);
  return v;
}

/** An extension lane's maxFiles / maxBytes: positive integers, at most the tree.ts ceiling (a bigger one is an error, never clamped); absent keys stay absent so the default holds. */
function treeLimitKeys(c: Obj, w: string): { maxFiles?: number; maxBytes?: number } {
  const out: { maxFiles?: number; maxBytes?: number } = {};
  for (const [k, ceil] of [["maxFiles", TREE_CEILING_FILES], ["maxBytes", TREE_CEILING_BYTES]] as const) {
    const v = c[k];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) throw new Error(`${w}.${k} must be a positive whole number`);
    if (v > ceil) throw new Error(`${w}.${k} must be at most ${ceil}`);
    out[k] = v;
  }
  return out;
}

function path(o: Obj, k: string, where: string): string | undefined {
  const v = str(o, k, where);
  if (v !== undefined && !isAbsolute(v)) throw new Error(`${where}.${k} must be an absolute path`);
  return v;
}

/** An absolute path, or "~/<rest>" (expanded against the home directory where it is used). */
function pathOrHome(o: Obj, k: string, where: string): string | undefined {
  const v = str(o, k, where);
  if (v !== undefined && !isAbsolute(v) && !v.startsWith("~/")) throw new Error(`${where}.${k} must be an absolute path or start with ~/`);
  return v;
}

function list(o: Obj, k: string, where: string, nonEmpty = false): string[] | undefined {
  const v = o[k];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x !== "") || (nonEmpty && !v.length)) throw new Error(`${where}.${k} must be a${nonEmpty ? " non-empty" : "n"} array of non-empty strings`);
  return v as string[];
}

/** apply.releaseAppQuarantine: cask names (a tap-qualified name is matched on its last segment), each once; no wildcard: every cask is named on purpose. */
const CASK_TOKEN = /^[a-z0-9][a-z0-9@._+-]*(?:\/[a-z0-9][a-z0-9@._+-]*){0,2}$/;
function releaseAppQuarantine(o: Obj, where: string): string[] {
  const l = list(o, "releaseAppQuarantine", where) ?? [];
  for (const e of l) if (!CASK_TOKEN.test(e)) throw new Error(`${where}.releaseAppQuarantine entry ${JSON.stringify(e)} is not a cask name (no wildcard: name each cask)`);
  const seen = new Set<string>();
  for (const e of l) {
    const k = e.slice(e.lastIndexOf("/") + 1);
    if (seen.has(k)) throw new Error(`${where}.releaseAppQuarantine names "${k}" twice`);
    seen.add(k);
  }
  return l;
}

/** apply.inPlaceCasks: cask names, or "*" as a whole entry (alone or beside names) for every cask; no other wildcard, and "*" at most once. */
function inPlaceCasks(o: Obj, where: string): string[] {
  const l = list(o, "inPlaceCasks", where) ?? [];
  for (const e of l) if (e !== "*" && e.includes("*")) throw new Error(`${where}.inPlaceCasks entry ${JSON.stringify(e)} is not allowed: "*" is the only wildcard and must be a whole entry (every cask)`);
  if (l.filter((e) => e === "*").length > 1) throw new Error(`${where}.inPlaceCasks names "*" twice`);
  return l;
}

function posInt(o: Obj, k: string, where: string, max = Number.MAX_SAFE_INTEGER): number | undefined {
  const v = o[k];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > max) throw new Error(`${where}.${k} must be a positive integer${max < Number.MAX_SAFE_INTEGER ? ` of at most ${max}` : ""}`);
  return v;
}

/**
 * npmNewDependencyDays: a whole number of days, 0 to 36500. A bad value is the default (7), never "no wait", and the note says so:
 * the key only ever makes the run slower to trust something, so a typo must not turn the wait off or stop the run.
 */
function newDepDays(o: Obj, where: string): { npmNewDependencyDays: number; npmNewDependencyDaysNote?: string } {
  const v = o.npmNewDependencyDays;
  if (v === undefined) return { npmNewDependencyDays: DEFAULTS.npmNewDependencyDays };
  if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 36500) return { npmNewDependencyDays: v };
  return { npmNewDependencyDays: DEFAULTS.npmNewDependencyDays, npmNewDependencyDaysNote: `${where}.npmNewDependencyDays must be a whole number of days from 0 to 36500: using the default ${DEFAULTS.npmNewDependencyDays} (got ${JSON.stringify(v)?.slice(0, 40) ?? "nothing"})` };
}

function service(v: unknown, i: number): DeferredService {
  const where = `apply.deferred[${i}]`;
  if (!isObj(v)) throw new Error(`${where} must be an object`);
  for (const k of Object.keys(v)) if (!(SERVICE_KEYS as readonly string[]).includes(k)) throw new Error(`${where}: unknown key ${k}`);
  const name = str(v, "name", where);
  if (!name) throw new Error(`${where}.name is required`);
  // The stuck-keg tail writes this name into its items and the host digest reads it back by a class without spaces, commas or brackets and 80 characters wide (stuck.ts): a name outside that class makes the reader refuse the whole tail and drop every stuck package's advice line (OUP-717). A name ending in ";" is the same break from the other side: the tail line "<name>; ..." splits there and the service part is lost (OUP-925). Refuse both here, at load. (ch.trim() === "" is a whitespace character, as the reader's class reads it.)
  if (name.length > 80 || name.endsWith(";") || Array.from(name).some((ch) => ch.trim() === "" || ",()".includes(ch)))
    throw new Error(`${where}.name must be 1-80 characters with no spaces, commas or brackets, and it may not end in a semicolon (the summary's stuck-keg line is read back by this name)`);
  const out: Record<string, string | string[]> = { name };
  for (const k of SERVICE_KEYS.slice(1, -1)) {
    const p = path(v, k, where);
    if (!p) throw new Error(`${where}.${k} is required`);
    out[k] = p;
  }
  // Optional: the exact launchd label (a string) or labels (a non-empty list) of the service's job, for a job whose label does not end in the service name (kegs.ts deferredOf).
  if (v.label !== undefined) {
    const labels = typeof v.label === "string" ? [v.label] : v.label;
    if (!Array.isArray(labels) || !labels.length) throw new Error(`${where}.label must be a launchd label or a non-empty list of them`);
    for (const [i, l] of labels.entries()) if (typeof l !== "string" || !DEFERRED_LABEL.test(l)) throw new Error(`${where}.label${Array.isArray(v.label) ? `[${i}]` : ""} must be a launchd label of letters, digits and . _ @ + - (no spaces or slashes)`);
    out.label = [...new Set(labels as string[])];
  }
  return out as unknown as DeferredService;
}

const APP_KEYS = ["name", "app", "repo", "asset", "restart", "stageOnly", "release"];
const RELEASE_KEYS = ["before", "restart", "command", "after", "timeoutSec"];

/** The release block of a stageOnly entry: the swap, restart and proof oUpdate does itself. restart and command are required, each argv starts with an absolute path. */
function appRelease(v: unknown, where: string): AppRelease {
  if (!isObj(v)) throw new Error(`${where} must be an object`);
  for (const k of Object.keys(v)) if (!RELEASE_KEYS.includes(k)) throw new Error(`${where}: unknown key ${k}`);
  const out: AppRelease = { restart: [], command: [], timeoutSec: posInt(v, "timeoutSec", where) ?? 900 };
  for (const k of ["before", "restart", "command", "after"] as const) {
    const a = list(v, k, where, true);
    if (a && !isAbsolute(a[0]!)) throw new Error(`${where}.${k}[0] must be an absolute path`);
    if (!a && (k === "restart" || k === "command")) throw new Error(`${where}.${k} is required`);
    if (a) out[k] = [...a];
  }
  return out;
}

/**
 * Two entries with one name or one app path would have two locks and two records for one app: refused when either of them has a release block (an entry without the
 * block keeps no record and takes no lock, so a config of such entries loads as it did).
 */
function uniqueApps(list: AppBundle[], w: string): AppBundle[] {
  const names = new Map<string, boolean>();
  const apps = new Map<string, boolean>();
  list.forEach((b, i) => {
    const has = !!b.release;
    // Folded as a file system that ignores case reads them: two such entries would share one record folder or one app.
    const name = entryKey(b.name).toLowerCase();
    const app = posix.resolve(b.app).toLowerCase();
    if (names.has(name) && (has || names.get(name))) throw new Error(`${w}.appBundles[${i}]: the name ${b.name} is used by another entry`);
    if (apps.has(app) && (has || apps.get(app))) throw new Error(`${w}.appBundles[${i}]: the app ${b.app} is used by another entry`);
    names.set(name, (names.get(name) ?? false) || has);
    apps.set(app, (apps.get(app) ?? false) || has);
  });
  return list;
}

function appBundle(v: unknown, i: number): AppBundle {
  const where = `apply.appBundles[${i}]`;
  if (!isObj(v)) throw new Error(`${where} must be an object`);
  for (const k of Object.keys(v)) if (!APP_KEYS.includes(k)) throw new Error(`${where}: unknown key ${k}`);
  const name = str(v, "name", where);
  const app = path(v, "app", where);
  const repo = str(v, "repo", where);
  const asset = str(v, "asset", where);
  if (!name || !app || !repo || !asset) throw new Error(`${where}: name, app, repo and asset are required`);
  if (!app.endsWith(".app")) throw new Error(`${where}.app must end in .app`);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error(`${where}.repo must be owner/name`);
  try {
    new RegExp(asset);
  } catch {
    throw new Error(`${where}.asset must be a valid regular expression`);
  }
  const restart = list(v, "restart", where, true);
  if (restart && !isAbsolute(restart[0]!)) throw new Error(`${where}.restart[0] must be an absolute path`);
  if (v.stageOnly !== undefined && typeof v.stageOnly !== "boolean") throw new Error(`${where}.stageOnly must be true or false`);
  // Nothing is swapped, so there is nothing to restart: the two together are a mistake, not a quiet no-op.
  if (v.stageOnly === true && restart) throw new Error(`${where}: stageOnly and restart cannot be set together (nothing is swapped, so nothing restarts)`);
  if (v.release !== undefined && v.stageOnly !== true) throw new Error(`${where}.release needs stageOnly: true (oUpdate swaps only a copy it has staged)`);
  const release = v.release !== undefined ? appRelease(v.release, `${where}.release`) : undefined;
  return { name, app, repo, asset, ...(restart ? { restart } : {}), ...(v.stageOnly === true ? { stageOnly: true } : {}), ...(release ? { release } : {}) };
}

const PKG_KEYS = ["name", "receipt", "repo"];

function pkgInstaller(v: unknown, i: number): PkgInstaller {
  const where = `apply.pkgInstallers[${i}]`;
  if (!isObj(v)) throw new Error(`${where} must be an object`);
  for (const k of Object.keys(v)) if (!PKG_KEYS.includes(k)) throw new Error(`${where}: unknown key ${k}`);
  const name = str(v, "name", where);
  const receipt = str(v, "receipt", where);
  const repo = str(v, "repo", where);
  if (!name || !receipt || !repo) throw new Error(`${where}: name, receipt and repo are required`);
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,59}$/.test(name) || name !== name.trim()) throw new Error(`${where}.name must be letters, digits, spaces, ".", "_", "+" and "-" (at most 60)`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(receipt)) throw new Error(`${where}.receipt must be a package receipt id (letters, digits, ".", "_" and "-")`);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error(`${where}.repo must be owner/name`);
  return { name, receipt, repo };
}

const RB_KEYS = ["name", "source", "install", "sha256", "cooldownDays", "maxBytes"];

function releaseBinary(v: unknown, i: number): ReleaseBinary {
  const where = `apply.releaseBinaries[${i}]`;
  if (!isObj(v)) throw new Error(`${where} must be an object`);
  for (const k of Object.keys(v)) if (!RB_KEYS.includes(k)) throw new Error(`${where}: unknown key ${k}`);
  if (v.name === undefined || v.source === undefined || v.install === undefined || v.sha256 === undefined) throw new Error(`${where}: name, source, install and sha256 are required`);
  const name = str(v, "name", where);
  if (!name || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error(`${where}.name must be letters, digits, ".", "_" and "-"`);
  const sw = `${where}.source`;
  if (!isObj(v.source)) throw new Error(`${sw} must be an object`);
  if (v.source.kind !== "github") throw new Error(`${sw}.kind must be github`);
  for (const k of Object.keys(v.source)) if (!["kind", "repo", "asset"].includes(k)) throw new Error(`${sw}: unknown key ${k}`);
  const repo = str(v.source, "repo", sw);
  const asset = str(v.source, "asset", sw);
  if (!repo || !asset) throw new Error(`${sw}: repo and asset are required`);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error(`${sw}.repo must be owner/name`);
  try {
    new RegExp(asset);
  } catch {
    throw new Error(`${sw}.asset must be a valid regular expression`);
  }
  const iw = `${where}.install`;
  if (!isObj(v.install)) throw new Error(`${iw} must be an object`);
  for (const k of Object.keys(v.install)) if (!["shape", "dir", "binary", "marker", "path"].includes(k)) throw new Error(`${iw}: unknown key ${k}`);
  if (v.install.shape !== "versioned-dir") throw new Error(`${iw}.shape must be versioned-dir`);
  if (v.install.path !== undefined) throw new Error(`${iw}: unknown key path`);
  const dir = path(v.install, "dir", iw);
  const binary = str(v.install, "binary", iw);
  if (!dir || !binary) throw new Error(`${iw}: dir and binary are required`);
  // A dir the lane writes beside: normalized (no "..", ".", "//" or trailing slash); the root "/" is refused by the trailing-slash rule.
  if (posix.normalize(dir) !== dir || dir.endsWith("/")) throw new Error(`${iw}.dir must be a normalized absolute path, not "/" (no "..", "." or "//" segments, no trailing slash)`);
  if (binary.includes("/") || binary === "." || binary === ".." || binary.includes("\0")) throw new Error(`${iw}.binary must be a file name`);
  if (v.install.marker !== undefined && v.install.marker !== "verified") throw new Error(`${iw}.marker must be verified`);
  const shw = `${where}.sha256`;
  if (!isObj(v.sha256)) throw new Error(`${shw} must be an object`);
  for (const k of Object.keys(v.sha256)) if (k !== "source") throw new Error(`${shw}: unknown key ${k}`);
  if (v.sha256.source !== "asset-digest") throw new Error(`${shw}.source must be asset-digest`);
  const cd = v.cooldownDays;
  if (cd !== undefined && (typeof cd !== "number" || !Number.isFinite(cd) || cd < 0)) throw new Error(`${where}.cooldownDays must be a number of days, 0 or more`);
  const mb = v.maxBytes;
  if (mb !== undefined && (typeof mb !== "number" || !Number.isSafeInteger(mb) || mb < 1)) throw new Error(`${where}.maxBytes must be a whole number of bytes, 1 or more`);
  return {
    name,
    source: { kind: "github", repo, asset },
    install: { shape: "versioned-dir", dir, binary, ...(v.install.marker ? { marker: "verified" as const } : {}) },
    sha256: { source: "asset-digest" },
    cooldownDays: (cd as number | undefined) ?? DEFAULT_COOLDOWN_DAYS,
    maxBytes: (mb as number | undefined) ?? DEFAULT_MAX_BYTES,
  };
}

/** How a running app is quit or started: a launchd job (user domain), an app name (quit through the app itself, open -a), or an argv. */
export type AppHow = { launchd: string; bootstrap?: string } | { app: string } | string[];
export interface RunningApp {
  cask: string;
  policy: "wait" | "in-place" | "restart";
  /** restart only: exit 0 = idle. */
  probe?: string[];
  stop?: AppHow;
  start?: AppHow;
  /** restart only: exit 0 = healthy after the start. */
  health?: string[];
  /** restart only: the bound on the probe, the stop, the start and the health check, in seconds (default 300). */
  timeoutSec?: number;
}

const RUNNING_APP_KEYS = ["cask", "policy", "probe", "stop", "start", "health", "timeoutSec"];
const LAUNCHD_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;
/** A deferred entry's `label`: brew labels carry "@" (homebrew.mxcl.postgresql@17) and "+" (formulae such as gtk+3). */
const DEFERRED_LABEL = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,200}$/;
const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,100}$/;
const absArgvOf = (a: unknown): a is string[] => Array.isArray(a) && a.length > 0 && a.length <= RESTART_ARGV_MAX && a.every(argWord) && isAbsolute(a[0] as string);

// The programs that signal a process, the launchctl verbs that signal or unload a job (an unload belongs in the {"launchd"} form, whose start is checked
// against it), the programs that run the rest of their argv as a command, and the ones that run a script given as text.
const SIGNAL_PROGRAMS = new Set(["kill", "pkill", "killall"]);
const LAUNCHCTL_REFUSED = new Set(["kill", "stop", "remove", "bootout", "unload"]);
const WRAPPERS = new Set(["env", "nice", "nohup", "time", "timeout", "gtimeout", "caffeinate", "arch", "sudo", "doas", "command", "exec", "xargs", "stdbuf", "taskpolicy", "script", "sandbox-exec"]);
const SCRIPT_RUNNERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "osascript"]);
// In a script's text: one of the signal programs as a word of its own, a refused launchctl verb, or a kickstart -k.
const SIGNAL_TEXT = /(?:^|[^\w.-])(?:kill|pkill|killall)(?![\w.-])|launchctl\s+(?:kill|stop|remove|bootout|unload)(?![\w.-])|kickstart\s+(?:-[a-z]*k|--kill)/i;

/**
 * An argv that sends a signal or unloads a launchd job: oUpdate sends none, and refuses to be configured to (an operator's other argv is the operator's own).
 * The program's last path part is read without case (the file system ignores it: /bin/KILL is kill); behind a wrapper (env, nice, sudo and the like, or
 * launchctl asuser) every later word counts as a program and its text is read for the same words (env -S "kill 1"); a shell or osascript has its script
 * text read too. A kickstart with -k anywhere in the argv is refused whatever runs it. A program that is none of these keeps its arguments.
 */
function signalArgv(a: string[]): boolean {
  let wrapped = false;
  for (let i = 0; i < a.length; i++) {
    const base = a[i]!.split("/").at(-1)!.toLowerCase();
    if (SIGNAL_PROGRAMS.has(base)) return true;
    if (wrapped && SIGNAL_TEXT.test(a[i]!)) return true;
    if (base === "launchctl") {
      const verbs = a.slice(i + 1).map((w) => w.toLowerCase());
      if (verbs.some((v) => LAUNCHCTL_REFUSED.has(v))) return true;
      // launchctl asuser <uid> <command…> runs a command: what follows is read as behind a wrapper.
      if (verbs[0] === "asuser") {
        wrapped = true;
        i += 2;
        continue;
      }
      break;
    }
    if (SCRIPT_RUNNERS.has(base)) {
      if (a.slice(i + 1).some((w) => SIGNAL_TEXT.test(w))) return true;
      break;
    }
    if (WRAPPERS.has(base)) wrapped = true;
    else if (!wrapped) break;
  }
  return a.some((w) => w.toLowerCase() === "kickstart") && a.some((w) => w === "--kill" || /^-[A-Za-z]*k[A-Za-z]*$/.test(w));
}
const noSignal = (a: string[], key: string, where: string): string[] => {
  if (signalArgv(a)) {
    throw new Error(
      `${where}.${key} must not be a kill, pkill, killall, launchctl kill, stop, remove, bootout or unload, or kickstart -k argv, behind a wrapper such as env, nice or sudo, or in a shell or osascript script (oUpdate sends no signal; a launchd stop is {"launchd": "<label>"})`,
    );
  }
  return a;
};

function appHow(v: unknown, key: "stop" | "start", where: string): AppHow {
  const err = () => new Error(`${where}.${key} must be {"app": "<app name>"}, {"launchd": "<label>"${key === "start" ? ', optionally with "bootstrap": "<absolute plist path>"' : ""}} or an argv of at most ${RESTART_ARGV_MAX} non-empty strings whose first entry is an absolute path`);
  if (Array.isArray(v)) {
    if (!absArgvOf(v)) throw err();
    return noSignal([...v], key, where);
  }
  if (!isObj(v)) throw err();
  const keys = Object.keys(v).sort().join(",");
  if (keys === "app" && typeof v.app === "string" && APP_NAME.test(v.app)) return { app: v.app };
  if (keys === "launchd" && typeof v.launchd === "string" && LAUNCHD_LABEL.test(v.launchd)) return { launchd: v.launchd };
  if (key === "start" && keys === "bootstrap,launchd" && typeof v.launchd === "string" && LAUNCHD_LABEL.test(v.launchd) && typeof v.bootstrap === "string" && isAbsolute(v.bootstrap) && argWord(v.bootstrap)) return { launchd: v.launchd, bootstrap: v.bootstrap };
  throw err();
}

function runningApp(v: unknown, i: number): RunningApp {
  const where = `apply.runningApps[${i}]`;
  if (!isObj(v)) throw new Error(`${where} must be an object`);
  for (const k of Object.keys(v)) if (!RUNNING_APP_KEYS.includes(k)) throw new Error(`${where}: unknown key ${k}`);
  const cask = str(v, "cask", where);
  if (!cask) throw new Error(`${where}.cask is required`);
  if (!/^[a-z0-9][a-z0-9._+@-]*$/.test(cask)) throw new Error(`${where}.cask must be a brew cask token (lower-case letters, digits and . _ + @ -; no tap, no wildcard)`);
  const policy = v.policy;
  if (policy !== "wait" && policy !== "in-place" && policy !== "restart") throw new Error(`${where}.policy must be one of wait, in-place or restart`);
  const extra = ["probe", "stop", "start", "health", "timeoutSec"].filter((k) => v[k] !== undefined);
  if (policy !== "restart") {
    if (extra.length) throw new Error(`${where}: only a restart entry takes ${extra.join(", ")}`);
    return { cask, policy };
  }
  if (v.stop === undefined || v.start === undefined) throw new Error(`${where}: restart needs stop and start`);
  const probe = v.probe === undefined ? undefined : absArgvOf(v.probe) ? noSignal([...v.probe], "probe", where) : undefined;
  if (v.probe !== undefined && !probe) throw new Error(`${where}.probe must be an argv of at most ${RESTART_ARGV_MAX} non-empty strings whose first entry is an absolute path`);
  const health = v.health === undefined ? undefined : absArgvOf(v.health) ? noSignal([...v.health], "health", where) : undefined;
  if (v.health !== undefined && !health) throw new Error(`${where}.health must be an argv of at most ${RESTART_ARGV_MAX} non-empty strings whose first entry is an absolute path`);
  const stop = appHow(v.stop, "stop", where);
  const start = appHow(v.start, "start", where);
  // bootout unloads the job: a kickstart of an unloaded job fails, so the job comes back only through its plist.
  if (!Array.isArray(stop) && "launchd" in stop && (Array.isArray(start) || !("launchd" in start) || start.bootstrap === undefined)) throw new Error(`${where}: a launchd stop unloads the job, so its start must be {"launchd": "<label>", "bootstrap": "<absolute plist path>"} (anything else leaves the job unloaded until the next login)`);
  // A bootstrap loads a job that was unloaded: only a launchd stop of the same label unloaded it (an app or argv stop leaves it loaded: "already loaded" on every run).
  if (!Array.isArray(start) && "launchd" in start && start.bootstrap !== undefined && (Array.isArray(stop) || !("launchd" in stop) || stop.launchd !== start.launchd)) throw new Error(`${where}: a bootstrap start needs a launchd stop of the same label (a job that was not unloaded cannot be bootstrapped)`);
  return { cask, policy, ...(probe ? { probe } : {}), stop, start, ...(health ? { health } : {}), timeoutSec: posInt(v, "timeoutSec", where, 3600) ?? 300 };
}

/** apply.runningApps: one entry per cask; a cask in inPlaceCasks has the policy in-place, so an entry with another policy for it is a conflict. */
function runningApps(a: Obj, where: string, inPlace: string[]): RunningApp[] {
  const v = a.runningApps;
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error(`${where}.runningApps must be an array`);
  const seen = new Set<string>();
  return v.map((e, i) => {
    const r = runningApp(e, i);
    if (seen.has(r.cask)) throw new Error(`${where}.runningApps[${i}]: "${r.cask}" is listed twice`);
    seen.add(r.cask);
    if (r.policy !== "in-place" && inPlace.includes(r.cask)) throw new Error(`${where}.runningApps[${i}]: "${r.cask}" is in inPlaceCasks and in runningApps with policy ${r.policy}: name it once`);
    return r;
  });
}

const OWNER_KEYS = ["match", "command", "probe", "health", "restart", "healthWithinSec", "restartTimeoutSec"];

/** An argv entry the config takes: a non-empty string with no NUL, at most ARG_MAX characters (refused at load, never failed at run). */
const ARG_MAX = 4096;
const argWord = (a: unknown): a is string => typeof a === "string" && a !== "" && a.length <= ARG_MAX && !a.includes("\0");

function staleOwner(v: unknown, i: number): StaleOwner {
  const where = `apply.staleOwners[${i}]`;
  if (!isObj(v)) throw new Error(`${where} must be an object`);
  for (const k of Object.keys(v)) if (!OWNER_KEYS.includes(k)) throw new Error(`${where}: unknown key ${k}`);
  const match = str(v, "match", where);
  const command = str(v, "command", where);
  if (match !== undefined && command !== undefined) throw new Error(`${where}: match and command cannot both be set (one entry matches a launchd label or a command line)`);
  if (command === undefined && !match) throw new Error(`${where}.match is required`);
  if (command !== undefined && !command.trim()) throw new Error(`${where}.command must be a non-empty glob of a command line`);
  // The glob's first word is the executable's whole literal absolute path (no wildcard in it): "/opt/*" or a bare `*` would match another program's orphan and run this entry's argv for it.
  if (command !== undefined && !/^\/[^*?[\]\s]*[^/*?[\]\s](\s|$)/.test(command)) throw new Error(`${where}.command must start with the executable's whole absolute path, no wildcard in it (e.g. "/opt/homebrew/bin/x *")`);
  const probe = list(v, "probe", where, true);
  if (probe && !isAbsolute(probe[0]!)) throw new Error(`${where}.probe[0] must be an absolute path`);
  const health = str(v, "health", where);
  if (health !== undefined && !/^https?:\/\/\S+$/.test(health)) throw new Error(`${where}.health must be an http(s) URL`);
  let restart: StaleOwner["restart"];
  const r = v.restart;
  if (r === "kickstart") restart = r;
  else if (isObj(r) && Object.keys(r).length === 1 && typeof r.bootstrap === "string" && isAbsolute(r.bootstrap)) restart = { bootstrap: r.bootstrap };
  else if (Array.isArray(r) && r.length > 0 && r.length <= RESTART_ARGV_MAX && r.every(argWord) && isAbsolute(r[0] as string)) restart = [...(r as string[])];
  else if (r !== undefined) throw new Error(`${where}.restart must be "kickstart", {"bootstrap": "<absolute plist path>"} or an argv of at most ${RESTART_ARGV_MAX} entries, non-empty strings (no NUL, at most ${ARG_MAX} characters each) whose first entry is an absolute path`);
  // A command entry has no launchd job to kickstart or bootstrap: its restart is an argv, always.
  if (command !== undefined && !Array.isArray(restart)) throw new Error(`${where}.restart is required with command: an argv whose first entry is an absolute path`);
  const healthWithinSec = posInt(v, "healthWithinSec", where);
  // A timer takes at most 2^31-1 ms: a longer bound would fire at once.
  const restartTimeoutSec = posInt(v, "restartTimeoutSec", where, 2147483);
  return {
    ...(command !== undefined ? { command } : { match }), ...(probe ? { probe: [...probe] } : {}), ...(health ? { health } : {}), ...(restart ? { restart } : {}), ...(healthWithinSec ? { healthWithinSec } : {}),
    ...(restartTimeoutSec ? { restartTimeoutSec } : {}),
  };
}

const HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CHECK_KEYS = ["formula", "command", "retries", "timeoutSec", "before", "after", "runAs", "owners", "ownerUnloaded", "couldNotRun", "canaryOrder", "sweepRead"];

function releaseCheck(v: unknown, i: number, seen: Set<string>): ReleaseCheck {
  const where = `apply.releaseChecks[${i}]`;
  if (!isObj(v)) throw new Error(`${where} must be an object`);
  for (const k of Object.keys(v)) if (!CHECK_KEYS.includes(k)) throw new Error(`${where}: unknown key ${k}`);
  const formula = str(v, "formula", where);
  if (!formula) throw new Error(`${where}.formula is required`);
  const short = formula.split("/").at(-1)!;
  if (seen.has(short)) throw new Error(`${where}.formula ${short} is listed twice`);
  seen.add(short);
  const command = list(v, "command", where, true);
  if (!command) throw new Error(`${where}.command is required`);
  let retries = 1;
  if (v.retries !== undefined) {
    if (typeof v.retries !== "number" || !Number.isInteger(v.retries) || v.retries < 0) throw new Error(`${where}.retries must be a non-negative integer`);
    retries = v.retries;
  }
  const timeoutSec = posInt(v, "timeoutSec", where) ?? 900;
  const before = list(v, "before", where, true);
  const after = list(v, "after", where, true);
  const runAs = str(v, "runAs", where);
  const owners = list(v, "owners", where, true);
  if (runAs !== undefined && !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(runAs)) throw new Error(`${where}.runAs must be a user name`);
  if (v.ownerUnloaded !== undefined && v.ownerUnloaded !== "hold" && v.ownerUnloaded !== "upgrade") throw new Error(`${where}.ownerUnloaded must be "hold" or "upgrade"`);
  if (v.ownerUnloaded !== undefined && !owners) throw new Error(`${where}.ownerUnloaded needs owners`);
  if (v.couldNotRun !== undefined && v.couldNotRun !== "keep" && v.couldNotRun !== "fail") throw new Error(`${where}.couldNotRun must be "keep" or "fail"`);
  if (v.couldNotRun === "fail" && short === "tailscale") throw new Error(`${where}.couldNotRun is not for tailscale (its check decides by its own verdict)`);
  const canaryOrder = list(v, "canaryOrder", where, true);
  const sweepRead = absArgv(v, "sweepRead", where);
  if (!canaryOrder !== !sweepRead) throw new Error(`${where}: canaryOrder and sweepRead come together`);
  if (canaryOrder && new Set(canaryOrder).size !== canaryOrder.length) throw new Error(`${where}.canaryOrder lists a host twice`);
  for (const h of canaryOrder ?? []) if (!HOST_NAME.test(h)) throw new Error(`${where}.canaryOrder: ${JSON.stringify(h)} is not a host name`);
  if (canaryOrder && short === "tailscale") throw new Error(`${where}.canaryOrder is not for tailscale (use tailscaleCanaryOrder)`);
  return { formula, command: [...command], retries, timeoutSec, ...(before ? { before: [...before] } : {}), ...(after ? { after: [...after] } : {}), ...(runAs ? { runAs } : {}), ...(owners ? { owners: [...owners] } : {}),
    ...(v.ownerUnloaded === "upgrade" ? { ownerUnloaded: "upgrade" as const } : {}), ...(v.couldNotRun === "fail" ? { couldNotRun: "fail" as const } : {}),
    ...(canaryOrder ? { canaryOrder: [...canaryOrder], sweepRead: sweepRead! } : {}) };
}

/** An absolute-path argv of the tailscale keys: non-empty, at most RESTART_ARGV_MAX entries, each a plain argument. */
function absArgv(a: Obj, k: string, where: string): string[] | undefined {
  const v = a[k];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length === 0 || v.length > RESTART_ARGV_MAX || !v.every(argWord) || !isAbsolute(v[0] as string)) {
    throw new Error(`${where}.${k} must be an argv of at most ${RESTART_ARGV_MAX} non-empty strings whose first entry is an absolute path`);
  }
  return [...(v as string[])];
}

const ROOT_COPY_LABEL = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,120}$/;
/** A path in its plain absolute form: no `..`, no `.` segment, no doubled or trailing slash. */
const plainAbsolute = (p: string) => isAbsolute(p) && posix.normalize(p) === p && !p.endsWith("/");

/**
 * `tailscaleRootCopy`: the daemon runs from a root-owned copy under its own label. Refused at load: a relative or not plain path; a `program` inside the Homebrew prefix (the agent user
 * can write there); a `label` that is one of the three known Tailscale labels; tailscale not in riskyKeepPrevious; tailscale in restartHelper.packages or .detached, or a staleOwners entry or
 * a release check's named owner that matches the label, a staleOwners command that runs the program, a labelRestart entry for the label other than "skip", a deferred service that
 * matches the program or label, or a runningApps launchd stop or start of the label (each would restart the daemon outside the root step).
 */
/** Every argv the config lets a run execute (an app's stop and start, a runtime restart and its guard, an app bundle's restart, a staleOwners restart, a labelRestart argv, a release check's command, before and after, a post-upgrade check), with where it is written (for the root-copy refusal). */
function rootCopyArgvs(w: string, apps: RunningApp[], restart: RuntimeRestart | undefined, bundles: unknown, staleOwners: StaleOwner[] | undefined, labelRestart: LabelRestart | undefined, checks: ReleaseCheck[] | undefined, post: Record<string, string[]> | undefined): [string, string[]][] {
  const out: [string, string[]][] = [];
  const add = (where: string, argv: unknown) => void (Array.isArray(argv) && out.push([where, argv.filter((x): x is string => typeof x === "string")]));
  for (const [i, r] of apps.entries()) for (const k of ["stop", "start"] as const) add(`${w}.runningApps[${i}].${k}`, r[k]);
  for (const [i, s] of (restart?.services ?? []).entries()) add(`${w}.restart.services[${i}].command`, s.command);
  add(`${w}.restart.guard`, restart?.guard);
  if (Array.isArray(bundles)) {
    for (const [i, b] of bundles.entries()) {
      if (!isObj(b)) continue;
      add(`${w}.appBundles[${i}].restart`, b.restart);
      if (isObj(b.release)) for (const k of ["before", "restart", "command", "after"]) add(`${w}.appBundles[${i}].release.${k}`, b.release[k]);
    }
  }
  for (const [i, o] of (staleOwners ?? []).entries()) for (const k of ["restart"] as const) add(`${w}.staleOwners[${i}].${k}`, o[k]);
  for (const [l, v] of Object.entries(labelRestart ?? {})) add(`${w}.labelRestart[${JSON.stringify(l)}]`, v);
  for (const [i, c] of (checks ?? []).entries()) for (const k of ["command", "before", "after"] as const) add(`${w}.releaseChecks[${i}].${k}`, c[k]);
  for (const [k, v] of Object.entries(post ?? {})) add(`${w}.postUpgradeCheck[${JSON.stringify(k)}]`, v);
  return out;
}

function tailscaleRootCopy(
  a: Obj,
  w: string,
  c: { brew: string; risky: string[]; restartHelper: RestartHelper | undefined; staleOwners: StaleOwner[] | undefined; labelRestart: LabelRestart | undefined; deferred: DeferredService[]; apps: RunningApp[]; checks: ReleaseCheck[] | undefined; argvs: [string, string[]][] },
): { label: string; program: string; result?: string; request?: string[] } | undefined {
  const v = a.tailscaleRootCopy;
  if (v === undefined) return undefined;
  const rw = `${w}.tailscaleRootCopy`;
  if (!isObj(v)) throw new Error(`${rw} must be an object`);
  for (const k of Object.keys(v)) if (!["label", "program", "result", "request"].includes(k)) throw new Error(`${rw}: unknown key ${k}`);
  const label = str(v, "label", rw);
  if (label === undefined) throw new Error(`${rw}.label is required`);
  if (!ROOT_COPY_LABEL.test(label)) throw new Error(`${rw}.label must be a launchd label of letters, digits and . _ + - (no spaces or slashes)`);
  const program = str(v, "program", rw);
  if (program === undefined) throw new Error(`${rw}.program is required`);
  const result = str(v, "result", rw);
  // The command that asks for the root step: an argv like every other (an absolute command first, at most RESTART_ARGV_MAX words). It gets the version waited for as its one appended word.
  const request = absArgv(v, "request", rw);
  for (const [k, p] of [["program", program], ["result", result]] as const) {
    if (p === undefined) continue;
    if (!isAbsolute(p)) throw new Error(`${rw}.${k} must be an absolute path`);
    if (!plainAbsolute(p)) throw new Error(`${rw}.${k} must be a plain absolute path (no .., no . segment, no doubled or trailing slash)`);
  }
  // The Homebrew prefix: two folders above brew when it is an absolute path, and the Apple-silicon default whatever brew is.
  const prefixes = new Set(["/opt/homebrew"]);
  if (isAbsolute(c.brew)) prefixes.add(posix.dirname(posix.dirname(c.brew)));
  for (const prefix of prefixes) {
    if (prefix !== "/" && (program === prefix || program.startsWith(`${prefix}/`))) throw new Error(`${rw}.program ${program} is inside the Homebrew prefix ${prefix}, which the agent user can write: the root copy must live outside it`);
  }
  if (TAILSCALE_LABELS.includes(label)) throw new Error(`${rw}.label ${label} is one of the known Tailscale labels (${TAILSCALE_LABELS.join(", ")}): a root copy runs under its own label`);
  if (!c.risky.some((q) => q.split("/").at(-1) === "tailscale")) throw new Error(`${rw} is set but tailscale is not in riskyKeepPrevious: the root copy is upgraded only by the tailscale sweep`);
  const packages = [...(c.restartHelper?.packages ?? []), ...(c.restartHelper?.detached ?? [])];
  if (packages.some((q) => q.split("/").at(-1) === "tailscale")) throw new Error(`${w}.restartHelper lists tailscale, which would restart the daemon outside the root step that ${rw} replaces`);
  const entry = c.staleOwners?.findIndex((o) => matchOwner([o], label) !== undefined) ?? -1;
  if (entry >= 0) throw new Error(`${w}.staleOwners[${entry}] matches ${label}, which would restart the daemon outside the root step that ${rw} replaces`);
  // A command entry starts with the executable's whole absolute path (a literal, config.ts staleOwner), so its first word is compared with the program whatever arguments follow.
  const cmd = c.staleOwners?.findIndex((o) => o.command !== undefined && o.command.trim().split(/\s+/)[0] === program) ?? -1;
  if (cmd >= 0) throw new Error(`${w}.staleOwners[${cmd}] has a command that runs ${program}, which would restart the daemon outside the root step that ${rw} replaces`);
  // "skip" is the safe value: the label is never restarted here.
  if (c.labelRestart && Object.hasOwn(c.labelRestart, label) && c.labelRestart[label] !== "skip") throw new Error(`${w}.labelRestart has an entry for ${label} other than "skip", which would restart the daemon outside the root step that ${rw} replaces`);
  // The deferred matchers compare a package name and the process name with the program's file name, and a launchd label with the service name (equal to it, or ending in ".<name>": the stale-keg step's own test, labelIsServiceName). A name merely CONTAINED in the label matches nothing and loads.
  const svc = c.deferred.find((d) => d.name !== "" && basename(program).includes(d.name));
  if (svc) throw new Error(`${w}.deferred service ${svc.name} would match the root copy (${basename(program)}), which the deferred waiter would restart outside the root step that ${rw} replaces`);
  const byLabel = c.deferred.find((d) => labelIsServiceName(label, d.name));
  if (byLabel) throw new Error(`${w}.deferred service ${byLabel.name} would match the root copy's label ${label} (it is the name, or ends in ".${byLabel.name}"), which the deferred waiter would restart outside the root step that ${rw} replaces`);
  // A deferred entry's `label` marks a pid as the service's, which goes to its waiter: the root copy's job would be restarted outside the root step.
  const lab = c.deferred.findIndex((d) => d.label?.includes(label));
  if (lab >= 0) throw new Error(`${w}.deferred[${lab}].label names ${label}, which the deferred waiter would restart outside the root step that ${rw} replaces`);
  const app = c.apps.findIndex((r) => [r.stop, r.start].some((h) => h !== undefined && !Array.isArray(h) && "launchd" in h && h.launchd === label));
  if (app >= 0) throw new Error(`${w}.runningApps[${app}] stops or starts ${label} through launchd, which would restart the daemon outside the root step that ${rw} replaces`);
  // A command the operator wrote that names the job: a word equal to the label, or to system/<label> (launchctl kickstart, bootout, stop and the like). What cannot be recognized (a script that does it) is named in the README.
  // A command that only PRINTS the job (launchctl print or list, also behind a wrapper) cannot restart it and loads.
  // Every launchctl word must be followed by print or list, and the job's own word must sit right after one of them: a second command in the same argv (ssh and the like join their words into one line) is no read.
  const verbs = ["print", "list"];
  const reads = (argv: string[]) => {
    const calls = argv.flatMap((x, i) => (basename(x) === "launchctl" ? [i] : []));
    const named = argv.flatMap((x, i) => (x === label || x === `system/${label}` ? [i] : []));
    return calls.length > 0 && calls.every((i) => verbs.includes(argv[i + 1] ?? "")) && named.every((j) => verbs.includes(argv[j - 1] ?? "") && basename(argv[j - 2] ?? "") === "launchctl");
  };
  const act = [...c.argvs, ...(request ? ([[`${rw}.request`, request]] as [string, string[]][]) : [])].find(([, argv]) => argv.some((x) => x === label || x === `system/${label}`) && !reads(argv));
  if (act) throw new Error(`${act[0]} names ${label}, which would restart the daemon outside the root step that ${rw} replaces`);
  const named = c.checks?.find((q) => q.owners?.includes(label));
  if (named) throw new Error(`${w}.releaseChecks (${named.formula}).owners names ${label}, which would restart the daemon outside the root step that ${rw} replaces`);
  return { label, program, ...(result !== undefined ? { result } : {}), ...(request ? { request } : {}) };
}

/**
 * The keys of the Tailscale sweep, and the release checks of the risky packages: each package of riskyKeepPrevious has a releaseChecks entry (tailscale gets the
 * built-in one: tailscale-verify.ts, run with the host, the state dir and the next two hosts of the order; none for a list of one host or a host that is not in the list, whose verify then takes its peers from its own status). Any other risky package must bring its own.
 */
function tailscaleKeys(a: Obj, w: string, host: string, stateDir: string, checks: ReleaseCheck[] | undefined) {
  const risky = list(a, "riskyKeepPrevious", w) ?? [...DEFAULT_RISKY_KEEP_PREVIOUS];
  if (new Set(risky.map((q) => q.split("/").at(-1))).size !== risky.length) throw new Error(`${w}.riskyKeepPrevious lists a package twice`);
  const order = list(a, "tailscaleCanaryOrder", w, true) ?? [...DEFAULT_CANARY_ORDER];
  if (new Set(order).size !== order.length) throw new Error(`${w}.tailscaleCanaryOrder lists a host twice`);
  for (const h of order) if (!HOST_NAME.test(h)) throw new Error(`${w}.tailscaleCanaryOrder: ${JSON.stringify(h)} is not a host name`);
  const read = absArgv(a, "tailscaleSweepRead", w);
  const verify = absArgv(a, "tailscaleVerify", w);
  const busy = absArgv(a, "tailscaleBusyCheck", w);
  if (busy && !risky.some((q) => q.split("/").at(-1) === "tailscale")) throw new Error(`${w}.tailscaleBusyCheck is set but tailscale is not in riskyKeepPrevious: the busy check gates only the tailscale sweep, so tailscale would upgrade and restart unchecked`);
  const out = checks ? [...checks] : [];
  const have = new Set(out.map((c) => c.formula.split("/").at(-1)!));
  for (const pkg of risky) {
    const short = pkg.split("/").at(-1)!;
    if (short === "tailscale" && have.has(short)) throw new Error(`${w}.releaseChecks: tailscale is a risky package, so its check is the built-in verify (set tailscaleVerify to change what it runs); an own check needs riskyKeepPrevious without tailscale`);
    if (have.has(short)) continue;
    if (short !== "tailscale") throw new Error(`${w}.riskyKeepPrevious: ${pkg} needs a releaseChecks entry (only tailscale has a built-in verify)`);
    const peers = verifyPeers(order, host);
    out.push({
      formula: pkg,
      command: [process.execPath, join(import.meta.dir, "tailscale-verify.ts"), "--host", host, "--state", stateDir, "--peers", peers.join(","), ...(verify ? ["--", ...verify] : [])],
      // The verify retries inside itself and writes its record once, from the final verdict: the release check runs it once.
      retries: 0,
      timeoutSec: 600,
      builtin: true,
    });
  }
  return { risky, order, ...(read ? { read } : {}), ...(verify ? { verify } : {}), ...(busy ? { busy } : {}), ...(out.length ? { releaseChecks: out } : {}) };
}

/** `reviewer` (one object) or `reviewers` (a non-empty list, first healthy one is used), never both; the names in a list are distinct, since a verdict names its reviewer. */
function reviewerFields(a: Record<string, unknown>, w: string): { reviewer?: ReviewerSpec; reviewers?: ReviewerSpec[] } {
  if (a.reviewer !== undefined && a.reviewers !== undefined) throw new Error(`${w}: reviewer and reviewers are both set; use one (reviewers is a list, reviewer is a list of one)`);
  if (a.reviewers !== undefined) {
    if (!Array.isArray(a.reviewers) || !a.reviewers.length) throw new Error(`${w}.reviewers must be a non-empty list of reviewer objects`);
    const list = a.reviewers.map((v) => validateReviewerSpec(v));
    const dup = list.find((r, i) => list.findIndex((o) => o.name === r.name) !== i);
    if (dup) throw new Error(`${w}.reviewers: two reviewers are named ${dup.name}; each needs its own name`);
    return { reviewer: list[0]!, reviewers: list };
  }
  if (a.reviewer === undefined) return {};
  const one = validateReviewerSpec(a.reviewer);
  return { reviewer: one, reviewers: [one] };
}

/** Parses the config file's text, ${NAME} read from env; `host` is the fallback when the file names none. */
export function parseApplyConfig(text: string, fallbackHost: string, env: Record<string, string | undefined> = process.env): ApplyConfig {
  const expanded = expandEnv(text, env);
  let root: unknown;
  try {
    root = JSON.parse(expanded);
  } catch {
    throw new Error("config is not valid JSON");
  }
  if (!isObj(root) || !isObj(root.apply)) throw new Error('config needs an "apply" object');
  const a = root.apply;
  const w = "apply";
  for (const k of Object.keys(a)) if (!KEYS.has(k)) throw new Error(`${w}: unknown key ${k}`);
  const stateDir = path(a, "stateDir", w);
  if (!stateDir) throw new Error(`${w}.stateDir is required`);
  let npm: string | null = DEFAULTS.npm;
  if (a.npm === null) npm = null;
  else if (a.npm !== undefined) npm = str(a, "npm", w)!;
  const bun: string | null = a.bun === null ? null : (str(a, "bun", w) ?? DEFAULTS.bun);
  let restartHelper: RestartHelper | undefined;
  if (a.restartHelper !== undefined) {
    const h = a.restartHelper;
    const hw = `${w}.restartHelper`;
    if (!isObj(h)) throw new Error(`${hw} must be an object`);
    for (const k of Object.keys(h)) if (!["path", "packages", "detached", "delaySec", "timeoutSec"].includes(k)) throw new Error(`${hw}: unknown key ${k}`);
    const p = path(h, "path", hw);
    if (!p) throw new Error(`${hw}.path is required`);
    restartHelper = { path: p, packages: list(h, "packages", hw) ?? [], detached: list(h, "detached", hw), delaySec: posInt(h, "delaySec", hw), timeoutSec: posInt(h, "timeoutSec", hw, 2147483) };
  }
  let restart: RuntimeRestart | undefined;
  if (a.restart !== undefined) {
    const rw = `${w}.restart`;
    const r = a.restart;
    if (!isObj(r)) throw new Error(`${rw} must be an object`);
    for (const k of Object.keys(r)) if (!["services", "guard"].includes(k)) throw new Error(`${rw}: unknown key ${k}`);
    if (!Array.isArray(r.services) || !r.services.length) throw new Error(`${rw}.services must be a non-empty array`);
    const names = new Set<string>();
    const services = r.services.map((v, i): RuntimeRestartService => {
      const sw = `${rw}.services[${i}]`;
      if (!isObj(v)) throw new Error(`${sw} must be an object`);
      for (const k of Object.keys(v)) if (!["name", "command", "order", "timeoutSec"].includes(k)) throw new Error(`${sw}: unknown key ${k}`);
      const name = str(v, "name", sw);
      if (!name) throw new Error(`${sw}.name is required`);
      if (names.has(name)) throw new Error(`${sw}.name ${name} is listed twice`);
      names.add(name);
      const command = absArgv(v, "command", sw);
      if (!command) throw new Error(`${sw}.command is required`);
      if (typeof v.order !== "number" || !Number.isInteger(v.order)) throw new Error(`${sw}.order must be an integer`);
      return { name, command, order: v.order, ...(v.timeoutSec !== undefined ? { timeoutSec: posInt(v, "timeoutSec", sw, 2147483)! } : {}) };
    });
    restart = { services, ...(r.guard !== undefined ? { guard: absArgv(r, "guard", rw)! } : {}) };
  }
  let labelRestart: LabelRestart | undefined;
  if (a.labelRestart !== undefined) {
    const lw = `${w}.labelRestart`;
    if (!isObj(a.labelRestart)) throw new Error(`${lw} must be an object`);
    // Built with fromEntries (own data properties), so a label like "__proto__" is only a label.
    const entries: [string, LabelRestart[string]][] = [];
    for (const [label, v] of Object.entries(a.labelRestart)) {
      if (!label) throw new Error(`${lw}: a label must be non-empty`);
      if (v === "skip" || v === "kickstart") entries.push([label, v]);
      else if (Array.isArray(v) && v.length && v.every((x) => typeof x === "string" && x !== "") && isAbsolute(v[0] as string)) entries.push([label, [...(v as string[])]]);
      else throw new Error(`${lw}[${JSON.stringify(label)}] must be "skip", "kickstart" or a non-empty argv array whose first entry is an absolute path`);
    }
    labelRestart = Object.fromEntries(entries);
  }
  let postUpgradeCheck: Record<string, string[]> | undefined;
  if (a.postUpgradeCheck !== undefined) {
    const pw = `${w}.postUpgradeCheck`;
    if (!isObj(a.postUpgradeCheck)) throw new Error(`${pw} must be an object`);
    const entries: [string, string[]][] = [];
    for (const [pkg, v] of Object.entries(a.postUpgradeCheck)) {
      if (!pkg) throw new Error(`${pw}: a package name must be non-empty`);
      if (!Array.isArray(v) || !v.length || !v.every((x) => typeof x === "string" && x !== "")) throw new Error(`${pw}[${JSON.stringify(pkg)}] must be a non-empty array of non-empty strings`);
      entries.push([pkg, [...(v as string[])]]);
    }
    postUpgradeCheck = Object.fromEntries(entries);
  }
  let containers: ContainersConfig | undefined;
  if (a.containers !== undefined) {
    const cw = `${w}.containers`;
    const c = a.containers;
    if (!isObj(c)) throw new Error(`${cw} must be an object`);
    for (const k of Object.keys(c)) if (k !== "composeDir" && k !== "staleImageDays" && k !== "services") throw new Error(`${cw}: unknown key ${k}`);
    const composeDir = path(c, "composeDir", cw);
    if (!composeDir) throw new Error(`${cw}.composeDir is required`);
    if (c.staleImageDays !== undefined && (typeof c.staleImageDays !== "number" || !Number.isInteger(c.staleImageDays) || c.staleImageDays < 0)) throw new Error(`${cw}.staleImageDays must be a non-negative integer (0 turns the lane off)`);
    let services: Record<string, ServiceConfig> | undefined;
    if (c.services !== undefined) {
      const sw = `${cw}.services`;
      if (!isObj(c.services)) throw new Error(`${sw} must be an object`);
      services = {};
      for (const [name, v] of Object.entries(c.services)) {
        const nw = `${sw}[${JSON.stringify(name)}]`;
        if (!SERVICE_NAME.test(name)) throw new Error(`${nw}: not a compose service name`);
        if (!isObj(v)) throw new Error(`${nw} must be an object`);
        for (const k of Object.keys(v)) if (!["policy", "pin", "check", "rollback"].includes(k)) throw new Error(`${nw}: unknown key ${k}`);
        if (v.policy !== "auto" && v.policy !== "report" && v.policy !== "pinned") throw new Error(`${nw}.policy must be auto, report or pinned`);
        if (v.pin !== undefined) {
          if (v.policy !== "pinned") throw new Error(`${nw}.pin is only for policy pinned`);
          if (typeof v.pin !== "string" || !IMAGE_DIGEST.test(v.pin)) throw new Error(`${nw}.pin must be an image digest sha256:<64 hex>`);
        }
        const check = v.check === undefined ? undefined : serviceCheck(v.check, `${nw}.check`);
        if (check && v.policy !== "auto") throw new Error(`${nw}.check is only for policy auto`);
        if (v.rollback !== undefined && typeof v.rollback !== "boolean") throw new Error(`${nw}.rollback must be true or false`);
        if (v.rollback !== undefined && !check) throw new Error(`${nw}.rollback needs a check`);
        services[name] = { policy: v.policy, ...(v.pin !== undefined ? { pin: v.pin as string } : {}), ...(check ? { check, rollback: (v.rollback as boolean | undefined) ?? true } : {}) };
      }
    }
    containers = { composeDir, staleImageDays: (c.staleImageDays as number | undefined) ?? DEFAULT_STALE_IMAGE_DAYS, ...(services ? { services } : {}) };
  }
  let freshness: FreshnessConfig | undefined;
  if (a.freshness !== undefined) {
    const fw = `${w}.freshness`;
    const f = a.freshness;
    if (!isObj(f)) throw new Error(`${fw} must be an object`);
    for (const k of Object.keys(f)) if (k !== "maxDaysBehind" && k !== "maxDaysSinceRun") throw new Error(`${fw}: unknown key ${k}`);
    for (const k of ["maxDaysBehind", "maxDaysSinceRun"] as const) if (f[k] !== undefined && (typeof f[k] !== "number" || !Number.isInteger(f[k]) || (f[k] as number) < 0)) throw new Error(`${fw}.${k} must be a non-negative integer`);
    freshness = { maxDaysBehind: (f.maxDaysBehind as number | undefined) ?? DEFAULT_FRESHNESS.maxDaysBehind, maxDaysSinceRun: (f.maxDaysSinceRun as number | undefined) ?? DEFAULT_FRESHNESS.maxDaysSinceRun };
  }
  let claudePlugins: ClaudePluginsConfig | undefined;
  if (a.claudePlugins !== undefined) {
    const pw = `${w}.claudePlugins`;
    const c = a.claudePlugins;
    if (!isObj(c)) throw new Error(`${pw} must be an object`);
    for (const k of Object.keys(c)) if (!["profiles", "claude", "ownOwners", "ownDirs", "review"].includes(k)) throw new Error(`${pw}: unknown key ${k}`);
    const profiles = list(c, "profiles", pw, true);
    if (!profiles) throw new Error(`${pw}.profiles is required`);
    profiles.forEach((p, i) => {
      if (!isAbsolute(p) && !p.startsWith("~/")) throw new Error(`${pw}.profiles[${i}] must be an absolute path or start with ~/`);
    });
    const ownOwners = list(c, "ownOwners", pw) ?? [];
    if (ownOwners.some((o) => !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(o))) throw new Error(`${pw}.ownOwners must be GitHub owner names`);
    const ownDirs = list(c, "ownDirs", pw);
    ownDirs?.forEach((p, i) => {
      if (!isAbsolute(p) && !p.startsWith("~/")) throw new Error(`${pw}.ownDirs[${i}] must be an absolute path or start with ~/`);
    });
    if (c.review !== undefined && typeof c.review !== "boolean") throw new Error(`${pw}.review must be true or false`);
    const claude = path(c, "claude", pw);
    if (!claude && a.claudeCode === undefined) throw new Error(`${pw}.claude is required when ${w}.claudeCode is not set`);
    claudePlugins = { profiles, ownOwners, ...(ownDirs ? { ownDirs } : {}), review: c.review !== false, ...(claude ? { claude } : {}) };
  }
  let models: ModelsSettings | undefined;
  if (a.models !== undefined) {
    const mw = `${w}.models`;
    const m = a.models;
    if (!isObj(m)) throw new Error(`${mw} must be an object`);
    for (const k of Object.keys(m)) if (!["dirs", "sources", "extraRoots", "claims", "claimFiles", "engines", "check", "apiKeyEnv", "apiKeyKeychain", "apiKeyFile"].includes(k)) throw new Error(`${mw}: unknown key ${k}`);
    const paths = (key: string) => {
      const got = list(m, key, mw);
      got?.forEach((p, i) => {
        if (!isAbsolute(p) && !p.startsWith("~/")) throw new Error(`${mw}.${key}[${i}] must be an absolute path or start with ~/`);
      });
      return got;
    };
    const dirs = paths("dirs") ?? [];
    const extraRoots = paths("extraRoots");
    const claimFiles = paths("claimFiles");
    const claims = m.claims === undefined ? undefined : parseClaims(m.claims, `${mw}.claims`);
    let engines: { url: string }[] | undefined;
    if (m.engines !== undefined) {
      if (!Array.isArray(m.engines)) throw new Error(`${mw}.engines must be a list of {url}`);
      engines = m.engines.map((e, i) => {
        const url = isObj(e) && Object.keys(e).join() === "url" && typeof e.url === "string" ? e.url.replace(/\/+$/, "") : "";
        if (!/^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/.test(url)) throw new Error(`${mw}.engines[${i}] must be {url: "http://127.0.0.1:<port>"}`);
        return { url };
      });
    }
    const sources: Record<string, string> = {};
    if (m.sources !== undefined) {
      if (!isObj(m.sources)) throw new Error(`${mw}.sources must be an object of folder to "<org>/<model>"`);
      const folded = new Map<string, string>();
      for (const [folder, repo] of Object.entries(m.sources)) {
        if (!folder || typeof repo !== "string" || !REPO_ID.test(repo)) throw new Error(`${mw}.sources[${JSON.stringify(folder)}] must be a hub repo id "<org>/<model>"`);
        // Two keys that become one folder once trailing slashes are stripped (model-notices.ts strips them the same way, keeping a lone "/") may not name two repos: the later would silently answer for the other.
        let one = folder;
        while (one.length > 1 && one.endsWith("/")) one = one.slice(0, -1);
        const other = folded.get(one);
        if (other !== undefined && other !== repo) throw new Error(`${mw}.sources has "${one}" twice (keys that differ only by trailing slashes name one folder): ${other} and ${repo}`);
        folded.set(one, repo);
        sources[folder] = repo;
      }
    }
    const keys = ["apiKeyEnv", "apiKeyKeychain", "apiKeyFile"].filter((k) => m[k] !== undefined);
    if (keys.length > 1) throw new Error(`${mw}: ${keys.join(" and ")} are both set; use one key source`);
    if (m.apiKeyEnv !== undefined && (typeof m.apiKeyEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(m.apiKeyEnv))) throw new Error(`${mw}.apiKeyEnv must be an environment variable name`);
    const kc = m.apiKeyKeychain;
    if (kc !== undefined && !(isObj(kc) && Object.keys(kc).sort().join() === "account,service" && [kc.service, kc.account].every((v) => typeof v === "string" && v.length > 0 && v.length <= 200))) throw new Error(`${mw}.apiKeyKeychain must be {service, account}`);
    if (m.apiKeyFile !== undefined && (typeof m.apiKeyFile !== "string" || !isAbsolute(m.apiKeyFile))) throw new Error(`${mw}.apiKeyFile must be an absolute path`);
    const check = m.check;
    if (check !== undefined && !(Array.isArray(check) && check.length > 0 && check.every((s) => typeof s === "string" && s.length > 0))) throw new Error(`${mw}.check must be a command as a non-empty array of strings`);
    models = {
      dirs, sources,
      ...(extraRoots ? { extraRoots } : {}),
      ...(claims ? { claims } : {}),
      ...(claimFiles ? { claimFiles } : {}),
      ...(engines ? { engines } : {}),
      ...(check !== undefined ? { check: check as string[] } : {}),
      ...(m.apiKeyEnv !== undefined ? { apiKeyEnv: m.apiKeyEnv as string } : {}),
      ...(kc !== undefined ? { apiKeyKeychain: kc as { service: string; account: string } } : {}),
      ...(m.apiKeyFile !== undefined ? { apiKeyFile: m.apiKeyFile as string } : {}),
    };
  }
  let extensions: ApplyConfig["extensions"];
  if (a.extensions !== undefined) {
    const ew = `${w}.extensions`;
    const e = a.extensions;
    if (!isObj(e)) throw new Error(`${ew} must be an object`);
    for (const k of Object.keys(e)) if (k !== "pi-package" && k !== "pi-pin") throw new Error(`${ew}: unknown extension ${k}`);
    extensions = {};
    if (e["pi-pin"] !== undefined) {
      const pw = `${ew}.pi-pin`;
      const c = e["pi-pin"];
      if (!isObj(c)) throw new Error(`${pw} must be an object`);
      for (const k of Object.keys(c)) if (!["pins", "review", "afterWrite", "maxFiles", "maxBytes"].includes(k)) throw new Error(`${pw}: unknown key ${k}`);
      if (!Array.isArray(c.pins) || !c.pins.length) throw new Error(`${pw}.pins is required`);
      const pins = c.pins.map((x: unknown, i: number) => {
        if (!isObj(x)) throw new Error(`${pw}.pins[${i}] must be an object`);
        for (const k of Object.keys(x)) if (!["file", "key", "name"].includes(k)) throw new Error(`${pw}.pins[${i}]: unknown key ${k}`);
        if (typeof x.file !== "string" || (!isAbsolute(x.file) && !x.file.startsWith("~/"))) throw new Error(`${pw}.pins[${i}].file must be an absolute path or start with ~/`);
        if (typeof x.key !== "string" || !x.key) throw new Error(`${pw}.pins[${i}].key is required`);
        if (x.name !== undefined && (typeof x.name !== "string" || !x.name)) throw new Error(`${pw}.pins[${i}].name must be a package name`);
        return { file: x.file, key: x.key, ...(x.name ? { name: x.name as string } : {}) };
      });
      if (c.review !== undefined && typeof c.review !== "boolean") throw new Error(`${pw}.review must be true or false`);
      const aw = c.afterWrite;
      if (aw !== undefined && (!Array.isArray(aw) || !aw.length || aw.some((s: unknown) => typeof s !== "string" || !s))) throw new Error(`${pw}.afterWrite must be a non-empty list of strings`);
      extensions["pi-pin"] = { pins, review: c.review !== false, ...(aw ? { afterWrite: aw as string[] } : {}), ...treeLimitKeys(c, pw) };
    }
    if (e["pi-package"] !== undefined) {
      const pw = `${ew}.pi-package`;
      const c = e["pi-package"];
      if (!isObj(c)) throw new Error(`${pw} must be an object`);
      for (const k of Object.keys(c)) if (!["roots", "review", "bin", "maxFiles", "maxBytes"].includes(k)) throw new Error(`${pw}: unknown key ${k}`);
      const roots = list(c, "roots", pw, true) ?? DEFAULT_PI_ROOTS;
      roots.forEach((p, i) => {
        if (!isAbsolute(p) && !p.startsWith("~/")) throw new Error(`${pw}.roots[${i}] must be an absolute path or start with ~/`);
      });
      if (c.review !== undefined && typeof c.review !== "boolean") throw new Error(`${pw}.review must be true or false`);
      const bin = path(c, "bin", pw);
      extensions["pi-package"] = { roots, review: c.review !== false, ...(bin ? { bin } : {}), ...treeLimitKeys(c, pw) };
    }
  }
  if (extensions && !Object.keys(extensions).length) extensions = undefined;
  const staleKegUnlisted = a.staleKegUnlisted === "report" ? "report" : "kickstart";
  if (a.staleKegUnlisted !== undefined && a.staleKegUnlisted !== staleKegUnlisted) throw new Error(`${w}.staleKegUnlisted must be "kickstart" or "report"`);
  const cruftBackupPrefixes = list(a, "cruftBackupPrefixes", w);
  if (cruftBackupPrefixes?.some((p) => !/^[A-Za-z0-9._-]+$/.test(p))) throw new Error(`${w}.cruftBackupPrefixes must be file name prefixes (letters, digits, ".", "_" and "-")`);
  if (cruftBackupPrefixes?.some((p) => p.length < 2 || /^[.-]+$/.test(p))) throw new Error(`${w}.cruftBackupPrefixes entries must be at least 2 characters and not only dots and dashes`);
  const jobRunners = list(a, "jobRunners", w);
  if (jobRunners?.some((r) => !/^[A-Za-z0-9._-]+$/.test(r))) throw new Error(`${w}.jobRunners must be command names (letters, digits, ".", "_" and "-")`);
  if (a.appBundles !== undefined && !Array.isArray(a.appBundles)) throw new Error(`${w}.appBundles must be an array`);
  if (a.pkgInstallers !== undefined && !Array.isArray(a.pkgInstallers)) throw new Error(`${w}.pkgInstallers must be an array`);
  const pkgInstallers = ((a.pkgInstallers as unknown[] | undefined) ?? []).map(pkgInstaller);
  for (const [i, p] of pkgInstallers.entries()) if (pkgInstallers.findIndex((o) => o.name.toLowerCase() === p.name.toLowerCase()) !== i) throw new Error(`${w}.pkgInstallers[${i}]: duplicate name ${p.name}`);
  for (const [i, p] of pkgInstallers.entries()) if (pkgInstallers.findIndex((o) => o.receipt === p.receipt) !== i) throw new Error(`${w}.pkgInstallers[${i}]: duplicate receipt ${p.receipt}`);
  if (a.releaseBinaries !== undefined && !Array.isArray(a.releaseBinaries)) throw new Error(`${w}.releaseBinaries must be an array`);
  const releaseBinaries = ((a.releaseBinaries as unknown[] | undefined) ?? []).map(releaseBinary);
  for (const [i, rb] of releaseBinaries.entries()) if (releaseBinaries.findIndex((o) => o.name === rb.name) !== i) throw new Error(`${w}.releaseBinaries[${i}]: duplicate name ${rb.name}`);
  for (const [i, rb] of releaseBinaries.entries()) if (releaseBinaries.findIndex((o) => o.install.dir.toLowerCase() === rb.install.dir.toLowerCase()) !== i) throw new Error(`${w}.releaseBinaries[${i}]: install.dir ${rb.install.dir} is already used by another entry (compared without case: a default macOS volume is case-insensitive)`);
  if (a.deferred !== undefined && !Array.isArray(a.deferred)) throw new Error(`${w}.deferred must be an array`);
  if (a.releaseChecks !== undefined && !Array.isArray(a.releaseChecks)) throw new Error(`${w}.releaseChecks must be an array`);
  const seenChecks = new Set<string>();
  if (a.staleOwners !== undefined && !Array.isArray(a.staleOwners)) throw new Error(`${w}.staleOwners must be an array`);
  let caps: Caps | undefined;
  if (a.caps !== undefined) {
    if (!isObj(a.caps)) throw new Error(`${w}.caps must be an object`);
    caps = { lines: posInt(a.caps, "lines", `${w}.caps`), maxChunks: posInt(a.caps, "maxChunks", `${w}.caps`), bytes: posInt(a.caps, "bytes", `${w}.caps`) };
  }
  const host = str(a, "host", w) ?? fallbackHost;
  const newVersionsCommand = list(a, "newVersionsCommand", w, true);
  if (newVersionsCommand && !isAbsolute(newVersionsCommand[0]!)) throw new Error(`${w}.newVersionsCommand[0] must be an absolute path`);
  const releaseChecks = a.releaseChecks !== undefined ? (a.releaseChecks as unknown[]).map((v, i) => releaseCheck(v, i, seenChecks)) : undefined;
  const sweep = tailscaleKeys(a, w, host, stateDir, releaseChecks);
  const staleOwners = a.staleOwners !== undefined ? (a.staleOwners as unknown[]).map(staleOwner) : undefined;
  const deferred = ((a.deferred as unknown[] | undefined) ?? []).map(service);
  const apps = runningApps(a, w, inPlaceCasks(a, w));
  const rootCopy = tailscaleRootCopy(a, w, { brew: str(a, "brew", w) ?? DEFAULTS.brew, risky: sweep.risky, restartHelper, staleOwners, labelRestart, deferred, apps, checks: releaseChecks, argvs: rootCopyArgvs(w, apps, restart, a.appBundles, staleOwners, labelRestart, releaseChecks, postUpgradeCheck) });
  // A deferred service is handed to its own waiter, which neither the busy check nor the root copy's own flow reaches: one that would match tailscaled (by name, or inside its process name) is refused with either setting.
  const guard = sweep.busy ? "tailscaleBusyCheck" : rootCopy ? "tailscaleRootCopy" : undefined;
  const why = guard === "tailscaleBusyCheck" ? "whose restarts tailscaleBusyCheck gates: the deferred waiter never asks it" : "whose old daemon tailscaleRootCopy leaves alone: the deferred waiter would restart it outside the root step";
  const tsDeferred = guard ? deferred.find((d) => d.name !== "" && "tailscaled".includes(d.name)) : undefined;
  if (tsDeferred) throw new Error(`${w}.deferred service ${tsDeferred.name} would match tailscaled, ${why}`);
  // The same through a listed `label`: a deferred entry whose label is a Tailscale daemon's goes to a waiter that neither gates.
  const tsLabel = guard ? deferred.findIndex((d) => d.label?.some((l) => TAILSCALE_LABELS.includes(l))) : -1;
  if (tsLabel >= 0) throw new Error(`${w}.deferred[${tsLabel}].label names a Tailscale daemon's label (${TAILSCALE_LABELS.join(", ")}), ${why}`);
  return {
    host,
    stateDir,
    logFile: path(a, "logFile", w),
    brew: str(a, "brew", w) ?? DEFAULTS.brew,
    npm,
    bun,
    claudeCode: path(a, "claudeCode", w),
    lsof: path(a, "lsof", w) ?? DEFAULTS.lsof,
    officialTaps: (list(a, "officialTaps", w, true) ?? DEFAULTS.officialTaps).map((t) => t.toLowerCase()),
    typeBTaps: (list(a, "typeBTaps", w) ?? []).map((t) => t.toLowerCase()),
    upstreamTaps: (list(a, "upstreamTaps", w) ?? []).map((t) => t.toLowerCase()),
    ...(flag(a, "allowPrerelease", w) ? { allowPrerelease: true } : {}),
    approvedTapsFile: path(a, "approvedTapsFile", w),
    policyFile: path(a, "policyFile", w),
    adoptedScriptsDir: pathOrHome(a, "adoptedScriptsDir", w),
    hostPrefixes: list(a, "hostPrefixes", w) ?? [],
    pinRoots: (list(a, "pinRoots", w) ?? []).map((p, i) => {
      if (!isAbsolute(p)) throw new Error(`${w}.pinRoots[${i}] must be an absolute path`);
      return p;
    }),
    caskExclude: list(a, "caskExclude", w) ?? [],
    inPlaceCasks: inPlaceCasks(a, w),
    releaseAppQuarantine: releaseAppQuarantine(a, w),
    runningApps: apps,
    heldByDesign: list(a, "heldByDesign", w) ?? [],
    stuckAfter: posInt(a, "stuckAfter", w) ?? DEFAULTS.stuckAfter,
    sensitive: list(a, "sensitive", w) ?? DEFAULTS.sensitive,
    deferred,
    restartHelper,
    ...(restart ? { restart } : {}),
    labelRestart,
    staleKegUnlisted,
    ...(containers ? { containers } : {}),
    ...(freshness ? { freshness } : {}),
    ...(claudePlugins ? { claudePlugins } : {}),
    ...(models ? { models } : {}),
    ...(extensions ? { extensions } : {}),
    ...(cruftBackupPrefixes ? { cruftBackupPrefixes } : {}),
    ...(jobRunners ? { jobRunners } : {}),
    ...(staleOwners ? { staleOwners } : {}),
    ...(rootCopy ? { tailscaleRootCopy: rootCopy } : {}),
    appBundles: uniqueApps(((a.appBundles as unknown[] | undefined) ?? []).map(appBundle), w),
    pkgInstallers,
    releaseBinaries,
    notify: list(a, "notify", w),
    ...(newVersionsCommand ? { newVersionsCommand } : {}),
    postUpgradeCheck,
    ...(sweep.releaseChecks ? { releaseChecks: sweep.releaseChecks } : {}),
    riskyKeepPrevious: sweep.risky,
    tailscaleCanaryOrder: sweep.order,
    ...(sweep.read ? { tailscaleSweepRead: sweep.read } : {}),
    ...(sweep.verify ? { tailscaleVerify: sweep.verify } : {}),
    ...(sweep.busy ? { tailscaleBusyCheck: sweep.busy } : {}),
    ...reviewerFields(a, w),
    timeoutMs: posInt(a, "timeoutMs", w) ?? DEFAULTS.timeoutMs,
    upgradeTimeoutMs: posInt(a, "upgradeTimeoutMs", w, 2147483647) ?? DEFAULTS.upgradeTimeoutMs,
    ...(a.reviewBudgetMs !== undefined ? { reviewBudgetMs: posInt(a, "reviewBudgetMs", w, 2147483647) } : {}),
    npmRegistry: str(a, "npmRegistry", w) ?? DEFAULTS.npmRegistry,
    ...newDepDays(a, w),
    firewallAllow: parseFirewallAllow(a.firewallAllow, `${w}.firewallAllow`),
    ...(a.schedule !== undefined ? { schedule: parseSchedule(a.schedule, `${w}.schedule`)! } : {}),
    osUpdate: parseOsUpdate(a.osUpdate, `${w}.osUpdate`),
    caps,
  };
}

/** The drain command settles for 6 s before it counts jobs: under 10 s every host reads busy. */
function drainSeconds(v: Obj, w: string): number {
  const n = posInt(v, "drainTimeoutS", w, 3600);
  if (n !== undefined && n < 10) throw new Error(`${w}.drainTimeoutS must be at least 10 (the drain settles for 6 s before it counts jobs)`);
  return n ?? OS_UPDATE_DEFAULTS.drainTimeoutS;
}

/** apply.osUpdate.drainVia: "" (the default, the command runs on the host) or "hub" (the command is the host-control executable and the hub drains this host). */
function drainVia(v: Obj, w: string): "" | "hub" {
  const d = v.drainVia;
  if (d === undefined || d === "") return "";
  if (d === "hub") {
    if (!Array.isArray(v.drainCommand) || !v.drainCommand.length) throw new Error(`${w}.drainVia "hub" needs ${w}.drainCommand (the host-control executable)`);
    return "hub";
  }
  throw new Error(`${w}.drainVia must be "hub" or empty`);
}

/** apply.osUpdate.drainCommand: an argv prefix whose first element is an absolute path (a scheduled job's PATH is not trusted), no word with whitespace, a control, bidi or zero-width character, or over 4096 characters; [] is not set. */
function drainCommand(v: Obj, w: string): string[] {
  const c = list(v, "drainCommand", w);
  // [] is "not set", like the default.
  if (c === undefined || !c.length) return [];
  if (c.length > RESTART_ARGV_MAX || !isAbsolute(c[0]!) || c.some((e) => e.length > 4096 || /[\s\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/.test(e))) throw new Error(`${w}.drainCommand must be a list of at most ${RESTART_ARGV_MAX} words with an absolute path first, no spaces, control or zero-width characters, none over 4096 characters`);
  return c;
}

/**
 * apply.osUpdate.passwordCommand: the argv prefix of the command that prints the volume owner's password on stdout (the step appends `--why <text>` itself).
 * First element an absolute path; after /usr/bin/env a word may be NAME=value (a scheduled job has no environment); no word empty, with whitespace, a control or
 * zero-width character or over 4096 characters; no `--why` (it is the step's); [] is not set (the step then refuses before the drain).
 */
function passwordCommand(v: Obj, w: string): string[] {
  const c = list(v, "passwordCommand", w);
  if (c === undefined || !c.length) return [];
  if (c.length > RESTART_ARGV_MAX || !isAbsolute(c[0]!) || c.some((e) => e === "" || e.length > 4096 || /[\s\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/.test(e) || e === "--why" || e.startsWith("--why="))) throw new Error(`${w}.passwordCommand must be a list of at most ${RESTART_ARGV_MAX} words with an absolute path first, no empty word, no word with whitespace or a control character, and no --why (the step adds it)`);
  return c;
}

/** The volume owner: the account whose password the install is authenticated with; it goes into the grant's owner file, so anything but one lower-case short name is an error. */
function volumeOwner(v: Obj, w: string): string {
  if (v.volumeOwner === undefined) return "";
  const u = typeof v.volumeOwner === "string" ? v.volumeOwner : undefined;
  if (u === undefined || !USER_NAME.test(u)) throw new Error(`${w}.volumeOwner must be a lower-case user short name (letters, digits, _ and -, at most 32, not starting with a digit or -)`);
  return u;
}

/** The authrestart user: a lower-case macOS short name; it later goes into a privileged-helper slot, so anything else is an error. */
function osUser(v: Obj, w: string): string {
  const u = str(v, "authrestartUser", w);
  if (u === undefined) return "";
  if (!USER_NAME.test(u)) throw new Error(`${w}.authrestartUser must be a lower-case user short name (letters, digits, _ and -, at most 32, not starting with a digit or -)`);
  return u;
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** A calendar day, YYYY-MM-DD, as a UTC day number; an error that names the key when it is not a real date. */
function dayNumber(v: unknown, key: string, w: string): number {
  const m = typeof v === "string" ? DAY_RE.exec(v) : null;
  const t = m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!) : NaN;
  if (!m || Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== v) throw new Error(`${w}.${key} must be a date, YYYY-MM-DD`);
  return Math.round(t / 86_400_000);
}
/** Free text of a go-ahead (who, which approval): printed in the report, so no control character and at most 120 characters. */
function goText(v: Obj, key: string, w: string): string {
  const t = v[key];
  if (t === undefined) return "";
  if (typeof t !== "string" || /[\x00-\x1f\x7f-\x9f]/.test(t) || t.length > 120) throw new Error(`${w}.${key} must be text of at most 120 characters with no control character`);
  return t;
}
/** apply.osUpdate.go: the host's go-ahead(s), each {host, ref, by, date, expires, labels?}; expires within 90 days after date. A missing ref or by is kept: the step ignores that go-ahead with a line. */
function goAheads(v: Obj, w: string): GoAhead[] {
  const g = v.go;
  if (g === undefined) return [];
  if (!Array.isArray(g)) throw new Error(`${w}.go must be a list`);
  return g.map((e, i) => {
    const x = `${w}.go[${i}]`;
    if (!isObj(e)) throw new Error(`${x} must be an object`);
    for (const k of Object.keys(e)) if (!["host", "ref", "by", "date", "expires", "labels"].includes(k)) throw new Error(`${x}: unknown key ${k}`);
    const host = e.host;
    if (typeof host !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(host)) throw new Error(`${x}.host must be a host short name`);
    const from = dayNumber(e.date, "date", x);
    const to = dayNumber(e.expires, "expires", x);
    if (to < from) throw new Error(`${x}.expires must not be before date`);
    if (to - from > 90) throw new Error(`${x}.expires must be at most 90 days after date`);
    const labels = list(e, "labels", x) ?? [];
    for (const l of labels) if (!LABEL_OK.test(l)) throw new Error(`${x}.labels: ${JSON.stringify(l.slice(0, 40))} is not an update label (letters, digits, space, . _ + -)`);
    return { host, ref: goText(e, "ref", x), by: goText(e, "by", x), date: e.date as string, expires: e.expires as string, labels };
  });
}
/** apply.osUpdate.services: launchd labels expected running before and after a restart. */
function osServices(v: Obj, w: string): string[] {
  const l = list(v, "services", w) ?? [];
  if (l.length > 50) throw new Error(`${w}.services must hold at most 50 labels`);
  for (const n of l) if (!SERVICE_OK.test(n)) throw new Error(`${w}.services: ${JSON.stringify(n.slice(0, 40))} is not a launchd label`);
  return l;
}

/** apply.osUpdate: every key optional, all off or inert by default (OS_UPDATE_DEFAULTS). */
function parseOsUpdate(v: unknown, w: string): OsUpdateConfig {
  if (v === undefined) return { ...OS_UPDATE_DEFAULTS, allowLabels: [], go: [], services: [] };
  if (!isObj(v)) throw new Error(`${w} must be an object`);
  for (const k of Object.keys(v)) if (!["enabled", "drainTimeoutS", "maxMinorOnly", "allowLabels", "authrestartUser", "volumeOwner", "drainCommand", "drainVia", "passwordCommand", "go", "services", "pendingMaxAgeDays"].includes(k)) throw new Error(`${w}: unknown key ${k}`);
  const maxMinor = v.maxMinorOnly;
  if (maxMinor !== undefined && typeof maxMinor !== "boolean") throw new Error(`${w}.maxMinorOnly must be true or false`);
  return {
    enabled: flag(v, "enabled", w),
    drainTimeoutS: drainSeconds(v, w),
    maxMinorOnly: maxMinor ?? OS_UPDATE_DEFAULTS.maxMinorOnly,
    allowLabels: list(v, "allowLabels", w) ?? [],
    authrestartUser: osUser(v, w),
    volumeOwner: volumeOwner(v, w),
    drainCommand: drainCommand(v, w),
    drainVia: drainVia(v, w),
    passwordCommand: passwordCommand(v, w),
    go: goAheads(v, w),
    services: osServices(v, w),
    pendingMaxAgeDays: posInt(v, "pendingMaxAgeDays", w, 30) ?? OS_UPDATE_DEFAULTS.pendingMaxAgeDays,
  };
}

/** containers.services.<name>.check: exactly one of http ({url, status?}), exec (an argv run in the service) or healthy (true), and timeoutMs. */
function serviceCheck(v: unknown, w: string): ServiceCheck {
  if (!isObj(v)) throw new Error(`${w} must be an object`);
  for (const k of Object.keys(v)) if (!["http", "exec", "healthy", "timeoutMs"].includes(k)) throw new Error(`${w}: unknown key ${k}`);
  const kinds = (["http", "exec", "healthy"] as const).filter((k) => v[k] !== undefined);
  if (kinds.length !== 1) throw new Error(`${w} must have exactly one of http, exec, healthy`);
  const t = v.timeoutMs;
  if (t !== undefined && (typeof t !== "number" || !Number.isInteger(t) || t < 1000 || t > 600_000)) throw new Error(`${w}.timeoutMs must be an integer 1000-600000`);
  const timeoutMs = (t as number | undefined) ?? DEFAULT_CHECK_TIMEOUT_MS;
  if (v.http !== undefined) {
    const h = v.http;
    if (!isObj(h)) throw new Error(`${w}.http must be an object`);
    for (const k of Object.keys(h)) if (k !== "url" && k !== "status") throw new Error(`${w}.http: unknown key ${k}`);
    if (typeof h.url !== "string" || !/^https?:\/\/[^\s]+$/.test(h.url)) throw new Error(`${w}.http.url must be an http:// or https:// URL`);
    if (h.status !== undefined && (typeof h.status !== "number" || !Number.isInteger(h.status) || h.status < 100 || h.status > 599)) throw new Error(`${w}.http.status must be an HTTP status 100-599`);
    return { kind: "http", url: h.url, status: (h.status as number | undefined) ?? 200, timeoutMs };
  }
  if (v.exec !== undefined) {
    const e = v.exec;
    if (!Array.isArray(e) || !e.length || !e.every((x) => typeof x === "string" && x !== "")) throw new Error(`${w}.exec must be a non-empty array of non-empty strings`);
    return { kind: "exec", argv: [...(e as string[])], timeoutMs };
  }
  if (v.healthy !== true) throw new Error(`${w}.healthy must be true`);
  return { kind: "healthy", timeoutMs };
}
