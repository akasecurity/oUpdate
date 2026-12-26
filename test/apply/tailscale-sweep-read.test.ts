// The Tailscale sweep reader (OUP-507): what it prints for each earlier host, and that no host name, folder or version can change the ssh command it runs.
import { describe, expect, test } from "bun:test";
import type { Exec, ExecResult } from "../../src/apply/exec.ts";
import { parseHostCommand, sweepReadMain } from "../../src/host/cli.ts";
import { parseSweepList, recordName, recordText, readSweep, sweepTurn, turnFor } from "../../src/apply/tailscale-sweep.ts";
import { MAX_HOSTS, shown, recordStatus, sshArgv, sweepReadLines, validHostName, validStateDir, validVersion } from "../../src/apply/tailscale-sweep-read.ts";

const V = "1.80.2";
const STATE = "/var/oupdate";
const rec = (host: string, status: "verified" | "failed" = "verified", version = V) => recordText({ host, version, status, at: "2026-12-14T10:00:00.000Z" });
const res = (o: Partial<ExecResult>): ExecResult => ({ rc: 0, out: "", err: "", ...o });
/** An exec that answers per host (the word before `cat` in the ssh argv) and records every call. */
const fake = (answers: Record<string, ExecResult | "throw">) => {
  const calls: string[][] = [];
  const exec: Exec = async (argv) => {
    calls.push([...argv]);
    const a = answers[argv.at(-3)!];
    if (a === "throw") throw new Error("spawn failed");
    return a ?? res({ rc: 255, err: "ssh: could not resolve" });
  };
  return { exec, calls };
};

describe("the reader's lines", () => {
  test("a verified host and a failed host each get a line; the order given is kept", async () => {
    const { exec } = fake({ "host-a": res({ out: rec("host-a") }), "host-b": res({ out: rec("host-b", "failed") }), "host-c": res({ out: rec("host-c") }) });
    expect(await sweepReadLines(exec, ["host-a", "host-b", "host-c"], STATE, V)).toEqual([`host-a ${V}`, `host-b ${V} failed`, `host-c ${V}`]);
  });
  test("no line for a host whose record is missing, unreadable, another host's, another release, garbage or too big", async () => {
    const { exec } = fake({
      "h-missing": res({ rc: 1, err: "cat: No such file" }),
      "h-copied": res({ out: rec("host-a") }),
      "h-stale": res({ out: rec("h-stale", "verified", "1.78.0") }),
      "h-garbage": res({ out: "{not json" }),
      "h-array": res({ out: "[]" }),
      "h-status": res({ out: JSON.stringify({ host: "h-status", version: V, status: "maybe" }) }),
      "h-big": res({ rc: 125, out: "", truncated: true }),
      "h-ok": res({ out: rec("h-ok") }),
    });
    const hosts = ["h-missing", "h-copied", "h-stale", "h-garbage", "h-array", "h-status", "h-big", "h-ok"];
    expect(await sweepReadLines(exec, hosts, STATE, V)).toEqual([`h-ok ${V}`]);
  });
  test("a host that does not answer (ssh exits 255, times out, or cannot run) gets an unanswered line, in its place in the order", async () => {
    // Fails on: the catch, the timedOut and the 255 test in sweepReadLines (tailscale-sweep-read.ts): without them the host got no line and the turn only said waiting for it.
    const { exec } = fake({
      "h-a": res({ out: rec("h-a") }),
      "h-down": res({ rc: 255, err: "ssh: connect to host h-down: Operation timed out" }),
      "h-slow": res({ rc: 0, out: rec("h-slow"), timedOut: true }),
      "h-throw": "throw",
      "h-b": res({ out: rec("h-b", "failed") }),
    });
    expect(await sweepReadLines(exec, ["h-a", "h-down", "h-slow", "h-throw", "h-b"], STATE, V)).toEqual([`h-a ${V}`, `h-down ${V} unanswered:unreachable`, `h-slow ${V} unanswered:timeout`, `h-throw ${V} unanswered`, `h-b ${V} failed`]);
  });
  test("a login that fails is said as that, never with ssh's own text, also when ssh hangs on an additional check", async () => {
    const { exec } = fake({
      "h-denied": res({ rc: 255, err: "user@h-denied: Permission denied (publickey)." }),
      "h-check": res({ rc: 124, err: "# Tailscale SSH requires an additional check.", timedOut: true }),
      "h-key": res({ rc: 255, err: "Host key verification failed." }),
    });
    expect(await sweepReadLines(exec, ["h-denied", "h-check", "h-key"], STATE, V)).toEqual([`h-denied ${V} unanswered:login-failed`, `h-check ${V} unanswered:login-failed`, `h-key ${V} unanswered:host-key`]);
  });
  test("an ssh that could not be started (realExec answers rc 127 with spawnFailed, it does not throw) is unanswered too", async () => {
    // Fails on: the spawnFailed test in sweepReadLines (tailscale-sweep-read.ts): without it the host got no line and the turn only said waiting for it.
    const { exec } = fake({ "h-nossh": res({ rc: 127, err: "spawn ssh ENOENT", spawnFailed: true }), "h-ok": res({ out: rec("h-ok") }) });
    expect(await sweepReadLines(exec, ["h-nossh", "h-ok"], STATE, V)).toEqual([`h-nossh ${V} unanswered`, `h-ok ${V}`]);
  });
  test("a host that answered with a missing record (the cat exits 1) is not unanswered: it gets no line", async () => {
    const { exec } = fake({ "h-missing": res({ rc: 1, err: "cat: No such file" }) });
    expect(await sweepReadLines(exec, ["h-missing"], STATE, V)).toEqual([]);
  });
  test("a release written with a decoration (v-prefix, +build) is the same release; another suffix is another release", () => {
    expect(recordStatus(rec("h", "verified", "v1.80.2"), "h", V)).toBe("verified");
    expect(recordStatus(rec("h", "verified", "1.80.2+x"), "h", V)).toBe("verified");
    expect(recordStatus(rec("h", "verified", "1.80.2-rc1"), "h", V)).toBeUndefined();
  });
  test("the hosts are read at once, so the sum of their limits cannot pass the sweep's own limit; the lines keep the order given", async () => {
    let live = 0;
    let peak = 0;
    const exec: Exec = async (argv) => {
      live++;
      peak = Math.max(peak, live);
      const host = argv.at(-3)!;
      await new Promise((r) => setTimeout(r, host === "host-a" ? 30 : 1));
      live--;
      return res({ out: rec(host) });
    };
    expect(await sweepReadLines(exec, ["host-a", "host-b", "host-c"], STATE, V)).toEqual([`host-a ${V}`, `host-b ${V}`, `host-c ${V}`]);
    expect(peak).toBe(3);
  });
  test("what it prints is what the sweep reads: verified hosts let the next host go, a failed one stops it, a missing one waits", async () => {
    const order = ["host-a", "host-b", "host-c"];
    const lines = (answers: Record<string, ExecResult>) => sweepReadLines(fake(answers).exec, order.slice(0, 2), STATE, V).then((l) => l.join("\n"));
    const go = parseSweepList(await lines({ "host-a": res({ out: rec("host-a") }), "host-b": res({ out: rec("host-b") }) }), V);
    expect(turnFor("host-c", order, go, true)).toEqual({ go: true });
    const stopped = parseSweepList(await lines({ "host-a": res({ out: rec("host-a") }), "host-b": res({ out: rec("host-b", "failed") }) }), V);
    expect(turnFor("host-c", order, stopped, true).go).toBe(false);
    expect(turnFor("host-c", order, stopped, true).why).toContain("host-b");
    const waiting = parseSweepList(await lines({ "host-a": res({ out: rec("host-a") }), "host-b": res({ rc: 1, err: "cat: No such file" }) }), V);
    expect(turnFor("host-c", order, waiting, true)).toEqual({ go: false, why: "waiting for host-b" });
  });
  test("through readSweep and sweepTurn: the reader's own argv, the version appended last, is what the sweep runs", async () => {
    const calls: string[][] = [];
    const exec: Exec = async (argv) => {
      calls.push([...argv]);
      if (argv[0] === "/usr/local/bin/oupdate") return res({ out: `host-a ${V}\n` });
      return res({ rc: 1 });
    };
    const read = ["/usr/local/bin/oupdate", "host", "--sweep-read", "--hosts", "host-a", "--state", STATE];
    expect((await readSweep(exec, read, V))?.get("host-a")).toBe("verified");
    expect(calls[0]!.at(-1)).toBe(V);
    expect(await sweepTurn({ exec, host: "host-b", order: ["host-a", "host-b"], read, version: V })).toEqual({ go: true });
  });
});

describe("the ssh command", () => {
  test("it is ssh with BatchMode, a connect timeout and `--` before the host, then cat of the one record file; the host key check keeps ssh's default", () => {
    const argv = sshArgv("host-a.lab.example", "/var/oupdate/", V);
    expect(argv).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", "host-a.lab.example", "cat", `/var/oupdate/tailscale-sweep/${recordName(V)}`]);
    expect(argv.join(" ")).not.toContain("StrictHostKeyChecking");
  });
  test("every call is a read: ssh, then cat of a path under tailscale-sweep, with a timeout and a byte cap", async () => {
    const seen: { argv: string[]; opts: unknown }[] = [];
    const exec: Exec = async (argv, opts) => (seen.push({ argv: [...argv], opts }), res({ out: rec(argv.at(-3)!) }));
    await sweepReadLines(exec, ["host-a", "host-b"], STATE, V);
    expect(seen.length).toBe(2);
    for (const { argv, opts } of seen) {
      expect(argv[0]).toBe("ssh");
      expect(argv.at(-2)).toBe("cat");
      expect(argv.at(-1)).toMatch(/^\/var\/oupdate\/tailscale-sweep\/[A-Za-z0-9._+-]+$/);
      expect(opts).toMatchObject({ timeoutMs: 20_000, maxBytes: 4096, soft: true });
    }
  });
  test("a version with characters outside [A-Za-z0-9._+-] is encoded in the file name exactly as the record writer encodes it", () => {
    expect(sshArgv("h", "/s", "1.80.2+b").at(-1)).toBe(`/s/tailscale-sweep/${recordName("1.80.2+b")}`);
  });
});

describe("hostile names never reach the ssh command", () => {
  const hosts = ["0", "127.0.0.1", "203.0.113.7", "-oProxyCommand=touch_x", "-", "--", "a;b", "a b", "$(id)", "`id`", "a\nb", "a|b", "a&b", "a>b", "a'b", 'a"b', "héllo", "ａｂｃ", "", " ", "a".repeat(64), `${"a".repeat(64)}.example`, "a".repeat(300), "a..b", ".a", "a.", "-a", "a-", "host/../x", "host:22", "user@host", "a\0b", "a%0ab", "*", "~"];
  test("not one is a valid host name", () => {
    for (const h of hosts) expect(validHostName(h), JSON.stringify(h)).toBe(false);
    for (const h of ["a", "host-a", "host-a.lab.example", "A1", "x".repeat(63), `${"x".repeat(63)}.${"y".repeat(63)}`]) expect(validHostName(h), h).toBe(true);
  });
  test("each one, alone or among good hosts, throws and nothing is run", async () => {
    for (const h of hosts) {
      const { exec, calls } = fake({ "host-a": res({ out: rec("host-a") }) });
      await expect(sweepReadLines(exec, ["host-a", h], STATE, V), JSON.stringify(h)).rejects.toThrow(/not a host name/);
      expect(calls.length, JSON.stringify(h)).toBe(0);
    }
  });
  test("a folder that is relative, has a space, a metacharacter, a dot step, a double slash or a newline is refused, and so is a version with a space or an option-like start", async () => {
    for (const d of ["", "rel/dir", "/a b", "/a;b", "/a$(x)", "/a`x`", "/a\nb", "/a/../b", "/a/./b", "/a//b", "/é", "/a'b", '/a"b', "/a|b", "/a*b", "/" + "a".repeat(1100)]) {
      expect(validStateDir(d), JSON.stringify(d.slice(0, 20))).toBe(false);
      const { exec, calls } = fake({});
      await expect(sweepReadLines(exec, ["host-a"], d, V)).rejects.toThrow(/--state/);
      expect(calls.length).toBe(0);
    }
    for (const v of ["", "-1", "1 2", "1;2", "1\n2", "$(x)", "é", "a".repeat(65), "../x", "1/2"]) {
      expect(validVersion(v), JSON.stringify(v)).toBe(false);
      const { exec, calls } = fake({});
      await expect(sweepReadLines(exec, ["host-a"], STATE, v)).rejects.toThrow(/not a version/);
      expect(calls.length).toBe(0);
    }
    expect(validStateDir("/var/oupdate")).toBe(true);
    expect(validStateDir("/")).toBe(true);
  });
});

describe("oupdate host --sweep-read", () => {
  test("arguments: hosts, state and the version as the last word", () => {
    expect(parseHostCommand(["--sweep-read", "--hosts", "host-a,host-b", "--state", STATE, V])).toEqual({ mode: "sweep-read", hosts: ["host-a", "host-b"], state: STATE, version: V });
    expect(() => parseHostCommand(["--sweep-read", "--state", STATE, V])).toThrow(/--hosts/);
    expect(() => parseHostCommand(["--sweep-read", "--hosts", "a", V])).toThrow(/--state/);
    expect(() => parseHostCommand(["--sweep-read", "--hosts", "a", "--state", STATE])).toThrow(/version/);
    expect(() => parseHostCommand(["--sweep-read", "--hosts", "a", "--state", STATE, V, "x"])).toThrow(/version/);
    expect(() => parseHostCommand(["--sweep-read", "--hosts", "a", "--state", STATE, "--apply", V])).toThrow(/one of/);
    expect(() => parseHostCommand(["--sweep-read", "--hosts", "a", "--state", STATE, "--config", "c", V])).toThrow(/unknown flag/);
    expect(() => parseHostCommand(["--sweep-read", "--hosts", "a", "--hosts", "b", "--state", STATE, V])).toThrow(/--hosts is given once/);
    expect(() => parseHostCommand(["--sweep-read", "--hosts", "a", "--state", STATE, "--state", "/x", V])).toThrow(/--state is given once/);
  });
  test("it prints the lines and exits 0; a hostile host exits 2 with nothing printed and nothing run", async () => {
    const out: string[] = [];
    const { exec, calls } = fake({ "host-a": res({ out: rec("host-a") }), "host-b": res({ rc: 1, err: "cat: No such file" }) });
    expect(await sweepReadMain({ mode: "sweep-read", hosts: ["host-a", "host-b"], state: STATE, version: V }, { exec, out: (l) => out.push(l) })).toBe(0);
    expect(out).toEqual([`host-a ${V}`]);
    const bad = fake({});
    expect(await sweepReadMain({ mode: "sweep-read", hosts: ["-oProxyCommand=x"], state: STATE, version: V }, { exec: bad.exec, out: (l) => out.push(l) })).toBe(2);
    expect(bad.calls.length).toBe(0);
    expect(out.length).toBe(1);
    expect(calls.length).toBe(2);
  });
});

describe("OUP-576 minors", () => {
  test("more than 64 hosts is refused before anything runs; 64 is read", async () => {
    const names = Array.from({ length: 65 }, (_, i) => `h${i}`);
    const a = fake({});
    await expect(sweepReadLines(a.exec, names, STATE, V)).rejects.toThrow(/at most 64 hosts/);
    expect(a.calls.length).toBe(0);
    const b = fake({});
    await sweepReadLines(b.exec, names.slice(0, 64), STATE, V);
    expect(b.calls.length).toBe(64);
    expect(MAX_HOSTS).toBe(64);
    const c = fake({});
    await sweepReadLines(c.exec, [...names.slice(0, 64), "h0"], STATE, V);
    expect(c.calls.length).toBe(64);
  });
  test("an address in hex, octal-looking or short form is not a host name; a name with those digits and a letter label is", () => {
    for (const h of ["0x7f.1", "0x7f000001", "0X7F.0.0.1", "0x.1", "1.0x2", "127.1", "0177.0.0.1", "2130706433", "host.0x7f", "host.0x", "0X7F", "0X7F.1"]) expect(validHostName(h), h).toBe(false);
    for (const h of ["0x7f.example", "host.0x7f.example", "a0x7f", "x1.2.example"]) expect(validHostName(h), h).toBe(true);
  });
  test("a name of digits and hyphens only is not a host name (it needs a letter)", () => {
    for (const h of ["1-2", "0-0", "9-9-9", "1--2", "10-1"]) expect(validHostName(h), h).toBe(false);
  });
  test("a host named twice in another letter case is read once, at its first spelling; the cap counts it once", async () => {
    const { exec, calls } = fake({ "host-a": res({ out: rec("host-a") }) });
    expect(await sweepReadLines(exec, ["host-a", "HOST-A", "Host-A"], STATE, V)).toEqual([`host-a ${V}`]);
    expect(calls.length).toBe(1);
    const names = Array.from({ length: 64 }, (_, i) => `h${i}`);
    const c = fake({});
    await sweepReadLines(c.exec, [...names, "H0"], STATE, V);
    expect(c.calls.length).toBe(64);
  });
  test("a name shown in a message has DEL, C1 controls and the line separators written out", () => {
    expect(shown("a\x7fb\x85c\u2028d\u2029e\x9f")).toBe('"a\\u007fb\\u0085c\\u2028d\\u2029e\\u009f"');
    expect(shown("plain")).toBe('"plain"');
  });
  test("a host named twice is read once and printed once, at its first place", async () => {
    const { exec, calls } = fake({ "host-a": res({ out: rec("host-a") }), "host-b": res({ out: rec("host-b", "failed") }) });
    const lines = await sweepReadLines(exec, ["host-a", "host-b", "host-a"], STATE, V);
    expect(lines).toEqual([`host-a ${V}`, `host-b ${V} failed`]);
    expect(calls.length).toBe(2);
  });
  test("a refused host name is named with the rule on stderr, exit 2, nothing run (underscore and digit-only names are the live cases)", async () => {
    for (const h of ["host_a", "12345", "0x7f.1"]) {
      const { exec, calls } = fake({});
      const c = parseHostCommand(["--sweep-read", "--hosts", `host-a,${h}`, "--state", STATE, V]);
      if (c.mode !== "sweep-read") throw new Error("mode");
      const errs: string[] = [];
      const orig = console.error;
      console.error = (m: string) => void errs.push(String(m));
      try {
        expect(await sweepReadMain(c, { exec }), h).toBe(2);
      } finally {
        console.error = orig;
      }
      expect(calls.length, h).toBe(0);
      expect(errs.join("\n"), h).toContain(JSON.stringify(h));
      expect(errs.join("\n"), h).toMatch(/no underscore.*not numeric/);
    }
  });
  test("the 253-character total limit: 253 of valid labels passes, 254 does not", () => {
    const l = "a".repeat(63);
    const n253 = `${l}.${l}.${l}.${"a".repeat(61)}`;
    expect(n253.length).toBe(253);
    expect(validHostName(n253)).toBe(true);
    expect(validHostName(`${n253}a`)).toBe(false);
  });
  test("a record cut at the byte cap gives no line even with rc 0 and a whole-looking text", async () => {
    const { exec } = fake({ "host-a": res({ out: rec("host-a"), truncated: true }) });
    expect(await sweepReadLines(exec, ["host-a"], STATE, V)).toEqual([]);
  });
  test("through the CLI: an empty entry in --hosts exits 2 with nothing run", async () => {
    for (const hosts of ["host-a,,host-b", "host-a,", ",host-a"]) {
      const { exec, calls } = fake({});
      const c = parseHostCommand(["--sweep-read", "--hosts", hosts, "--state", STATE, V]);
      if (c.mode !== "sweep-read") throw new Error("mode");
      const out: string[] = [];
      expect(await sweepReadMain(c, { exec, out: (l) => out.push(l) }), hosts).toBe(2);
      expect(calls.length + out.length, hosts).toBe(0);
    }
  });
  test("a record of the asked host but another release gives no line, and a failed one of another release does not hide a verified one", async () => {
    const { exec } = fake({ "host-a": res({ out: rec("host-a", "failed", "1.78.0") }), "host-b": res({ out: rec("host-b", "verified", "1.78.0") }) });
    expect(await sweepReadLines(exec, ["host-a", "host-b"], STATE, V)).toEqual([]);
  });
});

describe("per-host state folders (host=DIR in --hosts)", () => {
  // Fails on: the host=DIR split in sweepReadLines and parseSweepRead (OUP-584): one --state folder for every host, so hosts run by different users cannot be read.
  test("each host is read at its own folder; a bare name uses --state", async () => {
    const { exec, calls } = fake({ "host-a": res({ out: rec("host-a") }), "host-b": res({ out: rec("host-b", "failed") }), "host-c": res({ out: rec("host-c") }) });
    const lines = await sweepReadLines(exec, ["host-a=/var/lib/oupdate-alpha/state", "host-b=/var/lib/oupdate-beta/state", "host-c"], STATE, V);
    expect(lines).toEqual([`host-a ${V}`, `host-b ${V} failed`, `host-c ${V}`]);
    expect(calls.map((c) => c.at(-1))).toEqual([
      `/var/lib/oupdate-alpha/state/tailscale-sweep/${recordName(V)}`,
      `/var/lib/oupdate-beta/state/tailscale-sweep/${recordName(V)}`,
      `${STATE}/tailscale-sweep/${recordName(V)}`,
    ]);
    expect(calls.map((c) => c.at(-3))).toEqual(["host-a", "host-b", "host-c"]);
  });
  test("with a folder for every host, --state is not needed; a bare name without --state is refused and nothing runs", async () => {
    expect(parseHostCommand(["--sweep-read", "--hosts", "host-a=/var/lib/oupdate-alpha/s,host-b=/var/lib/oupdate-beta/s", V])).toEqual({ mode: "sweep-read", hosts: ["host-a=/var/lib/oupdate-alpha/s", "host-b=/var/lib/oupdate-beta/s"], version: V });
    expect(() => parseHostCommand(["--sweep-read", "--hosts", "host-a=/var/lib/oupdate-alpha/s,host-b", V])).toThrow(/--state/);
    const { exec, calls } = fake({});
    await expect(sweepReadLines(exec, ["host-a=/var/lib/oupdate-alpha/s", "host-b"], undefined, V)).rejects.toThrow(/host-b/);
    expect(calls.length).toBe(0);
  });
  test("a host's folder gets the --state checks: relative, empty, a dot step, a double slash, a space or a metacharacter is refused and nothing runs", async () => {
    for (const d of ["rel/dir", "", "/a/../b", "/a/./b", "/a//b", "/a b", "/a;b", "/a$(x)", "/a\nb"]) {
      const { exec, calls } = fake({});
      await expect(sweepReadLines(exec, ["host-a=/var/lib/oupdate-alpha/s", `host-b=${d}`], STATE, V), JSON.stringify(d)).rejects.toThrow(/host-b/);
      expect(calls.length).toBe(0);
    }
  });
  test("the host part keeps the host-name rule: an option-like or underscore name before = is refused and nothing runs", async () => {
    for (const h of ["-oProxyCommand=x=/a", "-oProxyCommand=/a", "host_a=/a", "=/a"]) {
      const { exec, calls } = fake({});
      await expect(sweepReadLines(exec, [h], STATE, V), h).rejects.toThrow();
      expect(calls.length).toBe(0);
    }
  });
  test("a host named twice is read once at its first folder; named twice with two different folders it is refused", async () => {
    const same = fake({ "host-a": res({ out: rec("host-a") }) });
    expect(await sweepReadLines(same.exec, ["host-a=/var/lib/oupdate-alpha/s", "HOST-A=/var/lib/oupdate-alpha/s"], STATE, V)).toEqual([`host-a ${V}`]);
    expect(same.calls.length).toBe(1);
    const two = fake({});
    await expect(sweepReadLines(two.exec, ["host-a=/var/lib/oupdate-alpha/s", "host-a=/var/lib/oupdate-other/s"], STATE, V)).rejects.toThrow(/two state folders/);
    await expect(sweepReadLines(two.exec, ["host-a", "host-a=/var/lib/oupdate-other/s"], STATE, V)).rejects.toThrow(/two state folders/);
    expect(two.calls.length).toBe(0);
  });
  test("through the CLI: pairs print their lines and exit 0; a bad pair exits 2 with nothing run", async () => {
    const out: string[] = [];
    const { exec, calls } = fake({ "host-a": res({ out: rec("host-a") }), "host-b": res({ rc: 1, err: "cat: No such file" }) });
    const c = parseHostCommand(["--sweep-read", "--hosts", "host-a=/var/lib/oupdate-alpha/s,host-b=/var/lib/oupdate-beta/s", V]);
    if (c.mode !== "sweep-read") throw new Error("mode");
    expect(await sweepReadMain(c, { exec, out: (l) => out.push(l) })).toBe(0);
    expect(out).toEqual([`host-a ${V}`]);
    expect(calls.length).toBe(2);
    const bad = fake({});
    const b = parseHostCommand(["--sweep-read", "--hosts", "host-a=relative", V]);
    if (b.mode !== "sweep-read") throw new Error("mode");
    expect(await sweepReadMain(b, { exec: bad.exec, out: (l) => out.push(l) })).toBe(2);
    expect(bad.calls.length).toBe(0);
  });
});
