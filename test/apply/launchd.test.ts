// `oupdate host --launchd-plist`: prints the LaunchDaemon that schedules `oupdate host --apply`.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseHostCommand } from "../../src/host/cli.ts";
import { launchdPlist, parseLaunchdArgs, type LaunchdArgs } from "../../src/host/launchd.ts";

const tree = resolve(import.meta.dir, "../..");
// The fixtures (a fake bun, app trees) live under the home directory, not the checkout: a checkout under a temp dir (a gate clone in /tmp) would make the
// real bun path a "temporary path", which the parser refuses, and every row that runs the real checks would fail for that and nothing else.
const root = mkdtempSync(join(homedir(), ".tmp-launchd-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
function config(apply: Record<string, unknown>) {
  const dir = join(root, `c${++n}`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ apply: { stateDir: "/var/lib/oupdate", ...apply } }));
  return path;
}

const base = ["--label", "org.example.oupdate-apply", "--user", "svc", "--at", "03:30", "--home", "/var/svc", "--bun", "/opt/bun/bin/bun", "--app", "/srv/oupdate", "--stdout", "/var/log/oupdate/launchd-oupdate.log"];
// The paths above are not on this machine: the file checks are answered true, except in the tests that are about them.
const THERE = { executable: () => true, isFile: () => true };
const parse = (argv: string[], deps?: Parameters<typeof parseLaunchdArgs>[1]) => parseLaunchdArgs(argv, { ...THERE, ...deps });
const editors = (b: string[]) => ({
  without: (flag: string) => {
    const i = b.indexOf(flag);
    return [...b.slice(0, i), ...b.slice(i + 2)];
  },
  swap: (flag: string, v: string) => b.map((a, i) => (b[i - 1] === flag ? v : a)),
});
const { without, swap } = editors(base);
// The same command line over files that exist, for the tests that run the real checks.
const realBun = join(root, "bin", "bun");
mkdirSync(join(root, "bin"), { recursive: true });
writeFileSync(realBun, "#!/bin/sh\n");
chmodSync(realBun, 0o755);
const realBase = base.map((a, i) => (base[i - 1] === "--bun" ? realBun : base[i - 1] === "--app" ? tree : a));

describe("parseLaunchdArgs", () => {
  test("the fixture bun is not under a temp dir, wherever the checkout is", () => {
    // Fails on: the fixture root under the checkout or os.tmpdir() (above): moved under /tmp, the rows that run the real checks hit the temporary-path rule instead of their own.
    expect(parse(realBase)).toMatchObject({ bun: realBun });
  });
  test("the full form", () => {
    expect(parse(base)).toEqual({
      label: "org.example.oupdate-apply", user: "svc", hour: 3, minute: 30, home: "/var/svc",
      bun: "/opt/bun/bin/bun", app: "/srv/oupdate", stdout: "/var/log/oupdate/launchd-oupdate.log", path: [],
    });
  });
  test("missing label, user or time is an error", () => {
    expect(() => parse(without("--label"))).toThrow(/--label/);
    expect(() => parse(without("--user"))).toThrow(/--user/);
    expect(() => parse(without("--at"))).toThrow(/--at/);
  });
  test("--at takes HH:MM from 00:00 to 23:59", () => {
    expect(parse(swap("--at", "00:00"))).toMatchObject({ hour: 0, minute: 0 });
    expect(parse(swap("--at", "23:59"))).toMatchObject({ hour: 23, minute: 59 });
    for (const bad of ["24:00", "23:60", "3:30", "03:3", "0330", "ab:cd", "-1:00", "03:30:00", ""]) expect(() => parse(swap("--at", bad))).toThrow(/--at/);
  });
  test("paths must be absolute", () => {
    for (const f of ["--bun", "--app", "--home", "--stdout"]) expect(() => parse(swap(f, "rel/path"))).toThrow(new RegExp(`${f} must be an absolute path`));
    expect(() => parse([...base, "--config", "config.json"])).toThrow(/--config must be an absolute path/);
  });
  test("a stdout file named 2*.log is refused: a log reader takes the newest 2*.log", () => {
    expect(() => parse(swap("--stdout", "/var/log/oupdate/20261022.log"))).toThrow(/starts with 2/);
    expect(() => parse(swap("--stdout", "/var/log/oupdate/2.txt"))).toThrow(/starts with 2/);
    expect(parse(swap("--stdout", "/var/log/2026/launchd.log")).stdout).toBe("/var/log/2026/launchd.log");
  });
  test("a flag without a value, an unknown flag, or a control character is an error", () => {
    expect(() => parse(["--label"])).toThrow(/--label needs a value/);
    expect(() => parse(["--label", "--user", "svc"])).toThrow(/--label needs a value/);
    expect(() => parse([...base, "--bogus"])).toThrow(/unknown flag --bogus/);
    expect(() => parse(swap("--label", "a\u0001b"))).toThrow(/control character/);
  });
  test("bun defaults to the bun on PATH, unresolved; app to this tree", () => {
    // Mutant caught (launchd review 1): the default was process.execPath, the resolved Cellar path.
    const a = parse(without("--bun").filter((_, i, l) => !(l[i] === "--app" || l[i - 1] === "--app")), { which: () => "/opt/pkg/bin/bun" });
    expect(a.bun).toBe("/opt/pkg/bin/bun");
    expect(a.app).toBe(tree);
    expect(() => parse(without("--bun"), { which: () => null })).toThrow(/no bun on PATH: pass --bun/);
  });
  test("a bun under a Cellar is refused, given or default: brew cleanup deletes that dir after an upgrade", () => {
    // Mutant caught (launchd review 1): any absolute --bun was taken, a Cellar keg path included.
    expect(() => parse(swap("--bun", "/opt/homebrew/Cellar/bun/1.4.3/bin/bun"))).toThrow(/Cellar.*--bun \/opt\/homebrew\/bin\/bun/);
    expect(() => parse(without("--bun"), { which: () => "/usr/local/Cellar/bun/1.4.3/bin/bun" })).toThrow(/Cellar.*--bun \/usr\/local\/bin\/bun/);
    expect(parse(swap("--bun", "/opt/Cellarish/bin/bun")).bun).toBe("/opt/Cellarish/bin/bun");
  });
  test("a bun in a temp dir or a bun-node- shim dir is refused, given or default: gone at reboot or the next upgrade", () => {
    // Mutant caught (launchd re-review 1): under `bun run --bun` the found bun was
    // /private/tmp/bun-node-<rev>/bun, a temp link, and it went into the plist.
    for (const p of ["/tmp/x/bun", "/private/tmp/x/bun", "/var/folders/ab/T/bun", "/private/var/folders/ab/T/bun", "/opt/bun-node-26aa4e1a9/bun"]) {
      expect(() => parse(swap("--bun", p))).toThrow(/temporary.*--bun/);
      expect(() => parse(without("--bun"), { which: () => p })).toThrow(/temporary.*--bun/);
    }
    expect(parse(swap("--bun", "/opt/tmp/bin/bun")).bun).toBe("/opt/tmp/bin/bun");
  });
  test("a default bun under the invoker's home is refused for another user: require --bun", () => {
    // Mutant caught (launchd re-review 1): another user's job was given a bun it cannot traverse to.
    const invoker = { username: "me", homedir: "/srv/people/me" };
    const which = () => "/srv/people/me/.bun/bin/bun";
    expect(() => parse(without("--bun"), { which, invoker })).toThrow(/under the home of me.*svc.*--bun/);
    const mine = parse(without("--bun").map((a, i, l) => (l[i - 1] === "--user" ? "me" : a)), { which, invoker });
    expect(mine.bun).toBe("/srv/people/me/.bun/bin/bun");
    expect(parse(swap("--bun", "/srv/people/me/.bun/bin/bun"), { invoker }).bun).toBe("/srv/people/me/.bun/bin/bun");
    expect(parse(without("--bun"), { which: () => "/srv/people/meow/bin/bun", invoker }).bun).toBe("/srv/people/meow/bin/bun");
  });
  test("a config brew or npm dir with \":\" is refused: it would split PATH", () => {
    // Mutant caught (launchd re-review 2): only --path was checked for ":".
    expect(() => parse([...base, "--config", config({ brew: "/opt/a:b/brew" })])).toThrow(/apply\.brew.*":"/);
    expect(() => parse([...base, "--config", config({ npm: "/opt/a:b/npm" })])).toThrow(/apply\.npm.*":"/);
  });
  test("a config that cannot be read says why it is read and that --path can stand in", () => {
    // Mutant caught (launchd re-review 4): "cannot read config F" alone, with --stdout given.
    expect(() => parse([...base, "--config", join(root, "missing.json")])).toThrow(/cannot read config .*brew and npm dirs.*--path/);
    expect(() => parse([...base, "--config", config({ bogus: 1 })])).toThrow(/unknown key bogus.*brew and npm dirs.*--path/);
  });
  test("--label takes reverse-DNS characters only: it becomes the file name", () => {
    // Mutant caught (launchd review 6): any non-empty label was taken.
    for (const bad of ["org/example", "org example", "a&b", "org.example_x", "../x"]) expect(() => parse(swap("--label", bad))).toThrow(/--label/);
    expect(parse(swap("--label", "Org.Example-2.apply")).label).toBe("Org.Example-2.apply");
  });
  test("PATH gets the config's absolute brew and npm dirs and each --path, deduped", () => {
    // Mutant caught (launchd review 2): PATH was bun's dir and the system dirs only, so npm's
    // `#!/usr/bin/env node` failed when node was not beside bun.
    const c = config({ brew: "/opt/homebrew/bin/brew", npm: "/opt/node/bin/npm" });
    const a = parse([...base, "--config", c, "--path", "/opt/extra/bin", "--path", "/opt/node/bin"]);
    expect(a.path).toEqual(["/opt/homebrew/bin", "/opt/node/bin", "/opt/extra/bin"]);
    expect(parse([...base, "--config", config({ brew: "brew", npm: null })]).path).toEqual([]);
    expect(() => parse([...base, "--path", "rel/bin"])).toThrow(/--path must be an absolute path/);
    expect(() => parse([...base, "--path", "/a:/b"])).toThrow(/--path.*:/);
  });
  test("HOME is required for another user, derived for the user running it", () => {
    expect(() => parse(without("--home"))).toThrow(/--home/);
    const me = userInfo();
    expect(parse([...without("--home").map((a, i, l) => (l[i - 1] === "--user" ? me.username : a))]).home).toBe(me.homedir);
  });
  test("stdout defaults beside the config's logFile, else is required", () => {
    const c = config({ logFile: "/var/log/oupdate/{date}.log" });
    expect(parse([...without("--stdout"), "--config", c])).toMatchObject({ config: c, stdout: "/var/log/oupdate/launchd-oupdate.log" });
    expect(() => parse([...without("--stdout"), "--config", config({})])).toThrow(/--stdout/);
    expect(() => parse(without("--stdout"))).toThrow(/--stdout/);
    expect(() => parse([...without("--stdout"), "--config", config({ logFile: "/var/log/{date}/run.log" })])).toThrow(/--stdout/);
    expect(() => parse([...without("--stdout"), "--config", join(root, "missing.json")])).toThrow(/cannot read config/);
  });
});

describe("parseHostCommand", () => {
  test("--launchd-plist is its own mode", () => {
    expect(parseHostCommand(["--launchd-plist", ...realBase])).toEqual({ mode: "launchd", args: parse(realBase) });
    expect(() => parseHostCommand(["--launchd-plist", "--apply", ...base])).toThrow(/one of/);
    expect(() => parseHostCommand(["--launchd-plist", "--dry-run", ...base])).toThrow(/unknown flag --dry-run/);
  });
});

const args: LaunchdArgs = parse(base);

describe("launchdPlist", () => {
  test("keys and values", () => {
    const p = launchdPlist(args);
    expect(p.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist')).toBe(true);
    expect(p).toContain("<key>Label</key>\n  <string>org.example.oupdate-apply</string>");
    expect(p).toContain("<key>UserName</key>\n  <string>svc</string>");
    expect(p).toContain("<key>GroupName</key>\n  <string>staff</string>");
    expect(p).toContain("<key>RunAtLoad</key>\n  <false/>");
    expect(p).toContain("<key>StartCalendarInterval</key>\n  <dict>\n    <key>Hour</key>\n    <integer>3</integer>\n    <key>Minute</key>\n    <integer>30</integer>\n  </dict>");
    expect(p).toContain(
      "<key>ProgramArguments</key>\n  <array>\n    <string>/bin/sh</string>\n    <string>-c</string>\n    <string>exec &quot;$0&quot; &quot;$@&quot;</string>\n    <string>/opt/bun/bin/bun</string>\n    <string>/srv/oupdate/src/cli.ts</string>\n    <string>host</string>\n    <string>--apply</string>\n  </array>",
    );
    expect(p).toContain("<key>HOME</key>\n    <string>/var/svc</string>");
    expect(p).toContain("<key>PATH</key>\n    <string>/opt/bun/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>");
    expect(p).toContain("<key>StandardOutPath</key>\n  <string>/var/log/oupdate/launchd-oupdate.log</string>");
    expect(p).toContain("<key>StandardErrorPath</key>\n  <string>/var/log/oupdate/launchd-oupdate.log</string>");
    expect(p).not.toContain("KeepAlive");
    expect(p).not.toContain("AbandonProcessGroup");
  });
  test("--config is passed through", () => {
    const p = launchdPlist({ ...args, config: "/etc/oupdate/config.json" });
    expect(p).toContain("<string>--apply</string>\n    <string>--config</string>\n    <string>/etc/oupdate/config.json</string>\n  </array>");
  });
  test("PATH is bun's dir, the extra dirs, then the system dirs", () => {
    expect(launchdPlist({ ...args, path: ["/opt/homebrew/bin", "/opt/node/bin", "/usr/bin"] })).toContain(
      "<string>/opt/bun/bin:/opt/homebrew/bin:/opt/node/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>",
    );
  });
  test("a bun in a system dir is not listed twice in PATH", () => {
    expect(launchdPlist({ ...args, bun: "/usr/bin/bun" })).toContain("<string>/usr/bin:/bin:/usr/sbin:/sbin</string>");
  });
  test("every string is XML-escaped", () => {
    const p = launchdPlist({ ...args, user: `a&b<c>"d'e`, app: "/srv/a&b", home: "/var/h<'>" });
    expect(p).toContain("<string>a&amp;b&lt;c&gt;&quot;d&apos;e</string>");
    expect(p).toContain("<string>/srv/a&amp;b/src/cli.ts</string>");
    expect(p).toContain("<string>/var/h&lt;&apos;&gt;</string>");
    expect(p).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;)/);
  });
});

describe.if(process.platform === "darwin")("plutil", () => {
  const lint = (text: string) => {
    const f = join(root, `p${++n}.plist`);
    writeFileSync(f, text);
    const l = Bun.spawnSync(["plutil", "-lint", f]);
    const j = Bun.spawnSync(["plutil", "-convert", "json", "-o", "-", f]);
    return { rc: l.exitCode, json: j.exitCode === 0 ? JSON.parse(j.stdout.toString()) : undefined };
  };
  test("the plist passes plutil -lint and reads back as given", () => {
    const r = lint(launchdPlist({ ...args, config: "/etc/oupdate/config.json" }));
    expect(r.rc).toBe(0);
    expect(r.json).toEqual({
      Label: "org.example.oupdate-apply",
      UserName: "svc",
      GroupName: "staff",
      RunAtLoad: false,
      StartCalendarInterval: { Hour: 3, Minute: 30 },
      ProgramArguments: ["/bin/sh", "-c", 'exec "$0" "$@"', "/opt/bun/bin/bun", "/srv/oupdate/src/cli.ts", "host", "--apply", "--config", "/etc/oupdate/config.json"],
      EnvironmentVariables: { HOME: "/var/svc", PATH: "/opt/bun/bin:/usr/bin:/bin:/usr/sbin:/sbin" },
      StandardOutPath: "/var/log/oupdate/launchd-oupdate.log",
      StandardErrorPath: "/var/log/oupdate/launchd-oupdate.log",
    });
  });
  test("escaped values pass plutil -lint and read back unescaped", () => {
    const r = lint(launchdPlist({ ...args, user: `a&b<c>"d'e`, app: "/srv/a&b" }));
    expect(r.rc).toBe(0);
    expect(r.json.UserName).toBe(`a&b<c>"d'e`);
    expect(r.json.ProgramArguments[4]).toBe("/srv/a&b/src/cli.ts");
  });
});

/** The ProgramArguments of a plist, read back from its text (XML entities undone). */
const argvOf = (plist: string): string[] => {
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)![1]!;
  const un = (s: string) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  return [...block.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => un(m[1]!));
};

describe("the job starts /bin/sh, which hands over to bun by exec", () => {
  test("the exact argv, with and without --config", () => {
    // Fails on: const argv = [SH, "-c", EXEC_SH, a.bun, ...] in launchdPlist (launchd.ts): the job started bun itself, and launchd refused it once after a bun upgrade.
    expect(argvOf(launchdPlist(args))).toEqual(["/bin/sh", "-c", 'exec "$0" "$@"', "/opt/bun/bin/bun", "/srv/oupdate/src/cli.ts", "host", "--apply"]);
    expect(argvOf(launchdPlist({ ...args, config: "/etc/oupdate/config.json" }))).toEqual(["/bin/sh", "-c", 'exec "$0" "$@"', "/opt/bun/bin/bun", "/srv/oupdate/src/cli.ts", "host", "--apply", "--config", "/etc/oupdate/config.json"]);
  });
  const fake = join(root, "fakebun");
  writeFileSync(fake, '#!/bin/sh\ni=0; for a in "$@"; do printf "arg%s=<%s>\\n" "$i" "$a"; i=$((i+1)); done\nprintf "pid=%s\\n" "$$"\n');
  chmodSync(fake, 0o755);
  const weird = `${root}/a b$HOME"q'\`id\`;x`;
  test("values with a space, a dollar sign, a quote and a backtick reach the program unchanged, in their own arguments", async () => {
    const [prog, ...rest] = argvOf(launchdPlist({ ...args, bun: fake, app: weird, config: `${root}/c d$x.json` }));
    const p = Bun.spawn([prog!, ...rest], { stdout: "pipe" });
    const out = await new Response(p.stdout).text();
    // Fails on: the shell text EXEC_SH (launchd.ts): an unquoted $0 or $@ splits at the space and expands the dollar sign.
    expect(out.split("\n").filter((l) => l.startsWith("arg"))).toEqual([
      `arg0=<${weird}/src/cli.ts>`,
      "arg1=<host>",
      "arg2=<--apply>",
      "arg3=<--config>",
      `arg4=<${root}/c d$x.json>`,
    ]);
    // Fails on: the shell text EXEC_SH ending in '"$0" "$@"; exit $?' in place of the exec (launchd.ts): the shell stays the parent and bun runs under another pid. (A bare '"$0" "$@"' as the last command is handed over by sh itself on macOS, so taking out the word exec alone does not turn this red.)
    expect(out).toContain(`pid=${p.pid}\n`);
  });
  test("SIGTERM reaches the program", async () => {
    writeFileSync(fake, '#!/bin/sh\ntrap \'exit 7\' TERM\necho ready\nwhile :; do sleep 0.1; done\n');
    const [prog, ...rest] = argvOf(launchdPlist({ ...args, bun: fake }));
    const p = Bun.spawn([prog!, ...rest], { stdout: "pipe" });
    const reader = p.stdout.getReader();
    let seen = "";
    // A program that never starts ends the stream: the loop stops on done and the test fails on the missing line, it does not wait for ever.
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      seen += new TextDecoder().decode(value);
      if (seen.includes("ready")) break;
    }
    expect(seen).toContain("ready");
    p.kill("SIGTERM");
    // Fails on: the shell text EXEC_SH ending in '"$0" "$@"; exit $?' in place of the exec (launchd.ts): the shell stays the parent, takes the signal, and the program's exit 7 is not the process's own.
    expect(await p.exited).toBe(7);
  });
});

describe("the interpreter and the entry file must exist", () => {
  // Fails on: the executable check in parseLaunchdArgs (launchd.ts): a plist for /opt/homebrew/bin/bun printed on a host with no bun there, installed, and the daemon never ran.
  test("a --bun that does not exist is refused with the reason, real file checks", () => {
    expect(() => parseLaunchdArgs(swap("--bun", "/nonexistent/bin/bun").map((a, i, all) => (all[i - 1] === "--app" ? tree : a)), { invoker: { username: "svc", homedir: "/var/svc" } })).toThrow(
      "--bun /nonexistent/bin/bun does not exist or is not executable: install bun first or pass --bun with the path of an installed bun",
    );
  });
  const real = (argv: string[]) => parseLaunchdArgs(argv, { invoker: { username: "svc", homedir: "/var/svc" } });
  test("a directory, or a file with no execute bit, is not an interpreter", () => {
    const plain = join(root, "bin", "plain");
    writeFileSync(plain, "x");
    chmodSync(plain, 0o644);
    for (const bad of [join(root, "bin"), plain]) expect(() => real(editors(realBase).swap("--bun", bad))).toThrow(/does not exist or is not executable/);
  });
  test("a symlink to an installed executable passes, as launchd follows links; a dangling link does not", () => {
    const link = join(root, "bin", "link-bun");
    symlinkSync(realBun, link);
    expect(real(editors(realBase).swap("--bun", link)).bun).toBe(link);
    const dangling = join(root, "bin", "dangling-bun");
    symlinkSync(join(root, "bin", "gone"), dangling);
    expect(() => real(editors(realBase).swap("--bun", dangling))).toThrow(/does not exist or is not executable/);
  });
  test("a bun the PATH search finds is checked too", () => {
    expect(() => parse(without("--bun"), { which: () => "/opt/bun/bin/bun", executable: () => false })).toThrow(/^the bun on PATH \/opt\/bun\/bin\/bun does not exist or is not executable/);
  });
  // Fails on: the isFile check of <app>/src/cli.ts (launchd.ts): the plist ran a cli.ts that was not there.
  test("an --app with no src/cli.ts is refused", () => {
    expect(() => real(editors(realBase).swap("--app", root))).toThrow(`--app ${root} has no src/cli.ts`);
    expect(real(realBase).app).toBe(tree);
  });
  // Fails on: `realIsFile` (launchd.ts) reduced to "exists": a directory named cli.ts passed.
  test("an --app whose src/cli.ts is a directory is refused", () => {
    const app = join(root, "dirapp");
    mkdirSync(join(app, "src", "cli.ts"), { recursive: true });
    expect(() => real(editors(realBase).swap("--app", app))).toThrow(`--app ${app} has no src/cli.ts`);
  });
  test("the CLI prints nothing and exits 2 for a missing bun", () => {
    const r = Bun.spawnSync(["bun", join(tree, "src/cli.ts"), "host", "--launchd-plist", ...editors(realBase).swap("--bun", "/nonexistent/bin/bun")]);
    expect(r.exitCode).toBe(2);
    expect(r.stdout.toString()).toBe("");
    expect(r.stderr.toString()).toContain("--bun /nonexistent/bin/bun does not exist or is not executable");
  });
});

describe("the CLI", () => {
  const { without, swap } = editors(realBase);
  const cli = (argv: string[]) => {
    const p = Bun.spawnSync(["bun", join(tree, "src/cli.ts"), "host", ...argv]);
    return { rc: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };
  test("prints the plist and writes nothing", () => {
    const c = config({ logFile: join(root, "logs", "{date}.log") });
    const r = cli(["--launchd-plist", ...without("--stdout"), "--config", c]);
    expect(r.rc).toBe(0);
    expect(r.out).toBe(launchdPlist({ ...args, bun: realBun, app: tree, config: c, stdout: join(root, "logs", "launchd-oupdate.log") }));
    expect(existsSync(join(root, "logs"))).toBe(false);
    expect(r.err).toBe("");
  });
  test("a bad argument exits 2 with the reason", () => {
    const r = cli(["--launchd-plist", ...swap("--at", "25:00")]);
    expect(r.rc).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toContain("--at");
  });
  test("bun defaults to the bun on PATH, not the resolved one", () => {
    const r = cli(["--launchd-plist", ...without("--bun")]);
    expect(r.rc).toBe(0);
    const bun = Bun.which("bun")!;
    expect(r.out).toContain(`<string>${bun}</string>`);
    expect(r.out).toContain(`<string>${dirname(bun)}:/usr/bin:/bin:/usr/sbin:/sbin</string>`);
  });
});

describe("the default --app from a Homebrew keg (OUP-634)", () => {
  // The argv of the other tests without --app and its value: the app then comes from where this file lives.
  const noApp = base.filter((_, i) => base[i] !== "--app" && base[i - 1] !== "--app");
  test.each([
    ["/opt/homebrew/Cellar/oupdate/0.2.30/libexec/src/host", "/opt/homebrew/opt/oupdate/libexec"],
    ["/usr/local/Cellar/oupdate/0.2.30/libexec/src/host", "/usr/local/opt/oupdate/libexec"],
    // The Linuxbrew default prefix (the linuxbrew user's home directory) is written under /srv so the repo scan passes: stableKegPath keys on the Cellar segment and keeps any prefix as it is.
    ["/srv/linuxbrew/.linuxbrew/Cellar/oupdate/0.2.31_1/libexec/src/host", "/srv/linuxbrew/.linuxbrew/opt/oupdate/libexec"],
  ])("run from %s the plist names the stable opt path, not the versioned keg", (dir, want) => {
    // Fails on: appRoot() returning the keg path (launchd.ts): a plist made from a brew install dies at the next upgrade and cleanup.
    const a = parse(noApp, { dir });
    expect(a.app).toBe(want);
    expect(launchdPlist(a)).toContain(`<string>${want}/src/cli.ts</string>`);
    expect(launchdPlist(a)).not.toContain("/Cellar/");
  });
  test("an explicit --app that is not a keg path still wins over the keg the command runs from", () => {
    expect(parse(noApp.concat(["--app", "/srv/oupdate"]), { dir: "/opt/homebrew/Cellar/oupdate/0.2.30/libexec/src/host" }).app).toBe("/srv/oupdate");
    expect(parse(noApp.concat(["--app", "/opt/homebrew/opt/oupdate/libexec"]), { dir: "/opt/homebrew/Cellar/oupdate/0.2.30/libexec/src/host" }).app).toBe("/opt/homebrew/opt/oupdate/libexec");
  });
  test("a git clone, not a keg, keeps its own path", () => {
    expect(parse(noApp, { dir: "/srv/oupdate/src/host" }).app).toBe("/srv/oupdate");
    // A directory that only has "Cellar" in its name, or a Cellar with no version level, is not a keg.
    expect(parse(noApp, { dir: "/srv/MyCellar/oupdate/0.2.30/libexec/src/host" }).app).toBe("/srv/MyCellar/oupdate/0.2.30/libexec");
    expect(parse(noApp, { dir: "/opt/homebrew/Cellar/src/host" }).app).toBe("/opt/homebrew/Cellar");
  });
  test("a real keg with its opt link: the stable path is checked against the disk and the plist is made from it", () => {
    const prefix = join(root, "brewprefix");
    const keg = join(prefix, "Cellar", "oupdate", "0.2.30");
    mkdirSync(join(keg, "libexec", "src", "host"), { recursive: true });
    writeFileSync(join(keg, "libexec", "src", "cli.ts"), "");
    mkdirSync(join(prefix, "opt"), { recursive: true });
    symlinkSync("../Cellar/oupdate/0.2.30", join(prefix, "opt", "oupdate"));
    const a = parseLaunchdArgs(noApp, { executable: () => true, dir: join(keg, "libexec", "src", "host") });
    expect(a.app).toBe(join(prefix, "opt", "oupdate", "libexec"));
  });
});

describe("an explicit --app that is a versioned Homebrew keg path is refused with the stable path in the hint (OUP-635)", () => {
  const noApp = base.filter((_, i) => base[i] !== "--app" && base[i - 1] !== "--app");
  test.each([
    ["/opt/homebrew/Cellar/oupdate/0.2.30/libexec", "/opt/homebrew/opt/oupdate/libexec"],
    ["/usr/local/Cellar/oupdate/0.2.30/libexec", "/usr/local/opt/oupdate/libexec"],
    ["/srv/linuxbrew/.linuxbrew/Cellar/oupdate/0.2.31_1/libexec", "/srv/linuxbrew/.linuxbrew/opt/oupdate/libexec"],
  ])("--app %s is refused and the message prints --app %s", (given, want) => {
    // Fails on: the explicit --app being taken as given (launchd.ts): a plist with the versioned keg stops working at the next upgrade and cleanup, as for --bun.
    expect(() => parse(noApp.concat(["--app", given]))).toThrow(`--app ${given} is inside a Homebrew Cellar keg, which brew cleanup deletes after an upgrade: pass --app ${want} (the stable link)`);
  });
  test("the refusal does not fire for a git clone, a path with Cellar only in a name, a Cellar with no version level, the keg root, or a path already under opt", () => {
    for (const ok of ["/srv/oupdate", "/srv/people/x/.oupdate/app", "/srv/MyCellar/oupdate/0.2.30/libexec", "/opt/homebrew/Cellar/oupdate", "/opt/homebrew/Cellar/oupdate/0.2.30", "/opt/Cellarish/app", "/opt/homebrew/opt/oupdate/libexec", "/usr/local/opt/oupdate/libexec"])
      expect(parse(noApp.concat(["--app", ok])).app).toBe(ok);
  });
  test("a clone kept under a folder named exactly Cellar, and a keg whose opt link is missing, are not refused: there is no stable path to give", () => {
    // Fails on: refusing on the path shape alone (launchd.ts): a clone under /srv/people/x/Cellar/work/repos/oupdate was refused with a hint naming a path that does not exist.
    const clone = "/srv/people/x/Cellar/work/repos/oupdate";
    expect(parse(noApp.concat(["--app", clone]), { isFile: (p) => p === `${clone}/src/cli.ts` }).app).toBe(clone);
    const keg = "/opt/homebrew/Cellar/oupdate/0.2.30/libexec";
    expect(parse(noApp.concat(["--app", keg]), { isFile: (p) => p === `${keg}/src/cli.ts` }).app).toBe(keg);
  });
  test("the hint is built from the normalised path, and the refusal comes before the missing-cli.ts check", () => {
    const stable = "/opt/homebrew/opt/oupdate/libexec";
    const here = (p: string) => p === `${stable}/src/cli.ts`;
    expect(() => parse(noApp.concat(["--app", "/opt/homebrew/Cellar/./oupdate/0.2.30/libexec"]), { isFile: here })).toThrow(`pass --app ${stable} (the stable link)`);
    // The keg directory is gone but the opt link is there: the operator is told the stable path, not "has no src/cli.ts".
    expect(() => parse(noApp.concat(["--app", "/opt/homebrew/Cellar/oupdate/0.2.30/libexec"]), { isFile: here })).toThrow(/is inside a Homebrew Cellar keg/);
  });
  test("no --app is not refused: the default comes from the stable path (OUP-634)", () => {
    expect(parse(noApp, { dir: "/opt/homebrew/Cellar/oupdate/0.2.30/libexec/src/host" }).app).toBe("/opt/homebrew/opt/oupdate/libexec");
  });
});

