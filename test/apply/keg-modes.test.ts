// The modes of a new keg (OUP-682): a bottle that ships files only their owner can read must not stop a service running as another user. Every test runs on a throwaway Cellar in a temp folder.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderDigest } from "../../src/host/digest.ts";
import { applyHost, fakeHost, fakeTypeB, testConfig } from "./host-fixture.ts";
import { scripted } from "./helpers.ts";
import { listKegs, nodeModeFs, openedLine, openedMode, openedNote, openKegModes, upgradeAndOpen, type KegOpened, type ModeFs } from "../../src/apply/keg-modes.ts";

const made: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "oup682-"));
  made.push(d);
  return d;
};
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
const mode = (p: string) => lstatSync(p).mode & 0o7777;
const put = (p: string, m: number, text = "x") => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, text);
  chmodSync(p, m);
};
const dir = (p: string, m: number) => {
  mkdirSync(p, { recursive: true });
  chmodSync(p, m);
};

describe("openedMode: what group and others get", () => {
  test("read where the owner reads, execute where the owner executes, never write, never more than the owner has", () => {
    // Fails on: openedMode in keg-modes.ts (each line below is one of its two `if`s or the absence of a write bit).
    expect(openedMode(0o600)).toBe(0o644);
    expect(openedMode(0o700)).toBe(0o755);
    expect(openedMode(0o400)).toBe(0o444);
    expect(openedMode(0o500)).toBe(0o555);
    expect(openedMode(0o200)).toBe(0o200);
    expect(openedMode(0o100)).toBe(0o111);
    expect(openedMode(0o000)).toBe(0o000);
    expect(openedMode(0o644)).toBe(0o644);
    expect(openedMode(0o4700)).toBe(0o4755);
    expect(openedMode(0o2700)).toBe(0o2755);
    expect(openedMode(0o1700)).toBe(0o1755);
    // A group or other write bit is not removed (it is not this step's to take) and none is added.
    expect(openedMode(0o620)).toBe(0o664);
    expect(openedMode(0o660) & 0o022).toBe(0o020);
  });
});

describe("opening a keg on a throwaway Cellar", () => {
  test("a 0600 file and a 0700 folder are opened, an executable at 0700 becomes 0755, a setuid bit stays", async () => {
    // Fails on: openKeg in keg-modes.ts not changing a file or a folder, or its mode computed without the old bits (setuid lost).
    const cellar = tmp();
    const keg = join(cellar, "gadget", "1.2.0");
    put(join(keg, "lib", "model.bin"), 0o600);
    put(join(keg, "bin", "gadget"), 0o700);
    put(join(keg, "bin", "su-helper"), 0o4700);
    dir(join(keg, "lib"), 0o700);
    dir(join(keg, "share", "empty"), 0o700);
    const done = await openKegModes(nodeModeFs, [keg]);
    expect(mode(join(keg, "lib", "model.bin"))).toBe(0o644);
    expect(mode(join(keg, "lib"))).toBe(0o755);
    expect(mode(join(keg, "bin", "gadget"))).toBe(0o755);
    expect(mode(join(keg, "bin", "su-helper"))).toBe(0o4755);
    expect(mode(join(keg, "share", "empty"))).toBe(0o755);
    expect(done.length).toBe(1);
    expect(done[0]).toMatchObject({ name: "gadget", version: "1.2.0", files: 3, failed: 0 });
    expect(done[0]!.dirs).toBe(2); // lib and share/empty; the others were made 0755
  });
  test("a symlink to a 0600 file outside the keg leaves that file alone, and a link to a folder outside is not walked", async () => {
    // Fails on: openKeg following a link (lstat replaced by stat): the outside file would become 0644 and the outside folder's files too.
    const root = tmp();
    const outside = join(root, "outside");
    put(join(outside, "secret.txt"), 0o600);
    put(join(outside, "tree", "deep.txt"), 0o600);
    dir(join(outside, "tree"), 0o700);
    const keg = join(root, "cellar", "gadget", "1.0");
    put(join(keg, "bin", "own"), 0o700);
    symlinkSync(join(outside, "secret.txt"), join(keg, "link-file"));
    symlinkSync(join(outside, "tree"), join(keg, "link-dir"));
    await openKegModes(nodeModeFs, [keg]);
    expect(mode(join(outside, "secret.txt"))).toBe(0o600);
    expect(mode(join(outside, "tree"))).toBe(0o700);
    expect(mode(join(outside, "tree", "deep.txt"))).toBe(0o600);
    expect(mode(join(keg, "bin", "own"))).toBe(0o755);
  });
  test("a keg with nothing to open gives no entry, and so no line and no note", async () => {
    // Fails on: openKegModes listing a keg whose counts are all zero.
    const keg = join(tmp(), "gadget", "1.0");
    put(join(keg, "bin", "gadget"), 0o755);
    put(join(keg, "README"), 0o644);
    dir(join(keg, "bin"), 0o755);
    dir(keg, 0o755);
    const done = await openKegModes(nodeModeFs, [keg]);
    expect(done).toEqual([]);
    expect(openedNote(done)).toBe("");
  });
  test("an entry that cannot be changed is counted, noted and passed over, and the rest of the keg is still opened", async () => {
    // Fails on: openKeg's catch around chmod (without it the error ends the walk, or the count of failed stays 0).
    const keg = join(tmp(), "gadget", "1.0");
    put(join(keg, "a.bin"), 0o600);
    put(join(keg, "b.bin"), 0o600);
    put(join(keg, "c.bin"), 0o600);
    const fs: ModeFs = { ...nodeModeFs, chmod: async (p, m) => (p.endsWith("b.bin") ? Promise.reject(new Error("EPERM")) : nodeModeFs.chmod(p, m)) };
    const [r] = await openKegModes(fs, [keg]);
    expect(mode(join(keg, "a.bin"))).toBe(0o644);
    expect(mode(join(keg, "b.bin"))).toBe(0o600);
    expect(mode(join(keg, "c.bin"))).toBe(0o644);
    expect(r).toMatchObject({ files: 2, failed: 1 });
    expect(openedLine(r!)).toContain("1 could not be changed");
    expect(openedNote([r!])).toContain("1 could not be changed");
  });
  test("the line names the keg and the counts, and says nothing of this fleet", () => {
    // Fails on: openedLine's text (counts, plural forms).
    const line = openedLine({ keg: "/c/gadget/1.2.0", name: "gadget", version: "1.2.0", files: 67, dirs: 1, failed: 0 });
    expect(line).toBe("  opened modes in gadget 1.2.0: 67 files, 1 folder (the bottle ships modes narrower for group or others than for the owner)");
    expect(openedNote([{ keg: "k", name: "g", version: "1", files: 1, dirs: 0, failed: 0 }])).toBe("opened modes of 1 entry in 1 new keg");
    // The failure count carries no reason: any error lands there.
    expect(openedLine({ keg: "k", name: "g", version: "1", files: 1, dirs: 0, failed: 2 })).toEndWith("; 2 could not be changed");
    expect(openedNote([{ keg: "k", name: "g", version: "1", files: 1, dirs: 0, failed: 2 }])).toBe("opened modes of 1 entry in 1 new keg, 2 could not be changed");
    // One note over all kegs: the entries and kegs are summed.
    const k = (files: number): KegOpened => ({ keg: "k", name: "g", version: "1", files, dirs: 1, failed: 0 });
    expect(openedNote([k(2), k(3)])).toBe("opened modes of 7 entries in 2 new kegs");
  });
});

describe("the step around brew upgrade", () => {
  const harness = (build: (cellar: string) => void | Promise<void>, rc = 0) => {
    const cellar = tmp();
    const seq: string[] = [];
    const logs: string[] = [];
    const recorded: KegOpened[][] = [];
    return {
      cellar,
      seq,
      logs,
      recorded,
      opts: {
        run: async () => (seq.push("brew"), await build(cellar), { rc }),
        cellar: async () => (seq.push("cellar"), cellar),
        fs: nodeModeFs,
        log: (s: string) => void logs.push(s),
        record: (d: KegOpened[]) => void recorded.push(d),
      },
    };
  };
  test("a dependency's keg that the same call upgraded is opened too, an older keg is not touched", async () => {
    // Fails on: upgradeAndOpen opening only the asked name (the new kegs are found by listing the Cellar before and after).
    const h = harness((c) => {
      put(join(c, "gadget", "2.0", "lib", "a.bin"), 0o600);
      put(join(c, "dep", "5.1", "lib", "b.bin"), 0o600);
    });
    put(join(h.cellar, "gadget", "1.0", "old.bin"), 0o600);
    put(join(h.cellar, "other", "3.3", "keep.bin"), 0o600);
    const rc = await upgradeAndOpen(h.opts);
    expect(rc).toBe(0);
    expect(mode(join(h.cellar, "gadget", "2.0", "lib", "a.bin"))).toBe(0o644);
    expect(mode(join(h.cellar, "dep", "5.1", "lib", "b.bin"))).toBe(0o644);
    expect(mode(join(h.cellar, "gadget", "1.0", "old.bin"))).toBe(0o600);
    expect(mode(join(h.cellar, "other", "3.3", "keep.bin"))).toBe(0o600);
    expect(h.logs.length).toBe(2);
    expect(h.logs.join("\n")).toContain("opened modes in dep 5.1: 1 file");
    expect(openedNote(h.recorded.flat())).toBe("opened modes of 2 entries in 2 new kegs");
  });
  test("the step runs inside the call: the cellar is listed first, brew runs, and the modes are open when the call returns (before any restart or check)", async () => {
    // Fails on: the order in upgradeAndOpen (listing after brew finds no new keg; opening after the return leaves the caller's next step on closed files).
    const h = harness((c) => put(join(c, "gadget", "2.0", "x.bin"), 0o600));
    const rc = await upgradeAndOpen(h.opts);
    const seen = mode(join(h.cellar, "gadget", "2.0", "x.bin")); // what the restart or the check would meet
    expect(h.seq).toEqual(["cellar", "brew"]);
    expect(rc).toBe(0);
    expect(seen).toBe(0o644);
  });
  test("a brew upgrade that failed or timed out still has its new kegs opened, and its code is returned as it was", async () => {
    // Fails on: opening only when rc is 0 (a dependency may have been upgraded before the failure).
    const h = harness((c) => put(join(c, "dep", "5.1", "b.bin"), 0o600), 1);
    expect(await upgradeAndOpen(h.opts)).toBe(1);
    expect(mode(join(h.cellar, "dep", "5.1", "b.bin"))).toBe(0o644);
  });
  test("a dry run changes nothing and does not even read the cellar", async () => {
    // Fails on: the `dry` guard of upgradeAndOpen.
    const h = harness((c) => put(join(c, "gadget", "2.0", "x.bin"), 0o600));
    await upgradeAndOpen({ ...h.opts, dry: true });
    expect(mode(join(h.cellar, "gadget", "2.0", "x.bin"))).toBe(0o600);
    expect(h.seq).toEqual(["brew"]);
    expect(h.logs).toEqual([]);
  });
  test("an unreadable cellar skips the step, with the upgrade standing as it was", async () => {
    // Fails on: the `startsWith("/")` guard (a relative or empty cellar would list the current folder).
    const h = harness((c) => put(join(c, "gadget", "2.0", "x.bin"), 0o600));
    // A file system that answers for "" as if it were the real cellar: only the guard keeps the step from reading it.
    const abs = (p: string) => (p.startsWith("/") ? p : join(h.cellar, p));
    const fs: ModeFs = { listDir: (p) => nodeModeFs.listDir(abs(p)), lstat: (p) => nodeModeFs.lstat(abs(p)), chmod: (p, m) => nodeModeFs.chmod(abs(p), m) };
    const rc = await upgradeAndOpen({ ...h.opts, fs, cellar: async () => "" });
    expect(rc).toBe(0);
    expect(mode(join(h.cellar, "gadget", "2.0", "x.bin"))).toBe(0o600);
    expect(h.logs).toEqual([]);
  });
  // A listing that fails once (not a missing path): the reading side of the step must not take it for "no kegs".
  const failOnce = (match: (p: string) => boolean): { fs: ModeFs; hits: () => number } => {
    let n = 0;
    return {
      hits: () => n,
      fs: { ...nodeModeFs, listDir: async (p) => (n === 0 && match(p) ? (n++, Promise.reject(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }))) : nodeModeFs.listDir(p)) },
    };
  };
  test("a listing that fails BEFORE the upgrade skips the step, with one line that says why: no old keg is opened, and the upgrade still runs", async () => {
    // Fails on: nodeModeFs.listDir or listKegs turning an error into an empty list (every old keg would then look new and be opened), and on the try around the first listing.
    const h = harness((c) => put(join(c, "gadget", "2.0", "x.bin"), 0o600));
    put(join(h.cellar, "gadget", "1.0", "old.bin"), 0o600);
    const f = failOnce((p) => p === h.cellar);
    const rc = await upgradeAndOpen({ ...h.opts, fs: f.fs });
    expect(f.hits()).toBe(1);
    expect(rc).toBe(0);
    expect(h.seq).toEqual(["cellar", "brew"]);
    expect(mode(join(h.cellar, "gadget", "1.0", "old.bin"))).toBe(0o600);
    expect(mode(join(h.cellar, "gadget", "2.0", "x.bin"))).toBe(0o600);
    expect(h.logs).toEqual(["  the Cellar could not be listed (EACCES: permission denied): the modes of the new kegs are not opened"]);
    expect(h.recorded).toEqual([]);
  });
  test("a listing that fails AFTER the upgrade is told the same way, and the call's code stays", async () => {
    // Fails on: the try around the second listing.
    const h = harness((c) => put(join(c, "gadget", "2.0", "x.bin"), 0o600), 1);
    let calls = 0;
    const fs: ModeFs = { ...nodeModeFs, listDir: async (p) => (p === h.cellar && ++calls === 2 ? Promise.reject(new Error("EIO: i/o error")) : nodeModeFs.listDir(p)) };
    expect(await upgradeAndOpen({ ...h.opts, fs })).toBe(1);
    expect(h.logs).toEqual(["  the Cellar could not be listed (EIO: i/o error): the modes of the new kegs are not opened"]);
    expect(mode(join(h.cellar, "gadget", "2.0", "x.bin"))).toBe(0o600);
  });
  test("a missing Cellar folder is an empty list, and a rack or keg that vanished while listing is skipped", async () => {
    // Fails on: nodeModeFs passing ENOENT through (listDir and lstat), which would skip the step for a Cellar not made yet.
    const c = tmp();
    expect(await nodeModeFs.listDir(join(c, "none"))).toEqual([]);
    expect(await nodeModeFs.lstat(join(c, "none"))).toBeUndefined();
    writeFileSync(join(c, "plain"), "x");
    await expect(nodeModeFs.listDir(join(c, "plain"))).rejects.toThrow(); // ENOTDIR is an error, not a missing path
    await expect(nodeModeFs.lstat(join(c, "plain", "x"))).rejects.toThrow(); // fails on: nodeModeFs.lstat turning every error into "not there"
    const gone: ModeFs = { ...nodeModeFs, listDir: async (p) => (p === c ? ["vanished", "a"] : nodeModeFs.listDir(p)) };
    mkdirSync(join(c, "a", "1.0"), { recursive: true });
    expect([...(await listKegs(gone, c))]).toEqual([join(c, "a", "1.0")]);
  });
  test("a folder in a keg that cannot be listed is counted as one that could not be opened, and its sibling is still opened", async () => {
    // Fails on: the try around listDir in openKeg (an unlistable folder was passed over silently, or ended the walk).
    const keg = join(tmp(), "gadget", "1.0");
    put(join(keg, "lib", "a.bin"), 0o600);
    put(join(keg, "bin", "b"), 0o700);
    const fs: ModeFs = { ...nodeModeFs, listDir: async (p) => (p.endsWith("lib") ? Promise.reject(new Error("EACCES")) : nodeModeFs.listDir(p)) };
    const [r] = await openKegModes(fs, [keg]);
    expect(mode(join(keg, "bin", "b"))).toBe(0o755);
    expect(mode(join(keg, "lib", "a.bin"))).toBe(0o600);
    expect(mode(join(keg, "lib"))).toBe(0o755); // the folder itself is opened; only what is in it could not be
    expect(r!.failed).toBe(1);
    expect(openedLine(r!)).toContain("1 could not be changed");
    expect(openedNote([r!])).toContain("1 could not be changed");
  });
  test("an entry that cannot be statted is counted too", async () => {
    // Fails on: the try around lstat in openKeg.
    const keg = join(tmp(), "gadget", "1.0");
    put(join(keg, "a.bin"), 0o600);
    put(join(keg, "b.bin"), 0o600);
    const fs: ModeFs = { ...nodeModeFs, lstat: async (p) => (p.endsWith("b.bin") ? Promise.reject(new Error("EIO")) : nodeModeFs.lstat(p)) };
    const [r] = await openKegModes(fs, [keg]);
    expect(mode(join(keg, "a.bin"))).toBe(0o644);
    expect(r).toMatchObject({ files: 1, failed: 1 });
  });
  test("listKegs takes directories two levels down and ignores links and files", async () => {
    // Fails on: the kind checks of listKegs (a link in a rack, or a file named like a version, is no keg).
    const c = tmp();
    mkdirSync(join(c, "a", "1.0"), { recursive: true });
    writeFileSync(join(c, "a", "notes"), "x");
    symlinkSync(join(c, "a", "1.0"), join(c, "a", "current"));
    writeFileSync(join(c, "stray"), "x");
    expect([...(await listKegs(nodeModeFs, c))]).toEqual([join(c, "a", "1.0")]);
  });
});

describe("through the apply run", () => {
  // A whole run on the scripted host: `brew --cellar` answers a temp Cellar, and the scripted `brew upgrade` writes a keg with a 0600 file into it.
  const wired = async (o: { dryRun?: boolean } = {}) => {
    const cellar = tmp();
    const h = fakeHost({
      formulas: "good-a",
      verbose: "good-a (1.0) < 1.1",
      formulaTaps: { "good-a": "homebrew/core" },
      answers: { "brew --cellar": { rc: 0, out: `${cellar}\n` } },
    });
    const exec: typeof h.exec = async (argv, opts) => {
      if (argv.join(" ") === "brew upgrade good-a") {
        put(join(cellar, "good-a", "1.1", "lib", "model.bin"), 0o600);
        put(join(cellar, "dep", "2.0", "share", "data.bin"), 0o600); // a dependency the same call upgraded
      }
      return h.exec(argv, opts);
    };
    const res = await applyHost(testConfig(), exec, h.fs, { dryRun: o.dryRun ?? false, reviewer: scripted([], "APPROVE\nno attack indicators found").r, typeB: fakeTypeB(0).typeB, localHost: "hosta", now: new Date(2026, 9, 22, 7, 0) });
    return { ...res, ...h, cellar, file: join(cellar, "good-a", "1.1", "lib", "model.bin") };
  };
  test("a run opens the new keg's file, logs the keg once, puts one note in the summary, and the digest shows it as a note", async () => {
    // Fails on: readCellar answering "" (the step is skipped: the file stays 0600), brewUpgrade not wrapping the call, and the summary line (openedNote in the brew assembly) removed.
    const r = await wired();
    expect(r.rc).toBe(0);
    expect(mode(r.file)).toBe(0o644);
    expect(r.log.filter((l) => l.includes("opened modes in good-a 1.1: 1 file"))).toHaveLength(1);
    expect(r.log.filter((l) => l.includes("opened modes in dep 2.0: 1 file"))).toHaveLength(1);
    const brew = r.summary.find((l) => l.startsWith("  brew: "))!;
    // One note for the run, summed over the kegs (the files; their folders were made 0755).
    expect(brew.split("opened modes of").length).toBe(2);
    expect(brew).toContain("opened modes of 2 entries in 2 new kegs");
    const text = renderDigest({ host: "studio", date: "2026-11-03", log: `=== studio summary ===\n${r.summary.filter((l) => !l.startsWith("===")).join("\n")}\n` });
    expect(text).not.toContain("unrecognized");
    expect(text).toContain("brew: opened modes of 2 entries in 2 new kegs");
  });
  test("a dry run through the run writes no note", async () => {
    // Fails on: a dry run that reaches the step and records a keg for the note.
    const r = await wired({ dryRun: true });
    expect(r.summary.join("\n")).not.toContain("opened modes");
  });
});

describe("the brew upgrade calls", () => {
  test("every `brew upgrade` of formulae in run-brew.ts goes through the one step (brewUpgrade)", () => {
    // Fails on: a direct `[cfg.brew, "upgrade", <formula>]` call in run-brew.ts (there were four: a unit, an unchecked one, one without a check, a release-checked one). Casks (`--cask`) are left alone on purpose.
    const src = readFileSync(join(import.meta.dir, "../../src/apply/run-brew.ts"), "utf8");
    const direct = src.split("\n").filter((l) => /\[cfg\.brew, "upgrade"/.test(l) && !l.includes('"--cask"'));
    expect(direct.length).toBe(1);
    expect(direct[0]).toContain("...names");
    expect((src.match(/brewUpgrade\(rt, /g) ?? []).length).toBe(4);
  });
});
