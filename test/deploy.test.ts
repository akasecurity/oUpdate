// `oupdate deploy` (OUP-577 S2): argument guards, the read-only dry run, the canary stop, the put-back, and the config over stdin. ssh is the only stub (the process edge).
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { APPLY_STARTED, OK_MARK, RESET_MARK, backCmd, configCmd, deployMain, parseDeployArgs, preflightCmd, rollCmd, sshWith, verifyCmd, type DeployArgs, type Ssh } from "../src/deploy.ts";

const args = (extra: Partial<DeployArgs> = {}): DeployArgs => ({ hosts: ["a", "b"], ref: "v1.2.3", dir: "oupdate", repo: "https://example.test/o/oupdate.git", dryRun: false, ...extra });
const SHA = "1111111111111111111111111111111111111111";
const PRE_OK = `PRE bun=1.3.0\nPRE dir=clone\nPRE before=${SHA}\nPRE dirty=0\nPRE tag=found\nPRE apply=idle\n${OK_MARK}\n`;

// A scripted ssh: the reply for a command is chosen by what the command does.
interface Call { host: string; command: string; stdin?: string }
const fake = (reply: (host: string, kind: string) => string) => {
  const calls: Call[] = [];
  const ssh: Ssh = async (host, command, stdin) => {
    calls.push({ host, command, ...(stdin !== undefined ? { stdin } : {}) });
    const kind = command.includes("PRE bun") ? "pre" : command.includes("git clone") ? "roll" : command.includes("--dry-run --config") ? "config" : command.includes("host --apply --dry-run") ? "verify" : command.includes("reset --hard") ? "back" : "other";
    return { out: reply(host, kind) };
  };
  return { calls, ssh };
};
const okReply = (_h: string, kind: string) => (kind === "pre" ? PRE_OK : kind === "verify" ? `dry-run summary: 3 held\n${OK_MARK}\n` : kind === "roll" ? `${RESET_MARK}\n${OK_MARK}\n` : `${OK_MARK}\n`);
const run = async (a: DeployArgs, ssh: Ssh, readConfig?: (p: string) => string) => {
  const lines: string[] = [];
  const code = await deployMain(a, { out: (l) => lines.push(l), ssh, ...(readConfig ? { readConfig } : {}) });
  return { code, lines, text: lines.join("\n") };
};

// A non-interactive ssh login often has neither Homebrew's bin nor ~/.bun/bin on PATH (OUP-709); every script the deploy runs adds them after it.
const BUN_PATH = 'export PATH="$PATH:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin"';

describe("arguments", () => {
  const ok = ["--hosts", "a,b", "--ref", "v1.2.3"];
  test("a user@host name is accepted", () => {
    expect(parseDeployArgs(["--hosts", "deploy@mac-1", "--ref", "v1.2.3"]).hosts).toEqual(["deploy@mac-1"]);
  });
  test.each([".oupdate/app", ".oupdate", ".app-1/x.y", "tools/oupdate"])("--dir %s is accepted: the first folder may start with a dot", (dir) => {
    // Fails on: DIR_RE in parseDeployArgs (deploy.ts): a host whose app lives in ~/.oupdate/app could not be rolled by this command.
    expect(parseDeployArgs([...ok, "--dir", dir]).dir).toBe(dir);
  });
  test("a good command line parses", () => {
    expect(parseDeployArgs([...ok, "--dry-run", "--config", "/x/c.json"])).toMatchObject({ hosts: ["a", "b"], ref: "v1.2.3", dryRun: true, config: "/x/c.json", dir: "oupdate" });
  });
  test.each([
    [["--hosts", "-oProxyCommand=x", "--ref", "v1.2.3"], "not an ssh host name"],
    [["--hosts", "a;rm", "--ref", "v1.2.3"], "not an ssh host name"],
    [["--hosts", "a@-oProxyCommand", "--ref", "v1.2.3"], "not an ssh host name"],
    [["--hosts", "@a", "--ref", "v1.2.3"], "not an ssh host name"],
    [["--hosts", "u@h@x", "--ref", "v1.2.3"], "not an ssh host name"],
    [["--hosts", "a", "--ref", "v1.2.3", "--repo", "git@-oProxyCommand:x"], "--repo"],
    [["--hosts", "a", "--ref", "v1.2.3", "--repo", "https://-x/y"], "--repo"],
    [["--hosts", "a,a", "--ref", "v1.2.3"], "twice"],
    [["--hosts", "a", "--ref", "main"], "release tag"],
    [["--hosts", "a", "--ref", "v1.2.3; x"], "release tag"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", "../x"], "--dir"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", "/etc"], "--dir"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", "."], "--dir"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", "a/./b"], "--dir"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", ".git"], "--dir"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", ".GIT"], "--dir"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", ".Git"], "--dir"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", ".GIT/app"], "--dir"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", ".."], "--dir"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", "..x"], "--dir"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", ".git/app"], "--dir"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", ".oupdate/.git"], "--dir"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", ".oupdate/.."], "--dir"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", ".oupdate/../x"], "--dir"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", "../.oupdate"], "--dir"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", ".oupdate/./app"], "--dir"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", "/.oupdate/app"], "--dir"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", "app/.hidden"], "--dir"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", ".oupdate/app/"], "--dir"],
    [["--hosts", "a", "--ref", "v1.2.3", "--dir", ".oupdate app"], "--dir"],
    [["--ref", "v1.2.3"], "--hosts is required"],
    [["--hosts", "a", "--ref", "v1.2.3", "--repo", "x'; echo"], "--repo"],
    [["--hosts", "a", "--ref", "v1.2.3", "--nope"], "unknown option"],
    [["--hosts"], "needs a value"],
  ])("%j is refused", (argv, why) => {
    expect(() => parseDeployArgs(argv as string[])).toThrow(why as string);
  });
});

describe("dry run", () => {
  test("runs only the read-only preflight on every host, prints the plan, changes nothing", async () => {
    const f = fake(okReply);
    const r = await run(args({ dryRun: true }), f.ssh);
    expect(r.code).toBe(0);
    expect(f.calls.map((c) => c.host)).toEqual(["a", "b"]);
    for (const c of f.calls) expect(c.command).not.toMatch(/git (clone|fetch|reset)|bun install|mv |cat >/);
    expect(r.lines[0]).toBe(`PLAN a (canary): bun 1.3.0; now ${SHA}; target v1.2.3; would: fetch tags, reset to v1.2.3, bun install --frozen-lockfile, host --apply --dry-run; config.json untouched`);
    expect(r.lines.at(-1)).toBe("dry run: every host can start; nothing was changed");
  });
  test.each([
    ["bun is missing", `PRE bun=missing\nPRE dir=new\nPRE before=none\nPRE tag=found\nPRE apply=idle\n${OK_MARK}\n`, "bun was not found on the PATH"],
    ["the clone has uncommitted changes", PRE_OK.replace("dirty=0", "dirty=1"), "uncommitted changes"],
    ["git status failed on the clone", PRE_OK.replace("dirty=0", "dirty=err"), "`git status` failed"],
    ["the dirty line is missing", PRE_OK.replace("PRE dirty=0\n", ""), "`git status` failed"],
    ["the folder is not an oUpdate clone", PRE_OK.replace("dir=clone", "dir=other"), "not an oUpdate clone"],
    ["the current commit cannot be read", PRE_OK.replace(SHA, "HEAD"), "current commit could not be read"],
    ["an apply run is live", PRE_OK.replace("apply=idle", "apply=live"), "run is live"],
    ["the tag is not on the remote", PRE_OK.replace("tag=found", "tag=missing"), "tag is not on the remote this host pulls from"],
    ["ssh never reached the end", "ssh: connect to host b port 22: Connection refused\n", "unreachable"],
  ])("a host where %s is BLOCKED and the exit is 1", async (_n, out, why) => {
    const f = fake((h, k) => (h === "b" && k === "pre" ? out : okReply(h, k)));
    const r = await run(args({ dryRun: true }), f.ssh);
    expect(r.code).toBe(1);
    expect(r.text).toContain("PLAN b: BLOCKED: ");
    expect(r.text).toContain(why.includes("unreachable") ? "ssh failed" : why);
    expect(r.lines.at(-1)).toBe("dry run: 1 of 2 hosts blocked; nothing was changed");
  });
});

describe("the roll", () => {
  test("visits hosts in order, one at a time: preflight, roll, verify, then the next host", async () => {
    const f = fake(okReply);
    const r = await run(args(), f.ssh);
    expect(r.code).toBe(0);
    expect(f.calls.map((c) => c.host)).toEqual(["a", "a", "a", "b", "b", "b"]);
    expect(f.calls[1]!.command).toContain("git reset --hard 'refs/tags/v1.2.3'; echo __RESET__; bun install --frozen-lockfile");
    expect(r.lines.filter((l) => l.startsWith("ROLL_OK"))).toEqual([`ROLL_OK a: ${SHA} -> v1.2.3`, `ROLL_OK b: ${SHA} -> v1.2.3`]);
    expect(r.lines.at(-1)).toContain("deploy done: a, b.");
  });
  test("a failed install on the canary puts it back to the recorded commit and never touches the next host", async () => {
    const f = fake((h, k) => (k === "roll" ? `${RESET_MARK}\nerror: lockfile had changes\n` : okReply(h, k)));
    const r = await run(args(), f.ssh);
    expect(r.code).toBe(1);
    expect(f.calls.every((c) => c.host === "a")).toBe(true);
    const back = f.calls.find((c) => c.command.includes(`reset --hard ${SHA};`));
    expect(back).toBeDefined();
    expect(r.text).toContain(`put back to ${SHA}`);
    expect(r.text).toContain("ROLL_FAIL a: the install failed");
    expect(r.text).toContain("untouched: b");
  });
  test("a fresh clone that fails has nothing to go back to and says so", async () => {
    const f = fake((h, k) => (k === "pre" ? PRE_OK.replace(SHA, "none") : k === "roll" ? `${RESET_MARK}\nboom\n` : okReply(h, k)));
    const r = await run(args(), f.ssh);
    expect(r.code).toBe(1);
    expect(f.calls.some((c) => c.command.includes("reset --hard 1") || c.command.includes("reset --hard none"))).toBe(false);
    expect(r.text).toContain("no earlier commit");
  });
  test("a failed fetch or reset (the reset marker never printed) puts nothing back: the clone was not changed", async () => {
    const f = fake((h, k) => (k === "roll" ? "fatal: unable to access origin\n" : okReply(h, k)));
    const r = await run(args(), f.ssh);
    expect(r.code).toBe(1);
    expect(f.calls.some((c) => c.command.includes(`reset --hard ${SHA}`))).toBe(false);
    expect(r.text).toContain("the clone was not changed");
  });
  test("a failed verify leaves the host at the new tag, prints the revert command, and stops", async () => {
    const f = fake((h, k) => (k === "verify" ? "reviewer unreachable\n" : okReply(h, k)));
    const r = await run(args(), f.ssh);
    expect(r.code).toBe(1);
    expect(f.calls.some((c) => c.command.includes(`reset --hard ${SHA};`))).toBe(false);
    expect(r.text).toContain(`ROLL_FAIL a: left at v1.2.3 for inspection; to put it back: ssh a 'set -e; ${BUN_PATH}; cd "$HOME/oupdate"; git reset --hard ${SHA}; bun install --frozen-lockfile && echo __RC0__'`);
    expect(f.calls.every((c) => c.host === "a")).toBe(true);
  });
  test("a blocked preflight on the second host stops it with the first one rolled", async () => {
    const f = fake((h, k) => (h === "b" && k === "pre" ? PRE_OK.replace("apply=idle", "apply=live") : okReply(h, k)));
    const r = await run(args(), f.ssh);
    expect(r.code).toBe(1);
    expect(r.text).toContain("ROLL_OK a");
    expect(r.text).toContain("ROLL_FAIL b: a `host --apply` run is live");
    expect(f.calls.filter((c) => c.host === "b").length).toBe(1);
  });
  test("exit status is never trusted: success is the marker line, so output without it fails the step", async () => {
    const f = fake((h, k) => (k === "roll" ? "all fine, no marker\n" : okReply(h, k)));
    expect((await run(args(), f.ssh)).code).toBe(1);
  });
});

describe("config and key", () => {
  const TOKEN_TEXT = "config-marker-0123456789";
  const cfg = JSON.stringify({ apply: { reviewer: { type: "openai", note: TOKEN_TEXT } } });
  test("with --config the file goes over stdin, never on a command line, and is validated before it replaces the old one", async () => {
    const f = fake(okReply);
    const r = await run(args({ config: "/x/c.json" }), f.ssh, () => cfg);
    expect(r.code).toBe(0);
    const cs = f.calls.filter((c) => c.stdin !== undefined);
    expect(cs.map((c) => c.host)).toEqual(["a", "b"]);
    expect(cs[0]!.stdin).toBe(cfg);
    for (const c of f.calls) expect(c.command).not.toContain(TOKEN_TEXT);
    const cmd = cs[0]!.command;
    expect(cmd.indexOf("--dry-run --config")).toBeLessThan(cmd.indexOf("config.json.bak-"));
    expect(cmd.indexOf("config.json.bak-")).toBeLessThan(cmd.indexOf('mv "$N"'));
    // the config goes in before the check, so a new Mac with no config yet is checked against the one it is given
    const kinds = f.calls.filter((c) => c.host === "a").map((c) => (c.stdin !== undefined ? "config" : c.command.includes("git clone") ? "roll" : c.command.includes("PRE bun") ? "pre" : "verify"));
    expect(kinds).toEqual(["pre", "roll", "config", "verify"]);
  });
  test("without --config no call carries a config and nothing is written under .config", async () => {
    const f = fake(okReply);
    await run(args(), f.ssh);
    expect(f.calls.some((c) => c.stdin !== undefined || c.command.includes(".config/oupdate"))).toBe(false);
  });
  test("a config step stopped because an apply started says so, not that the config failed the check", async () => {
    const f = fake((h, k) => (k === "config" ? `${APPLY_STARTED}\n` : okReply(h, k)));
    const r = await run(args({ config: "/x/c.json" }), f.ssh, () => "{}");
    expect(r.code).toBe(1);
    expect(r.text).toContain("a host --apply run started before the config step; config.json is unchanged");
    expect(r.text).not.toContain("did not pass");
    expect(r.text).not.toContain("nothing was changed");
    const g = fake((h, k) => (k === "roll" ? `${APPLY_STARTED}\n` : okReply(h, k)));
    expect((await run(args(), g.ssh)).text).toContain("a host --apply run started; the clone was not changed");
  });
  test("a config the host rejects stops the run and says config.json is unchanged", async () => {
    const f = fake((h, k) => (k === "config" ? "config invalid: apply.stateDir\n" : okReply(h, k)));
    const r = await run(args({ config: "/x/c.json" }), f.ssh, () => cfg);
    expect(r.code).toBe(1);
    expect(r.text).toContain("config.json is unchanged and the host is left at v1.2.3");
    expect(f.calls.every((c) => c.host === "a")).toBe(true);
  });
  test("an unreadable --config stops before any ssh call", async () => {
    const f = fake(okReply);
    const r = await run(args({ config: "/x/none.json" }), f.ssh, () => { throw new Error("ENOENT"); });
    expect(r.code).toBe(2);
    expect(f.calls.length).toBe(0);
  });
  test("the report says the key stays on each host and names no key", async () => {
    const r = await run(args(), fake(okReply).ssh);
    expect(r.lines.at(-1)).toContain("The key stays on each host: run `oupdate setup` there.");
  });
});

describe("realSsh", () => {
  test("runs ssh with BatchMode, `--` before the host, the command as one argument, and stdin forwarded", async () => {
    const d = mkdtempSync(`${tmpdir()}/oup-deploy-`);
    try {
      writeFileSync(`${d}/ssh`, `#!/bin/sh\nprintf 'ARGV:'; for a in "$@"; do printf '[%s]' "$a"; done; echo; cat\n`);
      chmodSync(`${d}/ssh`, 0o755);
      const r = await sshWith(`${d}/ssh`)("h1", "echo hi", "PAYLOAD");
      expect(r.out).toBe("ARGV:[-o][BatchMode=yes][-o][ConnectTimeout=15][--][h1][echo hi]\nPAYLOAD");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

// The remote scripts themselves, run with a real sh under a throwaway HOME and fake `git`/`bun`: success is the marker line, so a failed step must never print it.
describe("the remote scripts", () => {
  const A = args();
  // TESTER is this test process: the fake `pgrep` looks only at its children, so an apply run of another oUpdate on the same machine is not seen. The scripts themselves name the real, host-wide check.
  const env = (home: string, fail: string) => ({ HOME: home, PATH: `${home}/fakes:/usr/bin:/bin`, FAIL: fail, TESTER: String(process.pid) });
  const mk = () => {
    const home = mkdtempSync(`${tmpdir()}/oup-deploy-home-`);
    mkdirSync(`${home}/fakes`);
    mkdirSync(`${home}/oupdate/.git`, { recursive: true });
    mkdirSync(`${home}/oupdate/src`);
    writeFileSync(`${home}/oupdate/src/cli.ts`, "");
    const tool = (name: string) => {
      writeFileSync(`${home}/fakes/${name}`, `#!/bin/sh\necho "${name} $*" >> "$HOME/calls.log"\ncase "$FAIL" in *"${name}:$1"*|*"${name}:$1 $2"*) echo "${name} failed" >&2; exit 1;; esac\ncase "$*" in "--version") echo 1.3.0;; "rev-parse HEAD"|"-C "*" rev-parse HEAD") echo ${SHA};; esac\ncase "$*" in *ls-remote*) echo "abc refs/tags/v1.2.3";; esac\ncase "$FAIL" in *dirty*) case "$*" in *status*) echo " M src/cli.ts";; esac;; esac\nexit 0\n`, { mode: 0o755 });
    };
    tool("git");
    tool("bun");
    writeFileSync(`${home}/fakes/pgrep`, '#!/bin/sh\nexec /usr/bin/pgrep -P "$TESTER" "$@"\n');
    chmodSync(`${home}/fakes/pgrep`, 0o755);
    return home;
  };
  const sh = async (home: string, cmd: string, fail = "", stdin?: string) => {
    const p = Bun.spawn(["/bin/sh", "-c", cmd], { env: env(home, fail), stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
    const out = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
    await p.exited;
    return out;
  };
  const marked = (out: string) => out.split("\n").includes(OK_MARK);
  const withHome = async (fn: (home: string) => Promise<void>) => {
    const home = mk();
    try {
      await fn(home);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  };
  test("the roll prints the marker only when fetch, reset and install all succeed, and prints the reset marker once the reset has happened", async () => {
    // Fails on: `set -e` and the `&& echo` in rollCmd (a failed fetch or reset, or a failed install, printed the marker).
    await withHome(async (home) => {
      const good = await sh(home, rollCmd(A));
      expect(marked(good)).toBe(true);
      expect(good).toContain(RESET_MARK);
      const calls = readFileSync(`${home}/calls.log`, "utf8");
      expect(calls).toContain("git reset --hard refs/tags/v1.2.3");
      expect(calls).toContain("bun install --frozen-lockfile");
      for (const f of ["git:fetch", "git:reset"]) {
        const out = await sh(home, rollCmd(A), f);
        expect(marked(out), f).toBe(false);
        expect(out, f).not.toContain(RESET_MARK);
      }
      const inst = await sh(home, rollCmd(A), "bun:install");
      expect(marked(inst)).toBe(false);
      expect(inst).toContain(RESET_MARK);
    });
  });
  test("the put-back and the verify print the marker only on success", async () => {
    // Fails on: the `&& echo` in backCmd and verifyCmd (a failed command still reported success).
    await withHome(async (home) => {
      expect(marked(await sh(home, backCmd(A, SHA)))).toBe(true);
      expect(marked(await sh(home, backCmd(A, SHA), "bun:install"))).toBe(false);
      expect(marked(await sh(home, backCmd(A, SHA), "git:reset"))).toBe(false);
      expect(marked(await sh(home, verifyCmd(A)))).toBe(true);
      expect(marked(await sh(home, verifyCmd(A), "bun:src/cli.ts host"))).toBe(false);
      // a folder that is not there: the `cd` fails and nothing runs in the home folder instead
      expect(marked(await sh(home, verifyCmd({ ...A, dir: "nowhere" })))).toBe(false);
      expect(marked(await sh(home, backCmd({ ...A, dir: "nowhere" }, SHA)))).toBe(false);
    });
  });
  test("backCmd takes only a 40-hex commit", () => {
    // Fails on: the SHA_RE check in backCmd (text from the remote would reach the remote shell).
    for (const bad of ["HEAD", "none", "", "1".repeat(39), `${SHA}; rm -rf x`]) expect(() => backCmd(A, bad), bad).toThrow("not a commit");
  });
  test("the config script: a config that fails the check leaves config.json and the folder as they were; a good one keeps a backup and lands mode 600", async () => {
    // Fails on: `set -e` in configCmd, the check before the move, the backup before the move, and the cleanup trap.
    await withHome(async (home) => {
      mkdirSync(`${home}/.config/oupdate`, { recursive: true });
      writeFileSync(`${home}/.config/oupdate/config.json`, "OLD", { mode: 0o644 });
      const bad = await sh(home, configCmd(A), "bun:src/cli.ts host", "NEW");
      expect(marked(bad)).toBe(false);
      expect(readFileSync(`${home}/.config/oupdate/config.json`, "utf8")).toBe("OLD");
      expect(readdirSync(`${home}/.config/oupdate`)).toEqual(["config.json"]);
      const good = await sh(home, configCmd(A), "", "NEW");
      expect(marked(good)).toBe(true);
      expect(readFileSync(`${home}/.config/oupdate/config.json`, "utf8")).toBe("NEW");
      expect(statSync(`${home}/.config/oupdate/config.json`).mode & 0o777).toBe(0o600);
      const baks = readdirSync(`${home}/.config/oupdate`).filter((n) => n.startsWith("config.json.bak-"));
      expect(baks.length).toBe(1);
      expect(readFileSync(`${home}/.config/oupdate/${baks[0]}`, "utf8")).toBe("OLD");
      expect(readdirSync(`${home}/.config/oupdate`).length).toBe(2);
    });
  });
  test("the config script on a new Mac (no config.json yet) installs the file and checks it with --config", async () => {
    await withHome(async (home) => {
      const out = await sh(home, configCmd(A), "", "NEW");
      expect(marked(out)).toBe(true);
      expect(readFileSync(`${home}/.config/oupdate/config.json`, "utf8")).toBe("NEW");
      expect(readFileSync(`${home}/calls.log`, "utf8")).toMatch(/bun src\/cli.ts host --apply --dry-run --config \S+config\.json\.new-/);
    });
  });
  test("the preflight reads the clone's commit and the tag from the clone's own origin, a new folder's tag from --repo, and flags a folder that is not a clone", async () => {
    // Fails on: the branches of preflightCmd (a tag checked on --repo while the clone pulls from origin; a non-clone folder accepted).
    await withHome(async (home) => {
      const clone = await sh(home, preflightCmd(A));
      expect(clone).toContain(`PRE before=${SHA}`);
      expect(clone).toContain("PRE dir=clone");
      expect(clone).toContain("PRE tag=found");
      expect(readFileSync(`${home}/calls.log`, "utf8")).toContain("ls-remote --tags origin refs/tags/v1.2.3");
      expect(readFileSync(`${home}/calls.log`, "utf8")).not.toContain("example.test");
      rmSync(`${home}/calls.log`);
      expect(await sh(home, preflightCmd({ ...A, dir: "fresh" }))).toContain("PRE dir=new");
      expect(readFileSync(`${home}/calls.log`, "utf8")).toContain("ls-remote --tags https://example.test/o/oupdate.git");
      mkdirSync(`${home}/stuff`);
      const other = await sh(home, preflightCmd({ ...A, dir: "stuff" }));
      expect(other).toContain("PRE dir=other");
      expect(other).toContain("PRE before=none");
      expect(existsSync(`${home}/stuff/.git`)).toBe(false);
      mkdirSync(`${home}/gitonly/.git`, { recursive: true });
      expect(await sh(home, preflightCmd({ ...A, dir: "gitonly" }))).toContain("PRE dir=other");
    });
  });
  test("the preflight reports a clone with changes to tracked files, and one whose status cannot be read, as dirty", async () => {
    // Fails on: the status check in preflightCmd (a clone with an edited file was reset hard and the edit was lost).
    await withHome(async (home) => {
      expect(await sh(home, preflightCmd(A))).toContain("PRE dirty=0");
      expect(await sh(home, preflightCmd(A), "dirty")).toContain("PRE dirty=1");
      expect(await sh(home, preflightCmd(A), "git:-C")).toContain("PRE dirty=err");
      expect(readFileSync(`${home}/calls.log`, "utf8")).toContain("status --porcelain --untracked-files=no");
    });
  });
  test("the roll and the config step stop before changing anything when a `host --apply` run has started", async () => {
    // Fails on: the NO_APPLY check at the top of rollCmd and configCmd (an apply that started after the preflight ran against a half-rolled tree).
    await withHome(async (home) => {
      const live = Bun.spawn(["/bin/sh", "-c", "sleep 20; :", "x/src/cli.ts", "host", "--apply"], { stdout: "ignore", stderr: "ignore" });
      try {
        await Bun.sleep(200);
        const roll = await sh(home, rollCmd(A));
        expect(marked(roll)).toBe(false);
        expect(roll).not.toContain(RESET_MARK);
        expect(roll).toContain(APPLY_STARTED);
        expect(roll).not.toContain("nothing was changed");
        const cfg = await sh(home, configCmd(A), "", "NEW");
        expect(marked(cfg)).toBe(false);
        expect(existsSync(`${home}/.config`)).toBe(false);
        expect(existsSync(`${home}/calls.log`)).toBe(false);
      } finally {
        live.kill();
      }
    });
  });
  test("a deploy to the Mac it runs on is not stopped by its own ssh client: the config step's text never matches the apply check", async () => {
    // Fails on: the spelling of `--apply` in configCmd (the local ssh client, alive with the script in its argv, was taken for a running apply).
    await withHome(async (home) => {
      const client = Bun.spawn(["/bin/sh", "-c", "sleep 20; :", "ssh", "-o", "BatchMode=yes", "--", "m1", configCmd(A), rollCmd(A), preflightCmd(A)], { stdout: "ignore", stderr: "ignore" });
      try {
        await Bun.sleep(200);
        const out = await sh(home, configCmd(A), "", "NEW");
        expect(out).not.toContain(APPLY_STARTED);
        expect(marked(out)).toBe(true);
        expect(readFileSync(`${home}/.config/oupdate/config.json`, "utf8")).toBe("NEW");
        expect(marked(await sh(home, rollCmd(A)))).toBe(true);
        expect(await sh(home, preflightCmd(A))).toContain("PRE apply=idle");
      } finally {
        client.kill();
      }
    });
  });
  test("a `host --apply` run of something else on this machine does not decide what these scripts do", async () => {
    // Fails on: the scripts under test seeing every process of the machine: another oUpdate's apply (the Mac's own nightly one, a gate run) turned the idle cases red.
    await withHome(async (home) => {
      // Started by a shell that exits at once, so its parent is not this test (it is adopted by init), as another run's process would be.
      const started = Bun.spawnSync(["/bin/sh", "-c", "(/bin/sh -c 'sleep 20; :' x/src/cli.ts host --apply >/dev/null 2>&1 & echo $!)"]);
      const pid = Number(started.stdout.toString().trim());
      await Bun.sleep(300);
      try {
        expect(await sh(home, preflightCmd(A))).toContain("PRE apply=idle");
        expect(marked(await sh(home, rollCmd(A)))).toBe(true);
      } finally {
        process.kill(pid);
      }
    });
  });
  test("the production check stays host-wide: the scripts name pgrep with no parent filter", () => {
    for (const cmd of [preflightCmd(A), rollCmd(A), configCmd(A)]) expect(cmd).toContain("pgrep -f 'cli.ts host [-]-apply'");
  });
  test("every script that names bun adds ~/.bun/bin and Homebrew's bin folders to the PATH, for these commands only", () => {
    // Fails on: the bare `bun` in these scripts (deploy.ts): a host whose login PATH lacks those folders — where bun.sh and Homebrew install it — was blocked, and
    // the roll, install, verify and config check could not run there.
    for (const cmd of [preflightCmd(A), rollCmd(A), backCmd(A, SHA), verifyCmd(A), configCmd(A)]) expect(cmd).toContain(BUN_PATH);
  });
  test("a bun only in ~/.bun/bin, off the login PATH, is found by the preflight and used by the roll and the verify", async () => {
    // Fails on: preflightCmd's bare `bun --version` and the roll's and verify's bare `bun` (deploy.ts): the host read as having no bun, though it is the standard install folder.
    await withHome(async (home) => {
      mkdirSync(`${home}/.bun/bin`, { recursive: true });
      rmSync(`${home}/fakes/bun`);
      const script = `#!/bin/sh\necho "bun $*" >> "$HOME/calls.log"\ncase "$*" in "--version") echo 1.3.0;; esac\nexit 0\n`;
      writeFileSync(`${home}/.bun/bin/bun`, script, { mode: 0o755 });
      const pre = await sh(home, preflightCmd(A));
      expect(pre).toContain("PRE bun=1.3.0");
      expect(marked(await sh(home, rollCmd(A)))).toBe(true);
      expect(marked(await sh(home, verifyCmd(A)))).toBe(true);
      expect(readFileSync(`${home}/calls.log`, "utf8")).toContain("bun install --frozen-lockfile");
    });
  });
  test("the preflight sees a live `host --apply` and does not mistake its own shell for one", async () => {
    // Fails on: the pgrep in preflightCmd being dropped or its pattern not matching `cli.ts host --apply`. (It cannot fail on a pattern that matches the preflight's own shell: macOS pgrep skips its own ancestors, so the `[-]-apply` spelling is only a guard for hosts where it does not.)
    await withHome(async (home) => {
      expect(await sh(home, preflightCmd(A))).toContain("PRE apply=idle");
      const live = Bun.spawn(["/bin/sh", "-c", "sleep 20; :", "x/src/cli.ts", "host", "--apply"], { stdout: "ignore", stderr: "ignore" });
      try {
        await Bun.sleep(200);
        expect(await sh(home, preflightCmd(A))).toContain("PRE apply=live");
      } finally {
        live.kill();
      }
    });
  });
});
