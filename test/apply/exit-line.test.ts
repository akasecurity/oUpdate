// A run that ends non-zero always says why (OUP-778): from its own result, and from whatever ends the process after it.
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realExec, type Exec } from "../../src/apply/exec.ts";
import { applyMain, type ApplyDeps } from "../../src/host/cli.ts";
import { fakeHost } from "./host-fixture.ts";
import { failureTail, maskSecrets } from "../../src/apply/failure-tail.ts";
import { renderDigest } from "../../src/host/digest.ts";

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
async function run(c: ReturnType<typeof config>, o: { exec?: Exec; mode?: boolean; host?: string; previousUpdater?: string; fs?: Partial<ApplyDeps["fs"]>; renderDigest?: Parameters<typeof applyMain>[1]["renderDigest"] } = {}) {
  const h = fakeHost();
  const p = proc();
  const out: string[] = [];
  const errs: string[] = [];
  const deps: ApplyDeps = { exec: o.exec ?? h.exec, fs: { ...h.fs, ...o.fs }, ...(o.renderDigest ? { renderDigest: o.renderDigest } : {}), ...(o.previousUpdater ? { previousUpdater: o.previousUpdater } : {}), out: (l) => void out.push(l), err: (l) => void errs.push(l), proc: p, now: new Date(2026, 9, 22, 7, 0) };
  const r = await applyMain({ mode: "apply", config: c.path, dryRun: o.mode ?? false, host: o.host ?? "hosta" }, deps);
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

// A warning that carries an error's text names the folders of this machine and may quote a credential (OUP-856): cut and masked as an uncaught error is.
describe("the WARNING lines of a host run", () => {
  const SECRET = ["token", "hunter2hunter2"].join("=");
  // The warning lines of this kind only: the run's own lines name the log file by its name, which is not what is under test.
  const clean = (lines: string[]) => {
    const text = lines.filter((l) => /^WARNING: (cannot create the log|could not (append|write the digest|build the digest)|config backup)/.test(l)).join("\n");
    expect(text).not.toContain("hunter2");
    return text;
  };

  test("a config backup cleanup that throws", async () => {
    // Fails on: the WARNING of the backup cleanup in applyMain (host/cli.ts).
    const c = config();
    const got = await run(c, { fs: { mtimeMs: async () => 1, listDir: async (p) => { if (p === c.dir) throw new Error(`cannot list ${p} ${SECRET}`); return []; } } });
    expect(clean(got.out)).toContain("WARNING: config backup: cleanup skipped (");
  });

  test("a line any step of the run prints is masked in one place: the log, the digest and the screen", async () => {
    // Fails on: emit() in applyMain (host/cli.ts) writing a line as it was given: the WARNING lines of the last-run file, the freshness record, the run record and the config backups quote the error as it came.
    const c = config();
    const got = await run(c, { fs: { writeFile: async (p) => { throw new Error(`cannot write ${p} ${SECRET}`); } } });
    const text = got.out.join("\n");
    expect(text).not.toContain("hunter2");
    expect(text).toContain("WARNING: could not write");
    expect(JSON.stringify(got)).not.toContain("hunter2");
    const c2 = config();
    const b = await run(c2, {
      fs: {
        mtimeMs: async (p) => (p.endsWith("config.json") ? 10 : 1),
        listDir: async () => ["config.json.bak-1"],
        remove: async () => { throw new Error(`cannot remove ${SECRET}`); },
      },
    });
    expect(b.out.join("\n")).not.toContain("hunter2");
    expect(b.out.join("\n")).toContain("config backup: could not delete");
  });

  test("a line of oUpdate's own that names a package ending in a secret word comes out whole", async () => {
    // Fails on: emit() (host/cli.ts) masking an own line like a command's text: "libsecret: FAILED" became "libsecret: …", "cookie: held" lost the rest of the line.
    const c = config();
    const name = "libsecret: FAILED — continuing";
    const path = join(c.dir, `${name}.json`);
    writeFileSync(path, readFileSync(c.path, "utf8"));
    const got = await run({ ...c, path });
    expect(got.out.join("\n")).toContain(`--config is ${name}.json, not config.json`);
    for (const [own, said] of [
      ["libsecret: not upgraded — the processes could not be read", "libsecret: not upgraded — the processes could not be read"],
      ["cookie: held, retried next run", "cookie: held, retried next run"],
      ["  upgrade libsecret: 0 s", "  upgrade libsecret: 0 s"],
      ["a Visual Basic runtime 1.0", "a Visual Basic runtime 1.0"],
    ] as const) expect(maskSecrets(own, true)).toBe(said);
    // A credential of an own line is still masked: key=value, a quoted pair, a header with a value, a flag.
    expect(maskSecrets("run --token=abcdef123456 now", true)).not.toContain("abcdef");
    expect(maskSecrets('{"password": "abcdef123456"}', true)).not.toContain("abcdef");
    expect(maskSecrets("cookie: sid=abcdef123456", true)).not.toContain("abcdef");
    expect(maskSecrets("--api-key abcdef123456", true)).not.toContain("abcdef");
  });

  test("an own line with a package=version pair stays whole, and an error's text is masked in every form in a line of the run", async () => {
    // Fails on: emit() (host/cli.ts) masking an own line as text: "STUCK [brew]: libsecret=9.9(2 runs" lost its version and runs (the digest entry then was not recognized); and
    // masking an error's text so narrowly that "error: password: <v>", "Authorization: token <v>" or a lowercase "bearer <v>" from a write error printed in clear.
    const c = config();
    const name = "STUCK [brew]: libsecret=9.9(2 runs, 3 days)";
    const path = join(c.dir, `${name}.json`);
    writeFileSync(path, readFileSync(c.path, "utf8"));
    const got = await run({ ...c, path });
    expect(got.out.join("\n")).toContain(`--config is ${name}.json, not config.json`);
    expect(maskSecrets("STUCK [brew]: libsecret=9.9(2 runs, 3 days)", true)).toBe("STUCK [brew]: libsecret=9.9(2 runs, 3 days)");
    const words = "error: password: hunter2hunter2 then bearer hunter2hunter2abcd and Authorization: token hunter2hunter2";
    const w = await run(config(), { fs: { writeFile: async () => { throw new Error(words); } } });
    const text = w.out.join("\n");
    expect(text).toContain("WARNING: could not write");
    expect(text).not.toContain("hunter2");
    expect(maskSecrets(words, true)).not.toContain("hunter2");
    expect(maskSecrets(words)).not.toContain("hunter2");
    expect(maskSecrets('{"apiToken": "hunter2hunter2"}', true)).not.toContain("hunter2");
  });

  test("a name that ends in a secret word after a hyphen stays whole in an own line unless its value is not a plain word", async () => {
    // Fails on: maskLine (failure-tail.ts) taking "git-secret", "wifi-password" and "beid-token" before a colon or an equals sign as keys: "git-secret: FAILED" became "git-secret: …", and a STUCK entry "beid-token=1(4 runs, since …)" was not recognized by the digest.
    for (const own of ["git-secret: FAILED — continuing", "beid-token: not upgraded — the processes could not be read", "  upgrade wifi-password: 0 s", "STUCK: git-secret=1(4 runs, since 2026-10-01)", "STUCK [brew]: wifi-password=9.9(2 runs, 3 days)", "openssh-sk-provider: not upgraded — retried next run", "  beid-token: REMOVED, the cask is gone", "Type A (first-party): pdfsam-basic visual-studio-code", "brew: casks upgraded: font-gentium-basic visual-studio-code; x", "  visual-studio-code: the upgrade failed", "cookie: /Applications/Cookie.app kept quarantined — the bundle path is a symbolic link; the app will wait for a click at its first start"]) expect(maskSecrets(own, true)).toBe(own);
    expect(maskSecrets("x-api-key: abc123", true)).toBe("x-api-key: …");
    expect(maskSecrets("x-auth-token=abc123def", true)).toBe("x-auth-token=…");
    expect(maskSecrets("my-secret: 123456", true)).toBe("my-secret: …");
    // A word before the colon with no hyphen in front of the word is still a key in error text, and the same lines are masked as they were in an error's text.
    expect(maskSecrets("git-secret: FAILED — continuing")).toBe("git-secret: … — continuing");
    // Through a real run, and through the digest's STUCK entry.
    const c = config();
    const name = "STUCK: beid-token=1(4 runs, since 2026-10-01)";
    const path = join(c.dir, `${name}.json`);
    writeFileSync(path, readFileSync(c.path, "utf8"));
    const got = await run({ ...c, path });
    expect(got.out.join("\n")).toContain(`--config is ${name}.json, not config.json`);
    const digest = renderDigest({ host: "studio", date: "2026-10-22", log: `=== studio summary ===\n  brew: ${maskSecrets("nothing to update; STUCK: beid-token=1(4 runs, since 2026-10-01)", true)}\n` });
    expect(digest).toContain("beid-token");
    expect(digest).not.toContain("beid-token=…");
  });

  test("an own line keeps a plain link whole and drops its user:password", async () => {
    // Fails on: maskLine (failure-tail.ts) taking the query and fragment off every URL of an own line (scrub).
    const link = "see https://example.test/policy?id=7#reason), later words";
    expect(maskSecrets(link, true)).toBe(link);
    expect(maskSecrets("fetch https://user:pw1234@example.test/a?id=7 now", true)).toBe("fetch https://example.test/a?id=7 now");
    expect(maskSecrets("fetch https://example.test/a?token=abc123def&id=7", true)).not.toContain("abc123def");
    expect(maskSecrets("fetch https://example.test/a?signature=abc123def", true)).not.toContain("abc123def");
  });

  test("a line of the run that is not a WARNING is written as it is: a hold reason with Authorization:, a URL and auth-token", async () => {
    // Fails on: emit() (host/cli.ts) masking every line: an "Authorization:" cut the rest of the line, a URL lost its query, "@octokit/auth-token: npm's" lost a word.
    const reason = "Authorization: held, see https://h.test?k=a@b#frag and @octokit/auth-token: npm's notes — later FAILED";
    const got = await run(config(), { previousUpdater: reason });
    expect(got.out.some((l) => l.startsWith(`=== oupdate-${reason} hosta `))).toBe(true);
  });

  test("failureTail keeps the text after a quoted JSON secret, as before this change", async () => {
    // Fails on: maskLine (failure-tail.ts) running the quoted-key step for failureTail callers too: it took the comma after the masked value and joined the next key to it, so a failed cask upgrade lost its reason.
    expect(failureTail('{"token": "abc", "reason": "x"}')).toEqual(['{"token": …, "reason": "x"}']);
    expect(failureTail('error: {"apiToken": "abc", "reason": "disk full"}')).toEqual(['error: {"apiToken": …, "reason": "disk full"}']);
  });

  test("a WARNING line is masked in the log file too, and with the own-line mask: a package name stays whole", async () => {
    // Fails on: emit() (host/cli.ts) writing the raw line to the log file, and emit() masking a WARNING line without own mode ("libsecret: FAILED" became "libsecret: …").
    const logFile = join(config().dir, "own-mode.log");
    const c = config({ logFile });
    const got = await run(c, { fs: { mtimeMs: async () => 1, listDir: async (p) => { if (p === c.dir) throw new Error(`libsecret: FAILED, then ${SECRET}`); return []; } } });
    const line = got.out.find((l) => l.startsWith("WARNING: config backup: cleanup skipped (")) ?? "";
    expect(line).toContain("libsecret: FAILED");
    expect(line).not.toContain("hunter2");
    const file = readFileSync(logFile, "utf8");
    expect(file).toContain("WARNING: config backup: cleanup skipped (");
    expect(file).toContain("libsecret: FAILED");
    expect(file).not.toContain("hunter2");
  });

  test("a header or a secret word masks its own line, not the next one", async () => {
    // Fails on: maskSecrets masking the text as one piece: a Cookie header with a line after it printed in clear, and a secret word at the end of a line took the first word of the next.
    expect(maskSecrets("--Cookie: sid=abcdef123456\nx")).not.toContain("abcdef");
    expect(maskSecrets("bad token:\n  next line words")).toBe("bad token:\n  next line words");
  });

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

  // The same rule for the policy half: a mistake in a policy file is masked and printed whole (OUP-856).
  test("a mistake in a policy file longer than a log line is printed whole, and a credential in it is masked", async () => {
    // Fails on: the mistake() wrapper around parsePolicy (host/cli.ts): the error reached the outer catch as an ordinary error and was cut to a log line.
    const dir = join(root, "longpolicy");
    mkdirSync(dir, { recursive: true });
    const policyFile = join(dir, "policy.json");
    const long = "k".repeat(260);
    writeFileSync(policyFile, JSON.stringify({ [long]: 1 }));
    const c = config({ policyFile, brew: join(dir, "no-brew"), notify: [] });
    const err = await applyStderr(dir, c.path);
    expect(err).toContain(long);
    const secretFile = join(dir, "secret-policy.json");
    writeFileSync(secretFile, JSON.stringify({ "token=hunter2hunter2": 1 }));
    const c2 = config({ policyFile: secretFile, brew: join(dir, "no-brew"), notify: [] });
    const err2 = await applyStderr(dir, c2.path);
    expect(err2).toContain("unknown key");
    expect(err2).not.toContain("hunter2");
  }, 30_000);

  test("a long error of a host mode is printed whole, with its indentation", async () => {
    // Fails on: the outer catch of cli.ts cutting the line (failureTail's 200 characters, or 2000 with no width) or trimming it.
    const dir = join(root, "longmode");
    mkdirSync(dir, { recursive: true });
    const cli = join(import.meta.dir, "..", "..", "src", "cli.ts");
    const flag = "--" + "f".repeat(400);
    const p = Bun.spawn([process.execPath, cli, "host", flag], { env: { ...process.env, HOME: dir }, stdout: "pipe", stderr: "pipe" });
    const err = await new Response(p.stderr).text();
    expect(await p.exited).toBe(2);
    expect(err).toContain(flag);
  }, 30_000);

  test("the outcome count masks the host name it refuses", async () => {
    // Fails on: the host-name refusal of --outcome-count (host/cli.ts) printing the text they were given.
    const dir = join(root, "twomodes");
    mkdirSync(dir, { recursive: true });
    const cli = join(import.meta.dir, "..", "..", "src", "cli.ts");
    const secret = ["token", "hunter2hunter2"].join("=");
    const spawn = async (...args: string[]) => {
      const p = Bun.spawn([process.execPath, cli, "host", ...args], { env: { ...process.env, HOME: dir }, stdout: "pipe", stderr: "pipe" });
      const err = await new Response(p.stderr).text();
      expect(await p.exited).toBe(2);
      return err;
    };
    const c = config();
    const b = await spawn("--outcome-count", "--config", c.path, "--host", secret);
    expect(b).not.toContain("hunter2");
    expect(b).toContain("--outcome-count");
  }, 30_000);

  test("an error of another host mode is masked on stderr", async () => {
    // Fails on: the outer catch of cli.ts printing the message as it is.
    const dir = join(root, "othermode");
    mkdirSync(dir, { recursive: true });
    const cli = join(import.meta.dir, "..", "..", "src", "cli.ts");
    const p = Bun.spawn([process.execPath, cli, "host", "--bogus-token=hunter2hunter2"], { env: { ...process.env, HOME: dir }, stdout: "pipe", stderr: "pipe" });
    const err = await new Response(p.stderr).text();
    expect(await p.exited).toBe(2);
    expect(err).toContain("unknown flag");
    expect(err).not.toContain("hunter2");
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
