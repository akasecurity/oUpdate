// The per-host digest: a short plain-words message after an apply run. What updated, what was
// held and why (the reason the run's log already carries), what waits on a person and the action
// to take. A pure function of the run's log text; it sends nothing.
//
// The summary lines are parts joined by "; " (src/apply/run-brew.ts assembleBrew, run-steps.ts
// finishRun). Some parts carry "; " themselves (the tap-approval list, Gatekeeper notes, a
// reviewer's free-text reason), so a fragment that starts no known part is joined back to the part
// before it when that part can hold one; anything else is shown as unrecognized, never dropped.

import { HELD_STATE_WORDS, STUCK_SINCE, STUCK_TAIL_SINCE, type HeldState } from "../apply/stuck.ts";
import { EARLIER_RESULT } from "../apply/osupdate-lines.ts";
import { stripTerminal } from "../review.ts";
import { npmParts, OFF_VERSION } from "./npm-line.ts";
import { readRunBlock } from "./prev-log.ts";

export interface DigestInput {
  host: string;
  date: string;
  /** The run's log text, summary block included. */
  log: string;
}

const MAX_REASON = 200;
/** Longest Behind list in the digest; the rest is a "+N more" row (the run log and last-run.json keep every package). */
const BEHIND_ROWS = 20;
const words = (s: string) => s.split(/\s+/).filter(Boolean);
/** The space-separated items of a stale-keg note, a space inside a bracket kept: "a(x y) b(z)" is two items. */
const topLevelWords = (s: string): string[] => {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === " " && depth === 0) {
      if (i > from) out.push(s.slice(from, i));
      from = i + 1;
    }
  }
  if (from < s.length) out.push(s.slice(from));
  return out;
};

/** The wording kegs.ts gives an old tailscale daemon on a root-copy host, and a pid that may be a deferred service whose launchd label could not be read. */
const ROOT_COPY_MARK = /this host runs its daemon from a root copy|unload the old job by hand/;
const UNREAD_LISTS_MARK = /launchd's lists unreadable, may be deferred/;
type StaleAdvice = "unload" | "check" | "restart" | "held";
/** An item's bracket ending in ", <service> <state words>" (kegs.ts, OUP-716/718): the deferred service that still holds the package, and its waiter's state. */
const HELD_ITEM = new RegExp(`, ([^\\s,()]{1,80}) (${Object.values(HELD_STATE_WORDS).join("|")})\\)$`);
/**
 * What one package's item of a stale-keg note ("pkg(outcome, outcome ...)") is advised, whole item read (an outcome can hold a bracket of its own): a root-copy host's old daemon is unloaded, never
 * restarted; an item with the unread-lists mark gets that one advice whatever other marks it has (a restart that failed in the run leaves no mark in the note, so the digest cannot tell it from the rest: the run log has each process); an item whose only outcomes are restarts and which names the deferred service that still holds it (kegs.ts writes that inside the bracket, OUP-718) is "held" (kegs.ts writes that part only after checking the package has no unresolved outcome and the re-scan left no process on the keg but the service's): the run earned the claim that every other process left the keg, and the one left is the service's, which its waiter restarts. Anything else is restarted.
 */
function itemAdvice(item: string): StaleAdvice[] {
  if (ROOT_COPY_MARK.test(item)) return ["unload"];
  if (UNREAD_LISTS_MARK.test(item)) return ["check"];
  const held = item.match(HELD_ITEM);
  if (held && heldStateOf(held[2]!) !== undefined && item.includes("(")) {
    const inner = item.slice(item.indexOf("(") + 1, -1);
    if (/^restarted \d{1,9}$/.test(inner.slice(0, inner.length - (held[0].length - 1)))) return ["held"];
  }
  return ["restart"];
}
/**
 * The one advice for a package in the stale-keg note of a whole summary line (the stuck tail names only the package; its note is earlier in the same line). A package in several items (another user's
 * note and this one) gets the strongest: unload, then check, then restart, then held. A package with no item in the note is restarted by hand unless the tail itself names the deferred service that has it and
 * what state its waiter is in (kegs.ts writes it inside the item's bracket, ", <service> <state words>"; the digest only translates it). Undefined: no item in any note.
 */
function staleAdviceOf(line: string, pkg: string): StaleAdvice | undefined {
  const found = new Set<StaleAdvice>();
  for (const note of line.matchAll(/STALE KEG: ([^;]+?) still running from a deleted keg/g)) {
    for (const item of topLevelWords(note[1]!)) if (item.slice(0, item.includes("(") ? item.indexOf("(") : undefined) === pkg) for (const a of itemAdvice(item)) found.add(a);
  }
  for (const a of ["unload", "check", "restart", "held"] as const) if (found.has(a)) return a;
  return undefined;
}
/** What the tail says of the service that has a stuck package, by the state kegs.ts wrote (a Record over the shared state list: a state added there without its text here fails the typecheck). */
const HELD_ADVICE: Record<HeldState, (svc: string) => string> = {
  waiting: (svc) => `${svc}'s waiter restarts it at an idle moment: wait; if it stays, read ${svc}'s restart log`,
  hold: (svc) => `${svc} is on hold: lift the hold when you want it restarted`,
  quarantined: (svc) => `${svc} is quarantined: review it first, don't restart it by hand`,
  failed: (svc) => `${svc}'s waiter did not start: read the run log`,
};
const heldStateOf = (words: string): HeldState | undefined => (Object.keys(HELD_STATE_WORDS) as HeldState[]).find((k) => HELD_STATE_WORDS[k] === words);
/** Said for an item with the unread-lists mark, in the note and in the stuck tail alike. */
const CHECK_ADVICE = "launchd's lists were unreadable, so one of its processes may be a deferred service: read the run log for each process before any restart by hand";
const STUCK_ADVICE: Record<StaleAdvice, string> = {
  unload: "unload that job by hand, it is never restarted here",
  check: CHECK_ADVICE,
  restart: "restart it by hand",
  // Reachable only for a summary this run did not write (an older binary's note, a hand-edited one): since the OUP-718 review the writer gates the note item's service part on the run's own checks, and a tail item then carries the same part, so a read-as-held item is worded by the tail rule above. Never guess the waiter is running: the held states include a waiter that did not start (OUP-925).
  held: "a deferred service has it: read the run log",
};
// Whole escape sequences (CSI "ESC [ ... letter", OSC "ESC ] ... BEL|ST"), then the remaining controls.
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?)/g;
/**
 * One line, terminal controls dropped, cut by code points. Backticks become quotes: no text from the
 * log opens a code span; "<" and "](" are escaped, so it opens no tag or link either.
 */
/** A part the compose step (compose-local.ts) wrote into the containers lane; the rest is the age lane (containers.ts). */
const COMPOSE_PART = /^(FAILED: service |flag: (PINNED |HELD )?service |flag: compose services |updated service |dry run: would pull service |service \S+ up to date$)/;
/** The age lane's part for an old image its tag still names: for information, never waiting. */
const OLD_TAGGED = /^\S+ is \d+ days old, its tag has nothing newer, /;
/** A note whose last advice is ": check the job": the advice is kept outside the cut of one() (two long program paths would otherwise cut it), as the restOff line keeps it. */
const oneKeepingCheckJob = (s: string) => (s.endsWith(": check the job") ? `${one(s.slice(0, -": check the job".length))}: check the job` : one(s));
const one = (s: string) => {
  const t = stripTerminal(s.replace(ANSI, "").replace(/\s+/g, " ")).replace(/`/g, "'").trim();
  const cps = [...t];
  const cut = cps.length > MAX_REASON ? `${cps.slice(0, MAX_REASON - 1).join("")}…` : t;
  return cut.replace(/</g, "\\<").replace(/\]\(/g, "]\\(");
};
/** A quoted record file name, as the summary writes it (JSON); an unreadable quote stays as written. */
const jsonName = (s: string): string => {
  try {
    return String(JSON.parse(s));
  } catch {
    return s;
  }
};
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A name safe to print inside a copyable command: never one that reads as an option. */
const SAFE_NAME = /^(?!-)[A-Za-z0-9@+._/-]+$/;
const BY_HAND = "upgrade it by hand; its name has unusual characters, see the run log";

/** The reason a run logged for a package: its "<name>: <reason>" line, minus the trailing FLAG marker. */
function reasonFor(lines: string[], name: string): string {
  // Segments exclude "/", so a slash-heavy line that does not match fails in linear time.
  const re = new RegExp(`^\\s*(?:[^\\s/]+/)*${escape(name)}(?: \\(formula\\))?: (.+)$`);
  for (const l of lines) {
    const m = l.match(re);
    if (m && /FLAG|held|not upgrad/i.test(m[1]!)) return one(m[1]!.replace(/\s*—\s*FLAG\b.*$/, ""));
  }
  return "the review held it (see the run log)";
}

interface Out {
  up: Record<string, string[]>;
  updated: string[];
  /** A dry run's "would upgrade" entries, "<name> <from> -> <to>" each (src/apply/run-brew.ts). */
  would: string[];
  held: string[];
  /** Formulas the summary says the review could not read; listed as held unless a Type B flag already names them. */
  unreadable: string[];
  waiting: string[];
  notes: string[];
  /** The brew core said only "FLAGGED": shown when nothing else explains the hold. */
  plainFlag?: boolean;
  /** A tap-approval or skipped-cask part already says what the review held. */
  flagExplained?: boolean;
  /** App bundles the body's review flag already lists: their summary hold is not listed again. */
  apps: Set<string>;
  /** Names a FAILED part listed ("release-check:<formula>" among them). */
  failed: Set<string>;
}

interface Part {
  re: RegExp;
  /** The part can carry "; ": a following fragment that starts no part (and matches this, when given) is joined back. */
  open?: true | RegExp;
  lane?: "brew" | "npm";
  on: (m: RegExpMatchArray, o: Out, lane: string) => void;
}

const STUCK_PART_ITEM = new RegExp(`(?:^|\\s)([^\\s=]+)=\\S*${STUCK_SINCE}(?=\\s|$)`, "g");
const each = (s: string, f: (n: string) => string) => words(s).map((n) => f(one(n)));
const TAP_ITEM = /^(\(unresolved tap\)|\(untapped \S+\)|\S+) \((\S+) /;

const PARTS: Part[] = [
  { re: /^(?:casks )?upgraded:(.*)$/, on: (m, o, lane) => void (o.up[lane] ??= []).push(...each(m[1]!, (n) => n)) },
  { re: /^claude-code: FAILED \((.*)\)$/, on: (m, o) => void o.waiting.push(`claude-code: its update failed (${one(m[1]!)}); read the run log`) },
  { re: /^claude-code: ROLLED BACK to (\S+) \(check failed on (\S+)\)$/, on: (m, o) => void o.waiting.push(`claude-code: the check failed on ${one(m[2]!)}, so it is back on ${one(m[1]!)}; the next run tries the update again`) },
  { re: /^claude-code: (?:not configured|dry-run)$/, on: () => {} },
  { re: /^claude-code: (not completed|not run .*)$/, on: (m, o) => void o.notes.push(`claude-code: ${one(m[1]!)}`) },
  // The keg-modes step's one note (keg-modes.ts openedNote): for information, with or without a failure count, never waiting.
  { re: /^opened modes of \d+ entr(?:y|ies) in \d+ new kegs?(?:, \d+ could not be changed)?$/, lane: "brew", on: (m, o) => void o.notes.push(`brew: ${one(m[0])}`) },
  // The run records only the version after "claude update", never the one before: checked, not "updated".
  { re: /^claude-code: unknown$/, on: (_m, o) => void o.notes.push("claude-code: checked; its version could not be read") },
  { re: /^claude-code: (\S+)$/, on: (m, o) => void o.notes.push(`claude-code: ${one(m[1]!)} (checked)`) },
  { re: /^(?:nothing to update|nothing approved for upgrade|not run|dry-run OK|nothing to upgrade in the index as it is|not managed here .*)$/, on: () => {} },
  // src/apply/run-brew.ts, a dry run: the Type A formulas and casks a live run would upgrade ("<name> <from> -> <to>", joined with ", "; a prefixed cask's from is "bundle <version>", so a field can hold a space, and only ", " separates entries).
  { re: /^would upgrade: (.*)$/, on: (m, o) => void o.would.push(...m[1]!.split(", ").map(one)) },
  // A dry run's Type A casks a live run would hold ("<name> (<reason>)", joined with ", "): needs sudo, brew info unreadable, running, processes unreadable, check timed out.
  { re: /^would hold: (.*)$/, on: (m, o) => void o.held.push(...[...m[1]!.matchAll(/(\S+) \(([^)]*)\)/g)].map((e) => `${one(e[1]!)}: an upgrade is available, but a live run would hold it (${one(e[2]!)})`)) },
  // The dry run's own brew update was skipped (a live apply on the host held the brew marker): not a failure, the list is the index as it is.
  { re: /^brew update skipped \(a live apply is running on this host\): the list is against the index as it is$/, on: (_m, o) => void o.notes.push("brew: the dry run's brew update was skipped because a live apply was running on this host; its list is against the index as it is, so newer releases may be missing") },
  // The dry run's own brew update failed: its list is the index as it is.
  { re: /^brew update failed \(rc (\S+)\): the list is against the index as it is$/, on: (m, o) => void o.notes.push(`brew: the dry run's brew update failed (rc ${one(m[1]!)}); its list is against the index as it is, so newer releases may be missing`) },
  { re: /^notify: not configured\b/, on: () => {} },
  { re: /^relinked after upgrade: /, on: () => {} },
  // src/apply/kegs.ts: brew linkage --test exited 1 only for libraries a formula links but does not declare. Nothing is broken.
  { re: /^linkage: undeclared dependencies, not broken \(.*?\): (.*)$/, on: (m, o) => void o.notes.push(`linkage: ${one(m[1]!)} (undeclared in the formula, nothing broken; no action)`) },
  {
    // src/apply/restarts.ts: "<pkg>(<how>)" per service.
    re: /^restarted: (.*)$/,
    on: (m, o) => {
      const ok: string[] = [];
      for (const s of m[1]!.matchAll(/([^\s(]+)\(([^)]*)\)/g)) {
        const [n, how] = [one(s[1]!), s[2]!];
        if (/^(?:sys|user|sys,deferred|handed to .*)$/.test(how)) ok.push(n);
        else if (/FAILED/.test(how)) o.waiting.push(`${n}: its restart failed (${one(how)}); restart it by hand`);
        else o.held.push(`${n}: ${/not restarted/.test(how) ? one(how) : `not restarted (${one(how)})`}`);
      }
      if (ok.length) o.notes.push(`restarted: ${ok.join(", ")}`);
    },
  },
  // src/apply/firewall.ts: one part per entry that changed or has a problem.
  { re: /^firewall-allow: (\S+) allowed now$/, on: (m, o) => void o.notes.push(`firewall: ${one(m[1]!)} allowed through the application firewall`) },
  { re: /^firewall-allow: (\S+) refused: (.*)$/, on: (m, o) => void o.waiting.push(`${one(m[1]!)}: the firewall helper refused it (${one(m[2]!)}); fix its firewallAllow entry or the helper's grant`) },
  { re: /^firewall-allow: FAILED to (allow|remove stale entries of) (\S+)$/, on: (m, o) => void o.waiting.push(`${one(m[2]!)}: the firewall step failed to ${m[1]!}; read the run log`) },
  { re: /^firewall-allow: (\S+) NOT confirmed allowed after the add$/, on: (m, o) => void o.waiting.push(`${one(m[1]!)}: the firewall add was not confirmed by the check after it; read the run log`) },
  { re: /^firewall-allow: skipped, no helper installed at (\S+) \(run `oupdate firewall-grant` for the files to install\)$/, on: (m, o) => void o.waiting.push(`firewall: no helper at ${one(m[1]!)}; run \`oupdate firewall-grant\` and install what it prints`) },
  { re: /^casks need sudo:(.*)$/, on: (m, o) => void o.waiting.push(...words(m[1]!).map((n) => (SAFE_NAME.test(n) ? `${n}: run \`brew upgrade --cask ${n}\` in a terminal where sudo works` : `${one(n)}: it needs sudo; ${BY_HAND}`))) },
  { re: /^casks ROLLED BACK:(.*)$/, on: (m, o) => void o.waiting.push(...each(m[1]!, (n) => `${n}: its check failed after the upgrade, so the old version is back`)) },
  { re: /^casks held \(failed its check\):(.*)$/, on: (m, o) => void o.held.push(...each(m[1]!, (n) => `${n}: the newer version failed its check here; held until a later one`)) },
  { re: /^casks held \(rollback not finished\):(.*)$/, on: (m, o) => void o.waiting.push(...each(m[1]!, (n) => `${n}: putting back its old version did not finish; read the run log`)) },
  { re: /^casks held \(running\):(.*)$/, on: (m, o) => void o.held.push(...each(m[1]!, (n) => `${n}: it is running; the next run tries again`)) },
  { re: /^upgrades stopped by the time box, waiting for the next run:(.*)$/, on: (m, o) => void o.held.push(...each(m[1]!, (n) => `${n}: not tried, an earlier upgrade hit the time limit; the next run tries again`)) },
  // Listed by readDigest after the Type B flags, so a formula the flag notice already names is shown once.
  { re: /^held, reviewer cannot read the formula:(.*)$/, on: (m, o) => void o.unreadable.push(...words(m[1]!).map(one)) },
  { re: /^casks deferred:(.*)$/, on: (m, o) => void o.held.push(...each(m[1]!, (n) => `${n}: left for the end of the run and not tried (a step stopped first); the next run tries again`)) },
  {
    re: /^(?:casks )?FAILED:(.*)$/,
    on: (m, o) => {
      for (const n of words(m[1]!)) o.failed.add(n);
      o.waiting.push(...each(m[1]!, (n) => `${n}: the upgrade failed; read the run log`));
    },
  },
  { re: /^FAILED — (\S+)$/, on: (m, o, lane) => void o.waiting.push(`${one(m[1]!)}: the ${lane} step failed; read the run log`) },
  {
    re: /^FLAGGED — awaiting tap approval: (.*)$/s,
    lane: "brew",
    open: TAP_ITEM,
    on: (m, o) => {
      o.flagExplained = true;
      // Text after the approve hint was joined back only because it looked like an item: it is not one.
      let past = false;
      for (const raw of m[1]!.split("; ")) {
        const cut: number = past ? -1 : raw.indexOf(" — approve a tap by adding it to ");
        const item = cut < 0 ? raw : raw.slice(0, cut);
        const t = past ? null : item.match(TAP_ITEM);
        past ||= cut >= 0;
        if (!t) {
          if (item.trim()) o.waiting.push(`unrecognized: ${one(item)}`);
          continue;
        }
        const pkg = one(t[2]!);
        const untapped = t[1]!.match(/^\(untapped (\S+)\)$/);
        if (untapped) {
          o.held.push(`${pkg}: its tap ${one(untapped[1]!)} is no longer tapped: tap it again or uninstall the formula`);
          o.waiting.push(`${pkg}: run brew tap ${one(untapped[1]!)}, or brew uninstall ${pkg}`);
        } else if (t[1] === "(unresolved tap)") {
          o.held.push(`${pkg}: its tap could not be resolved`);
          o.waiting.push(`${pkg}: find which tap it comes from; read the run log`);
        } else {
          o.held.push(`${pkg}: its tap ${one(t[1]!)} is not approved yet`);
          o.waiting.push(`${pkg}: add the tap ${one(t[1]!)} to the approved-taps file to let the next run review it`);
        }
      }
    },
  },
  {
    re: /^(?:FLAGGED — )?trusted-tap cask\(s\) skipped \(no cask review path\):(.*)$/,
    lane: "brew",
    on: (m, o) => {
      o.flagExplained = true;
      for (const s of words(m[1]!)) {
        const n = one(s.replace(/\(.*$/, ""));
        o.held.push(`${n}: its tap is trusted but has no cask review path, so it was skipped`);
        o.waiting.push(`${n}: check it and upgrade it by hand`);
      }
    },
  },
  { re: /^FLAGGED(?: \(see notifications\))?$/, lane: "brew", on: (_m, o) => void (o.plainFlag = true) },
  { re: /^PINNED:(.*)$/, on: (m, o) => { for (const s of m[1]!.matchAll(/([^\s(]+)\(([^)]*)\)/g)) o.held.push(`${one(s[1]!)}: pinned (${one(s[2]!)})`); } },
  {
    // "<name>=<version>(<runs> runs, since <date>)", space-joined; a version can hold "(" itself. Text that is no item is shown, never dropped.
    re: /^STUCK:(.*)$/,
    on: (m, o) => {
      const rest = m[1]!.replace(STUCK_PART_ITEM, (_all, name: string, runs: string, since: string) => {
        o.waiting.push(`${one(name)}: pending for ${runs} runs since ${one(since)}; upgrade it by hand or find what blocks it`);
        return " ";
      });
      if (rest.trim()) o.waiting.push(`unrecognized: STUCK: ${one(rest)}`);
    },
  },
  {
    // src/apply/run-brew.ts: "<name> <version>", "<name> (record unreadable)", "<name> (hold unreadable)", space-joined.
    re: /^HELD by release check:(.*)$/,
    on: (m, o) => {
      const rest = m[1]!.replace(/\s*(\S+) (\((record|hold) unreadable\)|\(never judged \S+\)|[^\s(]\S*)/g, (_all, name: string, what: string, bad?: string) => {
        const n = one(name);
        const nj = /^\(never judged (\S+)\)$/.exec(what);
        if (nj) {
          o.held.push(`${n}: its release check could not judge ${one(nj[1]!)} in three tries and it was rolled back; a newer release is tried`);
          return "";
        }
        if (bad) o.waiting.push(`${n}: its release check ${bad} is unreadable, so it is held; fix or remove it (see the run log)`);
        else o.held.push(`${n}: its release check failed on ${one(what)} and it was rolled back; a newer release is tried`);
        return "";
      });
      if (rest.trim()) o.waiting.push(`unrecognized: HELD by release check:${one(rest)}`);
    },
  },
  { re: /^HELD: (.*)$/, on: (m, o) => { for (const s of m[1]!.split(", ")) o.held.push(`${one(s.replace(/ \(runs under it\)$/, ""))}: the updater runs under it, so the run does not upgrade it; upgrade it by hand between runs`); } },
  // The runtime formula the updater runs under was upgraded and its restarts are still pending (config `restart`): the next run retries them first.
  {
    re: /^RESTART PENDING: (.*)$/,
    on: (m, o) => {
      for (const s of m[1]!.split(", ")) {
        const e = /^(\S+) \((.*)\)$/.exec(s);
        o.waiting.push(e ? `${one(e[1]!)}: upgraded, restart pending (${one(e[2]!)}); retried at the start of the next run` : `unrecognized: RESTART PENDING: ${one(s)}`);
      }
    },
  },
  { re: /^RESTART RECORDS IGNORED: (.*)$/, on: (m, o) => { for (const s of m[1]!.match(/"(?:[^"\\]|\\.)*"|[^,\s][^,]*/g) ?? []) o.waiting.push(`${one(s.startsWith('"') ? jsonName(s) : s)}: a file in the pending-restarts directory that is not a formula record is ignored; remove it`); } },
  // A FAIL, a failed step or a check that could not run needs a person; a PASS or a wait is a note.
  {
    re: /^release check: (.*)$/,
    on: (m, o) => {
      for (const note0 of rcNotes(m[1]!)) {
        // The request for the root step (apply.tailscaleRootCopy.request) is the last bracket of a wait: taken off here, and said after the wait's own line (below).
        const req = /^(.*) \((asked for the root step to [^()]+|the request for the root step to [^()]+|not asked for the root step to [^()]+)\)$/.exec(note0);
        const note = req ? req[1]! : note0;
        // The flag of a failed request repeats what the wait says: the wait line carries it.
        if (/^tailscale: the request for the root step to /.test(note0)) continue;
        const before = o.waiting.length;
        // A tailscale check left open when the root copy was set up waits on a person for ever (apply.tailscaleRootCopy): decide it or clear it by hand.
        const open = /^tailscale: a check of (.+?) from before the root copy is open/.exec(note);
        // This host's turn is stuck, so every later host waits: a person has to act, on a host with the root-copy key or without it (the note is one fragment, run-brew.ts).
        // The root-copy flow (tailscale-root-copy.ts): the check waits for the root step, a superseded release ended, the keg is back and the copy is not.
        const wait = /^tailscale: waiting for the root step to (\S+)(?: \(the daemon is on a third version (\S+)\))?(?: \(the daemon answering runs (\S+), but ([^()]+)\))?(?: \(((?:the root copy job|the daemon's version) [^()]+)\))?$/.exec(note);
        const stuckGate = /^tailscale \S+ FAIL, rolled back to (\S+) \(held\), its check waits for its owner \((.+)\)$/.exec(note);
        const restOff = /^tailscale \S+ FAIL, keg rolled back to (\S+) \(held\), the daemon is on (\S+) but not from the root copy \((.+)\): check the job$/.exec(note);
        const sup = /^tailscale: (\S+) superseded(?: by (\S+))? before the root step ran, keg back on (\S+)$/.exec(note);
        const supStuck = /^tailscale: (\S+) superseded, not ended: (.+)$/.exec(note);
        const rest = /^tailscale \S+ FAIL, keg rolled back to (\S+) \(held\), (.+): root restore needed$/.exec(note);
        const unread = /^tailscale (\S+) FAIL, keg rolled back to (\S+) \(held\), (.+), waiting for it$/.exec(note);
        const rootFailed = /^tailscale: the root step failed(?:: (.+))?$/.exec(note);
        const gone = /^tailscale: (?:apply\.tailscaleRootCopy is gone|its root-copy mark cannot be read) while its root-copy check is open$/.test(note);
        const daemonOff = /^tailscale: the daemon runs (\S+), not (\S+): root restore needed$/.exec(note);
        const backRead = /^tailscale: the keg is back on (\S+)(, but | and )(.+)$/.exec(note);
        const held = /^tailscale held at this host's turn: (.+?)(?: \(later hosts wait, see docs\/tailscale-upgrades\.md\))?$/.exec(note);
        const cannot = /^tailscale: cannot read (.+) \(later hosts wait, see docs\/tailscale-upgrades\.md\)$/.exec(note);
        const jobWhy = wait?.[4] ?? wait?.[5];
        // A read that failed says which read failed and that it is read again at the next run; it names no root action. Only a daemon read on another version, with the job running the copy, sends the operator to the root step.
        const third = wait?.[2] ? ` (the daemon is on a third version, ${wait[2]})` : "";
        // Chosen by the job state first: a job that is not running or runs another program is "check the job" (and says too that the version could not be read); only an unread job, or a running job with the
        // version unread, is "read again".
        const checkJob = jobWhy !== undefined && /^the root copy job (?:is not running|runs )/.test(jobWhy);
        if (wait && jobWhy !== undefined && !checkJob) o.waiting.push(`tailscale: the keg is on ${wait[1]}${wait[3] ? ` and the daemon answering runs ${wait[3]}` : ""}, but ${one(jobWhy)}${third}; it is read again at the next run, and oUpdate restarts nothing and waits with no time limit (docs/tailscale-upgrades.md)`);
        else if (wait && jobWhy !== undefined) o.waiting.push(`tailscale: the keg is on ${wait[1]}${wait[3] ? ` and the daemon answering runs ${wait[3]}` : ""}, but ${one(jobWhy)}${third}: check the job; oUpdate restarts nothing and waits with no time limit (docs/tailscale-upgrades.md)`);
        // The request's own words say the root step was taken back on purpose (a RESTORED or UNDONE result for this attempt): it is not "due" then.
        else if (wait) o.waiting.push(`tailscale: the keg is on ${wait[1]}, ${req && /taken back on purpose/.test(req[2]!) ? "its root step was taken back on purpose: run it again only if you want this release, or give the upgrade up and pin tailscale, else the next run tries it again" : "the root step has to run it"}${wait[2] ? ` (the daemon is on a third version, ${wait[2]})` : ""}; oUpdate restarts nothing and waits with no time limit (docs/tailscale-upgrades.md)`);
        else if (restOff) o.waiting.push(`tailscale: the keg is back on ${restOff[1]} and the daemon is on ${restOff[2]}, but not from the root copy (${one(restOff[3]!)}): check the job; the way out is in docs/tailscale-upgrades.md`);
        else if (sup) o.notes.push(`tailscale: ${sup[1]} was superseded${sup[2] ? ` by ${sup[2]}` : ""} before the root step ran; the keg is back on ${sup[3]} and the check ended`);
        else if (supStuck) o.waiting.push(`tailscale: ${supStuck[1]} was superseded but its keg could not be put back (${one(supStuck[2]!)}); the way out is in docs/tailscale-upgrades.md`);
        else if (rest) o.waiting.push(`tailscale: the keg is back on ${rest[1]} and the daemon is not (${one(rest[2]!)}): the root step has to restore the copy; the way out is in docs/tailscale-upgrades.md`);
        else if (rootFailed) o.waiting.push(`tailscale: the root step failed${rootFailed[1] ? ` (${one(rootFailed[1])})` : ""}; read the root step's log before anything else: the check keeps waiting and the daemon decides (docs/tailscale-upgrades.md)`);
        else if (unread) {
          const why = unread[3]!;
          const advice = /^its root-copy mark cannot be read/.test(why)
            ? "fix the record's root-copy mark or remove the pending record"
            : /^the root copy job could not be read/.test(why)
              ? "read the job again (launchctl print) and the daemon, or remove the pending record"
              : /^the daemon's version could not be read/.test(why)
                ? "read the daemon's version again (tailscale status), or remove the pending record"
                : /^the root copy job runs /.test(why)
                  ? "check the job (it runs another program) and the daemon, or remove the pending record"
                  : `check the job and the daemon first, run the root step's restore only if the daemon is confirmed not on ${unread[2]}${/^the root copy job is not running and the daemon's version could not be read/.test(why) ? " or if no daemon answers at all" : ""}, or remove the pending record`;
          o.waiting.push(`tailscale: ${unread[1]} failed and its keg is back on ${unread[2]}, but ${one(why)}; the check waits with no limit and asks again every run: ${advice} (docs/tailscale-upgrades.md)`);
        }
        else if (stuckGate) o.waiting.push(`tailscale: failed and rolled back to ${stuckGate[1]}, but its check waits for its owner (${one(stuckGate[2]!)})${/the root copy job (?:is not running|runs )/.test(stuckGate[2]!) ? ": check the job" : ""}; no failure notice is sent for this wait, and it is asked again every run (docs/tailscale-upgrades.md)`);
        else if (daemonOff) o.waiting.push(`tailscale: the keg is back on ${daemonOff[2]} and the daemon runs ${daemonOff[1]}: the root step has to restore the copy; the way out is in docs/tailscale-upgrades.md`);
        else if (backRead) o.waiting.push(`tailscale: the keg is back on ${backRead[1]}${backRead[2]}${oneKeepingCheckJob(backRead[3]!)}${/root restore needed$/.test(backRead[3]!) ? "; the root step has to restore the copy" : /check the job$/.test(backRead[3]!) ? "" : "; check the job and the daemon"}; the way out is in docs/tailscale-upgrades.md`);
        else if (gone) o.waiting.push("tailscale: a root-copy check is open but apply.tailscaleRootCopy is no longer set or its mark cannot be read; set it again or finish by hand (docs/tailscale-upgrades.md)");
        else if (cannot) {
          // "host (why)" items, read from the whole text (one() would cut the list at 200 characters and drop a host past the cut). Only a host that timed out or was unreachable is quiet: it may be asleep or off,
          // and is asked again at the next run. Any other reason, a missing one and a word a custom reader writes included, still asks: nothing says that no one has to act.
          const hosts = [...cannot[1]!.matchAll(/(\S+) \(([^)]*)\)/g)].map((x) => ({ host: one(x[1]!), why: one(x[2]!) }));
          const quiet = hosts.filter((h) => h.why === "timeout" || h.why === "unreachable");
          const ask = hosts.filter((h) => !quiet.includes(h));
          if (!hosts.length) o.waiting.push(`tailscale: cannot read ${one(cannot[1]!)}, so this host and every later one hold it; fix the login or the connection (docs/tailscale-upgrades.md)`);
          if (ask.length) o.waiting.push(`tailscale: cannot read ${ask.map((h) => `${h.host} (${h.why})`).join(" and ")}, so this host and every later one hold it; fix the login or the connection (docs/tailscale-upgrades.md)`);
          for (const h of quiet) o.notes.push(`tailscale: ${h.host} did not answer (${h.why}) and is asked again at the next run; this host and every later one hold it (docs/tailscale-upgrades.md)`);
        }
        else if (held) o.waiting.push(`tailscale: held at this host's turn, every later host waits (${one(held[1]!)}); the way out is in docs/tailscale-upgrades.md`);
        else if (open) o.waiting.push(`tailscale: a check of ${open[1]} from before the root copy is open and is kept as it is; decide it or clear it by hand before removing tailscaleRootCopy (docs/tailscale-upgrades.md)`);
        // A not-now note carries the operator's own text, which may say "failed": it is a note, never a wait on you.
        else if (RC_NOT_NOW.test(note) || (RC_NOT_JUDGED.test(note) && !/, rollback waits \(/.test(note)) || !RC_BAD.test(note)) o.notes.push(`release check: ${one(note)}`);
        // A FAILED part naming the check already waits on you for it.
        else if (!o.failed.has(`release-check:${note.match(/^[^\s:]+/)?.[0] ?? ""}`)) o.waiting.push(`release check: ${one(note)}; read the run log`);
        // What was done about asking for the root step, in the wait's own line.
        if (req && wait && o.waiting.length > before) {
          const t = req[2]!;
          const said = /^asked for the root step to /.test(t) ? `${one(t)}, not asked again` : one(t);
          o.waiting[o.waiting.length - 1] = o.waiting[o.waiting.length - 1]!.replace(/ \(docs\/tailscale-upgrades\.md\)$/, () => `; ${said} (docs/tailscale-upgrades.md)`);
        }
      }
    },
  },
  // src/apply/pinned-daemon.ts: the tailscale keg moved and the daemon runs a pinned copy outside it.
  {
    re: /^keg moved, daemon on pinned copy (?:(\d+(?:\.\d+)+)(?: BEHIND the keg (\d+(?:\.\d+)+))?|\(version not read\))$/,
    on: (m, o) => {
      if (m[1] === undefined) o.waiting.push("tailscale: the daemon runs a pinned copy whose version was not read; check it");
      else if (m[2] !== undefined) o.waiting.push(`tailscale: the daemon runs a pinned copy ${m[1]}, behind the keg ${m[2]}; move the pin`);
      else o.notes.push(`tailscale: the keg moved, the daemon runs a pinned copy ${m[1]}`);
    },
  },
  // The same note for a daemon that runs from a root-owned copy on purpose (apply.tailscaleRootCopy). A note only when the job runs the configured copy and its version was read and is not
  // newer than the keg; every other text of the step is a thing to check.
  {
    re: /^root copy (\d+(?:\.\d+)+) \(intended\)(?:, BEHIND the keg (\d+(?:\.\d+)+): root step due|, keg revision (_\d+) not compared)?$/,
    on: (m, o) => {
      if (m[2] !== undefined) o.waiting.push(`tailscale: the daemon runs from the configured root copy, version ${m[1]}, behind the keg ${m[2]}: root step due`);
      // A revision of the same release: nothing can be done about it, so it is a note, not something that waits on you.
      else if (m[3] !== undefined) o.notes.push(`tailscale: the daemon runs from the configured root copy, version ${m[1]}; the keg is a revision (${m[3]}) of that release, which the daemon's version does not show, so whether the root step is due is not known`);
      else o.notes.push(`tailscale: the daemon runs from the configured root copy, version ${m[1]}`);
    },
  },
  { re: /^root copy (\d+(?:\.\d+)+) \(intended\), restored to (\d+(?:\.\d+)+), the keg is (\d+(?:\.\d+)+)$/, on: (m, o) => void o.notes.push(`tailscale: the daemon runs from the root copy restored to ${m[2]} (version ${m[1]}); the keg is ${m[3]}`) },
  { re: /^root copy job (\S+) is not running from (\S+)$/, on: (m, o) => void o.waiting.push(`tailscale: the root copy's job ${m[1]} is not running from ${m[2]}; check it`) },
  { re: /^root copy job (\S+) could not be read$/, on: (m, o) => void o.waiting.push(`tailscale: the root copy's job ${m[1]} could not be read (launchctl print failed, timed out or showed no state or program); check it`) },
  { re: /^root copy \(version not read\), not compared with the keg$/, on: (_m, o) => void o.waiting.push("tailscale: the root copy's version was not read, so it was not compared with the keg; check it") },
  { re: /^root copy (\d+(?:\.\d+)+), keg version not read, not compared$/, on: (m, o) => void o.waiting.push(`tailscale: the root copy runs ${m[1]}; the keg's version was not read, so they were not compared`) },
  { re: /^root copy (\d+(?:\.\d+)+), NEWER than the keg (\d+(?:\.\d+)+)$/, on: (m, o) => void o.waiting.push(`tailscale: the root copy runs ${m[1]}, newer than the keg ${m[2]} in use (after a keg rollback?); check it`) },
  { re: /^GATEKEEPER pending: (.*)$/s, open: /^[^\s:]+: (?:\d+ unapproved|not checked|app bundle (?:kept|not checked))/, on: (m, o) => { for (const n of m[1]!.split("; ")) o.waiting.push(`Gatekeeper: ${one(n)}`); } },
  { re: /^app bundles released: (\S+(?:, \S+)*)$/, lane: "brew", on: (m, o) => void o.notes.push(`brew: app bundles released from quarantine: ${one(m[1]!)}`) },
  { re: /^(\S+) QUARANTINED — unreviewed install, not restarting \((.*)\)$/, on: (m, o) => void o.waiting.push(`${one(m[1]!)}: an unreviewed install is quarantined and not restarted; review it (${one(m[2]!)})`) },
  { re: /^(\S+) quarantined — not restarting \(see (.*)\)$/, on: (m, o) => void o.waiting.push(`${one(m[1]!)}: quarantined and not restarted; review it (${one(m[2]!)})`) },
  { re: /^(\S+) on hold\b.* — not restart(?:ing|ed)\b/, open: /^release: rm /, on: (m, o) => void o.held.push(one(m[0]!)) },
  { re: /^(\S+) stale — (.*)$/, on: (m, o) => (/FAILED|not handed off/.test(m[2]!) ? o.waiting : o.notes).push(`${one(m[1]!)}: still runs an old version; ${one(m[2]!)}`) },
  // src/apply/kegs.ts notes.
  { re: /^restarted onto new keg: (.*)$/, on: (m, o) => void o.notes.push(`restarted onto the new keg: ${words(m[1]!).map(one).join(", ")}`) },
  { re: /^STALE KEG: (.+) still running from a deleted keg$/, on: (m, o) => {
    // One note names every stale package: "pkg(outcomes) pkg(outcomes)". The advice is per package: a root-copy host's old tailscale daemon is never restarted here (unload that job), any other package is restarted.
    const bucket: Record<StaleAdvice, string[]> = { unload: [], check: [], restart: [], held: [] };
    for (const item of topLevelWords(m[1]!)) for (const a of itemAdvice(item)) bucket[a].push(item);
    const { unload, check, restart, held } = bucket;
    // An item whose only outcome is the restart, and which names the service that still holds the keg (kegs.ts, OUP-718): nobody is to restart by hand; that service's waiter restarts it, in the service's own words.
    for (const item of held) {
      const s = item.match(HELD_ITEM);
      const st = s ? heldStateOf(s[2]!) : undefined;
      o.waiting.push(`${one(item)}: still running from a deleted keg; ${st ? HELD_ADVICE[st](one(s![1]!)) : "restart it (see the run log)"}`);
    }
    // A pid that may be a deferred service, its label unknown while launchd's lists were unreadable: never "restart it by hand", that would cut the service off.
    if (check.length) o.waiting.push(`${one(check.join(" "))}: still running from a deleted keg; ${CHECK_ADVICE}`);
    if (restart.length) o.waiting.push(`${one(restart.join(" "))}: still running from a deleted keg; restart it (see the run log)`);
    if (unload.length) o.waiting.push(`${one(unload.join(" "))}: still running from a deleted keg; on a root-copy host it is never restarted here, unload that job (see the run log)`);
  } },
  { re: /^STALE KEG: (\S+) handed to (\S+) \((.*)\)$/, on: (m, o) => void o.notes.push(`${one(m[1]!)}: on a deleted keg, its restart handed to ${one(m[2]!)} (${one(m[3]!)})`) },
  { re: /^STALE KEG: (\S+) not handed to (.*)$/, on: (m, o) => void o.waiting.push(`${one(m[1]!)}: still on a deleted keg and not handed to ${one(m[2]!)}; restart it`) },
  { re: /^LINKAGE CHECK FAILED: /, on: (m, o) => void o.waiting.push(`${one(m.input!)}; read the run log`) },
  { re: /^STALE-KEG CHECK FAILED: /, on: (m, o) => void o.waiting.push(`${one(m.input!)}; read the run log`) },
  { re: /^owner restart (?:waiter )?FAILED\b/, on: (m, o) => void o.waiting.push(one(m.input!)) },
  { re: /^owner restart waiter: .*restart interrupted before this host moved to a root copy/, on: (m, o) => void o.waiting.push(one(m.input!)) },
  { re: /^owner restart (?:waiter:|waiter started|waiter starts after|waiter deferred|for the release check:)/, on: (m, o) => void o.notes.push(one(m.input!)) },
  { re: /^\S+ waiter: /, open: true, on: (m, o) => void (/FAILED/.test(m.input!) ? o.waiting : o.notes).push(one(m.input!)) },
  { re: /^(?:LINKAGE FAILED|UNLINKED KEG): /, open: /^fix: /, on: (m, o) => void o.waiting.push(one(m.input!)) },
  { re: /^outdated --fetch-HEAD FAILED\b/, on: (m, o) => void o.waiting.push(one(m.input!)) },
  { re: /^WARNING: /, on: (m, o) => void o.waiting.push(one(m.input!)) },
  { re: /^ERROR — (.*)$/, on: (m, o, lane) => void o.waiting.push(`${lane}: ${one(m[1]!)}; read the run log`) },
  // The bun lane's integrity check is off for the whole lane: nothing failed, a reader should look.
  { re: /^flag: (.*)$/, lane: "npm", on: (m, o, lane) => void o.waiting.push(`${lane}: ${one(m[1]!)}`) },
  { re: /^not completed(?: — still pending: (.*))?$/, lane: "npm", on: (m, o, lane) => void o.waiting.push(`${lane}: the step did not finish${m[1] ? `; still pending: ${one(m[1])}` : ""}`) },
  // An app bundle with a release block: a turn that is not now, a version that was not judged or is held on this host. Notes, never a wait on a person (a hold has its own held: or FAILED: row).
  { re: /^(\S+) waits: before says not now(?:: (.*))?$/, on: (m, o) => void o.notes.push(`${one(m[1]!)}: waits, before says not now${m[2] ? `: ${one(m[2])}` : ""}`) },
  { re: /^(\S+): (\S+) not judged, tried again later(?:: (.*))?$/, on: (m, o) => void o.notes.push(`${one(m[1]!)}: ${one(m[2]!)} not judged, tried again later${m[3] ? `: ${one(m[3])}` : ""}`) },
  { re: /^(\S+): the installed version changed while the release was prepared$/, on: (m, o) => void o.notes.push(`${one(m[1]!)}: the installed version changed while the release was prepared, nothing was moved`) },
  { re: /^app bundle record of no configured entry: (.*)$/, on: (m, o) => void o.waiting.push(`app bundle record of no configured entry: ${one(m[1]!)}; put the entry back or remove the record`) },
  { re: /^(\S+): (\S+) is held on this host$/, on: (m, o) => void o.notes.push(`${one(m[1]!)}: ${one(m[2]!)} is held on this host`) },
  // An app bundle: "<name> held: <why>", "<name> FAILED: <why>", "<name> <old> → <new> (<restart>)".
  // Its reason can carry "; " between release surface findings, each "<path>: <why>".
  { re: /^(\S+) held: (.*)$/, open: /^[^\s:;]+: /, on: (m, o) => void (o.apps.has(m[1]!) || o.held.push(`${one(m[1]!)}: ${one(m[2]!)}`)) },
  { re: /^(\S+) FAILED: (.*)$/, on: (m, o) => void o.waiting.push(`${one(m[1]!)}: ${one(m[2]!)}; read the run log`) },
  // An app bundle with stageOnly: verified and kept beside the app, never installed by oUpdate: it waits for a person (never an update, never a failure).
  { re: /^(\S+) staged: (.*)$/, on: (m, o) => void o.waiting.push(`${one(m[1]!)}: ${one(m[2]!)}`) },
  { re: /^(\S+) \S+ → (\S+) \(.*\)$/, lane: "brew", on: (m, o) => void o.updated.push(`${one(m[1]!)} ${one(m[2]!)}`) },
  {
    // Installed, then found off the reviewed version: the install already happened.
    re: OFF_VERSION,
    lane: "npm",
    on: (m, o) => { for (const s of m[1]!.matchAll(/([^\s,]+) installed ([^\s,]+), reviewed ([^\s,]+)/g)) o.waiting.push(`${one(s[1]!)}: installed at ${one(s[2]!)}, but the review covered ${one(s[3]!)}; read the run log`); },
  },
  {
    // One package held, the rest of the lane went on (npm.ts).
    re: /^FLAGGED — held ([^:]+): (.*)$/s,
    lane: "npm",
    open: true,
    on: (m, o, lane) => {
      o.held.push(`${lane} ${one(m[1]!)}: ${one(m[2]!)}`);
      o.waiting.push(`${lane} ${one(m[1]!)}: read the reason, then update it by hand or wait for a newer release`);
    },
  },
  {
    re: /^(?:FLAGGED|STRUCTURAL FLAG)\b(?: — )?(.*)$/s,
    lane: "npm",
    open: true,
    on: (m, o, lane) => {
      const why = one(m[1]!.replace(/^FLAG:\s*/, "")) || "the review held it (see the run log)";
      o.held.push(`${lane} (whole batch): ${why}`);
      o.waiting.push(`${lane}: read the reason, then update the globals yourself or wait for a newer release`);
    },
  },
];

// src/apply/run-release.ts and release-checks.ts notes, joined by ", " though a note can carry ", "
// itself: a piece starts a new note only when it reads as one and does not follow a "(held)".
const RC_START = /^\S+(?::| \S+ (?:PASS|FAIL|check |not checked|not judged|never judged)| (?:upgrade changed|not checked|not upgraded|upgraded unchecked|waits for|release check error))/;
const HOLD_END = "(later hosts wait, see docs/tailscale-upgrades.md)";
const RC_NOT_NOW = /^\S+ waits: before says not now/;
const RC_BAD = /\bFAIL|rollback waits|failed|could not run|unreadable|\berror\b/;
// A version that was not judged is neither good nor bad, whatever words the check's own last line carries.
const RC_NOT_JUDGED = /^\S+:? \S+ (?:not|never) judged\b/;
function rcNotes(text: string): string[] {
  const pieces: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && c === "," && text[i + 1] === " ") {
      pieces.push(text.slice(from, i));
      from = i + 2;
    }
  }
  pieces.push(text.slice(from));
  const notes: string[] = [];
  for (const p of pieces) {
    const prev = notes.at(-1);
    // The hold of this host's turn ends at its own closing words: what follows is a note of its own (run-brew.ts), however it begins.
    if (prev !== undefined && !RC_NOT_NOW.test(p) && !RC_NOT_NOW.test(prev) && (prev.endsWith("(held)") || (!RC_START.test(p) && !prev.endsWith(HOLD_END)))) notes[notes.length - 1] = `${prev}, ${p}`;
    else notes.push(p);
  }
  return notes;
}

const UNRECOGNIZED: Part = { re: /^/, on: (m, o) => void o.waiting.push(`unrecognized: ${one(m.input!)}`) };
// The bun globals lane writes the npm lane's parts (npmSection with a bun backend).
const partFor = (frag: string, lane: string) => PARTS.find((p) => (!p.lane || p.lane === (lane === "bun" ? "npm" : lane)) && p.re.test(frag));

// An item's bracket may end with ", <service> <state words>" (kegs.ts: the deferred service that has the package, and what its waiter is doing); the stale-keg tail has its own pattern, STUCK_SINCE serves the brew items too.
const STUCK_ITEM = new RegExp(`([^\\s(\\]]+)${STUCK_TAIL_SINCE} `, "g");
const STUCK_TAIL = new RegExp(`^(?:(.*?) )?\\[((?:[^\\s(\\]]+${STUCK_TAIL_SINCE} )+)\\]$`);

/** One summary line's parts: split on the writers' "; ", joined back where a part carries "; " itself. */
function readLine(text: string, lane: string, o: Out) {
  const groups: { part: Part; text: string }[] = [];
  // The npm lane's parts come from the one reader the shadow report uses too (a hold's reason stays whole).
  for (const raw of lane === "npm" || lane === "bun" ? npmParts(text) : text.split("; ")) {
    let frag = raw.trim();
    // kegs.ts ends its note with " [<pkg>(N runs, since D) ... ]": the packages stale run after run. Only the brew lane carries it (the stale-keg step), so reviewer text in another lane cannot forge one.
    const st = lane === "brew" ? frag.match(STUCK_TAIL) : null;
    if (st) {
      for (const s of st[2]!.matchAll(STUCK_ITEM)) {
        // The advice is read from the whole line, by the helper the note uses: the tail closes the line, after every "; " part, and the package's own item is not in the tail.
        const adv = staleAdviceOf(text, s[1]!);
        const state = s[5] !== undefined ? heldStateOf(s[5]) : undefined;
        const held = s[4] !== undefined && state !== undefined ? HELD_ADVICE[state](one(s[4])) : undefined;
        // A service that has it AND another process of it that needs a person: one sentence, never both advices side by side. When the note's only other outcome for the package is its restart (advice "held", OUP-718), there is no other process to name: the waiter's words alone.
        const says = held === undefined ? STUCK_ADVICE[adv ?? "restart"] : adv === "restart" ? `${held}; another process also holds it: read the run log for each process before any restart by hand` : adv === undefined || adv === "held" ? held : STUCK_ADVICE[adv];
        o.waiting.push(`${one(s[1]!)}: still on a deleted keg for ${s[2]} runs since ${one(s[3]!)}; ${says}`);
      }
      frag = (st[1] ?? "").trim();
    }
    if (!frag) continue;
    const part = partFor(frag, lane);
    const prev = groups.at(-1);
    if (!part && prev?.part.open && (prev.part.open === true || prev.part.open.test(frag))) prev.text += `; ${frag}`;
    else groups.push({ part: part ?? UNRECOGNIZED, text: frag });
  }
  for (const g of groups) g.part.on(g.text.match(g.part.re)!, o, lane);
}

/** How one extension lane's summary row is worded: the Claude plugins and the Pi packages (the settings lane and the pin lane, one row each) share the row grammar (extensions/lane.ts). */
interface RowKind {
  /** The summary row's label and the prefix of the digest lines. */
  row: string;
  eco: string;
  /** The held item's kind, and the word in "read the <word> diff". */
  kind: string;
  word: string;
  /** The lane's restart parts, each with what the digest says of it (the Pi row carries the settings lane's and the pin lane's). */
  restart: Record<string, string>;
  /** A part that is a note: a file the lane reads is not there, or what a dry run would write. */
  missing?: RegExp;
  /** A part that says nothing new (a dry run found the pin's bundle there). */
  quiet?: RegExp;
}
const PLUGIN_ROW: RowKind = { row: "plugins", eco: "claude-plugin", kind: "Claude Code plugin", word: "plugin", restart: { "restart sessions to apply": "restart Claude Code sessions to load the updated plugins" } };
const PI_ROW: RowKind = { row: "pi-packages", eco: "pi-package", kind: "Pi package", word: "package", restart: { "reload needed": "reload Pi sessions to load the updated packages", "new pin applies at the next launch": "new pin applies at the next launch" }, missing: /^no \S.*$|^would write bundle of \S+@\S+$/, quiet: /^\S+@\S+ bundle present$/ };

const PLUGIN_UPDATED = /^(\S+) (\S+) -> (\S+) updated$/;
const PLUGIN_HELD = /^(\S+) (\S+) -> (\S+) held \((.*)\) waive sha256 ([0-9a-f]{64})$/;
/** A hold with no waiver offered (a candidate the update could only roll back). */
const PLUGIN_HELD_NO_WAIVER = /^(\S+) (\S+) -> (\S+) held \((.*)\)$/;
/**
 * The pieces a reason carries after a raw "; " (pin.ts "; move <dir> away and run again", lane.ts "; fix it or remove it by hand; nothing was checked or written)" and
 * the rollback's "<file> could not be removed (rm rc=1): remove it by hand"). A closed set: any other fragment is a part of its own, so a producer's new part can only
 * ever show as an extra fragment (still Waiting), never be swallowed into a failure.
 */
const REASON_CONTINUATION = /^(?:fix it or remove it by hand$|nothing was checked or written\)?$|move \S.* away and run again\)?$|\S.* could not be removed \(rm [^)]*\): remove it by hand\)?$)/;
/** The row's parts split on "; ". A FAILED (...) part with an open parenthesis takes the next fragment only when it is one of those known continuations. */
function parenParts(text: string): string[] {
  const count = (s: string, c: string) => s.split(c).length - 1;
  const out: string[] = [];
  let open = false;
  for (const frag of text.split("; ")) {
    if (open && REASON_CONTINUATION.test(frag.trim())) {
      out[out.length - 1] += `; ${frag}`;
      open = count(out.at(-1)!, "(") > count(out.at(-1)!, ")");
    } else {
      out.push(frag);
      open = (/ FAILED \(|^FAILED \(/.test(frag)) && count(frag, "(") > count(frag, ")");
    }
  }
  return out;
}
/** One extension lane row (claude-plugins.ts, pi.ts), "<label>: part; part": updates, holds with the waiver that clears them, failures and notes. */
function laneRow(row: string, o: Out, k: RowKind) {
  const at = row.indexOf(": ");
  const label = one(at < 0 ? row : row.slice(0, at));
  const parts = at < 0 ? [] : parenParts(row.slice(at + 2));
  if (at < 0) o.waiting.push(`${k.row}: ${one(row)}`);
  for (const part of parts) {
    const t = part.trim();
    const up = t.match(PLUGIN_UPDATED);
    const held = t.match(PLUGIN_HELD);
    const heldFor = held ? undefined : t.match(PLUGIN_HELD_NO_WAIVER);
    if (up) o.updated.push(`${k.row} (${label}): ${one(up[1]!)} ${one(up[2]!)} -> ${one(up[3]!)}`);
    else if (held) {
      const [, id, , to, why, hash] = held;
      o.held.push(`${one(id!)} (${label}, ${k.kind}): ${one(why!)}`);
      // A hold on files that cannot be read logs their names, not a diff.
      const read = /^\S+( \+\d+)? cannot be read as text, /.test(why!) ? "an agent reads the held files" : `read the ${k.word} diff`;
      o.waiting.push(
        SAFE_NAME.test(id!) && SAFE_NAME.test(to!)
          ? `${one(id!)} (${label}): ${read} in the run log; to take it, \`oupdate waive add --state-dir <apply.stateDir> --eco ${k.eco} --name ${id} --version ${to} --sha256 ${hash} --reason <why> --who <you>\`, and the next run updates it`
          : `${one(id!)} (${label}): ${read} in the run log; its name has unusual characters, see the run log for the waiver`,
      );
    } else if (heldFor) {
      const [, id, , , why] = heldFor;
      o.held.push(`${one(id!)} (${label}, ${k.kind}): ${one(why!)}`);
      o.waiting.push(`${one(id!)} (${label}): no waiver clears this hold; the ${k.word} is not updated by oupdate until the candidate has no lockfile, or update it by hand`);
    } else if (/^\d+ current$|^\S+ \S+ -> \S+ behind\b/.test(t)) continue; // the Behind block lists what is behind
    else if (/^\S+ unknown \(|^\d+ project-scope not checked$|^no plugins\/installed_plugins\.json$/.test(t)) o.notes.push(`${k.row} (${label}): ${one(t)}`);
    else if (Object.hasOwn(k.restart, t)) o.notes.push(`${k.row} (${label}): ${k.restart[t]}`);
    else if (k.quiet?.test(t)) continue;
    else if (k.missing?.test(t)) o.notes.push(`${k.row} (${label}): ${one(t)}`);
    else {
      // The settings lane and the pin lane both say a damaged shared verdicts file: once is enough.
      // Any other hold a waiver clears (a pinned version): the hash goes first, where the line's cut cannot reach it.
      const sha = /\) waive sha256 ([0-9a-f]{64})\)?$/.exec(t)?.[1];
      const i = t.indexOf(" (");
      const w = sha && i > 0 ? `${k.row} (${label}): ${one(t.slice(0, i))} (waive sha256 ${sha}, the run log has every file name and the command) ${one(t.slice(i + 1))}` : `${k.row} (${label}): ${one(t)}`;
      if (!o.waiting.includes(w)) o.waiting.push(w);
    }
  }
}

export function renderDigest(a: DigestInput): string {
  const lines = a.log.split("\n");
  const at = Math.max(lines.lastIndexOf(`=== ${a.host} summary ===`), lines.findIndex((l) => l.startsWith(`=== ${a.host} dry-run summary`)));
  const out: string[] = [`# ${a.host}: ${a.date}`, ""];
  if (at < 0) {
    out.push("The run did not reach its summary, so nothing here is certain. Open the run log.", "");
    return out.join("\n");
  }
  const dry = lines[at]!.includes("dry-run");
  const body = lines.slice(0, at);
  const o: Out = { up: {}, updated: [], would: [], held: [], unreadable: [], waiting: [], notes: [], apps: new Set(), failed: new Set() };
  const heldNames = new Set<string>();
  const run = readRunBlock(lines, at, { host: a.host, end: (l) => /^=== /.test(l) });

  // The loud freshness lines (freshness.ts) come first, under the title.
  if (run.freshness.length) out.push(...run.freshness.map(one), "");
  if (run.aborted) o.waiting.push("the run was stopped and did not complete; read the run log");
  for (const { name: raw, kind } of run.typeB) {
    // A Claude Code plugin's FLAG is said by its plugins row (below), with the waiver that clears it.
    if (kind === "claude plugin") continue;
    if (heldNames.has(raw)) continue;
    heldNames.add(raw);
    const n = one(raw);
    o.held.push(`${n}: ${reasonFor(body, raw)}`);
    // An app bundle is no formula: the summary's "<name> held" is this same hold.
    if (kind === "app bundle") {
      o.apps.add(raw);
      o.waiting.push(`${n}: review its release, then update the app by hand`);
      continue;
    }
    const cmd = kind === "HEAD" ? `brew upgrade --fetch-HEAD ${raw}` : `brew upgrade ${raw}`;
    o.waiting.push(SAFE_NAME.test(raw) ? `${n}: review it, then upgrade it yourself with \`${cmd}\`` : `${n}: review it, then ${BY_HAND}`);
  }
  for (const ex of run.excluded) o.held.push(`${one(ex)}: excluded in your config`);

  // Every lane line, a repeated one too: a hold is never hidden by a later line.
  for (const { lane, text } of run.lanes) readLine(text, lane, o);
  for (const n of new Set(o.unreadable)) if (!heldNames.has(n) && !heldNames.has(n.split("/").at(-1)!)) o.held.push(`${n}: held, the reviewer cannot read the formula; it needs a manual look`);
  // The containers lane (containers.ts, compose-local.ts), read part by part: a failed up -d is an error that needs a person; a stale image,
  // a held, pinned or skipped service waits on the reader; an update and "age unknown" are notes; the rest needs nothing.
  for (const c of run.containers) {
    // The old-image parts are taken out before one() cuts: a long image name must not lose the words they are known by.
    const raw = c.split("; ");
    for (const part of raw.filter((p) => OLD_TAGGED.test(p))) o.notes.push(`containers: ${one(part)}`);
    const parts = raw.filter((p) => !OLD_TAGGED.test(p)).map(one);
    for (const part of parts.filter((p) => COMPOSE_PART.test(p))) {
      const f = part.match(/^FAILED: (.*)$/);
      if (f) o.waiting.push(`containers: ERROR ${f[1]!}; the service may be down, re-point it by hand`);
      else if (/^flag: /.test(part)) o.waiting.push(`containers: ${part}`);
      else if (/^updated service /.test(part)) o.notes.push(`containers: ${part}`);
    }
    const text = parts.filter((p) => !COMPOSE_PART.test(p)).join("; ");
    if (/^STALE |^flag: /.test(text)) o.waiting.push(`containers: ${text}`);
    else if (/age unknown/.test(text)) o.notes.push(`containers: ${text}`);
  }
  for (const row of run.plugins) laneRow(row, o, PLUGIN_ROW);
  for (const row of run.pi) laneRow(row, o, PI_ROW);
  // The model notices (apply/model-notices.ts): read only, so every line is a note. A model whose commit on disk is the hub's, and the per-folder
  // counts, need nothing; a newer release says so, and anything the check could not tell (an unchecked hub, an unknown repo or source) is shown as it is; a hand-recorded source has nothing on disk to compare, so when the hub answers with a commit that row is the summary's only; an unknown repo or an unchecked hub is a note like any other thing the check could not tell (OUP-703).
  for (const t of run.models) {
    const m = t.match(/^model (\S+): on disk ([0-9a-f]{7}), hub ([0-9a-f]{7})$/);
    if (m) {
      if (m[2] !== m[3]) o.notes.push(`models: ${m[1]!} has a newer release on the hub (on disk ${m[2]!}, hub ${m[3]!})`);
    } else if (/^model \S+: on disk unknown \(source recorded by hand\), hub [0-9a-f]{7}$/.test(t)) {
      // No commit on disk to compare, so it can never read as current: the summary keeps the row, the digest does not repeat it every day. Only a hub answer that is a commit is dropped here: an unknown repo (a typo in the source) or an unchecked hub falls to the Note below.
    } else if (/^\d+ models? with source unknown /.test(t) || !/^\S.*: \d+ models?$/.test(t)) o.notes.push(`models: ${one(t)}`);
  }
  // An installer entry that could not be checked (apply/installers.ts): a note, so that an entry never checked is not invisible.
  for (const t of run.installers) o.notes.push(`installers: ${one(t)}`);
  // The reviewer health line (reviewer-health.ts): the reviewer cannot answer, so every review holds; only the reader can fix its config.
  for (const t of run.reviewer) o.waiting.push(`reviewer: ${one(t)}`);
  // oUpdate's own config backup cleanup (backups.ts): a note; a delete that failed waits on the reader.
  for (const b of run.backups) (b.startsWith("WARNING: ") ? o.waiting : o.notes).push(one(b.replace(/^WARNING: /, "")));
  // The new-versions command's own failure lines (apply/new-versions.ts): the run is unharmed and the entries come again, so a note.
  for (const t of run.newVersions) o.notes.push(one(t));
  // The OS-update step (apply/run.ts): nothing pending is nothing; an install that took is an update; a warning, or any result that is not one of those, waits on the reader
  // (every one of them says a person has to act or look); the step's other log lines are notes.
  // What an earlier run left (the first os update line, "earlier result: ...") is judged as a result of its own, whatever this run's own result says; the same text twice is said once.
  const results = [...run.osNotes.filter((t) => t.startsWith(EARLIER_RESULT)).map((t) => t.slice(EARLIER_RESULT.length)), ...run.os].filter((t) => t !== "none pending");
  for (const t of run.osNotes) if (!t.startsWith(EARLIER_RESULT)) (t.startsWith("WARNING") ? o.waiting : o.notes).push(`os update: ${one(t)}`);
  for (const t of new Set(results)) {
    // "installed (version" is the success line; "not installed (a stop came ...)" and the other failures that contain the word are not.
    if (/ installed \(/.test(t) && !/\bnot installed\b|not applied|missing after|could not be read|FAILED|not been restarted|did not (?:apply|happen)/.test(t)) o.updated.push(`os update: ${one(t)}`);
    else o.waiting.push(`os update: ${one(t)}`);
  }
  // A line of the block that is no lane line (a hold text that broke across lines): shown, never dropped.
  for (const l of run.other) o.waiting.push(`unrecognized: ${one(l)}`);

  // A Type B flag or tap-approval item already says what the review held: no second, generic line.
  if (o.plainFlag && !heldNames.size && !o.flagExplained) o.waiting.push("brew: the review held something this run; read the notifications and the run log");
  for (const lane of ["bun", "npm", "brew"]) if (o.up[lane]?.length) o.updated.unshift(`${lane}: ${o.up[lane]!.join(", ")}`);
  const list = (title: string, items: string[], none: string) => out.push(`## ${title}`, ...(items.length ? items.map((i) => `- ${i}`) : [none]), "");
  if (dry) out.push("Dry run: nothing was applied.", "");
  list("Updated", dry ? [] : o.updated, "Nothing updated.");
  if (dry && o.would.length) list("Would update", o.would, "");
  list("Held", o.held, "Nothing is held.");
  list("Waiting on you", o.waiting, "Nothing waits on you.");
  if (o.notes.length) list("Notes", o.notes, "");
  // Every outdated package and how long it has been behind (freshness.ts), most behind first; nothing behind adds no block.
  if (run.behind.length) list("Behind", [...run.behind.slice(0, BEHIND_ROWS).map(one), ...(run.behind.length > BEHIND_ROWS ? [`+${run.behind.length - BEHIND_ROWS} more`] : [])], "");
  return out.join("\n");
}
