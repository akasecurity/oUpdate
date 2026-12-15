// The plugin inventory (OUP-481): what a host has installed from Claude and Codex plugin marketplaces, read-only, and the drift between hosts' saved reports.
import { describe, expect, test } from "bun:test";
import { inventoryLines, pluginDrift, type InvFs } from "../../src/apply/plugin-inventory.ts";

/** An in-memory tree: path -> file text; a directory is any prefix of a path. */
const tree = (files: Record<string, string>): InvFs => ({
  readFile: async (p) => files[p],
  listDir: async (p) => {
    const pre = p.endsWith("/") ? p : `${p}/`;
    const names = new Set(Object.keys(files).filter((f) => f.startsWith(pre)).map((f) => f.slice(pre.length).split("/")[0]!));
    return names.size ? [...names].sort() : undefined;
  },
});
const SHA = "0123456789abcdef0123456789abcdef01234567";
const installed = (o: Record<string, unknown[]>) => JSON.stringify({ version: 2, plugins: o });
const entry = (version: string, extra: Record<string, unknown> = {}) => ({ scope: "user", installPath: `/p/${version}`, version, ...extra });
const CL = "/srv/a/.claude";
const base = {
  [`${CL}/plugins/installed_plugins.json`]: installed({
    "example-plugin@example-market": [entry("1.2.0", { gitCommitSha: SHA })],
    "other-plugin@local-market": [entry("0.1.0", { scope: "project" })],
  }),
  [`${CL}/plugins/known_marketplaces.json`]: JSON.stringify({
    "example-market": { source: { source: "github", repo: "example-org/example-market" }, installLocation: "/x/example-market" },
    "local-market": { source: { source: "directory", path: "/work/local-market" }, installLocation: "/work/local-market" },
    "git-market": { source: { source: "git", url: "https://github.com/someone-else/m.git" }, installLocation: "/x/git-market" },
  }),
};
const opts = { host: "host-a", claude: [CL], codex: [] as string[], ownOwners: ["example-org"] };

describe("Claude inventory", () => {
  test("a plugin line has its id, version, a 12-character sha, and its scope; a marketplace line has its source and whether it is ours", async () => {
    const lines = await inventoryLines(tree(base), opts);
    expect(lines[0]).toBe("host host-a kind=plugins");
    expect(lines).toContain(`claude ${CL} plugin example-plugin@example-market 1.2.0 ${SHA.slice(0, 12)} scope=user`);
    expect(lines).toContain(`claude ${CL} plugin other-plugin@local-market 0.1.0 - scope=project`);
    expect(lines).toContain(`claude ${CL} market example-market source=github:example-org/example-market own=yes`);
    expect(lines).toContain(`claude ${CL} market local-market source=dir:/work/local-market own=no`);
    expect(lines).toContain(`claude ${CL} market git-market source=git:someone-else own=no`);
  });
  test("a missing or odd installed_plugins.json is an unreadable line, never an empty inventory", async () => {
    const none = await inventoryLines(tree({}), opts);
    expect(none).toContain(`claude ${CL} unreadable plugins/installed_plugins.json`);
    const odd = await inventoryLines(tree({ ...base, [`${CL}/plugins/installed_plugins.json`]: "[1,2]" }), opts);
    expect(odd).toContain(`claude ${CL} unreadable plugins/installed_plugins.json`);
    expect(odd.some((l) => l.includes(" plugin "))).toBe(false);
  });
  test("a missing known_marketplaces.json is an unreadable line and the plugins are still listed", async () => {
    const f = { ...base };
    delete (f as Record<string, string>)[`${CL}/plugins/known_marketplaces.json`];
    const lines = await inventoryLines(tree(f), opts);
    expect(lines).toContain(`claude ${CL} unreadable plugins/known_marketplaces.json`);
    expect(lines.some((l) => l.includes(" plugin example-plugin@example-market "))).toBe(true);
  });
});

describe("Codex inventory", () => {
  const CX = "/srv/a/.codex";
  const files = {
    [`${CX}/plugins/cache/example-market/example-plugin/2026.1/x`]: "",
    [`${CX}/plugins/cache/example-market/example-plugin/2026.2/x`]: "",
    [`${CX}/plugins/cache/example-market/second/1.0/x`]: "",
    [`${CX}/plugins/cache/example-market/second/.install-marker.json`]: "{}",
    [`${CX}/.tmp/plugins.sha`]: `${SHA}\n`,
  };
  test("one line per plugin with its version directories, and the catalog sha", async () => {
    const lines = await inventoryLines(tree(files), { ...opts, claude: [], codex: [CX] });
    expect(lines).toContain(`codex ${CX} plugin example-market/example-plugin 2026.1,2026.2`);
    expect(lines).toContain(`codex ${CX} plugin example-market/second 1.0`);
    expect(lines).toContain(`codex ${CX} catalog ${SHA.slice(0, 12)}`);
  });
  test("no plugin cache is an unreadable line", async () => {
    const lines = await inventoryLines(tree({}), { ...opts, claude: [], codex: [CX] });
    expect(lines).toContain(`codex ${CX} unreadable plugins/cache`);
  });
});

describe("drift between hosts' saved reports", () => {
  const rep = async (host: string, files: Record<string, string>, p = "/srv/a/.claude") => ({ name: host, text: (await inventoryLines(tree(files), { ...opts, host, claude: [p] })).join("\n") });
  const withVersion = (v: string, sha?: string) => ({ ...base, [`${CL}/plugins/installed_plugins.json`]: installed({ "example-plugin@example-market": [entry(v, sha ? { gitCommitSha: sha } : {})] }) });
  test("a plugin on different versions is one drift line naming each host; equal ones are not listed; the profile path does not matter", async () => {
    const a = await rep("host-a", withVersion("1.0.0"));
    const b = await rep("host-b", { ...Object.fromEntries(Object.entries(withVersion("1.1.0")).map(([k, v]) => [k.replace(CL, "/srv/b/.claude"), v])) }, "/srv/b/.claude");
    const r = pluginDrift([a, b]);
    expect(r.lines).toEqual(["drift claude example-plugin@example-market: host-a 1.0.0 - scope=user | host-b 1.1.0 - scope=user"]);
    expect(r.rc).toBe(0);
    expect(pluginDrift([a, { ...a, name: "a2", text: a.text.replace("host host-a", "host host-a2") }]).lines).toEqual([]);
  });
  test("the same version with another commit sha is drift", async () => {
    const a = await rep("host-a", withVersion("1.0.0", SHA));
    const b = await rep("host-b", withVersion("1.0.0", `${"f".repeat(12)}${SHA.slice(12)}`));
    expect(pluginDrift([a, b]).lines).toEqual([`drift claude example-plugin@example-market: host-a 1.0.0 ${SHA.slice(0, 12)} scope=user | host-b 1.0.0 ffffffffffff scope=user`]);
  });
  test("a plugin one host lacks is drift with `absent`", async () => {
    const a = await rep("host-a", withVersion("1.0.0"));
    const b = await rep("host-b", { ...base, [`${CL}/plugins/installed_plugins.json`]: installed({}) });
    expect(pluginDrift([a, b]).lines).toEqual(["drift claude example-plugin@example-market: host-a 1.0.0 - scope=user | host-b absent"]);
  });
  test("an unreadable line in any report, or a report with no host line, exits non-zero: a missing file cannot look like no drift", async () => {
    const a = await rep("host-a", withVersion("1.0.0"));
    const bad = await rep("host-b", {});
    const r = pluginDrift([a, bad]);
    expect(r.rc).toBe(1);
    expect(r.lines.some((l) => l.startsWith("unreadable host-b"))).toBe(true);
    expect(pluginDrift([a, { name: "file-c", text: "garbage" }]).rc).toBe(1);
    expect(pluginDrift([a]).rc).toBe(1);
  });
});

describe("oupdate host --plugin-inventory", () => {
  test("arguments: repeated profiles, owners, a host name; --compare takes only files", async () => {
    const { parseHostCommand } = await import("../../src/host/cli.ts");
    expect(parseHostCommand(["--plugin-inventory", "--claude", "/a", "--claude", "/b", "--codex", "/c", "--own-owners", "x,y", "--host", "h"])).toEqual({ mode: "plugin-inventory", claude: ["/a", "/b"], codex: ["/c"], ownOwners: ["x", "y"], host: "h", compare: [] });
    expect(parseHostCommand(["--plugin-inventory", "--compare", "f1", "f2"])).toMatchObject({ compare: ["f1", "f2"] });
    expect(() => parseHostCommand(["--plugin-inventory", "--compare", "f1", "--host", "h"])).toThrow(/only report files/);
    expect(() => parseHostCommand(["--plugin-inventory", "--compare"])).toThrow(/needs report files/);
    expect(() => parseHostCommand(["--plugin-inventory", "stray"])).toThrow(/unexpected argument/);
  });
  test("with no profile named it reads the home folder's .claude and .codex; --compare returns the drift's exit code and prints its lines", async () => {
    const { parseHostCommand, pluginInventoryMain } = await import("../../src/host/cli.ts");
    const out: string[] = [];
    const rc0 = await pluginInventoryMain(parseHostCommand(["--plugin-inventory"]) as never, { fs: tree({}), hostname: "host-z.example", home: "/h", out: (l) => out.push(l) });
    expect(rc0).toBe(0);
    expect(out).toEqual(["host host-z kind=plugins", "claude /h/.claude unreadable plugins/installed_plugins.json", "claude /h/.claude unreadable plugins/known_marketplaces.json", "codex /h/.codex unreadable plugins/cache", "codex /h/.codex unreadable .tmp/plugins.sha", "end 4"]);
    const files: Record<string, string> = { f1: out.join("\n"), f2: "host host-y\nclaude /x unreadable plugins/installed_plugins.json" };
    const cmp: string[] = [];
    const rc = await pluginInventoryMain(parseHostCommand(["--plugin-inventory", "--compare", "f1", "f2"]) as never, { fs: tree({}), read: (f) => files[f], out: (l) => cmp.push(l) });
    expect(rc).toBe(1);
    expect(cmp).toContain("unreadable host-y plugins/installed_plugins.json");
  });
});

describe("hostile and odd values in the files (the independent read)", () => {
  const inv = async (files: Record<string, string>, over: Partial<{ claude: string[]; codex: string[] }> = {}, host = "host-a") => (await inventoryLines(tree(files), { ...opts, host, ...over })).join("\n");
  const one = (id: string, version: unknown, extra: Record<string, unknown> = {}) => installed({ [id]: [{ scope: "user", installPath: "/p", version, ...extra }] });
  const f = (installedText: string, dir = CL) => ({ [`${dir}/plugins/installed_plugins.json`]: installedText, [`${dir}/plugins/known_marketplaces.json`]: "{}" });

  test("a profile path, plugin id or version with spaces, a newline or | stays one word, so its row is compared and no line is forged", async () => {
    // Fails on: oneWord() on every printed field in plugin-inventory.ts: a space split the line so the compare read it as another kind of line, a newline forged a line.
    const a = await inv(f(one("sp ace@m", "1.0"), "/srv/sp ace"), { claude: ["/srv/sp ace"] });
    const b = await inv(f(one("sp ace@m", "7.7"), "/srv/sp ace"), { claude: ["/srv/sp ace"] }, "host-b");
    expect(pluginDrift([{ name: "a", text: a }, { name: "b", text: b }]).lines).toEqual(["drift claude sp\\u{20}ace@m: host-a 1.0 - scope=user | host-b 7.7 - scope=user"]);
    const forged = await inv(f(one("ghost@m\nclaude\t/f\tplugin\treal@m\t2.0\t-\tscope=user", "2.0")));
    expect(forged.split("\n").filter((l) => l.startsWith("claude ")).length).toBe(1);
    expect(forged).not.toMatch(/\nclaude\t\/f/);
    const forgedU = await inv(f(one("z\nclaude\t/f\tunreadable\tforged", "2.0")));
    expect(pluginDrift([{ name: "a", text: forgedU }, { name: "b", text: b }]).lines.some((l) => l.startsWith("unreadable host-a forged"))).toBe(false);
  });
  test("an empty version or marketplace name is a word of its own, not a dropped row", async () => {
    const a = await inv(f(one("emptyver@m", "")));
    const b = await inv(f(one("emptyver@m", "5.0")), {}, "host-b");
    expect(pluginDrift([{ name: "a", text: a }, { name: "b", text: b }]).lines).toEqual(["drift claude emptyver@m: host-a \\0 - scope=user | host-b 5.0 - scope=user"]);
  });
  test("a scope change is drift, and one plugin under two scopes keeps both", async () => {
    const a = await inv(f(installed({ "z@m": [entry("1.0"), entry("1.0", { scope: "project" })] })));
    const b = await inv(f(installed({ "z@m": [entry("1.0")] })), {}, "host-b");
    expect(pluginDrift([{ name: "a", text: a }, { name: "b", text: b }]).lines).toEqual(["drift claude z@m: host-a 1.0 - scope=project | 1.0 - scope=user | host-b 1.0 - scope=user"]);
  });
  test("an installed entry that cannot be read is an unreadable line, not a missing plugin", async () => {
    // Fails on: the skipped-entry count in claudeLines (plugin-inventory.ts): parseInstalled drops an entry with no installPath or a numeric version without a word.
    const text = JSON.stringify({ version: 2, plugins: { "noinstall@m": [{ scope: "user", version: "1.0" }], "numver@m": [{ scope: "user", installPath: "/p", version: 2 }], "ok@m": [entry("1.0")] } });
    const lines = await inv(f(text));
    expect(lines).toContain(`claude ${CL} unreadable plugins/installed_plugins.json: 2 entries skipped`);
    expect(lines).toContain(`claude ${CL} plugin ok@m 1.0 - scope=user`);
  });
  test("a Codex folder with no plugins.sha, or a market folder that cannot be listed, is an unreadable line", async () => {
    const CX = "/srv/a/.codex";
    const noSha = await inv({ [`${CX}/plugins/cache/example-market/example-plugin/1.0/x`]: "" }, { claude: [], codex: [CX] });
    expect(noSha).toContain(`codex ${CX} unreadable .tmp/plugins.sha`);
    const files: Record<string, string> = { [`${CX}/plugins/cache/example-market/example-plugin/1.0/x`]: "", [`${CX}/.tmp/plugins.sha`]: SHA };
    const fs = tree(files);
    const flaky: InvFs = { ...fs, listDir: async (p) => (p.endsWith("/example-market") ? undefined : fs.listDir(p)) };
    const lines = (await inventoryLines(flaky, { ...opts, claude: [], codex: [CX] })).join("\n");
    expect(lines).toContain(`codex ${CX} unreadable plugins/cache/example-market`);
  });
  test("two reports with the same host name are unreadable (the drift lines would name one host twice)", async () => {
    const a = await inv(f(one("z@m", "1.0")));
    const r = pluginDrift([{ name: "a", text: a }, { name: "b", text: a }]);
    expect(r.rc).toBe(1);
    expect(r.lines).toContain("unreadable host-a duplicate host name");
  });
});

describe("the second independent read: whitespace look-alikes, wrong shapes, truncated and joined reports", () => {
  const inv = async (files: Record<string, string>, over: Partial<{ claude: string[]; codex: string[] }> = {}, host = "host-a") => (await inventoryLines(tree(files), { ...opts, host, ...over })).join("\n");
  const one = (id: string, version: unknown) => installed({ [id]: [{ scope: "user", installPath: "/p", version }] });
  const f = (t: string, dir = CL) => ({ [`${dir}/plugins/installed_plugins.json`]: t, [`${dir}/plugins/known_marketplaces.json`]: "{}" });
  const drift = (a: string, b: string) => pluginDrift([{ name: "a", text: a }, { name: "b", text: b }]);

  test("NBSP, U+3000, U+FEFF, U+202E, U+200B and other format characters in a value never drop a row from --compare", async () => {
    // Fails on: the \s and \p{Cf} classes of oneWord (plugin-inventory.ts): the compare splits on \s, so a NBSP in a value added a word and the row vanished (rc 0).
    for (const ch of [" ", "　", "﻿", "‮", "​", "⁦", " "]) {
      const a = await inv(f(one(`evil${ch}id@m`, `1.0${ch}x`)));
      const b = await inv(f(one(`evil${ch}id@m`, `2.0${ch}x`)), {}, "host-b");
      const r = drift(a, b);
      expect(r.lines.length, JSON.stringify(ch)).toBe(1);
      expect(r.lines[0], JSON.stringify(ch)).toContain("host-a 1.0\\u{");
    }
    const CX = "/srv/a/.codex";
    const files = (ver: string) => ({ [`${CX}/plugins/cache/mk x/pl　y/${ver}/f`]: "", [`${CX}/.tmp/plugins.sha`]: SHA });
    const ca = await inv(files("1.0"), { claude: [], codex: [CX] });
    const cb = await inv(files("2.0"), { claude: [], codex: [CX] }, "host-b");
    expect(drift(ca, cb).lines.length).toBe(1);
  });
  test("a wrong shape of installed_plugins.json is an unreadable line, never an empty inventory", async () => {
    // Fails on: the shape count in claudeLines (plugin-inventory.ts).
    for (const text of ['{"plugins":[]}', '{"plugins":{"a@m":{"version":"1","installPath":"/p"}}}', '{"plugins":{"a@m":["x",5,null]}}']) {
      const lines = (await inv(f(text))).split("\n");
      expect(lines.some((l) => l.includes("unreadable plugins/installed_plugins.json")), text).toBe(true);
    }
    const empty = (await inv(f('{"plugins":{"a@m":[]}}'))).split("\n");
    expect(empty.some((l) => l.includes("unreadable plugins/installed_plugins.json"))).toBe(false);
  });
  test("a Codex plugin folder that is a file or cannot be listed is an unreadable line, not a plugin with no version", async () => {
    const CX = "/srv/a/.codex";
    const files: Record<string, string> = { [`${CX}/plugins/cache/mk/good/1.0/x`]: "", [`${CX}/plugins/cache/mk/locked`]: "", [`${CX}/.tmp/plugins.sha`]: SHA };
    const lines = await inv(files, { claude: [], codex: [CX] });
    expect(lines).toContain(`codex ${CX} unreadable plugins/cache/mk/locked`);
    expect(lines).not.toContain(`codex ${CX} plugin mk/locked -`);
  });
  test("a dot name at the plugin level (.DS_Store) is not a plugin", async () => {
    const CX = "/srv/a/.codex";
    const files: Record<string, string> = { [`${CX}/plugins/cache/mk/good/1.0/x`]: "", [`${CX}/plugins/cache/mk/.DS_Store`]: "", [`${CX}/plugins/cache/.DS_Store`]: "", [`${CX}/.tmp/plugins.sha`]: SHA };
    const lines = await inv(files, { claude: [], codex: [CX] });
    expect(lines).not.toContain(".DS_Store");
    expect(lines).not.toContain("unreadable plugins/cache/mk/.DS_Store");
  });
  test("a report ends with `end <n>`; a report without it, or with another count, is unreadable (a truncated file cannot read as absent plugins)", async () => {
    // Fails on: the end-marker check in pluginDrift (plugin-inventory.ts).
    const a = await inv(f(one("z@m", "1.0")));
    const b = await inv(f(one("z@m", "1.0")), {}, "host-b");
    expect(a.split("\n").at(-1)).toMatch(/^end \d+$/);
    expect(drift(a, b).rc).toBe(0);
    const cut = (t: string) => t.split("\n").filter((l) => !l.startsWith("end ")).join("\n");
    for (const bad of [cut(b), b.replace(/end \d+$/, "end 99"), b.split("\n").slice(0, 2).join("\n")]) {
      const r = drift(a, bad);
      expect(r.rc).toBe(1);
      expect(r.lines.some((l) => l.startsWith("unreadable host-b") && l.includes("truncated"))).toBe(true);
    }
  });
  test("an unrecognized line, a second host line, or two reports joined in one file is unreadable", async () => {
    // Fails on: the unrecognized-line and second-host rules in parseReport/pluginDrift.
    const a = await inv(f(one("z@m", "1.0")));
    const b = await inv(f(one("z@m", "1.0")), {}, "host-b");
    const withLine = (extra: string) => b.replace(/\nend /, `\n${extra}\nend `);
    for (const t of [withLine("garbage here"), withLine("claude /x plugin a b c d e f"), withLine("host host-c"), `${b}\n${a}`]) {
      expect(drift(a.replace("host host-a", "host host-q"), t).rc, t).toBe(1);
    }
  });
});

describe("an unrecognized line with a matching end count", () => {
  test("is unreadable by its own rule, not only by the count", () => {
    // Fails on: the unrecognized-line rule in parseReport (plugin-inventory.ts).
    const ok = "host host-a\nend 0";
    const r = pluginDrift([{ name: "a", text: ok }, { name: "b", text: "host host-b\nclaude /x plugin a b c d e f\nend 1" }]);
    expect(r.rc).toBe(1);
    expect(r.lines.some((l) => l.startsWith("unreadable host-b an unrecognized line"))).toBe(true);
  });
});

describe("the escape is one-to-one: two values that differ never print the same", () => {
  const inv = async (files: Record<string, string>, host = "host-a") => (await inventoryLines(tree(files), { ...opts, host })).join("\n");
  const f = (version: string, dir = CL) => ({ [`${dir}/plugins/installed_plugins.json`]: installed({ "z@m": [{ scope: "user", installPath: "/p", version }] }), [`${dir}/plugins/known_marketplaces.json`]: "{}" });
  const pairs: [string, string][] = [
    ["1.0\u00a0beta", "1.0_beta"], ["1.0\tbeta", "1.0_beta"], ["1.0\u00a0beta", "1.0\tbeta"], ["1.0 beta", "1.0_beta"],
    ["1.0\u00a0beta", "1.0\\u{a0}beta"], ["1.0\ud800", "1.0\udc00"], ["(empty)", ""], ["\\0", ""], ["a\\b", "a\\\\b"], ["x|y", "x_y"], ["1.0\u007fbeta", "1.0_beta"], ["1.0\u0085beta", "1.0_beta"],
  ];
  test("each pair of different versions is a drift row in --compare", async () => {
    // Fails on: oneWord (plugin-inventory.ts) mapping many characters to one: the pair printed the same and the compare found no drift.
    for (const [x, y] of pairs) {
      const r = pluginDrift([{ name: "a", text: await inv(f(x)) }, { name: "b", text: await inv(f(y), "host-b") }]);
      expect(r.lines.length, JSON.stringify([x, y])).toBe(1);
    }
  });
  test("what is printed is well-formed text: a lone surrogate is written out, not turned into U+FFFD by the file write", async () => {
    // Fails on: the lone-surrogate rule in oneWord (plugin-inventory.ts): two different lone surrogates both write U+FFFD and collide in the saved report.
    for (const v of ["1.0\ud800", "1.0\udc00"]) expect((await inv(f(v))).isWellFormed(), JSON.stringify(v)).toBe(true);
  });
  test("the same value on both hosts is not drift, whatever it holds", async () => {
    for (const [x] of pairs) {
      const r = pluginDrift([{ name: "a", text: await inv(f(x)) }, { name: "b", text: await inv(f(x), "host-b") }]);
      expect(r.lines, JSON.stringify(x)).toEqual([]);
    }
  });
  test("a wrong-shaped marketplace entry or a non-string scope is an unreadable line, not a quiet source=other", async () => {
    // Fails on: the marketplace and scope shape checks in claudeLines.
    for (const m of ["null", "5", '"s"', "[]", "{}"]) {
      const lines = await inv({ ...f("1.0"), [`${CL}/plugins/known_marketplaces.json`]: `{"mk":${m}}` });
      expect(lines.includes("unreadable plugins/known_marketplaces.json"), m).toBe(true);
    }
    const sc = await inv({ ...f("1.0"), [`${CL}/plugins/installed_plugins.json`]: installed({ "z@m": [{ scope: { a: 1 }, installPath: "/p", version: "1.0" }] }) });
    expect(sc.includes("unreadable plugins/installed_plugins.json"), "scope").toBe(true);
  });
  test("a plain file in a Codex plugin folder is not a version", async () => {
    const CX = "/srv/a/.codex";
    const files = { [`${CX}/plugins/cache/mk/pl/1.0/x`]: "", [`${CX}/plugins/cache/mk/pl/README.md`]: "x", [`${CX}/.tmp/plugins.sha`]: SHA };
    const lines = await inventoryLines(tree(files), { ...opts, claude: [], codex: [CX] });
    expect(lines).toContain(`codex ${CX} plugin mk/pl 1.0`);
  });
});

describe("a file that blocks a read", () => {
  test("a FIFO as installed_plugins.json is unreadable and the tool returns (it reads regular files only)", () => {
    // Fails on: the regular-file check in the real reader (src/cli.ts): a read of a FIFO with no writer blocks for good.
    const { mkdtempSync, mkdirSync, rmSync } = require("node:fs") as typeof import("node:fs");
    const { tmpdir } = require("node:os") as typeof import("node:os");
    const dir = mkdtempSync(`${tmpdir()}/oup-fifo-`);
    try {
      mkdirSync(`${dir}/.claude/plugins`, { recursive: true });
      expect(Bun.spawnSync(["mkfifo", `${dir}/.claude/plugins/installed_plugins.json`]).exitCode).toBe(0);
      const p = Bun.spawnSync([process.execPath, `${import.meta.dir}/../../src/cli.ts`, "host", "--plugin-inventory", "--host", "h", "--claude", `${dir}/.claude`], { timeout: 15000, stdout: "pipe", stderr: "pipe" });
      expect(p.exitCode).toBe(0);
      expect(p.stdout.toString()).toContain("unreadable plugins/installed_plugins.json");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
});
