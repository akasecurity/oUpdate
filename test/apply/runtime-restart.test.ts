// OUP-483: the formula the updater runs under is upgraded in the run, its restarts follow, and no hold stays open past the run.
import { describe, expect, test } from "bun:test";
import type { RuntimeRestart } from "../../src/apply/config.ts";
import type { Exec } from "../../src/apply/exec.ts";
import { pendingRestartDir, pendingRestarts, runRestarts } from "../../src/apply/runtime-restart.ts";
import { applyHost, fakeHost, fakeTypeB, testConfig, type HostScript } from "./host-fixture.ts";
import { scripted } from "./helpers.ts";
import { renderDigest } from "../../src/host/digest.ts";

const BIN = "/brew/Cellar/bun/1.2.0/bin/bun";
const RESTART = "/usr/local/bin/example-restart";
const GUARD = "/usr/local/bin/example-idle";
const R: RuntimeRestart = {
  guard: [GUARD],
  services: [
    { name: "example-late", command: [RESTART, "example-late"], order: 5 },
    { name: "example-service", command: [RESTART, "example-service"], order: 1 },
  ],
};
const RECORD = "/state.test/pending-restarts/bun.json";

async function run(o: { notify?: string[]; restart?: RuntimeRestart; script?: HostScript; outdated?: boolean } = {}) {
  const h = fakeHost({
    formulas: o.outdated === false ? "" : "bun",
    verbose: o.outdated === false ? "" : "bun (1.0) < 1.1",
    formulaTaps: { bun: "homebrew/core" },
    ...o.script,
  });
  const res = await applyHost(testConfig({ logFile: "/log.test/h.log", ...(o.notify ? { notify: o.notify } : {}), ...(o.restart ? { restart: o.restart } : {}) }), h.exec, h.fs, {
    dryRun: false,
    reviewer: scripted([], "APPROVE\nno attack indicators found").r,
    typeB: fakeTypeB(0).typeB,
    now: new Date(2026, 9, 22, 7, 0),
    bunExec: BIN,
  });
  return { ...res, ...h, text: [...res.log, ...res.summary].join("\n"), brew: res.summary.find((l) => l.startsWith("  brew: ")) ?? "" };
}
const idx = (calls: string[], line: string) => calls.indexOf(line);
/** A cleanup that names the formula, or the bare one that cleans every keg. */
const cleansBun = (calls: string[]) => calls.some((c) => c === "brew cleanup" || /^brew cleanup .*\bbun\b/.test(c));

describe("the runtime formula the updater runs under (config restart)", () => {
  // Fails on: the `cfg.restart && self.held.length` branch in brewSection (without it the formula is held and never upgraded).
  test("without the config it stays held, as before", async () => {
    const r = await run();
    expect(r.calls).not.toContain("brew upgrade bun");
    expect(r.text).toContain("holding bun (runs under it)");
    expect(r.brew).toContain("HELD: bun (runs under it)");
  });

  // Fails on: the guard branch of runRestarts and the `order` sort: a restart out of order or a cleanup before the restarts changes the call list.
  test("guard exit 0: upgraded with install cleanup off, restarts in order, then its cleanup; no hold line, no record", async () => {
    const r = await run({ restart: R });
    const up = r.callOpts.find((c) => c.line === "brew upgrade bun");
    expect(up?.opts?.env).toMatchObject({ HOMEBREW_NO_INSTALL_CLEANUP: "1" });
    const seq = [GUARD, `${RESTART} example-service`, `${RESTART} example-late`, "brew cleanup bun"].map((l) => idx(r.calls, l));
    expect(seq.every((i) => i >= 0)).toBe(true);
    expect([...seq].sort((a, b) => a - b)).toEqual(seq);
    expect(idx(r.calls, "brew upgrade bun")).toBeLessThan(seq[0]!);
    // The run's own cleanup leaves the formula to its step: the bare `brew cleanup` is never made.
    expect(r.calls).not.toContain("brew cleanup");
    expect(r.brew).not.toContain("HELD");
    expect(r.brew).not.toContain("RESTART PENDING");
    expect(r.files.has(RECORD)).toBe(false);
  });

  // Fails on: the busy return of runRestarts (a guard that is not 0 must start nothing and write the record).
  test("guard non-zero: no restart, no cleanup, a record, the summary part; the next run retries before anything else", async () => {
    const busy = await run({ restart: R, script: { rc: { [GUARD]: 1 } } });
    expect(busy.calls.some((c) => c.startsWith(RESTART))).toBe(false);
    expect(cleansBun(busy.calls)).toBe(false);
    expect(busy.calls).toContain("brew upgrade bun");
    expect(JSON.parse(busy.files.get(RECORD)!)).toEqual({ formula: "bun", reason: "guard busy", runs: 1 });
    expect(busy.brew).toContain("RESTART PENDING: bun (guard says busy)");
    expect(busy.brew).not.toContain("HELD:");

    // The second run: nothing outdated, the record on disk, the guard now exits 0.
    const next = await run({ restart: R, outdated: false, script: { files: { [RECORD]: busy.files.get(RECORD)! } } });
    const first = [GUARD, `${RESTART} example-service`, `${RESTART} example-late`, "brew update"].map((l) => idx(next.calls, l));
    expect([...first].sort((a, b) => a - b)).toEqual(first);
    expect(first.every((i) => i >= 0)).toBe(true);
    expect(next.calls).toContain("brew cleanup bun");
    expect(next.files.has(RECORD)).toBe(false);
    expect(next.brew).not.toContain("RESTART PENDING");
  });

  // Fails on: the `r.rc !== 0` test after each service: a failed restart must keep the record and skip the cleanup.
  test("a failing restart is a loud line, stops the rest, keeps the record and skips the cleanup", async () => {
    const r = await run({ restart: R, script: { rc: { [`${RESTART} example-service`]: 3 } } });
    expect(r.text).toContain("FAILED: restart of example-service for bun exited 3");
    expect(r.calls).not.toContain(`${RESTART} example-late`);
    expect(cleansBun(r.calls)).toBe(false);
    expect(JSON.parse(r.files.get(RECORD)!)).toEqual({ formula: "bun", reason: "restart failed: example-service", runs: 1 });
    expect(r.brew).toContain("RESTART PENDING: bun (restart of example-service failed)");
  });

  // Fails on: the dryRun guard of runtimeRestartStep and retryPendingRestarts: a dry run starts no restart and writes no record.
  test("a dry run runs no restart and writes no record", async () => {
    const h = fakeHost({ formulas: "bun", verbose: "bun (1.0) < 1.1", formulaTaps: { bun: "homebrew/core" } });
    await applyHost(testConfig({ restart: R }), h.exec, h.fs, { dryRun: true, reviewer: scripted([], "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(0).typeB, bunExec: BIN });
    expect(h.calls.some((c) => c.startsWith(RESTART) || c === GUARD)).toBe(false);
    expect(h.calls).not.toContain("brew upgrade bun");
    expect(h.files.has(RECORD)).toBe(false);
  });
});

describe("review fixes", () => {
  // Fails on: the `!b.runtimePending.has(n)` test in the cleanup loop of runtimeRestartStep: an old record cleared by its retry, then this run's upgrade meets a busy guard.
  test("1: a name cleared by the retry and pending again after this run's upgrade is not cleaned", async () => {
    const r = await run({ restart: R, script: { files: { [RECORD]: '{"formula":"bun"}' }, rcSeq: { [GUARD]: [0, 1] } } });
    expect(r.calls.filter((c) => c === GUARD).length).toBe(2);
    expect(cleansBun(r.calls)).toBe(false);
    expect(r.brew).toContain("RESTART PENDING: bun (guard says busy)");
    expect(r.files.has(RECORD)).toBe(true);
  });

  // Fails on: recordPendingRestart before the upgrade in brewSection: brew exits non-zero after installing, so nothing restarts and no record exists.
  test("2: the record exists before the upgrade; a failed brew upgrade keeps it and the old keg", async () => {
    const r = await run({ restart: R, script: { upgradeRc: { bun: 1 } } });
    expect(r.files.has(RECORD)).toBe(true);
    expect(cleansBun(r.calls)).toBe(false);
    expect(r.calls.some((c) => c.startsWith(RESTART))).toBe(false);
    expect(r.brew).toContain("RESTART PENDING: bun (upgrade did not finish cleanly)");
  });
  test("2: the upgrade is gated off (nothing installed): the record is removed again", async () => {
    const r = await run({ restart: R, script: { pinned: "bun\n" } });
    expect(r.files.has(RECORD)).toBe(false);
  });
  // Fails on: the catch in brewSection's record write: a record that cannot be written must stop the upgrade.
  test("2: a record that cannot be written stops the upgrade", async () => {
    const r = await run({ restart: R, script: { failWrite: [RECORD] } });
    expect(r.calls).not.toContain("brew upgrade bun");
    expect(r.calls.some((c) => c.startsWith(RESTART))).toBe(false);
    expect(r.brew).toContain("FAILED:");
    expect(r.brew).toContain("pending-restart-record:bun");
  });

  // Fails on: settleRestart's brewFailed for state "failed": the summary said "upgraded: bun" with no FAILED part.
  test("3: a failed service restart is a failure of the run; a busy guard is not", async () => {
    const f = await run({ restart: R, script: { rc: { [`${RESTART} example-service`]: 3 } } });
    expect(f.brew).toContain("FAILED: restart:example-service");
    const b = await run({ restart: R, script: { rc: { [GUARD]: 1 } } });
    expect(b.brew).not.toContain("FAILED");
  });

  // Fails on: the FORMULA_NAME test in pendingRestarts: a file named --prune=all.json reaches brew cleanup as an option and starts the restarts.
  test("4: a record file that is not a formula name does nothing", async () => {
    const odd = "/state.test/pending-restarts/--prune%3Dall.json";
    const r = await run({ restart: R, outdated: false, script: { files: { [odd]: "{}" } } });
    expect(r.calls.some((c) => c.startsWith("brew cleanup --") || c === GUARD || c.startsWith(RESTART))).toBe(false);
    expect(r.text).toContain("is not a formula name");
  });
});

describe("second review fixes", () => {
  const rec = (runs: number) => JSON.stringify({ formula: "bun", reason: "guard busy", runs });
  // Fails on: the `!b.runtimePending.has(n)` test before clearPendingRestart in runtimeRestartStep: a record the retry kept pending was deleted when the upgrade was then gated off.
  test("5: an existing record, the retry busy, the new upgrade gated off: the record stays, nothing is cleaned, still pending", async () => {
    const r = await run({ restart: R, script: { files: { [RECORD]: rec(1) }, rc: { [GUARD]: 1 }, pinned: "bun\n" } });
    expect(r.files.has(RECORD)).toBe(true);
    expect(cleansBun(r.calls)).toBe(false);
    expect(r.brew).toContain("RESTART PENDING: bun (guard says busy)");
  });

  // Fails on: last(n) in the record write of brewSection: a tap-qualified name wrote <tap>%2F<tap>%2Fbun.json, never cleared and ignored by the next run.
  test("6: a tap-qualified name is recorded as bun.json; a failed upgrade keeps it and the next run retries the restarts", async () => {
    const script: HostScript = { formulas: "homebrew/core/bun", verbose: "homebrew/core/bun (1.0) < 1.1", formulaTaps: { "homebrew/core/bun": "homebrew/core" }, upgradeRc: { "homebrew/core/bun": 1 } };
    const h = fakeHost(script);
    const base = { dryRun: false, reviewer: scripted([], "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(0).typeB, now: new Date(2026, 9, 22, 7, 0), bunExec: BIN };
    await applyHost(testConfig({ logFile: "/log.test/h.log", restart: R }), h.exec, h.fs, base);
    expect([...h.files.keys()].filter((k) => k.includes("pending-restarts"))).toEqual([RECORD]);
    const next = fakeHost({ formulas: "", verbose: "", files: { [RECORD]: h.files.get(RECORD)! } });
    await applyHost(testConfig({ logFile: "/log.test/h.log", restart: R }), next.exec, next.fs, base);
    expect(next.calls).toContain(`${RESTART} example-service`);
    expect(next.calls).toContain("brew cleanup bun");
    expect(next.files.has(RECORD)).toBe(false);
  });

  // Fails on: the STUCK_AFTER_RUNS test in settleRestart: a guard that is never idle stayed a quiet pending line for ever.
  test("7: the third run a record is still pending is FAILED restart-stuck; the second is only the pending line", async () => {
    const third = await run({ restart: R, outdated: false, script: { files: { [RECORD]: rec(2) }, rc: { [GUARD]: 1 } } });
    expect(third.brew).toContain("FAILED: restart-stuck:bun");
    expect(JSON.parse(third.files.get(RECORD)!).runs).toBe(3);
    const second = await run({ restart: R, outdated: false, script: { files: { [RECORD]: rec(1) }, rc: { [GUARD]: 1 } } });
    expect(second.brew).not.toContain("FAILED");
    expect(second.brew).toContain("RESTART PENDING: bun (guard says busy)");
    expect(JSON.parse(second.files.get(RECORD)!).runs).toBe(2);
  });

  // Fails on: b.runtimeIgnored in assembleBrew: an ignored record file showed only in the log.
  test("8: an ignored record file is named in the summary", async () => {
    const r = await run({ restart: R, outdated: false, script: { files: { "/state.test/pending-restarts/--prune%3Dall.json": "{}" } } });
    expect(r.brew).toContain('RESTART RECORDS IGNORED: "--prune%3Dall.json"');
  });

  // Fails on: the ";" escape in assembleBrew's RESTART RECORDS IGNORED part: a name with "; " was written raw, and the digest split the summary there.
  test("8b: an ignored record name carries no raw semicolon into the summary", async () => {
    const r = await run({ restart: R, outdated: false, script: { files: { "/state.test/pending-restarts/x; STUCK: evil.json": "{}" } } });
    expect(r.brew).toContain('RESTART RECORDS IGNORED: "x\\u003b STUCK: evil.json"');
    expect(r.brew).not.toContain("; STUCK: evil");
  });

  // Fails on: the `runtimeStuck` test in settleRestart: a record settled by the retry and again by the upgrade's own restarts was FAILED twice (two log lines, two notices).
  test("9: a stuck record the run also upgrades is reported FAILED once", async () => {
    const r = await run({ restart: R, notify: ["send-notice"], script: { files: { [RECORD]: rec(2) }, rc: { [GUARD]: 1 } } });
    expect(r.calls.filter((c) => c.startsWith("send-notice") && c.includes("brew FAILED: restart-stuck:bun")).length).toBe(1);
    expect(r.text.split("restart-stuck:bun: FAILED").length - 1).toBe(1); // the summary dedupes the name; the log line and the notice are per call
  });
});

describe("runRestarts", () => {
  const stub = (rc: Record<string, number> = {}) => {
    const argvs: string[][] = [];
    const exec: Exec = async (argv) => (argvs.push(argv), { rc: rc[argv.join("\u0000")] ?? 0, out: "", err: "" });
    const files = new Map<string, string>();
    const fs = { readFile: async (p: string) => { const t = files.get(p); if (t === undefined) throw new Error("ENOENT"); return t; }, writeFile: async (p: string, t: string) => void files.set(p, t), remove: async (p: string) => void files.delete(p), listDir: async (p: string) => [...files.keys()].filter((k) => k.startsWith(`${p}/`)).map((k) => k.slice(p.length + 1)) };
    return { exec, argvs, files, fs, log: [] as string[] };
  };
  // Fails on: the `exec(s.command, ...)` call: a shell string would split a word with a space and a `;`.
  test("a service command is handed over as the array it was given", async () => {
    const t = stub();
    const odd = ["/usr/local/bin/example-restart", "example service; echo x", "--flag=a b"];
    const o = await runRestarts({ exec: t.exec, fs: t.fs, stateDir: "/s.test", log: t.log }, { services: [{ name: "example-service", command: odd, order: 1 }] }, "bun");
    expect(o).toEqual({ state: "done" });
    expect(t.argvs).toEqual([odd]);
  });
  // Fails on: the timedOut test: a restart that timed out reports failed, not done.
  test("a restart that times out is failed and recorded; the record names the formula, read back by pendingRestarts", async () => {
    const t = stub();
    const exec: Exec = async (argv) => (t.argvs.push(argv), { rc: 143, out: "", err: "", timedOut: true });
    const o = await runRestarts({ exec, fs: t.fs, stateDir: "/s.test", log: t.log }, { services: [{ name: "example-service", command: [RESTART, "x"], order: 1, timeoutSec: 7 }] }, "bun");
    expect(o).toEqual({ state: "failed", service: "example-service", runs: 1 });
    expect(await pendingRestarts({ fs: t.fs, stateDir: "/s.test" })).toEqual(["bun"]);
    expect(pendingRestartDir("/s.test")).toBe("/s.test/pending-restarts");
  });
});

// OUP-719: what a restart step prints reaches the log, the run note, the digest and the notices; it decides nothing.
describe("what a restart step says", () => {
  const SERVICE = `${RESTART} example-service`;
  const rec = (runs: number) => JSON.stringify({ formula: "bun", reason: "guard busy", runs });
  const NOTICE = "send-notice";
  const digestOf = (r: { summary: string[] }) => renderDigest({ host: "studio", date: "2026-11-03", log: `=== studio summary ===\n${r.summary.filter((l) => !l.startsWith("===")).join("\n")}\n` });
  const waiting = (r: { summary: string[] }) => digestOf(r).split("## Waiting on you")[1] ?? "";
  const notices = (r: { calls: string[] }) => r.calls.filter((c) => c.startsWith(NOTICE));
  const WORDS = "the host may be out of routing: run the network repair by hand";

  // Fails on: saidLines/saidNote in runRestarts (the failed branch), settleRestart's note words, brewFailed's second argument, b.failed keeping the bare name.
  test("a failed service with words on stderr: the log, the note, the digest and the notice say them; b.failed and the record are as before", async () => {
    const r = await run({ restart: R, notify: [NOTICE], script: { answers: { [SERVICE]: { rc: 3, out: "stdout noise", err: `warn one\n${WORDS}\n` } } } });
    expect(r.text).toContain("  FAILED: restart of example-service for bun exited 3 — restarts pending, old keg kept");
    expect(r.text).toContain(`    example-service said: warn one`);
    expect(r.text).toContain(`    example-service said: ${WORDS}`);
    expect(r.text).not.toContain("stdout noise");
    expect(r.brew).toContain(`RESTART PENDING: bun (restart of example-service failed: ${WORDS})`);
    // The failed name is the bare one, in the summary and in the log line; the words are only in the notice.
    expect(r.brew).toMatch(/FAILED: restart:example-service(;| |$)/);
    expect(r.brew).not.toContain("FAILED: restart:example-service:");
    expect(r.text).toContain("  restart:example-service: FAILED — continuing");
    expect(notices(r).find((c) => c.includes("restart:example-service"))).toContain(`brew FAILED: restart:example-service: ${WORDS}; log: /log.test/h.log`);
    // The words decide nothing: the record is what it was.
    expect(JSON.parse(r.files.get(RECORD)!)).toEqual({ formula: "bun", reason: "restart failed: example-service", runs: 1 });
    expect(waiting(r)).toContain(`bun: upgraded, restart pending (restart of example-service failed: ${WORDS}); retried at the start of the next run`);
  });

  // Fails on: the stderr-else-stdout choice of saidLines.
  test("words on stdout only are used when stderr has none", async () => {
    const r = await run({ restart: R, script: { answers: { [SERVICE]: { rc: 1, out: `starting\n${WORDS}\n`, err: "  \n" } } } });
    expect(r.text).toContain(`    example-service said: ${WORDS}`);
    expect(r.brew).toContain(`(restart of example-service failed: ${WORDS})`);
  });

  // Fails on: the timedOut branch not reading the partial output of the step.
  test("a timeout with partial output says the last line it got", async () => {
    const r = await run({ restart: R, script: { answers: { [SERVICE]: { rc: 143, out: "stopping the daemon\nwaiting for the socket to close", err: "", timedOut: true } } } });
    expect(r.text).toContain("restart of example-service for bun timed out");
    expect(r.text).toContain("    example-service said: waiting for the socket to close");
    expect(r.brew).toContain("(restart of example-service failed: waiting for the socket to close)");
  });

  // Fails on: the busy branch of runRestarts (log lines and `said`), settleRestart's busy words.
  test("a busy guard with words: the log lines, the note and the digest say them; no notice, no failure", async () => {
    const r = await run({ restart: R, notify: [NOTICE], script: { answers: { [GUARD]: { rc: 1, out: "", err: "a job is running: wait for the nightly sync\n" } } } });
    expect(r.text).toContain("restart guard says busy (exit 1) — restarts pending");
    expect(r.text).toContain("    guard said: a job is running: wait for the nightly sync");
    expect(r.brew).toContain("RESTART PENDING: bun (guard says busy: a job is running: wait for the nightly sync)");
    expect(r.brew).not.toContain("FAILED");
    expect(notices(r).some((c) => c.includes("FAILED"))).toBe(false);
    expect(waiting(r)).toContain("bun: upgraded, restart pending (guard says busy: a job is running: wait for the nightly sync); retried");
    expect(JSON.parse(r.files.get(RECORD)!)).toEqual({ formula: "bun", reason: "guard busy", runs: 1 });
  });

  // Fails on: a said line added when a step prints nothing (every text must stay as it was).
  test("a step that prints nothing adds nothing", async () => {
    const busy = await run({ restart: R, notify: [NOTICE], script: { rc: { [GUARD]: 1 } } });
    expect(busy.text).not.toContain(" said:");
    expect(busy.brew).toContain("RESTART PENDING: bun (guard says busy)");
    expect(busy.brew).not.toContain("guard says busy:");
    const failed = await run({ restart: R, notify: [NOTICE], script: { rc: { [SERVICE]: 3 } } });
    expect(failed.text).not.toContain(" said:");
    expect(failed.brew).toContain("RESTART PENDING: bun (restart of example-service failed)");
    expect(notices(failed).find((c) => c.includes("restart:example-service"))).toContain("brew FAILED: restart:example-service; log: /log.test/h.log");
  });

  // Fails on: oneNote/failureTail on the said line (a token, a carriage-return frame, U+2028, "; ", ", " or a bracket reached a note and broke the digest), and the 160 cut.
  test("a dirty line is cleaned once: no token, no control character, no ';' or ', ' in the note, brackets balanced, cut to 160", async () => {
    const token = "gh" + "p_" + "A1b2C3d4E5f6G7h8I9";
    const err = `start\nframe one\r frame two ${token}; a, b (c [d]\u2028x end\n`;
    const r = await run({ restart: R, notify: [NOTICE], script: { answers: { [SERVICE]: { rc: 3, out: "", err } } } });
    const everything = [r.text, ...r.summary, ...r.calls, ...[...r.files.values()].map(String), digestOf(r)].join("\n");
    expect(everything).not.toContain(token);
    expect(everything).not.toContain("\r");
    expect(everything).not.toContain("\u2028");
    const said = "frame two … / a / b c [d] x end";
    expect(r.brew).toContain(`(restart of example-service failed: ${said})`);
    expect(notices(r).find((c) => c.includes("restart:example-service"))).toContain(`brew FAILED: restart:example-service: ${said}; log:`);
    expect(waiting(r)).toContain(`restart pending (restart of example-service failed: ${said})`);
    expect(waiting(r)).not.toContain("unrecognized");
    const long = await run({ restart: R, script: { answers: { [SERVICE]: { rc: 3, out: "", err: `${"y".repeat(400)}\n` } } } });
    expect(long.brew).toContain(`failed: ${"y".repeat(160)})`);
  });

  // Fails on: cutting by UTF-16 unit in saidNote (an emoji at the cut is halved to a lone surrogate).
  test("the 160 cut is by character: an emoji at the cut is whole or gone, never half", async () => {
    const err = `${"a".repeat(159)}\u{1F600}\u{1F600}\n`;
    const r = await run({ restart: R, script: { answers: { [SERVICE]: { rc: 3, out: "", err } } } });
    const note = r.brew.split("(restart of example-service failed: ")[1]!.split(")")[0]!;
    expect(note).toBe(`${"a".repeat(159)}\u{1F600}`);
    expect(note.isWellFormed()).toBe(true);
  });

  // Fails on: saidLines choosing stderr by trim() alone (stderr of only control or escape characters hides stdout).
  test("stderr that cleans to nothing falls back to stdout", async () => {
    const r = await run({ restart: R, script: { answers: { [SERVICE]: { rc: 3, out: `${WORDS}\n`, err: "\u001b[2K\u0007\n" } } } });
    expect(r.text).toContain(`    example-service said: ${WORDS}`);
    expect(r.brew).toContain(`(restart of example-service failed: ${WORDS})`);
  });

  // Fails on: saidNote taking the last line as it is (a last line of ")" or ";" is empty after oneNote and loses the words).
  test("a last line that is only punctuation does not hide the line before it", async () => {
    const r = await run({ restart: R, script: { answers: { [GUARD]: { rc: 1, out: "", err: `${WORDS}\n)\n;\n` } } } });
    expect(r.brew).toContain(`(guard says busy: ${WORDS})`);
  });

  // Fails on: a guard's timeout with partial output not saying the last line it got.
  test("a guard that times out with partial output says the last line it got", async () => {
    const r = await run({ restart: R, script: { answers: { [GUARD]: { rc: 143, out: "checking jobs\nwaiting for the sync", err: "", timedOut: true } } } });
    expect(r.text).toContain("restart guard says busy (timed out)");
    expect(r.text).toContain("    guard said: waiting for the sync");
    expect(r.brew).toContain("(guard says busy: waiting for the sync)");
  });

  // Fails on: a start error of a command (it prints nothing itself) not reaching the note.
  test("a command that cannot start: its start error is the words", async () => {
    const err = "ENOENT: no such file or directory, posix_spawn '/usr/local/bin/example-restart'";
    const r = await run({ restart: R, script: { answers: { [SERVICE]: { rc: 127, out: "", err } } } });
    expect(r.text).toContain(`    example-service said: ${err}`);
    expect(r.brew).toContain("(restart of example-service failed: ENOENT: no such file or directory / posix_spawn '/usr/local/bin/example-restart')");
  });

  // Fails on: the digest or the summary join dropping a note when two carry words.
  test("two notes in one summary both keep their words", async () => {
    const r = await run({ restart: R, outdated: true, script: { files: { [RECORD]: '{"formula":"bun"}' }, answers: { [GUARD]: { rc: 1, out: "", err: "a, b; c (d)\n" } } } });
    expect(r.brew.split("RESTART PENDING: ")[1]).toContain("bun (guard says busy: a / b / c d), bun (guard says busy: a / b / c d)");
    const w = waiting(r);
    expect(w.split("guard says busy: a / b / c d").length - 1).toBe(2);
    expect(w).not.toContain("unrecognized");
  });

  // Fails on: restart-stuck's notice not carrying the words (a guard that is never idle shows nothing else).
  test("the third busy run in a row: the stuck notice says why; the second run has no failure", async () => {
    const answers = { [GUARD]: { rc: 1, out: "", err: "the nightly sync is still running\n" } };
    const third = await run({ restart: R, outdated: false, notify: [NOTICE], script: { files: { [RECORD]: rec(2) }, answers } });
    expect(notices(third).find((c) => c.includes("restart-stuck:bun"))).toContain("brew FAILED: restart-stuck:bun: the nightly sync is still running; log: /log.test/h.log");
    expect(third.brew).toContain("FAILED: restart-stuck:bun");
    expect(third.brew).not.toContain("FAILED: restart-stuck:bun:");
    expect(JSON.parse(third.files.get(RECORD)!).runs).toBe(3);
    const second = await run({ restart: R, outdated: false, notify: [NOTICE], script: { files: { [RECORD]: rec(1) }, answers } });
    expect(second.brew).not.toContain("FAILED");
    expect(second.brew).toContain("RESTART PENDING: bun (guard says busy: the nightly sync is still running)");
  });
});
