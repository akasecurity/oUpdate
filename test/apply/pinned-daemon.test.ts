// The brew lane upgraded the tailscale keg, but the daemon runs a pinned copy outside brew: say so, and say when the pin is behind the keg. Report only.
import { describe, expect, test } from "bun:test";
import { PINNED_READ_TIMEOUT_MS, pinnedDaemonNote, versionBehind } from "../../src/apply/pinned-daemon.ts";
import { applyHost } from "../../src/apply/run.ts";
import { fakeHost, fakeTypeB, testConfig, type HostScript } from "./host-fixture.ts";
import { scripted } from "./helpers.ts";

const CELLAR = "/brew/Cellar";
const PLIST = "/Library/LaunchDaemons/com.tailscale.tailscaled.plist";
const TARGET = "system/com.tailscale.tailscaled";
const PINNED = "/opt/pinned.test/bin/tailscaled";
const printOf = (program: string) => `${TARGET} = {\n\tactive count = 1\n\tpath = ${PLIST}\n\tstate = running\n\n\tprogram = ${program}\n\targuments = {\n\t\t${program}\n\t\t--state=/var/lib/x\n\t}\n\n\tpid = 99\n}\n`;

/** An env whose launchd answers `print` with `program` and whose `<program> --version` prints `version`; `plists` are the plist files that exist. */
function env(o: { program?: string; version?: string | null; versionOut?: string; plists?: string[]; printRc?: number; real?: Record<string, string>; cellar?: string; cellarRc?: number; throws?: boolean }) {
  const calls: string[] = [];
  const program = o.program ?? PINNED;
  return {
    calls,
    e: {
      ask: async (argv: string[]) => {
        const line = argv.join(" ");
        calls.push(line);
        if (line === "brew --cellar") return { rc: o.cellarRc ?? 0, out: `${o.cellar ?? CELLAR}\n` };
        if (line === `launchctl print ${TARGET}`) return { rc: o.printRc ?? 0, out: printOf(program) };
        if (line === `${program} --version`) return o.versionOut !== undefined ? { rc: 0, out: o.versionOut } : o.version === null ? { rc: 1, out: "" } : { rc: 0, out: `${o.version ?? "1.2.3"}\n  tailscale commit: abc\n  go version: go1.25\n` };
        return { rc: 1, out: "" };
      },
      exists: async (p: string) => (o.plists ?? [PLIST]).includes(p),
      realPath: async (p: string) => { if (o.throws) throw new Error("EACCES"); return o.real?.[p] ?? p; },
      home: "/Users/u.test",
      uid: 501,
    },
  };
}
const note = (o: Parameters<typeof env>[0], keg: string | null = "1.4.0") => pinnedDaemonNote(env(o).e, { brew: "brew", keg: keg ?? undefined });

describe("pinnedDaemonNote", () => {
  test("a daemon on a copy outside the keg, behind it: the keg moved, the daemon is on the pin, and the pin is behind", async () => {
    // Fails on: pinnedDaemonNote itself (nothing said before: the run said "upgraded tailscale" and the daemon stayed on the pin).
    expect(await note({})).toBe("keg moved, daemon on pinned copy 1.2.3 BEHIND the keg 1.4.0");
  });
  test("a pin at or past the keg is named, not flagged", async () => {
    // Fails on: versionBehind (a pin equal to the keg flagged, or one past it).
    expect(await note({ version: "1.4.0" })).toBe("keg moved, daemon on pinned copy 1.4.0");
    expect(await note({ version: "1.5.0" })).toBe("keg moved, daemon on pinned copy 1.5.0");
  });
  test("versions compare by number, not as text", async () => {
    // Fails on: versionBehind comparing strings (1.9.0 sorts after 1.10.0 as text).
    expect(await note({ version: "1.9.0" }, "1.10.0")).toBe("keg moved, daemon on pinned copy 1.9.0 BEHIND the keg 1.10.0");
    expect(versionBehind("1.10.0", "1.9.0")).toBe(false);
    expect(versionBehind("1.104", "1.104.1")).toBe(true);
  });
  test("a daemon whose program is in the tailscale keg says nothing", async () => {
    expect(await note({ program: `${CELLAR}/tailscale/1.4.0/bin/tailscaled` })).toBe("");
  });
  test("a program that is a link into the keg (the opt link) says nothing: the real path decides", async () => {
    // Fails on: the realPath step (the opt link read as a copy outside the keg).
    expect(await note({ program: "/brew/opt/tailscale/bin/tailscaled", real: { "/brew/opt/tailscale/bin/tailscaled": `${CELLAR}/tailscale/1.4.0/bin/tailscaled` } })).toBe("");
  });
  test("a program resolving into the keg only by its resolved path, or only by its own, says nothing; a failing resolve falls back to the path", async () => {
    // Fails on: the rack check using only the resolved path (a program spelled inside the keg whose resolve lands elsewhere), or only the spelled one (the opt link).
    expect(await note({ program: `${CELLAR}/tailscale/1.4.0/bin/tailscaled`, real: { [`${CELLAR}/tailscale/1.4.0/bin/tailscaled`]: "/elsewhere/tailscaled" } })).toBe("");
    expect(await note({ throws: true, program: `${CELLAR}/tailscale/1.4.0/bin/tailscaled` })).toBe("");
    expect(await note({ throws: true })).toBe("keg moved, daemon on pinned copy 1.2.3 BEHIND the keg 1.4.0");
  });
  test("a Cellar that is itself a link: a program in its real directory is in the keg", async () => {
    // Fails on: pinned-daemon.ts resolving the Cellar (the unresolved /brew/Cellar does not contain the real path).
    const real = "/real/Cellar/tailscale/1.4.0/bin/tailscaled";
    expect(await note({ program: real, real: { [CELLAR]: "/real/Cellar" } })).toBe("");
    expect(await note({ program: "/opt/pinned.test/bin/tailscaled", real: { [CELLAR]: "/real/Cellar" } })).toBe("keg moved, daemon on pinned copy 1.2.3 BEHIND the keg 1.4.0");
  });
  test("a Cellar or program path that is not absolute is not read as anything", async () => {
    // Fails on: the two "starts with /" guards.
    const a = env({ cellar: "Cellar" });
    expect(await pinnedDaemonNote(a.e, { brew: "brew", keg: "1.4.0" })).toBe("");
    expect(a.calls).toEqual(["brew --cellar"]);
    expect(await note({ cellarRc: 1 })).toBe("");
    const b = env({ program: "bin/tailscaled" });
    expect(await pinnedDaemonNote(b.e, { brew: "brew", keg: "1.4.0" })).toBe("");
    expect(b.calls).not.toContain("bin/tailscaled --version");
  });
  test("the version is the first word-start number of the first line: v-prefixed read, a number inside text is not", async () => {
    // Fails on: the --version regex (anchor ^, optional v).
    expect(await note({ versionOut: "v1.3.0\n" })).toBe("keg moved, daemon on pinned copy 1.3.0 BEHIND the keg 1.4.0");
    expect(await note({ versionOut: "go version 1.3.0\n" })).toBe("keg moved, daemon on pinned copy (version not read)");
    expect(await note({ versionOut: "\n1.3.0\n" })).toBe("keg moved, daemon on pinned copy (version not read)");
  });
  test("a keg directory with a revision suffix prints without it", async () => {
    // Fails on: baseVersion(o.keg) in the BEHIND part (the digest only reads digits and dots).
    expect(await note({}, "1.4.0_1")).toBe("keg moved, daemon on pinned copy 1.2.3 BEHIND the keg 1.4.0");
    expect(await note({ version: "1.4.0" }, "1.4.0_1")).toBe("keg moved, daemon on pinned copy 1.4.0");
  });
  test("a version that cannot be read is said, not guessed", async () => {
    expect(await note({ version: null })).toBe("keg moved, daemon on pinned copy (version not read)");
  });
  test("no daemon plist, or a job launchd does not know: nothing said", async () => {
    expect(await note({ plists: [] })).toBe("");
    expect(await note({ printRc: 113 })).toBe("");
  });
  test("a keg version that is not known: the pin is named and never flagged", async () => {
    expect(await note({}, null)).toBe("keg moved, daemon on pinned copy 1.2.3");
  });
  test("it only reads: launchctl print, the version, brew --cellar", async () => {
    const x = env({});
    await pinnedDaemonNote(x.e, { brew: "brew", keg: "1.4.0" });
    expect(x.calls).toEqual(["brew --cellar", `launchctl print ${TARGET}`, `${PINNED} --version`]);
  });
});

describe("the brew lane's summary", () => {
  const CFG = { riskyKeepPrevious: [] as string[], logFile: "/log.test/h.log" };
  async function run(script: HostScript = {}) {
    const h = fakeHost({
      formulas: "tailscale",
      verbose: "tailscale (1.2.3) < 1.4.0",
      formulaTaps: { tailscale: "homebrew/core" },
      files: { [PLIST]: "" },
      answers: {
        [`launchctl print ${TARGET}`]: { rc: 0, out: printOf(PINNED) },
        [`${PINNED} --version`]: { rc: 0, out: "1.2.3\n  tailscale commit: abc\n" },
      },
      ...script,
    });
    const res = await applyHost(testConfig(CFG), h.exec, h.fs, { dryRun: false, reviewer: scripted([], "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(0).typeB, now: new Date(2026, 9, 22, 7, 0) });
    return { ...res, ...h, brew: res.summary.find((l) => l.startsWith("  brew: ")) ?? "" };
  }
  test("an upgraded tailscale keg with the daemon on a pinned copy says so beside 'upgraded'", async () => {
    // Fails on: the "pinned daemon" step in applyHost or its part in assembleBrew (the summary said only "upgraded: tailscale").
    const r = await run();
    expect(r.calls).toContain("brew upgrade tailscale");
    expect(r.brew).toContain("upgraded: tailscale");
    expect(r.brew).toContain("keg moved, daemon on pinned copy 1.2.3 BEHIND the keg 1.4.0");
    expect(r.brew).not.toMatch(/keg moved[^;]*;[^;]*keg moved/);
  });
  test("nothing is asked, and nothing said, when tailscale was not upgraded in the run", async () => {
    const r = await run({ formulas: "", verbose: "" });
    expect(r.calls.some((c) => c.startsWith("launchctl print system/com.tailscale"))).toBe(false);
    expect(r.brew).not.toContain("keg moved");
    // Fails on: the `!pkg` return in the pinned daemon step (it would read brew for an undefined package and abort the step).
    expect(r.log.join("\n")).not.toContain("aborted");
  });
  test("every read is soft and bounded, so a hung pinned binary is 'version not read' and the run goes on", async () => {
    // Fails on: run.ts `ask` dropping soft or PINNED_READ_TIMEOUT_MS (the reads fell back to the 45 minute run timeout and a timeout failed the brew phase).
    const r = await run({ timeout: [`${PINNED} --version`] });
    for (const line of [`launchctl print ${TARGET}`, `${PINNED} --version`, "brew --cellar", "brew info --json=v2 tailscale"]) {
      expect(r.callOpts.filter((c) => c.line === line).at(-1)?.opts).toMatchObject({ soft: true, timeoutMs: PINNED_READ_TIMEOUT_MS });
    }
    expect(r.brew).toContain("keg moved, daemon on pinned copy (version not read)");
    expect(r.log.join("\n")).not.toContain("aborted");
    expect(r.brew).toContain("upgraded: tailscale");
  });
  test("a dry run asks nothing and says nothing", async () => {
    const h = fakeHost({ formulas: "tailscale", verbose: "tailscale (1.2.3) < 1.4.0", formulaTaps: { tailscale: "homebrew/core" }, files: { [PLIST]: "" } });
    const res = await applyHost(testConfig(CFG), h.exec, h.fs, { dryRun: true, reviewer: scripted([], "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(0).typeB, now: new Date(2026, 9, 22, 7, 0) });
    expect(h.calls.some((c) => c.startsWith("launchctl print system/com.tailscale"))).toBe(false);
    expect([...res.log, ...res.summary].join("\n")).not.toContain("keg moved");
  });
  test("the daemon never touched: no restart, kickstart, bootout or write is made for the pinned program", async () => {
    const r = await run();
    expect(r.calls.filter((c) => c.includes(PINNED) && !c.endsWith("--version"))).toEqual([]);
  });
});
