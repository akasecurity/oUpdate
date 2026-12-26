// The real program as a child process, stopped by a real SIGTERM while the new version's command runs: the real signal handler of src/cli.ts (applyMain), the real killLive, the
// real stop tasks and a real process.exit. Real here: the program, its signal handling, the stop work of the release, the hook scripts, the bundles (Info.plist files read by
// plutil) and the renames. Stubbed: brew (answers nothing to do). Not reached: the network and the codesign checks (the release is an open record, which the run finishes
// before it asks for the network); the run's later check of a fresh upgrade fails on a bundle that is not signed, which these rows do not read.
import { afterAll, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { exitOf, setup, spawnApply, waitFor, type Fix } from "./release-signal-fixture.ts";

const made: string[] = [];
afterAll(() => {
  for (const t of made) rmSync(t, { recursive: true, force: true });
});
const fresh = (): Fix => {
  const fix = setup();
  made.push(fix.t);
  return fix;
};
const stopWhileCommandRuns = async (fix: Fix) => {
  const p = spawnApply(fix);
  await waitFor("the new version's command to start", () => fix.read("command-new-started") !== "");
  p.kill("SIGTERM");
  return await exitOf(p, "the program to exit after SIGTERM");
};
const owed = (fix: Fix) => fix.read("state/appbundle/example/release-owed.json");
const versionAt = (path: string) => /<key>CFBundleShortVersionString<\/key><string>([^<]*)</.exec(Bun.spawnSync(["/bin/cat", `${path}/Contents/Info.plist`]).stdout.toString())?.[1];

// macOS only: the program reads the bundles with /usr/bin/plutil, so elsewhere the release holds before its command starts.
describe.skipIf(process.platform !== "darwin")("a real SIGTERM while the new version's command runs", () => {
  test("the restart of the old version works: the old one serves, after(none) ran, no owed notice says the process may still run the new one", async () => {
    const fix = fresh();
    expect(await stopWhileCommandRuns(fix)).toBe(143);
    expect(fix.read("serving")).toBe("1.0.0\n");
    expect(fix.read("restarts.log")).toBe("1.1.0\n1.0.0\n");
    expect(fix.read("after.log")).toBe("none\n");
    expect(versionAt(fix.app)).toBe("1.0.0");
    expect(owed(fix)).not.toContain("may still run");
    expect(fix.read("notices.log")).not.toContain("may still run");
  }, 120_000);

  test("the restart of the old version exits 1: after is not called and the owed reasons name the backup; the next run tells them as those of an earlier run, proves the old one and calls after", async () => {
    const fix = fresh();
    writeFileSync(fix.f("old-restart-rc"), "1");
    expect(await stopWhileCommandRuns(fix)).toBe(143);
    expect(fix.read("serving")).toBe("1.1.0\n");
    expect(fix.read("after.log")).toBe("");
    expect(owed(fix)).toContain("the run was stopped at step");
    expect(owed(fix)).toContain(fix.backup);
    expect(fix.read("notices.log")).toBe("");
    // The next run, the restart of the old version now works.
    writeFileSync(fix.f("old-restart-rc"), "0");
    const next = spawnApply(fix);
    await exitOf(next, "the second run to end");
    expect(fix.read("notices.log")).toContain("In an earlier run: the run was stopped at step");
    expect(fix.read("serving")).toBe("1.0.0\n");
    expect(fix.read("command-old.log")).toBe("1.0.0\n");
    expect(fix.read("after.log")).toBe("none\n");
    expect(owed(fix)).toBe("");
  }, 180_000);
});
