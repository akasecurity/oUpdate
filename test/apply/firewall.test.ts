// The firewall-allow step, its config and the grant for its root helper (src/apply/firewall.ts).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseApplyConfig } from "../../src/apply/config.ts";
import type { Exec } from "../../src/apply/exec.ts";
import { firewallAllow, FW_HELPER, grantFiles, parseFirewallAllow, renderGrant, type FirewallAllow } from "../../src/apply/firewall.ts";
import { PhaseTimeout } from "../../src/apply/run-ctx.ts";
import { MAS_NOT_CHECKED } from "../../src/apply/summary-text.ts";
import { firewallGrantMain } from "../../src/host/cli.ts";
import { renderDigest } from "../../src/host/digest.ts";

const TS: FirewallAllow = { name: "tailscale", formula: "tailscale", bin: "bin/tailscaled", signature: "adhoc" };
const HELPER_PATH = join(import.meta.dir, "..", "..", "scripts", "fw-allow");

/** The edge only: each argv goes in `calls`; `rc` answers by the joined argv, 0 by default. */
function edge(rc: Record<string, number | Error | (number | Error)[]>, out: Record<string, string> = {}, files: string[] = [FW_HELPER]) {
  const calls: string[][] = [];
  const exec: Exec = async (argv) => {
    calls.push(argv);
    const k = argv.join(" ");
    const a = rc[k] ?? 0;
    const r = Array.isArray(a) ? (a.length > 1 ? a.shift()! : a[0]!) : a; // a list answers one rc per call, the last repeating
    if (r instanceof Error) throw r;
    return { rc: r, out: out[k] ?? "", err: "" };
  };
  return { calls, env: { exec, exists: async (p: string) => files.includes(p), platform: "darwin" } };
}
const CHECK = `${FW_HELPER} tailscale --check`;
const ADD = `sudo -n ${FW_HELPER} tailscale`;
const STALE = `sudo -n ${FW_HELPER} tailscale --remove-stale`;
const run = (e: ReturnType<typeof edge>, entries: FirewallAllow[] = [TS], dryRun = false) => {
  const log: string[] = [];
  return firewallAllow(e.env, entries, { dryRun, log }).then((parts) => ({ parts, log }));
};

describe("firewallAllow step", () => {
  test("no entries: off, nothing run", async () => {
    // Fails on: `if (!entries.length ...) return []` in firewallAllow; flip it and the helper-exists check runs and a skip line comes back.
    const e = edge({}, {}, []);
    const asked: string[] = [];
    const exists = e.env.exists;
    e.env.exists = async (p) => (asked.push(p), exists(p));
    expect((await run(e, [])).parts).toEqual([]);
    expect(asked).toEqual([]);
    expect(e.calls).toEqual([]);
  });
  test("not macOS: nothing run", async () => {
    // Fails on: `env.platform !== "darwin"` in firewallAllow.
    const e = edge({});
    e.env.platform = "linux";
    expect((await run(e)).parts).toEqual([]);
    expect(e.calls).toEqual([]);
  });
  test("rc 3 runs the add, then remove-stale, in that order, and reports allowed now", async () => {
    // Fails on: the order of the two `sudo(...)` calls after `check.rc === 3` in firewallAllow.
    const e = edge({ [CHECK]: [3, 0] });
    const r = await run(e);
    expect(e.calls).toEqual([[FW_HELPER, "tailscale", "--check"], ["sudo", "-n", FW_HELPER, "tailscale"], ["sudo", "-n", FW_HELPER, "tailscale", "--remove-stale"], [FW_HELPER, "tailscale", "--check"]]);
    expect(r.parts).toEqual(["firewall-allow: tailscale allowed now"]);
  });
  test("a PhaseTimeout from the check, the add or the read-back after it stops the step: no later entry runs sudo", async () => {
    // Fails on: the `instanceof PhaseTimeout` rethrow in firewallAllow's check catch, in sudo() and in check1() (the read-back is the third case).
    const two = [TS, { ...TS, name: "other", formula: "other", bin: "bin/other" }];
    const cases: Record<string, number | Error | (number | Error)[]>[] = [{ [CHECK]: new PhaseTimeout() }, { [CHECK]: 3, [ADD]: new PhaseTimeout() }, { [CHECK]: [3, new PhaseTimeout()] }];
    for (const rc of cases) {
      const e = edge(rc);
      let err: unknown;
      try {
        await firewallAllow(e.env, two, { dryRun: false, log: [] });
      } catch (x) {
        err = x;
      }
      expect(err).toBeInstanceOf(PhaseTimeout);
      expect(e.calls.some((c) => c.join(" ").includes("other"))).toBe(false);
    }
  });
  test("rc 0 (allowed) and rc 4 (firewall off) run nothing but the check, and are logged", async () => {
    // Fails on: `check.rc === 0` / `check.rc === 4` branches: any other rc would fall to the sudo path or FAILED.
    for (const [rc, said] of [[0, "allowed"], [4, "the firewall is off"]] as const) {
      const e = edge({ [CHECK]: rc });
      const r = await run(e);
      expect(e.calls).toEqual([[FW_HELPER, "tailscale", "--check"]]);
      expect(r.parts).toEqual([]);
      expect(r.log.some((l) => l.includes(`tailscale: ${said}`))).toBe(true);
    }
  });
  test("rc 2 is reported refused with its message and never retried or run through sudo", async () => {
    // Fails on: the `check.rc === 2` branch in firewallAllow (without it rc 2 would be "check exited 2" FAILED).
    const e = edge({ [CHECK]: 2 }, {});
    const exec = e.env.exec;
    e.env.exec = async (argv, o) => (argv.join(" ") === CHECK ? { rc: 2, out: "", err: "fw-allow: not under /x; (bad)\n" } : exec(argv, o));
    const r = await run(e);
    expect(r.parts).toEqual(["firewall-allow: tailscale refused: not under /x, ,bad,"]);
    expect(e.calls.some((c) => c[0] === "sudo")).toBe(false);
  });
  test("a sudo failure is reported FAILED to allow, and remove-stale is not run after it", async () => {
    // Fails on: `if (add !== 0)` in firewallAllow.
    const e = edge({ [CHECK]: 3, [ADD]: 1 });
    const r = await run(e);
    expect(r.parts).toEqual(["firewall-allow: FAILED to allow tailscale"]);
    expect(e.calls.map((c) => c.join(" "))).toEqual([CHECK, ADD]);
  });
  test("a thrown sudo and an unexpected check rc are FAILED, never dropped", async () => {
    // Fails on: the `catch` in sudo() and the `check.rc !== 3` branch in firewallAllow.
    expect((await run(edge({ [CHECK]: 3, [ADD]: new Error("boom") }))).parts).toEqual(["firewall-allow: FAILED to allow tailscale"]);
    expect((await run(edge({ [CHECK]: 7 }))).parts).toEqual(["firewall-allow: FAILED to allow tailscale"]);
    expect((await run(edge({ [CHECK]: new Error("spawn") }))).parts).toEqual(["firewall-allow: FAILED to allow tailscale"]);
  });
  test("a failed remove-stale after a good add is reported as its own failure", async () => {
    // Fails on: `if (stale !== 0)` in firewallAllow.
    const r = await run(edge({ [CHECK]: 3, [STALE]: 1 }));
    expect(r.parts).toEqual(["firewall-allow: FAILED to remove stale entries of tailscale"]);
  });
  test("an add that exits 0 but is not allowed on read-back is reported not confirmed, never as allowed now", async () => {
    // Fails on: the `back !== 0 && back !== 4` read-back in firewallAllow (the helper's listing is a pipe without pipefail).
    const r = await run(edge({ [CHECK]: 3 }));
    expect(r.parts).toEqual(["firewall-allow: tailscale NOT confirmed allowed after the add"]);
    expect((await run(edge({ [CHECK]: [3, 4] }))).parts).toEqual(["firewall-allow: tailscale allowed now"]);
  });
  test("a missing helper skips with one line that names oupdate firewall-grant", async () => {
    // Fails on: `env.exists(FW_HELPER)` in firewallAllow.
    const e = edge({}, {}, []);
    const r = await run(e);
    expect(e.calls).toEqual([]);
    expect(r.parts).toEqual([`firewall-allow: skipped, no helper installed at ${FW_HELPER} (run \`oupdate firewall-grant\` for the files to install)`]);
  });
  test("a dry run checks, says the two sudo lines it would run, and runs no sudo", async () => {
    // Fails on: the `o.dryRun` branch in firewallAllow (without it the sudo path runs).
    const e = edge({ [CHECK]: 3 });
    const r = await run(e, [TS], true);
    expect(e.calls.map((c) => c.join(" "))).toEqual([CHECK]);
    expect(r.log.filter((l) => l.includes("would run"))).toEqual([`  DRY RUN - would run: ${ADD}`, `  DRY RUN - would run: ${STALE}`]);
    expect(r.parts).toEqual([]);
  });
  test("each entry is checked on its own, in config order", async () => {
    // Fails on: the `for (const e of entries)` loop in firewallAllow.
    const two: FirewallAllow[] = [TS, { name: "other", path: "/Applications/Other.app/Contents/MacOS/other", signature: "devid:ABCDE12345" }];
    const e = edge({ [CHECK]: [3, 0] });
    await run(e, two);
    expect(e.calls.map((c) => c.join(" "))).toEqual([CHECK, ADD, STALE, CHECK, `${FW_HELPER} other --check`]);
  });
});

describe("firewallAllow in the digest", () => {
  test("the summary parts are read as notes and waiting items, none left unrecognized", () => {
    // Fails on: the firewall-allow rules in digest.ts PARTS (a part no rule matches is shown as "unrecognized").
    const log = ["=== h summary ===", "  brew: firewall-allow: tailscale allowed now; firewall-allow: x refused: not under /y; firewall-allow: FAILED to allow z; firewall-allow: w NOT confirmed allowed after the add", "  npm:  nothing to update", `  mas:  ${MAS_NOT_CHECKED}`].join("\n");
    const text = renderDigest({ host: "h", date: "2026-01-01", log });
    expect(text).toContain("tailscale allowed through the application firewall");
    expect(text).toContain("x: the firewall helper refused it (not under /y)");
    expect(text).toContain("z: the firewall step failed to allow");
    expect(text).toContain("w: the firewall add was not confirmed");
    expect(text).not.toContain("unrecognized");
  });
});

describe("firewallAllow config", () => {
  const cfg = (v: unknown) => parseApplyConfig(JSON.stringify({ apply: { stateDir: "/s", firewallAllow: v } }), "h");
  test("default is off", () => {
    // Fails on: `parseFirewallAllow` returning [] for undefined.
    expect(parseApplyConfig(JSON.stringify({ apply: { stateDir: "/s" } }), "h").firewallAllow).toEqual([]);
  });
  test("a valid formula entry and a valid path entry parse as given", () => {
    expect(cfg([TS, { name: "app", path: "/Applications/App.app/Contents/MacOS/app", signature: "devid:ABCDE12345" }]).firewallAllow).toEqual([
      TS, { name: "app", path: "/Applications/App.app/Contents/MacOS/app", signature: "devid:ABCDE12345" },
    ]);
  });
  const bad: [string, unknown, RegExp][] = [
    ["bad name", [{ ...TS, name: "a b" }], /firewallAllow\[0\]\.name "a b"/],
    ["a name with ..", [{ ...TS, name: "a..b" }], /\.name "a\.\.b"/],
    ["duplicate name", [TS, { ...TS }], /firewallAllow\[1\]\.name tailscale is listed twice/],
    ["neither resolver", [{ name: "x", signature: "adhoc" }], /firewallAllow\[0\] x: needs formula and bin, or path/],
    ["formula without bin", [{ name: "x", formula: "f", signature: "adhoc" }], /needs formula and bin, or path/],
    ["both resolvers", [{ name: "x", formula: "f", bin: "bin/f", path: "/a/b/c", signature: "adhoc" }], /not both/],
    ["bad signature", [{ ...TS, signature: "devid:abc" }], /\.signature must be "adhoc" or "devid:/],
    ["missing signature", [{ name: "x", path: "/a/b/c" }], /\.signature must be/],
    ["relative path", [{ name: "x", path: "bin/x", signature: "adhoc" }], /\.path "bin\/x" must be an absolute path/],
    ["path too shallow", [{ name: "x", path: "/usr/x", signature: "adhoc" }], /two directories deep/],
    ["dotdot in bin", [{ ...TS, bin: "../x" }], /\.bin "\.\.\/x"/],
    ["unknown key", [{ ...TS, extra: 1 }], /unknown key extra/],
    ["not an array", { name: "x" }, /must be an array/],
  ];
  for (const [what, v, re] of bad) {
    test(`${what} is a config error naming the entry`, () => {
      // Fails on: the matching check in parseFirewallAllow (each case removes exactly one).
      expect(() => cfg(v)).toThrow(re);
    });
  }
});

describe("firewall-grant", () => {
  // The reference grant for one entry, formula tailscale, bin bin/tailscaled, adhoc, user fwuser, prefix /opt/homebrew.
  const helper = readFileSync(HELPER_PATH, "utf8");
  const files = () => grantFiles([TS], { user: "fwuser", prefix: "/opt/homebrew", helper });
  test("reproduces the reference conf, sudoers and script byte for byte", () => {
    // Fails on: the conf line, sudoers line or script template in grantFiles; flip any character and its sha moves.
    const f = files();
    expect(f.map((x) => x.sha256)).toEqual([
      "5f100bc6340399dba6ce173c789b8356ca2ed581c7c301167e70d0039aef16e2",
      "d596c22e3edc80c75c248cf9e6a3c2f4c2d2ac9589e0c2829bfd1e4ba4d764cb",
      "6ab7bf738f7d1c8c58d6a1fd64c60b30fae166db0e9005b67d2159aae5b6bfef",
      "a4605b55020e52d4a09e75217bb995ddb28a9dce0bbf844b4d49bb071ba71cfb",
    ]);
    expect(f[0]!.text).toBe("tailscale|/opt/homebrew/opt/tailscale/bin/tailscaled|/opt/homebrew/Cellar/tailscale|adhoc\n");
    expect(f[2]!.text).toBe(`fwuser ALL=(root) NOPASSWD: ${FW_HELPER} tailscale, ${FW_HELPER} tailscale --remove-stale\n`);
  });
  test("the second-to-last line of the script (the grant move is last) accepts rc 4 (firewall off) and still fails on rc 3", () => {
    // Fails on: the per-entry check line in grantFiles.
    const lines = files()[3]!.text.trimEnd().split("\n");
    expect(lines[lines.length - 2]).toBe("\$H tailscale --check || [ \$? = 4 ]");
  });
  const opts = { user: "fwuser", prefix: "/opt/homebrew", helper };
  test("the script stays within the caps; one entry fits, and a fixture over only the line cap is refused", () => {
    // Fails on: the `lines > SCRIPT_MAX_LINES` half of the size check in grantFiles (three short names: 20 lines, under the byte cap).
    const s = files()[3]!.text;
    expect(s.split("\n").length - 1).toBeLessThanOrEqual(18);
    expect(Buffer.byteLength(s)).toBeLessThanOrEqual(700);
    const three = ["a", "b", "c"].map((name) => ({ ...TS, name }));
    expect(() => grantFiles(three, opts)).toThrow(/make an install script of 20 lines and 6\d\d bytes; the grant takes at most 18 lines and 700 bytes/);
  });
  test("a fixture over only the byte cap is refused", () => {
    // Fails on: the `Buffer.byteLength(script) > SCRIPT_MAX_BYTES` half of the size check in grantFiles (one entry with a long name: 14 lines).
    expect(() => grantFiles([{ ...TS, name: "n".repeat(70) }], opts)).toThrow(/install script of 14 lines and 7\d\d bytes/);
  });
  test("the script checks root ownership of the files and their directory before the hash, and sets the modes", () => {
    // Fails on: the find line (and its place before the hash line) of the script template in grantFiles.
    const lines = files()[3]!.text.split("\n");
    const find = lines.findIndex((l) => l.includes("/usr/bin/find -L $C $H $N /usr/local/sbin -maxdepth 0 -user root ! -perm -g+w ! -perm -o+w"));
    const hash = lines.findIndex((l) => l.includes("/usr/bin/shasum -a 256 $C $H $N"));
    expect(find).toBeGreaterThan(-1);
    expect(find).toBeLessThan(hash);
    expect(lines[find]).toContain("-eq 4");
    expect(lines).toContain("/bin/chmod 755 $H $C");
  });
  test("the sudoers grant is moved into place last, after the helper has run for every entry", () => {
    // Fails on: the position of the `/bin/mv $N` line in the script template in grantFiles.
    const two = grantFiles(["a", "b"].map((name) => ({ ...TS, name })), opts)[3]!.text.split("\n").filter(Boolean);
    const mv = two.findIndex((l) => l.startsWith("/bin/mv $N "));
    expect(mv).toBe(two.length - 1);
    expect(two.findIndex((l) => l.startsWith("$H b "))).toBeLessThan(mv);
  });
  test("a user that is not one plain account name is refused, ALL included", () => {
    // Fails on: the `o.user === "ALL"` and USER pattern checks in grantFiles.
    for (const user of ["ALL", "ADMINS", "Admin", "%admin", "a b", "u,v", "u\nALL", "", "!u"]) {
      expect(() => grantFiles([TS], { ...opts, user })).toThrow(/must be one account name/);
    }
  });
  test("a brew prefix with | or a newline or .. is refused, since it would change the config lines", () => {
    // Fails on: checkPrefix in grantFiles (a `|` in the prefix adds a field to the conf line).
    for (const prefix of ["/opt/a|b", "/opt/a\nb", "/opt/../x", "opt/x", "/opt/ x"]) {
      expect(() => grantFiles([TS], { ...opts, prefix })).toThrow(/brew prefix/);
    }
  });
  test("a path entry's root is its app bundle, and one sudoers line is made per entry", () => {
    // Fails on: pathRoot's `.app` search in firewall.ts.
    const f = grantFiles([{ name: "app", path: "/Applications/App.app/Contents/MacOS/app", signature: "devid:ABCDE12345" }, { name: "d", path: "/usr/local/bin/d", signature: "adhoc" }], { user: "u", prefix: "/opt/homebrew", helper });
    expect(f[0]!.text).toBe("app|/Applications/App.app/Contents/MacOS/app|/Applications/App.app|devid:ABCDE12345\nd|/usr/local/bin/d|/usr/local/bin|adhoc\n");
    expect(f[2]!.text.split("\n").filter(Boolean)).toEqual([
      `u ALL=(root) NOPASSWD: ${FW_HELPER} app, ${FW_HELPER} app --remove-stale`,
      `u ALL=(root) NOPASSWD: ${FW_HELPER} d, ${FW_HELPER} d --remove-stale`,
    ]);
  });
  test("the command reads the config and the live prefix and prints the files, writing nothing", async () => {
    // Fails on: brewPrefix's use of `brew --prefix` in firewallGrantMain (a fixed prefix would change the conf line).
    const cfgPath = `/tmp/oupdate-fwgrant-${process.pid}.json`;
    await Bun.write(cfgPath, JSON.stringify({ apply: { stateDir: "/s", brew: "/b/brew", firewallAllow: [TS] } }));
    try {
      const calls: string[][] = [];
      let printed = "";
      const exec: Exec = async (argv) => (calls.push(argv), { rc: 0, out: "/opt/homebrew\n", err: "" });
      const rc = await firewallGrantMain(["--config", cfgPath, "--user", "fwuser"], { exec, platform: "darwin", out: (t) => (printed = t), helperPath: HELPER_PATH });
      expect(rc).toBe(0);
      expect(calls).toEqual([["/b/brew", "--prefix"]]);
      expect(printed).toBe(renderGrant(files()));
    } finally {
      await Bun.file(cfgPath).delete();
    }
  });
});

describe("parseFirewallAllow", () => {
  test("a formula with @ is refused (the helper refuses it); letters, digits, dots and dashes pass", () => {
    // Fails on: the SAFE pattern: adding @ to it lets openssl@3 through, dropping . or - refuses python-3.12.
    expect(() => parseFirewallAllow([{ ...TS, formula: "openssl@3" }], "w")).toThrow(/w\[0\]\.formula "openssl@3"/);
    expect(parseFirewallAllow([{ ...TS, formula: "python-3.12" }], "w")[0]!.formula).toBe("python-3.12");
  });
  test("a formula name with a slash is refused: the helper takes a bare formula", () => {
    // Fails on: the `formula!.includes("/")` check in parseFirewallAllow.
    expect(() => parseFirewallAllow([{ ...TS, formula: "tap/tailscale" }], "w")).toThrow(/bare formula name/);
  });
});
