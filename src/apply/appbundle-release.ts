// The release sequence of an app bundle (apply.appBundles[].release, only with stageOnly). oUpdate has staged and verified a copy beside the app; with this block it
// also does the swap: asks for the turn (before), swaps, restarts, proves the new version (command), and puts the old one back when the proof is not good.
//
// The sequence is one record, <stateDir>/appbundle/<name>/release.json, written whole (temp name, then rename) BEFORE the step it names starts. Every step decides from
// what lies on disk as well as from the record, so a run that was cut off anywhere is finished by the next one and ends where an uninterrupted run would have.
//
//   before → swap → run ┬ pass → after(pass) → prune → done
//                       └ bad or not judged → back → proof ┬ pass → after(fail or not judged) → done
//                                                          └ not proven → unproven (after is NOT called; the host stays out, a person acts)
//
// The names beside the app: <app>.bak-oupdate-<from> (the old bundle), <app>.staged-oupdate-<to> (the new one), <app>.failed-oupdate-<to> (the new one after a bad proof).
import { join, posix } from "node:path";
import type { AppBundle, AppRelease } from "./appbundle.ts";
import { STOPPING_NOT_STARTED, type Exec } from "./exec.ts";
import { failureTail, oneNote, SAID_MAX } from "./failure-tail.ts";
import { commandEnd, HOOK_VARS, NOT_NOW_RC, runHookArgv } from "./release-checks.ts";

export type RelStep = "before" | "swap" | "run" | "back" | "proof" | "after" | "prune" | "unproven";
type Result = "pass" | "fail" | "none" | "unjudged";
const STEPS: readonly RelStep[] = ["before", "swap", "run", "back", "proof", "after", "prune", "unproven"];

/** The record of one release in progress. */
export interface RelRecord {
  v: 1;
  entry: string;
  app: string;
  from: string;
  to: string;
  backup: string;
  staged: string;
  failed: string;
  /** The step that is running or about to run. */
  step: RelStep;
  /** The attempts of restart and command on the new version that were started (counted before each starts). */
  attempts: number;
  /**
   * The restart of the new version was started and no restart of the old one has worked since: the process that serves may still run the new version, whatever
   * lies on the disk. It is written in the same record write as the attempt count and is never taken back by a stop; only a restart of the old version that worked clears it.
   */
  served?: boolean;
  /**
   * The old version was restarted (the mark is cleared) and its own command has not passed yet: the next run proves it before anything else, and no after(none) is called
   * at an early step before that. Written with the cleared mark, removed when the old command passes.
   */
  oldProof?: "owed";
  /** What the new version's proof said, once it has: pass, bad (a hold is written) or unjudged (exit 75: no hold). */
  verdict?: "pass" | "bad" | "unjudged";
  why?: string;
  /** The old version's proof after a bad or unjudged verdict: pass or not proven. */
  restored?: "pass" | "notproven";
  /** after has not run yet, and the result it will be given. */
  afterOwed: boolean;
  result?: Result;
  /** Not-judged tries of this version before this release (so a cut-off rerun counts once). */
  base?: number;
  /** The proofs of the old version that were started and have not passed (counted before each, a stop gives none back). */
  oldTries?: number;
  /** A stop at step run gave the turn back (after with none): the next run asks before again, ahead of any restart. */
  turnBack?: boolean;
  /** A stop called after with none and it ran: the host is in service until before is asked again. */
  turnGiven?: boolean;
}

export interface RelDeps {
  b: AppBundle & { release: AppRelease };
  exec: Exec;
  read(path: string): Promise<string | undefined>;
  write(path: string, text: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  lstat(path: string): Promise<"dir" | "link" | "file" | "none">;
  /** The CFBundleShortVersionString of the bundle at the path, read now; "" when it cannot be read. */
  version(app: string, force?: boolean): Promise<string>;
  /** Removes a copy beside the app by the lane's own rules (touchable, renamed first). */
  removeCopy(path: string, why: string): Promise<boolean>;
  /** Records that this version's failed copy was told, so the lane's next listing does not tell it again: the sequence tells a bad proof's moving aside itself, and a bad copy it moves aside is not a new check failure the person must hear about twice (OUP-742). */
  markFailed?: (ver: string) => Promise<void>;
  /** The <app>.bak-oupdate-<version> directories beside the app, or undefined when the listing was not made. */
  backups(): Promise<{ path: string; ver: string }[] | undefined>;
  host: string;
  logFile?: string;
  stateDir: string;
  dryRun: boolean;
  notify(text: string): Promise<boolean>;
  say(line: string): void;
  log: string[];
  isStopping(): boolean;
  /** Registers work a stop must still finish; returns its removal. */
  onStop?(f: (lg: (line: string) => void) => Promise<void>): () => void;
  newer(a: string, b: string): boolean;
  now(): number;
}

/** The longest an unjudged version waits before it is asked again, and how many tries it gets. */
export const UNJUDGED_WAIT_MS = 20 * 3600_000;
export const UNJUDGED_TRIES = 3;
const OLD_CUT = "the proof was cut off or stopped three times";

export type RelOut = { kind: "continue" } | { kind: "result"; status: "upgraded" | "failed" | "held" | "unchecked" | "current"; note: string };

export const releaseDir = (stateDir: string, name: string) => join(stateDir, "appbundle", name);
/** A name as the folder it writes: no doubled and no trailing slash. */
export const entryKey = (name: string) => posix.normalize(name).replace(/\/+$/, "");
export const recordPath = (stateDir: string, name: string) => join(releaseDir(stateDir, name), "release.json");
export const holdFile = (stateDir: string, name: string) => join(releaseDir(stateDir, name), "release-hold.json");
const unjudgedFile = (stateDir: string, name: string) => join(releaseDir(stateDir, name), "release-unjudged.json");
const noticedFile = (stateDir: string, name: string) => join(releaseDir(stateDir, name), "release-noticed.txt");
const owedFile = (stateDir: string, name: string) => join(releaseDir(stateDir, name), "release-owed.json");
const BAK = (app: string, v: string) => `${app}.bak-oupdate-${v}`;

/** The version a person's host holds back: the new version's proof said no. */
export async function readHold(d: Pick<RelDeps, "read" | "stateDir" | "b">): Promise<{ version: string; why: string } | undefined> {
  let t: string | undefined;
  try {
    t = await d.read(holdFile(d.stateDir, d.b.name));
  } catch {
    // A hold that cannot be read (anything but "not there") holds the version: a failed version is not tried again for want of a read.
    return { version: "", why: "the hold file could not be read" };
  }
  if (t === undefined) return undefined;
  try {
    const j = JSON.parse(t) as { version?: unknown; why?: unknown };
    if (typeof j.version === "string") return { version: j.version, why: typeof j.why === "string" ? j.why : "" };
  } catch {
    /* an unreadable hold is read as one that holds nothing it can name: the record is the person's to look at */
  }
  return { version: "", why: "the hold file could not be read" };
}

/** A record read from its text, or undefined when the text is not a record of this lane. */
export function parseRecord(text: string): RelRecord | undefined {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof j !== "object" || j === null || Array.isArray(j)) return undefined;
  const r = j as Record<string, unknown>;
  const s = (k: string) => typeof r[k] === "string" && (r[k] as string) !== "";
  if (r.v !== 1 || !["entry", "app", "from", "to", "backup", "staged", "failed"].every(s)) return undefined;
  if (typeof r.step !== "string" || !STEPS.includes(r.step as RelStep)) return undefined;
  if (typeof r.attempts !== "number" || !Number.isInteger(r.attempts) || r.attempts < 0) return undefined;
  if (typeof r.afterOwed !== "boolean") return undefined;
  if (r.oldTries !== undefined && !(typeof r.oldTries === "number" && Number.isInteger(r.oldTries) && r.oldTries >= 0)) return undefined;
  if (r.verdict !== undefined && !["pass", "bad", "unjudged"].includes(r.verdict as string)) return undefined;
  if (r.oldProof !== undefined && r.oldProof !== "owed") return undefined;
  if (r.restored !== undefined && !["pass", "notproven"].includes(r.restored as string)) return undefined;
  if (r.result !== undefined && !["pass", "fail", "none", "unjudged"].includes(r.result as string)) return undefined;
  return r as unknown as RelRecord;
}

const killedByStop = (r: { err: string }, d: Pick<RelDeps, "isStopping">) => d.isStopping() || r.err.includes(STOPPING_NOT_STARTED);

/**
 * The one question every notice and every settling asks: may the process that serves still run the new version? The debt mark is set (the new version's restart was
 * started and no restart of the old one worked since), the version was not judged good (a pass clears the debt too), and it was not proven in this run.
 */
export function mayStillRunNew(rec: RelRecord, provenTo?: string): boolean {
  return rec.served === true && rec.verdict !== "pass" && provenTo !== rec.to;
}

/** The whole of one entry's release: a fresh one (from the verified staged copy) or the open one the record names. */
export class Release {
  private rec?: RelRecord;
  private stopOff?: () => void;
  /** The version whose proof passed in this run: it is the one live version that needs no rescue. */
  private provenTo?: string;
  /** The stop work, once: the stop task (after killLive has ended) or, with no stop task registered, the entry's own return does it. */
  private stopRan?: Promise<void>;
  /** Settles when the stop work has ended: an entry that returns during a stop waits for it and starts nothing itself. */
  private stopEnded!: () => void;
  private readonly stopEndedP: Promise<void> = new Promise((r) => (this.stopEnded = r));
  constructor(private readonly d: RelDeps) {}

  /** What a failed proof of the old version means for the host: out of service only when a before took it out. */
  private hostWords(): string {
    if ((this.rec ?? this.closedRec)?.turnGiven) return "the host was given back at a stop (after with none), so it is in service; a person checks the old version";
    return this.d.b.release?.before ? "the host stays out until a person acts" : "oUpdate did not take the host out of service (no before is configured)";
  }
  private mayRun(rec: RelRecord | undefined = this.rec): boolean {
    return !!rec && mayStillRunNew(rec, this.provenTo);
  }
  private get name() {
    return this.d.b.name;
  }
  private get rel() {
    return this.d.b.release;
  }
  private recFile = () => recordPath(this.d.stateDir, this.name);

  /** Writes the record whole: a temp name first, renamed over the record. */
  private async save(rec: RelRecord): Promise<void> {
    const tmp = `${this.recFile()}.new`;
    await this.d.mkdir(releaseDir(this.d.stateDir, this.name));
    await this.d.write(tmp, `${JSON.stringify(rec)}\n`);
    const mv = await this.d.exec(["/bin/mv", tmp, this.recFile()], { force: true });
    if (mv.rc !== 0) throw new Error(`could not write the record (mv ended ${mv.rc})`);
    this.rec = rec;
  }
  private async close(): Promise<void> {
    this.stopOff?.();
    this.stopOff = undefined;
    await this.d.remove(this.recFile());
    this.closedRec = this.rec ?? this.closedRec;
    this.rec = undefined;
  }
  /**
   * The notices. During a run only REASONS are collected: an event (what happened; a hold says what it found when it was made; where a bundle lies now and what serves now are said by the notice, made when it is sent). The owed file holds the reasons
   * not told yet. ONE function (compose) makes the text, at the moment of sending and nowhere else, from the disk now, the record now and mayStillRunNew now, plus the
   * reasons not told yet; each fact has one sentence. One notice at most is sent at the end of an entry's work: when a reason is not told yet, or when the state part
   * differs from the one last told and the state is not good. What was told (the state part and the reasons) is written only when sending worked, and a new attempt
   * empties it. At a stop nothing is sent: the reasons are in the owed file and the next run composes its notice from what is true then.
   */
  private reasons: { text: string; short?: string; earlier: boolean }[] = [];
  private told: { state: string; reasons: string[] } = { state: "", reasons: [] };
  private loaded = false;
  /** The record of an entry that ended (its facts are still the ones a notice of this run speaks of). */
  private closedRec?: RelRecord;
  /** The restart and command of the new version were started in this run and gave no verdict. */
  private provingNew = false;
  /** The entry ended in a hold: the person acts, the record is not worked on. */
  private heldNow = false;
  /** The release block is gone from the config: no hook is run. */
  private noCommands = false;
  /** The old version was tried (its restart or proof ended in this run, worked or not): it is not tried a second time in the same run. */
  private oldTried = false;

  private untold = () => this.reasons.filter((r) => !this.told.reasons.includes(r.text));
  /** The owed reasons of earlier runs and the memory of what was told, read once. */
  private async load(): Promise<void> {
    if (this.loaded || this.d.dryRun) return;
    this.loaded = true;
    const owed = await this.d.read(owedFile(this.d.stateDir, this.name)).catch(() => undefined);
    try {
      const list = JSON.parse(owed ?? "[]") as unknown;
      if (Array.isArray(list)) for (const t of list as { text?: unknown; short?: unknown }[]) if (typeof t?.text === "string" && !this.reasons.some((r) => r.text === t.text)) this.reasons.push({ text: t.text, ...(typeof t.short === "string" ? { short: t.short } : {}), earlier: true });
    } catch {
      /* an owed file that cannot be read owes nothing */
    }
    try {
      const j = JSON.parse((await this.d.read(noticedFile(this.d.stateDir, this.name)).catch(() => undefined)) ?? "null") as { state?: unknown; reasons?: unknown } | null;
      if (j && typeof j.state === "string" && Array.isArray(j.reasons)) this.told = { state: j.state, reasons: j.reasons.filter((x): x is string => typeof x === "string") };
    } catch {
      /* a memory that cannot be read tells nothing: what is owed is told again */
    }
  }
  /** A new attempt starts: what was told is forgotten, and what happens now is told by the state it leaves. */
  private async forgetTold(): Promise<void> {
    // The reasons already told belong to the attempts before: they are not told again; what happens in the new attempt is told even when its text is the same.
    this.reasons = this.reasons.filter((r) => !this.told.reasons.includes(r.text));
    this.told = { state: "", reasons: [] };
    await this.d.remove(noticedFile(this.d.stateDir, this.name)).catch(() => {});
  }
  /** An event of this entry, owed before anything else is done (an owed file that cannot be written leaves it in memory). */
  private async reason(text: string, short?: string): Promise<void> {
    if (this.d.dryRun) return;
    await this.load();
    if (!this.reasons.some((r) => r.text === text)) this.reasons.push({ text, ...(short ? { short } : {}), earlier: false });
    await this.writeOwed();
  }
  private async writeOwed(): Promise<void> {
    const f = owedFile(this.d.stateDir, this.name);
    const list = this.untold().map((r) => ({ text: r.text, ...(r.short ? { short: r.short } : {}) }));
    if (!list.length) {
      await this.d.remove(f).catch(() => {});
      return;
    }
    await this.d.mkdir(releaseDir(this.d.stateDir, this.name)).catch(() => {});
    await this.d.write(f, `${JSON.stringify(list)}\n`).catch(() => {});
  }
  /**
   * What the person is told, made from what is true now. good: nothing is wrong with the disk or the process (a notice is then made only for a reason). The state part
   * names what is at the app path, which bundles lie where (only directories that are there), whether the new version may still run, and the step of a hold.
   */
  private async compose(): Promise<{ text: string; state: string; good: boolean } | undefined> {
    const d = this.d;
    const rec = this.rec ?? this.closedRec;
    const untold = this.untold();
    if (!rec && !untold.length) return undefined;
    const open = !!this.rec;
    let good = !this.heldNow;
    const lines: string[] = [];
    let title = this.heldNow ? "held" : "release";
    let state = this.heldNow ? "held" : "";
    if (rec) {
      const dir = async (p: string) => (await d.lstat(p).catch(() => "none")) === "dir";
      const app = await d.lstat(d.b.app).catch(() => "none");
      const cur = app === "dir" ? await d.version(d.b.app, d.isStopping()).catch(() => "") : "";
      const [bak, stg, fld] = [await dir(rec.backup), await dir(rec.staged), await dir(rec.failed)];
      const may = this.mayRun(rec);
      if (open && (app === "none" || rec.step === "unproven" || may || (cur !== rec.from && cur !== rec.to))) good = false;
      title = rec.step === "unproven" && open ? "OLD VERSION BACK BUT NOT PROVEN" : app === "none" ? "APP MISSING" : (untold.find((r) => r.short && !r.earlier)?.short ?? (good ? title : "held"));
      lines.push(app === "none" ? `The app ${d.b.app} is missing.` : cur ? `${cur} is at ${d.b.app}.` : `The version at ${d.b.app} cannot be read.`);
      if (bak) lines.push(`The old bundle ${rec.from} lies at ${rec.backup}.`);
      if (stg && cur !== rec.to) lines.push(`${rec.to} lies at ${rec.staged}.`);
      if (fld) lines.push(`${rec.to} lies at ${rec.failed}.`);
      // A person acts for a hold, for a removed block, or for a version that is neither the old nor the new one; otherwise the next run does the work.
      const person = rec.step === "unproven" || this.noCommands || (cur !== rec.from && cur !== rec.to && !(app === "none" && bak)) || (cur === rec.to && !bak);
      if (may) lines.push(`The process may still run ${rec.to}: ${rec.from} was not restarted and proven; ${person ? `a person restarts ${rec.from}${rec.step === "unproven" ? ` and removes the record` : ""}` : "the next run tries to restart it first; when that fails a person restarts and proves it"}.`);
      else if (rec.step === "unproven" && open) lines.push(`A person restarts ${rec.from} and removes the record when it is dealt with.`);
      if (rec.step === "unproven" && open) lines.push(this.hostWords());
      state = [open, app === "none" ? "missing" : cur || "unreadable", bak, stg, fld, may, rec.step, rec.from, rec.to, this.heldNow].join("|");
    }
    if (!rec) {
      title = untold.find((r) => r.short)?.short ?? title;
      // With no record the notice still says what lies at the app path now (read from the disk), so a reason of an earlier run is not read as the present.
      const app = await d.lstat(d.b.app).catch(() => "none");
      const cur = app === "dir" ? await d.version(d.b.app, d.isStopping()).catch(() => "") : "";
      lines.push(app === "none" ? `The app ${d.b.app} is missing.` : cur ? `${cur} is at ${d.b.app}.` : `The version at ${d.b.app} cannot be read.`);
      state = `none|${app === "none" ? "missing" : cur || "unreadable"}`;
    }
    for (const r of untold) lines.push(`${r.earlier ? "In an earlier run: " : ""}${r.text}`);
    return { text: `⚠️ <b>${d.host} app bundle release — ${this.name}: ${title}</b>\n${lines.join("\n")}\nLog: ${d.logFile ?? "-"}`, state, good };
  }
  /**
   * The mark that the process may still run the new version is cleared by a restart of the old version that exited 0 (in memory first, the write as well as it can be);
   * a pass clears it by its own plain save. With
   * oldProof the old version's own proof (its command) is still owed: that field is written with the cleared mark and removed when the old command passes.
   */
  private async clearServed(rec: RelRecord, oldProof: boolean): Promise<void> {
    this.rec = { ...(this.rec ?? rec), served: false, ...(oldProof ? { oldProof: "owed" as const } : {}) };
    await this.save(this.rec);
  }
  /** Sends the one notice of this entry's work, when there is one to send; what could not be sent stays owed. */
  private async tell(): Promise<void> {
    if (this.d.dryRun) return;
    await this.load();
    const c = await this.compose();
    if (!c) return;
    const untold = this.untold();
    if (!untold.length && (c.good || c.state === this.told.state)) return;
    if (!(await this.d.notify(c.text))) return;
    this.told = { state: c.state, reasons: [...this.told.reasons, ...untold.map((r) => r.text)] };
    await this.d.write(noticedFile(this.d.stateDir, this.name), `${JSON.stringify(this.told)}\n`).catch(() => {});
    await this.writeOwed();
  }

  private env(rec: RelRecord, extra: Record<string, string> = {}): Record<string, string> {
    return { GATE_FORMULA: this.name, GATE_FROM: rec.from, GATE_VERSION: rec.to, ...extra };
  }
  private async run(argv: string[], vars: Record<string, string>, force = false, noOutput = false) {
    return this.d.exec(argv, { env: vars, timeoutMs: this.rel.timeoutSec * 1000, ...LOG_ONLY_OPTS, ...(force ? { force: true } : {}), ...(noOutput ? { noOutput: true } : {}) });
  }

  /** after, with the result and the version in use now (read fresh; empty when it cannot be read). true: it ran and exited 0 (or none is configured). */
  private async callAfter(rec: RelRecord, result: Result, force = false): Promise<boolean | "stopped"> {
    if (!this.rel.after) return true;
    if (!force && this.d.isStopping()) return "stopped";
    const cur = await this.d.version(this.d.b.app, force).catch(() => "");
    const vars = { ...this.env(rec), GATE_RESULT: result, GATE_CURRENT: cur };
    const lines: string[] = [];
    const out = await runHookArgv({ exec: this.d.exec, log: lines, notify: async () => {}, host: this.d.host, ...(this.d.logFile ? { logFile: this.d.logFile } : {}) }, `app bundle ${this.name}`, this.name, "after", this.rel.after, vars, this.rel.timeoutSec, { force, quiet: true });
    for (const l of lines) this.d.log.push(l);
    // An after that our own stop killed is no answer: the stop task calls it again with its own result.
    if (out !== "ok" && !force && this.d.isStopping()) return "stopped";
    return out === "ok";
  }

  /**
   * The stop duty of an entry that has taken the host out, once: an open pair of renames is finished; an unproven new version that is live is put back (the rule);
   * then, only when after is owed and an app lies at the path: with no verdict, after with none (the turn is given back, the record says so before after runs); with a
   * pass verdict whose version is in place, after with pass; with any other verdict, nothing (the old version is not proven).
   */
  private stopWork(lg: (line: string) => void): Promise<void> {
    this.stopRan ??= (async () => {
      const r0 = this.rec;
      if (!r0) return;
      // Owed before any command of the stop work runs (nothing is sent at a stop).
      if (this.mayRun(r0)) await this.reason(`the run was stopped at step ${r0.step}`).catch(() => {});
      // A proof stopped every time would be tried without end: the stops are counted, and the next run makes one not-judged try of the third.
      if (this.provingNew) await this.countStop(r0.to).catch(() => {});
      try {
        const said = await this.settleRenames(r0, true);
        if (said) lg(`  ${this.name}: stopped — ${said}`);
      } catch (e) {
        lg(`  ${this.name}: stopped — ${e instanceof Error ? e.message : "the renames could not be finished"}`);
      }
      await this.enforce("stop").catch(() => {});
      const settled = await this.settleProcess("stop").catch(() => false);
      // Nothing is sent at a stop (the real sending is refused while the run stops): the notices are in the owed file, the next run sends them.
      await this.afterStop(this.rec ?? r0, settled, lg);
    })().finally(() => this.stopEnded());
    return this.stopRan;
  }
  /** The after duty of a stop, once the disk and the process are settled (settled: the process does not run an unproven version). */
  private async afterStop(r: RelRecord, settled: boolean, lg: (line: string) => void): Promise<void> {
    if (!r.afterOwed) return;
    // With the block gone from the config no command is run and nothing is written: the stand-in release has no after, which would read as one that ran.
    if (this.noCommands) {
      lg(`  ${this.name}: stopped — the release block is gone from the config, after not called, the record keeps it owed`);
      return;
    }
    if ((await this.d.lstat(this.d.b.app).catch(() => "none")) !== "dir") {
      lg(`  ${this.name}: stopped — no app at ${this.d.b.app}, after not run`);
      return;
    }
    const cur = await this.d.version(this.d.b.app, true).catch(() => "");
    if (r.verdict === undefined) {
      // after stays owed on the record: the next run finishes the release and calls it again with its own result. The record says the turn was given back before after runs.
      if (r.step === "swap" || r.step === "run") await this.save({ ...r, turnBack: true }).catch(() => {});
      if (!settled || cur === r.to) {
        lg(`  ${this.name}: stopped — the process may still run ${r.to} or ${r.to} is in place and not proven; after not called, the next run tries to restart ${r.from} first`);
        return;
      }
      const ok = await this.callAfter(this.rec ?? r, "none", true);
      if (ok === true) await this.save({ ...(this.rec ?? r), turnGiven: true }).catch(() => {});
      lg(`  ${this.name}: stopped — after (none) ${ok === true ? "ran" : "FAILED, owed by the next run"}`);
      return;
    }
    if (r.verdict === "pass" && cur === r.to) {
      const ok = await this.callAfter(r, "pass", true);
      if (ok === true) await this.save({ ...r, afterOwed: false }).catch(() => {});
      lg(`  ${this.name}: stopped — after (pass) ${ok === true ? "ran" : "FAILED, owed by the next run"}`);
      return;
    }
    lg(`  ${this.name}: stopped — after not run here, the record keeps it owed`);
  }

  /**
   * The process half of the rule, in one place, for a stop, an error and a return alike, called right after the disk is settled. Its input is the version at the app path
   * (cur), the debt (rec.served: the new version's restart was started and no restart of the old one worked), the verdict and whether the new version is proven.
   * Every combination has a line:
   *   not served                                  -> nothing to restart (true)
   *   served, cur = to, proven (pass)             -> the process runs the proven version (true)
   *   served, cur = from, not yet tried this run  -> restart the old version (forced at a stop); worked: debt cleared (true); not: the debt stays (false)
   *   served, cur = from, restart already tried   -> notice stays (false)
   *   served, step unproven (a hold)              -> no restart, the unproven notice says what may run (false)
   *   served, cur = to, not proven                -> no restart, notice (false)
   *   served, cur unreadable or another version   -> no restart, notice (false)
   * A reason for a restart that is owed is written to the owed file before the restart (a command) starts. after(none) is called by the caller only when this says true.
   */
  private async settleProcess(how: "error" | "return" | "stop"): Promise<boolean> {
    const rec = this.rec;
    if (!rec || this.d.dryRun || !this.mayRun(rec)) return true;
    const force = how === "stop";
    const app = await this.d.lstat(this.d.b.app).catch(() => "none");
    const cur = app === "dir" ? await this.d.version(this.d.b.app, force).catch(() => "") : "";
    // A step "unproven" is a hold: the restart of the old version was tried and a person acts. An entry whose release block is gone from the config runs no command.
    if (rec.step === "unproven" || cur !== rec.from || this.oldTried || this.noCommands) return false;
    return await this.restartOld(rec, force);
  }
  /** The restart of the old version alone (no proof), by the hook's own limit; the debt is cleared on the record only when it worked. */
  private async restartOld(rec: RelRecord, force: boolean): Promise<boolean> {
    this.oldTried = true;
    const rs = await this.run(this.rel.restart, this.env(rec, { GATE_VERSION: rec.from }), force, true).catch(() => undefined);
    if (!rs || rs.rc !== 0 || rs.timedOut) return false;
    await this.clearServed(rec, false).catch(() => {});
    return true;
  }
  private armStop() {
    if (this.stopOff || !this.d.onStop || this.d.dryRun) return;
    this.stopOff = this.d.onStop((lg) => this.stopWork(lg));
  }

  /**
   * The rule of the lane, read from the disk and not from the record: at the end of every entry (a return, a throw or a stop) an unproven new version is never left
   * live while the backup is a directory. With the app missing, the backup goes back. With the new version live and not proven, the old bundle goes back in this run
   * (writing nothing before the two renames); then the hold (when the version is bad) and the record are written, if they can be; then one notice names both paths.
   * When it cannot be put back, the notice names where the old bundle lies, and it is sent again by every run until sending worked.
   */
  private async enforce(how: "error" | "return" | "stop"): Promise<void> {
    const d = this.d;
    const rec = this.rec;
    if (!rec || d.dryRun) return;
    const app = await d.lstat(d.b.app).catch(() => "none" as const);
    const bak = await d.lstat(rec.backup).catch(() => "none" as const);
    if (bak !== "dir") return;
    if (app === "none") {
      if (await this.mv(rec.backup, d.b.app, true)) await this.reason("the app was missing; the old bundle was put back", "old bundle put back");
      else await this.reason("the app was missing and the old bundle could not be put back", "stuck");
      return;
    }
    if (app !== "dir") return;
    const live = await d.version(d.b.app, true).catch(() => "");
    if (live !== rec.to) return;
    if (this.provenTo === rec.to || rec.verdict === "pass") return;
    await this.rescue(rec, how);
  }

  /** The new version is live and not proven: the old bundle goes back now. */
  private async rescue(rec: RelRecord, how: "error" | "return" | "stop"): Promise<void> {
    const d = this.d;
    // An error without a verdict is not a verdict: the version was not judged (it is tried again later, the limit of tries as for exit 75), never "bad".
    const verdict = rec.verdict ?? (how === "error" ? "unjudged" : undefined);
    const toStaged = verdict === "unjudged" || verdict === undefined;
    let aside = toStaged ? rec.staged : rec.failed;
    if ((await d.lstat(aside).catch(() => "none")) !== "none") aside = `${aside}-${d.now()}`;
    const moved = await this.mv(d.b.app, aside, true);
    // The second rename is tried once more before giving up.
    const back = moved && ((await this.mv(rec.backup, d.b.app, true)) || (await this.mv(rec.backup, d.b.app, true)));
    d.say(back ? `${rec.to} was not proven: ${rec.from} is back at ${d.b.app}, ${rec.to} is at ${aside}` : moved ? `the app ${d.b.app} is missing: ${rec.to} was moved to ${aside}, the old bundle lies at ${rec.backup}` : `${rec.to} is live and not proven; the old bundle lies at ${rec.backup}`);
    // The hold and the record, if they can be written; the renames did not wait for them.
    const next: RelRecord =
      verdict === undefined
        ? { ...rec, step: back ? "swap" : rec.step, turnBack: true, afterOwed: rec.afterOwed }
        : { ...rec, step: "back", verdict, why: rec.why ?? "the release could not be completed", afterOwed: rec.afterOwed, result: verdict === "unjudged" ? "unjudged" : "fail" };
    if (verdict === "bad") await this.writeHold(next).catch(() => {});
    await this.save(next).catch(() => {});
    // The person is told of the copy put aside by the reason below: the record keeps the next run's listing from telling it a second time (OUP-742).
    if (verdict === "bad") await d.markFailed?.(rec.to);
    // The reason is owed before any command (the restart of the old version, after) can run or the program can end; the state part is made when it is sent.
    await this.reason(
      back ? `${rec.to} was live and not proven and was moved aside; the old bundle ${rec.from} was put back from ${rec.backup}` : moved ? `${rec.to} was live and not proven and was moved aside; the old bundle could not be put back` : `${rec.to} was live and not proven; the old bundle could not be put back`,
      back ? "not proven, old bundle put back" : "stuck",
    );
  }

  /** The entry's own end: the rule is checked from the disk, a stop that came is dealt with here too, and the stop task is disarmed. */
  private async guarded(f: () => Promise<RelOut>): Promise<RelOut> {
    let out: RelOut | undefined;
    let thrown: unknown;
    let threw = false;
    try {
      out = await f();
    } catch (e) {
      threw = true;
      thrown = e;
    }
    try {
      if (this.d.isStopping()) {
        // The stop task does the stop work after killLive has ended (it would kill a command started now); the entry waits for it and starts nothing. With no stop task
        // registered, nobody else will do it.
        if (this.stopOff && this.d.onStop) await this.stopEndedP;
        else await this.stopWork((l) => this.d.say(l));
      } else {
        await this.enforce(threw ? "error" : "return");
        await this.settleProcess(threw ? "error" : "return");
      }
    } catch {
      /* the notices say what could not be done */
    }
    await this.tell().catch(() => {
      /* what could not be sent stays owed */
    });
    this.stopOff?.();
    this.stopOff = undefined;
    if (threw) throw thrown;
    return out!;
  }

  /** What the disk says: where the app, the backup, the staged copy and the failed copy are (real directories only). */
  private async disk(rec: RelRecord) {
    const k = (p: string) => this.d.lstat(p);
    return { app: await k(this.d.b.app), backup: await k(rec.backup), staged: await k(rec.staged), failed: await k(rec.failed) };
  }

  private async mv(from: string, to: string, force = false): Promise<boolean> {
    if ((await this.d.lstat(from)) !== "dir" || (await this.d.lstat(to)) !== "none") return false;
    const r = await this.d.exec(["/bin/mv", from, to], force ? { force: true } : {});
    if (r.rc === 0) return true;
    // A rename ended by a signal may have been made: the disk decides.
    return (await this.d.lstat(from)) === "none" && (await this.d.lstat(to)) === "dir";
  }

  /**
   * Finishes a swap or a going back that was cut between its two renames: the app is missing and the bundle that was to take its place (or the one that was moved
   * aside) lies at its name. The old bundle always goes back first. Returns what it did, or undefined when there was nothing to finish.
   */
  private async settleRenames(rec: RelRecord, force = false): Promise<string | undefined> {
    const k = await this.disk(rec);
    if (k.app !== "none") return undefined;
    if (k.backup === "dir") {
      if (!(await this.mv(rec.backup, this.d.b.app, force))) throw new Error(`could not put ${rec.backup} back at ${this.d.b.app}`);
      // A notice of an earlier run may have ended saying APP MISSING: the run that puts the app back is the one that tells the person it is back (OUP-894) — the log line alone left that message the last one they had.
      // The words name no "start of this run": a stop puts the app back in a run that started with the app in place (OUP-926). Past-tense, no version at the app path: the reason may sit owed
      // until a later run sends it, and a notice must not claim a bundle is somewhere the run of the notice no longer left it.
      const back = `the app was found missing; the old bundle was put back from ${rec.backup} into ${this.d.b.app}`;
      await this.reason(back).catch(() => {});
      return back;
    }
    return undefined;
  }

  /** The names of the backups that could be put back when the record cannot be read. */
  private async backupNames(): Promise<string> {
    const all = (await this.d.backups().catch(() => undefined)) ?? [];
    return all.length ? all.map((x) => x.path).join(", ") : `${this.d.b.app}.bak-oupdate-<version>`;
  }

  /** The record file's text: undefined when it is not there; a read that fails for any other reason throws. */
  private async readRecordText(): Promise<string | undefined> {
    return this.d.read(this.recFile());
  }

  /**
   * The start of a run, before anything that needs the network and before the installed bundle is read. continue: no record is open, or the open one was closed and the
   * run starts over; result: the entry is dealt with (finished, held or waiting).
   */
  open(): Promise<RelOut> {
    return this.guarded(() => this.openInner());
  }
  private async openInner(): Promise<RelOut> {
    const d = this.d;
    await this.load();
    let text: string | undefined;
    try {
      text = await this.readRecordText();
    } catch (e) {
      return this.hold("unreadable", `the release record ${this.recFile()} could not be read (${e instanceof Error ? e.message : "error"}), nothing was moved and after was not called. ${await this.whereBackups()}Fix it or remove the record`);
    }
    if (text === undefined) return { kind: "continue" };
    const rec = parseRecord(text);
    if (!rec) return this.hold("unreadable", `the release record ${this.recFile()} cannot be read or parsed, nothing was moved and after was not called. ${await this.whereBackups()}Fix or remove the record`);
    const at = `${rec.from}-${rec.to}`;
    if (rec.app !== d.b.app) return this.hold(`otherapp-${at}`, await this.otherApp(rec));
    this.rec = rec;
    if (d.dryRun) {
      d.say(`dry-run: an open release (${rec.from} → ${rec.to}, step ${rec.step}) would be finished first; nothing is moved and no command runs`);
      return { kind: "result", status: "unchecked", note: "" };
    }
    if (rec.step === "unproven") {
      if (rec.verdict === "unjudged") await this.writeHold(rec, "the old version could not be proven").catch(() => {});
      d.say(`the old version ${rec.from} is back but was not proven; ${this.hostWords()} (remove ${this.recFile()} when it is dealt with)`);
      return { kind: "result", status: "held", note: `${this.name} held: ${rec.from} is back but not proven` };
    }
    // The app missing: the old bundle goes back first, always, whatever the config or the network say.
    try {
      const said = await this.settleRenames(rec);
      if (said) d.say(said);
    } catch (e) {
      return this.hold(`noback-${at}`, `${e instanceof Error ? e.message : "error"}`);
    }
    if ((await d.lstat(d.b.app)) === "none") return this.hold(`noapp-${at}`, `the app ${d.b.app} is missing and ${rec.backup} is not there to put back`);
    return this.drive(rec, true);
  }

  /** The hold for a record of another app path: both paths, where the old bundle lies, and whether the version at the record's app path is proven. */
  private async otherApp(rec: RelRecord): Promise<string> {
    return `the release record names another app path (${rec.app}, not ${this.d.b.app}); when this was found, ${await recordState(rec, this.look())}`;
  }

  /** What a notice about a record reads from the disk: the kind of a path and the version of a bundle. */
  private look() {
    return { lstat: (p: string) => this.d.lstat(p), version: (p: string) => this.d.version(p, false) };
  }

  /** Where the old bundle may lie when the record cannot be used: a sentence, or "". */
  private async whereBackups(): Promise<string> {
    const all = (await this.d.backups().catch(() => undefined)) ?? [];
    const missing = (await this.d.lstat(this.d.b.app)) === "none";
    if (!all.length && !missing) return "";
    return `${missing ? "When this was found the app was missing and the " : "When this was found the "}old bundle may have been at ${await this.backupNames()}. `;
  }

  /**
   * An entry whose release block is gone from the config while a record is open: the old bundle still goes back when the app is missing (it needs no command), and
   * the rest waits for a person. continue: no record.
   */
  openGone(): Promise<RelOut> {
    return this.guarded(() => this.openGoneInner());
  }
  private async openGoneInner(): Promise<RelOut> {
    const d = this.d;
    await this.load();
    let text: string | undefined;
    try {
      text = await this.readRecordText();
    } catch {
      return this.openInner();
    }
    if (text === undefined) return { kind: "continue" };
    const rec = parseRecord(text);
    if (!rec) return this.openInner();
    if (rec.app !== d.b.app) return this.hold(`otherapp-${rec.from}-${rec.to}`, await this.otherApp(rec));
    this.rec = rec;
    this.noCommands = true;
    if (!d.dryRun) {
      try {
        const said = await this.settleRenames(rec);
        if (said) d.say(said);
      } catch (e) {
        return this.hold(`noback-${rec.from}-${rec.to}`, `${e instanceof Error ? e.message : "error"}`);
      }
    }
    return this.hold(`blockgone-${rec.from}-${rec.to}`, `the release block is gone from the config while ${this.recFile()} is open (step ${rec.step}, ${rec.from} → ${rec.to}); put the block back, or remove the record when it is dealt with`);
  }

  /** The entry is held and nothing more is done to it: the stop task is disarmed (after must not be called), one notice (none in a dry run), a note for the summary. */
  private async hold(_key: string, why: string): Promise<RelOut> {
    this.stopOff?.();
    this.stopOff = undefined;
    this.d.say(why);
    this.heldNow = true;
    await this.reason(why, "held");
    return { kind: "result", status: "held", note: `${this.name} held: ${oneNote(why)}` };
  }

  private async countStop(to: string): Promise<void> {
    const u = await this.unjudgedState(to);
    await this.writeUnjudged(to, { ...u, stops: u.stops + 1 });
  }

  /** A swap that failed, counted apart from the not-judged tries: the third holds the version. It adds no wait, the next run tries again as before. */
  private async countSwapFailure(rec: RelRecord): Promise<void> {
    // A rename that our own stop ended says nothing about the swap.
    if (this.d.isStopping()) return;
    const u = await this.unjudgedState(rec.to);
    const swaps = u.swaps + 1;
    await this.writeUnjudged(rec.to, { ...u, swaps });
    if (swaps < UNJUDGED_TRIES) return;
    await this.writeHold({ ...rec, verdict: "unjudged" }, "the swap failed every time");
    await this.reason(`${rec.to} is held on this host: its swap failed ${swaps} times. It is not that the version is bad.`, "swap failed");
  }

  /** An open record must not swap this version in: it is held, or its proof was stopped so often that the gate counts it first. */
  private async blocked(to: string): Promise<boolean> {
    const h = await readHold({ read: this.d.read, stateDir: this.d.stateDir, b: this.d.b });
    return h?.version === to || (await this.unjudgedState(to)).stops >= UNJUDGED_TRIES;
  }

  private async writeUnjudged(to: string, state: { tries: number; last: number; stops?: number; swaps?: number }): Promise<void> {
    await this.d.mkdir(releaseDir(this.d.stateDir, this.name));
    await this.d.write(unjudgedFile(this.d.stateDir, this.name), `${JSON.stringify({ version: to, ...state })}\n`);
  }

  private async unjudgedState(to: string): Promise<{ tries: number; last: number; stops: number; swaps: number }> {
    const text = await this.d.read(unjudgedFile(this.d.stateDir, this.name)).catch(() => undefined);
    try {
      const j = JSON.parse(text ?? "null") as { version?: unknown; tries?: unknown; last?: unknown; stops?: unknown; swaps?: unknown } | null;
      if (j && j.version === to && typeof j.tries === "number" && typeof j.last === "number") return { tries: j.tries, last: j.last, stops: typeof j.stops === "number" ? j.stops : 0, swaps: typeof j.swaps === "number" ? j.swaps : 0 };
    } catch {
      /* a record that cannot be read counts as none */
    }
    return { tries: 0, last: 0, stops: 0, swaps: 0 };
  }

  /** Before a release is started: a version held on this host is not tried again, and a version that was not judged waits its 20 hours. undefined: go on. */
  async gate(to: string): Promise<RelOut | undefined> {
    const out = await this.guarded(async () => (await this.gateInner(to)) ?? { kind: "continue" as const });
    return out.kind === "continue" ? undefined : out;
  }
  private async gateInner(to: string): Promise<RelOut | undefined> {
    const d = this.d;
    const h = await readHold({ read: d.read, stateDir: d.stateDir, b: d.b });
    if (h && h.version === "") return this.hold("holdunreadable", `the hold file ${holdFile(d.stateDir, this.name)} could not be read, so no version is tried; nothing was moved and after was not called. Fix it or remove it`);
    if (h && h.version === to) {
      d.say(`${to} is held on this host (${h.why}); not tried, staged or downloaded again`);
      return { kind: "result", status: "unchecked", note: `${this.name}: ${to} is held on this host` };
    }
    let u = await this.unjudgedState(to);
    if (u.stops >= UNJUDGED_TRIES && !d.dryRun) {
      u = { ...u, tries: u.tries + 1, last: d.now(), stops: 0 };
      await this.writeUnjudged(to, u);
      if (u.tries >= UNJUDGED_TRIES) {
        await this.writeHold({ to, verdict: "unjudged" }, "never judged");
        await this.reason(`${to} was never judged: ${u.tries} tries ended without a verdict, the last by stops. ${to} is held on this host, it is not that the version is bad.`, `${to} was never judged`);
        return { kind: "result", status: "held", note: `${this.name} held: ${to} was never judged (${u.tries} tries)` };
      }
    }
    if (u.last > 0 && d.now() - u.last < UNJUDGED_WAIT_MS) {
      d.say(`${to} was not judged ${u.tries} time${u.tries === 1 ? "" : "s"}; it is asked again after 20 hours`);
      return { kind: "result", status: "unchecked", note: `${this.name}: ${to} not judged, tried again later` };
    }
    return undefined;
  }

  /** Starts a release of the verified staged copy. Returns "waits", a result, or "ready" (the record is open and the sequence ran: read the outcome from `drive`). */
  start(from: string, to: string, staged: string): Promise<RelOut> {
    return this.guarded(() => this.startInner(from, to, staged));
  }
  private async startInner(from: string, to: string, staged: string): Promise<RelOut> {
    const d = this.d;
    const rec: RelRecord = { v: 1, entry: this.name, app: d.b.app, from, to, backup: BAK(d.b.app, from), staged, failed: `${d.b.app}.failed-oupdate-${to}`, step: this.rel.before ? "before" : "swap", attempts: 0, afterOwed: !!this.rel.after, base: (await this.unjudgedState(to)).tries };
    // The app a real directory, the backup name free and the staged copy a real directory: otherwise nothing moves and before is not called.
    const unfit = async (what: string): Promise<RelOut> => {
      d.say(`${what}; nothing moved, before not called`);
      return { kind: "result", status: "held", note: `${this.name} held: ${oneNote(what)}` };
    };
    if ((await d.lstat(d.b.app)) !== "dir") return unfit(`${d.b.app} is not a real directory`);
    if ((await d.lstat(rec.backup)) !== "none") return unfit(`${rec.backup} already exists`);
    if ((await d.lstat(staged)) !== "dir") return unfit(`${staged} is not a real directory`);
    if (d.dryRun) {
      d.say(`dry-run: would release ${to}: ${this.rel.before ? "before, " : ""}swap ${d.b.app} aside as ${rec.backup} and ${staged} in, restart, command${this.rel.after ? ", after" : ""}`);
      return { kind: "result", status: "unchecked", note: "" };
    }
    // A failed copy of this version that an earlier try left would take the going back's name: it is removed first (by the lane's own rules), or nothing starts.
    if ((await d.lstat(rec.failed)) !== "none") {
      await d.removeCopy(rec.failed, "an earlier failed copy of the same version");
      if ((await d.lstat(rec.failed)) !== "none") return unfit(`${rec.failed} is still there and could not be removed`);
    }
    // The app may have changed while the release was reviewed and downloaded: nothing is opened for a version that is not the old one.
    const live = await d.version(d.b.app).catch(() => "");
    if (live !== from) {
      d.say(`the installed version is ${live || "unreadable"}, not ${from}, since the release was prepared; nothing opened, nothing moved`);
      return { kind: "result", status: "unchecked", note: `${this.name}: the installed version changed while the release was prepared` };
    }
    await this.save(rec);
    // A new release has its own notices: what was told of an earlier release is forgotten, so a failure that reads the same is told again.
    await this.forgetTold();
    return this.drive(rec, false);
  }

  /** after(none) on the way back from a step that took the host out and moved nothing: undefined when it ran (or none is configured), else the result to return. */
  private async giveTurnBack(rec: RelRecord): Promise<RelOut | undefined> {
    const r = await this.callAfter(rec, "none");
    if (r === "stopped") return { kind: "result", status: "unchecked", note: "" };
    if (r !== true) return this.afterRefused(rec, "none");
    return undefined;
  }

  private async drive(rec0: RelRecord, resumed: boolean): Promise<RelOut> {
    const d = this.d;
    let rec = rec0;
    this.rec = rec;
    this.armStop();
    for (let guard = 0; guard < 20; guard++) {
      // The installed version is read fresh at every step: it is the one from or the one to, or a person changed it.
      const cur = await d.version(d.b.app);
      const at = `${rec.from}-${rec.to}`;
      // A stop: no new step starts, the entry's end does the stop work (a read that the stop ended is no answer either).
      if (d.isStopping()) return { kind: "result", status: "unchecked", note: "" };
      if (cur !== rec.from && cur !== rec.to) {
        return this.hold(`changed-${at}`, `the installed version is ${cur || "unreadable"}, neither ${rec.from} nor ${rec.to} (a person changed it?)`);
      }
      // The debt: the process may still run the new version while the old bundle lies in place (a stop or a cut after the restart was started, no verdict). The old
      // version is restarted and proven before anything else, before before is asked and before after is called; the record keeps the debt until that worked.
      // A release withdrawn meanwhile (the old version in place, no staged copy, no backup) is closed with or without a debt (a cut after the old version's restart and before
      // its proof was written leaves it without one).
      const early = rec.step === "before" || rec.step === "swap" || rec.step === "run";
      const owes = rec.served || rec.oldProof === "owed";
      const withdrawn = early && cur === rec.from && rec.verdict === undefined && !owes && (await this.disk(rec)).staged === "none" && (await this.disk(rec)).backup === "none";
      if (cur === rec.from && early && (owes || withdrawn)) {
        if (owes) {
          if ((rec.oldTries ?? 0) >= UNJUDGED_TRIES) return this.oldNotProven(rec, OLD_CUT);
          rec = await this.countOld(rec);
          const res = await this.attempt(rec, rec.from, true);
          rec = this.synced(rec);
          if (res === "stopped") return { kind: "result", status: "unchecked", note: "" };
          if (res.kind !== "pass") return this.oldNotProven(rec, res.why);
        }
        rec = { ...rec, served: false, oldProof: undefined, oldTries: undefined };
        await this.save(rec);
        // The release was withdrawn meanwhile (no staged copy, no backup): nothing is left to swap, so the turn is given back and the record closed.
        const left = await this.disk(rec);
        // A going back whose record could not be written: the staged copy is there and no backup, the old version in place and proven: the step is swap again, so the
        // turn is given back (or the swap starts over) and the record ends.
        if (rec.step === "run" && left.staged === "dir" && left.backup === "none") {
          rec = { ...rec, step: "swap", turnBack: true };
          await this.save(rec);
        }
        if (left.staged === "none" && left.backup === "none") {
          const stopped = await this.giveTurnBack(rec);
          if (stopped) return stopped;
          await this.close();
          return { kind: "continue" };
        }
        continue;
      }
      switch (rec.step) {
        case "before": {
          // On a resume: before ran or was cut off, and nothing was swapped: after with none, the record closed, and the run starts over.
          if (resumed) {
            const stopped = await this.giveTurnBack(rec);
            if (stopped) return stopped;
            await this.close();
            return { kind: "continue" };
          }
          const out = await runHookArgv({ exec: d.exec, log: d.log, notify: async () => {}, host: d.host, ...(d.logFile ? { logFile: d.logFile } : {}) }, `app bundle ${this.name}`, this.name, "before", this.rel.before!, this.env(rec), this.rel.timeoutSec, { quiet: true });
          // A before that our own stop ended is no answer: the record keeps the step, the stop task owes after.
          if (d.isStopping()) return { kind: "result", status: "unchecked", note: "" };
          if (typeof out === "object") {
            await this.close();
            const why = oneNote(out.notNow);
            d.say(`before says not now${why ? `: ${why}` : ""}; the copy stays, the next run asks again`);
            return { kind: "result", status: "unchecked", note: `${this.name} waits: before says not now${why ? `: ${why}` : ""}` };
          }
          if (out === "failed") {
            // before may have taken the host half out: after with none, and the record stays until that ran.
            const stopped = await this.giveTurnBack(rec);
            if (stopped) return stopped;
            await this.close();
            return this.failedOut(`before failed, nothing was swapped`);
          }
          rec = { ...rec, step: "swap" };
          try {
            await this.save(rec);
          } catch (e) {
            // before took the host out and the step could not be written: after is not called in this run, so the person is told.
            await this.reason(`before ran and the step could not be written: nothing was moved, but after was not called in this run; ${this.rel.after ? "the host may be out of service until the next run calls it" : "no after is configured, so nothing gives the host back"} (${e instanceof Error ? e.message : "write failed"})`).catch(() => {});
            throw e;
          }
          break;
        }
        case "swap": {
          const k = await this.disk(rec);
          if (cur === rec.to && k.backup === "dir" && k.staged === "none") {
            // Both renames are done.
          } else if (cur === rec.from && k.backup === "none" && k.staged === "dir" && k.app === "dir") {
            // A resumed record at swap with the old bundle in place: the turn may have been given back since (a stop) or never kept. With a before, it is given back
            // and the release starts over, so before is asked again.
            if (resumed && (this.rel.before || (await this.blocked(rec.to)))) {
              const stopped = await this.giveTurnBack(rec);
              if (stopped) return stopped;
              await this.close();
              return { kind: "continue" };
            }
            if (!(await this.mv(d.b.app, rec.backup))) return this.undone(rec, `cannot move ${d.b.app} aside`);
            // A stop between the renames: the second one is still made.
            if (!(await this.mv(rec.staged, d.b.app, true))) {
              if (await this.mv(rec.backup, d.b.app, true)) return this.undone(rec, "cannot move the staged copy into place, the old bundle is restored");
              // Neither the second rename nor its undo worked: the record stays at swap, after is not called, and the next run puts the old bundle back first.
              await this.countSwapFailure(rec).catch(() => {});
              return this.stuck(rec, "cannot move the staged copy into place and cannot put the old bundle back");
            }
          } else return this.mismatch(rec, k);
          rec = { ...rec, step: "run" };
          await this.save(rec);
          break;
        }
        case "run": {
          const k = await this.disk(rec);
          // The old bundle is in place and the staged copy lies at its name: a going back was made (a stop, an error) and its record was not written. The swap starts over.
          if (cur === rec.from && k.backup === "none" && k.staged === "dir" && k.app === "dir") {
            rec = { ...rec, step: "swap", turnBack: true };
            await this.save(rec);
            break;
          }
          if (cur !== rec.to || k.backup !== "dir") return this.mismatch(rec, k);
          // before is asked again, ahead of the restart, when a stop gave the turn back at this step, and when this run only resumed the record: a run that was killed after the swap
          // asked before in a process that is gone, and the gap since (a kill sets no turnBack) is as long as the host was down, so that answer says nothing now. A record that carries a
          // count (attempts) or the mark (served) is not asked again here: its restart was counted or marked after before said go (a kill between that count or go and the restart itself is not asked again).
          const resumedAsk = !rec.turnBack && resumed && !!this.rel.before && rec.attempts === 0 && !rec.served;
          if (rec.turnBack || resumedAsk) {
            // The run that was killed may have left the app started again on the new version (by the host, a login item): until before says go, the process may run it, so the record
            // carries the debt first. A refusal or a not now then puts the old bundle back as a stop does, and the old version is restarted in that same run without its command; if that restart fails the debt stays and the next run restarts and proves it.
            if (resumedAsk) {
              // turnBack in the same write: a kill during before leaves a record that the next run reads as a turn still to be asked, not as a restart already asked.
              rec = { ...rec, served: true, turnBack: true };
              await this.save(rec);
              this.rec = rec;
            }
            if (this.rel.before) {
              const out = await runHookArgv({ exec: d.exec, log: d.log, notify: async () => {}, host: d.host, ...(d.logFile ? { logFile: d.logFile } : {}) }, `app bundle ${this.name}`, this.name, "before", this.rel.before, this.env(rec), this.rel.timeoutSec, { quiet: true });
              if (d.isStopping()) return { kind: "result", status: "unchecked", note: "" };
              if (typeof out === "object") {
                const why = oneNote(out.notNow);
                d.say(`before says not now${why ? `: ${why}` : ""}; the record is kept and the next run asks again`);
                return { kind: "result", status: "unchecked", note: `${this.name} waits: before says not now${why ? `: ${why}` : ""}` };
              }
              if (out === "failed") return this.hold(`turn-${at}`, `before refused the turn to restart ${rec.to}, after was not called`);
            }
            rec = { ...rec, turnBack: false, turnGiven: undefined };
            await this.save(rec);
          }
          if (rec.attempts >= 3) {
            // The same attempt cut off over and over is not judged (the limit of tries as for exit 75), never bad. A proof that passes wins over the count: the third
            // try below is made even when the first two were cut off, for a pass whose record could not be written.
            rec = { ...rec, step: "back", verdict: "unjudged", why: "the attempt was cut off three times", afterOwed: rec.afterOwed, result: "unjudged" };
            await this.save(rec);
            break;
          }
          // The count and the mark that the process may run the new version are written together, before the restart starts.
          rec = { ...rec, attempts: rec.attempts + 1, served: true };
          this.oldTried = false;
          // A new attempt starts: the memory of what was told is emptied (with a before or without), what happens now is told by the state it leaves.
          await this.forgetTold();
          await this.save(rec);
          this.provingNew = true;
          const res = await this.attempt(rec, rec.to, false);
          if (res !== "stopped") this.provingNew = false;
          if (res === "stopped") {
            // A child killed by our own stop is no verdict and no counted attempt.
            await this.save({ ...(this.rec ?? rec), attempts: Math.max(0, rec.attempts - 1) }).catch(() => {});
            return { kind: "result", status: "unchecked", note: "" };
          }
          if (res.kind === "pass") {
            this.provenTo = rec.to;
            rec = { ...rec, step: "after", verdict: "pass", result: "pass", afterOwed: !!this.rel.after, served: false };
          }
          else rec = { ...rec, step: "back", verdict: res.kind === "unjudged" ? "unjudged" : "bad", why: res.why, afterOwed: !!this.rel.after, result: res.kind === "unjudged" ? "unjudged" : "fail" };
          // The pass clears the mark with the same write (the debt ends where the version is proven): only a write that worked clears it.
          await this.save(rec);
          break;
        }
        case "back": {
          // A bad verdict: the hold is written first, then the new one goes aside and the old one back.
          let holdFailed = false;
          if (rec.verdict === "bad") await this.writeHold(rec).catch(() => void (holdFailed = true));
          const k = await this.disk(rec);
          // A version that was not judged is not bad: it goes back to its staged name for the next try; a bad one goes to the failed name.
          const aside = rec.verdict === "unjudged" ? rec.staged : rec.failed;
          const kAside = rec.verdict === "unjudged" ? k.staged : k.failed;
          if (cur === rec.to && k.backup === "dir" && kAside === "none") {
            if (!(await this.mv(d.b.app, aside, true))) return this.stuck(rec, `cannot move ${d.b.app} aside as ${aside}`);
            if (!(await this.mv(rec.backup, d.b.app, true))) return this.stuck(rec, "cannot put the old bundle back");
          } else if (cur === rec.from && kAside === "dir" && k.backup === "none") {
            // Both renames are done.
          } else return this.mismatch(rec, k);
          // The hold that could not be written before the renames is written now (the old bundle is back, so a throw here leaves a rule-keeping disk).
          if (holdFailed) await this.writeHold(rec);
          // The person hears of the bad copy from the sequence (the owed reason or the unproven notice): the record tells the lane's listing its failed-copy notice is owed nowhere (OUP-742).
          if (rec.verdict === "bad") await d.markFailed?.(rec.to);
          rec = { ...rec, step: "proof" };
          await this.save(rec);
          break;
        }
        case "proof": {
          if ((rec.oldTries ?? 0) >= UNJUDGED_TRIES) return this.oldNotProven(rec, OLD_CUT);
          rec = await this.countOld(rec);
          const res = await this.attempt(rec, rec.from, true);
          rec = this.synced(rec);
          if (res === "stopped") return { kind: "result", status: "unchecked", note: "" };
          rec = { ...rec, restored: res.kind === "pass" ? "pass" : "notproven" };
          if (res.kind !== "pass") return this.oldNotProven(rec, res.why);
          // The restart of the old version worked: the process runs it.
          rec = { ...rec, step: "after", served: false, oldTries: undefined };
          await this.save(rec);
          break;
        }
        case "after": {
          // A verdict is acted on only with the version it was made for in place: a pass with the new one, a bad or not judged one with the old one.
          if ((rec.verdict === "pass" && cur !== rec.to) || (rec.verdict !== "pass" && cur !== rec.from)) return this.mismatch(rec, await this.disk(rec));
          if (rec.afterOwed) {
            const r = await this.callAfter(rec, rec.result ?? "none");
            if (r === "stopped") return { kind: "result", status: "unchecked", note: "" };
            if (r !== true) return this.afterRefused(rec, rec.result ?? "none");
            rec = { ...rec, afterOwed: false };
          }
          if (rec.verdict === "pass") {
            rec = { ...rec, step: "prune" };
            await this.save(rec);
            break;
          }
          if (rec.verdict === "unjudged") {
            // The count and the time are written before the record is closed, from the count the release began with: a rerun of this step counts once.
            const tries = (rec.base ?? 0) + 1;
            await this.writeUnjudged(rec.to, { tries, last: d.now() });
            if (tries >= UNJUDGED_TRIES) {
              await this.writeHold(rec, "never judged");
              // The notice goes before the record is closed: a cut in between sends it again, never not at all.
              await this.reason(`${rec.to} was never judged: it could not be judged ${tries} times (the command's exit ${NOT_NOW_RC}, an error, or an attempt that was cut off or stopped), ${rec.from} was proven again. ${rec.to} is held on this host, it is not that the version is bad.`, `${rec.to} was never judged`);
              await this.close();
              d.say(`${rec.to} was never judged (${tries} tries); held`);
              return { kind: "result", status: "held", note: `${this.name} held: ${rec.to} was never judged (${tries} tries)` };
            }
            await this.close();
            d.say(`${rec.to} was not judged (${rec.why ? "the command said so, an error or a cut-off attempt" : "no verdict"}); ${rec.from} is back and proven`);
            const said = rec.why ? [...oneNote(rec.why)].slice(0, SAID_MAX).join("") : "";
            return { kind: "result", status: "unchecked", note: `${this.name}: ${rec.to} not judged, tried again later${said ? `: ${said}` : ""}` };
          }
          await d.remove(unjudgedFile(d.stateDir, this.name)).catch(() => {});
          await this.reason(`${rec.to} FAILED its proof (${rec.why ?? ""}); ${rec.from} was proven again.`, `${rec.to} FAILED`);
          await this.close();
          return this.failedOut(`${rec.to} failed its proof (${oneNote(rec.why ?? "")}), ${rec.from} is back and proven`);
        }
        case "prune": {
          if (cur !== rec.to) return this.mismatch(rec, await this.disk(rec));
          await d.remove(unjudgedFile(d.stateDir, this.name)).catch(() => {});
          const all = await d.backups();
          if (all === undefined) d.say("the backups beside the app could not be listed; none is removed this run");
          else {
            const keep = all.reduce<{ path: string; ver: string } | undefined>((m, x) => (!m || d.newer(x.ver, m.ver) ? x : m), undefined);
            // The backup this release made is never removed, whatever the versions beside it say.
            for (const x of all) if (x !== keep && x.path !== rec.backup) await d.removeCopy(x.path, `older than the newest backup ${keep?.ver}`);
          }
          await this.close();
          await this.clearHold();
          d.say(`${rec.to} is proven; ${rec.from} is kept at ${rec.backup}`);
          return { kind: "result", status: "upgraded", note: `${this.name} ${rec.from} → ${rec.to} (released by oUpdate)` };
        }
        case "unproven":
          return { kind: "result", status: "held", note: `${this.name} held: ${rec.from} is back but not proven` };
      }
    }
    throw new Error("the release sequence did not end");
  }

  private lastOut = "";
  /** The record the entry holds takes over the cleared debt that attempt() wrote (the restart of the old version exited 0). */
  private synced(rec: RelRecord): RelRecord {
    return this.rec && !this.rec.served && rec.served ? { ...rec, served: false } : rec;
  }

  /** One more proof of the old version, on the record before it starts. A write that fails does not keep the old version from being proven. */
  private async countOld(rec: RelRecord): Promise<RelRecord> {
    const next = { ...rec, oldTries: (rec.oldTries ?? 0) + 1 };
    this.rec = next;
    await this.save(next).catch(() => {});
    return next;
  }

  /** The old version is back on the disk and its own proof did not pass: after is not called, the host stays out until a person acts. */
  private async oldNotProven(rec0: RelRecord, why: string): Promise<RelOut> {
    const d = this.d;
    const rec: RelRecord = { ...rec0, step: "unproven", afterOwed: false, restored: "notproven" };
    const at = `${rec.from}-${rec.to}`;
    // The person is told first (the notice reads the step from memory), then the step is written: a write that fails leaves a notice, never a silent hold.
    this.rec = rec;
    const tail = failureTail(this.lastOut).join(" | ");
    const where = rec.verdict === undefined ? `${rec.to} was not judged (a stop or an error), ` : `${rec.to} ${rec.verdict === "unjudged" ? "was not judged" : "failed its proof"} and was moved aside to ${rec.verdict === "unjudged" ? rec.staged : rec.failed}, `;
    await this.reason(`${where}the proof of ${rec.from} did not pass (${why}); ${rec.turnGiven ? "after (none) had been called at a stop" : "after was not called"}${tail ? `. Last lines: ${tail}` : ""}`, "OLD VERSION BACK BUT NOT PROVEN");
    // The person is told first; then the hold of a version not judged (it is the bad path: held, with no count to wait on).
    if (rec.verdict === "unjudged") await this.writeHold(rec, "the old version could not be proven");
    await this.save(rec);
    d.say(`${rec.to} ${rec.verdict === "bad" ? "failed" : "was not judged"}; ${rec.from} is back but NOT proven (${why}); ${rec.turnGiven ? "" : "after not called, "}${this.hostWords()}`);
    this.stopOff?.();
    this.stopOff = undefined;
    return { kind: "result", status: "failed", note: `${this.name} FAILED: ${rec.to} ${rec.verdict === "bad" ? "failed" : "was not judged"}, ${rec.from} is back but not proven, ${this.hostWords()}` };
  }

  /** restart and command on the version in place: pass, not judged (exit 75 of command), or bad with the reason. "stopped": our own stop ended it. */
  private async attempt(rec: RelRecord, version: string, restored: boolean): Promise<{ kind: "pass" } | { kind: "unjudged"; why: string } | { kind: "bad"; why: string } | "stopped"> {
    const d = this.d;
    if (d.isStopping()) return "stopped";
    const rs = await this.run(this.rel.restart, this.env(rec, { GATE_VERSION: version }), false, true);
    this.lastOut = `${rs.out}${rs.err}`;
    if (killedByStop(rs, d)) return "stopped";
    if (version === rec.from) this.oldTried = true;
    if (rs.rc !== 0 || rs.timedOut) return { kind: "bad", why: rs.timedOut ? "the restart timed out" : `the restart exited ${rs.rc}` };
    // The restart of the old version exited 0: the process runs it, whatever the proof says next.
    if (version === rec.from) await this.clearServed(rec, true).catch(() => {});
    if (d.isStopping()) return "stopped";
    const r = await this.run(this.rel.command, this.env(rec, { GATE_VERSION: version, ...(restored ? { GATE_PHASE: "restored" } : {}) }));
    this.lastOut = `${r.out}${r.err}`;
    if (killedByStop(r, d)) return "stopped";
    const end = commandEnd(r, true);
    d.say(`${restored ? "the old version's proof" : `the proof of ${version}`}: command ${r.timedOut ? "timed out" : `exited ${r.rc}`}`);
    if (end.kind === "pass") return { kind: "pass" };
    if (!r.timedOut && r.rc === NOT_NOW_RC) return restored ? { kind: "bad", why: "the proof of the old version said it was not judged" } : { kind: "unjudged", why: failureTail(this.lastOut).at(-1) ?? "" };
    return { kind: "bad", why: r.timedOut ? "the command timed out" : `the command exited ${r.rc}` };
  }

  private async writeHold(rec: Pick<RelRecord, "to" | "verdict" | "why">, why?: string) {
    await this.d.mkdir(releaseDir(this.d.stateDir, this.name));
    const tmp = `${holdFile(this.d.stateDir, this.name)}.new`;
    await this.d.write(tmp, `${JSON.stringify({ version: rec.to, why: why ?? rec.why ?? "", kind: rec.verdict === "unjudged" ? "unjudged" : "bad" })}\n`);
    const mv = await this.d.exec(["/bin/mv", tmp, holdFile(this.d.stateDir, this.name)], { force: true });
    if (mv.rc !== 0) throw new Error(`could not write the hold (mv ended ${mv.rc})`);
  }
  private async clearHold() {
    await this.d.remove(holdFile(this.d.stateDir, this.name)).catch(() => {});
  }

  private async failedOut(why: string): Promise<RelOut> {
    this.d.say(`FAILED: ${why}`);
    return { kind: "result", status: "failed", note: `${this.name} FAILED: ${oneNote(why)}` };
  }
  /** The swap could not be made and the first rename is undone: after with none (the record stays until it ran), one notice, the record closed. */
  private async undone(rec: RelRecord, why: string): Promise<RelOut> {
    await this.countSwapFailure(rec).catch(() => {});
    const stopped = await this.giveTurnBack(rec);
    if (stopped) return stopped;
    await this.reason(`swap failed: ${why}, nothing is changed`, "swap failed");
    await this.close();
    return this.failedOut(why);
  }
  private async mismatch(rec: RelRecord, k: { app: string; backup: string; staged: string; failed: string }): Promise<RelOut> {
    return this.hold(`mismatch-${rec.step}-${rec.from}-${rec.to}`, `the record (step ${rec.step}, ${rec.from} → ${rec.to}) does not match the disk (app ${k.app}, backup ${k.backup}, staged copy ${k.staged}, failed copy ${k.failed})`);
  }
  private async stuck(rec: RelRecord, why: string): Promise<RelOut> {
    await this.reason(`stuck: ${why}; the record is kept`, "stuck");
    return { kind: "result", status: "failed", note: `${this.name} FAILED: ${oneNote(why)}` };
  }
  private async afterRefused(rec: RelRecord, result: Result): Promise<RelOut> {
    this.d.say(`after (${result}) failed; it stays owed and the next run calls it again`);
    await this.reason(`after (${result}) FAILED: it did not exit 0; no version is changed, the next run calls it again`, "after FAILED");
    return { kind: "result", status: "failed", note: `${this.name} FAILED: after failed, owed to the next run` };
  }
}

/**
 * What an open record and the disk say, in words that are so: the version at the record's app path (or that the app is missing or cannot be read), the bundles that
 * lie at the backup, staged and failed names (only the directories that are there), whether a version there is not proven, and whether the process may still run the
 * new version (mayStillRunNew alone, whatever the step).
 */
export async function recordState(rec: RelRecord, look: { lstat(p: string): Promise<string>; version(p: string): Promise<string> }): Promise<string> {
  const kind = (p: string) => look.lstat(p).catch(() => "none");
  const app = await kind(rec.app);
  const cur = app === "dir" ? await look.version(rec.app).catch(() => "") : "";
  const parts: string[] = [app === "none" ? `the app ${rec.app} is missing` : cur ? `${cur} is at ${rec.app}` : `the version at ${rec.app} cannot be read`];
  if ((await kind(rec.backup)) === "dir") parts.push(`the old bundle ${rec.from} lies at ${rec.backup}`);
  if ((await kind(rec.staged)) === "dir") parts.push(`${rec.to} lies at ${rec.staged}`);
  if ((await kind(rec.failed)) === "dir") parts.push(`${rec.to} lies at ${rec.failed}`);
  if (cur === rec.to && rec.verdict !== "pass") parts.push(`${rec.to} is not proven`);
  else if (cur === rec.from && rec.step === "unproven") parts.push(`${rec.from} is not proven`);
  if (mayStillRunNew(rec)) parts.push(`the process may still run ${rec.to}`);
  return `${parts.join("; ")} (the record is at step ${rec.step}, ${rec.from} → ${rec.to})`;
}

function owedReasons(text: string | undefined): string[] {
  try {
    const list = JSON.parse(text ?? "[]") as unknown;
    return Array.isArray(list) ? (list as { text?: unknown }[]).flatMap((x) => (typeof x?.text === "string" ? [x.text] : [])) : [];
  } catch {
    return [];
  }
}

/** A configured entry's record: its name writes this folder, or differs by case only and the file system reads this very record under it. */
async function ownsRecord(d: { read(p: string): Promise<string | undefined>; stateDir: string; names: string[] }, name: string, record: string): Promise<boolean> {
  for (const n of d.names) {
    const written = entryKey(n);
    if (written === name) return true;
    if (written.toLowerCase() !== name.toLowerCase()) continue;
    const [a, b] = await Promise.all([d.read(recordPath(d.stateDir, n)).catch(() => undefined), d.read(record).catch(() => undefined)]);
    if (a !== undefined && a === b) return true;
  }
  return false;
}

/**
 * The records under <stateDir>/appbundle/<name>/release.json that belong to no configured entry (the entry was taken out of the config or renamed while a release was
 * open). Nothing is moved: one notice per record names both paths and says what is not proven, sent once (the owed file keeps one that could not be sent).
 */
export async function orphanRecords(d: { exec: Exec; read(p: string): Promise<string | undefined>; write(p: string, t: string): Promise<void>; remove(p: string): Promise<void>; stateDir: string; host: string; logFile?: string; names: string[]; notify(t: string): Promise<boolean>; lstat(p: string): Promise<string>; version(p: string): Promise<string> }): Promise<string[]> {
  const root = join(d.stateDir, "appbundle");
  const r = await d.exec(["/usr/bin/find", `${root}/`, "-mindepth", "2", "-type", "f", "-name", "release.json", "-print0"], { soft: true }).catch(() => undefined);
  // One folder that cannot be read ends find with a nonzero code, but what it listed is still scanned.
  if (!r || (r.rc !== 0 && !r.out)) return [];
  const said: string[] = [];
  for (const listed of r.out.split("\0")) {
    if (!listed) continue;
    // find on macOS 14 to 15.3 prints a doubled slash after an operand that ends in one.
    const p = posix.normalize(listed);
    const dir = p.slice(0, p.lastIndexOf("/"));
    // A name may hold a slash: the folder under the root is the name, as releaseDir writes it.
    const name = dir.slice(root.length + 1);
    if (await ownsRecord(d, name, p)) continue;
    // A release's folder holds more than its record: the bare src.git clone and, while a release is verified, the release's tag folder vX.Y.Z with the app inside it (appbundle.ts) — a
    // cut run leaves them. A file named release.json deeper inside (a vendor's own, inside that app) is no record of its own, and telling it as one writes a noticed file beside it on
    // every run, forever on a read-only mount. The working folders say themselves by name below the entry folder, whoever is configured: keying the skip on the configured names was
    // wrong twice — a name may hold a slash, so the record of a removed "example/extra" sits under a configured "example/" and must still be told, and an entry taken out of the
    // config keeps its clone and tag folder with their vendor files (OUP-894 review). But the names of those folders are names a person may configure an entry with: only a working-folder
    // step with folders under it is a left-behind folder; the record of a removed entry named like "tools/v1.2.3" lies directly under its own last step and is told (OUP-926).
    const nameSteps = name.split("/");
    if (nameSteps.some((s, i) => i > 0 && i < nameSteps.length - 1 && (s.toLowerCase() === "src.git" || /^v[0-9]+[.][0-9]+[.][0-9]+$/.test(s)))) continue;
    const rec = parseRecord((await d.read(p).catch(() => undefined)) ?? "");
    // A record that cannot be read or parsed is told as well: the old bundle may lie beside the app.
    const key = rec ? `orphan-${rec.app}-${rec.from}-${rec.to}` : `orphan-unreadable-${name}`;
    const noticed = join(dir, "release-noticed.txt");
    if ((await d.read(noticed).catch(() => undefined))?.trim() === key) continue;
    // What an earlier run could not send goes out with this notice: the entry that owed it is not there to send it.
    const owed = join(dir, "release-owed.json");
    const reasons = owedReasons(await d.read(owed).catch(() => undefined)).map((x) => `\nIn an earlier run: ${x}`).join("");
    const text = !rec
      ? `⚠️ <b>${d.host} app bundle release — ${name}: no entry of this name in the config</b>\nthe release record ${p} cannot be read or parsed and no configured app bundle is named ${name}; the old bundle may lie beside the app as <app>.bak-oupdate-<version>. This scan moved nothing and called nothing; put the entry back, or fix or remove the record.${reasons}\nLog: ${d.logFile ?? "-"}`
      : `⚠️ <b>${d.host} app bundle release — ${name}: no entry of this name in the config</b>\nthe release record ${p} is open and no configured app bundle is named ${name}; ${await recordState(rec, d)}. This scan moved nothing and called nothing; put the entry back, or remove the record when it is dealt with.${reasons}\nLog: ${d.logFile ?? "-"}`;
    // A notice that could not be sent is made again by the next run (the noticed key is not written): no finished text is kept in the owed file, which is read back as a reason.
    if (await d.notify(text)) {
      await d.write(noticed, `${key}\n`).catch(() => {});
      await d.remove(owed).catch(() => {});
    }
    said.push(rec ? `${name}: record at ${rec.app}, ${rec.from} → ${rec.to}` : `${name}: a record that cannot be read`);
  }
  return said;
}

const LOG_ONLY_OPTS = { maxBytes: 64 * 1024, tail: true } as const;
export { HOOK_VARS };
