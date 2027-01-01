// oupdate host --report-only: one shadow report beside the previous updater (its log: --prev-log).
// Writes STATE/inventory.json (the snapshot the next run diffs against) and
// STATE/reports/<date>.json, then prints a summary with the weekly agreement streak.
//
// oupdate host --apply [--dry-run]: the host apply (src/apply/run.ts), from the "apply" object of
// the config file. --gatekeeper-approve CASK and --gatekeeper-revert CASK are the operator's
// one-offs for a cask's quarantine: no review, no upgrade. --stale-owners-waiter is the detached owner
// restart waiter the apply run starts (see apply/owner-waiter.ts); not meant to be run by hand.

import { SIGHUP_IGNORED_AT_START } from "../sighup.ts";
import { noLocal, noLocalLine } from "../ident.ts";
import { stripTerminal } from "../review.ts";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir, hostname, userInfo } from "node:os";
import type { Item } from "./collect.ts";
import { type DigestInput, renderDigest } from "./digest.ts";
import { hostReport, localDate, type HostReport } from "./report.ts";
import { weeklyStreak } from "./compare.ts";
import { probeHost, type Runner } from "./probe.ts";
import type { AdvisoryFeed } from "../adapters/advisory/osv.ts";
import { parseApplyConfig, type ApplyConfig } from "../apply/config.ts";
import { killLive, runStopTasks, type Exec } from "../apply/exec.ts";
import type { ApplyFs } from "../apply/fs.ts";
import { applyHost, gatekeeperAction } from "../apply/run.ts";
import { applyPolicy, DEFAULT_POLICY_NAME, parsePolicy, POLICY_NOTE_PREFIX } from "../apply/policy.ts";
import { cruftCount, cruftLines } from "./cruft.ts";
import { cleanOldBackups } from "./backups.ts";
import { readiness } from "./readiness.ts";
import { brewPrefix, grantFiles, renderGrant } from "../apply/firewall.ts";
import { osGrantFiles } from "../apply/osupdate-grant.ts";
import { helperOption, ownerDir, realHttpStatus, realReleaseLock, realTakeLock, runOwnerWaiter } from "../apply/owner-waiter.ts";
import { realFs } from "../apply/fs.ts";
import { okToday } from "../apply/last-run.ts";
import { markStatus } from "../apply/status.ts";
import { appRoot, parseLaunchdArgs, stableKegPath, type LaunchdArgs } from "./launchd.ts";
import { parseScheduleArgs, type ScheduleArgs } from "./schedule.ts";
import { HOST_OK, outcomeLines, type Read } from "./outcome.ts";
import { readLockInventory, readRegularFile } from "./lock-inventory.ts";
import { failureTail, maskSecrets } from "../apply/failure-tail.ts";
import { sweepReadLines } from "../apply/tailscale-sweep-read.ts";
import { installModel, updateModel, type InstallDeps } from "../apply/model-install.ts";
import { readApiKey } from "../adapters/reviewer/key.ts";
import { leavesQueuedTailscaleAlone, queuedLeftAloneText } from "../apply/tailscale-root-copy.ts";
import { inventoryLines, pluginDrift, type InvFs } from "../apply/plugin-inventory.ts";
import { skillsLines, type SkillsFs } from "../apply/skills-inventory.ts";
import { DEFAULT_COMPAT } from "../targets/compat.ts";

export interface HostArgs {
  host: string;
  state: string;
  /** The previous updater's run log; absent: no comparison. */
  prevLog?: string;
  /** Repo folders whose bun.lock packages join the advisory lookup; named on the command line, never discovered. */
  repos?: string[];
}

const FLAGS = new Set(["--host", "--state", "--prev-log", "--repo"]);

export function parseHostArgs(argv: string[]): HostArgs {
  const flags = new Map<string, string>();
  let reportOnly = false;
  const repos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--report-only") reportOnly = true;
    else if (FLAGS.has(a)) {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      if (a === "--repo") {
        if (!v.trim()) throw new Error("--repo needs a folder, not an empty value");
        repos.push(v);
      }
      else flags.set(a, v);
    } else throw new Error(`unknown flag ${a}`);
  }
  if (!reportOnly) throw new Error("host runs report-only for now: pass --report-only");
  if (!flags.has("--state")) throw new Error("host needs --state DIR");
  return {
    host: flags.get("--host") ?? hostname().split(".")[0]!,
    state: flags.get("--state")!,
    ...(flags.has("--prev-log") ? { prevLog: flags.get("--prev-log")! } : {}),
    ...(repos.length ? { repos } : {}),
  };
}

export function renderHost(r: HostReport, streak: number, name: string = DEFAULT_COMPAT.previousUpdater): string {
  const c = r.compare;
  const lines = [`host ${r.host} ${r.date}: ${r.inventory.length} items, ${r.outdated.length} outdated, ${r.advisories === null ? "advisories unknown" : `${r.advisories.length} advisories`}, ${c ? (c.agree ? `AGREES with ${name}` : `DIFFERS from ${name}`) : "no comparison"}; agreeing weeks in a row: ${streak}`];
  if (c && c.upgraded.baseline) {
    if (c.upgraded.onlyInventory.length) lines.push(`  changed, not in ${name}'s upgraded: ${c.upgraded.onlyInventory.join(" ")}`);
    if (c.upgraded.onlyPrevious.length) lines.push(`  ${name} upgraded, no version change seen: ${c.upgraded.onlyPrevious.join(" ")}`);
  }
  if (c?.held.onlyInventory.length) lines.push(`  outdated, not held by ${name}: ${c.held.onlyInventory.join(" ")}`);
  if (c?.held.onlyPrevious.length) lines.push(`  held by ${name}, not outdated now: ${c.held.onlyPrevious.join(" ")}`);
  if (r.lockAsked) {
    const keys = new Set(r.lockfiles.flatMap((l) => l.packages.map((p) => `${p.name}@${p.version}`)));
    const hit = new Set((r.advisories ?? []).filter((a) => keys.has(`${a.pkg.name}@${a.pkg.version}`)).map((a) => `${a.pkg.name}@${a.pkg.version}`));
    lines.push(`  lockfiles: ${r.lockfiles.length} of ${r.lockAsked} repos read, ${keys.size} packages, ${r.advisories === null ? "advisories unknown" : `${hit.size} with advisories`}`);
  }
  for (const a of r.advisories ?? []) lines.push(`  ${a.malicious ? "MALICIOUS" : a.severity} ${a.pkg.name}@${a.pkg.version}: ${a.id} ${a.summary}`);
  for (const n of r.notes) lines.push(`  note: ${n}`);
  return lines.join("\n");
}

export async function hostMain(a: HostArgs, deps: { run: Runner; feed: AdvisoryFeed; now: Date; previousUpdater?: string }): Promise<{ report: HostReport; text: string }> {
  const inv = join(a.state, "inventory.json");
  const reports = join(a.state, "reports");
  mkdirSync(reports, { recursive: true });
  const prev = existsSync(inv) ? (JSON.parse(readFileSync(inv, "utf8")) as { inventory: Item[] }).inventory : undefined;
  const prevLog = a.prevLog !== undefined && existsSync(a.prevLog) ? readFileSync(a.prevLog, "utf8") : "";
  const name = deps.previousUpdater ?? DEFAULT_COMPAT.previousUpdater;
  const lock = readLockInventory(a.repos ?? [], readRegularFile);
  const report = await hostReport({ host: a.host, raw: await probeHost(deps.run), prevLog, prev, feed: deps.feed, now: deps.now, previousUpdater: name, lockfiles: lock.locks, lockAsked: (a.repos ?? []).length, lockNotes: lock.notes });
  writeFileSync(join(reports, `${report.date}.json`), JSON.stringify(report, null, 2) + "\n");
  writeFileSync(inv, JSON.stringify({ date: report.date, inventory: report.inventory }, null, 2) + "\n");
  const past = readdirSync(reports)
    .filter((f) => /^\d{4}-\d\d-\d\d\.json$/.test(f))
    .map((f) => JSON.parse(readFileSync(join(reports, f), "utf8")) as HostReport)
    .filter((r) => r.compare)
    .map((r) => ({ date: r.date, agree: r.compare!.agree, baseline: r.compare!.upgraded.baseline }));
  return { report, text: renderHost(report, weeklyStreak(past), name) };
}

export type HostCommand =
  | { mode: "report"; args: HostArgs }
  | { mode: "apply"; config: string; dryRun: boolean; host?: string; skipIfOkToday?: boolean }
  | { mode: "gatekeeper"; action: "approve" | "revert"; cask: string; config: string; host?: string }
  | { mode: "owner-waiter"; config: string; host?: string }
  | { mode: "readiness"; config: string; host?: string }
  | { mode: "cruft"; config: string; host?: string }
  | { mode: "sweep-read"; hosts: string[]; state?: string; version: string }
  | { mode: "skills-inventory"; dirs: string[]; host?: string; compare: string[] }
  | { mode: "plugin-inventory"; claude: string[]; codex: string[]; ownOwners: string[]; host?: string; compare: string[] }
  | { mode: "outcome"; config: string; host?: string; previous?: string }
  | { mode: "launchd"; args: LaunchdArgs }
  | { mode: "schedule"; args: ScheduleArgs };

export const defaultConfigPath = () => join(homedir(), ".config", "oupdate", "config.json");

/**
 * `oupdate host` arguments: --report-only (the shadow), --apply [--dry-run], a Gatekeeper one-off,
 * --readiness (the latest-readiness report: nothing upgraded), or --launchd-plist (prints the LaunchDaemon that schedules --apply).
 */
export function parseHostCommand(argv: string[]): HostCommand {
  const has = (f: string) => argv.includes(f);
  const modes = ["--report-only", "--apply", "--gatekeeper-approve", "--gatekeeper-revert", "--launchd-plist", "--schedule", "--stale-owners-waiter", "--readiness", "--cruft-count", "--outcome-count", "--sweep-read", "--plugin-inventory", "--skills-inventory"].filter(has);
  if (modes.length > 1) throw new Error(`host takes one of ${modes.join(", ")}`);
  if (modes[0] === "--launchd-plist") return { mode: "launchd", args: parseLaunchdArgs(argv) };
  if (modes[0] === "--schedule") return { mode: "schedule", args: parseScheduleArgs(argv, defaultConfigPath()) };
  if (!modes.length || modes[0] === "--report-only") {
    if (has("--dry-run")) throw new Error("--dry-run goes with --apply");
    return { mode: "report", args: parseHostArgs(argv) };
  }
  if (modes[0] === "--sweep-read") return parseSweepRead(argv);
  if (modes[0] === "--plugin-inventory") return parsePluginInventory(argv);
  if (modes[0] === "--skills-inventory") return parseSkillsInventory(argv);
  let config: string | undefined;
  let host: string | undefined;
  let cask: string | undefined;
  let dryRun = false;
  let skipIfOkToday = false;
  let previous: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--apply" || a === "--stale-owners-waiter" || a === "--readiness" || a === "--cruft-count" || a === "--outcome-count") continue;
    else if (a === "--previous") previous = value();
    else if (a === "--dry-run") dryRun = true;
    else if (a === "--skip-if-ok-today") skipIfOkToday = true;
    else if (a === "--config") config = value();
    else if (a === "--host") host = value();
    else if (a === "--gatekeeper-approve" || a === "--gatekeeper-revert") cask = value();
    else throw new Error(`unknown flag ${a}`);
  }
  config ??= defaultConfigPath();
  if (previous !== undefined && modes[0] !== "--outcome-count") throw new Error("--previous goes with --outcome-count");
  if (skipIfOkToday && modes[0] !== "--apply") throw new Error("--skip-if-ok-today goes with --apply");
  if (modes[0] === "--apply") return { mode: "apply", config, dryRun, ...(host ? { host } : {}), ...(skipIfOkToday ? { skipIfOkToday } : {}) };
  if (dryRun) throw new Error("--dry-run goes with --apply");
  if (modes[0] === "--readiness") return { mode: "readiness", config, ...(host ? { host } : {}) };
  if (modes[0] === "--outcome-count") return { mode: "outcome", config, ...(host ? { host } : {}), ...(previous ? { previous } : {}) };
  if (modes[0] === "--cruft-count") return { mode: "cruft", config, ...(host ? { host } : {}) };
  if (modes[0] === "--stale-owners-waiter") return { mode: "owner-waiter", config, ...(host ? { host } : {}) };
  return { mode: "gatekeeper", action: modes[0] === "--gatekeeper-approve" ? "approve" : "revert", cask: cask!, config, ...(host ? { host } : {}) };
}

/**
 * `host --sweep-read --hosts A,B[=DIR] [--state DIR] VERSION`: the tailscaleSweepRead reader (apply/tailscale-sweep-read.ts); the version is the last word, as the sweep
 * appends it. A host given as `name=DIR` is read at its own state folder; --state is needed only for a bare name.
 */
function parseSweepRead(argv: string[]): Extract<HostCommand, { mode: "sweep-read" }> {
  let hosts: string | undefined;
  let state: string | undefined;
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--sweep-read") continue;
    if (a === "--hosts" || a === "--state") {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      if ((a === "--hosts" ? hosts : state) !== undefined) throw new Error(`${a} is given once`);
      if (a === "--hosts") hosts = v;
      else state = v;
    } else if (a.startsWith("--")) throw new Error(`unknown flag ${a}`);
    else words.push(a);
  }
  if (hosts === undefined || !hosts) throw new Error("--sweep-read needs --hosts A,B");
  const list = hosts.split(",");
  if (state === undefined && list.some((h) => !h.includes("="))) throw new Error("--sweep-read needs --state DIR (or name=DIR for every host in --hosts)");
  if (words.length !== 1) throw new Error("--sweep-read needs the version as one last word");
  return { mode: "sweep-read", hosts: list, ...(state !== undefined ? { state } : {}), version: words[0]! };
}

/**
 * `host --plugin-inventory [--claude DIR]... [--codex DIR]... [--own-owners A,B] [--host NAME]`: one host's read-only plugin report (apply/plugin-inventory.ts); with none of
 * --claude and --codex it reads ~/.claude and ~/.codex. `--plugin-inventory --compare FILE FILE...`: the drift between hosts' saved reports.
 */
function parsePluginInventory(argv: string[]): Extract<HostCommand, { mode: "plugin-inventory" }> {
  const c: Extract<HostCommand, { mode: "plugin-inventory" }> = { mode: "plugin-inventory", claude: [], codex: [], ownOwners: [], compare: [] };
  let comparing = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--plugin-inventory") continue;
    if (a === "--compare") comparing = true;
    else if (a === "--claude") c.claude.push(value());
    else if (a === "--codex") c.codex.push(value());
    else if (a === "--own-owners") c.ownOwners.push(...value().split(",").filter(Boolean));
    else if (a === "--host") c.host = value();
    else if (a.startsWith("--")) throw new Error(`unknown flag ${a}`);
    else if (comparing) c.compare.push(a);
    else throw new Error(`unexpected argument ${a}`);
  }
  if (comparing && (c.claude.length || c.codex.length || c.ownOwners.length || c.host)) throw new Error("--compare takes only report files");
  if (comparing && !c.compare.length) throw new Error("--compare needs report files");
  return c;
}

/** `host --skills-inventory [--dir DIR]... [--host NAME]` (default ~/.claude/skills, ~/.codex/skills, ~/.agents/skills) or `--skills-inventory --compare FILE FILE...`: apply/skills-inventory.ts. */
function parseSkillsInventory(argv: string[]): Extract<HostCommand, { mode: "skills-inventory" }> {
  const c: Extract<HostCommand, { mode: "skills-inventory" }> = { mode: "skills-inventory", dirs: [], compare: [] };
  let comparing = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--skills-inventory") continue;
    if (a === "--compare") comparing = true;
    else if (a === "--dir") c.dirs.push(value());
    else if (a === "--host") c.host = value();
    else if (a.startsWith("--")) throw new Error(`unknown flag ${a}`);
    else if (comparing) c.compare.push(a);
    else throw new Error(`unexpected argument ${a}`);
  }
  if (comparing && (c.dirs.length || c.host)) throw new Error("--compare takes only report files");
  if (comparing && !c.compare.length) throw new Error("--compare needs report files");
  return c;
}

/** `host --skills-inventory`: prints the report, or with --compare the drift (exit 1 when a report is unreadable). Reads files only. */
export async function skillsInventoryMain(c: Extract<HostCommand, { mode: "skills-inventory" }>, deps: { fs: SkillsFs; read?: (file: string) => string | undefined; hostname?: string; home?: string; out?: (line: string) => void }): Promise<number> {
  const out = deps.out ?? ((x: string) => console.log(x));
  if (c.compare.length) {
    const r = pluginDrift(c.compare.map((f) => ({ name: f, text: deps.read?.(f) ?? "" })), "skills");
    for (const l of r.lines) out(l);
    return r.rc;
  }
  const home = deps.home ?? homedir();
  const lines = await skillsLines(deps.fs, { host: c.host ?? (deps.hostname ?? hostname()).split(".")[0]!, dirs: c.dirs.length ? c.dirs : [join(home, ".claude", "skills"), join(home, ".codex", "skills"), join(home, ".agents", "skills")] });
  for (const l of lines) out(l);
  return 0;
}

/** `host --plugin-inventory`: prints the report, or with --compare the drift (exit 1 when a report is unreadable). Reads files only. */
export async function pluginInventoryMain(c: Extract<HostCommand, { mode: "plugin-inventory" }>, deps: { fs: InvFs; read?: (file: string) => string | undefined; hostname?: string; home?: string; out?: (line: string) => void }): Promise<number> {
  const out = deps.out ?? ((x: string) => console.log(x));
  if (c.compare.length) {
    const reports = c.compare.map((f) => ({ name: f, text: deps.read?.(f) ?? "" }));
    const r = pluginDrift(reports);
    for (const l of r.lines) out(l);
    return r.rc;
  }
  const home = deps.home ?? homedir();
  const none = !c.claude.length && !c.codex.length;
  const lines = await inventoryLines(deps.fs, {
    host: c.host ?? (deps.hostname ?? hostname()).split(".")[0]!,
    claude: none ? [join(home, ".claude")] : c.claude,
    codex: none ? [join(home, ".codex")] : c.codex,
    ownOwners: c.ownOwners,
  });
  for (const l of lines) out(l);
  return 0;
}

/** `host --sweep-read`: prints the reader's lines; a host, folder or version that is not plain exits 2 with nothing run. */
export async function sweepReadMain(c: Extract<HostCommand, { mode: "sweep-read" }>, deps: { exec: Exec; out?: (line: string) => void }): Promise<number> {
  let lines: string[];
  try {
    lines = await sweepReadLines(deps.exec, c.hosts, c.state, c.version);
  } catch (e) {
    console.error(`--sweep-read: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  for (const l of lines) (deps.out ?? ((x: string) => console.log(x)))(l);
  return 0;
}

/** `host --readiness`: the latest-readiness report (readiness.ts). Prints it; upgrades nothing and writes only the freshness record under the state folder (its dry run's brew update, skipped while a live apply is running its brew work, refreshes Homebrew's tap metadata). */
export async function readinessMain(c: Extract<HostCommand, { mode: "readiness" }>, deps: { exec: Exec; fs: ApplyFs; now?: Date; out?: (line: string) => void }): Promise<number> {
  const r = await readiness(loadConfig(c), deps.exec, deps.fs, { ...(deps.now ? { now: deps.now } : {}) });
  for (const l of r.lines) (deps.out ?? ((x: string) => console.log(x)))(l);
  return r.rc;
}

/** `host --outcome-count`: this host's weekly outcome numbers (outcome.ts). Prints them; writes nothing. */
export async function outcomeMain(c: Extract<HostCommand, { mode: "outcome" }>, deps: { fs: ApplyFs; exec: Exec; now?: Date; out?: (line: string) => void }): Promise<number> {
  const cfg = loadConfig(c);
  // The sweep splits the line on spaces: a host name that breaks that is refused before anything prints.
  if (!HOST_OK.test(cfg.host)) {
    console.error(maskSecrets(`--outcome-count: the host name ${JSON.stringify(cfg.host.slice(0, 64))} must be 1 to 64 letters, digits, "_", "." or "-" (pass --host NAME)`));
    return 2;
  }
  let previous: Read | undefined;
  if (c.previous !== undefined) {
    try {
      const t = await deps.fs.readFile(c.previous);
      previous = t === undefined ? { why: "is missing or unreadable" } : { text: t };
    } catch {
      previous = { why: "is unreadable" };
    }
  }
  const lines = await outcomeLines({ fs: deps.fs, exec: deps.exec, stateDir: cfg.stateDir, host: cfg.host, now: deps.now ?? new Date(), appRoot: appRoot(), ...(previous ? { previous } : {}) });
  for (const l of lines) (deps.out ?? ((x: string) => console.log(x)))(l);
  return 0;
}

/** `host --cruft-count`: the read-only count of ownerless pins, tool-made backups and unadopted wrappers on this host (cruft.ts). Prints it; writes and deletes nothing. */
export async function cruftMain(c: Extract<HostCommand, { mode: "cruft" }>, deps: { fs: ApplyFs; out?: (line: string) => void }): Promise<number> {
  const cfg = loadConfig(c, true);
  const ownerlessConfigValues = (cfg.policyNotes ?? []).flatMap((n) => {
    const m = new RegExp(`^${POLICY_NOTE_PREFIX}(pinRoots|caskExclude) ("(?:[^"\\\\]|\\\\.)*") has no owner`).exec(n);
    return m ? [`config ${m[1]} ${JSON.parse(m[2]!) as string}`] : [];
  });
  const c2 = await cruftCount({ fs: deps.fs, configDir: dirname(resolve(c.config)), pinRoots: cfg.pinRoots, ownerlessConfigValues, ...(cfg.adoptedScriptsDir ? { adoptedScriptsDir: cfg.adoptedScriptsDir } : {}), ...(cfg.cruftBackupPrefixes ? { backupPrefixes: cfg.cruftBackupPrefixes } : {}) });
  for (const l of cruftLines(c2)) (deps.out ?? ((x: string) => console.log(x)))(l);
  return 0;
}

const MODELS_USAGE = "usage: oupdate models install|update <org>/<model> [--config FILE] [--dir DIR] [--dry-run]";

/** `oupdate models install` and `update`: one model from the hub into a models folder (apply/model-install.ts). 0 done (or listed, with --dry-run), 1 not done, 2 the command or the config does not say what to do. */
export async function modelsMain(argv: string[], d: InstallDeps, env: Record<string, string | undefined> = process.env): Promise<number> {
  const [verb, repo, ...rest] = argv;
  const flags = new Map<string, string>();
  let dryRun = false;
  let bad = (verb !== "install" && verb !== "update") || !repo || repo.startsWith("--");
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    const v = rest[i + 1];
    if (a === "--dry-run") dryRun = true;
    else if ((a === "--config" || a === "--dir") && v !== undefined && !v.startsWith("--")) flags.set(a, v), i++;
    else bad = true;
  }
  if (bad) {
    d.out(MODELS_USAGE);
    return 2;
  }
  const config = flags.get("--config") ?? defaultConfigPath();
  let dir = flags.get("--dir");
  let token: string | undefined;
  let check: string[] | undefined;
  // --dir alone is enough where there is no config: a config that was named, or is there, is still read for the token.
  if (flags.has("--config") || !dir || existsSync(config)) {
    const models = loadConfig({ config }).models;
    check = models?.check;
    if (!dir) {
      if (models?.dirs.length !== 1) {
        d.out(`${config} names ${models?.dirs.length ?? 0} models folders (apply.models.dirs): say which with --dir`);
        return 2;
      }
      dir = models.dirs[0]!.replace(/^~(?=\/)/, homedir());
    }
    if (models && (models.apiKeyEnv || models.apiKeyKeychain || models.apiKeyFile)) {
      const key = readApiKey(models, { env });
      if (key.problem) d.out(`hub token not used: ${key.problem}`);
      token = key.key;
    }
  }
  const args = { repo: repo!, dir: resolve(dir), dryRun, ...(token ? { token } : {}) };
  return verb === "install" ? installModel(args, d) : updateModel({ ...args, ...(check ? { check } : {}) }, d);
}

/** `oupdate firewall-grant [--config FILE] [--user NAME]` arguments. */
export function parseFirewallGrantArgs(argv: string[]): { config: string; user: string } {
  let config: string | undefined;
  let user: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const v = argv[i + 1];
    if (a !== "--config" && a !== "--user") throw new Error(`unknown flag ${a}`);
    if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
    i++;
    if (a === "--config") config = v;
    else user = v;
  }
  return { config: config ?? defaultConfigPath(), user: user ?? userInfo().username };
}

/**
 * `oupdate firewall-grant`: prints the files the firewall-allow step's root helper needs, from the
 * config's firewallAllow and the live brew prefix. Reads and prints only; writes nothing, needs no root.
 */
export async function firewallGrantMain(argv: string[], deps: { exec: Exec; helperPath?: string; platform?: string; out?: (text: string) => void }): Promise<number> {
  const c = parseFirewallGrantArgs(argv);
  if ((deps.platform ?? process.platform) !== "darwin") throw new Error("firewall-grant is for macOS: the application firewall is a macOS feature");
  const cfg = loadConfig(c);
  if (!cfg.firewallAllow.length) throw new Error(`${c.config} has no apply.firewallAllow entries: nothing to grant`);
  const helper = readFileSync(deps.helperPath ?? join(import.meta.dir, "..", "..", "scripts", "fw-allow"), "utf8");
  const files = grantFiles(cfg.firewallAllow, { user: c.user, prefix: await brewPrefix(deps.exec, cfg.brew), helper });
  (deps.out ?? ((t: string) => process.stdout.write(t)))(renderGrant(files));
  return 0;
}

/**
 * `oupdate os-update-grant [--config FILE] [--user NAME]`: prints the files the OS-update step's privileged helper needs (the allow-list of labels, the helper,
 * the sudoers file with its exact commands, the install script). The labels are the config's osUpdate.allowLabels and the labels of its go-aheads. Reads and prints only.
 */
export async function osUpdateGrantMain(argv: string[], deps: { helperPath?: string; out?: (text: string) => void }): Promise<number> {
  const c = parseFirewallGrantArgs(argv);
  const cfg = loadConfig(c);
  const user = argv.includes("--user") ? c.user : cfg.osUpdate.authrestartUser || c.user;
  const labels = [...cfg.osUpdate.allowLabels, ...cfg.osUpdate.go.flatMap((g) => g.labels)];
  if (!cfg.osUpdate.volumeOwner) throw new Error(`${c.config} has no apply.osUpdate.volumeOwner: name the account that owns the boot volume (the install is authenticated as it)`);
  const helper = readFileSync(deps.helperPath ?? join(import.meta.dir, "..", "..", "scripts", "os-update"), "utf8");
  (deps.out ?? ((t: string) => process.stdout.write(t)))(renderGrant(osGrantFiles(labels, { user, owner: cfg.osUpdate.volumeOwner, helper })));
  return 0;
}

/** A config or policy file that cannot be read or parsed: its path is one the user set and needs, so it is printed whole. */
export class ConfigReadError extends Error {}

/** A mistake in what a config or policy file says: the printed line is all the user gets, so it is masked but not cut. */
export class ConfigMistake extends Error {}
const mistake = <T>(read: () => T): T => {
  try {
    return read();
  } catch (e) {
    throw new ConfigMistake(e instanceof Error ? e.message : String(e));
  }
};

function loadConfig(c: { config: string; host?: string }, usePolicy = false): ApplyConfig {
  let text: string;
  try {
    text = readFileSync(c.config, "utf8");
  } catch {
    throw new ConfigReadError(`cannot read config ${c.config}`);
  }
  const parsed = mistake(() => parseApplyConfig(text, c.host ?? hostname().split(".")[0]!));
  // Only the apply run reads the policy: a broken one must not stop readiness, the gatekeeper or the stale-owner waiter.
  if (!usePolicy) return c.host ? { ...parsed, host: c.host } : parsed;
  // The policy file: a named one must read; the default beside the config is optional (none: every plain value is ownerless).
  const policyPath = parsed.policyFile ?? `${dirname(c.config)}/${DEFAULT_POLICY_NAME}`;
  let policyText: string | undefined;
  try {
    policyText = readFileSync(policyPath, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" || parsed.policyFile) throw new ConfigReadError(`cannot read policy file ${policyPath}`);
  }
  // A file that is not JSON is one to mend, so its path is printed whole too.
  if (policyText !== undefined) try { JSON.parse(policyText); } catch { throw new ConfigReadError(`${policyPath} is not valid JSON`); }
  const { cfg, notes } = mistake(() => applyPolicy(parsed, policyText === undefined ? undefined : parsePolicy(policyText, policyPath), basename(policyPath)));
  return { ...cfg, ...(c.host ? { host: c.host } : {}), policyNotes: notes };
}

/**
 * The command that starts the owner restart waiter: bun by its stable link (a Cellar keg path is
 * deleted by the next bun upgrade, the very thing the waiter restarts jobs off), this CLI (by its stable opt path when it runs from a Homebrew keg), the config.
 */
export function ownerWaiterArgv(config: string, execPath: string = process.execPath, main: string = Bun.main, exists: (p: string) => boolean = existsSync): string[] {
  const i = execPath.indexOf("/Cellar/");
  const bun = i < 0 ? execPath : join(execPath.slice(0, i) || "/", "bin", basename(execPath));
  // The cli.ts of a Homebrew keg goes by its stable opt path too: the keg directory is deleted after an upgrade, a waiter that outlives one must not be started from it.
  // Only when that path is there: a keg whose opt link is missing keeps the path it runs from, so the waiter does not die at start where nobody sees it.
  const stable = stableKegPath(main);
  return [bun, stable !== main && exists(stable) ? stable : main, "host", "--stale-owners-waiter", "--config", resolve(config)];
}

/** `host --stale-owners-waiter`: works the owner restart queue of the config's stateDir. Returns the rc. */
export async function ownerWaiterMain(c: Extract<HostCommand, { mode: "owner-waiter" }>, deps: { exec: Exec; out?: (line: string) => void }): Promise<number> {
  const cfg = loadConfig(c);
  const out = deps.out ?? ((l: string) => console.error(l));
  const p2 = (n: number) => String(n).padStart(2, "0");
  const stamp = () => {
    const d = new Date();
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  };
  return runOwnerWaiter(
    {
      exec: deps.exec,
      readFile: realFs.readFile,
      writeFile: realFs.writeFile,
      remove: realFs.remove,
      appendFile: realFs.appendFile,
      listDir: realFs.listDir,
      isDir: realFs.isDir,
      now: () => Date.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      takeLock: realTakeLock,
      releaseLock: realReleaseLock,
      httpStatus: realHttpStatus,
      exists: realFs.exists,
      spawnDetached: realFs.spawnDetached,
      log: (l) => out(`${stamp()} owner waiter ${cfg.host}: ${l}`),
    },
    { dir: ownerDir(cfg.stateDir), lsof: cfg.lsof, staleOwners: cfg.staleOwners ?? [], ...(cfg.restartHelper ? { restartHelper: helperOption(cfg.restartHelper), detachedLog: join(cfg.stateDir, "restart.log") } : {}), ...(cfg.tailscaleBusyCheck ? { busyGate: cfg.tailscaleBusyCheck } : {}), ...(cfg.tailscaleRootCopy ? { leaveAlone: (q) => (leavesQueuedTailscaleAlone(cfg, q) ? queuedLeftAloneText(q.label) : undefined) } : {}) },
  );
}

/** A log file name may carry {date}: the run's local date as YYYYMMDD (one file per day). */
export function logPath(template: string, now: Date): string {
  const d = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
  return template.replaceAll("{date}", d);
}

/** Whether the run handles SIGHUP: `handleHup` when given, else when stdin is a terminal and SIGHUP was not ignored at the start. */
export function handlesHup(deps: { handleHup?: boolean; stdinIsTTY?: boolean; hupIgnored?: boolean }): boolean {
  return deps.handleHup ?? ((deps.stdinIsTTY ?? !!process.stdin.isTTY) && !(deps.hupIgnored ?? SIGHUP_IGNORED_AT_START === true));
}

export type StopSignal = "SIGTERM" | "SIGINT" | "SIGHUP";
/** Where a signal handler is registered: the process, or a test's emitter. */
export interface SignalSource {
  on(sig: StopSignal, f: () => void): unknown;
  off(sig: StopSignal, f: () => void): unknown;
}
const SIGNAL_RC: Record<StopSignal, number> = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

export interface ApplyDeps {
  exec: Exec;
  fs: ApplyFs;
  now?: Date;
  /** The previous updater's name the run header keeps (compat.ts). */
  previousUpdater?: string;
  /** Job runner commands when the config names none (compat.ts). */
  jobRunners?: readonly string[];
  /** Each line as it is produced (default: stdout). */
  out?: (line: string) => void;
  signals?: SignalSource;
  /** Called after the stop line on a signal (default: process.exit). */
  exit?: (code: number) => void;
  /**
   * Stops the commands still running on a signal (default: killLive: SIGTERM, a 500 ms grace, then SIGKILL; nothing new starts after).
   * The default returns once the killed process groups are gone, or after KILL_WAIT_MS (3 s), so the stop tasks run after them.
   */
  stopLive?: () => Promise<void> | void;
  /**
   * Handle SIGHUP (default: only when stdin is a terminal and SIGHUP was not ignored when the process started). Under launchd stdin is not a terminal; under nohup it can be one (macOS nohup leaves
   * stdin alone), but nohup ignores SIGHUP, and handling it would turn that ignore into a stop. In both a hangup keeps its default (or nohup's ignore) instead of stopping the run.
   */
  handleHup?: boolean;
  /** Whether stdin is a terminal (default: process.stdin.isTTY); decides the SIGHUP default. */
  stdinIsTTY?: boolean;
  /** Whether SIGHUP was ignored at the start (default: read from the OS at load, src/sighup.ts; unknown counts as not ignored). */
  hupIgnored?: boolean;
  /**
   * The process, watched from the run's start to its own end (the CLI passes it): an error nothing caught, or an exit with a code the run did not give, is
   * named in one last "oupdate: exit <code>: ..." line. Absent: only the run's own result is named.
   */
  proc?: {
    on(event: "exit", f: (code: number) => void): unknown;
    on(event: "uncaughtException" | "unhandledRejection", f: (e: unknown) => void): unknown;
    exit(code: number): unknown;
  };
  /** The folder of the status file (apply/status.ts); absent: none is written. */
  statusDir?: string;
  /** Where the stack of an error nothing caught goes (default: stderr). */
  err?: (l: string) => void;
}

/**
 * The log file a command writes. Only a real run writes the dated file the shadow report and a
 * log reader read; a dry run and a Gatekeeper one-off write a "dry-run-" / "gatekeeper-" file beside it,
 * which neither reads.
 */
export function logFileFor(c: Extract<HostCommand, { mode: "apply" | "gatekeeper" }>, file: string): string {
  if (c.mode === "apply" && !c.dryRun) return file;
  return join(dirname(file), `${c.mode === "apply" ? "dry-run" : "gatekeeper"}-${basename(file)}`);
}

/**
 * The digest file for a log file: the same name with ".digest.md" for its extension. It takes the
 * effective log file (logFileFor), so a dry run or one-off writes beside its own log. With a {date}
 * log template a same-day rerun writes the same log name, so its digest replaces the earlier one.
 */
export function digestPath(logFile: string): string {
  return logFile.replace(/\.[^./]*$/, "") + ".digest.md";
}

/** Terminal codes, whole: with only the escape byte gone, the rest of a code would stand before a path and hide it from noLocal. */
const CODES = /(?:\x1b\[|\x9b)[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[()*+][0-~]/g;

/**
 * A text as lines with the folders of this machine cut. A line break inside a path is taken out first (a folder name can hold one): a line that
 * ends inside a path and one that goes on with more of it are one. Each line is scrubbed, its codes and control characters removed, and scrubbed again.
 */
export function localLines(text: string): string[] {
  const joined: string[] = [];
  for (const l of text.split(/(?:\r?\n|[\u2028\u2029])+/)) {
    const last = joined.at(-1);
    if (last !== undefined && /\/[^'"`()]*$/.test(last) && /^(?!\s+at )[^'"`()/]*\//.test(l)) joined[joined.length - 1] = `${last} ${l}`;
    else joined.push(l);
  }
  return joined.map((l) => {
    const indent = /^ */.exec(l)![0];
    return indent + noLocal(stripTerminal(noLocalLine(l.slice(indent.length)).replace(CODES, "")));
  });
}

/** What a thrown value says; a plain object by its fields, not "[object Object]". */
function thrownText(e: unknown, stack = false): string {
  try {
    if (e instanceof Error) return stack && typeof e.stack === "string" ? e.stack : String(e);
    return e !== null && typeof e === "object" ? Bun.inspect(e) : String(e);
  } catch {
    return "a thrown value that cannot be shown";
  }
}

/** An error with its causes, and the errors of an AggregateError, as lines for a log: folders of this machine cut first, then each line masked and cut (failureTail). */
function errorReport(e: unknown): string[] {
  const lines: string[] = [];
  const seen = new Set<unknown>();
  const queue: { at: unknown; as: string }[] = [{ at: e, as: "" }];
  while (queue.length && seen.size < 5) {
    const { at, as } = queue.shift()!;
    if (seen.has(at)) continue;
    seen.add(at);
    const part = localLines(thrownText(at, true)).flatMap((l) => failureTail(l));
    if (as && part.length) part[0] = `${as}: ${part[0]}`;
    lines.push(...part);
    if (at instanceof AggregateError) queue.push(...at.errors.map((x) => ({ at: x, as: "one of" })));
    if (at instanceof Error && at.cause !== undefined) queue.push({ at: at.cause, as: "caused by" });
  }
  const left = new Set(queue.map((q) => q.at).filter((at) => !seen.has(at))).size;
  return [...lines.slice(0, 200), ...(left ? [`${left} more errors not shown`] : [])];
}

/**
 * Runs --apply or a Gatekeeper one-off. Each line goes out as it is made, appended to the log file
 * first, then stdout, so a run that hangs or is killed leaves its log. A real run that is stopped
 * by a signal or crashes ends with an "=== ABORTED" line, as the previous updater's exit trap did; a dry
 * run or one-off with a "=== STOPPED" line, which no reader counts as an aborted run. Returns the
 * text and the exit code.
 */
export async function applyMain(c: Extract<HostCommand, { mode: "apply" | "gatekeeper" }>, deps: ApplyDeps & { ownerWaiterArgv?: string[]; renderDigest?: (a: DigestInput) => string }): Promise<{ text: string; rc: number }> {
  const now = deps.now ?? new Date();
  const loaded = loadConfig(c, c.mode === "apply");
  const cfg = loaded.logFile ? { ...loaded, logFile: logFileFor(c, logPath(loaded.logFile, now)) } : loaded;
  const write = deps.out ?? ((l: string) => console.log(l));
  const out = (l: string) => {
    try {
      write(l);
    } catch {
      // stdout gone (a closed pipe): the log file still has the line
    }
  };
  // A schedule's second start of the day (OUP-906): after an ok run today there is no run, so no review, notice or run count.
  if (c.mode === "apply" && c.skipIfOkToday && (await okToday(deps.fs, cfg.stateDir, now))) {
    out("oupdate: skipped — today already has an ok run");
    return { text: "", rc: 0 };
  }
  const lines: string[] = [];
  let logBroken = false;
  if (cfg.logFile) {
    try {
      mkdirSync(dirname(cfg.logFile), { recursive: true });
    } catch (e) {
      logBroken = true;
      out(`WARNING: cannot create the log directory ${dirname(cfg.logFile)} (${e instanceof Error ? e.message : String(e)}) — logging to stdout only`);
    }
  }
  // Set by a signal: after the stop line nothing more is logged, and the signal's exit code wins.
  let stopCode: number | undefined;
  let stopDone: Promise<void> | undefined;
  // Every line of the run goes through here, to the log file, to the digest and to the screen. A WARNING line carries an error's text, so it is masked here; any other line of the run is composed from package data and is written as it is (OUP-856).
  const emit = (raw: string, force = false) => {
    if (stopCode !== undefined && !force) return;
    const l = /^\s*WARNING\b/.test(raw) ? maskSecrets(raw, true) : raw;
    lines.push(l);
    if (cfg.logFile && !logBroken) {
      try {
        appendFileSync(cfg.logFile, `${l}\n`);
      } catch (e) {
        logBroken = true;
        out(`WARNING: could not append to ${cfg.logFile} (${e instanceof Error ? e.message : String(e)})`);
      }
    }
    out(l);
  };
  // The last line of a non-zero end. `given` is the code the run returned, once it has; `said` the code already named.
  let given: number | undefined;
  let said: number | undefined;
  const sayExit = (code: number, why: string) => {
    said = code;
    emit(`oupdate: exit ${code}: ${why}`, true);
  };
  const err = deps.err ?? ((l: string) => console.error(l));
  const uncaught = (e: unknown) => {
    const text = thrownText(e);
    // A plain object is shown on several lines: all of them are its name.
    // A message that starts with a line break leaves only the name on the first line: the next one is its text.
    const all = localLines(text);
    const first = !(e instanceof Error) ? all.join(" ") : /^\w*Error: *$/.test(all[0]!) && all[1] ? `${all[0]!.trim()} ${all[1].trim()}` : all[0]!;
    sayExit(1, `an error nothing caught: ${failureTail(first).join(" ").slice(0, 300)}`);
    // What Bun's own report would have shown: the stack, every line of the message and each cause.
    for (const l of errorReport(e)) {
      if (cfg.logFile && !logBroken) {
        try {
          appendFileSync(cfg.logFile, `${l}\n`);
        } catch {
          logBroken = true;
        }
      }
      try {
        err(l);
      } catch {
        // stderr gone: the log file still has the line
      }
    }
    // The run's own end is never reached from here.
    if (real && deps.statusDir) markStatus(deps.statusDir, "idle", cfg.host);
    deps.proc!.exit(1);
  };
  deps.proc?.on("uncaughtException", uncaught);
  deps.proc?.on("unhandledRejection", uncaught);
  deps.proc?.on("exit", (code) => {
    // A stop by a signal has its own line.
    if (code !== 0 && code !== said && stopCode === undefined) sayExit(code, `the process ended with this code after the run gave ${given ?? "no result"}`);
  });
  const real = c.mode === "apply" && !c.dryRun;
  const label = c.mode === "apply" ? (c.dryRun ? "oupdate dry run" : `oupdate-${deps.previousUpdater ?? DEFAULT_COMPAT.previousUpdater}`) : `oupdate --gatekeeper-${c.action}`;
  const stopped = (why: string) =>
    emit(real ? `=== ABORTED: ${label} on ${cfg.host} ${why} — this run did NOT complete ===` : `=== STOPPED: ${label} on ${cfg.host} ${why} — not a run, nothing more was done ===`, true);
  const signals = deps.signals ?? process;
  const handleHup = handlesHup(deps);
  const sigs: StopSignal[] = handleHup ? ["SIGTERM", "SIGINT", "SIGHUP"] : ["SIGTERM", "SIGINT"];
  const handlers = sigs.map((sig) => {
    const f = () => {
      if (stopCode !== undefined) return;
      stopped(`got ${sig}`);
      stopCode = SIGNAL_RC[sig];
      const code = stopCode;
      stopDone = (async () => {
        try {
          await (deps.stopLive ?? (() => killLive()))();
          // What must still happen before the exit (a release check's after): awaited, logged.
          await runStopTasks((l) => emit(l, true));
        } finally {
          (deps.exit ?? ((c: number) => process.exit(c)))(code);
        }
      })();
    };
    signals.on(sig, f);
    return [sig, f] as const;
  });
  // A run that ends while the stop is under way returns the signal's code, after the stop.
  const settle = async (rc: number) => {
    if (stopCode === undefined) return rc;
    await stopDone;
    return stopCode;
  };
  try {
    if (c.mode === "gatekeeper") {
      mkdirSync(cfg.stateDir, { recursive: true });
      const g = await gatekeeperAction(cfg, deps.exec, c.action, c.cask);
      for (const l of g.lines) emit(l);
      given = await settle(g.rc);
      // The action says why in its own lines, not always in the last one (an approval ends with the files still held): that line is named again.
      const why = g.lines.find((l) => /quarantine kept|kept quarantined/.test(l)) ?? g.lines.find((l) => /nothing|could not be read|cannot read|left alone|restored quarantine on 0 /.test(l));
      if (given !== 0 && stopCode === undefined) sayExit(given, noLocalLine(why ?? "").trim().slice(0, 300) || `nothing was ${c.action === "approve" ? "released" : "restored"} for ${c.cask}`);
      return { text: lines.join("\n"), rc: given };
    }
    if (!c.dryRun) mkdirSync(cfg.stateDir, { recursive: true });
    // config.json's mtime before the run: the backup cleanup is skipped if it changed meanwhile.
    const cfgMtimeBefore = await deps.fs.mtimeMs?.(c.config);
    const r = await applyHost(cfg, deps.exec, deps.fs, { dryRun: c.dryRun, now, reloadOsUpdate: async () => loadConfig(c, true).osUpdate, onLine: (l) => emit(l), isStopping: () => stopCode !== undefined, cliRc: () => stopCode ?? (logBroken ? 1 : undefined), ownerWaiterArgv: deps.ownerWaiterArgv ?? ownerWaiterArgv(c.config), ...(deps.statusDir ? { statusDir: deps.statusDir } : {}), ...(deps.previousUpdater ? { previousUpdater: deps.previousUpdater } : {}), ...(deps.jobRunners ? { jobRunners: deps.jobRunners } : {}) });
    // The end-of-run notice is logged after the summary block: emitted by applyHost already.
    // The policy check's warnings, after the summary (the digest reads only the run block above it).
    for (const l of cfg.policyNotes ?? []) emit(l);
    // After a clean run: oUpdate's own old config backups go (a dry run only lists them). Never fails the run.
    // Not after a stop (a signal ends the log) or with a broken log (a deletion nobody can read back).
    if (r.rc === 0 && stopCode === undefined && !logBroken) {
      try {
        // The age reference is <dir>/config.json: only a run read from a file of that name cleans (a --config named like a backup never does).
        if (basename(c.config) !== "config.json") emit(`config backup: cleanup skipped — --config is ${basename(c.config)}, not config.json`);
        else for (const l of await cleanOldBackups(dirname(c.config), deps.fs, c.dryRun, cfgMtimeBefore)) emit(l);
      } catch (e) {
        emit(`WARNING: config backup: cleanup skipped (${e instanceof Error ? e.message : String(e)})`);
      }
    }
    // The digest is for a person: printed and written beside the log, never added to the log a reader parses.
    // Building, printing or writing it never aborts a finished run: a failure is a warning, the rc stands.
    try {
      const digest = (deps.renderDigest ?? renderDigest)({ host: cfg.host, date: localDate(now), log: lines.join("\n") });
      out("");
      for (const l of digest.trimEnd().split("\n")) out(l);
      if (cfg.logFile && !logBroken) {
        try {
          writeFileSync(digestPath(cfg.logFile), digest);
        } catch (e) {
          out(`WARNING: could not write the digest (${e instanceof Error ? e.message : String(e)})`);
        }
      }
    } catch (e) {
      out(`WARNING: could not build the digest (${e instanceof Error ? e.message : String(e)})`);
    }
    given = await settle(logBroken ? 1 : r.rc);
    if (given !== 0 && stopCode === undefined) {
      const why = [logBroken ? "the log file could not be written" : "", r.rc ? (r.failed.length ? `failed: ${r.failed.join(", ").slice(0, 300)}` : "a step of the run failed") : ""].filter(Boolean).join("; ");
      sayExit(given, why);
    }
    return { text: lines.join("\n"), rc: given };
  } catch (e) {
    if (stopCode !== undefined) return { text: lines.join("\n"), rc: await settle(2) };
    stopped(`exited 2 (${failureTail(noLocalLine(e instanceof Error ? e.message : String(e))).join(" ")})`);
    said = 2; // the line above is the last one: the caller ends with 2
    throw e;
  } finally {
    for (const [sig, f] of handlers) signals.off(sig, f);
  }
}
