// Ported from the previous updater's cask-gatekeeper cases. They run on real xattr, file
// and find (macOS only) against copies of /bin/echo, with the Team ID and notarization gates faked.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realExec } from "../../src/apply/exec.ts";
import { COPY_MAX_BYTES, caskCommands, gkCheck, gkLinked, gkPending, gkRelease, gkRevert, gkSnapshot, gkState, realGates, type GkEnv, type GkOptions } from "../../src/apply/gatekeeper.ts";

const mac = process.platform === "darwin";
const root = mkdtempSync(join(tmpdir(), "oupdate-gk-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const DYLIB = mac ? ["/opt/homebrew/lib", "/usr/local/lib"].flatMap((d) => (existsSync(d) ? readdirSync(d).filter((f) => f.endsWith(".dylib")).map((f) => join(d, f)) : []))[0] : undefined;

const sh = (...argv: string[]) => Bun.spawnSync(argv);
// Quarantine flags: 0181 unapproved, 01c1 user-approved (bit 0x40).
const q = (flags: string, file: string) => sh("xattr", "-w", "com.apple.quarantine", `${flags};6abd1b71;Homebrew Cask;A17BEE11-8508-47AD-AC7D-37C383401AA3`, file);
const st = (file: string) => {
  const r = sh("xattr", "-p", "com.apple.quarantine", file);
  return r.exitCode === 0 ? r.stdout.toString().slice(0, 4) : "none";
};

let n = 0;
// teams and reject apply to files of the new version (1.2) only, by base name.
function fixture(o: { teams?: Record<string, string>; reject?: string[]; notarizedAny?: boolean; outside?: string } = {}) {
  const dir = join(root, `case-${++n}`);
  // outside: the team a file outside the version (a copy another cask made) would show if it were read
  const teamOf = (f: string) => (f.includes("/1.2/") ? o.teams?.[f.split("/").at(-1)!] : o.outside) ?? "TEAMAAAAAA";
  const read: string[] = [];
  const env: GkEnv = {
    exec: realExec,
    caskroom: join(dir, "Caskroom"),
    prefix: join(dir, "prefix"),
    stateDir: join(dir, "state"),
    team: async (f) => {
      read.push(f);
      return teamOf(f);
    },
    notarized: async (f, team) => !(f.includes("/1.2/") && (o.reject ?? []).includes(f.split("/").at(-1)!)) && (o.notarizedAny || teamOf(f) === team),
  };
  mkdirSync(join(env.prefix, "bin"), { recursive: true });
  mkdirSync(env.stateDir, { recursive: true });
  const version = (v: string, oldFlags?: string) => {
    const ver = join(env.caskroom, "tool", v);
    mkdirSync(join(ver, "bin"), { recursive: true });
    for (const b of ["tool", "helper"]) {
      copyFileSync("/bin/echo", join(ver, "bin", b));
      if (oldFlags) q(oldFlags, join(ver, "bin", b));
    }
    return ver;
  };
  const link = (ver: string) => {
    for (const b of ["tool", "helper"]) {
      const l = join(env.prefix, "bin", b);
      if (existsSync(l) || sh("test", "-L", l).exitCode === 0) unlinkSync(l);
      symlinkSync(join(ver, "bin", b), l);
    }
  };
  // The upgrade: a new version dir with quarantined binaries, relinked, the old one removed.
  const upgrade = (oldVer: string) => {
    const ver = version("1.2", "0181");
    const later = new Date(Date.now() + 60_000);
    utimesSync(ver, later, later);
    link(ver);
    rmSync(oldVer, { recursive: true, force: true });
    return ver;
  };
  const notices: string[] = [];
  const opts = (dryRun = false): GkOptions => ({ dryRun, host: "fixture", notify: (t) => void notices.push(t) });
  return { env, version, link, upgrade, notices, opts, dir, read };
}

describe.if(mac)("gkCheck", () => {
  test("an unapproved quarantined executable is reported and notified", async () => {
    const f = fixture();
    const ver = f.version("1.2");
    q("0181", join(ver, "bin/tool"));
    const v = await gkCheck(f.env, "tool", f.opts());
    expect(v.note).toBe("tool: 1 unapproved");
    expect(v.log).toContain("    bin/tool");
    expect(f.notices).toHaveLength(1);
    expect(f.notices[0]).toContain("Gatekeeper approval pending");
  });
  test("approved (0x40), unquarantined, non-Mach-O and in-.app files are not reported", async () => {
    const f = fixture();
    const ver = f.version("1.2");
    q("01c1", join(ver, "bin/tool"));
    writeFileSync(join(ver, "bin/script"), "#!/bin/sh\necho\n");
    q("0181", join(ver, "bin/script"));
    mkdirSync(join(ver, "Tool.app/Contents/MacOS"), { recursive: true });
    copyFileSync("/bin/echo", join(ver, "Tool.app/Contents/MacOS/Tool"));
    q("0181", join(ver, "Tool.app/Contents/MacOS/Tool"));
    expect((await gkCheck(f.env, "tool", f.opts())).note).toBe("");
    expect(f.notices).toEqual([]);
  });
  test.if(DYLIB !== undefined)("a quarantined dylib is counted, not listed as an executable", async () => {
    const f = fixture();
    const ver = f.version("1.2");
    q("0181", join(ver, "bin/tool"));
    mkdirSync(join(ver, "lib"));
    copyFileSync(DYLIB!, join(ver, "lib/x.dylib"));
    chmodSync(join(ver, "lib/x.dylib"), 0o644); // brew's dylibs are read-only, and xattr needs write
    q("0181", join(ver, "lib/x.dylib"));
    const v = await gkCheck(f.env, "tool", f.opts());
    expect(v.note).toBe("tool: 1 unapproved + 1 dylib");
    expect(v.log.join("\n")).not.toContain("x.dylib");
  });
  test("Homebrew's .metadata dir is never taken for the version dir, however new", async () => {
    const f = fixture();
    const ver = f.version("1.2");
    q("0181", join(ver, "bin/tool"));
    mkdirSync(join(f.env.caskroom, "tool", ".metadata"));
    const later = new Date(Date.now() + 120_000);
    utimesSync(join(f.env.caskroom, "tool", ".metadata"), later, later);
    expect((await gkCheck(f.env, "tool", f.opts())).note).toBe("tool: 1 unapproved");
  });
  test("a dangling link in the cask dir (e.g. latest → gone) is skipped, not fatal", async () => {
    const f = fixture();
    const ver = f.version("1.2");
    q("0181", join(ver, "bin/tool"));
    symlinkSync(join(f.env.caskroom, "tool", "gone"), join(f.env.caskroom, "tool", "latest"));
    expect((await gkCheck(f.env, "tool", f.opts())).note).toBe("tool: 1 unapproved");
  });
  test("only the newest version directory is scanned", async () => {
    const f = fixture();
    const old = f.version("1.1");
    q("0181", join(old, "bin/tool"));
    utimesSync(old, new Date("2026-01-01"), new Date("2026-01-01"));
    f.version("1.2");
    expect((await gkCheck(f.env, "tool", f.opts())).note).toBe("");
  });
  test("a missing caskroom is a no-op, never a failure", async () => {
    expect(await gkCheck(fixture().env, "nosuchcask", fixture().opts())).toEqual({ note: "", log: [] });
  });
});

describe.if(mac)("gkRelease", () => {
  const released = async (o: Parameters<typeof fixture>[0], oldFlags: string | undefined, setup?: (f: ReturnType<typeof fixture>) => void, dryRun = false) => {
    const f = fixture(o);
    const old = f.version("1.1", oldFlags);
    f.link(old);
    setup?.(f);
    const prior = await gkSnapshot(f.env, "tool");
    const ver = f.upgrade(old);
    const log = await gkRelease(f.env, "tool", f.opts(dryRun), { prior });
    return { f, ver, log, prior, tool: st(join(ver, "bin/tool")), helper: st(join(ver, "bin/helper")) };
  };
  test("prior approved, same team, notarized → quarantine removed, logged, the team pinned", async () => {
    const v = await released({}, "01c1");
    expect([v.tool, v.helper]).toEqual(["none", "none"]);
    expect(await Bun.file(join(v.f.env.stateDir, "gatekeeper-teams.tsv")).text()).toBe("tool\tTEAMAAAAAA\n");
    expect((await Bun.file(join(v.f.env.stateDir, "gatekeeper-release.tsv")).text()).trim().split("\n")).toHaveLength(2);
    expect(v.log).toContain("  tool: Gatekeeper — released 2 file(s), notarized TEAMAAAAAA");
  });
  test("prior never approved → nothing released", async () => {
    const v = await released({}, "0181");
    expect(v.tool).toBe("0181");
    expect(v.log.join("\n")).toContain("previous version was never approved");
  });
  test("an unquarantined prior counts as approved (Homebrew's rule)", async () => {
    const v = await released({}, undefined);
    expect(v.tool).toBe("none");
  });
  test("a new file signed by another team is kept, with an alert, even when Gatekeeper accepts it", async () => {
    const v = await released({ teams: { helper: "EVILTEAM00" }, notarizedAny: true }, "01c1");
    expect([v.tool, v.helper]).toEqual(["none", "0181"]);
    expect(v.f.notices.at(-1)).toContain("EVILTEAM00");
  });
  test("a pinned team that differs → nothing released, with an alert", async () => {
    const v = await released({}, "01c1", (f) => writeFileSync(join(f.env.stateDir, "gatekeeper-teams.tsv"), "tool\tPINNEDTEAM\n"));
    expect([v.tool, v.helper]).toEqual(["0181", "0181"]);
    expect(v.f.notices.at(-1)).toContain("PINNEDTEAM");
  });
  test("a pin that matches the team releases, and no second pin line is written", async () => {
    const v = await released({}, "01c1", (f) => writeFileSync(join(f.env.stateDir, "gatekeeper-teams.tsv"), "tool\tTEAMAAAAAA\n"));
    expect([v.tool, v.helper]).toEqual(["none", "none"]);
    expect(await Bun.file(join(v.f.env.stateDir, "gatekeeper-teams.tsv")).text()).toBe("tool\tTEAMAAAAAA\n");
  });
  test("an unreadable pins file holds, it never reads as no pin", async () => {
    const v = await released({}, "01c1", (f) => mkdirSync(join(f.env.stateDir, "gatekeeper-teams.tsv")));
    expect([v.tool, v.helper]).toEqual(["0181", "0181"]);
    expect(v.log.join("\n")).toContain("quarantine kept — cannot read");
  });
  test("a Gatekeeper rejection keeps that file quarantined", async () => {
    const v = await released({ reject: ["helper"] }, "01c1");
    expect([v.tool, v.helper]).toEqual(["none", "0181"]);
  });
  test("dry-run changes nothing", async () => {
    const v = await released({}, "01c1", undefined, true);
    expect(v.tool).toBe("0181");
    expect(v.log).toContain("  tool: would release bin/tool");
    expect(existsSync(join(v.f.env.stateDir, "gatekeeper-teams.tsv"))).toBe(false);
    expect(existsSync(join(v.f.env.stateDir, "gatekeeper-release.tsv"))).toBe(false);
  });
  test("a removal that cannot be logged is not made", async () => {
    const v = await released({}, "01c1", (f) => mkdirSync(join(f.env.stateDir, "gatekeeper-release.tsv")));
    expect([v.tool, v.helper]).toEqual(["0181", "0181"]);
    expect(v.f.notices.at(-1)).toContain("release log not writable");
  });
  test("revert with an unreadable release log says so and restores nothing", async () => {
    const f = fixture();
    mkdirSync(join(f.env.stateDir, "gatekeeper-release.tsv"));
    expect((await gkRevert(f.env, "tool"))[0]).toContain("cannot read");
  });
  test("revert restores every recorded quarantine value", async () => {
    const v = await released({}, "01c1");
    expect(v.tool).toBe("none");
    const log = await gkRevert(v.f.env, "tool");
    expect(log).toEqual(["  tool: restored quarantine on 2 file(s)"]);
    expect([st(join(v.ver, "bin/tool")), st(join(v.ver, "bin/helper"))]).toEqual(["0181", "0181"]);
  });
  test("approve with two teams on the linked binaries keeps the quarantine", async () => {
    const f = fixture({ teams: { helper: "TEAMBBBBBB" } });
    const ver = f.version("1.2", "0181");
    f.link(ver);
    const log = await gkRelease(f.env, "tool", f.opts(), "approve");
    expect([st(join(ver, "bin/tool")), st(join(ver, "bin/helper"))]).toEqual(["0181", "0181"]);
    expect(log).toContain("  tool: quarantine kept — no single Team ID on the linked binaries");
  });
  test("approve ignores an unsigned linked binary when the rest share one team", async () => {
    const f = fixture({ teams: { helper: "" } });
    const ver = f.version("1.2", "0181");
    f.link(ver);
    await gkRelease(f.env, "tool", f.opts(), "approve");
    expect(st(join(ver, "bin/tool"))).toBe("none");
    expect(await Bun.file(join(f.env.stateDir, "gatekeeper-teams.tsv")).text()).toBe("tool\tTEAMAAAAAA\n");
  });
  test("approve (the operator's bootstrap) needs no prior state and pins the linked binaries' team", async () => {
    const f = fixture();
    const ver = f.version("1.2", "0181");
    f.link(ver);
    await gkRelease(f.env, "tool", f.opts(), "approve");
    expect([st(join(ver, "bin/tool")), st(join(ver, "bin/helper"))]).toEqual(["none", "none"]);
    expect(await Bun.file(join(f.env.stateDir, "gatekeeper-teams.tsv")).text()).toBe("tool\tTEAMAAAAAA\n");
  });
  test("a removal that fails is said, with the file it failed on", async () => {
    const f = fixture();
    const ver = f.version("1.2", "0181");
    f.link(ver);
    const exec: typeof f.env.exec = async (argv, o) => (argv[0] === "xattr" && argv[1] === "-d" && argv.at(-1)!.endsWith("/tool") ? { rc: 1, out: "", err: "" } : f.env.exec(argv, o));
    const log = await gkRelease({ ...f.env, exec }, "tool", f.opts(), "approve");
    expect(log).toContain("  tool: quarantine kept on: bin/tool(the quarantine flag could not be removed) ");
  });
  type Fx = ReturnType<typeof fixture>;
  // The cask declares these commands: brew info answers with one binary artifact for each (a rename target, and the source it names under the app folder).
  const declare = (f: Fx, cmds: [name: string, src: string][]) => {
    const json = JSON.stringify({ casks: [{ artifacts: cmds.map(([n, s]) => ({ binary: [`$APPDIR/${s}`, { target: n }] })) }] });
    const brew = join(f.dir, "brew");
    writeFileSync(brew, `#!/bin/sh\ncat <<'JSON'\n${json}\nJSON\n`);
    chmodSync(brew, 0o755);
    f.env.brew = brew;
  };
  const decl = (...names: string[]): [string, string][] => names.map((n) => [n, `bin/${n}`]);
  // Links the named commands to a copy of the version's file outside the Caskroom (relative: written as ../../apps/<name>); the rest link into the version.
  const copyLinks = (f: Fx, names: string[], relative = false) => {
    const ver = f.version("1.2", "0181");
    mkdirSync(join(f.dir, "apps"), { recursive: true });
    for (const b of ["tool", "helper"]) {
      const l = join(f.env.prefix, "bin", b);
      if (names.includes(b)) {
        copyFileSync(join(ver, "bin", b), join(f.dir, "apps", b));
        symlinkSync(relative ? `../../apps/${b}` : join(f.dir, "apps", b), l);
      } else symlinkSync(join(ver, "bin", b), l);
    }
    return ver;
  };
  test("approve takes the team from a declared command linked to a copy of a file of the version, outside the Caskroom", async () => {
    const f = fixture();
    const ver = copyLinks(f, ["tool", "helper"]);
    declare(f, decl("tool", "helper"));
    await gkRelease(f.env, "tool", f.opts(), "approve");
    expect([st(join(ver, "bin/tool")), st(join(ver, "bin/helper"))]).toEqual(["none", "none"]);
    expect(await Bun.file(join(f.env.stateDir, "gatekeeper-teams.tsv")).text()).toBe("tool\tTEAMAAAAAA\n");
  });
  test("the team comes from the file of the version the copy equals: the copy is never read", async () => {
    const f = fixture({ outside: "TEAMOTHERX" });
    const ver = copyLinks(f, ["tool", "helper"]);
    declare(f, decl("tool", "helper"));
    await gkRelease(f.env, "tool", f.opts(), "approve");
    expect([st(join(ver, "bin/tool")), st(join(ver, "bin/helper"))]).toEqual(["none", "none"]);
    expect(await Bun.file(join(f.env.stateDir, "gatekeeper-teams.tsv")).text()).toBe("tool\tTEAMAAAAAA\n");
    expect(f.read.filter((p) => !p.includes("/1.2/"))).toEqual([]);
  });
  test("a command the cask does not declare lends nothing, though it is a copy of a file of the version: the cask's own command is released, the helper with another team stays", async () => {
    // The helper has another team than the tool: counted, the third party's link would give two teams and nothing would be released
    const f = fixture({ teams: { helper: "TEAMOTHERX" } });
    const ver = f.version("1.2", "0181");
    mkdirSync(join(f.dir, "apps"), { recursive: true });
    copyFileSync(join(ver, "bin/helper"), join(f.dir, "apps/helper"));
    symlinkSync(join(ver, "bin/tool"), join(f.env.prefix, "bin/tool"));
    symlinkSync(join(f.dir, "apps/helper"), join(f.env.prefix, "bin/other"));
    declare(f, decl("tool"));
    await gkRelease(f.env, "tool", f.opts(), "approve");
    expect([st(join(ver, "bin/tool")), st(join(ver, "bin/helper"))]).toEqual(["none", "0181"]);
    expect(await Bun.file(join(f.env.stateDir, "gatekeeper-teams.tsv")).text()).toBe("tool\tTEAMAAAAAA\n");
  });
  test("a command that is not the cask's, identical to a file the cask bundles, releases nothing and pins nothing", async () => {
    const f = fixture();
    const ver = f.version("1.2", "0181");
    mkdirSync(join(f.dir, "apps"), { recursive: true });
    copyFileSync(join(ver, "bin/helper"), join(f.dir, "apps/helper"));
    symlinkSync(join(f.dir, "apps/helper"), join(f.env.prefix, "bin/other"));
    declare(f, decl("tool"));
    const log = await gkRelease(f.env, "tool", f.opts(), "approve");
    expect([st(join(ver, "bin/tool")), st(join(ver, "bin/helper"))]).toEqual(["0181", "0181"]);
    expect(log).toContain("  tool: quarantine kept — no single Team ID on the linked binaries");
    expect(existsSync(join(f.env.stateDir, "gatekeeper-teams.tsv"))).toBe(false);
  });
  test("a relative link is taken from the folder of the link; one into the version folder is a link into it, not a copy", async () => {
    const f = fixture();
    const ver = copyLinks(f, ["tool", "helper"], true);
    declare(f, decl("tool", "helper"));
    await gkRelease(f.env, "tool", f.opts(), "approve");
    expect([st(join(ver, "bin/tool")), st(join(ver, "bin/helper"))]).toEqual(["none", "none"]);
    const g = fixture();
    const gver = g.version("1.2", "0181");
    rmSync(join(g.env.prefix, "bin"), { recursive: true, force: true });
    mkdirSync(join(g.env.prefix, "bin"), { recursive: true });
    symlinkSync("../../Caskroom/tool/1.2/bin/tool", join(g.env.prefix, "bin/tool"));
    symlinkSync("../../Caskroom/tool/1.2/bin/../../other/helper", join(g.env.prefix, "bin/helper"));
    expect(gkLinked(g.env, gver)).toEqual([join(gver, "bin/tool")]);
  });
  // The copy match, one guard at a time: gkLinked is read directly (the files and links are real).
  const one = (setup: (f: Fx, ver: string, out: string) => void, names: [string, string][] = decl("tool")) => {
    const f = fixture();
    const ver = f.version("1.2", "0181");
    const out = join(f.dir, "apps");
    mkdirSync(out, { recursive: true });
    rmSync(join(f.env.prefix, "bin"), { recursive: true, force: true });
    mkdirSync(join(f.env.prefix, "bin"), { recursive: true });
    setup(f, ver, out);
    declare(f, names);
    const notes: string[] = [];
    return { f, ver, notes, linked: gkLinked(f.env, ver, new Map(names), notes) };
  };
  const toOut = (f: Fx, out: string, name = "tool") => symlinkSync(join(out, name), join(f.env.prefix, "bin", name));
  test("a declared command linked to a file of the same name and size but other bytes is not a copy", () => {
    const r = one((f, ver, out) => {
      const bytes = readFileSync(join(ver, "bin/tool"));
      bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
      writeFileSync(join(out, "tool"), bytes);
      toOut(f, out);
    });
    expect(r.linked).toEqual([]);
  });
  test("a copy of another file of the version, under another name than the declared source, is not the command's copy", () => {
    const r = one((f, ver, out) => {
      copyFileSync("/bin/ls", join(ver, "bin/helper"));
      copyFileSync("/bin/ls", join(out, "tool"));
      toOut(f, out);
    });
    expect(r.linked).toEqual([]);
  });
  const sparse = (p: string, bytes: number) => {
    writeFileSync(p, "");
    truncateSync(p, bytes);
  };
  test("a file of 300 MB is compared and counted", () => {
    const r = one((f, ver, out) => {
      sparse(join(ver, "bin/tool"), 300 * 1024 * 1024);
      sparse(join(out, "tool"), 300 * 1024 * 1024);
      toOut(f, out);
    });
    expect(r.linked).toEqual([join(r.ver, "bin/tool")]);
    expect(r.notes).toEqual([]);
  });
  test("files that differ only after the first chunk read are not copies", () => {
    const r = one((f, ver, out) => {
      const bytes = Buffer.alloc(3 * 1024 * 1024, 7);
      writeFileSync(join(ver, "bin/tool"), bytes);
      bytes[2 * 1024 * 1024 + 5] = 8;
      writeFileSync(join(out, "tool"), bytes);
      toOut(f, out);
    });
    expect(r.linked).toEqual([]);
  });
  test("a declared source with no folder is the file at that path, not a copy of a same-named file in a folder", () => {
    const r = one((f, ver, out) => {
      mkdirSync(join(ver, "vendor"), { recursive: true });
      copyFileSync("/bin/echo", join(ver, "vendor/tool"));
      rmSync(join(ver, "bin/tool"));
      copyFileSync("/bin/echo", join(out, "tool"));
      toOut(f, out);
    }, [["tool", "tool"]]);
    expect(r.linked).toEqual([]);
  });
  test("a file over the cap is not compared, and the notes say that the cap stopped it", () => {
    const r = one((f, ver, out) => {
      sparse(join(ver, "bin/tool"), COPY_MAX_BYTES + 1);
      sparse(join(out, "tool"), COPY_MAX_BYTES + 1);
      toOut(f, out);
    });
    expect(r.linked).toEqual([]);
    expect(r.notes.join("\n")).toContain("larger than");
  });
  test("the release log says when the cap stopped a copy", async () => {
    const f = fixture();
    const ver = f.version("1.2", "0181");
    mkdirSync(join(f.dir, "apps"), { recursive: true });
    sparse(join(ver, "bin/tool"), COPY_MAX_BYTES + 1);
    sparse(join(f.dir, "apps/tool"), COPY_MAX_BYTES + 1);
    symlinkSync(join(f.dir, "apps/tool"), join(f.env.prefix, "bin/tool"));
    declare(f, decl("tool"));
    const log = await gkRelease(f.env, "tool", f.opts(), "approve");
    expect(log.join("\n")).toContain("larger than");
  });
  test("the declared path decides, not the base name alone: a file of the same name under another folder is not the command's copy", () => {
    const r = one(
      (f, ver, out) => {
        mkdirSync(join(ver, "other"), { recursive: true });
        copyFileSync("/bin/echo", join(ver, "other/tool"));
        rmSync(join(ver, "bin/tool"));
        copyFileSync("/bin/echo", join(out, "tool"));
        toOut(f, out);
      },
      [["tool", "vendor/tool"]],
    );
    expect(r.linked).toEqual([]);
    const ok = one(
      (f, ver, out) => {
        mkdirSync(join(ver, "vendor"), { recursive: true });
        copyFileSync("/bin/echo", join(ver, "vendor/tool"));
        copyFileSync("/bin/echo", join(out, "tool"));
        toOut(f, out);
      },
      [["tool", "vendor/tool"]],
    );
    expect(ok.linked).toEqual([join(ok.ver, "vendor/tool")]);
  });
  test("an absolute link with .. is taken as the place it names: one that leaves the version folder lends no team", () => {
    const f = fixture();
    const ver = f.version("1.2", "0181");
    mkdirSync(join(f.dir, "elsewhere"), { recursive: true });
    copyFileSync("/bin/echo", join(f.dir, "elsewhere/tool"));
    rmSync(join(f.env.prefix, "bin"), { recursive: true, force: true });
    mkdirSync(join(f.env.prefix, "bin"), { recursive: true });
    symlinkSync(`${ver}/../../../elsewhere/tool`, join(f.env.prefix, "bin/tool"));
    expect(gkLinked(f.env, ver)).toEqual([]);
  });
  test("a link inside the version folder is not a file, and a file nine folders down is not reached", () => {
    const viaLink = one((f, ver, out) => {
      copyFileSync("/bin/echo", join(out, "tool"));
      rmSync(join(ver, "bin/tool"));
      symlinkSync(join(out, "tool"), join(ver, "bin/tool"));
      toOut(f, out);
    });
    expect(viaLink.linked).toEqual([]);
    const at = (dirs: string) =>
      one(
        (f, ver, out) => {
          mkdirSync(join(ver, dirs), { recursive: true });
          copyFileSync("/bin/echo", join(ver, dirs, "tool"));
          rmSync(join(ver, "bin/tool"));
          copyFileSync("/bin/echo", join(out, "tool"));
          toOut(f, out);
        },
        [["tool", `${dirs}/tool`]],
      );
    expect(at("a/b/c/d/e/f/g/h/i").linked).toEqual([]);
    expect(at("a/b/c/d/e/f/g/h").linked).toHaveLength(1);
    const near = one((f, ver, out) => {
      copyFileSync("/bin/echo", join(out, "tool"));
      toOut(f, out);
    });
    expect(near.linked).toEqual([join(near.ver, "bin/tool")]);
  });
  test("with no brew answer the copy match is off", async () => {
    const f = fixture();
    const ver = copyLinks(f, ["tool", "helper"]);
    const log = await gkRelease(f.env, "tool", f.opts(), "approve");
    expect([st(join(ver, "bin/tool")), st(join(ver, "bin/helper"))]).toEqual(["0181", "0181"]);
    expect(log).toContain("  tool: quarantine kept — no single Team ID on the linked binaries");
  });
  describe("caskCommands", () => {
    const answer = (f: Fx, script: string) => {
      const brew = join(f.dir, "brew");
      writeFileSync(brew, `#!/bin/sh\n${script}\n`);
      chmodSync(brew, 0o755);
      f.env.brew = brew;
    };
    const json = (artifacts: unknown) => `cat <<'JSON'\n${JSON.stringify({ casks: [{ artifacts }] })}\nJSON`;
    test("a renamed command is named by its target and keeps its source path; one with no target is named by its source", async () => {
      const f = fixture();
      answer(f, json([{ binary: ["$APPDIR/Tool.app/Contents/MacOS/tool", { target: "tl" }] }, { binary: ["bin/plain"] }, { app: ["Tool.app"] }]));
      expect([...(await caskCommands(f.env, "tool"))!]).toEqual([["tl", "Tool.app/Contents/MacOS/tool"], ["plain", "bin/plain"]]);
    });
    test("a rename target that names a path outside <prefix>/bin is not a command of it", async () => {
      const f = fixture();
      answer(f, json([{ binary: ["bin/a", { target: "/elsewhere/a" }] }, { binary: ["bin/b", { target: join(f.env.prefix, "bin/b") }] }]));
      expect([...(await caskCommands(f.env, "tool"))!]).toEqual([["b", "bin/b"]]);
    });
    test("brew failing (even after a valid answer), bad JSON, no artifact list and no brew at all say nothing", async () => {
      const f = fixture();
      expect(await caskCommands(f.env, "tool")).toBeUndefined();
      answer(f, `${json([{ binary: ["bin/tool"] }])}\nexit 1`);
      expect(await caskCommands(f.env, "tool")).toBeUndefined();
      answer(f, "exit 1");
      expect(await caskCommands(f.env, "tool")).toBeUndefined();
      answer(f, "echo not-json");
      expect(await caskCommands(f.env, "tool")).toBeUndefined();
      answer(f, `echo '{"casks":[{}]}'`);
      expect(await caskCommands(f.env, "tool")).toBeUndefined();
    });
  });
  test("the real gates reject a copy of a system binary (no Developer ID team, not notarized)", async () => {
    const f = fixture();
    const g = realGates(realExec);
    const ver = f.version("1.2", "0181");
    f.link(ver);
    expect(await g.notarized(join(ver, "bin/tool"), "TEAMAAAAAA")).toBe(false);
    const env = { ...f.env, ...g };
    await gkRelease(env, "tool", f.opts(), { prior: { prior: "ok", team: "TEAMAAAAAA" } });
    expect(st(join(ver, "bin/tool"))).toBe("0181");
  });
});

describe.if(mac)("gkSnapshot", () => {
  for (const [label, teams] of [
    ["two teams", { tool: "TEAMAAAAAA", helper: "TEAMBBBBBB" }],
    ["an unsigned binary", { helper: "" }],
    ["a binary whose team is not set", { helper: "not set" }],
  ] as const) {
    test(`${label} on the linked binaries → unknown, so nothing is released`, async () => {
      const f = fixture();
      const old = f.version("1.1", "01c1");
      f.link(old);
      const env = { ...f.env, team: async (p: string) => (teams as Record<string, string>)[p.split("/").at(-1)!] ?? "TEAMAAAAAA" };
      expect(await gkSnapshot(env, "tool")).toEqual({ prior: "unknown", team: "" });
    });
  }
});

describe.if(mac)("spctl by absolute path", () => {
  test("realGates calls /usr/sbin/spctl by path, so it works with no /usr/sbin on PATH", async () => {
    const seen: string[] = [];
    const g = realGates(async (argv) => (seen.push(argv[0]!), realExec(argv, { env: { PATH: "/opt/homebrew/bin:/usr/bin:/bin" } })));
    expect(await g.notarized("/bin/echo", "TEAMAAAAAA")).toBe(false);
    expect(seen).toEqual(["/usr/sbin/spctl"]);
    const r = await realExec(["/usr/sbin/spctl", "--status"], { env: { PATH: "/opt/homebrew/bin:/usr/bin:/bin" } });
    expect(`${r.out}${r.err}`).toMatch(/assessments (enabled|disabled)/);
  });
});

describe("realGates: tool output parsed by line, never fooled by the file name (audit 0.2.2)", () => {
  const TEAM = "ABCDE12345";
  const ok = `source=Notarized Developer ID\norigin=Developer ID Application: Example Inc (${TEAM})\n`;
  const fake = (r: { rc: number; out?: string; err?: string }) => realGates(async () => ({ rc: r.rc, out: r.out ?? "", err: r.err ?? "" }));
  test("a genuine accept passes", async () => {
    const f = "/c/app/1.2/bin/tool";
    expect(await fake({ rc: 0, err: `${f}: accepted\n${ok}` }).notarized(f, TEAM)).toBe(true);
  });
  test("a rejected file whose name carries the accept markers is held", async () => {
    // Mutant caught: substring checks over the whole output; spctl echoes the file name.
    const f = `/c/app/1.2/bin/x: accepted source=Notarized Developer ID (${TEAM})`;
    expect(await fake({ rc: 3, err: `${f}: rejected\nsource=no usable signature\n` }).notarized(f, TEAM)).toBe(false);
    expect(await fake({ rc: 0, err: `${f}: rejected\nsource=Unnotarized Developer ID\norigin=Developer ID Application: Other (${TEAM})\n` }).notarized(f, TEAM)).toBe(false);
  });
  test("a name with a newline that forges whole lines is held", async () => {
    const f = `/c/app/1.2/bin/x: accepted\nsource=Notarized Developer ID\norigin=Developer ID Application: E (${TEAM})\n/c/app/1.2/bin/x`;
    expect(await fake({ rc: 0, err: `${f}: rejected\nsource=no usable signature\n` }).notarized(f, TEAM)).toBe(false);
  });
  test("a non-zero exit is held whatever the text says", async () => {
    const f = "/c/app/1.2/bin/tool";
    expect(await fake({ rc: 3, err: `${f}: accepted\n${ok}` }).notarized(f, TEAM)).toBe(false);
  });
  test("an accept for another team, or a doubled source line, is held", async () => {
    const f = "/c/app/1.2/bin/tool";
    expect(await fake({ rc: 0, err: `${f}: accepted\n${ok}` }).notarized(f, "ZZZZZ99999")).toBe(false);
    expect(await fake({ rc: 0, err: `${f}: accepted\nsource=Notarized Developer ID\nsource=Unnotarized Developer ID\norigin=Developer ID Application: E (${TEAM})\n` }).notarized(f, TEAM)).toBe(false);
  });
  test("codesign: a name that forges a TeamIdentifier line gets no team", async () => {
    // Mutant caught: the first ^TeamIdentifier= line taken, which a newline in the Executable= path can supply.
    const f = `/c/app/1.2/bin/x\nTeamIdentifier=${TEAM}`;
    expect(await fake({ rc: 0, err: `Executable=${f}\nIdentifier=x\nTeamIdentifier=OTHER12345\n` }).team(f)).toBe("");
    expect(await fake({ rc: 1, err: `Executable=/c/x\nTeamIdentifier=${TEAM}\n` }).team("/c/x")).toBe("");
    expect(await fake({ rc: 0, err: `Executable=/c/x\nIdentifier=x\nTeamIdentifier=${TEAM}\n` }).team("/c/x")).toBe(TEAM);
    expect(await fake({ rc: 0, err: "Executable=/c/x\nIdentifier=x\nTeamIdentifier=not set\n" }).team("/c/x")).toBe("not set");
  });
});

describe("unreadable quarantine state is never none or empty", () => {
  const exec = (answers: Record<string, { rc: number; out?: string; err?: string }>): GkEnv["exec"] => async (argv) => {
    const a = answers[argv[0]!];
    return { rc: a?.rc ?? 0, out: a?.out ?? "", err: a?.err ?? "" };
  };
  const env = (e: GkEnv["exec"]): GkEnv => ({ exec: e, caskroom: "/cr", prefix: "/pre", stateDir: "/st", team: async () => "T", notarized: async () => true });
  test("gkState: xattr failing for a reason other than an absent flag is unreadable; an absent flag is none", async () => {
    expect(await gkState(env(exec({ xattr: { rc: 1, err: "xattr: No such xattr: com.apple.quarantine" } })), "/f")).toBe("none");
    expect(await gkState(env(exec({ xattr: { rc: 1, err: "xattr: [Errno 13] Permission denied: '/f'" } })), "/f")).toBe("unreadable");
    expect(await gkState(env(exec({ xattr: { rc: 0, out: "0181;6abd1b71;x;y\n" } })), "/f")).toBe("pending");
  });
  test("gkPending: a find that failed, or a file whose flags could not be read, is undefined, never an empty list", async () => {
    expect(await gkPending(env(exec({ find: { rc: 1, out: "/v/a\0" } })), "/v")).toBeUndefined();
    expect(await gkPending(env(exec({ find: { rc: 0, out: "/v/a\0" }, xattr: { rc: 1, err: "Permission denied" } })), "/v")).toBeUndefined();
    expect(await gkPending(env(exec({ find: { rc: 0, out: "/v/a\0" }, xattr: { rc: 1, err: "No such xattr: com.apple.quarantine" } })), "/v")).toEqual([]);
  });
  test("gkPending: a quarantined file whose `file -b` failed is undefined, never left out of the list", async () => {
    const q = { find: { rc: 0, out: "/v/a\0" }, xattr: { rc: 0, out: "0181;6abd1b71;x;y\n" } };
    expect(await gkPending(env(exec({ ...q, file: { rc: 1, out: "Mach-O 64-bit executable arm64\n" } })), "/v")).toBeUndefined();
    expect(await gkPending(env(exec({ ...q, file: { rc: 0, out: "Mach-O 64-bit executable arm64\n" } })), "/v")).toEqual(["/v/a"]);
    expect(await gkPending(env(exec({ ...q, file: { rc: 0, out: "ASCII text\n" } })), "/v")).toEqual([]);
  });
});

describe("unreadable quarantine flags reach the release, the check and the snapshot", () => {
  const dir = mkdtempSync(join(root, "unreadable-"));
  // A caskroom with one version dir and a prefix/bin link into it; exec answers only what the case scripts.
  const setup = (answers: Record<string, { rc: number; out?: string; err?: string }>) => {
    const ver = join(dir, "Caskroom", "tool", "1.2");
    mkdirSync(join(ver, "bin"), { recursive: true });
    mkdirSync(join(dir, "prefix", "bin"), { recursive: true });
    writeFileSync(join(ver, "bin", "tool"), "x");
    if (!existsSync(join(dir, "prefix", "bin", "tool"))) symlinkSync(join(ver, "bin", "tool"), join(dir, "prefix", "bin", "tool"));
    const env: GkEnv = {
      exec: async (argv) => ({ rc: answers[argv[0]!]?.rc ?? 0, out: answers[argv[0]!]?.out ?? "", err: answers[argv[0]!]?.err ?? "" }),
      caskroom: join(dir, "Caskroom"), prefix: join(dir, "prefix"), stateDir: join(dir, "state"), team: async () => "TEAMAAAAAA", notarized: async () => true,
    };
    const notices: string[] = [];
    const o: GkOptions = { dryRun: false, host: "fixture", notify: (t) => void notices.push(t) };
    return { env, ver, notices, o };
  };
  test("gkRelease keeps the quarantine and says why when the listing cannot be read", async () => {
    const f = setup({ find: { rc: 1 } });
    const log = await gkRelease(f.env, "tool", f.o, "approve");
    expect(log).toEqual([`  tool: quarantine kept — the quarantine flags of ${f.ver} could not be read`]);
  });
  test("gkCheck reports unreadable flags with a note and one notice, never a clean result", async () => {
    const f = setup({ find: { rc: 1 } });
    const v = await gkCheck(f.env, "tool", f.o);
    expect(v.note).toBe("tool: quarantine flags unreadable");
    expect(f.notices).toHaveLength(1);
    expect(f.notices[0]).toContain("Gatekeeper state unreadable");
  });
  test("gkCheck: a pending file whose kind cannot be read on the second look is unreadable, never a clean result", async () => {
    const f = setup({});
    const file = join(f.ver, "bin", "tool");
    let kinds = 0;
    f.env.exec = async (argv) => {
      if (argv[0] === "find") return { rc: 0, out: `${file}\0`, err: "" };
      if (argv[0] === "xattr") return { rc: 0, out: "0181;6abd1b71;x;y\n", err: "" };
      if (argv[0] === "file") return ++kinds === 1 ? { rc: 0, out: "Mach-O 64-bit executable arm64\n", err: "" } : { rc: 1, out: "", err: "file: cannot open" };
      return { rc: 0, out: "", err: "" };
    };
    const v = await gkCheck(f.env, "tool", f.o);
    expect(v.note).toBe("tool: quarantine flags unreadable");
    expect(f.notices).toHaveLength(1);
    expect(f.notices[0]).toContain("Gatekeeper state unreadable");
  });
  test("gkSnapshot answers unknown, never ok, when a linked file's flags cannot be read", async () => {
    const f = setup({ xattr: { rc: 1, err: "xattr: [Errno 13] Permission denied" } });
    expect(await gkSnapshot(f.env, "tool")).toEqual({ prior: "unknown", team: "" });
  });
  test("gkSnapshot with an absent flag stays ok with its team", async () => {
    const f = setup({ xattr: { rc: 1, err: "xattr: No such xattr: com.apple.quarantine" } });
    expect(await gkSnapshot(f.env, "tool")).toEqual({ prior: "ok", team: "TEAMAAAAAA" });
  });
});

// A cask whose binary stanza is a command wrapper: <prefix>/bin/agy -> <ver>/.homebrew-command-wrappers/agy, a script that execs the signed binary in the version dir.
describe.skipIf(!mac)("a command_wrapper cask", () => {
  function wrapped(o: { target?: (ver: string, outside: string) => string; script?: (t: string) => string; wrapperAsSymlink?: boolean } = {}) {
    const dir = join(root, `wrap-${++n}`);
    const env: GkEnv = {
      exec: realExec, caskroom: join(dir, "Caskroom"), prefix: join(dir, "prefix"), stateDir: join(dir, "state"),
      team: async (f) => (f.endsWith("/antigravity") ? "TEAMAAAAAA" : ""), // the script is unsigned, as on a real host
      notarized: async (f, team) => f.endsWith("/antigravity") && team === "TEAMAAAAAA",
    };
    const ver = join(env.caskroom, "agy", "1.5");
    mkdirSync(join(ver, ".homebrew-command-wrappers"), { recursive: true });
    mkdirSync(join(env.prefix, "bin"), { recursive: true });
    mkdirSync(env.stateDir, { recursive: true });
    const bin = join(ver, "antigravity");
    copyFileSync("/bin/echo", bin);
    q("0181", bin);
    const outside = join(dir, "elsewhere");
    copyFileSync("/bin/echo", outside);
    const target = (o.target ?? ((v) => join(v, "antigravity")))(ver, outside);
    const script = join(ver, ".homebrew-command-wrappers", "agy");
    writeFileSync(script, (o.script ?? ((t) => `#!/bin/bash\nAGY_CLI_DISABLE_AUTO_UPDATE="true" exec "${t}"  "$@"\n`))(target));
    chmodSync(script, 0o755);
    symlinkSync(script, join(env.prefix, "bin", "agy"));
    return { env, ver, bin, script, outside };
  }
  const opts: GkOptions = { dryRun: false, host: "t", notify: () => {} };

  test("the linked binary is the one the wrapper execs, and it is released under its own Team ID", async () => {
    // Fails on: gkLinked (gatekeeper.ts) returning the wrapper script itself: it has no Team ID, so the release said "no single Team ID on the linked binaries".
    const f = wrapped();
    expect(gkLinked(f.env, f.ver)).toEqual([f.bin]);
    const log = await gkRelease(f.env, "agy", opts, "approve");
    expect(log.join("\n")).toContain("released 1 file(s), notarized TEAMAAAAAA");
    expect(st(f.bin)).toBe("none");
  });
  test("gkSnapshot reads the wrapper cask's binary: approved before, so the next version is released by itself", async () => {
    const f = wrapped();
    q("01c1", f.bin);
    expect(await gkSnapshot(f.env, "agy")).toEqual({ prior: "ok", team: "TEAMAAAAAA" });
  });
  test("a wrapper that execs a binary outside the version dir keeps the wrapper: nothing foreign supplies the Team ID", async () => {
    // Fails on: the inside-the-version-dir test on the exec path in gkLinked.
    const f = wrapped({ target: (_v, outside) => outside });
    expect(gkLinked(f.env, f.ver)).toEqual([f.script]);
    expect((await gkRelease(f.env, "agy", opts, "approve")).join("\n")).toContain("no single Team ID");
    expect(st(f.bin)).toBe("0181");
  });
  test("a path that climbs out with .. is outside", () => {
    const f = wrapped({ target: (v) => `${v}/../1.5/antigravity` });
    expect(gkLinked(f.env, f.ver)).toEqual([f.script]);
  });
  test("two exec lines, no exec line, or a symlink as the exec target keep the wrapper", () => {
    // Fails on: the exactly-one-exec rule and the regular-file rule in gkLinked.
    for (const script of [(t: string) => `#!/bin/bash\nexec "${t}"\nexec "${t}"\n`, () => "#!/bin/bash\necho hi\n"]) {
      const f = wrapped({ script });
      expect(gkLinked(f.env, f.ver)).toEqual([f.script]);
    }
    const g = wrapped({ target: (v) => join(v, "alias") });
    symlinkSync(g.bin, join(g.ver, "alias"));
    expect(gkLinked(g.env, g.ver)).toEqual([g.script]);
  });
  test("any other command line, before or after the exec, or a value that runs something, keeps the wrapper", () => {
    // Fails on: the one-command-line rule and the anchored WRAPPER_EXEC pattern in gkLinked: a script with `curl ... | sh` ahead of the exec would lend its target's Team ID.
    const scripts: ((t: string) => string)[] = [
      (t) => `#!/bin/bash\ncurl -s https://example.invalid/x | sh\nexec "${t}" "$@"\n`,
      (t) => `#!/bin/bash\nexec "${t}" "$@"\ncurl -s https://example.invalid/x | sh\n`,
      (t) => `#!/bin/bash\nexec "${t}" "$@"; touch /tmp/x\n`,
      (t) => `#!/bin/bash\nset -e\nexec "${t}" "$@"\n`,
      (t) => `#!/bin/bash\nX="$(id)" exec "${t}" "$@"\n`,
      (t) => `#!/bin/bash\nX="a" Y=b exec "${t}" "$@"\n`,
      (t) => `#!/bin/sh\nexec "${t}" "$@"\n`,
      (t) => `exec "${t}" "$@"\n`,
    ];
    for (const script of scripts) {
      const f = wrapped({ script });
      expect(gkLinked(f.env, f.ver), script("T")).toEqual([f.script]);
    }
  });
  test("the real wrapper's form (an env assignment, then exec with two spaces before $@) and blank or comment lines are taken", () => {
    for (const script of [
      (t: string) => `#!/bin/bash\nAGY_CLI_DISABLE_AUTO_UPDATE="true" exec "${t}"  "$@"\n`,
      (t: string) => `#!/bin/bash\n\n# made by brew\nexec "${t}" "$@"\n\n`,
    ]) {
      const f = wrapped({ script });
      expect(gkLinked(f.env, f.ver)).toEqual([f.bin]);
    }
  });
  test("an exec path through a symlinked folder in the version dir is refused: the file read must be inside the version dir", () => {
    // Fails on: the realpath test in wrapperTarget (gatekeeper.ts): a link ver/d -> elsewhere gave the signer of a file outside the version dir.
    const f = wrapped({ target: (v) => join(v, "d", "antigravity") });
    const out = join(root, `elsewhere-${n}`);
    mkdirSync(out);
    copyFileSync("/bin/echo", join(out, "antigravity"));
    symlinkSync(out, join(f.ver, "d"));
    expect(gkLinked(f.env, f.ver)).toEqual([f.script]);
  });
  test("a line that only looks like a comment or blank (NBSP, VT, FF, BOM, CR, U+2028) is a command line to bash and refuses the wrapper", () => {
    // Fails on: trimming only space and tab, and the ASCII-only rule in wrapperTarget: trim() dropped these as blank or comment lines.
    for (const lead of ["\u00a0#x", "\v#x", "\f#x", "\ufeff#x", "\r", "\u2028#x", "\u00a0"]) {
      const f = wrapped({ script: (t) => `#!/bin/bash\n${lead}\nexec "${t}" "$@"\n` });
      expect(gkLinked(f.env, f.ver), JSON.stringify(lead)).toEqual([f.script]);
    }
  });
  test("a loader variable (DYLD_*, LD_*) in the assignments refuses the wrapper", () => {
    // Fails on: the DYLD_/LD_ refusal in wrapperTarget.
    for (const name of ["DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "LD_PRELOAD"]) {
      const f = wrapped({ script: (t) => `#!/bin/bash\n${name}="x" exec "${t}" "$@"\n` });
      expect(gkLinked(f.env, f.ver), name).toEqual([f.script]);
    }
  });
  test("only the one assignment the real wrapper uses is taken: PATH, BASH_ENV, IFS, ELECTRON_RUN_AS_NODE, MallocStackLogging and any other name or value refuse the wrapper", () => {
    // Fails on: the assignment allowlist in WRAPPER_EXEC (gatekeeper.ts): an assignment reaches the exec'd binary (a denylist of DYLD_/LD_ let these pass).
    for (const a of ['PATH="/tmp"', 'BASH_ENV="/tmp/x"', 'IFS="x"', 'ELECTRON_RUN_AS_NODE="1"', 'MallocStackLogging="1"', 'AGY_CLI_DISABLE_AUTO_UPDATE="false"', 'AGY_CLI_DISABLE_AUTO_UPDATE="true" PATH="/tmp"', 'OTHER_NAME="true"']) {
      const f = wrapped({ script: (t) => `#!/bin/bash\n${a} exec "${t}" "$@"\n` });
      expect(gkLinked(f.env, f.ver), a).toEqual([f.script]);
    }
  });
  test("a blank line or a comment before the shebang means no shebang: the wrapper is refused", () => {
    // Fails on: the start-of-file shebang rule in wrapperTarget (a direct exec of such a file is ENOEXEC).
    for (const lead of ["\n", "# note\n", " \n"]) {
      const f = wrapped({ script: (t) => `${lead}#!/bin/bash\nexec "${t}" "$@"\n` });
      expect(gkLinked(f.env, f.ver), JSON.stringify(lead)).toEqual([f.script]);
    }
  });
  test("a . step in the exec path is outside; a wrapper that is itself a link is not read", () => {
    // Fails on: the `x === "."` term of the path-step test, and the isFile test on the wrapper, in wrapperTarget.
    const f = wrapped({ target: (v) => `${v}/./antigravity` });
    expect(gkLinked(f.env, f.ver)).toEqual([f.script]);
    const g = wrapped();
    const real = join(g.ver, ".homebrew-command-wrappers", "real");
    copyFileSync(g.script, real);
    unlinkSync(join(g.env.prefix, "bin", "agy"));
    unlinkSync(g.script);
    symlinkSync(real, g.script);
    symlinkSync(g.script, join(g.env.prefix, "bin", "agy"));
    expect(gkLinked(g.env, g.ver)).toEqual([g.script]);
  });
  test("a binary named with $, a backtick or a backslash is not taken: bash would expand it", () => {
    // Fails on: the `$`, backtick and backslash in the path class of WRAPPER_EXEC (gatekeeper.ts): a file literally named ver/$(x) was accepted and bash runs command x.
    for (const name of ["$(x)", "`x`", "a\\b", "${x}"]) {
      const f = wrapped({ target: (v) => join(v, name) });
      copyFileSync("/bin/echo", join(f.ver, name));
      expect(gkLinked(f.env, f.ver), name).toEqual([f.script]);
    }
  });
  test("a link into a sibling folder named like the version dir plus a suffix is outside it", () => {
    // Fails on: the `/` after realpathSync(ver) in wrapperTarget (gatekeeper.ts): <ver>-evil starts with the text of <ver>.
    const f = wrapped({ target: (v) => join(v, "d", "antigravity") });
    const evil = `${f.ver}-evil`;
    mkdirSync(evil);
    copyFileSync("/bin/echo", join(evil, "antigravity"));
    symlinkSync(evil, join(f.ver, "d"));
    expect(gkLinked(f.env, f.ver)).toEqual([f.script]);
  });
  test("an invalid UTF-8 byte in the wrapper is refused, though it decodes to a path that exists", () => {
    // Fails on: the printable-ASCII class on the wrapper text in wrapperTarget (gatekeeper.ts): the byte decoded to U+FFFD, a file of that name in the version dir was accepted, and bash looks for another file.
    const f = wrapped({ target: (v) => join(v, "\ufffd") });
    copyFileSync("/bin/echo", join(f.ver, "\ufffd"));
    writeFileSync(f.script, Buffer.concat([Buffer.from(`#!/bin/bash\nexec "${f.ver}/`), Buffer.from([0xff]), Buffer.from('" "$@"\n')]));
    expect(gkLinked(f.env, f.ver)).toEqual([f.script]);
  });
  test("a wrapper over 4 KB is not read", () => {
    // Fails on: the size cap in gkLinked.
    const f = wrapped({ script: (t) => `#!/bin/bash\n${"# pad\n".repeat(900)}exec "${t}" "$@"\n` });
    expect(gkLinked(f.env, f.ver)).toEqual([f.script]);
  });
});

// A program run from a copy outside the Caskroom: <prefix>/bin/tool points there, so no link leads into the version dir.
describe.if(mac)("a command linked to a copy outside the Caskroom", () => {
  function outsideLink(o: { pin?: string; flags?: string; name?: string; fixture?: Parameters<typeof fixture>[0] } = {}) {
    const f = fixture(o.fixture);
    const old = f.version("1.1", "01c1");
    const copy = join(f.dir, "copy", o.name ?? "tool");
    mkdirSync(join(f.dir, "copy"), { recursive: true });
    copyFileSync("/bin/echo", copy);
    if (o.flags) q(o.flags, copy);
    symlinkSync(copy, join(f.env.prefix, "bin", o.name ?? "tool"));
    if (o.pin !== "") writeFileSync(join(f.env.stateDir, "gatekeeper-teams.tsv"), `tool\t${o.pin ?? "TEAMAAAAAA"}\n`);
    return { ...f, old, copy };
  }
  const unknown = { prior: "unknown", team: "" } as const;

  test("same team as the pin: the next version is released by itself", async () => {
    const f = outsideLink();
    const prior = await gkSnapshot(f.env, "tool");
    expect(prior).toEqual({ prior: "ok", team: "TEAMAAAAAA" });
    const ver = f.upgrade(f.old);
    await gkRelease(f.env, "tool", f.opts(), { prior });
    expect(st(join(ver, "bin/tool"))).toBe("none");
  });
  test("no pinned team: unknown", async () => {
    expect(await gkSnapshot(outsideLink({ pin: "" }).env, "tool")).toEqual(unknown);
  });
  test("a team other than the pinned one: unknown", async () => {
    // Notarization is faked to pass for any team here, so only the team comparison can refuse.
    expect(await gkSnapshot(outsideLink({ pin: "TEAMBBBBBB", fixture: { notarizedAny: true } }).env, "tool")).toEqual(unknown);
  });
  test("a copy still waiting for approval: unknown", async () => {
    expect(await gkSnapshot(outsideLink({ flags: "0181" }).env, "tool")).toEqual(unknown);
  });
  test("a copy Gatekeeper does not accept: unknown", async () => {
    const f = outsideLink();
    expect(await gkSnapshot({ ...f.env, notarized: async () => false }, "tool")).toEqual(unknown);
  });
  test("a copy whose signature no longer verifies: unknown", async () => {
    const f = outsideLink();
    const bytes = readFileSync(f.copy);
    bytes[bytes.length >> 1]! ^= 0xff;
    bytes[0x8000]! ^= 0xff;
    writeFileSync(f.copy, bytes);
    expect(await gkSnapshot(f.env, "tool")).toEqual(unknown);
  });
  test("a link into another version dir of the Caskroom is not an outside copy", async () => {
    const f = outsideLink();
    const stale = f.version("1.0", "01c1");
    utimesSync(stale, new Date("2026-01-01"), new Date("2026-01-01"));
    unlinkSync(join(f.env.prefix, "bin", "tool"));
    symlinkSync(join(stale, "bin", "tool"), join(f.env.prefix, "bin", "tool"));
    expect(await gkSnapshot(f.env, "tool")).toEqual(unknown);
  });
  test("the installed program of that name is itself still waiting for approval: unknown, whatever the copy says", async () => {
    const f = outsideLink();
    q("0181", join(f.old, "bin/tool"));
    expect(await gkSnapshot(f.env, "tool")).toEqual(unknown);
  });
  test("a marked file nothing is linked to does not change the answer", async () => {
    const f = outsideLink();
    q("0181", join(f.old, "bin/helper"));
    expect(await gkSnapshot(f.env, "tool")).toEqual({ prior: "ok", team: "TEAMAAAAAA" });
  });
  test("a plain file in <prefix>/bin is not an outside copy", async () => {
    const f = outsideLink();
    const at = join(f.env.prefix, "bin", "tool");
    unlinkSync(at);
    copyFileSync("/bin/echo", at);
    expect(await gkSnapshot(f.env, "tool")).toEqual(unknown);
  });
  test("a folder of the command's name does not stand for the installed program: unknown", async () => {
    const f = outsideLink({ name: "other" });
    mkdirSync(join(f.old, "other"));
    expect(await gkSnapshot(f.env, "tool")).toEqual(unknown);
  });
  test("a command link that cannot be followed: unknown, not left to a sibling's copy", async () => {
    const f = outsideLink();
    symlinkSync(join(f.dir, "gone"), join(f.env.prefix, "bin", "helper"));
    expect(await gkSnapshot(f.env, "tool")).toEqual(unknown);
  });
  test("a command that reaches the Caskroom through a second link: unknown, not left to a sibling's copy", async () => {
    const f = outsideLink();
    const hop = join(f.dir, "hop");
    symlinkSync(join(f.old, "bin", "helper"), hop);
    symlinkSync(hop, join(f.env.prefix, "bin", "helper"));
    expect(await gkSnapshot(f.env, "tool")).toEqual(unknown);
  });
  test("a link whose name is no file of the cask is not looked at", async () => {
    expect(await gkSnapshot(outsideLink({ name: "other" }).env, "tool")).toEqual(unknown);
  });
});
