import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handlesHup } from "../src/host/cli.ts";
import { parseSigIgn, sighupIgnored, stopSignalsToHandle } from "../src/sighup.ts";

const SIGHUP_MODULE = join(import.meta.dir, "../src/sighup.ts");
const CLI = join(import.meta.dir, "../src/cli.ts");
const PROBE = `import { SIGHUP_IGNORED_AT_START as a } from ${JSON.stringify(SIGHUP_MODULE)}; console.log(String(a));`;

/** A real child that starts with SIGHUP ignored (the shell's `trap '' HUP` is what nohup does: the disposition is inherited across exec), or with the default. */
const child2 = (cmd: string[], ignored: boolean, env?: Record<string, string | undefined>) =>
  Bun.spawn(ignored ? ["sh", "-c", 'trap "" HUP; exec "$@"', "sh", ...cmd] : cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore", env });
const child = (cmd: string[], ignored: boolean) => child2(cmd, ignored);

describe("SIGHUP ignored at the start (OUP-724)", () => {
  test("a real child started with SIGHUP ignored reads true; one with the default reads false", async () => {
    // Fails on: readIgnoredMask (the /proc SigIgn read on Linux, the kinfo_proc p_sigignore read on macOS) or its bit test: either answers false for an ignoring child, or true for a normal one.
    for (const [ignored, want] of [[true, "true"], [false, "false"]] as const) {
      const p = child([process.execPath, "-e", PROBE], ignored);
      expect((await new Response(p.stdout).text()).trim()).toBe(want);
      expect(await p.exited).toBe(0);
    }
  });
  test("an unknown platform, or a pid that cannot be read, is unknown (undefined), never a guess", () => {
    // Fails on: the darwin read returning a mask when the pid stored in the struct is not the one asked for, or a missing /proc file.
    expect(sighupIgnored("freebsd")).toBeUndefined();
    expect(sighupIgnored(process.platform, 2 ** 22 + 12345)).toBeUndefined();
  });
  test("the Linux SigIgn line: bit 0 is SIGHUP", () => {
    // Fails on: parseSigIgn reading the wrong field (SigCgt, SigBlk) or the wrong bit.
    const text = (ign: string) => `Name:\tbun\nSigBlk:\t0000000000000001\nSigIgn:\t${ign}\nSigCgt:\t0000000000000001\n`;
    expect((parseSigIgn(text("0000000000000001"))! & 1n) === 1n).toBe(true);
    expect((parseSigIgn(text("0000000000000004"))! & 1n) === 1n).toBe(false);
    expect(parseSigIgn("no such line")).toBeUndefined();
  });
  test("an ignored SIGHUP is left out of the signals to handle, nothing else is", () => {
    // Fails on: the filter in stopSignalsToHandle (HUP kept when ignored, or dropped when it was not or is unknown).
    const all = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
    expect(stopSignalsToHandle(all, true)).toEqual(["SIGINT", "SIGTERM"]);
    expect(stopSignalsToHandle(all, false)).toEqual(["SIGHUP", "SIGINT", "SIGTERM"]);
    expect(stopSignalsToHandle(all, undefined)).toEqual(["SIGHUP", "SIGINT", "SIGTERM"]);
  });

  // The whole run: `oupdate targets` waiting on its first command (a git that sleeps 30 s, found first on PATH), hit with SIGHUP once that command is running: the handlers are in place by then.
  const wholeRun = async (ignored: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), "hup-"));
    try {
      const ready = join(dir, "ready");
      writeFileSync(join(dir, "git"), `#!/bin/sh\necho $$ > "${ready}"\nexec sleep 30\n`, { mode: 0o755 });
      const run = child2([process.execPath, CLI, "targets", "--apply", "--dry-run", "--config", join(dir, "none.json")], ignored, { ...process.env, PATH: `${dir}:${process.env.PATH}` });
      let exited: number | null = null;
      void run.exited.then((c) => (exited = c));
      for (let i = 0; i < 400 && !existsSync(ready) && exited === null; i++) await Bun.sleep(50);
      expect(existsSync(ready)).toBe(true);
      process.kill(run.pid, "SIGHUP");
      // A run that handles the hangup stops within a second or two (killLive kills the stand-in git, and the run ends); one that ignores it is still there after a short wait. The wait for the default start is 8 s,
      // under the 10 s limit oupdate puts on that git: a run that never reacts to the hangup would end by itself at about 10 s and must be found alive here, not accepted.
      await Promise.race([run.exited, Bun.sleep(ignored ? 600 : 8_000)]);
      const aliveAfterHup = exited === null;
      if (aliveAfterHup) run.kill("SIGKILL");
      await run.exited;
      // The stand-in git was started by this test: stop it by its pid.
      try {
        process.kill(Number(readFileSync(ready, "utf8").trim()), "SIGKILL");
      } catch {}
      return { aliveAfterHup, code: run.exitCode, signal: run.signalCode };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  test("whole run: a command started with SIGHUP ignored survives a hangup", async () => {
    // Fails on: src/cli.ts registering SIGHUP regardless (the run exits 129), or stopSignalsToHandle not applied there.
    const r = await wholeRun(true);
    expect(r.aliveAfterHup).toBe(true);
  }, 60_000);
  test("whole run: a command started with the default SIGHUP still stops on it (as before)", async () => {
    // Fails on: SIGHUP no longer handled when it was not ignored (the run would die by the signal itself, or never stop).
    const r = await wholeRun(false);
    expect(r.aliveAfterHup).toBe(false);
    // Not died by the signal itself (no handler: signal SIGHUP). The exit code is 129 or 2 and 129 cannot be asserted: killLive kills the stand-in git, the run's own flow then ends with exit 2 (the
    // targets file is missing) a moment before killLive has finished waiting and the handler exits 129 (4 of 4 runs measured: 2). Both are a stop by the hangup; the 8 s wait above is what tells it from no reaction.
    expect(r.signal).toBeNull();
    expect(r.code === 129 || r.code === 2).toBe(true);
  }, 60_000);

  // `oupdate host`'s default: a terminal on stdin AND SIGHUP not ignored. A real terminal for the child comes from script(1) (BSD and util-linux flags differ).
  const HOST_PROBE = `import { handlesHup } from ${JSON.stringify(join(import.meta.dir, "../src/host/cli.ts"))}; console.log("handles=" + handlesHup({}) + " tty=" + !!process.stdin.isTTY);`;
  const underTerminal = async (ignored: boolean) => {
    const inner = `${ignored ? 'trap "" HUP; ' : ""}exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(HOST_PROBE)}`;
    const argv = process.platform === "darwin" ? ["script", "-q", "/dev/null", "sh", "-c", inner] : ["script", "-qec", `sh -c ${JSON.stringify(inner)}`, "/dev/null"];
    const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const out = await new Response(p.stdout).text();
    await p.exited;
    return /handles=\w+ tty=\w+/.exec(out)?.[0];
  };
  const haveScript = Bun.spawnSync(["sh", "-c", "command -v script"]).exitCode === 0;
  test.skipIf(!haveScript)("under a real terminal: SIGHUP is handled by default, and not when it was ignored at the start", async () => {
    // Fails on: handlesHup ignoring the ignored-at-start read (nohup on macOS leaves stdin a terminal, so the old default stopped a nohup run).
    expect(await underTerminal(false)).toBe("handles=true tty=true");
    expect(await underTerminal(true)).toBe("handles=false tty=true");
  }, 30_000);
  test("handlesHup: handleHup wins; else a terminal and not ignored (unknown counts as not ignored)", () => {
    // Fails on: any term of handlesHup (the handleHup override, the terminal test, the ignored test).
    expect(handlesHup({ handleHup: true, stdinIsTTY: false, hupIgnored: true })).toBe(true);
    expect(handlesHup({ handleHup: false, stdinIsTTY: true, hupIgnored: false })).toBe(false);
    expect(handlesHup({ stdinIsTTY: true, hupIgnored: false })).toBe(true);
    expect(handlesHup({ stdinIsTTY: true, hupIgnored: true })).toBe(false);
    expect(handlesHup({ stdinIsTTY: false, hupIgnored: false })).toBe(false);
  });
});
