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

