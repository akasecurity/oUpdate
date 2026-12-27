// A run that ends non-zero always says why (OUP-778): from its own result, and from whatever ends the process after it.
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realExec, type Exec } from "../../src/apply/exec.ts";
import { applyMain, type ApplyDeps } from "../../src/host/cli.ts";
import { fakeHost } from "./host-fixture.ts";

const root = mkdtempSync(join(tmpdir(), "oupdate-exit-line-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
function config(apply: Record<string, unknown> = {}) {
  const dir = join(root, `c${++n}`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "config.json");
  const log = join(dir, "run.log");
  writeFileSync(path, JSON.stringify({ apply: { stateDir: join(dir, "state"), npm: null, logFile: log, ...apply } }));
  return { dir, path, log };
}
function proc() {
  const on = new Map<string, (x: unknown) => void>();
  const exits: number[] = [];
  return { on: (e: string, f: (x: never) => void) => void on.set(e, f as (x: unknown) => void), exit: (c: number) => void exits.push(c), fire: (e: string, x: unknown) => on.get(e)!(x), exits };
}
async function run(c: ReturnType<typeof config>, o: { exec?: Exec; mode?: boolean } = {}) {
  const h = fakeHost();
  const p = proc();
  const out: string[] = [];
  const errs: string[] = [];
  const deps: ApplyDeps = { exec: o.exec ?? h.exec, fs: h.fs, out: (l) => void out.push(l), err: (l) => void errs.push(l), proc: p, now: new Date(2026, 9, 22, 7, 0) };
  const r = await applyMain({ mode: "apply", config: c.path, dryRun: o.mode ?? false, host: "hosta" }, deps);
  const exitLines = () => out.filter((l) => l.startsWith("oupdate: exit "));
  return { r, p, out, errs, exitLines };
}
const failing: Exec = fakeHost({ rc: { "brew update": 1 } }).exec;

describe("the last line of a run that ends non-zero", () => {
  test("a clean run adds none, at its end or at exit 0", async () => {
    const got = await run(config());
    got.p.fire("exit", 0);
    expect([got.r.rc, got.exitLines()]).toEqual([0, []]);
  });

  test("a failed step: one line naming what failed, in the log too, and no second one as the process ends", async () => {
    const c = config();
    const got = await run(c, { exec: failing });
    expect(got.r.rc).toBe(1);
    expect(got.exitLines()).toHaveLength(1);
    expect(got.exitLines()[0]).toMatch(/^oupdate: exit 1: failed: \S/);
    expect(readFileSync(c.log, "utf8")).toContain(got.exitLines()[0]!);
    got.p.fire("exit", 1);
    expect(got.exitLines()).toHaveLength(1);
  });

  test("a log that cannot be written is named", async () => {
    const blocker = join(root, "blocker");
    writeFileSync(blocker, "");
    const got = await run(config({ logFile: join(blocker, "sub", "run.log") }));
    expect(got.exitLines()).toEqual(["oupdate: exit 1: the log file could not be written"]);
  });

  test("a process that ends non-zero after a run that gave 0 says so, in a dry run too", async () => {
    for (const mode of [false, true]) {
      const c = config();
      const got = await run(c, { mode });
      got.p.fire("exit", 1);
      expect(got.exitLines()).toEqual(["oupdate: exit 1: the process ended with this code after the run gave 0"]);
    }
  });

  for (const event of ["uncaughtException", "unhandledRejection"]) {
    test(`${event}: the error is named, secrets masked, and the exit is 1, with no second line`, async () => {
      const c = config();
      const got = await run(c);
      got.p.fire(event, new Error("late write failed token=hunter2hunter2\nsecond line"));
      got.p.fire("exit", 1);
      expect(got.p.exits).toEqual([1]);
      expect(got.exitLines()).toHaveLength(1);
      expect(got.exitLines()[0]).toContain("oupdate: exit 1: an error nothing caught: Error: late write failed");
      expect(got.exitLines()[0]).not.toContain("hunter2");
      expect(readFileSync(c.log, "utf8")).toContain("an error nothing caught");
    });
  }
});

describe("what an error nothing caught leaves behind", () => {
  test("its stack, its later lines and its cause, masked, on stderr and in the log", async () => {
    const c = config();
    const got = await run(c);
    const root = new Error("the root cause token=hunter2hunter2");
    got.p.fire("uncaughtException", new Error("late write failed\nsecond line", { cause: root }));
    for (const text of [got.errs.join("\n"), readFileSync(c.log, "utf8")]) {
      expect(text).toContain("second line");
      expect(text).toMatch(/^\s*at .*exit-line\.test\.ts/m);
      expect(text).toContain("caused by: Error: the root cause");
      expect(text).not.toContain("hunter2");
    }
  });

  for (const [what, path, kept] of [
    ["a folder name with two spaces", "/srv/alice  smith/secretdir/x.json", "…/x.json"],
    ["a folder name with a newline", "/srv/alice\nsmith/secretdir/x.json", "…/x.json"],
    ["a folder name with a newline, further down", "/srv/alice/my\nsecretdir/x.json", "…/x.json"],
    ["an erase-line code before the path", "\u001b[2K/srv/alice/secretdir/x.js", "…/x.js"],
    ["a charset code before the path", "\u001b(B/srv/alice/secretdir/x.js", "…/x.js"],
    ["a folder name with two line breaks", "/srv/alice\n\nsmith/secretdir/x.json", "…/x.json"],
    ["a folder name with a line separator", "/srv/alice\u2028smith/secretdir/x.json", "…/x.json"],
  ] as const) {
    test(`no folder of this machine through ${what}`, async () => {
      const c = config();
      const got = await run(c);
      got.p.fire("uncaughtException", new Error(`ENOENT: open '${path}'`));
      for (const text of [got.exitLines().join("\n"), got.errs.join("\n"), readFileSync(c.log, "utf8")]) {
        expect(text).toContain(kept);
        expect(text).not.toMatch(/alice|smith|secretdir/);
      }
    });
  }

  test("the errors inside an AggregateError and the fields of a thrown plain object are said", async () => {
    const c = config();
    const got = await run(c);
    got.p.fire("unhandledRejection", new AggregateError([new Error("first inner"), new Error("second inner open '/opt/builder/tool/a.js'")], "all failed"));
    expect(got.errs.join("\n")).toContain("first inner");
    expect(got.errs.join("\n")).toContain("second inner open '…/a.js'");
    const d = config();
    const plain = await run(d);
    plain.p.fire("uncaughtException", { code: "EPLAIN", path: "/opt/builder/tool/b.js" });
    expect(plain.exitLines()[0]).toContain("EPLAIN");
    expect(plain.errs.join("\n")).not.toMatch(/\[object Object\]|builder/);
  });

  test("a message that starts with a line break is still in the exit line", async () => {
    const got = await run(config());
    got.p.fire("uncaughtException", new Error("\nthe text after the break"));
    expect(got.exitLines()).toEqual(["oupdate: exit 1: an error nothing caught: Error: the text after the break"]);
  });

  test("errors past the ones shown are counted", async () => {
    const got = await run(config());
    got.p.fire("unhandledRejection", new AggregateError(Array.from({ length: 8 }, (_, i) => new Error(`inner ${i}`)), "all failed"));
    expect(got.errs).toContain("4 more errors not shown");
  });

  test("an error whose stack is not a string still ends the process with its text", async () => {
    const got = await run(config());
    got.p.fire("uncaughtException", Object.assign(new Error("odd stack"), { stack: 5 }));
    expect([got.p.exits, got.errs]).toEqual([[1], ["Error: odd stack"]]);
  });

  // The cut comes after the scrub: a path cut in the middle reads as a short one and would keep the folder's name.
  test("no folder of this machine, wherever the path falls", async () => {
    for (let pad = 100; pad < 200; pad += 4) {
      const c = config();
      const got = await run(c);
      got.p.fire("unhandledRejection", new Error(`${"x".repeat(pad)} ENOENT: open '/opt/builder/tool/cli.js'`));
      for (const text of [got.exitLines().join("\n"), got.errs.join("\n"), readFileSync(c.log, "utf8")]) expect(text).not.toMatch(/\/opt\/|builde|\/tool\//);
    }
  });
});

describe("the other non-zero ends", () => {
  test("a Gatekeeper one-off that ends 1 names its own last line, once", async () => {
    const c = config();
    const h = fakeHost();
    const p = proc();
    const out: string[] = [];
    const r = await applyMain({ mode: "gatekeeper", action: "revert", cask: "example", config: c.path, host: "hosta" }, { exec: h.exec, fs: h.fs, out: (l) => void out.push(l), proc: p });
    p.fire("exit", r.rc);
    const lines = out.filter((l) => l.startsWith("oupdate: exit "));
    expect(r.rc).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith("oupdate: exit 1: ");
    expect(lines[0]).toContain(out[out.indexOf(lines[0]!) - 1]!.trim());
  });

  // Real codesign on copies of /bin/echo (no Team ID), so macOS only; brew is the one thing answered for.
  test.if(process.platform === "darwin")("a refused Gatekeeper approval names why, not the last file it lists", async () => {
    const c = config();
    const caskroom = join(c.dir, "Caskroom");
    mkdirSync(join(caskroom, "example", "1.0", "bin"), { recursive: true });
    const file = join(caskroom, "example", "1.0", "bin", "helper");
    copyFileSync("/bin/echo", file);
    Bun.spawnSync(["xattr", "-w", "com.apple.quarantine", "0181;6abd1b71;Homebrew Cask;A17BEE11-8508-47AD-AC7D-37C383401AA3", file]);
    const exec: Exec = async (argv, o) => {
      if (!argv[0]!.endsWith("brew")) return realExec(argv, o);
      const answer = argv.includes("--caskroom") ? caskroom : argv.includes("--prefix") ? join(c.dir, "prefix") : undefined;
      return answer === undefined ? { rc: 1, out: "", err: "" } : { rc: 0, out: `${answer}\n`, err: "" };
    };
    const out: string[] = [];
    const r = await applyMain({ mode: "gatekeeper", action: "approve", cask: "example", config: c.path, host: "hosta" }, { exec, fs: fakeHost().fs, out: (l) => void out.push(l), proc: proc() });
    expect(r.rc).toBe(1);
    expect(out).toContain("    bin/helper");
    expect(out.filter((l) => l.startsWith("oupdate: exit "))).toEqual(["oupdate: exit 1: example: quarantine kept — no single Team ID on the linked binaries"]);
  });

  async function gatekeeper(c: ReturnType<typeof config>, action: "approve" | "revert", exec: Exec) {
    const out: string[] = [];
    const r = await applyMain({ mode: "gatekeeper", action, cask: "example", config: c.path, host: "hosta" }, { exec, fs: fakeHost().fs, out: (l) => void out.push(l), proc: proc() });
    return { rc: r.rc, exitLines: out.filter((l) => l.startsWith("oupdate: exit ")) };
  }

  // Real find, xattr and codesign on an unsigned bundle (no Team ID), so macOS only; brew is the one thing answered for.
  test.if(process.platform === "darwin")("a refused app bundle is the reason, ahead of a bundle that is not there", async () => {
    const c = config({ notify: [] });
    const caskroom = join(c.dir, "Caskroom");
    mkdirSync(join(caskroom, "example", "1.0"), { recursive: true });
    const app = join(c.dir, "Apps", "Example.app");
    mkdirSync(join(app, "Contents"), { recursive: true });
    Bun.spawnSync(["xattr", "-w", "com.apple.quarantine", "0181;6abd1b71;Homebrew Cask;A17BEE11-8508-47AD-AC7D-37C383401AA3", app]);
    const artifacts = ["Gone.app", "Example.app"].map((name) => ({ app: [name], target: join(c.dir, "Apps", name) }));
    const exec: Exec = async (argv, o) => {
      if (!argv[0]!.endsWith("brew")) return realExec(argv, o);
      const answer = argv.includes("--caskroom") ? caskroom : argv.includes("--prefix") ? join(c.dir, "prefix") : argv.includes("info") ? JSON.stringify({ casks: [{ artifacts }] }) : undefined;
      return answer === undefined ? { rc: 1, out: "", err: "" } : { rc: 0, out: `${answer}\n`, err: "" };
    };
    const got = await gatekeeper(c, "approve", exec);
    expect(got).toEqual({ rc: 1, exitLines: ["oupdate: exit 1: example: …/Example.app kept quarantined — no single Team ID on the bundle; the app will wait for a click at its first start"] });
  });

  test("a Gatekeeper exit line prints no folder of this machine", async () => {
    const c = config();
    mkdirSync(join(c.dir, "state", "gatekeeper-release.tsv"), { recursive: true });
    const got = await gatekeeper(c, "revert", fakeHost().exec);
    expect(got).toEqual({ rc: 1, exitLines: ["oupdate: exit 1: example: cannot read …/gatekeeper-release.tsv; nothing restored"] });
  });

  test("the ABORTED line of a run that throws prints no folder of this machine", async () => {
    const h = fakeHost();
    const out: string[] = [];
    const fs = { ...h.fs, mtimeMs: async () => Promise.reject(new Error("EACCES: open '/srv/alice/secretdir/x.json'")) };
    await expect(applyMain({ mode: "apply", config: config().path, dryRun: false, host: "hosta" }, { exec: h.exec, fs, out: (l) => void out.push(l), proc: proc() })).rejects.toThrow("EACCES");
    expect(out.at(-1)).toContain("exited 2 (EACCES: open '…/x.json')");
  });

  test("a run that throws has its ABORTED line and nothing after it", async () => {
    const c = config();
    const h = fakeHost();
    const p = proc();
    const out: string[] = [];
    const fs = { ...h.fs, mtimeMs: async () => Promise.reject(new Error("boom")) };
    await expect(applyMain({ mode: "apply", config: c.path, dryRun: false, host: "hosta" }, { exec: h.exec, fs, out: (l) => void out.push(l), proc: p })).rejects.toThrow("boom");
    p.fire("exit", 2);
    expect(out.at(-1)).toStartWith("=== ABORTED: ");
  });
});

describe("the program watches its own process", () => {
  test("an error thrown outside the run is named by the run's last line", async () => {
    const dir = join(root, "spawn");
    mkdirSync(dir, { recursive: true });
    const brew = join(dir, "brew");
    writeFileSync(brew, '#!/bin/sh\ncase "$1" in --prefix) echo /nowhere;; update) sleep 5;; *) echo \'{"formulae":[],"casks":[]}\';; esac\n', { mode: 0o755 });
    const late = join(dir, "late.ts");
    writeFileSync(late, 'setTimeout(() => { throw new Error("thrown late"); }, 1500);\n');
    const c = config({ brew, notify: [] });
    const cli = join(import.meta.dir, "..", "..", "src", "cli.ts");
    const p = Bun.spawn([process.execPath, "--preload", late, cli, "host", "--apply", "--dry-run", "--config", c.path, "--host", "hosta"], { env: { ...process.env, HOME: dir }, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(p.stdout).text();
    expect(await p.exited).toBe(1);
    expect(out).toContain("oupdate: exit 1: an error nothing caught: Error: thrown late");
  }, 30_000);

  // The state folder lies under a file, so the run throws before it starts anything.
  test("a host apply that throws prints no folder of this machine on stderr either", async () => {
    const dir = join(root, "throws", "alice");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "blocker"), "");
    const c = config({ stateDir: join(dir, "blocker", "state"), brew: join(dir, "no-brew"), notify: [] });
    const cli = join(import.meta.dir, "..", "..", "src", "cli.ts");
    const p = Bun.spawn([process.execPath, cli, "host", "--apply", "--config", c.path, "--host", "hosta"], { env: { ...process.env, HOME: dir }, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    expect(await p.exited).toBe(2);
    expect(out).toContain("=== ABORTED: ");
    expect(err).toStartWith("oupdate: ");
    expect(err).toContain("…/state");
    expect(err).not.toMatch(/alice|blocker/);
  }, 30_000);

  // The run throws at mkdir: the state folder lies under a file. Returns what the program printed and what it logged.
  const throwingRun = async (name: string, state: string, mode: string[] = ["--apply"]) => {
    const dir = join(root, name, "alice");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "blocker"), "");
    const c = config({ stateDir: join(dir, "blocker", state), brew: join(dir, "no-brew"), notify: [] });
    const cli = join(import.meta.dir, "..", "..", "src", "cli.ts");
    const p = Bun.spawn([process.execPath, cli, "host", ...mode, "--config", c.path, "--host", "hosta"], { env: { ...process.env, HOME: dir }, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    expect(await p.exited).toBe(2);
    return { out, err, log: existsSync(c.log) ? readFileSync(c.log, "utf8") : "" };
  };

  test("a thrown error's lines stay lines, with no folder and no terminal code", async () => {
    expect((await throwingRun("throwslines", "\x1b[31mstate\nmore")).err).toBe("oupdate: ENOTDIR: not a directory, mkdir '…/state\nmore'\n");
  }, 30_000);

  test("a thrown error is masked like one nothing caught", async () => {
    const got = await throwingRun("throwssecret", "password=hunter2");
    // stderr, and the run's ABORTED line on stdout and in the log, which is the copy that lasts.
    for (const [where, text] of Object.entries(got)) {
      expect(text, where).toContain("…/password=…");
      expect(text, where).not.toContain("hunter2");
    }
    expect(got.log).toContain("=== ABORTED: ");
  }, 30_000);

  test("a thrown error's line is cut to the width of a log line", async () => {
    const { out, err, log } = await throwingRun("throwslong", "x".repeat(230));
    expect(err).toStartWith("oupdate: ENOTDIR");
    expect(err.trimEnd().length).toBe("oupdate: ".length + 200);
    for (const text of [out, log]) expect(/exited 2 \((.*)\) — this run/.exec(text)![1]!.length).toBe(200);
  }, 30_000);

  test("a Gatekeeper one-off that throws prints no folder of this machine either", async () => {
    const { err } = await throwingRun("throwsgate", "state", ["--gatekeeper-approve", "example"]);
    expect(err).toContain("…/state");
    expect(err).not.toMatch(/alice|blocker/);
  }, 30_000);

  // The user set these paths and needs them to mend the run, so they are not cut.
  const applyStderr = async (dir: string, path: string) => {
    const cli = join(import.meta.dir, "..", "..", "src", "cli.ts");
    const p = Bun.spawn([process.execPath, cli, "host", "--apply", "--config", path, "--host", "hosta"], { env: { ...process.env, HOME: dir }, stdout: "pipe", stderr: "pipe" });
    const err = await new Response(p.stderr).text();
    expect(await p.exited).toBe(2);
    return err;
  };

  test("a config that cannot be read is named with its full path", async () => {
    const dir = join(root, "noconfig");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "missing.json");
    expect(await applyStderr(dir, path)).toBe(`oupdate: cannot read config ${path}\n`);
  }, 30_000);

  test("a policy file that cannot be read is named with its full path", async () => {
    const dir = join(root, "nopolicy");
    mkdirSync(dir, { recursive: true });
    const policyFile = join(dir, "missing-policy.json");
    const c = config({ policyFile, brew: join(dir, "no-brew"), notify: [] });
    expect(await applyStderr(dir, c.path)).toBe(`oupdate: cannot read policy file ${policyFile}\n`);
  }, 30_000);

  // The line is all the user gets for a mistake in the config, so it is not cut to a log line's width.
  test("a config mistake longer than a log line is printed whole", async () => {
    const dir = join(root, "longmistake");
    mkdirSync(dir, { recursive: true });
    const c = config({ reviewer: { type: "openai", name: "r", baseUrls: ["https://model.example/v1"], model: "m", extraHeaderValues: 1 }, brew: join(dir, "no-brew"), notify: [] });
    const err = await applyStderr(dir, c.path);
    expect(err).toContain("unknown key extraHeaderValues (valid keys: ");
    expect(err).toEndWith("servedByHeader)\n");
    expect(err.length).toBeGreaterThan(220);
  }, 30_000);

  test("a policy file that is not valid JSON is named with its full path", async () => {
    const dir = join(root, "badpolicy");
    mkdirSync(dir, { recursive: true });
    const policyFile = join(dir, "policy.json");
    writeFileSync(policyFile, "{");
    const c = config({ policyFile, brew: join(dir, "no-brew"), notify: [] });
    expect(await applyStderr(dir, c.path)).toBe(`oupdate: ${policyFile} is not valid JSON\n`);
  }, 30_000);
});
