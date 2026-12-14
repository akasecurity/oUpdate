// The Tailscale sweep reader (OUP-507): what it prints for each earlier host, and that no host name, folder or version can change the ssh command it runs.
import { describe, expect, test } from "bun:test";
import type { Exec, ExecResult } from "../../src/apply/exec.ts";
import { parseHostCommand, sweepReadMain } from "../../src/host/cli.ts";
import { parseSweepList, recordName, recordText, readSweep, sweepTurn, turnFor } from "../../src/apply/tailscale-sweep.ts";
import { recordStatus, sshArgv, sweepReadLines, validHostName, validStateDir, validVersion } from "../../src/apply/tailscale-sweep-read.ts";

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
  test("no line for a host whose record is missing, unreadable, another host's, another release, garbage, slow, too big, or whose ssh fails", async () => {
    const { exec } = fake({
      "h-missing": res({ rc: 1, err: "cat: No such file" }),
      "h-copied": res({ out: rec("host-a") }),
      "h-stale": res({ out: rec("h-stale", "verified", "1.78.0") }),
      "h-garbage": res({ out: "{not json" }),
      "h-array": res({ out: "[]" }),
      "h-status": res({ out: JSON.stringify({ host: "h-status", version: V, status: "maybe" }) }),
      "h-slow": res({ rc: 0, out: rec("h-slow"), timedOut: true }),
      "h-big": res({ rc: 125, out: "", truncated: true }),
      "h-throw": "throw",
      "h-ok": res({ out: rec("h-ok") }),
    });
    const hosts = ["h-missing", "h-copied", "h-stale", "h-garbage", "h-array", "h-status", "h-slow", "h-big", "h-throw", "h-ok"];
    expect(await sweepReadLines(exec, hosts, STATE, V)).toEqual([`h-ok ${V}`]);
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
    const waiting = parseSweepList(await lines({ "host-a": res({ out: rec("host-a") }) }), V);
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
    const { exec, calls } = fake({ "host-a": res({ out: rec("host-a") }) });
    expect(await sweepReadMain({ mode: "sweep-read", hosts: ["host-a", "host-b"], state: STATE, version: V }, { exec, out: (l) => out.push(l) })).toBe(0);
    expect(out).toEqual([`host-a ${V}`]);
    const bad = fake({});
    expect(await sweepReadMain({ mode: "sweep-read", hosts: ["-oProxyCommand=x"], state: STATE, version: V }, { exec: bad.exec, out: (l) => out.push(l) })).toBe(2);
    expect(bad.calls.length).toBe(0);
    expect(out.length).toBe(1);
    expect(calls.length).toBe(2);
  });
});
