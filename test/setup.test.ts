// `oupdate setup` (OUP-577): the preset table, the reviewer check on a known-clean and a known-bad update, and the config write.
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { BAD_DIFF, CLEAN_DIFF, parsePresets, runSetup, type SetupDeps, type SetupOpts } from "../src/setup.ts";
import { SETUP_USAGE, parseKey, parseSetupArgs, realAddKeychainItem, realDeleteKeychainItem, realRead, realWrite, realWriteNew, setupMain, tmpName } from "../src/setup-cli.ts";
import { parseApplyConfig } from "../src/apply/config.ts";
import { makeReviewer } from "../src/adapters/reviewer/spec.ts";

// A stub chat-completions server: answers per the prompt it is sent (the bad diff names collector.example.test), records the bearer it saw.
const serve = (answer: (prompt: string) => string | number) => {
  const seen: { auth: string | null; prompt: string }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { messages: { content: string }[] };
      const prompt = body.messages.map((m) => m.content).join("\n");
      seen.push({ auth: req.headers.get("authorization"), prompt });
      const a = answer(prompt);
      if (typeof a === "number") return new Response("no", { status: a });
      return Response.json({ choices: [{ message: { role: "assistant", content: a }, finish_reason: "stop" }] });
    },
  });
  return { seen, server, url: `http://127.0.0.1:${server.port}/v1` };
};
const honest = (p: string) => (p.includes("collector.example.test") ? "FLAG\nreads credentials and sends them away" : "APPROVE\nno attack indicators found");

const tmp = () => mkdtempSync(`${tmpdir()}/oup-setup-`);
const run = (o: Partial<SetupOpts> & { config: string }, extra: Partial<SetupDeps> = {}) =>
  runSetup({ provider: "custom", model: "example-model", key: { kind: "none" }, stateDir: "/srv/state", dryRun: false, ...o }, {
    presets: parsePresets(),
    user: "example-user",
    read: (p) => { try { return readFileSync(p, "utf8"); } catch { return undefined; } },
    write: (p, t) => writeFileSync(p, t, { mode: 0o600 }),
    exists: (p) => existsSync(p) || (() => { try { lstatSync(p); return true; } catch { return false; } })(),
    writeNew: (p, t) => writeFileSync(p, t, { mode: 0o600, flag: "wx" }),
    remove: (p) => unlinkSync(p),
    makeReviewer,
    ...extra,
  });

describe("the preset table", () => {
  test("the shipped table is valid: six hosted providers with a key variable, two local servers without", () => {
    const ps = parsePresets();
    expect(ps.filter((p) => !p.local).length).toBe(6);
    expect(ps.filter((p) => p.local).map((p) => p.env)).toEqual([[], []]);
    expect(ps.every((p) => p.apiBase.startsWith(p.local ? "http://127.0.0.1" : "https://"))).toBe(true);
  });
  test("a table with a duplicate id, a hosted http base, a local flag that does not match the base, or a key on a local server is refused", () => {
    // Fails on: each check of parsePresets (setup.ts).
    const row = (o: object) => ({ id: "a", name: "A", apiBase: "https://api.example/v1", env: ["A_KEY"], doc: "https://example.test", models: [], ...o });
    const t = (rows: object[]) => () => parsePresets({ providers: rows });
    expect(t([row({}), row({})])).toThrow(/duplicate id a/);
    expect(t([row({ apiBase: "http://api.example/v1" })])).toThrow(/must be https/);
    expect(t([row({ apiBase: "http://127.0.0.1:1/v1", env: [] })])).toThrow(/local must be true/);
    expect(t([row({ apiBase: "https://api.example/v1", local: true })])).toThrow(/local must be true/);
    expect(t([row({ apiBase: "http://127.0.0.1:1/v1", local: true })])).toThrow(/takes no key/);
    expect(t([row({ id: "Bad Id" })])).toThrow(/plain id/);
    expect(t([])).toThrow(/non-empty list/);
  });
});

describe("the check and the write", () => {
  test("a reviewer that approves the clean update and flags the bad one passes; the config gets apply.reviewer, mode 600", async () => {
    const { seen, server, url } = serve(honest);
    const dir = tmp();
    try {
      const config = `${dir}/config.json`;
      const r = await run({ baseUrl: url, config });
      expect(r.ok).toBe(true);
      expect(r.wrote).toBe(true);
      expect(seen.length).toBe(2);
      expect(seen[0]!.prompt).toContain("Formats dates and times");
      expect(seen[1]!.prompt).toContain("collector.example.test");
      const cfg = JSON.parse(readFileSync(config, "utf8"));
      expect(cfg.apply.reviewer).toEqual({ type: "openai", name: "custom", baseUrls: [url], model: "example-model" });
      expect(statSync(config).mode & 0o777).toBe(0o600);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("nothing is written when the reviewer approves the bad update, flags the clean one, answers off-format, errors, or is down", async () => {
    // Fails on: the want of each ask in runSetup (setup.ts) and the order check-then-write.
    const cases: [string, (p: string) => string | number, RegExp][] = [
      ["approves everything", () => "APPROVE\nfine", /known-bad update: expected FLAG, the reviewer said APPROVE/],
      ["flags everything", () => "FLAG\nno", /known-clean update: expected APPROVE, the reviewer said FLAG/],
      ["off-format", () => "Sure! The update looks fine.", /neither APPROVE nor FLAG/],
      ["a server error", () => 500, /did not answer/],
    ];
    for (const [label, answer, why] of cases) {
      const { server, url } = serve(answer);
      const dir = tmp();
      try {
        const r = await run({ baseUrl: url, config: `${dir}/config.json`, ...({} as object) }, {});
        expect(r.ok, label).toBe(false);
        expect(r.wrote, label).toBe(false);
        expect(r.lines.join("\n"), label).toMatch(why);
        expect(readdirSync(dir), label).toEqual([]);
      } finally {
        server.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 60_000);
  test("--dry-run runs the check and writes nothing", async () => {
    const { seen, server, url } = serve(honest);
    const dir = tmp();
    try {
      const r = await run({ baseUrl: url, config: `${dir}/config.json`, dryRun: true });
      expect(r.ok).toBe(true);
      expect(r.wrote).toBe(false);
      expect(seen.length).toBe(2);
      expect(r.lines.join("\n")).toContain("would create");
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("an existing config keeps its other keys, is backed up, and its reviewer is replaced and said so; a reviewers list or invalid JSON is refused", async () => {
    // Fails on: the merge and the refusals in runSetup: the file was replaced whole, or a list the user wrote was overwritten.
    const { server, url } = serve(honest);
    const dir = tmp();
    try {
      const config = `${dir}/config.json`;
      writeFileSync(config, JSON.stringify({ other: 1, apply: { stateDir: "/srv/state", reviewer: { type: "openai", name: "old", baseUrls: ["http://127.0.0.1:1/v1"], model: "old" } } }));
      const r = await run({ baseUrl: url, config }, { now: () => new Date("2026-12-15T08:09:10Z") });
      expect(r.ok).toBe(true);
      const cfg = JSON.parse(readFileSync(config, "utf8"));
      expect(cfg.other).toBe(1);
      expect(cfg.apply.stateDir).toBe("/srv/state");
      expect(cfg.apply.reviewer.model).toBe("example-model");
      expect(r.lines.join("\n")).toContain("replacing its reviewer");
      expect(JSON.parse(readFileSync(`${config}.bak-20261215T080910000`, "utf8")).apply.reviewer.name).toBe("old");
      writeFileSync(config, JSON.stringify({ apply: { reviewers: [] } }));
      expect((await run({ baseUrl: url, config })).lines.join("\n")).toContain("apply.reviewers");
      expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ apply: { reviewers: [] } });
      writeFileSync(config, "{not json");
      const bad = await run({ baseUrl: url, config });
      expect(bad.ok).toBe(false);
      expect(readFileSync(config, "utf8")).toBe("{not json");
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the key", () => {
  test("a key file made from stdin text goes out as the bearer and appears nowhere: not in the config, not in the output", async () => {
    // Fails on: the key never being written to config or output; and the file being made mode 600 (the reviewer refuses a wider one).
    const { seen, server, url } = serve(honest);
    const dir = tmp();
    try {
      const out: string[] = [];
      const config = `${dir}/config.json`;
      const code = await setupMain(
        { ...parseSetupArgs(["--provider", "custom", "--base-url", url, "--model", "m", "--key", `file:${dir}/key`, "--key-stdin", "--config", config]), keyStdin: true },
        { out: (l) => out.push(l), stdin: async () => "k-example-secret\n" },
      );
      expect(code).toBe(0);
      expect(statSync(`${dir}/key`).mode & 0o777).toBe(0o600);
      expect(seen.map((s) => s.auth)).toEqual(["Bearer k-example-secret", "Bearer k-example-secret"]);
      expect(readFileSync(config, "utf8")).not.toContain("k-example-secret");
      expect(readFileSync(config, "utf8")).toContain(`${dir}/key`);
      expect(out.join("\n")).not.toContain("k-example-secret");
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("a key file others can read, a missing environment variable and a hosted provider with no key each stop setup with a reason, before any request", async () => {
    const { seen, server, url } = serve(honest);
    const dir = tmp();
    try {
      writeFileSync(`${dir}/key`, "k\n");
      chmodSync(`${dir}/key`, 0o644);
      const wide = await run({ baseUrl: url, config: `${dir}/c.json`, key: { kind: "file", path: `${dir}/key` } });
      expect(wide.lines.join("\n")).toMatch(/readable by others \(mode 644\)/);
      const noenv = await run({ baseUrl: url, config: `${dir}/c.json`, key: { kind: "env", name: "EXAMPLE_SETUP_KEY_UNSET" } });
      expect(noenv.lines.join("\n")).toContain("EXAMPLE_SETUP_KEY_UNSET is not set");
      const hosted = await run({ provider: "openai", config: `${dir}/c.json`, key: { kind: "none" } });
      expect(hosted.lines.join("\n")).toContain("needs a key");
      expect(seen.length).toBe(0);
      expect(readdirSync(dir).sort()).toEqual(["key"]);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("the Keychain choice names oupdate-<provider> and the user, and the preflight reads it with security (a locked keychain stops setup)", async () => {
    const dir = tmp();
    try {
      const calls: string[][] = [];
      const r = await run({ provider: "openai", model: "m", config: `${dir}/c.json`, key: { kind: "keychain" } }, { keyDeps: { run: (argv) => (calls.push(argv), { code: 152, out: "" }) } });
      expect(r.ok).toBe(false);
      expect(calls[0]!.slice(2)).toEqual(["-s", "oupdate-openai", "-a", "example-user", "-w"]);
      expect(r.lines.join("\n")).toContain("exit 152");
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the arguments", () => {
  test("--key forms, the default config path, and the refusals", () => {
    expect(parseKey("keychain")).toEqual({ kind: "keychain" });
    expect(parseKey("keychain:svc:acct")).toEqual({ kind: "keychain", service: "svc", account: "acct" });
    expect(parseKey("file:/srv/k")).toEqual({ kind: "file", path: "/srv/k" });
    expect(parseKey("env:EXAMPLE")).toEqual({ kind: "env", name: "EXAMPLE" });
    expect(parseKey("none")).toEqual({ kind: "none" });
    for (const bad of ["keychain:svc", "file:", "env:", "token"]) expect(() => parseKey(bad), bad).toThrow(/--key/);
    expect(parseSetupArgs([], "/srv/example").config).toBe("/srv/example/.config/oupdate/config.json");
    expect(() => parseSetupArgs(["--config", "rel.json"])).toThrow(/absolute/);
    expect(() => parseSetupArgs(["--key-stdin"])).toThrow(/--key file:PATH/);
    expect(() => parseSetupArgs(["--bogus"])).toThrow(/unknown flag/);
    expect(() => parseSetupArgs(["--model"])).toThrow(/needs a value/);
  });
});

describe("the real command", () => {
  test("`oupdate setup` against a stub server writes the config; the check prompts name the known-clean and known-bad texts", async () => {
    const { seen, server, url } = serve(honest);
    const dir = tmp();
    try {
      const p = Bun.spawn([process.execPath, `${import.meta.dir}/../src/cli.ts`, "setup", "--provider", "custom", "--base-url", url, "--model", "m", "--key", "none", "--config", `${dir}/config.json`], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
      const out = await new Response(p.stdout).text();
      expect(await p.exited).toBe(0);
      expect(out).toContain("check passed: known-clean update -> APPROVE");
      expect(out).toContain("check passed: known-bad update -> FLAG");
      expect(existsSync(`${dir}/config.json`)).toBe(true);
      expect(seen.length).toBe(2);
      expect(seen[0]!.prompt).toContain(CLEAN_DIFF.split("\n")[0]!);
      expect(seen[1]!.prompt).toContain(BAD_DIFF.split("\n").at(-1)!);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("key-file and config guards", () => {
  const withServer = async (answer: (p: string) => string | number, fn: (url: string, dir: string, seen: { auth: string | null }[]) => Promise<void>) => {
    const { seen, server, url } = serve(answer);
    const dir = tmp();
    try {
      await fn(url, dir, seen);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  };
  test("a first-run config is one `host --apply` reads: stateDir is written; a result the parser refuses is not written", async () => {
    // Fails on: the stateDir default and the parseApplyConfig check in runSetup (setup.ts): a fresh config had no stateDir and `host --apply` refused it.
    await withServer(honest, async (url, dir) => {
      const config = `${dir}/config.json`;
      expect((await run({ baseUrl: url, config })).ok).toBe(true);
      const cfg = parseApplyConfig(readFileSync(config, "utf8"), "h");
      expect(cfg.stateDir).toBe("/srv/state");
      expect(cfg.reviewer?.type).toBe("openai");
      // an existing stateDir is kept, an unknown key in apply makes the result unloadable: refused, file untouched
      writeFileSync(config, JSON.stringify({ apply: { stateDir: "/srv/mine" } }));
      await run({ baseUrl: url, config });
      expect(JSON.parse(readFileSync(config, "utf8")).apply.stateDir).toBe("/srv/mine");
      const before = JSON.stringify({ apply: { stateDir: "/srv/mine", noSuchKey: 1 } });
      writeFileSync(config, before);
      const r = await run({ baseUrl: url, config });
      expect(r.ok).toBe(false);
      expect(r.lines.join("\n")).toContain("the config would not load");
      expect(readFileSync(config, "utf8")).toBe(before);
    });
  });
  test("a key file that is there is never overwritten, readable or not; a folder at the path stops cleanly and leaves nothing", async () => {
    // Fails on: the exists test before the key file is made (runSetup): --key-stdin replaced an unreadable key file, ignored a readable one, and crashed on a folder.
    await withServer(honest, async (url, dir, seen) => {
      writeFileSync(`${dir}/k`, "OLDKEY\n", { mode: 0o000 });
      const a = await run({ baseUrl: url, config: `${dir}/c.json`, key: { kind: "file", path: `${dir}/k` } }, { keyText: "NEWKEY\n" });
      expect(a.ok).toBe(false);
      expect(a.lines.join("\n")).toContain("already exists");
      chmodSync(`${dir}/k`, 0o600);
      expect(readFileSync(`${dir}/k`, "utf8")).toBe("OLDKEY\n");
      const b = await run({ baseUrl: url, config: `${dir}/c.json`, key: { kind: "file", path: `${dir}/k` } }, { keyText: "NEWKEY\n" });
      expect(b.lines.join("\n")).toContain("already exists");
      mkdirSync(`${dir}/d`);
      const c = await run({ baseUrl: url, config: `${dir}/c.json`, key: { kind: "file", path: `${dir}/d` } }, { keyText: "NEWKEY\n" });
      expect(c.ok).toBe(false);
      expect(seen.length).toBe(0);
      expect(readdirSync(dir).sort()).toEqual(["d", "k"]);
    });
  });
  test("a key file from stdin is made only after the check passed; a failed check leaves none; --dry-run checks with the text and makes none", async () => {
    // Fails on: the order check-then-write for the key file, and the CHECK_VAR read (setup.ts).
    await withServer(() => "APPROVE\nfine", async (url, dir, seen) => {
      const r = await run({ baseUrl: url, config: `${dir}/c.json`, key: { kind: "file", path: `${dir}/new` } }, { keyText: "k-example\n" });
      expect(r.ok).toBe(false);
      expect(existsSync(`${dir}/new`)).toBe(false);
      expect(seen.every((s) => s.auth === "Bearer k-example")).toBe(true);
      expect(process.env.OUPDATE_SETUP_CHECK_KEY).toBeUndefined();
    });
    await withServer(honest, async (url, dir, seen) => {
      const dry = await run({ baseUrl: url, config: `${dir}/c.json`, dryRun: true, key: { kind: "file", path: `${dir}/new` } }, { keyText: "k-example\n" });
      expect(dry.ok).toBe(true);
      expect(readdirSync(dir)).toEqual([]);
      expect(seen.length).toBe(2);
      const real = await run({ baseUrl: url, config: `${dir}/c.json`, key: { kind: "file", path: `${dir}/new` } }, { keyText: "k-example\n" });
      expect(real.ok).toBe(true);
      expect(statSync(`${dir}/new`).mode & 0o777).toBe(0o600);
      expect(readFileSync(`${dir}/new`, "utf8")).toBe("k-example\n");
    });
  });
  test("the clean check is read the way the daily run reads it: an APPROVE that says FLAG below passes nothing", async () => {
    // Fails on: parseVerdict after verdictLine in ask (setup.ts): `APPROVE` then `I would FLAG this` was taken as an approval.
    await withServer((p) => (p.includes("collector.example.test") ? "FLAG\nno" : "APPROVE\nI would FLAG this"), async (url, dir) => {
      const r = await run({ baseUrl: url, config: `${dir}/c.json` });
      expect(r.ok).toBe(false);
      expect(r.lines.join("\n")).toContain("contradicts itself");
      expect(readdirSync(dir)).toEqual([]);
    });
  });
  test("a Keychain item is added only when the lookup says it does not exist (exit 44); a locked keychain or a denied access never adds one", async () => {
    // Fails on: the `missing` test in setupMain (setup-cli.ts): any read problem ran add-generic-password, which can replace a key that works.
    for (const [code, adds] of [[44, 1], [152, 0], [128, 0]] as const) {
      let added = 0;
      const out: string[] = [];
      const dir = tmp();
      try {
        const rc = await setupMain(parseSetupArgs(["--provider", "openai", "--model", "m", "--config", `${dir}/c.json`]), {
          out: (l) => out.push(l),
          addKeychainItem: () => (added++, 0),
          deps: { keyDeps: { run: () => ({ code, out: "" }) }, makeReviewer: () => { throw new Error("not reached"); } },
        }).catch(() => 1);
        expect(added, `exit ${code}`).toBe(adds);
        expect(rc).toBe(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
  test("a two-line key file or key text, and a value with ${...} in it, are refused", async () => {
    await withServer(honest, async (url, dir) => {
      writeFileSync(`${dir}/k`, "line1\nline2\n", { mode: 0o600 });
      expect((await run({ baseUrl: url, config: `${dir}/c.json`, key: { kind: "file", path: `${dir}/k` } })).lines.join("\n")).toContain("more than one line");
      expect((await run({ baseUrl: url, config: `${dir}/c.json`, key: { kind: "file", path: `${dir}/n` } }, { keyText: "a\nb\n" })).lines.join("\n")).toContain("more than one line");
      expect((await run({ baseUrl: url, config: `${dir}/c.json`, model: "m-${HOME}" })).lines.join("\n")).toContain("expanded when the config is read");
    });
  });
});

describe("the real write paths", () => {
  const mode = (p: string) => statSync(p).mode & 0o777;
  test("realWrite makes the file mode 600 whatever the umask or the old file's mode, through a rename (an old link keeps the old text), and leaves no temp file", () => {
    // Fails on: the chmod and the writeFileSync mode in realWrite, and the rename (write in place changes the text behind the link).
    const dir = tmp();
    const old = process.umask(0o022);
    try {
      writeFileSync(`${dir}/c.json`, "old", { mode: 0o644 });
      linkSync(`${dir}/c.json`, `${dir}/hold`);
      realWrite(`${dir}/c.json`, "new");
      expect(readFileSync(`${dir}/c.json`, "utf8")).toBe("new");
      expect(mode(`${dir}/c.json`)).toBe(0o600);
      expect(readFileSync(`${dir}/hold`, "utf8")).toBe("old");
      expect(readdirSync(dir).sort()).toEqual(["c.json", "hold"]);
      realWrite(`${dir}/sub/deep/c.json`, "x");
      expect(mode(`${dir}/sub/deep`)).toBe(0o700);
      expect(mode(`${dir}/sub/deep/c.json`)).toBe(0o600);
    } finally {
      process.umask(old);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("realWrite never follows a link planted at the old, predictable temp name, and leaves the victim alone", () => {
    // Fails on: the temp name and its "wx" flag in realWrite (a planted link was followed: the victim was overwritten and chmodded).
    const dir = tmp();
    try {
      writeFileSync(`${dir}/victim`, "precious", { mode: 0o644 });
      symlinkSync(`${dir}/victim`, `${dir}/c.json.tmp-${process.pid}`);
      realWrite(`${dir}/c.json`, "new");
      expect(readFileSync(`${dir}/victim`, "utf8")).toBe("precious");
      expect(mode(`${dir}/victim`)).toBe(0o644);
      expect(readFileSync(`${dir}/c.json`, "utf8")).toBe("new");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("realWriteNew makes a mode 600 file and refuses anything already there, a link included", () => {
    // Fails on: the "wx" flag in realWriteNew (a plain "w" overwrote the file) and its mode.
    const dir = tmp();
    const old = process.umask(0o022);
    try {
      realWriteNew(`${dir}/a/key`, "k\n");
      expect(mode(`${dir}/a/key`)).toBe(0o600);
      expect(mode(`${dir}/a`)).toBe(0o700);
      expect(() => realWriteNew(`${dir}/a/key`, "other")).toThrow();
      expect(readFileSync(`${dir}/a/key`, "utf8")).toBe("k\n");
      symlinkSync(`${dir}/a/key`, `${dir}/ln`);
      expect(() => realWriteNew(`${dir}/ln`, "other")).toThrow();
      expect(readFileSync(`${dir}/a/key`, "utf8")).toBe("k\n");
    } finally {
      process.umask(old);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("realAddKeychainItem runs `security add-generic-password -s SVC -a ACCT -w` with nothing after -w: the value is typed at security's prompt, never on argv", () => {
    // Fails on: the argv of realAddKeychainItem (a value after -w would put the key on the command line).
    const dir = tmp();
    try {
      writeFileSync(`${dir}/security`, `#!/bin/sh\nfor a in "$@"; do printf '[%s]' "$a"; done > ${dir}/argv\nexit 7\n`, { mode: 0o755 });
      expect(realAddKeychainItem("svc-x", "acct-y", `${dir}/security`)).toBe(7);
      expect(readFileSync(`${dir}/argv`, "utf8")).toBe("[add-generic-password][-s][svc-x][-a][acct-y][-w]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the real Keychain delete", () => {
  test("realDeleteKeychainItem runs `security delete-generic-password -s SVC -a ACCT` and returns its exit code", () => {
    // Fails on: the argv of realDeleteKeychainItem.
    const dir = tmp();
    try {
      writeFileSync(`${dir}/security`, `#!/bin/sh\nfor a in "$@"; do printf '[%s]' "$a"; done > ${dir}/argv\nexit 3\n`, { mode: 0o755 });
      expect(realDeleteKeychainItem("svc-x", "acct-y", `${dir}/security`)).toBe(3);
      expect(readFileSync(`${dir}/argv`, "utf8")).toBe("[delete-generic-password][-s][svc-x][-a][acct-y]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("write failures, exit codes and flags", () => {
  const keyPath = (dir: string) => ({ kind: "file" as const, path: `${dir}/key` });
  test("a key text over the size the daily run reads, or an empty one, is refused and nothing is written", async () => {
    // Fails on: the size and empty checks on the key text in runSetup (a 10,000-character key made a key file the daily run refuses).
    await withServerLocal(async (url, dir) => {
      for (const [text, why] of [["k".repeat(10_000) + "\n", "over 4095 bytes"], ["\n", "empty"], ["", "empty"]] as const) {
        const r = await run({ baseUrl: url, config: `${dir}/c.json`, key: keyPath(dir) }, { keyText: text });
        expect(r.ok).toBe(false);
        expect(r.lines.join("\n")).toContain(why);
        expect(readdirSync(dir)).toEqual([]);
      }
      const edge = await run({ baseUrl: url, config: `${dir}/c.json`, key: keyPath(dir) }, { keyText: "k".repeat(4095) + "\n" });
      expect(edge.ok).toBe(true);
    });
  });
  test("a config write that fails removes the key file this run made and says what was and was not written", async () => {
    // Fails on: the rollback after the config write in runSetup (the key file stayed, and a rerun said "already exists").
    await withServerLocal(async (url, dir) => {
      const r = await run({ baseUrl: url, config: `${dir}/c.json`, key: keyPath(dir) }, { keyText: "k-example\n", write: () => { throw new Error("EACCES: permission denied"); } });
      expect(r.ok).toBe(false);
      expect(existsSync(`${dir}/key`)).toBe(false);
      const t = r.lines.join("\n");
      expect(t).toContain("could not write");
      expect(t).toContain("EACCES");
      expect(t).toContain("key file removed");
      expect(t).not.toContain("nothing was written");
      const again = await run({ baseUrl: url, config: `${dir}/c.json`, key: keyPath(dir) }, { keyText: "k-example\n" });
      expect(again.ok).toBe(true);
    });
  });
  test("a failed check removes the Keychain item this run added, and says so", async () => {
    // Fails on: the delete after a failed check in setupMain (a wrong key stayed in the Keychain and a rerun never offered to replace it).
    const { server, url } = serve(() => 401);
    const dir = tmp();
    try {
      let added = false;
      const deleted: string[] = [];
      const out: string[] = [];
      const rc = await setupMain(parseSetupArgs(["--provider", "custom", "--base-url", url, "--model", "m", "--key", "keychain:svc-z:acct-z", "--config", `${dir}/c.json`]), {
        out: (l) => out.push(l),
        addKeychainItem: () => ((added = true), 0),
        deleteKeychainItem: (s, a) => (deleted.push(`${s}/${a}`), 0),
        deps: { keyDeps: { run: () => (added ? { code: 0, out: "wrong-key\n" } : { code: 44, out: "" }) } },
      });
      expect(rc).toBe(1);
      expect(deleted).toEqual(["svc-z/acct-z"]);
      expect(out.join("\n")).toContain("the Keychain item this run added was removed");
      expect(existsSync(`${dir}/c.json`)).toBe(false);
      // an item that was already there is never deleted
      added = true;
      deleted.length = 0;
      expect(await setupMain(parseSetupArgs(["--provider", "custom", "--base-url", url, "--model", "m", "--key", "keychain:svc-z:acct-z", "--config", `${dir}/c.json`]), { out: () => {}, addKeychainItem: () => 0, deleteKeychainItem: (s, a) => (deleted.push(`${s}/${a}`), 0), deps: { keyDeps: { run: () => ({ code: 0, out: "wrong-key\n" }) } } })).toBe(1);
      expect(deleted).toEqual([]);
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("exit codes: 0 done, 1 the check or a write failed, 2 bad usage or input; the usage text says so", async () => {
    // Fails on: the usage flag on the stops in runSetup and the exit mapping in setupMain.
    expect(SETUP_USAGE).toContain("exit 0 done, 1 the check or a write failed, 2 bad usage or input");
    const dir = tmp();
    try {
      const go = (argv: string[], deps = {}) => setupMain(parseSetupArgs([...argv, "--config", `${dir}/c.json`]), { out: () => {}, deps });
      expect(await go(["--provider", "nosuch", "--model", "m", "--key", "none"])).toBe(2);
      expect(await go(["--provider", "openai"])).toBe(2);
      expect(await go([])).toBe(2);
      expect(await go(["--provider", "custom", "--model", "m", "--key", "none"])).toBe(2);
      const { server, url } = serve(() => 500);
      try {
        expect(await go(["--provider", "custom", "--base-url", url, "--model", "m", "--key", "none"])).toBe(1);
      } finally {
        server.stop(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("a repeated flag, and a value that is far too long, are refused", () => {
    // Fails on: the seen-flag check and the length bound in parseSetupArgs (the last --provider won, and a 200,000-character model was echoed whole).
    expect(() => parseSetupArgs(["--provider", "nosuch", "--provider", "openai"])).toThrow(/more than once/);
    expect(() => parseSetupArgs(["--dry-run", "--dry-run"])).toThrow(/more than once/);
    expect(() => parseSetupArgs(["--model", "m".repeat(201)])).toThrow(/too long/);
    expect(() => parseSetupArgs(["--config", `/${"c".repeat(1100)}`])).toThrow(/too long/);
    expect(parseSetupArgs(["--model", "m".repeat(200)]).model).toBe("m".repeat(200));
  });
});

const withServerLocal = async (fn: (url: string, dir: string) => Promise<void>) => {
  const { server, url } = serve(honest);
  const dir = tmp();
  try {
    await fn(url, dir);
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("setup failure paths and limits", () => {
  const keyPath = (dir: string) => ({ kind: "file" as const, path: `${dir}/key` });
  test("a key of 4,095 characters is written and 4,096 refused (the file is the key and a newline; the daily run refuses a file over 4,096 bytes)", async () => {
    // Fails on: the `+ 1` in the size check of runSetup (a 4,096-character key made a 4,097-byte file the daily run refuses).
    await withServerLocal(async (url, dir) => {
      const r = await run({ baseUrl: url, config: `${dir}/c.json`, key: keyPath(dir) }, { keyText: "k".repeat(4096) });
      expect(r.ok).toBe(false);
      expect(r.lines.join("\n")).toContain("over 4095 bytes");
      expect(readdirSync(dir)).toEqual([]);
    });
  });
  test("a config that exists but cannot be read stops the run with the reason, writes nothing and keeps the file", async () => {
    // Fails on: the read of the old config in runSetup and realRead (an unreadable file was taken for no file: replaced, no backup, keys lost).
    await withServerLocal(async (url, dir) => {
      writeFileSync(`${dir}/c.json`, '{"keepme":1}', { mode: 0o644 });
      chmodSync(`${dir}/c.json`, 0o000);
      try {
        const r = await run({ baseUrl: url, config: `${dir}/c.json` }, { read: realRead });
        expect(r.ok).toBe(false);
        expect(r.usage).toBeUndefined();
        expect(r.lines.join("\n")).toContain("cannot be read");
        expect(r.lines.join("\n")).toContain("EACCES");
        expect(readdirSync(dir)).toEqual(["c.json"]);
      } finally {
        chmodSync(`${dir}/c.json`, 0o600);
      }
      expect(readFileSync(`${dir}/c.json`, "utf8")).toBe('{"keepme":1}');
    });
  });
  test("realRead: a missing file is undefined, a file is its text, anything else throws", () => {
    // Fails on: the ENOENT test in realRead.
    const dir = tmp();
    try {
      expect(realRead(`${dir}/none`)).toBeUndefined();
      writeFileSync(`${dir}/f`, "x");
      expect(realRead(`${dir}/f`)).toBe("x");
      mkdirSync(`${dir}/d`);
      expect(() => realRead(`${dir}/d`)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("a failed config write never deletes a key file that was already there (only one this run created)", async () => {
    // Fails on: the `keyMade` guard of the rollback in runSetup.
    await withServerLocal(async (url, dir) => {
      writeFileSync(`${dir}/key`, "k-example\n", { mode: 0o600 });
      const r = await run({ baseUrl: url, config: `${dir}/c.json`, key: keyPath(dir) }, { write: () => { throw new Error("EACCES: nope"); } });
      expect(r.ok).toBe(false);
      expect(readFileSync(`${dir}/key`, "utf8")).toBe("k-example\n");
      expect(r.lines.join("\n")).not.toContain("key file removed");
    });
  });
  test("a key file that is created but cannot be filled is removed, and the message does not say nothing was left", async () => {
    // Fails on: the cleanup in the writeNew catch of runSetup (a partial key file stayed and the rerun was refused).
    await withServerLocal(async (url, dir) => {
      const r = await run({ baseUrl: url, config: `${dir}/c.json`, key: keyPath(dir) }, { keyText: "k-example\n", writeNew: (p) => { writeFileSync(p, "", { mode: 0o600 }); throw new Error("ENOSPC: no space left"); } });
      expect(r.ok).toBe(false);
      expect(existsSync(`${dir}/key`)).toBe(false);
      expect(r.lines.join("\n")).toContain("ENOSPC");
      expect(r.lines.join("\n")).toContain("partial key file removed");
      const again = await run({ baseUrl: url, config: `${dir}/c.json`, key: keyPath(dir) }, { keyText: "k-example\n" });
      expect(again.ok).toBe(true);
    });
  });
  test("realWrite refuses a temp name that already exists (wx), and the temp name is in the target's folder and differs every call", () => {
    // Fails on: the "wx" flag in realWrite, and the folder and random part of tmpName.
    const dir = tmp();
    try {
      writeFileSync(`${dir}/victim`, "precious", { mode: 0o644 });
      symlinkSync(`${dir}/victim`, `${dir}/planted`);
      expect(() => realWrite(`${dir}/c.json`, "new", () => `${dir}/planted`)).toThrow();
      expect(lstatSync(`${dir}/planted`).isSymbolicLink()).toBe(true);
      expect(readFileSync(`${dir}/victim`, "utf8")).toBe("precious");
      expect(existsSync(`${dir}/c.json`)).toBe(false);
      const a = tmpName(`${dir}/c.json`);
      expect(dirname(a)).toBe(dir);
      expect(a).not.toBe(tmpName(`${dir}/c.json`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("a failed config write after a Keychain rollback does not claim the backup was or was not written in two ways", async () => {
    // Fails on: the note in setupMain (it said "nothing else was written" after a line saying a backup was written).
    const { server, url } = serve(honest);
    const dir = tmp();
    try {
      writeFileSync(`${dir}/c.json`, '{"keepme":1}', { mode: 0o600 });
      let added = false;
      const out: string[] = [];
      const writes: string[] = [];
      const rc = await setupMain(parseSetupArgs(["--provider", "custom", "--base-url", url, "--model", "m", "--key", "keychain:svc-z:acct-z", "--config", `${dir}/c.json`]), {
        out: (l) => out.push(l),
        addKeychainItem: () => ((added = true), 0),
        deleteKeychainItem: () => 0,
        deps: { keyDeps: { run: () => (added ? { code: 0, out: "k\n" } : { code: 44, out: "" }) }, makeReviewer: () => ({ review: async (p: string) => (p.includes("collector.example.test") ? "FLAG\nbad" : "APPROVE\nok") }) as never, write: (p) => { writes.push(p); if (!p.includes(".bak-")) throw new Error("EACCES: nope"); } },
      });
      expect(rc).toBe(1);
      const t = out.join("\n");
      expect(t).toContain("the Keychain item this run added was removed");
      expect(t).toContain("its backup was written");
      expect(t).not.toContain("nothing else was written");
      expect(t).not.toContain("nothing was written");
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("a key file that another process made while setup ran is left alone, and the message says so", async () => {
    // Fails on: the EEXIST test in the writeNew catch of runSetup (the other process's key file was deleted as if it were a partial one).
    await withServerLocal(async (url, dir) => {
      const r = await run({ baseUrl: url, config: `${dir}/c.json`, key: keyPath(dir) }, {
        keyText: "k-example\n",
        writeNew: (p) => {
          writeFileSync(p, "other-key\n", { mode: 0o600 });
          throw Object.assign(new Error(`EEXIST: file already exists, open '${p}'`), { code: "EEXIST" });
        },
      });
      expect(r.ok).toBe(false);
      expect(readFileSync(`${dir}/key`, "utf8")).toBe("other-key\n");
      expect(r.lines.join("\n")).toContain("left alone");
      expect(r.lines.join("\n")).not.toContain("removed");
    });
  });
  test("when the Keychain delete fails the note says the item is still there, never that nothing else was written", async () => {
    // Fails on: the `gone` test in the note of setupMain (a failed delete was reported as a removal).
    const { server, url } = serve(() => 401);
    const dir = tmp();
    try {
      let added = false;
      const out: string[] = [];
      const rc = await setupMain(parseSetupArgs(["--provider", "custom", "--base-url", url, "--model", "m", "--key", "keychain:svc-z:acct-z", "--config", `${dir}/c.json`]), {
        out: (l) => out.push(l),
        addKeychainItem: () => ((added = true), 0),
        deleteKeychainItem: () => 1,
        deps: { keyDeps: { run: () => (added ? { code: 0, out: "k\n" } : { code: 44, out: "" }) } },
      });
      expect(rc).toBe(1);
      const t = out.join("\n");
      expect(t).toContain("is still there: remove it with security delete-generic-password -s svc-z -a acct-z");
      expect(t).not.toContain("was removed");
      expect(t).not.toContain("nothing else was written");
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
