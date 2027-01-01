// Putting a cask back after a failed check (cask-back.ts and recoverCasks, OUP-776): real files in a temporary prefix; brew and the check program stubbed.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as back from "../../src/apply/cask-back.ts";
import { keepCask, putCaskBack, rolledBack, type CaskKept } from "../../src/apply/cask-back.ts";
import { realExec, type Exec } from "../../src/apply/exec.ts";
import { realFs } from "../../src/apply/fs.ts";
import { recoverCasks } from "../../src/apply/run-steps.ts";
import { testConfig } from "./host-fixture.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const put = (p: string, text: string) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, text));
/** Every file below a folder with its text. */
const snapshot = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => [join(e.parentPath, e.name).slice(dir.length + 1), readFileSync(join(e.parentPath, e.name), "utf8")])
    .sort();
const CHECK = "/nonexistent/check";

interface Options {
  artifacts?: unknown[];
  installed?: unknown[];
  fail?: string;
  old?: string;
  new?: string;
  /** A second binary, "two", linked by both versions. */
  two?: boolean;
}

/** A Homebrew prefix holding cask "tool", one binary linked, as brew lays it out. The check fails on a program that says "new". */
function prefix(o: Options = {}) {
  const [from, to] = [o.old ?? "1.0.0", o.new ?? "1.1.0"];
  const root = mkdtempSync(join(tmpdir(), "caskback-"));
  roots.push(root);
  const room = join(root, "Caskroom");
  const cask = join(room, "tool");
  const link = join(root, "bin", "tool");
  const receipt = (version: string, artifacts: unknown[]) => JSON.stringify({ version, uninstall_artifacts: artifacts });
  put(join(cask, from, "tool"), "old");
  const two = join(root, "bin", "two");
  if (o.two) put(join(cask, from, "two"), "old");
  put(join(cask, ".metadata", from, "1", "Casks", "tool.json"), `{${from}}`);
  put(join(cask, ".metadata", "INSTALL_RECEIPT.json"), receipt(from, o.installed ?? [{ binary: ["tool"] }, { zap: [] }]));
  mkdirSync(join(root, "bin"));
  symlinkSync(join(cask, from, "tool"), link);
  const artifacts = o.artifacts ?? [{ binary: ["tool"], target: link }, { zap: [{ rmdir: "~/.tool" }] }];
  /** What the check saw and what it answers; `rc` replaces the answer, `onCheck` runs first. */
  const check: { rc?: number; runs: number; onCheck?: () => void } = { runs: 0 };
  const x: Exec = async (argv, opts) => {
    const [cmd, ...a] = argv;
    if (cmd === "brew") return { rc: 0, out: `${a[0] === "--prefix" ? root : a[0] === "--caskroom" ? room : JSON.stringify({ casks: [{ token: "tool", artifacts }] })}\n`, err: "" };
    if (cmd === CHECK) {
      check.runs++;
      check.onCheck?.();
      return { rc: check.rc ?? (existsSync(link) && readFileSync(link, "utf8") === "old" ? 0 : 1), out: "", err: "" };
    }
    if (cmd!.endsWith("find")) return { rc: 0, out: "", err: "" };
    if (cmd!.endsWith("xattr")) return { rc: 1, out: "", err: "xattr: No such xattr: com.apple.quarantine" };
    return o.fail && argv.join(" ").includes(o.fail) ? { rc: 1, out: "", err: "no" } : realExec(argv, opts);
  };
  const stateDir = join(root, "state");
  const cfg = testConfig({ stateDir, brew: "brew", postUpgradeCheck: { tool: [CHECK] } });
  const rt = { x, fs: realFs, cfg };
  /** What `brew upgrade --cask tool` leaves: the new folder and record in place of the old, the link moved, a second binary added. */
  const upgrade = () => {
    rmSync(join(cask, from), { recursive: true });
    rmSync(join(cask, ".metadata"), { recursive: true });
    put(join(cask, to, "tool"), "new");
    put(join(cask, to, "extra"), "extra");
    put(join(cask, ".metadata", to, "2", "Casks", "tool.json"), `{${to}}`);
    put(join(cask, ".metadata", "INSTALL_RECEIPT.json"), receipt(to, [{ binary: ["tool"] }]));
    rmSync(link, { force: true });
    symlinkSync(join(cask, to, "tool"), link);
    symlinkSync(join(cask, to, "extra"), join(root, "bin", "extra"));
    if (o.two) {
      put(join(cask, to, "two"), "new");
      rmSync(two, { force: true });
      symlinkSync(join(cask, to, "two"), two);
    }
  };
  /** The next live run's first step. */
  const nextRun = async (more: { x?: Exec; isStopping?: () => boolean; caskLock?: boolean; fs?: typeof realFs } = {}) => {
    const run = { x: more.x ?? x, fs: more.fs ?? realFs, cfg, opts: { isStopping: more.isStopping }, dryRun: false, host: "h", log: [] as string[], b: { failed: [] as string[], casksBack: [] as string[], flagged: false }, notify: async () => {}, caskLock: more.caskLock ?? true };
    await recoverCasks(run as never);
    return run;
  };
  const marks = () => rolledBack({ fs: realFs, cfg, log: [] });
  if (o.two) symlinkSync(join(cask, from, "two"), two);
  return { two, root, cask, link, rt, upgrade, nextRun, marks, check, to, stateDir };
}
const kept = async (p: ReturnType<typeof prefix>) => {
  const k = await keepCask(p.rt, "tool", p.to);
  expect(k).toBeObject();
  return k as CaskKept;
};
/** The record as it stands once a failed check has decided on going back. */
const decided = async (p: ReturnType<typeof prefix>, k: CaskKept): Promise<CaskKept> => (await back.markFailedCheck?.(p.rt, k)) ?? k;
/** The program runs and its link stays inside the cask folder. */
const works = (p: ReturnType<typeof prefix>) => {
  expect(["old", "new"]).toContain(readFileSync(p.link, "utf8"));
  expect(readlinkSync(p.link).startsWith(`${p.cask}/`)).toBe(true);
};

describe("a cask put back after a failed check", () => {
  test("the old version folder, the whole .metadata and the link are back; the new ones are gone", async () => {
    const p = prefix();
    const before = snapshot(p.cask);
    const k = await kept(p);
    p.upgrade();
    expect(await putCaskBack(p.rt, k)).toEqual({ from: "1.1.0" });
    expect(snapshot(p.cask)).toEqual(before);
    expect(readdirSync(p.cask).sort()).toEqual([".metadata", "1.0.0"]);
    expect(readlinkSync(p.link)).toBe(join(p.cask, "1.0.0", "tool"));
    expect(readdirSync(join(p.root, "bin"))).toEqual(["tool"]);
  });

  for (const [what, o, why] of [
    ["an app", { artifacts: [{ app: ["Tool.app"] }] }, "it has app"],
    ["an app installed although the definition on offer has none", { installed: [{ binary: ["tool"] }, { app: ["Tool.app"] }] }, "what is installed has app"],
    ["a new version that takes the same folder", { old: "latest", new: "latest" }, "would take the same folder"],
    ["a copy that fails", { fail: "/bin/cp -R" }, "could not be copied"],
  ] as const) {
    test(`${what} is not kept: ${why}`, async () => {
      const p = prefix(o as Options);
      expect(await keepCask(p.rt, "tool", p.to)).toContain(why);
    });
  }

  test("a cask that also has generated completions is kept and put back", async () => {
    const p = prefix({ artifacts: [{ binary: ["tool"] }, { generate_completions_from_executable: ["tool"] }] });
    const k = await kept(p);
    p.upgrade();
    expect(k.completions).toBe(true);
    expect(await putCaskBack(p.rt, k)).toEqual({ from: "1.1.0" });
    expect(readFileSync(p.link, "utf8")).toBe("old");
    expect((await kept(prefix())).completions).toBe(false);
  });

  test("a Caskroom that does not hold exactly one version is left alone", async () => {
    const p = prefix();
    rmSync(join(p.cask, "1.0.0"), { recursive: true });
    expect(await keepCask(p.rt, "tool", p.to)).toContain("0 versions");
  });

  test("a name that is no folder name is refused before any command", async () => {
    const p = prefix();
    const calls: string[] = [];
    const x: Exec = async (argv, opts) => (calls.push(argv.join(" ")), p.rt.x(argv, opts));
    expect(await keepCask({ ...p.rt, x }, "x/..", p.to)).toContain("not one that can be a folder name");
    expect(calls).toEqual([]);
  });

  test("a record that is open is never rewritten by a new upgrade", async () => {
    const p = prefix();
    const k = await kept(p);
    p.upgrade();
    expect(await keepCask(p.rt, "tool", "1.2.0")).toContain("not finished");
    expect(readFileSync(join(k.keep, "version", "tool"), "utf8")).toBe("old");
    expect(await back.hasRecord(p.rt, "example/tap/tool")).toBe(true);
  });

  test("a version with a comma is recovered after a kill that left no program", async () => {
    const p = prefix({ old: "1.5.27,61268", new: "1.5.28,61301" });
    await kept(p);
    p.upgrade();
    rmSync(join(p.cask, p.to), { recursive: true });
    await p.nextRun();
    expect(readFileSync(p.link, "utf8")).toBe("old");
  });

  test("killed at any step, the program works from the cask folder, and the next run finishes", async () => {
    let cut = 0;
    for (; cut < 60; cut++) {
      const p = prefix();
      const before = snapshot(p.cask);
      const k = await decided(p, await kept(p));
      p.upgrade();
      let steps = 0;
      let killed = false;
      // Every change the put-back makes, through a command or the fs, counts as a step; from the cut on the process is dead.
      const step = () => {
        if (killed || steps++ === cut) {
          killed = true;
          throw new Error("killed");
        }
      };
      const x: Exec = async (argv, opts) => (argv[0] === "brew" ? p.rt.x(argv, opts) : (step(), p.rt.x(argv, opts)));
      const fs = { ...realFs, relink: async (a: string, b: string) => (step(), realFs.relink!(a, b)), remove: async (a: string) => (step(), realFs.remove(a)) };
      await putCaskBack({ ...p.rt, x, fs }, k);
      works(p);
      if (!killed) break;
      await p.nextRun();
      expect(snapshot(p.cask)).toEqual(before);
      expect(readFileSync(p.link, "utf8")).toBe("old");
      expect(readdirSync(join(p.root, "bin"))).toEqual(["tool"]);
    }
    expect(cut).toBeGreaterThan(8);
  });

  const both = { two: true, artifacts: [{ binary: ["tool"] }, { binary: ["two"] }] };
  /** A put-back that is dead from its change number `cut` on. Says whether it got that far. */
  const killedAt = async (p: ReturnType<typeof prefix>, k: CaskKept, cut: number) => {
    let steps = 0;
    let killed = false;
    const step = () => {
      if (killed || steps++ === cut) {
        killed = true;
        throw new Error("killed");
      }
    };
    const x: Exec = async (argv, opts) => (argv[0] === "brew" ? p.rt.x(argv, opts) : (step(), p.rt.x(argv, opts)));
    const fs = { ...realFs, relink: async (a: string, b: string) => (step(), realFs.relink!(a, b)), remove: async (a: string) => (step(), realFs.remove(a)) };
    await putCaskBack({ ...p.rt, x, fs }, k);
    return killed;
  };
  const runs = (path: string) => existsSync(path) && ["old", "new"].includes(readFileSync(path, "utf8"));

  test("two linked binaries, killed twice at any two steps: both programs work after each kill", async () => {
    const broken: string[] = [];
    for (let a = 0; a < 60; a++) {
      let b = 0;
      for (; b < 60; b++) {
        const p = prefix(both);
        const k = await decided(p, await kept(p));
        p.upgrade();
        const first = await killedAt(p, k, a);
        if (!first) return void expect(broken).toEqual([]);
        const second = await killedAt(p, k, b);
        if (!runs(p.link) || !runs(p.two)) broken.push(`kills at ${a} and ${b}`);
        if (!second) break;
      }
    }
    throw new Error("the put-back never ran to its end");
  }, 120_000);

  test("brew removed one link before it stopped, then a kill: the other program keeps working", async () => {
    for (let cut = 0; cut < 60; cut++) {
      const p = prefix(both);
      const k = await kept(p);
      rmSync(p.link);
      if (!(await killedAt(p, k, cut))) return;
      expect([cut, runs(p.two)]).toEqual([cut, true]);
    }
  });

  test("a link that cannot be moved back: the version folder the other leads into is never moved", async () => {
    const p = prefix(both);
    const k = await decided(p, await kept(p));
    p.upgrade();
    rmSync(p.link);
    writeFileSync(p.link, "mine");
    expect(await putCaskBack(p.rt, k)).toContain("is no link");
    const gone: string[] = [];
    const x: Exec = async (argv, opts) => {
      const r = await p.rt.x(argv, opts);
      if (!runs(p.two)) gone.push(argv.join(" "));
      return r;
    };
    expect(await putCaskBack({ ...p.rt, x }, k)).toContain("is no link");
    expect(gone).toEqual([]);
  });

  test("a new version that differs only in letter case is not kept: one folder would hold both", async () => {
    const p = prefix({ old: "1.0-RC1", new: "1.0-rc1" });
    expect(await keepCask(p.rt, "tool", p.to)).toContain("would take the same folder");
  });

  test("a version installed by hand that dropped one of the programs is left as it is", async () => {
    const p = prefix(both);
    await decided(p, await kept(p));
    p.upgrade();
    rmSync(join(p.cask, "1.1.0"), { recursive: true });
    put(join(p.cask, "1.2.0", "tool"), "new");
    rmSync(p.link);
    symlinkSync(join(p.cask, "1.2.0", "tool"), p.link);
    rmSync(p.two);
    const after = snapshot(p.cask);
    await p.nextRun();
    expect(snapshot(p.cask)).toEqual(after);
    expect(existsSync(join(p.stateDir, "cask-keep", "tool"))).toBe(false);
  });

  for (const [what, change] of [
    ["an old version named .metadata", { old: ".metadata" }],
    ["a name that is no string", { name: 5 }],
    ["an offered version that is no string", { to: 7 }],
  ] as const) {
    test(`a record with ${what} is not acted on`, async () => {
      const p = prefix();
      const k = await kept(p);
      const path = join(k.keep, "record.json");
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...change }));
      expect(await back.readRecord(p.rt, "tool")).toBeUndefined();
    });
  }

  test("a keep whose copy fails part way wipes the partial copy it made", async () => {
    // Fails on: the copy loop of keepCask (cask-back.ts): the version was already copied when the metadata copy failed,
    // and the partial copy sat in cask-keep/<cask> with no record to use it until that cask's next upgrade.
    const p = prefix();
    let partial = false;
    const x: Exec = async (argv, opts) => {
      if (argv[0] === "/bin/cp" && argv.slice(2).some((a) => a.endsWith("metadata"))) {
        partial = existsSync(join(p.stateDir, "cask-keep", "tool", "version", "tool"));
        return { rc: 1, out: "", err: "no space" };
      }
      return p.rt.x(argv, opts);
    };
    expect(await keepCask({ ...p.rt, x }, "tool", p.to)).toContain("could not be copied");
    expect(partial).toBe(true);
    expect(existsSync(join(p.stateDir, "cask-keep", "tool"))).toBe(false);
  });

  test("a keep whose copy runs past its time limit (a throw, not a failing exit) wipes the partial copy too", async () => {
    // Fails on: keepCask (cask-back.ts): only a nonzero exit wiped — the copy is not run soft, so a cp past the time limit throws
    // PhaseTimeout past the wipe and the partial copy sat in cask-keep/<cask> with no record, until that cask's next keep.
    const p = prefix();
    let partial = false;
    const x: Exec = async (argv, opts) => {
      if (argv[0] === "/bin/cp" && argv.slice(2).some((a) => a.endsWith("metadata"))) {
        partial = existsSync(join(p.stateDir, "cask-keep", "tool", "version", "tool"));
        throw new Error("timeout");
      }
      return p.rt.x(argv, opts);
    };
    await expect(keepCask({ ...p.rt, x }, "tool", p.to)).rejects.toThrow("timeout");
    expect(partial).toBe(true);
    expect(existsSync(join(p.stateDir, "cask-keep", "tool"))).toBe(false);
  });

  test("a keep whose record cannot be written wipes the whole copy it made", async () => {
    // Fails on: keepCask (cask-back.ts): the record was saved after the copy with no guard — a write that threw (a full disk)
    // left the whole copy in cask-keep/<cask> with no record to use it, which only that cask's next keep cleared.
    const p = prefix();
    const fs = { ...p.rt.fs, writeFile: async (path: string, text: string) => (path.endsWith("record.json") ? Promise.reject(new Error("full disk")) : p.rt.fs.writeFile(path, text)) };
    await expect(keepCask({ ...p.rt, fs }, "tool", p.to)).rejects.toThrow("full disk");
    expect(await back.hasRecord(p.rt, "tool")).toBe(false);
    expect(existsSync(join(p.stateDir, "cask-keep", "tool"))).toBe(false);
  });

  test("a settle whose leftover cannot be removed keeps the record: the next run visits the cask again", async () => {
    // Fails on: settleCask's drop (cask-back.ts): the wipe of the module's own leftovers was ignored and the record went anyway —
    // with the record gone no later run visits this cask, so a leftover rm could not remove stayed for good.
    const p = prefix();
    const k = await kept(p);
    const x: Exec = async (argv, opts) => (argv[0] === "/bin/rm" ? { rc: 1, out: "", err: "Operation not permitted" } : p.rt.x(argv, opts));
    expect(await back.settleCask({ ...p.rt, x }, k, async () => "", () => false)).toEqual({ waiting: expect.stringContaining("could not be removed") });
    expect(await back.readRecord(p.rt, "tool")).toBeDefined();
    // The record asks the next run, which removes the leftovers and ends.
    expect(await back.settleCask(p.rt, k, async () => "", () => false)).toMatchObject({ done: "intact" });
    expect(await back.readRecord(p.rt, "tool")).toBeUndefined();
  });

  test("a version with a read-only folder leaves no copy behind that would block the next one", async () => {
    const p = prefix();
    const ro = join(p.cask, "1.0.0", "share");
    put(join(ro, "f"), "x");
    chmodSync(ro, 0o555);
    try {
      const k = await kept(p);
      await back.dropKept(p.rt, k);
      expect(existsSync(k.keep)).toBe(false);
    } finally {
      chmodSync(ro, 0o755);
      const copy = join(p.stateDir, "cask-keep", "tool", "version", "share");
      if (existsSync(copy)) chmodSync(copy, 0o755);
    }
  });

  test("a .metadata.restoring left by a metadata copy cut off part way goes with the record", async () => {
    // Fails on: settleCask's drop (cask-back.ts): the run after the cut-off put-back found the cask intact, dropped the
    // record, and left the half-written .metadata.restoring in the Caskroom folder for good.
    const p = prefix();
    const k = await kept(p);
    // The cut-off brew upgrade: the old version folder is gone and its link dangles; the installed .metadata is still the kept one.
    rmSync(join(p.cask, "1.0.0"), { recursive: true });
    rmSync(p.link);
    // The put-back restores the version and its link, then the metadata copy dies with half a folder written.
    const x: Exec = async (argv, opts) => {
      if (argv[0] === "/bin/cp" && argv.slice(2).some((a) => a.endsWith("metadata"))) {
        mkdirSync(join(p.cask, ".metadata.restoring"), { recursive: true });
        writeFileSync(join(p.cask, ".metadata.restoring", "half"), "half a copy");
        return { rc: 1, out: "", err: "no space" };
      }
      return p.rt.x(argv, opts);
    };
    expect(await putCaskBack({ ...p.rt, x }, k)).toContain("could not be put back");
    expect(existsSync(join(p.cask, ".metadata.restoring", "half"))).toBe(true);
    await p.nextRun();
    expect(await back.readRecord(p.rt, "tool")).toBeUndefined();
    expect(existsSync(join(p.cask, ".metadata.restoring"))).toBe(false);
    expect(readFileSync(p.link, "utf8")).toBe("old");
  });

  test("a cask whose check is no longer configured is put back and not held", async () => {
    const p = prefix();
    await decided(p, await kept(p));
    p.upgrade();
    p.rt.cfg.postUpgradeCheck = {};
    await p.nextRun();
    expect(readFileSync(p.link, "utf8")).toBe("old");
    expect(await p.marks()).toEqual({});
  });

  test("a leftover copy that cannot be removed refuses the new copy: nothing is copied into it", async () => {
    const p = prefix();
    put(join(p.stateDir, "cask-keep", "tool", "version", "data"), "a copy of an older version");
    const x: Exec = async (argv, opts) => (argv[0] === "/bin/rm" ? { rc: 1, out: "", err: "Operation not permitted" } : p.rt.x(argv, opts));
    expect(await keepCask({ ...p.rt, x }, "tool", p.to)).toContain("could not be copied");
    expect(await back.hasRecord(p.rt, "tool")).toBe(false);
  });

  test("a program that is an absolute link inside its own version folder is put back after a cut-off upgrade", async () => {
    const p = prefix();
    put(join(p.cask, "1.0.0", "real"), "old");
    rmSync(join(p.cask, "1.0.0", "tool"));
    symlinkSync(join(p.cask, "1.0.0", "real"), join(p.cask, "1.0.0", "tool"));
    const k = await kept(p);
    rmSync(join(p.cask, "1.0.0"), { recursive: true });
    rmSync(p.link);
    expect(await back.afterFailedUpgrade(p.rt, k)).toBe("1.0.0 is put back");
    expect(readFileSync(p.link, "utf8")).toBe("old");
  });

  test("a link that dangled before the upgrade does not keep the other program from coming back", async () => {
    const p = prefix(both);
    rmSync(join(p.cask, "1.0.0", "two"));
    const k = await kept(p);
    rmSync(join(p.cask, "1.0.0"), { recursive: true });
    rmSync(p.link);
    rmSync(p.two);
    expect(await back.afterFailedUpgrade(p.rt, k)).toBe("1.0.0 is put back");
    expect(readFileSync(p.link, "utf8")).toBe("old");
  });

  test("on Linux, whose cp knows no -c, the version is kept and put back", async () => {
    const p = prefix();
    // What GNU cp answers to the macOS clone flag.
    const x: Exec = async (argv, opts) => (argv[0] === "/bin/cp" && argv[1]!.includes("c") ? { rc: 1, out: "", err: "cp: invalid option -- 'c'" } : p.rt.x(argv, opts));
    const rt = { ...p.rt, x, platform: "linux" as const };
    const k = await keepCask(rt, "tool", p.to);
    expect(k).toBeObject();
    p.upgrade();
    expect(await putCaskBack(rt, k as CaskKept)).toEqual({ from: "1.1.0" });
    expect(readFileSync(p.link, "utf8")).toBe("old");
  });

  test("on a Mac every copy is a clone", async () => {
    const p = prefix();
    const flags: string[] = [];
    // The flag is recorded and the copy made with one every host's cp takes: this row also runs on Linux.
    const x: Exec = async (argv, opts) => (argv[0] === "/bin/cp" ? (flags.push(argv[1]!), p.rt.x(["/bin/cp", "-Rp", ...argv.slice(2)], opts)) : p.rt.x(argv, opts));
    const rt = { ...p.rt, x, platform: "darwin" as const };
    const k = (await keepCask(rt, "tool", p.to)) as CaskKept;
    p.upgrade();
    await putCaskBack(rt, k);
    expect(flags).toEqual(["-Rc", "-Rc", "-Rc", "-Rc"]);
  });

  test("while oupdate is stopping the put-back still runs to the end", async () => {
    const p = prefix();
    const k = await kept(p);
    p.upgrade();
    const x: Exec = async (argv, opts) => (opts?.force ? p.rt.x(argv, opts) : { rc: 143, out: "", err: "not started" });
    expect(await putCaskBack({ ...p.rt, x }, k)).toEqual({ from: "1.1.0" });
    expect(readFileSync(p.link, "utf8")).toBe("old");
  });

  test("a put-back that keeps failing, then a kill: the program never leaves the cask folder and the copy stays", async () => {
    const p = prefix();
    const k = await decided(p, await kept(p));
    p.upgrade();
    const x: Exec = async (argv, opts) => (argv[0] === "/bin/cp" ? { rc: 1, out: "", err: "no space" } : p.rt.x(argv, opts));
    expect(await putCaskBack({ ...p.rt, x }, k)).toContain("could not be put back");
    works(p);
    const run = await p.nextRun({ x });
    works(p);
    expect(run.b.failed).toEqual(["cask-restore:tool"]);
    await p.nextRun();
    expect(readFileSync(p.link, "utf8")).toBe("old");
  });

  test("a stop during the recovery check rolls nothing back and holds nothing", async () => {
    const p = prefix();
    await kept(p);
    p.upgrade();
    let stopping = false;
    p.check.onCheck = () => void (stopping = true);
    p.check.rc = 143;
    await p.nextRun({ isStopping: () => stopping });
    expect(readFileSync(p.link, "utf8")).toBe("new");
    expect(await p.marks()).toEqual({});
  });

  test("without the lock over the kept copies nothing is put back", async () => {
    const p = prefix();
    await kept(p);
    p.upgrade();
    await p.nextRun({ caskLock: false });
    expect(readFileSync(p.link, "utf8")).toBe("new");
  });

  test("a record that names another folder moves nothing there", async () => {
    const p = prefix();
    const k = await kept(p);
    p.upgrade();
    const victim = join(p.root, "victim");
    put(join(victim, "docs"), "mine");
    const path = join(k.keep, "record.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), folder: victim, restoring: "1.1.0" }));
    await p.nextRun();
    expect(readFileSync(join(victim, "docs"), "utf8")).toBe("mine");
    expect(readFileSync(p.link, "utf8")).toBe("old");
  });

  test("one record that cannot be read does not stop the recovery of the next", async () => {
    const p = prefix();
    await kept(p);
    p.upgrade();
    put(join(p.stateDir, "cask-keep", "aaa", "record.json"), JSON.stringify({ old: "1", folder: "/nonexistent", prefix: "/nonexistent", links: [null], declared: [] }));
    const run = await p.nextRun();
    expect(readFileSync(p.link, "utf8")).toBe("old");
    expect(run.b.failed).toContain("cask-restore:aaa");
  });

  for (const [what, change] of [
    ["installed another version by hand", (p: ReturnType<typeof prefix>) => (rmSync(join(p.cask, "1.1.0"), { recursive: true }), put(join(p.cask, "1.2.0", "tool"), "new"), rmSync(p.link), symlinkSync(join(p.cask, "1.2.0", "tool"), p.link))],
    ["uninstalled the cask", (p: ReturnType<typeof prefix>) => (rmSync(p.cask, { recursive: true }), rmSync(p.link))],
  ] as const) {
    test(`a person who ${what} is not overruled by an open record`, async () => {
      const p = prefix();
      await decided(p, await kept(p));
      p.upgrade();
      change(p);
      const after = existsSync(p.cask) ? snapshot(p.cask) : undefined;
      await p.nextRun();
      expect(existsSync(p.cask) ? snapshot(p.cask) : undefined).toEqual(after);
      expect(existsSync(join(p.stateDir, "cask-keep", "tool"))).toBe(false);
    });
  }

  test("a check program that does not exist says nothing about the new version", async () => {
    const p = prefix();
    await kept(p);
    p.upgrade();
    p.check.rc = 127;
    await p.nextRun();
    expect(readFileSync(p.link, "utf8")).toBe("new");
    expect(await p.marks()).toEqual({});
  });

  test("after a brew upgrade that removed the old version and stopped, it is put back before the copy goes", async () => {
    const p = prefix();
    const k = await kept(p);
    rmSync(join(p.cask, "1.0.0"), { recursive: true });
    rmSync(p.link);
    expect(await back.afterFailedUpgrade(p.rt, k)).toBe("1.0.0 is put back");
    expect(readFileSync(p.link, "utf8")).toBe("old");
    expect(existsSync(k.keep)).toBe(false);
  });

  test("after a brew upgrade that changed nothing, nothing is moved", async () => {
    const p = prefix();
    const k = await kept(p);
    expect(await back.afterFailedUpgrade(p.rt, k)).toBe("1.0.0 is still in place");
    expect(existsSync(k.keep)).toBe(false);
  });

  test("a record of marks that holds null is empty, with a warning", async () => {
    const p = prefix();
    put(join(p.root, "state", "cask-rolled-back.json"), "null");
    const log: string[] = [];
    expect(await rolledBack({ fs: realFs, cfg: p.rt.cfg, log })).toEqual({});
    expect(log.join()).toContain("WARNING");
  });
});
