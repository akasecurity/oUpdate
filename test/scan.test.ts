import { describe, expect, test } from "bun:test";
import { scanText } from "../scripts/scan.ts";

// The baseline key of a line: sha256 of its text, first 16 hex characters.
const lineHash = (line: string) => new Bun.CryptoHasher("sha256").update(line).digest("hex").slice(0, 16);

describe("scanText", () => {
  test("flags a home path", () => {
    expect(scanText("a.ts", "const p = '/" + "Users/someone/x'").map((f) => f.rule)).toContain("home-path");
    expect(scanText("a.ts", "cd /" + "home/someone").map((f) => f.rule)).toContain("home-path");
  });

  test("flags a tailnet name and a CGNAT address", () => {
    expect(scanText("a.ts", "host.tail1234.ts" + ".net").map((f) => f.rule)).toContain("tailnet");
    expect(scanText("a.ts", "100.101" + ".102.103").map((f) => f.rule)).toContain("cgnat-ip");
  });

  test("flags an email that is not a reserved or noreply domain", () => {
    expect(scanText("a.ts", "me@" + "company.io").map((f) => f.rule)).toContain("email");
    expect(scanText("a.ts", "x@example.com y@users.noreply.invalid z@host.test").map((f) => f.rule)).not.toContain("email");
  });

  test("flags operator-supplied deny words, case-insensitive, whole word", () => {
    expect(scanText("a.ts", "ssh Gizmo now", ["gizmo"]).map((f) => f.rule)).toContain("deny-list");
    expect(scanText("a.ts", "gizmos", ["gizmo"]).map((f) => f.rule)).not.toContain("deny-list");
  });

  test("a private address is flagged, a three-part version is not", () => {
    expect(scanText("a.ts", "10.0" + ".0.12").map((f) => f.rule)).toContain("private-ip");
    expect(scanText("a.ts", '"good": "10.1.5"').map((f) => f.rule)).not.toContain("private-ip");
  });

  test("clean text has no findings", () => {
    expect(scanText("a.ts", "export const x = 1; // example.test")).toEqual([]);
  });
});

// The CLI against a baseline: run scripts/scan.ts in a throwaway git repo so the baseline is read the way the gate reads it.
describe("scan CLI with a baseline", () => {
  const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = require("node:fs") as typeof import("node:fs");
  const { join } = require("node:path") as typeof import("node:path");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const script = join(import.meta.dir, "..", "scripts", "scan.ts");
  const fixture = "contact: me@" + "company.io";
  const other = "contact: you@" + "company.io";
  const run = (files: Record<string, string>, baseline?: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), "scan-baseline-"));
    try {
      for (const [f, s] of Object.entries(files)) writeFileSync(join(dir, f), s);
      if (baseline !== undefined) {
        mkdirSync(join(dir, "scripts"));
        writeFileSync(join(dir, "scripts", "scan-baseline.json"), JSON.stringify(baseline));
      }
      Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
      Bun.spawnSync(["git", "add", "-A"], { cwd: dir });
      const env = { ...process.env };
      delete env.OUPDATE_SCAN_DENY;
      const p = Bun.spawnSync(["bun", script], { cwd: dir, env });
      return { rc: p.exitCode, out: new TextDecoder().decode(p.stdout) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const key = (file: string, rule: string, line: string) => ({ file, rule, hash: lineHash(line) });

  // A listing that fails, or lists nothing, scanned nothing: it exits 2 and never reads as a clean tree.
  test("a failed git listing exits 2, not 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "scan-nogit-"));
    try {
      writeFileSync(join(dir, "a.txt"), `${fixture}\n`);
      const env: Record<string, string | undefined> = { ...process.env, GIT_DIR: join(dir, "no-such-git-dir") };
      delete env.OUPDATE_SCAN_DENY;
      const p = Bun.spawnSync(["bun", script], { cwd: dir, env });
      expect(p.exitCode).toBe(2);
      expect(new TextDecoder().decode(p.stderr)).toContain("nothing was scanned");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("a repository with no tracked file exits 2, not 0", () => {
    expect(run({}).rc).toBe(2);
  });
  // A tracked file the worktree lacks was not scanned: the scan exits 2 and names it, never a pass over less than the index.
  test("a tracked file missing from the worktree exits 2, and so does a tree where every tracked file is gone", () => {
    const dir = mkdtempSync(join(tmpdir(), "scan-missing-"));
    try {
      writeFileSync(join(dir, "a.txt"), "hello\n");
      writeFileSync(join(dir, "b.txt"), "hello\n");
      Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
      Bun.spawnSync(["git", "add", "-A"], { cwd: dir });
      const env = { ...process.env };
      delete env.OUPDATE_SCAN_DENY;
      const scan = () => Bun.spawnSync(["bun", script], { cwd: dir, env });
      expect(scan().exitCode).toBe(0);
      rmSync(join(dir, "b.txt"));
      const one = scan();
      expect(one.exitCode).toBe(2);
      expect(new TextDecoder().decode(one.stderr)).toContain("b.txt");
      rmSync(join(dir, "a.txt"));
      const all = scan();
      expect(all.exitCode).toBe(2);
      expect(new TextDecoder().decode(all.stderr)).toContain("missing from the worktree");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("a scan that read no file exits 2: here the only tracked file is a link to nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "scan-noread-"));
    try {
      require("node:fs").symlinkSync("no-such-target", join(dir, "link"));
      Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
      Bun.spawnSync(["git", "add", "-A"], { cwd: dir });
      const env = { ...process.env };
      delete env.OUPDATE_SCAN_DENY;
      const p = Bun.spawnSync(["bun", script], { cwd: dir, env });
      expect(p.exitCode).toBe(2);
      expect(new TextDecoder().decode(p.stderr)).toContain("read no file");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("a tracked file replaced by a link to nothing exits 2; a tracked link to nothing is skipped and counted", () => {
    const dir = mkdtempSync(join(tmpdir(), "scan-relink-"));
    try {
      const fs = require("node:fs") as typeof import("node:fs");
      writeFileSync(join(dir, "a.txt"), "hello\n");
      writeFileSync(join(dir, "b.txt"), `${fixture}\n`);
      fs.symlinkSync("no-such-target", join(dir, "link"));
      Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
      Bun.spawnSync(["git", "add", "-A"], { cwd: dir });
      const env = { ...process.env };
      delete env.OUPDATE_SCAN_DENY;
      const scan = () => Bun.spawnSync(["bun", script], { cwd: dir, env });
      rmSync(join(dir, "b.txt"));
      writeFileSync(join(dir, "b.txt"), "hello\n");
      const ok = scan();
      expect(ok.exitCode).toBe(0);
      expect(new TextDecoder().decode(ok.stdout)).toContain("3 files, 1 link to nothing skipped");
      rmSync(join(dir, "b.txt"));
      fs.symlinkSync("no-such-target", join(dir, "b.txt"));
      const p = scan();
      expect(p.exitCode).toBe(2);
      expect(new TextDecoder().decode(p.stderr)).toContain("b.txt");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("a run below the repository root, or with no git to run, exits 2: it would scan part of the tree or nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "scan-subdir-"));
    try {
      const fs = require("node:fs") as typeof import("node:fs");
      mkdirSync(join(dir, "sub"));
      writeFileSync(join(dir, "sub", "a.txt"), "hello\n");
      writeFileSync(join(dir, "top.txt"), `${fixture}\n`);
      Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
      Bun.spawnSync(["git", "add", "-A"], { cwd: dir });
      const env: Record<string, string | undefined> = { ...process.env };
      delete env.OUPDATE_SCAN_DENY;
      const sub = Bun.spawnSync(["bun", script], { cwd: join(dir, "sub"), env });
      expect(sub.exitCode).toBe(2);
      expect(new TextDecoder().decode(sub.stderr)).toContain("repository root");
      // A PATH that holds bun and no git: the listing cannot start.
      mkdirSync(join(dir, "bin"));
      fs.symlinkSync(process.execPath, join(dir, "bin", "bun"));
      const nogit = Bun.spawnSync([join(dir, "bin", "bun"), script], { cwd: dir, env: { ...env, PATH: join(dir, "bin") } });
      expect(nogit.exitCode).toBe(2);
      expect(new TextDecoder().decode(nogit.stderr)).toContain("nothing was scanned");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  // A git that fails after printing part of a listing, or prints names that are not UTF-8 (two raw names could decode
  // to one), gives no listing to trust: exit 2. A tracked link deleted itself is missing like any tracked path.
  test("a failing or non-UTF-8 listing exits 2, and so does a deleted tracked link", () => {
    const dir = mkdtempSync(join(tmpdir(), "scan-fakegit-"));
    try {
      const fs = require("node:fs") as typeof import("node:fs");
      writeFileSync(join(dir, "a.txt"), "hello\n");
      mkdirSync(join(dir, "bin"));
      const fake = (ls: string) => {
        fs.writeFileSync(join(dir, "bin", "git"), `#!/bin/sh\ncase "$1" in rev-parse) exit 0;; ls-files) ${ls};; esac\nexit 1\n`, { mode: 0o755 });
        const env: Record<string, string | undefined> = { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` };
        delete env.OUPDATE_SCAN_DENY;
        return Bun.spawnSync(["bun", script], { cwd: dir, env });
      };
      expect(fake(String.raw`printf '100644 0 0\ta.txt\000'; exit 0`).exitCode).toBe(0);
      expect(fake(String.raw`printf '100644 0 0\ta.txt\000'; exit 1`).exitCode).toBe(2);
      const bad = fake(String.raw`printf '100644 0 0\ta.txt\000100644 0 0\tb\377.txt\000'; exit 0`);
      expect(bad.exitCode).toBe(2);
      expect(new TextDecoder().decode(bad.stderr)).toContain("UTF-8");
      // A record that does not read "<mode> <object> <stage>\t<path>" is a listing not to trust, never a path to drop.
      const torn = fake(String.raw`printf '100644 0 0\ta.txt\000b.txt\000'; exit 0`);
      expect(torn.exitCode).toBe(2);
      expect(new TextDecoder().decode(torn.stderr)).toContain("malformed");
      fs.symlinkSync("a.txt", join(dir, "link"));
      expect(fake(String.raw`printf '100644 0 0\ta.txt\000120000 0 0\tlink\000'; exit 0`).exitCode).toBe(0);
      rmSync(join(dir, "link"));
      const gone = fake(String.raw`printf '100644 0 0\ta.txt\000120000 0 0\tlink\000'; exit 0`);
      expect(gone.exitCode).toBe(2);
      expect(new TextDecoder().decode(gone.stderr)).toContain("link");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("a finding in the baseline exits 0 and is counted as in the baseline", () => {
    const r = run({ "a.txt": `x\n${fixture}\n` }, { findings: [key("a.txt", "email", fixture)] });
    expect(r.rc).toBe(0);
    expect(r.out).toContain("1 findings, 1 in baseline");
  });

  test("a new finding beside a baselined one still exits 1 and is named with its key", () => {
    const r = run({ "a.txt": `${fixture}\n${other}\n` }, { findings: [key("a.txt", "email", fixture)] });
    expect(r.rc).toBe(1);
    expect(r.out).toContain(`a.txt:2 email ${lineHash(other)} (not in baseline)`);
    expect(r.out).not.toContain("a.txt:1 email");
    expect(r.out).toContain("2 findings, 1 in baseline");
  });

  test("the same line text in another file is not covered: the key is file + rule + line hash", () => {
    const r = run({ "a.txt": "clean\n", "b.txt": `${fixture}\n` }, { findings: [key("a.txt", "email", fixture)] });
    expect(r.rc).toBe(1);
    expect(r.out).toContain(`b.txt:1 email ${lineHash(fixture)} (not in baseline)`);
    expect(r.out).toContain(`stale baseline entry: a.txt email ${lineHash(fixture)}`);
  });

  test("an entry covers its own rule only: another rule on the same line still fails", () => {
    const line = `${fixture} via 10.0` + ".0.12";
    const r = run({ "a.txt": `${line}\n` }, { findings: [key("a.txt", "email", line)] });
    expect(r.rc).toBe(1);
    expect(r.out).toContain(`a.txt:1 private-ip ${lineHash(line)} (not in baseline)`);
  });

  test("one entry covers one finding: the same line twice needs two entries", () => {
    const files = { "a.txt": `${fixture}\n${fixture}\n` };
    expect(run(files, { findings: [key("a.txt", "email", fixture)] }).rc).toBe(1);
    expect(run(files, { findings: [key("a.txt", "email", fixture), key("a.txt", "email", fixture)] }).rc).toBe(0);
  });

  test("a line moved by an edit elsewhere keeps its baseline entry", () => {
    const r = run({ "a.txt": `new\nlines\nabove\n${fixture}\n` }, { findings: [key("a.txt", "email", fixture)] });
    expect(r.rc).toBe(0);
  });

  test("an entry that no longer matches is reported for pruning and does not fail", () => {
    const gone = key("a.txt", "email", other);
    const r = run({ "a.txt": `${fixture}\n` }, { findings: [key("a.txt", "email", fixture), gone] });
    expect(r.rc).toBe(0);
    expect(r.out).toContain(`stale baseline entry: a.txt email ${gone.hash}`);
  });

  test("with no baseline file every finding fails, as before", () => {
    const r = run({ "a.txt": `${fixture}\n` });
    expect(r.rc).toBe(1);
    expect(r.out).toContain("1 findings, 0 in baseline");
  });

  test("an unreadable baseline file fails closed", () => {
    const r = run({ "a.txt": "clean\n" }, "not a baseline");
    expect(r.rc).toBe(2);
  });
});

